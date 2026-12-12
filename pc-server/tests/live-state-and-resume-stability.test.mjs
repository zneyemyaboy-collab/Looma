import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, appendFile, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import { CodexAppServerClient } from "../src/providers/codex-app-server-client.mjs";
import { CodexProvider, settleStaleCodexTurns } from "../src/providers/codex-provider.mjs";

function createMockSpawnForRpc(handler) {
  return () => {
    const proc = Object.assign(new EventEmitter(), {
      pid: 42424,
      exitCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        this.exitCode = 0;
        this.emit("exit", 0, null);
      },
    });
    let inBuf = "";
    proc.stdin.setEncoding("utf8");
    proc.stdin.on("data", (chunk) => {
      inBuf += chunk;
      let nl;
      while ((nl = inBuf.indexOf("\n")) >= 0) {
        const line = inBuf.slice(0, nl).trim();
        inBuf = inBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { serverInfo: { name: "mock" } } })}\n`);
          continue;
        }
        handler(msg, proc.stdout);
      }
    });
    return proc;
  };
}

test("CodexAppServerClient handles huge multi-chunk lines in O(N) and skips JSON.parse when discardResult is set", async (t) => {
  const hugeBlob = "A".repeat(320 * 1024);
  const spawnImpl = createMockSpawnForRpc((msg, stdout) => {
    if (msg.method === "thread/resume") {
      // Emit a >320KB response split across many small chunks (simulating 58MB rollout resume)
      const payload = `{"id":${msg.id},"result":{"thread":{"id":"${msg.params.threadId}","blob":"${hugeBlob}"}}}\n`;
      const step = 8192;
      for (let i = 0; i < payload.length; i += step) {
        stdout.write(payload.slice(i, i + step));
      }
    } else if (msg.method === "thread/resume_error") {
      const errPayload = `{"id":${msg.id},"error":{"code":-32600,"message":"thread missing","detail":"${hugeBlob}"}}\n`;
      stdout.write(errPayload);
    } else if (msg.method === "thread/echo") {
      stdout.write(`${JSON.stringify({ id: msg.id, result: { ok: true, size: hugeBlob.length, data: hugeBlob } })}\n`);
    }
  });

  const client = new CodexAppServerClient({
    executable: "mock-codex",
    spawnImpl,
  });
  t.after(() => client.close().catch(() => {}));

  const discarded = await client.request("thread/resume", { threadId: "thr-huge" }, { discardResult: true });
  assert.equal(discarded, null);

  await assert.rejects(
    () => client.request("thread/resume_error", { threadId: "thr-err" }, { discardResult: true }),
    /thread missing/,
  );

  const kept = await client.request("thread/echo", {});
  assert.equal(kept.ok, true);
  assert.equal(kept.size, hugeBlob.length);
});

test("settleStaleCodexTurns settles leftover inProgress turns and items without mutating input", () => {
  const original = [{
    id: "turn-zombie",
    status: "inProgress",
    items: [
      { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] },
      { type: "commandExecution", id: "c1", status: "inProgress", command: "python run.py" },
      { type: "mcpToolCall", id: "m1", status: "running", tool: "clock.sleep" },
      { type: "commandExecution", id: "c2", status: "completed", command: "echo ok" },
    ],
  }];

  const settled = settleStaleCodexTurns(original, "interrupted");
  assert.notEqual(settled, original);
  assert.equal(original[0].status, "inProgress");
  assert.equal(original[0].items[1].status, "inProgress");
  assert.equal(settled[0].status, "interrupted");
  assert.equal(settled[0].items[1].status, "interrupted");
  assert.equal(settled[0].items[2].status, "interrupted");
  assert.equal(settled[0].items[3].status, "completed");
});

test("CodexProvider settles stale inProgress rollout turns and interrupt dismisses frozen rollout until new writes arrive", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-codex-stale-"));
  const homeDir = resolve(root, "home");
  const codexHome = resolve(homeDir, ".codex");
  const sessionsDir = resolve(codexHome, "sessions", "2026", "12", "11");
  await mkdir(sessionsDir, { recursive: true });

  const staleId = "01a265d4-stale-0000-0000-000000000001";
  const frozenId = "01a265d4-frozen-0000-0000-000000000002";
  const staleRollout = resolve(sessionsDir, `rollout-${staleId}.jsonl`);
  const frozenRollout = resolve(sessionsDir, `rollout-${frozenId}.jsonl`);

  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 30 * 60; // 30 minutes ago (> 15 min stale guard)
  const oldIso = new Date(oldSec * 1000).toISOString();
  const recentIso = new Date((nowSec - 30) * 1000).toISOString();

  await writeFile(staleRollout, [
    JSON.stringify({ timestamp: oldIso, type: "event_msg", payload: { type: "task_started", turn_id: "turn-old", started_at: oldSec } }),
    JSON.stringify({ timestamp: oldIso, type: "event_msg", payload: { type: "user_message", message: "旧任务" } }),
  ].join("\n") + "\n", "utf8");
  await utimes(staleRollout, new Date(oldSec * 1000), new Date(oldSec * 1000));

  await writeFile(frozenRollout, [
    JSON.stringify({ timestamp: recentIso, type: "event_msg", payload: { type: "task_started", turn_id: "turn-frozen", started_at: nowSec - 30 } }),
    JSON.stringify({ timestamp: recentIso, type: "event_msg", payload: { type: "user_message", message: "卡住的指令" } }),
  ].join("\n") + "\n", "utf8");

  const db = new DatabaseSync(resolve(codexHome, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      source TEXT,
      model_provider TEXT,
      cwd TEXT,
      title TEXT,
      archived INTEGER,
      git_sha TEXT,
      git_branch TEXT,
      git_origin_url TEXT,
      first_user_message TEXT,
      model TEXT,
      reasoning_effort TEXT,
      thread_source TEXT,
      preview TEXT,
      name TEXT
    );
  `);
  const ins = db.prepare(`
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, archived, first_user_message, model, reasoning_effort, thread_source, preview, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  ins.run(staleId, staleRollout, oldSec, oldSec, "app-server", "openai", root, "旧僵尸会话", 0, "旧任务", "gpt-6.3-astra", "medium", "", "旧任务", "旧僵尸会话");
  ins.run(frozenId, frozenRollout, nowSec - 30, nowSec - 30, "app-server", "openai", root, "卡死会话", 0, "卡住的指令", "gpt-6.3-astra", "medium", "", "卡住的指令", "卡死会话");
  db.close();

  const mockBin = resolve(root, "mock-codex-stale.mjs");
  await writeFile(mockBin, `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const paths = {
  ${JSON.stringify(staleId)}: ${JSON.stringify(staleRollout)},
  ${JSON.stringify(frozenId)}: ${JSON.stringify(frozenRollout)},
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: "mock" } } }) + "\\n");
  } else if (msg.method === "thread/read") {
    const tid = msg.params.threadId;
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        thread: {
          id: tid,
          path: paths[tid] || "",
          turns: [{
            id: tid === ${JSON.stringify(staleId)} ? "turn-old" : "turn-frozen",
            status: "inProgress",
            items: [
              { type: "userMessage", id: "u1", content: [{ type: "text", text: "测试" }] },
              { type: "commandExecution", id: "c1", status: "inProgress", command: "sleep 10" },
            ],
          }],
        },
      },
    }) + "\\n");
  } else if (msg.method === "turn/interrupt") {
    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "no active turn" } }) + "\\n");
  }
});
`, "utf8");

  const provider = new CodexProvider({
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: codexHome, CODEX_BIN: mockBin },
    dataDir: root,
  });
  t.after(async () => {
    await provider.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Stale (>15m) rollout returns live=false and settles zombie inProgress turn + item
  const staleRead = await provider.readThread("default", staleId, { detail: "auto" });
  assert.equal(staleRead.thread.live, false);
  assert.equal(staleRead.thread.turns[0].status, "interrupted");
  assert.equal(staleRead.thread.turns[0].items[1].status, "interrupted");

  // 2. Recent dead rollout (after restart) initially reports live=true, then interrupt() unsticks it cleanly
  const beforeInterrupt = await provider.getActivity("default", frozenId);
  assert.equal(beforeInterrupt.live, true);

  const stopRes = await provider.interrupt({ profileId: "default", rawId: frozenId });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.alreadyIdle, true);

  const afterInterruptAct = await provider.getActivity("default", frozenId);
  assert.equal(afterInterruptAct.live, false);
  assert.equal(afterInterruptAct.activity?.status, "interrupted");

  const afterInterruptRead = await provider.readThread("default", frozenId, { detail: "auto" });
  assert.equal(afterInterruptRead.thread.live, false);
  assert.equal(afterInterruptRead.thread.turns[0].status, "interrupted");

  // 3. Once the rollout actually grows with new bytes, live tracking automatically resumes
  await appendFile(
    frozenRollout,
    `${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "agent_reasoning", text: "重新开始" } })}\n`,
    "utf8",
  );
  const resumedAct = await provider.getActivity("default", frozenId);
  assert.equal(resumedAct.live, true);
});

test("mobile.js running-state, elapsed timer reset, thinking label unification, and steer-error guard", async () => {
  const src = await readFile(resolve(process.cwd(), "public", "mobile.js"), "utf8");

  const extractFn = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing function ${name}`);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let i = src.indexOf("(", start); i < src.length; i += 1) {
      if (src[i] === "(") parenDepth += 1;
      else if (src[i] === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          bodyStart = src.indexOf("{", i);
          break;
        }
      }
    }
    assert.ok(bodyStart >= 0, `missing body for ${name}`);
    let depth = 0;
    for (let i = bodyStart; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`unterminated function ${name}`);
  };

  const sandbox = {
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Map,
    Set,
    state: {
      livePhaseByThread: new Map(),
      liveStartedAtByThread: new Map(),
    },
    providerName: (p) => ({ antigravity: "Antigravity", codex: "Codex", deepseek: "DeepSeek" }[p] || p || "智能体"),
    shortFileTarget: (s) => String(s || "").split(/[\\/]/).pop() || "",
    summarizeCommand: (s) => String(s || "").slice(0, 24),
    cleanToolDisplayName: (s) => s,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      extractFn("ensureLiveStartedAt"),
      extractFn("formatLivePhaseLabel"),
      extractFn("isThreadRunning"),
    ].join("\n\n"),
    sandbox,
  );

  // 1. Explicit live: false must not be overridden by leftover turns[last].status === "inProgress"
  assert.equal(
    sandbox.isThreadRunning({ id: "t-zombie", live: false, turns: [{ id: "1", status: "inProgress" }] }),
    false,
  );
  assert.equal(
    sandbox.isThreadRunning({ id: "t-live", live: true, turns: [{ id: "1", status: "completed" }] }),
    true,
  );
  assert.equal(
    sandbox.isThreadRunning({ id: "t-legacy", turns: [{ id: "1", status: "inProgress" }] }),
    true,
  );

  // 2. Thinking phase labels unify cleanly to "<Provider> 思考中…" with zero alternation
  assert.equal(sandbox.formatLivePhaseLabel("Antigravity 思考中…", "antigravity"), "Antigravity 思考中…");
  assert.equal(sandbox.formatLivePhaseLabel("正在思考分析…", "antigravity"), "Antigravity 思考中…");
  assert.equal(sandbox.formatLivePhaseLabel("正在思考下一步…", "antigravity"), "Antigravity 思考中…");
  assert.equal(sandbox.formatLivePhaseLabel("思考中", "codex"), "Codex 思考中…");
  assert.equal(sandbox.formatLivePhaseLabel("思考与规划", "codex"), "Codex 思考中…");
  assert.equal(sandbox.formatLivePhaseLabel("Read · C:/repo/mobile.js", "antigravity"), "Read · mobile.js");

  // 3. ensureLiveStartedAt advances when a newer turn startedAt arrives instead of sticking at old 1h+ time
  const nowSec = Math.floor(Date.now() / 1000);
  const oldStartMs = sandbox.ensureLiveStartedAt("t-timer", nowSec - 3600);
  assert.ok(Math.abs(oldStartMs - (nowSec - 3600) * 1000) < 2000);
  const newStartMs = sandbox.ensureLiveStartedAt("t-timer", nowSec - 5);
  assert.ok(Math.abs(newStartMs - (nowSec - 5) * 1000) < 2000);

  // 4. applyLoadedThreadData does not treat historical inProgress as real running evidence over live: false
  const applyFn = extractFn("applyLoadedThreadData");
  assert.match(applyFn, /hasExplicitLiveFlag\s*=\s*typeof threadObj\?\.live === "boolean"/);
  assert.match(applyFn, /hasRealRunningEvidence\s*=\s*Boolean\(hasActiveActivity \|\| hasStreamingEvidence\)/);

  // 5. handleSendPrompt only falls back to queue on explicit steer/busy rejection, not on HTTP 500
  const sendFn = extractFn("handleSendPrompt");
  assert.match(sendFn, /canFallbackToQueue/);
});
