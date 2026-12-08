import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { compressBufferAsync, sendJson } from "../src/http-response.mjs";
import {
  detectInstalledDesktopApp,
  getLocalAppProxyStateSnapshot,
  launchLocalDesktopApp,
  listLocalApps,
  proxyLocalApp,
  resetLocalAppProxyGuards,
  serializeLocalAppForClient,
} from "../src/local-apps.mjs";
import { createAgentControlServer } from "../src/server.mjs";

const MOCK_CODEX_BIN = fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url));
const MOCK_CLAUDE_BIN = fileURLToPath(new URL("./helpers/mock-claude-cli.mjs", import.meta.url));
const MOCK_AGY_BIN = fileURLToPath(new URL("./helpers/mock-agy-cli.mjs", import.meta.url));

async function createIsolatedServer(t, extraOpts = {}) {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-local-apps-test-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  const codexHome = resolve(root, "codex");
  const claudeDir = resolve(root, "claude");
  const agyDir = resolve(root, "agy");
  const grokDir = resolve(root, "grok");
  await Promise.all([
    mkdir(appsDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(resolve(claudeDir, "projects"), { recursive: true }),
    mkdir(agyDir, { recursive: true }),
    mkdir(grokDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    disableTelemetry: true,
    dataDir,
    appsDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: codexHome }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: claudeDir }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: agyDir, profileType: "cli" }]),
      AGENT_CONTROL_GROK_HOMES: JSON.stringify([{ id: "default", label: "Grok 默认", home: grokDir }]),
    },
    humanVerifyOptions: { disableNativeHud: true },
    ...extraOpts,
  });
  await srv.start();
  t.after(() => srv.close());
  return { root, dataDir, appsDir, srv };
}

test("detectInstalledDesktopApp & launchLocalDesktopApp resolve paths, mdfind fallback, and validation guards", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-desktop-detect-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appsDir = resolve(root, "apps-manifests");
  const bundleDir = resolve(root, "Demo Studio.app");
  await Promise.all([
    mkdir(appsDir, { recursive: true }),
    mkdir(bundleDir, { recursive: true }),
  ]);

  await writeFile(
    resolve(appsDir, "demo-studio.json"),
    JSON.stringify({
      id: "demo-studio",
      name: "Demo Studio",
      origin: "http://127.0.0.1:45110",
      desktopApp: {
        macos: {
          bundleId: "com.example.demostudio",
          appName: "Demo Studio",
          appPath: bundleDir,
        },
      },
    }),
    "utf8",
  );

  await writeFile(
    resolve(appsDir, "invalid-desktop.json"),
    JSON.stringify({
      id: "invalid-desktop",
      name: "Invalid Desktop",
      origin: "http://127.0.0.1:45111",
      desktopApp: {
        macos: {
          bundleId: "-bad-flag",
          appName: "-bad/name",
          appPath: "",
        },
      },
    }),
    "utf8",
  );

  const loaded = await listLocalApps(appsDir);
  const demo = loaded.find((item) => item.id === "demo-studio");
  const invalid = loaded.find((item) => item.id === "invalid-desktop");
  assert.ok(demo?.desktopApp);
  assert.equal(invalid?.desktopApp, null);

  const serialized = serializeLocalAppForClient(demo, { nativeAppAvailable: true });
  assert.equal(serialized.nativeAppAvailable, true);
  assert.equal("desktopApp" in serialized, false);

  const openCalls = [];
  const execMock = async (cmd, args) => {
    openCalls.push({ cmd, args });
    return { stdout: "", stderr: "" };
  };

  const detectedDirect = await detectInstalledDesktopApp(demo.desktopApp, {
    platform: "darwin",
    execFileImpl: execMock,
  });
  assert.equal(detectedDirect.installed, true);
  assert.equal(detectedDirect.appPath, bundleDir);

  const launchDirect = await launchLocalDesktopApp(demo, {
    platform: "darwin",
    execFileImpl: execMock,
  });
  assert.deepEqual(launchDirect, { launched: true, mode: "native", appId: "demo-studio" });
  assert.deepEqual(openCalls, [{ cmd: "open", args: ["-a", bundleDir] }]);

  // When explicit appPath does not exist, mdfind fallback finds bundle ID match.
  const fallbackBundleDir = resolve(root, "Spotlight Found Studio.app");
  await mkdir(fallbackBundleDir, { recursive: true });
  const mdfindApp = {
    id: "mdfind-studio",
    desktopApp: {
      default: null,
      darwin: {
        bundleId: "com.example.spotlightstudio",
        appName: "NonExistentDemo",
        appPath: resolve(root, "Missing.app"),
      },
      win32: null,
      linux: null,
    },
  };
  const mdfindCalls = [];
  const mdfindExecMock = async (cmd, args) => {
    mdfindCalls.push({ cmd, args });
    if (cmd === "mdfind") {
      return { stdout: `${fallbackBundleDir}\n`, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const detectedMdfind = await detectInstalledDesktopApp(mdfindApp.desktopApp, {
    platform: "darwin",
    env: { HOME: resolve(root, "empty-home") },
    execFileImpl: mdfindExecMock,
  });
  assert.equal(detectedMdfind.installed, true);
  assert.equal(detectedMdfind.appPath, fallbackBundleDir);
  assert.equal(mdfindCalls[0].cmd, "mdfind");

  const launchMdfind = await launchLocalDesktopApp(mdfindApp, {
    platform: "darwin",
    env: { HOME: resolve(root, "empty-home") },
    execFileImpl: mdfindExecMock,
  });
  assert.deepEqual(launchMdfind, { launched: true, mode: "native", appId: "mdfind-studio" });
  assert.deepEqual(mdfindCalls[2], { cmd: "open", args: ["-a", fallbackBundleDir] });

  // When mdfind returns empty stdout, detect reports not installed and launch returns not_installed.
  const launchMissing = await launchLocalDesktopApp(mdfindApp, {
    platform: "darwin",
    env: { HOME: resolve(root, "empty-home") },
    execFileImpl: async () => ({ stdout: "", stderr: "" }),
  });
  assert.deepEqual(launchMissing, { launched: false, reason: "not_installed" });
});

test("HTTP GET /api/apps & POST /api/apps/open enforce local-only native detection/launch and strip internal desktopApp config", async (t) => {
  const openedApps = [];
  const { root, appsDir, srv } = await createIsolatedServer(t, {
    detectLocalAppImpl: async (app) => ({
      installed: app.id === "demo-studio",
      appPath: app.id === "demo-studio" ? "/Applications/Demo Studio.app" : "",
    }),
    openLocalAppImpl: async (app) => {
      openedApps.push(app.id);
      if (app.id === "demo-missing") {
        return { launched: false, reason: "not_installed" };
      }
      return { launched: true, mode: "native", appId: app.id };
    },
  });

  await writeFile(
    resolve(appsDir, "demo-studio.json"),
    JSON.stringify({
      id: "demo-studio",
      name: "Demo Studio",
      origin: "http://127.0.0.1:45210",
      desktopApp: {
        macos: {
          bundleId: "com.example.demostudio",
          appName: "Demo Studio",
          appPath: resolve(root, "Demo Studio.app"),
        },
      },
    }),
    "utf8",
  );
  await writeFile(
    resolve(appsDir, "demo-missing.json"),
    JSON.stringify({
      id: "demo-missing",
      name: "Demo Missing",
      origin: "http://127.0.0.1:45211",
      desktopApp: {
        macos: {
          bundleId: "com.example.missing",
          appName: "Missing Studio",
        },
      },
    }),
    "utf8",
  );
  await writeFile(
    resolve(appsDir, "web-only.json"),
    JSON.stringify({
      id: "web-only",
      name: "Web Only",
      origin: "http://127.0.0.1:45212",
    }),
    "utf8",
  );

  const listRes = await fetch(`${srv.url}/api/apps`);
  assert.equal(listRes.status, 200);
  const { apps } = await listRes.json();
  assert.equal(apps.length, 3);

  const byId = Object.fromEntries(apps.map((item) => [item.id, item]));
  assert.equal(byId["demo-studio"].nativeAppAvailable, true);
  assert.equal(byId["demo-missing"].nativeAppAvailable, false);
  assert.equal(byId["web-only"].nativeAppAvailable, false);
  for (const app of apps) {
    assert.equal("desktopApp" in app, false);
  }

  // Installed desktop app launches natively.
  const openDemoRes = await fetch(`${srv.url}/api/apps/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-studio" }),
  });
  assert.equal(openDemoRes.status, 200);
  assert.deepEqual(await openDemoRes.json(), {
    ok: true,
    launched: true,
    mode: "native",
    reason: "",
    appId: "demo-studio",
  });
  assert.deepEqual(openedApps, ["demo-studio"]);

  // Uninstalled desktop app returns web fallback hint.
  const openMissingRes = await fetch(`${srv.url}/api/apps/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-missing" }),
  });
  assert.equal(openMissingRes.status, 200);
  assert.deepEqual(await openMissingRes.json(), {
    ok: true,
    launched: false,
    mode: "web",
    reason: "not_installed",
    appId: "demo-missing",
  });

  // Web-only app skips launcher cleanly.
  const openWebOnlyRes = await fetch(`${srv.url}/api/apps/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "web-only" }),
  });
  assert.equal(openWebOnlyRes.status, 200);
  assert.deepEqual(await openWebOnlyRes.json(), {
    ok: true,
    launched: false,
    mode: "web",
    reason: "not_configured",
    appId: "web-only",
  });

  // Unknown app returns 404.
  const openUnknownRes = await fetch(`${srv.url}/api/apps/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "no-such-app" }),
  });
  assert.equal(openUnknownRes.status, 404);
});

test("HTTP remote/authenticated requests force nativeAppAvailable=false and block POST /api/apps/open with 403", async (t) => {
  const remoteOpenCalls = [];
  const { appsDir, srv } = await createIsolatedServer(t, {
    requireAuth: true,
    detectLocalAppImpl: async () => true,
    openLocalAppImpl: async (app) => {
      remoteOpenCalls.push(app.id);
      return { launched: true };
    },
  });

  await writeFile(
    resolve(appsDir, "demo-studio.json"),
    JSON.stringify({
      id: "demo-studio",
      name: "Demo Studio",
      origin: "http://127.0.0.1:45220",
      desktopApp: {
        macos: {
          bundleId: "com.example.demostudio",
          appName: "Demo Studio",
        },
      },
    }),
    "utf8",
  );

  const sessionToken = await srv.tunnelAuth.redeemConnectToken(srv.tunnelAuth.browserToken);
  assert.ok(sessionToken);
  const authHeaders = {
    "Content-Type": "application/json",
    Cookie: `${srv.tunnelAuth.cookieName()}=${encodeURIComponent(sessionToken)}`,
  };

  const listRes = await fetch(`${srv.url}/api/apps`, { headers: authHeaders });
  assert.equal(listRes.status, 200);
  const { apps } = await listRes.json();
  assert.equal(apps.length, 1);
  assert.equal(apps[0].nativeAppAvailable, false);
  assert.equal("desktopApp" in apps[0], false);

  const blockedRes = await fetch(`${srv.url}/api/apps/open`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ appId: "demo-studio" }),
  });
  assert.equal(blockedRes.status, 403);
  const errPayload = await blockedRes.json();
  assert.equal(errPayload?.error?.code, "LOCAL_ONLY");
  assert.deepEqual(remoteOpenCalls, []);
});

test("frontend app.js wires native app interception with modifier bypass and fallback", async () => {
  const appJs = await readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8");
  assert.match(appJs, /function fallbackOpenLocalAppHref\(/);
  const fallbackBlock = appJs.match(/function fallbackOpenLocalAppHref\(href\)\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(fallbackBlock);
  assert.match(fallbackBlock, /window\.open\(href,\s*"_blank",\s*"noopener,noreferrer"\)/);
  assert.doesNotMatch(fallbackBlock, /window\.location\.assign/);
  assert.match(appJs, /async function handleLocalAppLinkClick\(/);
  assert.match(appJs, /e\.defaultPrevented \|\| e\.button !== 0 \|\| e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey/);
  assert.match(appJs, /apiPost\("api\/apps\/open",\s*\{\s*appId\s*\}/);
  assert.match(appJs, /<a class="local-app-chip"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.match(appJs, /<a class="btn-primary btn-xs remote-local-app-open"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.match(appJs, /data-local-app-id="\$\{appIdEsc\}"/);
  assert.match(appJs, /data-native-app-available=/);
  assert.match(appJs, /\$\("localAppsStrip"\)\?\.addEventListener\("click"/);
  assert.match(appJs, /if \(await handleLocalAppLinkClick\(e\)\) return;/);
});

async function rawHttpRequest(targetUrl, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(targetUrl, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolveReq({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

function waitForCondition(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait, rejectWait) => {
    const check = () => {
      if (predicate()) return resolveWait();
      if (Date.now() > deadline) return rejectWait(new Error("等待条件超时"));
      setTimeout(check, 15);
    };
    check();
  });
}

test("sendJson and compressBufferAsync compress large payloads asynchronously and preserve ETag 304", async (t) => {
  const largePayload = {
    items: Array.from({ length: 120 }, (_, i) => `entry-${i}-payload-content-for-compression`),
  };
  const smallPayload = { ok: true, small: "yes" };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/small") {
      sendJson(res, 200, smallPayload, { request: req, requestId: "req-small" });
      return;
    }
    sendJson(res, 200, largePayload, { request: req, requestId: "req-large" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;

  const smallRes = await rawHttpRequest(`http://127.0.0.1:${port}/small`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(smallRes.body.toString("utf8")), smallPayload);

  const largeRes = await rawHttpRequest(`http://127.0.0.1:${port}/large`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(largeRes.status, 200);
  assert.equal(largeRes.headers["content-encoding"], "gzip");
  assert.ok(largeRes.headers.etag);
  assert.deepEqual(JSON.parse(gunzipSync(largeRes.body).toString("utf8")), largePayload);

  const notModified = await rawHttpRequest(`http://127.0.0.1:${port}/large`, {
    headers: { "Accept-Encoding": "gzip", "If-None-Match": largeRes.headers.etag },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  const rawBuf = Buffer.from(JSON.stringify(largePayload), "utf8");
  const compressed = await compressBufferAsync(rawBuf);
  assert.equal(compressed.compressed, true);
  assert.deepEqual(JSON.parse(gunzipSync(compressed.body).toString("utf8")), largePayload);
});

test("proxyLocalApp enforces concurrency bulkhead, bounded wait queue, SSE limit, and 413 body cap", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-proxy-bulkhead-"));
  const appsDir = resolve(root, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(async () => {
    resetLocalAppProxyGuards();
    await rm(root, { recursive: true, force: true });
  });

  const heldHandlers = [];
  const sseResRefs = [];
  const mockUpstream = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/hold") {
      heldHandlers.push(res);
      return;
    }
    if (reqUrl.pathname === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write("event: ping\ndata: {}\n\n");
      sseResRefs.push(res);
      req.once("close", () => {
        try { res.end(); } catch {}
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const res of [...heldHandlers, ...sseResRefs]) {
      try { res.end(); } catch {}
    }
    mockUpstream.closeAllConnections?.();
    await new Promise((r) => mockUpstream.close(r));
  });
  const upstreamPort = mockUpstream.address().port;

  await writeFile(
    resolve(appsDir, "bulkhead-demo.json"),
    JSON.stringify({
      id: "bulkhead-demo",
      name: "Bulkhead Demo",
      origin: `http://127.0.0.1:${upstreamPort}`,
    }),
    "utf8",
  );

  const proxyLimits = {
    maxConcurrentRequests: 2,
    maxQueuedRequests: 1,
    queueTimeoutMs: 2_000,
    maxConcurrentSse: 1,
    maxRequestBodyBytes: 1024,
  };
  const proxyServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await proxyLocalApp(req, res, u, appsDir, { proxyLimits });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(async () => {
    proxyServer.closeAllConnections?.();
    await new Promise((r) => proxyServer.close(r));
  });
  const baseUrl = `http://127.0.0.1:${proxyServer.address().port}/apps/bulkhead-demo`;

  // Fill concurrency (2) and queue (1).
  const hold1 = fetch(`${baseUrl}/hold`);
  const hold2 = fetch(`${baseUrl}/hold`);
  await waitForCondition(() => heldHandlers.length === 2);

  const queuedReq = fetch(`${baseUrl}/ok`);
  await waitForCondition(() => getLocalAppProxyStateSnapshot("bulkhead-demo").queuedRequests === 1);

  // 4th simultaneous request overflows queue -> immediate 429.
  const overflowRes = await fetch(`${baseUrl}/ok`);
  assert.equal(overflowRes.status, 429);
  assert.equal(overflowRes.headers.get("retry-after"), "1");
  const overflowBody = await overflowRes.json();
  assert.equal(overflowBody?.error?.code, "app_rate_limited");

  // Release 1st held request -> queued request drains cleanly with 200.
  heldHandlers.shift().end(JSON.stringify({ released: 1 }));
  assert.equal((await hold1).status, 200);
  const queuedRes = await queuedReq;
  assert.equal(queuedRes.status, 200);
  assert.deepEqual(await queuedRes.json(), { ok: true });

  heldHandlers.shift().end(JSON.stringify({ released: 2 }));
  assert.equal((await hold2).status, 200);

  // SSE concurrency limit = 1 -> 2nd SSE gets 429.
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sse1 = await fetch(`${baseUrl}/sse`, {
    headers: { Accept: "text/event-stream" },
    signal: sseAbort.signal,
  });
  assert.equal(sse1.status, 200);
  const sse2 = await fetch(`${baseUrl}/sse`, {
    headers: { Accept: "text/event-stream" },
  });
  assert.equal(sse2.status, 429);
  const sse2Body = await sse2.json();
  assert.equal(sse2Body?.error?.code, "app_sse_limited");
  sseAbort.abort();
  await waitForCondition(() => getLocalAppProxyStateSnapshot("bulkhead-demo").activeSse === 0);

  // Request body cap -> 413 without tripping circuit failures.
  const tooLargeRes = await fetch(`${baseUrl}/ok`, {
    method: "POST",
    body: "x".repeat(2048),
  });
  assert.equal(tooLargeRes.status, 413);
  assert.equal(getLocalAppProxyStateSnapshot("bulkhead-demo").consecutiveFailures, 0);
});

test("proxyLocalApp times out stalled upstream (504), opens short circuit breaker (503), and recovers", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-proxy-breaker-"));
  const appsDir = resolve(root, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(async () => {
    resetLocalAppProxyGuards();
    await rm(root, { recursive: true, force: true });
  });

  let stall = true;
  let upstreamHits = 0;
  const stalledResRefs = [];
  const mockUpstream = http.createServer((req, res) => {
    upstreamHits += 1;
    if (stall) {
      stalledResRefs.push(res);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ recovered: true }));
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const r of stalledResRefs) {
      try { r.end(); } catch {}
    }
    mockUpstream.closeAllConnections?.();
    await new Promise((r) => mockUpstream.close(r));
  });

  await writeFile(
    resolve(appsDir, "breaker-demo.json"),
    JSON.stringify({
      id: "breaker-demo",
      name: "Breaker Demo",
      origin: `http://127.0.0.1:${mockUpstream.address().port}`,
    }),
    "utf8",
  );

  const proxyLimits = {
    upstreamHeadersTimeoutMs: 120,
    circuitFailureThreshold: 2,
    circuitCooldownMs: 250,
  };
  const proxyServer = http.createServer((req, res) => {
    void proxyLocalApp(req, res, new URL(req.url || "/", "http://127.0.0.1"), appsDir, { proxyLimits });
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(async () => {
    proxyServer.closeAllConnections?.();
    await new Promise((r) => proxyServer.close(r));
  });
  const baseUrl = `http://127.0.0.1:${proxyServer.address().port}/apps/breaker-demo`;

  const r1 = await fetch(`${baseUrl}/ping`);
  assert.equal(r1.status, 504);
  const r2 = await fetch(`${baseUrl}/ping`);
  assert.equal(r2.status, 504);

  // Circuit is now open -> next request short-circuits with 503 without hitting upstream.
  stall = false;
  const hitsBeforeCircuitCheck = upstreamHits;
  const r3 = await fetch(`${baseUrl}/ping`);
  assert.equal(r3.status, 503);
  const r3Body = await r3.json();
  assert.equal(r3Body?.error?.code, "app_circuit_open");
  assert.equal(upstreamHits, hitsBeforeCircuitCheck);

  // Wait for cooldown and confirm recovery.
  await new Promise((r) => setTimeout(r, 280));
  const r4 = await fetch(`${baseUrl}/ping`);
  assert.equal(r4.status, 200);
  assert.deepEqual(await r4.json(), { recovered: true });
  assert.equal(getLocalAppProxyStateSnapshot("breaker-demo").consecutiveFailures, 0);
});

test("proxyLocalApp streams chunked compressible payloads (<1KB raw and >=1KB gzip)", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-proxy-stream-"));
  const appsDir = resolve(root, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(async () => {
    resetLocalAppProxyGuards();
    await rm(root, { recursive: true, force: true });
  });

  const smallChunked = { ok: true, kind: "small-chunked" };
  const bigChunked = {
    rows: Array.from({ length: 120 }, (_, i) => `chunked-streaming-row-${i}-data`),
  };

  const mockUpstream = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    if (u.pathname === "/small-chunked") {
      const text = JSON.stringify(smallChunked);
      res.write(text.slice(0, 12));
      res.end(text.slice(12));
      return;
    }
    const text = JSON.stringify(bigChunked);
    res.write(text.slice(0, 600));
    setTimeout(() => {
      res.write(text.slice(600, 1600));
      res.end(text.slice(1600));
    }, 10);
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => mockUpstream.close(r)));

  await writeFile(
    resolve(appsDir, "stream-demo.json"),
    JSON.stringify({
      id: "stream-demo",
      name: "Stream Demo",
      origin: `http://127.0.0.1:${mockUpstream.address().port}`,
    }),
    "utf8",
  );

  const proxyServer = http.createServer((req, res) => {
    void proxyLocalApp(req, res, new URL(req.url || "/", "http://127.0.0.1"), appsDir);
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => proxyServer.close(r)));
  const port = proxyServer.address().port;

  const smallRes = await rawHttpRequest(`http://127.0.0.1:${port}/apps/stream-demo/small-chunked`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(smallRes.body.toString("utf8")), smallChunked);

  const bigRes = await rawHttpRequest(`http://127.0.0.1:${port}/apps/stream-demo/big-chunked`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.headers["content-encoding"], "gzip");
  assert.deepEqual(JSON.parse(gunzipSync(bigRes.body).toString("utf8")), bigChunked);

  // Protocol-relative // or backslash paths must be rejected with 400 before proxying.
  const ssrfRes = await rawHttpRequest(`http://127.0.0.1:${port}/apps/stream-demo//127.0.0.1:43310/api/terminals`);
  assert.equal(ssrfRes.status, 400);
  const slashRes = await rawHttpRequest(`http://127.0.0.1:${port}/apps/stream-demo/%5Cevil`);
  assert.equal(slashRes.status, 400);
});
