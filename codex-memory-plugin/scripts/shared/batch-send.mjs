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

const OVERSIZE_BUDGET_TIERS = [256000, 64000, 16000, 4000];
const OVERSIZE_SUFFIX = "\n[truncated due to payload size limit]";
const OVERSIZE_OMITTED_CONTENT = "[message omitted: exceeded server payload limit]";

function truncateForOversize(text, maxChars) {
  const value = String(text || "");
  if (value.length <= maxChars) return value;
  return value.slice(0, Math.max(0, maxChars - OVERSIZE_SUFFIX.length)).trimEnd() + OVERSIZE_SUFFIX;
}

function compactOversizeMessage(message, maxTotalChars) {
  if (!message || typeof message !== "object") return message;
  const next = { ...message };
  if (typeof next.content === "string" && next.content.length > maxTotalChars) {
    next.content = truncateForOversize(next.content, maxTotalChars);
  }
  if (Array.isArray(next.parts)) {
    if (maxTotalChars <= 4000) {
      const textOnly = next.parts
        .filter((p) => p && typeof p === "object" && typeof p.text === "string" && p.text.trim())
        .map((p) => p.text.trim())
        .join("\n");
      const summary = textOnly
        ? truncateForOversize(textOnly, maxTotalChars)
        : `[${next.parts.length} part(s) truncated due to payload size limit]`;
      delete next.parts;
      next.content = summary;
      return next;
    }
    const perPartCap = Math.max(256, Math.floor(maxTotalChars / Math.max(1, next.parts.length)));
    let remaining = maxTotalChars;
    const compactedParts = [];
    for (const part of next.parts) {
      if (!part || typeof part !== "object") continue;
      if (remaining <= 0) break;
      const cap = Math.min(perPartCap, remaining);
      const copy = { ...part };
      if (typeof copy.text === "string" && copy.text.length > cap) {
        copy.text = truncateForOversize(copy.text, cap);
      }
      if (typeof copy.tool_output === "string" && copy.tool_output.length > cap) {
        copy.tool_output = truncateForOversize(copy.tool_output, cap);
      }
      if (copy.tool_input && typeof copy.tool_input === "object") {
        const serialized = JSON.stringify(copy.tool_input);
        if (serialized.length > cap) {
          copy.tool_input = { truncated: truncateForOversize(serialized, cap) };
        }
      }
      remaining -= JSON.stringify(copy).length;
      compactedParts.push(copy);
    }
    next.parts = compactedParts;
  }
  return next;
}

function buildMinimalOversizePlaceholder(message) {
  const minimal = {
    role: typeof message?.role === "string" ? message.role : "user",
    content: OVERSIZE_OMITTED_CONTENT,
  };
  if (message?.peer_id) minimal.peer_id = message.peer_id;
  return minimal;
}

async function retrySingleOversize(sendBody, message, initialLen, wrap) {
  let prevLen = initialLen;
  let lastRes = null;
  for (const tier of OVERSIZE_BUDGET_TIERS) {
    const candidate = wrap(compactOversizeMessage(message, tier));
    if (candidate.length >= prevLen) continue;
    prevLen = candidate.length;
    lastRes = await sendBody(candidate);
    if (lastRes?.ok || Number(lastRes?.status || 0) !== 413) return lastRes;
  }
  const minimal = wrap(buildMinimalOversizePlaceholder(message));
  if (minimal.length < prevLen) {
    lastRes = await sendBody(minimal);
  }
  return lastRes;
}

async function sendSerial(fetchJSON, sessionId, payloads, startIndex, opts, result) {
  result.usedBatch = false;
  const encodedSid = encodeURIComponent(sessionId);
  const endpoint = `/api/v1/sessions/${encodedSid}/messages`;
  const sendBody = (body) => fetchJSON(endpoint, { method: "POST", body });
  for (let i = startIndex; i < payloads.length; i++) {
    const rawBody = JSON.stringify(payloads[i]);
    let res = await sendBody(rawBody);
    if (!res?.ok && Number(res?.status || 0) === 413) {
      const retried = await retrySingleOversize(sendBody, payloads[i], rawBody.length, JSON.stringify);
      if (retried) res = retried;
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
  const endpoint = `/api/v1/sessions/${encodedSid}/messages/batch`;
  const sendBody = (body) => fetchJSON(endpoint, { method: "POST", body });
  const rawBody = JSON.stringify({ messages: chunk });
  const res = await sendBody(rawBody);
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
    const retry = await retrySingleOversize(
      sendBody,
      chunk[0],
      rawBody.length,
      (msg) => JSON.stringify({ messages: [msg] }),
    );
    if (retry?.ok) {
      result.sent += 1;
      await opts.onSent?.(1);
      return { ok: true };
    }
    if (retry) return { ok: false, res: retry };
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
