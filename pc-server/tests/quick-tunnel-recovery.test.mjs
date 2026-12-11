import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { QuickTunnelManager, TailscaleFunnelManager, normalizeFixedPublicUrl } from "../src/quick-tunnel.mjs";

const LOCAL = "http://127.0.0.1:43399";
const FIXED = "https://service.example.com";
const FUNNEL = "https://example-node.demo-tailnet.ts.net";
const MOCK_TOKEN = "fixture-only-cloudflare-token";
const OK = () => Response.json({ ok: true, service: "agent-control", bootId: "fixture-boot-id" });

function cleanTunnelEnv(extra = {}) {
  const base = { ...process.env };
  delete base.AGENT_CONTROL_FIXED_PUBLIC_URL;
  delete base.CLOUDFLARED_TUNNEL_CONFIG;
  delete base.CLOUDFLARED_TUNNEL_TOKEN;
  delete base.TUNNEL_TOKEN;
  return { ...base, ...extra };
}

async function fixture(t, mode, options = {}) {
  const root = await mkdtemp(join(os.tmpdir(), "looma-tunnel-recovery-"));
  const invocations = join(root, "invocations.jsonl");
  const executable = join(root, "tunnel-fixture.mjs");
  await writeFile(executable, [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'const kind = args[0] === "tunnel" ? (args.includes("run") ? "named" : "cloudflared") : "ssh";',
    'const logPath = process.env.FIXTURE_LOG;',
    'const prior = JSON.parse("[]");',
    'try { prior.push(...readFileSync(logPath, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse)); } catch {}',
    'const count = prior.filter((event) => event.kind === kind).length + 1;',
    'const hasProxy = Object.keys(process.env).some((key) => key.toLowerCase() === "https_proxy");',
    'const scopedToken = process.env.TUNNEL_TOKEN === "' + MOCK_TOKEN + '" && !process.env.CLOUDFLARED_TUNNEL_TOKEN;',
    'appendFileSync(logPath, JSON.stringify({ args, kind, count, hasProxy, scopedToken }) + "\\n");',
    'if (kind === "cloudflared" && ((process.env.FIXTURE_MODE === "retry" && count === 1) || (process.env.FIXTURE_MODE === "fallback" && count <= 3))) {',
    '  process.stderr.write("Cloudflare fixture edge reset\\n");',
    '  process.stderr.write("diagnostic https://example.com/connect/fixture-pair oauth_token=fixture-oauth name@example.com\\n");',
    '  process.stderr.write("Cookie: ac=fixture-cookie\\n");',
    '  process.exit(1);',
    '}',
    'if (kind === "named") {',
    '  const hasConfig = args.includes("--config");',
    '  if (!scopedToken && !hasConfig) process.exit(3);',
    '  process.stderr.write("Registered tunnel connection\\n");',
    '} else if (kind === "ssh") {',
    '  process.stderr.write("https://mock.run.pinggy-free.link\\n");',
    '} else {',
    '  process.stderr.write("https://edge-" + count + ".trycloudflare.com\\nRegistered tunnel connection\\n");',
    '}',
    'setInterval(() => {}, 500);',
  ].join("\n"), "utf8");
  await chmod(executable, 0o755);
  const logs = [];
  const states = [];
  const tunnel = new QuickTunnelManager({
    targetOrigin: LOCAL,
    env: cleanTunnelEnv({
      CLOUDFLARED_BIN: executable,
      SSH_BIN: executable,
      AGENT_CONTROL_TUNNEL_SSH_FALLBACK: mode === "fallback" ? "1" : "0",
      HTTPS_PROXY: "http://proxy.example.com:7897",
      FIXTURE_MODE: mode,
      FIXTURE_LOG: invocations,
    }),
    onDiagnostic: (entry) => logs.push(entry),
    onStateChange: (snapshot) => states.push(snapshot),
    fetchImpl: async () => OK(),
    ...options,
  });
  t.after(async () => {
    await tunnel.close();
    await rm(root, { force: true, recursive: true });
  });
  async function events() {
    try {
      return (await readFile(invocations, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
  }
  return { tunnel, events, logs, states };
}

async function waitFor(predicate, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(20);
  }
  assert.fail("隧道状态未在预期时间内变化");
}

test("cloudflared 首次失败后使用 IPv4 重试，诊断保留失败原因并脱敏", async (t) => {
  const { tunnel, events, logs, states } = await fixture(t, "retry");
  const status = await tunnel.start({ includeSecrets: false });
  assert.equal(status.provider, "cloudflared");
  assert.equal(status.isEphemeral, true);
  assert.match(status.lastFailureReason, /edge reset/);
  assert.equal(status.pairUrl, "");
  assert.ok(states.every((state) => !state.pairUrl));
  const attempts = await events();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].hasProxy, true);
  assert.ok(attempts[0].args.includes("http2"));
  assert.equal(attempts[1].hasProxy, false);
  assert.ok(attempts[1].args.includes("--edge-ip-version"));
  assert.ok(attempts[1].args.includes("4"));
  assert.equal(/fixture-pair|fixture-oauth|fixture-cookie|name@example/.test(logs.join("\n") + status.lastFailureReason), false);
});

test("公网 530、超时、502 连续失败使仍存活的进程重建", async (t) => {
  let badProbes = 0;
  const { tunnel, events, logs } = await fixture(t, "health", {
    healthIntervalMs: 20,
    retryDelayMs: 20,
    fetchImpl: async (url) => {
      const request = new URL(url);
      assert.equal(request.pathname, "/health");
      assert.equal(request.searchParams.get("lite"), "1");
      if (request.hostname === "edge-1.trycloudflare.com") {
        badProbes += 1;
        if (badProbes === 2) throw new DOMException("fixture timeout", "TimeoutError");
        return new Response(null, { status: badProbes === 1 ? 530 : 502 });
      }
      return OK();
    },
  });
  await tunnel.start({ includeSecrets: false });
  await waitFor(() => tunnel.statusSnapshot().publicUrl.includes("edge-2"));
  assert.equal((await events()).length, 2);
  assert.equal(badProbes, 3);
  assert.equal(tunnel.statusSnapshot().reconnectCount, 1);
  assert.ok(logs.some((line) => line.includes("HTTP 530")));
  assert.ok(logs.some((line) => line.includes("探活超时")));
  assert.match(tunnel.statusSnapshot().lastFailureReason, /连续 3 次/);
});

test("Pinggy 暴露 60 分钟期限并在主线路探活成功后回切", async (t) => {
  let canUpgrade = false;
  let upgradeCalls = 0;
  const { tunnel, events, logs } = await fixture(t, "fallback", {
    healthIntervalMs: 20,
    preferredRetryMs: 35,
    fetchImpl: async (url) => {
      if (new URL(url).hostname.startsWith("edge-")) {
        upgradeCalls += 1;
        if (!canUpgrade) return new Response(null, { status: 530 });
      }
      return OK();
    },
  });
  const fallback = await tunnel.start({ includeSecrets: false });
  assert.equal(fallback.provider, "pinggy");
  assert.equal(fallback.isEphemeral, true);
  assert.equal(Date.parse(fallback.expiresAtHint) - fallback.startedAt, 60 * 60_000);
  await waitFor(() => upgradeCalls > 0);
  assert.equal(tunnel.statusSnapshot().provider, "pinggy");
  canUpgrade = true;
  await waitFor(() => tunnel.statusSnapshot().provider === "cloudflared");
  assert.ok(logs.some((line) => line.includes("切换 pinggy -> cloudflared")));
  assert.equal((await events()).filter((event) => event.kind === "ssh").length, 1);
});

test("经健康校验的外部固定入口和 Funnel 优先复用", async (t) => {
  const { tunnel, events } = await fixture(t, "fixed", { authGateway: { fixedPublicUrl: FIXED } });
  let result = await tunnel.start({ includeSecrets: false });
  assert.equal(result.publicUrl, FIXED);
  assert.equal(result.provider, "fixed");
  assert.equal(result.isEphemeral, false);
  assert.equal(result.healthState, "healthy");
  assert.deepEqual(await events(), []);
  const discovered = await fixture(t, "tailscale", { discoverTailscale: async () => FUNNEL });
  result = await discovered.tunnel.start({ includeSecrets: false });
  assert.equal(result.provider, "tailscale_funnel");
  assert.equal(result.publicUrl, FUNNEL);
  assert.deepEqual(await discovered.events(), []);
  assert.equal(
    ["/connect/local-fixture", "/%63onnect%2Furl-fixture"].every((path) => {
      try { normalizeFixedPublicUrl(FIXED + path); return false; } catch { return true; }
    }),
    true,
  );
});

test("公网启动标识不符时启动 Named Tunnel，凭据仅传给专用子进程", async (t) => {
  let initialPublicProbe = true;
  const { tunnel, events, logs } = await fixture(t, "named", {
    authGateway: { fixedPublicUrl: FIXED },
    tunnelToken: MOCK_TOKEN,
    fetchImpl: async (url) => {
      if (url.startsWith(FIXED) && initialPublicProbe) {
        initialPublicProbe = false;
        return Response.json({ ok: true, service: "agent-control", bootId: "other-fixture" });
      }
      return OK();
    },
  });
  const result = await tunnel.start({ includeSecrets: false });
  assert.equal(result.publicUrl, FIXED);
  assert.equal(result.provider, "fixed");
  assert.equal(result.isEphemeral, false);
  const attempts = await events();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].kind, "named");
  assert.equal(attempts[0].scopedToken, true);
  assert.ok(!JSON.stringify(attempts).includes(MOCK_TOKEN));
  assert.ok(!logs.join("\n").includes(MOCK_TOKEN));
});

test("支持通过本地 CLOUDFLARED_TUNNEL_CONFIG 免绑卡启动 Named Tunnel", async (t) => {
  const dir = await mkdtemp(join(os.tmpdir(), "looma-cf-cfg-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const cfgPath = join(dir, "config.yml");
  await writeFile(cfgPath, "tunnel: fixture-id\n", "utf8");
  let initialPublicProbe = true;
  const { tunnel, events } = await fixture(t, "named", {
    authGateway: { fixedPublicUrl: FIXED },
    tunnelConfigPath: cfgPath,
    fetchImpl: async (url) => {
      if (url.startsWith(FIXED) && initialPublicProbe) {
        initialPublicProbe = false;
        return Response.json({ ok: true, service: "agent-control", bootId: "other-fixture" });
      }
      return OK();
    },
  });
  const result = await tunnel.start({ includeSecrets: false });
  assert.equal(result.publicUrl, FIXED);
  assert.equal(result.provider, "fixed");
  assert.equal(result.isEphemeral, false);
  const attempts = await events();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].kind, "named");
  assert.ok(attempts[0].args.includes("--config"));
  assert.ok(attempts[0].args.includes(cfgPath));
});

test("已配置非 Tailscale 固定域名时跳过冗余 tailscale 探测，显式 forceProbe 才执行探测", async (t) => {
  const dir = await mkdtemp(join(os.tmpdir(), "looma-ts-skip-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const logPath = join(dir, "ts-calls.jsonl");
  const mockTs = join(dir, "mock-tailscale.mjs");
  await writeFile(mockTs, [
    "#!/usr/bin/env node",
    'import { appendFileSync } from "node:fs";',
    'appendFileSync(process.env.TS_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");',
    'if (process.env.TS_FAIL === "1") process.exit(1);',
    'if (process.argv[2] === "status") {',
    '  process.stdout.write(JSON.stringify({ BackendState: "Running", Self: { DNSName: "demo.tailnet.ts.net.", Online: true } }));',
    '  process.exit(0);',
    '}',
    'process.stdout.write("{}");',
  ].join("\n"), "utf8");
  await chmod(mockTs, 0o755);

  const authGateway = {
    fixedPublicUrl: FIXED,
    async fixedPairStatus() {
      return { fixedPublicUrl: FIXED, pairUrl: "" };
    },
  };
  const manager = new TailscaleFunnelManager({
    targetOrigin: LOCAL,
    authGateway,
    env: cleanTunnelEnv({ TAILSCALE_BIN: mockTs, TS_LOG: logPath }),
  });

  const skipped = await manager.status();
  assert.equal(skipped.installed, true);
  assert.equal(skipped.active, false);
  assert.equal(skipped.skippedProbe, true);
  assert.equal(skipped.fixedPublicUrl, FIXED);
  let rawLog = "";
  try { rawLog = await readFile(logPath, "utf8"); } catch {}
  assert.equal(rawLog, "");

  const forced = await manager.status({ forceProbe: true });
  assert.equal(forced.skippedProbe, undefined);
  assert.equal(forced.dnsName, "demo.tailnet.ts.net");
  const forcedCalls = (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(forcedCalls.length, 2);
  assert.deepEqual(forcedCalls[0], ["status", "--json"]);
  assert.deepEqual(forcedCalls[1], ["funnel", "status", "--json"]);

  // Tailscale 服务未运行时，status --json 失败后不再继续执行两次 funnel status 探活
  const failLog = join(dir, "ts-fail.jsonl");
  const stoppedManager = new TailscaleFunnelManager({
    targetOrigin: LOCAL,
    env: cleanTunnelEnv({ TAILSCALE_BIN: mockTs, TS_LOG: failLog, TS_FAIL: "1" }),
  });
  const stopped = await stoppedManager.status();
  assert.equal(stopped.installed, true);
  assert.equal(stopped.active, false);
  const failCalls = (await readFile(failLog, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(failCalls.length, 1);
  assert.deepEqual(failCalls[0], ["status", "--json"]);
});
