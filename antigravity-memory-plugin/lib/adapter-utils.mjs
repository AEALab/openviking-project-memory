import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUNDLED_UPSTREAM_ROOT = fileURLToPath(new URL("../../codex-memory-plugin", import.meta.url));

export function resolveUpstreamPluginRoot(env = process.env) {
  const override = String(env.OPENVIKING_PROJECT_MEMORY_ROOT || "").trim();
  if (override) {
    const direct = resolve(override);
    const nested = join(direct, "codex-memory-plugin");
    if (existsSync(join(nested, "scripts", "config.mjs"))) return nested;
    if (existsSync(join(direct, "scripts", "config.mjs"))) return direct;
  }
  if (existsSync(join(BUNDLED_UPSTREAM_ROOT, "scripts", "config.mjs"))) {
    return BUNDLED_UPSTREAM_ROOT;
  }
  throw new Error(
    "OpenViking Project Memory upstream codex-memory-plugin not found. "
      + "Set OPENVIKING_PROJECT_MEMORY_ROOT to your openviking-project-memory directory.",
  );
}

export function getAntigravityStateDir(env = process.env) {
  const custom = String(env.OPENVIKING_AGY_STATE_DIR || env.OPENVIKING_CODEX_STATE_DIR || "").trim();
  return custom || join(homedir(), ".openviking", "antigravity-plugin-state");
}

export function getAntigravityLogPath(env = process.env) {
  const custom = String(env.OPENVIKING_AGY_DEBUG_LOG || env.OPENVIKING_DEBUG_LOG || "").trim();
  return custom || join(homedir(), ".openviking", "logs", "antigravity-hooks.log");
}

export function buildUpstreamEnv(env = process.env, extra = {}) {
  return {
    ...env,
    OPENVIKING_CODEX_STATE_DIR: getAntigravityStateDir(env),
    OPENVIKING_DEBUG_LOG: getAntigravityLogPath(env),
    // Default off on Antigravity so single-library recall does not spawn `codex exec`
    // unless the user explicitly enables it with OPENVIKING_RECALL_COMPRESS=1.
    OPENVIKING_RECALL_COMPRESS: env.OPENVIKING_RECALL_COMPRESS ?? "0",
    // Keep per-request and recall budgets tight so one stalled source in combined
    // mode cannot cause multi-second stalls on every turn.
    OPENVIKING_TIMEOUT_MS: env.OPENVIKING_TIMEOUT_MS ?? "3500",
    OPENVIKING_RECALL_TIMEOUT_MS: env.OPENVIKING_RECALL_TIMEOUT_MS ?? "6000",
    ...extra,
  };
}

export function resolveWorkspaceCwd(input = {}, fallback = process.cwd()) {
  if (typeof input?.cwd === "string" && input.cwd.trim() && existsSync(input.cwd.trim())) {
    return input.cwd.trim();
  }
  if (Array.isArray(input?.workspacePaths)) {
    for (const candidate of input.workspacePaths) {
      if (typeof candidate === "string" && candidate.trim() && existsSync(candidate.trim())) {
        return candidate.trim();
      }
    }
  }
  return fallback;
}

export function deriveAdapterSessionId(conversationId) {
  const id = String(conversationId || "").trim();
  if (!id) return "";
  return id.startsWith("ag-") ? id : `ag-${id}`;
}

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

/**
 * Return true when a user prompt is a short generic acknowledgement,
 * continuation, or low-information follow-up that should not spend recall
 * latency or pollute context with unrelated memories.
 */
export function isLowSignalRecallPrompt(rawPrompt) {
  const prompt = String(rawPrompt || "").trim();
  if (!prompt) return true;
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

export function hashRecallPrompt(prompt) {
  const normalized = String(prompt || "").trim().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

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
 * Return true when a Turn 2+ prompt expresses an explicit cross-session recall
 * need (history, preferences, environment/infra config, repo/issue/MR, etc.).
 */
export function hasExplicitRecallIntent(rawPrompt) {
  const prompt = String(rawPrompt || "").trim();
  if (!prompt) return false;
  return EXPLICIT_RECALL_INTENT_RE.test(prompt);
}

/**
 * Non-leaf directory URIs and overview/abstract stubs add boilerplate noise
 * (e.g. `viking://user/wuhao`, `.../resources`, `.../skills`, `.../2026/12/17`).
 */
export function isBoilerplateMemoryUri(uri) {
  const value = String(uri || "").trim().toLowerCase();
  if (!value.startsWith("viking://")) return false;
  const clean = value.replace(/[/?#]+$/, "");
  if (!clean.endsWith(".md")) return true;
  if (clean.endsWith("/.overview.md") || clean.endsWith("/.abstract.md")) return true;
  return false;
}

function extractBulletUri(line) {
  const trailing = line.match(/\((viking:\/\/[^)\s]+)\)\s*$/i);
  if (trailing) return trailing[1];
  const any = line.match(/(viking:\/\/[^\s)]+)/i);
  return any ? any[1] : "";
}

function purifyDigestBlock(blockText, { sourceName, seenUris, maxBulletsPerSource }) {
  const lines = String(blockText || "").split("\n");
  const keptLines = [];
  const injectedUris = [];
  let keptBullets = 0;

  for (const line of lines) {
    if (!/^\s*[-*]\s+\[/.test(line)) {
      keptLines.push(line);
      continue;
    }
    const uri = extractBulletUri(line);
    if (uri && isBoilerplateMemoryUri(uri)) continue;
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

function getRecallDedupPath(sessionId, env = process.env) {
  const safeId = String(sessionId || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  if (!safeId) return "";
  return join(getAntigravityStateDir(env), "recall-dedup", `${safeId}.json`);
}

export function loadRecallSessionState(sessionId, env = process.env) {
  const empty = { lastPromptHash: "", recalledOnce: false, seenUris: [] };
  if (!sessionId) return empty;
  try {
    const filePath = getRecallDedupPath(sessionId, env);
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

export function saveRecallSessionState(sessionId, state, env = process.env) {
  if (!sessionId || !state) return;
  try {
    const filePath = getRecallDedupPath(sessionId, env);
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const dedupedUris = [...new Set(Array.isArray(state.seenUris) ? state.seenUris : [])].slice(-120);
    writeFileSync(
      filePath,
      JSON.stringify({
        lastPromptHash: String(state.lastPromptHash || ""),
        recalledOnce: Boolean(state.recalledOnce),
        seenUris: dedupedUris,
        updatedAt: Date.now(),
      }) + "\n",
      { mode: 0o600 },
    );
  } catch {
    // Best-effort state persistence must never break recall.
  }
}

export function isDuplicateRecallPrompt(sessionId, promptHash, env = process.env) {
  if (!sessionId || !promptHash) return false;
  return loadRecallSessionState(sessionId, env).lastPromptHash === promptHash;
}

export function recordRecallPrompt(sessionId, promptHash, env = process.env) {
  if (!sessionId || !promptHash) return;
  const current = loadRecallSessionState(sessionId, env);
  saveRecallSessionState(sessionId, {
    ...current,
    lastPromptHash: promptHash,
    recalledOnce: true,
  }, env);
}

export async function readStdinText(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

export function buildSystemMessageInjection(text) {
  const body = String(text || "").trim();
  if (!body) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: body,
        },
      },
    ],
  };
}

export function appendAdapterLog(hookName, event, details = {}, env = process.env) {
  if (env.OPENVIKING_DEBUG !== "1" && env.OPENVIKING_DEBUG !== "true") return;
  try {
    const logPath = getAntigravityLogPath(env);
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    const entry = {
      ts: new Date().toISOString(),
      harness: "antigravity-adapter",
      hook: hookName,
      event,
      ...details,
    };
    appendFileSync(logPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    // Best-effort debug logging must never break hooks.
  }
}

export function runUpstreamScript(scriptPath, { cwd, env, stdinPayload, timeoutMs = 40000 }) {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* ignore */ }
      finish({ ok: false, timedOut: true, code: null, stdout, stderr, json: null });
    }, Math.max(1000, timeoutMs));

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (error) => {
      finish({ ok: false, timedOut: false, code: null, stdout, stderr: String(error?.message || error), json: null });
    });
    child.on("close", (code) => {
      let json = null;
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          json = JSON.parse(trimmed);
        } catch {
          const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            try {
              json = JSON.parse(lines[i]);
              break;
            } catch { /* keep scanning */ }
          }
        }
      }
      finish({ ok: code === 0, timedOut: false, code, stdout, stderr, json });
    });

    try {
      child.stdin.write(typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload));
      child.stdin.end();
    } catch {
      // Child closed stdin early.
    }
  });
}
