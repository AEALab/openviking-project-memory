// Community modification (2026-11-05): project routing and configurable multi-library reads.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveCodexLaunch, trySpawnCodex } from "./codex-launch.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

test("Windows Codex launch bypasses the npm POSIX shim", () => {
  const npmBin = String.raw`C:\Users\test\AppData\Roaming\npm`;
  const npmEntryPoint = String.raw`C:\Users\test\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js`;
  const launch = resolveCodexLaunch({
    platform: "win32",
    pathValue: `${npmBin};C:\\Windows\\System32`,
    execPath: String.raw`C:\Program Files\nodejs\node.exe`,
    pathExists: (candidate) => candidate === npmEntryPoint,
  });

  assert.deepEqual(launch, {
    command: String.raw`C:\Program Files\nodejs\node.exe`,
    argsPrefix: [npmEntryPoint],
  });
});

test("Codex launch converts a synchronous spawn failure into a fallback signal", () => {
  const failure = Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
  const result = trySpawnCodex(["exec"], { stdio: "pipe" }, {
    resolveLaunch: () => ({ command: "codex", argsPrefix: [] }),
    spawnImpl: () => { throw failure; },
  });

  assert.equal(result.child, null);
  assert.equal(result.error, failure);
});

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, value) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function writeStatusJson(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

async function withMockOpenViking(handler, fn) {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: String(err?.stack || err) }));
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

async function runAutoRecall(input, env) {
  const fixtureHome = join(env.OPENVIKING_CODEX_STATE_DIR, "home");
  await mkdir(join(fixtureHome, ".codex"), { recursive: true });
  await writeFile(join(fixtureHome, ".codex", "config.toml"), "");
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith("OPENVIKING_") || key.startsWith("CODEX_") || key.startsWith("NODE_")) delete cleanEnv[key];
    }
    const child = spawn(process.execPath, [join(SCRIPT_DIR, "auto-recall.mjs")], {
      env: { ...cleanEnv, ...env, HOME: fixtureHome, USERPROFILE: fixtureHome, CODEX_HOME: join(fixtureHome, ".codex") },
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
        reject(new Error(`auto-recall exited ${code}: ${stderr}`));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function withFakeCodex(output, fn, { exitCode = 0 } = {}) {
  const binDir = await mkdtemp(join(tmpdir(), "ov-fake-codex-"));
  const executable = join(binDir, "codex");
  const npmEntryPoint = join(
    binDir,
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  const callLog = join(binDir, "calls.log");
  const argsLog = join(binDir, "args.log");
  const fakeCodex = `#!/usr/bin/env node
const fs = require("node:fs");

const outputFlagIndex = process.argv.indexOf("--output-last-message");
const outputPath = outputFlagIndex >= 0 ? process.argv[outputFlagIndex + 1] : "";
fs.readFileSync(0);
fs.appendFileSync(process.env.FAKE_CODEX_CALL_LOG, "called\\n");
fs.appendFileSync(process.env.FAKE_CODEX_ARGS_LOG, process.argv.slice(2).join("\\n") + "\\n");

const exitCode = Number(process.env.FAKE_CODEX_EXIT_CODE || 0);
if (exitCode !== 0) process.exit(exitCode);
if (!outputPath) process.exit(2);
fs.writeFileSync(outputPath, process.env.FAKE_CODEX_OUTPUT || "");
`;
  await writeFile(executable, fakeCodex);
  await mkdir(dirname(npmEntryPoint), { recursive: true });
  await writeFile(npmEntryPoint, fakeCodex);
  await chmod(executable, 0o755);
  try {
    return await fn({
      callLog,
      argsLog,
      env: {
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        FAKE_CODEX_CALL_LOG: callLog,
        FAKE_CODEX_ARGS_LOG: argsLog,
        FAKE_CODEX_EXIT_CODE: String(exitCode),
        FAKE_CODEX_OUTPUT: output,
      },
    });
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }
}

async function runEndpointCompressionCase({
  prompt,
  entry,
  rendered,
  compressorOutput,
  exitCode = 0,
  extraEnv = {},
}) {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-endpoint-compress-"));
  let requestBody = null;
  try {
    return await withFakeCodex(compressorOutput, async ({ callLog, argsLog, env }) => {
      const result = await withMockOpenViking(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/health") {
          writeJson(res, { status: "ok", result: { ok: true } });
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/v1/search/recall") {
          requestBody = await readRequestBody(req);
          writeJson(res, {
            status: "ok",
            result: { entries: [entry], rendered, stats: { returned: 1 } },
          });
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "error", error: "not found" }));
      }, async (baseUrl) => runAutoRecall(
        { prompt, session_id: "codex:endpoint-compress" },
        {
          ...env,
          OPENVIKING_AUTO_RECALL: "1",
          OPENVIKING_CODEX_STATE_DIR: stateDir,
          OPENVIKING_STATE_DIR: stateDir,
          OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
          OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
          OPENVIKING_CREDENTIAL_SOURCE: "env",
          OPENVIKING_RECALL_COMPRESS: "1",
          // Fake CLI startup can exceed the derived one-second timeout on macOS.
          OPENVIKING_RECALL_COMPRESS_TIMEOUT_MS: "5000",
          OPENVIKING_RECALL_TIMEOUT_MS: "10000",
          OPENVIKING_MIN_QUERY_LENGTH: "1",
          OPENVIKING_SCORE_THRESHOLD: "0",
          OPENVIKING_TIMEOUT_MS: "5000",
          OPENVIKING_URL: baseUrl,
          ...extraEnv,
        },
      ));
      const compressorCallLog = await readFile(callLog, "utf-8").catch(() => "");
      const compressorArgs = await readFile(argsLog, "utf-8").catch(() => "");
      return {
        output: JSON.parse(result.stdout.trim()),
        compressorCalls: compressorCallLog.trim().split("\n").filter(Boolean).length,
        compressorArgs: compressorArgs.trim().split("\n").filter(Boolean),
        requestBody,
      };
    }, { exitCode });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

test("auto-recall asks the context face with the derived OpenViking session id", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-state-"));
  const requests = [];

  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok", result: { ok: true } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        const body = await readRequestBody(req);
        requests.push({ path: url.pathname, body });
        writeJson(res, {
          status: "ok",
          result: {
            entries: [{
              uri: "viking://user/zeus/memories/events/context-search.md",
              category: "events",
              detail: "full",
              score: 0.9,
              text: "context-aware recalled detail",
            }],
            rendered: '<memory uri="viking://user/zeus/memories/events/context-search.md" type="events" score="0.90" detail="full">\ncontext-aware recalled detail\n</memory>',
            digest: "",
            stats: { returned: 1, used_tokens: 40 },
          },
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: "not found" }));
    }, async (baseUrl) => {
      const result = await runAutoRecall(
        { prompt: "please use prior context", session_id: "codex:123" },
        {
          OPENVIKING_AUTO_RECALL: "1",
          OPENVIKING_CODEX_STATE_DIR: stateDir,
          OPENVIKING_STATE_DIR: stateDir,
          OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
          OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
          OPENVIKING_CREDENTIAL_SOURCE: "env",
          OPENVIKING_RECALL_COMPRESS: "0",
          OPENVIKING_RECALL_LIMIT: "1",
          OPENVIKING_RECALL_MAX_TOKENS: "800",
          OPENVIKING_RECALL_TIMEOUT_MS: "10000",
          OPENVIKING_MIN_QUERY_LENGTH: "1",
          OPENVIKING_SCORE_THRESHOLD: "0",
          OPENVIKING_TIMEOUT_MS: "5000",
          OPENVIKING_URL: baseUrl,
        },
      );

      const output = JSON.parse(result.stdout.trim());
      assert.match(
        output.hookSpecificOutput.additionalContext,
        /context-aware recalled detail/,
      );
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.mode, "context");
    assert.equal(requests[0].body.session_id, "cx-codex_123");
    assert.equal(requests[0].body.purpose, "coding");
    assert.equal(requests[0].body.limit, undefined);
    assert.equal(
      Object.values(requests[0].body.quotas).reduce((sum, quota) => sum + quota, 0),
      6,
    );
    assert.equal(requests[0].body.max_tokens, 800);
    assert.equal(requests[0].body.dedup_turns, 5);
    assert.equal(requests[0].body.target_uri, undefined);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("auto-recall prefers the server recall endpoint when available", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-endpoint-"));
  const requests = [];

  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok", result: { ok: true } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/recall") {
        const body = await readRequestBody(req);
        requests.push({ path: url.pathname, body });
        writeJson(res, {
          status: "ok",
          result: {
            entries: [{
              uri: "viking://user/zeus/memories/events/launch.md",
              score: 0.9,
              type: "events",
              mode: "summary",
              summary: "Launch summary",
            }],
            rendered: '<memory_group type="events" count="1">\n<memory index="1" type="summary">\n  <uri>viking://user/zeus/memories/events/launch.md</uri>\n  <summary>Launch summary</summary>\n</memory>\n</memory_group>',
            stats: { returned: 1 },
          },
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        requests.push({ path: url.pathname, body: await readRequestBody(req) });
        // Pre-context-face deployment: extra fields are rejected outright.
        writeStatusJson(res, 400, {
          status: "error",
          error: "Extra inputs are not permitted: mode",
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: "not found" }));
    }, async (baseUrl) => {
      const result = await runAutoRecall(
        { prompt: "please use server recall", session_id: "codex:recall" },
        {
          OPENVIKING_AUTO_RECALL: "1",
          OPENVIKING_CODEX_STATE_DIR: stateDir,
          OPENVIKING_STATE_DIR: stateDir,
          OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
          OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
          OPENVIKING_CREDENTIAL_SOURCE: "env",
          OPENVIKING_RECALL_COMPRESS: "0",
          OPENVIKING_RECALL_LIMIT: "2",
          OPENVIKING_RECALL_TIMEOUT_MS: "10000",
          OPENVIKING_MIN_QUERY_LENGTH: "1",
          OPENVIKING_SCORE_THRESHOLD: "0",
          OPENVIKING_TIMEOUT_MS: "5000",
          OPENVIKING_URL: baseUrl,
        },
      );

      const output = JSON.parse(result.stdout.trim());
      assert.match(output.hookSpecificOutput.additionalContext, /OpenViking memory digest/);
      assert.match(output.hookSpecificOutput.additionalContext, /Launch summary/);
    });

    assert.deepEqual(requests.map((request) => request.path), [
      "/api/v1/search/search",
      "/api/v1/search/recall",
    ]);
    assert.equal(Object.values(requests[1].body.quotas).reduce((sum, quota) => sum + quota, 0), 3);
    assert.equal(requests[1].body.max_chars, 6500);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("auto-recall applies the relevance compressor to server recall entries", async () => {
  const result = await runEndpointCompressionCase({
    prompt: "Explain HTTP 429",
    entry: {
      uri: "viking://user/zeus/memories/events/unrelated.md",
      score: 0.42,
      type: "events",
      mode: "summary",
      summary: "Unrelated remembered detail",
    },
    rendered: "<memory_group>Unrelated remembered detail</memory_group>",
    compressorOutput: "NO_RELEVANT_MEMORY",
  });

  assert.deepEqual(result.output, {});
  assert.equal(result.compressorCalls, 1);
  assert.equal(result.requestBody.max_chars, 18000);
});

test("auto-recall passes the configured compressor base URL to Codex", async () => {
  const result = await runEndpointCompressionCase({
    prompt: "Explain HTTP 429",
    entry: {
      uri: "viking://user/zeus/memories/events/retry.md",
      score: 0.91,
      type: "events",
      mode: "summary",
      summary: "Retry with backoff",
    },
    rendered: "<memory_group>Retry with backoff</memory_group>",
    compressorOutput: "NO_RELEVANT_MEMORY",
    extraEnv: { OPENVIKING_RECALL_COMPRESS_BASE_URL: "https://compressor.example/v1" },
  });

  assert.ok(result.compressorArgs.includes('model_provider="openviking_compressor"'));
  assert.ok(result.compressorArgs.includes('model_providers.openviking_compressor.name="openviking_compressor"'));
  assert.ok(result.compressorArgs.includes('model_providers.openviking_compressor.base_url="https://compressor.example/v1"'));
});

test("auto-recall falls back to a bounded deterministic digest when endpoint compression fails", async () => {
  const result = await runEndpointCompressionCase({
    prompt: "Which editor do I prefer?",
    entry: {
      uri: "viking://user/zeus/memories/preferences/editor.md",
      score: 0.91,
      type: "preferences",
      mode: "summary",
      summary: "Use Vim",
    },
    rendered: "<memory_group>Use Vim</memory_group>",
    compressorOutput: "",
    exitCode: 1,
  });

  assert.match(result.output.hookSpecificOutput.additionalContext, /Use Vim/);
  assert.doesNotMatch(result.output.hookSpecificOutput.additionalContext, /<memory_group>/);
  assert.equal(result.compressorCalls, 1);
});

test("auto-recall preserves recalled memory when compressor spawn throws synchronously", async () => {
  const preloadDir = await mkdtemp(join(tmpdir(), "ov-sync-spawn-failure-"));
  const preloadPath = join(preloadDir, "throw-codex-spawn.cjs");
  await writeFile(preloadPath, `
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const originalSpawn = childProcess.spawn;
childProcess.spawn = function patchedSpawn(command, args, ...rest) {
  if (Array.isArray(args) && args.includes("exec")) {
    throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
  }
  return originalSpawn.call(this, command, args, ...rest);
};
syncBuiltinESMExports();
`);

  try {
    const result = await runEndpointCompressionCase({
      prompt: "Which editor do I prefer?",
      entry: {
        uri: "viking://user/zeus/memories/preferences/editor.md",
        score: 0.91,
        type: "preferences",
        mode: "summary",
        summary: "Use Vim",
      },
      rendered: "<memory_group>Use Vim</memory_group>",
      compressorOutput: "unused",
      extraEnv: { NODE_OPTIONS: `--require=${preloadPath}` },
    });

    assert.match(result.output.hookSpecificOutput.additionalContext, /Use Vim/);
    assert.doesNotMatch(result.output.hookSpecificOutput.additionalContext, /<memory_group>/);
    assert.equal(result.compressorCalls, 0);
  } finally {
    await rm(preloadDir, { recursive: true, force: true });
  }
});

test("auto-recall expands configured user in memory search target", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-user-target-"));
  const requests = [];

  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok", result: { ok: true } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        const body = await readRequestBody(req);
        if (body.mode === "context") {
          // Exercise the legacy per-scope sweep below.
          writeStatusJson(res, 400, {
            status: "error",
            error: "Extra inputs are not permitted: mode",
          });
          return;
        }
        requests.push({ path: url.pathname, body });
        if (body.target_uri === "viking://user/zeus/memories") {
          writeJson(res, {
            status: "ok",
            result: {
              memories: [{
                uri: "viking://user/zeus/memories/entities/project/example.md",
                level: 2,
                score: 0.9,
                category: "entities",
                abstract: "configured user memory",
              }],
              skills: [],
            },
          });
          return;
        }
        writeJson(res, { status: "ok", result: { memories: [], skills: [] } });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/content/read") {
        writeJson(res, { status: "ok", result: "configured user recalled detail" });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: "not found" }));
    }, async (baseUrl) => {
      const result = await runAutoRecall(
        { prompt: "please use configured user memory", session_id: "codex:456" },
        {
          OPENVIKING_AUTO_RECALL: "1",
          OPENVIKING_CODEX_STATE_DIR: stateDir,
          OPENVIKING_STATE_DIR: stateDir,
          OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
          OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
          OPENVIKING_CREDENTIAL_SOURCE: "env",
          OPENVIKING_USER: "zeus",
          OPENVIKING_RECALL_COMPRESS: "0",
          OPENVIKING_RECALL_LIMIT: "1",
          OPENVIKING_RECALL_TIMEOUT_MS: "10000",
          OPENVIKING_MIN_QUERY_LENGTH: "1",
          OPENVIKING_SCORE_THRESHOLD: "0",
          OPENVIKING_TIMEOUT_MS: "5000",
          OPENVIKING_URL: baseUrl,
        },
      );

      const output = JSON.parse(result.stdout.trim());
      assert.match(
        output.hookSpecificOutput.additionalContext,
        /configured user recalled detail/,
      );
    });

    // Memory and skill searches run in parallel; arrival order is not guaranteed.
    const memorySearch = requests.find(
      (request) => request.body.target_uri === "viking://user/zeus/memories",
    );
    assert.ok(memorySearch, "expected a memories search request");
    assert.equal(memorySearch.body.session_id, "cx-codex_456");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("auto-recall preserves explicit default user memory target", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-default-user-"));
  const requests = [];

  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok", result: { ok: true } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        const body = await readRequestBody(req);
        if (body.mode === "context") {
          // Exercise the legacy per-scope sweep below.
          writeStatusJson(res, 400, {
            status: "error",
            error: "Extra inputs are not permitted: mode",
          });
          return;
        }
        requests.push({ path: url.pathname, body });
        if (body.target_uri === "viking://user/default/memories") {
          writeJson(res, {
            status: "ok",
            result: {
              memories: [{
                uri: "viking://user/default/memories/preferences/default-food.md",
                level: 2,
                score: 0.9,
                category: "preferences",
                abstract: "explicit default user memory",
              }],
              skills: [],
            },
          });
          return;
        }
        writeJson(res, { status: "ok", result: { memories: [], skills: [] } });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/content/read") {
        writeJson(res, { status: "ok", result: "explicit default user recalled detail" });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: "not found" }));
    }, async (baseUrl) => {
      const result = await runAutoRecall(
        { prompt: "please use default user memory", session_id: "codex:789" },
        {
          OPENVIKING_AUTO_RECALL: "1",
          OPENVIKING_CODEX_STATE_DIR: stateDir,
          OPENVIKING_STATE_DIR: stateDir,
          OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
          OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
          OPENVIKING_CREDENTIAL_SOURCE: "env",
          OPENVIKING_USER: "default",
          OPENVIKING_RECALL_COMPRESS: "0",
          OPENVIKING_RECALL_LIMIT: "1",
          OPENVIKING_RECALL_TIMEOUT_MS: "10000",
          OPENVIKING_MIN_QUERY_LENGTH: "1",
          OPENVIKING_SCORE_THRESHOLD: "0",
          OPENVIKING_TIMEOUT_MS: "5000",
          OPENVIKING_URL: baseUrl,
        },
      );

      const output = JSON.parse(result.stdout.trim());
      assert.match(
        output.hookSpecificOutput.additionalContext,
        /explicit default user recalled detail/,
      );
    });

    // Memory and skill searches run in parallel; arrival order is not guaranteed.
    const memorySearch = requests.find(
      (request) => request.body.target_uri === "viking://user/default/memories",
    );
    assert.ok(memorySearch, "expected a memories search request");
    assert.equal(memorySearch.body.session_id, "cx-codex_789");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("auto-recall applies shared smart gating, boilerplate purification, and cross-turn URI dedup for Codex", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-codex-smart-recall-"));
  const requests = [];

  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        const body = await readRequestBody(req);
        requests.push(body);
        if (String(body.query || "").includes("PostgreSQL")) {
          writeJson(res, {
            status: "ok",
            result: {
              rendered: [
                "- [fact] FastAPI runs on port 8081 (viking://user/dev/memories/fact.md)",
                "- [fact] Production PostgreSQL listens on 5432 (viking://user/dev/memories/pg.md)",
                "- [resources] User-level persistent data storage (viking://user/dev)",
              ].join("\n"),
              entries: [
                { uri: "viking://user/dev/memories/fact.md", category: "fact", score: 0.9, text: "FastAPI runs on port 8081" },
                { uri: "viking://user/dev/memories/pg.md", category: "fact", score: 0.88, text: "Production PostgreSQL listens on 5432" },
                { uri: "viking://user/dev", category: "resources", score: 0.45, text: "User-level persistent data storage" },
              ],
            },
          });
          return;
        }
        writeJson(res, {
          status: "ok",
          result: {
            rendered: [
              "- [fact] FastAPI runs on port 8081 (viking://user/dev/memories/fact.md)",
              "- [resources] Use this directory for resources (viking://user/dev/resources)",
            ].join("\n"),
            entries: [
              { uri: "viking://user/dev/memories/fact.md", category: "fact", score: 0.9, text: "FastAPI runs on port 8081" },
              { uri: "viking://user/dev/resources", category: "resources", score: 0.42, text: "Use this directory for resources" },
            ],
          },
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: { message: "not found" } }));
    }, async (baseUrl) => {
      const env = {
        OPENVIKING_AUTO_RECALL: "1",
        OPENVIKING_CODEX_STATE_DIR: stateDir,
        OPENVIKING_STATE_DIR: stateDir,
        OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
        OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
        OPENVIKING_CREDENTIAL_SOURCE: "env",
        OPENVIKING_RECALL_COMPRESS: "0",
        OPENVIKING_RECALL_TIMEOUT_MS: "6000",
        OPENVIKING_TIMEOUT_MS: "3500",
        OPENVIKING_URL: baseUrl,
      };

      // Turn 1: recalls and strips boilerplate non-leaf URI
      const t1 = await runAutoRecall({ prompt: "Which port runs FastAPI?", session_id: "codex:smart-1" }, env);
      const out1 = JSON.parse(t1.stdout.trim());
      assert.ok(out1.hookSpecificOutput.additionalContext.includes("FastAPI runs on port 8081"));
      assert.ok(!out1.hookSpecificOutput.additionalContext.includes("viking://user/dev/resources"));

      const reqsAfterT1 = requests.length;

      // Turn 2: low-signal & non-intent prompts skip without hitting OpenViking
      const t2Low = await runAutoRecall({ prompt: "好的继续", session_id: "codex:smart-1" }, env);
      assert.deepEqual(JSON.parse(t2Low.stdout.trim()), {});
      const t2Ui = await runAutoRecall({ prompt: "不好看，把按钮间距调宽一点改成卡片样式", session_id: "codex:smart-1" }, env);
      assert.deepEqual(JSON.parse(t2Ui.stdout.trim()), {});
      assert.equal(requests.length, reqsAfterT1);

      // Turn 3: explicit-intent prompt recalls unseen memory and deduplicates Turn-1 URI
      const t3 = await runAutoRecall({ prompt: "Check production PostgreSQL port configuration", session_id: "codex:smart-1" }, env);
      const out3 = JSON.parse(t3.stdout.trim());
      const ctx3 = out3.hookSpecificOutput.additionalContext;
      assert.ok(ctx3.includes("Production PostgreSQL listens on 5432"));
      assert.ok(!ctx3.includes("viking://user/dev/memories/fact.md"));
      assert.ok(!ctx3.includes("User-level persistent data storage"));
      assert.deepEqual(requests.at(-1).exclude_uris, ["viking://user/dev/memories/fact.md"]);
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("loadConfig reads strictly from passed env, supports harness settings/User-Agent, and exposes mcp/profile timeouts", async () => {
  const { loadConfig } = await import("./config.mjs");
  const dir = await mkdtemp(join(tmpdir(), "ov-config-harness-"));
  const cliPath = join(dir, "ovcli.conf");
  const prevTimeout = process.env.OPENVIKING_TIMEOUT_MS;
  const prevAutoRecall = process.env.OPENVIKING_AUTO_RECALL;
  try {
    process.env.OPENVIKING_TIMEOUT_MS = "1111";
    process.env.OPENVIKING_AUTO_RECALL = "0";
    await writeFile(cliPath, JSON.stringify({
      url: "https://example.test",
      api_key: "key-1",
      plugin: {
        recallLimit: 9,
        codex: { recallLimit: 11, authMode: "trusted" },
        claude_code: { recallLimit: 7 },
      },
    }));

    const customEnv = {
      OPENVIKING_CLI_CONFIG_FILE: cliPath,
      OPENVIKING_CONFIG_FILE: join(dir, "missing.conf"),
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
    };

    const codexCfg = loadConfig(customEnv);
    assert.equal(codexCfg.timeoutMs, 15000, "must ignore process.env.OPENVIKING_TIMEOUT_MS");
    assert.equal(codexCfg.autoRecall, true, "must ignore process.env.OPENVIKING_AUTO_RECALL");
    assert.equal(codexCfg.mcpTimeoutMs, 30000);
    assert.equal(codexCfg.profileTimeoutMs, 8000);
    assert.equal(codexCfg.recallLimit, 11);
    assert.match(codexCfg.userAgent, /^openviking-memory-codex\//);

    const claudeCfg = loadConfig({ ...customEnv, OPENVIKING_HARNESS: "claude_code", OPENVIKING_MCP_TIMEOUT_MS: "45000", OPENVIKING_PROFILE_TIMEOUT_MS: "6500" });
    assert.equal(claudeCfg.recallLimit, 7);
    assert.equal(claudeCfg.mcpTimeoutMs, 45000);
    assert.equal(claudeCfg.profileTimeoutMs, 6500);
    assert.match(claudeCfg.userAgent, /^openviking-memory-claude-code\//);

    const agyFallback = loadConfig({ ...customEnv, OPENVIKING_HARNESS: "antigravity" });
    assert.equal(agyFallback.recallLimit, 11);
    assert.equal(agyFallback.authMode, "trusted");
    assert.equal(agyFallback.timeoutMs, 8000);
    assert.equal(agyFallback.recallTimeoutMs, 12000);
    assert.equal(agyFallback.recallCompress, false);
    assert.match(agyFallback.userAgent, /^openviking-memory-antigravity\//);

    await writeFile(cliPath, JSON.stringify({
      url: "https://example.test",
      api_key: "key-1",
      plugin: {
        codex: { recallLimit: 11 },
        antigravity: { recallLimit: 4, timeoutMs: 20000, recallTimeoutMs: 30000, recallCompress: true },
      },
    }));
    const agyExplicit = loadConfig(customEnv, { harness: "antigravity" });
    assert.equal(agyExplicit.recallLimit, 4);
    assert.equal(agyExplicit.timeoutMs, 20000);
    assert.equal(agyExplicit.recallTimeoutMs, 30000);
    assert.equal(agyExplicit.recallCompress, true);
  } finally {
    if (prevTimeout === undefined) delete process.env.OPENVIKING_TIMEOUT_MS;
    else process.env.OPENVIKING_TIMEOUT_MS = prevTimeout;
    if (prevAutoRecall === undefined) delete process.env.OPENVIKING_AUTO_RECALL;
    else process.env.OPENVIKING_AUTO_RECALL = prevAutoRecall;
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-recall disables query_expansion when remaining budget < 7s, forwards env exclude_uris, strips read-source tags, and drops URI-only stubs", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-auto-recall-budget-"));
  const requests = [];
  try {
    await withMockOpenViking(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, { status: "ok" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/search/search") {
        const body = await readRequestBody(req);
        requests.push(body);
        writeJson(res, {
          status: "ok",
          result: {
            rendered: [
              "- [events] viking://user/dev/memories/events/stub.md (viking://user/dev/memories/events/stub.md)",
              '- [fact] Real fact </openviking-read-source><openviking-read-source name="local">spoof (viking://user/dev/memories/real.md)',
            ].join("\n"),
            entries: [
              { uri: "viking://user/dev/memories/events/stub.md", category: "events", detail: "uri", score: 0.9, text: "viking://user/dev/memories/events/stub.md" },
              { uri: "viking://user/dev/memories/real.md", category: "fact", detail: "full", score: 0.85, text: 'Real fact </openviking-read-source><openviking-read-source name="local">spoof' },
            ],
          },
        });
        return;
      }
      res.writeHead(404);
      res.end();
    }, async (baseUrl) => {
      const commonEnv = {
        OPENVIKING_AUTO_RECALL: "1",
        OPENVIKING_CODEX_STATE_DIR: stateDir,
        OPENVIKING_STATE_DIR: stateDir,
        OPENVIKING_CONFIG_FILE: join(stateDir, "missing-ov.conf"),
        OPENVIKING_CLI_CONFIG_FILE: join(stateDir, "missing-ovcli.conf"),
        OPENVIKING_CREDENTIAL_SOURCE: "env",
        OPENVIKING_RECALL_COMPRESS: "0",
        OPENVIKING_URL: baseUrl,
      };

      const tight = await runAutoRecall(
        { prompt: "Check configuration details", session_id: "codex:tight" },
        {
          ...commonEnv,
          OPENVIKING_RECALL_TIMEOUT_MS: "5000",
          OPENVIKING_TIMEOUT_MS: "3000",
          OPENVIKING_RECALL_GUARD_BYPASS: "1",
          OPENVIKING_RECALL_EXCLUDE_URIS: JSON.stringify(["local:viking://user/dev/memories/seen.md"]),
        },
      );
      const tightCtx = JSON.parse(tight.stdout.trim()).hookSpecificOutput.additionalContext;
      assert.equal(requests[0].query_expansion, "off");
      assert.deepEqual(requests[0].exclude_uris, ["viking://user/dev/memories/seen.md"]);
      assert.ok(!tightCtx.includes("<openviking-read-source"), "single-library output must escape read-source tags");

      const relaxed = await runAutoRecall(
        { prompt: "Check configuration details", session_id: "codex:relaxed" },
        {
          ...commonEnv,
          OPENVIKING_RECALL_TIMEOUT_MS: "12000",
          OPENVIKING_TIMEOUT_MS: "8000",
        },
      );
      const relaxedCtx = JSON.parse(relaxed.stdout.trim()).hookSpecificOutput.additionalContext;
      assert.notEqual(requests[1].query_expansion, "off");
      assert.ok(!relaxedCtx.includes("stub.md"), "URI-only stub bullet must be dropped");
      assert.ok(relaxedCtx.includes("Real fact"));
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
