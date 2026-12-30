import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { installClaude, mergeClaudeHooks, quoteShellArg } from "./install-claude.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), "ov-cc-install-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("installs Claude Code hooks, skills, and MCP idempotently while preserving unrelated entries", (t) => {
  const home = makeHome(t);
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const settingsPath = join(claudeDir, "settings.json");
  const claudeJsonPath = join(home, ".claude.json");

  const originalSettings = JSON.stringify({
    env: { EXISTING: "1" },
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "echo existing-hook", timeout: 10 }] }],
    },
  }, null, 2) + "\n";
  const originalClaudeJson = JSON.stringify({
    theme: "dark",
    mcpServers: { other: { type: "stdio", command: "other-bin", args: [] } },
  }, null, 2) + "\n";

  writeFileSync(settingsPath, originalSettings);
  writeFileSync(claudeJsonPath, originalClaudeJson);

  const first = installClaude({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });

  assert.ok(first.settingsBackup && existsSync(first.settingsBackup));
  assert.equal(readFileSync(first.settingsBackup, "utf8"), originalSettings);
  assert.ok(first.claudeJsonBackup && existsSync(first.claudeJsonBackup));
  assert.equal(readFileSync(first.claudeJsonBackup, "utf8"), originalClaudeJson);
  if (process.platform !== "win32") {
    assert.equal(statSync(first.settingsBackup).mode & 0o777, 0o600);
    assert.equal(statSync(first.claudeJsonBackup).mode & 0o777, 0o600);
  }

  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(settings.env, { EXISTING: "1" });
  assert.equal(settings.hooks.SessionStart.length, 2, "existing SessionStart hook must be preserved");
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, "echo existing-hook");
  assert.match(settings.hooks.SessionStart[1].hooks[0].command, /claude-memory-plugin\/hooks\/session-start\.mjs/);
  assert.match(settings.hooks.UserPromptSubmit[0].hooks[0].command, /claude-memory-plugin\/hooks\/user-prompt-submit\.mjs/);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /claude-memory-plugin\/hooks\/stop\.mjs/);
  assert.match(settings.hooks.PreCompact[0].hooks[0].command, /claude-memory-plugin\/hooks\/pre-compact\.mjs/);

  assert.equal(first.linkedSkills.length, 4);
  for (const link of first.linkedSkills) {
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.ok(readlinkSync(link).includes("claude-memory-plugin/skills/"));
  }

  const claudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8"));
  assert.equal(claudeJson.theme, "dark");
  assert.deepEqual(claudeJson.mcpServers.other, { type: "stdio", command: "other-bin", args: [] });
  assert.deepEqual(claudeJson.mcpServers["openviking-memory"], {
    type: "stdio",
    command: "/usr/bin/node",
    args: [join(ROOT, "claude-memory-plugin", "servers", "mcp-proxy.mjs")],
    env: {},
  });

  // Idempotent second run must not duplicate hooks or create redundant backups.
  const savedSettings = readFileSync(settingsPath, "utf8");
  const savedClaudeJson = readFileSync(claudeJsonPath, "utf8");
  const second = installClaude({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });
  assert.equal(second.settingsBackup, null);
  assert.equal(second.claudeJsonBackup, null);
  assert.equal(readFileSync(settingsPath, "utf8"), savedSettings);
  assert.equal(readFileSync(claudeJsonPath, "utf8"), savedClaudeJson);
});

test("rejects malformed settings.json or .claude.json before making any writes and hides secrets", (t) => {
  const home = makeHome(t);
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "settings.json"), '{"token": "do-not-leak"');

  assert.throws(
    () => installClaude({ home, env: {}, packageRoot: ROOT, log: () => {} }),
    (error) => /Invalid Claude Code settings\.json/.test(error.message) && !error.message.includes("do-not-leak"),
  );
  assert.equal(existsSync(join(home, ".claude.json")), false);
  assert.equal(existsSync(join(claudeDir, "skills")), false);
});

test("quotes Windows paths without doubling backslashes and deduplicates hooks idempotently", () => {
  const nodePath = "C:\\Users\\dev\\node.exe";
  const hooksDir = "C:\\Users\\dev\\pkg\\claude-memory-plugin\\hooks";

  assert.equal(quoteShellArg(nodePath), '"C:\\Users\\dev\\node.exe"');
  assert.equal(quoteShellArg("C:\\Program Files\\nodejs\\node.exe"), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(quoteShellArg("/usr/bin/$node", "linux"), '"/usr/bin/\\$node"');

  const initial = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: "command", command: "echo user-hook", timeout: 10 }] },
        // Legacy broken entry from an older Windows install that doubled backslashes.
        {
          matcher: "startup|clear|resume",
          hooks: [{
            type: "command",
            command: '"C:\\\\Users\\\\dev\\\\node.exe" "C:\\\\Users\\\\dev\\\\pkg\\\\claude-memory-plugin\\\\hooks\\\\session-start.mjs"',
            timeout: 45,
          }],
        },
      ],
    },
  };

  const first = mergeClaudeHooks(initial, { nodePath, hooksDir });
  assert.equal(first.hooks.SessionStart.length, 2);
  assert.equal(first.hooks.SessionStart[0].hooks[0].command, "echo user-hook");
  assert.equal(
    first.hooks.SessionStart[1].hooks[0].command,
    '"C:\\Users\\dev\\node.exe" "C:\\Users\\dev\\pkg\\claude-memory-plugin\\hooks\\session-start.mjs"',
  );
  assert.equal(
    first.hooks.UserPromptSubmit[0].hooks[0].command,
    '"C:\\Users\\dev\\node.exe" "C:\\Users\\dev\\pkg\\claude-memory-plugin\\hooks\\user-prompt-submit.mjs"',
  );
  assert.equal(
    first.hooks.Stop[0].hooks[0].command,
    '"C:\\Users\\dev\\node.exe" "C:\\Users\\dev\\pkg\\claude-memory-plugin\\hooks\\stop.mjs"',
  );
  assert.equal(
    first.hooks.PreCompact[0].hooks[0].command,
    '"C:\\Users\\dev\\node.exe" "C:\\Users\\dev\\pkg\\claude-memory-plugin\\hooks\\pre-compact.mjs"',
  );

  const second = mergeClaudeHooks(first, { nodePath, hooksDir });
  assert.deepEqual(second, first);
});
