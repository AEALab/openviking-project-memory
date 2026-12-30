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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { installAntigravity } from "./install-antigravity.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), "ov-agy-install-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("installs standalone Antigravity plugin and MCP idempotently while preserving other servers", (t) => {
  const home = makeHome(t);
  const geminiConfigDir = join(home, ".gemini", "config");
  mkdirSync(geminiConfigDir, { recursive: true });
  const mcpPath = join(geminiConfigDir, "mcp_config.json");
  const original = JSON.stringify({ mcpServers: { other: { command: "other-bin", args: [] } } }, null, 2) + "\n";
  writeFileSync(mcpPath, original);

  const logs = [];
  const first = installAntigravity({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: (line) => logs.push(line),
  });

  assert.equal(lstatSync(first.geminiPluginPath).isSymbolicLink(), true);
  assert.equal(resolve(readlinkSync(first.geminiPluginPath)), join(ROOT, "antigravity-memory-plugin"));
  assert.ok(first.mcpBackup && existsSync(first.mcpBackup));
  assert.equal(readFileSync(first.mcpBackup, "utf8"), original);
  if (process.platform !== "win32") assert.equal(statSync(first.mcpBackup).mode & 0o777, 0o600);

  const parsed = JSON.parse(readFileSync(mcpPath, "utf8"));
  assert.deepEqual(parsed.mcpServers.other, { command: "other-bin", args: [] });
  assert.deepEqual(parsed.mcpServers["openviking-memory"], {
    command: "/usr/bin/node",
    args: [join(ROOT, "antigravity-memory-plugin", "servers", "mcp-proxy.mjs")],
    disabled: false,
  });

  const saved = readFileSync(mcpPath, "utf8");
  const second = installAntigravity({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });
  assert.equal(second.mcpBackup, null, "idempotent reinstall must not rewrite unchanged mcp_config.json");
  assert.equal(readFileSync(mcpPath, "utf8"), saved);
});

test("links into T3 Code Antigravity providers and deduplicates symlinked mcp_config.json when T3 defines openviking-memory", (t) => {
  const home = makeHome(t);
  const geminiMcp = join(home, ".gemini", "config", "mcp_config.json");
  mkdirSync(dirname(geminiMcp), { recursive: true });
  writeFileSync(geminiMcp, "{}\n");

  const t3Userdata = join(home, ".t3", "userdata");
  const providerConfig = join(t3Userdata, "providers", "antigravity", "hash123", "config");
  mkdirSync(providerConfig, { recursive: true });
  symlinkSync(geminiMcp, join(providerConfig, "mcp_config.json"));
  writeFileSync(join(t3Userdata, "settings.json"), JSON.stringify({
    mcpServers: { "openviking-memory": { enabled: true, command: "node", args: ["proxy.mjs"] } },
  }));

  const result = installAntigravity({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });

  assert.equal(result.t3Plugins.length, 1);
  assert.equal(resolve(readlinkSync(result.t3Plugins[0])), join(ROOT, "antigravity-memory-plugin"));
  assert.equal(result.t3DeduplicatedMcp.length, 1);
  const providerMcpPath = join(providerConfig, "mcp_config.json");
  assert.equal(lstatSync(providerMcpPath).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(readFileSync(providerMcpPath, "utf8")), {});
});

test("rejects malformed mcp_config.json before making changes and hides its content", (t) => {
  const home = makeHome(t);
  const geminiConfigDir = join(home, ".gemini", "config");
  mkdirSync(geminiConfigDir, { recursive: true });
  const mcpPath = join(geminiConfigDir, "mcp_config.json");
  writeFileSync(mcpPath, '{"secret": "do-not-leak"');

  assert.throws(
    () => installAntigravity({ home, env: {}, packageRoot: ROOT, log: () => {} }),
    (error) => /Invalid Antigravity mcp_config\.json/.test(error.message) && !error.message.includes("do-not-leak"),
  );
  assert.equal(existsSync(join(geminiConfigDir, "plugins", "openviking-memory")), false);
});

test("T3 MCP deduplication preserves sibling MCP servers and top-level fields while removing openviking-memory", (t) => {
  const home = makeHome(t);
  const geminiMcp = join(home, ".gemini", "config", "mcp_config.json");
  mkdirSync(dirname(geminiMcp), { recursive: true });
  writeFileSync(geminiMcp, JSON.stringify({
    customField: "keep-me",
    mcpServers: {
      gitlab: { command: "npx", args: ["-y", "gitlab-mcp"] },
      "openviking-memory": { command: "/old/node", args: ["/old/proxy.mjs"] },
    },
  }, null, 2) + "\n");

  const t3Userdata = join(home, ".t3", "userdata");
  const providerConfig = join(t3Userdata, "providers", "antigravity", "hash456", "config");
  mkdirSync(providerConfig, { recursive: true });
  const providerMcpPath = join(providerConfig, "mcp_config.json");
  symlinkSync(geminiMcp, providerMcpPath);
  writeFileSync(join(t3Userdata, "settings.json"), JSON.stringify({
    mcpServers: { "openviking-memory": { command: "node", args: ["proxy.mjs"] } },
  }));

  const first = installAntigravity({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });

  assert.deepEqual(first.t3DeduplicatedMcp, [providerMcpPath]);
  assert.equal(lstatSync(providerMcpPath).isSymbolicLink(), false);
  if (process.platform !== "win32") assert.equal(statSync(providerMcpPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(providerMcpPath, "utf8")), {
    customField: "keep-me",
    mcpServers: {
      gitlab: { command: "npx", args: ["-y", "gitlab-mcp"] },
    },
  });

  const standalone = JSON.parse(readFileSync(geminiMcp, "utf8"));
  assert.deepEqual(standalone.mcpServers.gitlab, { command: "npx", args: ["-y", "gitlab-mcp"] });
  assert.equal(standalone.mcpServers["openviking-memory"].command, "/usr/bin/node");

  const second = installAntigravity({
    home,
    env: {},
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });
  assert.deepEqual(second.t3DeduplicatedMcp, []);
});

test("disabled openviking-memory in T3 settings does not trigger MCP deduplication", (t) => {
  for (const entry of [
    { enabled: false, command: "node", args: ["proxy.mjs"] },
    { disabled: true, command: "node", args: ["proxy.mjs"] },
  ]) {
    const home = makeHome(t);
    const geminiMcp = join(home, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(geminiMcp), { recursive: true });
    writeFileSync(geminiMcp, JSON.stringify({ mcpServers: { gitlab: { command: "gitlab-mcp", args: [] } } }) + "\n");

    const t3Userdata = join(home, ".t3", "userdata");
    const providerConfig = join(t3Userdata, "providers", "antigravity", "hash789", "config");
    mkdirSync(providerConfig, { recursive: true });
    const providerMcpPath = join(providerConfig, "mcp_config.json");
    symlinkSync(geminiMcp, providerMcpPath);
    writeFileSync(join(t3Userdata, "settings.json"), JSON.stringify({
      mcpServers: { "openviking-memory": entry },
    }));

    const result = installAntigravity({
      home,
      env: {},
      packageRoot: ROOT,
      nodePath: "/usr/bin/node",
      log: () => {},
    });

    assert.deepEqual(result.t3DeduplicatedMcp, []);
    assert.equal(lstatSync(providerMcpPath).isSymbolicLink(), true);
  }
});

test("respects T3CODE_HOME and aborts before mutating ~/.gemini/config when a T3 provider plugin path is blocked", (t) => {
  const home = makeHome(t);
  const customT3 = join(home, "custom-t3code");
  const providerConfig = join(customT3, "userdata", "providers", "antigravity", "hash999", "config");
  const blockingDir = join(providerConfig, "plugins", "openviking-memory");
  mkdirSync(blockingDir, { recursive: true });

  const geminiConfigDir = join(home, ".gemini", "config");
  const geminiMcp = join(geminiConfigDir, "mcp_config.json");
  mkdirSync(geminiConfigDir, { recursive: true });
  const original = JSON.stringify({ mcpServers: { other: { command: "other", args: [] } } }) + "\n";
  writeFileSync(geminiMcp, original);

  assert.throws(
    () => installAntigravity({
      home,
      env: { T3CODE_HOME: customT3, T3_HOME: join(home, "ignored-t3-home") },
      packageRoot: ROOT,
      nodePath: "/usr/bin/node",
      log: () => {},
    }),
    /Existing non-symlink plugin path/,
  );

  assert.equal(existsSync(join(geminiConfigDir, "plugins", "openviking-memory")), false);
  assert.equal(readFileSync(geminiMcp, "utf8"), original);

  rmSync(blockingDir, { recursive: true, force: true });
  const result = installAntigravity({
    home,
    env: { T3CODE_HOME: customT3, T3_HOME: join(home, "ignored-t3-home") },
    packageRoot: ROOT,
    nodePath: "/usr/bin/node",
    log: () => {},
  });
  assert.deepEqual(result.t3Plugins, [blockingDir]);
  assert.equal(lstatSync(blockingDir).isSymbolicLink(), true);
});
