import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import {
  formatUsageSummaryText,
  KNOWN_UI_FEATURES,
  sanitizeUsageEvent,
  summarizeUsageEvents,
  UsageAnalyticsStore,
} from "../src/usage-analytics.mjs";
import { classifyClickElement, createUsageTracker } from "../public/usage-tracker.js";
import { buildUsageAgentPrompt, renderUsageModalHtml } from "../public/usage-modal.js";

const execFileAsync = promisify(execFile);

test("sanitizeUsageEvent enforces strict schema whitelist and strips privacy leaks", () => {
  const now = 1_796_200_000_000;
  const cleaned = sanitizeUsageEvent({
    ts: now,
    type: "ui.click",
    area: "inspector",
    target: "inspector.open_thread",
    label: "打开 /Users/alice/dev/secret 和 https://example.com alice@example.com",
    view: "tycoon3d",
    device: "desktop",
    durationMs: 4200,
    promptText: "MUST BE DROPPED",
    threadTitle: "SECRET TITLE",
    cwd: "/Users/alice/private",
    meta: {
      filter: "live",
      outcome: "thread_open",
      extraSecret: "DROP ME",
    },
  }, now);

  assert.ok(cleaned);
  assert.equal(cleaned.type, "ui.click");
  assert.equal(cleaned.area, "inspector");
  assert.equal(cleaned.target, "inspector.open_thread");
  assert.equal(cleaned.promptText, undefined);
  assert.equal(cleaned.threadTitle, undefined);
  assert.equal(cleaned.cwd, undefined);
  assert.equal(cleaned.meta.extraSecret, undefined);
  assert.equal(cleaned.meta.filter, "live");
  assert.doesNotMatch(cleaned.label, /\/Users\/alice|example\.com|alice@/);

  assert.equal(sanitizeUsageEvent({ type: "bad event!", target: "x" }), null);
  assert.equal(sanitizeUsageEvent(null), null);
});

test("UsageAnalyticsStore records, summarizes funnel/unused features, prunes retention, and clears", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-usage-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let nowMs = 1_796_200_000_000;
  const store = new UsageAnalyticsStore({
    dataDir: dir,
    retentionDays: 30,
    nowFn: () => nowMs,
  });

  const staleTs = nowMs - 45 * 86_400_000;
  const recentTs = nowMs - 3600_000;
  await store.recordBatch([
    { ts: staleTs, type: "ui.click", area: "topbar", target: "topbar.terminal", label: "内置交互终端", view: "chat" },
    { ts: recentTs, type: "inspector.open", area: "inspector", target: "inspector.open", label: "打开弹窗", view: "tycoon3d", meta: { mode: "topic" } },
    { ts: recentTs + 1000, type: "ui.click", area: "inspector", target: "inspector.filter.live", label: "弹窗筛选：运行中", view: "tycoon3d", meta: { filter: "live" } },
    { ts: recentTs + 3000, type: "ui.click", area: "inspector", target: "inspector.open_thread", label: "弹窗打开会话", view: "tycoon3d" },
    { ts: recentTs + 3100, type: "inspector.close", area: "inspector", target: "inspector.close", label: "关闭弹窗", view: "tycoon3d", durationMs: 3100, meta: { outcome: "thread_open", mode: "topic" } },
    { ts: recentTs + 10_000, type: "inspector.open", area: "inspector", target: "inspector.open", label: "打开弹窗", view: "tycoon3d", meta: { mode: "topic" } },
    { ts: recentTs + 15_000, type: "inspector.close", area: "inspector", target: "inspector.close", label: "关闭弹窗", view: "tycoon3d", durationMs: 5000, meta: { outcome: "empty", mode: "topic" } },
    { ts: recentTs + 20_000, type: "view.dwell", area: "navigation", target: "view.dwell.tycoon3d", label: "停留 3D", view: "tycoon3d", durationMs: 120_000 },
  ]);

  const summary = await store.getSummary({ days: 14 });
  assert.equal(summary.totalEvents, 7);
  assert.equal(summary.totalEventsAllTime, 8);
  assert.equal(summary.inspectorFunnel.opens, 2);
  assert.equal(summary.inspectorFunnel.openedThread, 1);
  assert.equal(summary.inspectorFunnel.closedWithoutAction, 1);
  assert.equal(summary.inspectorFunnel.threadConversionRate, 50);
  assert.equal(summary.inspectorFunnel.filterClicks.live, 1);
  assert.equal(summary.byView[0].view, "tycoon3d");
  assert.equal(summary.byView[0].dwellSec, 120);
  assert.ok(summary.rareOrUnusedFeatures.some((f) => f.target === "inspector.metrics_edit" && f.count === 0));
  assert.ok(summary.autoInsights.length >= 2);
  assert.match(formatUsageSummaryText(summary), /3D 项目弹窗漏斗/);

  const pruneRes = await store.pruneIfNeeded({ force: true });
  assert.equal(pruneRes.pruned, 1);
  const listed = await store.listEvents({ days: 14, area: "inspector" });
  assert.equal(listed.events.length, 6);

  await store.clear();
  const afterClear = await store.getSummary({ days: 14 });
  assert.equal(afterClear.totalEvents, 0);
});

test("frontend usage-tracker classifies clicks and tracks inspector conversion & view dwell", async () => {
  const sentBatches = [];
  let nowMs = 1_796_200_000_000;
  const tracker = createUsageTracker({
    getView: () => "tycoon3d",
    nowFn: () => nowMs,
    flushDelayMs: 0,
    sendBatch: async (batch) => {
      sentBatches.push(batch);
    },
  });

  const makeEl = ({ id = "", dataset = {}, closestMatch = null, classes = [] } = {}) => ({
    id,
    dataset,
    classList: { contains: (c) => classes.includes(c) },
    closest(sel) {
      if (sel.includes("tycoon-hud-inspector")) return closestMatch === "inspector" ? {} : null;
      return this;
    },
    parentElement: null,
  });

  const filterMeta = classifyClickElement(makeEl({ dataset: { tycoonInspectorFilter: "recent" } }));
  assert.equal(filterMeta.target, "inspector.filter.recent");

  const threadInInspector = classifyClickElement(makeEl({
    dataset: { boardOpenThread: "codex:default:abc" },
    closestMatch: "inspector",
  }));
  assert.equal(threadInInspector.target, "inspector.open_thread");

  const topbarBtn = classifyClickElement(makeEl({ id: "openUsageModalBtn" }));
  assert.equal(topbarBtn.target, "topbar.more.usage");

  tracker.syncView("tycoon3d");
  tracker.syncInspector({ open: true, mode: "topic", key: "demo-topic" });
  nowMs += 4000;
  tracker.trackClick(makeEl({ dataset: { boardOpenThread: "codex:default:abc" }, closestMatch: "inspector" }));
  tracker.syncInspector({ open: false });
  nowMs += 6000;
  tracker.syncView("chat");
  await tracker.flush();

  const all = sentBatches.flat();
  const closeEvt = all.find((e) => e.type === "inspector.close");
  assert.ok(closeEvt);
  assert.equal(closeEvt.meta.outcome, "thread_open");
  assert.equal(closeEvt.durationMs, 4000);
  const dwellEvt = all.find((e) => e.type === "view.dwell");
  assert.ok(dwellEvt);
  assert.equal(dwellEvt.durationMs, 10_000);
});

test("usage-modal renders summary, unused features, and agent analysis prompt", () => {
  const prompt = buildUsageAgentPrompt({ days: 30 });
  assert.match(prompt, /remodeck usage summary --days 30 --json/);

  const summary = summarizeUsageEvents([
    { ts: Date.now() - 1000, type: "ui.click", area: "inspector", target: "inspector.open_thread", label: "弹窗打开会话", view: "tycoon3d", device: "desktop" },
  ], { knownFeatures: KNOWN_UI_FEATURES });

  const html = renderUsageModalHtml(summary, { days: 14, enabled: true });
  assert.match(html, /一键让 Agent 分析我的习惯/);
  assert.match(html, /弹窗打开会话/);
  assert.match(html, /数据与创收编辑/);
  assert.match(html, /localUsageTrackingToggle/);
});

test("HTTP /api/usage/* endpoints, settings toggle, and ac-usage CLI work end-to-end", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-usage-http-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex");
  await Promise.all([mkdir(dataDir), mkdir(codexHome)]);

  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    HOME: root,
    USERPROFILE: root,
    AC_MEMORY_VAULT: "",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: codexHome }]),
  };

  const provider = new CodexProvider({ env });
  const srv = await createAgentControlServer({
    host: "127.0.0.1",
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

  const postRes = await fetch(`${srv.url}/api/usage/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      events: [
        { type: "ui.click", area: "tycoon", target: "tycoon.select_topic", label: "3D 打开项目弹窗", view: "tycoon3d" },
        { type: "ui.click", area: "inspector", target: "inspector.open_thread", label: "弹窗打开会话", view: "tycoon3d" },
      ],
    }),
  });
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.accepted, 2);

  const sumRes = await fetch(`${srv.url}/api/usage/summary?days=14`);
  const sumJson = await sumRes.json();
  assert.equal(sumJson.ok, true);
  assert.equal(sumJson.totalEvents, 2);
  assert.equal(sumJson.enabled, true);

  const listRes = await fetch(`${srv.url}/api/usage/events?days=7&limit=10`);
  const listJson = await listRes.json();
  assert.equal(listJson.events.length, 2);

  // Offline CLI reads same dataDir cleanly
  const cliPath = fileURLToPath(new URL("../scripts/ac-usage.mjs", import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "summary",
    "--days",
    "14",
    "--json",
    "--data-dir",
    dataDir,
  ], { env });
  const cliSummary = JSON.parse(stdout);
  assert.equal(cliSummary.totalEvents, 2);

  // Disabling localUsageTracking stops accepting new events
  const setOff = await fetch(`${srv.url}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ localUsageTracking: false }),
  });
  assert.equal((await setOff.json()).settings.localUsageTracking, false);

  const postDisabled = await fetch(`${srv.url}/api/usage/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      events: [{ type: "ui.click", area: "topbar", target: "topbar.terminal", view: "chat" }],
    }),
  });
  const disabledJson = await postDisabled.json();
  assert.equal(disabledJson.accepted, 0);
  assert.equal(disabledJson.disabled, true);

  // Clear deletes stored events
  const clearRes = await fetch(`${srv.url}/api/usage/clear`, { method: "POST" });
  assert.equal((await clearRes.json()).ok, true);
  const afterClear = await (await fetch(`${srv.url}/api/usage/summary?days=14`)).json();
  assert.equal(afterClear.totalEvents, 0);
});
