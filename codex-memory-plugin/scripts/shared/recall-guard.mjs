// Community modification (2026-12-17): shared recall gating, digest purification,
// cross-turn URI deduplication, and 30-day stale state pruning across Codex,
// Antigravity, and Claude Code harnesses.

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_PRUNE_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_SEEN_URIS = 120;
const DELEGATED_TASK_WAKEUP_RE = /^Delegated task\s+\S+[\s\S]*\[(completed|failed|cancelled)\]/i;

const STRONG_RECALL_SIGNAL_RE = new RegExp(
  [
    "viking://",
    "https?://",
    "#\\d+",
    "\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b",
    "(?:^|\\s|[\"'`(])(?:~?/|\\.{1,2}/)\\S+",
    "\\.[a-z]{2,5}\\b",
    "上次|之前|以前|历史|记忆|偏好|习惯|规则|规定|原则|配置|服务器|环境|端口|权限|账号|密码|部署|数据库|仓库|分支|迁移|报错|异常|超时",
    "\\b(?:key|token|remember|memory|previous|last\\s+time|prefer|history|config|server|deploy|issue|mr|pr|port|db|sql|ssh|env|gitlab|docker)\\b",
  ].join("|"),
  "i",
);

const EN_LOW_SIGNAL_RE = /^(?:ok(?:ay)?|yes|no|y|n|yep|yup|nope|sure|fine|good|great|nice|cool|thanks|thank\s+you|thx|got\s+it|understood|lgtm|approved|continue|proceed|go(?:\s+ahead)?|next|done|retry|try\s+again|do\s+it|fix\s+it|check\s+it|test\s+it|yes\s+do\s+it|ok\s+go\s+ahead|looks\s+good)$/i;

const ZH_LOW_SIGNAL_RE = /^(?:(?:好的|好吧|好|行吧|行|可以的|可以|嗯嗯|嗯|明白了|明白|收到|知道了|了解|谢谢|多谢|感谢|继续吧|继续|开始吧|开始|执行吧|执行|确认|同意|没问题|就这样|按这个来|按你说的来|重试|再试一次|试试看|试试|再试试看|再试试|你再看看|再看看|看看|修改吧|改吧|修复吧|修吧|下一步){1,3}|(?:已经(?:执行|完成|改好|修好|弄好|处理|装好|移除|重启|刷新)了?(?:你?再?看看)?)|(?:(?:你|请|帮我|直接|顺便|先|再)?(?:可以|能|帮忙)?(?:优化|修改|改|修复|修|看|检查|验证|测试|试|执行|处理|调整)(?:并|并且|和)?(?:验证|测试|看看|一下|下|看看吧|试试|吧)?){1,2}|(?:(?:本地)?服务)?(?:启动|起来|好了|生效|可以)了吗)$/;

const EXPLICIT_RECALL_INTENT_RE = new RegExp(
  [
    "viking://",
    "#\\d+",
    "\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b",
    "上次|历史|记忆|记得|偏好|习惯|规则|规范|约定|配置|服务器|生产环境|正式环境|测试环境|环境|端口|权限|账号|密码|部署|数据库|仓库|迁移",
    "\\b(?:remember|memory|previous|last\\s+time|earlier|prefer|preference|history|config|configuration|server|deploy|deployment|production|permission|credential|token|key|gitlab|github|docker|ssh|env|mr|pr|issue|port|database|postgres|postgresql|mysql|redis)\\b",
  ].join("|"),
  "i",
);

/**
 * Return true when a user prompt is a short generic acknowledgement,
 * continuation, or low-information follow-up that should not spend recall
 * latency or pollute context with unrelated memories.
 */
export function isLowSignalRecallPrompt(rawPrompt) {
  const prompt = String(rawPrompt || "").trim();
  if (!prompt) return true;
  if (DELEGATED_TASK_WAKEUP_RE.test(prompt)) return true;
  if (STRONG_RECALL_SIGNAL_RE.test(prompt)) return false;

  const compact = prompt
    .replace(/[\s,，.。!！?？;；:：、~～`'"“”‘’()（）\[\]【】]+/g, " ")
    .trim();
  if (!compact) return true;

  if (EN_LOW_SIGNAL_RE.test(compact)) return true;

  const noSpaces = compact.replace(/\s+/g, "");
  if (noSpaces.length <= 18 && ZH_LOW_SIGNAL_RE.test(noSpaces)) return true;

  // Very short CJK-only utterances without Latin identifiers or numbers (e.g. "好", "继续", "看下")
  if (noSpaces.length <= 3 && !/[a-z0-9]/i.test(noSpaces)) return true;

  return false;
}

/**
 * Return true when a Turn 2+ prompt expresses an explicit cross-session recall
 * need (history, preferences, environment/infra config, repo/issue/MR, etc.).
 */
export function hasExplicitRecallIntent(rawPrompt) {
  const prompt = String(rawPrompt || "").trim();
  if (!prompt) return false;
  return EXPLICIT_RECALL_INTENT_RE.test(prompt);
}

const USER_ROOT_OR_BUCKET_RE = /^viking:\/\/(?:~|user\/[^/]+)(?:\/(?:memories|resources|skills|privacy))?$/i;

/**
 * Non-leaf directory URIs and overview/abstract stubs add boilerplate noise
 * (e.g. `viking://user/wuhao`, `.../resources`, `.../skills`, `.../2026/12/17`).
 * External resources (e.g. `viking://resources/<doc>`) are preserved.
 */
export function isBoilerplateMemoryUri(uri) {
  const value = String(uri || "").trim().toLowerCase();
  if (!value.startsWith("viking://")) return false;
  const clean = value.replace(/[/?#]+$/, "");
  if (USER_ROOT_OR_BUCKET_RE.test(clean)) return true;
  if (clean.endsWith("/.overview.md") || clean.endsWith("/.abstract.md")) return true;
  if (clean.includes("/memories/") && !clean.endsWith(".md")) return true;
  return false;
}

function extractBulletUri(line) {
  const trailing = line.match(/\((viking:\/\/[^)\s]+)\)\s*$/i);
  if (trailing) return trailing[1];
  const any = line.match(/(viking:\/\/[^\s)]+)/i);
  return any ? any[1] : "";
}

function isUriOnlyBullet(line, uri) {
  if (!uri) return false;
  const withoutPrefix = String(line || "").replace(/^\s*[-*]\s+\[[^\]]*\]\s*/, "").trim();
  const withoutTrailingUri = withoutPrefix.replace(/\s*\(viking:\/\/[^)\s]+\)\s*$/i, "").trim();
  if (!withoutTrailingUri) return true;
  return withoutTrailingUri.toLowerCase() === uri.toLowerCase()
    || /^viking:\/\/\S+$/i.test(withoutTrailingUri);
}

function purifyDigestBlock(blockText, { sourceName, seenUris, maxBulletsPerSource }) {
  const lines = String(blockText || "").split("\n");
  const hasBulletLines = lines.some((line) => /^\s*[-*]\s+\[/.test(line));
  if (!hasBulletLines) {
    // Preserve non-bullet server-rendered blocks (e.g. XML `<memory>` blocks)
    // untouched so single-library server render modes keep working verbatim.
    return { text: String(blockText || "").trim(), injectedUris: [] };
  }

  const keptLines = [];
  const injectedUris = [];
  let keptBullets = 0;

  for (const line of lines) {
    if (!/^\s*[-*]\s+\[/.test(line)) {
      keptLines.push(line);
      continue;
    }
    const uri = extractBulletUri(line);
    if (uri && (isBoilerplateMemoryUri(uri) || isUriOnlyBullet(line, uri))) continue;
    const dedupKey = uri ? `${sourceName}:${uri}` : "";
    if (dedupKey && seenUris.has(dedupKey)) continue;
    if (keptBullets >= maxBulletsPerSource) continue;

    keptLines.push(line);
    keptBullets += 1;
    if (dedupKey) {
      injectedUris.push(dedupKey);
      seenUris.add(dedupKey);
    }
  }

  if (keptBullets === 0) {
    return { text: "", injectedUris: [] };
  }
  return { text: keptLines.join("\n").trim(), injectedUris };
}

/**
 * Purify an OpenViking auto-recall context envelope:
 * - Drops non-leaf/root directory boilerplate and `.overview.md`/`.abstract.md` stubs.
 * - Drops URIs already injected earlier in the same session (`seenUris`).
 * - Caps surviving bullets per source (`maxBulletsPerSource`, default 3).
 * - Omits any source block that becomes empty; returns `""` when nothing remains.
 * - Preserves non-bullet server-rendered payloads (e.g. XML `<memory>`) untouched.
 */
export function purifyRecallContext(rawContext, { seenUris = new Set(), maxBulletsPerSource = 3 } = {}) {
  const text = String(rawContext || "").trim();
  if (!text) return { context: "", injectedUris: [] };

  const cap = Math.max(1, Math.floor(Number(maxBulletsPerSource) || 3));
  const workingSeen = new Set(seenUris);
  const allInjected = [];

  const sourceBlockRe = /<openviking-read-source\s+name="([^"]+)">([\s\S]*?)<\/openviking-read-source>/g;
  const sourceMatches = [...text.matchAll(sourceBlockRe)];
  if (sourceMatches.length > 0) {
    const keptBlocks = [];
    for (const match of sourceMatches) {
      const sourceName = match[1];
      const inner = match[2];
      const purified = purifyDigestBlock(inner, {
        sourceName,
        seenUris: workingSeen,
        maxBulletsPerSource: cap,
      });
      if (purified.text) {
        keptBlocks.push(`<openviking-read-source name="${sourceName}">\n${purified.text}\n</openviking-read-source>`);
        allInjected.push(...purified.injectedUris);
      }
    }
    if (keptBlocks.length === 0) {
      return { context: "", injectedUris: [] };
    }
    return {
      context: [
        '<openviking-context source="auto-recall" format="digest">',
        keptBlocks.join("\n\n"),
        "</openviking-context>",
      ].join("\n"),
      injectedUris: allInjected,
    };
  }

  const envelopeMatch = text.match(/^(<openviking-context\b[^>]*>)([\s\S]*?)(<\/openviking-context>)$/);
  const openTag = envelopeMatch ? envelopeMatch[1] : "";
  const body = envelopeMatch ? envelopeMatch[2] : text;
  const closeTag = envelopeMatch ? envelopeMatch[3] : "";

  const purified = purifyDigestBlock(body, {
    sourceName: "default",
    seenUris: workingSeen,
    maxBulletsPerSource: cap,
  });
  if (!purified.text) {
    return { context: "", injectedUris: [] };
  }
  const wrapped = openTag ? `${openTag}\n${purified.text}\n${closeTag}` : purified.text;
  return { context: wrapped, injectedUris: purified.injectedUris };
}

export function hashRecallPrompt(prompt) {
  const normalized = String(prompt || "").trim().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

function getRecallDedupDir(stateDir) {
  const base = String(stateDir || "").trim();
  return base ? join(base, "recall-dedup") : "";
}

function getRecallDedupPath(stateDir, sessionId) {
  const dir = getRecallDedupDir(stateDir);
  const safeId = String(sessionId || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  if (!dir || !safeId) return "";
  return join(dir, `${safeId}.json`);
}

export function loadRecallSessionState(stateDir, sessionId) {
  const empty = { lastPromptHash: "", recalledOnce: false, seenUris: [] };
  if (!stateDir || !sessionId) return empty;
  try {
    const filePath = getRecallDedupPath(stateDir, sessionId);
    if (!filePath || !existsSync(filePath)) return empty;
    const data = JSON.parse(readFileSync(filePath, "utf8"));
    return {
      lastPromptHash: typeof data?.lastPromptHash === "string" ? data.lastPromptHash : "",
      recalledOnce: Boolean(data?.recalledOnce || data?.lastPromptHash),
      seenUris: Array.isArray(data?.seenUris) ? data.seenUris.filter((u) => typeof u === "string") : [],
    };
  } catch {
    return empty;
  }
}

/**
 * Remove stale `recall-dedup/*.json` files older than `maxAgeMs` (default 30d).
 * Best-effort: filesystem errors never propagate into hook execution.
 */
export function pruneStaleRecallStates(stateDir, { maxAgeMs = DEFAULT_PRUNE_AGE_MS, now = Date.now(), excludeFile = "" } = {}) {
  const dir = getRecallDedupDir(stateDir);
  if (!dir || !existsSync(dir)) return 0;
  let removed = 0;
  try {
    const entries = readdirSync(dir);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const fullPath = join(dir, name);
      if (excludeFile && fullPath === excludeFile) continue;
      try {
        const st = statSync(fullPath);
        if (now - st.mtimeMs > maxAgeMs) {
          unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore racing deletes or transient stat failures.
      }
    }
  } catch {
    // Ignore directory read failures.
  }
  return removed;
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function maybePruneScheduled(stateDir, { maxAgeMs, now, excludeFile, intervalMs = DEFAULT_PRUNE_INTERVAL_MS }) {
  const dir = getRecallDedupDir(stateDir);
  if (!dir) return;
  const stampPath = join(dir, ".last-prune");
  try {
    if (existsSync(stampPath)) {
      const last = Number(readFileSync(stampPath, "utf8").trim());
      if (Number.isFinite(last) && now - last < intervalMs) return;
    }
  } catch { /* proceed with prune */ }
  pruneStaleRecallStates(stateDir, { maxAgeMs, now, excludeFile });
  try {
    writeFileAtomic(stampPath, `${now}\n`);
  } catch { /* best-effort stamp update */ }
}

export function saveRecallSessionState(stateDir, sessionId, state, { pruneOlderThanMs = DEFAULT_PRUNE_AGE_MS, now = Date.now() } = {}) {
  if (!stateDir || !sessionId || !state) return;
  try {
    const filePath = getRecallDedupPath(stateDir, sessionId);
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const dedupedUris = [...new Set(Array.isArray(state.seenUris) ? state.seenUris : [])].slice(-MAX_SEEN_URIS);
    writeFileAtomic(
      filePath,
      JSON.stringify({
        lastPromptHash: String(state.lastPromptHash || ""),
        recalledOnce: Boolean(state.recalledOnce),
        seenUris: dedupedUris,
        updatedAt: now,
      }) + "\n",
    );
    if (pruneOlderThanMs > 0) {
      maybePruneScheduled(stateDir, { maxAgeMs: pruneOlderThanMs, now, excludeFile: filePath });
    }
  } catch {
    // Best-effort state persistence must never break recall.
  }
}

export function resolveMaxBulletsPerSource(env = process.env) {
  return Math.max(
    1,
    Math.floor(Number(env.OPENVIKING_RECALL_MAX_BULLETS_PER_SOURCE || 3)),
  );
}

/**
 * Evaluate whether auto-recall should run for the current prompt & session.
 * Modes (`OPENVIKING_RECALL_MODE`):
 * - `smart` (default): Turn 1 auto, Turn 2+ only on explicit cross-session intent
 * - `first-only`: Turn 1 auto, Turn 2+ skipped
 * - `always`: every non-low-signal, non-duplicate turn
 * - `off`: disabled
 */
export function evaluateRecallGate({ prompt, sessionId = "", stateDir = "", env = process.env } = {}) {
  const recallMode = String(env.OPENVIKING_RECALL_MODE ?? "smart").trim().toLowerCase();
  if (["0", "off", "false", "disabled", "none"].includes(recallMode)) {
    return { allowed: false, reason: "recall_mode_off", recallMode };
  }

  const skipLowSignal = !["0", "false", "no", "off"].includes(
    String(env.OPENVIKING_RECALL_SKIP_LOW_SIGNAL ?? "1").trim().toLowerCase(),
  );
  if (skipLowSignal && isLowSignalRecallPrompt(prompt)) {
    return { allowed: false, reason: "low_signal_prompt", recallMode };
  }

  const promptHash = hashRecallPrompt(prompt);
  const sessionState = loadRecallSessionState(stateDir, sessionId);

  if (sessionId && sessionState.lastPromptHash === promptHash) {
    return { allowed: false, reason: "duplicate_prompt", recallMode, promptHash, sessionState };
  }

  if (sessionState.recalledOnce) {
    if (recallMode === "first-only") {
      return { allowed: false, reason: "first_only_done", recallMode, promptHash, sessionState };
    }
    if (recallMode !== "always" && !hasExplicitRecallIntent(prompt)) {
      return { allowed: false, reason: "turn2_no_explicit_intent", recallMode, promptHash, sessionState };
    }
  }

  return { allowed: true, reason: "", recallMode, promptHash, sessionState };
}
