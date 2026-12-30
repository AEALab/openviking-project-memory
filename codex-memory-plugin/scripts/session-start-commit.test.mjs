// Community modification (2026-11-05): isolated fixture homes and verified session routes.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function writeJson(res, value) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

async function withMockOpenViking(handler, fn) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: String(error?.stack || error) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runSessionStart(input, env) {
  const fixtureHome = join(env.OPENVIKING_CODEX_STATE_DIR, "home");
  await mkdir(join(fixtureHome, ".codex"), { recursive: true });
  await writeFile(join(fixtureHome, ".codex", "config.toml"), "");
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("OPENVIKING_") || key.startsWith("CODEX_") || key.startsWith("NODE_")) delete cleanEnv[key];
  }
  const childEnv = { ...cleanEnv, ...env, HOME: fixtureHome, USERPROFILE: fixtureHome, CODEX_HOME: join(fixtureHome, ".codex") };
  // Fixtures represent already attributed sessions, as real captures create them.
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { readFile, readdir, rm } from "node:fs/promises";
    import { join } from "node:path";
    import { loadConfig } from ${JSON.stringify(pathToFileURL(join(SCRIPT_DIR, "config.mjs")).href)};
    import { saveState } from ${JSON.stringify(pathToFileURL(join(SCRIPT_DIR, "session-state.mjs")).href)};
    const cfg = loadConfig();
    const dir = process.env.OPENVIKING_CODEX_STATE_DIR;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const path = join(dir, entry.name);
      const state = JSON.parse(await readFile(path, "utf8"));
      if (!state.codexSessionId) continue;
      await rm(path);
      await saveState(state, { cfg, touch: false });
    }
  `], { env: childEnv, cwd: fixtureHome });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPT_DIR, "session-start-commit.mjs")], {
      env: childEnv,
      cwd: fixtureHome,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`session-start-commit exited ${code}: ${stderr}`));
        return;
      }
      resolve({ output: JSON.parse(stdout.trim()), stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function baseEnv(baseUrl, stateDir) {
  return {
    OPENVIKING_URL: baseUrl,
    OPENVIKING_CREDENTIAL_SOURCE: "env",
    OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
    OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
    OPENVIKING_CODEX_STATE_DIR: stateDir,
    OPENVIKING_RECALL_COMPRESS_DETECT_ON_STARTUP: "0",
    OPENVIKING_TIMEOUT_MS: "5000",
    OPENVIKING_CAPTURE_TIMEOUT_MS: "5000",
  };
}

function profileHandler(requests, { archiveOverview = "" } = {}) {
  return async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({
      method: req.method,
      path: url.pathname,
      uri: url.searchParams.get("uri"),
      actorPeerId: req.headers["x-openviking-actor-peer"] || "",
    });

    if (req.method === "GET" && url.pathname === "/health") {
      writeJson(res, { status: "ok", result: { healthy: true } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/system/status") {
      writeJson(res, { status: "ok", result: { user: "zeus" } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/content/read") {
      writeJson(res, {
        status: "ok",
        result: "# Zeus\nWorks on OpenViking integrations.\nPrefers concise implementation notes.",
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/fs/ls") {
      const uri = url.searchParams.get("uri");
      if (uri === "viking://user") {
        writeJson(res, {
          status: "ok",
          result: [{ name: "zeus", isDir: true }],
        });
        return;
      }
      if (uri?.endsWith("/preferences")) {
        writeJson(res, {
          status: "ok",
          result: [{
            name: "workflow.md",
            rel_path: "zeus/workflow.md",
            abstract: "Prefer focused changes and targeted tests.",
            isDir: false,
          }],
        });
        return;
      }
      if (uri?.endsWith("/entities")) {
        writeJson(res, {
          status: "ok",
          result: [{
            name: "openviking.md",
            rel_path: "software/openviking.md",
            abstract: "OpenViking memory and context platform.",
            isDir: false,
          }],
        });
        return;
      }
    }
    if (req.method === "GET" && url.pathname.endsWith("/context")) {
      writeJson(res, {
        status: "ok",
        result: {
          latest_archive_overview: archiveOverview,
          pre_archive_abstracts: [],
        },
      });
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/commit")) {
      writeJson(res, {
        status: "ok",
        result: {
          archived: true,
          task_id: "task-profile-test",
          trace_id: "trace-session-start",
        },
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "error", error: "not found" }));
  };
}

test("startup injects the shared profile block with workspace peer routing", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-session-start-"));
  const requests = [];
  try {
    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        {
          session_id: "startup-profile",
          source: "startup",
          cwd: "/tmp/codex-profile",
          hook_event_name: "SessionStart",
        },
        baseEnv(baseUrl, stateDir),
      );

      assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
      assert.match(output.hookSpecificOutput.additionalContext, /source="session-start"/);
      assert.match(output.hookSpecificOutput.additionalContext, /<user-profile uri="viking:\/\/user\/zeus\/memories\/profile\.md">/);
      assert.match(output.hookSpecificOutput.additionalContext, /Works on OpenViking integrations/);
      assert.match(output.hookSpecificOutput.additionalContext, /zeus\/workflow\.md/);
      assert.match(output.hookSpecificOutput.additionalContext, /software\/openviking\.md/);
      assert.equal(output.systemMessage, undefined);
    });

    const profileRequests = requests.filter((request) =>
      request.path === "/api/v1/content/read" || request.path === "/api/v1/fs/ls"
    );
    assert.ok(profileRequests.length >= 4);
    assert.ok(profileRequests.every((request) => request.actorPeerId === "-tmp-codex-profile"));
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("startup preserves the existing commit systemMessage alongside profile context", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-session-commit-"));
  const requests = [];
  try {
    await mkdir(stateDir, { recursive: true });
    const now = Date.now();
    await writeFile(join(stateDir, "old-session.json"), JSON.stringify({
      codexSessionId: "old-session",
      ovSessionId: "cx-old-session",
      capturedTurnCount: 2,
      createdAt: now - 1000,
      lastUpdatedAt: now,
    }));

    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        {
          session_id: "new-session",
          source: "startup",
          cwd: "/tmp/codex-commit",
          hook_event_name: "SessionStart",
        },
        baseEnv(baseUrl, stateDir),
      );

      assert.match(output.hookSpecificOutput.additionalContext, /Works on OpenViking integrations/);
      assert.equal(
        output.systemMessage,
        "OpenViking session cx-old-session is committed (trace_id=trace-session-start)",
      );
    });

    assert.ok(requests.some((request) =>
      request.method === "POST"
      && request.path === "/api/v1/sessions/cx-old-session/commit"
    ));
    const state = JSON.parse(await readFile(join(stateDir, "old-session.json"), "utf-8"));
    assert.equal(state.ovSessionId, null);
    assert.equal(state.capturedTurnCount, 2);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("startup ignores committed cursor-only states", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-cursor-only-"));
  const requests = [];
  try {
    const now = Date.now();
    await Promise.all([
      writeFile(join(stateDir, "recent.json"), JSON.stringify({
        codexSessionId: "recent",
        ovSessionId: null,
        capturedTurnCount: 4,
        createdAt: now - 500,
        lastUpdatedAt: now,
      })),
      writeFile(join(stateDir, "stale.json"), JSON.stringify({
        codexSessionId: "stale",
        ovSessionId: null,
        capturedTurnCount: 6,
        createdAt: now - 20_000,
        lastUpdatedAt: now - 10_000,
      })),
    ]);

    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      await runSessionStart(
        { session_id: "new-session", source: "startup", cwd: "/tmp/codex-cursor-only" },
        {
          ...baseEnv(baseUrl, stateDir),
          OPENVIKING_CODEX_ACTIVE_WINDOW_MS: "1000",
          OPENVIKING_CODEX_IDLE_TTL_MS: "5000",
        },
      );
    });

    const [recent, stale] = await Promise.all([
      readFile(join(stateDir, "recent.json"), "utf-8"),
      readFile(join(stateDir, "stale.json"), "utf-8"),
    ]);
    assert.equal(JSON.parse(recent).capturedTurnCount, 4);
    assert.equal(JSON.parse(stale).capturedTurnCount, 6);
    assert.equal(requests.some((request) => request.path.endsWith("/commit")), false);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("startup retires cursor-only states once their retention window closes", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-cursor-retention-"));
  const requests = [];
  try {
    const now = Date.now();
    await Promise.all([
      writeFile(join(stateDir, "expired.json"), JSON.stringify({
        codexSessionId: "expired",
        ovSessionId: null,
        capturedTurnCount: 6,
        createdAt: now - 20_000,
        lastUpdatedAt: now - 10_000,
      })),
      writeFile(join(stateDir, "keeper.json"), JSON.stringify({
        codexSessionId: "keeper",
        ovSessionId: null,
        capturedTurnCount: 4,
        createdAt: now - 8_000,
        lastUpdatedAt: now - 6_000,
      })),
      writeFile(join(stateDir, "empty.json"), JSON.stringify({
        codexSessionId: "empty",
        ovSessionId: null,
        capturedTurnCount: 0,
        createdAt: now - 8_000,
        lastUpdatedAt: now - 6_000,
      })),
    ]);

    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      await runSessionStart(
        { session_id: "new-session", source: "startup", cwd: "/tmp/codex-cursor-retention" },
        {
          ...baseEnv(baseUrl, stateDir),
          OPENVIKING_CODEX_ACTIVE_WINDOW_MS: "500",
          OPENVIKING_CODEX_IDLE_TTL_MS: "5000",
          OPENVIKING_CODEX_COMMITTED_TTL_MS: "8000",
        },
      );
    });

    const files = await readdir(stateDir);
    assert.equal(files.includes("expired.json"), false);
    assert.equal(files.includes("empty.json"), false);
    assert.equal(JSON.parse(await readFile(join(stateDir, "keeper.json"), "utf-8")).capturedTurnCount, 4);
    assert.equal(requests.some((request) => request.path.endsWith("/commit")), false);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("startup defers to idle TTL when a cursor-only session is still active", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-active-cursor-"));
  const requests = [];
  try {
    const now = Date.now();
    await Promise.all([
      writeFile(join(stateDir, "live.json"), JSON.stringify({
        codexSessionId: "live",
        ovSessionId: "cx-live",
        capturedTurnCount: 2,
        createdAt: now - 2_000,
        lastUpdatedAt: now - 100,
      })),
      // Just committed by PreCompact, so cursor-only — but still running.
      writeFile(join(stateDir, "compacted.json"), JSON.stringify({
        codexSessionId: "compacted",
        ovSessionId: null,
        capturedTurnCount: 5,
        createdAt: now - 2_000,
        lastUpdatedAt: now - 100,
      })),
    ]);

    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        { session_id: "new-session", source: "startup", cwd: "/tmp/codex-active-cursor" },
        {
          ...baseEnv(baseUrl, stateDir),
          OPENVIKING_CODEX_ACTIVE_WINDOW_MS: "60000",
          OPENVIKING_CODEX_IDLE_TTL_MS: "1800000",
        },
      );
      assert.equal(output.systemMessage, undefined);
    });

    assert.equal(requests.some((request) => request.path.endsWith("/commit")), false);
    const live = JSON.parse(await readFile(join(stateDir, "live.json"), "utf-8"));
    assert.equal(live.ovSessionId, "cx-live");
    assert.equal(JSON.parse(await readFile(join(stateDir, "compacted.json"), "utf-8")).capturedTurnCount, 5);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

for (const blocked of ["recent", "idle", "expired-cursor", "current"]) {
  test(`startup preserves a live ${blocked} lock and still commits another idle session`, async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-live-lock-"));
    const requests = [];
    const blockedId = blocked === "current" ? "new-session" : "a-blocked";
    const lockPath = join(stateDir, blockedId + ".lock");
    const lock = JSON.stringify({ pid: process.pid });
    const debugLogPath = join(stateDir, "debug.log");
    try {
      const now = Date.now();
      if (blocked !== "current") {
        await writeFile(join(stateDir, blockedId + ".json"), JSON.stringify({
          codexSessionId: blockedId,
          ovSessionId: blocked === "expired-cursor" ? null : "cx-" + blockedId,
          capturedTurnCount: 3,
          createdAt: now - 32 * 86400000,
          lastUpdatedAt: now - (blocked === "recent" ? 1000 : 31 * 86400000),
        }));
      }
      await writeFile(lockPath, lock);
      await writeFile(join(stateDir, "z-healthy.json"), JSON.stringify({
        codexSessionId: "z-healthy",
        ovSessionId: "cx-z-healthy",
        capturedTurnCount: 2,
        createdAt: now - 3600000,
        lastUpdatedAt: now - 3600000,
      }));
      await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
        const { output } = await runSessionStart(
          { session_id: "new-session", source: "startup", cwd: "/tmp/codex-live-lock" },
          {
            ...baseEnv(baseUrl, stateDir),
            OPENVIKING_CAPTURE_TIMEOUT_MS: "250",
            OPENVIKING_DEBUG: "1",
            OPENVIKING_DEBUG_LOG: debugLogPath,
          },
        );
        assert.match(output.hookSpecificOutput.additionalContext, /Works on OpenViking integrations/);
        assert.match(output.systemMessage, /cx-z-healthy is committed/);
      });
      assert.deepEqual(requests.filter((request) => request.path.endsWith("/commit")).map((request) => request.path),
        ["/api/v1/sessions/cx-z-healthy/commit"]);
      const healthy = JSON.parse(await readFile(join(stateDir, "z-healthy.json"), "utf8"));
      assert.equal(healthy.ovSessionId, null);
      assert.equal(healthy.capturedTurnCount, 2);
      assert.equal(await readFile(lockPath, "utf8"), lock);
      if (blocked !== "current") {
        const preserved = JSON.parse(await readFile(join(stateDir, blockedId + ".json"), "utf8"));
        assert.equal(preserved.capturedTurnCount, 3);
        assert.equal(preserved.ovSessionId, blocked === "expired-cursor" ? null : "cx-" + blockedId);
      }
      assert.match(await readFile(debugLogPath, "utf8"), /session_locked/);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
}

test("startup reclaims an abandoned dead-PID lock and commits the orphaned idle session", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-dead-lock-"));
  const requests = [];
  const lockPath = join(stateDir, "dead-owner.lock");
  try {
    const now = Date.now();
    await writeFile(join(stateDir, "dead-owner.json"), JSON.stringify({
      codexSessionId: "dead-owner",
      ovSessionId: "cx-dead-owner",
      capturedTurnCount: 3,
      createdAt: now - 3600_000,
      lastUpdatedAt: now - 3600_000,
    }));
    await writeFile(lockPath, JSON.stringify({ pid: 2147483647 }));
    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        { session_id: "new-session", source: "startup", cwd: "/tmp/codex-dead-lock" },
        baseEnv(baseUrl, stateDir),
      );
      assert.match(output.systemMessage, /cx-dead-owner is committed/);
    });
    const updated = JSON.parse(await readFile(join(stateDir, "dead-owner.json"), "utf8"));
    assert.equal(updated.ovSessionId, null);
    await assert.rejects(readFile(lockPath), { code: "ENOENT" });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("OPENVIKING_SESSION_START_SKIP_HEURISTIC_COMMIT skips 1-active heuristic but still commits idle sessions", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-skip-heuristic-"));
  const requests = [];
  try {
    const now = Date.now();
    await Promise.all([
      writeFile(join(stateDir, "parent-active.json"), JSON.stringify({
        codexSessionId: "parent-active",
        ovSessionId: "cx-parent-active",
        capturedTurnCount: 4,
        createdAt: now - 20_000,
        lastUpdatedAt: now - 5_000,
      })),
      writeFile(join(stateDir, "old-orphan.json"), JSON.stringify({
        codexSessionId: "old-orphan",
        ovSessionId: "cx-old-orphan",
        capturedTurnCount: 2,
        createdAt: now - 3_600_000,
        lastUpdatedAt: now - 3_600_000,
      })),
    ]);
    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        { session_id: "subagent-session", source: "startup", cwd: "/tmp/codex-skip-heuristic" },
        {
          ...baseEnv(baseUrl, stateDir),
          OPENVIKING_SESSION_START_SKIP_HEURISTIC_COMMIT: "1",
        },
      );
      assert.match(output.hookSpecificOutput.additionalContext, /Works on OpenViking integrations/);
      assert.match(output.systemMessage, /cx-old-orphan is committed/);
    });
    const committedPaths = requests.filter((r) => r.path.endsWith("/commit")).map((r) => r.path);
    assert.deepEqual(committedPaths, ["/api/v1/sessions/cx-old-orphan/commit"]);
    const active = JSON.parse(await readFile(join(stateDir, "parent-active.json"), "utf8"));
    assert.equal(active.ovSessionId, "cx-parent-active");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("single-library profile reads respect OPENVIKING_PROFILE_TIMEOUT_MS and mark profile cooldown without poisoning health", async () => {
  const { isSourceCoolingDown } = await import("./read-routing.mjs");
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-profile-timeout-"));
  const requests = [];
  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push(url.pathname);
      if (url.pathname === "/health") {
        writeJson(res, { status: "ok", result: { healthy: true } });
        return;
      }
      if (url.pathname === "/api/v1/system/status" || url.pathname === "/api/v1/fs/ls" || url.pathname === "/api/v1/content/read") {
        return;
      }
      res.writeHead(404);
      res.end();
    }, async (baseUrl) => {
      const env = {
        ...baseEnv(baseUrl, stateDir),
        OPENVIKING_PROFILE_TIMEOUT_MS: "1000",
        OPENVIKING_CAPTURE_TIMEOUT_MS: "15000",
        OPENVIKING_SOURCE_COOLDOWN_MS: "60000",
      };
      const t0 = Date.now();
      const { output } = await runSessionStart(
        { session_id: "slow-profile-1", source: "startup", cwd: "/tmp/codex-profile-timeout" },
        env,
      );
      const elapsed = Date.now() - t0;
      assert.deepEqual(output, {});
      assert.ok(elapsed < 4000, `expected profile timeout ~1s instead of 15s captureTimeoutMs, took ${elapsed}ms`);
      assert.equal(isSourceCoolingDown(baseUrl, { scope: "profile", stateDir }), true);
      assert.equal(isSourceCoolingDown(baseUrl, { scope: "health", stateDir }), false);

      const profileRequestsBefore = requests.filter((p) => p !== "/health").length;
      const second = await runSessionStart(
        { session_id: "slow-profile-2", source: "startup", cwd: "/tmp/codex-profile-timeout" },
        env,
      );
      assert.deepEqual(second.output, {});
      assert.equal(requests.filter((p) => p !== "/health").length, profileRequestsBefore);
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("SessionStart stops idle-TTL commit sweep when deadline budget < 3s and preserves profileContext", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-deadline-stop-"));
  const requests = [];
  try {
    const now = Date.now();
    await writeFile(join(stateDir, "idle-one.json"), JSON.stringify({
      codexSessionId: "idle-one",
      ovSessionId: "cx-idle-one",
      capturedTurnCount: 2,
      createdAt: now - 3_600_000,
      lastUpdatedAt: now - 3_600_000,
    }));
    await withMockOpenViking(profileHandler(requests), async (baseUrl) => {
      const { output } = await runSessionStart(
        { session_id: "tight-deadline", source: "startup", cwd: "/tmp/codex-deadline-stop" },
        {
          ...baseEnv(baseUrl, stateDir),
          OPENVIKING_SESSION_START_DEADLINE_MS: "2500",
        },
      );
      assert.match(output.hookSpecificOutput.additionalContext, /Works on OpenViking integrations/);
      assert.equal(output.systemMessage, undefined);
    });
    assert.equal(requests.some((r) => r.path.endsWith("/commit")), false);
    const preserved = JSON.parse(await readFile(join(stateDir, "idle-one.json"), "utf8"));
    assert.equal(preserved.ovSessionId, "cx-idle-one");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
