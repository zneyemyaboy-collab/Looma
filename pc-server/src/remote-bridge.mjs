import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import QRCode from "qrcode";
import { WebSocket } from "ws";
import {
  acceptsGzip,
  GZIP_MIN_BYTES,
  isCompressibleContentType,
  mergeVaryHeader,
} from "./http-response.mjs";
import { defaultDataDir } from "./instance-identity.mjs";
import { sanitizeProxyHeaders } from "./local-apps.mjs";
import { defaultPlatformHostLabel } from "./platform.mjs";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 22_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RESPONSE_CHUNK_BYTES = 32 * 1024;
const DEFAULT_WS_HIGH_WATER_MARK = 256 * 1024;
const DEFAULT_WS_LOW_WATER_MARK = 64 * 1024;
const DEFAULT_MAX_REMOTE_APP_CONCURRENT = 24;
const DEFAULT_MAX_REMOTE_APP_SSE = 6;
const MAX_STREAMED_REQUEST_BYTES = 28 * 1024 * 1024;
const MAX_RECONNECT_DELAY_MS = 5_000;

function isPluginAppPath(rawPath) {
  const cleanPath = String(rawPath || "").split("?")[0];
  return cleanPath === "/apps" || cleanPath.startsWith("/apps/");
}

function isSseRequestMeta(msg) {
  const cleanPath = String(msg?.path || "").split("?")[0];
  return cleanPath === "/api/events" || String(msg?.headers?.accept || "").toLowerCase().includes("text/event-stream");
}

export function relayAuthPath(dataDir = defaultDataDir()) {
  return resolve(dataDir, "relay-auth.json");
}

export function relayAppSharesPath(dataDir = defaultDataDir()) {
  return resolve(dataDir, "relay-app-shares.json");
}

function relayWsUrl(httpUrl) {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/relay/host";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export class RemoteBridge {
  #dataDir;
  #targetOrigin;
  #instanceId;
  #label;
  #disabled;
  #auth = null;
  #appShares = {};
  #ws = null;
  #reconnectTimer = null;
  #heartbeatTimer = null;
  #reconnectAttempt = 0;
  #closed = false;
  #state = "unpaired";
  #lastError = "";
  #lastConnectedAt = null;
  #lastDisconnect = null;
  #inFlightAborts = new Map();
  #incomingRequestStreams = new Map();
  #onStateChange;
  #internalAuthToken = "";
  #heartbeatIntervalMs;
  #heartbeatTimeoutMs;
  #handshakeTimeoutMs;
  #responseChunkBytes;
  #wsHighWaterMark;
  #wsLowWaterMark;
  #maxRemoteAppConcurrent;
  #maxRemoteAppSse;
  #activeAppRequests = 0;
  #activeAppSse = 0;
  #highSendQueue = [];
  #normalSendQueue = [];
  #sendPumpActive = false;
  #sendPumpTimer = null;
  #normalPausedForDrain = false;

  constructor({
    dataDir = defaultDataDir(),
    targetOrigin = "",
    instanceId = "",
    label = "",
    disabled = false,
    internalAuthToken = "",
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    responseChunkBytes = DEFAULT_RESPONSE_CHUNK_BYTES,
    wsHighWaterMark = DEFAULT_WS_HIGH_WATER_MARK,
    wsLowWaterMark = DEFAULT_WS_LOW_WATER_MARK,
    maxRemoteAppConcurrent = DEFAULT_MAX_REMOTE_APP_CONCURRENT,
    maxRemoteAppSse = DEFAULT_MAX_REMOTE_APP_SSE,
    onStateChange = () => {},
  } = {}) {
    this.#dataDir = dataDir;
    this.#targetOrigin = targetOrigin;
    this.#instanceId = instanceId;
    this.#label = label;
    this.#disabled = Boolean(disabled);
    this.#internalAuthToken = String(internalAuthToken || "");
    this.#heartbeatIntervalMs = Math.max(20, Number(heartbeatIntervalMs) || DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.#heartbeatTimeoutMs = Math.max(
      this.#heartbeatIntervalMs * 2,
      Number(heartbeatTimeoutMs) || DEFAULT_HEARTBEAT_TIMEOUT_MS,
    );
    this.#handshakeTimeoutMs = Math.max(100, Number(handshakeTimeoutMs) || DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.#responseChunkBytes = Math.max(4 * 1024, Number(responseChunkBytes) || DEFAULT_RESPONSE_CHUNK_BYTES);
    this.#wsHighWaterMark = Math.max(16 * 1024, Number(wsHighWaterMark) || DEFAULT_WS_HIGH_WATER_MARK);
    this.#wsLowWaterMark = Math.min(
      this.#wsHighWaterMark,
      Math.max(4 * 1024, Number(wsLowWaterMark) || DEFAULT_WS_LOW_WATER_MARK),
    );
    this.#maxRemoteAppConcurrent = Math.max(1, Number(maxRemoteAppConcurrent) || DEFAULT_MAX_REMOTE_APP_CONCURRENT);
    this.#maxRemoteAppSse = Math.max(1, Number(maxRemoteAppSse) || DEFAULT_MAX_REMOTE_APP_SSE);
    this.#onStateChange = onStateChange;
  }

  setTargetOrigin(origin) {
    this.#targetOrigin = origin;
  }

  async load() {
    if (this.#disabled) {
      this.#state = "disabled";
      return null;
    }
    await this.#loadAppShares();
    try {
      const parsed = JSON.parse(await readFile(relayAuthPath(this.#dataDir), "utf8"));
      if (parsed?.relayUrl && parsed?.instanceId && parsed?.hostSecret && parsed?.pairUrl) {
        this.#auth = parsed;
        this.#state = "disconnected";
        return parsed;
      }
    } catch {
      this.#auth = null;
      this.#state = "unpaired";
    }
    return null;
  }

  async #loadAppShares() {
    try {
      const parsed = JSON.parse(await readFile(relayAppSharesPath(this.#dataDir), "utf8"));
      this.#appShares = parsed?.shares && typeof parsed.shares === "object" ? { ...parsed.shares } : {};
    } catch {
      this.#appShares = {};
    }
  }

  async #saveAppShares() {
    const filePath = relayAppSharesPath(this.#dataDir);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, shares: this.#appShares }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmp, filePath);
  }

  async #saveAuth(auth) {
    const filePath = relayAuthPath(this.#dataDir);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, `${JSON.stringify(auth, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, filePath);
    this.#auth = auth;
  }

  #emitState() {
    this.#onStateChange(this.statusSnapshot());
  }

  statusSnapshot() {
    return {
      disabled: this.#disabled,
      paired: Boolean(this.#auth),
      connected: this.#state === "connected",
      state: this.#state,
      relayUrl: this.#auth?.relayUrl || "",
      instanceId: this.#auth?.instanceId || this.#instanceId,
      label: this.#auth?.label || this.#label,
      pairUrl: this.#auth?.pairUrl || "",
      lastError: this.#lastError,
      lastConnectedAt: this.#lastConnectedAt,
      lastDisconnect: this.#lastDisconnect,
    };
  }

  async status({ includeQr = false } = {}) {
    const base = this.statusSnapshot();
    if (includeQr && base.pairUrl) {
      base.qrDataUrl = await QRCode.toDataURL(base.pairUrl, { margin: 1, width: 260 });
    }
    return base;
  }

  async pair({ relayUrl, inviteCode, label } = {}) {
    if (this.#disabled) {
      throw Object.assign(new Error("当前实例禁用了远程中继"), { status: 400 });
    }
    const cleanUrl = String(relayUrl || "").trim().replace(/\/+$/, "");
    const cleanCode = String(inviteCode || "").trim();
    if (!cleanUrl || !cleanCode) {
      throw Object.assign(new Error("请填写中继地址和邀请码"), { status: 400 });
    }
    const response = await fetch(new URL("/relay/register", cleanUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteCode: cleanCode,
        instanceId: this.#instanceId,
        label: String(label || this.#label || defaultPlatformHostLabel()).trim(),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(payload?.error?.message || `配对失败（HTTP ${response.status}）`), {
        status: response.status >= 400 && response.status < 500 ? response.status : 502,
      });
    }
    await this.#saveAuth({
      relayUrl: payload.relayUrl || cleanUrl,
      instanceId: payload.instanceId,
      label: payload.label,
      hostSecret: payload.hostSecret,
      browserToken: payload.browserToken,
      pairUrl: payload.pairUrl,
      pairedAt: Date.now(),
    });
    this.#appShares = {};
    await unlink(relayAppSharesPath(this.#dataDir)).catch(() => {});
    this.#reconnectAttempt = 0;
    this.#lastError = "";
    this.connect();
    return this.status({ includeQr: true });
  }

  async unpair() {
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stopHeartbeat();
    this.#clearSendQueues();
    this.#activeAppRequests = 0;
    this.#activeAppSse = 0;
    this.#incomingRequestStreams.clear();
    if (this.#auth?.relayUrl && this.#auth?.instanceId && this.#auth?.hostSecret) {
      await fetch(new URL("/relay/revoke", this.#auth.relayUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instanceId: this.#auth.instanceId,
          hostSecret: this.#auth.hostSecret,
        }),
      }).catch(() => {});
    }
    this.#auth = null;
    this.#appShares = {};
    if (this.#ws) {
      try { this.#ws.close(1000, "unpaired"); } catch {}
      this.#ws = null;
    }
    await unlink(relayAuthPath(this.#dataDir)).catch(() => {});
    await unlink(relayAppSharesPath(this.#dataDir)).catch(() => {});
    this.#state = this.#disabled ? "disabled" : "unpaired";
    this.#lastError = "";
    this.#emitState();
    return this.statusSnapshot();
  }

  async listAppShares({ includeSecrets = false } = {}) {
    if (this.#disabled || !this.#auth?.relayUrl || !this.#auth?.instanceId || !this.#auth?.hostSecret) {
      return [];
    }
    const endpoint = new URL("/relay/app-shares", this.#auth.relayUrl);
    endpoint.searchParams.set("instanceId", this.#auth.instanceId);
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { "x-host-secret": this.#auth.hostSecret },
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 404) {
      throw Object.assign(new Error("当前中继版本暂不支持扩展分享链接，请升级中继服务"), { status: 501 });
    }
    if (!response.ok) {
      throw Object.assign(new Error(payload?.error?.message || `获取扩展分享列表失败（HTTP ${response.status}）`), {
        status: response.status >= 400 && response.status < 500 ? response.status : 502,
      });
    }
    const remoteShares = Array.isArray(payload?.shares) ? payload.shares : [];
    const activeIds = new Set(remoteShares.map((item) => item?.shareId).filter(Boolean));
    let changed = false;
    for (const existingId of Object.keys(this.#appShares)) {
      if (!activeIds.has(existingId)) {
        delete this.#appShares[existingId];
        changed = true;
      }
    }
    if (changed) {
      await this.#saveAppShares().catch(() => {});
    }
    return remoteShares.map((item) => {
      const local = this.#appShares[item.shareId];
      return {
        shareId: item.shareId,
        instanceId: this.#auth.instanceId,
        appId: item.appId,
        label: item.label || "",
        readOnly: Boolean(item.readOnly),
        createdAt: item.createdAt || 0,
        activeSessions: Number(item.activeSessions) || 0,
        ...(includeSecrets && local?.shareUrl ? { shareUrl: local.shareUrl } : {}),
      };
    });
  }

  async createAppShare({ appId, label = "", readOnly = false } = {}) {
    if (this.#disabled) {
      throw Object.assign(new Error("当前实例禁用了远程中继"), { status: 400 });
    }
    if (!this.#auth?.relayUrl || !this.#auth?.instanceId || !this.#auth?.hostSecret) {
      throw Object.assign(new Error("请先完成公网中继配对"), { status: 400 });
    }
    const cleanAppId = String(appId || "").trim();
    if (!/^[a-z0-9-]+$/.test(cleanAppId)) {
      throw Object.assign(new Error("无效的扩展标识"), { status: 400 });
    }
    const response = await fetch(new URL("/relay/app-shares", this.#auth.relayUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-host-secret": this.#auth.hostSecret,
      },
      body: JSON.stringify({
        instanceId: this.#auth.instanceId,
        appId: cleanAppId,
        label: String(label || "").trim().slice(0, 80),
        readOnly: Boolean(readOnly),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 404) {
      throw Object.assign(new Error("当前中继版本暂不支持扩展分享链接，请升级中继服务"), { status: 501 });
    }
    if (!response.ok) {
      throw Object.assign(new Error(payload?.error?.message || `创建分享链接失败（HTTP ${response.status}）`), {
        status: response.status >= 400 && response.status < 500 ? response.status : 502,
      });
    }
    const record = {
      shareId: payload.shareId,
      instanceId: payload.instanceId || this.#auth.instanceId,
      appId: payload.appId || cleanAppId,
      label: payload.label || "",
      readOnly: Boolean(payload.readOnly),
      shareUrl: payload.shareUrl,
      createdAt: payload.createdAt || Date.now(),
    };
    this.#appShares[record.shareId] = record;
    await this.#saveAppShares();
    return record;
  }

  async revokeAppShare({ shareId } = {}) {
    if (this.#disabled) {
      throw Object.assign(new Error("当前实例禁用了远程中继"), { status: 400 });
    }
    if (!this.#auth?.relayUrl || !this.#auth?.instanceId || !this.#auth?.hostSecret) {
      throw Object.assign(new Error("请先完成公网中继配对"), { status: 400 });
    }
    const cleanShareId = String(shareId || "").trim();
    if (!cleanShareId) {
      throw Object.assign(new Error("shareId 不能为空"), { status: 400 });
    }
    const response = await fetch(new URL("/relay/app-shares/revoke", this.#auth.relayUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-host-secret": this.#auth.hostSecret,
      },
      body: JSON.stringify({
        instanceId: this.#auth.instanceId,
        shareId: cleanShareId,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 404) {
      throw Object.assign(new Error(payload?.error?.message || `撤销分享链接失败（HTTP ${response.status}）`), {
        status: response.status >= 400 && response.status < 500 ? response.status : 502,
      });
    }
    const prevShare = this.#appShares[cleanShareId] || null;
    delete this.#appShares[cleanShareId];
    await this.#saveAppShares();
    return { ok: true, shareId: cleanShareId, appId: prevShare?.appId || "" };
  }

  async publishIqShare({ html, title = "", shareId = "", runToken = "" } = {}) {
    if (this.#disabled || !this.#auth?.relayUrl || !this.#auth?.instanceId || !this.#auth?.hostSecret) {
      return null;
    }
    const bodyText = typeof html === "string" ? html : "";
    if (!bodyText.trim()) {
      throw Object.assign(new Error("分享页面内容为空"), { status: 400 });
    }
    try {
      const response = await fetch(new URL("/relay/iq-shares", this.#auth.relayUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-host-secret": this.#auth.hostSecret,
        },
        body: JSON.stringify({
          instanceId: this.#auth.instanceId,
          ...(shareId ? { shareId } : {}),
          title: String(title || "").trim().slice(0, 120),
          html: bodyText,
        }),
      });
      if (response.ok) {
        const payload = await response.json().catch(() => ({}));
        if (payload?.shareUrl && payload?.shareId) {
          return {
            mode: "relay-static",
            relayShareId: payload.shareId,
            appShareToken: "",
            url: payload.shareUrl,
          };
        }
      }
      if (![404, 413, 501].includes(response.status)) {
        const errPayload = await response.json().catch(() => ({}));
        throw Object.assign(
          new Error(errPayload?.error?.message || `上传静态分享失败（HTTP ${response.status}）`),
          { status: response.status >= 400 && response.status < 500 ? response.status : 502 },
        );
      }
    } catch (error) {
      if (error?.status && ![404, 413, 501].includes(error.status)) {
        throw error;
      }
    }

    if (!runToken) return null;
    try {
      const record = await this.createAppShare({
        appId: "iq-bench-share",
        label: String(title || "SVG 测智结果对比").trim().slice(0, 60),
        readOnly: true,
      });
      if (record?.shareUrl) {
        const sep = record.shareUrl.includes("?") ? "&" : "?";
        return {
          mode: "relay-app-share",
          relayShareId: record.shareId,
          appShareToken: runToken,
          url: `${record.shareUrl}${sep}t=${encodeURIComponent(runToken)}`,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async revokeIqShare({ relayShareId = "", mode = "" } = {}) {
    if (this.#disabled || !this.#auth?.relayUrl || !this.#auth?.instanceId || !this.#auth?.hostSecret) {
      return { ok: true, skipped: true };
    }
    const cleanId = String(relayShareId || "").trim();
    if (!cleanId) return { ok: true, skipped: true };
    if (mode === "relay-app-share") {
      try {
        await this.revokeAppShare({ shareId: cleanId });
      } catch {
        // Best effort revocation.
      }
      return { ok: true, relayShareId: cleanId };
    }
    try {
      await fetch(new URL("/relay/iq-shares/revoke", this.#auth.relayUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-host-secret": this.#auth.hostSecret,
        },
        body: JSON.stringify({
          instanceId: this.#auth.instanceId,
          shareId: cleanId,
        }),
      });
    } catch {
      // Best effort revocation.
    }
    return { ok: true, relayShareId: cleanId };
  }

  #stopHeartbeat() {
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
  }

  #clearSendQueues() {
    if (this.#sendPumpTimer) {
      clearTimeout(this.#sendPumpTimer);
      this.#sendPumpTimer = null;
    }
    this.#normalPausedForDrain = false;
    for (const queue of [this.#highSendQueue, this.#normalSendQueue]) {
      for (const entry of queue.splice(0)) {
        entry.resolveOnce?.(false);
      }
    }
  }

  #schedulePump(ws, delayMs) {
    if (this.#sendPumpTimer) return;
    this.#sendPumpTimer = setTimeout(() => {
      this.#sendPumpTimer = null;
      this.#pumpSendQueues(ws);
    }, delayMs);
    this.#sendPumpTimer.unref?.();
  }

  #pumpSendQueues(ws) {
    if (this.#sendPumpActive) return;
    this.#sendPumpActive = true;
    try {
      if (this.#sendPumpTimer) {
        clearTimeout(this.#sendPumpTimer);
        this.#sendPumpTimer = null;
      }
      const highWater = Math.max(this.#wsHighWaterMark * 4, 1024 * 1024);
      while (
        ws === this.#ws
        && ws.readyState === WebSocket.OPEN
        && (this.#highSendQueue.length > 0 || this.#normalSendQueue.length > 0)
      ) {
        while (this.#highSendQueue.length > 0) {
          const next = this.#highSendQueue[0];
          if (next.resolved || next.signal?.aborted) {
            this.#highSendQueue.shift();
            next.resolveOnce(false);
            continue;
          }
          if (ws.bufferedAmount > highWater) {
            this.#schedulePump(ws, 10);
            return;
          }
          this.#highSendQueue.shift();
          try {
            ws.send(JSON.stringify(next.payload));
            next.resolveOnce(true);
          } catch {
            next.resolveOnce(false);
          }
          if (ws !== this.#ws || ws.readyState !== WebSocket.OPEN) break;
        }
        if (ws !== this.#ws || ws.readyState !== WebSocket.OPEN) break;

        if (this.#normalSendQueue.length > 0) {
          const next = this.#normalSendQueue[0];
          if (next.resolved || next.signal?.aborted) {
            this.#normalSendQueue.shift();
            next.resolveOnce(false);
            continue;
          }
          if (ws.bufferedAmount > this.#wsHighWaterMark) {
            this.#normalPausedForDrain = true;
            this.#schedulePump(ws, 15);
            return;
          }
          if (this.#normalPausedForDrain) {
            if (ws.bufferedAmount > this.#wsLowWaterMark) {
              this.#schedulePump(ws, 15);
              return;
            }
            this.#normalPausedForDrain = false;
          }
          this.#normalSendQueue.shift();
          try {
            ws.send(JSON.stringify(next.payload));
            next.resolveOnce(true);
          } catch {
            next.resolveOnce(false);
          }
        }
      }
      if (ws !== this.#ws || ws.readyState !== WebSocket.OPEN) {
        this.#clearSendQueues();
      }
    } finally {
      this.#sendPumpActive = false;
    }
  }

  #sendWsJson(ws, payload, signal, { priority = "high" } = {}) {
    if (ws !== this.#ws || ws.readyState !== WebSocket.OPEN || signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise((resolveSend) => {
      const targetQueue = priority === "normal" ? this.#normalSendQueue : this.#highSendQueue;
      const entry = {
        payload,
        signal,
        resolved: false,
        resolveOnce: null,
      };
      const onAbort = () => {
        const idx = targetQueue.indexOf(entry);
        if (idx >= 0) targetQueue.splice(idx, 1);
        entry.resolveOnce(false);
      };
      entry.resolveOnce = (ok) => {
        if (entry.resolved) return;
        entry.resolved = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        resolveSend(ok);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      targetQueue.push(entry);
      this.#pumpSendQueues(ws);
    });
  }

  connect() {
    if (this.#closed || this.#disabled || !this.#auth || !this.#targetOrigin) return;
    if (this.#ws && (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stopHeartbeat();
    this.#state = "connecting";
    this.#emitState();

    const ws = new WebSocket(relayWsUrl(this.#auth.relayUrl), {
      handshakeTimeout: this.#handshakeTimeoutMs,
      headers: {
        "x-instance-id": this.#auth.instanceId,
        "x-host-secret": this.#auth.hostSecret,
        "x-relay-caps": "stream-v1",
      },
    });
    this.#ws = ws;
    let openedAt = 0;
    let lastInboundAt = Date.now();

    ws.on("open", () => {
      openedAt = Date.now();
      lastInboundAt = openedAt;
      this.#reconnectAttempt = 0;
      this.#state = "connected";
      this.#lastError = "";
      this.#lastConnectedAt = openedAt;
      this.#emitState();

      this.#stopHeartbeat();
      this.#heartbeatTimer = setInterval(() => {
        if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) {
          this.#stopHeartbeat();
          return;
        }
        if (Date.now() - lastInboundAt > this.#heartbeatTimeoutMs) {
          this.#lastError = "中继心跳超时，正在重连";
          try { ws.terminate(); } catch {}
          return;
        }
        try { ws.ping(); } catch {}
        const pingBufferCap = Math.max(this.#wsHighWaterMark * 8, 2 * 1024 * 1024);
        if (ws.bufferedAmount <= pingBufferCap) {
          try { ws.send(JSON.stringify({ type: "ping", ts: Date.now() })); } catch {}
        }
      }, this.#heartbeatIntervalMs);
      this.#heartbeatTimer.unref?.();
    });

    ws.on("pong", () => {
      lastInboundAt = Date.now();
    });

    ws.on("ping", () => {
      lastInboundAt = Date.now();
    });

    ws.on("message", (raw) => {
      lastInboundAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === "pong" || msg.type === "registered") {
        return;
      }
      if (msg.type === "http_request") {
        void this.#handleHttpRequest(ws, msg);
      } else if (msg.type === "http_request_start" && msg.requestId) {
        this.#incomingRequestStreams.set(msg.requestId, {
          meta: msg,
          chunks: [],
          totalBytes: 0,
        });
      } else if (msg.type === "http_request_chunk" && msg.requestId) {
        const stream = this.#incomingRequestStreams.get(msg.requestId);
        if (!stream) return;
        const buf = msg.chunkBase64 ? Buffer.from(msg.chunkBase64, "base64") : Buffer.alloc(0);
        stream.totalBytes += buf.length;
        if (stream.totalBytes > MAX_STREAMED_REQUEST_BYTES) {
          this.#incomingRequestStreams.delete(msg.requestId);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: "http_response_error",
              requestId: msg.requestId,
              status: 413,
              message: "请求体过大，请减少图片数量后重试",
            }));
          }
          return;
        }
        if (buf.length) stream.chunks.push(buf);
      } else if (msg.type === "http_request_end" && msg.requestId) {
        const stream = this.#incomingRequestStreams.get(msg.requestId);
        if (!stream) return;
        this.#incomingRequestStreams.delete(msg.requestId);
        const bodyBuffer = stream.chunks.length ? Buffer.concat(stream.chunks) : Buffer.alloc(0);
        void this.#handleHttpRequest(ws, { ...stream.meta, bodyBuffer });
      } else if (msg.type === "http_request_abort" && msg.requestId) {
        this.#incomingRequestStreams.delete(msg.requestId);
        const controller = this.#inFlightAborts.get(msg.requestId);
        if (controller) controller.abort();
      }
    });

    ws.on("error", (error) => {
      this.#lastError = error?.message || "中继连接错误";
    });

    ws.on("close", (code, reason) => {
      if (this.#ws === ws) {
        this.#ws = null;
        this.#stopHeartbeat();
        this.#clearSendQueues();
        this.#activeAppRequests = 0;
        this.#activeAppSse = 0;
      }
      this.#incomingRequestStreams.clear();
      for (const controller of this.#inFlightAborts.values()) controller.abort();
      this.#inFlightAborts.clear();
      const reasonText = Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason || "");
      if (!this.#closed && code !== 1000) {
        const disconnectInfo = {
          at: Date.now(),
          code: Number(code) || 0,
          reason: reasonText || this.#lastError || "",
          uptimeMs: openedAt > 0 ? Math.max(0, Date.now() - openedAt) : 0,
        };
        this.#lastDisconnect = disconnectInfo;
        if (this.#auth) {
          process.stderr.write(`${JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "remote_bridge_disconnected",
            instanceId: this.#auth?.instanceId || this.#instanceId,
            ...disconnectInfo,
          })}\n`);
        }
      }
      if (this.#closed || !this.#auth) return;
      if (code === 4003) {
        this.#state = "revoked";
        this.#lastError = `凭证已被撤销（${reasonText || "4003"}）`;
        this.#emitState();
        return;
      }
      if (openedAt > 0 && Date.now() - openedAt >= 10_000) {
        this.#reconnectAttempt = 0;
      }
      this.#state = "disconnected";
      this.#emitState();
      const delayMs = Math.min(MAX_RECONNECT_DELAY_MS, 300 * (2 ** Math.min(6, this.#reconnectAttempt++)));
      this.#reconnectTimer = setTimeout(() => {
        this.#reconnectTimer = null;
        this.connect();
      }, delayMs);
      this.#reconnectTimer.unref?.();
    });
  }

  async #sendChunkedBytes(ws, requestId, value, signal, options = {}) {
    const chunkLimit = this.#responseChunkBytes;
    for (let offset = 0; offset < value.length; offset += chunkLimit) {
      const slice = value.subarray(offset, offset + chunkLimit);
      const sent = await this.#sendWsJson(ws, {
        type: "http_response_chunk",
        requestId,
        chunkBase64: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("base64"),
      }, signal, options);
      if (!sent) return false;
    }
    return true;
  }

  async #handleHttpRequest(ws, msg) {
    const requestId = msg.requestId;
    const isAppReq = isPluginAppPath(msg.path);
    const isSseHint = isSseRequestMeta(msg);
    const sendPriority = isAppReq ? "normal" : "high";
    const currentWs = this.#ws;
    let appSlotKind = "";
    if (isAppReq && ws === currentWs) {
      if (isSseHint) {
        if (this.#activeAppSse >= this.#maxRemoteAppSse) {
          await this.#sendWsJson(ws, {
            type: "http_response_error",
            requestId,
            status: 429,
            message: "扩展实时连接数已达上限，请稍后重试",
          }, null, { priority: "high" });
          return;
        }
        this.#activeAppSse += 1;
        appSlotKind = "sse";
      } else {
        if (this.#activeAppRequests >= this.#maxRemoteAppConcurrent) {
          await this.#sendWsJson(ws, {
            type: "http_response_error",
            requestId,
            status: 429,
            message: "扩展远控并发过高，请稍后重试",
          }, null, { priority: "high" });
          return;
        }
        this.#activeAppRequests += 1;
        appSlotKind = "request";
      }
    }

    const abortController = new AbortController();
    this.#inFlightAborts.set(requestId, abortController);
    try {
      const rawPath = String(msg.path || "/");
      if (!rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.includes("\\") || /^\/%(?:2f|5c)/i.test(rawPath)) {
        await this.#sendWsJson(ws, {
          type: "http_response_error",
          requestId,
          status: 400,
          message: "非法请求路径",
        }, null, { priority: "high" });
        return;
      }
      const targetUrl = new URL(rawPath, this.#targetOrigin);
      if (targetUrl.origin !== new URL(this.#targetOrigin).origin) {
        await this.#sendWsJson(ws, {
          type: "http_response_error",
          requestId,
          status: 400,
          message: "非法请求路径",
        }, null, { priority: "high" });
        return;
      }
      const headers = sanitizeProxyHeaders(msg.headers || {});
      const clientAcceptsGzip = acceptsGzip(headers["accept-encoding"]);
      delete headers["content-length"];
      headers["accept-encoding"] = "identity";
      if (this.#internalAuthToken) {
        headers["x-ac-bridge-token"] = this.#internalAuthToken;
      }
      headers["x-ac-via-relay"] = "1";
      if (String(msg.headers?.["x-ac-same-lan"] || "").trim() === "1") {
        headers["x-ac-same-lan"] = "1";
      }
      const shareApp = String(msg.headers?.["x-ac-share-app"] || "").trim();
      if (/^[a-z0-9-]+$/.test(shareApp)) {
        headers["x-ac-share-app"] = shareApp;
      }
      const bodyBuffer = Buffer.isBuffer(msg.bodyBuffer)
        ? msg.bodyBuffer
        : (msg.bodyBase64 ? Buffer.from(msg.bodyBase64, "base64") : undefined);
      const upstream = await fetch(targetUrl, {
        method: msg.method || "GET",
        headers,
        body: bodyBuffer && bodyBuffer.length ? bodyBuffer : undefined,
        redirect: "manual",
        signal: abortController.signal,
      });

      const responseHeaders = sanitizeProxyHeaders(Object.fromEntries(upstream.headers), { response: true });
      const hadUpstreamEncoding = Boolean(upstream.headers.get("content-encoding"));
      delete responseHeaders["content-encoding"];
      if (hadUpstreamEncoding) {
        delete responseHeaders["content-length"];
      }

      const methodUpper = String(msg.method || "GET").toUpperCase();
      const contentType = upstream.headers.get("content-type") || "";
      if (isAppReq && appSlotKind === "request" && contentType.toLowerCase().startsWith("text/event-stream")) {
        if (this.#ws === currentWs && this.#activeAppSse >= this.#maxRemoteAppSse) {
          if (upstream.body && !upstream.body.locked) {
            await upstream.body.cancel().catch(() => {});
          }
          await this.#sendWsJson(ws, {
            type: "http_response_error",
            requestId,
            status: 429,
            message: "扩展实时连接数已达上限，请稍后重试",
          }, abortController.signal, { priority: "high" });
          return;
        }
        if (this.#ws === currentWs) {
          this.#activeAppRequests = Math.max(0, this.#activeAppRequests - 1);
          this.#activeAppSse += 1;
          appSlotKind = "sse";
        }
      }

      const canCompress = Boolean(
        clientAcceptsGzip
        && methodUpper !== "HEAD"
        && upstream.status !== 204
        && upstream.status !== 304
        && upstream.body
        && isCompressibleContentType(contentType)
      );

      if (!canCompress) {
        const headSent = await this.#sendWsJson(ws, {
          type: "http_response_head",
          requestId,
          status: upstream.status,
          headers: responseHeaders,
        }, abortController.signal, { priority: sendPriority });
        if (!headSent) {
          if (upstream.body && !upstream.body.locked) {
            await upstream.body.cancel().catch(() => {});
          }
          return;
        }

        if (upstream.body) {
          const reader = upstream.body.getReader();
          const onAbort = () => {
            void reader.cancel().catch(() => {});
          };
          abortController.signal.addEventListener("abort", onAbort, { once: true });
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (ws.readyState !== WebSocket.OPEN || abortController.signal.aborted) break;
              if (!value?.length) continue;
              const sent = await this.#sendChunkedBytes(ws, requestId, value, abortController.signal, { priority: sendPriority });
              if (!sent) break;
            }
          } finally {
            abortController.signal.removeEventListener("abort", onAbort);
            if (abortController.signal.aborted) {
              await reader.cancel().catch(() => {});
            }
          }
        }
        await this.#sendWsJson(ws, { type: "http_response_end", requestId }, abortController.signal, { priority: sendPriority });
        return;
      }

      const reader = upstream.body.getReader();
      const buffered = [];
      let bufferedBytes = 0;
      let reachedEof = false;
      while (bufferedBytes < GZIP_MIN_BYTES) {
        const { done, value } = await reader.read();
        if (done) {
          reachedEof = true;
          break;
        }
        if (value?.length) {
          buffered.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          bufferedBytes += value.length;
        }
      }

      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      if (reachedEof && bufferedBytes < GZIP_MIN_BYTES) {
        const rawSmall = buffered.length ? Buffer.concat(buffered) : Buffer.alloc(0);
        responseHeaders["content-length"] = String(rawSmall.length);
        const headSent = await this.#sendWsJson(ws, {
          type: "http_response_head",
          requestId,
          status: upstream.status,
          headers: responseHeaders,
        }, abortController.signal, { priority: sendPriority });
        if (!headSent) return;
        if (rawSmall.length) {
          const sent = await this.#sendChunkedBytes(ws, requestId, rawSmall, abortController.signal, { priority: sendPriority });
          if (!sent) return;
        }
        await this.#sendWsJson(ws, { type: "http_response_end", requestId }, abortController.signal, { priority: sendPriority });
        return;
      }

      responseHeaders["content-encoding"] = "gzip";
      delete responseHeaders["content-length"];
      const headSent = await this.#sendWsJson(ws, {
        type: "http_response_head",
        requestId,
        status: upstream.status,
        headers: responseHeaders,
      }, abortController.signal, { priority: sendPriority });
      if (!headSent) {
        await reader.cancel().catch(() => {});
        return;
      }

      async function* sourceChunks() {
        for (const chunk of buffered) {
          if (chunk.length) yield chunk;
        }
        if (reachedEof) return;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.length) {
            yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          }
        }
      }

      const sourceStream = Readable.from(sourceChunks());
      const gzipStream = createGzip({ level: 1 });
      sourceStream.on("error", (err) => {
        if (!gzipStream.destroyed) gzipStream.destroy(err);
      });
      sourceStream.pipe(gzipStream);

      const onAbort = () => {
        try { sourceStream.destroy(); } catch {}
        try { gzipStream.destroy(); } catch {}
        void reader.cancel().catch(() => {});
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      try {
        for await (const compressedChunk of gzipStream) {
          if (ws.readyState !== WebSocket.OPEN || abortController.signal.aborted) break;
          if (!compressedChunk?.length) continue;
          const sent = await this.#sendChunkedBytes(ws, requestId, compressedChunk, abortController.signal, { priority: sendPriority });
          if (!sent) break;
        }
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
        if (!sourceStream.destroyed) sourceStream.destroy();
        if (!gzipStream.destroyed) gzipStream.destroy();
      }
      await this.#sendWsJson(ws, { type: "http_response_end", requestId }, abortController.signal, { priority: sendPriority });
    } catch (error) {
      if (!abortController.signal.aborted && ws.readyState === WebSocket.OPEN) {
        await this.#sendWsJson(ws, {
          type: "http_response_error",
          requestId,
          status: 502,
          message: error?.message || "本地控制服务请求失败",
        }, null, { priority: "high" });
      }
    } finally {
      if (this.#ws === currentWs) {
        if (appSlotKind === "sse") {
          this.#activeAppSse = Math.max(0, this.#activeAppSse - 1);
        } else if (appSlotKind === "request") {
          this.#activeAppRequests = Math.max(0, this.#activeAppRequests - 1);
        }
      }
      this.#inFlightAborts.delete(requestId);
    }
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stopHeartbeat();
    this.#clearSendQueues();
    this.#activeAppRequests = 0;
    this.#activeAppSse = 0;
    this.#incomingRequestStreams.clear();
    for (const controller of this.#inFlightAborts.values()) controller.abort();
    this.#inFlightAborts.clear();
    if (this.#ws) {
      const ws = this.#ws;
      this.#ws = null;
      await new Promise((resolveClose) => {
        ws.once("close", resolveClose);
        try { ws.close(1000, "shutdown"); } catch { resolveClose(); }
      });
    }
  }
}
