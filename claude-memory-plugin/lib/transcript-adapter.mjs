import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

/**
 * Strip T3 Code / Claude Code system wrapper tags from user prompts while
 * preserving the actual human request.
 */
export function extractUserPrompt(rawText) {
  const input = String(rawText || "");
  if (!input.trim()) return "";

  const lowerMatches = [...input.matchAll(/<user_request\b[^>]*>([\s\S]*?)<\/user_request>/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (lowerMatches.length > 0) {
    return lowerMatches.join("\n\n").trim();
  }

  return input
    .replace(/<t3_code_instructions\b[^>]*>[\s\S]*?<\/t3_code_instructions>/gi, " ")
    .replace(/<runtime_info\b[^>]*>[\s\S]*?<\/runtime_info>/gi, " ")
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<local-command-caveat\b[^>]*>[\s\S]*?<\/local-command-caveat>/gi, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function flattenToolResultContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        if (typeof block.text === "string") parts.push(block.text);
        else if (typeof block.content === "string") parts.push(block.content);
        else parts.push(JSON.stringify(block));
      }
    }
    return parts.join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

/**
 * Normalize Claude Code JSONL transcript lines into Codex-compatible rollout
 * entries accepted by upstream `codex-memory-plugin/scripts/auto-capture.mjs`
 * and `pre-compact-capture.mjs`.
 *
 * Filters out `isMeta: true` system/skill expansion entries, non-conversation
 * records (`queue-operation`, `attachment`, `last-prompt`, `system`), and
 * assistant `thinking` blocks while preserving user text, assistant text,
 * `tool_use`, and `tool_result` (with flattened text so OpenViking retrieval
 * redaction in upstream `capture-utils.mjs` matches reliably).
 */
export function normalizeClaudeTranscript(rawContent) {
  const lines = String(rawContent || "").split(/\r?\n/).filter((l) => l.trim());
  const rolloutEntries = [];
  const toolNameById = new Map();

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.isMeta === true || entry.isSidechain === true) continue;

    const entryType = String(entry.type || "").toLowerCase();
    if (entryType !== "user" && entryType !== "assistant") continue;

    const message = entry.message && typeof entry.message === "object" ? entry.message : null;
    if (!message) continue;

    const role = String(message.role || entryType).toLowerCase();
    const content = message.content;

    if (typeof content === "string") {
      const text = role === "user" ? extractUserPrompt(content) : content.trim();
      if (!text) continue;
      rolloutEntries.push({
        type: "response_item",
        payload: {
          type: "message",
          role,
          content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        },
      });
      continue;
    }

    if (!Array.isArray(content)) continue;

    const textParts = [];
    const flushText = () => {
      if (textParts.length === 0) return;
      const joined = textParts.join("\n\n").trim();
      textParts.length = 0;
      if (!joined) return;
      const cleaned = role === "user" ? extractUserPrompt(joined) : joined;
      if (!cleaned) return;
      rolloutEntries.push({
        type: "response_item",
        payload: {
          type: "message",
          role,
          content: [{ type: role === "user" ? "input_text" : "output_text", text: cleaned }],
        },
      });
    };

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const blockType = String(block.type || "").toLowerCase();

      if (blockType === "thinking" || blockType === "redacted_thinking") {
        continue;
      }

      if (blockType === "text" && typeof block.text === "string") {
        textParts.push(block.text);
        continue;
      }

      if (blockType === "tool_use") {
        flushText();
        const callId = String(block.id || "").trim();
        const toolName = String(block.name || "").trim() || "unknown_tool";
        if (callId) toolNameById.set(callId, toolName);
        rolloutEntries.push({
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: callId || undefined,
            name: toolName,
            arguments: block.input ?? {},
          },
        });
        continue;
      }

      if (blockType === "tool_result") {
        flushText();
        const callId = String(block.tool_use_id || block.id || "").trim();
        const toolName = (callId && toolNameById.get(callId)) || "";
        const output = flattenToolResultContent(block.content);
        rolloutEntries.push({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: callId || undefined,
            ...(toolName ? { name: toolName } : {}),
            ...(block.is_error ? { error: output || "Tool call failed" } : { output }),
          },
        });
      }
    }

    flushText();
  }

  return rolloutEntries;
}

export async function convertClaudeTranscriptFile(transcriptPath) {
  const path = String(transcriptPath || "").trim();
  if (!path || !existsSync(path)) return [];
  const raw = await readFile(path, "utf8");
  if (!raw.trim()) return [];
  return normalizeClaudeTranscript(raw);
}
