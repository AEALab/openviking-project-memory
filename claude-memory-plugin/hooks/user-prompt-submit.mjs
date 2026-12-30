#!/usr/bin/env node
import { join } from "node:path";
import {
  appendAdapterLog,
  buildUpstreamEnv,
  deriveAdapterSessionId,
  evaluateRecallGate,
  getClaudeStateDir,
  purifyRecallContext,
  readStdinText,
  resolveMaxBulletsPerSource,
  resolveUpstreamPluginRoot,
  resolveWorkspaceCwd,
  runUpstreamScript,
  saveRecallSessionState,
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
  const gate = evaluateRecallGate({
    prompt,
    sessionId,
    stateDir: getClaudeStateDir(),
    env: process.env,
  });
  if (!gate.allowed) {
    appendAdapterLog("user-prompt-submit", "skip", {
      reason: gate.reason,
      recallMode: gate.recallMode,
      sessionId,
      promptChars: prompt.length,
    });
    writeJson({});
    return;
  }

  const upstreamRoot = resolveUpstreamPluginRoot();
  const scriptPath = join(upstreamRoot, "scripts", "auto-recall.mjs");
  const excludeUris = Array.isArray(gate.sessionState?.seenUris) ? gate.sessionState.seenUris : [];
  const upstreamEnv = buildUpstreamEnv(process.env, {
    OPENVIKING_RECALL_GUARD_BYPASS: "1",
    ...(excludeUris.length > 0 ? { OPENVIKING_RECALL_EXCLUDE_URIS: JSON.stringify(excludeUris) } : {}),
  });
  const recallBudgetMs = Number(upstreamEnv.OPENVIKING_RECALL_TIMEOUT_MS || 12000);
  const scriptTimeoutMs = Math.max(
    18000,
    (Number.isFinite(recallBudgetMs) && recallBudgetMs > 0 ? recallBudgetMs : 12000) + 6000,
  );

  const result = await runUpstreamScript(scriptPath, {
    cwd: workspaceCwd,
    env: upstreamEnv,
    stdinPayload: {
      prompt,
      session_id: sessionId || undefined,
      cwd: workspaceCwd,
    },
    timeoutMs: scriptTimeoutMs,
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

  const rawContext = result.json?.hookSpecificOutput?.additionalContext || "";
  const purified = purifyRecallContext(rawContext, {
    seenUris: new Set(gate.sessionState.seenUris),
    maxBulletsPerSource: resolveMaxBulletsPerSource(process.env),
  });

  if (sessionId && rawContext) {
    saveRecallSessionState(sessionId, {
      lastPromptHash: gate.promptHash,
      recalledOnce: true,
      seenUris: [...gate.sessionState.seenUris, ...purified.injectedUris],
    });
  }

  appendAdapterLog("user-prompt-submit", "done", {
    sessionId,
    cwd: workspaceCwd,
    recallMode: gate.recallMode,
    promptChars: prompt.length,
    rawChars: rawContext.length,
    injectedChars: purified.context.length,
    injectedUriCount: purified.injectedUris.length,
  });

  if (!purified.context) {
    writeJson({});
    return;
  }

  writeJson({
    ...result.json,
    hookSpecificOutput: {
      ...(result.json.hookSpecificOutput || { hookEventName: "UserPromptSubmit" }),
      additionalContext: purified.context,
    },
  });
}

main().catch((error) => {
  appendAdapterLog("user-prompt-submit", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
