const INTERACTIVE_SELECTOR = "button, a, summary, [role='button'], [role='tab']";

function detectDeviceType() {
  if (typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth <= 780) {
    return "mobile";
  }
  return "desktop";
}

function classifyByDataset(el) {
  const ds = el?.dataset || {};
  if (ds.usageTarget) {
    return {
      type: "ui.click",
      area: ds.usageArea || ds.usageTarget.split(".")[0] || "general",
      target: ds.usageTarget,
      label: ds.usageLabel || ds.usageTarget,
    };
  }
  if ("boardOpenThread" in ds) {
    const inInspector = Boolean(el.closest?.(".tycoon-hud-inspector"));
    return {
      type: "ui.click",
      area: inInspector ? "inspector" : "board",
      target: inInspector ? "inspector.open_thread" : "board.open_thread",
      label: inInspector ? "弹窗打开会话" : "看板打开会话",
    };
  }
  if ("tycoonInspectorFilter" in ds) {
    const f = String(ds.tycoonInspectorFilter || "focus").toLowerCase();
    const labelMap = {
      focus: "弹窗筛选：待跟进",
      live: "弹窗筛选：运行中",
      recent: "弹窗筛选：新完成",
      all: "弹窗筛选：全部",
    };
    return {
      type: "ui.click",
      area: "inspector",
      target: `inspector.filter.${f}`,
      label: labelMap[f] || "弹窗筛选",
      meta: { filter: f },
    };
  }
  if ("moInspectorDetails" in ds || el.closest?.("[data-mo-inspector-details] > summary")) {
    const detailsEl = el.closest?.("[data-mo-inspector-details]");
    const willOpen = detailsEl ? !detailsEl.hasAttribute?.("open") : true;
    return {
      type: "ui.click",
      area: "inspector",
      target: "inspector.details",
      label: "展开产线详情",
      meta: { expanded: willOpen },
    };
  }
  if ("moToggleMetricsEdit" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.metrics_edit", label: "数据与创收编辑" };
  }
  if ("moQuickDispatchTopic" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.metrics_sync", label: "派单采数" };
  }
  if ("spriteArchiveTopic" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.archive_digest", label: "小精灵归档总结" };
  }
  if ("moPodSearch" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.pod_search", label: "并发工位组筛选" };
  }
  if ("moToggleFocus" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.pin_focus", label: "置顶主线" };
  }
  if ("moSelectSubproject" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.subproject", label: "子项目切换" };
  }
  if ("moToggleArchive" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.archive_list", label: "历史归档展开" };
  }
  if ("moToggleAssign" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.assign_topic", label: "调整会话归属" };
  }
  if ("moSelectDispatchTopic" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.dispatch", label: "弹窗定向派工" };
  }
  if ("newInCwd" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.new_thread", label: "弹窗新建会话" };
  }
  if ("spriteSummonTopic" in ds) {
    return { type: "ui.click", area: "inspector", target: "inspector.sprite", label: "产线召唤小精灵" };
  }
  if ("tycoonSelectTopic" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.select_topic", label: "3D 打开项目弹窗" };
  }
  if ("tycoonToggleQuest" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.quest_toggle", label: "主线 Top 3 榜单" };
  }
  if ("tycoonFlyHarvest" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.fly_harvest", label: "准收菜飞跃" };
  }
  if ("tycoonFlyLive" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.fly_live", label: "运转员工巡视" };
  }
  if ("tycoonFlyPending" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.fly_pending", label: "待拍板跳转" };
  }
  if ("tycoonOpenIncubator" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.open_incubator", label: "灵感孵化温室" };
  }
  if ("tycoonOpenDirectory" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.open_directory", label: "全园区目录" };
  }
  if ("tycoonOpenRecentDone" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.open_recent_done", label: "新完成未读面板" };
  }
  if ("tycoonOpenUnassigned" in ds) {
    return { type: "ui.click", area: "tycoon", target: "tycoon.open_unassigned", label: "待归类面板" };
  }
  if ("tycoonToggleVis" in ds) {
    return {
      type: "ui.click",
      area: "tycoon",
      target: "tycoon.vis_toggle",
      label: "3D 画面视角开关",
      meta: { mode: String(ds.tycoonToggleVis || "").slice(0, 20) },
    };
  }
  if ("tycoonCamRoom" in ds) {
    return {
      type: "ui.click",
      area: "tycoon",
      target: "tycoon.cam_room",
      label: "3D 厂区镜头切换",
      meta: { mode: String(ds.tycoonCamRoom || "").slice(0, 24) },
    };
  }
  if ("assistantBadge" in ds) {
    return {
      type: "ui.click",
      area: "tycoon",
      target: "tycoon.assistant_badge",
      label: "小精灵工单角标",
      meta: { mode: String(ds.assistantBadge || "").slice(0, 16) },
    };
  }
  if ("boardViewMode" in ds) {
    const mode = String(ds.boardViewMode || "tycoon3d").toLowerCase();
    const labelMap = {
      tycoon3d: "切到 3D 梦工厂",
      overview: "切到 2D 概览",
      folders: "切到列表视图",
    };
    return {
      type: "view.switch",
      area: "navigation",
      target: `view.switch.${mode}`,
      label: labelMap[mode] || "切换视图",
      meta: { mode },
    };
  }
  if ("provider" in ds && el.classList?.contains?.("provider-tab")) {
    return {
      type: "ui.click",
      area: "sidebar",
      target: "sidebar.provider_filter",
      label: "侧栏筛选引擎",
      meta: { provider: String(ds.provider || "all").slice(0, 20) },
    };
  }
  if ("moAction" in ds) {
    const act = String(ds.moAction || "action").toLowerCase();
    return {
      type: "ui.click",
      area: "board",
      target: `board.mo.${act}`,
      label: `总控动作：${act}`,
    };
  }
  if ("boardAction" in ds) {
    const act = String(ds.boardAction || "action").toLowerCase();
    return {
      type: "ui.click",
      area: "board",
      target: `board.action.${act}`,
      label: `看板动作：${act}`,
    };
  }
  if ("tasksStatus" in ds) {
    return {
      type: "ui.click",
      area: "modal",
      target: `tasks.status.${String(ds.tasksStatus || "open").toLowerCase()}`,
      label: "任务状态切换",
    };
  }
  if ("updateTab" in ds) {
    return {
      type: "ui.click",
      area: "modal",
      target: `update.tab.${String(ds.updateTab || "notes").toLowerCase()}`,
      label: "更新弹窗 Tab",
    };
  }
  return null;
}

const STATIC_ID_EVENTS = Object.freeze({
  newThreadBtn: { type: "ui.click", area: "sidebar", target: "sidebar.new_thread", label: "侧栏新建会话" },
  sidebarTasksBtn: { type: "ui.click", area: "sidebar", target: "topbar.more.tasks", label: "树状任务管理" },
  boardToggleBtn: { type: "ui.click", area: "sidebar", target: "sidebar.board_toggle", label: "切换总控面板" },
  remoteModalBtn: { type: "ui.click", area: "sidebar", target: "sidebar.remote", label: "手机远程控制" },
  sidebarBatchSelectBtn: { type: "ui.click", area: "sidebar", target: "sidebar.batch_select", label: "批量多选" },
  sidebarAutomationsBtn: { type: "ui.click", area: "sidebar", target: "topbar.more.automations", label: "定时任务托管" },
  sidebarUpdateBtn: { type: "ui.click", area: "sidebar", target: "topbar.more.update", label: "版本与更新" },
  themeToggleBtn: { type: "ui.click", area: "sidebar", target: "sidebar.theme_toggle", label: "切换日夜主题" },
  voiceModeBtn: { type: "ui.click", area: "topbar", target: "topbar.voice", label: "小精灵助手" },
  terminalToggleBtn: { type: "ui.click", area: "topbar", target: "topbar.terminal", label: "内置交互终端" },
  chatTtsToggleBtn: { type: "ui.click", area: "topbar", target: "topbar.tts", label: "朗读播报" },
  topbarMoreBtn: { type: "ui.click", area: "topbar", target: "topbar.more", label: "打开更多菜单" },
  openTasksModalBtn: { type: "ui.click", area: "topbar", target: "topbar.more.tasks", label: "树状任务管理" },
  openIqBenchMenuBtn: { type: "ui.click", area: "topbar", target: "topbar.more.iq_bench", label: "SVG 测智实验室" },
  openAutomationsModalBtn: { type: "ui.click", area: "topbar", target: "topbar.more.automations", label: "定时任务托管" },
  openEngineConnectBtn: { type: "ui.click", area: "topbar", target: "topbar.more.engine_connect", label: "连接 AI 引擎" },
  openUpdateModalBtn: { type: "ui.click", area: "topbar", target: "topbar.more.update", label: "版本与更新" },
  openUsageModalBtn: { type: "ui.click", area: "topbar", target: "topbar.more.usage", label: "使用习惯分析" },
});

export function classifyClickElement(rawTarget) {
  if (!rawTarget || typeof rawTarget.closest !== "function") return null;
  let cur = rawTarget.closest(INTERACTIVE_SELECTOR) || rawTarget;
  for (let depth = 0; depth < 3 && cur; depth += 1) {
    if (cur.id && STATIC_ID_EVENTS[cur.id]) {
      return { ...STATIC_ID_EVENTS[cur.id] };
    }
    const dsHit = classifyByDataset(cur);
    if (dsHit) return dsHit;
    cur = cur.parentElement?.closest?.(INTERACTIVE_SELECTOR) || null;
  }
  return null;
}

export function createUsageTracker({
  getView = () => "tycoon3d",
  isEnabled = () => true,
  sendBatch = async () => {},
  sendBeacon = null,
  nowFn = () => Date.now(),
  flushDelayMs = 3500,
  maxQueue = 40,
} = {}) {
  const queue = [];
  let flushTimer = null;
  let currentView = "";
  let viewEnteredAt = 0;
  let activeInspector = null; // { mode, key, openedAt, outcome }

  function enabled() {
    try {
      return Boolean(isEnabled?.() !== false);
    } catch {
      return true;
    }
  }

  function scheduleFlush() {
    if (flushTimer || flushDelayMs <= 0) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, flushDelayMs);
  }

  function clearFlushTimer() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function enqueue(rawEvent) {
    if (!enabled() || !rawEvent || !rawEvent.type) return;
    const evt = {
      ts: nowFn(),
      view: String(rawEvent.view || currentView || getView?.() || "unknown"),
      device: detectDeviceType(),
      ...rawEvent,
    };
    queue.push(evt);
    if (queue.length >= maxQueue) {
      void flush();
    } else {
      scheduleFlush();
    }
  }

  function markInspectorOutcome(outcome = "action") {
    if (!activeInspector) return;
    if (outcome === "thread_open") {
      activeInspector.outcome = "thread_open";
    } else if (outcome === "action" && activeInspector.outcome !== "thread_open") {
      activeInspector.outcome = "action";
    } else if (outcome === "details" && activeInspector.outcome === "empty") {
      activeInspector.outcome = "details";
    }
  }

  function closeInspectorSession(nowMs = nowFn()) {
    if (!activeInspector) return;
    const dur = Math.max(0, nowMs - activeInspector.openedAt);
    enqueue({
      type: "inspector.close",
      area: "inspector",
      target: "inspector.close",
      label: "关闭 3D 弹窗",
      durationMs: dur,
      meta: {
        mode: activeInspector.mode,
        outcome: activeInspector.outcome,
      },
    });
    activeInspector = null;
  }

  function syncInspector({ open = false, mode = "", key = "" } = {}) {
    const nowMs = nowFn();
    if (!open) {
      closeInspectorSession(nowMs);
      return;
    }
    const nextKey = `${mode}:${key}`;
    if (activeInspector && activeInspector.key === nextKey) return;
    if (activeInspector) {
      closeInspectorSession(nowMs);
    }
    activeInspector = {
      mode: mode || "topic",
      key: nextKey,
      openedAt: nowMs,
      outcome: "empty",
    };
    enqueue({
      type: "inspector.open",
      area: "inspector",
      target: "inspector.open",
      label: "打开 3D 弹窗",
      meta: { mode: activeInspector.mode },
    });
  }

  function flushViewDwell(nowMs = nowFn()) {
    if (!currentView || !viewEnteredAt) return;
    const dwellMs = Math.max(0, nowMs - viewEnteredAt);
    viewEnteredAt = nowMs;
    if (dwellMs >= 2000) {
      enqueue({
        type: "view.dwell",
        area: "navigation",
        target: `view.dwell.${currentView}`,
        label: `停留 ${currentView}`,
        view: currentView,
        durationMs: dwellMs,
      });
    }
  }

  function syncView(nextView = "") {
    const clean = String(nextView || "").trim();
    if (!clean) return;
    const nowMs = nowFn();
    if (!currentView) {
      currentView = clean;
      viewEnteredAt = nowMs;
      return;
    }
    if (currentView === clean) return;
    flushViewDwell(nowMs);
    currentView = clean;
    viewEnteredAt = nowMs;
  }

  function trackClick(targetEl) {
    try {
      const evt = classifyClickElement(targetEl);
      if (!evt) return null;
      if (evt.target === "inspector.open_thread") {
        markInspectorOutcome("thread_open");
      } else if (
        evt.target === "inspector.dispatch"
        || evt.target === "inspector.new_thread"
        || evt.target === "inspector.sprite"
        || evt.target === "inspector.metrics_sync"
        || evt.target === "inspector.archive_digest"
      ) {
        markInspectorOutcome("action");
      } else if (evt.target === "inspector.details") {
        markInspectorOutcome("details");
      }
      enqueue(evt);
      return evt;
    } catch {
      return null;
    }
  }

  async function flush({ useBeacon = false } = {}) {
    clearFlushTimer();
    if (!queue.length) return 0;
    const batch = queue.splice(0, maxQueue);
    try {
      if (useBeacon && typeof sendBeacon === "function") {
        const ok = sendBeacon(batch);
        if (ok) return batch.length;
      }
      await sendBatch(batch, { keepalive: Boolean(useBeacon) });
      return batch.length;
    } catch {
      return 0;
    }
  }

  function installDomListeners(doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null) {
    if (!doc) return () => {};
    const onClick = (event) => {
      trackClick(event?.target);
    };
    const onVisibility = () => {
      if (doc.visibilityState === "hidden") {
        flushViewDwell(nowFn());
        void flush({ useBeacon: true });
      } else {
        viewEnteredAt = nowFn();
      }
    };
    const onPageHide = () => {
      flushViewDwell(nowFn());
      closeInspectorSession(nowFn());
      void flush({ useBeacon: true });
    };
    doc.addEventListener("click", onClick, true);
    doc.addEventListener("visibilitychange", onVisibility);
    win?.addEventListener?.("pagehide", onPageHide);
    return () => {
      doc.removeEventListener("click", onClick, true);
      doc.removeEventListener("visibilitychange", onVisibility);
      win?.removeEventListener?.("pagehide", onPageHide);
      clearFlushTimer();
    };
  }

  return {
    track(evt) {
      enqueue(evt);
    },
    trackClick,
    syncView,
    syncInspector,
    markInspectorOutcome,
    flushDwell: () => flushViewDwell(nowFn()),
    flush,
    installDomListeners,
    pendingCount() {
      return queue.length;
    },
  };
}
