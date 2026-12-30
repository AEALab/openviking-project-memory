#!/usr/bin/env node

/**
 * PreCompact hook for Codex.
 *
 * Codex is about to summarize/compact the conversation. We commit the
 * long-lived OpenViking session for this codex session_id (Stop hooks
 * have already been appending turns), which triggers OV's memory
 * extractor on the full pre-compact transcript.
 *
 * Catch-up: if the transcript has new turns the Stop hook hasn't
 * appended yet, we append them before committing.
 *
 * After commit, we clear ovSessionId from state but keep
 * capturedTurnCount so post-compact Stop hooks don't re-capture pre-
 * compact turns. The next Stop will append to the same deterministic
 * `cx-<codex-session-id>` OV session id; `/messages` auto-creates it if
 * needed.
 *
 * PreCompact output schema accepts {} as a no-op.
 */

import { readFile } from "node:fs/promises";
import {
  extractCaptureTurns,
} from "./capture-utils.mjs";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import {
  clearSourceCooldown,
  isSourceCoolingDown,
  markSourceCooldown,
  resolveHealthTimeoutMs,
} from "./read-routing.mjs";
import { getStateDir, loadState, resolveOvSessionId, saveState, withSessionLock } from "./session-state.mjs";
import { sendSessionMessages } from "./shared/batch-send.mjs";
import { resolveEffectivePeerId } from "./shared/workspace-peer.mjs";

const cfg = loadConfig();
const { log, logError } = createLogger("pre-compact", cfg);
let activePeerId = cfg.peerId || "";
let captureDeadlineMs = Infinity;

function resolveCaptureDeadlineMs(env = process.env) {
  const raw = Number(env.OPENVIKING_CAPTURE_DEADLINE_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : 48_000;
}

function output(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function noop(message) {
  output(message ? { systemMessage: message } : {});
}

function makeHeaders() {
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) {
    headers["Authorization"] = `Bearer ${cfg.apiKey}`;
    headers["X-API-Key"] = cfg.apiKey;
  }
  if (cfg.sendIdentityHeaders && cfg.account) headers["X-OpenViking-Account"] = cfg.account;
  if (cfg.sendIdentityHeaders && cfg.user) headers["X-OpenViking-User"] = cfg.user;
  if (activePeerId) headers["X-OpenViking-Actor-Peer"] = activePeerId;
  if (cfg.userAgent) headers["User-Agent"] = cfg.userAgent;
  return headers;
}

function responseTraceId(body) {
  return body?.result?.trace_id || body?.error?.trace_id || body?.trace_id || undefined;
}

async function fetchJSONRes(path, init = {}, options = {}) {
  const remainingMs = captureDeadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { ok: false, status: 0, timedOut: true, budgetExhausted: true, error: { message: "capture deadline reached" } };
  }
  const requestedMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.floor(Number(options.timeoutMs))
    : cfg.captureTimeoutMs;
  const timeoutMs = Math.max(1, Math.min(requestedMs, remainingMs));
  const starvedByBudget = remainingMs < 200;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, { ...init, headers: makeHeaders(), signal: controller.signal, redirect: "error" });
    const body = await res.json().catch(() => null);
    if (!body) return { ok: false, status: res.status, error: { message: "empty or invalid JSON response" } };
    const traceId = responseTraceId(body);
    if (!res.ok || body.status === "error") {
      return { ok: false, status: res.status, error: body.error || body, traceId };
    }
    return { ok: true, status: res.status, result: body.result ?? body, traceId };
  } catch (err) {
    const timedOut = Boolean(controller.signal.aborted);
    return {
      ok: false,
      status: 0,
      timedOut,
      ...(timedOut && starvedByBudget ? { budgetExhausted: true } : {}),
      error: { message: err?.message || String(err) },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJSON(path, init = {}, options = {}) {
  const r = await fetchJSONRes(path, init, options);
  return r.ok ? (r.result ?? null) : null;
}

function parseTranscript(content) {
  try {
    const data = JSON.parse(content);
    if (Array.isArray(data)) return data;
  } catch { /* not array */ }
  const lines = content.split("\n").filter((l) => l.trim());
  const out = [];
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

function extractTurns(entries) {
  return extractCaptureTurns(entries, cfg);
}

async function readTranscriptTurns(transcriptPath) {
  if (!transcriptPath) return [];
  try {
    const raw = await readFile(transcriptPath, "utf-8");
    if (!raw.trim()) return [];
    return extractTurns(parseTranscript(raw));
  } catch (err) {
    logError("transcript_read", err);
    return [];
  }
}

async function appendTurns(ovSessionId, turns, state) {
  const payloads = turns.map((turn) => {
    const body = turn.parts?.length
      ? { role: turn.role, parts: turn.parts }
      : { role: turn.role, content: turn.text };
    if (activePeerId) body.peer_id = activePeerId;
    return body;
  });
  const r = await sendSessionMessages(fetchJSONRes, ovSessionId, payloads, {
    onSent: async (count) => {
      state.capturedTurnCount += count;
      await saveState(state, { cfg });
    },
  });
  return r.sent;
}

async function main() {
  if (!cfg.autoCommitOnCompact) {
    log("skip", { stage: "init", reason: "autoCommitOnCompact disabled" });
    noop();
    return;
  }

  let input;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    log("skip", { stage: "stdin_parse", reason: "invalid input" });
    noop();
    return;
  }

  captureDeadlineMs = Date.now() + resolveCaptureDeadlineMs(process.env);
  const sessionId = input.session_id || "unknown";
  const transcriptPath = input.transcript_path || null;
  const trigger = input.trigger || "auto";
  const stateDir = getStateDir(cfg);
  return withSessionLock(sessionId, cfg, async () => {
    const state = await loadState(sessionId, cfg);
    activePeerId = cfg.peerId || state.workspacePeerId || resolveEffectivePeerId({ cfg, cwd: process.cwd() }).peerId;
    log("start", { sessionId, transcriptPath, trigger, hasPeer: Boolean(activePeerId) });

    if (isSourceCoolingDown(cfg.baseUrl, { scope: "health", stateDir })) {
      log("skip", { stage: "health_cooldown", baseUrl: cfg.baseUrl });
      noop();
      return;
    }
    const health = await fetchJSONRes("/health", {}, { timeoutMs: resolveHealthTimeoutMs(cfg.timeoutMs) });
    if (!health.ok) {
      if (health.timedOut && !health.budgetExhausted) {
        markSourceCooldown(cfg.baseUrl, { scope: "health", stateDir });
      }
      logError("health_check", "server unreachable");
      noop();
      return;
    }
    clearSourceCooldown(cfg.baseUrl, { scope: "health", stateDir });

    const allTurns = await readTranscriptTurns(transcriptPath);
    const newTurns = allTurns.slice(state.capturedTurnCount);

    log("transcript_parse", {
      totalTurns: allTurns.length,
      previouslyCaptured: state.capturedTurnCount,
      newTurns: newTurns.length,
    });

    if (allTurns.length === 0 && !state.ovSessionId) {
      log("skip", { stage: "nothing_to_commit", reason: "no transcript and no open OV session" });
      noop();
      return;
    }

    if (newTurns.length > 0 && !state.ovSessionId && cfg.captureMode === "keyword" && !hasCaptureKeyword(newTurns)) {
      log("skip", { stage: "capture_mode", reason: "keyword mode without capture trigger" });
      await saveState(state, { cfg });
      noop();
      return;
    }

    if (newTurns.length > 0) {
      const ovSessionId = resolveOvSessionId(state);
      if (!ovSessionId) {
        logError("resolve_ov_session", "failed to derive OV session id for catch-up");
        noop();
        return;
      }
      const added = await appendTurns(ovSessionId, newTurns, state);
      log("appended_catchup", { ovSessionId, added });
      if (added < newTurns.length) {
        logError("append_failed_keep_state", { ovSessionId, attempted: newTurns.length, added });
        await saveState(state, { cfg });
        noop(`pre-compact catch-up append incomplete for ${ovSessionId}; state preserved for retry`);
        return;
      }
    }

    if (!state.ovSessionId) {
      log("skip", { stage: "commit", reason: "no OV session for this codex session" });
      await saveState(state, { cfg });
      noop();
      return;
    }

    const ovSessionId = state.ovSessionId;
    const commit = await fetchJSONRes(
      `/api/v1/sessions/${encodeURIComponent(ovSessionId)}/commit`,
      { method: "POST", body: JSON.stringify({}) },
    );

    // Commit failure handling (see DESIGN.md "Commit failure"): if /commit
    // fails (server unreachable, non-2xx, timeout) we MUST NOT reset
    // ovSessionId — keep state intact so the next sweep / SessionStart can
    // retry. A transient OV outage shouldn't lose a session's memory.
    if (!commit.ok) {
      log("commit", {
        ovSessionId,
        ok: false,
        status: commit.status,
        trace_id: commit.traceId,
        error: commit.error?.message || commit.error?.code,
      });
      await saveState(state, { cfg }); // bumps lastUpdatedAt only, keeps ovSessionId
      noop(
        `pre-compact commit attempted on ${ovSessionId}; result unavailable` +
        `${commit.traceId ? ` (trace_id=${commit.traceId})` : ""} (state preserved for retry)`,
      );
      return;
    }

    const traceId = commit.traceId || commit.result?.trace_id || "";
    log("commit", {
      ovSessionId,
      archived: commit.result?.archived ?? false,
      taskId: commit.result?.task_id,
      status: commit.result?.status,
      trace_id: traceId || undefined,
    });

    // Reset OV session for the post-compact half. Keep capturedTurnCount so
    // we don't re-capture pre-compact turns when Stop fires next.
    state.ovSessionId = null;
    await saveState(state, { cfg });

    noop(
      `OpenViking session ${ovSessionId} is committed` +
      (traceId ? ` (trace_id=${traceId})` : ""),
    );
  }, { deadlineMs: captureDeadlineMs });
}

function hasCaptureKeyword(turns) {
  return turns.some((turn) => /\b(remember|memorize|store|save|capture|note|record)\b|记住|保存|记录|记忆/i.test(turn.text));
}

main().catch((err) => { logError("uncaught", err); noop(err.code === "OV_SESSION_LOCKED" ? err.message : undefined); });
