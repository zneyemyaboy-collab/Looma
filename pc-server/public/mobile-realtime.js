export function bindMobileRealtime({ connect, probe, bindEvents, onState, onSync, onOffline,
  document, window, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const heartbeatMs = 35_000;
  const graceMs = 12_000;
  let source = null;
  let lastActivity = 0;
  let bootId = "";
  let connected = false;
  let previouslyConnected = false;
  let retryDelay = 1_000;
  let retryTimer;
  let watchdog;
  let graceTimer;
  let outageSince;
  let alerted = false;
  let healthRequest;
  let resuming = false;

  const isVisible = () => document.visibilityState !== "hidden";
  const checkHealth = () => {
    healthRequest ??= Promise.resolve().then(probe).catch(() => null).finally(() => {
      healthRequest = undefined;
    });
    return healthRequest;
  };

  function closeSource() {
    clearTimer(watchdog);
    const old = source;
    source = null;
    old?.close();
  }

  function startGraceTimer(delay) {
    clearTimer(graceTimer);
    graceTimer = setTimer(async () => {
      const outage = outageSince;
      if (!isVisible() || outage === undefined) return;
      const result = await checkHealth();
      if (!isVisible() || outageSince !== outage) return;
      if (!result && !alerted) {
        alerted = true;
        onState("error");
        onOffline();
      } else if (result && alerted) {
        recoveredHttp();
      }
      startGraceTimer(graceMs);
    }, delay);
  }

  function disconnect() {
    closeSource();
    connected = false;
    onState(alerted ? "error" : "reconnecting");
    if (outageSince === undefined) {
      outageSince = now();
      startGraceTimer(graceMs);
    }
    clearTimer(retryTimer);
    if (!isVisible()) return;
    retryTimer = setTimer(open, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15_000);
  }

  function armWatchdog() {
    clearTimer(watchdog);
    watchdog = setTimer(disconnect, Math.max(0, lastActivity + heartbeatMs - now()));
  }

  function activity(id) {
    const restarted = Boolean(id && bootId && id !== bootId);
    if (id) bootId = id;
    lastActivity = now();
    armWatchdog();
    if (connected && !restarted) return;
    const recovered = previouslyConnected || outageSince !== undefined;
    connected = true;
    previouslyConnected = true;
    retryDelay = 1_000;
    outageSince = undefined;
    alerted = false;
    clearTimer(graceTimer);
    onState("online");
    if (recovered || restarted) onSync();
  }

  function open() {
    clearTimer(retryTimer);
    if (!isVisible()) return;
    closeSource();
    try {
      source = connect();
    } catch {
      disconnect();
      return;
    }
    const current = source;
    lastActivity = now();
    armWatchdog();

    const listen = (name, handler, lifecycle = false) => {
      current.addEventListener(name, (event) => {
        if (source !== current) return;
        if (!lifecycle) {
          let id = "";
          if (name === "ready" || name === "ping") {
            try { id = JSON.parse(event.data || "{}").bootId; } catch {}
          }
          activity(id);
        }
        handler?.(event);
      });
    };

    listen("error", disconnect, true);
    listen("host_offline", disconnect, true);
    listen("ping");
    listen("message");
    bindEvents(listen);
  }

  function recoveredHttp() {
    // Some public lines have healthy HTTP without streaming support.
    alerted = false;
    outageSince = now();
    onState("reconnecting");
    onSync();
  }

  async function resume() {
    if (!isVisible() || resuming) return;
    resuming = true;
    const current = source;
    const result = await checkHealth();
    resuming = false;
    if (!isVisible() || current !== source) return;
    if (!result) {
      if (current || outageSince === undefined) disconnect();
    } else {
      if (alerted) recoveredHttp();
      const newBoot = Boolean(result.bootId && bootId && result.bootId !== bootId);
      const needsStream = !connected || !source || now() - lastActivity >= heartbeatMs || newBoot;
      if (needsStream) {
        if (!alerted) onState("reconnecting");
        connected = false;
        open();
      } else {
        onSync();
      }
    }
    if (outageSince !== undefined) {
      startGraceTimer(Math.max(0, outageSince + graceMs - now()));
    }
  }

  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);
  open();
}

const TRANSIENT_CAPTURE_STATUSES = new Set([502, 503, 504, 520, 522, 524, 530]);

export function isWeChatCaptureNetworkError(err) {
  if (!err) return false;
  const status = Number(err.status || 0);
  if (status > 0) return TRANSIENT_CAPTURE_STATUSES.has(status);
  const msg = String(err.message || err || "");
  const name = String(err.name || "");
  if (name === "TypeError" || name === "AbortError") return true;
  return /failed to fetch|load failed|network|timeout|timed out|aborted|connection|reset|offline|断|超时/i.test(msg);
}

export async function recoverWeChatCaptureResult({
  baselineId = "",
  baselineCreatedAtMs = 0,
  fetchInbox,
  maxWaitMs = 55_000,
  intervalMs = 2_000,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onPoll = null,
} = {}) {
  const deadline = now() + Math.max(0, Number(maxWaitMs) || 0);
  let attempt = 0;
  let lastInbox = null;
  while (true) {
    attempt += 1;
    try {
      onPoll?.(attempt);
      const inbox = await fetchInbox();
      if (inbox && typeof inbox === "object") {
        lastInbox = inbox;
        const items = Array.isArray(inbox.items) ? inbox.items : [];
        const top = items[0] || null;
        if (top && top.id) {
          const topCreated = Number(top.createdAtMs || 0);
          const isNewAfterBaseline = baselineId
            ? (top.id !== baselineId && (baselineCreatedAtMs <= 0 || topCreated >= baselineCreatedAtMs))
            : Boolean(top.text || (Array.isArray(top.files) && top.files.length));
          if (isNewAfterBaseline) {
            return {
              recovered: true,
              attempts: attempt,
              res: {
                ...top,
                config: inbox.config,
                items,
              },
            };
          }
        }
      }
    } catch {}
    if (now() >= deadline) {
      return { recovered: false, attempts: attempt, lastInbox };
    }
    const waitMs = Math.min(intervalMs, Math.max(0, deadline - now()));
    if (waitMs > 0) await sleep(waitMs);
  }
}
