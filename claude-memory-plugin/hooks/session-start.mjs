#!/usr/bin/env node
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

async function main() {
  const raw = await readStdinText();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    appendAdapterLog("session-start", "skip", { reason: "invalid_stdin" });
    writeJson({});
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.session_id || "");
  const source = String(input.source || "startup").trim() || "startup";
  const upstreamRoot = resolveUpstreamPluginRoot();
  const scriptPath = join(upstreamRoot, "scripts", "session-start-commit.mjs");

  const result = await runUpstreamScript(scriptPath, {
    cwd: workspaceCwd,
    env: buildUpstreamEnv(process.env),
    stdinPayload: {
      source,
      session_id: sessionId || "cc-unknown",
      cwd: workspaceCwd,
    },
    timeoutMs: 40000,
  });

  if (!result.ok || !result.json) {
    appendAdapterLog("session-start", "upstream_error", {
      code: result.code,
      timedOut: result.timedOut,
      stderr: result.stderr.slice(0, 500),
      cwd: workspaceCwd,
    });
    writeJson({});
    return;
  }

  appendAdapterLog("session-start", "done", {
    source,
    sessionId,
    cwd: workspaceCwd,
    injectedChars: (result.json?.hookSpecificOutput?.additionalContext || "").length,
    systemMessage: result.json?.systemMessage || "",
  });

  writeJson(result.json);
}

main().catch((error) => {
  appendAdapterLog("session-start", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
