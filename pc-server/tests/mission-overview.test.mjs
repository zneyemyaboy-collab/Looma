import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";
import {
  MissionOverviewService,
  canonicalProjectAggregateKey,
  classifyThreadRuleBased,
  extractBilingualNameCandidates,
  humanizeRepoFolderName,
  inferStageTag,
  inferThreadsDominantLang,
  inspectDiscoveryCwd,
  isAutomatedSubagentThread,
  isNonProjectDiscoveryCwd,
  isScratchNoiseCwd,
  normalizeDiscoveryLocale,
  readRepoMetadata,
  resolveLocalizedWorkspaceNames,
} from "../src/mission-overview-service.mjs";
import { renderMissionOverviewHtml, renderTycoonHudHtml } from "../public/mission-overview.js";
import { buildTycoonWorldLayout, computeStudioProgression, resolveStationArchetype, resolveWorkstationActivityState } from "../public/tycoon-3d.js";

async function seedGenericTestDomains(dataDir, topics = null) {
  const domains = [
    { id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 },
    { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
    { id: "global-pub", code: "GLOBAL 03", name: "发布增长部", shortName: "发布部", order: 3 },
    { id: "bounty-guild", code: "GUILD 04", name: "专项运维所", shortName: "专项所", order: 4 },
  ];
  const defaultTopics = topics || [
    {
      id: "translator-app",
      domainId: "indie-lab",
      name: "翻译插件",
      description: "插件商业化收款与支付回调",
      primaryCwd: "/Users/demo/workspace/translator-app",
      cwdPrefixes: ["/Users/demo/workspace/translator-app"],
      keywords: ["翻译插件", "支付回调", "商业化"],
      yieldType: "coin",
      yieldLabel: "直接金币变现",
      ledgerId: "translator-app",
      landmark: "comic",
      pinned: true,
      order: 1,
    },
    {
      id: "control-panel",
      domainId: "indie-lab",
      name: "控制台面板",
      description: "总控台、语音助手与主题优化",
      primaryCwd: "/Users/demo/workspace/control-panel",
      cwdPrefixes: ["/Users/demo/workspace/control-panel"],
      keywords: ["控制台", "control-panel", "语音助手", "日间模式"],
      yieldType: "growth",
      yieldLabel: "效率增长飞轮",
      landmark: "radar",
      pinned: true,
      order: 2,
    },
    {
      id: "landing-site",
      domainId: "indie-lab",
      name: "工具主站",
      description: "产品落地页与 SEO 收录",
      primaryCwd: "/Users/demo/workspace/landing-site",
      cwdPrefixes: ["/Users/demo/workspace/landing-site"],
      keywords: ["landing-site", "工具主站", "seo", "推广"],
      yieldType: "growth",
      yieldLabel: "涨粉引流飞轮",
      landmark: "lighthouse",
      pinned: false,
      order: 3,
    },
    {
      id: "video-channel",
      domainId: "global-pub",
      name: "视频矩阵",
      description: "视频剪辑与频道发布",
      primaryCwd: "/Users/demo/workspace/video-channel",
      cwdPrefixes: ["/Users/demo/workspace/video-channel"],
      keywords: ["video-channel", "视频", "youtube", "申诉"],
      yieldType: "coin",
      yieldLabel: "海外流量创收",
      landmark: "youtube",
      pinned: true,
      order: 1,
    },
    {
      id: "ops-service",
      domainId: "bounty-guild",
      name: "服务端运维",
      description: "线上排查与备用源检查",
      primaryCwd: "/Users/demo/workspace/ops-service",
      cwdPrefixes: ["/Users/demo/workspace/ops-service"],
      keywords: ["ops-service", "运维", "排查", "备用源"],
      yieldType: "bounty",
      yieldLabel: "委托稳底盘",
      landmark: "phone",
      pinned: false,
      order: 1,
    },
    {
      id: "scene-editor",
      domainId: "drama-studio",
      name: "3D 场景工坊",
      description: "家具透视与 3D 渲染",
      primaryCwd: "/Users/demo/workspace/scene-editor",
      cwdPrefixes: ["/Users/demo/workspace/scene-editor"],
      keywords: ["scene-editor", "3d", "透视", "场景"],
      yieldType: "bounty",
      yieldLabel: "专项交付",
      landmark: "cottage",
      pinned: false,
      order: 1,
    },
  ];
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "mission-domains.json"), JSON.stringify({
    version: 3,
    domains,
    topics: defaultTopics,
  }), "utf8");
  return defaultTopics;
}

function createMockHub(threads = [], profiles = null) {
  const metaStore = createThreadMetaStore({
    filePath: join(os.tmpdir(), `ac-mo-meta-${Date.now()}-${Math.random().toString(36).slice(2)}.json`),
  });
  const sentTurns = [];
  const startedThreads = [];
  const archivedIds = [];

  return {
    metaStore,
    sentTurns,
    startedThreads,
    archivedIds,
    async archiveThreads(ids = [], archived = true) {
      if (archived) archivedIds.push(...ids);
      return { ok: true, count: ids.length };
    },
    async listThreads() {
      return { threads };
    },
    listThreadsMeta() {
      return metaStore.listThreads();
    },
    async updateThreadTopic(threadId, topicId, stageTag) {
      return metaStore.setThreadTopic(threadId, topicId, stageTag);
    },
    async listProvidersAndProfiles() {
      if (profiles) return { profiles };
      return {
        profiles: [
          { provider: "codex", id: "default", installed: true, health: { disabled: false } },
          { provider: "claude", id: "default", installed: true, health: { disabled: false } },
        ],
      };
    },
    async sendTurn(payload) {
      sentTurns.push(payload);
      return { ok: true, turn: { id: `turn-${sentTurns.length}` } };
    },
    async startThread(payload) {
      const newThread = {
        id: `${payload.provider}:${payload.profileId}:spawn-${startedThreads.length + 1}`,
        provider: payload.provider,
        profileId: payload.profileId,
        cwd: payload.cwd,
        title: payload.text.slice(0, 24),
        preview: payload.text,
        firstUserText: payload.text,
        updatedAt: Math.floor(Date.now() / 1000),
        live: true,
      };
      startedThreads.push(payload);
      threads.unshift(newThread);
      return { thread: newThread, turn: { id: `turn-new-${startedThreads.length}` } };
    },
  };
}

test("MissionOverviewService reflects cross-workspace threads, reverse-slices multi-project drifted sessions, and groups parallel worker pods", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-test-"));
  try {
    const customTopics = await seedGenericTestDomains(dir);
  const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      {
        id: "antigravity:desktop:t1",
        provider: "antigravity",
        cwd: "/Users/demo/workspace/control-panel",
        title: "翻译插件·支付回调对接",
        preview: "完成赞助回调签名验证",
        updatedAt: nowSec - 120,
      },
      {
        id: "antigravity:desktop:drifted-voice",
        provider: "antigravity",
        cwd: "/Users/demo/workspace/control-panel",
        firstUserText: "优化我们的语音助手并修复打开没反应",
        title: "工具主站的seo 推广相关",
        preview: "更新 landing-site sitemap 与 meta",
        autoTitleIsDrift: true,
        updatedAt: nowSec - 180,
      },
      {
        id: "codex:default:voice-worker-1",
        provider: "codex",
        cwd: "/Users/demo/workspace/control-panel",
        firstUserText: "语音助手免提轮流说话优化",
        title: "语音助手免提轮流说话优化",
        preview: "VAD 过滤完成",
        updatedAt: nowSec - 240,
      },
      {
        id: "claude:default:voice-worker-2",
        provider: "claude",
        cwd: "/Users/demo/workspace/control-panel",
        firstUserText: "语音助手 TTS 播报队列修复",
        title: "语音助手 TTS 播报队列修复",
        preview: "TTS 播放正常",
        updatedAt: nowSec - 260,
        live: true,
      },
      {
        id: "antigravity:desktop:t4",
        provider: "antigravity",
        cwd: "/Users/demo/workspace/video-channel",
        title: "YouTube·视频剪辑发布",
        preview: "生成英文口播与字幕画面",
        updatedAt: nowSec - 900,
      },
      {
        id: "codex:default:t-spark",
        provider: "codex",
        cwd: "/Users/demo",
        firstUserText: "昨日灵感构想：能不能做个自动拆解视频钩子的小插件",
        title: "灵感构想：视频钩子拆解插件",
        preview: "初步想法记录",
        updatedAt: nowSec - 20 * 3600,
      },
      {
        id: "claude:default:t-scratch",
        provider: "claude",
        cwd: "/private/tmp/claude-501/demo-work/abc/scratchpad/gen3",
        title: "临时子代理草稿",
        preview: "",
        updatedAt: nowSec - 60,
      },
      {
        id: "codex:default:t-old",
        provider: "codex",
        cwd: "/Users/demo/workspace/control-panel",
        title: "两周前的旧优化",
        preview: "历史已归档",
        updatedAt: nowSec - 15 * 24 * 3600,
      },
    ];

    assert.equal(isScratchNoiseCwd(threads[6].cwd), true);
    assert.equal(classifyThreadRuleBased(threads[0], customTopics).topicId, "translator-app");

    const ledgerPath = join(dir, "projects.json");
    await writeFile(ledgerPath, JSON.stringify([
      {
        id: "translator-app",
        name: "翻译插件",
        root: "/Users/demo/workspace/translator-app",
        status: "active",
        next_review: "2026-11-28",
      },
    ]), "utf8");

    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: ledgerPath,
      collectGitImpl: async (cwd) => ({
        cwd,
        commits: ["abc1234 feat: test commit (1 hour ago)"],
        dirtyCount: cwd.includes("control-panel") ? 2 : 0,
      }),
      runAiImpl: async () => null,
    });

    const overview = await service.getOverview({ trigger: "view", force: false });
    const flatTopics = overview.domains.flatMap((d) => d.topics);
    const byId = Object.fromEntries(flatTopics.map((t) => [t.id, t]));

    assert.equal(byId["translator-app"].activeThreads.some((t) => t.id === "antigravity:desktop:t1"), true);
    assert.equal(byId["translator-app"].pipeline.stageIndex >= 4, true);
    assert.equal(byId["translator-app"].pipeline.readyToHarvest, false);
    assert.equal(byId["translator-app"].pipeline.harvestInferred, true);
    assert.equal(byId["translator-app"].pipeline.harvestEvidence, null);
    assert.equal(byId["translator-app"].valueLedger.status, "active");
    assert.equal(byId["translator-app"].valueLedger.nextReview, "2026-11-28");

    assert.equal(byId["landing-site"].activeThreads.some((t) => t.id === "antigravity:desktop:drifted-voice" && !t.isSlice), true);
    const slicedInCtrl = byId["control-panel"].activeThreads.find((t) => t.id === "antigravity:desktop:drifted-voice");
    assert.ok(slicedInCtrl, "drifted voice session should be reverse-sliced back into control-panel");
    assert.equal(slicedInCtrl.isSlice, true);
    assert.equal(slicedInCtrl.allFootprints.includes("语音助手"), true);

    const voicePod = byId["control-panel"].workerPods.find((p) => p.label === "语音助手");
    assert.ok(voicePod, "concurrent voice threads should form a Parallel Worker Pod");
    assert.equal(voicePod.count, 2);

    assert.equal(overview.incubator.eggs.some((e) => e.threadId === "codex:default:t-spark" && e.freshnessTier === "hot"), true);

    assert.equal(overview.bossFocus.length, 3);
    await service.toggleBossFocus("scene-editor");
    const afterPin = await service.getOverview({ trigger: "view" });
    assert.equal(afterPin.bossFocus[0].topicId, "scene-editor");

    const searchedHtml = renderMissionOverviewHtml(overview, { searchText: "语音助手" });
    assert.match(searchedHtml, /工具主站的seo 推广相关/);
    assert.equal(/\p{Extended_Pictographic}/u.test(searchedHtml), false);

    await service.upsertTopicMetrics({
      topicId: "video-channel",
      kpis: [
        { key: "subs", label: "YT 粉丝数", value: "3,680", delta: "+120", tone: "growth" },
        { key: "rev", label: "创收收入", value: "$428", delta: "本月", tone: "coin" },
      ],
    });
    const withMetrics = await service.getOverview({ trigger: "view" });
    const prog = computeStudioProgression(withMetrics);
    assert.equal(prog.level >= 1, true);
    const layout = buildTycoonWorldLayout(withMetrics, { searchText: "语音助手", selectedTopicId: "video-channel" });
    assert.equal(layout.rooms.length, 5);
    assert.equal(layout.workstations.length, 6);
    const ytWs = layout.workstations.find((w) => w.topicId === "video-channel");
    assert.equal(ytWs.landmark, "youtube");
    assert.equal(ytWs.kpis[0].label, "YT 粉丝数");
    assert.equal(ytWs.kpis[1].value, "$428");
    const cottageWs = layout.workstations.find((w) => w.topicId === "scene-editor");
    assert.equal(cottageWs.landmark, "cottage");
    const ctrlWs = layout.workstations.find((w) => w.topicId === "control-panel");
    assert.equal(ctrlWs.isSearchHit, true, "3D sky-beam should light up control-panel when searching 语音助手");
    assert.equal(layout.eggs.length >= 1, true);

    const hudHtml = renderTycoonHudHtml(withMetrics, {
      searchText: "语音助手",
      selectedTopicId: "video-channel",
    });
    assert.match(hudHtml, /3D 梦工厂/);
    assert.match(hudHtml, /左键按住拖拽平移地图/);
    assert.match(hudHtml, /YT 粉丝数/);
    assert.match(hudHtml, /\$428/);
    assert.equal(/\p{Extended_Pictographic}/u.test(hudHtml.replaceAll("🚧", "")), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("MissionOverviewService Smart Dispatcher reuses clean idle workstation, spawns parallel when busy/polluted, and splits multi-project prompts", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-dispatch-"));
  try {
    const customTopics = await seedGenericTestDomains(dir);
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      {
        id: "codex:default:clean-theme",
        provider: "codex",
        profileId: "default",
        cwd: "/Users/demo/workspace/control-panel",
        firstUserText: "适配日间模式亮色边框",
        title: "适配日间模式亮色边框",
        preview: "已完成 app.css 调整",
        updatedAt: nowSec - 300,
        live: false,
      },
      {
        id: "codex:default:busy-trans",
        provider: "codex",
        profileId: "default",
        cwd: "/Users/demo/workspace/translator-app",
        firstUserText: "接入支付回调 webhook",
        title: "接入支付回调 webhook",
        preview: "正在编写测试",
        updatedAt: nowSec - 60,
        live: true,
      },
    ];

    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });

    const preview1 = await service.dispatchTask({
      text: "继续微调 控制台 日间模式按钮阴影",
      confirmOnly: true,
    });
    assert.equal(preview1.routes.length, 1);
    assert.equal(preview1.routes[0].action, "reuse_clean");
    assert.equal(preview1.routes[0].threadId, "codex:default:clean-theme");

    const exec1 = await service.dispatchTask({
      text: "继续微调 控制台 日间模式按钮阴影",
      confirmOnly: false,
    });
    assert.equal(exec1.dispatched[0].action, "reuse_clean");
    assert.equal(hub.sentTurns.length, 1);
    assert.equal(hub.sentTurns[0].threadId, "codex:default:clean-theme");

    const exec2 = await service.dispatchTask({
      text: "给翻译插件补上支付回调对账导出接口",
      confirmOnly: false,
    });
    assert.equal(exec2.dispatched.length, 1);
    assert.equal(exec2.dispatched[0].action, "spawn_parallel");
    assert.equal(exec2.dispatched[0].topicId, "translator-app");
    assert.equal(hub.startedThreads.length, 1);
    assert.equal(hub.startedThreads[0].cwd, "/Users/demo/workspace/translator-app");
    assert.equal(hub.startedThreads[0].memoryTopic, "translator-app", "dispatch passes its topic so the hub adds the memory pointer");
    assert.equal(hub.metaStore.listThreads()[exec2.dispatched[0].threadId].topicId, "translator-app");

    const exec3 = await service.dispatchTask({
      text: "1. 给服务端运维检查备用源连通性；2. 帮 3D 场景工坊排查透视角度",
      confirmOnly: false,
    });
    assert.equal(exec3.dispatched.length, 2);
    assert.equal(exec3.dispatched[0].topicId, "ops-service");
    assert.equal(exec3.dispatched[1].topicId, "scene-editor");

    const afterSpark = await service.handleSparkAction({
      action: "add",
      text: "做个桌面宠物联动工位状态的小挂件",
    });
    const addedEgg = afterSpark.overview.incubator.eggs.find((e) => e.kind === "manual");
    assert.ok(addedEgg);
    const afterChill = await service.handleSparkAction({ action: "chill", id: addedEgg.id });
    assert.equal(afterChill.overview.incubator.chilledCount >= 1, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("MissionOverviewService enforces cooldown + fingerprint gating, manual locks, XSS safety, and zero emojis", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-gate-"));
  try {
    const customTopics = await seedGenericTestDomains(dir);
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      {
        id: "antigravity:desktop:x1",
        provider: "antigravity",
        cwd: "/Users/demo",
        title: "帮我看下工具主站 SEO <script>alert(1)</script>",
        preview: "调整落地页 meta",
        updatedAt: nowSec - 60,
      },
    ];
    const hub = createMockHub(threads);
    let aiCalls = 0;
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      cooldownMs: 30 * 60 * 1000,
      collectGitImpl: async () => null,
      runAiImpl: async () => {
        aiCalls += 1;
        return JSON.stringify({
          assignments: {
            "antigravity:desktop:x1": { topicId: "landing-site", stage: "商业化·推广", secondaryTopicIds: ["control-panel"] },
          },
          topics: {
            "landing-site": {
              stageIndex: 4,
              progress: "已完成工具主站 SEO meta 调整",
              nextStep: "部署并验证收录",
              bottleneck: "差提交上线收录",
            },
          },
        });
      },
    });

    const first = await service.getOverview({ trigger: "open" });
    assert.equal(first.meta.summarizing, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(aiCalls, 1);

    const second = await service.getOverview({ trigger: "open" });
    assert.equal(second.meta.summarizing, false);
    assert.equal(aiCalls, 1);

    const siteTopic = second.domains.flatMap((d) => d.topics).find((t) => t.id === "landing-site");
    assert.equal(siteTopic.summary.progress, "已完成工具主站 SEO meta 调整");
    assert.equal(siteTopic.pipeline.stageIndex, 4);
    assert.equal(siteTopic.pipeline.bottleneck, "差提交上线收录");

    await service.assignThreadTopic("antigravity:desktop:x1", "ops-service", "研发");
    const afterAssign = await service.getOverview({ trigger: "view" });
    const opsTopic = afterAssign.domains.flatMap((d) => d.topics).find((t) => t.id === "ops-service");
    assert.equal(opsTopic.activeThreads.some((t) => t.id === "antigravity:desktop:x1"), true);

    const html = renderMissionOverviewHtml(afterAssign, { searchText: "", immersive: true });
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /AI STUDIO TYCOON/);
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, "Overview HTML must not contain pictographic emojis");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Smart Dispatcher routes to the right account: follows project history, remembers explicit picks, never reuses another account's session", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-agent-"));
  try {
    const customTopics = await seedGenericTestDomains(dir);
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      {
        id: "codex:personal:t1",
        provider: "codex",
        profileId: "personal",
        cwd: "/Users/demo/workspace/control-panel",
        firstUserText: "适配日间模式亮色边框",
        title: "适配日间模式亮色边框",
        preview: "已完成 app.css 调整",
        updatedAt: nowSec - 300,
      },
      {
        id: "codex:company:w1",
        provider: "codex",
        profileId: "company",
        cwd: "/Users/demo/workspace/ops-service",
        title: "线上监控告警排查",
        preview: "定位上报字段",
        updatedAt: nowSec - 600,
      },
    ];
    const profiles = [
      { provider: "codex", id: "company", label: "Codex 公司", installed: true, health: {}, account: { signedIn: true, email: "work@example.com" } },
      { provider: "codex", id: "personal", label: "Codex 自用", installed: true, health: {}, account: { signedIn: true, email: "me@example.com" } },
      { provider: "claude", id: "default", label: "Claude 默认", installed: true, health: {}, account: { signedIn: true, email: "claude@example.com" } },
      { provider: "grok", id: "default", label: "Grok 默认", installed: true, health: {}, account: { signedIn: false } },
    ];
    const hub = createMockHub(threads, profiles);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });

    const autoPreview = await service.dispatchTask({ text: "继续微调 控制台 日间模式按钮阴影", confirmOnly: true });
    assert.equal(autoPreview.routes[0].agentKey, "codex:personal");
    assert.equal(autoPreview.routes[0].agentSource, "affinity");
    assert.equal(autoPreview.routes[0].action, "reuse_clean");
    assert.match(autoPreview.routes[0].agentLabel, /me@example\.com/);

    const workPreview = await service.dispatchTask({ text: "继续排查线上监控告警", topicId: "ops-service", confirmOnly: true });
    assert.equal(workPreview.routes[0].agentKey, "codex:company");

    const explicit = await service.dispatchTask({
      text: "继续微调 控制台 日间模式按钮阴影",
      topicId: "control-panel",
      agentKey: "claude:default",
      model: "claude-sonnet-5-5",
    });
    assert.equal(explicit.dispatched[0].action, "spawn_parallel");
    assert.equal(hub.startedThreads.at(-1).provider, "claude");
    assert.equal(hub.startedThreads.at(-1).profileId, "default");
    assert.equal(hub.startedThreads.at(-1).model, "claude-sonnet-5-5");
    assert.equal(hub.sentTurns.length, 0);

    const remembered = await service.dispatchTask({ text: "再优化一下面板", topicId: "control-panel", confirmOnly: true });
    assert.equal(remembered.routes[0].agentKey, "claude:default");
    assert.equal(remembered.routes[0].agentSource, "remembered");
    const ov = await service.getOverview({ trigger: "view" });
    const ac = ov.domains.flatMap((d) => d.topics).find((t) => t.id === "control-panel");
    assert.equal(ac.agentPref, "claude:default");
    assert.equal(ac.agentAffinity.includes("codex:personal"), true);

    await assert.rejects(
      service.dispatchTask({ text: "测试", topicId: "control-panel", agentKey: "grok:default", confirmOnly: true }),
      /不可用/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Shared primaryCwd topics isolate per-topic .agent-metrics.<topicId>.json files without overwriting each other", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-shared-metrics-"));
  try {
    const sharedRepo = join(dir, "shared-repo");
    await mkdir(sharedRepo, { recursive: true });
    // Untagged legacy .agent-metrics.json must NOT leak across shared-cwd topics
    await writeFile(join(sharedRepo, ".agent-metrics.json"), JSON.stringify({
      updatedAt: "2026-11-18 20:50",
      kpis: [{ key: "yt", label: "YouTube", value: "2.4万", tone: "growth" }],
    }), "utf8");
    // Per-topic metrics files
    await writeFile(join(sharedRepo, ".agent-metrics.topic-cn.json"), JSON.stringify({
      topicId: "topic-cn",
      updatedAt: "2026-11-18 21:00",
      kpis: [{ key: "rev", label: "国内短剧收益", value: "¥1,280", tone: "coin", primary: true }],
    }), "utf8");
    await writeFile(join(sharedRepo, ".agent-metrics.topic-overseas.json"), JSON.stringify({
      topicId: "topic-overseas",
      updatedAt: "2026-11-18 21:01",
      kpis: [{ key: "yt", label: "YouTube订阅", value: "1,007", tone: "growth", primary: true }],
    }), "utf8");

    const customTopics = [
      { id: "topic-cn", domainId: "drama-studio", name: "国内漫剧", primaryCwd: sharedRepo, cwdPrefixes: [sharedRepo], keywords: ["国内"], yieldType: "coin", order: 1 },
      { id: "topic-overseas", domainId: "global-pub", name: "海外TikTok", primaryCwd: sharedRepo, cwdPrefixes: [], keywords: ["海外"], yieldType: "coin", order: 1 },
    ];
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "mission-domains.json"), JSON.stringify({
      domains: [
        { id: "drama-studio", name: "漫剧影棚", shortName: "漫剧影棚", order: 1 },
        { id: "global-pub", name: "海外发行台", shortName: "海外发行", order: 2 },
      ],
      topics: customTopics,
    }), "utf8");
    const hub = createMockHub([]);
    const service = new MissionOverviewService({
      hub,
      dataDir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });
    const ov = await service.getOverview({ trigger: "view", force: true });
    const allTopics = ov.domains.flatMap((d) => d.topics);
    const cn = allTopics.find((t) => t.id === "topic-cn");
    const osTopic = allTopics.find((t) => t.id === "topic-overseas");
    assert.equal(cn.metrics.kpis[0].label, "国内短剧收益");
    assert.equal(osTopic.metrics.kpis[0].label, "YouTube订阅");
    assert.match(cn.metrics.syncPrompt, /\.agent-metrics\.topic-cn\.json/);
    assert.match(osTopic.metrics.syncPrompt, /\.agent-metrics\.topic-overseas\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("archiveAndSummarizeTopic previews stale threads, archives with dual-stored digest, and injects context on new dispatches", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-archive-ctx-"));
  try {
    const repoDir = join(dir, "repo");
    const dataDir = join(dir, "data");
    await mkdir(repoDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [{ id: "indie-lab", name: "软件研发室", shortName: "软件研发", order: 1 }],
      topics: [{
        id: "demo-line",
        domainId: "indie-lab",
        name: "示例产线",
        primaryCwd: repoDir,
        cwdPrefixes: [repoDir],
        keywords: ["示例"],
        yieldType: "growth",
        order: 1,
      }],
    }), "utf8");

    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      { id: "codex:default:stale-1", provider: "codex", profileId: "default", cwd: repoDir, title: "完成登录鉴权重构", preview: "已切换 JWT 双令牌", updatedAt: nowSec - 5 * 86400, live: false },
      { id: "codex:default:stale-pinned", provider: "codex", profileId: "default", cwd: repoDir, title: "置顶规范不归档", preview: "长期保留", updatedAt: nowSec - 10 * 86400, live: false, pinned: true },
      { id: "codex:default:recent-1", provider: "codex", profileId: "default", cwd: repoDir, title: "近期按钮样式", preview: "刚改完", updatedAt: nowSec - 3600, live: false },
    ];
    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => "已完成 JWT 双令牌登录鉴权重构，接口契约与测试已冻结。",
    });

    const preview = await service.archiveAndSummarizeTopic({ topicId: "demo-line", staleDays: 3, confirmOnly: true });
    assert.equal(preview.candidates.length, 1);
    assert.equal(preview.candidates[0].id, "codex:default:stale-1");

    const executed = await service.archiveAndSummarizeTopic({ topicId: "demo-line", staleDays: 3, confirmOnly: false });
    assert.equal(executed.archivedCount, 1);
    assert.deepEqual(hub.archivedIds, ["codex:default:stale-1"]);
    assert.match(executed.digest.summary, /JWT 双令牌/);
    assert.match(executed.digest.contextFilePath, /\.agent-context\.demo-line\.md$/);

    // New parallel spawn defaults to injecting the archive digest
    await service.dispatchTask({ text: "新增导出接口", topicId: "demo-line", mode: "new", confirmOnly: false });
    assert.match(hub.startedThreads[0].text, /产线历史归档上下文/);
    assert.match(hub.startedThreads[0].text, /JWT 双令牌/);

    // Opting out skips context injection
    await service.dispatchTask({ text: "纯独立测试", topicId: "demo-line", mode: "new", inheritContext: false, confirmOnly: false });
    assert.doesNotMatch(hub.startedThreads[1].text, /产线历史归档上下文/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Adaptive dispatch respects configurable priority, avoids exhausted quotas, and selects model tiers by task difficulty", async () => {
  const {
    classifyDispatchTaskDifficulty,
    classifyDispatchTaskSpecialty,
    selectAdaptiveModelForRoute,
  } = await import("../src/mission-overview-service.mjs");

  assert.equal(classifyDispatchTaskDifficulty("深度重构鉴权架构并排查跨仓库内存泄漏根因"), "heavy");
  assert.equal(classifyDispatchTaskDifficulty("全量重构核心架构并排查跨仓库内存泄漏根因"), "heavy");
  assert.equal(classifyDispatchTaskDifficulty("查一下状态"), "fast");
  assert.equal(classifyDispatchTaskDifficulty("新增导出接口并补齐单测"), "balanced");
  assert.equal(
    classifyDispatchTaskDifficulty('请尽可能全面采集「RemoDeck」所有能拿到的重要业务与创收指标（包含变现/收入/付费、阅读/播放/流量、粉丝/订阅/Star、转化率/完播/留存、发布与待办规模等各维度，尽量采集全量明细不要遗漏，且只采集「RemoDeck」自身口径），按 {"topicId":"agent-control"} 格式写入 /repo/.agent-metrics.json'),
    "fast",
  );
  assert.equal(classifyDispatchTaskDifficulty("修复更新订单数据时丢失字段的 bug"), "balanced");
  assert.equal(classifyDispatchTaskDifficulty("新增同步用户数据的接口并补齐单测"), "balanced");
  assert.equal(classifyDispatchTaskSpecialty("深度重构鉴权架构并排查并发死锁根因"), "hardcore");
  assert.equal(classifyDispatchTaskSpecialty("帮我策划一个短剧分镜脚本与前端视觉设计"), "creative");

  const heavyCodex = selectAdaptiveModelForRoute({
    provider: "codex",
    difficulty: "heavy",
    availableModels: [
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol" },
      { id: "gpt-6.2-astra", model: "gpt-6.2-astra" },
    ],
  });
  assert.equal(heavyCodex.model, "gpt-6.2-sol");
  assert.equal(heavyCodex.effort, "high");

  const fastCodex = selectAdaptiveModelForRoute({
    provider: "codex",
    difficulty: "fast",
    availableModels: [
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol" },
      { id: "gpt-6.2-astra", model: "gpt-6.2-astra" },
    ],
  });
  assert.equal(fastCodex.model, "gpt-6.2-sol");
  assert.equal(fastCodex.effort, "low");

  const dir = await mkdtemp(join(os.tmpdir(), "ac-dispatch-adaptive-"));
  try {
    const listModelsCalls = [];
    const hub = {
      async listThreads() { return { threads: [] }; },
      async listProvidersAndProfiles() {
        return {
          defaultProvider: "codex",
          defaultProfileId: "default",
          profiles: [
            {
              provider: "codex",
              id: "default",
              label: "Codex 默认",
              installed: true,
              account: { signedIn: true },
              quota: { status: "exhausted", windows: { weekly: { remainingPercent: 0 }, fiveHour: { remainingPercent: 0 } } },
            },
            {
              provider: "claude",
              id: "default",
              label: "Claude 默认",
              installed: true,
              account: { signedIn: true },
              quota: { status: "ok", windows: { weekly: { remainingPercent: 92 }, fiveHour: { remainingPercent: 88 } } },
            },
            {
              provider: "antigravity",
              id: "desktop",
              label: "Antigravity",
              installed: true,
              account: { signedIn: true },
              quota: { status: "ok", windows: { weekly: { remainingPercent: 60 }, fiveHour: { remainingPercent: 70 } } },
            },
          ],
        };
      },
      async listModels({ provider, profileId } = {}) {
        listModelsCalls.push({ provider, profileId });
        if (provider === "claude") {
          return { data: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }, { id: "claude-haiku-4-5" }] };
        }
        if (provider === "antigravity") {
          return {
            data: [
              { id: "gemini-4-carbon" },
              { id: "gemini-4-neon" },
              { id: "gemini-4-hydrogen" },
              { id: "gemini-3.8-flash" },
            ],
          };
        }
        return { data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.2-astra" }] };
      },
    };
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      topics: [{ id: "demo", domainId: "lab-forge", name: "Demo", primaryCwd: dir, cwdPrefixes: [dir], keywords: ["demo"] }],
    });

    // Adaptive / quota mode avoids exhausted Codex and picks high-quota Claude with flagship Opus for heavy task.
    const heavyRes = await service.dispatchTask({
      text: "深度重构系统架构并排查并发死锁根因",
      topicId: "demo",
      confirmOnly: true,
    });
    assert.equal(heavyRes.routes[0].provider, "claude");
    assert.equal(heavyRes.routes[0].model, "claude-opus-5-5");
    assert.equal(heavyRes.routes[0].effort, "high");
    assert.equal(heavyRes.routes[0].taskDifficulty, "heavy");

    // Switching priority to custom provider order picks Antigravity first + fast model for lightweight task.
    await service.updateDispatchPrefs({ strategy: "provider", providerOrder: ["antigravity", "claude", "codex", "grok"] });
    const fastRes = await service.dispatchTask({
      text: "查一下状态",
      topicId: "demo",
      confirmOnly: true,
    });
    assert.equal(fastRes.routes[0].provider, "antigravity");
    assert.equal(fastRes.routes[0].model, "gemini-4-hydrogen");
    assert.equal(fastRes.routes[0].effort, "low");
    assert.equal(fastRes.routes[0].taskDifficulty, "fast");

    // Metrics collection prompt containing "全量明细" stays in fast tier (hydrogen low), never escalating to neon/4-pro.
    const metricsRes = await service.dispatchTask({
      text: '请尽可能全面采集「Demo」所有能拿到的重要业务与创收指标（尽量采集全量明细不要遗漏），按 {"topicId":"demo"} 格式写入 /repo/.agent-metrics.json',
      topicId: "demo",
      confirmOnly: true,
    });
    assert.equal(metricsRes.routes[0].provider, "antigravity");
    assert.equal(metricsRes.routes[0].model, "gemini-4-hydrogen");
    assert.equal(metricsRes.routes[0].effort, "low");
    assert.equal(metricsRes.routes[0].taskDifficulty, "fast");

    // True heavy refactor on Antigravity resolves to current catalog model (gemini-4-carbon), never stale gemini-4-pro.
    const agyHeavyRes = await service.dispatchTask({
      text: "全量重构任务调度架构并排查并发死锁根因",
      topicId: "demo",
      confirmOnly: true,
    });
    assert.equal(agyHeavyRes.routes[0].provider, "antigravity");
    assert.equal(agyHeavyRes.routes[0].model, "gemini-4-carbon");
    assert.equal(agyHeavyRes.routes[0].effort, "high");
    assert.equal(agyHeavyRes.routes[0].taskDifficulty, "heavy");
    assert.ok(listModelsCalls.some((c) => c.provider === "antigravity" && c.profileId === "desktop"));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Zero-preset fresh install auto-discovers topics from user's local workspace threads", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-autodiscover-"));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      { id: "codex:default:r1", provider: "codex", cwd: "/Users/alice/dev/my-saas-app", title: "实现订阅支付接口", updatedAt: nowSec - 100 },
      { id: "claude:default:r2", provider: "claude", cwd: "/Users/alice/dev/video-maker", title: "剪辑产品宣传视频", updatedAt: nowSec - 200 },
      { id: "codex:default:r3", provider: "codex", cwd: "/private/tmp/claude-501/demo/abc/scratchpad/gen1", title: "临时测试", updatedAt: nowSec - 50 },
    ];
    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });
    const ov = await service.getOverview({ trigger: "view" });
    const topics = ov.domains.flatMap((d) => d.topics);
    assert.equal(topics.length, 2);
    assert.equal(topics.some((t) => t.primaryCwd === "/Users/alice/dev/my-saas-app" && t.autoDiscovered), true);
    assert.equal(topics.some((t) => t.primaryCwd === "/Users/alice/dev/video-maker" && t.domainId === "drama-studio"), true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("planAndApplyBlueprintEdit supports deterministic & AI-assisted natural-language Dream Factory corrections", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-reorg-"));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      { id: "codex:default:r1", provider: "codex", cwd: "/Users/alice/dev/web-ui", title: "前端页面", updatedAt: nowSec - 100 },
      { id: "codex:default:r2", provider: "codex", cwd: "/Users/alice/dev/api-core", title: "后端接口", updatedAt: nowSec - 200 },
      { id: "codex:default:r3", provider: "codex", cwd: "/Users/alice/dev/junk-demo", title: "旧测试", updatedAt: nowSec - 300 },
    ];
    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => JSON.stringify({
        summary: "把 web-ui 与 api-core 合并并改名为全栈主线，同时移除 junk-demo",
        operations: [
          { type: "merge", sourceTopicId: "web-ui", targetTopicId: "api-core", newName: "全栈主线" },
          { type: "remove", topicId: "junk-demo" },
        ],
      }),
    });

    // Trigger auto-discovery
    await service.getOverview({ trigger: "view" });

    // 1. Deterministic rename + move preview & apply
    const detPreview = await service.planAndApplyBlueprintEdit({
      instruction: "把 web-ui 改名为 官网前端，把 web-ui 移到 发布与增长部",
      confirmOnly: true,
    });
    assert.equal(detPreview.pendingConfirmation, true);
    assert.equal(detPreview.aiUsed, false);
    assert.equal(detPreview.operations.length, 2);

    const detApplied = await service.planAndApplyBlueprintEdit({
      instruction: detPreview.instruction,
      operations: detPreview.operations,
      confirmOnly: false,
    });
    assert.equal(detApplied.appliedCount, 2);
    let topics = detApplied.overview.domains.flatMap((d) => d.topics);
    const renamed = topics.find((t) => t.id === "web-ui");
    assert.equal(renamed.name, "官网前端");
    assert.equal(renamed.domainId, "global-pub");

    // 2. AI fallback for complex multi-step reorganization
    const aiPreview = await service.planAndApplyBlueprintEdit({
      instruction: "帮我把前后端合在一起叫全栈主线，废掉那个旧测试",
      confirmOnly: true,
    });
    assert.equal(aiPreview.aiUsed, true);
    assert.equal(aiPreview.operations.length, 2);

    const aiApplied = await service.planAndApplyBlueprintEdit({
      operations: aiPreview.operations,
      confirmOnly: false,
    });
    assert.equal(aiApplied.appliedCount, 2);
    topics = aiApplied.overview.domains.flatMap((d) => d.topics);
    assert.equal(topics.length, 1);
    assert.equal(topics[0].name, "全栈主线");
    assert.equal(topics[0].cwdPrefixes.includes("/Users/alice/dev/web-ui"), true);
    assert.equal(topics[0].cwdPrefixes.includes("/Users/alice/dev/api-core"), true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("resolveWorkstationActivityState separates working, pending, and resting states without harvest masking", () => {
  const multiWorkingHarvest = resolveWorkstationActivityState({
    liveCount: 2,
    pendingCount: 0,
    readyToHarvest: true,
  });
  assert.deepEqual(multiWorkingHarvest, {
    state: "working",
    intensityTier: 2,
    isWorking: true,
    isPending: false,
    isResting: false,
    statusText: "火力全开 ×2",
    showHarvest: true,
  });

  const overdriveWorking = resolveWorkstationActivityState({
    liveCount: 3,
    pendingCount: 0,
    readyToHarvest: true,
  });
  assert.deepEqual(overdriveWorking, {
    state: "working",
    intensityTier: 3,
    isWorking: true,
    isPending: false,
    isResting: false,
    statusText: "超频爆气 ×3",
    showHarvest: true,
  });

  const singleWorking = resolveWorkstationActivityState({
    liveCount: 1,
    pendingCount: 0,
    readyToHarvest: false,
  });
  assert.deepEqual(singleWorking, {
    state: "working",
    intensityTier: 1,
    isWorking: true,
    isPending: false,
    isResting: false,
    statusText: "工作中",
    showHarvest: false,
  });

  const pendingWithWork = resolveWorkstationActivityState({
    liveCount: 1,
    pendingCount: 1,
    readyToHarvest: true,
  });
  assert.deepEqual(pendingWithWork, {
    state: "pending",
    intensityTier: 1,
    isWorking: true,
    isPending: true,
    isResting: false,
    statusText: "待拍板 1",
    showHarvest: true,
  });

  const restingHarvest = resolveWorkstationActivityState({
    liveCount: 0,
    pendingCount: 0,
    readyToHarvest: true,
  });
  assert.deepEqual(restingHarvest, {
    state: "resting",
    intensityTier: 0,
    isWorking: false,
    isPending: false,
    isResting: true,
    statusText: "休息中",
    showHarvest: true,
  });

  const pureResting = resolveWorkstationActivityState({
    liveCount: 0,
    pendingCount: 0,
    readyToHarvest: false,
  });
  assert.deepEqual(pureResting, {
    state: "resting",
    intensityTier: 0,
    isWorking: false,
    isPending: false,
    isResting: true,
    statusText: "休息中",
    showHarvest: false,
  });
});

test("each department gets a distinct station archetype and layout exposes it", () => {
  assert.equal(resolveStationArchetype("indie-lab"), "code");
  assert.equal(resolveStationArchetype("drama-studio"), "studio");
  assert.equal(resolveStationArchetype("global-pub"), "broadcast");
  assert.equal(resolveStationArchetype("bounty-guild"), "workshop");
  assert.equal(resolveStationArchetype("unknown-room"), "code");

  const layout = buildTycoonWorldLayout({
    domains: [
      { id: "indie-lab", topics: [{ id: "a", name: "A" }] },
      { id: "drama-studio", topics: [{ id: "b", name: "B" }] },
      { id: "global-pub", topics: [{ id: "c", name: "C" }] },
      { id: "bounty-guild", topics: [{ id: "d", name: "D" }] },
    ],
  });
  assert.deepEqual(
    layout.workstations.map((w) => w.archetype),
    ["code", "studio", "broadcast", "workshop"],
  );
});

test("overview, tycoon HUD, and project board render recent unread completed indicators and compact 3m relative times", async () => {
  const { renderMissionOverviewHtml, renderTycoonHudHtml } = await import("../public/mission-overview.js");
  const { renderProjectBoardHtml } = await import("../public/project-board.js");

  const nowSec = Math.floor(Date.now() / 1000);
  const doneThread = {
    id: "codex:default:recent-done-1",
    provider: "codex",
    profileId: "default",
    cwd: "/Users/alice/dev/demo",
    title: "已完成未读测试会话",
    preview: "已完成校验",
    updatedAt: nowSec - 180,
    live: false,
    pendingCount: 0,
    queuedCount: 0,
    stage: "研发",
  };
  const liveThread = {
    id: "claude:default:live-1",
    provider: "claude",
    profileId: "default",
    cwd: "/Users/alice/dev/demo",
    title: "运行中测试会话",
    updatedAt: nowSec - 30,
    live: true,
    pendingCount: 0,
    queuedCount: 0,
    stage: "研发",
  };
  const recentCompletedByThread = new Map([
    [doneThread.id, { status: "completed", summary: "已完成校验", at: Date.now(), updatedAt: doneThread.updatedAt }],
  ]);
  const topic = {
    id: "demo-topic",
    domainId: "indie-lab",
    name: "示例产线",
    primaryCwd: "/Users/alice/dev/demo",
    yieldType: "growth",
    pipeline: { stageIndex: 2, stageLabel: "研发", readyToHarvest: false },
    activeThreads: [doneThread, liveThread],
    archivedThreads: [],
  };
  const overview = {
    domains: [{ id: "indie-lab", name: "软件研发室", shortName: "研发室", topics: [topic] }],
    topics: [topic],
    bossFocus: [],
    incubator: { eggs: [], chilled: [], totalActive: 0, chilledCount: 0 },
    unassignedActive: [],
    radar: { liveThreads: [liveThread], pendingThreads: [], totalActiveCount: 2, driftedCount: 0, harvestReadyCount: 0 },
    meta: {},
  };

  const overviewHtml = renderMissionOverviewHtml(overview, { recentCompletedByThread });
  assert.match(overviewHtml, /is-recent-done/);
  assert.match(overviewHtml, /新完成/);
  assert.match(overviewHtml, />3m</);
  assert.doesNotMatch(overviewHtml, />3分钟前</);

  const hudHtml = renderTycoonHudHtml(overview, {
    inspectorMode: "recent_done",
    recentCompletedByThread,
  });
  assert.match(hudHtml, /data-tycoon-open-recent-done="1"/);
  assert.match(hudHtml, /最近完成未读 · 1 条/);
  assert.match(hudHtml, /已完成未读测试会话/);
  assert.match(hudHtml, />3m</);

  const boardHtml = renderProjectBoardHtml({
    groups: [{
      cwd: "/Users/alice/dev/demo",
      name: "demo",
      pinned: true,
      liveCount: 1,
      pendingCount: 0,
      threads: [doneThread, liveThread],
    }],
    recentCompletedByThread,
  });
  assert.match(boardHtml, /board-task-row[^"]*is-recent-done/);
  assert.match(boardHtml, /board-status-pill is-recent-done/);
  assert.match(boardHtml, />3m</);
});


test("AI-assisted sprite dispatch plans semantic splits, chat-only replies, approvedRoutes execution, and deterministic fallback", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-overview-ai-dispatch-"));
  let aiBehavior = "split";

  const hub = createMockHub(
    [
      {
        id: "antigravity:cli:ui-1",
        provider: "antigravity",
        profileId: "cli",
        title: "梦工厂 3D 卡片排版",
        firstUserText: "梦工厂 3D 卡片排版",
        cwd: "/repo/control-panel",
        live: false,
        pendingCount: 0,
        updatedAt: Math.floor(Date.now() / 1000) - 300,
      },
    ],
    [
      { provider: "codex", id: "personal", name: "Codex 主力", installed: true, quota: { windows: { weekly: { remainingPercent: 88 } } } },
      { provider: "antigravity", id: "cli", name: "Agy 创意", installed: true, quota: { windows: { weekly: { remainingPercent: 92 } } } },
    ],
  );
  const sent = hub.sentTurns;
  const started = hub.startedThreads;

  try {
    await seedGenericTestDomains(dir, [
      {
        id: "control-panel",
        domainId: "indie-lab",
        name: "控制台",
        primaryCwd: "/repo/control-panel",
        cwdPrefixes: ["/repo/control-panel"],
        keywords: ["控制台"],
        order: 1,
      },
      {
        id: "manga-trans",
        domainId: "indie-lab",
        name: "图片翻译",
        primaryCwd: "/repo/manga",
        cwdPrefixes: ["/repo/manga"],
        keywords: ["图片翻译"],
        order: 2,
      },
    ]);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      collectGitImpl: async () => null,
      runAiImpl: async () => {
        if (aiBehavior === "chat") {
          return {
            intent: "chat",
            reply: "当前建议先处理控制台登录态问题，再推进图片翻译上线。",
            tasks: [],
          };
        }
        if (aiBehavior === "broken") {
          throw new Error("simulated AI failure");
        }
        return {
          intent: "dispatch",
          reply: "已帮你拆成两单：UI 走查复用 Agy 空闲工位，死锁排查新开 Codex 并发处理。",
          tasks: [
            {
              topicId: "control-panel",
              instruction: "走查梦工厂弹窗响应式样式",
              specialty: "creative",
              difficulty: "fast",
              agentKey: "antigravity:cli",
              action: "reuse_clean",
              targetThreadId: "antigravity:cli:ui-1",
              reason: "复用同项目空闲 UI 工位",
            },
            {
              topicId: "manga-trans",
              instruction: "排查后台任务队列并发死锁根因",
              specialty: "hardcore",
              difficulty: "heavy",
              agentKey: "codex:personal",
              action: "spawn_parallel",
              targetThreadId: "",
              reason: "硬核并发排查由 Codex 新开干净工位",
            },
          ],
        };
      },
    });

    // 1. AI semantic split + reuse + spawn
    const preview = await service.dispatchTask({
      text: "把弹窗样式再顺一下，另外队列好像有并发死锁去查一下",
      confirmOnly: true,
      useAiPlanner: true,
    });
    assert.equal(preview.aiPlanned, true);
    assert.match(preview.reply || "", /拆成两单/);
    assert.equal(preview.routes.length, 2);
    assert.equal(preview.routes[0].topicId, "control-panel");
    assert.equal(preview.routes[0].action, "reuse_clean");
    assert.equal(preview.routes[0].threadId, "antigravity:cli:ui-1");
    assert.equal(preview.routes[0].agentSource, "ai");
    assert.equal(preview.routes[1].topicId, "manga-trans");
    assert.equal(preview.routes[1].action, "spawn_parallel");
    assert.equal(preview.routes[1].agentKey, "codex:personal");

    // 2. Confirming with approvedRoutes executes exact previewed routes without re-planning
    const execRes = await service.dispatchTask({
      text: "把弹窗样式再顺一下，另外队列好像有并发死锁去查一下",
      confirmOnly: false,
      approvedRoutes: preview.routes,
    });
    assert.equal(execRes.dispatched.length, 2);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, "antigravity:cli:ui-1");
    assert.equal(started.length, 1);
    assert.equal(started[0].provider, "codex");
    assert.equal(started[0].cwd, "/repo/manga");

    // 3. Chat-only intent does not fabricate dispatch routes
    aiBehavior = "chat";
    const chatRes = await service.dispatchTask({
      text: "现在先做哪件事比较好？",
      confirmOnly: true,
      useAiPlanner: true,
    });
    assert.equal(chatRes.chatOnly, true);
    assert.equal(chatRes.routes.length, 0);
    assert.match(chatRes.reply || "", /当前建议/);

    // 4. Seamless fallback to deterministic rule engine when AI fails
    aiBehavior = "broken";
    const fallbackRes = await service.dispatchTask({
      text: "帮图片翻译补一个单测",
      confirmOnly: true,
      useAiPlanner: true,
    });
    assert.equal(fallbackRes.aiPlanned, false);
    assert.equal(fallbackRes.routes.length, 1);
    assert.equal(fallbackRes.routes[0].topicId, "manga-trans");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Dispatch planner defaults to gemini-3.8-flash, preserves structured sync prompts, respects allowChat:false, and smart dispatch UI wires Flash preflight", async () => {
  const { readFile } = await import("node:fs/promises");
  const { DEFAULT_DISPATCH_PLANNER_MODEL } = await import("../src/mission-overview-service.mjs");
  assert.equal(DEFAULT_DISPATCH_PLANNER_MODEL, "antigravity:gemini-3.8-flash");

  const dir = await mkdtemp(join(os.tmpdir(), "ac-dispatch-flash-planner-"));
  const plannerModelsSeen = [];
  let plannerBehavior = "metrics_fast";

  const hub = createMockHub([], [
    { provider: "antigravity", id: "desktop", name: "Agy", installed: true, quota: { windows: { weekly: { remainingPercent: 95 } } } },
  ]);
  hub.listModels = async ({ provider } = {}) => (
    provider === "antigravity"
      ? { data: [{ id: "gemini-4-carbon" }, { id: "gemini-4-hydrogen" }, { id: "gemini-3.8-flash" }] }
      : { data: [] }
  );

  try {
    await seedGenericTestDomains(dir, [
      {
        id: "agent-control",
        domainId: "indie-lab",
        name: "Agent Control",
        primaryCwd: "/repo/agent-control",
        cwdPrefixes: ["/repo/agent-control"],
        keywords: ["Agent Control", "RemoDeck"],
        order: 1,
      },
    ]);
    // Write a different preferredModel in overview cache to ensure dispatch planner still defaults to gemini-3.8-flash.
    await writeFile(join(dir, "mission-overview.json"), JSON.stringify({
      version: 1,
      preferredModel: "claude:claude-sonnet-5-5",
      dispatchPrefs: { strategy: "provider", providerOrder: ["antigravity", "claude", "codex", "grok"] },
    }), "utf8");

    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      collectGitImpl: async () => null,
      runAiImpl: async ({ preferredModel }) => {
        plannerModelsSeen.push(preferredModel);
        if (plannerBehavior === "chat") {
          return { intent: "chat", reply: "你好", tasks: [] };
        }
        return {
          intent: "dispatch",
          reply: "已安排轻量采数。",
          tasks: [
            {
              topicId: "agent-control",
              instruction: "采集 Agent Control 业务与创收指标",
              specialty: "general",
              difficulty: plannerBehavior === "metrics_balanced" ? "balanced" : "fast",
              agentKey: "antigravity:desktop",
              action: "spawn_parallel",
              targetThreadId: "",
              reason: "指标采集走轻量模型",
            },
          ],
        };
      },
    });

    const fullSyncPrompt = '请尽可能全面采集「Agent Control」所有能拿到的重要业务与创收指标（尽量采集全量明细不要遗漏），按 {"topicId":"agent-control","updatedAt":"YYYY-MM-DD HH:mm","kpis":[]} 格式写入 /repo/agent-control/.agent-metrics.json';

    // 1. fast verdict -> gemini-4-hydrogen (low) while preserving exact schema/path in segmentText
    const fastRes = await service.dispatchTask({
      text: fullSyncPrompt,
      topicId: "agent-control",
      confirmOnly: true,
      useAiPlanner: true,
      allowChat: false,
    });
    assert.equal(plannerModelsSeen[0], "antigravity:gemini-3.8-flash");
    assert.equal(fastRes.aiPlanned, true);
    assert.equal(fastRes.routes[0].model, "gemini-4-hydrogen");
    assert.equal(fastRes.routes[0].effort, "low");
    assert.equal(fastRes.routes[0].segmentText, fullSyncPrompt);

    // 2. balanced verdict -> gemini-4-hydrogen (medium)
    plannerBehavior = "metrics_balanced";
    const balRes = await service.dispatchTask({
      text: fullSyncPrompt,
      topicId: "agent-control",
      confirmOnly: true,
      useAiPlanner: true,
      allowChat: false,
    });
    assert.equal(balRes.routes[0].model, "gemini-4-hydrogen");
    assert.equal(balRes.routes[0].effort, "medium");

    // 3. allowChat:false falls through to deterministic routing even if AI answers intent:"chat"
    plannerBehavior = "chat";
    const noChatRes = await service.dispatchTask({
      text: fullSyncPrompt,
      topicId: "agent-control",
      confirmOnly: true,
      useAiPlanner: true,
      allowChat: false,
    });
    assert.equal(noChatRes.chatOnly, undefined);
    assert.equal(noChatRes.aiPlanned, false);
    assert.equal(noChatRes.routes.length, 1);
    assert.equal(noChatRes.routes[0].model, "gemini-4-hydrogen");
    assert.equal(noChatRes.routes[0].effort, "low");

    // 4. Static wiring check in public/app.js submitSmartDispatch
    const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
    const submitStart = appSource.indexOf("async function submitSmartDispatch");
    const submitSlice = appSource.slice(submitStart, submitStart + 2800);
    assert.match(submitSlice, /useAiPlanner:\s*true/);
    assert.match(submitSlice, /allowChat:\s*false/);
    assert.match(submitSlice, /approvedRoutes:\s*routesToCheck/);
    assert.match(submitSlice, /rejected:\s*true/);

    // 5. Planner candidate selection reaches Codex/Claude within maxAttempts:2 when deduplicated or Antigravity is unavailable.
    const { selectLightweightModelCandidates } = await import("../src/mission-overview-service.mjs");
    const dedupedCands = selectLightweightModelCandidates({
      preferredModel: "antigravity:gemini-3.8-flash",
      fallbackToAuto: true,
      availableProviders: new Set(["antigravity", "codex", "claude"]),
      dedupeByProvider: true,
      maxAttempts: 2,
    });
    assert.deepEqual(dedupedCands.map((c) => c.key), ["antigravity:gemini-3.8-flash", "codex:gpt-6.1-terra"]);

    const codexOnlyCands = selectLightweightModelCandidates({
      preferredModel: "antigravity:gemini-3.8-flash",
      fallbackToAuto: true,
      availableProviders: new Set(["codex"]),
      dedupeByProvider: true,
      maxAttempts: 2,
    });
    assert.deepEqual(codexOnlyCands.map((c) => c.key), ["codex:gpt-6.1-terra"]);

    // 6. Empty AI tasks array falls back to deterministic routing with aiPlanned:false.
    const emptyAiService = new MissionOverviewService({
      hub,
      dataDir: dir,
      collectGitImpl: async () => null,
      runAiImpl: async () => ({ intent: "dispatch", reply: "空计划", tasks: [] }),
    });
    const emptyAiRes = await emptyAiService.dispatchTask({
      text: "新增导出接口并补齐单测",
      topicId: "agent-control",
      confirmOnly: true,
      useAiPlanner: true,
      allowChat: false,
    });
    assert.equal(emptyAiRes.aiPlanned, false);
    assert.equal(emptyAiRes.routes.length, 1);

    // 7. Zero-topic install preserves approvedRoutes during execution instead of dropping them.
    const emptyDir = await mkdtemp(join(os.tmpdir(), "ac-zero-topic-"));
    try {
      const zeroHub = createMockHub([], [
        { provider: "codex", id: "default", name: "Codex", installed: true, quota: { windows: { weekly: { remainingPercent: 90 } } } },
      ]);
      const zeroService = new MissionOverviewService({
        hub: zeroHub,
        dataDir: emptyDir,
        collectGitImpl: async () => null,
      });
      const zeroRes = await zeroService.dispatchTask({
        text: "测试零项目路由",
        confirmOnly: false,
        approvedRoutes: [{
          segmentText: "测试零项目路由",
          action: "spawn_parallel",
          topicId: "general-workspace",
          topicName: "默认工作区",
          cwd: emptyDir,
          agentKey: "codex:default",
          agentSource: "ai",
          model: "gpt-6.1-terra",
          effort: "low",
        }],
      });
      assert.equal(zeroRes.dispatched.length, 1);
      assert.equal(zeroRes.dispatched[0].topicId, "general-workspace");
    } finally {
      await rm(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("HUD assistant badges render counts and dim zero badges while preserving original controls", () => {
  const overview = { domains: [], topics: [], assistantBadges: { alert: 2, harvest: 3, ruin: 0 } };
  const html = renderTycoonHudHtml(overview);
  assert.match(html, /data-assistant-badge="alert"[^>]*>[\s\S]*?<strong>2<\/strong>/);
  assert.match(html, /data-assistant-badge="harvest"[^>]*>[\s\S]*?<strong>3<\/strong>/);
  assert.match(html, /is-ruin is-empty/);
  for (const selector of ["tycoon-lv-crest", "data-tycoon-fly-harvest", "data-tycoon-fly-live", "data-tycoon-open-incubator", "data-tycoon-toggle-vis", "tycoonHudMore"]) assert.ok(html.includes(selector), selector);
});

test("MissionOverviewService continuously discovers uncovered repos, ignores noise/removed cwds, reloads edited config, and supports rescan/sync", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-sync-"));
  const repoA = "/Users/alice/dev/alpha-app";
  const repoB = "/Users/alice/dev/radar-site";
  const repoBSub = "/Users/alice/dev/radar-site/packages/web";
  const repoC = "/Users/alice/dev/vault-proj";
  const vaultDir = join(dir, "vault");
  try {
    await mkdir(join(vaultDir, "项目", "vault-proj"), { recursive: true });
    await writeFile(join(dir, "memory.json"), JSON.stringify({ vaultPath: vaultDir }), "utf8");
    await writeFile(join(vaultDir, "项目", "vault-proj", "vault-proj.md"), [
      "---",
      "kind: project",
      "topic: vault-proj",
      "name: 记忆库测试项目",
      "domain: 软件产品研发室",
      `cwd: [${repoC}]`,
      "keywords: [vault-proj, 雷达站]",
      "---",
      "",
      "# 记忆库测试项目",
      "",
      "通过记忆库卡片自动同步的独立雷达项目",
    ].join("\n"), "utf8");

    await writeFile(join(dir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [
        { id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 },
        { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
        { id: "global-pub", code: "GLOBAL 03", name: "发布增长部", shortName: "发布部", order: 3 },
        { id: "bounty-guild", code: "GUILD 04", name: "专项运维所", shortName: "专项所", order: 4 },
      ],
      topics: [
        {
          id: "alpha-app",
          domainId: "indie-lab",
          name: "Alpha 主力",
          primaryCwd: repoA,
          cwdPrefixes: [repoA],
          keywords: ["alpha"],
          order: 1,
        },
      ],
    }), "utf8");

    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      { id: "codex:default:a1", provider: "codex", cwd: repoA, title: "Alpha 开发", updatedAt: nowSec - 60 },
      { id: "codex:default:b1", provider: "codex", cwd: repoB, title: "radar-site SEO 构建", updatedAt: nowSec - 120 },
      { id: "codex:default:b-sub", provider: "codex", cwd: repoBSub, title: "子目录不应拆成第二个项目", updatedAt: nowSec - 150 },
      { id: "codex:default:noise-tmp", provider: "codex", cwd: "/tmp/scratch-check", title: "临时脚本", updatedAt: nowSec - 30 },
      { id: "codex:default:noise-home", provider: "codex", cwd: "/Users/alice", title: "家目录闲聊", updatedAt: nowSec - 30 },
    ];
    const hub = createMockHub(threads);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });

    const ov1 = await service.getOverview({ trigger: "view" });
    const topics1 = ov1.domains.flatMap((d) => d.topics);
    assert.equal(topics1.some((t) => t.id === "alpha-app" && t.name === "Alpha 主力"), true);
    assert.equal(topics1.some((t) => t.primaryCwd === repoB), true, "uncovered active repo must be discovered automatically");
    assert.equal(topics1.some((t) => t.id === "vault-proj" && t.name === "记忆库测试项目"), true, "vault project card must be inducted");
    assert.equal(topics1.some((t) => t.primaryCwd === "/tmp/scratch-check"), false);
    assert.equal(topics1.some((t) => t.primaryCwd === "/Users/alice"), false);
    assert.equal(topics1.some((t) => t.primaryCwd === repoBSub), false, "child dir must merge into uncovered parent repo");

    // Removing a topic persists its primaryCwd into ignoredCwds so refresh does not revive it
    const radarTopic = topics1.find((t) => t.primaryCwd === repoB);
    await service.planAndApplyBlueprintEdit({
      operations: [{ type: "remove", topicId: radarTopic.id }],
      confirmOnly: false,
    });
    const ovAfterRemove = await service.getOverview({ trigger: "view" });
    assert.equal(ovAfterRemove.domains.flatMap((d) => d.topics).some((t) => t.primaryCwd === repoB), false);

    // Rescan with clearExisting=true brings everything back (tests { threads } hub shape too)
    await service.planAndApplyBlueprintEdit({
      operations: [{ type: "rescan", clearExisting: true }],
      confirmOnly: false,
    });
    const ovAfterRescan = await service.getOverview({ trigger: "view" });
    assert.equal(ovAfterRescan.domains.flatMap((d) => d.topics).some((t) => t.primaryCwd === repoB), true);

    // External edit to mission-domains.json hot-reloads on next getOverview
    await new Promise((r) => setTimeout(r, 20));
    const externalRepo = "/Users/alice/dev/external-added";
    await writeFile(join(dir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [{ id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 }],
      topics: [
        { id: "alpha-app", domainId: "indie-lab", name: "Alpha 外部改名", primaryCwd: repoA, cwdPrefixes: [repoA], order: 1 },
        { id: "ext-app", domainId: "indie-lab", name: "外部新增项目", primaryCwd: externalRepo, cwdPrefixes: [externalRepo], order: 2 },
      ],
    }), "utf8");
    const ovReloaded = await service.getOverview({ trigger: "view" });
    const reloadedTopics = ovReloaded.domains.flatMap((d) => d.topics);
    assert.equal(reloadedTopics.some((t) => t.id === "alpha-app" && t.name === "Alpha 外部改名"), true);
    assert.equal(reloadedTopics.some((t) => t.id === "ext-app" && t.name === "外部新增项目"), true);

    // syncProjects returns structured summary
    const syncRes = await service.syncProjects({ clearExisting: false });
    assert.equal(syncRes.ok, true);
    assert.ok(Array.isArray(syncRes.addedTopics));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Multi-repo topic exposes subProjects breakdown, cwdOverride dispatch, and zero-emoji room/directory HUD drawers", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-subproj-"));
  try {
    const repoMain = "/Users/alice/dev/tools-main";
    const repoExt = "/Users/alice/dev/tools-ext";
    await mkdir(join(dir), { recursive: true });
    await writeFile(join(dir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [
        { id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 },
        { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
        { id: "global-pub", code: "GLOBAL 03", name: "发布增长部", shortName: "发布部", order: 3 },
        { id: "bounty-guild", code: "GUILD 04", name: "专项运维所", shortName: "专项所", order: 4 },
      ],
      topics: [
        {
          id: "tools-cluster",
          domainId: "indie-lab",
          name: "效率工具簇",
          primaryCwd: repoMain,
          cwdPrefixes: [repoMain, repoExt],
          keywords: ["工具簇"],
          order: 1,
        },
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `extra-${i + 1}`,
          domainId: "indie-lab",
          name: `扩展项目${i + 1}`,
          primaryCwd: `/Users/alice/dev/extra-${i + 1}`,
          cwdPrefixes: [`/Users/alice/dev/extra-${i + 1}`],
          order: i + 2,
        })),
      ],
    }), "utf8");

    const nowSec = Math.floor(Date.now() / 1000);
    const hub = createMockHub([
      { id: "codex:default:m1", provider: "codex", profileId: "default", cwd: repoMain, title: "主工具修复", updatedAt: nowSec - 60, live: false },
      { id: "codex:default:e1", provider: "codex", profileId: "default", cwd: repoExt, title: "扩展工具上线", updatedAt: nowSec - 90, live: true },
      { id: "codex:default:un1", provider: "codex", profileId: "default", cwd: "/Users/alice", title: "零散对话", updatedAt: nowSec - 100, live: false },
    ]);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });

    const ov = await service.getOverview({ trigger: "view" });
    const clusterTopic = ov.domains[0].topics.find((t) => t.id === "tools-cluster");
    assert.equal(clusterTopic.subProjects.length, 2);
    assert.equal(clusterTopic.subProjects.some((sp) => sp.cwd === repoExt && sp.liveCount === 1), true);

    const subDispatch = await service.dispatchTask({
      text: "优化扩展工具构建脚本",
      topicId: "tools-cluster",
      cwdOverride: repoExt,
      confirmOnly: false,
    });
    assert.equal(subDispatch.dispatched[0].cwd, repoExt);
    assert.equal(hub.startedThreads[0].cwd, repoExt);

    const topicCardHtml = renderTycoonHudHtml(ov, {
      selectedTopicId: "tools-cluster",
      inspectorMode: "topic",
      inspectorBack: { mode: "room", roomId: "indie-lab", clusterOnly: false },
      selectedSubProjectByTopic: { "tools-cluster": repoExt },
    });
    assert.match(topicCardHtml, /mo-subprojects-bar/);
    assert.match(topicCardHtml, /data-tycoon-inspector-back="1"/);
    const threadListIdx = topicCardHtml.indexOf('<div class="mo-thread-list">');
    assert.notEqual(threadListIdx, -1, "topic card should render thread list");
    const detailsIdx = topicCardHtml.indexOf('<details class="mo-inspector-details"');
    const threadListHtml = detailsIdx > threadListIdx
      ? topicCardHtml.slice(threadListIdx, detailsIdx)
      : topicCardHtml.slice(threadListIdx);
    assert.match(threadListHtml, /扩展工具上线/);
    assert.doesNotMatch(threadListHtml, /主工具修复/, "selecting a subproject filters threads to that subproject");
    assert.equal(/\p{Extended_Pictographic}/u.test(topicCardHtml.replaceAll("🚧", "")), false);

    const roomHtml = renderTycoonHudHtml(ov, {
      inspectorMode: "cluster",
      inspectorRoomId: "indie-lab",
      inspectorClusterOnly: true,
    });
    assert.match(roomHtml, /tycoon-room-list/);
    assert.match(roomHtml, /data-tycoon-toggle-cluster-scope="1"/);
    assert.equal(/\p{Extended_Pictographic}/u.test(roomHtml.replaceAll("🚧", "")), false);

    const dirHtml = renderTycoonHudHtml(ov, { inspectorMode: "directory" });
    assert.match(dirHtml, /全园区项目目录/);
    assert.match(dirHtml, /data-mo-action="sync-projects"/);
    assert.equal(/\p{Extended_Pictographic}/u.test(dirHtml.replaceAll("🚧", "")), false);

    const overview2dHtml = renderMissionOverviewHtml(ov, {});
    assert.match(overview2dHtml, /data-mo-action="sync-projects"/);
    assert.match(overview2dHtml, /data-mo-induct-cwd/);
    assert.equal(/\p{Extended_Pictographic}/u.test(overview2dHtml), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("dispatchTask resolves bare provider names and prefers healthy profiles over unavailable ones", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-bare-provider-"));
  try {
    await seedGenericTestDomains(dir);
    const nowSec = Math.floor(Date.now() / 1000);
    const threads = [
      {
        id: "codex:personal:c1",
        provider: "codex",
        profileId: "personal",
        cwd: "/Users/demo/workspace/control-panel",
        title: "修复按钮阴影",
        preview: "微调样式",
        updatedAt: nowSec - 120,
      },
    ];
    const profiles = [
      { provider: "codex", id: "personal", label: "Codex 自用", installed: true, health: { status: "healthy" }, account: { signedIn: true, email: "me@example.com" } },
      { provider: "claude", id: "default", label: "Claude 默认", installed: true, health: { status: "healthy" }, account: { signedIn: true, email: "claude@example.com" } },
      { provider: "antigravity", id: "cli", label: "Antigravity CLI", installed: true, health: { status: "unavailable" }, account: { signedIn: true } },
      { provider: "antigravity", id: "desktop", label: "Antigravity Desktop", installed: true, health: { status: "healthy" }, account: { signedIn: true } },
      { provider: "grok", id: "default", label: "Grok 默认", installed: true, health: {}, account: { signedIn: false } },
    ];
    const hub = createMockHub(threads, profiles);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
    });

    // Remember codex:personal for control-panel first.
    await service.dispatchTask({
      text: "优化控制台样式",
      topicId: "control-panel",
      agentKey: "codex:personal",
    });

    const byBareCodex = await service.dispatchTask({
      text: "继续检查语音链路",
      topicId: "control-panel",
      agentKey: "codex",
      confirmOnly: true,
    });
    assert.equal(byBareCodex.routes[0].agentKey, "codex:personal");
    assert.equal(byBareCodex.routes[0].agentSource, "manual");

    const byBareClaude = await service.dispatchTask({
      text: "排查语音播放问题",
      topicId: "control-panel",
      agentKey: "Claude",
    });
    assert.equal(byBareClaude.dispatched[0].agentKey, "claude:default");
    assert.equal(hub.startedThreads.at(-1).provider, "claude");

    const byPreferredClaude = await service.dispatchTask({
      text: "再次检查",
      topicId: "control-panel",
      preferredProvider: "claude",
      confirmOnly: true,
    });
    assert.equal(byPreferredClaude.routes[0].agentKey, "claude:default");

    const byAgyAlias = await service.dispatchTask({
      text: "设计新界面",
      topicId: "control-panel",
      agentKey: "agy",
      confirmOnly: true,
    });
    assert.equal(byAgyAlias.routes[0].agentKey, "antigravity:desktop");
    assert.equal(byAgyAlias.routes[0].agentSource, "manual");

    // Excluded channels still succeed when explicitly requested by bare provider name.
    await service.updateDispatchPrefs({ excludedAgentKeys: ["claude:default"] });
    const excludedButExplicit = await service.dispatchTask({
      text: "仍然用 Claude 排查",
      topicId: "control-panel",
      agentKey: "claude",
      confirmOnly: true,
    });
    assert.equal(excludedButExplicit.routes[0].agentKey, "claude:default");

    await assert.rejects(
      service.dispatchTask({ text: "测试未登录渠道", topicId: "control-panel", agentKey: "grok", confirmOnly: true }),
      /不可用/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Bilingual title extraction, folder humanization, and canonical aggregate key helpers handle real-world headings", () => {
  assert.equal(normalizeDiscoveryLocale("zh-CN"), "zh");
  assert.equal(normalizeDiscoveryLocale("zh_TW.UTF-8"), "zh");
  assert.equal(normalizeDiscoveryLocale("en-US,en;q=0.9"), "en");
  assert.equal(normalizeDiscoveryLocale("ja-JP"), "ja");
  assert.equal(normalizeDiscoveryLocale("ko"), "ko");
  assert.equal(normalizeDiscoveryLocale("C"), "");

  assert.equal(humanizeRepoFolderName("my-saas-app"), "My SaaS App");
  assert.equal(humanizeRepoFolderName("ai-cost-radar"), "AI Cost Radar");
  assert.equal(humanizeRepoFolderName("cinema-hub"), "Cinema Hub");
  assert.equal(humanizeRepoFolderName("persona-16"), "Persona 16");
  assert.equal(humanizeRepoFolderName("BrowserSkill"), "BrowserSkill");
  assert.equal(humanizeRepoFolderName("中文仓库"), "中文仓库");

  assert.deepEqual(
    extractBilingualNameCandidates("# AGENTS.md — Cinema Hub（海外影院放映室）"),
    { zh: ["海外影院放映室"], en: ["Cinema Hub"] },
  );
  assert.deepEqual(
    extractBilingualNameCandidates("# Demo Radar (演示雷达)"),
    { zh: ["演示雷达"], en: ["Demo Radar"] },
  );
  assert.deepEqual(
    extractBilingualNameCandidates("# Cinema Hub — 独立影院站（MVP）"),
    { zh: ["独立影院站"], en: ["Cinema Hub"] },
  );
  assert.deepEqual(extractBilingualNameCandidates("# AGENTS.md"), { zh: [], en: [] });
  assert.deepEqual(
    extractBilingualNameCandidates('<h1 align="center">DeckHub</h1>'),
    { zh: [], en: ["DeckHub"] },
  );
  assert.equal(
    extractBilingualNameCandidates("白昼之光 · 深夜之影｜双面笔记本").zh[0],
    "双面笔记本",
  );
  assert.equal(
    extractBilingualNameCandidates("测测你的 16 型主角性格 · 校园停电 24 小时").zh[0],
    "测测你的 16 型主角性格",
  );
  assert.deepEqual(
    extractBilingualNameCandidates("Cinema Hub — 这是一个超过二十四个字并且带句号的完整说明句子，不应该被当成项目名称。"),
    { zh: [], en: ["Cinema Hub"] },
  );

  assert.equal(canonicalProjectAggregateKey("Cinema Hub"), "cinemahub");
  assert.equal(canonicalProjectAggregateKey("cinema-hub"), "cinemahub");
  assert.equal(canonicalProjectAggregateKey("app"), "");
  assert.equal(canonicalProjectAggregateKey("测试"), "");

  assert.equal(isNonProjectDiscoveryCwd("/private/var/folders/ab/xyz/T"), true);
  assert.equal(isNonProjectDiscoveryCwd("/var/folders/ab/xyz/T/sub"), true);
  assert.equal(inferThreadsDominantLang([{ title: "修复样式" }, { title: "fix button" }]), "zh");
  assert.equal(inferThreadsDominantLang([{ title: "fix bug" }, { title: "add test" }]), "en");
});

test("readRepoMetadata extracts bilingual names and aliases from AGENTS.md, README.md, project.config.json, package.json, and index.html", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-repometa-"));
  try {
    const repoA = join(dir, "cinema-hub");
    await mkdir(repoA, { recursive: true });
    await writeFile(join(repoA, "AGENTS.md"), "# AGENTS.md — Cinema Hub（海外影院放映室）\n\n细节说明\n", "utf8");
    await writeFile(join(repoA, "README.md"), "# Cinema Hub — 独立海外影院（MVP）\n", "utf8");
    await writeFile(join(repoA, "package.json"), JSON.stringify({ name: "cinema-hub", private: true }), "utf8");

    const metaA = await readRepoMetadata(repoA);
    assert.equal(metaA.zh, "海外影院放映室");
    assert.equal(metaA.en, "Cinema Hub");
    assert.ok(metaA.aliases.includes("独立海外影院"));

    const repoB = join(dir, "quiz-mini");
    await mkdir(repoB, { recursive: true });
    await writeFile(join(repoB, "project.config.json"), JSON.stringify({
      projectname: encodeURIComponent("示例小测档案"),
    }), "utf8");
    await writeFile(join(repoB, "package.json"), JSON.stringify({
      name: "quiz-mini",
      displayName: "Quiz Mini Studio",
    }), "utf8");
    await writeFile(join(repoB, "index.html"), "<!doctype html><html><head><title>白昼之光 · 深夜之影｜双面笔记本</title></head></html>", "utf8");

    const metaB = await readRepoMetadata(repoB);
    assert.equal(metaB.zh, "示例小测档案");
    assert.equal(metaB.en, "Quiz Mini Studio");
    assert.ok(metaB.aliases.includes("双面笔记本"));

    const repoC = join(dir, "deck-hub");
    await mkdir(repoC, { recursive: true });
    await writeFile(join(repoC, "AGENTS.md"), "# AGENTS.md\n", "utf8");
    await writeFile(join(repoC, "README.md"), '<p align="center">intro</p>\n<h1 align="center">DeckHub</h1>\n', "utf8");
    const metaC = await readRepoMetadata(repoC);
    assert.equal(metaC.en, "DeckHub");
    assert.equal(metaC.zh, "");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("MissionOverviewService applies locale-aware discovery, live locale switching, auto-aggregation, legacy upgrade, and manual rename preservation", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-locale-agg-"));
  try {
    const vaultDir = join(dir, "vault");
    const realWsRoot = join(dir, "workspaces");
    const fakeWsRoot = "/Users/alice/workspaces";
    const cinemaReal = join(realWsRoot, "cinema-hub");
    const quizMiniReal = join(realWsRoot, "quiz-mini");
    const quizWebReal = join(realWsRoot, "quiz-web");
    const portalWebReal = join(realWsRoot, "cloud-portal");
    const portalApiReal = join(realWsRoot, "cloud-portal-api");
    const cliReal = join(realWsRoot, "my-cli-tool");

    const cinemaDir = `${fakeWsRoot}/cinema-hub`;
    const quizMiniDir = `${fakeWsRoot}/quiz-mini`;
    const quizWebDir = `${fakeWsRoot}/quiz-web`;
    const portalWebDir = `${fakeWsRoot}/cloud-portal`;
    const portalApiDir = `${fakeWsRoot}/cloud-portal-api`;
    const cliDir = `${fakeWsRoot}/my-cli-tool`;
    const manualDir = `${fakeWsRoot}/manual-repo`;

    await Promise.all([
      mkdir(join(vaultDir, "项目", "quiz-suite"), { recursive: true }),
      mkdir(cinemaReal, { recursive: true }),
      mkdir(quizMiniReal, { recursive: true }),
      mkdir(quizWebReal, { recursive: true }),
      mkdir(portalWebReal, { recursive: true }),
      mkdir(portalApiReal, { recursive: true }),
      mkdir(cliReal, { recursive: true }),
    ]);

    await writeFile(join(dir, "memory.json"), JSON.stringify({ vaultPath: vaultDir }), "utf8");
    await writeFile(join(vaultDir, "项目", "quiz-suite", "quiz-suite.md"), [
      "---",
      "kind: project",
      "topic: quiz-suite",
      "name: 示例小测档案",
      "domain: 内容与创作工坊",
      `cwd: [${quizMiniDir}, ${quizWebDir}]`,
      "keywords: [quiz-suite, 示例小测]",
      "---",
      "",
      "# 示例小测档案",
      "",
      "多端合盘性格测评项目",
    ].join("\n"), "utf8");

    await writeFile(join(cinemaReal, "AGENTS.md"), "# AGENTS.md — Cinema Hub（海外影院放映室）\n", "utf8");
    await writeFile(join(portalWebReal, "README.md"), "# Cloud Portal — 云端门户\n", "utf8");
    await writeFile(join(portalApiReal, "README.md"), "# Cloud Portal\n", "utf8");
    await writeFile(join(cliReal, "README.md"), "# README.md\n", "utf8");

    // Pre-seed legacy autoDiscovered kebab-case topic, noise /private/var/folders/.../T topic, and a manual topic
    await writeFile(join(dir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [
        { id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 },
        { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
        { id: "global-pub", code: "GLOBAL 03", name: "发布增长部", shortName: "发布部", order: 3 },
        { id: "bounty-guild", code: "GUILD 04", name: "专项运维所", shortName: "专项所", order: 4 },
      ],
      topics: [
        {
          id: "cinema-hub",
          domainId: "drama-studio",
          name: "cinema-hub",
          primaryCwd: cinemaDir,
          cwdPrefixes: [cinemaDir],
          keywords: ["cinema-hub"],
          autoDiscovered: true,
          order: 1,
        },
        {
          id: "t",
          domainId: "indie-lab",
          name: "T",
          primaryCwd: "/private/var/folders/ab/xyz/T",
          cwdPrefixes: ["/private/var/folders/ab/xyz/T"],
          keywords: ["t"],
          autoDiscovered: true,
          order: 2,
        },
        {
          id: "manual-repo",
          domainId: "indie-lab",
          name: "手工命名不改",
          primaryCwd: manualDir,
          cwdPrefixes: [manualDir],
          keywords: ["manual-repo"],
          autoDiscovered: false,
          order: 3,
        },
      ],
    }), "utf8");

    const nowSec = Math.floor(Date.now() / 1000);
    const hub = createMockHub([
      { id: "codex:default:c1", provider: "codex", cwd: cinemaDir, title: "同步片库", updatedAt: nowSec - 50 },
      { id: "codex:default:p1", provider: "codex", cwd: portalWebDir, title: "前端门户", updatedAt: nowSec - 60 },
      { id: "codex:default:p2", provider: "codex", cwd: portalApiDir, title: "门户接口", updatedAt: nowSec - 80 },
      { id: "codex:default:cli1", provider: "codex", cwd: cliDir, title: "add cli flag", updatedAt: nowSec - 90 },
      { id: "codex:default:noise", provider: "codex", cwd: "/private/var/folders/ab/xyz/T", title: "tmp", updatedAt: nowSec - 20 },
    ]);

    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
      readRepoMetaImpl: (cwd) => readRepoMetadata(
        cwd.startsWith(`${fakeWsRoot}/`) ? join(realWsRoot, cwd.slice(fakeWsRoot.length + 1)) : cwd,
      ),
    });

    const ovZh = await service.getOverview({ trigger: "view", locale: "zh-CN" });
    const topicsZh = ovZh.domains.flatMap((d) => d.topics);

    assert.equal(topicsZh.some((t) => t.id === "t"), false, "stale /private/var/folders/.../T noise must be pruned");
    const cinemaZh = topicsZh.find((t) => t.id === "cinema-hub");
    assert.equal(cinemaZh?.name, "海外影院放映室");
    assert.deepEqual(cinemaZh?.names, { zh: "海外影院放映室", en: "Cinema Hub" });

    const quizTopic = topicsZh.find((t) => t.id === "quiz-suite");
    assert.equal(quizTopic?.name, "示例小测档案");
    assert.ok(quizTopic?.cwdPrefixes.includes(quizMiniDir));
    assert.ok(quizTopic?.cwdPrefixes.includes(quizWebDir));
    assert.equal(topicsZh.filter((t) => t.cwdPrefixes?.includes(quizMiniDir) || t.cwdPrefixes?.includes(quizWebDir)).length, 1);

    const portalTopics = topicsZh.filter((t) => t.cwdPrefixes?.includes(portalWebDir) || t.cwdPrefixes?.includes(portalApiDir));
    assert.equal(portalTopics.length, 1, "same-name repos should auto-aggregate into one topic");
    assert.equal(portalTopics[0].name, "云端门户");
    assert.ok(portalTopics[0].cwdPrefixes.includes(portalWebDir));
    assert.ok(portalTopics[0].cwdPrefixes.includes(portalApiDir));

    const cliTopic = topicsZh.find((t) => t.primaryCwd === cliDir);
    assert.equal(cliTopic?.name, "My CLI Tool");

    const manualZh = topicsZh.find((t) => t.id === "manual-repo");
    assert.equal(manualZh?.name, "手工命名不改");

    // Switching UI locale to English immediately reflects English names without losing aggregated paths
    const ovEn = await service.getOverview({ trigger: "view", locale: "en" });
    const topicsEn = ovEn.domains.flatMap((d) => d.topics);
    assert.equal(topicsEn.find((t) => t.id === "cinema-hub")?.name, "Cinema Hub");
    assert.equal(topicsEn.find((t) => t.cwdPrefixes?.includes(portalWebDir))?.name, "Cloud Portal");
    assert.equal(topicsEn.find((t) => t.primaryCwd === cliDir)?.name, "My CLI Tool");
    assert.equal(topicsEn.find((t) => t.id === "manual-repo")?.name, "手工命名不改");

    // Manual rename clears bilingual auto names and locks display name across locales
    await service.planAndApplyBlueprintEdit({
      operations: [{ type: "rename", topicId: "cinema-hub", toName: "我的专属影院" }],
      confirmOnly: false,
      locale: "en",
    });
    const ovAfterRename = await service.getOverview({ trigger: "view", locale: "en" });
    const renamedTopic = ovAfterRename.domains.flatMap((d) => d.topics).find((t) => t.id === "cinema-hub");
    assert.equal(renamedTopic?.name, "我的专属影院");
    assert.equal(renamedTopic?.autoDiscovered, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("Auto-discovery rejects noise/subagent job dirs, rolls up git subdirs to repo root, preserves doc workspaces, and prunes stale noise topics", async () => {
  assert.equal(isNonProjectDiscoveryCwd("/Users/alice/batch/jobs/gu-1"), true);
  assert.equal(isNonProjectDiscoveryCwd("/Users/alice/work/runs/exp-2"), true);
  assert.equal(isNonProjectDiscoveryCwd("/Users/alice/proj/candidates/v2"), true);
  assert.equal(isScratchNoiseCwd("/Users/alice/.cache/dispatch/task-1"), true);
  assert.equal(isScratchNoiseCwd("/Users/alice/Library/Application Support/SomeApp/actors/npc-1"), true);
  assert.equal(isNonProjectDiscoveryCwd("/Users/alice/Library/Application Support/SomeApp/actors/npc-1"), true);
  assert.equal(isScratchNoiseCwd("/Users/alice/Claude/scratch/workspaces/abc"), true);
  assert.equal(isNonProjectDiscoveryCwd("/Users/alice/Documents/Codex/2026-08-22/rh"), true);
  assert.equal(isNonProjectDiscoveryCwd("/Volumes/Disk/dev/project///sub"), true);
  assert.equal(isNonProjectDiscoveryCwd("\\\\fileserver\\share\\team\\project"), false);

  assert.equal(isAutomatedSubagentThread({ title: "Use your built-in image generation tool (image_gen) to generate sprite" }), true);
  assert.equal(isAutomatedSubagentThread({ firstUserText: "[AUTOMATED_SUBAGENT]\n请生图" }), true);
  assert.equal(isAutomatedSubagentThread({ title: "修复登录态过期问题" }), false);

  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-noise-filter-"));
  try {
    const realWsRoot = join(dir, "workspaces");
    const fakeWsRoot = "/Users/alice/workspaces";

    const studioRepoReal = join(realWsRoot, "studio-repo");
    const studioSubReal = join(studioRepoReal, "assets", "cards", "batch-1");
    const coreRepoReal = join(realWsRoot, "core-app");
    const coreSubReal = join(coreRepoReal, "packages", "ui", "widgets");
    const junkAssetReal = join(realWsRoot, "misc-out", "ab-1");
    const docWorkspaceReal = join(realWsRoot, "年度复盘");

    await Promise.all([
      mkdir(join(studioRepoReal, ".git"), { recursive: true }),
      mkdir(studioSubReal, { recursive: true }),
      mkdir(join(coreRepoReal, ".git"), { recursive: true }),
      mkdir(coreSubReal, { recursive: true }),
      mkdir(junkAssetReal, { recursive: true }),
      mkdir(docWorkspaceReal, { recursive: true }),
    ]);

    await Promise.all([
      writeFile(join(studioRepoReal, "README.md"), "# Studio Repo\n", "utf8"),
      writeFile(join(coreRepoReal, "README.md"), "# Core App\n", "utf8"),
      writeFile(join(junkAssetReal, "prompt.txt"), "Use your built-in image generation tool", "utf8"),
      writeFile(join(junkAssetReal, "gen-1.log"), "done", "utf8"),
      writeFile(join(junkAssetReal, "raw-1.png"), "png", "utf8"),
      writeFile(join(docWorkspaceReal, "季度目标复盘.md"), "# 复盘\n", "utf8"),
    ]);

    const directSubInfo = await inspectDiscoveryCwd(studioSubReal);
    assert.equal(directSubInfo.exists, true);
    assert.equal(directSubInfo.isGitRepo, true);
    assert.equal(directSubInfo.resolvedCwd, studioRepoReal);

    const directJunkInfo = await inspectDiscoveryCwd(junkAssetReal);
    assert.equal(directJunkInfo.exists, true);
    assert.equal(directJunkInfo.hasProjectMarker, false);
    assert.equal(directJunkInfo.hasDocumentContent, false);

    const directDocInfo = await inspectDiscoveryCwd(docWorkspaceReal);
    assert.equal(directDocInfo.exists, true);
    assert.equal(directDocInfo.hasProjectMarker, false);
    assert.equal(directDocInfo.hasDocumentContent, true);

    const studioRepoFake = `${fakeWsRoot}/studio-repo`;
    const studioSubFake = `${fakeWsRoot}/studio-repo/assets/cards/batch-1`;
    const coreRepoFake = `${fakeWsRoot}/core-app`;
    const coreSubFake = `${fakeWsRoot}/core-app/packages/ui/widgets`;
    const junkAssetFake = `${fakeWsRoot}/misc-out/ab-1`;
    const docWorkspaceFake = `${fakeWsRoot}/年度复盘`;
    const offlineDriveFake = "/Volumes/OfflineArchive/legacy-app";

    await writeFile(join(dir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [
        { id: "indie-lab", code: "LAB 01", name: "软件研发室", shortName: "软件研发", order: 1 },
        { id: "drama-studio", code: "STUDIO 02", name: "内容工坊", shortName: "内容工坊", order: 2 },
        { id: "global-pub", code: "GLOBAL 03", name: "发布增长部", shortName: "发布部", order: 3 },
        { id: "bounty-guild", code: "GUILD 04", name: "专项运维所", shortName: "专项所", order: 4 },
      ],
      topics: [
        {
          id: "core-app",
          domainId: "indie-lab",
          name: "核心应用",
          primaryCwd: coreRepoFake,
          cwdPrefixes: [coreRepoFake],
          keywords: ["core-app"],
          autoDiscovered: false,
          order: 1,
        },
        {
          id: "task-1",
          domainId: "indie-lab",
          name: "Task 1",
          primaryCwd: "/Users/alice/batch-run/jobs/task-1",
          cwdPrefixes: ["/Users/alice/batch-run/jobs/task-1"],
          keywords: ["task-1"],
          autoDiscovered: true,
          order: 2,
        },
        {
          id: "ab-1",
          domainId: "indie-lab",
          name: "Ab 1",
          primaryCwd: junkAssetFake,
          cwdPrefixes: [junkAssetFake],
          keywords: ["ab-1"],
          autoDiscovered: true,
          order: 3,
        },
        {
          id: "core-widgets",
          domainId: "indie-lab",
          name: "Widgets",
          primaryCwd: coreSubFake,
          cwdPrefixes: [coreSubFake],
          keywords: ["widgets"],
          autoDiscovered: true,
          order: 4,
        },
        {
          id: "annual-review",
          domainId: "bounty-guild",
          name: "年度复盘",
          primaryCwd: docWorkspaceFake,
          cwdPrefixes: [docWorkspaceFake],
          keywords: ["年度复盘"],
          autoDiscovered: true,
          order: 5,
        },
        {
          id: "offline-drive",
          domainId: "indie-lab",
          name: "离线归档项目",
          primaryCwd: offlineDriveFake,
          cwdPrefixes: [offlineDriveFake],
          keywords: ["legacy-app"],
          autoDiscovered: true,
          order: 6,
        },
      ],
    }), "utf8");

    const nowSec = Math.floor(Date.now() / 1000);
    const hub = createMockHub([
      { id: "codex:default:st1", provider: "codex", cwd: studioSubFake, title: "制作角色立绘卡片", updatedAt: nowSec - 40 },
      { id: "codex:default:co1", provider: "codex", cwd: coreSubFake, title: "调整组件状态", updatedAt: nowSec - 50 },
      { id: "codex:default:jk1", provider: "codex", cwd: junkAssetFake, title: "Use your built-in image generation tool (image_gen) to generate", updatedAt: nowSec - 20 },
      { id: "codex:default:jk2", provider: "codex", cwd: junkAssetFake, title: "Use your built-in image generation tool (image_gen) to generate", updatedAt: nowSec - 30 },
      { id: "codex:default:doc1", provider: "codex", cwd: docWorkspaceFake, title: "整理第三季度复盘结论", updatedAt: nowSec - 60 },
      { id: "codex:default:job1", provider: "codex", cwd: "/Users/alice/batch-run/jobs/task-3", title: "Use your built-in image generation tool (image_gen) to generate", updatedAt: nowSec - 10 },
    ]);

    const mapFakeToReal = (cwd) => (cwd.startsWith(`${fakeWsRoot}/`) ? join(realWsRoot, cwd.slice(fakeWsRoot.length + 1)) : cwd);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
      readRepoMetaImpl: (cwd) => readRepoMetadata(mapFakeToReal(cwd)),
      inspectDiscoveryCwdImpl: async (cwd) => {
        const info = await inspectDiscoveryCwd(mapFakeToReal(cwd));
        if (info.resolvedCwd) {
          const suffix = relative(realWsRoot, info.resolvedCwd);
          if (suffix && !suffix.startsWith("..") && !isAbsolute(suffix)) {
            return { ...info, resolvedCwd: `${fakeWsRoot}/${suffix.split(sep).join("/")}` };
          }
        }
        return info;
      },
    });

    const ov = await service.getOverview({ trigger: "view", locale: "zh-CN" });
    const topics = ov.domains.flatMap((d) => d.topics);

    assert.equal(topics.some((t) => t.id === "task-1"), false, "jobs/task-1 must be pruned");
    assert.equal(topics.some((t) => t.id === "ab-1" || t.primaryCwd === junkAssetFake), false, "markerless subagent image dir must be pruned and not re-discovered");
    assert.equal(topics.some((t) => t.id === "core-widgets" || t.primaryCwd === coreSubFake), false, "git subdir already covered by core-app must be pruned");
    assert.equal(topics.some((t) => t.primaryCwd === "/Users/alice/batch-run/jobs/task-3"), false, "jobs/task-3 must not be discovered");
    assert.equal(topics.some((t) => t.primaryCwd === studioSubFake), false, "git subdir must roll up to repo root");
    assert.equal(topics.some((t) => t.primaryCwd === studioRepoFake), true, "git repo root must be discovered once");
    assert.equal(topics.some((t) => t.id === "core-app"), true, "manual topic must stay");
    assert.equal(topics.some((t) => t.id === "annual-review"), true, "non-git document workspace must stay");
    assert.equal(topics.some((t) => t.id === "offline-drive"), true, "missing-on-disk non-blacklisted autoDiscovered topic must not be deleted");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("compactMemoryScope and archiveAndSummarizeTopic automatically compact bloated project cards via mock AI", async () => {
  const { MemoryVault, getSection, parseTable, writeMemoryConfig } = await import("../src/memory-vault.mjs");
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-compact-mem-"));
  try {
    const repoDir = join(dir, "repo");
    const dataDir = join(dir, "data");
    const vaultDir = join(dir, "vault");
    await Promise.all([
      mkdir(repoDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(vaultDir, { recursive: true }),
    ]);
    await writeMemoryConfig(dataDir, { vaultPath: vaultDir });
    await writeFile(join(dataDir, "mission-domains.json"), JSON.stringify({
      version: 3,
      domains: [{ id: "indie-lab", name: "软件研发室", shortName: "软件研发", order: 1 }],
      topics: [{
        id: "demo-line",
        domainId: "indie-lab",
        name: "示例产线",
        primaryCwd: repoDir,
        cwdPrefixes: [repoDir],
        keywords: ["示例"],
        yieldType: "growth",
        order: 1,
      }],
    }), "utf8");

    const vault = new MemoryVault(vaultDir);
    for (let i = 1; i <= 16; i += 1) {
      await vault.upsertFact("demo-line", `旧项_${i}`, `内容_${i}`, { source: "code" });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const hub = createMockHub([
      { id: "codex:default:stale-mem-1", provider: "codex", profileId: "default", cwd: repoDir, title: "整理配置", preview: "已完成", updatedAt: nowSec - 5 * 86400, live: false },
    ]);
    const service = new MissionOverviewService({
      hub,
      dataDir,
      env: { ...process.env, AC_MEMORY_VAULT: vaultDir },
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async ({ prompt }) => {
        if (String(prompt).includes("keepFacts")) {
          return {
            summary: "精简合并 16 条旧事实为 2 条核心事实",
            keepFacts: [
              { key: "核心配置", value: "已整合16条历史配置", source: "code" },
              { key: "当前进度", value: "完成归档整理", source: "agent", ttl: "14d" },
            ],
            dropFacts: [{ key: "旧项_1", reason: "已合并" }],
            keepDecisions: [],
            dropDecisions: [],
            promotedLessons: [],
          };
        }
        return {
          summary: "归档 1 条会话并保持主卡精简",
          facts: [],
          decisions: [],
          lessons: [],
          wip: [],
        };
      },
    });

    const executed = await service.archiveAndSummarizeTopic({ topicId: "demo-line", staleDays: 3, confirmOnly: false });
    assert.equal(executed.archivedCount, 1);
    assert.equal(executed.digest.memory?.compacted?.semantic?.applied, true);

    const card = await vault.read("项目/demo-line/demo-line.md");
    const rows = parseTable(getSection(card.body, "事实")).rows;
    assert.equal(rows.length, 2);

    // Non-slugified scope matches candidate card correctly
    for (let i = 1; i <= 16; i += 1) {
      await vault.upsertFact("area:自媒体 运营", `指标_${i}`, `数值_${i}`, { source: "code" });
    }
    const areaRes = await service.compactMemoryScope({ scope: "area:自媒体 运营", apply: true, includeSemantic: true });
    assert.equal(areaRes.semanticErrors, 0);
    assert.equal(areaRes.semantic?.applied, true);

    // AI failure surfaces structured error instead of silent null
    const failService = new MissionOverviewService({
      hub,
      dataDir,
      env: { ...process.env, AC_MEMORY_VAULT: vaultDir },
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => { throw new Error("mock ai timeout"); },
    });
    const failRes = await failService.compactMemoryScope({ scope: "demo-line", apply: true, forceSemantic: true });
    assert.equal(failRes.semanticErrors, 1);
    assert.equal(failRes.semantic?.applied, false);
    assert.match(failRes.semantic?.error || "", /mock ai timeout/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

test("3D inspector renders slim status-filtered list with collapsed details, hides 0-count subprojects, and avoids release stage mislabels", () => {
  assert.equal(inferStageTag({ title: "【后端】生产版本发布排查" }), "问题排查");
  assert.equal(inferStageTag({ title: "第08集视频剪辑与成片发布" }), "媒体·动效");

  const nowSec = Math.floor(Date.now() / 1000);
  const pendingThread = {
    id: "codex:default:p1",
    provider: "codex",
    profileId: "default",
    cwd: "/Users/alice/dev/app-a",
    title: "待确认权限工单",
    pendingCount: 1,
    live: false,
    updatedAt: nowSec - 300,
    stage: "媒体·动效",
    footprints: ["线上排查"],
  };
  const liveThread = {
    id: "claude:default:l1",
    provider: "claude",
    profileId: "default",
    cwd: "/Users/alice/dev/app-a",
    title: "运行中修复任务",
    pendingCount: 0,
    live: true,
    updatedAt: nowSec - 120,
    stage: "问题排查",
    footprints: ["语音助手"],
  };
  const recentDoneThread = {
    id: "antigravity:desktop:r1",
    provider: "antigravity",
    profileId: "desktop",
    cwd: "/Users/alice/dev/app-a",
    title: "新完成未继续会话",
    pendingCount: 0,
    live: false,
    updatedAt: nowSec - 60,
    stage: "研发",
  };
  const oldThread = {
    id: "codex:default:o1",
    provider: "codex",
    profileId: "default",
    cwd: "/Users/alice/dev/app-a",
    title: "较早普通会话",
    pendingCount: 0,
    live: false,
    updatedAt: nowSec - 10,
    stage: "研发",
    footprints: ["测试与CI"],
  };
  const recentCompletedByThread = new Map([
    [recentDoneThread.id, { status: "completed", summary: "ok", at: Date.now(), updatedAt: recentDoneThread.updatedAt }],
  ]);

  const topic = {
    id: "demo-app",
    domainId: "indie-lab",
    name: "示例产线",
    primaryCwd: "/Users/alice/dev/app-a",
    yieldType: "bounty",
    pipeline: { stageIndex: 2, stageLabel: "研发", readyToHarvest: false },
    subProjects: [
      { name: "app-a", cwd: "/Users/alice/dev/app-a", activeCount: 4, liveCount: 1, pendingCount: 1 },
      { name: "empty-sub", cwd: "/Users/alice/dev/empty-sub", activeCount: 0, liveCount: 0, pendingCount: 0 },
    ],
    activeThreads: [oldThread, recentDoneThread, liveThread, pendingThread],
    archivedThreads: [],
  };
  const overview = {
    domains: [{ id: "indie-lab", name: "软件研发室", shortName: "研发室", topics: [topic] }],
    topics: [topic],
    bossFocus: [],
    incubator: { eggs: [], chilled: [], totalActive: 0, chilledCount: 0 },
    unassignedActive: [],
    radar: { liveThreads: [liveThread], pendingThreads: [pendingThread], totalActiveCount: 4, driftedCount: 0, harvestReadyCount: 0 },
    meta: {},
  };

  const slimHud = renderTycoonHudHtml(overview, {
    selectedTopicId: "demo-app",
    inspectorMode: "topic",
    inspectorFilter: "focus",
    recentCompletedByThread,
  });

  assert.match(slimHud, /mo-inspector-filter-bar/);
  assert.doesNotMatch(slimHud, /empty-sub/, "empty subprojects must stay hidden in slim inspector");
  assert.doesNotMatch(slimHud, /mo-subprojects-bar/, "single active subproject needs no tab bar");
  assert.match(slimHud, /<details class="mo-inspector-details"[^>]*>/);
  assert.doesNotMatch(slimHud, /<details class="mo-inspector-details"[^>]*\sopen(?:\s|>)/);

  const listStart = slimHud.indexOf('<div class="mo-thread-list">');
  const detailsStart = slimHud.indexOf('<details class="mo-inspector-details"');
  const listSection = slimHud.slice(listStart, detailsStart);
  assert.doesNotMatch(listSection, /mo-stage-pill/, "compact inspector rows omit inline stage pills");
  assert.doesNotMatch(listSection, /曾改:/, "compact inspector rows omit inline footprint pills");

  const pIdx = listSection.indexOf("待确认权限工单");
  const lIdx = listSection.indexOf("运行中修复任务");
  const rIdx = listSection.indexOf("新完成未继续会话");
  const oIdx = listSection.indexOf("较早普通会话");
  assert.ok(pIdx !== -1 && lIdx !== -1 && rIdx !== -1 && oIdx !== -1);
  assert.ok(pIdx < lIdx && lIdx < rIdx && rIdx < oIdx, "attention threads must sort before normal threads");

  const liveHud = renderTycoonHudHtml(overview, {
    selectedTopicId: "demo-app",
    inspectorMode: "topic",
    inspectorFilter: "live",
    recentCompletedByThread,
  });
  const liveList = liveHud.slice(liveHud.indexOf('<div class="mo-thread-list">'), liveHud.indexOf('<details class="mo-inspector-details"'));
  assert.match(liveList, /运行中修复任务/);
  assert.match(liveList, /待确认权限工单/);
  assert.doesNotMatch(liveList, /较早普通会话/);

  // 2D overview card keeps full metadata layout intact
  const overview2d = renderMissionOverviewHtml(overview, { recentCompletedByThread });
  assert.match(overview2d, /曾改:线上排查/);
  assert.match(overview2d, /mo-stage-pill/);
  assert.match(overview2d, /empty-sub/);
});

test("Windows drive-letter casing and extended prefix variants collapse into a single auto-discovered topic", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-mo-wincase-"));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const hub = createMockHub([
      { id: "codex:default:w1", provider: "codex", profileId: "default", cwd: "e:\\dev\\video-assets", title: "视频资产梳理", updatedAt: nowSec - 30 },
      { id: "codex:default:w2", provider: "codex", profileId: "default", cwd: "E:\\dev\\video-assets\\", title: "原片索引检查", updatedAt: nowSec - 60 },
      { id: "codex:default:w3", provider: "codex", profileId: "default", cwd: "E:\\Dev\\Video-Assets", title: "音频轨道合并", updatedAt: nowSec - 90 },
      { id: "codex:default:w4", provider: "codex", profileId: "default", cwd: "\\\\?\\e:\\dev\\video-assets", title: "长路径转码验证", updatedAt: nowSec - 120 },
    ]);
    const service = new MissionOverviewService({
      hub,
      dataDir: dir,
      projectValuePath: join(dir, "none.json"),
      collectGitImpl: async () => null,
      runAiImpl: async () => null,
      inspectDiscoveryCwdImpl: async (cwd) => ({
        exists: true,
        resolvedCwd: cwd,
        isGitRepo: true,
        hasProjectMarker: true,
        hasDocumentContent: true,
      }),
    });

    const ov = await service.getOverview({ trigger: "view" });
    const topics = ov.domains.flatMap((d) => d.topics);
    assert.equal(topics.length, 1, `expected 1 deduplicated topic, got ${topics.map((t) => `${t.id}:${t.primaryCwd}`).join(", ")}`);
    assert.equal(topics[0].primaryCwd, "E:\\dev\\video-assets");
    assert.equal(topics[0].activeThreads.length, 4);
    assert.equal(ov.unassignedActive.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});
