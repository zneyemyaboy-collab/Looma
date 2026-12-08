import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  ARCHIVE_DIR,
  COMPACT_LOG_FILE,
  CONFLICTS_FILE,
  HISTORY_DIR,
  MAX_SNAPSHOTS,
  MemoryVault,
  SNAPSHOTS_DIR,
  TRANSITIONS_FILE,
  classifyScratchFile,
  getSection,
  parseNote,
  parseTable,
  parseTtlToExpires,
  renderNote,
  resolveVaultPath,
  scanAntigravityScratch,
  writeMemoryConfig,
} from "../src/memory-vault.mjs";

const execFileAsync = promisify(execFile);

async function tempVault(t, nowRef = { value: new Date("2026-11-20T10:00:00") }) {
  const root = await mkdtemp(join(os.tmpdir(), "ac-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, vault: new MemoryVault(root, { now: () => nowRef.value }), nowRef };
}

const REGISTRY = {
  domains: [{ id: "indie-lab", name: "软件产品研发室" }],
  topics: [{
    id: "demo-translator",
    domainId: "indie-lab",
    name: "图片翻译",
    description: "示例品牌 DemoBrand 浏览器插件",
    primaryCwd: "/work/manga-bubble-translator",
    cwdPrefixes: ["/work/manga-bubble-translator"],
    keywords: ["图片翻译", "会员订阅"],
  }],
};

test("frontmatter round-trips lists, paths with spaces and colons", () => {
  const raw = renderNote({ kind: "project", cwd: ["/Volumes/Data SSD/dev/a"], name: "a: b", aliases: [] }, "# x\n");
  const { meta, body } = parseNote(raw);
  assert.deepEqual(meta.cwd, ["/Volumes/Data SSD/dev/a"]);
  assert.equal(meta.name, "a: b");
  assert.deepEqual(meta.aliases, []);
  assert.equal(body, "# x\n");
});

test("sync-projects builds cards from the registry and resolves topic by cwd or alias", async (t) => {
  const { vault } = await tempVault(t);
  assert.deepEqual(await vault.syncProjects(REGISTRY), [{ topic: "demo-translator", action: "created" }]);
  assert.equal(await vault.resolveTopic({ cwd: "/work/manga-bubble-translator/src" }), "demo-translator");
  assert.equal(await vault.resolveTopic({ cwd: "/work/other" }), "");
  assert.equal(await vault.resolveTopic({ text: "看看会员订阅的数据" }), "demo-translator");

  await vault.upsertFact("demo-translator", "品牌名", "示例品牌 DemoBrand", { source: "user" });
  const again = await vault.syncProjects(REGISTRY);
  assert.equal(again[0].action, "updated");
  const card = await vault.read("项目/demo-translator/demo-translator.md");
  assert.match(card.body, /示例品牌 DemoBrand/, "registry sync must keep human-edited body");
});

test("facts: refresh, supersede by equal/higher authority, queue conflicts from lower authority", async (t) => {
  const { vault, nowRef } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  assert.equal((await vault.upsertFact("demo-translator", "定价", "9.9 元", { source: "user" })).action, "inserted");

  nowRef.value = new Date("2026-11-25T10:00:00");
  assert.equal((await vault.upsertFact("demo-translator", "定价", "9.9 元", { source: "agent" })).action, "refreshed");
  let facts = parseTable(getSection((await vault.read("项目/demo-translator/demo-translator.md")).body, "事实")).rows;
  assert.deepEqual(facts, [{ 键: "定价", 值: "9.9 元", 确认: "2026-11-25", 来源: "user" }]);

  const conflict = await vault.upsertFact("demo-translator", "定价", "19 元", { source: "agent" });
  assert.equal(conflict.action, "conflict");
  const queue = parseTable(getSection((await vault.read(CONFLICTS_FILE)).body, "队列")).rows;
  assert.equal(queue.length, 1);
  assert.equal(queue[0]["状态"], "待定");
  await vault.upsertFact("demo-translator", "定价", "19 元", { source: "agent" });
  assert.equal(parseTable(getSection((await vault.read(CONFLICTS_FILE)).body, "队列")).rows.length, 1, "same conflict is queued once");

  assert.equal((await vault.upsertFact("demo-translator", "定价", "12 元", { source: "code" })).action, "superseded");
  const card = await vault.read("项目/demo-translator/demo-translator.md");
  facts = parseTable(getSection(card.body, "事实")).rows;
  assert.equal(facts[0]["值"], "12 元");
  assert.doesNotMatch(card.body, /## 历史（已取代）/, "superseded history should be externalized out of main card");
  const histRaw = await readFile(join(vault.root, HISTORY_DIR, "demo-translator.jsonl"), "utf8");
  const histRow = JSON.parse(histRaw.trim().split("\n").pop());
  assert.equal(histRow.kind, "fact_superseded");
  assert.equal(histRow.key, "定价");
  assert.equal(histRow.oldValue, "9.9 元");
  assert.equal(histRow.oldSource, "user");
  assert.equal(histRow.supersededAt, "2026-11-25");
  assert.equal(histRow.newValue, "12 元");
});

test("ledger upserts by primary key and keeps pipes escaped", async (t) => {
  const { vault } = await tempVault(t);
  const first = await vault.upsertLedger("demo-translator", "文章发布", { 平台: "知乎", 链接: "https://z/1", 标题: "A | B", 阅读: "2" }, { keys: ["平台", "链接"] });
  assert.equal(first.action, "inserted");
  const second = await vault.upsertLedger("demo-translator", "文章发布", { 平台: "知乎", 链接: "https://z/1", 阅读: "40" });
  assert.equal(second.action, "updated");
  await vault.upsertLedger("demo-translator", "文章发布", { 平台: "掘金", 链接: "https://j/1", 阅读: "5" });
  const note = await vault.read("项目/demo-translator/台账-文章发布.md");
  const rows = parseTable(getSection(note.body, "记录")).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]["标题"], "A | B");
  assert.equal(rows[0]["阅读"], "40");
  await assert.rejects(() => vault.upsertLedger("x", "无主键", { a: "1" }), /主键/);
});

test("wip card overwrites state, appends log, dedupes artifacts, and shows up in brief", async (t) => {
  const { vault } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await vault.updateWip("demo-translator", "掘金续发", { title: "掘金续发", state: "卡在弹窗", next: "跑续发脚本", artifact: "scratch/a.py — v1", log: "开始", session: "antigravity:default:1" });
  await vault.updateWip("demo-translator", "掘金续发", { state: "已发布", artifact: "scratch/a.py — v2", log: "完成" });
  const card = await vault.read("项目/demo-translator/任务-掘金续发.md");
  assert.equal(getSection(card.body, "当前状态"), "已发布");
  assert.equal(getSection(card.body, "中间产物"), "- scratch/a.py — v2");
  assert.equal(getSection(card.body, "日志").split("\n").length, 2);
  assert.deepEqual(card.meta.sessions, ["antigravity:default:1"]);

  await vault.upsertLedger("demo-translator", "文章发布", { 平台: "掘金", 链接: "u" }, { keys: ["平台", "链接"] });
  await vault.addDecision("demo-translator", "文章统一用「做个小工具」系列标题", { source: "user" });
  const brief = await vault.brief({ scope: "demo-translator" });
  assert.match(brief, /进行中任务「掘金续发」/);
  assert.match(brief, /下一步：跑续发脚本/);
  assert.match(brief, /台账 项目\/demo-translator\/台账-文章发布\.md：1 行/);
  assert.match(brief, /做个小工具/);

  await vault.updateWip("demo-translator", "掘金续发", { status: "done" });
  assert.doesNotMatch(await vault.brief({ scope: "demo-translator" }), /进行中任务/);
});

test("search ranks title/alias hits and supports unsplit Chinese queries", async (t) => {
  const { vault } = await tempVault(t);
  await vault.addNote({ scope: "area:自媒体运营", title: "知乎发文节奏", kind: "lesson", body: "晚上九点后发布阅读更高" });
  await vault.addNote({ title: "随手记", body: "提到知乎一次" });
  const hits = await vault.search("知乎");
  assert.equal(hits[0].rel, "领域/自媒体运营/知乎发文节奏.md");
  assert.equal(hits.length, 2);
  const fuzzy = await vault.search("发布阅读量");
  assert.equal(fuzzy[0].rel, "领域/自媒体运营/知乎发文节奏.md");
  await assert.rejects(() => vault.addNote({ title: "随手记" }), /已存在/);
});

test("lint reports stale facts, broken links, idle wip and sync-conflict copies", async (t) => {
  const { vault, nowRef } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await vault.upsertFact("demo-translator", "端口", "43310");
  await vault.updateWip("demo-translator", "旧任务", { state: "做了一半" });
  await vault.addNote({ title: "链接测试", body: "见 [[不存在的笔记]] 和 [[demo-translator|图片翻译]] 以及 | [[demo-translator\\|表格内]] |" });
  await writeFile(join(vault.root, "收件箱", "a.sync-conflict-20261120.md"), "x");
  nowRef.value = new Date("2027-02-01T10:00:00");
  const report = await vault.lint();
  assert.equal(report.staleFacts.length, 1);
  assert.deepEqual(report.brokenLinks, ["收件箱/链接测试.md → [[不存在的笔记]]"]);
  assert.equal(report.idleWip.length, 1);
  assert.equal(report.syncConflicts.length, 1);
});

test("vault path is opt-in via env or data-dir config and rejects escaping paths", async (t) => {
  const { root, vault } = await tempVault(t);
  assert.equal(await resolveVaultPath({ env: {}, dataDir: root }), "");
  await writeMemoryConfig(root, { vaultPath: "/tmp/vault-x" });
  assert.equal(await resolveVaultPath({ env: {}, dataDir: root }), "/tmp/vault-x");
  assert.equal(await resolveVaultPath({ env: { AC_MEMORY_VAULT: "/tmp/vault-y" }, dataDir: root }), "/tmp/vault-y");
  await assert.rejects(() => vault.read("../etc/passwd"), /越出/);
});

test("scratch inventory classifies files without reading their contents", async (t) => {
  const { root } = await tempVault(t);
  const scratch = join(root, "brain", "abc", "scratch");
  await mkdir(join(scratch, "variants"), { recursive: true });
  for (const name of ["zhihu_publish.py", "zhihu_result.json", "juejin_state.json", "active_session.txt", "shot.png", "variants/zhihu.md"]) {
    await writeFile(join(scratch, name), "{}");
  }
  await mkdir(join(root, "brain", "empty", "scratch"), { recursive: true });
  const sessions = await scanAntigravityScratch(join(root, "brain"));
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].classes, { tool: 1, result: 1, state: 1, secret: 1, snapshot: 1, doc: 1 });
  assert.equal(classifyScratchFile("amo_after_login.json"), "secret");
});

test("hub.startThread appends the project memory brief for sessions opened in a known project cwd", async (t) => {
  const { ProviderHub } = await import("../src/provider-hub.mjs");
  const { root, vault } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await vault.upsertFact("demo-translator", "品牌名", "示例品牌 DemoBrand", { source: "user" });
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeMemoryConfig(dataDir, { vaultPath: root });
  const sent = [];
  const provider = {
    id: "codex",
    async init() {},
    async close() {},
    async listThreads() { return { threads: [] }; },
    async startThread(payload) {
      sent.push(payload);
      return { thread: { id: `codex:default:t${sent.length}`, cwd: payload.cwd }, turn: { id: "turn-1" } };
    },
  };
  const hub = new ProviderHub({ dataDir, providers: [provider], enableQueueDrain: false });
  t.after(() => hub.close?.().catch(() => {}));
  await hub.startThread({ provider: "codex", cwd: "/work/manga-bubble-translator", text: "看看文章数据" });
  await hub.startThread({ provider: "codex", cwd: "/work/other", text: "随便聊聊" });
  await hub.startThread({ provider: "codex", cwd: "/work/manga-bubble-translator", text: "/goal 做完" });
  await hub.startThread({ provider: "codex", cwd: "/work/shared", text: "派发任务", memoryTopic: "demo-translator" });
  assert.match(sent[0].text, /^看看文章数据\n\n---\n\[共享记忆\] 项目「图片翻译」/);
  assert.match(sent[0].text, /事实 1 条/);
  assert.doesNotMatch(sent[0].text, /示例品牌 DemoBrand/, "contents are pulled on demand, not pushed");
  assert.match(sent[0].text, /remodeck-memory 技能检索（remodeck memory brief \/ search/);
  assert.equal(sent[1].text, "随便聊聊");
  assert.equal(sent[2].text, "/goal 做完");
  assert.match(sent[3].text, /项目「图片翻译」/, "explicit dispatch topic wins over cwd matching");
});

test("TTL, guardrail warnings, and forgetFact / forgetDecision work safely", async (t) => {
  const { vault, nowRef, root } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  const stable = await vault.upsertFact("demo-translator", "端口", "43310", { source: "code" });
  assert.equal(stable.warnings, undefined);
  let card = await vault.read("项目/demo-translator/demo-translator.md");
  assert.deepEqual(parseTable(getSection(card.body, "事实")).headers, ["键", "值", "确认", "来源"]);

  const ttlRes = await vault.upsertFact("demo-translator", "商店审核", "v0.1.5 审核中", { source: "code", ttl: "5d" });
  assert.equal(ttlRes.expires, "2026-11-25");
  card = await vault.read("项目/demo-translator/demo-translator.md");
  assert.deepEqual(parseTable(getSection(card.body, "事实")).headers, ["键", "值", "确认", "来源", "有效至"]);

  const longAndDated = await vault.upsertFact("demo-translator", "快照_2026-11-20", "x".repeat(190), { source: "agent" });
  assert.equal(longAndDated.warnings.length, 2);

  nowRef.value = new Date("2026-11-26T10:00:00");
  const brief = await vault.brief({ scope: "demo-translator" });
  assert.doesNotMatch(brief, /v0\.1\.5 审核中/);
  assert.match(brief, /已过期动态事实 1 条/);
  assert.equal((await vault.lint()).expiredFacts.length, 1);

  assert.equal((await vault.forgetFact("demo-translator", "快照_2026-11-20", { reason: "一次性快照" })).action, "forgotten");
  assert.equal((await vault.forgetFact("demo-translator", "不存在")).action, "missing");

  await vault.addDecision("demo-translator", "采用方案A（旧规则）", { source: "user" });
  await vault.addDecision("demo-translator", "采用方案B（新规则）", { source: "user" });
  await assert.rejects(() => vault.forgetDecision("demo-translator", "采用方案"), /匹配到多条/);
  const delDec = await vault.forgetDecision("demo-translator", "采用方案A", { reason: "被方案B取代" });
  assert.equal(delDec.action, "forgotten");
  const hist = await readFile(join(root, HISTORY_DIR, "demo-translator.jsonl"), "utf8");
  assert.match(hist, /fact_forgotten/);
  assert.match(hist, /decision_forgotten/);
});

test("brief allocates per-bucket budgets so decisions, wip, ledgers and conflicts survive bloat", async (t) => {
  const { vault } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await vault.upsertFact("demo-translator", "当前进度", "已完成核心联调", { source: "code" });
  for (let i = 1; i <= 25; i += 1) {
    await vault.upsertFact("demo-translator", `长事实键${i}`, `详细配置项内容第${i}条_${"A".repeat(120)}`, { source: "code" });
  }
  await vault.addDecision("demo-translator", "关键决定：保持轻量协议不引入冗余依赖", { source: "user" });
  await vault.updateWip("demo-translator", "测试任务", { title: "验收新功能", state: "待回归", next: "跑单测" });
  await vault.upsertLedger("demo-translator", "版本记录", { 版本: "v1.0", 状态: "已发" }, { keys: ["版本"] });
  await vault.upsertFact("demo-translator", "长事实键1", "agent覆盖冲突", { source: "agent" });

  const brief = await vault.brief({ scope: "demo-translator", maxChars: 2400 });
  assert.ok(brief.length <= 2400);
  assert.match(brief, /当前进度（2026-11-20）：已完成核心联调/);
  assert.match(brief, /其余常驻事实（\d+ 条/);
  assert.match(brief, /关键决定：保持轻量协议/);
  assert.match(brief, /进行中任务「验收新功能」/);
  assert.match(brief, /台账 项目\/demo-translator\/台账-版本记录\.md/);
  assert.match(brief, /待裁决冲突 1 条/);
  assert.match(brief, /建议压缩：/);
});

test("search hides archive, done tasks/wip and inline history by default and preserves lesson ranking", async (t) => {
  const { vault, nowRef } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await writeFile(
    join(vault.root, "项目/demo-translator/demo-translator.md"),
    renderNote(
      { kind: "project", topic: "demo-translator", name: "图片翻译", updated: "2026-11-20" },
      "# 图片翻译\n\n## 事实\n\n| 键 | 值 | 确认 | 来源 |\n| --- | --- | --- | --- |\n\n## 决策\n\n## 历史（已取代）\n\n| 键 | 旧值 | 旧来源 | 取代于 | 新值 |\n| --- | --- | --- | --- | --- |\n| 旧键 | LegacyMarkerToken | code | 2026-11-10 | 新值 |\n",
    ),
  );
  await mkdir(join(vault.root, ARCHIVE_DIR), { recursive: true });
  await writeFile(
    join(vault.root, ARCHIVE_DIR, "旧笔记.md"),
    renderNote({ kind: "note", updated: "2026-11-20" }, "# 旧笔记\n\nArchiveOnlyToken 内容\n"),
  );
  await vault.projectTask({ id: "tk_done1", title: "已完成任务", status: "done", updatedAt: "2026-11-01T00:00:00Z", goal: "TaskDoneToken" }, [], { scope: "demo-translator" });
  await vault.updateWip("demo-translator", "旧wip", { title: "旧wip", status: "done", state: "WipDoneToken" });

  assert.equal((await vault.search("LegacyMarkerToken")).length, 0);
  assert.equal((await vault.search("ArchiveOnlyToken")).length, 0);
  assert.equal((await vault.search("ArchiveOnlyToken", { includeArchive: true })).length, 1);
  assert.equal((await vault.search("TaskDoneToken")).length, 0);
  assert.equal((await vault.search("WipDoneToken")).length, 0);

  await vault.addNote({ scope: "area:经验", title: "踩坑指南", kind: "lesson", body: "FreshnessKeyword 经验正文" });
  await vault.addNote({ scope: "area:经验", title: "普通记录", kind: "note", body: "FreshnessKeyword 普通正文" });
  nowRef.value = new Date("2027-03-01T10:00:00");
  const ranked = await vault.search("FreshnessKeyword");
  assert.equal(ranked[0].rel, "领域/经验/踩坑指南.md");
  assert.ok(ranked[0].score > ranked[1].score, "lesson should decay less than generic note");
});

test("compactRules enforces anti-rollback, cleans bloat, cold-slices session ledgers, and rolls back cleanly", async (t) => {
  const { vault, nowRef, root } = await tempVault(t, { value: new Date("2026-12-01T10:00:00") });
  await vault.syncProjects(REGISTRY);
  await writeFile(
    join(root, "项目/demo-translator/demo-translator.md"),
    renderNote(
      { kind: "project", topic: "demo-translator", name: "图片翻译", updated: "2026-12-01" },
      [
        "# 图片翻译",
        "",
        "## 事实",
        "",
        "| 键 | 值 | 确认 | 来源 | 有效至 |",
        "| --- | --- | --- | --- | --- |",
        "| 端口 | 43310 | 2026-12-01 | code |  |",
        "| 域名 | old.example.com | 2026-11-19 | code |  |",
        "| 过期项 | 临时内容 | 2026-11-10 | agent | 2026-11-20 |",
        "",
        "## 决策",
        "",
        "## 链接",
        "",
        "- 规则：`/work/demo-translator/AGENTS.md`",
        "",
        "## 历史（已取代）",
        "",
        "| 键 | 旧值 | 旧来源 | 取代于 | 新值 |",
        "| --- | --- | --- | --- | --- |",
        "| 域名 | v0.example.com | agent | 2026-11-19 | old.example.com |",
        "",
      ].join("\n"),
    ),
  );

  await mkdir(join(root, "收件箱"), { recursive: true });
  await writeFile(
    join(root, CONFLICTS_FILE),
    renderNote(
      { kind: "conflicts", updated: "2026-11-30" },
      [
        "# 待裁决",
        "",
        "## 队列",
        "",
        "| 日期 | 归属 | 键 | 现值 | 新值 | 状态 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 2026-11-30 | demo-translator | 端口 | 43300（code） | 43399（user） | 采用新值 |",
        "| 2026-11-20 | demo-translator | 域名 | old.example.com（code） | new.example.com（user） | 采用新值 |",
        "| 2026-11-21 | demo-translator | 其它 | a（code） | b（agent） | 保留现值 |",
        "| 2026-11-29 | demo-translator | 待定项 | x（code） | y（agent） | 待定 |",
        "",
      ].join("\n"),
    ),
  );

  await vault.projectTask({ id: "tk_old", title: "十天前完成", status: "done", updatedAt: "2026-11-20T00:00:00Z" }, [], { scope: "demo-translator" });
  await vault.projectTask({ id: "tk_recent", title: "两天前完成", status: "done", updatedAt: "2026-11-29T00:00:00Z" }, [], { scope: "demo-translator" });
  await vault.projectTask({ id: "tk_open", title: "还在做", status: "open", updatedAt: "2026-11-01T00:00:00Z" }, [], { scope: "demo-translator" });
  await vault.updateWip("demo-translator", "done-wip", { title: "完结草稿", status: "done" });

  for (let i = 1; i <= 65; i += 1) {
    const day = String(((i - 1) % 28) + 1).padStart(2, "0");
    const month = i <= 10 ? "2026-10" : "2026-11";
    await vault.upsertLedger("demo-translator", "会话", { 会话: `s-${i}`, 日期: `${month}-${day}`, 标题: `会话${i}` }, { keys: ["会话"] });
    await vault.upsertLedger("demo-translator", "文章发布", { 平台: "demo", 链接: `https://example.com/${i}`, 日期: `${month}-${day}` }, { keys: ["平台", "链接"] });
  }

  const dryRun = await vault.compactRules({ apply: false });
  assert.equal(dryRun.hasChanges, true);
  assert.equal(dryRun.deletedDoneTasks.length, 1);
  assert.equal(dryRun.conflictsSkippedStale.length, 1);
  assert.ok(existsSync(join(root, "项目/demo-translator/任务-tk_old.md")), "dry-run must not modify disk");

  const applied = await vault.compactRules({ apply: true });
  assert.ok(applied.snapshotId);
  assert.equal(applied.inlineHistoryRemoved, 1);
  assert.equal(applied.expiredFactsRemoved, 1);
  assert.equal(applied.conflictsSkippedStale.length, 1);
  assert.equal(applied.conflictsResolved.length, 2);

  const cardAfter = await vault.read("项目/demo-translator/demo-translator.md");
  const factsAfter = parseTable(getSection(cardAfter.body, "事实")).rows;
  assert.equal(factsAfter.find((r) => r["键"] === "端口")?.["值"], "43310", "stale conflict must NOT rollback newer fact");
  assert.equal(factsAfter.find((r) => r["键"] === "域名")?.["值"], "new.example.com");
  assert.equal(factsAfter.find((r) => r["键"] === "过期项"), undefined);
  assert.doesNotMatch(cardAfter.body, /## 历史（已取代）/);

  const queueAfter = parseTable(getSection((await vault.read(CONFLICTS_FILE)).body, "队列")).rows;
  assert.equal(queueAfter.length, 1);
  assert.equal(queueAfter[0]["状态"], "待定");

  assert.equal(existsSync(join(root, "项目/demo-translator/任务-tk_old.md")), false);
  assert.equal(existsSync(join(root, "项目/demo-translator/任务-tk_recent.md")), true);
  assert.equal(existsSync(join(root, "项目/demo-translator/任务-tk_open.md")), true);
  assert.equal(existsSync(join(root, "项目/demo-translator/任务-done-wip.md")), false);
  assert.equal(existsSync(join(root, ARCHIVE_DIR, "项目/demo-translator/任务-done-wip.md")), true);

  const hotSessions = parseTable(getSection((await vault.read("项目/demo-translator/台账-会话.md")).body, "记录")).rows;
  assert.equal(hotSessions.length, 60);
  const archSessions = parseTable(getSection((await vault.read(`${ARCHIVE_DIR}/项目/demo-translator/台账-会话-2026-10.md`)).body, "记录")).rows;
  assert.equal(archSessions.length, 5);
  const pubLedger = parseTable(getSection((await vault.read("项目/demo-translator/台账-文章发布.md")).body, "记录")).rows;
  assert.equal(pubLedger.length, 65, "business dedup ledger must not be sliced without opt-in");

  // Rollback restores everything including deleting newly created archive files
  const rolled = await vault.rollbackSnapshot(applied.snapshotId);
  assert.equal(rolled.ok, true);
  assert.equal(existsSync(join(root, "项目/demo-translator/任务-tk_old.md")), true);
  assert.equal(existsSync(join(root, ARCHIVE_DIR, "项目/demo-translator/任务-done-wip.md")), false);
  assert.equal(existsSync(join(root, ARCHIVE_DIR, "项目/demo-translator/台账-会话-2026-10.md")), false);
  assert.equal(parseTable(getSection((await vault.read("项目/demo-translator/台账-会话.md")).body, "记录")).rows.length, 65);
  const cardRestored = await vault.read("项目/demo-translator/demo-translator.md");
  assert.match(cardRestored.body, /## 历史（已取代）/);
  assert.ok(existsSync(join(root, COMPACT_LOG_FILE)));
});

test("semantic compact prompt & applySemanticCompactPlan enforce safety guards and support rollback", async (t) => {
  const { vault, root } = await tempVault(t, { value: new Date("2026-12-01T10:00:00") });
  await vault.syncProjects(REGISTRY);
  for (const [k, v] of [["线上域名", "https://app.example.com"], ["进度_2026-11-20", "刚上线"], ["进度_2026-11-25", "修复弹窗"], ["构建脚本", "npm run build"], ["踩坑记录", "切勿重复初始化"]]) {
    await vault.upsertFact("demo-translator", k, v, { source: "code" });
  }
  await vault.addDecision("demo-translator", "定价 9.9 元（旧方案）", { source: "user" });
  await vault.addDecision("demo-translator", "定价改为 19 元", { source: "user" });

  const promptInfo = await vault.buildSemanticCompactPrompt("demo-translator");
  assert.equal(promptInfo.needed, true, "date-suffixed key triggers needed");
  assert.match(promptInfo.prompt, /keepFacts/);

  await assert.rejects(() => vault.applySemanticCompactPlan("demo-translator", { keepFacts: [] }, { apply: true }), /安全拦截/);

  const plan = {
    summary: "合并进度并升格踩坑经验",
    keepFacts: [
      { key: "线上域名", value: "https://app.example.com", source: "code" },
      { key: "当前进度", value: "已完成弹窗修复", source: "code", expires: "2026-12-15" },
      { key: "构建脚本", value: "npm run build", source: "code" },
    ],
    dropFacts: [
      { key: "进度_2026-11-20", reason: "已合并到当前进度" },
      { key: "踩坑记录", reason: "已升格为 lesson" },
    ],
    keepDecisions: [
      { date: "2026-12-01", text: "定价改为 19 元", source: "user" },
    ],
    dropDecisions: [
      { text: "定价 9.9 元", reason: "被新定价覆盖" },
    ],
    promotedLessons: [
      { title: "初始化防重坑点", whenToRead: "排查热路径初始化报错时读取", body: "切勿在热路径重复初始化。" },
    ],
  };

  const dry = await vault.applySemanticCompactPlan("demo-translator", plan, { apply: false });
  assert.equal(dry.applied, false);
  assert.equal(dry.factsBefore, 5);
  assert.equal(dry.factsAfter, 3);
  assert.equal(existsSync(join(root, "项目/demo-translator/初始化防重坑点.md")), false);

  const res = await vault.applySemanticCompactPlan("demo-translator", plan, { apply: true });
  assert.equal(res.applied, true);
  assert.ok(res.snapshotId);
  assert.equal(existsSync(join(root, "项目/demo-translator/初始化防重坑点.md")), true);
  const promotedNote = await vault.read("项目/demo-translator/初始化防重坑点.md");
  assert.equal(promotedNote.meta.when_to_read, "排查热路径初始化报错时读取");

  const compactedCard = await vault.read("项目/demo-translator/demo-translator.md");
  assert.match(getSection(compactedCard.body, "链接"), /AGENTS\.md/, "links section must be preserved");
  assert.equal(parseTable(getSection(compactedCard.body, "事实")).rows.length, 3);

  await vault.rollbackSnapshot(res.snapshotId);
  assert.equal(existsSync(join(root, "项目/demo-translator/初始化防重坑点.md")), false);
  assert.equal(parseTable(getSection((await vault.read("项目/demo-translator/demo-translator.md")).body, "事实")).rows.length, 5);
});

test("when_to_read blurb boosts search ranking, surfaces in brief, and updates via setNoteWhenToRead", async (t) => {
  const { vault } = await tempVault(t);
  await vault.syncProjects(REGISTRY);
  await vault.addNote({
    scope: "demo-translator",
    title: "发版前核对清单",
    kind: "lesson",
    whenToRead: "准备打包上传扩展商店或排查审核驳回前先看",
    body: "普通操作步骤说明。",
  });
  await vault.addNote({
    scope: "demo-translator",
    title: "普通笔记",
    kind: "note",
    body: "昨天顺口提了一次审核流程。",
  });

  const hits = await vault.search("审核");
  assert.equal(hits[0].rel, "项目/demo-translator/发版前核对清单.md");
  assert.equal(hits[0].whenToRead, "准备打包上传扩展商店或排查审核驳回前先看");

  // Search matching ONLY when_to_read still returns a hit with blurb as snippet
  const blurbOnly = await vault.search("打包上传扩展商店");
  assert.equal(blurbOnly.length, 1);
  assert.match(blurbOnly[0].snippet, /打包上传扩展商店/);

  const brief = await vault.brief({ scope: "demo-translator" });
  assert.match(brief, /经验书腰（按需 get）：/);
  assert.match(brief, /发版前核对清单\.md：准备打包上传扩展商店或排查审核驳回前先看/);

  await vault.setNoteWhenToRead("项目/demo-translator/普通笔记.md", "需要回忆临时备忘时读取");
  assert.equal((await vault.read("项目/demo-translator/普通笔记.md")).meta.when_to_read, "需要回忆临时备忘时读取");
  await vault.setNoteWhenToRead("项目/demo-translator/普通笔记.md", "");
  assert.equal((await vault.read("项目/demo-translator/普通笔记.md")).meta.when_to_read, undefined);
});

test("co-read transitions record within 30m window, decay over 30d half-life, prune dead edges, and wire CLI get/--raw", async (t) => {
  const { vault, nowRef, root } = await tempVault(t, { value: new Date("2026-12-01T10:00:00Z") });
  await vault.syncProjects(REGISTRY);
  await vault.addNote({
    scope: "demo-translator",
    title: "发版检查点",
    kind: "lesson",
    whenToRead: "每次提交扩展版本前阅读",
    body: "步骤A内容",
  });
  await vault.addNote({
    scope: "demo-translator",
    title: "商店签名规范",
    kind: "reference",
    whenToRead: "准备构建签名包时查看",
    body: "步骤B内容",
  });
  await vault.addNote({
    scope: "demo-translator",
    title: "临时故障",
    kind: "note",
    body: "步骤C内容",
  });

  const relA = "项目/demo-translator/发版检查点.md";
  const relB = "项目/demo-translator/商店签名规范.md";
  const relC = "项目/demo-translator/临时故障.md";

  // Internal scans must NOT create or pollute transitions.json
  await vault.search("步骤");
  await vault.brief({ scope: "demo-translator" });
  await vault.lint();
  assert.equal(existsSync(join(root, TRANSITIONS_FILE)), false);

  // Co-read A -> B within 10 minutes
  await vault.readWithRecommendations(relA);
  nowRef.value = new Date("2026-12-01T10:10:00Z");
  await vault.readWithRecommendations(relB);

  // Co-read A -> C after 45 minutes (> 30m window) must NOT associate A -> C
  nowRef.value = new Date("2026-12-01T10:55:00Z");
  await vault.readWithRecommendations(relA);
  nowRef.value = new Date("2026-12-01T11:40:00Z");
  await vault.readWithRecommendations(relC);

  const recA = await vault.readWithRecommendations(relA, { recordTransition: false });
  assert.equal(recA.recommendations.length, 1);
  assert.equal(recA.recommendations[0].rel, relB);
  assert.equal(recA.recommendations[0].whenToRead, "准备构建签名包时查看");
  assert.equal(recA.recommendations[0].score, 1);

  // 31 days later (> 30d half-life), weight=1 decays below 0.5 threshold
  nowRef.value = new Date("2027-01-02T10:00:00Z");
  assert.deepEqual(await vault.getRecommendations(relA), []);

  // Refresh A -> B once more so edge has fresh weight, then delete B and verify compactRules prunes dead edge
  await vault.readWithRecommendations(relA);
  nowRef.value = new Date("2027-01-02T10:05:00Z");
  await vault.readWithRecommendations(relB);
  await rm(join(root, relB));
  assert.deepEqual(await vault.getRecommendations(relA), []);
  const compactRes = await vault.compactRules({ apply: true });
  assert.ok(compactRes.prunedTransitions >= 1);

  // CLI end-to-end: note --when-to-read, when-to-read, search, get (with recommendations), get --raw
  const cliPath = fileURLToPath(new URL("../scripts/ac-memory.mjs", import.meta.url));
  await execFileAsync(process.execPath, [
    cliPath, "note", "CLI关联目标", "--vault", root, "--topic", "demo-translator",
    "--kind", "lesson", "--when-to-read", "CLI联调时核对", "--body", "目标正文",
  ]);
  const relCli = "项目/demo-translator/CLI关联目标.md";
  await execFileAsync(process.execPath, [cliPath, "when-to-read", relA, "更新后的书腰", "--vault", root]);
  const { stdout: searchOut } = await execFileAsync(process.execPath, [cliPath, "search", "更新后的书腰", "--vault", root]);
  assert.match(searchOut, /何时读：更新后的书腰/);

  await execFileAsync(process.execPath, [cliPath, "get", relA, "--vault", root]);
  await execFileAsync(process.execPath, [cliPath, "get", relCli, "--vault", root]);
  const { stdout: getRecOut } = await execFileAsync(process.execPath, [cliPath, "get", relA, "--vault", root]);
  assert.match(getRecOut, /\[你可能还需要\]/);
  assert.match(getRecOut, /CLI关联目标\.md（何时读：CLI联调时核对｜权重/);

  const { stdout: rawOut } = await execFileAsync(process.execPath, [cliPath, "get", relA, "--raw", "--vault", root]);
  assert.doesNotMatch(rawOut, /\[你可能还需要\]/);
});

test("regression guards: security traversal, frontmatter escaping, date validation, scope archive search, brief clamping, and CLI safety", async (t) => {
  const { vault, nowRef, root } = await tempVault(t, { value: new Date("2026-12-01T10:00:00Z") });
  await vault.syncProjects({
    domains: REGISTRY.domains,
    topics: [
      ...REGISTRY.topics,
      { id: "other-proj", domainId: "indie-lab", name: "其它项目", primaryCwd: "/work/other-proj", cwdPrefixes: [] },
    ],
  });

  // 1. Frontmatter round-trip with ` #` and quotes inside when_to_read
  await vault.addNote({
    scope: "demo-translator",
    title: "标签含井号与引号",
    kind: "lesson",
    whenToRead: '排查 PR #123 或 "C#" 构建报错时读取',
    body: "内容",
  });
  const roundTrip = await vault.read("项目/demo-translator/标签含井号与引号.md");
  assert.equal(roundTrip.meta.when_to_read, '排查 PR #123 或 "C#" 构建报错时读取');

  // 2. Date validation & TTL preserve/clear & transient 14d staleness + lint diagnostics
  await assert.rejects(() => vault.upsertFact("demo-translator", "坏日期", "v", { expires: "2026-99-99" }), /无效的过期日期/);
  await assert.rejects(() => vault.upsertFact("demo-translator", "坏日期2", "v", { expires: "2026-02-31" }), /无效的过期日期/);
  assert.throws(() => parseTtlToExpires("2026-02-31"), /无效的有效期格式/);
  assert.equal(parseTtlToExpires("2w", new Date("2026-12-01T10:00:00")), "2026-12-15");

  await vault.upsertFact("demo-translator", "临时审批", "等待中", { source: "code", ttl: "10d" });
  const keepTtl = await vault.upsertFact("demo-translator", "临时审批", "已补充材料", { source: "code" });
  assert.equal(keepTtl.expires, "2026-12-11");
  const clearTtl = await vault.upsertFact("demo-translator", "临时审批", "已通过长期有效", { source: "code", expires: "" });
  assert.equal(clearTtl.expires, undefined);

  await vault.upsertFact("demo-translator", "当前进度", "停留中", { source: "code" });
  await vault.upsertFact("demo-translator", "已删键", "即将被遗忘", { source: "code" });
  await vault.forgetFact("demo-translator", "已删键", { reason: "不再需要" });

  // 3. Path normalization & scope escape guards
  assert.throws(() => vault.scopeDir(".."), (err) => err?.status === 400);
  assert.throws(() => vault.scopeDir("///"), (err) => err?.status === 400);
  assert.deepEqual(await vault.recordReadTransition("./.ac/transitions.json"), { recorded: false });

  // 4. Scoped archive search (WIP & sliced ledger)
  await vault.updateWip("demo-translator", "已归档旧任务", { title: "已归档旧任务", status: "done", state: "ScopedArchiveWipToken" });
  await vault.updateWip("other-proj", "别家旧任务", { title: "别家旧任务", status: "done", state: "ScopedArchiveWipToken" });
  await writeFile(
    join(root, "项目/demo-translator/台账-自定义.md"),
    renderNote(
      { kind: "ledger", scope: "demo-translator", name: "自定义", key: ["主键"], max_rows: 1, updated: "2026-12-01" },
      "# 台账：自定义\n\n## 记录\n\n| 主键 | 日期 | 值 |\n| --- | --- | --- |\n| r1 | 2026-10-05 | ScopedLedgerArchiveToken |\n| r2 | 2026-12-01 | 最新热行 |\n",
    ),
  );
  await mkdir(join(root, ARCHIVE_DIR, "项目/demo-translator"), { recursive: true });
  await writeFile(
    join(root, ARCHIVE_DIR, "项目/demo-translator/台账-自定义-2026-10.md"),
    renderNote(
      { kind: "ledger", scope: "demo-translator", name: "自定义-2026-10", key: ["主键"], updated: "2026-11-01" },
      "# 台账-自定义（归档 2026-10）\n\n## 记录\n\n| 主键 | 日期 | 值 |\n| --- | --- | --- |\n| r0 | 2026-10-01 | 先前历史行 |\n",
    ),
  );

  // Conflict whitelist + anti-resurrection + empty cell + lint check
  await mkdir(join(root, "收件箱"), { recursive: true });
  await writeFile(
    join(root, CONFLICTS_FILE),
    renderNote(
      { kind: "conflicts", updated: "2026-12-01" },
      [
        "# 待裁决",
        "",
        "## 队列",
        "",
        "| 日期 | 归属 | 键 | 现值 | 新值 | 状态 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 2026-11-28 | demo-translator | 已删键 | 即将被遗忘（code） | 试图复活（agent） | 采用新值 |",
        "| 2026-11-29 | demo-translator |  | 空键（code） | 值（agent） | 采用新值 |",
        "| 2026-11-30 | demo-translator | 笔误行 | a（code） | b（agent） | 采纳新值 |",
        "",
      ].join("\n"),
    ),
  );

  nowRef.value = new Date("2026-12-20T10:00:00Z");
  const briefTransient = await vault.brief({ scope: "demo-translator", maxChars: 15 });
  assert.ok(briefTransient.length <= 15);
  const fullBrief = await vault.brief({ scope: "demo-translator" });
  assert.match(fullBrief, /⚠待刷新/);

  const lintReport = await vault.lint();
  assert.ok(lintReport.expiredFacts.some((x) => x.includes("当前进度")));
  assert.ok(lintReport.doneWip.length >= 2);
  assert.equal(lintReport.actionableConflicts, 2);

  // Scoped compactRules via --topic=... CLI flag (leaves other-proj untouched)
  const cliPath = fileURLToPath(new URL("../scripts/ac-memory.mjs", import.meta.url));
  const { stdout: cliCompactOut } = await execFileAsync(process.execPath, [
    cliPath, "compact", "--topic=demo-translator", "--apply", "--vault", root,
  ]);
  const cliCompactRes = JSON.parse(cliCompactOut);
  assert.equal(cliCompactRes.conflictsSkippedStale.length, 2);
  assert.equal(existsSync(join(root, "项目/other-proj/任务-别家旧任务.md")), true, "--topic= must scope strictly");

  // Deleted fact wasn't resurrected; typo row stayed in queue; opt-in ledger merged into existing archive file
  const cardNow = await vault.read("项目/demo-translator/demo-translator.md");
  assert.equal(parseTable(getSection(cardNow.body, "事实")).rows.find((r) => r["键"] === "已删键"), undefined);
  const remainQueue = parseTable(getSection((await vault.read(CONFLICTS_FILE)).body, "队列")).rows;
  assert.equal(remainQueue.length, 1);
  assert.equal(remainQueue[0]["状态"], "采纳新值");
  const mergedArch = parseTable(getSection((await vault.read(`${ARCHIVE_DIR}/项目/demo-translator/台账-自定义-2026-10.md`)).body, "记录")).rows;
  assert.equal(mergedArch.length, 2, "must merge into existing monthly archive without overwriting prior rows");

  assert.equal((await vault.search("ScopedArchiveWipToken", { scope: "demo-translator" })).length, 0);
  const scopedArchHits = await vault.search("ScopedArchiveWipToken", { scope: "demo-translator", includeArchive: true });
  assert.equal(scopedArchHits.length, 1);
  assert.equal(scopedArchHits[0].rel, `${ARCHIVE_DIR}/项目/demo-translator/任务-已归档旧任务.md`);

  // 5. Semantic compact baseHash TOCTOU, keepDecisions >= 4 guard, invalid LLM ttl, duplicate promotedLessons, cross-instance serialization
  for (let i = 1; i <= 4; i += 1) {
    await vault.upsertFact("demo-translator", `键${i}`, `值${i}`, { source: "code" });
    await vault.addDecision("demo-translator", `决策第${i}条：保留`, { source: "user" });
  }
  const pInfo = await vault.buildSemanticCompactPrompt("demo-translator");
  assert.ok(pInfo.baseHash);
  await vault.upsertFact("demo-translator", "并发新增键", "新写入不应丢失", { source: "user" });
  await assert.rejects(
    () => vault.applySemanticCompactPlan("demo-translator", {
      baseHash: pInfo.baseHash,
      keepFacts: [{ key: "键1", value: "值1" }],
    }, { apply: true }),
    (err) => err?.status === 409 && err?.code === "SEMANTIC_COMPACT_CONFLICT",
  );

  const freshPrompt = await vault.buildSemanticCompactPrompt("demo-translator");
  await assert.rejects(
    () => vault.applySemanticCompactPlan("demo-translator", {
      keepFacts: [{ key: "键1", value: "值1", ttl: "2 weeks" }],
      keepDecisions: [],
    }, { apply: true, expectedHash: freshPrompt.baseHash }),
    /禁止清空 keepDecisions/,
  );

  const semRes = await vault.applySemanticCompactPlan("demo-translator", {
    keepFacts: [{ key: "键1", value: "值1", ttl: "2 weeks" }],
    keepDecisions: [{ date: "2026-12-20", text: "决策第1条：保留", source: "user" }],
    promotedLessons: [
      { title: "重复经验标题", whenToRead: "读一次", body: "第一条内容" },
      { title: "重复经验标题", whenToRead: "读两次", body: "重复标题应跳过" },
      { title: "台账-防误分类", whenToRead: "避免当成台账", body: "加经验前缀" },
    ],
  }, { apply: true, expectedHash: freshPrompt.baseHash });
  assert.equal(semRes.applied, true);
  assert.equal(existsSync(join(root, "项目/demo-translator/经验-台账-防误分类.md")), true);
  assert.match((await vault.read("项目/demo-translator/重复经验标题.md")).body, /第一条内容/);

  // Cross-instance concurrent mutations preserve every write
  const v1 = new MemoryVault(root, { now: () => nowRef.value });
  const v2 = new MemoryVault(root, { now: () => nowRef.value });
  await Promise.all([
    v1.upsertFact("other-proj", "并发键A", "值A", { source: "code" }),
    v2.upsertFact("other-proj", "并发键B", "值B", { source: "code" }),
    v1.addDecision("other-proj", "并发决策A", { source: "user" }),
    v2.addDecision("other-proj", "并发决策B", { source: "user" }),
    v1.upsertLedger("other-proj", "并发台账", { id: "1", v: "a" }, { keys: ["id"] }),
    v2.upsertLedger("other-proj", "并发台账", { id: "2", v: "b" }, { keys: ["id"] }),
  ]);
  const otherCard = await vault.read("项目/other-proj/other-proj.md");
  const otherFacts = parseTable(getSection(otherCard.body, "事实")).rows;
  assert.ok(otherFacts.some((r) => r["键"] === "并发键A") && otherFacts.some((r) => r["键"] === "并发键B"));
  assert.match(getSection(otherCard.body, "决策"), /并发决策A/);
  assert.match(getSection(otherCard.body, "决策"), /并发决策B/);
  assert.equal(parseTable(getSection((await vault.read("项目/other-proj/台账-并发台账.md")).body, "记录")).rows.length, 2);

  // 6. Rollback traversal/404 guards & MAX_SNAPSHOTS pruning
  await assert.rejects(() => vault.rollbackSnapshot("../evil"), (err) => err?.status === 400);
  await assert.rejects(() => vault.rollbackSnapshot(".."), (err) => err?.status === 400);
  await assert.rejects(() => vault.rollbackSnapshot("20990101-000000-0000"), (err) => err?.status === 404);
  for (let s = 0; s < MAX_SNAPSHOTS + 3; s += 1) {
    nowRef.value = new Date(Date.UTC(2026, 11, 21, 0, s, 0));
    await vault.createSnapshot(["项目/other-proj/other-proj.md"], { label: `s-${s}` });
  }
  assert.equal((await vault.listSnapshots()).length, MAX_SNAPSHOTS);

  // 7. Transition-only compactRules sets hasChanges=true, snapshots transitions.json, and rolls back cleanly
  await vault.recordReadTransition("项目/demo-translator/标签含井号与引号.md");
  nowRef.value = new Date(Date.UTC(2026, 11, 21, 0, 35, 0));
  await vault.recordReadTransition("项目/demo-translator/重复经验标题.md");
  await rm(join(root, "项目/demo-translator/重复经验标题.md"));
  const transDry = await vault.compactRules({ apply: false });
  assert.equal(transDry.hasChanges, true);
  assert.ok(transDry.prunedTransitions >= 1);
  const transBefore = await readFile(join(root, TRANSITIONS_FILE), "utf8");
  const transApply = await vault.compactRules({ apply: true });
  assert.ok(transApply.snapshotId);
  assert.notEqual(await readFile(join(root, TRANSITIONS_FILE), "utf8"), transBefore);
  await vault.rollbackSnapshot(transApply.snapshotId);
  assert.equal(await readFile(join(root, TRANSITIONS_FILE), "utf8"), transBefore);

  // 8. CLI end-to-end subcommands, --flag=value, validation & raw `get` not mutating transitions.json
  await assert.rejects(() => execFileAsync(process.execPath, [cliPath, "forget", "other-proj", "--fact", "--vault", root]));
  await assert.rejects(() => execFileAsync(process.execPath, [cliPath, "forget", "other-proj", "--vault", root, "--fact"]));
  await assert.rejects(() => execFileAsync(process.execPath, [cliPath, "compact", "--done-task-days", "abc", "--vault", root]));
  await execFileAsync(process.execPath, [cliPath, "fact", "other-proj", "临时门禁", "打开中", "--ttl=5d", "--vault", root]);
  await execFileAsync(process.execPath, [cliPath, "forget", "other-proj", "--fact", "临时门禁", "--reason", "测试清理", "--vault", root]);
  const { stdout: cliArchSearch } = await execFileAsync(process.execPath, [
    cliPath, "search", "ScopedArchiveWipToken", "--topic=demo-translator", "--all", "--vault", root,
  ]);
  assert.match(cliArchSearch, /任务-已归档旧任务\.md/);

  const { stdout: promptJsonOut } = await execFileAsync(process.execPath, [cliPath, "compact-prompt", "other-proj", "--json", "--vault", root]);
  const parsedPromptJson = JSON.parse(promptJsonOut);
  assert.ok(parsedPromptJson.baseHash);
  await assert.rejects(() => execFileAsync(process.execPath, [
    cliPath, "compact-apply", "other-proj", "--base-hash", "deadbeef00000000", "--body", JSON.stringify({ keepFacts: [{ key: "并发键A", value: "值A" }] }), "--apply", "--vault", root,
  ]));
  const { stdout: snapListOut } = await execFileAsync(process.execPath, [cliPath, "snapshots", "--vault", root]);
  assert.ok(JSON.parse(snapListOut).length >= 1);

  const beforeRaw = await readFile(join(root, TRANSITIONS_FILE), "utf8");
  await execFileAsync(process.execPath, [cliPath, "get", "项目/other-proj/other-proj.md", "--raw", "--vault", root]);
  assert.equal(await readFile(join(root, TRANSITIONS_FILE), "utf8"), beforeRaw, "get --raw must not modify transitions.json");

  // 9. Corrupt SNAPSHOTS_DIR entry does not allow rollback outside files/
  const evilSnap = join(root, SNAPSHOTS_DIR, "evil-snap");
  await mkdir(evilSnap, { recursive: true });
  await writeFile(join(evilSnap, "manifest.json"), JSON.stringify({ id: "evil-snap", files: [{ rel: "../outside", existed: true }] }));
  await assert.rejects(() => vault.rollbackSnapshot("evil-snap"), (err) => err?.status === 400);

  // 10. Symlink escape is blocked across read, write, and rollback
  const outsideDir = await mkdtemp(join(os.tmpdir(), "ac-memory-outside-"));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outsideSecret = join(outsideDir, "secret.md");
  await writeFile(outsideSecret, "# Outside Secret\n", "utf8");
  await symlink(outsideSecret, join(root, "收件箱", "escape-file.md"));
  await symlink(outsideDir, join(root, "收件箱", "escape-dir"));
  await assert.rejects(() => vault.read("收件箱/escape-file.md"), (err) => err?.status === 400);
  await assert.rejects(() => vault.write("收件箱/escape-file.md", { kind: "note" }, "overwrite"), (err) => err?.status === 400);
  await assert.rejects(() => vault.write("收件箱/escape-dir/pwn.md", { kind: "note" }, "overwrite"), (err) => err?.status === 400);
  assert.equal(await readFile(outsideSecret, "utf8"), "# Outside Secret\n");

  // 11. applySemanticCompactPlan preserves inline ## 历史（已取代） into .ac/history/
  await vault.write("项目/other-proj/other-proj.md", { kind: "project", topic: "other-proj", name: "Other" }, [
    "# Other",
    "",
    "## 事实",
    "",
    "| 键 | 值 | 确认 | 来源 |",
    "| --- | --- | --- | --- |",
    "| K1 | V1 | 2026-12-01 | user |",
    "| K2 | V2 | 2026-12-01 | user |",
    "| K3 | V3 | 2026-12-01 | user |",
    "| K4 | V4 | 2026-12-01 | user |",
    "",
    "## 历史（已取代）",
    "",
    "| 键 | 旧值 | 旧来源 | 取代于 | 新值 |",
    "| --- | --- | --- | --- | --- |",
    "| OldKey | OldVal | agent | 2026-11-28 | V1 |",
    "",
    "## 决策",
    "",
  ].join("\n"));
  const phaseBRes = await vault.applySemanticCompactPlan("other-proj", {
    summary: "keep",
    keepFacts: [
      { key: "K1", value: "V1" },
      { key: "K2", value: "V2" },
      { key: "K3", value: "V3" },
      { key: "K4", value: "V4" },
    ],
  }, { apply: true });
  assert.equal(phaseBRes.inlineHistoryRemoved, 1);
  const histRaw = await readFile(join(root, HISTORY_DIR, "other-proj.jsonl"), "utf8");
  assert.match(histRaw, /OldVal/);
});
