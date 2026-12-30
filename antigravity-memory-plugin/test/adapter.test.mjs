import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractUserPrompt,
  normalizeAntigravityTranscript,
  resolveBestTranscriptPath,
} from "../lib/transcript-adapter.mjs";
import { extractCaptureTurns } from "../../codex-memory-plugin/scripts/capture-utils.mjs";
import * as adapterUtils from "../lib/adapter-utils.mjs";
import {
  buildMcpUpstreamEnv,
  buildUpstreamEnv,
  hasExplicitRecallIntent,
  isLowSignalRecallPrompt,
  pruneStaleRecallStates,
  purifyRecallContext,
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
      const parsedBody = JSON.parse(bodyText || "{}");
      const q = String(parsedBody.query || "");
      if (q.includes("PostgreSQL")) {
        res.end(JSON.stringify({
          status: "ok",
          result: {
            rendered: [
              "- [fact] Project uses FastAPI on port 8081 (viking://user/dev/memories/fact.md)",
              "- [fact] Production PostgreSQL listens on 127.0.0.1:5432 (viking://user/dev/memories/pg.md)",
              "- [resources] User-level persistent data storage (viking://user/dev)",
            ].join("\n"),
            entries: [
              {
                uri: "viking://user/dev/memories/fact.md",
                category: "fact",
                score: 0.92,
                text: "Project uses FastAPI on port 8081",
              },
              {
                uri: "viking://user/dev/memories/pg.md",
                category: "fact",
                score: 0.89,
                text: "Production PostgreSQL listens on 127.0.0.1:5432",
              },
              {
                uri: "viking://user/dev",
                category: "resources",
                score: 0.45,
                text: "User-level persistent data storage",
              },
            ],
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        status: "ok",
        result: {
          rendered: [
            "- [fact] Project uses FastAPI on port 8081 (viking://user/dev/memories/fact.md)",
            "- [resources] Use this directory for resources (viking://user/dev/resources)",
          ].join("\n"),
          entries: [
            {
              uri: "viking://user/dev/memories/fact.md",
              category: "fact",
              score: 0.92,
              text: "Project uses FastAPI on port 8081",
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
    const turn1Injected = piHit.json.injectSteps[0].systemMessage.systemMessage;
    assert.ok(turn1Injected.includes("FastAPI on port 8081"));
    assert.ok(!turn1Injected.includes("viking://user/dev/resources"), "boilerplate non-leaf dir URI must be stripped");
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

    // Turn 2+ generic non-intent prompt in smart mode must skip without hitting OpenViking
    const piTurn2NoIntent = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-test-1",
        cwd: workspaceDir,
        lastUserInput: "<USER_REQUEST><user_request>不好看，把按钮间距调宽一点改成卡片样式</user_request></USER_REQUEST>",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(piTurn2NoIntent.ok, true, piTurn2NoIntent.stderr);
    assert.deepEqual(piTurn2NoIntent.json, {}, "turn 2+ generic prompt without recall intent must skip");
    assert.equal(requests.length, reqCountAfterFirstHit, "turn 2+ generic prompt must not hit OpenViking");

    // Turn 2+ prompt with explicit recall intent triggers recall, strips boilerplate, and deduplicates Turn-1 URI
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
    assert.ok(Array.isArray(piNewPrompt.json?.injectSteps), "turn 2+ explicit-intent prompt must recall");
    const turn2Injected = piNewPrompt.json.injectSteps[0].systemMessage.systemMessage;
    assert.ok(turn2Injected.includes("127.0.0.1:5432"), "new unseen memory must be injected");
    assert.ok(!turn2Injected.includes("viking://user/dev/memories/fact.md"), "already-injected Turn 1 URI must be deduplicated");
    assert.ok(!turn2Injected.includes("User-level persistent data storage"), "root boilerplate URI must be stripped");
    assert.ok(requests.length > reqCountAfterFirstHit);
    const turn2SearchReq = requests.filter((r) => r.url === "/api/v1/search/search").at(-1);
    assert.deepEqual(JSON.parse(turn2SearchReq.body).exclude_uris, ["viking://user/dev/memories/fact.md"]);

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
    "好的继续",
    "嗯好的",
    "收到谢谢",
    "可以开始吧",
    "没问题改吧",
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
    "Delegated task task-42 [completed]: updated config.mjs on server port 8081",
    "Delegated task worker-9\nSummary: check gitlab #59\n[failed]",
    "Delegated task sub-1 [cancelled]",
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

test("hasExplicitRecallIntent distinguishes cross-session intent from mid-session UI/local follow-ups", () => {
  for (const trigger of [
    "你可以去gitlab上帮我修改吗",
    "帮我重新部署，并验证可用",
    "做好pre-mr审查",
    "上次说的那个方案是什么",
    "检查生产环境端口和权限",
    "看一下 #59 issue 的背景",
    "viking://user/wuhao/memories/profile.md",
    "Check the production PostgreSQL port configuration",
  ]) {
    assert.equal(hasExplicitRecallIntent(trigger), true, `expected intent trigger for: ${trigger}`);
  }

  for (const skip of [
    "不好看，还是改成卡片的样式好了",
    "单位选择这里能否做一个收起拉开的效果",
    "每个卡片下面的其余口径是什么意思",
    "把这两个按钮改成左右排列",
    "你测试下youtube能否访问",
  ]) {
    assert.equal(hasExplicitRecallIntent(skip), false, `expected no mid-session intent for: ${skip}`);
  }
});

test("purifyRecallContext strips non-leaf boilerplate, deduplicates seen URIs, and caps bullets per source", () => {
  const combined = `<openviking-context source="auto-recall" format="digest">
<openviking-read-source name="local">
OpenViking source: local. Use MCP _ov_source="local" for follow-up reads.
OpenViking memory digest:
- [resources] User-level persistent data storage (viking://user/wuhao)
- [skills] Access when the current User needs tasks (viking://user/wuhao/skills)
- [entities] Overview stub (viking://user/wuhao/memories/entities/.overview.md)
- [preferences] Pref A (viking://user/wuhao/memories/preferences/a.md)
- [preferences] Pref B (viking://user/wuhao/memories/preferences/b.md)
- [preferences] Pref C (viking://user/wuhao/memories/preferences/c.md)
- [preferences] Pref D (viking://user/wuhao/memories/preferences/d.md)

More detail: use the OpenViking MCP read/search tools with the cited viking:// URI if needed.
</openviking-read-source>

<openviking-read-source name="team">
OpenViking source: team. Use MCP _ov_source="team" for follow-up reads.
OpenViking memory digest:
- [events] Date folder stub (viking://user/wuhao/peers/p/memories/events/2026/12/17)
- [events] Already seen event (viking://user/wuhao/peers/p/memories/events/2026/12/17/seen.md)

More detail: use the OpenViking MCP read/search tools with the cited viking:// URI if needed.
</openviking-read-source>
</openviking-context>`;

  const seen = new Set(["team:viking://user/wuhao/peers/p/memories/events/2026/12/17/seen.md"]);
  const result = purifyRecallContext(combined, { seenUris: seen, maxBulletsPerSource: 3 });

  assert.ok(result.context.includes('<openviking-read-source name="local">'));
  assert.ok(!result.context.includes('<openviking-read-source name="team">'), "empty source block after filtering must be omitted");
  assert.ok(result.context.includes("Pref A"));
  assert.ok(result.context.includes("Pref B"));
  assert.ok(result.context.includes("Pref C"));
  assert.ok(!result.context.includes("Pref D"), "must cap at 3 bullets per source");
  assert.ok(!result.context.includes("User-level persistent data storage"), "root dir stub must be removed");
  assert.ok(!result.context.includes(".overview.md"), "overview stub must be removed");
  assert.deepEqual(result.injectedUris, [
    "local:viking://user/wuhao/memories/preferences/a.md",
    "local:viking://user/wuhao/memories/preferences/b.md",
    "local:viking://user/wuhao/memories/preferences/c.md",
  ]);

  // Second pass with Turn 1's injected URIs surfaces the remaining unseen leaf (Pref D)
  const afterTurn1 = purifyRecallContext(combined, {
    seenUris: new Set([...seen, ...result.injectedUris]),
    maxBulletsPerSource: 3,
  });
  assert.ok(afterTurn1.context.includes("Pref D"));
  assert.deepEqual(afterTurn1.injectedUris, ["local:viking://user/wuhao/memories/preferences/d.md"]);

  // Passing every leaf URI as seen must collapse to empty string
  const allSeen = new Set([...seen, ...result.injectedUris, ...afterTurn1.injectedUris]);
  const emptyRes = purifyRecallContext(combined, { seenUris: allSeen, maxBulletsPerSource: 3 });
  assert.equal(emptyRes.context, "");
  assert.deepEqual(emptyRes.injectedUris, []);
});

test("pruneStaleRecallStates removes recall-dedup files older than 30 days while keeping fresh ones", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ov-prune-state-"));
  const dedupDir = join(stateDir, "recall-dedup");
  try {
    await mkdir(dedupDir, { recursive: true });
    const oldFile = join(dedupDir, "ag-old.json");
    const freshFile = join(dedupDir, "ag-fresh.json");
    await writeFile(oldFile, JSON.stringify({ lastPromptHash: "old" }) + "\n");
    await writeFile(freshFile, JSON.stringify({ lastPromptHash: "fresh" }) + "\n");

    const now = Date.now();
    const fortyDaysAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);
    await utimes(oldFile, fortyDaysAgo, fortyDaysAgo);

    const removed = pruneStaleRecallStates(stateDir, { now });
    assert.equal(removed, 1);

    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(oldFile), false, "40-day-old state file must be pruned");
    assert.equal(existsSync(freshFile), true, "fresh state file must be preserved");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("PreInvocation does not lock recalledOnce when Turn 1 returns empty due to backend outage", async () => {
  let healthy = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader("Content-Type", "application/json");
    if (!healthy) {
      res.statusCode = 503;
      res.end(JSON.stringify({ status: "error", error: { message: "unavailable" } }));
      return;
    }
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/api/v1/search/search") {
      res.end(JSON.stringify({
        status: "ok",
        result: {
          rendered: "- [fact] Recovered memory (viking://user/dev/memories/recovered.md)",
          entries: [{ uri: "viking://user/dev/memories/recovered.md", category: "fact", score: 0.9, text: "Recovered memory" }],
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const tempHome = await mkdtemp(join(tmpdir(), "ov-agy-outage-"));
  const workspaceDir = join(tempHome, "proj");
  const stateDir = join(tempHome, "state");
  const ovDir = join(tempHome, ".openviking");
  const cliConfPath = join(ovDir, "ovcli.conf");

  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(ovDir, { recursive: true });
    await writeFile(cliConfPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "test-key" }), { mode: 0o600 });

    const baseEnv = {
      ...process.env,
      HOME: tempHome,
      OPENVIKING_CLI_CONFIG_FILE: cliConfPath,
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
      OPENVIKING_AGY_STATE_DIR: stateDir,
      OPENVIKING_RECALL_COMPRESS: "0",
    };

    // Turn 1 while backend is down returns {} and must NOT mark recalledOnce
    const t1 = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-outage-1",
        cwd: workspaceDir,
        lastUserInput: "Check the widget styling layout",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(t1.ok, true, t1.stderr);
    assert.deepEqual(t1.json, {});

    // Backend recovers; Turn 2 (even without explicit cross-session keywords) must still get Turn-1 recall
    healthy = true;
    const t2 = await runUpstreamScript(join(HOOKS_DIR, "pre-invocation.mjs"), {
      cwd: PLUGIN_ROOT,
      env: baseEnv,
      stdinPayload: {
        invocationNum: 0,
        conversationId: "conv-outage-1",
        cwd: workspaceDir,
        lastUserInput: "Now adjust the card padding slightly",
        hookEventName: "PreInvocation",
      },
    });
    assert.equal(t2.ok, true, t2.stderr);
    assert.ok(Array.isArray(t2.json?.injectSteps), "Turn 2 must still recall after Turn 1 outage");
    assert.ok(t2.json.injectSteps[0].systemMessage.systemMessage.includes("Recovered memory"));
  } finally {
    server.close();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("mcp-proxy.mjs runs upstream proxy in-process without spawning a second Node process", async () => {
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

  const tempHome = await mkdtemp(join(tmpdir(), "ov-agy-mcp-"));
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

        const initReq = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        });
        child.stdin.write(initReq + "\n");
      });

      const parsed = JSON.parse(responseLine);
      assert.equal(parsed.id, 1);
      assert.ok(parsed.result?.serverInfo?.name, "initialize must return MCP serverInfo");

      // Confirm no child Node process was spawned under the wrapper PID
      const psOut = await new Promise((resolve) => {
        const ps = spawn("ps", ["-o", "pid=", "--ppid", String(child.pid)]);
        let out = "";
        ps.stdout.on("data", (c) => { out += c.toString("utf8"); });
        ps.on("close", (code) => {
          if (code === 0) {
            resolve(out.trim());
            return;
          }
          // macOS ps does not support --ppid; fall back to pgrep -P
          const pg = spawn("pgrep", ["-P", String(child.pid)]);
          let pout = "";
          pg.stdout.on("data", (c) => { pout += c.toString("utf8"); });
          pg.on("close", () => resolve(pout.trim()));
        });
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

test("normalizeAntigravityTranscript strips metadata headers and prevents pendingToolCalls drift across turns", async () => {
  const transcript = [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST><user_request>First turn request</user_request></USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "view_file", args: { path: "README.md" } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "call_mcp_tool", args: { ServerName: "openviking-memory", ToolName: "read", Arguments: { uri: "viking://user/dev/memories/secret.md" } } },
        { name: "run_command", args: { CommandLine: "curl -i https://example.test" } },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      content: 'Created At: 2026-12-28T10:00:00Z\nCompleted At: 2026-12-28T10:00:01Z\nStatus: DONE\n\n<openviking-read-source name="local">\nTOP_SECRET_RETRIEVAL_999\n</openviking-read-source>',
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      content: "Status: 200 OK\nContent-Type: text/plain\nhello world",
    }),
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "orphan_tool", args: {} }],
    }),
    JSON.stringify({
      step_index: 6,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST><user_request>Second turn search</user_request></USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 7,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "call_mcp_tool", args: { ServerName: "openviking-memory", ToolName: "search", Arguments: { query: "secret" } } },
      ],
    }),
    JSON.stringify({
      step_index: 8,
      source: "MODEL",
      type: "GENERIC",
      content: 'Created At: 2026-12-28T10:01:00Z\nCompleted At: 2026-12-28T10:01:01Z\n<openviking-read-source name="team">SECOND_SECRET_888</openviking-read-source>',
    }),
  ].join("\n");

  const entries = normalizeAntigravityTranscript(transcript);
  const outputs = entries.filter((e) => e.payload?.type === "function_call_output");
  assert.equal(outputs.length, 3);
  assert.equal(outputs[0].payload.name, "openviking-memory__read");
  assert.ok(outputs[0].payload.output.startsWith('<openviking-read-source name="local">'));
  assert.equal(outputs[1].payload.name, "run_command");
  assert.equal(outputs[1].payload.output, "Status: 200 OK\nContent-Type: text/plain\nhello world");
  assert.equal(outputs[2].payload.name, "openviking-memory__search");

  const upstreamRoot = resolveUpstreamPluginRoot();
  const captureUtils = await import(pathToFileURL(join(upstreamRoot, "scripts", "capture-utils.mjs")).href);
  const turns = captureUtils.extractCaptureTurns(entries, { captureAssistantTurns: true });
  const serialized = JSON.stringify(turns);
  assert.ok(!serialized.includes("TOP_SECRET_RETRIEVAL_999"), "Turn 1 OpenViking retrieval must be redacted");
  assert.ok(!serialized.includes("SECOND_SECRET_888"), "Turn 2 OpenViking retrieval must be redacted without pairing drift");
  assert.ok(serialized.includes("Status: 200 OK"), "normal output without timestamp headers must stay intact");
});

test("buildUpstreamEnv and buildMcpUpstreamEnv preserve ovcli.conf overrides while applying harness defaults", async () => {
  assert.equal("isDuplicateRecallPrompt" in adapterUtils, false);
  assert.equal("recordRecallPrompt" in adapterUtils, false);

  const dir = await mkdtemp(join(tmpdir(), "ov-agy-env-defaults-"));
  const cliPath = join(dir, "ovcli.conf");
  try {
    await writeFile(cliPath, JSON.stringify({
      url: "https://example.test",
      api_key: "key-1",
      plugin: {
        antigravity: { timeoutMs: 20000, recallTimeoutMs: 30000, recallLimit: 3 },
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
    assert.equal(baseEnv.OPENVIKING_HARNESS, "antigravity");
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
    assert.equal(configuredCfg.timeoutMs, 20000);
    assert.equal(configuredCfg.recallTimeoutMs, 30000);
    assert.equal(configuredCfg.recallLimit, 3);
    assert.equal(adapterUtils.resolveRecallScriptTimeoutMs(baseEnv, dir), 18000);
    assert.equal(adapterUtils.resolveRecallScriptTimeoutMs(configuredEnv, dir), 36000);
    assert.equal(
      adapterUtils.resolveRecallScriptTimeoutMs({ ...configuredEnv, OPENVIKING_RECALL_TIMEOUT_MS: "120000" }, dir),
      40000,
    );

    const mcpEnv = buildMcpUpstreamEnv({});
    assert.equal(mcpEnv.OPENVIKING_HARNESS, "antigravity");
    assert.equal(mcpEnv.OPENVIKING_TIMEOUT_MS, undefined);
    assert.equal(mcpEnv.OPENVIKING_RECALL_TIMEOUT_MS, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Antigravity SessionStart skips 1-active heuristic commit so subagent spawns do not prematurely commit parent", async () => {
  const committed = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url.startsWith("/api/v1/content/read") && req.url.includes("profile.md")) {
      res.end(JSON.stringify({ status: "ok", result: "Profile ok." }));
      return;
    }
    if (req.url.startsWith("/api/v1/fs/ls")) {
      res.end(JSON.stringify({ status: "ok", result: [] }));
      return;
    }
    if (req.url.endsWith("/commit")) {
      committed.push(req.url);
      res.end(JSON.stringify({ status: "ok", result: { archived: true } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const tempHome = await mkdtemp(join(tmpdir(), "ov-agy-ss-heuristic-"));
  const stateDir = join(tempHome, "state");
  const ovDir = join(tempHome, ".openviking");
  const cliConfPath = join(ovDir, "ovcli.conf");

  try {
    await mkdir(stateDir, { recursive: true });
    await mkdir(ovDir, { recursive: true });
    await writeFile(cliConfPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, api_key: "test-key" }), { mode: 0o600 });

    const upstreamRoot = resolveUpstreamPluginRoot();
    const { loadConfig } = await import(pathToFileURL(join(upstreamRoot, "scripts", "config.mjs")).href);
    const { saveState } = await import(pathToFileURL(join(upstreamRoot, "scripts", "session-state.mjs")).href);

    const env = {
      ...process.env,
      HOME: tempHome,
      OPENVIKING_CLI_CONFIG_FILE: cliConfPath,
      OPENVIKING_CREDENTIAL_SOURCE: "cli",
      OPENVIKING_AGY_STATE_DIR: stateDir,
      OPENVIKING_CODEX_STATE_DIR: stateDir,
      OPENVIKING_RECALL_COMPRESS: "0",
    };
    const prevStateDir = process.env.OPENVIKING_CODEX_STATE_DIR;
    process.env.OPENVIKING_CODEX_STATE_DIR = stateDir;
    try {
      const cfg = loadConfig(env);
      const now = Date.now();
      await saveState({
        codexSessionId: "ag-parent-live",
        ovSessionId: "cx-ag-parent-live",
        capturedTurnCount: 2,
        createdAt: now - 10_000,
        lastUpdatedAt: now - 5_000,
      }, { cfg, touch: false });
      await saveState({
        codexSessionId: "ag-old-orphan",
        ovSessionId: "cx-ag-old-orphan",
        capturedTurnCount: 2,
        createdAt: now - 3_600_000,
        lastUpdatedAt: now - 3_600_000,
      }, { cfg, touch: false });
    } finally {
      if (prevStateDir === undefined) delete process.env.OPENVIKING_CODEX_STATE_DIR;
      else process.env.OPENVIKING_CODEX_STATE_DIR = prevStateDir;
    }

    const res = await runUpstreamScript(join(HOOKS_DIR, "session-start.mjs"), {
      cwd: PLUGIN_ROOT,
      env,
      stdinPayload: { conversationId: "subagent-1", cwd: tempHome, hookEventName: "SessionStart" },
    });
    assert.equal(res.ok, true, res.stderr);
    assert.deepEqual(committed, ["/api/v1/sessions/cx-ag-old-orphan/commit"]);
  } finally {
    server.close();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("purifyRecallContext drops URI-only duplicate stub bullets and saveRecallSessionState throttles pruning via .last-prune", async () => {
  const stubContext = `<openviking-context source="auto-recall" format="digest">
OpenViking memory digest:
- [events] viking://user/wuhao/memories/events/stub.md (viking://user/wuhao/memories/events/stub.md)
- [events] Real summary with context (viking://user/wuhao/memories/events/real.md)

More detail: use the OpenViking MCP read/search tools with the cited viking:// URI if needed.
</openviking-context>`;

  const purified = purifyRecallContext(stubContext);
  assert.ok(!purified.context.includes("stub.md"), "URI-only duplicate stub bullet must be dropped");
  assert.ok(purified.context.includes("Real summary with context"));
  assert.deepEqual(purified.injectedUris, ["default:viking://user/wuhao/memories/events/real.md"]);

  const { saveRecallSessionState } = await import(
    pathToFileURL(join(resolveUpstreamPluginRoot(), "scripts", "shared", "recall-guard.mjs")).href
  );
  const stateDir = await mkdtemp(join(tmpdir(), "ov-prune-throttle-"));
  const dedupDir = join(stateDir, "recall-dedup");
  try {
    await mkdir(dedupDir, { recursive: true });
    const now = Date.now();
    const fortyDaysAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);
    const old1 = join(dedupDir, "old-1.json");
    await writeFile(old1, JSON.stringify({ lastPromptHash: "1" }) + "\n");
    await utimes(old1, fortyDaysAgo, fortyDaysAgo);

    saveRecallSessionState(stateDir, "s1", { lastPromptHash: "a", recalledOnce: true, seenUris: [] }, { now });
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(old1), false);
    assert.equal(existsSync(join(dedupDir, ".last-prune")), true);

    const old2 = join(dedupDir, "old-2.json");
    await writeFile(old2, JSON.stringify({ lastPromptHash: "2" }) + "\n");
    await utimes(old2, fortyDaysAgo, fortyDaysAgo);
    saveRecallSessionState(stateDir, "s2", { lastPromptHash: "b", recalledOnce: true, seenUris: [] }, { now: now + 3_600_000 });
    assert.equal(existsSync(old2), true, "prune must be throttled within 24h");

    assert.equal(pruneStaleRecallStates(stateDir, { now: now + 3_600_000 }), 1);
    assert.equal(existsSync(old2), false);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("runUpstreamScript sends SIGTERM before SIGKILL on timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ov-sigterm-test-"));
  const marker = join(dir, "got-sigterm");
  const gracefulScript = join(dir, "graceful.mjs");
  const stubbornScript = join(dir, "stubborn.mjs");
  try {
    await writeFile(gracefulScript, `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync(${JSON.stringify(marker)}, "sigterm");
        process.exit(0);
      });
      setInterval(() => {}, 1000);
    `);
    const graceful = await runUpstreamScript(gracefulScript, {
      cwd: dir,
      env: process.env,
      stdinPayload: {},
      timeoutMs: 1000,
      killGraceMs: 2000,
    });
    assert.equal(graceful.timedOut, true);
    assert.equal(await readFile(marker, "utf8"), "sigterm");

    await writeFile(stubbornScript, `
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `);
    const t0 = Date.now();
    const stubborn = await runUpstreamScript(stubbornScript, {
      cwd: dir,
      env: process.env,
      stdinPayload: {},
      timeoutMs: 1000,
      killGraceMs: 200,
    });
    assert.equal(stubborn.timedOut, true);
    assert.ok(Date.now() - t0 < 2500);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run-node.sh discovers GUI version-manager Node and prefers newest Node >= 22", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ov-run-node-"));
  const fakeHome = join(dir, "home with spaces");
  const fakePathBin = join(dir, "path-bin");
  try {
    const makeFakeNode = async (binPath, version, label) => {
      await mkdir(join(binPath, ".."), { recursive: true });
      await writeFile(
        binPath,
        `#!/bin/sh\nif [ "\${1:-}" = "-v" ]; then echo "${version}"; exit 0; fi\necho "${label}:$*"\n`,
        { mode: 0o755 },
      );
      await chmod(binPath, 0o755);
    };
    await makeFakeNode(join(fakePathBin, "node"), "v18.20.0", "path-18");
    await makeFakeNode(join(fakeHome, ".nvm/versions/node/v22.9.0/bin/node"), "v22.9.0", "nvm-22.9");
    await makeFakeNode(join(fakeHome, ".nvm/versions/node/v22.14.0/bin/node"), "v22.14.0", "nvm-22.14");

    const runShell = (args, extraEnv = {}) => new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", [join(HOOKS_DIR, "run-node.sh"), ...args], {
        env: { PATH: `${fakePathBin}:/bin`, HOME: fakeHome, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => { out += c.toString("utf8"); });
      child.stderr.on("data", (c) => { err += c.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });

    const upgraded = await runShell(["-v"]);
    assert.equal(upgraded.code, 0, upgraded.err);
    assert.notEqual(upgraded.out, "v18.20.0", "must prefer Node >= 22 over older Node 18 on PATH");
    assert.ok(Number(upgraded.out.replace(/^v/, "").split(".")[0]) >= 22);

    const override = await runShell(["arg1"], {
      OPENVIKING_NODE_BIN: join(fakeHome, ".nvm/versions/node/v22.9.0/bin/node"),
    });
    assert.equal(override.code, 0, override.err);
    assert.equal(override.out, "nvm-22.9:arg1");

    await makeFakeNode(join(fakePathBin, "node"), "v22.12.0", "path-22");
    const fromPath = await runShell(["arg1"]);
    assert.equal(fromPath.code, 0, fromPath.err);
    assert.equal(fromPath.out, "path-22:arg1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redacts error-prefixed MCP retrievals, multi-page and numbered step-output spillover reads without touching ordinary source reads", () => {
  const transcript = [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "check memories" }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: "",
      tool_calls: [
        { name: "call_mcp_tool", args: { ServerName: "openviking-memory", ToolName: "read", Arguments: { uri: "viking://user/u/memories/x.md" } } },
        { name: "call_mcp_tool", args: { ServerName: "openviking-memory", ToolName: "search", Arguments: { query: "large" } } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:00Z\nCompleted At: 2026-12-30T00:00:01Z\nEncountered error in step execution: <openviking-read-source name=\"team\">\nOpenViking source: team.\nSECRET TEAM MEMORY\n</openviking-read-source>",
    }),
    JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:01Z\nCompleted At: 2026-12-30T00:00:02Z\nThe output was large and was saved to: file:///tmp/brain/conv/.system_generated/steps/99/output.txt",
    }),
    JSON.stringify({
      step_index: 4,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: "",
      tool_calls: [
        { name: "read_file", args: { Path: "/tmp/brain/conv/.system_generated/steps/99/output.txt", StartLine: 121, EndLine: 458 } },
        { name: "read_file", args: { Path: "/tmp/brain/conv/.system_generated/steps/12/output.txt" } },
        { name: "run_command", args: { CommandLine: "cat /tmp/brain/conv/.system_generated/steps/99/output.txt" } },
        { name: "read_file", args: { Path: "/tmp/repo/recall-guard.mjs" } },
      ],
    }),
    JSON.stringify({
      step_index: 5,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:02Z\nCompleted At: 2026-12-30T00:00:03Z\nShowing lines 121-458 of 458\n- [memory 79%] viking://user/u/memories/team_secret.md LATER_PAGE_SECRET",
    }),
    JSON.stringify({
      step_index: 6,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:03Z\nCompleted At: 2026-12-30T00:00:04Z\nShowing lines 1-20 of 20\n1: <openviking-read-source name=\"team\">\n2: OpenViking source: team. Use MCP _ov_source=\"team\".\n3: NUMBERED_SPILLOVER_SECRET\n4: </openviking-read-source>",
    }),
    JSON.stringify({
      step_index: 7,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:04Z\nCompleted At: 2026-12-30T00:00:05Z\nSHELL_SPILLOVER_SECRET",
    }),
    JSON.stringify({
      step_index: 8,
      type: "GENERIC",
      source: "MODEL",
      content: "Created At: 2026-12-30T00:00:05Z\nCompleted At: 2026-12-30T00:00:06Z\nShowing lines 1-5 of 5\nconst re = /<openviking-read-source\\b/;\n",
    }),
  ].join("\n");

  const entries = normalizeAntigravityTranscript(transcript);
  const turns = extractCaptureTurns(entries, { captureAssistantTurns: true, captureMaxLength: 24000, captureToolMaxChars: 1000000 });
  const toolOutputs = turns.flatMap((t) => (t.parts || []).filter((p) => p.type === "tool" && p.tool_output !== undefined).map((p) => ({ name: p.tool_name, output: p.tool_output })));

  assert.equal(toolOutputs.length, 6);
  assert.equal(toolOutputs[0].output, "[OpenViking retrieved content omitted from memory capture]");
  assert.equal(toolOutputs[2].output, "[OpenViking retrieved content omitted from memory capture]");
  assert.equal(toolOutputs[3].output, "[OpenViking retrieved content omitted from memory capture]");
  assert.equal(toolOutputs[4].output, "[OpenViking retrieved content omitted from memory capture]");
  assert.match(toolOutputs[5].output, /const re = \/<openviking-read-source/);
  const serialized = JSON.stringify(turns);
  assert.equal(serialized.includes("LATER_PAGE_SECRET"), false);
  assert.equal(serialized.includes("NUMBERED_SPILLOVER_SECRET"), false);
  assert.equal(serialized.includes("SHELL_SPILLOVER_SECRET"), false);
});
