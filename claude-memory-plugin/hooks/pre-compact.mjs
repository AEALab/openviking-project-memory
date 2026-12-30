#!/usr/bin/env node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { convertClaudeTranscriptFile } from "../lib/transcript-adapter.mjs";

async function main() {
  const raw = await readStdinText();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    appendAdapterLog("pre-compact", "skip", { reason: "invalid_stdin" });
    writeJson({});
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.session_id || "");
  const transcriptPath = String(input.transcript_path || "").trim();
  const trigger = String(input.trigger || "auto").trim() || "auto";

  if (!sessionId) {
    appendAdapterLog("pre-compact", "skip", { reason: "missing_session" });
    writeJson({});
    return;
  }

  const entries = transcriptPath ? await convertClaudeTranscriptFile(transcriptPath) : [];
  let tempDir = "";
  let tempTranscript = null;
  try {
    if (entries.length > 0) {
      tempDir = await mkdtemp(join(tmpdir(), "ov-cc-precompact-"));
      tempTranscript = join(tempDir, "rollout.jsonl");
      const jsonl = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      await writeFile(tempTranscript, jsonl, { mode: 0o600 });
    }

    const upstreamRoot = resolveUpstreamPluginRoot();
    const scriptPath = join(upstreamRoot, "scripts", "pre-compact-capture.mjs");

    const result = await runUpstreamScript(scriptPath, {
      cwd: workspaceCwd,
      env: buildUpstreamEnv(process.env, {
        OPENVIKING_CAPTURE_DEADLINE_MS: process.env.OPENVIKING_CAPTURE_DEADLINE_MS ?? "48000",
      }),
      stdinPayload: {
        session_id: sessionId,
        transcript_path: tempTranscript,
        trigger,
        cwd: workspaceCwd,
      },
      timeoutMs: 55000,
    });

    appendAdapterLog("pre-compact", result.ok ? "done" : "upstream_error", {
      sessionId,
      trigger,
      cwd: workspaceCwd,
      entryCount: entries.length,
      code: result.code,
      timedOut: result.timedOut,
      systemMessage: result.json?.systemMessage || "",
      stderr: result.ok ? undefined : result.stderr.slice(0, 500),
    });

    writeJson(result.ok && result.json ? result.json : {});
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  appendAdapterLog("pre-compact", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
