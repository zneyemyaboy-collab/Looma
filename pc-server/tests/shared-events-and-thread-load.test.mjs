import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createSharedEventSource } from "../public/shared-events.js";

function flushMicrotasks(rounds = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

function createMockSseEnvironment() {
  const channelGroups = new Map();
  const lockQueues = new Map();
  const createdSources = [];

  const broadcastChannelFactory = (name) => {
    let set = channelGroups.get(name);
    if (!set) {
      set = new Set();
      channelGroups.set(name, set);
    }
    const ch = {
      name,
      closed: false,
      onmessage: null,
      postMessage(data) {
        if (ch.closed) return;
        const copy = structuredClone(data);
        queueMicrotask(() => {
          for (const peer of [...set]) {
            if (peer !== ch && !peer.closed && typeof peer.onmessage === "function") {
              peer.onmessage({ data: copy });
            }
          }
        });
      },
      close() {
        ch.closed = true;
        set.delete(ch);
      },
    };
    set.add(ch);
    return ch;
  };

  const pumpLock = (name) => {
    const state = lockQueues.get(name);
    if (!state || state.active || !state.waiters.length) return;
    const next = state.waiters.shift();
    if (next.aborted) {
      pumpLock(name);
      return;
    }
    state.active = true;
    queueMicrotask(async () => {
      try {
        const res = await next.callback();
        next.resolve(res);
      } catch (err) {
        next.reject(err);
      } finally {
        state.active = false;
        pumpLock(name);
      }
    });
  };

  const locks = {
    request(name, optionsOrCb, maybeCb) {
      const hasOpts = typeof optionsOrCb === "object" && optionsOrCb !== null;
      const options = hasOpts ? optionsOrCb : {};
      const callback = hasOpts ? maybeCb : optionsOrCb;
      const signal = options.signal || null;
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      }
      let state = lockQueues.get(name);
      if (!state) {
        state = { active: false, waiters: [] };
        lockQueues.set(name, state);
      }
      return new Promise((resolve, reject) => {
        const waiter = { callback, resolve, reject, aborted: false };
        if (signal) {
          signal.addEventListener("abort", () => {
            waiter.aborted = true;
            const idx = state.waiters.indexOf(waiter);
            if (idx >= 0) {
              state.waiters.splice(idx, 1);
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
            }
          }, { once: true });
        }
        state.waiters.push(waiter);
        pumpLock(name);
      });
    },
  };

  const createEventSource = (url) => {
    const listeners = new Map();
    const es = {
      url,
      readyState: 0,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        es.readyState = 2;
      },
      emit(type, data) {
        if (type === "open") es.readyState = 1;
        const ev = (type === "open" || type === "error") ? { type } : { type, data };
        for (const fn of [...(listeners.get(type) || [])]) {
          fn(ev);
        }
      },
    };
    createdSources.push(es);
    return es;
  };

  return { broadcastChannelFactory, locks, createEventSource, createdSources };
}

test("createSharedEventSource shares one underlying SSE connection across tabs, replays ready, forwards events, and fails over", async () => {
  const env = createMockSseEnvironment();
  const events1 = [];
  const events2 = [];

  const es1 = createSharedEventSource("/api/events", env);
  for (const type of ["open", "ready", "provider_event", "queued_turn_event", "error"]) {
    es1.addEventListener(type, (ev) => events1.push({ type, data: ev.data ?? null }));
  }
  await flushMicrotasks();

  assert.equal(env.createdSources.length, 1);
  env.createdSources[0].emit("open");
  env.createdSources[0].emit("ready", JSON.stringify({ instanceId: "inst-demo" }));
  await flushMicrotasks();

  assert.equal(es1.readyState, 1);
  assert.deepEqual(events1, [
    { type: "open", data: null },
    { type: "ready", data: JSON.stringify({ instanceId: "inst-demo" }) },
  ]);

  const es2 = createSharedEventSource("/api/events", env);
  for (const type of ["open", "ready", "provider_event", "queued_turn_event", "error"]) {
    es2.addEventListener(type, (ev) => events2.push({ type, data: ev.data ?? null }));
  }
  await flushMicrotasks();

  assert.equal(env.createdSources.length, 1, "follower window must reuse leader SSE connection");
  assert.equal(es2.readyState, 1);
  assert.deepEqual(events2, [
    { type: "open", data: null },
    { type: "ready", data: JSON.stringify({ instanceId: "inst-demo" }) },
  ]);

  env.createdSources[0].emit("provider_event", JSON.stringify({ threadId: "codex:default:t-1", event: { type: "delta" } }));
  env.createdSources[0].emit("queued_turn_event", JSON.stringify({ threadId: "codex:default:t-1", eventType: "started" }));
  await flushMicrotasks();

  assert.equal(events1.length, 4);
  assert.equal(events2.length, 4);
  assert.equal(events2[2].type, "provider_event");
  assert.equal(events2[3].type, "queued_turn_event");

  // Leader error sets follower to CONNECTING (0) without closing follower (readyState !== 2).
  env.createdSources[0].readyState = 2;
  env.createdSources[0].emit("error");
  await flushMicrotasks();
  assert.equal(es1.readyState, 2);
  assert.equal(es2.readyState, 0);

  // Closing leader releases lock and promotes follower to open a single replacement SSE.
  es1.close();
  await flushMicrotasks();
  assert.equal(env.createdSources.length, 2);
  env.createdSources[1].emit("open");
  env.createdSources[1].emit("provider_event", JSON.stringify({ threadId: "codex:default:t-2" }));
  await flushMicrotasks();

  assert.equal(es2.readyState, 1);
  assert.equal(events2.at(-1)?.type, "provider_event");
  assert.match(events2.at(-1)?.data || "", /t-2/);

  es2.close();
});

test("createSharedEventSource falls back directly to EventSource when BroadcastChannel or locks are unavailable", () => {
  const created = [];
  const createEventSource = (url) => {
    const raw = { url, direct: true, close() {}, addEventListener() {} };
    created.push(raw);
    return raw;
  };
  const directA = createSharedEventSource("/api/events", {
    createEventSource,
    broadcastChannelFactory: null,
    locks: { request() {} },
  });
  const directB = createSharedEventSource("/api/events", {
    createEventSource,
    broadcastChannelFactory: () => ({ postMessage() {}, close() {} }),
    locks: null,
  });
  assert.equal(directA.direct, true);
  assert.equal(directB.direct, true);
  assert.equal(created.length, 2);
});

test("selectThread renders retry state instead of stuck loading on failure and ignores stale concurrent requests", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const extractFn = (name) => {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
    assert.ok(start >= 0, `missing function ${name}`);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };

  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        disabled: false,
        innerHTML: "",
        textContent: "",
        value: "",
        dataset: {},
        _acLastHtml: "",
        classList: {
          _set: new Set(),
          toggle(cls, force) {
            if (force === undefined) {
              if (this._set.has(cls)) this._set.delete(cls);
              else this._set.add(cls);
            } else if (force) {
              this._set.add(cls);
            } else {
              this._set.delete(cls);
            }
          },
          add(cls) { this._set.add(cls); },
          remove(cls) { this._set.delete(cls); },
          contains(cls) { return this._set.has(cls); },
        },
        setAttribute() {},
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  };

  let fetchHandler = async () => ({ thread: null });
  const ctx = vm.createContext({
    console,
    URL,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    history: { replaceState() {} },
    location: { href: "http://127.0.0.1:43310/" },
    $,
    state: {
      activeThreadId: "",
      activeThread: null,
      initialThreadLoading: false,
      threadLoadError: null,
      selectThreadSeq: 0,
      newThreadCwd: null,
      newThreadTaskDraft: null,
      boardOpen: true,
      pendingScrollToTurn: null,
      editingQueueItem: null,
      dictation: { active: false, pointerDown: false },
      queuedPanelCollapsed: false,
      autoFollow: true,
      userPickedDraftModel: false,
      activityCursor: "",
      streamingText: "",
      streamingThought: "",
      streamingTurnId: "",
      threads: [
        { id: "codex:default:t-1", provider: "codex", profileId: "default", title: "Demo Thread", cwd: "/tmp/demo" },
        { id: "codex:default:t-2", provider: "codex", profileId: "default", title: "Second Thread", cwd: "/tmp/demo" },
      ],
      profiles: [{ provider: "codex", id: "default", label: "Codex", installed: true }],
      projectsMeta: {},
      pendingRequests: [],
      pendingRequestsSynced: false,
      queuedTurns: [],
      collapsedGroups: new Set(),
      providerFilter: "all",
      sidebarSearchText: "",
      codexExecSuggestedProfiles: new Set(),
      codexExecTogglingProfileKey: "",
      updateStatus: null,
      missionOverview: null,
      chatTts: { enabled: false },
      images: [],
    },
    escapeHtml: (s) => String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;"),
    formatActionError: (err, fallback) => err?.message || fallback,
    fetchThreadRead: (path, tid) => fetchHandler(path, tid),
    providerVisualMeta: () => ({ short: "Codex", label: "Codex" }),
    filterProfilesByProvider: (profiles) => profiles,
    profileHealthVisualMeta: () => null,
    profileOptionLabel: (p) => p.label || p.id,
    compactProfileDisplayLabel: (v) => v,
    resolveDistinctProfileChipText: () => "",
    abbreviateMiddleText: (v) => v,
    providerIconSvg: () => "",
    normalizeProjectCwd: (v) => v || "",
    iconSvg: () => "",
    activeThreadTask: () => null,
    isThreadImagesUnlocked: () => false,
    isActiveThreadRunning: () => false,
    effectivePermissionModeForThread: () => "turbo",
    autoApproveTurboRequestsForThread: async () => 0,
    preserveExpandedTurnDetails: (turns) => turns,
    dedupeAdjacentTurns: (turns) => turns,
    captureViewportAnchor: () => null,
    syncTurnListIncremental: () => {},
    restoreViewportAnchor: () => {},
    scrollViewportIfFollowing: () => {},
    scheduleDeferredImagesObservation: () => {},
    scheduleMermaidHydration: () => {},
    usageTracker: { trackView() {}, syncView() {}, track() {} },
  });

  const noopNames = [
    "closeCustomSelectMenu",
    "clearComposerStatus",
    "resetExpandedTurnDetails",
    "closeSlashCommandMenu",
    "stopChatReplySpeech",
    "stopComposerDictation",
    "exitSpriteOverlayForNavigation",
    "syncProfileSelectors",
    "syncModelAndEffortSelectors",
    "renderThreadList",
    "renderAgentTelemetryBar",
    "renderPendingRequests",
    "renderQueuedTurns",
    "markThreadRead",
    "setSidebarGroupManualPref",
    "renderProviderTabs",
    "resetTurnListRenderCache",
    "resetDeferredImageObserver",
    "setSidebarOpen",
    "focusThreadInSidebar",
    "scheduleRemoteSearch",
    "syncCurrentThreadSpokenBaseline",
    "reconcileStreamingStateWithThread",
    "syncThreadsPendingCounts",
    "syncThreadSummaryIntoList",
    "setComposerStatus",
    "renderProjectBoard",
    "renderProjectTaskStrip",
    "renderActiveHeading",
    "syncBoardAttentionDot",
    "renderLiveBanner",
    "renderCodexCompatBanner",
    "renderComposerControls",
    "renderComposerArchivedBanner",
    "setComposerConfigOpen",
    "renderChatTtsButton",
    "renderBatchActionBars",
    "renderStreamingTurn",
    "applyPendingTurnScroll",
  ];
  for (const name of noopNames) ctx[name] = () => {};

  const code = [
    "let activeThreadReloadTimer = null;",
    "let lastActiveThreadReloadDoneAt = 0;",
    ...["isBoardViewActive", "currentUiView", "syncWorkspaceVisibility", "renderTopbarAndControls", "renderActiveMessages", "selectThread"].map(extractFn),
  ].join("\n");
  vm.runInContext(code, ctx);

  fetchHandler = async () => {
    throw Object.assign(new Error("请求发送超时"), { status: 504, code: "request_timeout" });
  };

  await assert.rejects(() => ctx.selectThread("codex:default:t-1"), /请求发送超时/);
  assert.equal(ctx.state.initialThreadLoading, false);
  assert.equal(ctx.state.threadLoadError?.threadId, "codex:default:t-1");
  assert.equal(ctx.state.threadLoadError?.message, "请求发送超时");
  assert.equal(ctx.isBoardViewActive(), false);
  assert.equal($("turnList").hidden, false);
  assert.doesNotMatch($("turnList").innerHTML, /正在加载会话/);
  assert.match($("turnList").innerHTML, /加载会话失败：请求发送超时/);
  assert.match($("turnList").innerHTML, /data-retry-select-thread="codex:default:t-1"/);

  // Stale request failure must not overwrite newer selected thread.
  let rejectFirst;
  const firstPromise = new Promise((_, reject) => {
    rejectFirst = reject;
  });
  let callIndex = 0;
  fetchHandler = async () => {
    callIndex += 1;
    if (callIndex === 1) return firstPromise;
    return {
      thread: {
        id: "codex:default:t-2",
        provider: "codex",
        profileId: "default",
        title: "Second Thread",
        cwd: "/tmp/demo",
        turns: [],
      },
      pendingRequests: [],
      queuedTurns: [],
    };
  };

  const p1 = ctx.selectThread("codex:default:t-1");
  const p2 = ctx.selectThread("codex:default:t-2");
  await p2;
  rejectFirst(Object.assign(new Error("stale timeout"), { status: 504 }));
  await assert.rejects(p1, /stale timeout/);

  assert.equal(ctx.state.activeThreadId, "codex:default:t-2");
  assert.equal(ctx.state.activeThread?.id, "codex:default:t-2");
  assert.equal(ctx.state.initialThreadLoading, false);
  assert.equal(ctx.state.threadLoadError, null);
});

test("macOS AgentControl.swift isolates local plugin WKWebsiteDataStore and tears down closed child WebViews", async () => {
  const swift = await readFile(new URL("../desktop/macos/AgentControl.swift", import.meta.url), "utf8");
  assert.match(swift, /WKWebsiteDataStore\(forIdentifier:/);
  assert.match(swift, /isLocalPluginAppURL\(url\)/);
  assert.match(swift, /private func shouldOpenIsolatedPluginWindow\(from sourceWebView: WKWebView, to url: URL\) -> Bool/);
  assert.match(swift, /navigationAction\.navigationType == \.linkActivated[\s\S]*?shouldOpenIsolatedPluginWindow\(from:\s*webView,\s*to:\s*url\)/);
  assert.match(swift, /createWebViewWith[\s\S]*?shouldOpenIsolatedPluginWindow\(from:\s*webView,\s*to:\s*url\)[\s\S]*?openPluginWindow\(url:\s*url\)\s*\n\s*return nil/);
  assert.match(swift, /session\.webView\.stopLoading\(\)/);
  assert.match(swift, /removeScriptMessageHandler\(forName:\s*"localFileContextMenu"\)/);
  assert.match(swift, /session\.webView\.loadHTMLString\("",\s*baseURL:\s*nil\)/);
});
