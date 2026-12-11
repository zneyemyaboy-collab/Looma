import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { logRequestError } from "../src/request-logging.mjs";

test("lifecycle logs persist at shutdown and SSE ping identifies the current boot", { timeout: 25_000 }, async (t) => {
  const data = await mkdtemp(resolve(os.tmpdir(), "looma-reliability-"));
  const log = resolve(data, "server-lifecycle.log");
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  const flags = {
    AGENT_CONTROL_DATA_DIR: data,
    AGENT_CONTROL_LIFECYCLE_LOG: log,
    AGENT_CONTROL_DAEMON_CONTROL: "1",
    AGENT_CONTROL_AUTO_TUNNEL: "0",
    AGENT_CONTROL_DISABLE_TUNNEL: "1",
    AGENT_CONTROL_DISABLE_RELAY: "1",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    AGENT_CONTROL_DISABLE_AUTO_UPDATE: "1",
    AGENT_CONTROL_DISABLE_SEARCH_INDEX: "1",
    AGENT_CONTROL_STRICT_OFFICIAL_ACP: "1",
    AGENT_CONTROL_BG_HARVEST_AI: "0",
    USERPROFILE: data,
    HOME: data,
    HOST: "127.0.0.1",
    PORT: "0",
  };
  async function start() {
    const child = spawn(process.execPath, [server], {
      env: { ...process.env, ...flags },
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    let output = "";
    const base = await Promise.race([
      new Promise((done) => child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) done(match[1]);
      })),
      exited.then(([code]) => { throw new Error("test server stopped before listen (" + code + ")"); }),
    ]);
    return { child, base, exited };
  }

  const first = await start();
  const healthResponse = await fetch(first.base + "/health?lite=1");
  const hello = await healthResponse.json();
  assert.equal(healthResponse.headers.get("cache-control"), "no-store");
  const publicHealth = await fetch(first.base + "/health?lite=1", { headers: { "X-Forwarded-Proto": "https" } });
  const publicHello = await publicHealth.json();
  assert.equal(publicHello.authRequired, true);
  assert.equal(publicHello.bootId, hello.bootId);
  assert.equal(publicHello.lineId, hello.lineId);
  assert.ok(!publicHello.label && !publicHello.instanceId);

  const es = await fetch(first.base + "/api/events");
  const reader = es.body.getReader();
  let output = "";
  while (!output.includes("event: ping")) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    output += Buffer.from(value).toString("utf8");
  }
  assert.match(output, /event: ready/);
  for (const type of ["ready", "ping"]) {
    const event = output.match(new RegExp("event: " + type + "\\ndata: ([^\\n]+)"));
    assert.equal(JSON.parse(event[1]).bootId, hello.bootId);
  }
  await reader.cancel();
  first.child.stdin.write("shutdown\n");
  assert.deepEqual(await first.exited, [0, null]);

  const second = await start();
  const health = await (await fetch(second.base + "/health?lite=1")).json();
  assert.equal(health.lineId, hello.lineId);
  assert.notEqual(health.bootId, hello.bootId);
  second.child.stdin.end();
  assert.deepEqual(await second.exited, [0, null]);

  const entries = (await readFile(log, "utf8")).trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(entries.map((entry) => entry.detail), ["daemon-stop", "daemon-stdin-closed"]);
  for (const entry of entries) {
    assert.equal(entry.event, "shutdown");
    assert.ok(entry.memoryBytes.rss > 0);
    assert.ok(Date.parse(entry.timestamp) > 0);
  }
  await rm(data, { recursive: true, force: true });
});

test("request diagnostics redact credentials, account labels and pairing paths", () => {
  let logged = "";
  const marker = ["example", "sensitive", "value"].join("-");
  const label = ["person", "example.test"].join("@");
  logRequestError({
    path: "/connect/" + marker,
    method: "GET",
    provider: "test",
    profileId: label,
    startedAt: Date.now(),
  }, new Error("access_token=" + marker + "\nCookie: session=" + marker), {
    write: (line) => { logged = line; },
  });
  assert.ok(!logged.includes(marker) && !logged.includes(label));
  assert.match(logged, /redacted/);
});
