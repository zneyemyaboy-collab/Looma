import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { isLocalOrLanHostname, isLoopbackHostname } from "../public/image-preview-policy.js";
import { createRelayServer } from "../relay/relay-server.mjs";
import { isLanListeningHost, listLanUrls } from "../src/lan-network.mjs";
import { createAgentControlServer } from "../src/server.mjs";

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = await predicate();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error("等待条件超时");
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("listLanUrls 识别监听地址并按内网段优先级排序", () => {
  assert.equal(isLanListeningHost("127.0.0.1"), false);
  assert.equal(isLanListeningHost("localhost"), false);
  assert.equal(isLanListeningHost("0.0.0.0"), true);

  const loopbackOnly = listLanUrls({
    port: 43310,
    host: "127.0.0.1",
    interfaces: { en0: [{ family: "IPv4", internal: false, address: "192.168.31.88" }] },
  });
  assert.equal(loopbackOnly.enabled, false);
  assert.deepEqual(loopbackOnly.urls, []);
  assert.equal(loopbackOnly.primaryUrl, "");

  const lanResult = listLanUrls({
    port: 43310,
    host: "0.0.0.0",
    interfaces: {
      lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
      utun3: [{ family: "IPv4", internal: false, address: "100.64.0.9" }],
      utun1500: [{ family: "IPv4", internal: false, address: "198.18.0.0" }],
      utun1501: [{ family: "IPv4", internal: false, address: "198.19.0.1" }],
      en1: [{ family: "IPv4", internal: false, address: "169.254.12.34" }],
      en2: [{ family: "IPv4", internal: false, address: "172.16.0.12" }],
      en3: [{ family: "IPv4", internal: false, address: "10.0.0.8" }],
      en0: [{ family: "IPv4", internal: false, address: "192.168.31.88" }],
    },
  });
  assert.equal(lanResult.enabled, true);
  assert.deepEqual(lanResult.urls, [
    "http://192.168.31.88:43310",
    "http://10.0.0.8:43310",
    "http://172.16.0.12:43310",
  ]);
  assert.equal(lanResult.primaryUrl, "http://192.168.31.88:43310");

  const fakeIpOnly = listLanUrls({
    port: 43310,
    host: "0.0.0.0",
    interfaces: {
      utun1500: [{ family: "IPv4", internal: false, address: "198.18.0.0" }],
    },
  });
  assert.deepEqual(fakeIpOnly, { enabled: true, urls: [], primaryUrl: "" });
});

test("lan-switch 在仅回环监听时返回 409，在 0.0.0.0 监听时下发带会话跳转的配对链接并记录回切地址", async (t) => {
  const dataDirA = await mkdtemp(resolve(os.tmpdir(), "ac-lan-loopback-"));
  const dataDirB = await mkdtemp(resolve(os.tmpdir(), "ac-lan-open-"));
  t.after(async () => {
    await rm(dataDirA, { recursive: true, force: true });
    await rm(dataDirB, { recursive: true, force: true });
  });

  const loopbackSrv = await createAgentControlServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: dataDirA,
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    providers: [],
  });
  await loopbackSrv.start();
  t.after(() => loopbackSrv.close());

  const deniedRes = await fetch(`${loopbackSrv.url}/api/remote/lan-switch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "codex:default:t1", fallbackUrl: "https://relay.example.com/i/demo/" }),
  });
  assert.equal(deniedRes.status, 409);

  const openSrv = await createAgentControlServer({
    host: "0.0.0.0",
    port: 0,
    dataDir: dataDirB,
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    providers: [],
  });
  await openSrv.start();
  t.after(() => openSrv.close());

  const openPort = new URL(openSrv.url).port;
  const localBase = `http://127.0.0.1:${openPort}`;
  const switchRes = await fetch(`${localBase}/api/remote/lan-switch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "codex:default:t1",
      fallbackUrl: "https://relay.example.com/i/demo/?stale=1#hash",
    }),
  });
  const switchJson = await switchRes.json();
  if (!switchJson.lan?.urls?.length) {
    assert.equal(switchRes.status, 409);
    return;
  }
  assert.equal(switchRes.status, 200);
  assert.equal(switchJson.ok, true);
  assert.equal(switchJson.lan.fallbackUrl, "https://relay.example.com/i/demo/");
  assert.match(switchJson.connectUrl, /\/connect\/[A-Za-z0-9_-]+\?thread=codex%3Adefault%3At1$/);

  const connectPath = new URL(switchJson.connectUrl).pathname + new URL(switchJson.connectUrl).search;
  const connectRes = await fetch(`${localBase}${connectPath}`, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  assert.equal(connectRes.headers.get("location"), "/?thread=codex%3Adefault%3At1");
  assert.match(String(connectRes.headers.get("set-cookie") || ""), /ac_tunnel_/);
});

test("relay 同公网 IP 自动标记 sameLan，反伪造头，且 /apps/:id/_ac/lan-switch 与 /connect-app 严格隔离权限", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-lan-auto-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let lastUpstreamHeaders = null;
  const upstreamServer = http.createServer((req, res) => {
    lastUpstreamHeaders = { ...req.headers };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolveListen) => upstreamServer.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => upstreamServer.close(resolveClose)));
  const upstreamPort = upstreamServer.address().port;

  await writeFile(resolve(appsDir, "demo-app.json"), JSON.stringify({
    id: "demo-app",
    name: "Demo App",
    origin: `http://127.0.0.1:${upstreamPort}`,
  }));
  await writeFile(resolve(appsDir, "other-app.json"), JSON.stringify({
    id: "other-app",
    name: "Other App",
    origin: `http://127.0.0.1:${upstreamPort}`,
  }));

  const relay = createRelayServer({
    port: 0,
    relayKey: "lan-auto-relay-key",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    host: "0.0.0.0",
    port: 0,
    dataDir,
    appsDir,
    disableRelay: false,
    disableTunnel: true,
    disableUpdateCheck: true,
    providers: [],
  });
  await srv.start();
  t.after(() => srv.close());

  const srvPort = new URL(srv.url).port;
  const localBase = `http://127.0.0.1:${srvPort}`;

  // 1. Direct client cannot spoof x-ac-same-lan or x-ac-via-relay.
  const spoofHealth = await (await fetch(`${localBase}/health`, {
    headers: { "x-ac-same-lan": "1", "x-ac-via-relay": "1" },
  })).json();
  assert.equal(spoofHealth.lan?.sameLan, false);

  await fetch(`${localBase}/apps/demo-app/ping`, {
    headers: { "x-ac-same-lan": "1", "x-ac-via-relay": "1" },
  });
  assert.equal(lastUpstreamHeaders["x-ac-via-relay"], undefined);
  assert.equal(lastUpstreamHeaders["x-ac-same-lan"], undefined);

  // 2. Pair host with relay.
  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "lan-auto-relay-key" },
    body: JSON.stringify({ label: "LAN Test Host" }),
  });
  const { inviteCode } = await inviteRes.json();
  const pairRes = await fetch(`${localBase}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "LAN Test Host" }),
  });
  const pairData = await pairRes.json();
  const hostInfo = await waitFor(async () => {
    const status = await (await fetch(`${localBase}/api/remote`)).json();
    return status.connected ? status : null;
  });

  // 3. Owner session over relay: same IP -> sameLan=true, different XFF IP -> sameLan=false.
  const ownerConnect = await fetch(pairData.pairUrl, { redirect: "manual" });
  assert.equal(ownerConnect.status, 302);
  const ownerCookie = String(ownerConnect.headers.get("set-cookie") || "").split(";")[0];
  const instPrefix = `${relay.url}/i/${encodeURIComponent(hostInfo.instanceId)}`;

  const sameIpHealth = await (await fetch(`${instPrefix}/health`, {
    headers: { Cookie: ownerCookie },
  })).json();
  assert.equal(sameIpHealth.lan?.sameLan, true);

  const diffIpHealth = await (await fetch(`${instPrefix}/health`, {
    headers: { Cookie: ownerCookie, "x-forwarded-for": "198.51.100.7" },
  })).json();
  assert.equal(diffIpHealth.lan?.sameLan, false);

  const ownerAppLanStatus = await (await fetch(`${instPrefix}/apps/demo-app/_ac/lan-status`, {
    headers: { Cookie: ownerCookie },
  })).json();
  assert.equal(ownerAppLanStatus.viaRelay, true);
  assert.equal(ownerAppLanStatus.isLan, false);
  assert.equal(ownerAppLanStatus.sameLan, true);

  const remoteAppLanStatus = await (await fetch(`${instPrefix}/apps/demo-app/_ac/lan-status`, {
    headers: { Cookie: ownerCookie, "x-forwarded-for": "198.51.100.7" },
  })).json();
  assert.equal(remoteAppLanStatus.viaRelay, true);
  assert.equal(remoteAppLanStatus.sameLan, false);

  // 4. Scoped app share switches to LAN via /apps/demo-app/_ac/lan-switch and /connect-app/demo-app/:ticket.
  const shareCreate = await fetch(`${localBase}/api/remote/app-shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-app", label: "Demo Share" }),
  });
  const sharePayload = await shareCreate.json();
  assert.equal(shareCreate.status, 201);

  const shareConnect = await fetch(sharePayload.share.shareUrl, { redirect: "manual" });
  assert.equal(shareConnect.status, 302);
  const shareCookie = String(shareConnect.headers.get("set-cookie") || "").split(";")[0];

  const shareLanStatus = await (await fetch(`${instPrefix}/apps/demo-app/_ac/lan-status`, {
    headers: { Cookie: shareCookie },
  })).json();
  assert.equal(shareLanStatus.ok, true);
  assert.equal(shareLanStatus.viaRelay, true);
  assert.equal(shareLanStatus.sameLan, true);

  if (!shareLanStatus.lanEnabled || !shareLanStatus.lanPrimaryUrl) {
    return;
  }

  const appSwitchRes = await fetch(`${instPrefix}/apps/demo-app/_ac/lan-switch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: shareCookie },
    body: JSON.stringify({
      fallbackUrl: `${instPrefix}/apps/demo-app/?stale=1`,
      search: "?tab=studio",
    }),
  });
  assert.equal(appSwitchRes.status, 200);
  const appSwitchJson = await appSwitchRes.json();
  assert.equal(appSwitchJson.ok, true);
  assert.equal(appSwitchJson.scope, "app");
  assert.match(appSwitchJson.connectUrl, /\/connect-app\/demo-app\/[A-Za-z0-9_-]+$/);

  const lanBase = appSwitchJson.lan.primaryUrl;
  // Unauthenticated LAN request to app must be rejected with 401.
  const unauthLanApp = await fetch(`${lanBase}/apps/demo-app/ping`);
  assert.equal(unauthLanApp.status, 401);

  // Redeem one-time ticket over LAN.
  const redeemRes = await fetch(appSwitchJson.connectUrl, { redirect: "manual" });
  assert.equal(redeemRes.status, 302);
  assert.equal(redeemRes.headers.get("location"), "/apps/demo-app/?tab=studio");
  const lanAppCookie = String(redeemRes.headers.get("set-cookie") || "").split(";")[0];
  assert.match(lanAppCookie, /^ac_lan_app_demo-app=/);

  // Ticket reuse must fail.
  const reuseRes = await fetch(appSwitchJson.connectUrl, { redirect: "manual" });
  assert.equal(reuseRes.status, 403);

  // LAN cookie grants access to demo-app and does NOT mark x-ac-via-relay.
  const lanAppPing = await fetch(`${lanBase}/apps/demo-app/ping`, {
    headers: { Cookie: lanAppCookie },
  });
  assert.equal(lanAppPing.status, 200);
  assert.equal(lastUpstreamHeaders["x-ac-via-relay"], undefined);
  assert.equal(lastUpstreamHeaders["x-ac-same-lan"], undefined);

  const lanAppStatus = await (await fetch(`${lanBase}/apps/demo-app/_ac/lan-status`, {
    headers: { Cookie: lanAppCookie },
  })).json();
  assert.equal(lanAppStatus.viaRelay, false);
  assert.equal(lanAppStatus.isLan, true);
  assert.equal(lanAppStatus.fallbackUrl, `${instPrefix}/apps/demo-app/`);

  // Scoped LAN cookie cannot escalate to root console, host APIs, or other apps.
  assert.equal((await fetch(`${lanBase}/`, { headers: { Cookie: lanAppCookie } })).status, 401);
  assert.equal((await fetch(`${lanBase}/api/providers`, { headers: { Cookie: lanAppCookie } })).status, 401);
  assert.equal((await fetch(`${lanBase}/apps/other-app/ping`, { headers: { Cookie: lanAppCookie } })).status, 401);

  // Scoped guest cannot poison owner fallbackUrl or mint tickets when not sameLan, and /connect-app rejects HEAD/proxied requests.
  const poisonRes = await fetch(`${instPrefix}/apps/demo-app/_ac/lan-switch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: shareCookie },
    body: JSON.stringify({ fallbackUrl: "https://evil.example/phish", search: "" }),
  });
  assert.equal(poisonRes.status, 200);
  const poisonJson = await poisonRes.json();
  assert.equal(poisonJson.lan.fallbackUrl, `${instPrefix}/apps/demo-app/`);
  const ownerStatusAfterPoison = await (await fetch(`${lanBase}/apps/demo-app/_ac/lan-status`, {
    headers: { Cookie: lanAppCookie },
  })).json();
  assert.equal(ownerStatusAfterPoison.fallbackUrl, `${instPrefix}/apps/demo-app/`);

  // HEAD on /connect-app must NOT consume the one-time ticket, and X-Forwarded-For must be rejected.
  const ticketUrl = poisonJson.connectUrl;
  const headRes = await fetch(ticketUrl, { method: "HEAD", redirect: "manual" });
  assert.notEqual(headRes.status, 302);
  const proxiedConnect = await fetch(ticketUrl, {
    headers: { "X-Forwarded-For": "203.0.113.9" },
    redirect: "manual",
  });
  assert.equal(proxiedConnect.status, 403);
  const validRedeemAfterHead = await fetch(ticketUrl, { redirect: "manual" });
  assert.equal(validRedeemAfterHead.status, 302);

  // Proxy headers must prevent LAN cookie acceptance.
  assert.equal((await fetch(`${lanBase}/apps/demo-app/ping`, {
    headers: { Cookie: lanAppCookie, "X-Forwarded-For": "203.0.113.9" },
  })).status, 401);

  // Remote client (sameLan=false) cannot call /_ac/lan-switch.
  const remoteDeniedSwitch = await fetch(`${instPrefix}/apps/demo-app/_ac/lan-switch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: shareCookie, "x-forwarded-for": "198.51.100.7" },
    body: JSON.stringify({}),
  });
  assert.equal(remoteDeniedSwitch.status, 403);

  // Revoking app share immediately invalidates existing ac_lan_app_<appId> cookie.
  const revokeRes = await fetch(`${localBase}/api/remote/app-shares/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shareId: sharePayload.share.shareId }),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await fetch(`${lanBase}/apps/demo-app/ping`, {
    headers: { Cookie: lanAppCookie },
  })).status, 401);
});

test("远程非同局域网时徽标仅作不可点击状态展示，仅在同局域网可用时允许切换直连", async () => {
  const [appJs, indexHtml] = await Promise.all([
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  ]);

  assert.match(indexHtml, /<button[^>]*id="networkModeBadge"[^>]*\bdisabled\b/);

  const extractFn = (name) => {
    const match = appJs.match(new RegExp(`(?:async\\s+)?function\\s+${name}\\(`));
    assert.ok(match && match.index !== undefined, `missing function ${name}`);
    const start = match.index;
    const end = appJs.indexOf("\n}", start);
    assert.ok(end > start, `unterminated function ${name}`);
    return appJs.slice(start, end + 2);
  };

  const scriptSource = [
    'const LAN_FALLBACK_URL_STORAGE_KEY = "ac.lanFallbackUrl";',
    'const STAY_REMOTE_SESSION_KEY = "ac.stayRemote";',
    'const LAN_AUTO_SWITCH_AT_KEY = "ac.lanAutoSwitchAt";',
    "const LAN_AUTO_SWITCH_COOLDOWN_MS = 60_000;",
    'const LAN_SWITCH_PENDING_KEY = "ac.lanSwitchPendingAt";',
    "const LAN_SWITCH_ABORT_TIMEOUT_MS = 10_000;",
    "const LAN_SWITCH_PENDING_TTL_MS = 60_000;",
    "let lanAutoSwitching = false;",
    "let lanSwitchInFlight = false;",
    "let lanSwitchWatchdogTimer = null;",
    extractFn("isStayRemoteFlag"),
    extractFn("setStayRemoteFlag"),
    extractFn("consumeStayRemoteParam"),
    extractFn("isCurrentLanSession"),
    extractFn("isCurrentRemoteSession"),
    extractFn("getSavedLanFallbackUrl"),
    extractFn("buildUrlWithCurrentThread"),
    extractFn("canSwitchRemoteToLan"),
    extractFn("syncNetworkModeBadge"),
    extractFn("syncNetworkSwitchMenuButton"),
    extractFn("applyLanInfo"),
    extractFn("clearLanSwitchWatchdog"),
    extractFn("markLanSwitchPending"),
    extractFn("clearLanSwitchPending"),
    extractFn("consumePendingLanSwitchFailure"),
    extractFn("armLanSwitchWatchdog"),
    extractFn("switchNetworkLink"),
    "function __getLanSwitchFlags() { return { lanAutoSwitching, lanSwitchInFlight, lanSwitchWatchdogTimer }; }",
  ].join("\n");

  function setupUi({ href, lanInfo = null, storageFallback = "", apiPostImpl = null }) {
    const initialHref = href;
    const parsed = new URL(href);
    const elements = new Map([
      ["networkModeBadge", { hidden: true, disabled: true, className: "network-mode-badge", title: "" }],
      ["networkModeBadgeLabel", { textContent: "" }],
      ["switchNetworkLinkBtn", { hidden: true, textContent: "", title: "" }],
    ]);
    const apiCalls = [];
    const toasts = [];
    const stayRemoteFlags = [];
    const sessionStore = new Map();
    const scheduled = [];
    const clearedTimers = [];
    let nextTimerId = 1;
    let stopCount = 0;
    let connectEventsCount = 0;
    const historyCalls = [];
    const locationMock = {
      href: initialHref,
      hostname: parsed.hostname,
      host: parsed.host,
      origin: parsed.origin,
      pathname: parsed.pathname,
      replace(nextUrl) {
        this.replaced = nextUrl;
      },
    };
    const ctx = vm.createContext({
      URL,
      isLocalOrLanHostname,
      isLoopbackHostname,
      location: locationMock,
      history: {
        replaceState(stateObj, title, nextUrl) {
          historyCalls.push({ stateObj, title, nextUrl });
          locationMock.href = new URL(nextUrl, initialHref).toString();
        },
      },
      localStorage: {
        getItem: (key) => (key === "ac.lanFallbackUrl" ? storageFallback : null),
        setItem: () => {},
      },
      sessionStorage: {
        getItem: (key) => (sessionStore.has(key) ? sessionStore.get(key) : null),
        setItem: (key, val) => {
          sessionStore.set(key, String(val));
          if (key === "ac.stayRemote" && String(val) === "1") stayRemoteFlags.push(true);
        },
        removeItem: (key) => {
          sessionStore.delete(key);
          if (key === "ac.stayRemote") stayRemoteFlags.push(false);
        },
      },
      window: {
        stop: () => {
          stopCount += 1;
        },
      },
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        scheduled.push({ id, delay, fn });
        return id;
      },
      clearTimeout: (id) => {
        clearedTimers.push(id);
      },
      connectEvents: () => {
        connectEventsCount += 1;
      },
      state: {
        lanInfo,
        activeThreadId: "codex:default:t1",
      },
      $: (id) => elements.get(id) || null,
      showToastBanner: (msg, opts) => toasts.push({ msg, opts }),
      formatActionError: (err, fallback) => err?.message || fallback,
      apiPost: async (path, body) => {
        apiCalls.push({ path, body });
        return apiPostImpl ? apiPostImpl(path, body) : null;
      },
    });
    vm.runInContext(scriptSource, ctx);
    return {
      ctx,
      elements,
      apiCalls,
      toasts,
      stayRemoteFlags,
      sessionStore,
      scheduled,
      clearedTimers,
      historyCalls,
      getStopCount: () => stopCount,
      getConnectEventsCount: () => connectEventsCount,
      locationMock,
      initialHref,
    };
  }

  // 1. 远程会话但 sameLan=false：仅展示“远程”，禁用点击且隐藏菜单切换项，switchNetworkLink 不应请求后端。
  {
    const ui = setupUi({
      href: "https://relay.example.com/i/demo/",
      lanInfo: { enabled: true, primaryUrl: "http://192.168.1.10:43310", sameLan: false },
    });
    ui.ctx.syncNetworkSwitchMenuButton();
    const badge = ui.elements.get("networkModeBadge");
    const label = ui.elements.get("networkModeBadgeLabel");
    const menuBtn = ui.elements.get("switchNetworkLinkBtn");
    assert.equal(badge.hidden, false);
    assert.equal(badge.className, "network-mode-badge is-remote");
    assert.equal(label.textContent, "远程");
    assert.equal(badge.disabled, true);
    assert.equal(badge.title, "远程中继连接中");
    assert.equal(menuBtn.hidden, true);

    await ui.ctx.switchNetworkLink();
    assert.equal(ui.apiCalls.length, 0);
    assert.equal(ui.toasts.length, 0);
    assert.equal(ui.stayRemoteFlags.length, 0);
    assert.equal(ui.locationMock.href, ui.initialHref);
  }

  // 2. 远程会话且尚未获取到 lanInfo（lanInfo=null）：同样只作状态展示且禁止触发切换。
  {
    const ui = setupUi({
      href: "https://relay.example.com/i/demo/",
      lanInfo: null,
    });
    ui.ctx.syncNetworkSwitchMenuButton();
    const badge = ui.elements.get("networkModeBadge");
    const label = ui.elements.get("networkModeBadgeLabel");
    const menuBtn = ui.elements.get("switchNetworkLinkBtn");
    assert.equal(badge.hidden, false);
    assert.equal(badge.className, "network-mode-badge is-remote");
    assert.equal(label.textContent, "远程");
    assert.equal(badge.disabled, true);
    assert.equal(menuBtn.hidden, true);

    await ui.ctx.switchNetworkLink();
    assert.equal(ui.apiCalls.length, 0);
    assert.equal(ui.toasts.length, 0);
    assert.equal(ui.locationMock.href, ui.initialHref);
  }

  // 3. 远程会话且 sameLan=true：徽标显示“切直连”且可点击，菜单显示“切到局域网直连”，允许切换直连。
  {
    const connectUrl = "http://192.168.1.10:43310/connect/demo-token?thread=codex%3Adefault%3At1";
    const ui = setupUi({
      href: "https://relay.example.com/i/demo/",
      lanInfo: { enabled: true, primaryUrl: "http://192.168.1.10:43310", sameLan: true },
      apiPostImpl: async () => ({
        ok: true,
        lan: { primaryUrl: "http://192.168.1.10:43310" },
        connectUrl,
      }),
    });
    ui.ctx.syncNetworkSwitchMenuButton();
    const badge = ui.elements.get("networkModeBadge");
    const label = ui.elements.get("networkModeBadgeLabel");
    const menuBtn = ui.elements.get("switchNetworkLinkBtn");
    assert.equal(badge.hidden, false);
    assert.equal(badge.className, "network-mode-badge is-lan");
    assert.equal(label.textContent, "切直连");
    assert.equal(badge.disabled, false);
    assert.equal(menuBtn.hidden, false);
    assert.equal(menuBtn.textContent, "切到局域网直连");

    await ui.ctx.switchNetworkLink();
    assert.equal(ui.apiCalls.length, 1);
    assert.equal(ui.apiCalls[0].path, "api/remote/lan-switch");
    assert.deepEqual(ui.stayRemoteFlags, [false]);
    assert.equal(ui.locationMock.href, connectUrl);
  }

  // 4. 局域网直连会话：有 fallbackUrl 时可切回公网中继，无 fallbackUrl 时徽标仅展示且菜单按钮隐藏。
  {
    const withFallback = setupUi({
      href: "http://192.168.1.10:43310/",
      lanInfo: { enabled: true, primaryUrl: "http://192.168.1.10:43310", fallbackUrl: "https://relay.example.com/i/demo/" },
    });
    withFallback.ctx.syncNetworkSwitchMenuButton();
    assert.equal(withFallback.elements.get("networkModeBadge").className, "network-mode-badge is-lan");
    assert.equal(withFallback.elements.get("networkModeBadgeLabel").textContent, "直连");
    assert.equal(withFallback.elements.get("networkModeBadge").disabled, false);
    assert.equal(withFallback.elements.get("switchNetworkLinkBtn").hidden, false);
    assert.equal(withFallback.elements.get("switchNetworkLinkBtn").textContent, "切回公网中继");

    const noFallback = setupUi({
      href: "http://192.168.1.10:43310/",
      lanInfo: { enabled: true, primaryUrl: "http://192.168.1.10:43310", fallbackUrl: "" },
    });
    noFallback.ctx.syncNetworkSwitchMenuButton();
    assert.equal(noFallback.elements.get("networkModeBadge").className, "network-mode-badge is-lan");
    assert.equal(noFallback.elements.get("networkModeBadgeLabel").textContent, "直连");
    assert.equal(noFallback.elements.get("networkModeBadge").disabled, true);
    assert.equal(noFallback.elements.get("switchNetworkLinkBtn").hidden, true);
  }
});

test("runLanFallbackCheck 在公网中继暂不可达时按退避重新调度探测，并在后续可达时切回公网中继", async () => {
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const extractFn = (name) => {
    const match = appJs.match(new RegExp(`(?:async\\s+)?function\\s+${name}\\(`));
    assert.ok(match && match.index !== undefined, `missing function ${name}`);
    const start = match.index;
    const end = appJs.indexOf("\n}", start);
    assert.ok(end > start, `unterminated function ${name}`);
    return appJs.slice(start, end + 2);
  };

  const scriptSource = [
    'const LAN_FALLBACK_URL_STORAGE_KEY = "ac.lanFallbackUrl";',
    "const LAN_FALLBACK_RETRY_DELAYS_MS = [5000, 8000, 12000];",
    "let lanFallbackTimer = null;",
    "let lanFallbackChecking = false;",
    "let lanFallbackAttempt = 0;",
    extractFn("isCurrentLanSession"),
    extractFn("getSavedLanFallbackUrl"),
    extractFn("buildUrlWithCurrentThread"),
    extractFn("clearLanFallbackTimer"),
    extractFn("scheduleLanFallbackCheck"),
    extractFn("runLanFallbackCheck"),
  ].join("\n");

  const scheduled = [];
  let nextTimerId = 1;
  const probedUrls = [];
  const toasts = [];
  const locationMock = {
    hostname: "192.168.31.21",
    replaced: "",
    replace(nextUrl) {
      this.replaced = nextUrl;
    },
  };
  let remoteProbeResults = [false, false, true];
  const ctx = vm.createContext({
    URL,
    isLocalOrLanHostname,
    isLoopbackHostname,
    location: locationMock,
    localStorage: { getItem: () => null },
    state: {
      sseConnected: false,
      activeThreadId: "codex:default:t1",
      lanInfo: { fallbackUrl: "https://relay.example.com/i/demo" },
    },
    apiUrl: (p) => `http://192.168.31.21:43310/${p}`,
    probeUrlReachable: async (url) => {
      probedUrls.push(url);
      if (url.startsWith("http://192.168.31.21:43310/")) return false;
      return remoteProbeResults.shift() ?? false;
    },
    showToastBanner: (msg, opts) => toasts.push({ msg, opts }),
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      scheduled.push({ id, delay, fn });
      return id;
    },
    clearTimeout: () => {},
  });
  vm.runInContext(scriptSource, ctx);

  // Attempt 1: remote unreachable -> does NOT redirect, schedules 5000ms retry.
  await ctx.runLanFallbackCheck();
  assert.equal(locationMock.replaced, "");
  assert.equal(probedUrls[1], "https://relay.example.com/i/demo/health");
  assert.deepEqual(scheduled.map((s) => s.delay), [5000]);

  // Attempt 2: still unreachable -> schedules 8000ms retry.
  scheduled[0].fn();
  await waitFor(() => scheduled.length === 2);
  assert.equal(locationMock.replaced, "");
  assert.deepEqual(scheduled.map((s) => s.delay), [5000, 8000]);

  // Attempt 3: 5G came up, remote reachable -> switches back with thread query, no extra timer.
  scheduled[1].fn();
  await waitFor(() => Boolean(locationMock.replaced));
  assert.equal(scheduled.length, 2);
  assert.equal(toasts.length, 1);
  assert.equal(locationMock.replaced, "https://relay.example.com/i/demo?thread=codex%3Adefault%3At1");
});

test("switchNetworkLink 10 秒超时自动刹停留在中继、applyLanInfo 不自动强跳、提交前 pagehide 取消看门狗、返回防死循环", async () => {
  const [appJs] = await Promise.all([
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
  ]);
  const extractFn = (name) => {
    const match = appJs.match(new RegExp(`(?:async\\s+)?function\\s+${name}\\(`));
    assert.ok(match && match.index !== undefined, `missing function ${name}`);
    const start = match.index;
    const end = appJs.indexOf("\n}", start);
    assert.ok(end > start, `unterminated function ${name}`);
    return appJs.slice(start, end + 2);
  };

  const scriptSource = [
    'const LAN_FALLBACK_URL_STORAGE_KEY = "ac.lanFallbackUrl";',
    'const STAY_REMOTE_SESSION_KEY = "ac.stayRemote";',
    'const LAN_AUTO_SWITCH_AT_KEY = "ac.lanAutoSwitchAt";',
    "const LAN_AUTO_SWITCH_COOLDOWN_MS = 60_000;",
    'const LAN_SWITCH_PENDING_KEY = "ac.lanSwitchPendingAt";',
    "const LAN_SWITCH_ABORT_TIMEOUT_MS = 10_000;",
    "const LAN_SWITCH_PENDING_TTL_MS = 60_000;",
    "let lanAutoSwitching = false;",
    "let lanSwitchInFlight = false;",
    "let lanSwitchWatchdogTimer = null;",
    extractFn("isStayRemoteFlag"),
    extractFn("setStayRemoteFlag"),
    extractFn("consumeStayRemoteParam"),
    extractFn("isCurrentLanSession"),
    extractFn("isCurrentRemoteSession"),
    extractFn("getSavedLanFallbackUrl"),
    extractFn("buildUrlWithCurrentThread"),
    extractFn("canSwitchRemoteToLan"),
    extractFn("syncNetworkModeBadge"),
    extractFn("syncNetworkSwitchMenuButton"),
    extractFn("applyLanInfo"),
    extractFn("clearLanSwitchWatchdog"),
    extractFn("markLanSwitchPending"),
    extractFn("clearLanSwitchPending"),
    extractFn("consumePendingLanSwitchFailure"),
    extractFn("armLanSwitchWatchdog"),
    extractFn("switchNetworkLink"),
    "function __getFlags() { return { lanAutoSwitching, lanSwitchInFlight, lanSwitchWatchdogTimer }; }",
  ].join("\n");

  function createHarness(href = "https://relay.example.com/i/demo/") {
    const parsed = new URL(href);
    const elements = new Map([
      ["networkModeBadge", { hidden: true, disabled: true, className: "network-mode-badge", title: "" }],
      ["networkModeBadgeLabel", { textContent: "" }],
      ["switchNetworkLinkBtn", { hidden: true, textContent: "", title: "" }],
    ]);
    const sessionStore = new Map();
    const apiCalls = [];
    const toasts = [];
    const scheduled = [];
    const clearedTimers = [];
    let nextTimerId = 1;
    let stopCount = 0;
    let connectEventsCount = 0;
    const connectUrl = "http://192.168.31.21:43310/connect/demo-token";
    const locationMock = {
      href,
      hostname: parsed.hostname,
      host: parsed.host,
      origin: parsed.origin,
      pathname: parsed.pathname,
      replace(nextUrl) {
        this.replaced = nextUrl;
      },
    };
    const ctx = vm.createContext({
      URL,
      isLocalOrLanHostname,
      isLoopbackHostname,
      location: locationMock,
      history: {
        replaceState(_state, _title, nextUrl) {
          locationMock.href = new URL(nextUrl, href).toString();
        },
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      sessionStorage: {
        getItem: (key) => (sessionStore.has(key) ? sessionStore.get(key) : null),
        setItem: (key, val) => sessionStore.set(key, String(val)),
        removeItem: (key) => sessionStore.delete(key),
      },
      window: {
        stop: () => {
          stopCount += 1;
        },
      },
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        scheduled.push({ id, delay, fn });
        return id;
      },
      clearTimeout: (id) => clearedTimers.push(id),
      connectEvents: () => {
        connectEventsCount += 1;
      },
      state: {
        lanInfo: { enabled: true, primaryUrl: "http://192.168.31.21:43310", sameLan: true },
        activeThreadId: "",
      },
      $: (id) => elements.get(id) || null,
      showToastBanner: (msg, opts) => toasts.push({ msg, opts }),
      formatActionError: (err, fallback) => err?.message || fallback,
      apiPost: async (path, body) => {
        apiCalls.push({ path, body });
        return { ok: true, lan: { primaryUrl: "http://192.168.31.21:43310" }, connectUrl };
      },
    });
    vm.runInContext(scriptSource, ctx);
    return {
      ctx,
      sessionStore,
      apiCalls,
      toasts,
      scheduled,
      clearedTimers,
      locationMock,
      connectUrl,
      getStopCount: () => stopCount,
      getConnectEventsCount: () => connectEventsCount,
    };
  }

  // 1. applyLanInfo 不主动强跳；手动触发 10 秒超时后刹停留在中继、置 stayRemote 并重连 SSE
  {
    const h = createHarness();
    h.ctx.applyLanInfo(h.ctx.state.lanInfo);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.apiCalls.length, 0);
    assert.equal(h.locationMock.href, "https://relay.example.com/i/demo/");
    assert.equal(h.scheduled.length, 0);

    await h.ctx.switchNetworkLink();
    assert.equal(h.apiCalls.length, 1);
    assert.equal(h.locationMock.href, h.connectUrl);
    assert.equal(h.locationMock.replaced, undefined);
    assert.ok(h.sessionStore.has("ac.lanSwitchPendingAt"));
    assert.equal(h.scheduled.length, 1);
    assert.equal(h.scheduled[0].delay, 10_000);

    h.scheduled[0].fn();
    assert.equal(h.getStopCount(), 1);
    assert.equal(h.ctx.isStayRemoteFlag(), true);
    assert.equal(h.sessionStore.has("ac.lanSwitchPendingAt"), false);
    const flags = h.ctx.__getFlags();
    assert.equal(flags.lanAutoSwitching, false);
    assert.equal(flags.lanSwitchInFlight, false);
    assert.equal(flags.lanSwitchWatchdogTimer, null);
    assert.equal(h.getConnectEventsCount(), 1);
    assert.equal(h.toasts.at(-1)?.msg, "局域网直连超时，已自动保持公网中继");
    assert.equal(h.toasts.at(-1)?.opts?.sticky, undefined);

    // 超时后再次收到 sameLan=true 依然保持静默、不自动切换
    h.ctx.applyLanInfo({ enabled: true, primaryUrl: "http://192.168.31.21:43310", sameLan: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.apiCalls.length, 1);
  }

  // 2. 页面真正提交跳转（pagehide -> clearLanSwitchWatchdog）会取消看门狗
  {
    const h = createHarness();
    await h.ctx.switchNetworkLink({ auto: true });
    assert.equal(h.scheduled.length, 1);
    const timerId = h.scheduled[0].id;
    h.ctx.clearLanSwitchWatchdog();
    assert.ok(h.clearedTimers.includes(timerId));
    assert.equal(h.getStopCount(), 0);
    assert.equal(h.ctx.__getFlags().lanSwitchInFlight, false);
  }

  // 3. 瞬时拒连后用户按返回键回到中继页：消费 pending 标记并防死循环
  {
    const h = createHarness();
    h.sessionStore.set("ac.lanSwitchPendingAt", String(Date.now()));
    const handled = h.ctx.consumePendingLanSwitchFailure();
    assert.equal(handled, true);
    assert.equal(h.sessionStore.has("ac.lanSwitchPendingAt"), false);
    assert.equal(h.ctx.isStayRemoteFlag(), true);
    assert.equal(h.toasts.at(-1)?.msg, "局域网直连未连通，已自动保持公网中继");

    h.ctx.applyLanInfo({ enabled: true, primaryUrl: "http://192.168.31.21:43310", sameLan: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.apiCalls.length, 0);
  }

  // 4. 用户主动点击“切回公网中继”（?stayRemote=1）：清理 pending 标记，不误报失败提示
  {
    const h = createHarness("https://relay.example.com/i/demo/?stayRemote=1");
    h.sessionStore.set("ac.lanSwitchPendingAt", String(Date.now()));
    h.ctx.consumeStayRemoteParam();
    const handled = h.ctx.consumePendingLanSwitchFailure();
    assert.equal(handled, false);
    assert.equal(h.ctx.isStayRemoteFlag(), true);
    assert.equal(h.sessionStore.has("ac.lanSwitchPendingAt"), false);
    assert.equal(h.toasts.length, 0);
  }
});
