import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateRecallGate,
  hasExplicitRecallIntent,
  hashRecallPrompt,
  isBoilerplateMemoryUri,
  isLowSignalRecallPrompt,
  loadRecallSessionState as loadSharedRecallSessionState,
  pruneStaleRecallStates,
  purifyRecallContext,
  resolveMaxBulletsPerSource,
  saveRecallSessionState as saveSharedRecallSessionState,
} from "../../codex-memory-plugin/scripts/shared/recall-guard.mjs";

export {
  evaluateRecallGate,
  hasExplicitRecallIntent,
  hashRecallPrompt,
  isBoilerplateMemoryUri,
  isLowSignalRecallPrompt,
  pruneStaleRecallStates,
  purifyRecallContext,
  resolveMaxBulletsPerSource,
};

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
    OPENVIKING_HARNESS: env.OPENVIKING_HARNESS ?? "antigravity",
    // Default off on Antigravity so single-library recall does not spawn `codex exec`
    // unless the user explicitly enables it with OPENVIKING_RECALL_COMPRESS=1.
    OPENVIKING_RECALL_COMPRESS: env.OPENVIKING_RECALL_COMPRESS ?? "0",
    OPENVIKING_TIMEOUT_MS: env.OPENVIKING_TIMEOUT_MS ?? "8000",
    OPENVIKING_RECALL_TIMEOUT_MS: env.OPENVIKING_RECALL_TIMEOUT_MS ?? "12000",
    OPENVIKING_HEALTH_TIMEOUT_MS: env.OPENVIKING_HEALTH_TIMEOUT_MS ?? "2000",
    OPENVIKING_PROFILE_TIMEOUT_MS: env.OPENVIKING_PROFILE_TIMEOUT_MS ?? "8000",
    OPENVIKING_MCP_TIMEOUT_MS: env.OPENVIKING_MCP_TIMEOUT_MS ?? "30000",
    OPENVIKING_MCP_DISCOVERY_TIMEOUT_MS: env.OPENVIKING_MCP_DISCOVERY_TIMEOUT_MS ?? "5000",
    ...extra,
  };
}

export function buildMcpUpstreamEnv(env = process.env, extra = {}) {
  return {
    ...env,
    OPENVIKING_CODEX_STATE_DIR: getAntigravityStateDir(env),
    OPENVIKING_DEBUG_LOG: getAntigravityLogPath(env),
    OPENVIKING_HARNESS: env.OPENVIKING_HARNESS ?? "antigravity",
    OPENVIKING_MCP_TIMEOUT_MS: env.OPENVIKING_MCP_TIMEOUT_MS ?? "30000",
    OPENVIKING_MCP_DISCOVERY_TIMEOUT_MS: env.OPENVIKING_MCP_DISCOVERY_TIMEOUT_MS ?? "5000",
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

export function loadRecallSessionState(sessionId, env = process.env) {
  return loadSharedRecallSessionState(getAntigravityStateDir(env), sessionId);
}

export function saveRecallSessionState(sessionId, state, env = process.env) {
  saveSharedRecallSessionState(getAntigravityStateDir(env), sessionId, state);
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

export function runUpstreamScript(scriptPath, { cwd, env, stdinPayload, timeoutMs = 40000, killGraceMs = 3000 }) {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch { /* ignore */ }
        finish({ ok: false, timedOut: true, code: null, stdout, stderr, json: null });
      }, Math.max(50, killGraceMs));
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
      if (timedOut) {
        finish({ ok: false, timedOut: true, code, stdout, stderr, json: null });
        return;
      }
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
