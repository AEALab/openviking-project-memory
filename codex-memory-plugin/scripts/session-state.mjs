// Community modification: connection-bound state and serialized session writes.
import { link, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveOpenVikingCredentials } from "./ov-credentials.mjs";
import { deriveCodexSessionId } from "./shared/session-model.mjs";
import { normalizeConnectionUrl } from "./read-routing.mjs";

const DEFAULT_STATE_DIR = join(homedir(), ".openviking", "codex-plugin-state");

function hashConnection(cfg, baseUrl) {
  return createHash("sha256")
    .update(JSON.stringify([baseUrl, cfg.apiKey, cfg.account, cfg.user]))
    .digest("hex").slice(0, 16);
}

export function connectionScope(cfg = resolveOpenVikingCredentials()) {
  return hashConnection(cfg, normalizeConnectionUrl(cfg.baseUrl).replace(/\/+$/, ""));
}

export function getStateDir(cfg) {
  return process.env.OPENVIKING_CODEX_STATE_DIR || join(DEFAULT_STATE_DIR, connectionScope(cfg));
}

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function routePath(id) {
  return join(process.env.OPENVIKING_CODEX_STATE_DIR || DEFAULT_STATE_DIR, "routes", safeId(id) + ".json");
}

function statePath(id, cfg) {
  return join(stateDirectory(id, cfg), safeId(id) + ".json");
}

function readRoute(id) {
  try { return JSON.parse(readFileSync(routePath(id), "utf8")); }
  catch { return null; }
}

function routeMatches(route, cfg) {
  if (typeof route?.scope !== "string" || !/^[a-f0-9]{16}$/.test(route.scope)) return false;
  const identity = connectionScope(cfg);
  return route.identity === undefined
    ? route.scope === identity || route.scope === hashConnection(cfg, cfg.baseUrl)
    : route.identity === identity;
}

function stateDirectory(id, cfg) {
  const route = readRoute(id);
  return process.env.OPENVIKING_CODEX_STATE_DIR
    || join(DEFAULT_STATE_DIR, routeMatches(route, cfg) ? route.scope : connectionScope(cfg));
}

function matchesRoute(id, cfg) {
  return routeMatches(readRoute(id), cfg);
}

export function assertSessionRoute(id, cfg = resolveOpenVikingCredentials()) {
  const path = routePath(id);
  const root = process.env.OPENVIKING_CODEX_STATE_DIR || DEFAULT_STATE_DIR;
  if (!existsSync(path) && (existsSync(statePath(id, cfg))
    || existsSync(join(root, hashConnection(cfg, cfg.baseUrl), safeId(id) + ".json"))
    || existsSync(join(root, safeId(id) + ".json")))) {
    throw new Error("Legacy OpenViking session has no verified connection; start a new Codex conversation.");
  }
  mkdirSync(join(root, "routes"), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) {
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, JSON.stringify({ scope: connectionScope(cfg) }), { flag: "wx", mode: 0o600 });
      try { linkSync(temporary, path); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    } finally { rmSync(temporary, { force: true }); }
  }
  if (!matchesRoute(id, cfg)) {
    throw new Error("OpenViking connection changed for this session; start a new Codex conversation.");
  }
  const route = readRoute(id);
  if (route.identity === undefined && route.scope !== connectionScope(cfg)) {
    // Retain the old directory and lock; only add a verified canonical identity.
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, JSON.stringify({ ...route, identity: connectionScope(cfg) }), { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
  }
}

export function deriveOvSessionId(id) {
  return deriveCodexSessionId(id);
}

export function resolveOvSessionId(state) {
  state.ovSessionId = deriveOvSessionId(state.codexSessionId);
  return state.ovSessionId;
}

function defaultState(id) {
  const now = Date.now();
  return { codexSessionId: id, ovSessionId: null, workspacePeerId: "",
    capturedTurnCount: 0, createdAt: now, lastUpdatedAt: now };
}

export async function loadState(id, cfg = resolveOpenVikingCredentials()) {
  assertSessionRoute(id, cfg);
  try {
    const parsed = JSON.parse(await readFile(statePath(id, cfg), "utf8"));
    if (parsed.codexSessionId !== id) throw new Error("Invalid OpenViking session state");
    return { ...defaultState(id), ...parsed };
  } catch (error) {
    if (error.code === "ENOENT") return defaultState(id);
    // A broken cursor must not cause a complete history replay.
    throw new Error("Invalid OpenViking session state; preserve it and start a new conversation.");
  }
}

export async function saveState(state, { touch = true, cfg = resolveOpenVikingCredentials() } = {}) {
  if (!state?.codexSessionId) return;
  assertSessionRoute(state.codexSessionId, cfg);
  await mkdir(getStateDir(cfg), { recursive: true, mode: 0o700 });
  const next = { ...state,
    lastUpdatedAt: touch || typeof state.lastUpdatedAt !== "number" ? Date.now() : state.lastUpdatedAt };
  const final = statePath(state.codexSessionId, cfg);
  const tmp = final + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    await rename(tmp, final);
  } finally { await rm(tmp, { force: true }); }
}

export async function clearState(id, cfg = resolveOpenVikingCredentials()) {
  if (!matchesRoute(id, cfg)) throw new Error("Refusing to delete an unverified OpenViking session.");
  await rm(statePath(id, cfg), { force: true });
}

export async function listStates(cfg = resolveOpenVikingCredentials()) {
  const directories = new Set([getStateDir(cfg)]);
  if (!process.env.OPENVIKING_CODEX_STATE_DIR) {
    let routes;
    try { routes = await readdir(join(DEFAULT_STATE_DIR, "routes")); }
    catch (error) { if (error.code === "ENOENT") routes = []; else throw error; }
    for (const file of routes) {
      if (!file.endsWith(".json")) continue;
      const route = readRoute(file.slice(0, -5));
      if (routeMatches(route, cfg)) directories.add(join(DEFAULT_STATE_DIR, route.scope));
    }
  }
  const states = [];
  for (const directory of directories) {
    let files;
    try { files = await readdir(directory); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const value = JSON.parse(await readFile(join(directory, file), "utf8"));
        if (value?.codexSessionId && file === safeId(value.codexSessionId) + ".json"
          && matchesRoute(value.codexSessionId, cfg) && stateDirectory(value.codexSessionId, cfg) === directory) states.push(value);
      } catch { /* Unreadable or unassigned states are preserved, never replayed or retired. */ }
    }
  }
  return states;
}

const MAX_STALE_RECLAIM_ATTEMPTS = 5;
const STALE_CORRUPT_LOCK_AGE_MS = 5000;
const STALE_RECLAIM_GUARD_AGE_MS = 10000;

async function tryCreateLockAtomic(path) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: "wx" });
    const owned = await stat(tmp);
    await link(tmp, path);
    return owned;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

async function inspectLockOwner(path, now = Date.now()) {
  let lockStat;
  try {
    lockStat = await stat(path);
  } catch (error) {
    if (error.code === "ENOENT") return { missing: true, abandoned: false, stat: null };
    throw error;
  }
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { missing: true, abandoned: false, stat: null };
    throw error;
  }
  try {
    const owner = JSON.parse(raw);
    if (Number.isInteger(owner?.pid) && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0);
        return { missing: false, abandoned: false, stat: lockStat };
      } catch (probe) {
        return { missing: false, abandoned: probe.code === "ESRCH", stat: lockStat };
      }
    }
  } catch {
    if (now - lockStat.mtimeMs >= STALE_CORRUPT_LOCK_AGE_MS) {
      return { missing: false, abandoned: true, stat: lockStat };
    }
    return { missing: false, abandoned: false, stat: lockStat };
  }
  if (now - lockStat.mtimeMs >= STALE_CORRUPT_LOCK_AGE_MS) {
    return { missing: false, abandoned: true, stat: lockStat };
  }
  return { missing: false, abandoned: false, stat: lockStat };
}

async function reclaimStaleLock(path, expectedStat) {
  const reclaimPath = `${path}.reclaim`;
  let guardHandle = null;
  let guardStat = null;
  try {
    guardHandle = await open(reclaimPath, "wx", 0o600);
    await guardHandle.writeFile(JSON.stringify({ pid: process.pid }));
    guardStat = await guardHandle.stat();
  } catch (error) {
    if (error.code !== "EEXIST") return false;
    try {
      const existingGuard = await stat(reclaimPath);
      if (Date.now() - existingGuard.mtimeMs >= STALE_RECLAIM_GUARD_AGE_MS) {
        await rm(reclaimPath, { force: true }).catch(() => {});
      }
    } catch {
      return false;
    }
    return false;
  }
  try {
    const verified = await inspectLockOwner(path, Date.now());
    if (
      !verified.missing
      && verified.abandoned
      && verified.stat
      && expectedStat
      && verified.stat.ino === expectedStat.ino
      && verified.stat.dev === expectedStat.dev
    ) {
      await rm(path, { force: true });
      return true;
    }
    return verified.missing;
  } finally {
    await guardHandle.close().catch(() => {});
    if (guardStat) {
      try {
        const currentGuard = await stat(reclaimPath);
        if (currentGuard.ino === guardStat.ino && currentGuard.dev === guardStat.dev) {
          await rm(reclaimPath, { force: true });
        }
      } catch {}
    }
  }
}

export async function withSessionLock(id, cfg, action, options = {}) {
  assertSessionRoute(id, cfg);
  const directory = stateDirectory(id, cfg);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, safeId(id) + ".lock");
  const defaultDeadline = Date.now() + Math.min(Number(cfg?.captureTimeoutMs) || 20000, 20000);
  const explicitDeadline = Number(options?.deadlineMs);
  const deadline = Number.isFinite(explicitDeadline) && explicitDeadline > 0
    ? Math.min(defaultDeadline, explicitDeadline)
    : defaultDeadline;
  let ownedStat = null;
  let reclaimAttempts = 0;
  while (!ownedStat) {
    try {
      ownedStat = await tryCreateLockAtomic(path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const status = await inspectLockOwner(path, Date.now());
      if (status.missing) continue;
      if (status.abandoned && reclaimAttempts < MAX_STALE_RECLAIM_ATTEMPTS) {
        reclaimAttempts += 1;
        const reclaimed = await reclaimStaleLock(path, status.stat);
        if (reclaimed) continue;
        if (Date.now() < deadline) {
          await delay(Math.min(25, Math.max(1, deadline - Date.now())));
          continue;
        }
      }
      if (status.abandoned || Date.now() >= deadline) {
        const failure = new Error("OpenViking session lock is busy or abandoned; retry, or verify the lock PID before removing " + path);
        failure.code = "OV_SESSION_LOCKED";
        throw failure;
      }
      await delay(Math.min(25, Math.max(1, deadline - Date.now())));
    }
  }
  try {
    assertSessionRoute(id, cfg);
    return await action();
  } finally {
    try {
      const current = await stat(path);
      if (current.ino === ownedStat.ino && current.dev === ownedStat.dev) await rm(path);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
