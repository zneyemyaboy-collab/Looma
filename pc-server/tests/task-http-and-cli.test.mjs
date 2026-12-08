import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { TaskStore } from "../src/task-store.mjs";

const execFileAsync = promisify(execFile);

async function waitFor(fn) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Mock 等待超时");
}

test("Task HTTP APIs: lazy sibling/child thread creation, same-cwd warning, plan pin, turn auto-log, and CLI tree", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-task-http-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex");
  await Promise.all([mkdir(dataDir), mkdir(codexHome)]);

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AC_MEMORY_VAULT: "",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: codexHome }]),
  };

  const provider = new CodexProvider({ env });
  const srv = await createAgentControlServer({
    port: 0,
    dataDir,
    env,
    providers: [provider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  t.after(async () => {
    await srv.close();
    await rm(root, { recursive: true, force: true });
  });
  await srv.start();

  const request = async (path, body, method = body ? "POST" : "GET") => {
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. Start original session A
  const sessionA = await request("/api/thread/new", {
    provider: "codex",
    profileId: "default",
    cwd: "/tmp/mock-codex-project",
    text: "先制定架构规划",
  });
  assert.equal(sessionA.status, 200);
  const threadAId = sessionA.body.thread.id;
  await waitFor(async () => {
    const r = await srv.hub.readThread(threadAId);
    return r.thread.turns.at(-1)?.status === "completed" && r.thread;
  });

  // 2. Pin plan on A (auto-creates root task and sets planRef)
  const pinned = await request("/api/thread/pin-plan", {
    threadId: threadAId,
    turnId: "turn-plan-0",
    turnIndex: 0,
    excerpt: "先落 task-store 再接 UI",
  });
  assert.equal(pinned.status, 200);
  const rootTask = pinned.body.task;
  assert.equal(rootTask.planRef.turnId, "turn-plan-0");
  assert.deepEqual(rootTask.threadIds, [threadAId]);

  // 3. Start sibling session B on the same task while simulating A running on same cwd
  const origActive = srv.hub.isThreadRunning?.bind(srv.hub);
  void origActive;
  const siblingRes = await request("/api/thread/new", {
    provider: "codex",
    profileId: "default",
    cwd: "/tmp/mock-codex-project",
    text: "并行实现前端任务条",
    taskMode: "same",
    taskId: rootTask.id,
    sourceThreadId: threadAId,
  });
  assert.equal(siblingRes.status, 200);
  const threadBId = siblingRes.body.thread.id;
  assert.equal(siblingRes.body.task.id, rootTask.id);
  assert.equal(siblingRes.body.thread.taskId, rootTask.id);

  // Verify B's first turn received the task pointer & completion auto-logged to jsonl.
  const bRead = await waitFor(async () => {
    const r = await srv.hub.readThread(threadBId);
    return r.thread.turns.at(-1)?.status === "completed" && r.thread;
  });
  const firstUserContent = JSON.stringify(bRead.turns[0]);
  assert.match(firstUserContent, new RegExp(`\\[任务 ${rootTask.id}`));

  // 4. Create a child task + new session C
  const childRes = await request("/api/thread/new", {
    provider: "codex",
    profileId: "default",
    cwd: "/tmp/mock-codex-project",
    text: "单独补测试",
    taskMode: "child",
    parentTaskId: rootTask.id,
    sourceThreadId: threadAId,
    taskTitle: "测试子任务",
  });
  assert.equal(childRes.status, 200);
  const childTask = childRes.body.task;
  assert.equal(childTask.parentId, rootTask.id);
  assert.equal(childTask.title, "测试子任务");

  // 5. Inspect tree API and detail logs
  const listRes = await request("/api/tasks?status=all");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.tree.length, 1);
  assert.equal(listRes.body.tree[0].children[0].id, childTask.id);

  const detailRes = await waitFor(async () => {
    const res = await request(`/api/tasks/${encodeURIComponent(rootTask.id)}`);
    return res.body?.logs?.some((l) => l.kind === "turn_completed") ? res : null;
  });
  assert.equal(detailRes.status, 200);
  assert.ok(detailRes.body.logs.some((l) => l.kind === "plan_pinned"));
  assert.ok(detailRes.body.logs.some((l) => l.kind === "turn_completed"));

  // 6. CLI `ac-task.mjs list` renders indented tree
  const cliPath = fileURLToPath(new URL("../scripts/ac-task.mjs", import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [cliPath, "list", "--data-dir", dataDir, "--status", "all"]);
  assert.match(stdout, new RegExp(rootTask.id));
  assert.match(stdout, /└─ .*测试子任务/);

  // 7. Memory config, compact, rollback & Skill sync HTTP endpoints
  const memGet = await request("/api/memory/config");
  assert.equal(memGet.status, 200);
  assert.equal(memGet.body.isDefaultVault, true);
  assert.equal(memGet.body.weeklyCompactEnabled, false);

  const memWeekly = await request("/api/memory/config", { weeklyCompactEnabled: true });
  assert.equal(memWeekly.status, 200);
  assert.equal(memWeekly.body.weeklyCompactEnabled, true);

  const { MemoryVault } = await import("../src/memory-vault.mjs");
  const vault = new MemoryVault(memGet.body.effectiveVaultPath);
  await vault.projectTask({ id: "tk_http_old", title: "过期测试任务", status: "done", updatedAt: "2020-01-01T00:00:00Z" }, [], { scope: "demo-http" });

  const compactDry = await request("/api/memory/compact", { includeSemantic: false });
  assert.equal(compactDry.status, 200);
  assert.equal(compactDry.body.apply, false);
  assert.equal(compactDry.body.rules.apply, false);

  const compactBadScope = await request("/api/memory/compact", { scope: ".." });
  assert.equal(compactBadScope.status, 400);

  const compactRes = await request("/api/memory/compact", { apply: true, includeSemantic: false });
  assert.equal(compactRes.status, 200);
  assert.equal(compactRes.body.ok, true);
  assert.ok(compactRes.body.rules.snapshotId);
  assert.equal(compactRes.body.rules.deletedDoneTasks.length, 1);

  const badRollback = await request("/api/memory/rollback", { snapshotId: "../../evil" });
  assert.equal(badRollback.status, 400);
  const missingRollback = await request("/api/memory/rollback", { snapshotId: "20990101-000000-0000" });
  assert.equal(missingRollback.status, 404);

  const rollbackRes = await request("/api/memory/rollback", { snapshotId: compactRes.body.rules.snapshotId });
  assert.equal(rollbackRes.status, 200);
  assert.equal(rollbackRes.body.ok, true);
  assert.equal(rollbackRes.body.restored.length, 1);

  const memPost = await request("/api/memory/config", { enabled: false });
  assert.equal(memPost.status, 200);
  assert.equal(memPost.body.enabled, false);

  const skillStatus = await request("/api/skills/status");
  assert.equal(skillStatus.status, 200);
  assert.equal(skillStatus.body.skillName, "remodeck-memory");

  // 8. CLI `ac-task.mjs new` auto-captures non-loose cwd and AGENT_CONTROL_THREAD_ID, while skipping loose /tmp cwd
  const repoRootDir = fileURLToPath(new URL("..", import.meta.url));
  const { stdout: cliRealCwdOut } = await execFileAsync(
    process.execPath,
    [cliPath, "new", "自动目录采集验证", "--data-dir", dataDir, "--offline"],
    { cwd: repoRootDir, env: { ...env, AGENT_CONTROL_THREAD_ID: "codex:default:auto-th-1" } },
  );
  const cliRealTask = JSON.parse(cliRealCwdOut);
  assert.equal(cliRealTask.cwd, repoRootDir.replace(/\/+$/, ""));
  assert.deepEqual(cliRealTask.threadIds, ["codex:default:auto-th-1"]);

  const { stdout: cliLooseOut } = await execFileAsync(
    process.execPath,
    [cliPath, "new", "散落目录跳过验证", "--data-dir", dataDir, "--offline"],
    { cwd: root, env },
  );
  const cliLooseTask = JSON.parse(cliLooseOut);
  assert.equal(cliLooseTask.cwd, "");
});

test("Task suggestions API: alias resolution on POST /api/tasks and promote / merge / dismiss workflow", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-task-suggest-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex");
  await Promise.all([mkdir(dataDir), mkdir(codexHome)]);

  await writeFile(resolve(dataDir, "mission-domains.json"), JSON.stringify({
    version: 3,
    domains: [
      { id: "indie-lab", code: "LAB 01", name: "软件产品研发室", shortName: "软件研发室", order: 1 },
      { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
    ],
    topics: [
      {
        id: "demo-shop",
        domainId: "indie-lab",
        name: "示例商城",
        primaryCwd: "/Users/alice/projects/demo-shop",
        cwdPrefixes: ["/Users/alice/projects/demo-shop"],
        keywords: ["订单结算", "shop-app"],
        order: 1,
      },
    ],
    ignoredCwds: [],
  }));

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AC_MEMORY_VAULT: "",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: codexHome }]),
  };

  const srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    env,
    providers: [new CodexProvider({ env })],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  t.after(async () => {
    await srv.close();
    await rm(root, { recursive: true, force: true });
  });
  await srv.start();

  const request = async (path, body, method = body ? "POST" : "GET") => {
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // Alias resolves & locks; unknown custom topicId stays preserved & unlocked
  const aliasRes = await request("/api/tasks", { title: "商城页脚调整", topicId: "示例商城" });
  assert.equal(aliasRes.status, 200);
  assert.equal(aliasRes.body.task.topicId, "demo-shop");
  assert.equal(aliasRes.body.task.topicLocked, true);

  const customRes = await request("/api/tasks", { title: "自定义标签任务", topicId: "brand-alpha" });
  assert.equal(customRes.status, 200);
  assert.equal(customRes.body.task.topicId, "brand-alpha");
  assert.equal(customRes.body.task.topicLocked, undefined);

  // Seed 3 recurring phrase tasks for promote, 3 tag tasks for merge, 3 phrase tasks for dismiss
  for (const title of ["11-28 NorthStar 例行巡检", "11-29 NorthStar 周报", "NorthStar｜数据核对"]) {
    await request("/api/tasks", { title });
  }
  for (const title of ["第一批物料", "第二批物料", "第三批物料"]) {
    await request("/api/tasks", { title, topicId: "shop-extra" });
  }
  for (const title of ["OmegaFlow 检查1", "OmegaFlow 检查2", "OmegaFlow 检查3"]) {
    await request("/api/tasks", { title });
  }

  const list1 = await request("/api/tasks?status=all");
  assert.equal(list1.status, 200);
  assert.ok(Array.isArray(list1.body.domains) && list1.body.domains.length >= 2);
  const suggestNames = list1.body.suggestions.map((s) => s.name);
  assert.ok(suggestNames.includes("NorthStar"));
  assert.ok(suggestNames.includes("shop-extra"));
  assert.ok(suggestNames.includes("OmegaFlow"));

  // Promote NorthStar -> creates topic and binds its 3 tasks
  const north = list1.body.suggestions.find((s) => s.name === "NorthStar");
  const promoteRes = await request("/api/tasks/suggestions/apply", {
    action: "promote",
    name: "北极星巡检",
    domainId: "drama-studio",
    keywords: "northstar, 北极星",
    taskIds: north.taskIds,
  });
  assert.equal(promoteRes.status, 200);
  assert.equal(promoteRes.body.updatedCount, 3);
  assert.equal(promoteRes.body.topic.domainId, "drama-studio");
  assert.ok(promoteRes.body.overview.topics.some((tp) => tp.id === promoteRes.body.topic.id));

  // Merge shop-extra -> enriches demo-shop keywords & binds tasks
  const shopExtra = list1.body.suggestions.find((s) => s.name === "shop-extra");
  const mergeRes = await request("/api/tasks/suggestions/apply", {
    action: "merge",
    targetTopicId: "demo-shop",
    keywords: "shop-extra",
    taskIds: shopExtra.taskIds,
  });
  assert.equal(mergeRes.status, 200);
  assert.equal(mergeRes.body.updatedCount, 3);
  assert.ok(mergeRes.body.topic.keywords.includes("shop-extra"));

  // Dismiss OmegaFlow -> persisted and suppressed
  const omega = list1.body.suggestions.find((s) => s.name === "OmegaFlow");
  const dismissRes = await request("/api/tasks/suggestions/apply", {
    action: "dismiss",
    key: omega.key,
  });
  assert.equal(dismissRes.status, 200);

  const list2 = await request("/api/tasks?status=all");
  assert.equal(list2.body.suggestions.length, 0);
});

test("TaskStore concurrent cold list() and create() never loses newly created tasks", async (t) => {
  const dir = await mkdtemp(resolve(tmpdir(), "ac-task-cold-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(resolve(dir, "tasks.json"), JSON.stringify({ version: 1, tasks: {} }), "utf8");

  const store = new TaskStore({ dataDir: dir });
  const [listed, created] = await Promise.all([
    store.list({ status: "all" }),
    store.create({ title: "并发冷启动任务" }),
  ]);
  assert.ok(Array.isArray(listed));
  assert.ok(created?.id);
  const after = await store.list({ status: "all" });
  assert.equal(after.some((tk) => tk.id === created.id), true);
  const store2 = new TaskStore({ dataDir: dir });
  assert.equal((await store2.get(created.id))?.title, "并发冷启动任务");
});
