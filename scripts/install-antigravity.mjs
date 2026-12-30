#!/usr/bin/env node
// Community addition: register Antigravity & T3 Code adapter plugin and MCP without changing credentials.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_NAME = "openviking-memory";

function writeAtomicPrivate(path, content) {
  const temporary = path + ".openviking-project-memory.tmp-" + randomUUID();
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function replaceSymlinkAtomicPrivate(path, content) {
  const temporary = path + ".openviking-project-memory.tmp-" + randomUUID();
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    if (process.platform === "win32") rmSync(path, { force: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function assertLinkablePluginPath(pluginsDir) {
  const linkPath = join(pluginsDir, PLUGIN_NAME);
  try {
    const stat = lstatSync(linkPath);
    if (!stat.isSymbolicLink()) {
      throw new Error(`Existing non-symlink plugin path found at ${linkPath}; move or remove it before installing.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function pointsToSamePath(linkPath, targetPath) {
  const linkTarget = resolve(dirname(linkPath), readlinkSync(linkPath));
  if (linkTarget === resolve(targetPath)) return true;
  try {
    return realpathSync(linkPath) === realpathSync(targetPath);
  } catch {
    return false;
  }
}

function buildDeduplicatedMcpConfig(mcpConfig) {
  const cloned = structuredClone(mcpConfig);
  if (cloned.mcpServers && typeof cloned.mcpServers === "object" && !Array.isArray(cloned.mcpServers)) {
    delete cloned.mcpServers[PLUGIN_NAME];
    if (Object.keys(cloned.mcpServers).length === 0) {
      delete cloned.mcpServers;
    }
  }
  return cloned;
}

function readJsonFileOrEmpty(path, label) {
  let raw;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      throw new Error(`${label} must be a regular file; resolve its symlink before installing.`);
    }
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { raw: "", data: {} };
    throw error;
  }
  if (!raw.trim()) return { raw, data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error();
    }
    return { raw, data: parsed };
  } catch {
    throw new Error(`Invalid ${label}; fix it before installing. Its contents were not printed.`);
  }
}

function linkPluginDirectory(pluginsDir, targetDir) {
  mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });
  const linkPath = join(pluginsDir, PLUGIN_NAME);
  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const existingTarget = readlinkSync(linkPath);
      if (resolve(dirname(linkPath), existingTarget) === resolve(targetDir)) {
        return { linkPath, changed: false };
      }
      rmSync(linkPath, { force: true });
    } else {
      throw new Error(`Existing non-symlink plugin path found at ${linkPath}; move or remove it before installing.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  symlinkSync(targetDir, linkPath, "dir");
  return { linkPath, changed: true };
}

function t3HasOpenVikingMcp(t3Dir) {
  const settingsPath = join(t3Dir, "userdata", "settings.json");
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    const entry = parsed?.mcpServers?.[PLUGIN_NAME];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    return entry.enabled !== false && entry.disabled !== true;
  } catch {
    return false;
  }
}

export function installAntigravity({
  env = process.env,
  home = homedir(),
  packageRoot = PACKAGE_ROOT,
  nodePath = process.execPath,
  log = console.log,
} = {}) {
  const pluginSource = resolve(packageRoot, "antigravity-memory-plugin");
  const mcpProxyPath = join(pluginSource, "servers", "mcp-proxy.mjs");
  if (!existsSync(join(pluginSource, "plugin.json")) || !existsSync(mcpProxyPath)) {
    throw new Error("antigravity-memory-plugin is incomplete inside package root: " + packageRoot);
  }

  const geminiDir = resolve(env.GEMINI_DIR || join(home, ".gemini"));
  const geminiConfigDir = join(geminiDir, "config");
  const geminiPluginsDir = join(geminiConfigDir, "plugins");
  const geminiMcpConfigPath = join(geminiConfigDir, "mcp_config.json");

  // Validate mcp_config.json and every plugin destination before mutating any filesystem state.
  const { raw: originalMcpRaw, data: mcpConfig } = readJsonFileOrEmpty(
    geminiMcpConfigPath,
    "Antigravity mcp_config.json",
  );
  if (mcpConfig.mcpServers !== undefined
    && (typeof mcpConfig.mcpServers !== "object" || mcpConfig.mcpServers === null || Array.isArray(mcpConfig.mcpServers))) {
    throw new Error("Invalid Antigravity mcp_config.json mcpServers field.");
  }

  const t3Dir = resolve(env.T3CODE_HOME || env.T3_HOME || join(home, ".t3"));
  const t3AgyProvidersRoot = join(t3Dir, "userdata", "providers", "antigravity");
  const t3ProviderConfigDirs = [];
  if (existsSync(t3AgyProvidersRoot)) {
    for (const entry of readdirSync(t3AgyProvidersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const providerConfigDir = join(t3AgyProvidersRoot, entry.name, "config");
      if (!existsSync(providerConfigDir)) continue;
      t3ProviderConfigDirs.push(providerConfigDir);
    }
  }

  assertLinkablePluginPath(geminiPluginsDir);
  for (const providerConfigDir of t3ProviderConfigDirs) {
    assertLinkablePluginPath(join(providerConfigDir, "plugins"));
  }

  mkdirSync(geminiConfigDir, { recursive: true, mode: 0o700 });
  const geminiPlugin = linkPluginDirectory(geminiPluginsDir, pluginSource);

  const nextMcpConfig = {
    ...mcpConfig,
    mcpServers: {
      ...(mcpConfig.mcpServers || {}),
      [PLUGIN_NAME]: {
        command: nodePath,
        args: [mcpProxyPath],
        disabled: false,
      },
    },
  };
  const nextMcpRaw = JSON.stringify(nextMcpConfig, null, 2) + "\n";

  let mcpBackup = null;
  if (nextMcpRaw !== originalMcpRaw) {
    if (originalMcpRaw.trim()) {
      mcpBackup = geminiMcpConfigPath + ".openviking-project-memory.backup-" + Date.now() + "-" + randomUUID();
      writeFileSync(mcpBackup, originalMcpRaw, { flag: "wx", mode: 0o600 });
    }
    writeAtomicPrivate(geminiMcpConfigPath, nextMcpRaw);
  }

  // Register into any existing T3 Code Antigravity provider instances.
  const t3HasGlobalMcp = t3HasOpenVikingMcp(t3Dir);
  const deduplicatedMcpRaw = JSON.stringify(buildDeduplicatedMcpConfig(mcpConfig), null, 2) + "\n";
  const t3Plugins = [];
  const t3DeduplicatedMcp = [];

  for (const providerConfigDir of t3ProviderConfigDirs) {
    const linked = linkPluginDirectory(join(providerConfigDir, "plugins"), pluginSource);
    t3Plugins.push(linked.linkPath);

    // If T3 Code already injects an enabled openviking-memory via its own MCP settings and this
    // provider's mcp_config.json is symlinked to ~/.gemini/config/mcp_config.json, replace the
    // symlink with a standalone copy without openviking-memory so sibling MCP servers survive.
    const providerMcpPath = join(providerConfigDir, "mcp_config.json");
    if (t3HasGlobalMcp) {
      try {
        const st = lstatSync(providerMcpPath);
        if (st.isSymbolicLink() && pointsToSamePath(providerMcpPath, geminiMcpConfigPath)) {
          replaceSymlinkAtomicPrivate(providerMcpPath, deduplicatedMcpRaw);
          t3DeduplicatedMcp.push(providerMcpPath);
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  log("OpenViking Project Memory (Antigravity / T3 Code) 已注册：");
  log("  独立 Antigravity 插件：" + geminiPlugin.linkPath);
  log("  独立 Antigravity MCP：" + geminiMcpConfigPath);
  if (mcpBackup) log("  原 Antigravity MCP 备份：" + mcpBackup);
  if (t3Plugins.length > 0) {
    for (const p of t3Plugins) log("  T3 Code Antigravity 插件：" + p);
  }
  if (t3DeduplicatedMcp.length > 0) {
    log("  已避免 T3 Code Antigravity MCP 重复加载：" + t3DeduplicatedMcp.join(", "));
  }
  log("请新建会话或重启 Antigravity / T3 Code 使插件与 MCP 生效。");

  return {
    geminiPluginPath: geminiPlugin.linkPath,
    geminiMcpConfigPath,
    mcpBackup,
    t3Plugins,
    t3DeduplicatedMcp,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    installAntigravity();
  } catch (error) {
    console.error("OpenViking Project Memory: " + error.message);
    process.exitCode = 1;
  }
}
