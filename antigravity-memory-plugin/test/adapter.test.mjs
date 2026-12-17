import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractUserPrompt,
  normalizeAntigravityTranscript,
  resolveBestTranscriptPath,
} from "../lib/transcript-adapter.mjs";
import {
  isLowSignalRecallPrompt,
  resolveUpstreamPluginRoot,
  runUpstreamScript,
} from "../lib/adapter-utils.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const HOOKS_DIR = join(PLUGIN_ROOT, "hooks");

test("extractUserPrompt strips T3 Code and standalone Antigravity envelopes", () => {
  const t3Single = `<USER_REQUEST>
<t3_code_instructions>
## T3 Code interaction mode: Default
Lots of instructions here.
</t3_code_instructions>

<user_request>
Check the backend pricing rules
</user_request><runtime_info>running in T3 Code</runtime_info>
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-17.
</ADDITIONAL_METADATA>`;

  assert.equal(extractUserPrompt(t3Single), "Check the backend pricing rules");

  const t3Queued = `<USER_REQUEST>
<t3_code_instructions>rules</t3_code_instructions>
<user_request>First message</user_request>
</USER_REQUEST><SYSTEM_MESSAGE>notice</SYSTEM_MESSAGE><USER_REQUEST>
<t3_code_instructions>rules</t3_code_instructions>
<user_request>Second message</user_request>
</USER_REQUEST>`;

  assert.equal(extractUserPrompt(t3Queued), "First message\n\nSecond message");

  const standalone = `<USER_REQUEST>
Check the deployment script
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-16T17:01:05+08:00.
</ADDITIONAL_METADATA>`;

  assert.equal(extractUserPrompt(standalone), "Check the deployment script");
  assert.equal(extractUserPrompt("plain direct prompt"), "plain direct prompt");
});

test("normalizeAntigravityTranscript maps steps and preserves upstream OpenViking retrieval redaction", async () => {
  const transcript = [
    JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: '<openviking-context source="session-start">secret profile</openviking-context>',
    }),
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST><t3_code_instructions>sys</t3_code_instructions><user_request>Check PostgreSQL config details</user_request></USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "call_mcp_tool",
          args: { ServerName: "openviking-memory", ToolName: "search", Arguments: { query: "PostgreSQL" } },
        },
        {
          name: "run_command",
          args: { CommandLine: "echo ok" },
        },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      content: '<openviking-read-source name="team">recalled memory body</openviking-read-source>',
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      content: "ok",
    }),
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "Confirmed PostgreSQL listens on 127.0.0.1:5432.",
    }),
  ].join("\n");

  const entries = normalizeAntigravityTranscript(transcript);
  assert.equal(entries.length, 6);
  assert.equal(entries[0].payload.role, "user");
  assert.equal(entries[0].payload.content[0].text, "Check PostgreSQL config details");
  assert.equal(entries[1].payload.name, "openviking-memory__search");
  assert.equal(entries[3].payload.name, "openviking-memory__search");
  assert.equal(entries[5].payload.role, "assistant");

  const upstreamRoot = resolveUpstreamPluginRoot();
  const captureUtils = await import(pathToFileURL(join(upstreamRoot, "scripts", "capture-utils.mjs")).href);
  const turns = captureUtils.extractCaptureTurns(entries, { captureAssistantTurns: true });

  const allText = JSON.stringify(turns);
  assert.ok(allText.includes("Check PostgreSQL config details"));
  assert.ok(allText.includes("Confirmed PostgreSQL listens on 127.0.0.1:5432."));
  assert.ok(!allText.includes("secret profile"), "system-injected context must not be captured");
  assert.ok(!allText.includes("recalled memory body"), "OpenViking retrieval output must be redacted");
  assert.ok(allText.includes("[OpenViking retrieved content omitted from memory capture]"));
});

test("resolveBestTranscriptPath prefers sibling transcript_full.jsonl when present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ov-agy-transcript-"));
  try {
    const compact = join(dir, "transcript.jsonl");
    const full = join(dir, "transcript_full.jsonl");
    await writeFile(compact, "{}\n");
    assert.equal(resolveBestTranscriptPath(compact), compact);
    await writeFile(full, "{}\n");
    assert.equal(resolveBestTranscriptPath(compact), full);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStart, PreInvocation, and Stop hooks speak strict Antigravity protojson and preserve workspace cwd", async () => {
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
      res.end(JSON.stringify({ status: "ok", result: "User prefers concise responses." }));
      return;
    }
    if (url.startsWith("/api/v1/fs/ls")) {
      res.end(JSON.stringify({ status: "ok", result: [] }));
      return;
    }
    if (url === "/api/v1/search/search") {
      res.end(JSON.stringify({
        status: "ok",
        result: {
          rendered: "- [fact] Project uses FastAPI on port 8081 (viking://user/dev/memories/fact.md)",
          entries: [
            {
              uri: "viking://user/dev/memories/fact.md",
              category: "fact",
              score: 0.92,
              text: "Project uses FastAPI on port 8081",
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
    if (url.startsWith("/api/v1/sessions/")) {
      res.end(JSON.stringify({ status: "ok", result: { pending_tokens: 100, commit_count: 0, total_message_count: 2 } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error", error: { message: "not found" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tempHome = await mkdtemp(join(tmpdir(), "ov-agy-home-"));
  const workspaceDir = join(tempHome, "project-alpha");
  const stateDir = join(tempHome, "state");
  const ovDir = join(tempHome, ".openviking");
  const cliConfPath = join(ovDir, "ovcli.conf");
  const transcriptDir = join(tempHome, "logs");

  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(ovDir, { recursive: true });
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(cliConfPath, JSON.stringify({ url: baseUrl, api_key: "test-key" }), { mode: 0o600 });

    const baseEnv = {
      ...process.env,
      HOME: tempHome,
      OPENVIKING_CLI_CONFIG_FILE: cliConfPath,
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
      OPENVIKING_AGY_STATE_DIR: stateDir,
      OPENVIKING_RECALL_COMPRESS: "0",
      OPENVIKING_WRITE_PATH_ASYNC: "0",
    };

    const ss = await runUpstreamScript(join(HOOKS_DIR, "session-start.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        hookEventName: "SessionStart",
      },
    });
    assert.equal(ss.ok, true, ss.stderr);
    assert.ok(Array.isArray(ss.json?.injectSteps));
    assert.ok(ss.json.injectSteps[0].systemMessage.systemMessage.includes("User prefers concise responses."));
    assert.deepEqual(Object.keys(ss.json), ["injectSteps"], "must not include unknown protojson keys");

    const reqCountBefore = requests.length;
    const piSkip = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 1,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "FastAPI port?",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piSkip.ok, true);
    assert.deepEqual(piSkip.json, {});
    assert.equal(requests.length, reqCountBefore, "invocationNum > 0 must not hit OpenViking");

    const piHit = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "<USER_REQUEST><t3_code_instructions>noise</t3_code_instructions><user_request>Which port runs FastAPI?</user_request></USER_REQUEST>",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piHit.ok, true, piHit.stderr);
    assert.ok(Array.isArray(piHit.json?.injectSteps));
    assert.ok(piHit.json.injectSteps[0].systemMessage.systemMessage.includes("FastAPI on port 8081"));
    const searchReq = requests.find((r) => r.url === "/api/v1/search/search");
    assert.ok(searchReq);
    assert.ok(searchReq.body.includes("Which port runs FastAPI?"));
    assert.ok(!searchReq.body.includes("t3_code_instructions"), "T3 instructions must be stripped from recall query");

    // Duplicate prompt at invocationNum === 0 (e.g. async subagent/task wakeup) must be deduplicated
    const reqCountAfterFirstHit = requests.length;
    const piDup = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "<USER_REQUEST><t3_code_instructions>noise</t3_code_instructions><user_request>Which port runs FastAPI?</user_request></USER_REQUEST>",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piDup.ok, true, piDup.stderr);
    assert.deepEqual(piDup.json, {}, "duplicate prompt wakeup must skip recall");
    assert.equal(requests.length, reqCountAfterFirstHit, "duplicate prompt wakeup must not hit OpenViking");

    // Low-signal acknowledgement/continuation prompt must skip recall without hitting OpenViking
    const piLowSignal = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "<USER_REQUEST><user_request>你可以优化一下</user_request></USER_REQUEST>",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piLowSignal.ok, true, piLowSignal.stderr);
    assert.deepEqual(piLowSignal.json, {}, "low-signal prompt must skip recall");
    assert.equal(requests.length, reqCountAfterFirstHit, "low-signal prompt must not hit OpenViking");

    // A genuinely new substantive prompt in the same session must still trigger recall
    const piNewPrompt = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "<USER_REQUEST><user_request>Check the production PostgreSQL port configuration</user_request></USER_REQUEST>",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piNewPrompt.ok, true, piNewPrompt.stderr);
    assert.ok(Array.isArray(piNewPrompt.json?.injectSteps), "new substantive prompt must recall");
    assert.ok(requests.length > reqCountAfterFirstHit);

    const transcriptPath = join(transcriptDir, "transcript.jsonl");
    const fullTranscriptPath = join(transcriptDir, "transcript_full.jsonl");
    await writeFile(transcriptPath, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "truncated" }) + "\n");
    await writeFile(fullTranscriptPath, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST><user_request>Remember FastAPI listens on port 8081</user_request></USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Confirmed backend listens on port 8081.",
      }),
    ].join("\n") + "\n");

    const stop1 = await runUpstreamScript(join(HOOKS_DIR, "stop.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        transcriptPath,
        terminationReason: "NO_TOOL_CALL",
        hookEventName: "Stop",
      },
    });
    assert.equal(stop1.ok, true, stop1.stderr);
    assert.deepEqual(stop1.json, {}, "Stop hook must return strict {}");

    const msgReqs = requests.filter((r) => r.url.includes("/messages"));
    assert.ok(msgReqs.length >= 1, "Stop hook must append turns to OpenViking");
    assert.ok(msgReqs[0].url.includes("cx-ag-conv-test-1"), `expected ag-prefixed session id, got ${msgReqs[0].url}`);
    assert.ok(msgReqs.some((r) => r.body.includes("Remember FastAPI listens on port 8081")));

    const msgCountAfterFirst = msgReqs.length;
    const stop2 = await runUpstreamScript(join(HOOKS_DIR, "stop.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        transcriptPath,
        terminationReason: "NO_TOOL_CALL",
        hookEventName: "Stop",
      },
    });
    assert.equal(stop2.ok, true);
    assert.equal(requests.filter((r) => r.url.includes("/messages")).length, msgCountAfterFirst);
  } finally {
    server.close();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("isLowSignalRecallPrompt filters short acks/follow-ups while preserving real queries", () => {
  for (const skip of [
    "继续",
    "好的",
    "好",
    "修改并且验证",
    "已经执行了，你再看看",
    "你可以优化一下",
    "再试试看",
    "ok",
    "LGTM",
    "go ahead",
    "continue",
    "yes, do it",
    "服务启动了吗",
  ]) {
    assert.equal(isLowSignalRecallPrompt(skip), true, `expected skip for: ${skip}`);
  }

  for (const keep of [
    "FastAPI port?",
    "检查 MR 操作权限",
    "查看 #59",
    "去服务器上看看正式环境的大模型报错",
    "上次的配置在哪",
    "fix auth bug in login.py",
    "viking://user/wuhao/memories/profile.md",
    "把双库 key 换成新的",
  ]) {
    assert.equal(isLowSignalRecallPrompt(keep), false, `expected recall for: ${keep}`);
  }
});
