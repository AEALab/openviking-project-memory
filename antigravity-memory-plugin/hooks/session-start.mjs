#!/usr/bin/env node
import { join } from "node:path";
import {
  appendAdapterLog,
  buildSystemMessageInjection,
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
  const sessionId = deriveAdapterSessionId(input.conversationId || input.session_id || "");
  const upstreamRoot = resolveUpstreamPluginRoot();
  const scriptPath = join(upstreamRoot, "scripts", "session-start-commit.mjs");

  const upstreamPayload = {
    source: "startup",
    session_id: sessionId || "ag-unknown",
    cwd: workspaceCwd,
  };

  const result = await runUpstreamScript(scriptPath, {
    cwd: workspaceCwd,
    env: buildUpstreamEnv(process.env, {
      OPENVIKING_SESSION_START_SKIP_HEURISTIC_COMMIT: process.env.OPENVIKING_SESSION_START_SKIP_HEURISTIC_COMMIT ?? "1",
    }),
    stdinPayload: upstreamPayload,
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

  const additionalContext = result.json?.hookSpecificOutput?.additionalContext || "";
  appendAdapterLog("session-start", "done", {
    sessionId,
    cwd: workspaceCwd,
    injectedChars: additionalContext.length,
    systemMessage: result.json?.systemMessage || "",
  });

  writeJson(buildSystemMessageInjection(additionalContext));
}

main().catch((error) => {
  appendAdapterLog("session-start", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
