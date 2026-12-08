export function createSharedEventSource(url, {
  createEventSource = (targetUrl) => new EventSource(targetUrl),
  broadcastChannelFactory = typeof BroadcastChannel === "function"
    ? (name) => new BroadcastChannel(name)
    : null,
  locks = typeof navigator !== "undefined" ? navigator?.locks || null : null,
  channelName = "",
} = {}) {
  const targetUrl = String(url || "");
  if (!broadcastChannelFactory || typeof locks?.request !== "function") {
    return createEventSource(targetUrl);
  }

  const scopeKey = String(channelName || `remodeck:sse:v1:${targetUrl}`);
  const clientId = typeof crypto?.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const listeners = new Map();
  const registeredTypes = new Set(["open", "ready", "error"]);
  const lockAbort = new AbortController();

  let channel = broadcastChannelFactory(scopeKey);
  let closed = false;
  let isLeader = false;
  let readyState = 0;
  let rawEs = null;
  let boundTypes = new Set();
  let connected = false;
  let lastReadyData = null;
  let releaseLock = null;
  let sawStateOrLiveEvent = false;

  const post = (payload) => {
    if (closed || !channel) return;
    try {
      channel.postMessage({ ...payload, from: clientId });
    } catch {}
  };

  const makeEvent = (type, data) => {
    if (type === "open" || type === "error") {
      return typeof Event === "function" ? new Event(type) : { type };
    }
    return typeof MessageEvent === "function" ? new MessageEvent(type, { data }) : { type, data };
  };

  const dispatch = (type, data) => {
    const set = listeners.get(type);
    if (!set || !set.size) return;
    const eventObj = makeEvent(type, data);
    for (const entry of [...set]) {
      if (entry.once) {
        set.delete(entry);
      }
      try {
        entry.handler.call(facade, eventObj);
      } catch (err) {
        if (typeof console?.error === "function") {
          console.error(err);
        }
      }
    }
  };

  const bindRawType = (es, type) => {
    if (!es || boundTypes.has(type)) return;
    boundTypes.add(type);
    if (type === "open") {
      es.addEventListener("open", () => {
        if (closed || rawEs !== es) return;
        connected = true;
        readyState = 1;
        sawStateOrLiveEvent = true;
        post({ type: "open" });
        dispatch("open");
      });
      return;
    }
    if (type === "error") {
      es.addEventListener("error", () => {
        if (closed || rawEs !== es) return;
        connected = false;
        const rawClosed = es.readyState === 2;
        readyState = rawClosed ? 2 : 0;
        post({ type: "error" });
        dispatch("error");
      });
      return;
    }
    es.addEventListener(type, (ev) => {
      if (closed || rawEs !== es) return;
      const data = ev?.data ?? "";
      sawStateOrLiveEvent = true;
      if (type === "ready") {
        lastReadyData = data;
        connected = true;
        readyState = 1;
      }
      post({ type: "event", eventName: type, data });
      dispatch(type, data);
    });
  };

  const facade = {
    get readyState() {
      return readyState;
    },
    addEventListener(type, listener, options) {
      if (!type || typeof listener !== "function") return;
      const eventType = String(type);
      registeredTypes.add(eventType);
      let set = listeners.get(eventType);
      if (!set) {
        set = new Set();
        listeners.set(eventType, set);
      }
      for (const existing of set) {
        if (existing.handler === listener) {
          if (rawEs) bindRawType(rawEs, eventType);
          return;
        }
      }
      set.add({
        handler: listener,
        once: Boolean(options && typeof options === "object" ? options.once : false),
      });
      if (rawEs) {
        bindRawType(rawEs, eventType);
      } else if (!isLeader) {
        post({ type: "subscribe", eventName: eventType });
      }
    },
    removeEventListener(type, listener) {
      const set = listeners.get(String(type || ""));
      if (!set) return;
      for (const entry of set) {
        if (entry.handler === listener) {
          set.delete(entry);
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      readyState = 2;
      try {
        lockAbort.abort();
      } catch {}
      if (rawEs) {
        try {
          rawEs.close();
        } catch {}
        rawEs = null;
      }
      if (releaseLock) {
        const release = releaseLock;
        releaseLock = null;
        try {
          release();
        } catch {}
      }
      isLeader = false;
      if (channel) {
        try {
          channel.close();
        } catch {}
        channel = null;
      }
    },
  };

  channel.onmessage = (event) => {
    const msg = event?.data;
    if (!msg || typeof msg !== "object" || msg.from === clientId || closed) return;
    if (msg.type === "hello") {
      if (isLeader) {
        if (Array.isArray(msg.types)) {
          for (const t of msg.types) {
            const eventName = String(t || "").trim();
            if (!eventName) continue;
            registeredTypes.add(eventName);
            if (rawEs) bindRawType(rawEs, eventName);
          }
        }
        post({
          type: "state",
          targetId: msg.from,
          connected,
          lastReadyData,
        });
      }
      return;
    }
    if (msg.type === "subscribe") {
      if (isLeader && msg.eventName) {
        const eventName = String(msg.eventName).trim();
        if (eventName) {
          registeredTypes.add(eventName);
          if (rawEs) bindRawType(rawEs, eventName);
        }
      }
      return;
    }
    if (msg.type === "state") {
      if (isLeader || (msg.targetId && msg.targetId !== clientId) || sawStateOrLiveEvent) return;
      sawStateOrLiveEvent = true;
      if (msg.connected) {
        connected = true;
        readyState = 1;
        dispatch("open");
        if (typeof msg.lastReadyData === "string") {
          lastReadyData = msg.lastReadyData;
          dispatch("ready", msg.lastReadyData);
        }
      }
      return;
    }
    if (isLeader) return;
    if (msg.type === "open") {
      connected = true;
      readyState = 1;
      sawStateOrLiveEvent = true;
      dispatch("open");
      return;
    }
    if (msg.type === "error") {
      connected = false;
      // Followers stay in CONNECTING (0) so Web Locks failover can promote a new leader without closing tabs.
      readyState = 0;
      dispatch("error");
      return;
    }
    if (msg.type === "event" && msg.eventName) {
      sawStateOrLiveEvent = true;
      if (msg.eventName === "ready") {
        lastReadyData = msg.data ?? "";
        connected = true;
        readyState = 1;
      }
      dispatch(String(msg.eventName), msg.data ?? "");
    }
  };

  Promise.resolve(locks.request(scopeKey, { signal: lockAbort.signal }, () => new Promise((resolve) => {
    if (closed) {
      resolve();
      return;
    }
    isLeader = true;
    connected = false;
    readyState = 0;
    lastReadyData = null;
    releaseLock = resolve;
    boundTypes = new Set();
    rawEs = createEventSource(targetUrl);
    for (const eventType of registeredTypes) {
      bindRawType(rawEs, eventType);
    }
  }))).catch((err) => {
    if (closed || err?.name === "AbortError") return;
    if (!isLeader && !rawEs) {
      isLeader = true;
      connected = false;
      readyState = 0;
      lastReadyData = null;
      boundTypes = new Set();
      rawEs = createEventSource(targetUrl);
      for (const eventType of registeredTypes) {
        bindRawType(rawEs, eventType);
      }
    }
  });

  queueMicrotask(() => {
    if (!closed && !isLeader) {
      post({ type: "hello", types: [...registeredTypes] });
    }
  });

  return facade;
}
