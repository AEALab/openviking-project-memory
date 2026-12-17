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
import { extractUserPrompt } from "../lib/transcript-adapter.mjs";

const PURE_SLASH_CMD_RE = /^\/[a-z0-9_-]{1,64}$/i;

async function main() {
  const raw = await readStdinText();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    appendAdapterLog("user-prompt-submit", "skip", { reason: "invalid_stdin" });
    writeJson({});
    return;
  }

  const prompt = extractUserPrompt(input.prompt || "");
  if (!prompt || PURE_SLASH_CMD_RE.test(prompt)) {
    appendAdapterLog("user-prompt-submit", "skip", { reason: "empty_or_slash" });
    writeJson({});
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.session_id || "");
  const upstreamRoot = resolveUpstreamPluginRoot();
  const scriptPath = join(upstreamRoot, "scripts", "auto-recall.mjs");

  const result = await runUpstreamScript(scriptPath, {
    cwd: workspaceCwd,
    env: buildUpstreamEnv(process.env),
    stdinPayload: {
      prompt,
      session_id: sessionId || undefined,
      cwd: workspaceCwd,
    },
    timeoutMs: 40000,
  });

  if (!result.ok || !result.json) {
    appendAdapterLog("user-prompt-submit", "upstream_error", {
      code: result.code,
      timedOut: result.timedOut,
      stderr: result.stderr.slice(0, 500),
      cwd: workspaceCwd,
    });
    writeJson({});
    return;
  }

  appendAdapterLog("user-prompt-submit", "done", {
    sessionId,
    cwd: workspaceCwd,
    promptChars: prompt.length,
    injectedChars: (result.json?.hookSpecificOutput?.additionalContext || "").length,
  });

  writeJson(result.json);
}

main().catch((error) => {
  appendAdapterLog("user-prompt-submit", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
