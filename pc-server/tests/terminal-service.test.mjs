import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createAgentControlServer } from "../src/server.mjs";
import {
  detectInstalledCliPresets,
  extractAuthUrls,
  stripAnsi,
  TerminalService,
} from "../src/terminal-service.mjs";

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("stripAnsi and extractAuthUrls parse ANSI-colored OAuth URLs cleanly", () => {
  const colored = "\x1b[32mOpen:\x1b[0m https://auth.openai.com/authorize?client_id=abc&state=123.\n"
    + "Docs: https://example.com/help\n"
    + "Local callback: http://localhost:1455/callback\n";
  assert.equal(stripAnsi("\x1b[31mhello\x1b[0m\r\n"), "hello\n");
  const urls = extractAuthUrls(colored);
  assert.equal(urls[0], "https://auth.openai.com/authorize?client_id=abc&state=123");
  assert.equal(urls.some((u) => u.includes("localhost")), false);
});

test("detectInstalledCliPresets detects executables without spawning them", () => {
  const presets = detectInstalledCliPresets({
    platform: "darwin",
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "codex" ? "/usr/local/bin/codex" : null),
  });
  const codex = presets.find((p) => p.id === "codex");
  const opencode = presets.find((p) => p.id === "opencode");
  assert.equal(codex.installed, true);
  assert.equal(codex.executable, "/usr/local/bin/codex");
  assert.equal(opencode.installed, false);
});

test("TerminalService supports input, resize, scrollback replay, auth URL detection, and clean exit", async (t) => {
  const svc = new TerminalService();
  t.after(async () => {
    await svc.closeAll();
  });

  const script = [
    "import sys, time",
    "print('Visit https://claude.ai/oauth/authorize?code=1 to continue', flush=True)",
    "line = sys.stdin.readline().strip()",
    "print('ECHO:' + line, flush=True)",
  ].join("; ");

  const session = svc.createSession({
    cwd: process.cwd(),
    title: "Echo Test",
    command: process.env.PYTHON || "python3",
    args: ["-c", script],
    cols: 90,
    rows: 24,
  });

  assert.ok(session.id.startsWith("term_"));
  assert.equal(svc.listSessions().length, 1);

  await waitFor(() => svc.getSession(session.id)?.detectedAuthUrl);
  assert.equal(svc.getSession(session.id).detectedAuthUrl, "https://claude.ai/oauth/authorize?code=1");

  const events = [];
  const unsub = svc.subscribe(session.id, (evt) => events.push(evt));
  assert.ok(events.some((e) => e.type === "replay"));
  assert.ok(events.some((e) => e.type === "auth_url"));

  svc.resize(session.id, 120, 32);
  assert.equal(svc.getSession(session.id).cols, 120);
  svc.writeInput(session.id, "ping-from-test\n");

  await waitFor(() => svc.getSession(session.id)?.status === "exited");
  unsub();

  const tail = svc.getRecentText(session.id);
  assert.match(tail, /ECHO:ping-from-test/);

  await svc.closeSession(session.id);
  assert.equal(svc.listSessions().length, 0);
});

test("Terminal HTTP + SSE endpoints work end-to-end with zero external token calls", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-term-http-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
  };
  const srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    env,
    providers: [],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  t.after(async () => {
    await srv.close();
    await rm(root, { recursive: true, force: true });
  });
  await srv.start();

  const listRes = await fetch(`${srv.url}/api/terminals`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(Array.isArray(listJson.sessions));
  assert.ok(Array.isArray(listJson.presets));

  // Unknown preset must be rejected safely.
  const badPresetRes = await fetch(`${srv.url}/api/terminals`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ presetId: "rm -rf /" }),
  });
  assert.equal(badPresetRes.status, 400);

  const createRes = await fetch(`${srv.url}/api/terminals`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: root, cols: 88, rows: 22 }),
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();
  assert.ok(session.id);

  // Connect SSE stream and send a shell command.
  const abortCtrl = new AbortController();
  const sseRes = await fetch(`${srv.url}/api/terminals/${session.id}/stream`, {
    signal: abortCtrl.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
    } catch {}
  })();

  await waitFor(() => sseText.includes("event: ready"));

  const resizeRes = await fetch(`${srv.url}/api/terminals/${session.id}/resize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cols: 104, rows: 30 }),
  });
  assert.equal(resizeRes.status, 200);

  const inputRes = await fetch(`${srv.url}/api/terminals/${session.id}/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: "echo TERM_HTTP_OK\n" }),
  });
  assert.equal(inputRes.status, 200);

  await waitFor(() => {
    const matches = sseText.match(/event: data/g);
    return matches && matches.length >= 1;
  });

  await waitFor(async () => {
    const tailRes = await fetch(`${srv.url}/api/terminals/${session.id}/tail`);
    const tailJson = await tailRes.json();
    return tailJson.text.includes("TERM_HTTP_OK");
  });

  abortCtrl.abort();
  await pump;

  const delRes = await fetch(`${srv.url}/api/terminals/${session.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(srv.terminalService.listSessions().length, 0);
});
