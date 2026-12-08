import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzip } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";

const DEFAULT_PORT = Number(process.env.PORT || 8080);
const DEFAULT_MAX_BODY_BYTES = 28 * 1024 * 1024;
const STREAM_REQUEST_THRESHOLD_BYTES = 64 * 1024;
const STREAM_REQUEST_CHUNK_BYTES = 32 * 1024;
const RELAY_WS_HIGH_WATER_MARK = 256 * 1024;
const RELAY_WS_LOW_WATER_MARK = 64 * 1024;
const MAX_PENDING_RESPONSE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_RELAY_CONCURRENT_GZIP = 3;
let relayActiveGzipCount = 0;
const pendingRelayJsonResponses = new WeakSet();

async function sendWsJsonWithBackpressure(ws, payload, isStillActive = () => true, { priority = "high" } = {}) {
  if (ws.readyState !== WebSocket.OPEN || !isStillActive()) return false;
  const highWater = priority === "high" ? Math.max(RELAY_WS_HIGH_WATER_MARK * 4, 1024 * 1024) : RELAY_WS_HIGH_WATER_MARK;
  const lowWater = priority === "high" ? RELAY_WS_HIGH_WATER_MARK : RELAY_WS_LOW_WATER_MARK;
  while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > highWater && isStillActive()) {
    await new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, 15);
      timer.unref?.();
    });
    if (ws.bufferedAmount <= lowWater) break;
  }
  if (ws.readyState !== WebSocket.OPEN || !isStillActive()) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function normalizeClientIp(raw) {
  let ip = String(raw || "").trim();
  if (!ip) return "";
  if (ip.startsWith("[")) {
    const closeIdx = ip.indexOf("]");
    if (closeIdx > 0) ip = ip.slice(1, closeIdx);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.replace(/:\d+$/, "");
  }
  if (ip.toLowerCase().startsWith("::ffff:")) {
    ip = ip.slice(7);
  }
  return ip.toLowerCase();
}

function isPrivateOrLoopbackIp(rawAddr) {
  const ip = normalizeClientIp(rawAddr);
  if (!ip) return false;
  if (ip === "::1" || ip === "localhost") return true;
  const parts = ip.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p) && Number(p) <= 255)) {
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (ip.includes(":")) {
    const firstHex = parseInt(ip.split(":")[0] || "0", 16);
    if (Number.isFinite(firstHex)) {
      if ((firstHex & 0xfe00) === 0xfc00) return true;
      if ((firstHex & 0xffc0) === 0xfe80) return true;
    }
  }
  return false;
}

export function extractRequestPublicIp(request, { trustProxy = false } = {}) {
  const remote = normalizeClientIp(request?.socket?.remoteAddress);
  const proxyTrusted = Boolean(trustProxy) || isPrivateOrLoopbackIp(remote);
  if (proxyTrusted) {
    const cfIp = Array.isArray(request?.headers?.["cf-connecting-ip"])
      ? request.headers["cf-connecting-ip"][0]
      : request?.headers?.["cf-connecting-ip"];
    const cleanCf = normalizeClientIp(cfIp);
    if (cleanCf && !isPrivateOrLoopbackIp(cleanCf)) return cleanCf;

    const xReal = Array.isArray(request?.headers?.["x-real-ip"])
      ? request.headers["x-real-ip"][0]
      : request?.headers?.["x-real-ip"];
    const cleanReal = normalizeClientIp(xReal);
    if (cleanReal && !isPrivateOrLoopbackIp(cleanReal)) return cleanReal;

    const rawXff = request?.headers?.["x-forwarded-for"];
    const xffList = (Array.isArray(rawXff) ? rawXff.join(",") : String(rawXff || ""))
      .split(",")
      .map((part) => normalizeClientIp(part))
      .filter(Boolean);
    for (let i = xffList.length - 1; i >= 0; i -= 1) {
      if (!isPrivateOrLoopbackIp(xffList[i])) return xffList[i];
    }
    if (cleanCf) return cleanCf;
    if (cleanReal) return cleanReal;
    if (xffList.length) return xffList[xffList.length - 1];
  }
  return remote;
}

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function hashToken(value) {
  return createHash("sha256").update(String(value || "")).digest("hex");
}

function relayAcceptsGzip(headerValue) {
  const raw = String(headerValue || "").toLowerCase();
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const segments = part.trim().split(";").map((s) => s.trim()).filter(Boolean);
    if (segments[0] !== "gzip") continue;
    const qSeg = segments.find((s) => s.startsWith("q="));
    if (qSeg) {
      const qVal = Number(qSeg.slice(2));
      if (Number.isFinite(qVal) && qVal <= 0) return false;
    }
    return true;
  }
  return false;
}

function sendJson(response, status, payload, extraHeaders = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed || pendingRelayJsonResponses.has(response)) {
    return;
  }
  const req = response?.req || null;
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const isHead = String(req?.method || "GET").toUpperCase() === "HEAD";
  const writeFinal = (body, compressed) => {
    if (response.headersSent || response.writableEnded || response.destroyed) return;
    response.writeHead(status, {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(body.length),
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
      ...extraHeaders,
    });
    response.end(isHead ? undefined : body);
  };
  const useGzip = !isHead
    && status !== 204
    && status !== 304
    && raw.length >= 1024
    && relayAcceptsGzip(req?.headers?.["accept-encoding"]);
  if (!useGzip || relayActiveGzipCount >= MAX_RELAY_CONCURRENT_GZIP) {
    writeFinal(raw, false);
    return;
  }
  pendingRelayJsonResponses.add(response);
  relayActiveGzipCount += 1;
  gzip(raw, { level: 1 }, (err, compressed) => {
    relayActiveGzipCount = Math.max(0, relayActiveGzipCount - 1);
    pendingRelayJsonResponses.delete(response);
    if (err || !compressed) {
      writeFinal(raw, false);
      return;
    }
    writeFinal(compressed, true);
  });
}

function parseCookies(headerValue) {
  const out = {};
  for (const part of String(headerValue || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(val);
  }
  return out;
}

const APP_ID_RE = /^[a-z0-9-]+$/;
const IQ_SHARE_ID_RE = /^[a-zA-Z0-9_-]{4,48}$/;
const MAX_APP_SHARES_PER_HOST = 64;
const MAX_IQ_SHARES_PER_HOST = 64;
const MAX_IQ_SHARE_HTML_BYTES = 512 * 1024;
const SESSION_TTL_SEC = 30 * 24 * 3600;

function sessionCookieName(instanceId) {
  return `ac_session_${String(instanceId || "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function appSessionCookieName(instanceId, appId) {
  return `ac_app_session_${String(instanceId || "").replace(/[^a-zA-Z0-9_-]/g, "_")}_${String(appId || "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function deriveSessionHmacKey(baseSecret, signingSecret = "") {
  const rawBase = String(baseSecret || "").trim();
  const rawSigning = String(signingSecret || "").trim();
  if (!rawBase) return "";
  return rawSigning ? createHmac("sha256", rawSigning).update(rawBase).digest() : rawBase;
}

function signOwnerSessionToken(
  hostRecord,
  instanceId,
  expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
  signingSecret = "",
) {
  const hmacKey = deriveSessionHmacKey(hostRecord?.browserTokenHash, signingSecret);
  if (!hmacKey || !instanceId || !Number.isSafeInteger(expSec)) return "";
  const sig = createHmac("sha256", hmacKey)
    .update(`owner:${instanceId}:${expSec}`)
    .digest("base64url");
  return `v2.${expSec}.${sig}`;
}

function verifyOwnerSessionToken(hostRecord, instanceId, rawToken, signingSecret = "") {
  if (!hostRecord || hostRecord.revoked || !rawToken) return false;
  const token = String(rawToken).trim();
  if (!token) return false;
  if (token.startsWith("v2.")) {
    const parts = token.split(".");
    if (parts.length !== 3 || !/^\d+$/.test(parts[1]) || !parts[2]) return false;
    const expSec = Number(parts[1]);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expSec) || expSec < nowSec || expSec > nowSec + SESSION_TTL_SEC + 300) return false;
    const expected = signOwnerSessionToken(hostRecord, instanceId, expSec, signingSecret);
    return Boolean(expected) && constantTimeEqual(token, expected);
  }
  const tokenHash = hashToken(token);
  return (hostRecord.sessionHashes || []).some((item) => constantTimeEqual(item, tokenHash));
}

function signShareSessionToken(
  share,
  instanceId,
  expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
  signingSecret = "",
) {
  const hmacKey = deriveSessionHmacKey(share?.tokenHash, signingSecret);
  if (!hmacKey || !instanceId || !share?.appId || !share?.shareId || !Number.isSafeInteger(expSec)) return "";
  const sig = createHmac("sha256", hmacKey)
    .update(`share:${instanceId}:${share.appId}:${share.shareId}:${expSec}`)
    .digest("base64url");
  return `v2.${share.shareId}.${expSec}.${sig}`;
}

function findVerifiedAppShare(hostRecord, instanceId, targetAppId, rawToken, signingSecret = "") {
  if (!hostRecord || hostRecord.revoked || !targetAppId || !rawToken) return null;
  const token = String(rawToken).trim();
  if (!token) return null;
  if (token.startsWith("v2.")) {
    const parts = token.split(".");
    if (parts.length !== 4 || !parts[1] || !/^\d+$/.test(parts[2]) || !parts[3]) return null;
    const shareId = parts[1];
    const expSec = Number(parts[2]);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expSec) || expSec < nowSec || expSec > nowSec + SESSION_TTL_SEC + 300) return null;
    const share = hostRecord.appShares?.[shareId];
    if (!share || share.revoked || share.appId !== targetAppId) return null;
    const expected = signShareSessionToken(share, instanceId, expSec, signingSecret);
    return Boolean(expected) && constantTimeEqual(token, expected) ? share : null;
  }
  const tokenHash = hashToken(token);
  return Object.values(hostRecord.appShares || {}).find(
    (item) =>
      item
      && !item.revoked
      && item.appId === targetAppId
      && (item.sessionHashes || []).some((h) => constantTimeEqual(h, tokenHash)),
  ) || null;
}

function hasEncodedPathTraversal(rawUrl) {
  const rawPath = String(rawUrl || "/").split("?")[0];
  return /%(?:2e|2f|5c)/i.test(rawPath);
}

async function readBodyBuffer(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("请求体过大"), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function offlineHtml(instanceId) {
  const safeId = String(instanceId || "").replace(/[<>&"']/g, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="3" />
  <title>RemoDeck · 等待主机上线</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 16px; padding: 24px; box-sizing: border-box; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 14px; color: #8b949e; line-height: 1.6; margin: 0 0 16px; }
    code { font-family: ui-monospace, monospace; background: #0d1117; padding: 2px 6px; border-radius: 6px; }
    button { background: #238636; color: #fff; border: 0; border-radius: 10px; padding: 10px 16px; font-size: 14px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>控制主机暂时离线</h1>
    <p>实例 <code>${safeId}</code> 正在尝试重新连接中继，页面将每 3 秒自动刷新。</p>
    <button type="button" onclick="location.reload()">立即重试</button>
  </div>
</body>
</html>`;
}

function unauthorizedHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RemoDeck · 需要重新扫码配对</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 16px; padding: 24px; box-sizing: border-box; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 14px; color: #8b949e; line-height: 1.6; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>登录已失效或未配对</h1>
    <p>请在 Mac 本机打开 RemoDeck 控制台，重新扫描远程访问二维码。</p>
  </div>
</body>
</html>`;
}

function shareUnauthorizedHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RemoDeck · 分享链接无效</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 16px; padding: 24px; box-sizing: border-box; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 14px; color: #8b949e; line-height: 1.6; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>分享链接无效或已被撤销</h1>
    <p>请联系主机所有者重新获取有效的扩展分享链接。</p>
  </div>
</body>
</html>`;
}

export function createRelayServer({
  port = DEFAULT_PORT,
  host = "0.0.0.0",
  relayKey = process.env.RELAY_KEY || "",
  publicUrl = process.env.RELAY_PUBLIC_URL || "",
  dataPath = process.env.RELAY_DATA_PATH || "",
  heartbeatIntervalMs = 20_000,
  requestTimeoutMs = 90_000,
  maxAppConcurrentPerHost = 24,
  maxAppSsePerHost = 6,
} = {}) {
  const effectiveRelayKey = String(relayKey || "").trim();
  const sessionSigningSecret = effectiveRelayKey || String(process.env.RELAY_SESSION_SECRET || "").trim();
  const state = {
    version: 1,
    invites: {},
    hosts: {},
    iqShares: {},
  };
  const liveSockets = new Map();
  const pendingHttpRequests = new Map();
  const iqShareHtmlCache = new Map();
  let stateWriteChain = Promise.resolve();

  const loadState = async () => {
    if (!dataPath) return;
    try {
      const parsed = JSON.parse(await readFile(dataPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        state.invites = parsed.invites && typeof parsed.invites === "object" ? { ...parsed.invites } : {};
        state.hosts = parsed.hosts && typeof parsed.hosts === "object" ? { ...parsed.hosts } : {};
        state.iqShares = parsed.iqShares && typeof parsed.iqShares === "object" ? { ...parsed.iqShares } : {};
      }
    } catch {
      // Fresh state file.
    }
  };

  const iqSharesDir = () => (dataPath ? resolve(dirname(dataPath), "iq-shares") : "");

  const sendHtmlResponse = (response, status, html, { cacheControl = "no-store", extraHeaders = {} } = {}, method = "GET") => {
    if (response.headersSent || response.writableEnded || response.destroyed) return;
    const raw = Buffer.from(String(html || ""), "utf8");
    const isHead = String(method || "GET").toUpperCase() === "HEAD";
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(raw.length),
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      ...extraHeaders,
    });
    response.end(isHead ? undefined : raw);
  };

  const iqShareNotFoundHtml = () => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SVG 测智分享已失效或不存在</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 440px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 16px; padding: 24px; box-sizing: border-box; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; font-size: 13px; color: #8b949e; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>该 SVG 测智分享链接不存在或已被撤销</h1>
    <p>请联系分享者重新生成链接，或索取离线 .html 结果文件直接打开查看。</p>
  </div>
</body>
</html>`;

  const persistState = async () => {
    if (!dataPath) return;
    const payload = JSON.stringify(state, null, 2);
    stateWriteChain = stateWriteChain.then(async () => {
      await mkdir(dirname(dataPath), { recursive: true, mode: 0o700 });
      const tmp = `${dataPath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, dataPath);
    });
    return stateWriteChain;
  };

  const resolvedPublicOrigin = (request) => {
    if (publicUrl) return publicUrl.replace(/\/+$/, "");
    const proto = String(request.headers["x-forwarded-proto"] || "http").split(",")[0].trim() || "http";
    const reqHost = String(request.headers["x-forwarded-host"] || request.headers.host || `127.0.0.1:${port}`).split(",")[0].trim();
    return `${proto}://${reqHost}`;
  };

  const isSecureRequest = (request) => {
    if (publicUrl.startsWith("https://")) return true;
    const proto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    return proto === "https" || Boolean(request.socket?.encrypted);
  };

  const buildSessionCookie = (name, path, sessionToken, request) => {
    const cookieParts = [
      `${name}=${encodeURIComponent(sessionToken)}`,
      `Path=${path}`,
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${SESSION_TTL_SEC}`,
    ];
    if (isSecureRequest(request)) cookieParts.push("Secure");
    return cookieParts.join("; ");
  };

  const buildOwnerSessionCookie = (instanceId, sessionToken, request) =>
    buildSessionCookie(sessionCookieName(instanceId), `/i/${encodeURIComponent(instanceId)}/`, sessionToken, request);

  const buildShareSessionCookie = (instanceId, appId, sessionToken, request) =>
    buildSessionCookie(
      appSessionCookieName(instanceId, appId),
      `/i/${encodeURIComponent(instanceId)}/apps/${encodeURIComponent(appId)}/`,
      sessionToken,
      request,
    );

  const requireAdminKey = (request) => {
    if (!effectiveRelayKey) {
      throw Object.assign(new Error("RELAY_KEY 未配置"), { status: 503 });
    }
    const provided = request.headers["x-relay-key"] || "";
    if (!constantTimeEqual(provided, effectiveRelayKey)) {
      throw Object.assign(new Error("管理密钥无效"), { status: 403 });
    }
  };

  const cancelPendingForHost = (instanceId, reason = "主机连接已断开", { ws = null } = {}) => {
    for (const [reqId, pending] of [...pendingHttpRequests.entries()]) {
      if (pending.instanceId !== instanceId) continue;
      if (ws && pending.ws !== ws) continue;
      pendingHttpRequests.delete(reqId);
      clearTimeout(pending.timer);
      if (!pending.response.headersSent) {
        sendJson(pending.response, 502, { error: { code: "host_disconnected", message: reason } });
      } else if (!pending.response.writableEnded && !pending.response.destroyed) {
        pending.response.end();
      }
    }
  };

  const authenticateHost = (instanceId, hostSecret) => {
    const hostRecord = state.hosts[instanceId];
    if (!hostRecord || hostRecord.revoked) return null;
    if (!constantTimeEqual(hashToken(hostSecret), hostRecord.hostSecretHash)) return null;
    return hostRecord;
  };

  const ensureHostAppShares = (hostRecord) => {
    if (!hostRecord.appShares || typeof hostRecord.appShares !== "object") {
      hostRecord.appShares = {};
    }
    return hostRecord.appShares;
  };

  const requireHostOrAdmin = (request, instanceId, body = {}) => {
    const hostRecord = state.hosts[instanceId];
    const hasAdminKey = Boolean(effectiveRelayKey && constantTimeEqual(request.headers["x-relay-key"], effectiveRelayKey));
    const providedSecret = String(body?.hostSecret || request.headers["x-host-secret"] || "");
    const hasHostSecret = Boolean(
      providedSecret
      && hostRecord
      && !hostRecord.revoked
      && constantTimeEqual(hashToken(providedSecret), hostRecord.hostSecretHash),
    );
    if (!hasAdminKey && !hasHostSecret) {
      throw Object.assign(new Error("无权管理该主机分享链接"), { status: 403 });
    }
    if (!hostRecord || hostRecord.revoked) {
      throw Object.assign(new Error("主机不存在或已撤销"), { status: 404 });
    }
    return hostRecord;
  };

  const server = http.createServer(async (request, response) => {
    try {
      const origin = resolvedPublicOrigin(request);
      const url = new URL(request.url || "/", origin);
      const pathname = url.pathname;

      if (pathname === "/health" && request.method === "GET") {
        sendJson(response, 200, {
          ok: true,
          service: "agent-control-relay",
          onlineHosts: liveSockets.size,
          totalHosts: Object.values(state.hosts).filter((item) => !item.revoked).length,
        });
        return;
      }

      if (pathname === "/admin/invites" && request.method === "POST") {
        requireAdminKey(request);
        const raw = await readBodyBuffer(request, 64 * 1024);
        let body = {};
        if (raw.length) body = JSON.parse(raw.toString("utf8"));
        const code = randomBytes(12).toString("base64url");
        state.invites[code] = {
          label: String(body.label || "").trim().slice(0, 80),
          createdAt: Date.now(),
          usedAt: null,
          usedByInstanceId: null,
        };
        await persistState();
        sendJson(response, 201, {
          inviteCode: code,
          label: state.invites[code].label,
          createdAt: state.invites[code].createdAt,
        });
        return;
      }

      if (pathname === "/relay/register" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 64 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const inviteCode = String(body.inviteCode || "").trim();
        const invite = state.invites[inviteCode];
        if (!invite || invite.usedAt) {
          sendJson(response, 403, { error: { code: "invalid_invite", message: "邀请码无效或已被使用" } });
          return;
        }
        const instanceId = String(body.instanceId || randomBytes(6).toString("hex"))
          .replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 48) || randomBytes(6).toString("hex");
        const label = String(body.label || invite.label || "Mac").trim().slice(0, 80);
        const hostSecret = randomBytes(24).toString("base64url");
        const browserToken = randomBytes(24).toString("base64url");

        invite.usedAt = Date.now();
        invite.usedByInstanceId = instanceId;
        state.hosts[instanceId] = {
          instanceId,
          label,
          hostSecretHash: hashToken(hostSecret),
          browserTokenHash: hashToken(browserToken),
          sessionHashes: [],
          revoked: false,
          createdAt: Date.now(),
        };
        await persistState();
        const pairUrl = `${origin}/connect/${encodeURIComponent(instanceId)}/${encodeURIComponent(browserToken)}`;
        sendJson(response, 200, {
          instanceId,
          label,
          hostSecret,
          browserToken,
          pairUrl,
          relayUrl: origin,
        });
        return;
      }

      if (pathname === "/relay/revoke" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 64 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const instanceId = String(body.instanceId || "").trim();
        const hostRecord = state.hosts[instanceId];
        const hasAdminKey = effectiveRelayKey && constantTimeEqual(request.headers["x-relay-key"], effectiveRelayKey);
        const hasHostSecret = hostRecord && constantTimeEqual(hashToken(body.hostSecret || request.headers["x-host-secret"]), hostRecord.hostSecretHash);
        if (!hasAdminKey && !hasHostSecret) {
          sendJson(response, 403, { error: { message: "无权撤销该主机凭证" } });
          return;
        }
        if (hostRecord) {
          hostRecord.revoked = true;
          hostRecord.sessionHashes = [];
          hostRecord.appShares = {};
          await persistState();
        }
        const ws = liveSockets.get(instanceId);
        if (ws) {
          ws.close(4003, "revoked");
          liveSockets.delete(instanceId);
        }
        cancelPendingForHost(instanceId, "主机凭证已撤销");
        sendJson(response, 200, { ok: true, instanceId });
        return;
      }

      if (pathname === "/relay/app-shares" && request.method === "GET") {
        const instanceId = String(url.searchParams.get("instanceId") || "").trim();
        const hostRecord = requireHostOrAdmin(request, instanceId);
        const shares = Object.values(hostRecord.appShares || {})
          .filter((item) => item && !item.revoked)
          .map((item) => ({
            shareId: item.shareId,
            appId: item.appId,
            label: item.label || "",
            readOnly: Boolean(item.readOnly),
            createdAt: item.createdAt || 0,
            activeSessions: Array.isArray(item.sessionHashes) ? item.sessionHashes.length : 0,
          }))
          .sort((a, b) => b.createdAt - a.createdAt);
        sendJson(response, 200, { ok: true, instanceId, shares });
        return;
      }

      if (pathname === "/relay/app-shares" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 64 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const instanceId = String(body.instanceId || "").trim();
        const hostRecord = requireHostOrAdmin(request, instanceId, body);
        const appId = String(body.appId || "").trim();
        if (!APP_ID_RE.test(appId)) {
          sendJson(response, 400, { error: { code: "invalid_app_id", message: "无效的扩展标识" } });
          return;
        }
        const appShares = ensureHostAppShares(hostRecord);
        const activeCount = Object.values(appShares).filter((item) => item && !item.revoked).length;
        if (activeCount >= MAX_APP_SHARES_PER_HOST) {
          sendJson(response, 409, { error: { code: "share_limit_reached", message: "单台主机最多创建 64 个活跃扩展分享链接" } });
          return;
        }
        const shareId = randomBytes(8).toString("hex");
        const shareToken = randomBytes(24).toString("base64url");
        const label = String(body.label || "").trim().slice(0, 80);
        const readOnly = Boolean(body.readOnly);
        const createdAt = Date.now();
        appShares[shareId] = {
          shareId,
          appId,
          label,
          readOnly,
          tokenHash: hashToken(shareToken),
          sessionHashes: [],
          createdAt,
          revoked: false,
        };
        await persistState();
        const shareUrl = `${origin}/share/${encodeURIComponent(instanceId)}/${encodeURIComponent(shareToken)}`;
        sendJson(response, 201, {
          ok: true,
          shareId,
          instanceId,
          appId,
          label,
          readOnly,
          shareUrl,
          createdAt,
        });
        return;
      }

      if (pathname === "/relay/app-shares/revoke" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 64 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const instanceId = String(body.instanceId || "").trim();
        const hostRecord = requireHostOrAdmin(request, instanceId, body);
        const shareId = String(body.shareId || "").trim();
        const share = hostRecord.appShares?.[shareId];
        if (!share) {
          sendJson(response, 404, { error: { code: "not_found", message: "分享链接不存在" } });
          return;
        }
        share.revoked = true;
        share.sessionHashes = [];
        delete hostRecord.appShares[shareId];
        await persistState();
        sendJson(response, 200, { ok: true, instanceId, shareId });
        return;
      }

      const connectMatch = pathname.match(/^\/connect\/([^/]+)\/([^/]+)\/?$/);
      if (connectMatch && request.method === "GET") {
        const instanceId = decodeURIComponent(connectMatch[1]);
        const browserToken = decodeURIComponent(connectMatch[2]);
        const hostRecord = state.hosts[instanceId];
        if (!hostRecord || hostRecord.revoked || !constantTimeEqual(hashToken(browserToken), hostRecord.browserTokenHash)) {
          response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          response.end(unauthorizedHtml());
          return;
        }
        const sessionToken = signOwnerSessionToken(hostRecord, instanceId, Math.floor(Date.now() / 1000) + SESSION_TTL_SEC, sessionSigningSecret);
        if (!sessionToken) {
          response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          response.end(unauthorizedHtml());
          return;
        }
        response.writeHead(302, {
          "Set-Cookie": buildOwnerSessionCookie(instanceId, sessionToken, request),
          Location: `/i/${encodeURIComponent(instanceId)}/`,
          "Cache-Control": "no-store",
        });
        response.end();
        return;
      }

      const shareMatch = pathname.match(/^\/share\/([^/]+)\/([^/]+)\/?$/);
      if (shareMatch && request.method === "GET") {
        let instanceId = "";
        let shareToken = "";
        try {
          instanceId = decodeURIComponent(shareMatch[1]);
          shareToken = decodeURIComponent(shareMatch[2]);
        } catch {
          response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          response.end(shareUnauthorizedHtml());
          return;
        }
        const hostRecord = state.hosts[instanceId];
        const tokenHash = shareToken ? hashToken(shareToken) : "";
        const share = hostRecord && !hostRecord.revoked && tokenHash
          ? Object.values(hostRecord.appShares || {}).find(
              (item) => item && !item.revoked && constantTimeEqual(tokenHash, item.tokenHash),
            )
          : null;
        if (!share || !APP_ID_RE.test(share.appId || "")) {
          response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          response.end(shareUnauthorizedHtml());
          return;
        }
        const sessionToken = signShareSessionToken(share, instanceId, Math.floor(Date.now() / 1000) + SESSION_TTL_SEC, sessionSigningSecret);
        if (!sessionToken) {
          response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          response.end(shareUnauthorizedHtml());
          return;
        }
        response.writeHead(302, {
          "Set-Cookie": buildShareSessionCookie(instanceId, share.appId, sessionToken, request),
          Location: `/i/${encodeURIComponent(instanceId)}/apps/${encodeURIComponent(share.appId)}/${url.search}`,
          "Cache-Control": "no-store",
        });
        response.end();
        return;
      }

      const instanceBareMatch = pathname.match(/^\/i\/([^/]+)$/);
      if (instanceBareMatch) {
        response.writeHead(302, { Location: `${pathname}/${url.search}` });
        response.end();
        return;
      }

      const instanceMatch = pathname.match(/^\/i\/([^/]+)(\/.*)$/);
      if (instanceMatch) {
        const instanceId = decodeURIComponent(instanceMatch[1]);
        const subPath = instanceMatch[2];
        let invalidSubPath = subPath.startsWith("//") || subPath.includes("\\") || /^\/%(?:2f|5c)/i.test(subPath);
        if (!invalidSubPath) {
          try {
            invalidSubPath = new URL(`${subPath}${url.search}`, "http://ac-internal.local").origin !== "http://ac-internal.local";
          } catch {
            invalidSubPath = true;
          }
        }
        if (invalidSubPath) {
          sendJson(response, 400, { error: { code: "invalid_path", message: "非法请求路径" } });
          return;
        }
        const forwardPath = `${subPath}${url.search}`;
        const hostRecord = state.hosts[instanceId];
        const cookies = parseCookies(request.headers.cookie);
        const sessionToken = cookies[sessionCookieName(instanceId)];
        const ownerAuthed = verifyOwnerSessionToken(hostRecord, instanceId, sessionToken, sessionSigningSecret);
        let matchedAppShare = null;
        if (!ownerAuthed && hostRecord && !hostRecord.revoked) {
          const appPathMatch = instanceMatch[2].match(/^\/apps\/([a-z0-9-]+)(\/.*)$/);
          if (appPathMatch && !hasEncodedPathTraversal(request.url)) {
            const targetAppId = appPathMatch[1];
            const appToken = cookies[appSessionCookieName(instanceId, targetAppId)];
            matchedAppShare = findVerifiedAppShare(hostRecord, instanceId, targetAppId, appToken, sessionSigningSecret);
          }
        }
        const authed = ownerAuthed || Boolean(matchedAppShare);
        const isAppRootPath = /^\/apps\/[a-z0-9-]+\/?$/.test(instanceMatch[2]);
        if (!authed) {
          const acceptsHtml = String(request.headers.accept || "").includes("text/html") && (instanceMatch[2] === "/" || isAppRootPath);
          if (acceptsHtml) {
            response.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            response.end(isAppRootPath ? shareUnauthorizedHtml() : unauthorizedHtml());
          } else {
            sendJson(response, 401, { error: { code: "unauthorized", message: "会话未认证，请重新扫码配对" } });
          }
          return;
        }
        if (!ownerAuthed && matchedAppShare?.readOnly && !["GET", "HEAD"].includes(String(request.method || "GET").toUpperCase())) {
          sendJson(response, 403, { error: { code: "read_only_share", message: "当前分享链接仅支持只读浏览" } });
          return;
        }

        const ws = liveSockets.get(instanceId);
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          const acceptsSse = String(request.headers.accept || "").includes("text/event-stream") || instanceMatch[2] === "/api/events";
          if (acceptsSse) {
            response.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-store",
            });
            response.write(`retry: 2000\nevent: host_offline\ndata: ${JSON.stringify({ offline: true, instanceId })}\n\n`);
            response.end();
            return;
          }
          const acceptsHtml = String(request.headers.accept || "").includes("text/html") && (instanceMatch[2] === "/" || isAppRootPath);
          if (acceptsHtml) {
            response.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            response.end(offlineHtml(instanceId));
            return;
          }
          sendJson(response, 503, { error: { code: "host_offline", message: "Mac 控制主机当前离线，正在等待重连" } });
          return;
        }

        const isAppPath = instanceMatch[2] === "/apps" || instanceMatch[2].startsWith("/apps/");
        const isSse = instanceMatch[2] === "/api/events" || String(request.headers.accept || "").includes("text/event-stream");
        if (isAppPath) {
          let activeAppCount = 0;
          for (const pending of pendingHttpRequests.values()) {
            if (pending.instanceId === instanceId && pending.isAppPath && pending.isSse === isSse) {
              activeAppCount += 1;
            }
          }
          const limit = isSse ? maxAppSsePerHost : maxAppConcurrentPerHost;
          if (activeAppCount >= limit) {
            sendJson(
              response,
              429,
              {
                error: {
                  code: isSse ? "app_sse_limited" : "app_rate_limited",
                  message: isSse ? "扩展实时连接数已达上限，请稍后重试" : "扩展远控并发过高，请稍后重试",
                },
              },
              { "Retry-After": "1" },
            );
            return;
          }
        }

        const body = request.method === "GET" || request.method === "HEAD"
          ? Buffer.alloc(0)
          : await readBodyBuffer(request);
        const requestId = randomUUID();
        const timeoutMs = isSse ? 0 : requestTimeoutMs;
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              const pending = pendingHttpRequests.get(requestId);
              if (!pending) return;
              pendingHttpRequests.delete(requestId);
              if (!response.headersSent) {
                sendJson(response, 504, { error: { code: "gateway_timeout", message: "主机响应超时" } });
              } else if (!response.writableEnded) {
                response.end();
              }
            }, timeoutMs)
          : null;
        timer?.unref?.();

        let refreshSetCookie = "";
        if (request.method === "GET") {
          if (ownerAuthed && instanceMatch[2] === "/") {
            const nextToken = signOwnerSessionToken(hostRecord, instanceId, Math.floor(Date.now() / 1000) + SESSION_TTL_SEC, sessionSigningSecret);
            if (nextToken) {
              refreshSetCookie = buildOwnerSessionCookie(instanceId, nextToken, request);
            }
          } else if (!ownerAuthed && matchedAppShare && isAppRootPath) {
            const nextToken = signShareSessionToken(matchedAppShare, instanceId, Math.floor(Date.now() / 1000) + SESSION_TTL_SEC, sessionSigningSecret);
            if (nextToken) {
              refreshSetCookie = buildShareSessionCookie(instanceId, matchedAppShare.appId, nextToken, request);
            }
          }
        }
        pendingHttpRequests.set(requestId, {
          instanceId,
          ws,
          response,
          timer,
          isSse,
          isAppPath,
          refreshSetCookie,
        });
        const cleanup = () => {
          const pending = pendingHttpRequests.get(requestId);
          if (!pending) return;
          pendingHttpRequests.delete(requestId);
          clearTimeout(pending.timer);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "http_request_abort", requestId }));
          }
        };
        request.once("aborted", cleanup);
        response.once("close", cleanup);

        const forwardHeaders = { ...request.headers };
        delete forwardHeaders.cookie;
        delete forwardHeaders.host;
        delete forwardHeaders["x-ac-share-app"];
        delete forwardHeaders["x-ac-same-lan"];
        forwardHeaders["x-ac-via-relay"] = "1";
        const clientIp = extractRequestPublicIp(request);
        if (ws.hostPublicIp && clientIp && ws.hostPublicIp === clientIp) {
          forwardHeaders["x-ac-same-lan"] = "1";
        }
        if (!ownerAuthed && matchedAppShare) {
          forwardHeaders["x-ac-share-app"] = matchedAppShare.appId;
        }
        const uploadPriority = isAppPath ? "normal" : "high";
        if (ws.supportsStreamV1 && body.length > STREAM_REQUEST_THRESHOLD_BYTES) {
          const isStillActive = () => pendingHttpRequests.has(requestId);
          const started = await sendWsJsonWithBackpressure(ws, {
            type: "http_request_start",
            requestId,
            method: request.method,
            path: forwardPath,
            headers: forwardHeaders,
            totalBytes: body.length,
          }, isStillActive, { priority: uploadPriority });
          if (!started) return;
          for (let offset = 0; offset < body.length; offset += STREAM_REQUEST_CHUNK_BYTES) {
            const slice = body.subarray(offset, offset + STREAM_REQUEST_CHUNK_BYTES);
            const ok = await sendWsJsonWithBackpressure(ws, {
              type: "http_request_chunk",
              requestId,
              chunkBase64: slice.toString("base64"),
            }, isStillActive, { priority: uploadPriority });
            if (!ok) return;
          }
          await sendWsJsonWithBackpressure(ws, {
            type: "http_request_end",
            requestId,
          }, isStillActive, { priority: uploadPriority });
          return;
        }
        ws.send(JSON.stringify({
          type: "http_request",
          requestId,
          method: request.method,
          path: forwardPath,
          headers: forwardHeaders,
          bodyBase64: body.length ? body.toString("base64") : "",
        }));
        return;
      }

      if (pathname === "/relay/iq-shares" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 1024 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const instanceId = String(body.instanceId || "").trim();
        const hostRecord = state.hosts[instanceId];
        const hasAdminKey = effectiveRelayKey && constantTimeEqual(request.headers["x-relay-key"], effectiveRelayKey);
        const hasHostSecret = Boolean(
          hostRecord
          && !hostRecord.revoked
          && constantTimeEqual(hashToken(body.hostSecret || request.headers["x-host-secret"]), hostRecord.hostSecretHash),
        );
        if (!hasAdminKey && !hasHostSecret) {
          sendJson(response, 403, { error: { code: "forbidden", message: "无权发布静态分享" } });
          return;
        }
        const html = typeof body.html === "string" ? body.html : "";
        if (!html.trim()) {
          sendJson(response, 400, { error: { code: "invalid_html", message: "分享页面内容不能为空" } });
          return;
        }
        const htmlBytes = Buffer.byteLength(html, "utf8");
        if (htmlBytes > MAX_IQ_SHARE_HTML_BYTES) {
          sendJson(response, 413, { error: { code: "payload_too_large", message: "分享页面体积超过 512 KB 上限" } });
          return;
        }

        const requestedId = String(body.shareId || "").trim();
        let shareId = "";
        if (requestedId && IQ_SHARE_ID_RE.test(requestedId)) {
          const existing = state.iqShares[requestedId];
          if (!existing || existing.instanceId === instanceId || hasAdminKey) {
            shareId = requestedId;
          }
        }
        if (!shareId) {
          shareId = randomBytes(9).toString("base64url");
        }

        const hostShareEntries = Object.entries(state.iqShares || {})
          .filter(([id, item]) => id !== shareId && item?.instanceId === instanceId)
          .sort((a, b) => (Number(a[1]?.createdAt) || 0) - (Number(b[1]?.createdAt) || 0));
        while (hostShareEntries.length >= MAX_IQ_SHARES_PER_HOST) {
          const oldest = hostShareEntries.shift();
          if (!oldest) break;
          const [oldId] = oldest;
          delete state.iqShares[oldId];
          iqShareHtmlCache.delete(oldId);
          const dir = iqSharesDir();
          if (dir) {
            await rm(resolve(dir, `${oldId}.html`), { force: true }).catch(() => {});
          }
        }

        const dir = iqSharesDir();
        if (dir) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const targetPath = resolve(dir, `${shareId}.html`);
          const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
          await writeFile(tmpPath, html, { encoding: "utf8", mode: 0o600 });
          await rename(tmpPath, targetPath);
        }
        iqShareHtmlCache.set(shareId, html);
        state.iqShares[shareId] = {
          shareId,
          instanceId,
          title: String(body.title || "").trim().slice(0, 120),
          bytes: htmlBytes,
          createdAt: Date.now(),
        };
        await persistState();
        sendJson(response, 201, {
          ok: true,
          shareId,
          shareUrl: `${origin}/iq/${encodeURIComponent(shareId)}`,
        });
        return;
      }

      if (pathname === "/relay/iq-shares/revoke" && request.method === "POST") {
        const raw = await readBodyBuffer(request, 64 * 1024);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        const instanceId = String(body.instanceId || "").trim();
        const hostRecord = state.hosts[instanceId];
        const hasAdminKey = effectiveRelayKey && constantTimeEqual(request.headers["x-relay-key"], effectiveRelayKey);
        const hasHostSecret = Boolean(
          hostRecord
          && !hostRecord.revoked
          && constantTimeEqual(hashToken(body.hostSecret || request.headers["x-host-secret"]), hostRecord.hostSecretHash),
        );
        if (!hasAdminKey && !hasHostSecret) {
          sendJson(response, 403, { error: { code: "forbidden", message: "无权撤销静态分享" } });
          return;
        }
        const shareId = String(body.shareId || "").trim();
        if (!shareId || !IQ_SHARE_ID_RE.test(shareId)) {
          sendJson(response, 400, { error: { code: "invalid_share_id", message: "shareId 无效" } });
          return;
        }
        const existing = state.iqShares[shareId];
        if (existing && existing.instanceId !== instanceId && !hasAdminKey) {
          sendJson(response, 403, { error: { code: "forbidden", message: "无权撤销其他主机的静态分享" } });
          return;
        }
        delete state.iqShares[shareId];
        iqShareHtmlCache.delete(shareId);
        const dir = iqSharesDir();
        if (dir) {
          await rm(resolve(dir, `${shareId}.html`), { force: true }).catch(() => {});
        }
        await persistState();
        sendJson(response, 200, { ok: true, shareId });
        return;
      }

      const iqShareMatch = pathname.match(/^\/iq\/([a-zA-Z0-9_-]+)$/);
      if (iqShareMatch && (request.method === "GET" || request.method === "HEAD")) {
        const shareId = iqShareMatch[1];
        const record = state.iqShares?.[shareId];
        const hostRecord = record ? state.hosts?.[record.instanceId] : null;
        if (!record || !hostRecord || hostRecord.revoked) {
          sendHtmlResponse(response, 404, iqShareNotFoundHtml(), {}, request.method);
          return;
        }
        let html = iqShareHtmlCache.get(shareId) || "";
        if (!html) {
          const dir = iqSharesDir();
          if (dir) {
            try {
              html = await readFile(resolve(dir, `${shareId}.html`), "utf8");
              iqShareHtmlCache.set(shareId, html);
            } catch {
              html = "";
            }
          }
        }
        if (!html) {
          sendHtmlResponse(response, 404, iqShareNotFoundHtml(), {}, request.method);
          return;
        }
        sendHtmlResponse(response, 200, html, {
          cacheControl: "public, max-age=300",
          extraHeaders: {
            "Content-Security-Policy": "sandbox allow-scripts allow-downloads",
          },
        }, request.method);
        return;
      }

      sendJson(response, 404, { error: { message: "中继路由不存在" } });
    } catch (error) {
      sendJson(response, Number(error?.status) || 500, {
        error: { message: error?.message || "中继服务异常" },
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url || "/", `http://${request.headers.host || "127.0.0.1"}`);
    if (url.pathname !== "/relay/host") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const instanceId = String(request.headers["x-instance-id"] || url.searchParams.get("instanceId") || "").trim();
    const hostSecret = String(request.headers["x-host-secret"] || url.searchParams.get("hostSecret") || "").trim();
    const hostRecord = authenticateHost(instanceId, hostSecret);
    if (!hostRecord) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const caps = String(request.headers["x-relay-caps"] || "");
    const hostPublicIp = extractRequestPublicIp(request);
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, { instanceId, hostRecord, caps, hostPublicIp });
    });
  });

  wss.on("connection", (ws, { instanceId, hostRecord, caps = "", hostPublicIp = "" }) => {
    const previous = liveSockets.get(instanceId);
    liveSockets.set(instanceId, ws);
    if (previous && previous !== ws) {
      cancelPendingForHost(instanceId, "主机连接已重建，请重试", { ws: previous });
      try { previous.close(4000, "replaced"); } catch {}
    }
    ws.isAlive = true;
    ws.hostPublicIp = String(hostPublicIp || "").trim();
    ws.supportsStreamV1 = String(caps || "")
      .split(",")
      .map((s) => s.trim())
      .includes("stream-v1");

    ws.send(JSON.stringify({
      type: "registered",
      instanceId,
      label: hostRecord.label,
    }));

    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("ping", () => {
      ws.isAlive = true;
    });

    ws.on("message", (raw) => {
      ws.isAlive = true;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }
      const pending = pendingHttpRequests.get(msg.requestId);
      if (!pending || pending.ws !== ws) return;

      if (msg.type === "http_response_head") {
        clearTimeout(pending.timer);
        if (!pending.response.headersSent && !pending.response.destroyed) {
          const headers = { ...(msg.headers || {}) };
          delete headers["set-cookie"];
          delete headers["transfer-encoding"];
          if (pending.refreshSetCookie) {
            headers["set-cookie"] = pending.refreshSetCookie;
          }
          const isSseHead = String(headers["content-type"] || "").toLowerCase().startsWith("text/event-stream");
          if (isSseHead && !headers["x-accel-buffering"]) {
            headers["x-accel-buffering"] = "no";
          }
          pending.response.writeHead(Number(msg.status) || 200, headers);
          if (isSseHead) {
            pending.response.flushHeaders?.();
          }
        }
      } else if (msg.type === "http_response_chunk") {
        if (!pending.response.writableEnded && !pending.response.destroyed && msg.chunkBase64) {
          const chunk = Buffer.from(msg.chunkBase64, "base64");
          const maxBuf = pending.isSse ? MAX_PENDING_SSE_BUFFER_BYTES : MAX_PENDING_RESPONSE_BUFFER_BYTES;
          if ((pending.response.writableLength || 0) + chunk.length > maxBuf) {
            pendingHttpRequests.delete(msg.requestId);
            clearTimeout(pending.timer);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "http_request_abort", requestId: msg.requestId }));
            }
            try { pending.response.destroy(); } catch {}
            return;
          }
          pending.response.write(chunk);
        }
      } else if (msg.type === "http_response_end") {
        pendingHttpRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (!pending.response.writableEnded && !pending.response.destroyed) {
          pending.response.end();
        }
      } else if (msg.type === "http_response_error") {
        pendingHttpRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (!pending.response.headersSent) {
          sendJson(pending.response, Number(msg.status) || 502, {
            error: { message: msg.message || "本地控制服务响应失败" },
          });
        } else if (!pending.response.writableEnded) {
          pending.response.end();
        }
      }
    });

    ws.on("close", () => {
      if (liveSockets.get(instanceId) === ws) {
        liveSockets.delete(instanceId);
      }
      cancelPendingForHost(instanceId, "主机连接已断开", { ws });
    });
  });

  const heartbeat = setInterval(() => {
    for (const [instanceId, ws] of [...liveSockets.entries()]) {
      if (ws.isAlive === false) {
        liveSockets.delete(instanceId);
        try { ws.terminate(); } catch {}
        cancelPendingForHost(instanceId, "主机心跳超时", { ws });
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  let actualPort = port;
  return {
    server,
    get port() {
      return actualPort;
    },
    get url() {
      return `http://127.0.0.1:${actualPort}`;
    },
    async start() {
      await loadState();
      await new Promise((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(port, host, () => {
          server.off("error", rejectStart);
          const addr = server.address();
          actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolveStart();
        });
      });
      return this;
    },
    async close() {
      clearInterval(heartbeat);
      for (const ws of liveSockets.values()) {
        try { ws.close(); } catch {}
      }
      liveSockets.clear();
      for (const pending of pendingHttpRequests.values()) {
        clearTimeout(pending.timer);
        try {
          if (!pending.response.writableEnded && !pending.response.destroyed) {
            pending.response.end();
          }
        } catch {}
      }
      pendingHttpRequests.clear();
      await new Promise((resolveClose) => wss.close(resolveClose));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
      await stateWriteChain.catch(() => {});
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const relay = createRelayServer();
  await relay.start();
  process.stdout.write(`Agent Control Relay listening on ${relay.url}\n`);
  const shutdown = async () => {
    await relay.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
