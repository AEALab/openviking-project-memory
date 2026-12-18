// Community modification (2026-11-05): shared read-mode command and directory validation.
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeConnectionUrl(value) {
  const url = text(value);
  try { return new URL(url).href; }
  catch { return url; }
}

export function readIdentity(config) {
  return JSON.stringify([
    normalizeConnectionUrl(config.baseUrl).replace(/\/+$/, ""), text(config.apiKey),
    text(config.account), text(config.user),
  ]);
}

export function sourceConfig(name, path, primaryCfg, file) {
  try {
    file ??= JSON.parse(readFileSync(path, "utf8"));
    if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error();
    for (const key of ["url", "api_key", "account", "account_id", "user", "user_id", "actor_peer_id", "peer_id"]) {
      if (file[key] !== undefined && typeof file[key] !== "string") throw new Error();
    }
    const baseUrl = text(file.url).replace(/\/+$/, "");
    const url = new URL(baseUrl);
    if (!/^https?:\/\//i.test(baseUrl) || !["http:", "https:"].includes(url.protocol)
      || !url.hostname || url.username || url.password || url.search || url.hash
      || !text(file.api_key)) throw new Error();
    const account = text(file.account) || text(file.account_id);
    const user = text(file.user) || text(file.user_id);
    const plugin = file.plugin ?? {};
    const scoped = plugin.codex ?? {};
    if (typeof plugin !== "object" || Array.isArray(plugin)
      || typeof scoped !== "object" || Array.isArray(scoped)) throw new Error();
    const explicitMode = scoped.authMode ?? scoped.auth_mode
      ?? plugin.authMode ?? plugin.auth_mode ?? file.authMode ?? file.auth_mode;
    const authMode = explicitMode === undefined
      ? ((account || user) ? "trusted" : "api_key") : text(explicitMode).toLowerCase();
    if (!["trusted", "api_key"].includes(authMode)) throw new Error();
    const recallPeerScope = scoped.recallPeerScope ?? plugin.recallPeerScope ?? "all";
    if (!["actor", "all"].includes(recallPeerScope)) throw new Error();
    return {
      ...primaryCfg, configPath: path, cliConfigPath: path, ovConfigPath: null,
      credentialSource: "ovcli", baseUrl, apiKey: text(file.api_key), account, user,
      peerId: text(file.actor_peer_id) || text(file.peer_id), authMode,
      sendIdentityHeaders: authMode === "trusted", mcpUrl: baseUrl + "/mcp",
      workspacePeer: false, recallPeerScope,
    };
  } catch {
    throw new Error("Invalid OpenViking read source: " + name);
  }
}

export function canonicalDirectory(path) {
  const absolute = resolve(path);
  let ancestor = absolute;
  while (true) {
    try { return resolve(realpathSync(ancestor), relative(ancestor, absolute)); }
    catch (error) {
      if (error.code !== "ENOENT" || dirname(ancestor) === ancestor) {
        throw new Error("Invalid OpenViking read routing directory");
      }
      ancestor = dirname(ancestor);
    }
  }
}

function resolveDirectoryRule(directories, cwd, values) {
  let value = null;
  let matchedDirectory = null;
  if (directories !== undefined) {
    if (!directories || typeof directories !== "object" || Array.isArray(directories)) {
      throw new Error("Invalid OpenViking read routing directories");
    }
    const current = canonicalDirectory(cwd);
    let closest = "";
    for (const [directory, override] of Object.entries(directories)) {
      const expanded = directory.startsWith("~/") ? join(homedir(), directory.slice(2)) : directory;
      if (!isAbsolute(expanded) || !values.includes(override)) {
        throw new Error("Invalid OpenViking read routing directory");
      }
      const path = canonicalDirectory(expanded);
      const child = relative(path, current);
      if ((child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)))
        && path.length > closest.length) {
        closest = path;
        value = override;
        matchedDirectory = directory;
      }
    }
  }
  return { value, matchedDirectory };
}

export function resolveReadMode(routing, cwd = process.cwd()) {
  if (!routing || typeof routing !== "object" || Array.isArray(routing)
    || !["separate", "combined"].includes(routing.mode)) {
    throw new Error("Invalid OpenViking read routing");
  }
  const { value, matchedDirectory } = resolveDirectoryRule(routing.directories, cwd, ["separate", "combined"]);
  return { mode: value ?? routing.mode, matchedDirectory };
}

export function resolveWriteSource(routing, cwd = process.cwd()) {
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) {
    throw new Error("Invalid OpenViking read routing");
  }
  const { value, matchedDirectory } = resolveDirectoryRule(routing.writeDirectories, cwd, ["local", "team", "default"]);
  return { source: value, matchedDirectory };
}

export function resolveReadRouting(primaryCfg, routing, cwd = process.cwd(),
  routingPath = join(homedir(), ".openviking", "read-routing.json"), readSource = sourceConfig) {
  const separate = {
    mode: "separate", sources: [{ name: "current", config: primaryCfg, primary: true }],
    watchedPaths: [routingPath],
  };
  const { mode } = resolveReadMode(routing, cwd);
  if (mode === "separate") return separate;
  if (!routing.sources || typeof routing.sources !== "object" || Array.isArray(routing.sources)
    || Object.keys(routing.sources).length !== 2
    || !Object.hasOwn(routing.sources, "local") || !Object.hasOwn(routing.sources, "team")) {
    throw new Error("Combined OpenViking reads require local and team sources");
  }
  const watchedPaths = [routingPath];
  const sources = [];
  for (const name of ["local", "team"]) {
    let path = text(routing.sources[name]);
    if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
    if (!path || !isAbsolute(path)) throw new Error("OpenViking read source path must be absolute: " + name);
    path = resolve(path);
    watchedPaths.push(path);
    let config = readSource(name, path, primaryCfg);
    const primary = readIdentity(config) === readIdentity(primaryCfg);
    if (primary) config = { ...config, ...primaryCfg, mcpUrl: primaryCfg.mcpUrl || config.mcpUrl };
    else if (config.recallPeerScope === "actor" && !config.peerId) {
      throw new Error("Actor-scoped OpenViking read source requires its own peer: " + name);
    }
    const duplicate = sources.find((source) => readIdentity(source.config) === readIdentity(config));
    if (duplicate) {
      duplicate.names = [...(duplicate.names || [duplicate.name]), name];
      duplicate.primary ||= primary;
    } else sources.push({ name, config, primary });
  }
  if (!sources.some((source) => source.primary)) {
    throw new Error("Primary OpenViking identity does not match a read source");
  }
  return { mode: "combined", sources, watchedPaths: [...new Set(watchedPaths)] };
}

export function loadReadRouting(primaryCfg, cwd = process.cwd()) {
  const routingPath = join(homedir(), ".openviking", "read-routing.json");
  let routing;
  try { routing = JSON.parse(readFileSync(routingPath, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") routing = { mode: "separate" };
    else throw new Error("Invalid OpenViking read routing");
  }
  return resolveReadRouting(primaryCfg, routing, cwd, routingPath);
}

export async function requestReadJSON(source, path, init = {}, options = {}) {
  const cfg = source.config;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || cfg.timeoutMs || 15000);
  try {
    const headers = { "Content-Type": "application/json" };
    if (cfg.apiKey) { headers.Authorization = "Bearer " + cfg.apiKey; headers["X-API-Key"] = cfg.apiKey; }
    if (cfg.sendIdentityHeaders && cfg.account) headers["X-OpenViking-Account"] = cfg.account;
    if (cfg.sendIdentityHeaders && cfg.user) headers["X-OpenViking-User"] = cfg.user;
    const peer = options.actorPeerId ?? cfg.peerId;
    if (peer) headers["X-OpenViking-Actor-Peer"] = peer;
    if (cfg.userAgent) headers["User-Agent"] = cfg.userAgent;
    const res = await fetch(cfg.baseUrl + path, { ...init, headers, signal: controller.signal, redirect: "error" });
    const body = await res.json().catch(() => null);
    if (!body) return { ok: false, status: res.status, result: null };
    if (!res.ok || body.status === "error") {
      return { ok: false, status: res.status, result: null, error: body.error || body };
    }
    return { ok: true, status: res.status, result: body.result ?? body };
  } catch {
    const timedOut = Boolean(controller.signal.aborted);
    return { ok: false, status: 0, timedOut, result: null,
      error: { message: timedOut ? "OpenViking read timed out" : "OpenViking read failed" } };
  } finally { clearTimeout(timer); }
}

const DEFAULT_HEALTH_TIMEOUT_MS = 1500;
const DEFAULT_SOURCE_COOLDOWN_MS = 60_000;

export function resolveHealthTimeoutMs(fallbackTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, env = process.env) {
  const raw = env?.OPENVIKING_HEALTH_TIMEOUT_MS;
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(200, Math.floor(parsed));
  }
  const base = Number(fallbackTimeoutMs);
  if (Number.isFinite(base) && base > 0) return Math.max(200, Math.min(Math.floor(base), DEFAULT_HEALTH_TIMEOUT_MS));
  return DEFAULT_HEALTH_TIMEOUT_MS;
}

export function resolveSourceCooldownMs(env = process.env) {
  const raw = env?.OPENVIKING_SOURCE_COOLDOWN_MS;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_SOURCE_COOLDOWN_MS;
  const lowered = String(raw).trim().toLowerCase();
  if (lowered === "0" || lowered === "off" || lowered === "false" || lowered === "no") return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_SOURCE_COOLDOWN_MS;
}

function cooldownFilePath(stateDir) {
  const dir = text(stateDir);
  if (!dir) return "";
  return join(dir, "source-health", "cooldown.json");
}

function sourceCooldownKey(baseUrl, scope = "health") {
  const normalized = normalizeConnectionUrl(baseUrl).replace(/\/+$/, "");
  return normalized ? `${scope}:${normalized}` : "";
}

function readCooldownStore(filePath) {
  if (!filePath) return {};
  try {
    const data = JSON.parse(readFileSync(filePath, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeCooldownStore(filePath, store) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Best-effort cooldown persistence must never break hook execution.
  }
}

export function isSourceCoolingDown(baseUrl, { scope = "health", stateDir = "", now = Date.now(), env = process.env } = {}) {
  if (resolveSourceCooldownMs(env) <= 0 || !baseUrl || !stateDir) return false;
  const store = readCooldownStore(cooldownFilePath(stateDir));
  const scopes = scope === "search" ? ["health", "search"] : [scope];
  for (const candidate of scopes) {
    const key = sourceCooldownKey(baseUrl, candidate);
    const until = Number(store[key]?.until || 0);
    if (Number.isFinite(until) && until > now) return true;
  }
  return false;
}

export function markSourceCooldown(baseUrl, {
  scope = "health",
  stateDir = "",
  cooldownMs,
  now = Date.now(),
  env = process.env,
} = {}) {
  const ttl = cooldownMs !== undefined ? Math.max(0, Math.floor(Number(cooldownMs) || 0)) : resolveSourceCooldownMs(env);
  if (ttl <= 0 || !baseUrl || !stateDir) return false;
  const key = sourceCooldownKey(baseUrl, scope);
  if (!key) return false;
  const filePath = cooldownFilePath(stateDir);
  const store = readCooldownStore(filePath);
  for (const [entryKey, entry] of Object.entries(store)) {
    if (!(Number(entry?.until) > now)) delete store[entryKey];
  }
  store[key] = { until: now + ttl, updatedAt: now };
  writeCooldownStore(filePath, store);
  return true;
}

export function clearSourceCooldown(baseUrl, { scope = "health", stateDir = "" } = {}) {
  if (!baseUrl || !stateDir) return false;
  const key = sourceCooldownKey(baseUrl, scope);
  if (!key) return false;
  const filePath = cooldownFilePath(stateDir);
  const store = readCooldownStore(filePath);
  if (!Object.prototype.hasOwnProperty.call(store, key)) return false;
  delete store[key];
  writeCooldownStore(filePath, store);
  return true;
}

export function formatReadSource(name, content) {
  const label = String(name).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
  })[char]);
  return '<openviking-read-source name="' + label + '">\n'
    + "OpenViking source: " + label + '. Use MCP _ov_source="' + label + '" for follow-up reads.\n'
    + String(content) + "\n</openviking-read-source>";
}
