#!/usr/bin/env node
import { join } from "node:path";
import {
  appendAdapterLog,
  buildSystemMessageInjection,
  buildUpstreamEnv,
  deriveAdapterSessionId,
  hasExplicitRecallIntent,
  hashRecallPrompt,
  isLowSignalRecallPrompt,
  loadRecallSessionState,
  purifyRecallContext,
  readStdinText,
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

  const recallMode = String(process.env.OPENVIKING_RECALL_MODE ?? "smart").trim().toLowerCase();
  if (["0", "off", "false", "disabled", "none"].includes(recallMode)) {
    appendAdapterLog("pre-invocation", "skip", { reason: "recall_mode_off" });
    writeJson({});
    return;
  }

  const prompt = extractUserPrompt(input.lastUserInput || input.prompt || "");
  if (!prompt || PURE_SLASH_CMD_RE.test(prompt)) {
    appendAdapterLog("pre-invocation", "skip", { reason: "empty_or_slash", invocationNum });
    writeJson({});
    return;
  }

  const skipLowSignal = !["0", "false", "no", "off"].includes(
    String(process.env.OPENVIKING_RECALL_SKIP_LOW_SIGNAL ?? "1").trim().toLowerCase(),
  );
  if (skipLowSignal && isLowSignalRecallPrompt(prompt)) {
    appendAdapterLog("pre-invocation", "skip", { reason: "low_signal_prompt", promptChars: prompt.length });
    writeJson({});
    return;
  }

  const workspaceCwd = resolveWorkspaceCwd(input);
  const sessionId = deriveAdapterSessionId(input.conversationId || input.session_id || "");
  const promptHash = hashRecallPrompt(prompt);
  const sessionState = loadRecallSessionState(sessionId);

  if (sessionId && sessionState.lastPromptHash === promptHash) {
    appendAdapterLog("pre-invocation", "skip", { reason: "duplicate_prompt", sessionId, promptChars: prompt.length });
    writeJson({});
    return;
  }

  if (sessionState.recalledOnce) {
    if (recallMode === "first-only") {
      appendAdapterLog("pre-invocation", "skip", { reason: "first_only_done", sessionId });
      writeJson({});
      return;
    }
    if (recallMode !== "always" && !hasExplicitRecallIntent(prompt)) {
      appendAdapterLog("pre-invocation", "skip", { reason: "turn2_no_explicit_intent", sessionId, promptChars: prompt.length });
      writeJson({});
      return;
    }
  }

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

  const rawContext = result.json?.hookSpecificOutput?.additionalContext || "";
  const maxBulletsPerSource = Math.max(
    1,
    Math.floor(Number(process.env.OPENVIKING_RECALL_MAX_BULLETS_PER_SOURCE || 3)),
  );
  const purified = purifyRecallContext(rawContext, {
    seenUris: new Set(sessionState.seenUris),
    maxBulletsPerSource,
  });

  if (sessionId) {
    saveRecallSessionState(sessionId, {
      lastPromptHash: promptHash,
      recalledOnce: true,
      seenUris: [...sessionState.seenUris, ...purified.injectedUris],
    });
  }

  const additionalContext = purified.context;
  appendAdapterLog("pre-invocation", "done", {
    sessionId,
    cwd: workspaceCwd,
    recallMode,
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
