import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  annotateTaskPlacements,
  isLooseTaskCwd,
  matchTopicByAlias,
  matchTopicByCwd,
  matchTopicByKeywords,
  normalizeTaskTitleKey,
  resolveTaskTopic,
  suggestProjectsFromTasks,
  taskProjectKey,
} from "../src/task-placement.mjs";
import { TaskStore } from "../src/task-store.mjs";
import {
  buildClientTaskTree,
  groupTaskRootsByPlacement,
  projectOptionsFromDomains,
  renderTaskStripHtml,
  renderTaskTreeModalHtml,
} from "../public/task-tree.js";

const DOMAINS = [
  {
    id: "indie-lab",
    name: "软件产品研发室",
    order: 1,
    topics: [
      { id: "shop", name: "示例商城", primaryCwd: "/Users/alice/projects/shop", cwdPrefixes: [], order: 1 },
      { id: "shop-admin", name: "商城后台", primaryCwd: "/Users/alice/projects/shop/admin", cwdPrefixes: [], order: 2 },
    ],
  },
  {
    id: "drama-studio",
    name: "内容与创作工坊",
    order: 2,
    topics: [
      { id: "picture-book", name: "绘本工坊", primaryCwd: "/Users/alice/projects/book", cwdPrefixes: ["/Users/alice/notes/book"], order: 1 },
    ],
  },
];
const TOPICS = DOMAINS.flatMap((d) => d.topics);

test("normalizeTaskTitleKey folds width, case, filler words and punctuation", () => {
  assert.equal(normalizeTaskTitleKey("请帮我 修复登录回调！"), normalizeTaskTitleKey("修复登录回调"));
  assert.equal(normalizeTaskTitleKey("继续：修复登录回调。"), normalizeTaskTitleKey("修复 登录 回调"));
  assert.equal(normalizeTaskTitleKey("Fix Login"), normalizeTaskTitleKey("fix-login"));
  assert.equal(normalizeTaskTitleKey("ＡＢＣ"), "abc");
  assert.notEqual(normalizeTaskTitleKey("修复登录回调"), normalizeTaskTitleKey("修复注册回调"));
  assert.equal(normalizeTaskTitleKey("   "), "");
});

test("matchTopicByCwd picks the longest prefix and ignores loose cwd prefixes", () => {
  assert.equal(matchTopicByCwd("/Users/alice/projects/shop/src", TOPICS)?.id, "shop");
  assert.equal(matchTopicByCwd("/Users/alice/projects/shop/admin/api", TOPICS)?.id, "shop-admin");
  assert.equal(matchTopicByCwd("/Users/alice/notes/book/ch1", TOPICS)?.id, "picture-book");
  assert.equal(matchTopicByCwd("/Users/alice/projects/shopping", TOPICS), null, "prefix must end on a path boundary");
  assert.equal(matchTopicByCwd("/Users/alice/x", [{ id: "home", primaryCwd: "/Users/alice" }]), null, "a home-dir project never swallows everything");
  assert.equal(isLooseTaskCwd("/Users/alice"), true);
  assert.equal(isLooseTaskCwd("/tmp/work"), true);
  assert.equal(isLooseTaskCwd("/Users/alice/projects/shop"), false);
});

test("resolveTaskTopic follows manual > cwd > recorded > thread > none", () => {
  const hints = [{ topicId: "picture-book", cwd: "" }];
  assert.deepEqual(
    resolveTaskTopic({ topicId: "picture-book", topicLocked: true, cwd: "/Users/alice/projects/shop" }, TOPICS),
    { topicId: "picture-book", source: "manual" },
  );
  assert.deepEqual(
    resolveTaskTopic({ topicId: "picture-book", cwd: "/Users/alice/projects/shop/src", threadHints: hints }, TOPICS),
    { topicId: "shop", source: "cwd" },
  );
  assert.deepEqual(resolveTaskTopic({ topicId: "picture-book", cwd: "/Users/alice" }, TOPICS), { topicId: "picture-book", source: "recorded" });
  assert.deepEqual(resolveTaskTopic({ topicId: "gone", threadHints: hints }, TOPICS), { topicId: "picture-book", source: "thread" });
  assert.deepEqual(
    resolveTaskTopic({ threadHints: [{ topicId: "", cwd: "/Users/alice/projects/shop/admin" }, { topicId: "picture-book" }] }, TOPICS),
    { topicId: "shop-admin", source: "thread" },
    "first bound session wins",
  );
  assert.deepEqual(resolveTaskTopic({ cwd: "/Users/alice/elsewhere" }, TOPICS), { topicId: "", source: "" });
  // Same input → same answer, every time.
  const input = { cwd: "/Users/alice/projects/shop/admin/x", threadHints: hints };
  assert.deepEqual(resolveTaskTopic(input, TOPICS), resolveTaskTopic(input, [...TOPICS]));
});

test("annotateTaskPlacements keeps whole chains in one project and synthesises fallback groups", () => {
  const tasks = [
    { id: "tk_root", parentId: "", title: "商城登录", topicId: "", cwd: "/Users/alice/projects/shop", threadIds: [] },
    // A child whose own cwd points elsewhere still follows its main task.
    { id: "tk_child", parentId: "tk_root", title: "绘本素材", topicId: "picture-book", cwd: "/Users/alice/projects/book", threadIds: [] },
    { id: "tk_ws", parentId: "", title: "脚本整理", topicId: "", cwd: "/Users/alice/tools/cli", threadIds: [] },
    { id: "tk_misc", parentId: "", title: "随手记", topicId: "", cwd: "", threadIds: ["t1"] },
    { id: "tk_hint", parentId: "", title: "按会话", topicId: "", cwd: "", threadIds: ["t2"] },
  ];
  const hints = { t1: { topicId: "", cwd: "/Users/alice" }, t2: { topicId: "picture-book", cwd: "" } };
  const placed = new Map(annotateTaskPlacements(tasks, {
    domains: DOMAINS,
    threadHintsFor: (task) => task.threadIds.map((tid) => hints[tid]).filter(Boolean),
  }).map((t) => [t.id, t.placement]));

  assert.equal(placed.get("tk_root").projectId, "shop");
  assert.equal(placed.get("tk_root").factoryId, "indie-lab");
  assert.equal(placed.get("tk_root").source, "cwd");
  assert.equal(placed.get("tk_child").projectId, "shop");
  assert.equal(placed.get("tk_child").inherited, true);
  assert.equal(placed.get("tk_child").mainTaskId, "tk_root");
  assert.equal(placed.get("tk_ws").factoryId, "__workspace");
  assert.equal(placed.get("tk_ws").projectName, "cli");
  assert.equal(placed.get("tk_ws").projectKey, "cwd:/Users/alice/tools/cli");
  assert.equal(placed.get("tk_misc").factoryId, "__misc");
  assert.equal(placed.get("tk_hint").projectId, "picture-book");
  assert.equal(placed.get("tk_hint").factoryId, "drama-studio");

  assert.equal(taskProjectKey({ topicId: "shop" }), "topic:shop");
  assert.equal(taskProjectKey({ cwd: "/Users/alice" }), "misc:__misc");
});

test("TaskStore resolves the project once and merges repeated work into the same chain", async (t) => {
  const dataDir = await mkdtemp(join(os.tmpdir(), "ac-task-placement-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const resolverCalls = [];
  const store = new TaskStore({
    dataDir,
    resolveTopic: async (input) => {
      resolverCalls.push(input);
      return resolveTaskTopic(input, TOPICS);
    },
  });

  const first = await store.create({ title: "修复登录回调", cwd: "/Users/alice/projects/shop/src", threadIds: ["codex:default:a"] });
  assert.equal(first.topicId, "shop");
  assert.equal(first.reused, undefined);

  const again = await store.create({ title: "请帮我修复登录回调！", cwd: "/Users/alice/projects/shop", threadIds: ["claude:default:b"] });
  assert.equal(again.id, first.id, "same project + same title key reuses the open main task");
  assert.equal(again.reused, true);
  assert.deepEqual(again.threadIds, ["codex:default:a", "claude:default:b"]);
  assert.ok((await store.readLogs(first.id)).some((l) => l.kind === "merged"));

  const otherProject = await store.create({ title: "修复登录回调", cwd: "/Users/alice/projects/book" });
  assert.notEqual(otherProject.id, first.id, "a different project keeps its own chain");
  assert.equal(otherProject.topicId, "picture-book");

  const child = await store.create({ title: "补单测", parentId: first.id });
  const childAgain = await store.create({ title: "补 单测。", parentId: first.id });
  assert.equal(childAgain.id, child.id, "same parent + same title key reuses the subtask");
  assert.equal(resolverCalls.length, 3, "subtasks never re-classify; they inherit the main task");

  const forced = await store.create({ title: "修复登录回调", cwd: "/Users/alice/projects/shop", dedupe: false });
  assert.notEqual(forced.id, first.id);

  await store.update(first.id, { status: "done" });
  const reopened = await store.create({ title: "修复登录回调", cwd: "/Users/alice/projects/shop/src" });
  assert.notEqual(reopened.id, first.id, "closed tasks are never revived by a merge");

  // Manual pin survives and can be handed back to the rules.
  const pinned = await store.update(reopened.id, { topicId: "picture-book" });
  assert.equal(pinned.topicLocked, true);
  const unpinned = await store.update(reopened.id, { topicId: "" });
  assert.equal(unpinned.topicLocked, undefined);
  const lockedOnCreate = await store.create({ title: "绘本封面", topicId: "picture-book", topicLocked: true, cwd: "/Users/alice/projects/shop" });
  assert.equal(lockedOnCreate.topicId, "picture-book");
  assert.equal(lockedOnCreate.topicLocked, true);
  assert.equal(resolverCalls.length, 5, "an explicitly locked topic skips the resolver");

  // A failing resolver never blocks task creation.
  store.setTopicResolver(() => { throw new Error("boom"); });
  const fallback = await store.create({ title: "离线任务", topicId: "shop" });
  assert.equal(fallback.topicId, "shop");
});

test("task tree UI groups factory → project → main → sub with stable ordering", () => {
  const raw = [
    { id: "tk_m", parentId: "", title: "随手记", status: "open", threadIds: [], updatedAt: "2026-11-29T05:00:00Z" },
    { id: "tk_b", parentId: "", title: "绘本封面", status: "open", topicId: "picture-book", threadIds: [], updatedAt: "2026-11-29T04:00:00Z" },
    { id: "tk_a", parentId: "", title: "商城登录 <b>", status: "open", cwd: "/Users/alice/projects/shop", threadIds: [], updatedAt: "2026-11-29T01:00:00Z" },
    { id: "tk_a1", parentId: "tk_a", title: "补单测", status: "done", threadIds: [], updatedAt: "2026-11-29T02:00:00Z" },
  ];
  const tasks = annotateTaskPlacements(raw, { domains: DOMAINS });
  const groups = groupTaskRootsByPlacement(buildClientTaskTree(tasks));
  assert.deepEqual(groups.map((g) => g.id), ["indie-lab", "drama-studio", "__misc"]);
  assert.deepEqual(groups[0].projects.map((p) => [p.name, p.open, p.total]), [["示例商城", 1, 2]]);

  const html = renderTaskTreeModalHtml({
    tasks,
    selectedTaskId: "tk_a1",
    statusFilter: "all",
    projects: projectOptionsFromDomains(DOMAINS),
  });
  const order = ["软件产品研发室", "示例商城", "商城登录 &lt;b&gt;", "补单测", "内容与创作工坊", "绘本工坊", "零散事务"]
    .map((needle) => html.indexOf(needle));
  assert.ok(order.every((idx, i) => idx >= 0 && (i === 0 || idx > order[i - 1])), `unexpected order ${order}`);
  assert.doesNotMatch(html, /<b>/);
  assert.match(html, /data-task-toggle-collapse="f:indie-lab"/);
  assert.match(html, /data-task-toggle-collapse="p:topic:shop"/);
  assert.match(html, /软件产品研发室 › 示例商城 › 商城登录 &lt;b&gt; › 补单测/);
  assert.match(html, /跟随主任务/, "subtasks show the inherited project instead of a picker");

  const rootHtml = renderTaskTreeModalHtml({ tasks, selectedTaskId: "tk_a", statusFilter: "all", projects: projectOptionsFromDomains(DOMAINS) });
  assert.match(rootHtml, /data-task-set-topic="tk_a"/);
  assert.match(rootHtml, /<optgroup label="内容与创作工坊">/);
  assert.match(rootHtml, /按工作目录匹配/);

  const collapsed = renderTaskTreeModalHtml({ tasks, statusFilter: "all", collapsedIds: new Set(["f:indie-lab", "p:topic:picture-book"]) });
  assert.doesNotMatch(collapsed, /data-task-select="tk_a"/);
  assert.doesNotMatch(collapsed, /data-task-select="tk_b"/);
  assert.match(collapsed, /data-task-select="tk_m"/);

  const strip = renderTaskStripHtml({ task: tasks.find((t) => t.id === "tk_a") });
  assert.match(strip, /示例商城 › 商城登录/);
});

test("matchTopicByAlias resolves names, folder basenames, and ignores reserved/ambiguous tags", () => {
  const richTopics = [
    {
      id: "shop",
      name: "示例商城",
      names: { en: "Demo Shop" },
      primaryCwd: "/Users/alice/projects/shared-root",
      cwdPrefixes: ["/Users/alice/projects/shared-root", "/Users/alice/projects/shop-web"],
      keywords: ["订单结算", "seo"],
    },
    {
      id: "studio",
      name: "绘本工坊",
      primaryCwd: "/Users/alice/projects/shared-root",
      cwdPrefixes: ["/Users/alice/projects/book-assets"],
      keywords: ["分镜绘制"],
    },
    {
      id: "plugin-suite",
      name: "Toolx 插件集",
      primaryCwd: "/Users/alice/projects/toolx-suite",
      cwdPrefixes: ["/Users/alice/projects/toolx-suite"],
      keywords: ["插件打包"],
    },
  ];

  assert.equal(matchTopicByAlias("示例商城", richTopics)?.id, "shop");
  assert.equal(matchTopicByAlias("Demo Shop", richTopics)?.id, "shop");
  assert.equal(matchTopicByAlias("shop-web", richTopics)?.id, "shop");
  assert.equal(matchTopicByAlias("shared-root", richTopics)?.id, "shop", "cwdPrefixes tier wins over primaryCwd-only overlap");
  assert.equal(matchTopicByAlias("分镜绘制", richTopics)?.id, "studio");
  assert.equal(matchTopicByAlias("me", richTopics), null);
  assert.equal(matchTopicByAlias("area:ops", richTopics), null);
  assert.equal(matchTopicByAlias("unknown-tag", richTopics), null);
});

test("matchTopicByKeywords uses word boundaries, unique derived tokens, and cross-project conflict guard", () => {
  const topics = [
    {
      id: "shop",
      name: "示例商城",
      primaryCwd: "/Users/alice/projects/shop",
      cwdPrefixes: ["/Users/alice/projects/shop"],
      keywords: ["seo", "订单结算"],
    },
    {
      id: "media-kit",
      name: "Media Kit",
      primaryCwd: "/Users/alice/projects/media-kit",
      cwdPrefixes: ["/Users/alice/projects/media-kit"],
      keywords: ["video", "字幕导出"],
    },
    {
      id: "toolx-addon",
      name: "Toolx 扩展",
      primaryCwd: "/Users/alice/projects/toolx-addon",
      cwdPrefixes: ["/Users/alice/projects/toolx-addon"],
      keywords: ["插件发布"],
    },
    {
      id: "persona-a",
      name: "Persona A",
      keywords: ["测试甲"],
    },
    {
      id: "persona-b",
      name: "Persona B",
      keywords: ["测试乙"],
    },
    {
      id: "hub-panel",
      name: "Hub Panel",
      primaryCwd: "/Users/alice/projects/hub-panel",
      cwdPrefixes: ["/Users/alice/projects/hub-panel", "/Users/alice/projects/codex-panel"],
      keywords: ["控制面板"],
    },
  ];

  assert.equal(matchTopicByKeywords({ title: "video 字幕处理", goal: "" }, topics)?.id, "media-kit", "seo must not match inside video");
  assert.equal(matchTopicByKeywords({ title: "Toolx 商店打包发布", goal: "" }, topics)?.id, "toolx-addon", "unique derived ASCII token matches");
  assert.equal(matchTopicByKeywords({ title: "Persona 调研", goal: "" }, topics), null, "colliding derived word persona is excluded");
  assert.equal(
    matchTopicByKeywords({ title: "外链发布任务", goal: "按发布计划-codex.md 提交审核" }, topics),
    null,
    "hyphenated cwd basename codex-panel must not split into generic codex keyword",
  );
  assert.equal(
    matchTopicByKeywords({ title: "多线协同总控", goal: "同时推进订单结算、字幕导出与插件发布" }, topics),
    null,
    "cross-project goal stays unassigned instead of guessing",
  );
  assert.equal(
    matchTopicByKeywords({ title: "订单结算异常排查", goal: "顺带检查字幕导出延迟" }, topics)?.id,
    "shop",
    "clear title hit wins over secondary goal mention",
  );
  assert.deepEqual(
    resolveTaskTopic({ title: "订单结算异常", cwd: "/Users/alice/tools/custom-cli" }, topics),
    { topicId: "", source: "" },
    "explicit non-loose unknown cwd keeps workspace bucket instead of keyword override",
  );
});

test("annotateTaskPlacements propagates consistent subtask topic to unplaced root", () => {
  const tasks = [
    { id: "tk_root_ok", parentId: "", title: "导入校验总控", topicId: "", cwd: "", threadIds: [] },
    { id: "tk_sub_ok", parentId: "tk_root_ok", title: "商城接口复验", topicId: "shop", cwd: "", threadIds: [] },
    { id: "tk_root_mix", parentId: "", title: "跨仓协作", topicId: "", cwd: "", threadIds: [] },
    { id: "tk_sub_m1", parentId: "tk_root_mix", title: "商城侧改动", topicId: "shop", cwd: "", threadIds: [] },
    { id: "tk_sub_m2", parentId: "tk_root_mix", title: "绘本侧改动", topicId: "picture-book", cwd: "", threadIds: [] },
  ];
  const placed = new Map(annotateTaskPlacements(tasks, { domains: DOMAINS }).map((t) => [t.id, t]));
  assert.equal(placed.get("tk_root_ok").placement.projectId, "shop");
  assert.equal(placed.get("tk_root_ok").placement.source, "subtask");
  assert.equal(placed.get("tk_sub_ok").placement.projectId, "shop");
  assert.equal(placed.get("tk_root_mix").placement.factoryId, "__misc");
});

test("suggestProjectsFromTasks clusters cwd, custom tags, and recurring phrases with subsumption & dismiss", () => {
  const raw = [
    // 3 workspace tasks on same directory
    { id: "tk_w1", parentId: "", status: "done", title: "初始化脚本", cwd: "/Users/alice/tools/acme-cli", threadIds: [], updatedAt: "2026-11-28T01:00:00Z" },
    { id: "tk_w2", parentId: "", status: "open", title: "补单测", cwd: "/Users/alice/tools/acme-cli", threadIds: [], updatedAt: "2026-11-29T01:00:00Z" },
    { id: "tk_w3", parentId: "", status: "done", title: "发布打包", cwd: "/Users/alice/tools/acme-cli", threadIds: [], updatedAt: "2026-11-30T01:00:00Z" },
    // 3 misc tasks sharing custom tag
    { id: "tk_t1", parentId: "", status: "done", title: "第一轮草图", topicId: "AlphaSeries", cwd: "", threadIds: [], updatedAt: "2026-11-28T02:00:00Z" },
    { id: "tk_t2", parentId: "", status: "open", title: "第二轮台词", topicId: "alphaseries", cwd: "", threadIds: [], updatedAt: "2026-11-29T02:00:00Z" },
    { id: "tk_t3", parentId: "", status: "done", title: "分镜定稿", topicId: "AlphaSeries", cwd: "", threadIds: [], updatedAt: "2026-11-30T02:00:00Z" },
    // 3 misc tasks sharing recurring multi-word English phrase with trailing dates
    { id: "tk_p1", parentId: "", status: "done", title: "North Star 11-27 巡检", cwd: "", threadIds: [], updatedAt: "2026-11-27T03:00:00Z" },
    { id: "tk_p2", parentId: "", status: "done", title: "North Star 下午巡检", cwd: "", threadIds: [], updatedAt: "2026-11-28T03:00:00Z" },
    { id: "tk_p3", parentId: "", status: "open", title: "调整 North Star 每日目标", cwd: "", threadIds: [], updatedAt: "2026-11-29T03:00:00Z" },
    // 3 misc tasks containing stopword 英文版 must not slice into 文版
    { id: "tk_s1", parentId: "", status: "done", title: "甲乙｜英文版制作", cwd: "", threadIds: [] },
    { id: "tk_s2", parentId: "", status: "done", title: "丙丁｜英文版更新", cwd: "", threadIds: [] },
    { id: "tk_s3", parentId: "", status: "done", title: "戊己｜英文版验收", cwd: "", threadIds: [] },
    // Dropped tasks never count
    { id: "tk_d1", parentId: "", status: "dropped", title: "BetaFlow 测试一", cwd: "", threadIds: [] },
    { id: "tk_d2", parentId: "", status: "dropped", title: "BetaFlow 测试二", cwd: "", threadIds: [] },
    { id: "tk_d3", parentId: "", status: "dropped", title: "BetaFlow 测试三", cwd: "", threadIds: [] },
  ];
  const placed = annotateTaskPlacements(raw, { domains: DOMAINS });
  const suggestions = suggestProjectsFromTasks(placed, { domains: DOMAINS, minCount: 3 });
  assert.equal(suggestions.length, 3);
  assert.deepEqual(suggestions.map((s) => s.kind), ["cwd", "tag", "phrase"]);
  assert.equal(suggestions[0].name, "acme-cli");
  assert.equal(suggestions[0].openCount, 1);
  assert.equal(suggestions[0].totalCount, 3);
  assert.equal(suggestions[1].name, "AlphaSeries");
  assert.equal(suggestions[2].name, "North Star");

  const filtered = suggestProjectsFromTasks(placed, {
    domains: DOMAINS,
    minCount: 3,
    dismissedKeys: [suggestions[1].key],
  });
  assert.deepEqual(filtered.map((s) => s.kind), ["cwd", "phrase"]);
});

test("TaskStore preserves custom topicId when resolver returns empty and passes title/goal to resolver", async (t) => {
  const dataDir = await mkdtemp(join(os.tmpdir(), "ac-task-custom-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new TaskStore({
    dataDir,
    resolveTopic: (input) => resolveTaskTopic(input, [{ id: "shop", name: "示例商城", keywords: ["订单结算"] }]),
  });
  const custom = await store.create({ title: "随手测试", topicId: "my-new-direction" });
  assert.equal(custom.topicId, "my-new-direction");
  const byTitle = await store.create({ title: "订单结算故障处理" });
  assert.equal(byTitle.topicId, "shop");
});
