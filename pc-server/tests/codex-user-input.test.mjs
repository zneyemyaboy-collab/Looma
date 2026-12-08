import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as ui from "../public/server-request-ui.js";
import { buildProjectGroups, renderSidebarThreadListHtml } from "../public/project-board.js";
import { normalizeServerRequest, createServerRequestResponse } from "../src/providers/codex-app-server-client.mjs";
import { CodexExecRunner } from "../src/providers/codex-exec-runner.mjs";
import { readLargeThreadPreview } from "../src/providers/codex-large-preview.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { readRolloutActivitySnapshot } from "../src/providers/codex-thread-activity.mjs";
import {
  buildCodexAsyncQuestionSignature,
  extractPendingCodexAsyncQuestionsFromTurns,
  formatCodexAsyncQuestionReply,
  normalizeCodexAsyncQuestions,
} from "../src/providers/codex-thread-history.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";

const MOCK_CODEX_BIN = fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url));

const request = {
  id: "codex:work:42", provider: "codex", kind: "userInput", isBlocking: false,
  questions: [
    { id: 'scope"[]', header: "范围", question: "要修改哪些内容？", isOther: true,
      options: [{ label: "界面", description: "只调整展示" }, { label: "全部", description: "包含服务端" }] },
    { id: "detail", header: "补充", question: "有什么要求？", options: null, isOther: false },
  ],
};

function questionForm(rows) {
  return { querySelectorAll: () => rows.map(({ id, selected = [], other = "", enabled = true }) => ({
    dataset: { questionId: id },
    querySelectorAll: () => selected.map((value) => ({ value })),
    querySelector: () => ({ value: other, disabled: !enabled }),
  })) };
}

test("Codex questions offer explicit selections and a separate custom answer without preselection", () => {
  const html = ui.renderServerRequestCard(request);
  assert.doesNotMatch(html, / checked/);
  assert.match(html, /data-answer-other/);
  assert.match(html, /自行填写/);
  assert.match(html, /textarea[^>]*data-other-for="detail"/);
  assert.match(html, /后台继续/);
  assert.match(html, /scope&quot;\[\]/);
  const restricted = ui.renderServerRequestCard({ ...request, questions: [{ ...request.questions[0], isOther: false }] });
  assert.doesNotMatch(restricted, /data-answer-other|data-other-for/);
  const secret = ui.renderServerRequestCard({ ...request, questions: [{ id: "secret", question: "输入信息", isSecret: true }] });
  assert.match(secret, /type="password"/);
});

test("selected and custom answers round-trip through the Codex protocol with original question ids", () => {
  const form = questionForm([
    { id: 'scope"[]', selected: ["界面"], other: "旧草稿", enabled: false },
    { id: "detail", other: "保留原来的布局\n支持手机" },
  ]);
  const answers = ui.collectUserInputAnswers(request, form);
  const normalized = normalizeServerRequest({ id: 42, method: "item/tool/requestUserInput", params: {
    threadId: "thread", turnId: "turn", isBlocking: false, questions: request.questions,
  } });
  assert.equal(normalized.isBlocking, false);
  assert.deepEqual(createServerRequestResponse(normalized, { answers }), { answers: {
    'scope"[]': { answers: ["界面"] }, detail: { answers: ["保留原来的布局\n支持手机"] },
  } });
  assert.deepEqual(ui.collectUserInputAnswers(request, questionForm([
    { id: 'scope"[]', other: "自定义范围" }, { id: "detail", other: "按截图调整" },
  ]))['scope"[]'], { answers: ["自定义范围"] });
  assert.throws(() => ui.collectUserInputAnswers(request, questionForm([{ id: 'scope"[]' }])), /请选择或填写/);
});

test("Claude multi-select remains supported alongside optional custom answers", () => {
  const multi = { ...request, provider: "claude", questions: [{ ...request.questions[0], multiSelect: true }] };
  assert.match(ui.renderServerRequestCard(multi), /type="checkbox"/);
  assert.deepEqual(ui.collectUserInputAnswers(multi, questionForm([
    { id: 'scope"[]', selected: ["界面", "全部"], other: "额外说明" },
  ]))['scope"[]'], { answers: ["界面", "全部", "额外说明"] });
});

test("switching between options and a custom answer enables only the relevant text field", () => {
  const input = { disabled: true, required: false };
  const wrapper = { hidden: true };
  const toggle = { checked: true };
  const question = { querySelector: (selector) => selector === "[data-answer-other]" ? toggle
    : selector === ".sr-other-field" ? wrapper : input };
  const target = { closest: () => question };
  ui.syncUserInputQuestion(target);
  assert.equal(input.disabled, false);
  assert.equal(input.required, true);
  assert.equal(wrapper.hidden, false);
  toggle.checked = false;
  ui.syncUserInputQuestion(target);
  assert.equal(input.disabled, true);
  assert.equal(wrapper.hidden, true);
});

test("request list updates retain existing question DOM and drafts", () => {
  const children = [];
  let created = 0;
  const dock = {
    children,
    ownerDocument: { createElement: () => ({ set innerHTML(html) {
      created++;
      this.content = { firstElementChild: {
        dataset: { requestId: html.match(/data-request-id="([^"]*)"/)[1] },
        remove() { children.splice(children.indexOf(this), 1); },
      } };
    } }) },
    insertBefore(card, before) {
      const current = children.indexOf(card);
      if (current >= 0) children.splice(current, 1);
      children.splice(before ? children.indexOf(before) : children.length, 0, card);
    },
  };
  ui.syncServerRequestCards(dock, [request]);
  const first = children[0];
  first.draft = "正在填写";
  ui.syncServerRequestCards(dock, [request, { ...request, id: "codex:work:43" }]);
  assert.equal(children[0], first);
  assert.equal(children[0].draft, "正在填写");
  assert.equal(created, 2);
  ui.syncServerRequestCards(dock, [request]);
  assert.equal(children.length, 1);
});

test("Codex resolved notifications remove only the matching profile's pending question", async (t) => {
  let callbacks;
  const hub = new ProviderHub({ providers: [{ id: "codex", setCallbacks(value) { callbacks = value; }, async close() {} }],
    enableQueueDrain: false, dataDir: "/private/tmp/ac-input-test-unused" });
  t.after(() => hub.close());
  for (const profileId of ["work", "home"]) callbacks.onServerRequest({
    ...request, id: "42", profileId, threadId: `codex:${profileId}:thread`,
  });
  callbacks.onEvent({ type: "codex_notification", provider: "codex", profileId: "work",
    threadId: "codex:work:thread", method: "serverRequest/resolved", params: { requestId: 42 } });
  assert.deepEqual(hub.allPendingRequests().map((r) => r.id), ["codex:home:42"]);
});

test("question submission validates answers, blocks duplicate sends and keeps drafts after failure", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const binding = source.match(/\$\("pendingRequestsDock"\)\.addEventListener\("submit", async \(e\) => \{[\s\S]*?\n  \}\);/)?.[0];
  assert.ok(binding);
  let submit;
  let rejectSend;
  let sent = 0;
  const button = { disabled: false, textContent: "提交回答" };
  const form = { ...questionForm([
    { id: 'scope"[]', selected: ["界面"], enabled: false }, { id: "detail", other: "只改展示" },
  ]), dataset: { requestId: request.id }, reportValidity: () => true, querySelector: () => button };
  const errors = [];
  vm.runInNewContext(binding, {
    $: () => ({ addEventListener: (_, handler) => { submit = handler; } }),
    state: { pendingRequests: [request] }, collectUserInputAnswers: ui.collectUserInputAnswers,
    apiPost: () => { sent++; return new Promise((_, reject) => { rejectSend = reject; }); },
    removePendingRequestById() { assert.fail("failed submission must keep request"); },
    formatActionError: (err) => err.message, setComposerStatus: (_, text) => errors.push(text), showToastBanner() {},
  });
  const event = { target: { closest: () => form }, preventDefault() {} };
  const pending = submit(event);
  await submit(event);
  assert.equal(sent, 1);
  assert.equal(button.disabled, true);
  rejectSend(new Error("网络中断"));
  await pending;
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "提交回答");
  assert.deepEqual(errors, ["网络中断"]);
  form.reportValidity = () => false;
  await submit(event);
  assert.equal(sent, 1);
});

test("readLargeThreadPreview preserves Codex async delivery and questions across dedupe", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-async-preview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rolloutPath = resolve(dir, "rollout-async.jsonl");
  const lines = [
    JSON.stringify({ timestamp: "2026-12-01T01:00:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
    JSON.stringify({ timestamp: "2026-12-01T01:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "请帮我登记构建计划" } }),
    JSON.stringify({
      timestamp: "2026-12-01T01:00:02.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: {
          type: "AgentMessage",
          id: "call_async_1",
          content: [{ type: "Text", text: "本次构建与发布都按今天 16:00 / 19:00 登记吗？\n- 按 16:00 / 19:00 登记\n- 时间另定" }],
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "本次构建与发布都按今天 16:00 / 19:00 登记吗？", options: ["按 16:00 / 19:00 登记", "时间另定"] }],
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-01T01:00:02.200Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        id: "call_async_1",
        content: [{ type: "output_text", text: "本次构建与发布都按今天 16:00 / 19:00 登记吗？\n- 按 16:00 / 19:00 登记\n- 时间另定" }],
        phase: "final_answer",
      },
    }),
    JSON.stringify({ timestamp: "2026-12-01T01:00:05.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }),
    JSON.stringify({ timestamp: "2026-12-01T01:01:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } }),
    JSON.stringify({
      timestamp: "2026-12-01T01:01:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-2",
        item: {
          type: "AgentMessage",
          id: "call_async_2",
          content: [{ type: "Text", text: "请补充需要核对的服务名称。" }],
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "请补充需要核对的服务名称。", options: null }],
        },
      },
    }),
    JSON.stringify({ timestamp: "2026-12-01T01:01:02.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2" } }),
  ];
  await writeFile(rolloutPath, `${lines.join("\n")}\n`, "utf8");

  const preview = await readLargeThreadPreview(rolloutPath, { limit: 10 });
  assert.equal(preview.turns.length, 2);
  const asyncMsg1 = preview.turns[0].items.find((it) => it.type === "agentMessage");
  assert.equal(asyncMsg1.delivery, "async");
  assert.equal(asyncMsg1.questions.length, 1);
  assert.deepEqual(asyncMsg1.questions[0].options, ["按 16:00 / 19:00 登记", "时间另定"]);

  const asyncMsg2 = preview.turns[1].items.find((it) => it.type === "agentMessage");
  assert.equal(asyncMsg2.delivery, "async");
  assert.deepEqual(asyncMsg2.questions, [{ title: "请补充需要核对的服务名称。", options: null }]);
});

test("CodexExecRunner forwards delivery and questions on completed agent_message items", async () => {
  const notifications = [];
  const runner = new CodexExecRunner({
    executable: "mock-codex",
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdout.setEncoding = () => {};
      proc.stderr.setEncoding = () => {};
      proc.stdin = { end() {} };
      proc.exitCode = null;
      queueMicrotask(() => {
        const events = [
          { type: "thread.started", thread_id: "exec-async-1" },
          { type: "turn.started" },
          {
            type: "item.completed",
            item: {
              id: "call_exec_ask",
              type: "agent_message",
              text: "继续部署到测试环境吗？\n- 立即部署\n- 暂缓",
              phase: "final_answer",
              delivery: "async",
              questions: [{ title: "继续部署到测试环境吗？", options: ["立即部署", "暂缓"] }],
            },
          },
          { type: "turn.completed" },
        ];
        proc.stdout.emit("data", `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
        proc.exitCode = 0;
        proc.emit("close", 0, null);
      });
      return proc;
    },
    onNotification: (profileId, msg) => notifications.push({ profileId, msg }),
  });

  await runner.runTurn({ profileId: "default", cwd: "/tmp/demo", text: "开始部署" });
  await new Promise((r) => setTimeout(r, 40));
  const completedItem = notifications.find((n) => n.msg.method === "item/completed")?.msg?.params?.item;
  assert.equal(completedItem?.delivery, "async");
  assert.equal(completedItem?.questions?.[0]?.title, "继续部署到测试环境吗？");
});

test("Codex async question helpers normalize, extract pending questions, and format replies", () => {
  const normalized = normalizeCodexAsyncQuestions([
    { title: "选择方案", options: ["方案 A", "方案 B"] },
    { title: "补充说明", options: null },
  ]);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    id: "q_0",
    header: "问题 1",
    question: "选择方案",
    isOther: true,
    multiSelect: false,
    options: [
      { label: "方案 A", description: "" },
      { label: "方案 B", description: "" },
    ],
  });
  assert.deepEqual(normalized[1], {
    id: "q_1",
    header: "问题 2",
    question: "补充说明",
    isOther: true,
    multiSelect: false,
    options: [],
  });
  assert.ok(buildCodexAsyncQuestionSignature(normalized).includes("方案 A"));

  // Mid-turn question followed by command & commentary in an inProgress turn remains pending
  const midTurnPending = extractPendingCodexAsyncQuestionsFromTurns([
    {
      id: "t1",
      status: "inProgress",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "开始" }] },
        { type: "agentMessage", id: "call_1", text: "是否继续？", delivery: "async", questions: [{ title: "是否继续？", options: ["继续", "取消"] }] },
        { type: "commandExecution", id: "cmd_1", command: "npm test", status: "completed" },
        { type: "agentMessage", id: "msg_1", text: "继续执行测试中…", phase: "commentary" },
      ],
    },
  ]);
  assert.equal(midTurnPending?.itemId, "call_1");
  assert.equal(midTurnPending?.questions?.[0]?.header, "待确认");

  // Completed turn never re-emits historical async questions
  assert.equal(extractPendingCodexAsyncQuestionsFromTurns([
    {
      id: "t1",
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "开始" }] },
        { type: "agentMessage", id: "call_1", text: "是否继续？", delivery: "async", questions: [{ title: "是否继续？", options: ["继续", "取消"] }] },
      ],
    },
  ]), null);

  // In-progress turn where a subsequent final_answer already landed clears prior async questions
  assert.equal(extractPendingCodexAsyncQuestionsFromTurns([
    {
      id: "t1",
      status: "inProgress",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "开始" }] },
        { type: "agentMessage", id: "call_1", text: "是否继续？", delivery: "async", questions: [{ title: "是否继续？", options: ["继续", "取消"] }] },
        { type: "agentMessage", id: "msg_final", text: "其余检查已完成，最终结论如下。", phase: "final_answer" },
      ],
    },
  ]), null);

  // Steered user message after async question clears pending extraction
  assert.equal(extractPendingCodexAsyncQuestionsFromTurns([
    {
      id: "t1",
      status: "inProgress",
      items: [
        { type: "agentMessage", id: "call_1", questions: [{ title: "是否继续？", options: ["继续"] }] },
        { type: "userMessage", content: [{ type: "text", text: "继续" }] },
      ],
    },
  ]), null);

  // Next turn or interrupted/failed turn returns null
  assert.equal(extractPendingCodexAsyncQuestionsFromTurns([
    { id: "t1", status: "completed", items: [{ type: "agentMessage", id: "call_1", questions: [{ title: "是否继续？", options: ["继续"] }] }] },
    { id: "t2", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "继续" }] }] },
  ]), null);
  assert.equal(extractPendingCodexAsyncQuestionsFromTurns([
    { id: "t1", status: "interrupted", items: [{ type: "agentMessage", id: "call_1", questions: [{ title: "是否继续？", options: ["继续"] }] }] },
  ]), null);

  assert.equal(
    formatCodexAsyncQuestionReply([normalized[0]], { q_0: { answers: ["方案 A"] } }),
    "方案 A",
  );
  assert.equal(
    formatCodexAsyncQuestionReply(normalized, { q_0: { answers: ["方案 B"] }, q_1: { answers: ["加上重试"] } }),
    "1. 选择方案\n回答：方案 B\n\n2. 补充说明\n回答：加上重试",
  );
});

test("CodexProvider rollout async questions emit card, survive pagination, avoid bounce-back after reply, and respect decline", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-async-read-"));
  const codexHome = resolve(dir, "codex");
  const dataDir = resolve(dir, "data");
  await mkdir(codexHome, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  let hub = null;
  t.after(async () => {
    await hub?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const nowIso = new Date().toISOString();
  const rolloutPath = resolve(codexHome, "rollout-ask.jsonl");
  await writeFile(rolloutPath, [
    JSON.stringify({ timestamp: "2026-12-01T01:00:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-old" } }),
    JSON.stringify({ timestamp: "2026-12-01T01:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "旧消息" } }),
    JSON.stringify({ timestamp: "2026-12-01T01:00:02.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t-old" } }),
    JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_started", turn_id: "t-ask" } }),
    JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "user_message", message: "确认时间点" } }),
    JSON.stringify({
      timestamp: nowIso,
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-ask",
        item: {
          type: "AgentMessage",
          id: "call_rollout_ask",
          content: [{ type: "Text", text: "今天按 16:00 构建、19:00 发布登记，可以吗？\n- 按 16:00 / 19:00 登记\n- 时间另定" }],
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "今天按 16:00 构建、19:00 发布登记，可以吗？", options: ["按 16:00 / 19:00 登记", "时间另定"] }],
        },
      },
    }),
  ].join("\n") + "\n", "utf8");

  const rolloutDonePath = resolve(codexHome, "rollout-ask-done.jsonl");
  await writeFile(rolloutDonePath, [
    JSON.stringify({ timestamp: "2026-12-01T01:05:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-done" } }),
    JSON.stringify({ timestamp: "2026-12-01T01:05:01.000Z", type: "event_msg", payload: { type: "user_message", message: "已结束旧问题" } }),
    JSON.stringify({
      timestamp: "2026-12-01T01:05:02.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-done",
        item: {
          type: "AgentMessage",
          id: "call_rollout_done",
          content: [{ type: "Text", text: "历史提问？\n- A\n- B" }],
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "历史提问？", options: ["A", "B"] }],
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-01T01:05:04.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-done",
        item: { type: "AgentMessage", id: "done-final-1", content: [{ type: "Text", text: "已完整收尾并记录结论。" }], phase: "final_answer" },
      },
    }),
    JSON.stringify({ timestamp: "2026-12-01T01:05:05.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t-done" } }),
  ].join("\n") + "\n", "utf8");

  const db = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
      source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER,
      git_sha TEXT, git_branch TEXT, git_origin_url TEXT, first_user_message TEXT,
      model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT
    );
  `);
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, archived, first_user_message, model, reasoning_effort, thread_source, preview, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("thr-ask-1", rolloutPath, 1700000000, 1700000300, "vscode", "openai", "/tmp/demo", "确认时间点", 0, "确认时间点", "gpt-5.4", "medium", "user", "确认时间点", "确认时间点");
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, archived, first_user_message, model, reasoning_effort, thread_source, preview, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("thr-ask-done", rolloutDonePath, 1700000000, 1700000200, "vscode", "openai", "/tmp/demo", "历史已完成", 0, "已结束旧问题", "gpt-5.4", "medium", "user", "已结束旧问题", "历史已完成");
  db.close();

  const provider = new CodexProvider({
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: codexHome }]),
    },
  });
  hub = new ProviderHub({
    dataDir,
    providers: [provider],
    enableQueueDrain: false,
    enableSearchIndex: false,
  });
  await hub.init();

  // Completed historical rollout does NOT emit pending questions
  const doneRead = await hub.readThread("codex:default:thr-ask-done", { limit: 12 });
  assert.equal(doneRead.pendingRequests.length, 0);

  const compositeId = "codex:default:thr-ask-1";
  // Passive read of an active rollout does NOT emit side-effect pendingRequests
  const passiveRead = await hub.readThread(compositeId, { limit: 1, passive: true });
  assert.equal(passiveRead.pendingRequests.length, 0);

  // Foreground read from active rollout disk emits pending card without requiring an app-server client
  const firstRead = await hub.readThread(compositeId, { limit: 1 });
  assert.equal(firstRead.pendingRequests.length, 1);
  assert.equal(firstRead.pendingRequests[0].kind, "userInput");
  assert.equal(firstRead.pendingRequests[0].isPromptFollowUp, true);
  assert.equal(firstRead.pendingRequests[0].isBlocking, false);
  assert.equal(firstRead.pendingRequests[0].title, "Codex 需要你做出选择");
  assert.equal(firstRead.pendingRequests[0].questions[0].options.length, 2);

  // Loading older history page preserves pendingRequests
  const olderRead = await hub.readThread(compositeId, { cursor: firstRead.nextCursor, limit: 1 });
  assert.equal(olderRead.pendingRequests.length, 1);

  // Declining skips the card and subsequent readThread does not re-emit
  await hub.respondToRequest(firstRead.pendingRequests[0].id, { decision: "decline" });
  const afterDecline = await hub.readThread(compositeId, { limit: 12 });
  assert.equal(afterDecline.pendingRequests.length, 0);

  // Answering a second live thread manually via hub.sendTurn clears its card and prevents bounce-back
  const rollout2 = resolve(codexHome, "rollout-ask-2.jsonl");
  await writeFile(rollout2, [
    JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_started", turn_id: "t-2" } }),
    JSON.stringify({
      timestamp: nowIso,
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-2",
        item: {
          type: "AgentMessage",
          id: "call_rollout_ask_2",
          content: [{ type: "Text", text: "请确认是否继续？\n- 继续" }],
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "请确认是否继续？", options: ["继续"] }],
        },
      },
    }),
  ].join("\n") + "\n", "utf8");
  const db2 = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  db2.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, archived, first_user_message, model, reasoning_effort, thread_source, preview, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("thr-ask-2", rollout2, 1700000100, 1700000400, "vscode", "openai", "/tmp/demo", "确认继续", 0, "确认继续", "gpt-5.4", "medium", "user", "确认继续", "确认继续");
  db2.close();

  const secondRead = await hub.readThread("codex:default:thr-ask-2", { limit: 12 });
  assert.equal(secondRead.pendingRequests.length, 1);

  // Use a direct provider call stubbing sendTurn on a separate hub or real mock sendTurn
  await hub.sendTurn({ threadId: "codex:default:thr-ask-2", text: "继续" });
  const afterManualSend = await hub.readThread("codex:default:thr-ask-2", { limit: 12 });
  assert.equal(afterManualSend.pendingRequests.length, 0);
});

test("ProviderHub routes Codex async answers via steer, queue fallback, preserves card on error, and clears async cards on final_answer or turn/completed", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-async-hub-"));
  const codexHome = resolve(dir, "codex");
  const dataDir = resolve(dir, "data");
  await mkdir(codexHome, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  let hub = null;
  t.after(async () => {
    await hub?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const steerLogPath = resolve(dir, "steers.jsonl");
  const mockCliPath = resolve(dir, "mock-codex-async.mjs");
  await writeFile(mockCliPath, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "queue") process.exit(1);

const steerLog = ${JSON.stringify(steerLogPath)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turnSeq = 0;
let activeTurn = null;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({ id, result: { userAgent: "mock-codex-async" } });
  } else if (method === "model/list") {
    send({ id, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", isDefault: true }] } });
  } else if (method === "thread/start" || method === "thread/resume") {
    send({ id, result: { thread: { id: params?.threadId || "thr-live-1", cwd: params?.cwd || process.cwd() } } });
  } else if (method === "thread/read") {
    send({ id, result: { thread: { id: params?.threadId || "thr-live-1", turns: [] } } });
  } else if (method === "turn/steer") {
    const text = (params?.input || []).map((p) => p?.text || "").join("");
    appendFileSync(steerLog, JSON.stringify({ expectedTurnId: params?.expectedTurnId || "", text }) + "\\n");
    const tid = params?.expectedTurnId || activeTurn?.id || ("t-" + turnSeq);
    send({ id, result: { turnId: tid } });
    send({
      method: "item/completed",
      params: {
        threadId: params.threadId,
        turnId: tid,
        item: { type: "UserMessage", id: "u-steer-" + tid, content: [{ type: "text", text }] },
      },
    });
    send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
    activeTurn = null;
  } else if (method === "turn/start") {
    turnSeq += 1;
    const tid = "t-" + turnSeq;
    const text = (params?.input || []).map((p) => p?.text || "").join("");
    const turn = { id: tid, status: "inProgress", items: [] };
    activeTurn = turn;
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn } });

    if (text.includes("[ASK_COMPLETE]")) {
      send({
        id: "srv-cmd-" + tid,
        method: "item/commandExecution/requestApproval",
        params: { threadId: params.threadId, turnId: tid, itemId: "cmd-" + tid, command: "echo ok", cwd: process.cwd(), reason: "test" },
      });
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_1",
              text: "按默认时间执行吗？\\n- 按默认时间\\n- 另定时间",
              phase: "final_answer",
              delivery: "async",
              questions: [{ title: "按默认时间执行吗？", options: ["按默认时间", "另定时间"] }],
            },
          },
        });
      }, 40);
      setTimeout(() => {
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
      }, 100);
    } else if (text.includes("[ASK_STEER]")) {
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_2",
              text: "是否需要重启服务？\\n- 立即重启\\n- 暂不重启",
              phase: "final_answer",
              delivery: "async",
              questions: [{ title: "是否需要重启服务？", options: ["立即重启", "暂不重启"] }],
            },
          },
        });
      }, 20);
    } else if (text.includes("[ASK_BUSY_FALLBACK]")) {
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_busy",
              text: "请选择下一步\\n- 仅更新配置\\n- 跳过",
              phase: "final_answer",
              delivery: "async",
              questions: [{ title: "请选择下一步", options: ["仅更新配置", "跳过"] }],
            },
          },
        });
      }, 20);
      setTimeout(() => {
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
      }, 150);
    } else if (text.includes("[ASK_FINAL_ANSWER]")) {
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_final_clear",
              text: "请选一种格式\\n- JSON\\n- YAML",
              delivery: "async",
              questions: [{ title: "请选一种格式", options: ["JSON", "YAML"] }],
            },
          },
        });
      }, 20);
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: { type: "AgentMessage", id: "msg_final_clear", text: "已按默认 JSON 完整完成输出。", phase: "final_answer" },
          },
        });
      }, 60);
      setTimeout(() => {
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
      }, 120);
    } else if (text.includes("[ASK_FREETEXT_EXTERNAL]")) {
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_3",
              questions: [{ title: "输入补充说明", options: null }],
            },
          },
        });
      }, 20);
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: { type: "UserMessage", id: "u-ext-1", content: [{ type: "text", text: "已在桌面端回复" }] },
          },
        });
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
      }, 80);
    } else if (text.includes("[ASK_ABORT]")) {
      setTimeout(() => {
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId: tid,
            item: {
              type: "AgentMessage",
              id: "call_live_ask_4",
              questions: [{ title: "是否中止？", options: ["是", "否"] }],
            },
          },
        });
      }, 20);
      setTimeout(() => {
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "interrupted" } } });
      }, 60);
    } else {
      setTimeout(() => {
        send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: tid, status: "completed" } } });
      }, 20);
    }
  }
});
`, "utf8");
  await chmod(mockCliPath, 0o755);

  const codexProvider = new CodexProvider({
    env: {
      ...process.env,
      CODEX_BIN: mockCliPath,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: codexHome }]),
    },
  });
  hub = new ProviderHub({
    dataDir,
    providers: [codexProvider],
    enableQueueDrain: false,
    enableSearchIndex: false,
  });
  await hub.init();

  const waitForCond = async (predicate, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = predicate();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("等待异步条件超时");
  };

  const completedTurns = [];
  const hasTurnCompleted = (tid) => completedTurns.some((e) => e.params?.turn?.id === tid);
  hub.subscribe((event, payload) => {
    if (event === "provider_event" && payload?.type === "codex_notification" && payload.method === "turn/completed") {
      completedTurns.push(payload);
    }
  });

  // 1. Start turn that emits both a blocking approval and an async question, then completes:
  // turn/completed (status=completed) clears both blocking approvals and stale async questions.
  const started = await hub.startThread({
    provider: "codex",
    profileId: "default",
    cwd: dir,
    text: "[ASK_COMPLETE]",
  });
  const threadId = started.thread.id;

  await waitForCond(() => hub.pendingRequestsForThread(threadId).length === 2);
  await waitForCond(() => hasTurnCompleted(started.turn.id));
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);

  // 2. Non-busy delivery failure preserves card and unmarks resolved key; then valid steer resolves cleanly
  const steerTurn = await hub.sendTurn({ threadId, text: "[ASK_STEER]" });
  const reqSteer = await waitForCond(() => {
    const list = hub.pendingRequestsForThread(threadId);
    return list.find((r) => r.rawRequestId?.includes("call_live_ask_2"));
  });
  const origSendTurn = codexProvider.sendTurn.bind(codexProvider);
  codexProvider.sendTurn = async () => {
    throw Object.assign(new Error("会话已归档"), { status: 409, code: "thread_archived" });
  };
  await assert.rejects(
    () => hub.respondToRequest(reqSteer.id, { decision: "accept", answers: { q_0: { answers: ["暂不重启"] } } }),
    /会话已归档/,
  );
  assert.equal(hub.pendingRequestsForThread(threadId).length, 1);

  codexProvider.sendTurn = origSendTurn;
  const steerRes = await hub.respondToRequest(reqSteer.id, {
    decision: "accept",
    answers: { q_0: { answers: ["暂不重启"] } },
  });
  assert.equal(steerRes.steered, true);
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);
  await waitForCond(() => hasTurnCompleted(steerTurn.turn.id));
  const recordedSteers = (await readFile(steerLogPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(recordedSteers.at(-1).text, "暂不重启");

  // 3. Running normal final_answer clears prior mid-turn async question before turn completes
  const finalClearTurn = await hub.sendTurn({ threadId, text: "[ASK_FINAL_ANSWER]" });
  await waitForCond(() => {
    const list = hub.pendingRequestsForThread(threadId);
    return list.find((r) => r.rawRequestId?.includes("call_live_ask_final_clear"));
  });
  await waitForCond(() => hub.pendingRequestsForThread(threadId).length === 0);
  await waitForCond(() => hasTurnCompleted(finalClearTurn.turn.id));

  // 4. Busy 409 error while running falls back to queueTurn
  const busyTurn = await hub.sendTurn({ threadId, text: "[ASK_BUSY_FALLBACK]" });
  const reqBusy = await waitForCond(() => {
    const list = hub.pendingRequestsForThread(threadId);
    return list.find((r) => r.rawRequestId?.includes("call_live_ask_busy"));
  });
  codexProvider.sendTurn = async () => {
    throw Object.assign(new Error("本地客户端正在执行"), { status: 409, code: "thread_busy" });
  };
  const queueRes = await hub.respondToRequest(reqBusy.id, {
    decision: "accept",
    answers: { q_0: { answers: ["仅更新配置"] } },
  });
  codexProvider.sendTurn = origSendTurn;
  assert.equal(queueRes.queued, true);
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);
  const queued = await hub.listQueuedTurns(threadId);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].text, "仅更新配置");
  await hub.cancelQueuedTurn(threadId, queued[0].id);
  await waitForCond(() => hasTurnCompleted(busyTurn.turn.id));

  // 6. External userMessage item/completed clears pending card; free-text title uses confirmation wording
  const freeTurn = await hub.sendTurn({ threadId, text: "[ASK_FREETEXT_EXTERNAL]" });
  const reqFreeText = await waitForCond(() => {
    const list = hub.pendingRequestsForThread(threadId);
    return list.find((r) => r.rawRequestId?.includes("call_live_ask_3"));
  });
  assert.equal(reqFreeText.title, "Codex 需要你确认信息");
  await waitForCond(() => hasTurnCompleted(freeTurn.turn.id));
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);

  // 7. Interrupted turn/completed clears pending card
  const abortTurn = await hub.sendTurn({ threadId, text: "[ASK_ABORT]" });
  await waitForCond(() => hasTurnCompleted(abortTurn.turn.id));
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);
});

test("multi-question card supports per-question skip, header skip/collapse, clearUserInputQuestion, and DOM preservation on collapse", () => {
  const html = ui.renderServerRequestCard(request);
  assert.match(html, /data-toggle-collapse-id="codex:work:42"/);
  assert.match(html, /data-decline-id="codex:work:42"/);
  assert.match(html, /后台继续输出中/);
  assert.match(html, /data-clear-question=/);
  assert.match(html, /可跳过/);
  assert.doesNotMatch(html, /<input[^>]+required/);
  assert.doesNotMatch(html, /<textarea[^>]+required/);

  const singleHtml = ui.renderServerRequestCard({
    ...request,
    questions: [request.questions[0]],
  });
  assert.doesNotMatch(singleHtml, /data-clear-question=/);
  assert.match(singleHtml, /<input[^>]+required/);

  const partial = ui.collectUserInputAnswers(
    request,
    questionForm([
      { id: 'scope"[]', selected: ["界面"], enabled: false },
      { id: "detail", other: "   " },
    ]),
  );
  assert.deepEqual(partial, {
    'scope"[]': { answers: ["界面"] },
    detail: { answers: [] },
  });
  assert.throws(
    () => ui.collectUserInputAnswers(request, questionForm([{ id: 'scope"[]' }, { id: "detail" }])),
    /请选择或填写/,
  );

  const radio1 = { checked: true };
  const otherToggle = { checked: true };
  const otherField = { hidden: false };
  const otherInput = { value: "临时备注", disabled: false, required: true };
  const mockQuestionEl = {
    querySelectorAll: () => [radio1, otherToggle],
    querySelector: (sel) => (
      sel === "[data-answer-other]"
        ? otherToggle
        : sel === ".sr-other-field"
          ? otherField
          : otherInput
    ),
  };
  ui.clearUserInputQuestion(mockQuestionEl);
  assert.equal(radio1.checked, false);
  assert.equal(otherToggle.checked, false);
  assert.equal(otherInput.value, "");
  assert.equal(otherField.hidden, true);
  assert.equal(otherInput.disabled, true);
  assert.equal(otherInput.required, false);

  const children = [];
  let created = 0;
  const dock = {
    children,
    ownerDocument: {
      createElement: () => ({
        set innerHTML(markup) {
          created += 1;
          const classes = new Set();
          const attrs = { "aria-expanded": "true" };
          const toggleBtn = {
            textContent: "收起",
            setAttribute(k, v) { attrs[k] = v; },
            getAttribute(k) { return attrs[k]; },
          };
          this.content = {
            firstElementChild: {
              dataset: { requestId: markup.match(/data-request-id="([^"]*)"/)[1] },
              classList: {
                toggle(name, force) {
                  if (force) classes.add(name);
                  else classes.delete(name);
                },
                contains(name) { return classes.has(name); },
              },
              querySelector(sel) {
                return sel === "[data-toggle-collapse-id]" ? toggleBtn : null;
              },
              remove() { children.splice(children.indexOf(this), 1); },
            },
          };
        },
      }),
    },
    insertBefore(card, before) {
      const current = children.indexOf(card);
      if (current >= 0) children.splice(current, 1);
      children.splice(before ? children.indexOf(before) : children.length, 0, card);
    },
  };
  ui.syncServerRequestCards(dock, [request], { collapsedIds: new Set() });
  const card = children[0];
  card.draft = "保留草稿";
  ui.syncServerRequestCards(dock, [request], { collapsedIds: new Set([request.id]) });
  assert.equal(children[0], card);
  assert.equal(children[0].draft, "保留草稿");
  assert.equal(created, 1);
  assert.equal(card.classList.contains("is-collapsed"), true);
  assert.equal(card.querySelector("[data-toggle-collapse-id]").textContent, "展开回答");
  assert.equal(card.querySelector("[data-toggle-collapse-id]").getAttribute("aria-expanded"), "false");

  ui.syncServerRequestCards(dock, [request], { collapsedIds: new Set() });
  assert.equal(card.classList.contains("is-collapsed"), false);
  assert.equal(card.querySelector("[data-toggle-collapse-id]").textContent, "收起");
});

test("ProviderHub persists skipped async questions in thread-meta across hub restarts", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-skip-persist-"));
  const codexHome = resolve(dir, "codex");
  const dataDir = resolve(dir, "data");
  await Promise.all([mkdir(codexHome, { recursive: true }), mkdir(dataDir, { recursive: true })]);
  let hub1 = null;
  let hub2 = null;
  t.after(async () => {
    await hub1?.close().catch(() => {});
    await hub2?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const nowIso = new Date().toISOString();
  const rolloutPath = resolve(codexHome, "rollout-persist.jsonl");
  await writeFile(rolloutPath, [
    JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_started", turn_id: "t-1" } }),
    JSON.stringify({
      timestamp: nowIso,
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-1",
        item: {
          type: "AgentMessage",
          id: "call_persist_1",
          text: "先跳过吗？\n- 是\n- 否",
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "先跳过吗？", options: ["是", "否"] }],
        },
      },
    }),
  ].join("\n") + "\n", "utf8");

  const db = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
      source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER,
      git_sha TEXT, git_branch TEXT, git_origin_url TEXT, first_user_message TEXT,
      model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT
    );
  `);
  db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, archived, first_user_message, model, reasoning_effort, thread_source, preview, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("thr-persist-1", rolloutPath, 1700000000, 1700000300, "vscode", "openai", "/tmp/demo", "确认问题", 0, "确认问题", "gpt-5.4", "medium", "user", "确认问题", "确认问题");
  db.close();

  const makeHub = () => {
    const provider = new CodexProvider({
      env: {
        ...process.env,
        CODEX_BIN: MOCK_CODEX_BIN,
        AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: codexHome }]),
      },
    });
    return new ProviderHub({ dataDir, providers: [provider], enableQueueDrain: false, enableSearchIndex: false });
  };

  hub1 = makeHub();
  await hub1.init();
  const compositeId = "codex:default:thr-persist-1";
  const firstRead = await hub1.readThread(compositeId, { limit: 12 });
  assert.equal(firstRead.pendingRequests.length, 1);
  await hub1.respondToRequest(firstRead.pendingRequests[0].id, { decision: "decline" });
  await hub1.close();
  hub1 = null;

  const metaJson = JSON.parse(await readFile(resolve(dataDir, "thread-meta.json"), "utf8"));
  assert.ok(Array.isArray(metaJson.threads?.[compositeId]?.dismissedAsks));
  assert.ok(metaJson.threads[compositeId].dismissedAsks.length >= 1);

  hub2 = makeHub();
  await hub2.init();
  const secondRead = await hub2.readThread(compositeId, { limit: 12 });
  assert.equal(secondRead.pendingRequests.length, 0);
});

test("ProviderHub.respondToRequest never interrupts active Codex turn when steer falls back, queuing cleanly instead", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-no-interrupt-"));
  const codexHome = resolve(dir, "codex");
  const dataDir = resolve(dir, "data");
  await Promise.all([mkdir(codexHome, { recursive: true }), mkdir(dataDir, { recursive: true })]);
  let hub = null;
  t.after(async () => {
    await hub?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const mockCliPath = resolve(dir, "mock-codex-noid.mjs");
  await writeFile(mockCliPath, `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] === "queue") process.exit(1);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") send({ id, result: { userAgent: "mock-no-id" } });
  else if (method === "model/list") send({ id, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", isDefault: true }] } });
  else if (method === "thread/start" || method === "thread/resume") send({ id, result: { thread: { id: params?.threadId || "thr-live-noid", cwd: params?.cwd || process.cwd() } } });
  else if (method === "thread/read") send({ id, result: { thread: { id: params?.threadId || "thr-live-noid", turns: [] } } });
  else if (method === "turn/start") {
    send({ id, result: { turn: { status: "inProgress", items: [] } } });
    send({ method: "turn/started", params: { threadId: params.threadId, turn: { status: "inProgress" } } });
    setTimeout(() => {
      send({
        method: "item/completed",
        params: {
          threadId: params.threadId,
          turnId: "",
          item: {
            type: "AgentMessage",
            id: "call_no_id_ask",
            text: "不打断请选方案\\n- A\\n- B",
            delivery: "async",
            questions: [{ title: "不打断请选方案", options: ["A", "B"] }],
          },
        },
      });
    }, 20);
  }
});
`, "utf8");
  await chmod(mockCliPath, 0o755);

  const codexProvider = new CodexProvider({
    env: {
      ...process.env,
      CODEX_BIN: mockCliPath,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: codexHome }]),
    },
  });
  let interruptCalls = 0;
  const origInterrupt = codexProvider.interrupt.bind(codexProvider);
  codexProvider.interrupt = async (...args) => {
    interruptCalls += 1;
    return origInterrupt(...args);
  };

  hub = new ProviderHub({ dataDir, providers: [codexProvider], enableQueueDrain: false, enableSearchIndex: false });
  await hub.init();

  const started = await hub.startThread({ provider: "codex", profileId: "default", cwd: dir, text: "长任务中提问" });
  const threadId = started.thread.id;
  const deadline = Date.now() + 4000;
  let req = null;
  while (Date.now() < deadline) {
    req = hub.pendingRequestsForThread(threadId)[0] || null;
    if (req) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(req);

  const res = await hub.respondToRequest(req.id, { decision: "accept", answers: { q_0: { answers: ["A"] } } });
  assert.equal(interruptCalls, 0);
  assert.equal(res.queued, true);
  assert.equal((await hub.listQueuedTurns(threadId)).length, 1);
  assert.equal(hub.pendingRequestsForThread(threadId).length, 0);
});

test("ProviderHub.sendTurn auto-declines blocking userInput for Codex but never auto-resolves command approvals", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-codex-unblock-send-"));
  let hub = null;
  t.after(async () => {
    await hub?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  let callbacks = null;
  const respondedCalls = [];
  const sentTurns = [];
  const mockCodex = {
    id: "codex",
    setCallbacks(cbs) { callbacks = cbs; },
    async listProfiles() { return [{ id: "default", provider: "codex", label: "Codex 默认", installed: true }]; },
    async listThreads() { return []; },
    async sendTurn(args) {
      sentTurns.push(args);
      return { turn: { id: "turn-next", status: "inProgress" }, thread: { id: "codex:default:t-1", rawId: "t-1", provider: "codex", profileId: "default" } };
    },
    respondServerRequest(profileId, rawReq, input) {
      respondedCalls.push({ profileId, id: rawReq.id, kind: rawReq.kind, input });
      return { ok: true };
    },
  };

  hub = new ProviderHub({ dataDir: dir, providers: [mockCodex], enableQueueDrain: false, enableSearchIndex: false });
  await hub.init();

  const resolvedEvents = [];
  hub.subscribe((ev, payload) => {
    if (ev === "server_request_resolved") resolvedEvents.push(payload.requestId);
  });

  const threadId = "codex:default:t-1";
  callbacks.onServerRequest({
    id: "ui-blk-1",
    rawId: "ui-blk-1",
    provider: "codex",
    profileId: "default",
    rawThreadId: "t-1",
    threadId,
    method: "item/tool/requestUserInput",
    kind: "userInput",
    isBlocking: true,
    questions: [{ id: "q_0", header: "确认", question: "是否继续", options: [] }],
  });
  callbacks.onServerRequest({
    id: "cmd-blk-1",
    rawId: "cmd-blk-1",
    provider: "codex",
    profileId: "default",
    rawThreadId: "t-1",
    threadId,
    method: "item/commandExecution/requestApproval",
    kind: "command",
    command: "rm -rf /tmp/demo",
  });
  assert.equal(hub.pendingRequestsForThread(threadId).length, 2);

  await hub.sendTurn({ threadId, text: "先忽略提问继续其它步骤" });
  assert.equal(sentTurns.length, 1);
  assert.deepEqual(respondedCalls, [{
    profileId: "default",
    id: "ui-blk-1",
    kind: "userInput",
    input: { decision: "decline" },
  }]);
  assert.deepEqual(resolvedEvents, ["codex:default:ui-blk-1"]);
  const remaining = hub.pendingRequestsForThread(threadId);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].kind, "command");
});

test("non-blocking pending questions keep live status indicators active and rollout activity reports async question continuation", async (t) => {
  const groupsNonBlocking = buildProjectGroups(
    [{ id: "codex:default:live-1", cwd: "/tmp/demo", provider: "codex", live: true, updatedAt: 100 }],
    {
      pendingRequests: [{ id: "codex:default:ask-1", threadId: "codex:default:live-1", kind: "userInput", isBlocking: false }],
      pendingRequestsSynced: true,
    },
  );
  assert.equal(groupsNonBlocking[0].threads[0].pendingCount, 1);
  assert.equal(groupsNonBlocking[0].threads[0].blockingPendingCount, 0);
  const nonBlockingSidebar = renderSidebarThreadListHtml(groupsNonBlocking);
  assert.match(nonBlockingSidebar, /is-live is-agent-live/);
  assert.match(nonBlockingSidebar, /thread-pending-pill is-nonblocking/);
  assert.match(nonBlockingSidebar, /不阻塞 AI 输出/);

  const groupsBlocking = buildProjectGroups(
    [{ id: "codex:default:blk-1", cwd: "/tmp/demo", provider: "codex", live: true, updatedAt: 100 }],
    {
      pendingRequests: [{ id: "codex:default:cmd-1", threadId: "codex:default:blk-1", kind: "command", isBlocking: true }],
      pendingRequestsSynced: true,
    },
  );
  assert.equal(groupsBlocking[0].threads[0].blockingPendingCount, 1);
  const blockingSidebar = renderSidebarThreadListHtml(groupsBlocking);
  assert.doesNotMatch(blockingSidebar, /is-agent-live/);
  assert.doesNotMatch(blockingSidebar, /is-nonblocking/);

  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-rollout-async-act-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rolloutPath = resolve(dir, "rollout-act.jsonl");
  await writeFile(rolloutPath, [
    JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "t-act" } }),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "t-act",
        item: {
          type: "AgentMessage",
          id: "call_act_1",
          delivery: "async",
          questions: [{ title: "是否需要顺便检查部署？", options: ["是", "否"] }],
        },
      },
    }),
  ].join("\n") + "\n", "utf8");
  const snap = await readRolloutActivitySnapshot(rolloutPath);
  assert.equal(snap.activity?.status, "running");
  assert.equal(snap.activity?.phase, "已发出提问 · 继续执行中");
});
