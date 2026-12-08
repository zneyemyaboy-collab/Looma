import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import { AssistantLLM } from "../src/assistant-llm.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";
import {
  buildFollowUpContextFromThread,
  extractHeuristicFollowUpNote,
  parseFollowUpSummary,
} from "../src/thread-followup.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import {
  buildProjectGroups,
  renderProjectBoardHtml,
  renderProjectTaskStripHtml,
  renderSidebarThreadListHtml,
} from "../public/project-board.js";

function openFollowUpSseCollector(url) {
  const controller = new AbortController();
  const events = [];
  let waitResolver = null;
  let waitPredicate = null;

  const checkWaiters = () => {
    if (waitResolver && waitPredicate && waitPredicate(events)) {
      const done = waitResolver;
      waitResolver = null;
      waitPredicate = null;
      done(events);
    }
  };

  const ready = (async () => {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE 连接失败 (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";
    let dataLines = [];

    const flushEvent = () => {
      if (!dataLines.length) {
        currentEvent = "message";
        return;
      }
      const rawData = dataLines.join("\n");
      let parsed = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // Keep raw string when not JSON.
      }
      events.push({ event: currentEvent, data: parsed });
      currentEvent = "message";
      dataLines = [];
      checkWaiters();
    };

    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nlIdx;
          while ((nlIdx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
            buffer = buffer.slice(nlIdx + 1);
            if (!line) {
              flushEvent();
            } else if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim() || "message";
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch {
        // Ignore abort errors on cleanup.
      }
    })();

    return {
      events,
      waitFor(predicate, timeoutMs = 4000) {
        if (predicate(events)) return Promise.resolve(events);
        return new Promise((resolveWait, rejectWait) => {
          const timer = setTimeout(() => {
            if (waitResolver === wrappedResolve) {
              waitResolver = null;
              waitPredicate = null;
            }
            rejectWait(new Error("等待 SSE 事件超时"));
          }, timeoutMs);
          timer.unref?.();
          const wrappedResolve = (list) => {
            clearTimeout(timer);
            resolveWait(list);
          };
          waitResolver = wrappedResolve;
          waitPredicate = predicate;
        });
      },
      async close() {
        controller.abort();
        await pump.catch(() => {});
      },
    };
  })();

  return ready;
}

test("待跟进元数据持久保存，取消后清理备注并保留置顶/名称/模型/归档", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-thread-followup-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = resolve(root, "thread-meta.json");
  const id = "codex:default:followup-store";
  const store = createThreadMetaStore({ filePath });
  await store.setThreadPrefs(id, { model: "gpt-6.1-sol", reasoningEffort: "high", permissionMode: "turbo" });
  await store.setCustomName(id, "保留自定义标题");
  await store.setPinned(id, true);
  await store.setArchived(id, true);

  await store.setFollowUp(id, { followUp: true, note: "等待对方接口发布后联调" });
  const reloaded = createThreadMetaStore({ filePath });
  await reloaded.load();
  const thread = reloaded.applyToThread({ id, cwd: "/workspace/demo", updatedAt: 10 });
  assert.equal(thread.followUp, true);
  assert.equal(thread.followUpNote, "等待对方接口发布后联调");
  assert.ok(thread.followUpUpdatedAt > 0);
  assert.equal(thread.pinned, true);
  assert.equal(thread.customName, "保留自定义标题");
  assert.equal(thread.reasoningEffort, "high");
  assert.equal(thread.archived, true);

  await reloaded.setFollowUp(id, { followUp: false });
  const cleared = reloaded.applyToThread({ id, cwd: "/workspace/demo", updatedAt: 10 });
  assert.equal(cleared.followUp, false);
  assert.equal(cleared.followUpNote, "");
  assert.equal(cleared.followUpUpdatedAt, 0);
  assert.equal(cleared.pinned, true);
  assert.equal(cleared.customName, "保留自定义标题");
  assert.equal(cleared.reasoningEffort, "high");
  assert.equal(cleared.archived, true);
  assert.equal(reloaded.get(id).followUpNote, undefined);
  assert.equal(reloaded.get(id).followUpUpdatedAt, undefined);
});

test("纯逻辑提取与 AssistantLLM.summarizeFollowUp 覆盖解析、兜底与缓存", async (t) => {
  assert.equal(
    parseFollowUpSummary('```json\n{"summary":"待跟进：等待测试环境回归验证通过。"}\n```'),
    "等待测试环境回归验证通过",
  );
  assert.equal(
    parseFollowUpSummary("总结：等对方确认接口字段后再合并上线！"),
    "等对方确认接口字段后再合并上线",
  );

  const ctxWait = buildFollowUpContextFromThread({
    title: "部署联调",
    turns: [
      {
        items: [
          { type: "userMessage", content: [{ type: "text", text: "帮我看下发布进展" }] },
          { type: "agentMessage", text: "补丁已提交。目前等待测试环境发布并回归验证通过。" },
        ],
      },
    ],
  });
  assert.equal(extractHeuristicFollowUpNote(ctxWait), "等待测试环境发布并回归验证通过");

  assert.equal(
    extractHeuristicFollowUpNote({ pendingCount: 2, recentTurns: ctxWait.recentTurns }),
    "等待确认审批或回复提问",
  );
  const errSummary = extractHeuristicFollowUpNote({
    lastError: "Agent execution terminated due to error.\nECONNREFUSED 127.0.0.1:9000",
  });
  assert.match(errSummary, /^报错待排查：ECONNREFUSED/);
  assert.ok(Array.from(errSummary).length <= 24);
  assert.equal(
    extractHeuristicFollowUpNote({
      recentTurns: [{ role: "assistant", text: "全部完成，可以收尾。" }],
    }),
    "",
  );

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-followup-llm-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const noChannelLlm = new AssistantLLM({ dataDir: root, completeImpl: null });
  assert.equal(await noChannelLlm.summarizeFollowUp(ctxWait), null);

  let calls = 0;
  const mockLlm = new AssistantLLM({
    dataDir: root,
    completeImpl: async () => {
      calls += 1;
      return '{"summary":"待跟进：等待测试环境发布验证通过。"}';
    },
  });
  const first = await mockLlm.summarizeFollowUp(ctxWait);
  const second = await mockLlm.summarizeFollowUp(ctxWait);
  assert.equal(first, "等待测试环境发布验证通过");
  assert.equal(second, "等待测试环境发布验证通过");
  assert.equal(calls, 1);
});

test("侧边栏、项目面板与任务条突出显示待跟进，按置顶>待跟进>时间排序并支持筛选与搜索", () => {
  const now = Math.floor(Date.now() / 1000);
  const threads = [
    {
      id: "old-followup",
      provider: "codex",
      profileId: "default",
      title: "较早待跟进会话",
      cwd: "/project-a",
      updatedAt: now - 5 * 86400,
      followUp: true,
      followUpNote: "等待灰度发布验证结果",
    },
    {
      id: "pinned-a",
      provider: "codex",
      profileId: "default",
      title: "置顶会话",
      cwd: "/project-a",
      updatedAt: now - 3 * 86400,
      pinned: true,
    },
    {
      id: "new-a",
      provider: "codex",
      profileId: "default",
      title: "A 最新普通",
      cwd: "/project-a",
      updatedAt: now - 1,
    },
    {
      id: "new-b",
      provider: "claude",
      profileId: "default",
      title: "B 最新普通",
      cwd: "/project-b",
      updatedAt: now,
    },
  ];

  const groups = buildProjectGroups(threads);
  assert.deepEqual(groups.map((g) => g.cwd), ["/project-b", "/project-a"]);
  assert.deepEqual(groups[1].threads.map((item) => item.id), ["pinned-a", "old-followup", "new-a"]);
  assert.equal(groups[1].followUpCount, 1);

  const sidebarHtml = renderSidebarThreadListHtml(groups, {
    nowMs: now * 1000,
    autoFoldProjects: false,
    maxVisiblePerGroup: 1,
  });
  assert.match(sidebarHtml, /group-stat-pill is-followup/);
  assert.match(sidebarHtml, /data-thread-id="old-followup"/);
  assert.match(sidebarHtml, /thread-item[^"]*is-followup[^"]*" data-thread-id="old-followup"/);
  assert.match(sidebarHtml, /thread-followup-pill/);
  assert.match(sidebarHtml, /thread-item-sub is-followup-sub"[^>]*>等待灰度发布验证结果</);

  const boardHtml = renderProjectBoardHtml({
    groups,
    allGroups: groups,
    activeThreadId: "old-followup",
  });
  assert.match(boardHtml, /board-attention-banner is-followup/);
  assert.match(boardHtml, /有 1 个会话待后续跟进/);
  assert.match(boardHtml, /board-status-pill is-followup[^>]*>待跟进 1</);
  assert.match(boardHtml, /board-task-row[^"]*is-followup/);
  assert.match(boardHtml, /board-task-preview is-followup">等待灰度发布验证结果</);

  const stripHtml = renderProjectTaskStripHtml({
    projectGroup: groups[1],
    activeThreadId: "old-followup",
  });
  assert.match(stripHtml, /strip-task-pill[^"]*is-followup/);
  assert.match(stripHtml, /thread-followup-pill is-strip/);

  const onlyFollowUp = buildProjectGroups(threads, { followUpOnly: true });
  assert.equal(onlyFollowUp.length, 1);
  assert.deepEqual(onlyFollowUp[0].threads.map((item) => item.id), ["old-followup"]);

  const noteSearch = buildProjectGroups(threads, { searchText: "灰度发布" });
  assert.equal(noteSearch.length, 1);
  assert.deepEqual(noteSearch[0].threads.map((item) => item.id), ["old-followup"]);
});

test("三个点菜单支持标记和取消待跟进，不打开或切换当前会话", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function openThreadContextMenu(");
  const fn = source.slice(start, source.indexOf("\n}", start) + 2);
  const thread = { id: "codex:default:menu-followup", title: "菜单待跟进测试", followUp: false };
  let menu;
  let handler;
  let refreshed = 0;
  const requests = [];
  const ctx = vm.createContext({
    state: { threads: [thread], activeThreadId: "other-thread" },
    window: { innerWidth: 800, innerHeight: 700, addEventListener() {}, removeEventListener() {} },
    document: {
      createElement: () => (menu = {
        style: {},
        setAttribute() {},
        getBoundingClientRect: () => ({ width: 200, height: 260 }),
        addEventListener: (_name, cb) => { handler = cb; },
      }),
      body: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
    },
    closeThreadContextMenu() {},
    iconSvg: () => "",
    activeThreadContextMenu: null,
    apiPost: async (path, body) => { requests.push({ path, ...JSON.parse(JSON.stringify(body)) }); },
    refreshThreads: async () => { refreshed += 1; },
  });
  vm.runInContext(fn, ctx);

  ctx.openThreadContextMenu(thread.id, 10, 20);
  assert.match(menu.innerHTML, /data-menu-action="followup"[^>]*>[\s\S]*?标记待跟进/);
  const clickFollowUp = () => handler({ target: { closest: () => ({ dataset: { menuAction: "followup" } }) } });
  await clickFollowUp();

  thread.followUp = true;
  ctx.openThreadContextMenu(thread.id, 10, 20);
  assert.match(menu.innerHTML, /data-menu-action="followup"[^>]*>[\s\S]*?取消待跟进/);
  await clickFollowUp();

  assert.deepEqual(requests, [
    { path: "api/thread/followup", threadId: thread.id, followUp: true },
    { path: "api/thread/followup", threadId: thread.id, followUp: false },
  ]);
  assert.equal(refreshed, 2);
  assert.equal(ctx.state.activeThreadId, "other-thread");
});

test("HTTP + SSE 标记待跟进自动触发轻量总结、支持手动备注与竞态防覆盖", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-thread-followup-http-"));
  const home = resolve(root, "codex");
  const dataDir = resolve(root, "data");
  await mkdir(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]),
  };

  let nextCustomSummary = async () => "等待测试环境回归验证通过";
  const server = await createAgentControlServer({
    host: "127.0.0.1",
    port: 0,
    env,
    dataDir,
    providers: [new CodexProvider({ env, dataDir })],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    followUpSummarizeImpl: (...args) => nextCustomSummary(...args),
  });
  let sse = null;
  t.after(async () => {
    await sse?.close?.();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await server.start();
  sse = await openFollowUpSseCollector(`${server.url}/api/events`);

  const started = await server.hub.startThread({
    provider: "codex",
    profileId: "default",
    cwd: root,
    model: "gpt-6.1-sol",
    effort: "high",
    text: "请帮我检查导出任务后续待跟进事项 [COMPLETE_NOW]",
  });
  const id = started.thread.id;

  // 1. Auto-summarize returns immediately with followUpSummarizing=true and completes asynchronously via SSE.
  const markRes = await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true }),
  });
  assert.equal(markRes.status, 200);
  const markJson = await markRes.json();
  assert.equal(markJson.ok, true);
  assert.equal(markJson.followUp, true);
  assert.equal(markJson.followUpSummarizing, true);

  await server.hub.waitForFollowUpSummary(id);
  await sse.waitFor((list) => list.some(
    (item) => item.event === "thread_prefs_updated"
      && item.data?.threadId === id
      && item.data?.prefs?.followUp === true
      && item.data?.prefs?.followUpSummarizing === false
      && item.data?.prefs?.followUpNote === "等待测试环境回归验证通过",
  ));

  const listJson = await (await fetch(`${server.url}/api/threads`)).json();
  const listed = listJson.threads.find((item) => item.id === id);
  assert.equal(listed?.followUp, true);
  assert.equal(listed?.followUpNote, "等待测试环境回归验证通过");

  const detail = await server.hub.readThread(id, { detail: "full" });
  assert.equal(detail.thread.followUp, true);
  assert.equal(detail.thread.followUpNote, "等待测试环境回归验证通过");
  assert.equal(detail.thread.reasoningEffort, "high");

  // 2. Manual note saves immediately without triggering background summarization.
  let manualSummarizeCalled = 0;
  nextCustomSummary = async () => {
    manualSummarizeCalled += 1;
    return "不应覆盖手动备注";
  };
  const manualRes = await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true, note: "手动备注：等产品验收" }),
  });
  assert.equal(manualRes.status, 200);
  const manualJson = await manualRes.json();
  assert.equal(manualJson.followUp, true);
  assert.equal(manualJson.followUpNote, "手动备注：等产品验收");
  assert.equal(manualJson.followUpSummarizing, false);
  assert.equal(manualSummarizeCalled, 0);

  // 3. Race guard: if a slow summary resolves after user cancels or edits manually, it must NOT overwrite.
  let releaseSlowSummary;
  let slowSignalAborted = false;
  nextCustomSummary = ({ signal }) => new Promise((resolveSlow) => {
    signal?.addEventListener("abort", () => {
      slowSignalAborted = true;
    }, { once: true });
    releaseSlowSummary = () => resolveSlow("过时的慢总结结果");
  });
  const slowRes = await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true }),
  });
  assert.equal(slowRes.status, 200);
  assert.equal((await slowRes.json()).followUpSummarizing, true);

  // User cancels follow-up before slow summary resolves.
  const clearRes = await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: false }),
  });
  assert.equal(clearRes.status, 200);
  const clearJson = await clearRes.json();
  assert.equal(clearJson.followUp, false);
  assert.equal(clearJson.followUpNote, "");
  assert.equal(clearJson.followUpSummarizing, false);
  assert.equal(slowSignalAborted, true);

  releaseSlowSummary?.();
  await server.hub.waitForFollowUpSummary(id);
  const afterCancelDetail = await server.hub.readThread(id, { detail: "full" });
  assert.equal(afterCancelDetail.thread.followUp, false);
  assert.equal(afterCancelDetail.thread.followUpNote, "");

  // Also test slow summary superseded by manual edit while followUp remains true.
  let releaseSlow2;
  nextCustomSummary = () => new Promise((resolveSlow) => {
    releaseSlow2 = () => resolveSlow("旧的异步摘要");
  });
  await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true }),
  });
  await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true, note: "最新人工确认备注" }),
  });
  releaseSlow2?.();
  await server.hub.waitForFollowUpSummary(id);
  const afterManualDetail = await server.hub.readThread(id, { detail: "full" });
  assert.equal(afterManualDetail.thread.followUp, true);
  assert.equal(afterManualDetail.thread.followUpNote, "最新人工确认备注");
});

test("无注入 LLM 通道时，待跟进总结自动回退到确定性启发式摘要", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-thread-followup-fallback-"));
  const home = resolve(root, "codex");
  const dataDir = resolve(root, "data");
  await mkdir(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]),
  };

  const server = await createAgentControlServer({
    host: "127.0.0.1",
    port: 0,
    env,
    dataDir,
    providers: [new CodexProvider({ env, dataDir })],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await server.start();

  const started = await server.hub.startThread({
    provider: "codex",
    profileId: "default",
    cwd: root,
    model: "gpt-6.1-sol",
    text: "请等待对方确认发布窗口后再继续 [COMPLETE_NOW]",
  });
  const id = started.thread.id;

  const res = await fetch(`${server.url}/api/thread/followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: id, followUp: true }),
  });
  assert.equal(res.status, 200);
  await server.hub.waitForFollowUpSummary(id);

  const detail = await server.hub.readThread(id, { detail: "full" });
  assert.equal(detail.thread.followUp, true);
  assert.match(detail.thread.followUpNote, /等待对方确认发布窗口后再继续/);
});
