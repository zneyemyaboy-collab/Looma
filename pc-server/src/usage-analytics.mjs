import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const USAGE_EVENTS_FILENAME = "usage-events.jsonl";
export const DEFAULT_RETENTION_DAYS = 60;
export const MAX_USAGE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_EVENTS = 100;
const DAY_MS = 86_400_000;
const MAX_DURATION_MS = 4 * 3_600_000;

export const KNOWN_UI_FEATURES = Object.freeze([
  { target: "inspector.open_thread", area: "inspector", label: "弹窗打开会话" },
  { target: "inspector.filter.focus", area: "inspector", label: "弹窗筛选：待跟进" },
  { target: "inspector.filter.live", area: "inspector", label: "弹窗筛选：运行中" },
  { target: "inspector.filter.recent", area: "inspector", label: "弹窗筛选：新完成" },
  { target: "inspector.filter.all", area: "inspector", label: "弹窗筛选：全部" },
  { target: "inspector.details", area: "inspector", label: "展开产线详情" },
  { target: "inspector.metrics_edit", area: "inspector", label: "数据与创收编辑" },
  { target: "inspector.metrics_sync", area: "inspector", label: "派单采数" },
  { target: "inspector.archive_digest", area: "inspector", label: "小精灵归档总结" },
  { target: "inspector.pod_search", area: "inspector", label: "并发工位组筛选" },
  { target: "inspector.pin_focus", area: "inspector", label: "置顶主线" },
  { target: "inspector.subproject", area: "inspector", label: "子项目切换" },
  { target: "inspector.archive_list", area: "inspector", label: "历史归档展开" },
  { target: "inspector.assign_topic", area: "inspector", label: "调整会话归属" },
  { target: "inspector.dispatch", area: "inspector", label: "弹窗定向派工" },
  { target: "inspector.new_thread", area: "inspector", label: "弹窗新建会话" },
  { target: "inspector.sprite", area: "inspector", label: "产线召唤小精灵" },
  { target: "tycoon.select_topic", area: "tycoon", label: "3D 打开项目弹窗" },
  { target: "tycoon.quest_toggle", area: "tycoon", label: "主线 Top 3 榜单" },
  { target: "tycoon.fly_harvest", area: "tycoon", label: "准收菜飞跃" },
  { target: "tycoon.fly_live", area: "tycoon", label: "运转员工巡视" },
  { target: "tycoon.fly_pending", area: "tycoon", label: "待拍板跳转" },
  { target: "tycoon.open_incubator", area: "tycoon", label: "灵感孵化温室" },
  { target: "tycoon.open_directory", area: "tycoon", label: "全园区目录" },
  { target: "tycoon.open_recent_done", area: "tycoon", label: "新完成未读面板" },
  { target: "tycoon.open_unassigned", area: "tycoon", label: "待归类面板" },
  { target: "tycoon.vis_toggle", area: "tycoon", label: "3D 画面视角开关" },
  { target: "tycoon.cam_room", area: "tycoon", label: "3D 厂区镜头切换" },
  { target: "tycoon.assistant_badge", area: "tycoon", label: "小精灵工单角标" },
  { target: "view.switch.tycoon3d", area: "navigation", label: "切到 3D 梦工厂" },
  { target: "view.switch.overview", area: "navigation", label: "切到 2D 概览" },
  { target: "view.switch.folders", area: "navigation", label: "切到列表视图" },
  { target: "topbar.voice", area: "topbar", label: "小精灵助手" },
  { target: "topbar.terminal", area: "topbar", label: "内置交互终端" },
  { target: "topbar.tts", area: "topbar", label: "朗读播报" },
  { target: "topbar.more.tasks", area: "topbar", label: "树状任务管理" },
  { target: "topbar.more.iq_bench", area: "topbar", label: "SVG 测智实验室" },
  { target: "topbar.more.automations", area: "topbar", label: "定时任务托管" },
  { target: "topbar.more.engine_connect", area: "topbar", label: "连接 AI 引擎" },
  { target: "topbar.more.update", area: "topbar", label: "版本与更新" },
  { target: "topbar.more.usage", area: "topbar", label: "使用习惯分析" },
  { target: "sidebar.new_thread", area: "sidebar", label: "侧栏新建会话" },
  { target: "sidebar.remote", area: "sidebar", label: "手机远程控制" },
  { target: "sidebar.batch_select", area: "sidebar", label: "批量多选" },
  { target: "composer.dispatch", area: "composer", label: "智能派单执行" },
  { target: "composer.turn_send", area: "composer", label: "对话发送指令" },
]);

const KNOWN_LABEL_BY_TARGET = new Map(KNOWN_UI_FEATURES.map((item) => [item.target, item.label]));

const ALLOWED_AREAS = new Set([
  "inspector",
  "tycoon",
  "navigation",
  "topbar",
  "sidebar",
  "composer",
  "board",
  "modal",
  "sprite",
  "general",
]);

const ALLOWED_META_KEYS = new Set(["mode", "filter", "provider", "outcome", "expanded", "count"]);

function cleanToken(raw, maxLen = 64, pattern = /^[a-z0-9._:-]+$/i) {
  const str = String(raw || "").trim().toLowerCase().slice(0, maxLen);
  if (!str || !pattern.test(str)) return "";
  return str;
}

function scrubPrivacyText(raw, maxLen = 40) {
  let str = String(raw || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!str) return "";
  str = str
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "")
    .replace(/~(?:\/[^\s"'`<>|;]+(?:\s+(?=[^\r\n"'`<>|;]*\/)[^\s"'`<>|;/]+)*)+/g, "")
    .replace(/(?:\/[^\s"'`<>|;]+(?:\s+(?=[^\r\n"'`<>|;]*\/)[^\s"'`<>|;/]+)*){2,}/g, "")
    .replace(/[A-Za-z]:\\(?:[^\\\r\n\t]+\\)+[^\s\\\r\n"'`<>|;]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return str.slice(0, maxLen);
}

export function sanitizeUsageEvent(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = cleanToken(raw.type, 64, /^[a-z0-9._-]+$/i);
  const target = cleanToken(raw.target || raw.type, 80, /^[a-z0-9._:-]+$/i);
  if (!type || !target) return null;

  const rawArea = cleanToken(raw.area || target.split(".")[0] || "general", 48, /^[a-z0-9_-]+$/i);
  const area = ALLOWED_AREAS.has(rawArea) ? rawArea : "general";

  let ts = Number(raw.ts);
  if (!Number.isFinite(ts) || ts <= 0) ts = nowMs;
  if (ts < 1e12 && ts > 1e9) ts *= 1000;
  ts = Math.round(ts);

  const view = cleanToken(raw.view || "unknown", 32, /^[a-z0-9._-]+$/i) || "unknown";
  const device = raw.device === "mobile" ? "mobile" : "desktop";
  const label = KNOWN_LABEL_BY_TARGET.get(target) || scrubPrivacyText(raw.label || target, 40);

  const out = { ts, type, area, target, label, view, device };

  if (raw.durationMs !== undefined && raw.durationMs !== null) {
    const dur = Math.round(Number(raw.durationMs));
    if (Number.isFinite(dur) && dur >= 0) {
      out.durationMs = Math.min(MAX_DURATION_MS, dur);
    }
  }

  if (raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)) {
    const cleanMeta = {};
    for (const key of ALLOWED_META_KEYS) {
      if (!Object.hasOwn(raw.meta, key)) continue;
      const val = raw.meta[key];
      if (typeof val === "boolean") {
        cleanMeta[key] = val;
      } else if (typeof val === "number" && Number.isFinite(val)) {
        cleanMeta[key] = Math.round(val * 100) / 100;
      } else if (typeof val === "string") {
        const cleanVal = scrubPrivacyText(val, 32);
        if (cleanVal) cleanMeta[key] = cleanVal;
      }
    }
    if (Object.keys(cleanMeta).length > 0) {
      out.meta = cleanMeta;
    }
  }

  return out;
}

function localDateKey(tsMs) {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function isLifecycleNoise(evt) {
  return evt.type === "view.dwell" || evt.type === "inspector.open" || evt.type === "inspector.close";
}

function buildAutoInsights({
  totalEvents,
  activeDays,
  topActions,
  byView,
  rareOrUnusedFeatures,
  inspectorFunnel,
  hourlyHistogram,
}) {
  if (!totalEvents) {
    return ["当前统计窗口内暂无操作记录；日常使用 RemoDeck 后，这里会自动汇总高频功能、3D 弹窗直达率和闲置功能。"];
  }
  const insights = [];
  if (topActions.length > 0) {
    const top1 = topActions[0];
    const topStr = topActions
      .slice(0, 3)
      .map((a) => `「${a.label || a.target}」(${a.count}次)`)
      .join("、");
    insights.push(`近 ${activeDays} 个活跃日共记录 ${totalEvents} 次操作，最高频入口为 ${topStr}。`);
    void top1;
  }

  const totalDwell = byView.reduce((sum, v) => sum + (v.dwellSec || 0), 0);
  if (totalDwell > 0 && byView.length > 0) {
    const mainView = [...byView].sort((a, b) => (b.dwellSec || 0) - (a.dwellSec || 0))[0];
    const pct = Math.round(((mainView.dwellSec || 0) / totalDwell) * 100);
    insights.push(`主阵地集中在「${mainView.view}」视图（占停留时长 ${pct}%）。`);
  }

  if (inspectorFunnel.opens >= 3) {
    const openN = inspectorFunnel.opens;
    const conv = inspectorFunnel.threadConversionRate;
    const emptyRate = Math.round((inspectorFunnel.closedWithoutAction / openN) * 100);
    if (conv < 40) {
      insights.push(`3D 项目弹窗打开 ${openN} 次，但直达会话仅 ${conv}%（空关 ${emptyRate}%），建议继续精简弹窗或默认聚焦「待跟进」。`);
    } else {
      insights.push(`3D 项目弹窗打开 ${openN} 次，点击会话直达率 ${conv}%（平均停留 ${inspectorFunnel.avgDurationSec} 秒）。`);
    }
  }

  const zeroFeatures = rareOrUnusedFeatures.filter((f) => f.count === 0);
  if (zeroFeatures.length > 0) {
    const sample = zeroFeatures.slice(0, 4).map((f) => f.label).join("、");
    insights.push(`共有 ${zeroFeatures.length} 项预设功能在窗口内零点击（如：${sample}），可考虑隐藏或折叠。`);
  }

  let peakHour = -1;
  let peakCount = 0;
  for (let h = 0; h < hourlyHistogram.length; h += 1) {
    if (hourlyHistogram[h] > peakCount) {
      peakCount = hourlyHistogram[h];
      peakHour = h;
    }
  }
  if (peakHour >= 0 && peakCount >= 3) {
    insights.push(`操作峰值时段在 ${String(peakHour).padStart(2, "0")}:00–${String(peakHour).padStart(2, "0")}:59（${peakCount} 次）。`);
  }

  return insights;
}

export function summarizeUsageEvents(
  events = [],
  {
    days = 14,
    nowMs = Date.now(),
    knownFeatures = KNOWN_UI_FEATURES,
    filePath = "",
    fileBytes = 0,
    enabled = true,
    totalEventsAllTime = null,
  } = {},
) {
  const windowDays = Math.max(1, Math.min(365, Math.round(Number(days) || 14)));
  const cutoffMs = nowMs - windowDays * DAY_MS;
  const allList = Array.isArray(events) ? events : [];
  const filtered = allList
    .filter((e) => e && Number(e.ts) >= cutoffMs)
    .sort((a, b) => Number(a.ts) - Number(b.ts));

  const areaCounts = new Map();
  const actionMap = new Map();
  const targetCounts = new Map();
  const viewStats = new Map();
  const dailyMap = new Map();
  const hourlyHistogram = Array.from({ length: 24 }, () => 0);
  const deviceSplit = { desktop: 0, mobile: 0 };

  let inspectorOpens = 0;
  let inspectorCloses = 0;
  let closedThreadOpen = 0;
  let closedAction = 0;
  let closedEmpty = 0;
  let closedDurationSumMs = 0;
  let closedDurationCount = 0;
  const filterClicks = { focus: 0, live: 0, recent: 0, all: 0 };

  for (const evt of filtered) {
    const ts = Number(evt.ts) || nowMs;
    const dKey = localDateKey(ts);
    if (dKey) dailyMap.set(dKey, (dailyMap.get(dKey) || 0) + 1);

    const hr = new Date(ts).getHours();
    if (hr >= 0 && hr < 24) hourlyHistogram[hr] += 1;

    if (evt.device === "mobile") deviceSplit.mobile += 1;
    else deviceSplit.desktop += 1;

    const viewKey = evt.view || "unknown";
    if (!viewStats.has(viewKey)) {
      viewStats.set(viewKey, { view: viewKey, switches: 0, dwellMs: 0, events: 0 });
    }
    const vs = viewStats.get(viewKey);
    vs.events += 1;
    if (evt.type === "view.dwell") {
      vs.dwellMs += Number(evt.durationMs) || 0;
    } else if (evt.type === "view.switch") {
      vs.switches += 1;
    }

    if (evt.type === "inspector.open") {
      inspectorOpens += 1;
    } else if (evt.type === "inspector.close") {
      inspectorCloses += 1;
      const outcome = String(evt.meta?.outcome || "empty");
      if (outcome === "thread_open") closedThreadOpen += 1;
      else if (outcome === "action") closedAction += 1;
      else closedEmpty += 1;
      if (Number(evt.durationMs) > 0) {
        closedDurationSumMs += Number(evt.durationMs);
        closedDurationCount += 1;
      }
    }

    if (evt.target === "inspector.filter.focus") filterClicks.focus += 1;
    else if (evt.target === "inspector.filter.live") filterClicks.live += 1;
    else if (evt.target === "inspector.filter.recent") filterClicks.recent += 1;
    else if (evt.target === "inspector.filter.all") filterClicks.all += 1;

    if (!isLifecycleNoise(evt)) {
      areaCounts.set(evt.area, (areaCounts.get(evt.area) || 0) + 1);
      targetCounts.set(evt.target, (targetCounts.get(evt.target) || 0) + 1);
      const prev = actionMap.get(evt.target);
      if (prev) {
        prev.count += 1;
        prev.lastAt = Math.max(prev.lastAt, ts);
        if (!prev.label && evt.label) prev.label = evt.label;
      } else {
        actionMap.set(evt.target, {
          target: evt.target,
          area: evt.area,
          label: evt.label || evt.target,
          count: 1,
          lastAt: ts,
        });
      }
    }
  }

  const totalActionEvents = [...actionMap.values()].reduce((s, a) => s + a.count, 0);
  const byArea = [...areaCounts.entries()]
    .map(([area, count]) => ({
      area,
      count,
      share: totalActionEvents > 0 ? Math.round((count / totalActionEvents) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));

  const totalDwellMs = [...viewStats.values()].reduce((s, v) => s + v.dwellMs, 0);
  const byView = [...viewStats.values()]
    .map((v) => ({
      view: v.view,
      switches: v.switches,
      events: v.events,
      dwellSec: Math.round(v.dwellMs / 1000),
      share: totalDwellMs > 0 ? Math.round((v.dwellMs / totalDwellMs) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.dwellSec - a.dwellSec || b.events - a.events);

  const topActions = [...actionMap.values()]
    .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
    .slice(0, 20);

  const rareOrUnusedFeatures = (Array.isArray(knownFeatures) ? knownFeatures : [])
    .map((feat) => ({
      target: feat.target,
      area: feat.area,
      label: feat.label,
      count: targetCounts.get(feat.target) || 0,
    }))
    .filter((f) => f.count <= 2)
    .sort((a, b) => a.count - b.count || a.area.localeCompare(b.area));

  // Fallback for open sessions without a matching close event yet
  const openedThreadCount = inspectorCloses > 0
    ? closedThreadOpen
    : Math.min(inspectorOpens, targetCounts.get("inspector.open_thread") || 0);
  const dispatchedOrNewCount = inspectorCloses > 0
    ? closedAction
    : Math.min(
        Math.max(0, inspectorOpens - openedThreadCount),
        (targetCounts.get("inspector.dispatch") || 0)
          + (targetCounts.get("inspector.new_thread") || 0)
          + (targetCounts.get("inspector.sprite") || 0),
      );
  const expandedDetailsCount = targetCounts.get("inspector.details") || 0;
  const closedWithoutAction = inspectorCloses > 0
    ? closedEmpty
    : Math.max(0, inspectorOpens - openedThreadCount - dispatchedOrNewCount);

  const inspectorFunnel = {
    opens: inspectorOpens,
    closes: inspectorCloses,
    openedThread: openedThreadCount,
    dispatchedOrNew: dispatchedOrNewCount,
    expandedDetails: expandedDetailsCount,
    closedWithoutAction,
    threadConversionRate: inspectorOpens > 0
      ? Math.round((openedThreadCount / inspectorOpens) * 1000) / 10
      : 0,
    actionConversionRate: inspectorOpens > 0
      ? Math.round(((openedThreadCount + dispatchedOrNewCount) / inspectorOpens) * 1000) / 10
      : 0,
    avgDurationSec: closedDurationCount > 0
      ? Math.round((closedDurationSumMs / closedDurationCount / 1000) * 10) / 10
      : 0,
    filterClicks,
  };

  const transitionCounts = new Map();
  let prevAction = null;
  for (const evt of filtered) {
    if (isLifecycleNoise(evt)) continue;
    if (prevAction && prevAction.target !== evt.target && (evt.ts - prevAction.ts) <= 5 * 60_000) {
      const key = `${prevAction.target}=>${evt.target}`;
      const cur = transitionCounts.get(key);
      if (cur) {
        cur.count += 1;
      } else {
        transitionCounts.set(key, {
          from: prevAction.target,
          fromLabel: prevAction.label || prevAction.target,
          to: evt.target,
          toLabel: evt.label || evt.target,
          count: 1,
        });
      }
    }
    prevAction = evt;
  }
  const topTransitions = [...transitionCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const dailyCounts = [...dailyMap.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const activeDays = dailyCounts.length;
  const totalEvents = filtered.length;

  const autoInsights = buildAutoInsights({
    totalEvents,
    activeDays,
    topActions,
    byView,
    rareOrUnusedFeatures,
    inspectorFunnel,
    hourlyHistogram,
  });

  return {
    windowDays,
    generatedAt: nowMs,
    enabled: Boolean(enabled),
    filePath,
    fileBytes,
    totalEventsAllTime: totalEventsAllTime === null ? allList.length : totalEventsAllTime,
    totalEvents,
    totalActionEvents,
    activeDays,
    firstEventAt: filtered[0]?.ts || null,
    lastEventAt: filtered[filtered.length - 1]?.ts || null,
    byArea,
    byView,
    topActions,
    rareOrUnusedFeatures,
    inspectorFunnel,
    hourlyHistogram,
    dailyCounts,
    deviceSplit,
    topTransitions,
    autoInsights,
  };
}

export function formatUsageSummaryText(summary = {}) {
  const lines = [];
  lines.push(`# RemoDeck 本机操作埋点摘要（最近 ${summary.windowDays || 14} 天）`);
  lines.push(`- 采集开关：${summary.enabled === false ? "已关闭" : "已开启"}`);
  lines.push(`- 窗口事件：${summary.totalEvents || 0} 条（有效操作 ${summary.totalActionEvents || 0} 次 · 活跃 ${summary.activeDays || 0} 天 · 历史累计 ${summary.totalEventsAllTime || 0} 条）`);
  if (summary.filePath) {
    lines.push(`- 本地存储：${summary.filePath}（${Math.round(((summary.fileBytes || 0) / 1024) * 10) / 10} KB）`);
  }

  if (Array.isArray(summary.autoInsights) && summary.autoInsights.length) {
    lines.push("", "## 自动洞察");
    for (const item of summary.autoInsights) {
      lines.push(`- ${item}`);
    }
  }

  if (summary.inspectorFunnel) {
    const f = summary.inspectorFunnel;
    lines.push("", "## 3D 项目弹窗漏斗");
    lines.push(`- 打开次数：${f.opens} | 点进会话：${f.openedThread}（${f.threadConversionRate}%） | 派工/新建：${f.dispatchedOrNew} | 展开产线详情：${f.expandedDetails} | 未操作关闭：${f.closedWithoutAction} | 平均停留：${f.avgDurationSec} 秒`);
  }

  if (Array.isArray(summary.topActions) && summary.topActions.length) {
    lines.push("", "## 高频入口 Top 10");
    for (const a of summary.topActions.slice(0, 10)) {
      lines.push(`- ${a.label} (${a.target})：${a.count} 次`);
    }
  }

  if (Array.isArray(summary.rareOrUnusedFeatures) && summary.rareOrUnusedFeatures.length) {
    const zero = summary.rareOrUnusedFeatures.filter((f) => f.count === 0);
    lines.push("", `## 零点击 / 低频功能（共 ${summary.rareOrUnusedFeatures.length} 项，其中零点击 ${zero.length} 项）`);
    for (const f of summary.rareOrUnusedFeatures.slice(0, 15)) {
      lines.push(`- ${f.label} (${f.target})：${f.count} 次`);
    }
  }

  if (Array.isArray(summary.byView) && summary.byView.length) {
    lines.push("", "## 视图分布");
    for (const v of summary.byView) {
      lines.push(`- ${v.view}：停留 ${v.dwellSec}s（${v.share}%），切换 ${v.switches} 次`);
    }
  }

  return lines.join("\n");
}

export class UsageAnalyticsStore {
  #dataDir;
  #retentionDays;
  #maxFileBytes;
  #nowFn;
  #isEnabled;
  #writeChain = Promise.resolve();
  #recordsSincePrune = 0;

  constructor({
    dataDir = "",
    retentionDays = DEFAULT_RETENTION_DAYS,
    maxFileBytes = MAX_USAGE_FILE_BYTES,
    nowFn = () => Date.now(),
    isEnabled = () => true,
  } = {}) {
    this.#dataDir = String(dataDir || "").trim();
    this.#retentionDays = Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS);
    this.#maxFileBytes = Math.max(64 * 1024, Number(maxFileBytes) || MAX_USAGE_FILE_BYTES);
    this.#nowFn = nowFn;
    this.#isEnabled = isEnabled;
  }

  get filePath() {
    return this.#dataDir ? resolve(this.#dataDir, USAGE_EVENTS_FILENAME) : "";
  }

  get enabled() {
    return Boolean(this.#isEnabled?.() !== false);
  }

  async #enqueue(fn) {
    const run = this.#writeChain.then(fn, fn);
    this.#writeChain = run.catch(() => {});
    return run;
  }

  async recordBatch(rawEvents = []) {
    if (!this.enabled) return { accepted: 0, disabled: true };
    if (!this.filePath) return { accepted: 0, disabled: false };
    const list = Array.isArray(rawEvents) ? rawEvents.slice(0, MAX_BATCH_EVENTS) : [];
    const nowMs = this.#nowFn();
    const cleaned = [];
    for (const item of list) {
      const sanitized = sanitizeUsageEvent(item, nowMs);
      if (sanitized) cleaned.push(sanitized);
    }
    if (!cleaned.length) return { accepted: 0, disabled: false };

    const lines = `${cleaned.map((e) => JSON.stringify(e)).join("\n")}\n`;
    let shouldPrune = false;
    await this.#enqueue(async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      await writeFile(this.filePath, lines, { encoding: "utf8", mode: 0o600, flag: "a" });
      this.#recordsSincePrune += cleaned.length;
      if (this.#recordsSincePrune >= 500) {
        shouldPrune = true;
      } else {
        const st = await stat(this.filePath).catch(() => null);
        if (st && st.size > this.#maxFileBytes) shouldPrune = true;
      }
    });

    if (shouldPrune) {
      await this.pruneIfNeeded().catch(() => {});
    }
    return { accepted: cleaned.length, disabled: false };
  }

  async readAllEvents() {
    if (!this.filePath) return { events: [], fileBytes: 0 };
    const st = await stat(this.filePath).catch(() => null);
    if (!st?.isFile()) return { events: [], fileBytes: 0 };
    const text = await readFile(this.filePath, "utf8").catch(() => "");
    if (!text) return { events: [], fileBytes: st.size };
    const events = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && Number.isFinite(Number(parsed.ts))) {
          events.push(parsed);
        }
      } catch {
        // Ignore truncated or corrupted line
      }
    }
    return { events, fileBytes: st.size };
  }

  async getSummary({ days = 14 } = {}) {
    const { events, fileBytes } = await this.readAllEvents();
    return summarizeUsageEvents(events, {
      days,
      nowMs: this.#nowFn(),
      knownFeatures: KNOWN_UI_FEATURES,
      filePath: this.filePath,
      fileBytes,
      enabled: this.enabled,
      totalEventsAllTime: events.length,
    });
  }

  async listEvents({ days = 7, limit = 200, area = "", type = "" } = {}) {
    const { events, fileBytes } = await this.readAllEvents();
    const safeDays = Math.max(1, Math.min(365, Math.round(Number(days) || 7)));
    const safeLimit = Math.max(1, Math.min(1000, Math.round(Number(limit) || 200)));
    const cutoffMs = this.#nowFn() - safeDays * DAY_MS;
    const cleanArea = cleanToken(area, 48, /^[a-z0-9_-]+$/i);
    const cleanType = cleanToken(type, 64, /^[a-z0-9._-]+$/i);

    const matched = events.filter((evt) => {
      if (Number(evt.ts) < cutoffMs) return false;
      if (cleanArea && evt.area !== cleanArea) return false;
      if (cleanType && evt.type !== cleanType) return false;
      return true;
    });
    matched.sort((a, b) => Number(b.ts) - Number(a.ts));
    return {
      totalMatched: matched.length,
      filePath: this.filePath,
      fileBytes,
      events: matched.slice(0, safeLimit),
    };
  }

  async clear() {
    if (!this.filePath) return { ok: true };
    await this.#enqueue(async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(tmpPath, "", { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, this.filePath);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      this.#recordsSincePrune = 0;
    });
    return { ok: true };
  }

  async pruneIfNeeded({ force = false } = {}) {
    if (!this.filePath) return { pruned: 0 };
    return this.#enqueue(async () => {
      const { events, fileBytes } = await this.readAllEvents();
      if (!events.length) {
        this.#recordsSincePrune = 0;
        return { pruned: 0 };
      }
      const cutoffMs = this.#nowFn() - this.#retentionDays * DAY_MS;
      let kept = events.filter((evt) => Number(evt.ts) >= cutoffMs);
      let dropped = events.length - kept.length;

      if (kept.length > 50_000) {
        const cap = 40_000;
        dropped += kept.length - cap;
        kept = kept.slice(kept.length - cap);
      }

      let serialized = kept.map((e) => `${JSON.stringify(e)}\n`);
      let serializedBytes = serialized.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8"), 0);
      const targetBytes = Math.floor(this.#maxFileBytes * 0.8);
      if (fileBytes > this.#maxFileBytes || serializedBytes > this.#maxFileBytes) {
        while (serialized.length > 0 && serializedBytes > targetBytes) {
          const removedLine = serialized.shift();
          kept.shift();
          dropped += 1;
          serializedBytes -= Buffer.byteLength(removedLine, "utf8");
        }
      }

      this.#recordsSincePrune = 0;
      if (!force && dropped <= 0 && fileBytes <= this.#maxFileBytes) {
        return { pruned: 0 };
      }

      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const body = serialized.join("");
      const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, this.filePath);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      return { pruned: dropped };
    });
  }
}
