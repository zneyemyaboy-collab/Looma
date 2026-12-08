import { apiGet, apiPost, apiRequest } from "./api-client.js";

const HEIGHT_STORAGE_KEY = "ac-terminal-drawer-height";
const DEFAULT_HEIGHT = 290;
const MIN_HEIGHT = 170;
const MAX_HEIGHT = 640;

function decodeBase64ToBytes(b64 = "") {
  const bin = atob(String(b64 || ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function escapeHtml(text = "") {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveCurrentThemeName(explicit = "") {
  if (explicit === "light" || explicit === "dark") return explicit;
  const ds = document?.documentElement?.dataset?.theme;
  return ds === "light" ? "light" : "dark";
}

function buildXtermTheme(themeName = "") {
  if (resolveCurrentThemeName(themeName) === "light") {
    return {
      background: "#f8fafc",
      foreground: "#0f172a",
      cursor: "#0284c7",
      cursorAccent: "#f8fafc",
      selectionBackground: "rgba(2, 132, 199, 0.22)",
      black: "#1e293b",
      red: "#dc2626",
      green: "#15803d",
      yellow: "#b45309",
      blue: "#1d4ed8",
      magenta: "#7e22ce",
      cyan: "#0e7490",
      white: "#475569",
      brightBlack: "#64748b",
      brightRed: "#ef4444",
      brightGreen: "#16a34a",
      brightYellow: "#d97706",
      brightBlue: "#2563eb",
      brightMagenta: "#9333ea",
      brightCyan: "#0891b2",
      brightWhite: "#0f172a",
    };
  }
  return {
    background: "#0b101b",
    foreground: "#e2e8f0",
    cursor: "#38bdf8",
    cursorAccent: "#0b101b",
    selectionBackground: "rgba(56, 189, 248, 0.28)",
    black: "#1e293b",
    red: "#f87171",
    green: "#4ade80",
    yellow: "#facc15",
    blue: "#60a5fa",
    magenta: "#c084fc",
    cyan: "#22d3ee",
    white: "#e2e8f0",
    brightBlack: "#64748b",
    brightRed: "#fca5a5",
    brightGreen: "#86efac",
    brightYellow: "#fde047",
    brightBlue: "#93c5fd",
    brightMagenta: "#d8b4fe",
    brightCyan: "#67e8f9",
    brightWhite: "#f8fafc",
  };
}

export function mountEmbeddedTerminal(container, sessionId, {
  onAuthUrl = null,
  onExit = null,
  onReady = null,
  readOnly = false,
  theme = "",
} = {}) {
  if (!container || !sessionId) {
    return { dispose() {}, focus() {}, fit() {}, clear() {}, sendText() {} };
  }

  container.innerHTML = "";
  const host = document.createElement("div");
  host.className = "ac-xterm-host";
  container.appendChild(host);

  let disposed = false;
  let pendingInput = "";
  let inputFlushTimer = 0;
  let lastCols = 0;
  let lastRows = 0;
  let lastAuthUrl = "";
  let term = null;
  let fitAddon = null;
  let fallbackPre = null;
  let fallbackInput = null;
  let fallbackDecoder = null;
  let resizeObserver = null;
  let themeObserver = null;
  let es = null;

  const sendRawInput = (text) => {
    if (disposed || readOnly || !text) return;
    pendingInput += text;
    if (inputFlushTimer) return;
    inputFlushTimer = setTimeout(() => {
      inputFlushTimer = 0;
      if (disposed || !pendingInput) return;
      const chunk = pendingInput;
      pendingInput = "";
      void apiPost(`api/terminals/${encodeURIComponent(sessionId)}/input`, {
        data: chunk,
        encoding: "utf8",
      }).catch(() => {});
    }, 12);
  };

  const syncResizeToServer = () => {
    if (disposed || !term || !fitAddon) return;
    try {
      fitAddon.fit();
      const cols = term.cols || 0;
      const rows = term.rows || 0;
      if (cols >= 10 && rows >= 4 && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols;
        lastRows = rows;
        void apiPost(`api/terminals/${encodeURIComponent(sessionId)}/resize`, { cols, rows }).catch(() => {});
      }
    } catch {}
  };

  const TermCtor = typeof window !== "undefined" ? window.Terminal : null;
  const FitAddonCtor = typeof window !== "undefined" ? (window.FitAddon?.FitAddon || window.FitAddon) : null;

  if (typeof TermCtor === "function") {
    term = new TermCtor({
      cursorBlink: !readOnly,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      scrollback: 5000,
      convertEol: false,
      disableStdin: Boolean(readOnly),
      theme: buildXtermTheme(theme),
    });
    if (typeof FitAddonCtor === "function") {
      fitAddon = new FitAddonCtor();
      term.loadAddon(fitAddon);
    }
    term.open(host);
    term.onData((data) => sendRawInput(data));
    requestAnimationFrame(() => syncResizeToServer());

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        if (!disposed) requestAnimationFrame(() => syncResizeToServer());
      });
      resizeObserver.observe(host);
    }
    if (typeof MutationObserver === "function" && document?.documentElement) {
      themeObserver = new MutationObserver(() => {
        if (disposed || !term) return;
        term.options.theme = buildXtermTheme(theme);
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }
  } else {
    fallbackDecoder = new TextDecoder();
    host.classList.add("is-fallback");
    fallbackPre = document.createElement("pre");
    fallbackPre.className = "ac-xterm-fallback-pre";
    host.appendChild(fallbackPre);
    if (!readOnly) {
      fallbackInput = document.createElement("input");
      fallbackInput.type = "text";
      fallbackInput.className = "ac-xterm-fallback-input";
      fallbackInput.placeholder = "输入命令后按回车发送…";
      fallbackInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const val = fallbackInput.value;
          fallbackInput.value = "";
          sendRawInput(`${val}\r`);
        }
      });
      host.appendChild(fallbackInput);
    }
  }

  const writeBytes = (bytes) => {
    if (disposed || !bytes?.length) return;
    if (term) {
      term.write(bytes);
    } else if (fallbackPre) {
      fallbackPre.textContent += fallbackDecoder.decode(bytes, { stream: true });
      fallbackPre.scrollTop = fallbackPre.scrollHeight;
    }
  };

  const writeNotice = (line) => {
    if (disposed) return;
    if (term) {
      term.write(`\r\n\x1b[2m${line}\x1b[0m\r\n`);
    } else if (fallbackPre) {
      fallbackPre.textContent += `\n${line}\n`;
      fallbackPre.scrollTop = fallbackPre.scrollHeight;
    }
  };

  const streamUrl = `./api/terminals/${encodeURIComponent(sessionId)}/stream`;
  es = new EventSource(streamUrl);
  es.addEventListener("ready", (event) => {
    if (disposed) return;
    try {
      const payload = JSON.parse(event.data || "{}");
      if (term && payload.session?.ptyMode === "pipe") {
        term.options.convertEol = true;
      }
      onReady?.(payload.session || null);
    } catch {}
  });
  es.addEventListener("replay", (event) => {
    if (disposed) return;
    try {
      const payload = JSON.parse(event.data || "{}");
      if (term) {
        term.reset();
      } else if (fallbackPre) {
        fallbackPre.textContent = "";
      }
      if (payload.data) writeBytes(decodeBase64ToBytes(payload.data));
    } catch {}
  });
  es.addEventListener("data", (event) => {
    if (disposed) return;
    try {
      const payload = JSON.parse(event.data || "{}");
      if (payload.data) writeBytes(decodeBase64ToBytes(payload.data));
    } catch {}
  });
  es.addEventListener("auth_url", (event) => {
    if (disposed) return;
    try {
      const payload = JSON.parse(event.data || "{}");
      const url = String(payload.url || "").trim();
      if (url && url !== lastAuthUrl) {
        lastAuthUrl = url;
        onAuthUrl?.(url);
      }
    } catch {}
  });
  es.addEventListener("exit", (event) => {
    if (disposed) return;
    try {
      const payload = JSON.parse(event.data || "{}");
      const code = payload.code ?? 0;
      writeNotice(`[进程已退出，退出码 ${code}]`);
      onExit?.(payload);
    } catch {}
  });

  return {
    focus() {
      if (disposed) return;
      if (term) term.focus();
      else fallbackInput?.focus();
    },
    fit() {
      syncResizeToServer();
    },
    clear() {
      if (disposed) return;
      if (term) term.clear();
      else if (fallbackPre) fallbackPre.textContent = "";
    },
    sendText(text) {
      sendRawInput(String(text || ""));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (inputFlushTimer) {
        clearTimeout(inputFlushTimer);
        inputFlushTimer = 0;
      }
      try { es?.close(); } catch {}
      try { resizeObserver?.disconnect(); } catch {}
      try { themeObserver?.disconnect(); } catch {}
      try { term?.dispose(); } catch {}
      es = null;
      term = null;
      fitAddon = null;
      host.remove();
    },
  };
}

export function createTerminalDrawerController({
  drawerEl,
  getActiveCwd = () => "",
  onInsertToComposer = () => {},
  onToast = () => {},
  onCountChange = () => {},
} = {}) {
  let open = false;
  let maximized = false;
  let sessions = [];
  let presets = [];
  let activeSessionId = "";
  let mounted = null;
  let presetMenuOpen = false;
  let height = DEFAULT_HEIGHT;
  try {
    const saved = Number(localStorage.getItem(HEIGHT_STORAGE_KEY) || 0);
    if (Number.isFinite(saved) && saved >= MIN_HEIGHT && saved <= MAX_HEIGHT) {
      height = saved;
    }
  } catch {}

  const els = {
    resizeHandle: drawerEl?.querySelector?.("[data-terminal-resize]"),
    tabs: drawerEl?.querySelector?.("#terminalTabs"),
    presetWrap: drawerEl?.querySelector?.("#terminalPresetWrap"),
    presetMenu: drawerEl?.querySelector?.("#terminalPresetMenu"),
    newBtn: drawerEl?.querySelector?.("#terminalNewBtn"),
    presetBtn: drawerEl?.querySelector?.("#terminalPresetBtn"),
    insertBtn: drawerEl?.querySelector?.("#terminalInsertBtn"),
    clearBtn: drawerEl?.querySelector?.("#terminalClearBtn"),
    maxBtn: drawerEl?.querySelector?.("#terminalMaxBtn"),
    closeBtn: drawerEl?.querySelector?.("#terminalCloseBtn"),
    stage: drawerEl?.querySelector?.("#terminalStage"),
    empty: drawerEl?.querySelector?.("#terminalEmptyState"),
    quickKeys: drawerEl?.querySelector?.("#terminalQuickKeys"),
  };

  const notifyCount = () => {
    const running = sessions.filter((s) => s.status === "running").length;
    onCountChange(running, sessions.length);
  };

  const applyHeightStyle = () => {
    if (!drawerEl) return;
    drawerEl.classList.toggle("is-maximized", maximized);
    if (maximized) {
      drawerEl.style.removeProperty("--terminal-drawer-height");
    } else {
      drawerEl.style.setProperty("--terminal-drawer-height", `${height}px`);
    }
    requestAnimationFrame(() => mounted?.fit?.());
  };

  const renderPresetMenu = () => {
    if (!els.presetMenu) return;
    const installed = presets.filter((p) => p.installed);
    const notInstalled = presets.filter((p) => !p.installed);
    const itemsHtml = [
      `<button type="button" class="terminal-preset-item" data-terminal-preset="">
        <strong>系统 Shell</strong>
        <small>${escapeHtml(getActiveCwd() || "默认主目录")}</small>
      </button>`,
      ...installed.map((p) => `
        <button type="button" class="terminal-preset-item" data-terminal-preset="${escapeHtml(p.id)}">
          <strong>${escapeHtml(p.label)}</strong>
          <small>一键在当前目录启动</small>
        </button>
      `),
      ...(notInstalled.length ? [`<div class="terminal-preset-sep">未检测到：${escapeHtml(notInstalled.map((p) => p.id).join(" · "))}</div>`] : []),
    ].join("");
    els.presetMenu.innerHTML = itemsHtml;
    els.presetMenu.hidden = !presetMenuOpen;
    els.presetBtn?.setAttribute("aria-expanded", presetMenuOpen ? "true" : "false");
  };

  const renderTabs = () => {
    if (!els.tabs) return;
    if (!sessions.length) {
      els.tabs.innerHTML = `<span class="terminal-tabs-placeholder">内置终端</span>`;
      if (els.empty) els.empty.hidden = false;
      return;
    }
    if (els.empty) els.empty.hidden = true;
    els.tabs.innerHTML = sessions.map((s) => {
      const isActive = s.id === activeSessionId;
      const isRunning = s.status === "running";
      const title = s.title || "终端";
      return `
        <div class="terminal-tab ${isActive ? "is-active" : ""} ${isRunning ? "is-running" : "is-exited"}" role="tab" aria-selected="${isActive ? "true" : "false"}" data-terminal-tab="${escapeHtml(s.id)}" title="${escapeHtml(s.cwd || "")}">
          <span class="terminal-tab-dot" aria-hidden="true"></span>
          <span class="terminal-tab-title">${escapeHtml(title)}</span>
          <button type="button" class="terminal-tab-close" data-terminal-kill="${escapeHtml(s.id)}" aria-label="关闭终端" title="关闭终端">×</button>
        </div>
      `;
    }).join("");
  };

  const mountActive = () => {
    if (!els.stage) return;
    if (!activeSessionId || !sessions.some((s) => s.id === activeSessionId)) {
      mounted?.dispose?.();
      mounted = null;
      els.stage.innerHTML = "";
      renderTabs();
      return;
    }
    mounted?.dispose?.();
    mounted = mountEmbeddedTerminal(els.stage, activeSessionId, {
      onExit: (payload) => {
        const target = sessions.find((s) => s.id === activeSessionId);
        if (target) {
          target.status = "exited";
          target.exitCode = payload?.code ?? 0;
          renderTabs();
          notifyCount();
        }
      },
    });
    renderTabs();
    requestAnimationFrame(() => {
      mounted?.fit?.();
      if (open) mounted?.focus?.();
    });
  };

  const selectTab = (id) => {
    if (!id || activeSessionId === id) {
      mounted?.focus?.();
      return;
    }
    activeSessionId = id;
    mountActive();
  };

  const syncFromServer = async ({ mountIfNeeded = false } = {}) => {
    try {
      const res = await apiGet("api/terminals", { useEtagCache: false });
      const all = Array.isArray(res?.sessions) ? res.sessions : [];
      sessions = all.filter((s) => s.kind !== "login");
      presets = Array.isArray(res?.presets) ? res.presets : [];
      if (activeSessionId && !sessions.some((s) => s.id === activeSessionId)) {
        activeSessionId = sessions[0]?.id || "";
      } else if (!activeSessionId && sessions.length) {
        activeSessionId = sessions[0].id;
      }
      renderTabs();
      renderPresetMenu();
      notifyCount();
      if (mountIfNeeded && activeSessionId && !mounted) {
        mountActive();
      }
    } catch {
      // Keep current drawer state if server refresh fails transiently.
    }
  };

  const createTab = async ({ cwd = "", presetId = "" } = {}) => {
    const resolvedCwd = String(cwd || getActiveCwd() || "").trim();
    try {
      const res = await apiPost("api/terminals", {
        cwd: resolvedCwd,
        presetId,
        cols: 100,
        rows: 26,
      });
      if (res?.session) {
        sessions = [...sessions, res.session];
        activeSessionId = res.session.id;
        open = true;
        if (drawerEl) drawerEl.hidden = false;
        applyHeightStyle();
        mountActive();
        notifyCount();
        return res.session;
      }
    } catch (err) {
      onToast(err?.message || "启动终端失败", { error: true });
    }
    return null;
  };

  const closeTab = async (id) => {
    if (!id) return;
    try {
      await apiRequest(`api/terminals/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch {}
    sessions = sessions.filter((s) => s.id !== id);
    if (activeSessionId === id) {
      activeSessionId = sessions[0]?.id || "";
      mountActive();
    } else {
      renderTabs();
    }
    notifyCount();
  };

  const openDrawer = async ({ autoCreate = true } = {}) => {
    if (!drawerEl) return;
    open = true;
    drawerEl.hidden = false;
    applyHeightStyle();
    await syncFromServer({ mountIfNeeded: true });
    if (autoCreate && !sessions.length) {
      await createTab();
    } else {
      requestAnimationFrame(() => {
        mounted?.fit?.();
        mounted?.focus?.();
      });
    }
  };

  const closeDrawer = () => {
    open = false;
    presetMenuOpen = false;
    renderPresetMenu();
    if (drawerEl) drawerEl.hidden = true;
  };

  const toggleDrawer = async () => {
    if (open) closeDrawer();
    else await openDrawer({ autoCreate: true });
    return open;
  };

  const insertTailToComposer = async () => {
    if (!activeSessionId) {
      onToast("当前没有活跃终端标签");
      return;
    }
    try {
      const res = await apiGet(`api/terminals/${encodeURIComponent(activeSessionId)}/tail?maxChars=5000`, {
        useEtagCache: false,
      });
      const text = String(res?.text || "").trim();
      if (!text) {
        onToast("终端暂无可引用的输出");
        return;
      }
      const tab = sessions.find((s) => s.id === activeSessionId);
      const label = tab?.title || "终端输出";
      onInsertToComposer(`\n[终端输出 · ${label}]\n\`\`\`\n${text}\n\`\`\`\n`);
      onToast("已将终端最近输出插入输入框");
    } catch (err) {
      onToast(err?.message || "读取终端输出失败", { error: true });
    }
  };

  // Bind UI events inside drawer
  els.newBtn?.addEventListener("click", () => void createTab());
  els.presetBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!presets.length) await syncFromServer();
    presetMenuOpen = !presetMenuOpen;
    renderPresetMenu();
  });
  els.presetMenu?.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-terminal-preset]");
    if (!btn) return;
    const presetId = btn.dataset.terminalPreset || "";
    presetMenuOpen = false;
    renderPresetMenu();
    void createTab({ presetId });
  });
  document.addEventListener("click", (e) => {
    if (!presetMenuOpen) return;
    if (els.presetWrap?.contains?.(e.target)) return;
    presetMenuOpen = false;
    renderPresetMenu();
  });
  els.tabs?.addEventListener("click", (e) => {
    const killBtn = e.target?.closest?.("[data-terminal-kill]");
    if (killBtn?.dataset?.terminalKill) {
      e.stopPropagation();
      void closeTab(killBtn.dataset.terminalKill);
      return;
    }
    const tabBtn = e.target?.closest?.("[data-terminal-tab]");
    if (tabBtn?.dataset?.terminalTab) {
      selectTab(tabBtn.dataset.terminalTab);
    }
  });
  els.insertBtn?.addEventListener("click", () => void insertTailToComposer());
  els.clearBtn?.addEventListener("click", () => {
    mounted?.clear?.();
    mounted?.focus?.();
  });
  els.maxBtn?.addEventListener("click", () => {
    maximized = !maximized;
    if (els.maxBtn) els.maxBtn.textContent = maximized ? "还原" : "最大化";
    applyHeightStyle();
    mounted?.focus?.();
  });
  els.closeBtn?.addEventListener("click", () => closeDrawer());
  els.quickKeys?.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-term-seq]");
    if (!btn) return;
    const key = btn.dataset.termSeq || "";
    const map = {
      ctrlc: "\x03",
      tab: "\t",
      esc: "\x1b",
      up: "\x1b[A",
      down: "\x1b[B",
      enter: "\r",
    };
    if (map[key]) {
      mounted?.sendText?.(map[key]);
      mounted?.focus?.();
    }
  });

  // Vertical resize dragging
  els.resizeHandle?.addEventListener("pointerdown", (startEvt) => {
    if (maximized) return;
    startEvt.preventDefault();
    const startY = startEvt.clientY;
    const startHeight = height;
    const onMove = (moveEvt) => {
      const delta = startY - moveEvt.clientY;
      height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(startHeight + delta)));
      applyHeightStyle();
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      try { localStorage.setItem(HEIGHT_STORAGE_KEY, String(height)); } catch {}
      mounted?.fit?.();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  });

  return {
    isOpen: () => open,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    createTab,
    syncFromServer,
    fitActive: () => mounted?.fit?.(),
  };
}
