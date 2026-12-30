#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendAdapterLog,
  buildUpstreamEnv,
  deriveAdapterSessionId,
  readStdinText,
  resolveUpstreamPluginRoot,
  resolveWorkspaceCwd,
  runUpstreamScript,
  writeJson,
} from "../lib/adapter-utils.mjs";
import { convertAntigravityTranscriptFile } from "../lib/transcript-adapter.mjs";

const WORKER_ENV = "OPENVIKING_AGY_STOP_WORKER";

function shouldDetach(env = process.env) {
  if (env[WORKER_ENV] === "1") return false;
  const asyncSetting = String(env.OPENVIKING_WRITE_PATH_ASYNC ?? "1").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(asyncSetting);
}

async function detachSelf(rawStdin) {
  const scriptPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    env: { ...process.env, [WORKER_ENV]: "1" },
  });
  // Return immediately so Antigravity's Stop hook never blocks the UI.
  writeJson({});
  try {
    child.stdin.write(rawStdin);
    child.stdin.end();
  } catch { /* ignore */ }
  child.unref();
}

async function runCapture(rawStdin) {
  let input;
  try {
    input = JSON.parse(rawStdin);
  } catch {
    appendAdapterLog("stop", "skip", { reason: "invalid_stdin" });
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.conversationId || input.session_id || "");
  const transcriptPath = String(input.transcriptPath || input.transcript_path || "").trim();

  if (!sessionId || !transcriptPath) {
    appendAdapterLog("stop", "skip", { reason: "missing_session_or_transcript", sessionId, transcriptPath });
    return;
  }

  const entries = await convertAntigravityTranscriptFile(transcriptPath);
  if (entries.length === 0) {
    appendAdapterLog("stop", "skip", { reason: "empty_transcript", sessionId, transcriptPath });
    return;
  }

  const tempDir = await mkdtemp(join(tmpdir(), "ov-agy-capture-"));
  const tempTranscript = join(tempDir, "rollout.jsonl");
  try {
    const jsonl = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    await writeFile(tempTranscript, jsonl, { mode: 0o600 });

    const upstreamRoot = resolveUpstreamPluginRoot();
    const scriptPath = join(upstreamRoot, "scripts", "auto-capture.mjs");
    const isDetachedWorker = process.env[WORKER_ENV] === "1";

    const result = await runUpstreamScript(scriptPath, {
      cwd: workspaceCwd,
      env: buildUpstreamEnv(process.env, {
        // Already detached in parent; keep upstream synchronous so tempDir stays
        // alive until upstream finishes reading tempTranscript.
        OPENVIKING_WRITE_PATH_ASYNC: "0",
        OPENVIKING_CAPTURE_DEADLINE_MS: process.env.OPENVIKING_CAPTURE_DEADLINE_MS ?? (isDetachedWorker ? "48000" : "20000"),
      }),
      stdinPayload: {
        session_id: sessionId,
        transcript_path: tempTranscript,
        cwd: workspaceCwd,
      },
      timeoutMs: isDetachedWorker ? 55000 : 25000,
    });

    appendAdapterLog("stop", result.ok ? "done" : "upstream_error", {
      sessionId,
      cwd: workspaceCwd,
      entryCount: entries.length,
      code: result.code,
      timedOut: result.timedOut,
      systemMessage: result.json?.systemMessage || "",
      stderr: result.ok ? undefined : result.stderr.slice(0, 500),
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const raw = await readStdinText();
  if (shouldDetach()) {
    try {
      await detachSelf(raw);
      return;
    } catch {
      // Fall back to synchronous capture below if spawn fails.
    }
  }

  await runCapture(raw);
  if (process.env[WORKER_ENV] !== "1") {
    writeJson({});
  }
}

main().catch((error) => {
  appendAdapterLog("stop", "uncaught", { error: String(error?.message || error) });
  if (process.env[WORKER_ENV] !== "1") {
    writeJson({});
  }
});
