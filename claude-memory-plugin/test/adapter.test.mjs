import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractUserPrompt,
  normalizeClaudeTranscript,
} from "../lib/transcript-adapter.mjs";
import {
  buildMcpUpstreamEnv,
  buildUpstreamEnv,
  resolveRecallScriptTimeoutMs,
  resolveUpstreamPluginRoot,
  runUpstreamScript,
} from "../lib/adapter-utils.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const HOOKS_DIR = join(PLUGIN_ROOT, "hooks");

test("extractUserPrompt strips T3 Code and Claude Code system reminder envelopes", () => {
  const t3Wrapped = `<t3_code_instructions>rules</t3_code_instructions>
<user_request>
Verify database migration script
</user_request><runtime_info>T3 Code</runtime_info>`;
  assert.equal(extractUserPrompt(t3Wrapped), "Verify database migration script");

  const withReminder = `<system-reminder>injected context</system-reminder>
Explain the retry backoff policy`;
  assert.equal(extractUserPrompt(withReminder), "Explain the retry backoff policy");
});

test("normalizeClaudeTranscript filters meta/thinking records and preserves OpenViking retrieval redaction", async () => {
  const transcript = [
    JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
    JSON.stringify({
      type: "user",
      isMeta: true,
      message: { role: "user", content: "<local-command-caveat>internal skill text</local-command-caveat>" },
    }),
    JSON.stringify({
      type: "user",
      isMeta: false,
      message: { role: "user", content: "Check PostgreSQL connection settings" },
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private chain of thought" },
          { type: "tool_use", id: "toolu_1", name: "mcp__openviking-memory__search", input: { query: "PostgreSQL" } },
          { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "echo ok" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: '<openviking-read-source name="team">recalled memory body</openviking-read-source>' }],
            is_error: false,
          },
          { type: "tool_result", tool_use_id: "toolu_2", content: "ok", is_error: false },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Confirmed PostgreSQL listens on 127.0.0.1:5432." }],
      },
    }),
  ].join("\n");

  const entries = normalizeClaudeTranscript(transcript);
  assert.equal(entries.length, 6);
  assert.equal(entries[0].payload.role, "user");
  assert.equal(entries[1].payload.name, "mcp__openviking-memory__search");
  assert.equal(entries[3].payload.name, "mcp__openviking-memory__search");

  const upstreamRoot = resolveUpstreamPluginRoot();
  const captureUtils = await import(pathToFileURL(join(upstreamRoot, "scripts", "capture-utils.mjs")).href);
  const turns = captureUtils.extractCaptureTurns(entries, { captureAssistantTurns: true });

  const allText = JSON.stringify(turns);
  assert.ok(allText.includes("Check PostgreSQL connection settings"));
  assert.ok(allText.includes("Confirmed PostgreSQL listens on 127.0.0.1:5432."));
  assert.ok(!allText.includes("internal skill text"), "isMeta entries must not be captured");
  assert.ok(!allText.includes("private chain of thought"), "thinking blocks must not be captured");
  assert.ok(!allText.includes("recalled memory body"), "OpenViking retrieval output must be redacted");
  assert.ok(allText.includes("[OpenViking retrieved content omitted from memory capture]"));
});

test("SessionStart, UserPromptSubmit, Stop, and PreCompact hooks work end-to-end with isolated Claude state", async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = req.url || "";
    requests.push({ method: req.method, url, body: bodyText });

    res.setHeader("Content-Type", "application/json");
    if (url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url.startsWith("/api/v1/content/read") && url.includes("profile.md")) {
      res.end(JSON.stringify({ status: "ok", result: "User prefers concise technical answers." }));
      return;
    }
    if (url.startsWith("/api/v1/fs/ls")) {
      res.end(JSON.stringify({ status: "ok", result: [] }));
      return;
    }
    if (url === "/api/v1/search/search") {
      const parsedBody = JSON.parse(bodyText || "{}");
      const q = String(parsedBody.query || "");
      if (q.includes("PostgreSQL")) {
        res.end(JSON.stringify({
          status: "ok",
          result: {
            rendered: [
              "- [fact] API service runs on port 8081 (viking://user/dev/memories/fact.md)",
              "- [fact] Production PostgreSQL listens on 127.0.0.1:5432 (viking://user/dev/memories/pg.md)",
              "- [resources] User-level persistent data storage (viking://user/dev)",
            ].join("\n"),
            entries: [
              { uri: "viking://user/dev/memories/fact.md", category: "fact", score: 0.91, text: "API service runs on port 8081" },
              { uri: "viking://user/dev/memories/pg.md", category: "fact", score: 0.88, text: "Production PostgreSQL listens on 127.0.0.1:5432" },
              { uri: "viking://user/dev", category: "resources", score: 0.41, text: "User-level persistent data storage" },
            ],
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        status: "ok",
        result: {
          rendered: [
            "- [fact] API service runs on port 8081 (viking://user/dev/memories/fact.md)",
            "- [resources] Use this directory for resources (viking://user/dev/resources)",
          ].join("\n"),
          entries: [
            {
              uri: "viking://user/dev/memories/fact.md",
              category: "fact",
              score: 0.91,
              text: "API service runs on port 8081",
            },
            {
              uri: "viking://user/dev/resources",
              category: "resources",
              score: 0.42,
              text: "Use this directory for resources",
            },
          ],
        },
      }));
      return;
    }
    if (url.includes("/messages")) {
      res.end(JSON.stringify({ status: "ok", result: { added: 1 } }));
      return;
    }
    if (url.includes("/commit")) {
      res.end(JSON.stringify({ status: "ok", result: { archived: true, trace_id: "tr-cc-1" } }));
      return;
    }
    if (url.startsWith("/api/v1/sessions/")) {
      res.end(JSON.stringify({ status: "ok", result: { pending_tokens: 120, commit_count: 0, total_message_count: 2 } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error", error: { message: "not found" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tempHome = await mkdtemp(join(tmpdir(), "ov-cc-home-"));
  const workspaceDir = join(tempHome, "project-beta");
  const stateDir = join(tempHome, "state");
  const ovDir = join(tempHome, ".openviking");
  const cliConfPath = join(ovDir, "ovcli.conf");
  const transcriptPath = join(tempHome, "claude-session.jsonl");

  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(ovDir, { recursive: true });
    await writeFile(cliConfPath, JSON.stringify({ url: baseUrl, api_key: "test-key" }), { mode: 0o600 });

    const baseEnv = {
      ...process.env,
      HOME: tempHome,
      OPENVIKING_CLI_CONFIG_FILE: cliConfPath,
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
      OPENVIKING_CLAUDE_STATE_DIR: stateDir,
      OPENVIKING_RECALL_COMPRESS: "0",
      OPENVIKING_WRITE_PATH_ASYNC: "0",
    };

    // 1. SessionStart
    const ss = await runUpstreamScript(join(HOOKS_DIR, "session-start.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { source: "startup", session_id: "sess-1", cwd: workspaceDir },
    });
    assert.equal(ss.ok, true, ss.stderr);
    assert.equal(ss.json?.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.ok(ss.json.hookSpecificOutput.additionalContext.includes("User prefers concise technical answers."));

    // 2. UserPromptSubmit
    const ups = await runUpstreamScript(join(HOOKS_DIR, "user-prompt-submit.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        session_id: "sess-1",
        cwd: workspaceDir,
        prompt: "<t3_code_instructions>ignore</t3_code_instructions><user_request>Which port runs the API service?</user_request>",
      },
    });
    assert.equal(ups.ok, true, ups.stderr);
    assert.equal(ups.json?.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
    const turn1Ctx = ups.json.hookSpecificOutput.additionalContext;
    assert.ok(turn1Ctx.includes("API service runs on port 8081"));
    assert.ok(!turn1Ctx.includes("viking://user/dev/resources"), "boilerplate non-leaf dir URI must be stripped");
    const searchReq = requests.find((r) => r.url === "/api/v1/search/search");
    assert.ok(searchReq && searchReq.body.includes("Which port runs the API service?"));
    assert.ok(!searchReq.body.includes("t3_code_instructions"));

    // 2b. Low-signal & Turn 2+ non-intent prompts skip without hitting OpenViking
    const reqCountAfterTurn1 = requests.length;
    const upsLow = await runUpstreamScript(join(HOOKS_DIR, "user-prompt-submit.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { session_id: "sess-1", cwd: workspaceDir, prompt: "好的继续" },
    });
    assert.equal(upsLow.ok, true, upsLow.stderr);
    assert.deepEqual(upsLow.json, {});

    const upsTurn2NoIntent = await runUpstreamScript(join(HOOKS_DIR, "user-prompt-submit.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { session_id: "sess-1", cwd: workspaceDir, prompt: "把卡片间距调宽一点再看看效果" },
    });
    assert.equal(upsTurn2NoIntent.ok, true, upsTurn2NoIntent.stderr);
    assert.deepEqual(upsTurn2NoIntent.json, {});
    assert.equal(requests.length, reqCountAfterTurn1);

    // 2c. Turn 2+ explicit-intent prompt recalls new unseen memory and deduplicates Turn-1 URI
    const upsTurn2Intent = await runUpstreamScript(join(HOOKS_DIR, "user-prompt-submit.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { session_id: "sess-1", cwd: workspaceDir, prompt: "Check production PostgreSQL port configuration" },
    });
    assert.equal(upsTurn2Intent.ok, true, upsTurn2Intent.stderr);
    const turn2Ctx = upsTurn2Intent.json?.hookSpecificOutput?.additionalContext || "";
    assert.ok(turn2Ctx.includes("127.0.0.1:5432"));
    assert.ok(!turn2Ctx.includes("viking://user/dev/memories/fact.md"), "already-injected Turn 1 URI must be deduplicated");
    assert.ok(!turn2Ctx.includes("User-level persistent data storage"), "root boilerplate URI must be stripped");
    const turn2SearchReq = requests.filter((r) => r.url === "/api/v1/search/search").at(-1);
    assert.deepEqual(JSON.parse(turn2SearchReq.body).exclude_uris, ["viking://user/dev/memories/fact.md"]);

    // 3. Stop
    await writeFile(transcriptPath, [
      JSON.stringify({ type: "user", message: { role: "user", content: "Remember API service runs on port 8081" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Noted, port 8081." }] } }),
    ].join("\n") + "\n");

    const stop = await runUpstreamScript(join(HOOKS_DIR, "stop.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { session_id: "sess-1", cwd: workspaceDir, transcript_path: transcriptPath },
    });
    assert.equal(stop.ok, true, stop.stderr);
    assert.deepEqual(stop.json, {});
    const msgReqs = requests.filter((r) => r.url.includes("/messages"));
    assert.ok(msgReqs.length >= 1);
    assert.ok(msgReqs[0].url.includes("cx-cc-sess-1"));

    // 4. PreCompact commits the open session
    const preCompact = await runUpstreamScript(join(HOOKS_DIR, "pre-compact.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: { session_id: "sess-1", cwd: workspaceDir, transcript_path: transcriptPath, trigger: "auto" },
    });
    assert.equal(preCompact.ok, true, preCompact.stderr);
    assert.ok(requests.some((r) => r.url.includes("/sessions/cx-cc-sess-1/commit")), "PreCompact must commit session");
  } finally {
    server.close();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("claude mcp-proxy.mjs runs upstream proxy in-process without spawning a second Node process", async () => {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/mcp") {
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          serverInfo: { name: "openviking-mock", version: "1.0.0" },
        },
      }));
      return;
    }
    res.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const tempHome = await mkdtemp(join(tmpdir(), "ov-cc-mcp-"));
  const ovDir = join(tempHome, ".openviking");
  const cliConfPath = join(ovDir, "ovcli.conf");

  try {
    await mkdir(ovDir, { recursive: true });
    await writeFile(cliConfPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "test-key" }), { mode: 0o600 });

    const proxyPath = join(PLUGIN_ROOT, "servers", "mcp-proxy.mjs");
    const child = spawn(process.execPath, [proxyPath], {
      cwd: PLUGIN_ROOT,
      env: {
        ...process.env,
        HOME: tempHome,
        OPENVIKING_CLI_CONFIG_FILE: cliConfPath,
        OPENVIKING_CREDENTIAL_SOURCE: "cli",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const responseLine = await new Promise((resolve, reject) => {
        let buf = "";
        let stderr = "";
        const timer = setTimeout(() => reject(new Error(`mcp-proxy timeout; stderr=${stderr}`)), 8000);
        child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
        child.stdout.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl));
          }
        });
        child.on("error", (err) => { clearTimeout(timer); reject(err); });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`mcp-proxy exited early (${code}); stderr=${stderr}`));
        });

        child.stdin.write(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        }) + "\n");
      });

      const parsed = JSON.parse(responseLine);
      assert.equal(parsed.id, 1);
      assert.equal(parsed.result?.serverInfo?.name, "openviking-mock");

      const psOut = await new Promise((resolve) => {
        const pg = spawn("pgrep", ["-P", String(child.pid)]);
        let pout = "";
        pg.stdout.on("data", (c) => { pout += c.toString("utf8"); });
        pg.on("close", () => resolve(pout.trim()));
      });
      assert.equal(psOut, "", `expected single Node process, found child PIDs: ${psOut}`);
    } finally {
      child.kill("SIGTERM");
    }
  } finally {
    server.close();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("claude buildUpstreamEnv and buildMcpUpstreamEnv preserve ovcli.conf overrides while applying harness defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ov-cc-env-defaults-"));
  const cliPath = join(dir, "ovcli.conf");
  try {
    await writeFile(cliPath, JSON.stringify({
      url: "https://example.test",
      api_key: "key-1",
      plugin: {
        claude_code: { timeoutMs: 22000, recallTimeoutMs: 32000, recallLimit: 4 },
      },
    }));
    const upstreamRoot = resolveUpstreamPluginRoot();
    const { loadConfig } = await import(pathToFileURL(join(upstreamRoot, "scripts", "config.mjs")).href);

    const baseEnv = buildUpstreamEnv({
      OPENVIKING_CLI_CONFIG_FILE: join(dir, "missing.conf"),
      OPENVIKING_CONFIG_FILE: join(dir, "missing-ov.conf"),
      OPENVIKING_URL: "https://example.test",
      OPENVIKING_CREDENTIAL_SOURCE: "env",
    });
    assert.equal(baseEnv.OPENVIKING_HARNESS, "claude_code");
    assert.equal(baseEnv.OPENVIKING_TIMEOUT_MS, undefined);
    const defaultsCfg = loadConfig(baseEnv);
    assert.equal(defaultsCfg.timeoutMs, 8000);
    assert.equal(defaultsCfg.recallTimeoutMs, 12000);
    assert.equal(defaultsCfg.profileTimeoutMs, 8000);
    assert.equal(defaultsCfg.mcpTimeoutMs, 30000);
    assert.equal(defaultsCfg.recallCompress, false);

    const configuredEnv = buildUpstreamEnv({
      OPENVIKING_CLI_CONFIG_FILE: cliPath,
      OPENVIKING_CONFIG_FILE: join(dir, "missing-ov.conf"),
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
    });
    const configuredCfg = loadConfig(configuredEnv);
    assert.equal(configuredCfg.timeoutMs, 22000);
    assert.equal(configuredCfg.recallTimeoutMs, 32000);
    assert.equal(configuredCfg.recallLimit, 4);
    assert.equal(resolveRecallScriptTimeoutMs(baseEnv, dir), 18000);
    assert.equal(resolveRecallScriptTimeoutMs(configuredEnv, dir), 38000);
    assert.equal(
      resolveRecallScriptTimeoutMs({ ...configuredEnv, OPENVIKING_RECALL_TIMEOUT_MS: "120000" }, dir),
      40000,
    );

    const mcpEnv = buildMcpUpstreamEnv({});
    assert.equal(mcpEnv.OPENVIKING_HARNESS, "claude_code");
    assert.equal(mcpEnv.OPENVIKING_TIMEOUT_MS, undefined);
    assert.equal(mcpEnv.OPENVIKING_RECALL_TIMEOUT_MS, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claude runUpstreamScript sends SIGTERM before SIGKILL and run-node.sh prefers Node >= 22", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ov-cc-sigterm-"));
  const marker = join(dir, "got-sigterm");
  const script = join(dir, "graceful.mjs");
  const fakePathBin = join(dir, "bin");
  try {
    await writeFile(script, `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync(${JSON.stringify(marker)}, "sigterm");
        process.exit(0);
      });
      setInterval(() => {}, 1000);
    `);
    const res = await runUpstreamScript(script, {
      cwd: dir,
      env: process.env,
      stdinPayload: {},
      timeoutMs: 1000,
      killGraceMs: 2000,
    });
    assert.equal(res.timedOut, true);
    assert.equal(await readFile(marker, "utf8"), "sigterm");

    await mkdir(fakePathBin, { recursive: true });
    const fakeNode = join(fakePathBin, "node");
    await writeFile(
      fakeNode,
      '#!/bin/sh\nif [ "${1:-}" = "-v" ]; then echo "v22.15.0"; exit 0; fi\necho "cc-path-22:$*"\n',
      { mode: 0o755 },
    );
    await chmod(fakeNode, 0o755);
    const out = await new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", [join(HOOKS_DIR, "run-node.sh"), "hello"], {
        env: { PATH: `${fakePathBin}:/bin`, HOME: dir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out: stdout.trim() }));
    });
    assert.equal(out.code, 0);
    assert.equal(out.out, "cc-path-22:hello");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
