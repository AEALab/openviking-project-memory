#!/usr/bin/env node
// Community addition: register Claude Code adapter hooks, skills, and MCP without changing credentials.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_NAME = "openviking-memory";
const SKILL_NAMES = ["openviking-memory", "ov-experience-memory", "ov-memory", "ov-memory-doctor"];
const MANAGED_HOOK_PATTERN = /claude-memory-plugin(?:\/|\\{1,2})hooks(?:\/|\\{1,2})/;

const HOOK_SPECS = [
  { event: "SessionStart", matcher: "startup|clear|resume", script: "session-start.mjs", timeout: 45 },
  { event: "UserPromptSubmit", matcher: "*", script: "user-prompt-submit.mjs", timeout: 45 },
  { event: "Stop", matcher: "*", script: "stop.mjs", timeout: 30 },
  { event: "PreCompact", matcher: "*", script: "pre-compact.mjs", timeout: 60 },
];

function isWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function quoteShellArg(value, platform = process.platform) {
  const text = String(value);
  if (platform === "win32" || isWindowsPath(text)) {
    return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  }
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
}

function writeAtomicPrivate(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".openviking-project-memory.tmp-" + randomUUID();
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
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

function isManagedHookEntry(group) {
  if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(
    (hook) => typeof hook?.command === "string" && MANAGED_HOOK_PATTERN.test(hook.command),
  );
}

export function mergeClaudeHooks(settings, { nodePath, hooksDir }) {
  if (settings.hooks !== undefined
    && (typeof settings.hooks !== "object" || settings.hooks === null || Array.isArray(settings.hooks))) {
    throw new Error("Invalid Claude settings.json hooks field.");
  }
  const joinPath = isWindowsPath(String(hooksDir)) ? win32.join : join;
  const nextHooks = { ...(settings.hooks || {}) };
  for (const spec of HOOK_SPECS) {
    const existing = nextHooks[spec.event];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new Error(`Invalid Claude settings.json hooks.${spec.event} field.`);
    }
    const preserved = (existing || []).filter((group) => !isManagedHookEntry(group));
    const scriptPath = joinPath(hooksDir, spec.script);
    const managedEntry = {
      matcher: spec.matcher,
      hooks: [
        {
          type: "command",
          command: `${quoteShellArg(nodePath)} ${quoteShellArg(scriptPath)}`,
          timeout: spec.timeout,
        },
      ],
    };
    nextHooks[spec.event] = [...preserved, managedEntry];
  }
  return { ...settings, hooks: nextHooks };
}

function linkSkillDirectory(skillsDir, name, targetDir) {
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const linkPath = join(skillsDir, name);
  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const existingTarget = readlinkSync(linkPath);
      if (resolve(dirname(linkPath), existingTarget) === resolve(targetDir)) {
        return { linkPath, changed: false };
      }
      rmSync(linkPath, { force: true });
    } else {
      throw new Error(`Existing non-symlink skill path found at ${linkPath}; move or remove it before installing.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  symlinkSync(targetDir, linkPath, "dir");
  return { linkPath, changed: true };
}

export function installClaude({
  env = process.env,
  home = homedir(),
  packageRoot = PACKAGE_ROOT,
  nodePath = process.execPath,
  log = console.log,
} = {}) {
  const pluginSource = resolve(packageRoot, "claude-memory-plugin");
  const hooksDir = join(pluginSource, "hooks");
  const skillsSourceDir = join(pluginSource, "skills");
  const mcpProxyPath = join(pluginSource, "servers", "mcp-proxy.mjs");

  if (!existsSync(join(pluginSource, ".claude-plugin", "plugin.json")) || !existsSync(mcpProxyPath)) {
    throw new Error("claude-memory-plugin is incomplete inside package root: " + packageRoot);
  }

  const claudeDir = resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const settingsPath = join(claudeDir, "settings.json");
  const skillsDir = join(claudeDir, "skills");
  const claudeJsonPath = resolve(env.CLAUDE_JSON_PATH || join(home, ".claude.json"));

  // Validate both JSON files BEFORE mutating any filesystem state.
  const { raw: originalSettingsRaw, data: settings } = readJsonFileOrEmpty(
    settingsPath,
    "Claude Code settings.json",
  );
  const nextSettings = mergeClaudeHooks(settings, { nodePath, hooksDir });

  const { raw: originalClaudeJsonRaw, data: claudeJson } = readJsonFileOrEmpty(
    claudeJsonPath,
    "Claude Code .claude.json",
  );
  if (claudeJson.mcpServers !== undefined
    && (typeof claudeJson.mcpServers !== "object" || claudeJson.mcpServers === null || Array.isArray(claudeJson.mcpServers))) {
    throw new Error("Invalid Claude Code .claude.json mcpServers field.");
  }

  // Validate skill destinations before linking.
  for (const name of SKILL_NAMES) {
    const dest = join(skillsDir, name);
    try {
      const stat = lstatSync(dest);
      if (!stat.isSymbolicLink()) {
        throw new Error(`Existing non-symlink skill path found at ${dest}; move or remove it before installing.`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  // 1. Update ~/.claude/settings.json hooks
  const nextSettingsRaw = JSON.stringify(nextSettings, null, 2) + "\n";
  let settingsBackup = null;
  if (nextSettingsRaw !== originalSettingsRaw) {
    if (originalSettingsRaw.trim()) {
      settingsBackup = settingsPath + ".openviking-project-memory.backup-" + Date.now() + "-" + randomUUID();
      writeFileSync(settingsBackup, originalSettingsRaw, { flag: "wx", mode: 0o600 });
    }
    writeAtomicPrivate(settingsPath, nextSettingsRaw);
  }

  // 2. Link skills into ~/.claude/skills/
  const linkedSkills = [];
  for (const name of SKILL_NAMES) {
    const linked = linkSkillDirectory(skillsDir, name, join(skillsSourceDir, name));
    linkedSkills.push(linked.linkPath);
  }

  // 3. Register stdio MCP server in ~/.claude.json
  const nextClaudeJson = {
    ...claudeJson,
    mcpServers: {
      ...(claudeJson.mcpServers || {}),
      [PLUGIN_NAME]: {
        type: "stdio",
        command: nodePath,
        args: [mcpProxyPath],
        env: {},
      },
    },
  };
  const nextClaudeJsonRaw = JSON.stringify(nextClaudeJson, null, 2) + "\n";
  let claudeJsonBackup = null;
  if (nextClaudeJsonRaw !== originalClaudeJsonRaw) {
    if (originalClaudeJsonRaw.trim()) {
      claudeJsonBackup = claudeJsonPath + ".openviking-project-memory.backup-" + Date.now() + "-" + randomUUID();
      writeFileSync(claudeJsonBackup, originalClaudeJsonRaw, { flag: "wx", mode: 0o600 });
    }
    writeAtomicPrivate(claudeJsonPath, nextClaudeJsonRaw);
  }

  log("OpenViking Project Memory (Claude Code) 已注册：");
  log("  Claude Code Hooks：" + settingsPath + "（SessionStart / UserPromptSubmit / Stop / PreCompact）");
  if (settingsBackup) log("  原 settings.json 备份：" + settingsBackup);
  log("  Claude Code Skills：" + linkedSkills.join(", "));
  log("  Claude Code MCP：" + claudeJsonPath);
  if (claudeJsonBackup) log("  原 .claude.json 备份：" + claudeJsonBackup);
  log("请新建会话或重启 Claude Code 使 hooks、skills 与 MCP 生效。");

  return {
    settingsPath,
    settingsBackup,
    linkedSkills,
    claudeJsonPath,
    claudeJsonBackup,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    installClaude();
  } catch (error) {
    console.error("OpenViking Project Memory: " + error.message);
    process.exitCode = 1;
  }
}
