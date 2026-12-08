import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { WebSocket } from "ws";
import { createRelayServer, extractRequestPublicIp } from "../relay/relay-server.mjs";
import { RemoteBridge, relayAuthPath } from "../src/remote-bridge.mjs";
import { createAgentControlServer } from "../src/server.mjs";

const MOCK_CODEX_BIN = fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url));
const MOCK_CLAUDE_BIN = fileURLToPath(new URL("./helpers/mock-claude-cli.mjs", import.meta.url));
const MOCK_AGY_BIN = fileURLToPath(new URL("./helpers/mock-agy-cli.mjs", import.meta.url));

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

test("Relay + RemoteBridge end-to-end pairing, cookie auth, SSE tunneling, offline fallback, and revoke", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-e2e-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const relay = createRelayServer({
    port: 0,
    relayKey: "super-secret-relay-key",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  let serverClosed = false;
  t.after(async () => {
    if (!serverClosed) await srv.close();
  });

  // Invalid relay key rejected.
  const badInvite = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "wrong" },
    body: JSON.stringify({ label: "MacBook" }),
  });
  assert.equal(badInvite.status, 403);

  // Valid invite issued.
  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "super-secret-relay-key" },
    body: JSON.stringify({ label: "测试 Mac" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  // Host pairs via /api/remote/pair.
  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "测试 Mac" }),
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();
  assert.ok(pairData.paired);
  assert.match(pairData.qrDataUrl, /^data:image\/png;base64,/);

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  // Single-use invite fails if reused.
  const reuseRes = await fetch(`${relay.url}/relay/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteCode, instanceId: "hacker", label: "Evil" }),
  });
  assert.equal(reuseRes.status, 403);

  const instanceId = srv.identity.instanceId;

  // Unauthenticated access rejected with 401.
  const unauthed = await fetch(`${relay.url}/i/${instanceId}/api/providers`);
  assert.equal(unauthed.status, 401);

  // Browser follows pairing URL once (manual redirect) to capture HttpOnly SameSite=Lax cookie.
  const connectRes = await fetch(pairData.pairUrl, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  const setCookie = connectRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, new RegExp(`Path=/i/${instanceId}/`));
  const cookieHeader = setCookie.split(";")[0];

  // Opening relay root refreshes owner cookie with SameSite=Lax and 30d Max-Age.
  const rootRes = await fetch(`${relay.url}/i/${instanceId}/`, {
    headers: { Cookie: cookieHeader, Accept: "text/html" },
  });
  assert.equal(rootRes.status, 200);
  const refreshedCookie = rootRes.headers.get("set-cookie") || "";
  assert.match(refreshedCookie, /HttpOnly/i);
  assert.match(refreshedCookie, /SameSite=Lax/i);
  assert.match(refreshedCookie, /Max-Age=2592000/i);
  assert.match(refreshedCookie, new RegExp(`Path=/i/${instanceId}/`));

  // Tunneled API & HTML through Relay.
  const proxiedProviders = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(proxiedProviders.status, 200);
  const proxiedJson = await proxiedProviders.json();
  assert.ok(proxiedJson.providers.length >= 6);
  for (const coreId of ["codex", "claude", "antigravity", "grok", "qoder", "zcode"]) {
    assert.ok(proxiedJson.providers.some((p) => p.id === coreId), `missing core provider ${coreId}`);
  }

  // Tunneled SSE stream works.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${relay.url}/i/${instanceId}/api/events`, {
    headers: { Cookie: cookieHeader, Accept: "text/event-stream" },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  assert.match(new TextDecoder().decode(firstChunk.value), /event: ready/);
  sseAbort.abort();

  // Close local host -> verify offline handling (503 JSON, 503 HTML refresh, offline SSE).
  await srv.close();
  serverClosed = true;
  await waitFor(async () => {
    const h = await (await fetch(`${relay.url}/health`)).json();
    return h.onlineHosts === 0;
  });

  const offlineApi = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(offlineApi.status, 503);
  const offlineJson = await offlineApi.json();
  assert.equal(offlineJson.error.code, "host_offline");

  const offlinePage = await fetch(`${relay.url}/i/${instanceId}/`, {
    headers: { Cookie: cookieHeader, Accept: "text/html" },
  });
  assert.equal(offlinePage.status, 503);
  assert.match(await offlinePage.text(), /http-equiv="refresh"/);

  const offlineSse = await fetch(`${relay.url}/i/${instanceId}/api/events`, {
    headers: { Cookie: cookieHeader, Accept: "text/event-stream" },
  });
  assert.equal(offlineSse.status, 200);
  assert.match(await offlineSse.text(), /event: host_offline/);
});

test("Relay + RemoteBridge streams multi-MB image payloads without heartbeat drop or SSE base64 leaks", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-img-e2e-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const relay = createRelayServer({
    port: 0,
    relayKey: "img-secret-key",
    dataPath: resolve(root, "relay-state.json"),
    heartbeatIntervalMs: 120,
    requestTimeoutMs: 15_000,
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    remoteBridgeOptions: {
      heartbeatIntervalMs: 60,
      heartbeatTimeoutMs: 600,
      responseChunkBytes: 32 * 1024,
    },
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "img-secret-key" },
    body: JSON.stringify({ label: "压测 Mac" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "压测 Mac" }),
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  const instanceId = srv.identity.instanceId;
  const connectRes = await fetch(pairData.pairUrl, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  const cookieHeader = (connectRes.headers.get("set-cookie") || "").split(";")[0];

  // Open SSE stream over Relay to verify no multi-MB base64 payloads leak through events.
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseChunks = [];
  const sseRes = await fetch(`${relay.url}/i/${instanceId}/api/events`, {
    headers: { Cookie: cookieHeader, Accept: "text/event-stream" },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const drainSse = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Expected when aborting SSE stream at end of test.
    }
  })();

  // Construct ~1.2MB base64 JPEG payload (>64KB threshold -> triggers stream-v1 request chunking).
  const largeBase64 = Buffer.alloc(900 * 1024, 0x55).toString("base64");
  const largeDataUrl = `data:image/jpeg;base64,${largeBase64}`;

  // 1. Enqueue an image turn over Relay -> queue entry summary must strip raw dataUrl.
  const queueRes = await fetch(`${relay.url}/i/${instanceId}/api/thread/queue`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "claude:default:fake-queue-thread",
      text: "排队带图消息",
      images: [{ name: "photo.jpg", dataUrl: largeDataUrl }],
    }),
  });
  assert.equal(queueRes.status, 200);
  const queueJson = await queueRes.json();
  assert.equal(queueJson.entry.imageCount, 1);
  assert.equal(queueJson.entry.images[0].omitted, true);
  assert.equal(queueJson.entry.images[0].dataUrl, undefined);

  await fetch(`${relay.url}/i/${instanceId}/api/thread/queue/cancel`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: "claude:default:fake-queue-thread",
      id: queueJson.entry.id,
    }),
  });

  // 2. Send a >1.2MB image turn to mock Claude over Relay -> tests chunked upload + mock JSONL write.
  const createRes = await fetch(`${relay.url}/i/${instanceId}/api/thread/new`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "claude",
      profileId: "default",
      text: "图片压测请求",
      images: [{ name: "huge.jpg", dataUrl: largeDataUrl }],
    }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  const threadId = created?.thread?.id;
  assert.ok(threadId);

  // Wait for mock Claude to complete and write the >1.2MB user turn into JSONL, then read it twice over 32KB chunked response.
  const completedThread = await waitFor(async () => {
    const res = await fetch(`${relay.url}/i/${instanceId}/api/thread?id=${encodeURIComponent(threadId)}&limit=12`, {
      headers: { Cookie: cookieHeader },
    });
    if (!res.ok) return null;
    const json = await res.json();
    const turns = json?.thread?.turns || [];
    const last = turns[turns.length - 1];
    return turns.length >= 1 && !json.thread.live && last?.items?.some((it) => it.type === "agentMessage")
      ? json
      : null;
  });
  assert.ok(completedThread.thread.turns[0].items[0].content.some((b) => b.type === "image" && b.url === largeDataUrl));

  // Verify multiple Relay heartbeat intervals (~360ms) pass with zero disconnects.
  await new Promise((r) => setTimeout(r, 380));
  const relayHealth = await (await fetch(`${relay.url}/health`)).json();
  const remoteStatus = await (await fetch(`${srv.url}/api/remote`)).json();
  assert.equal(relayHealth.onlineHosts, 1);
  assert.equal(remoteStatus.connected, true);

  sseAbort.abort();
  await drainSse;
  const fullSseText = sseChunks.join("");
  assert.ok(fullSseText.length < 128 * 1024, `SSE payload unexpectedly large (${fullSseText.length} chars)`);
  assert.doesNotMatch(fullSseText, /VUVVVUVVVUVV/); // base64 for 0x55... must not leak over SSE
});

function rawHttpGet(urlString, headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(urlString, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolvePromise({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", rejectPromise);
    });
    req.on("error", rejectPromise);
  });
}

test("Relay + RemoteBridge + LocalApps gzip compression, zero double-compression, ETag 304, and uncompressed SSE", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-gzip-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const mockBootstrapPayload = JSON.stringify({
    ok: true,
    items: Array.from({ length: 80 }, (_, idx) => ({
      id: `ep-${idx + 1}`,
      title: `分集测试标题_${idx + 1}_用于验证大于4KB的Gzip压缩收益`,
      summary: "一段重复度较高的剧情摘要字段，用于测试文本压缩率与无双重压缩链路。",
    })),
  });
  assert.ok(Buffer.byteLength(mockBootstrapPayload) > 4096);

  const sampleVideo = Buffer.alloc(128);
  for (let i = 0; i < sampleVideo.length; i += 1) sampleVideo[i] = i & 0xff;
  let lastProxiedHeader = "";

  const mockUpstream = http.createServer((req, res) => {
    lastProxiedHeader = String(req.headers["x-ac-proxied-app"] || "");
    if (String(req.url || "").startsWith("/media/sample.mp4")) {
      const rangeHeader = String(req.headers.range || "");
      const m = rangeHeader.match(/^bytes=(\d+)-(\d+)?$/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] !== undefined ? Math.min(Number(m[2]), sampleVideo.length - 1) : sampleVideo.length - 1;
        const slice = sampleVideo.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${sampleVideo.length}`,
          "Content-Length": String(slice.length),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Length": String(sampleVideo.length),
      });
      res.end(sampleVideo);
      return;
    }
    const accept = String(req.headers["accept-encoding"] || "").toLowerCase();
    // If local-apps fails to override Accept-Encoding: identity, intentionally gzip here so double-compression would fail JSON.parse after single gunzipSync.
    if (accept.includes("gzip")) {
      const gz = gzipSync(Buffer.from(mockBootstrapPayload, "utf8"));
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": String(gz.length),
      });
      res.end(gz);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(mockBootstrapPayload)),
    });
    res.end(mockBootstrapPayload);
  });
  await new Promise((resolveListen) => mockUpstream.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => mockUpstream.close(resolveClose)));
  const mockAddr = mockUpstream.address();
  const mockPort = typeof mockAddr === "object" && mockAddr ? mockAddr.port : 0;

  await writeFile(
    resolve(appsDir, "manju-mock.json"),
    JSON.stringify({
      id: "manju-mock",
      name: "Manju Mock",
      origin: `http://127.0.0.1:${mockPort}`,
    }),
    "utf8",
  );

  const relay = createRelayServer({
    port: 0,
    relayKey: "gzip-secret-key",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "gzip-secret-key" },
    body: JSON.stringify({ label: "压缩测试 Mac" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "压缩测试 Mac" }),
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  const instanceId = srv.identity.instanceId;
  const connectRes = await fetch(pairData.pairUrl, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  const cookieHeader = (connectRes.headers.get("set-cookie") || "").split(";")[0];

  // 1) Static asset over Relay: gzipped, preserves Cache-Control: no-store & ETag
  const appJsRes = await rawHttpGet(`${relay.url}/i/${instanceId}/app.js`, {
    Cookie: cookieHeader,
    "Accept-Encoding": "gzip",
  });
  assert.equal(appJsRes.status, 200);
  assert.equal(appJsRes.headers["content-encoding"], "gzip");
  assert.equal(appJsRes.headers["cache-control"], "no-store");
  assert.ok(appJsRes.headers["etag"]);
  const appJsRaw = gunzipSync(appJsRes.body);
  assert.ok(appJsRes.body.length < appJsRaw.length);
  assert.ok(appJsRaw.toString("utf8").includes("function"));

  // 2) Conditional ETag -> 304 Not Modified (0 bytes)
  const appJs304 = await rawHttpGet(`${relay.url}/i/${instanceId}/app.js`, {
    Cookie: cookieHeader,
    "Accept-Encoding": "gzip",
    "If-None-Match": appJsRes.headers["etag"],
  });
  assert.equal(appJs304.status, 304);
  assert.equal(appJs304.body.length, 0);

  // 3) LocalApp proxy over Relay & direct: single gzip, zero double-compression, relative 302 redirect & 206 streaming
  const noSlashRedirectRes = await rawHttpGet(`${relay.url}/i/${instanceId}/apps/manju-mock?tab=episodes`, {
    Cookie: cookieHeader,
  });
  assert.equal(noSlashRedirectRes.status, 302);
  assert.equal(noSlashRedirectRes.headers.location, "./manju-mock/?tab=episodes");

  const relayAppRes = await rawHttpGet(`${relay.url}/i/${instanceId}/apps/manju-mock/api/bootstrap`, {
    Cookie: cookieHeader,
    "Accept-Encoding": "gzip",
  });
  assert.equal(relayAppRes.status, 200);
  assert.equal(lastProxiedHeader, "manju-mock");
  assert.equal(relayAppRes.headers["content-encoding"], "gzip");
  const relayAppRaw = gunzipSync(relayAppRes.body);
  assert.ok(relayAppRes.body.length < relayAppRaw.length);
  assert.deepEqual(JSON.parse(relayAppRaw.toString("utf8")), JSON.parse(mockBootstrapPayload));

  const rangeRes = await rawHttpGet(`${relay.url}/i/${instanceId}/apps/manju-mock/media/sample.mp4`, {
    Cookie: cookieHeader,
    Range: "bytes=0-63",
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers["content-range"], "bytes 0-63/128");
  assert.equal(rangeRes.body.length, 64);
  assert.deepEqual(rangeRes.body, sampleVideo.subarray(0, 64));

  const directAppRes = await rawHttpGet(`${srv.url}/apps/manju-mock/api/bootstrap`, {
    "Accept-Encoding": "gzip",
  });
  assert.equal(directAppRes.status, 200);
  assert.equal(directAppRes.headers["content-encoding"], "gzip");
  const directAppRaw = gunzipSync(directAppRes.body);
  assert.deepEqual(JSON.parse(directAppRaw.toString("utf8")), JSON.parse(mockBootstrapPayload));

  // 4) SSE over Relay skips gzip even with Accept-Encoding: gzip
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${relay.url}/i/${instanceId}/api/events`, {
    headers: {
      Cookie: cookieHeader,
      Accept: "text/event-stream",
      "Accept-Encoding": "gzip",
    },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get("content-encoding"), null);
  const sseReader = sseRes.body.getReader();
  const firstSse = await sseReader.read();
  assert.match(new TextDecoder().decode(firstSse.value), /event: ready/);
  sseAbort.abort();
});

test("Relay single-app share links isolate scope, support readOnly mode, and revoke independently", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-share-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let lastDemoHeaders = {};
  const mockDemoBoard = http.createServer((req, res) => {
    lastDemoHeaders = req.headers;
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>Demo Board</body></html>");
      return;
    }
    if (reqUrl.pathname === "/api/data" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, board: "demo" }));
      return;
    }
    if (reqUrl.pathname === "/api/refresh" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, refreshed: true }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: { message: "Not Found" } }));
  });
  await new Promise((resolveListen) => mockDemoBoard.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => mockDemoBoard.close(resolveClose)));
  const demoPort = mockDemoBoard.address().port;

  const mockOtherApp = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>Other App</body></html>");
  });
  await new Promise((resolveListen) => mockOtherApp.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => mockOtherApp.close(resolveClose)));
  const otherPort = mockOtherApp.address().port;

  await writeFile(
    resolve(appsDir, "demo-board.json"),
    JSON.stringify({ id: "demo-board", name: "Demo Board", origin: `http://127.0.0.1:${demoPort}` }),
    "utf8",
  );
  await writeFile(
    resolve(appsDir, "other-app.json"),
    JSON.stringify({ id: "other-app", name: "Other App", origin: `http://127.0.0.1:${otherPort}` }),
    "utf8",
  );

  const relay = createRelayServer({
    port: 0,
    relayKey: "share-secret-key",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "share-secret-key" },
    body: JSON.stringify({ label: "Share Test Mac" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "Share Test Mac" }),
  });
  assert.equal(pairRes.status, 200);
  const pairData = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  const instanceId = srv.identity.instanceId;
  const ownerConnectRes = await fetch(pairData.pairUrl, { redirect: "manual" });
  assert.equal(ownerConnectRes.status, 302);
  const ownerCookie = (ownerConnectRes.headers.get("set-cookie") || "").split(";")[0];

  // Create share locally for demo-board.
  const createShareRes = await fetch(`${srv.url}/api/remote/app-shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-board", label: "Guest" }),
  });
  assert.equal(createShareRes.status, 201);
  const createShareJson = await createShareRes.json();
  const share = createShareJson.share;
  assert.ok(share?.shareId);
  assert.match(share.shareUrl, new RegExp(`^${relay.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/share/${instanceId}/[^/]+$`));

  // Remote management via relay must be forbidden for POST and redacted for GET.
  const remoteCreateRes = await fetch(`${relay.url}/i/${instanceId}/api/remote/app-shares`, {
    method: "POST",
    headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-board" }),
  });
  assert.equal(remoteCreateRes.status, 403);

  const localListRes = await fetch(`${srv.url}/api/remote/app-shares`);
  assert.equal(localListRes.status, 200);
  const localListJson = await localListRes.json();
  assert.equal(localListJson.canManage, true);
  assert.equal(localListJson.shares.length, 1);
  assert.equal(localListJson.shares[0].shareUrl, share.shareUrl);

  const remoteListRes = await fetch(`${relay.url}/i/${instanceId}/api/remote/app-shares`, {
    headers: { Cookie: ownerCookie },
  });
  assert.equal(remoteListRes.status, 200);
  const remoteListJson = await remoteListRes.json();
  assert.equal(remoteListJson.canManage, false);
  assert.deepEqual(remoteListJson.shares, []);

  // Redeem share link with query preserved.
  const redeemRes = await fetch(`${share.shareUrl}?tab=summary`, { redirect: "manual" });
  assert.equal(redeemRes.status, 302);
  assert.equal(redeemRes.headers.get("location"), `/i/${instanceId}/apps/demo-board/?tab=summary`);
  const shareSetCookie = redeemRes.headers.get("set-cookie") || "";
  assert.match(shareSetCookie, /^ac_app_session_/);
  assert.match(shareSetCookie, /HttpOnly/i);
  assert.match(shareSetCookie, /SameSite=Lax/i);
  assert.match(shareSetCookie, new RegExp(`Path=/i/${instanceId}/apps/demo-board/`));
  const shareCookie = shareSetCookie.split(";")[0];

  // Allowed app endpoints work with shareCookie only, and internal headers are stripped before reaching upstream app.
  const appHtmlRes = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(appHtmlRes.status, 200);
  assert.match(await appHtmlRes.text(), /Demo Board/);

  const appDataRes = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/api/data`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(appDataRes.status, 200);
  assert.deepEqual(await appDataRes.json(), { ok: true, board: "demo" });
  assert.equal(lastDemoHeaders["x-ac-share-app"], undefined);
  assert.equal(lastDemoHeaders["x-ac-bridge-token"], undefined);

  const appRefreshRes = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/api/refresh`, {
    method: "POST",
    headers: { Cookie: shareCookie },
  });
  assert.equal(appRefreshRes.status, 200);
  assert.deepEqual(await appRefreshRes.json(), { ok: true, refreshed: true });

  // Isolated scope: main console, APIs, other apps, and path traversal attempts are all blocked.
  const mainPageRes = await fetch(`${relay.url}/i/${instanceId}/`, {
    headers: { Cookie: shareCookie, Accept: "text/html" },
  });
  assert.equal(mainPageRes.status, 401);

  const providersBlocked = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(providersBlocked.status, 401);

  const otherAppBlocked = await fetch(`${relay.url}/i/${instanceId}/apps/other-app/`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(otherAppBlocked.status, 401);

  const dotdotTraversal = await rawHttpGet(`${relay.url}/i/${instanceId}/apps/demo-board/../../api/providers`, {
    Cookie: shareCookie,
  });
  assert.equal(dotdotTraversal.status, 401);

  const encodedTraversal = await rawHttpGet(`${relay.url}/i/${instanceId}/apps/demo-board/%2e%2e/%2e%2e/api/providers`, {
    Cookie: shareCookie,
  });
  assert.equal(encodedTraversal.status, 401);

  // Read-only share allows GET and blocks POST.
  const roRes = await fetch(`${srv.url}/api/remote/app-shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-board", label: "ReadOnly Guest", readOnly: true }),
  });
  assert.equal(roRes.status, 201);
  const roShare = (await roRes.json()).share;
  const roRedeem = await fetch(roShare.shareUrl, { redirect: "manual" });
  assert.equal(roRedeem.status, 302);
  const roCookie = (roRedeem.headers.get("set-cookie") || "").split(";")[0];

  const roGet = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/api/data`, {
    headers: { Cookie: roCookie },
  });
  assert.equal(roGet.status, 200);

  const roPost = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/api/refresh`, {
    method: "POST",
    headers: { Cookie: roCookie },
  });
  assert.equal(roPost.status, 403);
  const roPostJson = await roPost.json();
  assert.equal(roPostJson.error.code, "read_only_share");

  // Revoke first share independently: old cookie & shareUrl stop working, owner cookie stays valid.
  const revokeRes = await fetch(`${srv.url}/api/remote/app-shares/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shareId: share.shareId }),
  });
  assert.equal(revokeRes.status, 200);

  const revokedCookieRes = await fetch(`${relay.url}/i/${instanceId}/apps/demo-board/api/data`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(revokedCookieRes.status, 401);

  const revokedRedeemRes = await fetch(share.shareUrl, { redirect: "manual" });
  assert.equal(revokedRedeemRes.status, 403);

  const ownerStillWorks = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: ownerCookie },
  });
  assert.equal(ownerStillWorks.status, 200);
});

test("LocalApps SSE flushes headers immediately with empty initial body and aborts upstream on client disconnect", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-sse-flush-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let upstreamClosedCount = 0;
  const mockSseApp = http.createServer((req, res) => {
    if (String(req.url || "").startsWith("/events")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.flushHeaders?.();
      const markClosed = () => {
        upstreamClosedCount += 1;
      };
      req.once("close", markClosed);
      res.once("close", markClosed);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolveListen) => mockSseApp.listen(0, "127.0.0.1", resolveListen));
  t.after(() => {
    mockSseApp.closeAllConnections?.();
    return new Promise((resolveClose) => mockSseApp.close(resolveClose));
  });
  const ssePort = mockSseApp.address().port;

  await writeFile(
    resolve(appsDir, "sse-mock.json"),
    JSON.stringify({
      id: "sse-mock",
      name: "SSE Mock",
      origin: `http://127.0.0.1:${ssePort}`,
    }),
    "utf8",
  );

  const relay = createRelayServer({
    port: 0,
    relayKey: "sse-flush-secret",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "sse-flush-secret" },
    body: JSON.stringify({ label: "SSE Flush Host" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "SSE Flush Host" }),
  });
  assert.equal(pairRes.status, 200);
  const { pairUrl } = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  const connectRes = await fetch(pairUrl, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  const cookieHeader = (connectRes.headers.get("set-cookie") || "").split(";")[0];
  const instanceId = srv.identity.instanceId;

  // 1) Direct proxy flushes SSE response head immediately without waiting for first body byte.
  const directAbort = new AbortController();
  const directTimer = setTimeout(() => directAbort.abort(), 1500);
  t.after(() => {
    clearTimeout(directTimer);
    directAbort.abort();
  });
  const directRes = await fetch(`${srv.url}/apps/sse-mock/events`, {
    headers: { Accept: "text/event-stream" },
    signal: directAbort.signal,
  });
  clearTimeout(directTimer);
  assert.equal(directRes.status, 200);
  assert.match(String(directRes.headers.get("content-type") || ""), /^text\/event-stream/i);
  assert.equal(directRes.headers.get("x-accel-buffering"), "no");
  directAbort.abort();
  await waitFor(() => upstreamClosedCount >= 1);

  // 2) Relay-tunneled proxy also flushes SSE response head immediately and aborts upstream on close.
  const prevClosed = upstreamClosedCount;
  const relayAbort = new AbortController();
  const relayTimer = setTimeout(() => relayAbort.abort(), 1500);
  t.after(() => {
    clearTimeout(relayTimer);
    relayAbort.abort();
  });
  const relaySseRes = await fetch(`${relay.url}/i/${instanceId}/apps/sse-mock/events`, {
    headers: { Cookie: cookieHeader, Accept: "text/event-stream" },
    signal: relayAbort.signal,
  });
  clearTimeout(relayTimer);
  assert.equal(relaySseRes.status, 200);
  assert.match(String(relaySseRes.headers.get("content-type") || ""), /^text\/event-stream/i);
  assert.equal(relaySseRes.headers.get("x-accel-buffering"), "no");
  relayAbort.abort();
  await waitFor(() => upstreamClosedCount > prevClosed);
});

test("Relay cancels in-flight requests immediately when host WebSocket is replaced", async (t) => {
  const { readFile: readFsFile } = await import("node:fs/promises");
  const { WebSocket } = await import("ws");
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-replace-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let slowReceived = false;
  let slowResRef = null;
  const mockSlowApp = http.createServer((req, res) => {
    if (String(req.url || "").startsWith("/slow")) {
      slowReceived = true;
      slowResRef = res;
      req.once("close", () => {
        slowResRef = null;
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolveListen) => mockSlowApp.listen(0, "127.0.0.1", resolveListen));
  t.after(() => {
    try { slowResRef?.end(); } catch {}
    mockSlowApp.closeAllConnections?.();
    return new Promise((resolveClose) => mockSlowApp.close(resolveClose));
  });
  const slowPort = mockSlowApp.address().port;

  await writeFile(
    resolve(appsDir, "slow-mock.json"),
    JSON.stringify({
      id: "slow-mock",
      name: "Slow Mock",
      origin: `http://127.0.0.1:${slowPort}`,
    }),
    "utf8",
  );

  const relay = createRelayServer({
    port: 0,
    relayKey: "replace-secret-key",
    dataPath: resolve(root, "relay-state.json"),
    requestTimeoutMs: 15_000,
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "replace-secret-key" },
    body: JSON.stringify({ label: "Replace Host" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "Replace Host" }),
  });
  assert.equal(pairRes.status, 200);
  const { pairUrl } = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  const connectRes = await fetch(pairUrl, { redirect: "manual" });
  assert.equal(connectRes.status, 302);
  const cookieHeader = (connectRes.headers.get("set-cookie") || "").split(";")[0];
  const instanceId = srv.identity.instanceId;
  const auth = JSON.parse(await readFsFile(resolve(dataDir, "relay-auth.json"), "utf8"));

  const startedAt = Date.now();
  const slowPromise = fetch(`${relay.url}/i/${instanceId}/apps/slow-mock/slow`, {
    headers: { Cookie: cookieHeader },
  });
  await waitFor(() => slowReceived);

  // Replace the live socket from a new host connection before the old one drains.
  const replacementUrl = relay.url.replace(/^http/, "ws") + "/relay/host";
  const replacementWs = new WebSocket(replacementUrl, {
    headers: {
      "x-instance-id": auth.instanceId,
      "x-host-secret": auth.hostSecret,
      "x-relay-caps": "stream-v1",
    },
  });
  t.after(() => {
    try { replacementWs.close(); } catch {}
  });
  replacementWs.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "http_request") {
      const payload = Buffer.from(JSON.stringify({ ok: true, via: "replacement" }), "utf8");
      replacementWs.send(JSON.stringify({
        type: "http_response_head",
        requestId: msg.requestId,
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "content-length": String(payload.length) },
      }));
      replacementWs.send(JSON.stringify({
        type: "http_response_chunk",
        requestId: msg.requestId,
        chunkBase64: payload.toString("base64"),
      }));
      replacementWs.send(JSON.stringify({
        type: "http_response_end",
        requestId: msg.requestId,
      }));
    }
  });
  await new Promise((resolveOpen, rejectOpen) => {
    replacementWs.once("open", resolveOpen);
    replacementWs.once("error", rejectOpen);
  });

  const slowRes = await slowPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(slowRes.status, 502);
  const slowBody = await slowRes.json();
  assert.equal(slowBody.error?.code, "host_disconnected");
  assert.ok(elapsedMs < 4000, `expected immediate 502 on WS replacement, took ${elapsedMs}ms`);

  const freshRes = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(freshRes.status, 200);
  assert.deepEqual(await freshRes.json(), { ok: true, via: "replacement" });
});

test("Relay and RemoteBridge enforce /apps/* concurrency quota (429) while keeping main /api/* responsive", async (t) => {
  const heldResponses = [];
  const mockSlowApp = http.createServer((req, res) => {
    if (String(req.url || "").startsWith("/slow")) {
      heldResponses.push(res);
      req.once("close", () => {
        const idx = heldResponses.indexOf(res);
        if (idx >= 0) heldResponses.splice(idx, 1);
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockSlowApp.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const res of heldResponses.splice(0)) {
      try { res.end(); } catch {}
    }
    mockSlowApp.closeAllConnections?.();
    await new Promise((r) => mockSlowApp.close(r));
  });
  const slowPort = mockSlowApp.address().port;

  async function runScenario({ label, relayMaxAppConcurrent, hostMaxAppConcurrent }) {
    const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-quota-"));
    const dataDir = resolve(root, "data");
    const appsDir = resolve(dataDir, "apps");
    await mkdir(appsDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      resolve(appsDir, "slow-demo.json"),
      JSON.stringify({
        id: "slow-demo",
        name: "Slow Demo",
        origin: `http://127.0.0.1:${slowPort}`,
      }),
      "utf8",
    );

    const relay = createRelayServer({
      port: 0,
      relayKey: "quota-secret-key",
      dataPath: resolve(root, "relay-state.json"),
      requestTimeoutMs: 15_000,
      maxAppConcurrentPerHost: relayMaxAppConcurrent,
    });
    await relay.start();
    t.after(() => relay.close());

    const srv = await createAgentControlServer({
      port: 0,
      host: "127.0.0.1",
      disableRelay: false,
      dataDir,
      remoteBridgeOptions: {
        maxRemoteAppConcurrent: hostMaxAppConcurrent,
      },
      env: {
        ...process.env,
        CODEX_BIN: MOCK_CODEX_BIN,
        CLAUDE_BIN: MOCK_CLAUDE_BIN,
        AGY_BIN: MOCK_AGY_BIN,
        AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
        AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
        AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
        AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
      },
    });
    await srv.start();
    t.after(() => srv.close());

    const inviteRes = await fetch(`${relay.url}/admin/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Relay-Key": "quota-secret-key" },
      body: JSON.stringify({ label }),
    });
    assert.equal(inviteRes.status, 201);
    const { inviteCode } = await inviteRes.json();

    const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relayUrl: relay.url, inviteCode, label }),
    });
    assert.equal(pairRes.status, 200);
    const { pairUrl } = await pairRes.json();

    await waitFor(async () => {
      const status = await (await fetch(`${srv.url}/api/remote`)).json();
      return status.connected ? status : null;
    });

    const connectRes = await fetch(pairUrl, { redirect: "manual" });
    assert.equal(connectRes.status, 302);
    const cookieHeader = (connectRes.headers.get("set-cookie") || "").split(";")[0];
    const instanceId = srv.identity.instanceId;

    const baseAppUrl = `${relay.url}/i/${instanceId}/apps/slow-demo/slow`;
    const p1 = fetch(`${baseAppUrl}?n=1`, { headers: { Cookie: cookieHeader } });
    const p2 = fetch(`${baseAppUrl}?n=2`, { headers: { Cookie: cookieHeader } });
    await waitFor(() => heldResponses.length >= 2);

    // 3rd concurrent plugin request hits 429 immediately.
    const rejected = await fetch(`${baseAppUrl}?n=3`, { headers: { Cookie: cookieHeader } });
    assert.equal(rejected.status, 429);

    // Main console API stays fast and unaffected while plugin slots are saturated.
    const mainApiRes = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(mainApiRes.status, 200);

    for (const r of heldResponses.splice(0)) {
      r.writeHead(200, { "Content-Type": "application/json" });
      r.end(JSON.stringify({ released: true }));
    }
    assert.equal((await p1).status, 200);
    assert.equal((await p2).status, 200);
  }

  await runScenario({ label: "Relay Quota Host", relayMaxAppConcurrent: 2, hostMaxAppConcurrent: 8 });
  await runScenario({ label: "Bridge Quota Host", relayMaxAppConcurrent: 10, hostMaxAppConcurrent: 2 });
});

test("relay issues stateless v2 HMAC cookies with zero sessionHashes bloat, legacy upgrade, and instant revoke", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-sessions-"));
  const dataDir = resolve(root, "data");
  const appsDir = resolve(dataDir, "apps");
  await mkdir(appsDir, { recursive: true });
  await writeFile(
    resolve(appsDir, "demo-share.json"),
    JSON.stringify({ id: "demo-share", name: "Demo Share", origin: "http://127.0.0.1:9" }),
    "utf8",
  );
  t.after(() => rm(root, { recursive: true, force: true }));

  const relayStatePath = resolve(root, "relay-state.json");
  let relay = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    relayKey: "session-cap-key",
    dataPath: relayStatePath,
  });
  await relay.start();
  let relayClosed = false;
  t.after(async () => {
    if (!relayClosed) await relay.close();
  });

  const srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: false,
    dataDir,
    env: {
      ...process.env,
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 默认", home: resolve(root, "codex") }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 默认", home: resolve(root, "claude") }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity CLI", home: resolve(root, "agy"), profileType: "cli" }]),
    },
  });
  await srv.start();
  t.after(() => srv.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "session-cap-key" },
    body: JSON.stringify({ label: "Stateless Session Host" }),
  });
  assert.equal(inviteRes.status, 201);
  const { inviteCode } = await inviteRes.json();

  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "Stateless Session Host" }),
  });
  assert.equal(pairRes.status, 200);
  const { pairUrl } = await pairRes.json();

  await waitFor(async () => {
    const status = await (await fetch(`${srv.url}/api/remote`)).json();
    return status.connected ? status : null;
  });

  // 1. 25 sequential /connect/ pairings issue v2 HMAC cookies without growing sessionHashes in state.json
  const cookies = [];
  for (let i = 0; i < 25; i += 1) {
    const res = await fetch(pairUrl, { redirect: "manual" });
    assert.equal(res.status, 302);
    const cookiePair = (res.headers.get("set-cookie") || "").split(";")[0];
    assert.match(decodeURIComponent(cookiePair.split("=")[1] || ""), /^v2\.\d+\./);
    cookies.push(cookiePair);
  }

  const instanceId = srv.identity.instanceId;
  const persistedAfterConnect = JSON.parse(await readFile(relayStatePath, "utf8"));
  assert.equal(persistedAfterConnect.hosts[instanceId].sessionHashes.length, 0);

  for (const idx of [0, cookies.length - 1]) {
    const okRes = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
      headers: { Cookie: cookies[idx] },
    });
    assert.equal(okRes.status, 200);
  }

  // 2. Tampered signature and expired v2 tokens are rejected with 401
  const cookieName = cookies[0].split("=")[0];
  const tampered = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: `${cookieName}=v2.9999999999.tampered_sig` },
  });
  assert.equal(tampered.status, 401);
  const expired = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: `${cookieName}=v2.1.anything` },
  });
  assert.equal(expired.status, 401);

  // 3. Share link issues v2 share cookie without growing share.sessionHashes and revokes immediately
  const shareCreate = await fetch(`${srv.url}/api/remote/app-shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: "demo-share", label: "Stateless Share", readOnly: true }),
  });
  assert.equal(shareCreate.status, 201);
  const shareMeta = (await shareCreate.json()).share;
  const shareConnect = await fetch(shareMeta.shareUrl, { redirect: "manual" });
  assert.equal(shareConnect.status, 302);
  const shareCookie = (shareConnect.headers.get("set-cookie") || "").split(";")[0];
  assert.match(decodeURIComponent(shareCookie.split("=")[1] || ""), /^v2\.[^.]+\.\d+\./);
  const persistedAfterShare = JSON.parse(await readFile(relayStatePath, "utf8"));
  assert.equal(persistedAfterShare.hosts[instanceId].appShares[shareMeta.shareId].sessionHashes.length, 0);

  const shareRevoke = await fetch(`${srv.url}/api/remote/app-shares/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shareId: shareMeta.shareId }),
  });
  assert.equal(shareRevoke.status, 200);
  const afterShareRevoke = await fetch(`${relay.url}/i/${instanceId}/apps/demo-share/`, {
    headers: { Cookie: shareCookie },
  });
  assert.equal(afterShareRevoke.status, 401);

  // 4. Legacy random sessionHash in state.json still works after relay restart and seamlessly upgrades to v2 on GET /i/:id/
  const legacyToken = "legacy-random-token-value";
  const legacyHash = createHash("sha256").update(legacyToken).digest("hex");
  const relayPort = relay.port;
  await relay.close();
  relayClosed = true;

  const injected = JSON.parse(await readFile(relayStatePath, "utf8"));
  injected.hosts[instanceId].sessionHashes = [legacyHash];
  await writeFile(relayStatePath, JSON.stringify(injected, null, 2));

  relay = createRelayServer({
    port: relayPort,
    host: "127.0.0.1",
    relayKey: "session-cap-key",
    dataPath: relayStatePath,
  });
  await relay.start();
  relayClosed = false;

  await waitFor(async () => {
    const h = await (await fetch(`${relay.url}/health`)).json();
    return h.onlineHosts === 1 ? h : null;
  }, 8000);

  const legacyHomeRes = await fetch(`${relay.url}/i/${instanceId}/`, {
    headers: { Cookie: `${cookieName}=${legacyToken}`, Accept: "text/html" },
  });
  assert.equal(legacyHomeRes.status, 200);
  const upgradedSetCookie = legacyHomeRes.headers.get("set-cookie") || "";
  assert.match(decodeURIComponent((upgradedSetCookie.split(";")[0].split("=")[1]) || ""), /^v2\.\d+\./);
  assert.match(upgradedSetCookie, /SameSite=Lax/i);

  // 5. Revoking host immediately invalidates v2 owner cookie
  const revokeRes = await fetch(`${relay.url}/relay/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "session-cap-key" },
    body: JSON.stringify({ instanceId }),
  });
  assert.equal(revokeRes.status, 200);
  const afterHostRevoke = await fetch(`${relay.url}/i/${instanceId}/api/providers`, {
    headers: { Cookie: cookies[0] },
  });
  assert.equal(afterHostRevoke.status, 401);
});

test("RemoteBridge aborts blackholed WebSocket upgrade via handshakeTimeoutMs instead of hanging", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-bridge-handshake-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sockets = new Set();
  const blackhole = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolveListen) => blackhole.listen(0, "127.0.0.1", resolveListen));
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise((resolveClose) => blackhole.close(resolveClose));
  });
  const blackholePort = blackhole.address().port;

  await writeFile(relayAuthPath(dataDir), JSON.stringify({
    relayUrl: `http://127.0.0.1:${blackholePort}`,
    instanceId: "blackhole-inst",
    label: "Blackhole Host",
    hostSecret: "secret-1",
    browserToken: "token-1",
    pairUrl: `http://127.0.0.1:${blackholePort}/connect/blackhole-inst/token-1`,
  }), "utf8");

  const bridge = new RemoteBridge({
    dataDir,
    targetOrigin: "http://127.0.0.1:1",
    instanceId: "blackhole-inst",
    handshakeTimeoutMs: 150,
  });
  await bridge.load();
  t.after(() => bridge.close());

  const startedAt = Date.now();
  bridge.connect();
  const snap = await waitFor(() => {
    const cur = bridge.statusSnapshot();
    return cur.lastDisconnect ? cur : null;
  }, 3_000);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_500, `expected handshake timeout promptly, took ${elapsedMs}ms`);
  assert.equal(snap.lastDisconnect.uptimeMs, 0);
  assert.ok(snap.lastDisconnect.reason || snap.lastError);
});

test("relay server refreshes host ws.isAlive on WebSocket protocol ping frames", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-ping-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const relay = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    relayKey: "ping-liveness-key",
    dataPath: resolve(root, "relay-state.json"),
    heartbeatIntervalMs: 80,
  });
  await relay.start();
  t.after(() => relay.close());

  const inviteRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "ping-liveness-key" },
    body: JSON.stringify({ label: "Ping Host" }),
  });
  const { inviteCode } = await inviteRes.json();

  const regRes = await fetch(`${relay.url}/relay/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteCode, instanceId: "ping-inst", label: "Ping Host" }),
  });
  assert.equal(regRes.status, 200);
  const reg = await regRes.json();

  const wsUrl = `${relay.url.replace(/^http/, "ws")}/relay/host`;
  // autoPong: false ensures server-initiated ws.ping() is NOT answered with pong,
  // so only client-sent ws.ping() keeps ws.isAlive=true across heartbeat intervals.
  const ws = new WebSocket(wsUrl, {
    autoPong: false,
    headers: {
      "x-instance-id": reg.instanceId,
      "x-host-secret": reg.hostSecret,
    },
  });
  let closedUnexpectedly = false;
  ws.on("close", () => {
    closedUnexpectedly = true;
  });
  t.after(() => {
    try { ws.terminate(); } catch {}
  });

  await new Promise((resolveOpen, rejectOpen) => {
    ws.once("open", resolveOpen);
    ws.once("error", rejectOpen);
  });

  const pingTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }, 30);
  t.after(() => clearInterval(pingTimer));

  // Wait >4x heartbeatIntervalMs (80ms) to prove client ping keeps the socket alive.
  await new Promise((r) => setTimeout(r, 380));
  assert.equal(closedUnexpectedly, false);
  assert.equal(ws.readyState, WebSocket.OPEN);
  const health = await (await fetch(`${relay.url}/health`)).json();
  assert.equal(health.onlineHosts, 1);
});

test("relay and RemoteBridge reject protocol-relative // SSRF paths without leaking x-ac-bridge-token", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-relay-ssrf-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let evilHits = 0;
  let leakedBridgeToken = "";
  const evilServer = http.createServer((req, res) => {
    evilHits += 1;
    leakedBridgeToken = String(req.headers["x-ac-bridge-token"] || "");
    res.writeHead(200);
    res.end("evil");
  });
  await new Promise((r) => evilServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => evilServer.close(r)));
  const evilPort = evilServer.address().port;

  const relay = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    relayKey: "ssrf-test-key",
    dataPath: resolve(root, "relay-state.json"),
  });
  await relay.start();
  t.after(() => relay.close());

  const srv = await createAgentControlServer({
    port: 0,
    disableRelay: false,
    disableTunnel: true,
    disableUpdateCheck: true,
    dataDir,
    providers: [],
  });
  await srv.start();
  t.after(() => srv.close());

  const invRes = await fetch(`${relay.url}/admin/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Key": "ssrf-test-key" },
    body: JSON.stringify({ label: "SSRF Test" }),
  });
  const { inviteCode } = await invRes.json();
  const pairRes = await fetch(`${srv.url}/api/remote/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relayUrl: relay.url, inviteCode, label: "SSRF Test" }),
  });
  const { pairUrl } = await pairRes.json();
  await waitFor(async () => {
    const s = await (await fetch(`${srv.url}/api/remote`)).json();
    return s.connected ? s : null;
  });

  const conn = await fetch(pairUrl, { redirect: "manual" });
  const cookie = (conn.headers.get("set-cookie") || "").split(";")[0];
  const instanceId = srv.identity.instanceId;

  const ssrfRes = await fetch(`${relay.url}/i/${instanceId}//127.0.0.1:${evilPort}/steal`, {
    headers: { Cookie: cookie },
  });
  assert.equal(ssrfRes.status, 400);
  assert.equal(evilHits, 0);
  assert.equal(leakedBridgeToken, "");
});

test("extractRequestPublicIp rejects spoofed leftmost X-Forwarded-For and untrusted non-proxy socket headers", () => {
  assert.equal(
    extractRequestPublicIp({
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
      socket: { remoteAddress: "127.0.0.1" },
    }),
    "5.6.7.8",
  );
  assert.equal(
    extractRequestPublicIp({
      headers: { "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
      socket: { remoteAddress: "::ffff:10.0.0.1" },
    }),
    "9.9.9.9",
  );
  assert.equal(
    extractRequestPublicIp({
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8", "cf-connecting-ip": "9.9.9.9" },
      socket: { remoteAddress: "198.51.100.42" },
    }),
    "198.51.100.42",
  );
});
