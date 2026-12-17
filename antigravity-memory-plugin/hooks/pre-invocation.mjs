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
import { extractUserPrompt } from "../lib/transcript-adapter.mjs";

const PURE_SLASH_CMD_RE = /^\/[a-z0-9_-]{1,64}$/i;

async function main() {
  const raw = await readStdinText();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    appendAdapterLog("pre-invocation", "skip", { reason: "invalid_stdin" });
    writeJson({});
    return;
  }

  // PreInvocation fires before EVERY model call within a turn (invocationNum 0, 1, 2...).
  // Only run OpenViking auto-recall once per user turn at invocationNum === 0.
  const invocationNum = Number(input.invocationNum ?? 0);
  if (!Number.isFinite(invocationNum) || invocationNum !== 0) {
    writeJson({});
    return;
  }

  const prompt = extractUserPrompt(input.lastUserInput || input.prompt || "");
  if (!prompt || PURE_SLASH_CMD_RE.test(prompt)) {
    appendAdapterLog("pre-invocation", "skip", { reason: "empty_or_slash", invocationNum });
    writeJson({});
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.conversationId || input.session_id || "");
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
    appendAdapterLog("pre-invocation", "upstream_error", {
      code: result.code,
      timedOut: result.timedOut,
      stderr: result.stderr.slice(0, 500),
      cwd: workspaceCwd,
    });
    writeJson({});
    return;
  }

  const additionalContext = result.json?.hookSpecificOutput?.additionalContext || "";
  appendAdapterLog("pre-invocation", "done", {
    sessionId,
    cwd: workspaceCwd,
    promptChars: prompt.length,
    injectedChars: additionalContext.length,
  });

  writeJson(buildSystemMessageInjection(additionalContext));
}

main().catch((error) => {
  appendAdapterLog("pre-invocation", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
