import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Strip T3 Code / Antigravity envelope tags from user prompt text while
 * preserving the actual human request verbatim.
 */
export function extractUserPrompt(rawText) {
  const input = String(rawText || "");
  if (!input.trim()) return "";

  // 1. T3 Code wraps the real prompt inside lowercase <user_request>...</user_request>
  //    nested inside Antigravity's uppercase <USER_REQUEST>...</USER_REQUEST>.
  //    Match case-sensitively so the outer uppercase tag is not captured.
  const lowerMatches = [...input.matchAll(/<user_request\b[^>]*>([\s\S]*?)<\/user_request>/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (lowerMatches.length > 0) {
    return lowerMatches.join("\n\n").trim();
  }

  // 2. Standalone Antigravity wraps the real prompt inside <USER_REQUEST>...</USER_REQUEST>.
  const upperMatches = [...input.matchAll(/<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST>/g)]
    .map((m) => stripEnvelopeNoise(m[1]))
    .filter(Boolean);
  if (upperMatches.length > 0) {
    return upperMatches.join("\n\n").trim();
  }

  // 3. Plain text (e.g. direct prompt or already unwrapped lastUserInput).
  return stripEnvelopeNoise(input);
}

function stripEnvelopeNoise(text) {
  return String(text || "")
    .replace(/<t3_code_instructions\b[^>]*>[\s\S]*?<\/t3_code_instructions>/gi, " ")
    .replace(/<runtime_info\b[^>]*>[\s\S]*?<\/runtime_info>/gi, " ")
    .replace(/<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
    .replace(/<SYSTEM_MESSAGE\b[^>]*>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ")
    .replace(/The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[\s\S]*?attention to\.\s*/gi, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Prefer sibling `transcript_full.jsonl` when Antigravity passes compact
 * `transcript.jsonl`, so long turns are not pre-truncated before capture.
 */
export function resolveBestTranscriptPath(transcriptPath) {
  const raw = String(transcriptPath || "").trim();
  if (!raw) return "";
  if (basename(raw) === "transcript.jsonl") {
    const fullPath = join(dirname(raw), "transcript_full.jsonl");
    if (existsSync(fullPath)) return fullPath;
  }
  return raw;
}

function resolveToolCallName(toolCall) {
  const name = String(toolCall?.name || "").trim();
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : null;
  // Map Antigravity's generic call_mcp_tool({ ServerName, ToolName }) to
  // `<server>__<tool>` so OpenViking's capture-utils retrieval filter recognizes
  // OpenViking MCP read/search outputs and omits them from memory capture.
  if (name === "call_mcp_tool" && args?.ToolName) {
    const server = String(args.ServerName || "").trim();
    const tool = String(args.ToolName || "").trim();
    return server ? `${server}__${tool}` : tool;
  }
  return name || "unknown_tool";
}

function resolveToolCallArgs(toolCall) {
  const name = String(toolCall?.name || "").trim();
  const args = toolCall?.args;
  if (name === "call_mcp_tool" && args && typeof args === "object" && args.Arguments !== undefined) {
    return args.Arguments;
  }
  return args ?? {};
}

const ANTIGRAVITY_META_LINE_RE = /^(?:Created At|Completed At|Started At|Updated At|Status|Command Status|Duration):\s*[^\r\n]*$/i;
const ANTIGRAVITY_TIMESTAMP_LINE_RE = /^(?:Created At|Completed At|Started At|Updated At):\s*\S/i;
const STEP_OUTPUT_PATH_RE = /(?:^|[\\/])\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt$/i;
const SAVED_OUTPUT_PATH_RE = /(?:file:\/\/)?([^\s"'`<>()]*?\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt)/gi;
const READ_FILE_HEADER_RE = /^(?:Showing lines \d+-\d+ of \d+|Partial read \([^)]+\)[^\n]*)\r?\n/;
const SPILLOVER_READ_SOURCE_RE = /^\s*(?:\d+:\s*)?<openviking-read-source\b[^>]*>\r?\n(?:\d+:\s*)?OpenViking source:\s*/;
const RETRIEVAL_OMITTED = "[OpenViking retrieved content omitted from memory capture]";

function isOpenVikingRetrievalTool(toolName) {
  const name = String(toolName || "");
  return /openviking/i.test(name)
    && /(?:^|__)(?:find|search|read|list|tree|grep|glob|health)$/i.test(name);
}

function normalizeStepOutputPath(rawPath) {
  return String(rawPath || "").trim().replace(/^file:\/\//i, "");
}

function collectSavedOutputPaths(toolName, output, targetSet) {
  if (!isOpenVikingRetrievalTool(toolName) || typeof output !== "string") return;
  for (const match of output.matchAll(SAVED_OUTPUT_PATH_RE)) {
    const normalized = normalizeStepOutputPath(match[1]);
    if (normalized) targetSet.add(normalized);
  }
}

function isRetrievalSpilloverRead(toolName, toolArgs, output, redactedPaths) {
  if (typeof output !== "string") return false;
  if (toolName === "read_file") {
    const rawPath = typeof toolArgs?.Path === "string"
      ? toolArgs.Path
      : (typeof toolArgs?.path === "string" ? toolArgs.path : "");
    const path = normalizeStepOutputPath(rawPath);
    if (path && redactedPaths.has(path)) return true;
    if (!STEP_OUTPUT_PATH_RE.test(path)) return false;
    const body = output.replace(READ_FILE_HEADER_RE, "");
    return SPILLOVER_READ_SOURCE_RE.test(body);
  }
  if (toolName === "run_command" && redactedPaths.size > 0) {
    const cmd = typeof toolArgs?.CommandLine === "string"
      ? toolArgs.CommandLine
      : (typeof toolArgs?.command === "string" ? toolArgs.command : "");
    if (!cmd) return false;
    for (const savedPath of redactedPaths) {
      if (cmd.includes(savedPath)) return true;
    }
  }
  return false;
}

function stripAntigravityToolMetadata(text) {
  const raw = String(text || "");
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  let sawTimestamp = false;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      if (sawTimestamp) i += 1;
      break;
    }
    if (ANTIGRAVITY_TIMESTAMP_LINE_RE.test(line)) {
      sawTimestamp = true;
      i += 1;
      continue;
    }
    if (ANTIGRAVITY_META_LINE_RE.test(line)) {
      i += 1;
      continue;
    }
    break;
  }
  if (!sawTimestamp) return raw;
  while (i < lines.length && !lines[i].trim()) i += 1;
  return lines.slice(i).join("\n");
}

/**
 * Parse Antigravity transcript JSONL text and normalize into Codex-compatible
 * rollout entries accepted by upstream `codex-memory-plugin/scripts/auto-capture.mjs`.
 */
export function normalizeAntigravityTranscript(rawContent) {
  const lines = String(rawContent || "").split(/\r?\n/).filter((l) => l.trim());
  const rolloutEntries = [];
  const pendingToolCalls = [];
  const redactedStepOutputPaths = new Set();

  for (let idx = 0; idx < lines.length; idx += 1) {
    let step;
    try {
      step = JSON.parse(lines[idx]);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;

    const stepIndex = Number.isInteger(step.step_index) ? step.step_index : idx;
    const source = String(step.source || "").toUpperCase();
    const type = String(step.type || "").toUpperCase();

    // Skip system-injected steps (including OpenViking's own SessionStart /
    // PreInvocation systemMessage injections) and checkpoints/errors.
    if (source === "SYSTEM" || type === "SYSTEM_MESSAGE" || type === "CHECKPOINT" || type === "ERROR_MESSAGE") {
      continue;
    }

    if (type === "USER_INPUT" || source === "USER_EXPLICIT") {
      pendingToolCalls.length = 0;
      const promptText = extractUserPrompt(step.content);
      if (!promptText) continue;
      rolloutEntries.push({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: promptText }],
        },
      });
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const text = typeof step.content === "string" ? step.content.trim() : "";
      if (text) {
        rolloutEntries.push({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        });
      }
      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        pendingToolCalls.length = 0;
        for (let i = 0; i < step.tool_calls.length; i += 1) {
          const tc = step.tool_calls[i];
          if (!tc || typeof tc !== "object") continue;
          const callId = `ag-${stepIndex}-${i}`;
          const toolName = resolveToolCallName(tc);
          const toolArgs = resolveToolCallArgs(tc);
          pendingToolCalls.push({ callId, name: toolName, args: toolArgs });
          rolloutEntries.push({
            type: "response_item",
            payload: {
              type: "function_call",
              call_id: callId,
              name: toolName,
              arguments: toolArgs,
            },
          });
        }
      }
      continue;
    }

    if (type === "GENERIC" && source === "MODEL") {
      const matched = pendingToolCalls.shift();
      const callId = matched?.callId || `ag-generic-${stepIndex}`;
      const toolName = matched?.name || "tool";
      const rawOutput = typeof step.content === "string"
        ? stripAntigravityToolMetadata(step.content)
        : (step.content == null ? "" : JSON.stringify(step.content));
      collectSavedOutputPaths(toolName, rawOutput, redactedStepOutputPaths);
      const output = isRetrievalSpilloverRead(toolName, matched?.args, rawOutput, redactedStepOutputPaths)
        ? RETRIEVAL_OMITTED
        : rawOutput;
      rolloutEntries.push({
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: callId,
          name: toolName,
          output,
        },
      });
    }
  }

  return rolloutEntries;
}

export async function convertAntigravityTranscriptFile(transcriptPath) {
  const bestPath = resolveBestTranscriptPath(transcriptPath);
  if (!bestPath || !existsSync(bestPath)) return [];
  const raw = await readFile(bestPath, "utf8");
  if (!raw.trim()) return [];
  return normalizeAntigravityTranscript(raw);
}
