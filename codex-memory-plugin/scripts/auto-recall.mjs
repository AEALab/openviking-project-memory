#!/usr/bin/env node
// Community modification (2026-11-05): project routing and configurable multi-library reads.

/**
 * Auto-Recall Hook Script for Codex.
 *
 * Triggered by UserPromptSubmit hook.
 * Reads `prompt` from stdin → searches OpenViking → returns recalled memories
 * via `hookSpecificOutput.additionalContext` so Codex injects them into the turn.
 *
 * Codex output schema (codex-rs/hooks/schema/generated/user-prompt-submit.command.output.schema.json):
 *   { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "<text>" } }
 * — `decision: "approve"` is NOT a codex thing; only `decision: "block"` is. So a no-op
 * is just `{}`.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.mjs";
import { assertSessionRoute } from "./session-state.mjs";
import { trySpawnCodex } from "./codex-launch.mjs";
import { createLogger } from "./debug-log.mjs";
import {
  buildCodexExecArgs,
  fallbackRecallCompressorProfile,
  loadCachedRecallCompressorProfile,
  markRecallCompressorRuntimeFailed,
} from "./recall-compressor-profile.mjs";
import { deriveOvSessionId, getStateDir } from "./session-state.mjs";
import {
  buildRecallEndpointBody,
  fetchAssembledContext,
  normalizeContextEntry,
  postRecall,
} from "./shared/recall-core.mjs";
import {
  evaluateRecallGate,
  purifyRecallContext,
  resolveMaxBulletsPerSource,
  saveRecallSessionState,
} from "./shared/recall-guard.mjs";
import { resolveEffectivePeerId } from "./shared/workspace-peer.mjs";
import {
  clearSourceCooldown,
  formatReadSource,
  isSourceCoolingDown,
  loadReadRouting,
  markSourceCooldown,
  readIdentity,
  requestReadJSON,
  resolveHealthTimeoutMs,
} from "./read-routing.mjs";

const cfg = loadConfig();
const { log, logError } = createLogger("auto-recall", cfg);
const effectivePeer = resolveEffectivePeerId({ cfg, cwd: process.cwd() });

let emitted = false;
let activeCompressor = null;
let recallDeadline = null;
const DEFAULT_FINAL_RECALL_CHARS = 6500;

function output(obj, exitAfter = true) {
  if (emitted) return;
  emitted = true;
  if (recallDeadline) clearTimeout(recallDeadline);
  const line = JSON.stringify(obj) + "\n";
  if (exitAfter) {
    process.stdout.write(line, () => process.exit(0));
    return;
  }
  process.stdout.write(line);
}

const effectiveRecallDeadlineMs = (!cfg.recallCompress && !process.env.OPENVIKING_RECALL_TIMEOUT_MS)
  ? Math.min(cfg.recallTimeoutMs, 15000)
  : cfg.recallTimeoutMs;

function wrapRecallContext(additionalContext, { preserveReadSources = false } = {}) {
  const body = sanitizeInjectedText(additionalContext, { preserveReadSources }).trim();
  if (!body) return "";
  return [
    '<openviking-context source="auto-recall" format="digest">',
    body,
    "</openviking-context>",
  ].join("\n");
}

function emit(additionalContext, guardState = null, { preserveReadSources = false } = {}) {
  if (!additionalContext) {
    output({});
    return;
  }
  let wrappedContext = wrapRecallContext(additionalContext, { preserveReadSources });
  if (!wrappedContext) {
    output({});
    return;
  }
  let injectedUris = [];
  if (guardState && guardState.enabled) {
    const purified = purifyRecallContext(wrappedContext, {
      seenUris: new Set(guardState.sessionState.seenUris),
      maxBulletsPerSource: resolveMaxBulletsPerSource(process.env),
    });
    wrappedContext = purified.context;
    injectedUris = purified.injectedUris;
    if (guardState.sessionId) {
      saveRecallSessionState(guardState.stateDir, guardState.sessionId, {
        lastPromptHash: guardState.promptHash,
        recalledOnce: true,
        seenUris: [...guardState.sessionState.seenUris, ...injectedUris],
      });
    }
    if (!wrappedContext) {
      output({});
      return;
    }
  }
  output({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: wrappedContext,
    },
  });
}

recallDeadline = setTimeout(() => {
  logError("recall_timeout", `timed out after ${effectiveRecallDeadlineMs}ms`);
  try {
    activeCompressor?.kill("SIGKILL");
  } catch { /* best effort */ }
  output({}, true);
}, effectiveRecallDeadlineMs);
recallDeadline.unref?.();

async function fetchJSON(path, init = {}, options = {}, source = null) {
  if (source) {
    const remainingMs = source.deadline - Date.now();
    if (remainingMs <= 0) return { ok: false, status: 0, timedOut: true, budgetExhausted: true };
    const requestedTimeoutMs = Math.max(200, Number(options.timeoutMs) || source.config.timeoutMs);
    const effectiveTimeoutMs = Math.max(1, Math.min(requestedTimeoutMs, remainingMs));
    const clippedByBudget = effectiveTimeoutMs < Math.floor(requestedTimeoutMs * 0.75);
    const res = await requestReadJSON(source, path, init, {
      ...options,
      timeoutMs: effectiveTimeoutMs,
      actorPeerId: options.actorPeerId ?? resolveEffectivePeerId({ cfg: source.config, cwd: process.cwd() }).peerId,
    });
    if (res.timedOut && clippedByBudget) res.budgetExhausted = true;
    return res;
  }
  const requestedTimeoutMs = Math.max(200, Number(options.timeoutMs) || cfg.timeoutMs);
  const remainingMs = Number.isFinite(options.deadline) ? options.deadline - Date.now() : Infinity;
  if (remainingMs <= 0) return { ok: false, status: 0, timedOut: true, budgetExhausted: true };
  const effectiveTimeoutMs = Math.max(1, Math.min(requestedTimeoutMs, remainingMs));
  const clippedByBudget = effectiveTimeoutMs < Math.floor(requestedTimeoutMs * 0.75);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    effectiveTimeoutMs,
  );
  try {
    const headers = { "Content-Type": "application/json" };
    if (cfg.apiKey) {
      headers["Authorization"] = `Bearer ${cfg.apiKey}`;
      headers["X-API-Key"] = cfg.apiKey;
    }
    if (cfg.sendIdentityHeaders && cfg.account) headers["X-OpenViking-Account"] = cfg.account;
    if (cfg.sendIdentityHeaders && cfg.user) headers["X-OpenViking-User"] = cfg.user;
    if (effectivePeer.peerId) headers["X-OpenViking-Actor-Peer"] = effectivePeer.peerId;
    if (cfg.userAgent) headers["User-Agent"] = cfg.userAgent;
    const res = await fetch(`${cfg.baseUrl}${path}`, { ...init, headers, signal: controller.signal, redirect: "error" });
    const body = await res.json().catch(() => null);
    if (!body) return { ok: false, status: res.status };
    if (!res.ok || body.status === "error") {
      return { ok: false, status: res.status, error: body.error || body };
    }
    return { ok: true, result: body.result ?? body };
  } catch {
    const timedOut = Boolean(controller.signal.aborted);
    return {
      ok: false,
      status: 0,
      timedOut,
      ...(timedOut && clippedByBudget ? { budgetExhausted: true } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function clampScore(v) {
  if (typeof v !== "number" || Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

const PREFERENCE_QUERY_RE = /prefer|preference|favorite|favourite|like|偏好|喜欢|爱好|更倾向/i;
const TEMPORAL_QUERY_RE = /when|what time|date|day|month|year|yesterday|today|tomorrow|last|next|什么时候|何时|哪天|几月|几年|昨天|今天|明天/i;
const QUERY_TOKEN_RE = /[a-z0-9一-龥]{2,}/gi;
const STOPWORDS = new Set([
  "what", "when", "where", "which", "who", "whom", "whose", "why", "how", "did", "does",
  "is", "are", "was", "were", "the", "and", "for", "with", "from", "that", "this", "your", "you",
]);

function buildQueryProfile(query) {
  const text = query.trim();
  const allTokens = text.toLowerCase().match(QUERY_TOKEN_RE) || [];
  const tokens = allTokens.filter((t) => !STOPWORDS.has(t));
  return {
    tokens,
    wantsPreference: PREFERENCE_QUERY_RE.test(text),
    wantsTemporal: TEMPORAL_QUERY_RE.test(text),
  };
}

function lexicalOverlapBoost(tokens, text) {
  if (tokens.length === 0 || !text) return 0;
  const haystack = ` ${text.toLowerCase()} `;
  let matched = 0;
  for (const token of tokens.slice(0, 8)) {
    if (haystack.includes(token)) matched += 1;
  }
  return Math.min(0.2, (matched / Math.min(tokens.length, 4)) * 0.2);
}

function getRankingBreakdown(item, profile) {
  const base = clampScore(item.score);
  const abstract = (item.abstract || item.overview || "").trim();
  const cat = (item.category || "").toLowerCase();
  const uri = item.uri.toLowerCase();
  const leafBoost = (item.level === 2 || uri.endsWith(".md")) ? 0.12 : 0;
  const eventBoost = profile.wantsTemporal && (cat === "events" || uri.includes("/events/")) ? 0.1 : 0;
  const prefBoost = profile.wantsPreference && (cat === "preferences" || uri.includes("/preferences/")) ? 0.08 : 0;
  const overlapBoost = lexicalOverlapBoost(profile.tokens, `${item.uri} ${abstract}`);
  return {
    baseScore: base,
    leafBoost,
    eventBoost,
    prefBoost,
    overlapBoost,
    finalScore: base + leafBoost + eventBoost + prefBoost + overlapBoost,
  };
}

function rankForInjection(item, profile) {
  return getRankingBreakdown(item, profile).finalScore;
}

function dedupeByAbstract(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = (item.abstract || item.overview || "").trim().toLowerCase() || item.uri;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pickMemories(items, limit, queryText) {
  if (items.length === 0 || limit <= 0) return [];
  const profile = buildQueryProfile(queryText);
  const sorted = [...items].sort((a, b) => rankForInjection(b, profile) - rankForInjection(a, profile));
  const deduped = dedupeByAbstract(sorted);
  const leaves = deduped.filter((m) => m.level === 2 || m.uri.endsWith(".md"));
  if (leaves.length >= limit) return leaves.slice(0, limit);
  const picked = [...leaves];
  const used = new Set(picked.map((m) => m.uri));
  for (const item of deduped) {
    if (picked.length >= limit) break;
    if (used.has(item.uri)) continue;
    picked.push(item);
  }
  return picked;
}

function postProcess(items, limit, threshold) {
  const seen = new Set();
  const sorted = [...items].sort((a, b) => clampScore(b.score) - clampScore(a.score));
  const result = [];
  for (const item of sorted) {
    if (item.level !== 2) continue;
    if (clampScore(item.score) < threshold) continue;
    const cat = (item.category || "").toLowerCase() || "unknown";
    const abs = (item.abstract || item.overview || "").trim().toLowerCase();
    const key = abs ? `${cat}:${abs}` : `uri:${item.uri}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

async function searchScope(query, targetUri, limit, bucket = "memories", sessionId = null, source = null) {
  const body = { query, target_uri: targetUri, limit, score_threshold: 0 };
  if (sessionId) body.session_id = sessionId;
  const result = await fetchJSON("/api/v1/search/search", {
    method: "POST",
    body: JSON.stringify(body),
  }, {}, source);
  return result.ok ? (result.result?.[bucket] || []) : [];
}

// Candidate target URIs for a bucket, most-specific first. In trusted mode a
// user's memories live under viking://user/<user>/<bucket>; in api_key mode the
// configured user may be unknown, so the viking://~ home alias lets the server
// resolve the authenticated caller's own space. Trying the user-scoped path
// first with the home alias as a fallback recalls correctly in both modes.
// De-duped so a missing/blank user never doubles the request count.
function userScopedTargets(kind, config = cfg) {
  const suffix = kind.replace(/^\/+/, "");
  const targets = [`viking://~/${suffix}`];
  if (config.user) {
    targets.unshift(`viking://user/${config.user}/${suffix}`);
  }
  return [...new Set(targets)];
}

// Two-phase, short-circuiting search over the candidate targets:
//   1) a session-scoped pass (uses OpenViking's session-aware planner);
//   2) only if the entire session pass is empty, a single session-independent
//      pass (the planner can legitimately decide that no extra context is
//      needed for this session, but auto-recall still needs a memory lookup).
// Each phase stops at the first non-empty target, so a warm user costs one
// request and the worst case is bounded by (targets x 2) — instead of running
// a per-target session+fallback for every target.
async function searchBucket(query, targetUris, limit, bucket, sessionId = null, source = null) {
  for (const targetUri of targetUris) {
    const items = await searchScope(query, targetUri, limit, bucket, sessionId, source);
    if (items.length > 0) return items;
  }
  if (!sessionId) return [];
  for (const targetUri of targetUris) {
    const items = await searchScope(query, targetUri, limit, bucket, null, source);
    if (items.length > 0) return items;
  }
  return [];
}

async function searchAll(query, limit, sessionId = null, source = null) {
  const config = source?.config || cfg;
  const [userMems, userSkills] = await Promise.all([
    searchBucket(query, userScopedTargets("memories", config), limit, "memories", sessionId, source),
    searchBucket(query, userScopedTargets("skills", config), limit, "skills", sessionId, source),
  ]);
  log("search_complete", { scope: "user", rawCount: userMems.length, topScores: userMems.slice(0, 3).map((m) => m.score) });
  log("search_complete", { scope: "skills", rawCount: userSkills.length, topScores: userSkills.slice(0, 3).map((m) => m.score) });
  const all = [...userMems, ...userSkills];
  const seen = new Set();
  return all.filter((m) => {
    if (seen.has(m.uri)) return false;
    seen.add(m.uri);
    return true;
  });
}

function resolveRecallSessionId(codexSessionId) {
  if (!codexSessionId) return null;
  // Derive directly: the OV session id is deterministic (cx-<safe-id>), so
  // recall does not need to read plugin state. This keeps the recall hook
  // crash-free even if the state file is corrupt/missing, and stays in sync
  // with capture, which now also derives cx-* unconditionally.
  return deriveOvSessionId(codexSessionId);
}

async function readMemoryContent(uri, source = null) {
  try {
    const result = await fetchJSON(`/api/v1/content/read?uri=${encodeURIComponent(uri)}`, {}, {}, source);
    if (result.ok && typeof result.result === "string" && result.result.trim()) return result.result.trim();
  } catch { /* fallback */ }
  return null;
}

function assembledToRecallResult(rendered, entries) {
  const items = entries
    .map(normalizeContextEntry)
    .map((entry) => ({ ...entry, score: clampScore(entry.score) }))
    .filter((entry) => entry.uri && entry.text);
  const context = rendered
    ? [
        "OpenViking memory digest:",
        rendered,
        "",
        "More detail: use the OpenViking MCP recall/read/search tools with cited viking:// URIs if needed.",
      ].join("\n")
    : "";
  return { context, items };
}

function parseEnvExcludeUris(env = process.env) {
  const raw = String(env.OPENVIKING_RECALL_EXCLUDE_URIS || "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u) => typeof u === "string" && u.trim()) : [];
  } catch {
    return [];
  }
}

function resolveExcludeUrisForSource(seenUris, sourceName = "") {
  const out = [];
  const seen = new Set();
  for (const entry of seenUris || []) {
    const value = String(entry || "").trim();
    if (!value) continue;
    let uri = "";
    if (value.startsWith("viking://")) {
      uri = value;
    } else {
      const idx = value.indexOf(":viking://");
      if (idx > 0) {
        const prefix = value.slice(0, idx);
        if (!sourceName || prefix === sourceName || prefix === "default") {
          uri = value.slice(idx + 1);
        }
      }
    }
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      out.push(uri);
    }
  }
  return out;
}

async function recallViaServerAssembly(
  query,
  ovSessionId = "",
  source = null,
  { onTimeout, remainingMs, deadline, excludeUris = [] } = {},
) {
  const budgetRemainingMs = Number.isFinite(remainingMs)
    ? remainingMs
    : (Number.isFinite(deadline) ? deadline - Date.now() : Infinity);
  if (budgetRemainingMs <= 0) {
    return { context: "", items: [], timedOut: true };
  }

  const config = source?.config || cfg;
  const peerId = source
    ? resolveEffectivePeerId({ cfg: config, cwd: process.cwd() }).peerId
    : effectivePeer.peerId;
  let timedOut = false;
  const baseRequest = source
    ? (path, init, options) => fetchJSON(path, init, options, source)
    : (path, init, options) => fetchJSON(path, init, { ...options, deadline });
  const request = async (path, init, options) => {
    const res = await baseRequest(path, init, options);
    if (res?.timedOut) {
      timedOut = true;
      if (!res.budgetExhausted) {
        onTimeout?.();
      }
    }
    return res;
  };
  const maxInputChars = config.recallCompress
    ? config.recallCompressMaxInputChars
    : DEFAULT_FINAL_RECALL_CHARS;
  const assembleCfg = {
    ...config,
    // Local compression happens below, so ask the server for the assembled
    // block only. The server budget stays independent from the compressor's
    // input-character ceiling.
    recallRewrite: "off",
  };
  if (Number.isFinite(budgetRemainingMs) && budgetRemainingMs < 7000) {
    assembleCfg.recallQueryExpansion = "off";
    assembleCfg.recallQueryExpansionConfigured = true;
  }
  const legacyCachePath = source ? join(
    process.env.OPENVIKING_STATE_DIR || getStateDir(cfg),
    `context-face-${createHash("sha256").update(readIdentity(config)).digest("hex").slice(0, 16)}.json`,
  ) : undefined;

  const assembled = await fetchAssembledContext(request, assembleCfg, query, {
    actorPeerId: peerId,
    sessionId: ovSessionId,
    excludeUris,
    legacyCachePath,
    log,
  });
  if (assembled) {
    return assembledToRecallResult(assembled.rendered, assembled.entries);
  }
  if (timedOut) {
    return { context: "", items: [], timedOut: true };
  }

  const body = buildRecallEndpointBody(config);
  body.query = query;
  body.max_chars = maxInputChars;
  const result = await postRecall(request, body, { actorPeerId: peerId, log });
  if (!result.ok) {
    log("recall_endpoint_fallback", { status: result.status || 0 });
    if (timedOut || result.timedOut) {
      return { context: "", items: [], timedOut: true };
    }
    return null;
  }
  return assembledToRecallResult(
    String(result.result?.rendered || "").trim(),
    Array.isArray(result.result?.entries) ? result.result.entries : [],
  );
}

function truncateText(text, maxChars) {
  const value = String(text || "").trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 20)).trimEnd()}\n[truncated]`;
}

function sanitizeInjectedText(text, { preserveReadSources = false } = {}) {
  let value = String(text || "")
    .replace(/<\/?relevant-memor(?:y|ies)\b[^>]*>/gi, "legacy memory wrapper")
    .replace(/<\/?openviking-context\b[^>]*>/gi, "openviking context marker");
  if (!preserveReadSources) {
    value = value.replace(/<\/?openviking-read-source\b[^>]*>/gi, "openviking read source marker");
  }
  return value;
}

function isNoRelevantMemory(text) {
  const value = String(text || "")
    .trim()
    .replace(/^openviking memory digest:\s*/i, "")
    .trim();
  return !value || /^NO_RELEVANT_MEMORY\.?$/i.test(value) || /^no (?:directly )?relevant memor(?:y|ies)\.?$/i.test(value);
}

function hasDigestSignal(text) {
  const body = String(text || "").replace(/^openviking memory digest:\s*/i, "").trim();
  return /(^|\n)\s*[-*]\s+\S/.test(body) || /\bviking:\/\//i.test(body);
}

function appendMcpRetrievalHint(text) {
  const value = String(text || "").trim();
  if (!/\bviking:\/\//i.test(value) || /OpenViking MCP/i.test(value)) return value;
  return `${value}\n\nMore detail: use the OpenViking MCP read/search tools with the cited viking:// URI if needed.`;
}

function isUriOnlyStub(item) {
  const uri = String(item?.uri || "").trim();
  const text = String(item?.text || "").trim();
  if (!text) return true;
  if (uri && text === uri) return true;
  const detail = String(item?.detail || "").trim().toLowerCase();
  if (detail === "uri" && (!text || text === uri || /^viking:\/\/\S+$/i.test(text))) return true;
  return false;
}

function fallbackDigest(items) {
  const lines = (items || [])
    .filter((item) => !isUriOnlyStub(item))
    .slice(0, cfg.recallCompressMaxBullets)
    .map((item) => {
      const text = sanitizeInjectedText(truncateText(item.text, 260)).replace(/\s+/g, " ");
      return `- [${item.category || "memory"}] ${text} (${item.uri})`;
    });
  return lines.length > 0 ? appendMcpRetrievalHint(`OpenViking memory digest:\n${lines.join("\n")}`) : "";
}

function normalizeCompressedContext(text) {
  let value = String(text || "").trim();
  if (!value) return "";
  value = value.replace(/^```(?:text|markdown)?\s*/i, "").replace(/\s*```$/i, "").trim();
  value = sanitizeInjectedText(value);
  if (isNoRelevantMemory(value)) return "";
  if (!value.toLowerCase().startsWith("openviking memory digest:")) {
    value = `OpenViking memory digest:\n${value}`;
  }
  if (!hasDigestSignal(value)) return "";
  return truncateText(appendMcpRetrievalHint(value), 4000);
}

async function getRecallCompressorProfile() {
  const cached = await loadCachedRecallCompressorProfile(cfg);
  if (cached) return cached;
  const fallback = fallbackRecallCompressorProfile(cfg);
  log("compress_profile_cache_miss", fallback);
  return fallback;
}

async function runCodexCompressor(prompt, profile) {
  const tmp = await mkdtemp(join(tmpdir(), "ov-recall-compress-"));
  const outputPath = join(tmp, "last-message.txt");
  const args = buildCodexExecArgs(profile, outputPath, cfg);

  try {
    return await new Promise((resolve) => {
      const env = {
        ...process.env,
        OPENVIKING_AUTO_RECALL: "0",
        OPENVIKING_AUTO_CAPTURE: "0",
        OPENVIKING_RECALL_COMPRESS: "0",
      };
      let child = null;
      let timer = null;
      let done = false;
      let timedOut = false;
      let stderr = "";
      const finish = (value, { runtimeFailed = false } = {}) => {
        if (done) return;
        done = true;
        if (activeCompressor === child) activeCompressor = null;
        clearTimeout(timer);
        if (runtimeFailed) {
          // Mark the profile as runtime_failed so subsequent UPS calls in
          // this same codex session skip compress (avoids burning
          // ~recallCompressTimeoutMs per turn on a guaranteed-to-fail
          // spawn). Next SessionStart's cache-first detect treats this
          // marker as a cache miss and re-resolves against the current
          // catalogue, so a transient failure self-recovers across codex
          // restarts. Best-effort write; failure is non-fatal.
          markRecallCompressorRuntimeFailed(cfg, { failedModel: profile.model || "" })
            .catch(() => {});
        }
        resolve(value);
      };
      const launch = trySpawnCodex(args, { env, stdio: ["pipe", "ignore", "pipe"] });
      if (launch.error) {
        logError("compress_spawn", launch.error);
        finish(null, { runtimeFailed: true });
        return;
      }
      child = launch.child;
      activeCompressor = child;
      timer = setTimeout(() => {
        timedOut = true;
        logError("compress_timeout", `timed out after ${cfg.recallCompressTimeoutMs}ms`);
        try {
          child.kill("SIGKILL");
        } catch { /* best effort */ }
      }, cfg.recallCompressTimeoutMs);

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 4000) stderr = stderr.slice(-4000);
      });
      child.on("error", (err) => {
        logError("compress_spawn", err);
        finish(null, { runtimeFailed: true });
      });
      child.on("close", async (code) => {
        if (timedOut) {
          finish(null, { runtimeFailed: true });
          return;
        }
        if (code !== 0) {
          logError("compress_exit", {
            profile,
            error: stderr.trim().slice(-1000) || `codex exited ${code}`,
          });
          finish(null, { runtimeFailed: true });
          return;
        }
        try {
          finish(await readFile(outputPath, "utf-8"));
        } catch (err) {
          logError("compress_read", err);
          finish(null, { runtimeFailed: true });
        }
      });
      child.stdin.end(prompt);
    });
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function compressMemoryContext(userPrompt, items) {
  if (!cfg.recallCompress) return null;
  const profile = await getRecallCompressorProfile();
  if (!profile.enabled) {
    log("compress_skip", { reason: "profile disabled", profile });
    return null;
  }
  const perItemChars = Math.max(500, Math.floor(cfg.recallCompressMaxInputChars / Math.max(1, items.length)));
  const payload = {
    user_prompt: userPrompt,
    max_bullets: cfg.recallCompressMaxBullets,
    memories: items.map((item) => ({
      uri: item.uri,
      category: item.category || "memory",
      score: item.score,
      text: truncateText(item.text, perItemChars),
    })),
  };
  const prompt = `You are a memory relevance compressor for a Codex UserPromptSubmit hook.

Task:
- Keep only memories directly useful for answering the user's current prompt.
- Drop stale, generic, duplicate, merely adjacent, or operationally unrelated memories.
- Compress to at most ${cfg.recallCompressMaxBullets} short bullets.
- Preserve concrete facts, dates, paths, repo names, commands, and user preferences.
- Include the source viking:// URI when the agent may need to inspect more detail.
- If the answer needs detail beyond the bullet, say to use OpenViking MCP read/search with the cited viking:// URI if needed.
- Do not include XML/HTML wrappers.
- Do not mention that you filtered memories.
- Output either "OpenViking memory digest:" followed by useful bullets, or exactly: NO_RELEVANT_MEMORY.
- If no memory is directly useful, output exactly: NO_RELEVANT_MEMORY.

Input JSON:
${JSON.stringify(payload, null, 2)}
`;
  const raw = await runCodexCompressor(prompt, profile);
  if (raw === null) return null;
  const compressed = normalizeCompressedContext(raw);
  log("compressed", { inputCount: items.length, chars: compressed.length, profile });
  return compressed;
}

async function readRankedMemories(userPrompt, recallSessionId, source = null) {
  const config = source?.config || cfg;
  const candidateLimit = Math.max(config.recallLimit * 4, 20);
  const allMemories = await searchAll(userPrompt, candidateLimit, recallSessionId, source);
  const processed = postProcess(allMemories, candidateLimit, config.scoreThreshold);
  log("post_process", { beforeCount: allMemories.length, afterCount: processed.length });
  const profile = buildQueryProfile(userPrompt);
  const ranked = [...processed]
    .map((item) => ({ item, breakdown: getRankingBreakdown(item, profile) }))
    .sort((a, b) => b.breakdown.finalScore - a.breakdown.finalScore);
  if (config.logRankingDetails) {
    for (const entry of ranked) log("ranking_detail", { uri: entry.item.uri, ...entry.breakdown });
  } else {
    log("ranking_summary", {
      candidateCount: processed.length,
      topCandidates: ranked.slice(0, 5).map((entry) => ({ uri: entry.item.uri, finalScore: entry.breakdown.finalScore })),
    });
  }
  const memories = pickMemories(processed, config.recallLimit, userPrompt);
  log("picked", { pickedCount: memories.length, uris: memories.map((m) => m.uri) });
  return Promise.all(memories.map(async (item) => {
    let text = (item.abstract || item.overview || item.uri).trim();
    if (item.level === 2) {
      const content = await readMemoryContent(item.uri, source);
      if (content) text = content;
    }
    return { uri: item.uri, category: item.category || "memory", score: clampScore(item.score), text };
  }));
}

async function combinedRecall(userPrompt, recallSessionId, sources, stateDir, seenUris = []) {
  const effectiveBudgetMs = process.env.OPENVIKING_RECALL_TIMEOUT_MS
    ? cfg.recallTimeoutMs
    : Math.min(cfg.recallTimeoutMs, 12000);
  const effectiveSourceTimeoutMs = process.env.OPENVIKING_TIMEOUT_MS
    ? cfg.timeoutMs
    : Math.min(cfg.timeoutMs, 8000);
  const healthTimeoutMs = resolveHealthTimeoutMs(effectiveSourceTimeoutMs);
  const deadline = Date.now() + Math.max(1000, effectiveBudgetMs - 500);
  const results = await Promise.all(sources.map(async (configuredSource) => {
    if (isSourceCoolingDown(configuredSource.config.baseUrl, { scope: "search", stateDir })) {
      log("read_source_cooldown_skip", { source: configuredSource.name });
      return null;
    }
    const source = {
      ...configuredSource,
      config: {
        ...configuredSource.config,
        timeoutMs: Math.min(configuredSource.config.timeoutMs, effectiveSourceTimeoutMs),
      },
      deadline,
    };
    try {
      const health = await fetchJSON("/health", {}, { timeoutMs: healthTimeoutMs }, source);
      if (!health.ok) {
        if (health.timedOut && !health.budgetExhausted) {
          markSourceCooldown(configuredSource.config.baseUrl, { scope: "health", stateDir });
        }
        return null;
      }
      clearSourceCooldown(configuredSource.config.baseUrl, { scope: "health", stateDir });
      const sessionId = source.primary ? recallSessionId : null;
      const remainingMs = deadline - Date.now();
      const excludeUris = resolveExcludeUrisForSource(seenUris, configuredSource.name);
      const endpoint = await recallViaServerAssembly(userPrompt, sessionId || "", source, {
        remainingMs,
        deadline,
        excludeUris,
        onTimeout: () => markSourceCooldown(configuredSource.config.baseUrl, { scope: "search", stateDir }),
      });
      if (endpoint?.timedOut) return null;
      if (endpoint !== null) {
        clearSourceCooldown(configuredSource.config.baseUrl, { scope: "search", stateDir });
      }
      const items = endpoint === null
        ? await readRankedMemories(userPrompt, sessionId, source)
        : endpoint.items;
      // shortcut: combined reads use deterministic digests to preserve provenance; enable compression when it can retain source labels.
      const context = items.length ? fallbackDigest(items) : endpoint?.context || "";
      return context ? { source, context } : null;
    } catch (error) {
      logError("read_source", { source: source.name, error: String(error?.message || error) });
      return null;
    }
  }));
  const available = results.filter(Boolean);
  if (!available.length) return "";
  // Reserve the outer envelope and a complete source wrapper for every result.
  const overhead = available.reduce((n, item) => n + formatReadSource(item.source.name, "x").length + 1, 200);
  const perSourceChars = Math.max(0, Math.floor((DEFAULT_FINAL_RECALL_CHARS - overhead) / available.length));
  return available.map(({ source, context }) =>
    formatReadSource(source.name, truncateText(context, perSourceChars)),
  ).join("\n\n");
}

async function main() {
  if (!cfg.autoRecall) {
    log("skip", { stage: "init", reason: "autoRecall disabled" });
    emit();
    return;
  }

  let input;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    log("skip", { stage: "stdin_parse", reason: "invalid input" });
    emit();
    return;
  }

  const userPrompt = (input.prompt || "").trim();
  const codexSessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
  if (codexSessionId) assertSessionRoute(codexSessionId, cfg);
  const recallSessionId = resolveRecallSessionId(codexSessionId);
  log("start", {
    codexSessionId: codexSessionId || null,
    recallSessionId,
    query: userPrompt.slice(0, 200),
    queryLength: userPrompt.length,
    config: {
      recallLimit: cfg.recallLimit,
      scoreThreshold: cfg.scoreThreshold,
      peerSource: effectivePeer.source,
      recallPeerScope: cfg.recallPeerScope,
    },
  });

  if (!userPrompt || userPrompt.length < cfg.minQueryLength) {
    log("skip", { stage: "query_check", reason: "query too short or empty" });
    emit();
    return;
  }

  const routing = loadReadRouting(cfg);
  const stateDir = getStateDir(cfg);

  const guardBypassed = process.env.OPENVIKING_RECALL_GUARD_BYPASS === "1";
  let guardState = null;
  if (!guardBypassed) {
    const gate = evaluateRecallGate({
      prompt: userPrompt,
      sessionId: codexSessionId,
      stateDir,
      env: process.env,
    });
    if (!gate.allowed) {
      log("skip", { stage: "recall_guard", reason: gate.reason, recallMode: gate.recallMode });
      emit();
      return;
    }
    guardState = {
      enabled: true,
      stateDir,
      sessionId: codexSessionId,
      promptHash: gate.promptHash,
      sessionState: gate.sessionState,
    };
  }

  const allSeenUris = [
    ...(guardState?.sessionState?.seenUris || []),
    ...parseEnvExcludeUris(process.env),
  ];

  if (routing.mode === "combined") {
    emit(
      await combinedRecall(userPrompt, recallSessionId, routing.sources, stateDir, allSeenUris),
      guardState,
      { preserveReadSources: true },
    );
    return;
  }

  if (isSourceCoolingDown(cfg.baseUrl, { scope: "search", stateDir })) {
    log("skip", { stage: "source_cooldown", baseUrl: cfg.baseUrl });
    emit();
    return;
  }

  const singleDeadline = Date.now() + Math.max(1000, effectiveRecallDeadlineMs - 500);
  const health = await fetchJSON(
    "/health",
    {},
    { timeoutMs: resolveHealthTimeoutMs(cfg.timeoutMs), deadline: singleDeadline },
  );
  if (!health.ok) {
    if (health.timedOut && !health.budgetExhausted) {
      markSourceCooldown(cfg.baseUrl, { scope: "health", stateDir });
    }
    logError("health_check", "server unreachable or unhealthy");
    emit();
    return;
  }
  clearSourceCooldown(cfg.baseUrl, { scope: "health", stateDir });

  const endpointRecall = await recallViaServerAssembly(userPrompt, recallSessionId || "", null, {
    remainingMs: singleDeadline - Date.now(),
    deadline: singleDeadline,
    excludeUris: resolveExcludeUrisForSource(allSeenUris, ""),
    onTimeout: () => markSourceCooldown(cfg.baseUrl, { scope: "search", stateDir }),
  });
  if (endpointRecall?.timedOut) {
    log("skip", { stage: "recall_endpoint", reason: "timed out" });
    emit();
    return;
  }
  if (endpointRecall !== null) {
    clearSourceCooldown(cfg.baseUrl, { scope: "search", stateDir });
    if (!endpointRecall.context && endpointRecall.items.length === 0) {
      log("skip", { stage: "recall_endpoint", reason: "no results" });
      emit();
      return;
    }
    const compressedContext = endpointRecall.items.length > 0
      ? await compressMemoryContext(userPrompt, endpointRecall.items)
      : null;
    const endpointFallback = cfg.recallCompress && endpointRecall.items.length > 0
      ? fallbackDigest(endpointRecall.items)
      : endpointRecall.context;
    const memoryContext = compressedContext === null
      ? endpointFallback
      : compressedContext;
    if (!memoryContext) {
      log("skip", { stage: "recall_endpoint", reason: "compressor found no relevant memory" });
      emit();
      return;
    }
    log("recall_endpoint", {
      chars: memoryContext.length,
      compressed: compressedContext !== null,
      entryCount: endpointRecall.items.length,
    });
    emit(memoryContext, guardState);
    return;
  }

  const memoryItems = await readRankedMemories(userPrompt, recallSessionId);
  if (memoryItems.length === 0) {
    emit();
    return;
  }

  const compressedContext = await compressMemoryContext(userPrompt, memoryItems);
  const memoryContext = compressedContext === null ? fallbackDigest(memoryItems) : compressedContext;

  emit(memoryContext, guardState);
}

main().catch((err) => { logError("uncaught", err); emit(); });
