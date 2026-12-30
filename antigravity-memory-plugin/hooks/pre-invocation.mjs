#!/usr/bin/env node
import { join } from "node:path";
import {
  appendAdapterLog,
  buildSystemMessageInjection,
  buildUpstreamEnv,
  deriveAdapterSessionId,
  evaluateRecallGate,
  getAntigravityStateDir,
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
  const gate = evaluateRecallGate({
    prompt,
    sessionId,
    stateDir: getAntigravityStateDir(),
    env: process.env,
  });
  if (!gate.allowed) {
    appendAdapterLog("pre-invocation", "skip", {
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
    appendAdapterLog("pre-invocation", "upstream_error", {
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

  const additionalContext = purified.context;
  appendAdapterLog("pre-invocation", "done", {
    sessionId,
    cwd: workspaceCwd,
    recallMode: gate.recallMode,
    promptChars: prompt.length,
    rawChars: rawContext.length,
    injectedChars: additionalContext.length,
    injectedUriCount: purified.injectedUris.length,
  });

  writeJson(buildSystemMessageInjection(additionalContext));
}

main().catch((error) => {
  appendAdapterLog("pre-invocation", "uncaught", { error: String(error?.message || error) });
  writeJson({});
});
