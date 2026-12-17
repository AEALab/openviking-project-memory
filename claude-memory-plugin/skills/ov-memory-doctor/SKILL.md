---
name: ov-memory-doctor
description: Diagnose the OpenViking Project Memory Claude Code adapter, primary connection, project routing, hooks and MCP configuration. Use for missing memory, failed capture or recall, authentication errors, and post-install status checks. Directory read mode is managed by ov-memory.
---

# OpenViking Memory Doctor (Claude Code)

Troubleshooting for the OpenViking Project Memory Claude Code adapter
(`claude-memory-plugin`), which reuses the bundled `codex-memory-plugin`
core scripts, project write routing, and single/combined multi-library reads.

## Step 1 — check routing, hooks, skills, and MCP

Run from the target project directory so project routing resolves accurately:

```bash
# 1. Inspect effective project write target & single/combined read plan
ov-memory status

# 2. Check Claude Code MCP status
claude mcp list
```

Also verify installation locations:

- Hooks: `~/.claude/settings.json` (`SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`)
- Skills: `~/.claude/skills/{openviking-memory,ov-experience-memory,ov-memory,ov-memory-doctor}`
- MCP server: `~/.claude.json` (`mcpServers["openviking-memory"]`)

To register or repair the Claude Code installation:

```bash
openviking-project-memory install-claude
```

## Step 2 — check hook logs and state

- Hook logs (when `OPENVIKING_DEBUG=1`): `~/.openviking/logs/claude-hooks.log`
- Session state & route bindings (isolated from Codex and Antigravity): `~/.openviking/claude-plugin-state/`
- Active session files look like `cc-<session_id>.json` with `ovSessionId` (`cx-cc-<session_id>`) and `capturedTurnCount`.

## Step 3 — targeted connectivity checks

Never print raw API keys or raw `ovcli.conf` contents.

- Confirm server reachability and auth with `curl -sS "$URL/health"` and `/api/v1/system/status`.
- Confirm project connections under `<project>/.openviking/ovcli.conf` are registered in `~/.openviking/project-configs.json` with a matching URL.
- If MCP shows an outdated URL or read mode after config changes, start a new Claude Code session.
