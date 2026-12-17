---
name: ov-memory-doctor
description: Diagnose the OpenViking Project Memory Antigravity/T3 Code adapter plugin, primary connection, project routing, hooks and MCP configuration. Use for missing memory, failed capture or recall, authentication errors, and post-install status checks. Directory read mode is managed by ov-memory.
---

# OpenViking Memory Doctor (Antigravity & T3 Code)

Troubleshooting for the OpenViking Project Memory Antigravity & T3 Code adapter
(`antigravity-memory-plugin`), which reuses the bundled `codex-memory-plugin`
core scripts, project write routing, and single/combined multi-library reads.

## Step 1 — check routing, plugin registration, and MCP

Run from the target project directory so project routing resolves accurately:

```bash
# 1. Inspect effective project write target & single/combined read plan
ov-memory status

# 2. Check standalone Antigravity plugin and MCP status
agy plugin list --json
agy mcp list
```

Also verify plugin discovery paths:

- Standalone Antigravity: `~/.gemini/config/plugins/openviking-memory` and `~/.gemini/config/mcp_config.json`
- T3 Code Antigravity: `~/.t3/userdata/providers/antigravity/<hash>/config/plugins/openviking-memory` and T3 Code MCP settings

To register or repair the Antigravity & T3 Code installation:

```bash
openviking-project-memory install-antigravity
```

## Step 2 — check hook logs and state

- Hook logs (when `OPENVIKING_DEBUG=1`): `~/.openviking/logs/antigravity-hooks.log`
- Session state & route bindings (isolated from Codex): `~/.openviking/antigravity-plugin-state/`
- Active session files look like `ag-<conversationId>.json` with `ovSessionId` (`cx-ag-<conversationId>`) and `capturedTurnCount`.

## Step 3 — targeted connectivity checks

Never print raw API keys or raw `ovcli.conf` contents.

- Confirm server reachability and auth with `curl -sS "$URL/health"` and `/api/v1/system/status`.
- Confirm project connections under `<project>/.openviking/ovcli.conf` are registered in `~/.openviking/project-configs.json` with a matching URL.
- If MCP shows an outdated URL or read mode after config changes, start a new thread/session (or restart Antigravity / T3 Code).
- Antigravity runs hooks from the plugin directory; the adapter wrapper resolves the workspace `cwd` from stdin before invoking upstream scripts. Do not invoke `codex-memory-plugin/scripts/*.mjs` directly from Antigravity `hooks.json`.
