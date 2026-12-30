// GENERATED FROM examples/memory-plugin-shared/lib. DO NOT EDIT.
import { enqueue } from "./pending-queue.mjs";
import { isRetryableFailure } from "./retryable.mjs";

export const BATCH_LIMIT = 100;

export function isRetryableSendFailure(res) {
  return isRetryableFailure(res);
}

function makeResult() {
  return {
    sent: 0,
    queued: 0,
    enqueueFailed: 0,
    failed: 0,
    retryable: false,
    usedBatch: true,
    lastError: null,
  };
}

async function enqueueRemainder(sessionId, payloads, startIndex, result, retryable, lastError) {
  result.retryable = retryable;
  result.lastError = lastError ?? null;

  if (!retryable) {
    result.failed += Math.max(0, payloads.length - startIndex);
    return result;
  }

  const baseCreatedAt = Date.now();
  for (let i = startIndex; i < payloads.length; i++) {
    const queued = await enqueue("addMessage", sessionId, payloads[i], {
      createdAt: baseCreatedAt + (i - startIndex),
    });
    if (!queued.ok) {
      // Stop at the first enqueue failure so queued entries stay a contiguous
      // prefix: consumers mark the first sent+queued payloads as captured, so
      // skipping a payload here and queueing a later one would silently drop it.
      result.enqueueFailed += payloads.length - i;
      return result;
    }
    result.queued++;
  }
  return result;
}

const OVERSIZE_FALLBACK_MAX_CHARS = 16000;
const OVERSIZE_SUFFIX = "\n[truncated due to payload size limit]";

function truncateForOversize(text, maxChars = OVERSIZE_FALLBACK_MAX_CHARS) {
  const value = String(text || "");
  if (value.length <= maxChars) return value;
  return value.slice(0, Math.max(0, maxChars - OVERSIZE_SUFFIX.length)).trimEnd() + OVERSIZE_SUFFIX;
}

function compactOversizeMessage(message, maxChars = OVERSIZE_FALLBACK_MAX_CHARS) {
  if (!message || typeof message !== "object") return message;
  const next = { ...message };
  if (typeof next.content === "string" && next.content.length > maxChars) {
    next.content = truncateForOversize(next.content, maxChars);
  }
  if (Array.isArray(next.parts)) {
    next.parts = next.parts.map((part) => {
      if (!part || typeof part !== "object") return part;
      const copy = { ...part };
      if (typeof copy.text === "string" && copy.text.length > maxChars) {
        copy.text = truncateForOversize(copy.text, maxChars);
      }
      if (typeof copy.tool_output === "string" && copy.tool_output.length > maxChars) {
        copy.tool_output = truncateForOversize(copy.tool_output, maxChars);
      }
      if (copy.tool_input && typeof copy.tool_input === "object") {
        const serialized = JSON.stringify(copy.tool_input);
        if (serialized.length > maxChars) {
          copy.tool_input = { truncated: truncateForOversize(serialized, maxChars) };
        }
      }
      return copy;
    });
  }
  return next;
}

async function sendSerial(fetchJSON, sessionId, payloads, startIndex, opts, result) {
  result.usedBatch = false;
  const encodedSid = encodeURIComponent(sessionId);
  for (let i = startIndex; i < payloads.length; i++) {
    const rawBody = JSON.stringify(payloads[i]);
    let res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages`, {
      method: "POST",
      body: rawBody,
    });
    if (!res?.ok && Number(res?.status || 0) === 413) {
      const compactBody = JSON.stringify(compactOversizeMessage(payloads[i]));
      if (compactBody.length < rawBody.length) {
        res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages`, {
          method: "POST",
          body: compactBody,
        });
      }
    }
    if (res?.ok) {
      result.sent++;
      await opts.onSent?.(1);
      continue;
    }

    const retryable = isRetryableSendFailure(res);
    if (opts.enqueueOnRetryable) {
      return enqueueRemainder(sessionId, payloads, i, result, retryable, res?.error ?? res);
    }
    result.retryable = retryable;
    result.lastError = res?.error ?? res ?? null;
    result.failed += payloads.length - i;
    return result;
  }
  return result;
}

async function sendBatchChunk(fetchJSON, encodedSid, chunk, opts, result) {
  const rawBody = JSON.stringify({ messages: chunk });
  const res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages/batch`, {
    method: "POST",
    body: rawBody,
  });
  if (res?.ok) {
    result.sent += chunk.length;
    await opts.onSent?.(chunk.length);
    return { ok: true };
  }

  const status = Number(res?.status || 0);
  if (status === 404 || status === 405) {
    return { ok: false, fallbackSerial: true, res };
  }
  if (status === 413) {
    if (chunk.length > 1) {
      const mid = Math.floor(chunk.length / 2);
      const left = await sendBatchChunk(fetchJSON, encodedSid, chunk.slice(0, mid), opts, result);
      if (!left.ok) return left;
      return sendBatchChunk(fetchJSON, encodedSid, chunk.slice(mid), opts, result);
    }
    const compactBody = JSON.stringify({ messages: [compactOversizeMessage(chunk[0])] });
    if (compactBody.length < rawBody.length) {
      const retry = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages/batch`, {
        method: "POST",
        body: compactBody,
      });
      if (retry?.ok) {
        result.sent += 1;
        await opts.onSent?.(1);
        return { ok: true };
      }
      return { ok: false, res: retry };
    }
  }
  return { ok: false, res };
}

/**
 * Send add-message payloads in server-sized batches with serial fallback.
 *
 * @param {Function} fetchJSON - (path, init) => { ok, status, result?, error? }
 * @param {string} sessionId - OpenViking session id
 * @param {Array<object>} payloads - sanitized add-message request bodies
 * @param {object} opts
 * @param {boolean} opts.enqueueOnRetryable - enqueue unsent payloads after a retryable failure
 * @param {Function} opts.onSent - called with the number of messages durably sent after each success
 * @returns {Promise<{sent:number,queued:number,enqueueFailed:number,failed:number,retryable:boolean,usedBatch:boolean,lastError:any}>}
 */
export async function sendSessionMessages(fetchJSON, sessionId, payloads, opts = {}) {
  const result = makeResult();
  const messages = Array.isArray(payloads) ? payloads : [];
  if (messages.length === 0) return result;

  const encodedSid = encodeURIComponent(sessionId);
  for (let start = 0; start < messages.length; start += BATCH_LIMIT) {
    const chunk = messages.slice(start, start + BATCH_LIMIT);
    const outcome = await sendBatchChunk(fetchJSON, encodedSid, chunk, opts, result);
    if (outcome.ok) continue;

    const unsentIndex = result.sent;
    if (outcome.fallbackSerial) {
      return sendSerial(fetchJSON, sessionId, messages, unsentIndex, opts, result);
    }

    const res = outcome.res;
    const retryable = isRetryableSendFailure(res);
    if (opts.enqueueOnRetryable) {
      return enqueueRemainder(sessionId, messages, unsentIndex, result, retryable, res?.error ?? res);
    }
    result.retryable = retryable;
    result.lastError = res?.error ?? res ?? null;
    result.failed += messages.length - unsentIndex;
    return result;
  }

  return result;
}
