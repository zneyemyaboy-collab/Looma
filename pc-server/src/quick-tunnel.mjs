import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import QRCode from "qrcode";
import { defaultDataDir } from "./instance-identity.mjs";
import {
  cloudflaredInstallHint,
  execFileCrossPlatform,
  killProcessTreeCrossPlatform,
  providerCandidatePaths,
  resolveExecutableCrossPlatform,
  spawnCrossPlatform,
  tailscaleInstallHint,
} from "./platform.mjs";

export const PROXY_SIGNAL_HEADERS = Object.freeze([
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cdn-loop",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
  "true-client-ip",
]);

const PROXY_SIGNAL_HEADER_SET = new Set(PROXY_SIGNAL_HEADERS);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_TUNNEL_SESSIONS = 16;
const TUNNEL_SESSION_TTL_SEC = 30 * 24 * 3600;

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function hashToken(value) {
  return createHash("sha256").update(String(value || "")).digest("hex");
}

function parseCookies(headerValue) {
  const out = {};
  for (const part of String(headerValue || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(rawVal);
    } catch {
      out[name] = rawVal;
    }
  }
  return out;
}

function readHeader(headers, targetLower) {
  if (!headers || typeof headers !== "object") return "";
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== targetLower) continue;
    if (Array.isArray(value)) return value.join(", ");
    return String(value ?? "");
  }
  return "";
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function tunnelAuthPath(dataDir = defaultDataDir()) {
  return resolve(dataDir, "tunnel-auth.json");
}

export function isLoopbackSocketAddress(remoteAddress) {
  const addr = String(remoteAddress || "").trim().toLowerCase();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function parseHostHeaderHostname(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw || raw.includes(",") || /[\s/@\\?#]/.test(raw)) return "";
  if (raw.startsWith("[")) {
    const match = raw.match(/^(\[[0-9a-f:.]+\])(?::(\d+))?$/);
    if (!match) return "";
    if (match[2] && Number(match[2]) > 65535) return "";
    return match[1];
  }
  const colonCount = (raw.match(/:/g) || []).length;
  if (colonCount > 1) return "";
  if (colonCount === 1) {
    const idx = raw.lastIndexOf(":");
    const port = raw.slice(idx + 1);
    if (!/^\d+$/.test(port) || Number(port) > 65535) return "";
    return raw.slice(0, idx);
  }
  return raw;
}

export function isDirectLoopbackRequest(request) {
  if (!isLoopbackSocketAddress(request?.socket?.remoteAddress)) return false;
  const headers = request?.headers || {};
  for (const [name, value] of Object.entries(headers)) {
    if (!PROXY_SIGNAL_HEADER_SET.has(name.toLowerCase())) continue;
    const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
    if (text.trim()) return false;
  }
  const hostname = parseHostHeaderHostname(readHeader(headers, "host"));
  return LOOPBACK_HOSTNAMES.has(hostname);
}

export function isHttpsForwardedRequest(request) {
  if (request?.socket?.encrypted) return true;
  const headers = request?.headers || {};
  const proto = readHeader(headers, "x-forwarded-proto").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  const cfVisitor = readHeader(headers, "cf-visitor").trim();
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor);
      if (String(parsed?.scheme || "").toLowerCase() === "https") return true;
    } catch {}
  }
  return false;
}

export function resolveCloudflaredExecutable(env = process.env, {
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  return resolveExecutableCrossPlatform({
    envVar: "CLOUDFLARED_BIN",
    candidates: providerCandidatePaths("cloudflared", { env, homeDir, platform }),
    binaryName: "cloudflared",
    env,
    platform,
    strictExplicit: true,
    preferPath: true,
  });
}

export function resolveTailscaleExecutable(env = process.env, {
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  return resolveExecutableCrossPlatform({
    envVar: "TAILSCALE_BIN",
    candidates: providerCandidatePaths("tailscale", { env, homeDir, platform }),
    binaryName: "tailscale",
    env,
    platform,
    strictExplicit: true,
    preferPath: true,
  });
}

export function normalizeFixedPublicUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return "";
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw Object.assign(new Error("固定链接格式无效，请输入完整的 https:// 域名地址"), { status: 400 });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw Object.assign(new Error("固定链接仅支持 https:// 或 http:// 协议"), { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error("固定链接不能包含内嵌账号密码"), { status: 400 });
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function parseTailscaleStatusJson(raw) {
  if (!raw) return { backendState: "", dnsName: "", online: false };
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const backendState = String(parsed?.BackendState || "").trim();
    const dnsName = String(parsed?.Self?.DNSName || "").trim().replace(/\.+$/, "");
    const online = Boolean(parsed?.Self?.Online ?? (backendState === "Running"));
    return { backendState, dnsName, online };
  } catch {
    return { backendState: "", dnsName: "", online: false };
  }
}

export function extractQuickTunnelUrl(text) {
  const input = String(text || "");
  if (!input) return "";
  const customMatch = input.match(/AGENT_CONTROL_TUNNEL_URL=(https?:\/\/[^\s"'|<>]+)/i);
  if (customMatch?.[1]) {
    return customMatch[1].replace(/\/+$/, "");
  }
  const cfMatches = input.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com\b/ig);
  for (const match of cfMatches) {
    const sub = String(match[1] || "").toLowerCase();
    if (!sub || sub === "api") continue;
    return match[0].replace(/\/+$/, "");
  }
  const pinggyMatch = input.match(/https:\/\/([a-z0-9.-]+\.(?:run\.pinggy-free\.link|a\.free\.pinggy\.link|free\.pinggy\.link|free\.pinggy\.net))\b/i);
  if (pinggyMatch?.[0]) {
    return pinggyMatch[0].replace(/\/+$/, "");
  }
  const lhrMatch = input.match(/https:\/\/([a-z0-9.-]+\.lhr\.life)\b/i);
  if (lhrMatch?.[0]) {
    return lhrMatch[0].replace(/\/+$/, "");
  }
  return "";
}

export function isTunnelConnectionRegistered(text) {
  const input = String(text || "");
  if (!input) return false;
  return /Registered tunnel connection/i.test(input)
    || /tunneled with tls termination/i.test(input)
    || /Allocated port \d+ for remote forward/i.test(input)
    || /pinggy-free\.link|free\.pinggy\.(?:net|link)/i.test(input)
    || /AGENT_CONTROL_TUNNEL_URL=/i.test(input);
}

export class TunnelAuthGateway {
  #dataDir;
  #instanceId;
  #state = null;
  #writeQueue = Promise.resolve();

  constructor({ dataDir = defaultDataDir(), instanceId = "local" } = {}) {
    this.#dataDir = dataDir;
    this.#instanceId = String(instanceId || "local");
  }

  get browserToken() {
    return this.#state?.browserToken || "";
  }

  get fixedPublicUrl() {
    return this.#state?.fixedPublicUrl || "";
  }

  cookieName() {
    return `ac_tunnel_${this.#instanceId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  }

  #newState({ sessionHashes = [], fixedPublicUrl = "" } = {}) {
    const browserToken = randomBytes(24).toString("base64url");
    return {
      browserToken,
      browserTokenHash: hashToken(browserToken),
      sessionHashes: [...sessionHashes].slice(-MAX_TUNNEL_SESSIONS),
      fixedPublicUrl: String(fixedPublicUrl || ""),
      updatedAt: Date.now(),
    };
  }

  async #persist(snapshot) {
    const targetPath = tunnelAuthPath(this.#dataDir);
    const task = this.#writeQueue.then(async () => {
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      await writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, targetPath);
    });
    this.#writeQueue = task.catch(() => {});
    return task;
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(tunnelAuthPath(this.#dataDir), "utf8"));
      if (
        typeof parsed?.browserToken === "string"
        && parsed.browserToken
        && typeof parsed?.browserTokenHash === "string"
        && constantTimeEqual(hashToken(parsed.browserToken), parsed.browserTokenHash)
      ) {
        const sessionHashes = Array.isArray(parsed.sessionHashes)
          ? parsed.sessionHashes.filter((item) => typeof item === "string" && item.length > 0).slice(-MAX_TUNNEL_SESSIONS)
          : [];
        let fixedPublicUrl = "";
        if (typeof parsed?.fixedPublicUrl === "string" && parsed.fixedPublicUrl.trim()) {
          try {
            fixedPublicUrl = normalizeFixedPublicUrl(parsed.fixedPublicUrl);
          } catch {
            fixedPublicUrl = "";
          }
        }
        this.#state = {
          browserToken: parsed.browserToken,
          browserTokenHash: parsed.browserTokenHash,
          sessionHashes,
          fixedPublicUrl,
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
        return this.#state;
      }
    } catch {
      // Fall through to mint fresh gateway credentials.
    }
    this.#state = this.#newState();
    await this.#persist(this.#state);
    return this.#state;
  }

  #signSessionToken(expSec = Math.floor(Date.now() / 1000) + TUNNEL_SESSION_TTL_SEC) {
    const secret = String(this.#state?.browserTokenHash || "").trim();
    if (!secret || !Number.isSafeInteger(expSec)) return "";
    const sig = createHmac("sha256", secret)
      .update(`tunnel:${this.#instanceId}:${expSec}`)
      .digest("base64url");
    return `v2.${expSec}.${sig}`;
  }

  #verifySessionToken(rawToken) {
    const token = String(rawToken || "").trim();
    if (!token || !this.#state?.browserTokenHash) return false;
    if (token.startsWith("v2.")) {
      const parts = token.split(".");
      if (parts.length !== 3 || !/^\d+$/.test(parts[1]) || !parts[2]) return false;
      const expSec = Number(parts[1]);
      if (!Number.isSafeInteger(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
      const expected = this.#signSessionToken(expSec);
      return Boolean(expected) && constantTimeEqual(token, expected);
    }
    if (!this.#state?.sessionHashes?.length) return false;
    const sessionHash = hashToken(token);
    let matched = false;
    for (const storedHash of this.#state.sessionHashes) {
      if (constantTimeEqual(sessionHash, storedHash)) {
        matched = true;
      }
    }
    return matched;
  }

  async redeemConnectToken(candidateToken) {
    if (!this.#state) await this.load();
    const candidate = String(candidateToken || "").trim();
    if (!candidate || !this.#state?.browserTokenHash) return null;
    if (!constantTimeEqual(hashToken(candidate), this.#state.browserTokenHash)) {
      return null;
    }
    const sessionToken = this.#signSessionToken();
    return sessionToken || null;
  }

  isAuthenticatedRequest(request) {
    if (!this.#state?.browserTokenHash) return false;
    const cookies = parseCookies(readHeader(request?.headers, "cookie"));
    const sessionToken = cookies[this.cookieName()];
    if (!sessionToken) return false;
    return this.#verifySessionToken(sessionToken);
  }

  async rotateToken({ revokeSessions = true } = {}) {
    if (!this.#state) await this.load();
    const preserved = revokeSessions ? [] : (this.#state?.sessionHashes || []);
    const fixedPublicUrl = this.#state?.fixedPublicUrl || "";
    this.#state = this.#newState({ sessionHashes: preserved, fixedPublicUrl });
    await this.#persist(this.#state);
    return this.#state.browserToken;
  }

  async setFixedPublicUrl(rawUrl) {
    if (!this.#state) await this.load();
    const normalized = normalizeFixedPublicUrl(rawUrl);
    this.#state = {
      ...this.#state,
      fixedPublicUrl: normalized,
      updatedAt: Date.now(),
    };
    await this.#persist(this.#state);
    return normalized;
  }

  async fixedPairStatus({ includeQr = false, includeSecrets = false } = {}) {
    if (!this.#state) await this.load();
    const fixedPublicUrl = this.#state?.fixedPublicUrl || "";
    const rawToken = includeSecrets ? (this.#state?.browserToken || "") : "";
    const pairUrl = (includeSecrets && fixedPublicUrl && rawToken)
      ? `${fixedPublicUrl}/connect/${encodeURIComponent(rawToken)}`
      : "";
    const out = {
      fixedPublicUrl,
      pairUrl,
    };
    if (includeQr && includeSecrets && pairUrl) {
      out.qrDataUrl = await QRCode.toDataURL(pairUrl, { margin: 1, width: 260 });
    }
    return out;
  }

  unauthorizedHtml(detail = "") {
    const message = detail
      ? escapeHtml(detail)
      : "当前连接经过远程隧道或外部代理访问，已由 Agent Control 本地隧道鉴权网关拦截。";
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Looma · 需要扫码配对</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 22px;
      background: #141413;
      color: #eceae4;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "SF Pro Text", sans-serif;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #1d1c1a;
      border: 1px solid #2e2c28;
      border-radius: 18px;
      padding: 24px 22px;
      text-align: center;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.36);
    }
    .badge {
      display: inline-block;
      margin-bottom: 12px;
      padding: 4px 11px;
      border-radius: 999px;
      font-size: 12px;
      color: #e89c7f;
      background: rgba(217, 119, 87, 0.14);
      border: 1px solid rgba(217, 119, 87, 0.36);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 19px;
      font-weight: 600;
      line-height: 1.4;
      color: #f5f3ee;
    }
    p {
      margin: 0 0 10px;
      font-size: 13.5px;
      color: #a19d94;
      line-height: 1.6;
    }
    strong { color: #eceae4; }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-top: 18px;
    }
    .btn {
      width: 100%;
      min-height: 44px;
      border: 1px solid #35322d;
      border-radius: 12px;
      padding: 10px 14px;
      font-size: 14.5px;
      font-weight: 500;
      color: #eceae4;
      background: #272522;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
    }
    .btn-primary {
      border-color: transparent;
      background: #d97757;
      color: #ffffff;
    }
    .btn:active { opacity: 0.86; }
    .divider {
      margin: 16px 0 12px;
      font-size: 12px;
      color: #78736a;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .divider::before, .divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: #2d2b27;
    }
    .pair-form {
      display: flex;
      flex-direction: column;
      gap: 9px;
      text-align: left;
    }
    .pair-input {
      width: 100%;
      min-height: 42px;
      padding: 10px 12px;
      border-radius: 11px;
      border: 1px solid #34312c;
      background: #141413;
      color: #eceae4;
      font-size: 13px;
      outline: none;
    }
    .pair-input:focus { border-color: #d97757; }
    .form-err {
      display: none;
      margin: 0;
      font-size: 12px;
      color: #f0807d;
      line-height: 1.5;
    }
    .hint {
      margin-top: 14px;
      font-size: 12px;
      color: #7c776e;
    }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">Agent Control · 本地鉴权网关</span>
    <h1>访问受保护，请先扫码配对</h1>
    <p>${message}</p>
    <p>若你在微信里已打开过，桌面 App / 桌面快捷方式因 <strong>Cookie 相互独立</strong>，需要在本页面内重新扫码或粘贴一次完整配对链接。</p>

    <div id="nativeActions" class="actions" style="display:none">
      <button type="button" id="btnScan" class="btn btn-primary">扫码配对电脑</button>
      <button type="button" id="btnLines" class="btn">切换 / 管理连接线路</button>
    </div>

    <div class="divider">或粘贴电脑端配对链接</div>
    <form id="pairForm" class="pair-form" novalidate>
      <input id="pairInput" class="pair-input" type="text" autocomplete="off" spellcheck="false" placeholder="粘贴含 /connect/ 的完整配对链接或配对令牌" />
      <p id="pairErr" class="form-err"></p>
      <button type="submit" id="btnSubmit" class="btn btn-primary">验证并进入 Looma</button>
      <button type="button" id="btnReload" class="btn">已配对？刷新重试</button>
    </form>

    <p class="hint">请在本机运行 <strong>start-remote.bat</strong> 或打开控制台左侧 <strong>「手机远程」</strong> 获取二维码。</p>
  </main>
  <script>
    (function () {
      var bridge = window.HarmonyBridge || window.LoomaBridge || null;
      var nativeBox = document.getElementById("nativeActions");
      var submitBtn = document.getElementById("btnSubmit");
      if (bridge && typeof bridge.openScanner === "function") {
        nativeBox.style.display = "flex";
        submitBtn.className = "btn";
        document.getElementById("btnScan").addEventListener("click", function () {
          try { bridge.openScanner(); } catch (e) {}
        });
        document.getElementById("btnLines").addEventListener("click", function () {
          try {
            if (typeof bridge.openLineManager === "function") bridge.openLineManager();
            else bridge.openScanner();
          } catch (e) {}
        });
      }
      document.getElementById("btnReload").addEventListener("click", function () {
        if (bridge && typeof bridge.reloadPage === "function") {
          try { bridge.reloadPage(); return; } catch (e) {}
        }
        window.location.replace("/m");
      });
      var form = document.getElementById("pairForm");
      var input = document.getElementById("pairInput");
      var errEl = document.getElementById("pairErr");
      function showErr(msg) {
        errEl.textContent = msg;
        errEl.style.display = "block";
      }
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        errEl.style.display = "none";
        var raw = String(input.value || "").trim();
        if (!raw) {
          showErr("请先粘贴电脑端生成的完整配对链接（包含 /connect/）或配对令牌。");
          return;
        }
        if (/^https?:\\/\\//i.test(raw)) {
          try {
            var u = new URL(raw);
            if (u.protocol !== "http:" && u.protocol !== "https:") {
              showErr("仅支持 http:// 或 https:// 配对链接。");
              return;
            }
            if (u.pathname.indexOf("/connect/") < 0) {
              showErr("该链接不含 /connect/ 配对令牌（微信打开后会自动去掉令牌）。请复制电脑端二维码下方的完整配对链接。");
              return;
            }
            if (!u.searchParams.has("view")) u.searchParams.set("view", "mobile");
            window.location.href = u.toString();
            return;
          } catch (e) {
            showErr("链接格式无效，请检查是否复制完整。");
            return;
          }
        }
        if (/^[A-Za-z0-9_-]{12,128}$/.test(raw)) {
          window.location.href = window.location.origin + "/connect/" + encodeURIComponent(raw) + "?view=mobile";
          return;
        }
        showErr("未识别到有效的配对链接或令牌，请复制电脑端完整的 /connect/ 链接。");
      });
    })();
  </script>
</body>
</html>`;
  }
}

export class QuickTunnelManager {
  #targetOrigin;
  #env;
  #platform;
  #authGateway;
  #disabled;
  #onStateChange;
  #state;
  #publicUrl = "";
  #startedAt = null;
  #lastError = "";
  #child = null;
  #stopping = false;
  #closed = false;
  #wantRunning = false;
  #autoReconnect = true;
  #reconnectTimer = null;
  #reconnectAttempts = 0;
  #startPromise = null;

  constructor({
    targetOrigin = "",
    env = process.env,
    platform = process.platform,
    authGateway = null,
    disabled = false,
    autoReconnect = undefined,
    onStateChange = () => {},
  } = {}) {
    this.#targetOrigin = String(targetOrigin || "").trim().replace(/\/+$/, "");
    this.#env = env;
    this.#platform = platform;
    this.#authGateway = authGateway;
    this.#disabled = Boolean(disabled);
    const envReconnect = String(env?.AGENT_CONTROL_TUNNEL_AUTO_RECONNECT ?? "1").trim().toLowerCase();
    this.#autoReconnect = autoReconnect !== undefined
      ? Boolean(autoReconnect)
      : (envReconnect !== "0" && envReconnect !== "false" && envReconnect !== "off");
    this.#onStateChange = onStateChange;
    this.#state = this.#disabled ? "disabled" : "stopped";
  }

  #clearReconnectTimer() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #scheduleReconnect(reason = "") {
    if (!this.#autoReconnect || !this.#wantRunning || this.#stopping || this.#closed || this.#disabled) return;
    if (this.#reconnectTimer || this.#startPromise) return;
    const delayMs = Math.min(30_000, 3_000 * (2 ** Math.min(this.#reconnectAttempts, 4)));
    this.#reconnectAttempts += 1;
    const sec = Math.max(1, Math.round(delayMs / 1000));
    const detail = reason ? `（${reason}）` : "";
    this.#lastError = `隧道意外断开${detail}，${sec} 秒后自动重连（第 ${this.#reconnectAttempts} 次）...`;
    this.#emitState();
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#wantRunning || this.#stopping || this.#closed || this.#disabled) return;
      void this.start().catch((err) => {
        if (this.#wantRunning && !this.#stopping && !this.#closed) {
          this.#scheduleReconnect(err?.message || "");
        }
      });
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  setTargetOrigin(origin) {
    this.#targetOrigin = String(origin || "").trim().replace(/\/+$/, "");
  }

  statusSnapshot({ includeSecrets = false } = {}) {
    const installed = Boolean(resolveCloudflaredExecutable(this.#env, { platform: this.#platform }));
    const rawToken = includeSecrets ? (this.#authGateway?.browserToken || "") : "";
    const pairUrl = (includeSecrets && this.#publicUrl && rawToken)
      ? `${this.#publicUrl}/connect/${encodeURIComponent(rawToken)}`
      : "";
    return {
      disabled: this.#disabled,
      installed,
      state: this.#state,
      publicUrl: this.#publicUrl,
      startedAt: this.#startedAt,
      lastError: this.#lastError,
      installHint: cloudflaredInstallHint(this.#platform),
      pairUrl,
    };
  }

  #emitState() {
    this.#onStateChange(this.statusSnapshot({ includeSecrets: false }));
  }

  async status({ includeQr = false, includeSecrets = false } = {}) {
    const base = this.statusSnapshot({ includeSecrets });
    if (includeQr && includeSecrets && base.pairUrl) {
      base.qrDataUrl = await QRCode.toDataURL(base.pairUrl, { margin: 1, width: 260 });
    }
    return base;
  }

  async #terminateChild(child = this.#child) {
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      if (this.#child === child) this.#child = null;
      return;
    }
    await new Promise((resolveExit) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        if (this.#child === child) this.#child = null;
        resolveExit();
      };
      const killTimer = setTimeout(() => {
        killProcessTreeCrossPlatform(child, { signal: "SIGKILL", platform: this.#platform });
        done();
      }, 1500);
      killTimer.unref?.();
      child.once("close", done);
      child.once("error", done);
      try {
        killProcessTreeCrossPlatform(child, { signal: "SIGTERM", platform: this.#platform });
      } catch {
        done();
      }
    });
  }

  async #runTunnelAttempt(binPath, args, { waitReadyMs = 25_000, providerLabel = "cloudflared", extraEnv = null } = {}) {
    if (this.#child) {
      this.#stopping = true;
      await this.#terminateChild(this.#child);
    }

    this.#stopping = false;
    this.#state = "starting";
    this.#publicUrl = "";
    this.#startedAt = null;
    this.#lastError = "";
    this.#emitState();

    const child = spawnCrossPlatform(binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: extraEnv ? { ...this.#env, ...extraEnv } : this.#env,
    }, { platform: this.#platform });
    this.#child = child;

    const tailLines = [];
    let lineRemainder = "";
    await new Promise((resolveReady, rejectReady) => {
      let settled = false;
      let candidateUrl = "";
      let registered = false;
      const failStart = (message, status = 502, code = "tunnel_start_failed") => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        rejectReady(Object.assign(new Error(message), { status, code }));
      };

      const readyTimer = setTimeout(() => {
        const message = candidateUrl
          ? `${providerLabel} 已分配地址但边缘连接注册超时（请检查网络或代理设置）`
          : `等待 ${providerLabel} 分配公网地址超时`;
        this.#stopping = true;
        this.#state = "error";
        this.#publicUrl = "";
        this.#startedAt = null;
        this.#lastError = message;
        this.#emitState();
        void this.#terminateChild(child);
        failStart(message, 504, "tunnel_timeout");
      }, waitReadyMs);
      readyTimer.unref?.();

      const processLine = (rawLine) => {
        const clean = String(rawLine || "").trim();
        if (!clean) return;
        tailLines.push(clean);
        if (tailLines.length > 16) tailLines.shift();
        const url = extractQuickTunnelUrl(clean);
        if (url) candidateUrl = url;
        if (isTunnelConnectionRegistered(clean)) registered = true;
        if (candidateUrl && registered && !settled && !this.#stopping && this.#child === child) {
          settled = true;
          clearTimeout(readyTimer);
          this.#state = "running";
          this.#publicUrl = candidateUrl;
          this.#startedAt = Date.now();
          this.#lastError = "";
          this.#emitState();
          resolveReady();
        }
      };

      const onChunk = (chunk) => {
        lineRemainder += String(chunk || "");
        const parts = lineRemainder.split(/\r?\n/);
        lineRemainder = parts.pop() || "";
        for (const line of parts) processLine(line);
        if (lineRemainder && (extractQuickTunnelUrl(lineRemainder) || isTunnelConnectionRegistered(lineRemainder))) {
          const flushed = lineRemainder;
          lineRemainder = "";
          processLine(flushed);
        }
      };

      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);

      child.once("error", (err) => {
        if (lineRemainder) processLine(lineRemainder);
        if (this.#child === child) this.#child = null;
        if (this.#stopping) {
          failStart("隧道已停止", 499, "tunnel_stopped");
          return;
        }
        const wasRunning = settled;
        const msg = err?.message || `启动 ${providerLabel} 失败`;
        this.#state = "error";
        this.#publicUrl = "";
        this.#startedAt = null;
        this.#lastError = msg;
        this.#emitState();
        failStart(msg);
        if (wasRunning) {
          this.#scheduleReconnect(msg);
        }
      });

      child.once("close", (code, signal) => {
        if (lineRemainder) {
          processLine(lineRemainder);
          lineRemainder = "";
        }
        if (this.#child === child) this.#child = null;
        if (this.#stopping) {
          failStart("隧道已停止", 499, "tunnel_stopped");
          return;
        }
        const wasRunning = settled;
        const diagnostic = tailLines.slice(-4).join(" | ")
          || `${providerLabel} 异常退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）`;
        this.#state = "error";
        this.#publicUrl = "";
        this.#startedAt = null;
        this.#lastError = diagnostic;
        this.#emitState();
        failStart(diagnostic);
        if (wasRunning) {
          this.#scheduleReconnect(diagnostic);
        }
      });
    });
  }

  #resolveSshFallbacks() {
    const sshBin = resolveExecutableCrossPlatform({
      envVar: "SSH_BIN",
      candidates: this.#platform === "win32"
        ? ["C:\\Windows\\System32\\OpenSSH\\ssh.exe"]
        : ["/usr/bin/ssh", "/usr/local/bin/ssh"],
      binaryName: "ssh",
      env: this.#env,
      platform: this.#platform,
      preferPath: true,
    });
    if (!sshBin) return [];
    let hostPort = "127.0.0.1:43310";
    try {
      const parsed = new URL(this.#targetOrigin);
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      hostPort = `${parsed.hostname}:${port}`;
    } catch {
      // Keep default loopback target.
    }
    const nullKnownHosts = this.#platform === "win32" ? "NUL" : "/dev/null";
    const askPassScript = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "tools", "empty-askpass.cmd");
    const fallbacks = [];
    fallbacks.push({
      providerLabel: "pinggy.io",
      binPath: sshBin,
      args: [
        "-p", "443",
        "-T",
        "-o", "StrictHostKeyChecking=no",
        "-o", `UserKnownHostsFile=${nullKnownHosts}`,
        "-o", "PubkeyAuthentication=no",
        "-o", "ServerAliveInterval=30",
        "-o", "ExitOnForwardFailure=yes",
        "-R", `0:${hostPort}`,
        "qr@free.pinggy.io",
      ],
      extraEnv: this.#platform === "win32"
        ? { SSH_ASKPASS: askPassScript, SSH_ASKPASS_REQUIRE: "force", DISPLAY: "none" }
        : { SSH_ASKPASS_REQUIRE: "force", DISPLAY: "none" },
    });
    fallbacks.push({
      providerLabel: "localhost.run",
      binPath: sshBin,
      args: [
        "-T",
        "-o", "StrictHostKeyChecking=no",
        "-o", `UserKnownHostsFile=${nullKnownHosts}`,
        "-o", "BatchMode=yes",
        "-o", "ServerAliveInterval=30",
        "-o", "ExitOnForwardFailure=yes",
        "-R", `80:${hostPort}`,
        "nokey@localhost.run",
      ],
      extraEnv: null,
    });
    return fallbacks;
  }

  async start({ waitReadyMs = 25_000 } = {}) {
    if (this.#disabled) {
      throw Object.assign(new Error("当前实例禁用了快速隧道"), { status: 400 });
    }
    if (!this.#targetOrigin) {
      throw Object.assign(new Error("本地控制服务地址尚未就绪"), { status: 500 });
    }
    if (this.#state === "running" && this.#child && this.#child.exitCode === null && this.#publicUrl) {
      return this.status({ includeQr: true, includeSecrets: true });
    }
    if (this.#startPromise) {
      await this.#startPromise;
      return this.status({ includeQr: true, includeSecrets: true });
    }
    this.#clearReconnectTimer();
    this.#closed = false;
    this.#wantRunning = true;

    const startTask = (async () => {
      const binPath = resolveCloudflaredExecutable(this.#env, { platform: this.#platform });
      let primaryErr = null;
      if (binPath) {
        // Clash / TUN Fake-IP (198.18.x.x) environments often pass UDP prechecks yet hang QUIC registration (Error 1033);
        // default to HTTP/2 over TCP and skip UDP prechecks unless overridden via AGENT_CONTROL_CLOUDFLARED_PROTOCOL.
        const protocol = String(this.#env?.AGENT_CONTROL_CLOUDFLARED_PROTOCOL || "http2").trim().toLowerCase();
        const cfArgs = [
          "tunnel",
          "--no-autoupdate",
          "--no-prechecks",
          ...(protocol && protocol !== "auto" ? ["--protocol", protocol] : []),
          "--url",
          this.#targetOrigin,
        ];
        try {
          await this.#runTunnelAttempt(binPath, cfArgs, {
            waitReadyMs: Math.min(waitReadyMs, 12_000),
            providerLabel: "cloudflared",
          });
          return;
        } catch (err) {
          primaryErr = err;
          if (this.#stopping && err?.code === "tunnel_stopped") {
            throw err;
          }
        }
      }

      for (const fb of this.#resolveSshFallbacks()) {
        try {
          await this.#runTunnelAttempt(fb.binPath, fb.args, {
            waitReadyMs: Math.min(waitReadyMs, 15_000),
            providerLabel: fb.providerLabel,
            extraEnv: fb.extraEnv,
          });
          return;
        } catch (err) {
          primaryErr = err;
          if (this.#stopping && err?.code === "tunnel_stopped") {
            throw err;
          }
        }
      }

      if (primaryErr) throw primaryErr;
      const hint = cloudflaredInstallHint(this.#platform);
      this.#state = "missing_binary";
      this.#publicUrl = "";
      this.#startedAt = null;
      this.#lastError = `未检测到 cloudflared，请先在终端执行：${hint}`;
      this.#emitState();
      throw Object.assign(new Error(this.#lastError), {
        status: 400,
        code: "cloudflared_missing",
      });
    })();

    this.#startPromise = startTask;
    try {
      await startTask;
      this.#reconnectAttempts = 0;
      return this.status({ includeQr: true, includeSecrets: true });
    } finally {
      if (this.#startPromise === startTask) {
        this.#startPromise = null;
      }
    }
  }

  async stop({ revokeSessions = true } = {}) {
    this.#wantRunning = false;
    this.#clearReconnectTimer();
    this.#stopping = true;
    await this.#terminateChild(this.#child);
    this.#publicUrl = "";
    this.#startedAt = null;
    this.#lastError = "";
    this.#state = this.#disabled ? "disabled" : "stopped";
    if (revokeSessions && this.#authGateway) {
      await this.#authGateway.rotateToken({ revokeSessions: true });
    }
    this.#emitState();
    return this.status({ includeQr: false, includeSecrets: true });
  }

  async rotate() {
    if (this.#authGateway) {
      await this.#authGateway.rotateToken({ revokeSessions: true });
    }
    this.#emitState();
    return this.status({ includeQr: Boolean(this.#publicUrl), includeSecrets: true });
  }

  async close() {
    this.#closed = true;
    this.#wantRunning = false;
    this.#clearReconnectTimer();
    this.#stopping = true;
    await this.#terminateChild(this.#child);
    this.#publicUrl = "";
    this.#startedAt = null;
    this.#state = this.#disabled ? "disabled" : "stopped";
  }
}

export class TailscaleFunnelManager {
  #targetOrigin;
  #env;
  #platform;
  #authGateway;
  #disabled;
  #lastError = "";

  constructor({
    targetOrigin = "",
    env = process.env,
    platform = process.platform,
    authGateway = null,
    disabled = false,
  } = {}) {
    this.#targetOrigin = String(targetOrigin || "").trim().replace(/\/+$/, "");
    this.#env = env;
    this.#platform = platform;
    this.#authGateway = authGateway;
    this.#disabled = Boolean(disabled);
  }

  setTargetOrigin(origin) {
    this.#targetOrigin = String(origin || "").trim().replace(/\/+$/, "");
  }

  #targetPort() {
    try {
      const parsed = new URL(this.#targetOrigin);
      return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    } catch {
      return "43310";
    }
  }

  async status({ includeQr = false, includeSecrets = false } = {}) {
    const fixed = this.#authGateway
      ? await this.#authGateway.fixedPairStatus({ includeQr, includeSecrets })
      : { fixedPublicUrl: "", pairUrl: "" };
    const binPath = resolveTailscaleExecutable(this.#env, { platform: this.#platform });
    const installHint = tailscaleInstallHint(this.#platform);
    if (!binPath) {
      return {
        disabled: this.#disabled,
        installed: false,
        active: false,
        backendState: "",
        dnsName: "",
        publicUrl: "",
        installHint,
        lastError: this.#lastError,
        ...fixed,
      };
    }

    let parsedStatus = { backendState: "", dnsName: "", online: false };
    try {
      const { stdout } = await execFileCrossPlatform(
        binPath,
        ["status", "--json"],
        { timeout: 2500, env: this.#env },
        { platform: this.#platform },
      );
      parsedStatus = parseTailscaleStatusJson(stdout);
    } catch {}

    const dnsUrl = parsedStatus.dnsName ? `https://${parsedStatus.dnsName}` : "";
    let active = false;
    try {
      const { stdout } = await execFileCrossPlatform(
        binPath,
        ["funnel", "status", "--json"],
        { timeout: 2500, env: this.#env },
        { platform: this.#platform },
      );
      const rawJson = String(stdout || "").trim();
      if (rawJson && rawJson !== "{}") {
        const port = this.#targetPort();
        active = rawJson.includes(`:${port}`) || rawJson.includes(this.#targetOrigin) || (Boolean(dnsUrl) && rawJson.includes(parsedStatus.dnsName));
      }
    } catch {
      try {
        const { stdout } = await execFileCrossPlatform(
          binPath,
          ["funnel", "status"],
          { timeout: 2500, env: this.#env },
          { platform: this.#platform },
        );
        const txt = String(stdout || "");
        active = txt.includes(`:${this.#targetPort()}`) || (Boolean(parsedStatus.dnsName) && txt.includes(parsedStatus.dnsName));
      } catch {}
    }

    return {
      disabled: this.#disabled,
      installed: true,
      active,
      backendState: parsedStatus.backendState,
      dnsName: parsedStatus.dnsName,
      publicUrl: dnsUrl,
      installHint,
      lastError: this.#lastError,
      ...fixed,
    };
  }

  async start() {
    if (this.#disabled) {
      throw Object.assign(new Error("当前实例禁用了隧道管理"), { status: 400 });
    }
    const binPath = resolveTailscaleExecutable(this.#env, { platform: this.#platform });
    if (!binPath) {
      const hint = tailscaleInstallHint(this.#platform);
      this.#lastError = `未检测到 tailscale，请先安装：${hint}`;
      throw Object.assign(new Error(this.#lastError), { status: 400, code: "tailscale_missing" });
    }

    const before = await this.status({ includeQr: false, includeSecrets: false });
    if (!before.dnsName) {
      this.#lastError = "Tailscale 尚未登录或未开启 MagicDNS，请先在 Tailscale 客户端完成登录并启用 HTTPS / MagicDNS。";
      throw Object.assign(new Error(this.#lastError), { status: 400, code: "tailscale_not_ready" });
    }

    const port = this.#targetPort();
    try {
      await execFileCrossPlatform(
        binPath,
        ["funnel", "--bg", port],
        { timeout: 10_000, env: this.#env },
        { platform: this.#platform },
      );
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || "").trim();
      const authLink = detail.match(/https:\/\/login\.tailscale\.com\/[^\s]+/i)?.[0] || "";
      this.#lastError = authLink
        ? `请在浏览器打开以启用 Funnel 权限，然后重试：${authLink}`
        : `开启 Tailscale Funnel 失败：${detail || "请检查 Tailscale 是否已启用 Funnel 权限"}`;
      throw Object.assign(new Error(this.#lastError), { status: 502, code: "tailscale_funnel_failed" });
    }

    this.#lastError = "";
    const publicUrl = `https://${before.dnsName}`;
    if (this.#authGateway) {
      await this.#authGateway.setFixedPublicUrl(publicUrl);
    }
    return this.status({ includeQr: true, includeSecrets: true });
  }

  async stop() {
    const binPath = resolveTailscaleExecutable(this.#env, { platform: this.#platform });
    if (binPath) {
      try {
        await execFileCrossPlatform(
          binPath,
          ["funnel", "--https=443", "off"],
          { timeout: 5000, env: this.#env },
          { platform: this.#platform },
        );
      } catch {
        try {
          await execFileCrossPlatform(
            binPath,
            ["funnel", "reset"],
            { timeout: 5000, env: this.#env },
            { platform: this.#platform },
          );
        } catch {}
      }
    }
    if (this.#authGateway) {
      if (/\.ts\.net$/i.test(this.#authGateway.fixedPublicUrl)) {
        await this.#authGateway.setFixedPublicUrl("");
      }
      await this.#authGateway.rotateToken({ revokeSessions: true });
    }
    this.#lastError = "";
    return this.status({ includeQr: false, includeSecrets: true });
  }
}
