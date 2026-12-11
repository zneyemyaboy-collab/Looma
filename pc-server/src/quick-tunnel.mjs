import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { defaultDataDir } from "./instance-identity.mjs";
import { redactLogText } from "./log-redaction.mjs";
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
  let pathname;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    throw Object.assign(new Error("固定链接路径无效"), { status: 400 });
  }
  if (/\/connect(?:\/|$)/i.test(pathname)) {
    throw Object.assign(new Error("固定链接请填写公网域名地址"), { status: 400 });
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function isTailscalePublicUrl(rawUrl) {
  try {
    return /\.ts\.net$/i.test(new URL(String(rawUrl || "").trim()).hostname);
  } catch {
    return false;
  }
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
  <title>Cantor · 需要扫码配对</title>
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
      <button type="submit" id="btnSubmit" class="btn btn-primary">验证并进入 Cantor</button>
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

const FALLBACK_PROVIDERS = new Set(["pinggy", "localhost.run"]);
const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy"]);
const PINGGY_DURATION_MS = 60 * 60_000;

function tunnelError(message, status = 502, code = "tunnel_start_failed") {
  return Object.assign(new Error(message), { status, code });
}

export class QuickTunnelManager {
  #targetOrigin;
  #env;
  #platform;
  #authGateway;
  #token;
  #configPath;
  #disabled;
  #autoReconnect;
  #discoverTailscale;
  #onStateChange;
  #onDiagnostic;
  #fetch;
  #healthIntervalMs;
  #healthTimeoutMs;
  #preferredRetryMs;
  #retryDelayMs;
  #state;
  #active = null;
  #lastError = "";
  #lastFailureReason = "";
  #failedProbes = 0;
  #nextPreferredProbe = 0;
  #reconnectCount = 0;
  #consecutiveRetries = 0;
  #controller = null;
  #startPromise = null;
  #monitorPromise = null;
  #stopPromise = null;
  #monitorTimer = null;
  #reconnectTimer = null;

  constructor({
    targetOrigin = "",
    env = process.env,
    platform = process.platform,
    authGateway = null,
    tunnelToken = env?.CLOUDFLARED_TUNNEL_TOKEN,
    tunnelConfigPath = env?.CLOUDFLARED_TUNNEL_CONFIG,
    disabled = false,
    autoReconnect,
    discoverTailscale = async () => "",
    onStateChange = () => {},
    onDiagnostic = () => {},
    fetchImpl = globalThis.fetch,
    healthIntervalMs = 30_000,
    healthTimeoutMs = 8_000,
    preferredRetryMs = 10 * 60_000,
    retryDelayMs = 3_000,
  } = {}) {
    this.setTargetOrigin(targetOrigin);
    this.#env = Object.fromEntries(Object.entries(env || {}).filter(([key]) => !/^((cloudflared_)?tunnel_token)$/i.test(key)));
    this.#token = String(tunnelToken || "").trim();
    this.#configPath = String(tunnelConfigPath || "").trim();
    this.#platform = platform;
    this.#authGateway = authGateway;
    this.#disabled = Boolean(disabled);
    this.#autoReconnect = autoReconnect ?? !/^(0|false|off)$/i.test(String(env?.AGENT_CONTROL_TUNNEL_AUTO_RECONNECT ?? "").trim());
    this.#discoverTailscale = discoverTailscale;
    this.#onStateChange = onStateChange;
    this.#onDiagnostic = onDiagnostic;
    this.#fetch = fetchImpl;
    this.#healthIntervalMs = healthIntervalMs;
    this.#healthTimeoutMs = healthTimeoutMs;
    this.#preferredRetryMs = preferredRetryMs;
    this.#retryDelayMs = retryDelayMs;
    this.#state = this.#disabled ? "disabled" : "stopped";
  }

  setTargetOrigin(origin) {
    this.#targetOrigin = String(origin || "").trim().replace(/\/+$/, "");
  }

  statusSnapshot({ includeSecrets = false } = {}) {
    const { provider = "", publicUrl = "", startedAt = null } = this.#active || {};
    const rawToken = includeSecrets ? (this.#authGateway?.browserToken || "") : "";
    return {
      disabled: this.#disabled,
      installed: Boolean(resolveCloudflaredExecutable(this.#env, { platform: this.#platform })),
      state: this.#state,
      provider,
      publicUrl,
      startedAt,
      isEphemeral: provider === "cloudflared" || FALLBACK_PROVIDERS.has(provider),
      expiresAtHint: provider === "pinggy" ? new Date(startedAt + PINGGY_DURATION_MS).toISOString() : null,
      reconnectCount: this.#reconnectCount,
      lastFailureReason: this.#lastFailureReason,
      healthState: this.#active?.healthState || "unknown",
      lastError: this.#lastError,
      installHint: cloudflaredInstallHint(this.#platform),
      pairUrl: publicUrl && rawToken ? publicUrl + "/connect/" + encodeURIComponent(rawToken) : "",
    };
  }

  async status({ includeQr = false, includeSecrets = false } = {}) {
    const base = this.statusSnapshot({ includeSecrets });
    if (includeQr && base.pairUrl) {
      base.qrDataUrl = await QRCode.toDataURL(base.pairUrl, { margin: 1, width: 260 });
    }
    return base;
  }

  #emitState() {
    this.#onStateChange(this.statusSnapshot());
  }

  #redact(value) {
    let text = String(value ?? "");
    for (const secret of [this.#token, this.#authGateway?.browserToken]) {
      if (secret) text = text.replaceAll(secret, "[redacted]");
    }
    return redactLogText(text).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 1800);
  }

  #log(message) {
    this.#onDiagnostic("[" + new Date().toISOString() + "][tunnel] " + this.#redact(message));
  }

  #failure(provider, reason) {
    this.#lastFailureReason = this.#redact(provider + ": " + reason);
    this.#log(this.#lastFailureReason);
  }

  async #health(baseUrl, signal) {
    try {
      const response = await this.#fetch(baseUrl + "/health?lite=1", {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.#healthTimeoutMs)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { reason: "HTTP " + response.status };
      }
      const body = await response.json();
      if (body?.ok === true && body.service === "agent-control" && typeof body.bootId === "string" && body.bootId) {
        return { bootId: body.bootId };
      }
      return { reason: "未返回有效的 Cantor 启动标识" };
    } catch (err) {
      signal.throwIfAborted();
      return { reason: err?.name === "TimeoutError" ? "探活超时" : (err?.message || "健康请求失败") };
    }
  }

  async #publicHealth(publicUrl, local, signal) {
    const remote = await this.#health(publicUrl, signal);
    if (remote.reason) return remote.reason;
    return remote.bootId === local.bootId ? "" : "公网返回了其他 Cantor 实例";
  }

  async #activate(candidate) {
    const previous = this.#active;
    this.#active = { healthState: "checking", ...candidate, startedAt: Date.now() };
    this.#state = "running";
    this.#lastError = "";
    this.#failedProbes = 0;
    this.#nextPreferredProbe = Date.now() + this.#preferredRetryMs;
    this.#consecutiveRetries = 0;
    this.#log(previous ? "切换 " + previous.provider + " -> " + candidate.provider : "启用 " + candidate.provider);
    this.#emitState();
    this.#scheduleMonitor();
    if (previous?.connection) await this.#terminateChild(previous.connection);
  }

  #scheduleMonitor() {
    if (!this.#controller || this.#controller.signal.aborted || !this.#active || this.#monitorTimer || this.#monitorPromise) return;
    const { signal } = this.#controller;
    this.#monitorTimer = setTimeout(() => {
      this.#monitorTimer = null;
      this.#monitorPromise = this.#monitor(signal).catch((err) => {
        if (!signal.aborted) this.#log("探活异常: " + (err?.message || err));
      }).finally(() => {
        this.#monitorPromise = null;
        this.#scheduleMonitor();
      });
    }, this.#healthIntervalMs);
    this.#monitorTimer.unref?.();
  }

  async #monitor(signal) {
    const active = this.#active;
    if (!active || signal.aborted) return;
    const local = await this.#health(this.#targetOrigin, signal);
    if (local.reason) return;
    const reason = await this.#publicHealth(active.publicUrl, local, signal);
    if (active !== this.#active || signal.aborted) return;
    if (reason) {
      this.#failedProbes += 1;
      this.#failure(active.provider, "公网探活失败 " + this.#failedProbes + "/3: " + reason);
      active.healthState = "degraded";
      this.#emitState();
      if (this.#failedProbes >= 3) {
        this.#markDisconnected(active, "连续 3 次公网探活失败: " + reason);
        if (active.connection) await this.#terminateChild(active.connection);
        return;
      }
    } else if (active.healthState !== "healthy") {
      if (this.#failedProbes) this.#log(active.provider + " 公网探活恢复");
      this.#failedProbes = 0;
      active.healthState = "healthy";
      this.#emitState();
    }

    if (this.#autoReconnect && FALLBACK_PROVIDERS.has(active.provider) && Date.now() >= this.#nextPreferredProbe) {
      this.#nextPreferredProbe = Date.now() + this.#preferredRetryMs;
      this.#log(active.provider + " 保持在线，探测固定线路及 cloudflared");
      const candidate = await this.#selectCandidate(15_000, signal, { preferredOnly: true, local });
      if (!candidate) return;
      if (signal.aborted || this.#active !== active || candidate.connection?.ended) {
        if (candidate.connection) await this.#terminateChild(candidate.connection);
        return;
      }
      this.#reconnectCount += 1;
      await this.#activate(candidate);
    }
  }

  #markDisconnected(active, reason) {
    if (this.#active !== active) return;
    this.#active = null;
    this.#state = "error";
    this.#failure(active.provider, reason);
    this.#lastError = this.#lastFailureReason;
    this.#emitState();
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (!this.#autoReconnect || !this.#controller || this.#controller.signal.aborted || this.#reconnectTimer) return;
    const { signal } = this.#controller;
    const delay = Math.min(30_000, this.#retryDelayMs * (2 ** Math.min(this.#consecutiveRetries, 4)));
    this.#consecutiveRetries += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (signal.aborted || this.#active || this.#startPromise) return;
      this.#reconnectCount += 1;
      void this.start({ includeSecrets: false }).catch(() => {});
    }, delay);
    this.#reconnectTimer.unref?.();
    this.#log("约 " + Math.round(delay / 1000) + " 秒后自动重连");
  }

  async #terminateChild(connection) {
    const { child } = connection;
    if (connection.ended || child.exitCode !== null || child.signalCode !== null) return;
    if (connection.stopPromise) return connection.stopPromise;
    connection.stopPromise = new Promise((done) => {
      const finish = () => {
        clearTimeout(timer);
        child.off("close", finish);
        child.off("error", finish);
        done();
      };
      const timer = setTimeout(() => {
        killProcessTreeCrossPlatform(child, { signal: "SIGKILL", platform: this.#platform });
        finish();
      }, 1500);
      child.once("close", finish);
      child.once("error", finish);
      killProcessTreeCrossPlatform(child, { signal: "SIGTERM", platform: this.#platform });
    });
    return connection.stopPromise;
  }

  async #runAttempt({ bin, args, provider, env, strategy, publicUrl = "" }, waitReadyMs, signal) {
    signal.throwIfAborted();
    this.#log("尝试 " + provider + " (" + strategy + ") args=" + JSON.stringify(args));
    let child;
    try {
      child = spawnCrossPlatform(bin, args, { stdio: ["ignore", "pipe", "pipe"], env }, { platform: this.#platform });
    } catch (err) {
      throw tunnelError(this.#redact(err?.message || err));
    }
    const connection = { child, ended: false };
    const stderrTail = [];
    const diagnostic = (reason) => [reason, ...stderrTail.slice(-4)].filter(Boolean).join(" | ");
    try {
      const readyUrl = await new Promise((resolveReady, rejectReady) => {
        let candidateUrl = publicUrl;
        let registered = false;
        let ready = false;
        const fail = (message, status, code) => rejectReady(tunnelError(this.#redact(message), status, code));
        const onAbort = () => fail("隧道已停止", 499, "tunnel_stopped");
        const timer = setTimeout(() => {
          const reason = candidateUrl ? "边缘连接注册超时" : "等待域名分配超时";
          fail(diagnostic(reason), 504, "tunnel_timeout");
        }, waitReadyMs);
        connection.cleanupReadiness = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const onLine = (line, fromStderr) => {
          if (fromStderr && line.trim()) {
            stderrTail.push(this.#redact(line).slice(-350));
            if (stderrTail.length > 4) stderrTail.shift();
          }
          if (!ready && !signal.aborted) {
            if (!publicUrl) candidateUrl = candidateUrl || extractQuickTunnelUrl(line);
            registered ||= isTunnelConnectionRegistered(line);
            if (candidateUrl && registered) {
              let normalized;
              try {
                normalized = normalizeFixedPublicUrl(candidateUrl);
              } catch {
                fail("隧道提供商返回的地址无效");
                return;
              }
              ready = true;
              resolveReady(normalized);
            }
          }
        };
        for (const [stream, isStderr] of [[child.stdout, false], [child.stderr, true]]) {
          let remainder = "";
          stream?.setEncoding("utf8");
          stream?.on("data", (chunk) => {
            const lines = (remainder + chunk).split(/\r?\n/);
            remainder = lines.pop().slice(-8192);
            for (const line of lines) onLine(line, isStderr);
          });
          stream?.on("end", () => { if (remainder) onLine(remainder, isStderr); });
        }
        const onExit = (reason) => {
          if (connection.ended) return;
          connection.ended = true;
          if (connection.stopPromise || signal.aborted) {
            onAbort();
            return;
          }
          if (this.#active?.connection === connection) {
            this.#markDisconnected(this.#active, diagnostic(reason));
          }
          fail(diagnostic(reason));
        };
        child.once("error", (err) => onExit(err?.message || "无法启动进程"));
        child.once("close", (code, exitSignal) => onExit("进程退出 " + (exitSignal || code)));
      });
      if (connection.ended) throw tunnelError(this.#redact(diagnostic("进程就绪后立即退出")));
      signal.throwIfAborted();
      return { provider, publicUrl: readyUrl, connection };
    } catch (err) {
      await this.#terminateChild(connection);
      throw err;
    } finally {
      connection.cleanupReadiness?.();
      delete connection.cleanupReadiness;
    }
  }

  #cloudflaredAttempts(bin) {
    const rawProtocol = String(this.#env.AGENT_CONTROL_CLOUDFLARED_PROTOCOL || "").trim().toLowerCase();
    const protocol = ["http2", "quic", "auto"].includes(rawProtocol) ? rawProtocol : "http2";
    const directEnv = Object.fromEntries(Object.entries(this.#env).filter(([key]) => !PROXY_ENV_KEYS.has(key.toLowerCase())));
    const make = (strategy, env, mode, ipv4 = false) => ({
      provider: "cloudflared",
      strategy,
      bin,
      env,
      args: [
        "tunnel", "--no-autoupdate", ...(ipv4 ? [] : ["--no-prechecks"]), "--protocol", mode,
        ...(ipv4 ? ["--edge-ip-version", "4"] : []),
        "--url", this.#targetOrigin,
      ],
    });
    return [
      make("首选传输 " + protocol + "（保留当前环境）", this.#env, protocol),
      make("切换 IPv4，清除代理环境变量", directEnv, protocol === "auto" ? "http2" : protocol, true),
      make("切换传输协议及 IPv4", directEnv, protocol === "quic" ? "http2" : "quic", true),
    ];
  }

  #resolveSshFallbacks() {
    if (/^(0|false|off)$/i.test(String(this.#env.AGENT_CONTROL_TUNNEL_SSH_FALLBACK || "").trim())) return [];
    const bin = resolveExecutableCrossPlatform({
      envVar: "SSH_BIN",
      candidates: this.#platform === "win32"
        ? ["C:\\Windows\\System32\\OpenSSH\\ssh.exe"]
        : ["/usr/bin/ssh", "/usr/local/bin/ssh"],
      binaryName: "ssh",
      env: this.#env,
      platform: this.#platform,
      strictExplicit: true,
      preferPath: true,
    });
    if (!bin) return [];
    const parsed = new URL(this.#targetOrigin);
    const hostPort = parsed.hostname + ":" + (parsed.port || (parsed.protocol === "https:" ? "443" : "80"));
    const nullKnownHosts = this.#platform === "win32" ? "NUL" : "/dev/null";
    const askPass = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "tools", "empty-askpass.cmd");
    const options = ["-T", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=" + nullKnownHosts,
      "-o", "ServerAliveInterval=30", "-o", "ExitOnForwardFailure=yes"];
    return [
      {
        provider: "pinggy",
        strategy: "临时 SSH 降级",
        bin,
        args: ["-p", "443", ...options, "-o", "PubkeyAuthentication=no", "-R", "0:" + hostPort, "qr@free.pinggy.io"],
        env: { ...this.#env, ...(this.#platform === "win32" ? { SSH_ASKPASS: askPass } : {}), SSH_ASKPASS_REQUIRE: "force", DISPLAY: "none" },
      },
      {
        provider: "localhost.run",
        strategy: "临时 SSH 降级",
        bin,
        args: [...options, "-o", "BatchMode=yes", "-R", "80:" + hostPort, "nokey@localhost.run"],
        env: this.#env,
      },
    ];
  }

  async #selectFixed(bin, waitReadyMs, signal, local) {
    let fixedUrl = "";
    try {
      fixedUrl = normalizeFixedPublicUrl(this.#env.AGENT_CONTROL_FIXED_PUBLIC_URL || this.#authGateway?.fixedPublicUrl);
    } catch (err) {
      this.#failure("fixed", err.message);
    }
    const tryUrl = async (publicUrl, provider) => {
      if (!local) local = await this.#health(this.#targetOrigin, signal);
      this.#log("探测 " + provider + " 是否指向当前 Cantor 实例");
      const reason = local.reason
        ? "本机探活失败: " + local.reason
        : await this.#publicHealth(publicUrl, local, signal);
      if (!reason) return { provider, publicUrl, healthState: "healthy" };
      this.#failure(provider, reason);
      return null;
    };

    if (fixedUrl) {
      const provider = new URL(fixedUrl).hostname.endsWith(".ts.net") ? "tailscale_funnel" : "fixed";
      const existing = await tryUrl(fixedUrl, provider);
      if (existing) return existing;
      const hasLocalConfig = Boolean(this.#configPath && existsSync(this.#configPath));
      if (provider === "fixed" && (this.#token || hasLocalConfig) && bin && !local.reason) {
        const end = Date.now() + waitReadyMs;
        let candidate;
        try {
          const runArgs = this.#token
            ? ["tunnel", "--no-autoupdate", "--protocol", "http2", "run"]
            : ["tunnel", "--no-autoupdate", "--protocol", "http2", "--config", this.#configPath, "run"];
          const runEnv = this.#token ? { ...this.#env, TUNNEL_TOKEN: this.#token } : this.#env;
          candidate = await this.#runAttempt({
            bin,
            provider: "fixed",
            strategy: this.#token ? "Cloudflare Named Tunnel" : "Cloudflare Named Tunnel (local config)",
            args: runArgs,
            env: runEnv,
            publicUrl: fixedUrl,
          }, waitReadyMs, signal);
          do {
            signal.throwIfAborted();
            if (candidate.connection.ended) throw tunnelError("Named Tunnel 进程在探活期间退出");
            const reason = await this.#publicHealth(fixedUrl, local, signal);
            if (!reason) return { ...candidate, healthState: "healthy" };
            if (Date.now() >= end) throw tunnelError(reason);
            await sleep(Math.min(end - Date.now(), 1_000), undefined, { signal });
          } while (true);
        } catch (err) {
          if (candidate) await this.#terminateChild(candidate.connection);
          signal.throwIfAborted();
          this.#failure("fixed", err?.message || err);
        }
      }
    } else if (this.#token || this.#configPath) {
      this.#failure("fixed", "Named Tunnel 已提供凭据或配置，缺少固定公网地址");
    }

    try {
      const funnelUrl = normalizeFixedPublicUrl(await this.#discoverTailscale());
      signal.throwIfAborted();
      if (funnelUrl && funnelUrl !== fixedUrl) return await tryUrl(funnelUrl, "tailscale_funnel");
    } catch (err) {
      signal.throwIfAborted();
      this.#failure("tailscale_funnel", err?.message || err);
    }
    return null;
  }


  async #selectCandidate(waitReadyMs, signal, { preferredOnly = false, local = null } = {}) {
    const bin = resolveCloudflaredExecutable(this.#env, { platform: this.#platform });
    const fixed = await this.#selectFixed(bin, waitReadyMs, signal, local);
    if (fixed) return fixed;
    this.#log("固定线路未就绪，尝试临时线路");
    const quickAttempts = bin ? this.#cloudflaredAttempts(bin) : [];
    const fallbacks = preferredOnly ? [] : this.#resolveSshFallbacks();
    const attempts = [...quickAttempts, ...fallbacks];
    let failure;
    for (const [index, attempt] of attempts.entries()) {
      let candidate;
      try {
        const budget = Math.min(waitReadyMs, index === 0 && quickAttempts.length ? 15_000 : 12_000);
        candidate = await this.#runAttempt(attempt, budget, signal);
        if (preferredOnly) {
          const reason = await this.#publicHealth(candidate.publicUrl, local, signal);
          if (reason) throw tunnelError("回切探活失败: " + reason);
          candidate.healthState = "healthy";
        }
        if (candidate.connection.ended) throw tunnelError("候选进程已经退出");
        return candidate;
      } catch (err) {
        if (candidate) await this.#terminateChild(candidate.connection);
        signal.throwIfAborted();
        this.#failure(attempt.provider, err?.message || err);
        failure = err;
      }
    }
    if (preferredOnly) return null;
    if (failure) throw failure;
    throw tunnelError("未检测到 cloudflared，请先安装：" + cloudflaredInstallHint(this.#platform), 400, "cloudflared_missing");
  }

  async start({ waitReadyMs = 25_000, includeSecrets = true } = {}) {
    if (this.#stopPromise) await this.#stopPromise;
    if (this.#disabled) throw tunnelError("当前实例禁用了快速隧道", 400);
    if (!this.#targetOrigin) throw tunnelError("本地控制服务地址尚未就绪", 500);
    if (!this.#active && !this.#startPromise) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
      this.#controller ??= new AbortController();
      const { signal } = this.#controller;
      this.#state = "starting";
      this.#lastError = "";
      this.#emitState();
      this.#startPromise = (async () => {
        try {
          const candidate = await this.#selectCandidate(waitReadyMs, signal);
          if (signal.aborted || candidate.connection?.ended) {
            if (candidate.connection) await this.#terminateChild(candidate.connection);
            signal.throwIfAborted();
            throw tunnelError("候选进程在启用前退出");
          }
          await this.#activate(candidate);
        } catch (err) {
          if (!signal.aborted) {
            this.#state = err?.code === "cloudflared_missing" ? "missing_binary" : "error";
            this.#lastError = this.#redact(err?.message || err);
            this.#emitState();
            if (this.#state === "error") this.#scheduleReconnect();
          }
          throw err;
        } finally {
          this.#startPromise = null;
        }
      })();
    }
    await this.#startPromise;
    return this.status({ includeQr: includeSecrets, includeSecrets });
  }

  async #end() {
    this.#controller?.abort();
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#monitorTimer);
    this.#reconnectTimer = null;
    this.#monitorTimer = null;
    const active = this.#active;
    this.#active = null;
    await Promise.allSettled([
      this.#startPromise,
      this.#monitorPromise,
      active?.connection && this.#terminateChild(active.connection),
    ]);
    this.#controller = null;
    this.#state = this.#disabled ? "disabled" : "stopped";
    this.#lastError = "";
    this.#consecutiveRetries = 0;
  }

  async stop({ revokeSessions = true } = {}) {
    await this.close();
    if (revokeSessions && this.#authGateway) await this.#authGateway.rotateToken({ revokeSessions: true });
    this.#emitState();
    return this.status({ includeSecrets: true });
  }

  async rotate() {
    if (this.#authGateway) await this.#authGateway.rotateToken({ revokeSessions: true });
    this.#emitState();
    return this.status({ includeQr: Boolean(this.#active), includeSecrets: true });
  }

  async close() {
    this.#stopPromise ??= this.#end().finally(() => { this.#stopPromise = null; });
    await this.#stopPromise;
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

  async status({ includeQr = false, includeSecrets = false, forceProbe = false } = {}) {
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

    let configuredFixedUrl = fixed.fixedPublicUrl || "";
    if (!configuredFixedUrl && this.#env?.AGENT_CONTROL_FIXED_PUBLIC_URL) {
      try {
        configuredFixedUrl = normalizeFixedPublicUrl(this.#env.AGENT_CONTROL_FIXED_PUBLIC_URL);
      } catch {}
    }
    if (!forceProbe && configuredFixedUrl && !isTailscalePublicUrl(configuredFixedUrl)) {
      return {
        disabled: this.#disabled,
        installed: true,
        active: false,
        backendState: "Skipped",
        skippedProbe: true,
        dnsName: "",
        publicUrl: "",
        installHint,
        lastError: this.#lastError,
        ...fixed,
      };
    }

    let parsedStatus = { backendState: "", dnsName: "", online: false };
    let statusOk = false;
    try {
      const { stdout } = await execFileCrossPlatform(
        binPath,
        ["status", "--json"],
        { timeout: 2500, env: this.#env },
        { platform: this.#platform },
      );
      parsedStatus = parseTailscaleStatusJson(stdout);
      statusOk = true;
    } catch {}

    const dnsUrl = parsedStatus.dnsName ? `https://${parsedStatus.dnsName}` : "";
    let active = false;
    const canProbeFunnel = statusOk
      && Boolean(parsedStatus.dnsName)
      && (!parsedStatus.backendState || parsedStatus.backendState === "Running");
    if (canProbeFunnel) {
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

    const before = await this.status({ includeQr: false, includeSecrets: false, forceProbe: true });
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
    return this.status({ includeQr: true, includeSecrets: true, forceProbe: true });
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
