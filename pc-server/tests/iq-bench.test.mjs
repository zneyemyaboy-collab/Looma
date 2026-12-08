import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  IQ_BENCH_CATEGORIES,
  IQ_BENCH_PROMPTS,
  SVG_OUTPUT_CONTRACT,
  buildIqBenchPrompt,
  extractSvgResult,
  findIqBenchPrompt,
} from "../src/iq-bench-prompts.mjs";
import {
  IqBenchService,
  extractClaudeDefaultReasoningEffort,
  extractCodexDefaultReasoningEffort,
  extractCodexMcpServerNames,
  resolveClaudeProfileConfigDir,
} from "../src/iq-bench-service.mjs";
import {
  buildIqBenchShareSnapshot,
  renderIqBenchShareHtml,
} from "../src/iq-bench-share-html.mjs";
import { createRelayServer } from "../relay/relay-server.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { renderAgentTelemetryBarHtml } from "../public/instance-switcher.js";
import {
  buildSvgSandboxDoc,
  buildTargetKey,
  clampEffortForModel,
  duplicateTargetWithNextEffort,
  formatEffortLabel,
  isHeavyPlanningModel,
  pickIqBenchDefaultModelForProvider,
  resolveItemEffortDisplay,
  resolveModelSupportedEfforts,
  resolveNextAddableEffort,
  resolveRunPreviewSvg,
  selectFlagshipTargets,
  toggleTargetSelection,
  updateTargetEffort,
} from "../public/iq-bench.js";

const MOCK_CODEX_BIN = fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url));
const MOCK_CLAUDE_BIN = fileURLToPath(new URL("./helpers/mock-claude-cli.mjs", import.meta.url));
const MOCK_AGY_BIN = fileURLToPath(new URL("./helpers/mock-agy-cli.mjs", import.meta.url));
const MOCK_QODER_BIN = fileURLToPath(new URL("./helpers/mock-qoder-cli.mjs", import.meta.url));

function waitFor(predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait, rejectWait) => {
    const check = () => {
      const val = predicate();
      if (val) return resolveWait(val);
      if (Date.now() > deadline) return rejectWait(new Error("等待条件超时"));
      setTimeout(check, 20);
    };
    check();
  });
}

async function openSseReader(url) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  assert.equal(response.status, 200);
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        while (true) {
          const sep = buffer.indexOf("\n\n");
          if (sep < 0) break;
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            try {
              events.push({ event: eventName, data: JSON.parse(dataRaw) });
            } catch {}
          }
        }
      }
    } catch {}
  })();

  return {
    events,
    close() {
      controller.abort();
      return pump;
    },
  };
}

async function jsonReq(baseUrl, path, { method = "GET", body } = {}) {
  const res = await fetch(new URL(path, baseUrl), {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("iq-bench-prompts: catalog integrity & SVG extraction diagnostics", () => {
  assert.ok(IQ_BENCH_CATEGORIES.length >= 5);
  assert.equal(IQ_BENCH_PROMPTS.length, 10);
  const ids = new Set();
  for (const p of IQ_BENCH_PROMPTS) {
    assert.ok(p.id && !ids.has(p.id));
    ids.add(p.id);
    assert.ok(p.title && p.titleEn && p.origin && p.summary);
    assert.equal(p.checklist.length, 4);
    assert.ok(p.prompt.includes('viewBox="0 0 800 500"'));
  }
  assert.equal(findIqBenchPrompt("pelican-bicycle")?.id, "pelican-bicycle");
  assert.equal(findIqBenchPrompt("non-existent"), null);

  const built = buildIqBenchPrompt("Draw a clock");
  assert.ok(built.includes("Draw a clock"));
  assert.ok(built.includes(SVG_OUTPUT_CONTRACT));
  assert.equal(buildIqBenchPrompt("Draw a clock", { enforceSvgContract: false }), "Draw a clock");

  // Fenced SVG extraction + largest wins + <script> stripping.
  const fenced = [
    "Here is a tiny icon <svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='3'/></svg>",
    "```svg",
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500">',
    "  <defs><linearGradient id='g'></linearGradient></defs>",
    "  <style>@keyframes spin { to { transform: rotate(360deg); } }</style>",
    '  <circle cx="400" cy="250" r="60" fill="url(#g)"/>',
    '  <path d="M10 10 L50 50"><animateTransform attributeName="transform" type="rotate" dur="2s"/></path>',
    "  <script>alert(1)</script>",
    "</svg>",
    "```",
  ].join("\n");
  const res = extractSvgResult(fenced);
  assert.equal(res.metrics.svgStatus, "ok");
  assert.equal(res.metrics.validXml, true);
  assert.equal(res.metrics.hasViewBox, true);
  assert.equal(res.metrics.hasAnimation, true);
  assert.equal(res.metrics.animationCount, 2);
  assert.equal(res.metrics.elementCount, 2);
  assert.equal(res.metrics.gradientFilterCount, 1);
  assert.equal(res.metrics.hadScriptTag, true);
  assert.ok(!res.svg.includes("<script"));

  // Static SVG vs truncated vs missing.
  const staticRes = extractSvgResult('<svg viewBox="0 0 100 100"><rect width="10" height="10"/></svg>');
  assert.equal(staticRes.metrics.svgStatus, "ok");
  assert.equal(staticRes.metrics.validXml, true);
  assert.equal(staticRes.metrics.hasAnimation, false);

  const truncRes = extractSvgResult('```svg\n<svg viewBox="0 0 800 500"><circle cx="10" cy="10" r="5"/>');
  assert.equal(truncRes.metrics.svgStatus, "truncated");
  assert.equal(truncRes.svg, "");

  const missingRes = extractSvgResult("Sorry, I cannot draw that.");
  assert.equal(missingRes.metrics.svgStatus, "missing");
  assert.equal(missingRes.svg, "");
});

test("IqBenchService helpers: Codex MCP parser, Claude profile dir, and Agy permissionMode isolation", async (t) => {
  const sampleToml = [
    "[mcp_servers]",
    "# [mcp_servers.commented_out]",
    "[mcp_servers.node_repl]",
    'command = "node"',
    "[mcp_servers.node_repl.env]",
    'NODE_ENV = "test"',
    '[mcp_servers."custom-mcp"]',
    'command = "echo"',
    "[mcp_servers.'single_quoted'.env]",
    'FOO = "bar"',
    "[mcp_servers.computer-use]",
    "enabled = false",
  ].join("\n");
  assert.deepEqual(extractCodexMcpServerNames(sampleToml), [
    "node_repl",
    '"custom-mcp"',
    "'single_quoted'",
    "computer-use",
  ]);

  assert.equal(
    resolveClaudeProfileConfigDir({
      home: "/tmp/shared-claude",
      cliDir: "/tmp/legacy-cli",
      dedicatedCliConfigDir: "/tmp/ded-cli",
      cliConfigDir: "/tmp/preferred-cli",
    }),
    "/tmp/preferred-cli",
  );
  assert.equal(
    resolveClaudeProfileConfigDir({
      home: "/tmp/shared-claude",
      dedicatedCliConfigDir: "/tmp/ded-cli",
    }),
    "/tmp/ded-cli",
  );
  assert.equal(resolveClaudeProfileConfigDir({ home: "/tmp/shared-claude" }), "/tmp/shared-claude");
  assert.equal(resolveClaudeProfileConfigDir(null), "");

  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-perm-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const startCalls = [];
  const subscribers = new Set();
  const fakeHub = {
    subscribeRawEvents(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    async startThread(opts) {
      startCalls.push(opts);
      const rawId = `raw-${startCalls.length}`;
      const threadId = `${opts.provider}:${opts.profileId}:${rawId}`;
      setTimeout(() => {
        for (const fn of subscribers) {
          fn({
            type: "turn_completed",
            threadId,
            status: "completed",
            lastAgentMessage: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><circle cx="10" cy="10" r="5"/></svg>',
          });
        }
      }, 15);
      return { thread: { id: threadId, rawId } };
    },
    async archiveThreads() {},
    getProvider() { return null; },
  };

  const completedEvents = [];
  const svc = new IqBenchService({
    hub: fakeHub,
    dataDir,
    onEvent: (ev) => {
      if (ev.kind === "run_completed") completedEvents.push(ev);
    },
  });
  const started = await svc.startRun({
    promptId: "analog-clock",
    targets: [
      { provider: "antigravity", profileId: "desktop", model: "gemini-pro-orchestrator" },
      { provider: "qoder", profileId: "default", model: "auto" },
      { provider: "grok", profileId: "default", model: "grok-4" },
    ],
  });
  await waitFor(() => completedEvents.find((e) => e.run?.id === started.run.id));

  const agyCall = startCalls.find((c) => c.provider === "antigravity");
  const qoderCall = startCalls.find((c) => c.provider === "qoder");
  const grokCall = startCalls.find((c) => c.provider === "grok");
  assert.equal(agyCall?.permissionMode, "safe");
  assert.equal(agyCall?.internal, true);
  assert.equal(agyCall?.memoryBrief, false);
  assert.equal(qoderCall?.permissionMode, "plan");
  assert.equal(grokCall?.permissionMode, "plan");
  await svc.close();
});

test("IqBenchService: multi-model concurrency, rating persistence, retry, cancel, and deletion", async (t) => {
  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-svc-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const fakeHub = {
    async listProvidersAndProfiles() {
      return {
        profiles: [
          { key: "codex:default", provider: "codex", id: "default", label: "Codex 主号", installed: true, health: { status: "healthy" } },
          { key: "claude:work", provider: "claude", id: "work", label: "Claude 工作", installed: true, health: { status: "healthy" } },
        ],
      };
    },
    async listModels({ provider, profileId }) {
      if (provider === "codex") {
        return { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true }, { id: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" }], provider, profileId };
      }
      return { data: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5", isDefault: true }], provider, profileId };
    },
  };

  const events = [];
  const dispatchedEfforts = [];
  let failOnceModel = "gpt-6.1-terra";
  const svc = new IqBenchService({
    hub: fakeHub,
    dataDir,
    onEvent: (ev) => events.push(ev),
    runTargetImpl: async ({ model, effort, onProgress, signal }) => {
      dispatchedEfforts.push({ model, effort });
      onProgress({ phase: "生成中", charCount: 24, ttftMs: 12 });
      if (model === "slow-model") {
        await new Promise((_, rej) => {
          const timer = setTimeout(() => rej(new Error("timeout")), 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            rej(Object.assign(new Error("测评已取消"), { aborted: true }));
          }, { once: true });
        });
      }
      if (model === failOnceModel) {
        failOnceModel = "";
        throw new Error("模拟偶发失败");
      }
      return {
        rawText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><style>@keyframes a{to{opacity:.5}}</style><circle cx="400" cy="250" r="50" style="animation:a 1s infinite"/></svg>`,
        ttftMs: 18,
        durationMs: 250,
        usage: { inputTokens: 120, outputTokens: 80 },
      };
    },
  });

  const catalog = await svc.getCatalog();
  assert.equal(catalog.prompts.length, 10);
  assert.equal(catalog.defaults.timeoutMs, 600_000);
  assert.equal(catalog.modelsByProfileKey["codex:default"].length, 2);

  // Start a blind run with 3 targets (2 models on same Codex profile + 1 Claude profile).
  const started = await svc.startRun({
    promptId: "pelican-bicycle",
    blindMode: true,
    concurrency: 2,
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex 主号", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      { provider: "codex", profileId: "default", profileLabel: "Codex 主号", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" },
      { provider: "claude", profileId: "work", profileLabel: "Claude 工作", model: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
    ],
  });
  assert.equal(started.ok, true);
  assert.equal(started.run.blindMode, true);
  assert.equal(started.run.blindRevealed, false);
  assert.equal(started.run.items.length, 3);

  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === started.run.id));
  let run = await svc.getRun(started.run.id);
  assert.equal(run.status, "partial");
  const failedItem = run.items.find((i) => i.model === "gpt-6.1-terra");
  assert.equal(failedItem.status, "failed");

  // Retry failed item -> succeeds cleanly.
  await svc.retryItem(run.id, failedItem.id);
  await waitFor(() => events.filter((e) => e.kind === "run_completed" && e.run?.id === run.id).length >= 2);
  run = await svc.getRun(run.id);
  assert.equal(run.status, "completed");
  assert.ok(run.items.every((i) => i.status === "completed" && i.metrics?.svgStatus === "ok"));

  // Rate & reveal.
  const firstItem = run.items[0];
  await svc.rateItem(run.id, firstItem.id, {
    rating: 5,
    checkedCriteria: [run.promptChecklist[0]],
    note: "车轮和踏板衔接丝滑",
  });
  await svc.revealRun(run.id);

  // Reload from disk with a fresh service instance.
  const svc2 = new IqBenchService({ hub: fakeHub, dataDir });
  const reloaded = await svc2.getRun(run.id);
  assert.equal(reloaded.blindRevealed, true);
  assert.equal(reloaded.items[0].rating, 5);
  assert.equal(reloaded.items[0].note, "车轮和踏板衔接丝滑");
  assert.deepEqual(reloaded.items[0].checkedCriteria, [run.promptChecklist[0]]);
  await svc2.close();

  // Same model at two different thinking efforts (low vs xhigh) executes both distinctly.
  const multiEffortStart = await svc.startRun({
    promptId: "analog-clock",
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex 主号", model: "gpt-6.2-sol", effort: "low" },
      { provider: "codex", profileId: "default", profileLabel: "Codex 主号", model: "gpt-6.2-sol", effort: "xhigh" },
    ],
  });
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === multiEffortStart.run.id));
  const multiEffortRun = await svc.getRun(multiEffortStart.run.id);
  assert.equal(multiEffortRun.items.length, 2);
  assert.deepEqual(multiEffortRun.items.map((i) => i.effort).sort(), ["low", "xhigh"]);
  assert.ok(dispatchedEfforts.some((d) => d.model === "gpt-6.2-sol" && d.effort === "low"));
  assert.ok(dispatchedEfforts.some((d) => d.model === "gpt-6.2-sol" && d.effort === "xhigh"));

  // Cancel test.
  const slowStart = await svc.startRun({
    promptId: "analog-clock",
    targets: [{ provider: "codex", profileId: "default", model: "slow-model" }],
  });
  await waitFor(() => events.find((e) => e.kind === "item_updated" && e.runId === slowStart.run.id));
  const cancelled = await svc.cancelRun(slowStart.run.id);
  assert.equal(cancelled.run.status, "cancelled");
  assert.equal(cancelled.run.items[0].status, "cancelled");

  await svc.deleteRun(run.id);
  const remaining = await svc.listRuns();
  assert.ok(!remaining.some((r) => r.id === run.id));
  await svc.close();
});

test("HTTP + SSE end-to-end across Mock Codex (multi-model), Claude, Antigravity, and Qoder without leaking threads", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-iq-e2e-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex");
  const claudeDir = resolve(root, "claude");
  const agyDir = resolve(root, "agy-cli");
  const qoderDir = resolve(root, "qoder");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(claudeDir, { recursive: true }),
    mkdir(resolve(claudeDir, "projects"), { recursive: true }),
    mkdir(agyDir, { recursive: true }),
    mkdir(qoderDir, { recursive: true }),
    chmod(MOCK_CODEX_BIN, 0o755),
    chmod(MOCK_CLAUDE_BIN, 0o755),
    chmod(MOCK_AGY_BIN, 0o755),
    chmod(MOCK_QODER_BIN, 0o755),
  ]);
  await writeFile(
    resolve(codexHome, "config.toml"),
    [
      "[mcp_servers]",
      "[mcp_servers.node_repl]",
      'command = "node"',
      "[mcp_servers.node_repl.env]",
      'FOO = "bar"',
      '[mcp_servers."custom-mcp"]',
      'command = "echo"',
      "",
    ].join("\n"),
    "utf8",
  );
  let srv = null;
  let sse = null;
  let sseCheck = null;
  t.after(async () => {
    await sseCheck?.close().catch(() => {});
    await sse?.close().catch(() => {});
    await srv?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    dataDir,
    env: {
      ...process.env,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      HOME: root,
      USERPROFILE: root,
      AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      QODER_BIN: MOCK_QODER_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex 测试", home: codexHome }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 测试", home: claudeDir }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Antigravity 测试", home: agyDir, profileType: "cli" }]),
      AGENT_CONTROL_QODER_CONFIG_DIR: qoderDir,
    },
  });
  await srv.start();

  sse = await openSseReader(`${srv.url}/api/events`);
  await waitFor(() => sse.events.find((e) => e.event === "ready"));

  const catalogRes = await jsonReq(srv.url, "/api/iq-bench/catalog");
  assert.equal(catalogRes.status, 200);
  assert.equal(catalogRes.data.prompts.length, 10);
  assert.ok(catalogRes.data.profiles.some((p) => p.provider === "codex"));
  assert.ok(catalogRes.data.profiles.some((p) => p.provider === "claude"));
  assert.ok(catalogRes.data.profiles.some((p) => p.provider === "antigravity"));
  assert.ok(catalogRes.data.profiles.some((p) => p.provider === "qoder"));

  const threadsBefore = await jsonReq(srv.url, "/api/threads");
  assert.equal(threadsBefore.status, 200);
  const beforeIds = new Set(threadsBefore.data.threads.map((th) => th.id));

  const startRes = await jsonReq(srv.url, "/api/iq-bench/runs", {
    method: "POST",
    body: {
      promptId: "bouncing-hexagon",
      blindMode: true,
      concurrency: 4,
      targets: [
        { provider: "codex", profileId: "default", profileLabel: "Codex 测试", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        { provider: "codex", profileId: "default", profileLabel: "Codex 测试", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" },
        { provider: "claude", profileId: "default", profileLabel: "Claude 测试", model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" },
        { provider: "antigravity", profileId: "cli", profileLabel: "Antigravity 测试", model: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
        { provider: "qoder", profileId: "default", profileLabel: "Qoder 测试", model: "auto", displayName: "Auto" },
      ],
    },
  });
  assert.equal(startRes.status, 201);
  const runId = startRes.data.run.id;

  const doneEvt = await waitFor(
    () => sse.events.find((e) => e.event === "iq_bench_event" && e.data?.kind === "run_completed" && e.data?.run?.id === runId),
    15_000,
  );
  assert.equal(doneEvt.data.run.status, "completed");
  assert.equal(doneEvt.data.run.items.length, 5);
  for (const item of doneEvt.data.run.items) {
    assert.equal(item.status, "completed", `expected ${item.provider}:${item.model} completed, got ${item.error}`);
    assert.equal(item.metrics?.svgStatus, "ok");
    assert.equal(item.metrics?.validXml, true);
    assert.equal(item.metrics?.hasAnimation, true);
    assert.ok(item.svg.includes("<svg"));
  }

  const codexInvocationsRaw = await readFile(resolve(codexHome, ".mock-exec-invocations.jsonl"), "utf8");
  const codexInvocations = codexInvocationsRaw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(codexInvocations.length, 2);
  for (const inv of codexInvocations) {
    assert.ok(inv.configs.includes("features.plugins=false"), `missing features.plugins=false: ${JSON.stringify(inv.configs)}`);
    assert.ok(inv.configs.includes("notify=[]"), `missing notify=[]: ${JSON.stringify(inv.configs)}`);
    assert.ok(inv.configs.includes("mcp_servers.node_repl.enabled=false"), `missing node_repl disable: ${JSON.stringify(inv.configs)}`);
    assert.ok(inv.configs.includes('mcp_servers."custom-mcp".enabled=false'), `missing custom-mcp disable: ${JSON.stringify(inv.configs)}`);
  }

  // Ensure internal worker threads NEVER leak into visible user thread list.
  const threadsAfter = await jsonReq(srv.url, "/api/threads");
  assert.equal(threadsAfter.status, 200);
  const leaked = threadsAfter.data.threads.filter((th) => !beforeIds.has(th.id));
  assert.equal(leaked.length, 0, `unexpected leaked threads: ${JSON.stringify(leaked)}`);

  // Rate & reveal & delete over HTTP.
  const rateRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}/rate`, {
    method: "POST",
    body: { itemId: doneEvt.data.run.items[0].id, rating: 4, note: "六边形旋转平滑" },
  });
  assert.equal(rateRes.status, 200);
  assert.equal(rateRes.data.run.items[0].rating, 4);

  const revealRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}/reveal`, { method: "POST", body: {} });
  assert.equal(revealRes.status, 200);
  assert.equal(revealRes.data.run.blindRevealed, true);

  const listRes = await jsonReq(srv.url, "/api/iq-bench/runs");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.runs.length, 1);
  assert.equal(listRes.data.runs[0].items[0].svg, undefined);

  const delRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);

  // Verify Antigravity tool/permission requests on iq-bench-worker internal threads
  // are auto-declined without queueing into #pendingRequests.
  const permStart = await jsonReq(srv.url, "/api/iq-bench/runs", {
    method: "POST",
    body: {
      customPrompt: '[AGY_PERMISSION] viewBox="0 0 800 500"',
      title: "AGY 权限自动拒绝测试",
      targets: [
        { provider: "antigravity", profileId: "cli", profileLabel: "Antigravity 测试", model: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
      ],
    },
  });
  assert.equal(permStart.status, 201);
  const permRunId = permStart.data.run.id;
  const permDone = await waitFor(
    () => sse.events.find((e) => e.event === "iq_bench_event" && e.data?.kind === "run_completed" && e.data?.run?.id === permRunId),
    10_000,
  );
  assert.equal(permDone.data.run.status, "completed");
  assert.ok(permDone.data.run.items[0].rawText.includes("Antigravity 授权结果: reject_once"));
  assert.equal(sse.events.some((e) => e.event === "server_request"), false);

  sseCheck = await openSseReader(`${srv.url}/api/events`);
  const readyCheck = await waitFor(() => sseCheck.events.find((e) => e.event === "ready"));
  assert.deepEqual(readyCheck.data.pendingRequests, []);
  await sseCheck.close();

  await jsonReq(srv.url, `/api/iq-bench/runs/${permRunId}`, { method: "DELETE" });
});

test("Frontend helpers: sandbox CSP/backdrop/pause, multi-select matrix, and monitor button", () => {
  const doc = buildSvgSandboxDoc('<svg viewBox="0 0 800 500"><script>evil()</script><circle cx="1" cy="1" r="1"/></svg>', {
    backdrop: "grid",
    paused: true,
  });
  assert.ok(doc.includes("default-src 'none'; style-src 'unsafe-inline'; img-src data:;"));
  assert.ok(doc.includes("animation-play-state: paused !important"));
  assert.ok(doc.includes("linear-gradient(45deg"));
  assert.ok(!doc.includes("evil()"));

  let targets = [];
  const t1 = { provider: "codex", profileId: "default", profileLabel: "主号", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" };
  const t2 = { provider: "codex", profileId: "default", profileLabel: "主号", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" };
  targets = toggleTargetSelection(targets, t1);
  targets = toggleTargetSelection(targets, t2);
  assert.equal(targets.length, 2);
  assert.equal(buildTargetKey(targets[0]), "codex::default::gpt-6.2-sol::");
  targets = toggleTargetSelection(targets, t1);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].model, "gpt-6.1-terra");

  const flagship = selectFlagshipTargets(
    [
      { key: "codex:a", provider: "codex", id: "a", label: "A", installed: true, health: { status: "healthy" } },
      { key: "claude:b", provider: "claude", id: "b", label: "B", installed: true, health: { status: "healthy" } },
      { key: "codex:c", provider: "codex", id: "c", label: "C", installed: false, health: { status: "unavailable" } },
    ],
    {
      "codex:a": [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", provider: "codex", isDefault: true }],
      "claude:b": [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5", provider: "claude", isDefault: true }],
    },
    {},
    ["codex:a", "claude:b"],
  );
  assert.equal(flagship.length, 2);
  assert.equal(flagship[0].model, "gpt-6.2-sol");
  assert.equal(flagship[1].model, "claude-opus-5-5");

  const barHtml = renderAgentTelemetryBarHtml(
    [{ key: "codex:default", provider: "codex", id: "default", label: "Codex", installed: true }],
    { byProvider: { codex: { runningCount: 0, queuedCount: 0, tokensPerSec: 0 } } },
    { expanded: true },
  );
  assert.ok(barHtml.includes("data-open-iq-bench"));
  assert.ok(barHtml.includes("测智"));

  // Thinking effort helpers: object unpacking, clamping, inline update, same-model contrast duplication.
  const modelWithEfforts = {
    id: "gpt-6.2-sol",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }, "low", { id: "xhigh" }, "medium"],
  };
  assert.deepEqual(resolveModelSupportedEfforts(modelWithEfforts), ["low", "medium", "high", "xhigh"]);
  assert.equal(clampEffortForModel("ultra", modelWithEfforts), "xhigh");
  assert.equal(clampEffortForModel("high", { id: "fixed", supportedReasoningEfforts: [] }), "");
  assert.equal(formatEffortLabel("xhigh"), "超高思考");
  assert.equal(formatEffortLabel("xhigh", { compact: true }), "超高");

  let effTargets = [{ provider: "codex", profileId: "default", profileLabel: "主号", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", effort: "low" }];
  effTargets = updateTargetEffort(effTargets, buildTargetKey(effTargets[0]), "high");
  assert.equal(effTargets[0].effort, "high");
  effTargets = duplicateTargetWithNextEffort(effTargets, buildTargetKey(effTargets[0]), ["low", "medium", "high", "xhigh"]);
  assert.equal(effTargets.length, 2);
  assert.equal(effTargets[1].effort, "xhigh");

  // Antigravity flagship selection must prefer direct Gemini 4 over orchestrator.
  const agyDirect = pickIqBenchDefaultModelForProvider(
    [
      { id: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)", isDefault: true },
      { id: "gemini-4-neon", displayName: "Gemini 4 Neon", isDefault: false },
      { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", isDefault: false },
    ],
    "antigravity",
  );
  assert.equal(agyDirect?.id, "gemini-4-carbon");

  const agyFlagship = selectFlagshipTargets(
    [
      { key: "antigravity:desktop", provider: "antigravity", id: "desktop", label: "Desktop", installed: true, health: { status: "healthy" } },
    ],
    {
      "antigravity:desktop": [
        { id: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)", isDefault: true },
        { id: "gemini-4-neon", displayName: "Gemini 4 Neon", isDefault: false },
      ],
    },
    {},
    ["antigravity:desktop"],
  );
  assert.equal(agyFlagship.length, 1);
  assert.equal(agyFlagship[0].model, "gemini-4-neon");
});

test("Timeout defaults (600s default / 1800s max), concise contract, and standalone share HTML sanitizer", async (t) => {
  assert.ok(SVG_OUTPUT_CONTRACT.includes("Keep internal planning concise"));

  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-timeout-"));
  let service = null;
  t.after(async () => {
    await service?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  const events = [];
  service = new IqBenchService({
    dataDir,
    workerCwd: dataDir,
    onEvent: (evt) => events.push(evt),
    hub: {
      async listProvidersAndProfiles() {
        return { profiles: [], modelsByProvider: {}, modelsByProfileKey: {} };
      },
    },
    runTargetImpl: async () => ({
      rawText: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><circle cx="50" cy="50" r="20"><animate attributeName="r" values="20;30;20" dur="1s" repeatCount="indefinite"/></circle></svg>\n```',
      durationMs: 120,
      ttftMs: 40,
      usage: { inputTokens: 10, outputTokens: 30 },
    }),
  });

  const defaultRun = await service.startRun({
    promptId: "bouncing-hexagon",
    targets: [{ provider: "codex", profileId: "a", profileLabel: "Alpha", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }],
  });
  assert.equal(defaultRun.run.timeoutMs, 600_000);

  const clampedRun = await service.startRun({
    promptId: "bouncing-hexagon",
    timeoutMs: 3_600_000,
    targets: [{ provider: "codex", profileId: "a", profileLabel: "Alpha", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }],
  });
  assert.equal(clampedRun.run.timeoutMs, 1_800_000);
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === defaultRun.run.id));
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === clampedRun.run.id));

  const sampleRun = {
    id: "iq-sample-1",
    promptId: "bouncing-hexagon",
    promptTitle: "旋转六边形内的重力弹球",
    createdAt: Date.now(),
    blindMode: false,
    items: [
      {
        id: "i1",
        provider: "codex",
        profileId: "p1",
        profileLabel: "Personal Secret Alpha",
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        status: "completed",
        durationMs: 1200,
        rating: 5,
        note: "包含 </script><script>alert(1)</script> 注入测试",
        svg: '<svg viewBox="0 0 800 500"><script>bad()</script><circle cx="400" cy="250" r="40"><animate attributeName="r" values="40;60;40" dur="1s" repeatCount="indefinite"/></circle></svg>',
        metrics: { svgStatus: "ok", byteSize: 245, elementCount: 7, animationCount: 3, validXml: true },
      },
      {
        id: "i2",
        provider: "codex",
        profileId: "p2",
        profileLabel: "Work Secret Beta",
        model: "gpt-6.1-terra",
        displayName: "GPT-6.1 Terra",
        status: "completed",
        durationMs: 1800,
        rating: 4,
        svg: '<svg viewBox="0 0 800 500"><rect x="10" y="10" width="50" height="50"/></svg>',
        metrics: { svgStatus: "ok", byteSize: 80, elementCount: 1, animationCount: 0, validXml: true },
      },
    ],
  };

  const maskedSnap = buildIqBenchShareSnapshot(sampleRun, { hideProfileLabels: true });
  assert.equal(maskedSnap.items[0].profileText, "Codex #1");
  assert.equal(maskedSnap.items[1].profileText, "Codex #2");
  assert.equal(maskedSnap.items[0].metrics.elements, 7);
  assert.equal(maskedSnap.items[0].metrics.animations, 3);
  assert.equal(maskedSnap.items[0].metrics.bytes, 245);
  assert.equal(maskedSnap.items[0].metrics.validXml, true);
  assert.ok(!maskedSnap.items[0].svg.includes("<script"));

  const maskedHtml = renderIqBenchShareHtml(sampleRun, { hideProfileLabels: true, theme: "light" });
  assert.ok(!maskedHtml.includes("Personal Secret Alpha"));
  assert.ok(!maskedHtml.includes("Work Secret Beta"));
  assert.ok(!maskedHtml.includes("bad()"));
  assert.ok(maskedHtml.includes("\\u003c/script\\u003e\\u003cscript\\u003ealert(1)"));
  assert.ok(maskedHtml.includes("iqArenaGrid"));
  const inlineScriptMatch = maskedHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(inlineScriptMatch?.[1], "share HTML must include executable script block");
  assert.doesNotMatch(inlineScriptMatch[1], /<\/script/i);
  assert.doesNotThrow(() => new Function(inlineScriptMatch[1]), "share HTML script must parse cleanly");

  const revealedHtml = renderIqBenchShareHtml(sampleRun, { hideProfileLabels: false });
  assert.ok(revealedHtml.includes("Personal Secret Alpha"));
  assert.ok(revealedHtml.includes("Work Secret Beta"));
});

test("HTTP share lifecycle (/iq-share/:token, /apps/iq-bench-share/, export.html, DELETE) and Relay static /iq/:id", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-iq-share-http-"));
  const dataDir = resolve(root, "data");
  const relayDir = resolve(root, "relay");
  const codexHome = resolve(root, "codex-home");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(relayDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    chmod(MOCK_CODEX_BIN, 0o755),
  ]);
  let srv = null;
  let sse = null;
  let relay = null;
  t.after(async () => {
    await sse?.close().catch(() => {});
    await srv?.close().catch(() => {});
    await relay?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    dataDir,
    env: {
      ...process.env,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      HOME: root,
      USERPROFILE: root,
      AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
      CODEX_BIN: MOCK_CODEX_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "HiddenAliasLab", home: codexHome }]),
    },
  });
  await srv.start();

  sse = await openSseReader(`${srv.url}/api/events`);
  await waitFor(() => sse.events.find((e) => e.event === "ready"));

  const started = await jsonReq(srv.url, "/api/iq-bench/runs", {
    method: "POST",
    body: {
      promptId: "bouncing-hexagon",
      targets: [
        { provider: "codex", profileId: "default", profileLabel: "HiddenAliasLab", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      ],
    },
  });
  assert.equal(started.status, 201);
  const runId = started.data.run.id;
  await waitFor(
    () => sse.events.find((e) => e.event === "iq_bench_event" && e.data?.kind === "run_completed" && e.data?.run?.id === runId),
    10_000,
  );

  // Publish host-level share link with hidden profile alias.
  const shareRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}/share`, {
    method: "POST",
    body: { hideProfileLabels: true, backdrop: "grid" },
  });
  assert.equal(shareRes.status, 200);
  const runToken = shareRes.data.share?.runToken;
  assert.ok(runToken);
  assert.ok(shareRes.data.share.url.includes(`/iq-share/${runToken}`));

  const pubResp = await fetch(new URL(`/iq-share/${runToken}`, srv.url));
  assert.equal(pubResp.status, 200);
  assert.match(pubResp.headers.get("content-type") || "", /text\/html/);
  const pubCsp = pubResp.headers.get("content-security-policy") || "";
  assert.match(pubCsp, /\bsandbox\b/);
  assert.match(pubCsp, /\ballow-scripts\b/);
  assert.doesNotMatch(pubCsp, /\ballow-same-origin\b/);
  assert.equal(pubResp.headers.get("x-content-type-options"), "nosniff");
  assert.equal(pubResp.headers.get("referrer-policy"), "no-referrer");
  const pubHtml = await pubResp.text();
  assert.ok(pubHtml.includes("iqArenaGrid"));
  assert.ok(!pubHtml.includes("HiddenAliasLab"));

  const appFallbackOk = await fetch(new URL(`/apps/iq-bench-share/?t=${encodeURIComponent(runToken)}`, srv.url));
  assert.equal(appFallbackOk.status, 200);
  const appFallbackBad = await fetch(new URL("/apps/iq-bench-share/?t=invalid-token", srv.url));
  assert.equal(appFallbackBad.status, 404);

  const exportResp = await fetch(new URL(`/api/iq-bench/runs/${runId}/export.html?hideProfiles=0&backdrop=light`, srv.url));
  assert.equal(exportResp.status, 200);
  assert.match(exportResp.headers.get("content-disposition") || "", /attachment;/);
  const exportHtml = await exportResp.text();
  assert.ok(exportHtml.includes("HiddenAliasLab"));

  // Revoking share immediately returns 404 on /iq-share/:token.
  const revokeRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}/share`, { method: "DELETE" });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await fetch(new URL(`/iq-share/${runToken}`, srv.url));
  assert.equal(afterRevoke.status, 404);

  // Verify Relay /relay/iq-shares + GET /iq/:shareId + /revoke persistence lifecycle.
  relay = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    relayKey: "test-relay-key",
    dataPath: resolve(relayDir, "relay-state.json"),
  });
  await relay.start();

  const invRes = await fetch(new URL("/admin/invites", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-relay-key": "test-relay-key" },
    body: JSON.stringify({ label: "Test Host" }),
  });
  assert.equal(invRes.status, 201);
  const invData = await invRes.json();

  const regRes = await fetch(new URL("/relay/register", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteCode: invData.inviteCode, label: "Test Host" }),
  });
  assert.equal(regRes.status, 200);
  const { instanceId, hostSecret } = await regRes.json();

  const badAuth = await fetch(new URL("/relay/iq-shares", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-host-secret": "wrong" },
    body: JSON.stringify({ instanceId, html: pubHtml }),
  });
  assert.equal(badAuth.status, 403);

  const tooBig = await fetch(new URL("/relay/iq-shares", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-host-secret": hostSecret },
    body: JSON.stringify({ instanceId, html: `<html>${"x".repeat(520 * 1024)}</html>` }),
  });
  assert.equal(tooBig.status, 413);

  const pubRelayRes = await fetch(new URL("/relay/iq-shares", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-host-secret": hostSecret },
    body: JSON.stringify({ instanceId, title: "Demo Bench", html: pubHtml }),
  });
  assert.equal(pubRelayRes.status, 201);
  const { shareId, shareUrl } = await pubRelayRes.json();
  assert.ok(shareId);

  const savedDiskHtml = await readFile(resolve(relayDir, "iq-shares", `${shareId}.html`), "utf8");
  assert.equal(savedDiskHtml, pubHtml);

  const fetchRelayPage = await fetch(shareUrl);
  assert.equal(fetchRelayPage.status, 200);
  const relayCsp = fetchRelayPage.headers.get("content-security-policy") || "";
  assert.match(relayCsp, /\bsandbox\b/);
  assert.match(relayCsp, /\ballow-scripts\b/);
  assert.doesNotMatch(relayCsp, /\ballow-same-origin\b/);
  assert.equal(fetchRelayPage.headers.get("x-content-type-options"), "nosniff");
  assert.equal(fetchRelayPage.headers.get("referrer-policy"), "no-referrer");
  assert.equal(await fetchRelayPage.text(), pubHtml);

  const revRelayRes = await fetch(new URL("/relay/iq-shares/revoke", relay.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-host-secret": hostSecret },
    body: JSON.stringify({ instanceId, shareId }),
  });
  assert.equal(revRelayRes.status, 200);

  const goneRelayPage = await fetch(shareUrl);
  assert.equal(goneRelayPage.status, 404);
  const goneText = await goneRelayPage.text();
  assert.ok(goneText.includes("不存在或已被撤销"));
});

test("Frontend resolveNextAddableEffort smartly picks next unused effort", () => {
  const base = { provider: "codex", profileId: "default", model: "gpt-6.2-sol" };
  const supported = ["low", "medium", "high", "xhigh"];
  assert.equal(resolveNextAddableEffort(new Set(), [], base, supported), "");

  const existingDefault = new Set(["codex::default::gpt-6.2-sol::"]);
  assert.equal(resolveNextAddableEffort(existingDefault, [], base, supported), "xhigh");

  const draft = [{ ...base, effort: "xhigh" }];
  assert.equal(resolveNextAddableEffort(existingDefault, draft, base, supported), "low");

  const allDrafts = [
    { ...base, effort: "low" },
    { ...base, effort: "medium" },
    { ...base, effort: "high" },
    { ...base, effort: "xhigh" },
  ];
  assert.equal(resolveNextAddableEffort(existingDefault, allDrafts, base, supported), null);

  // Model without reasoning effort options cannot be duplicated once "" is taken.
  assert.equal(resolveNextAddableEffort(existingDefault, [], base, []), null);
});

test("IqBenchService addTargets: appends to running/completed/cancelled runs, deduplicates, preserves blind labels", async (t) => {
  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-add-targets-"));
  let service = null;
  t.after(async () => {
    await service?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  const events = [];
  const promptsSeen = [];
  let holdSlow = null;

  service = new IqBenchService({
    dataDir,
    workerCwd: dataDir,
    onEvent: (evt) => events.push(evt),
    hub: {
      async listProvidersAndProfiles() {
        return { profiles: [], modelsByProvider: {}, modelsByProfileKey: {} };
      },
    },
    runTargetImpl: async ({ model, prompt, signal }) => {
      promptsSeen.push({ model, prompt });
      if (model === "slow-model") {
        await new Promise((resolveWait, rejectWait) => {
          holdSlow = resolveWait;
          signal?.addEventListener("abort", () => rejectWait(Object.assign(new Error("aborted"), { aborted: true })), { once: true });
        });
      }
      return {
        rawText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><circle cx="400" cy="250" r="30"><animate attributeName="r" values="30;50;30" dur="1s" repeatCount="indefinite"/></circle></svg>`,
        durationMs: 90,
        ttftMs: 25,
        usage: { inputTokens: 20, outputTokens: 40 },
      };
    },
  });

  const started = await service.startRun({
    promptId: "bouncing-hexagon",
    blindMode: true,
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
    ],
  });
  const runId = started.run.id;
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === runId));
  const initialSvg = (await service.getRun(runId)).items[0].svg;
  const initialFullPrompt = (await service.getRun(runId)).fullPrompt;

  // Adding same model with default "" (duplicate) + "xhigh" (new effort) + Claude new model.
  const addedRes = await service.addTargets(runId, {
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", effort: "" },
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", effort: "xhigh" },
      { provider: "claude", profileId: "work", profileLabel: "Claude B", model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" },
    ],
  });
  assert.equal(addedRes.ok, true);
  assert.equal(addedRes.addedItems.length, 2);
  assert.ok(events.some((e) => e.kind === "items_added" && e.runId === runId && e.items.length === 2));

  await waitFor(() => events.filter((e) => e.kind === "run_completed" && e.run?.id === runId).length >= 2);
  const runAfter = await service.getRun(runId);
  assert.equal(runAfter.items.length, 3);
  assert.equal(runAfter.items[0].svg, initialSvg);
  for (const item of runAfter.items) {
    assert.equal(item.status, "completed");
    assert.equal(item.metrics?.svgStatus, "ok");
  }
  const blindSet = new Set(runAfter.items.map((i) => i.blindLabel));
  assert.equal(blindSet.size, 3);
  assert.equal(new Set(promptsSeen.map((p) => p.prompt)).size, 1);
  assert.equal(promptsSeen[0].prompt, initialFullPrompt);

  await assert.rejects(
    () => service.addTargets(runId, {
      targets: [{ provider: "claude", profileId: "work", model: "claude-sonnet-5-5", effort: "" }],
    }),
    (err) => err?.status === 400,
  );

  // Verify fresh AbortController recovery after a run was previously cancelled.
  const run2 = await service.startRun({
    promptId: "bouncing-hexagon",
    targets: [{ provider: "codex", profileId: "default", profileLabel: "Codex A", model: "slow-model", displayName: "Slow Model" }],
  });
  await waitFor(() => holdSlow !== null);
  await service.cancelRun(run2.run.id);
  const cancelledRun = await service.getRun(run2.run.id);
  assert.equal(cancelledRun.status, "cancelled");

  const recovered = await service.addTargets(run2.run.id, {
    targets: [{ provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }],
  });
  assert.equal(recovered.addedItems.length, 1);
  await waitFor(() => events.filter((e) => e.kind === "run_completed" && e.run?.id === run2.run.id).length >= 2);
  const run2Final = await service.getRun(run2.run.id);
  assert.equal(run2Final.items[1].status, "completed");
  assert.equal(run2Final.items[1].metrics?.svgStatus, "ok");
});

test("HTTP + SSE end-to-end: add-targets adds models mid-run on Mock CLIs without leaking threads", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-iq-add-http-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex-home");
  const claudeDir = resolve(root, "claude-dir");
  const agyDir = resolve(root, "agy-dir");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(resolve(claudeDir, "projects"), { recursive: true }),
    mkdir(agyDir, { recursive: true }),
    chmod(MOCK_CODEX_BIN, 0o755),
    chmod(MOCK_CLAUDE_BIN, 0o755),
    chmod(MOCK_AGY_BIN, 0o755),
  ]);
  let srv = null;
  let sse = null;
  t.after(async () => {
    await sse?.close().catch(() => {});
    await srv?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    dataDir,
    env: {
      ...process.env,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      HOME: root,
      USERPROFILE: root,
      AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
      CODEX_BIN: MOCK_CODEX_BIN,
      CLAUDE_BIN: MOCK_CLAUDE_BIN,
      AGY_BIN: MOCK_AGY_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex Test", home: codexHome }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude Test", home: claudeDir }]),
      AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Agy Test", home: agyDir, profileType: "cli" }]),
    },
  });
  await srv.start();

  const threadsBefore = await jsonReq(srv.url, "/api/threads");
  const beforeIds = new Set(threadsBefore.data.threads.map((th) => th.id));

  sse = await openSseReader(`${srv.url}/api/events`);
  await waitFor(() => sse.events.find((e) => e.event === "ready"));

  const startRes = await jsonReq(srv.url, "/api/iq-bench/runs", {
    method: "POST",
    body: {
      promptId: "bouncing-hexagon",
      concurrency: 3,
      targets: [
        { provider: "codex", profileId: "default", profileLabel: "Codex Test", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      ],
    },
  });
  assert.equal(startRes.status, 201);
  const runId = startRes.data.run.id;

  const addRes = await jsonReq(srv.url, `/api/iq-bench/runs/${runId}/add-targets`, {
    method: "POST",
    body: {
      targets: [
        { provider: "claude", profileId: "default", profileLabel: "Claude Test", model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" },
        { provider: "antigravity", profileId: "cli", profileLabel: "Agy Test", model: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
      ],
    },
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.data.addedItems.length, 2);

  await waitFor(
    () => sse.events.find((e) => e.event === "iq_bench_event" && e.data?.kind === "items_added" && e.data?.runId === runId),
    10_000,
  );
  const completedRunEvt = await waitFor(
    () => sse.events.find(
      (e) => e.event === "iq_bench_event"
        && e.data?.kind === "run_completed"
        && e.data?.run?.id === runId
        && (e.data?.run?.items?.length || 0) === 3
        && e.data.run.items.every((i) => !["queued", "running"].includes(i.status)),
    ),
    15_000,
  );
  assert.equal(completedRunEvt.data.run.status, "completed");
  for (const item of completedRunEvt.data.run.items) {
    assert.equal(item.status, "completed", `expected ${item.provider}:${item.model} completed, got ${item.error}`);
    assert.equal(item.metrics?.svgStatus, "ok");
  }

  const threadsAfter = await jsonReq(srv.url, "/api/threads");
  assert.equal(threadsAfter.data.threads.filter((th) => !beforeIds.has(th.id)).length, 0);
});

test("Heavy planning model detection & global direct-model fallback", () => {
  assert.equal(isHeavyPlanningModel("gemini-pro-orchestrator"), true);
  assert.equal(isHeavyPlanningModel("gemini-pro-orchestrator-neon"), true);
  assert.equal(isHeavyPlanningModel({ id: "custom", displayName: "Orchestrator (Carbon)" }), true);
  assert.equal(isHeavyPlanningModel("deep-research"), true);
  assert.equal(isHeavyPlanningModel("o3-pro"), true);
  assert.equal(isHeavyPlanningModel("gemini-4-carbon"), false);
  assert.equal(isHeavyPlanningModel("gpt-6.2-sol"), false);
  assert.equal(isHeavyPlanningModel("claude-sonnet-5-5"), false);

  const nonHeavy = pickIqBenchDefaultModelForProvider(
    [
      { id: "o3-pro", displayName: "o3-pro", isDefault: true },
      { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false },
    ],
    "openai",
  );
  assert.equal(nonHeavy?.id, "gpt-6.2-sol");
});

test("IqBenchService replaceItemTarget & HTTP /replace-item swap failed slot cleanly", async (t) => {
  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-replace-"));
  let service = null;
  t.after(async () => {
    await service?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  const events = [];
  const dispatched = [];
  let releaseRunning = null;

  service = new IqBenchService({
    dataDir,
    workerCwd: dataDir,
    onEvent: (evt) => events.push(evt),
    hub: {
      async listProvidersAndProfiles() {
        return { profiles: [], modelsByProvider: {}, modelsByProfileKey: {} };
      },
    },
    runTargetImpl: async ({ model, prompt, signal }) => {
      dispatched.push({ model, prompt });
      if (model === "fail-model") {
        throw new Error("模拟超时失败");
      }
      if (model === "hold-running") {
        await new Promise((resolveWait, rejectWait) => {
          releaseRunning = resolveWait;
          signal?.addEventListener("abort", () => rejectWait(Object.assign(new Error("aborted"), { aborted: true })), { once: true });
        });
      }
      return {
        rawText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><rect x="20" y="20" width="80" height="80"><animate attributeName="x" values="20;200;20" dur="1s" repeatCount="indefinite"/></rect></svg>`,
        durationMs: 80,
        ttftMs: 20,
        usage: { inputTokens: 10, outputTokens: 20 },
      };
    },
  });

  const started = await service.startRun({
    promptId: "bouncing-hexagon",
    blindMode: true,
    timeoutMs: 900_000,
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      { provider: "antigravity", profileId: "desktop", profileLabel: "Desktop", model: "fail-model", displayName: "Fail Model" },
      { provider: "claude", profileId: "work", profileLabel: "Claude B", model: "hold-running", displayName: "Hold Running" },
    ],
  });
  const runId = started.run.id;
  await waitFor(() => {
    const r = events.filter((e) => e.kind === "item_completed" && e.runId === runId);
    return r.some((e) => e.item?.model === "fail-model") && releaseRunning !== null;
  });

  const midRun = await service.getRun(runId);
  const failedItem = midRun.items.find((i) => i.model === "fail-model");
  const runningItem = midRun.items.find((i) => i.model === "hold-running");
  assert.equal(failedItem.status, "failed");

  // Running slot cannot be replaced until stopped.
  await assert.rejects(
    () => service.replaceItemTarget(runId, runningItem.id, { provider: "codex", profileId: "default", model: "gpt-6.1-terra" }),
    (err) => err?.status === 409,
  );

  // Colliding target already on another slot returns 400.
  await assert.rejects(
    () => service.replaceItemTarget(runId, failedItem.id, { provider: "codex", profileId: "default", model: "gpt-6.2-sol" }),
    (err) => err?.status === 400,
  );

  const origId = failedItem.id;
  const origBlind = failedItem.blindLabel;
  const origPrompt = midRun.fullPrompt;

  releaseRunning();
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === runId));

  const replaced = await service.replaceItemTarget(runId, origId, {
    provider: "antigravity",
    profileId: "desktop",
    profileLabel: "Desktop",
    model: "gemini-4-carbon",
    displayName: "Gemini 4 Carbon",
    effort: "high",
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.item.id, origId);
  assert.equal(replaced.item.blindLabel, origBlind);
  assert.equal(replaced.item.model, "gemini-4-carbon");
  assert.equal(replaced.item.error, "");
  assert.equal(replaced.run.timeoutMs, 600_000);
  assert.ok(events.some((e) => e.kind === "item_updated" && e.runId === runId && e.item?.id === origId && e.item?.model === "gemini-4-carbon"));

  await waitFor(() => events.filter((e) => e.kind === "run_completed" && e.run?.id === runId).length >= 2);
  const finalRun = await service.getRun(runId);
  const updatedSlot = finalRun.items.find((i) => i.id === origId);
  assert.equal(updatedSlot.status, "completed");
  assert.equal(updatedSlot.metrics?.svgStatus, "ok");
  assert.equal(dispatched.find((d) => d.model === "gemini-4-carbon")?.prompt, origPrompt);

  // Verify HTTP POST /api/iq-bench/runs/:id/replace-item route end-to-end.
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-iq-replace-http-"));
  const httpDataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex-home");
  await Promise.all([
    mkdir(httpDataDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    chmod(MOCK_CODEX_BIN, 0o755),
  ]);
  let httpSrv = null;
  let httpSse = null;
  t.after(async () => {
    await httpSse?.close().catch(() => {});
    await httpSrv?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  httpSrv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    dataDir: httpDataDir,
    env: {
      ...process.env,
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      HOME: root,
      USERPROFILE: root,
      AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
      CODEX_BIN: MOCK_CODEX_BIN,
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", label: "Codex Test", home: codexHome }]),
    },
  });
  await httpSrv.start();

  httpSse = await openSseReader(`${httpSrv.url}/api/events`);
  await waitFor(() => httpSse.events.find((e) => e.event === "ready"));

  const httpStart = await jsonReq(httpSrv.url, "/api/iq-bench/runs", {
    method: "POST",
    body: {
      promptId: "bouncing-hexagon",
      targets: [
        { provider: "codex", profileId: "default", profileLabel: "Codex Test", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      ],
    },
  });
  assert.equal(httpStart.status, 201);
  assert.equal(httpStart.data.run.timeoutMs, 600_000);
  const httpRunId = httpStart.data.run.id;
  await waitFor(
    () => httpSse.events.find((e) => e.event === "iq_bench_event" && e.data?.kind === "run_completed" && e.data?.run?.id === httpRunId),
    10_000,
  );

  const slotId = httpStart.data.run.items[0].id;
  const replaceHttpRes = await jsonReq(httpSrv.url, `/api/iq-bench/runs/${httpRunId}/replace-item`, {
    method: "POST",
    body: {
      itemId: slotId,
      target: {
        provider: "codex",
        profileId: "default",
        profileLabel: "Codex Test",
        model: "gpt-6.1-terra",
        displayName: "GPT-6.1 Terra",
      },
    },
  });
  assert.equal(replaceHttpRes.status, 200);
  assert.equal(replaceHttpRes.data.item.model, "gpt-6.1-terra");
  await waitFor(
    () => httpSse.events.filter((e) => e.event === "iq_bench_event" && e.data?.kind === "run_completed" && e.data?.run?.id === httpRunId).length >= 2,
    10_000,
  );
  const finalHttpRun = await jsonReq(httpSrv.url, `/api/iq-bench/runs/${httpRunId}`);
  assert.equal(finalHttpRun.data.run.items[0].model, "gpt-6.1-terra");
  assert.equal(finalHttpRun.data.run.items[0].metrics?.svgStatus, "ok");
});

test("extractCodex/ClaudeDefaultReasoningEffort and IqBenchService effectiveEffort resolution", async (t) => {
  assert.equal(
    extractCodexDefaultReasoningEffort('# model_reasoning_effort = "low"\nmodel_reasoning_effort = "high" # active\n[profiles.fast]\nmodel_reasoning_effort = "low"\n'),
    "high",
  );
  assert.equal(extractCodexDefaultReasoningEffort("model_reasoning_effort = xhigh\n"), "xhigh");
  assert.equal(extractCodexDefaultReasoningEffort("[profiles.fast]\nmodel_reasoning_effort = \"low\"\n"), "");
  assert.equal(extractClaudeDefaultReasoningEffort('{"effortLevel":"High"}'), "high");
  assert.equal(extractClaudeDefaultReasoningEffort("not-json"), "");

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-iq-effort-"));
  const dataDir = resolve(root, "data");
  const codexHome = resolve(root, "codex-home");
  const claudeDir = resolve(root, "claude-dir");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(claudeDir, { recursive: true }),
  ]);
  let svc = null;
  t.after(async () => {
    await svc?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  await writeFile(resolve(codexHome, "config.toml"), 'model_reasoning_effort = "xhigh"\n', "utf8");
  await writeFile(resolve(claudeDir, "settings.json"), '{"effortLevel":"high"}\n', "utf8");

  const fakeHub = {
    async listProvidersAndProfiles() {
      return {
        profiles: [
          { key: "codex:default", provider: "codex", id: "default", label: "Codex A", home: codexHome },
          { key: "claude:work", provider: "claude", id: "work", label: "Claude B", cliConfigDir: claudeDir },
          { key: "antigravity:desktop", provider: "antigravity", id: "desktop", label: "Desktop" },
        ],
      };
    },
    async listModels({ provider, profileId }) {
      if (provider === "antigravity") {
        return { data: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon", defaultReasoningEffort: "medium" }], provider, profileId };
      }
      return { data: [], provider, profileId };
    },
  };

  const events = [];
  svc = new IqBenchService({
    hub: fakeHub,
    dataDir,
    onEvent: (ev) => events.push(ev),
    runTargetImpl: async () => ({
      rawText: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>',
      ttftMs: 10,
      durationMs: 50,
    }),
  });

  const started = await svc.startRun({
    customPrompt: "test effort",
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", effort: "" },
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", effort: "low" },
      { provider: "claude", profileId: "work", profileLabel: "Claude B", model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", effort: "" },
      { provider: "antigravity", profileId: "desktop", profileLabel: "Desktop", model: "gemini-4-neon", displayName: "Gemini 4 Neon", effort: "" },
    ],
  });
  const runId = started.run.id;
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === runId));

  const completedRun = await svc.getRun(runId);
  const byModel = new Map(completedRun.items.map((item) => [item.model, item]));
  assert.equal(byModel.get("gpt-6.2-sol")?.effort, "");
  assert.equal(byModel.get("gpt-6.2-sol")?.effectiveEffort, "xhigh");
  assert.equal(byModel.get("gpt-6.1-terra")?.effort, "low");
  assert.equal(byModel.get("gpt-6.1-terra")?.effectiveEffort, "low");
  assert.equal(byModel.get("claude-sonnet-5-5")?.effort, "");
  assert.equal(byModel.get("claude-sonnet-5-5")?.effectiveEffort, "high");
  assert.equal(byModel.get("gemini-4-neon")?.effort, "");
  assert.equal(byModel.get("gemini-4-neon")?.effectiveEffort, "medium");

  const listed = await svc.listRuns({ limit: 5 });
  assert.equal(listed[0].items.find((i) => i.model === "gpt-6.2-sol")?.effectiveEffort, "xhigh");
});

test("Frontend resolveItemEffortDisplay and Share HTML localized effort pills", () => {
  assert.deepEqual(resolveItemEffortDisplay({ effort: "medium", effectiveEffort: "high" }), {
    label: "中思考",
    isDefault: false,
    title: "指定思考程度：中思考",
  });
  assert.deepEqual(resolveItemEffortDisplay({ effort: "medium" }, { compact: true }), {
    label: "中",
    isDefault: false,
    title: "指定思考程度：中思考",
  });
  assert.deepEqual(resolveItemEffortDisplay({ effort: "", effectiveEffort: "high" }), {
    label: "默认·高思考",
    isDefault: true,
    title: "模型默认思考程度（实际生效：高思考）",
  });
  assert.deepEqual(resolveItemEffortDisplay({ effort: "", effectiveEffort: "high" }, { compact: true }), {
    label: "默认·高",
    isDefault: true,
    title: "模型默认思考程度（实际生效：高思考）",
  });
  assert.deepEqual(resolveItemEffortDisplay({ effort: "", effectiveEffort: "" }), {
    label: "默认思考",
    isDefault: true,
    title: "按模型/实例默认思考程度运行",
  });
  assert.deepEqual(resolveItemEffortDisplay({ effort: "", effectiveEffort: "" }, { compact: true }), {
    label: "默认",
    isDefault: true,
    title: "按模型/实例默认思考程度运行",
  });

  const sampleRun = {
    id: "iq-effort-share",
    promptTitle: "Effort Share Check",
    blindMode: false,
    items: [
      { id: "e1", provider: "codex", profileId: "p1", model: "m1", displayName: "Model One", effort: "medium", status: "completed", svg: "<svg/>", metrics: { svgStatus: "ok" } },
      { id: "e2", provider: "claude", profileId: "p2", model: "m2", displayName: "Model Two", effort: "", effectiveEffort: "high", status: "completed", svg: "<svg/>", metrics: { svgStatus: "ok" } },
      { id: "e3", provider: "antigravity", profileId: "p3", model: "m3", displayName: "Model Three", effort: "", effectiveEffort: "", status: "completed", svg: "<svg/>", metrics: { svgStatus: "ok" } },
    ],
  };

  const snap = buildIqBenchShareSnapshot(sampleRun);
  assert.equal(snap.items[0].effortLabel, "中思考");
  assert.equal(snap.items[0].effortIsDefault, false);
  assert.equal(snap.items[1].effortLabel, "默认·高思考");
  assert.equal(snap.items[1].effortIsDefault, true);
  assert.equal(snap.items[2].effortLabel, "默认思考");
  assert.equal(snap.items[2].effortIsDefault, true);

  const html = renderIqBenchShareHtml(sampleRun);
  assert.ok(html.includes("中思考"));
  assert.ok(html.includes("默认·高思考"));
  assert.ok(html.includes("默认思考"));

  const blindHtml = renderIqBenchShareHtml({ ...sampleRun, blindMode: true, blindRevealed: false });
  assert.ok(blindHtml.includes('effortLabel: ""'));
  assert.ok(blindHtml.includes("head.effortLabel ?"));
});

test("History previewSvg summary and resolveRunPreviewSvg selection order", async (t) => {
  assert.equal(
    resolveRunPreviewSvg({
      previewSvg: "<svg><rect/></svg>",
      items: [{ status: "completed", metrics: { svgStatus: "ok" }, svg: "<svg><circle/></svg>" }],
    }),
    "<svg><rect/></svg>",
  );
  assert.equal(
    resolveRunPreviewSvg({
      items: [
        { status: "failed", svg: "" },
        { status: "completed", metrics: { svgStatus: "truncated" }, svg: "<svg><line/></svg>" },
        { status: "completed", metrics: { svgStatus: "ok" }, svg: "<svg><circle/></svg>" },
      ],
    }),
    "<svg><circle/></svg>",
  );
  assert.equal(
    resolveRunPreviewSvg({
      items: [
        { status: "failed", svg: "" },
        { status: "completed", metrics: { svgStatus: "truncated" }, svg: "<svg><line/></svg>" },
      ],
    }),
    "<svg><line/></svg>",
  );
  assert.equal(resolveRunPreviewSvg({ items: [{ status: "failed", svg: "" }] }), "");

  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-preview-"));
  let svc = null;
  t.after(async () => {
    await svc?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  const firstOkSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="24"/></svg>';
  const events = [];
  svc = new IqBenchService({
    hub: {
      async listProvidersAndProfiles() { return { profiles: [] }; },
      async listModels() { return { data: [] }; },
    },
    dataDir,
    onEvent: (ev) => events.push(ev),
    runTargetImpl: async ({ model }) => {
      if (model === "fail-first") throw new Error("boom");
      if (model === "ok-first") return { rawText: firstOkSvg, ttftMs: 5, durationMs: 20 };
      return { rawText: "plain text without svg", ttftMs: 5, durationMs: 15 };
    },
  });

  const runWithSvg = await svc.startRun({
    customPrompt: "preview svg check",
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "fail-first" },
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "ok-first" },
    ],
  });
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === runWithSvg.run.id));

  const runWithoutSvg = await svc.startRun({
    customPrompt: "empty svg check",
    targets: [
      { provider: "codex", profileId: "default", profileLabel: "Codex A", model: "no-svg" },
    ],
  });
  await waitFor(() => events.find((e) => e.kind === "run_completed" && e.run?.id === runWithoutSvg.run.id));

  const listed = await svc.listRuns({ limit: 5 });
  assert.equal(listed.find((r) => r.id === runWithSvg.run.id)?.previewSvg, firstOkSvg);
  assert.equal(listed.find((r) => r.id === runWithoutSvg.run.id)?.previewSvg, "");
});

test("IQ Bench SVG sanitization strips XSS vectors, share snapshot uses promptChecklist/promptText, and queued retry/prompt cap enforced", async (t) => {
  const dirty = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><meta http-equiv="refresh" content="0;url=https://evil.test"/><foreignObject><body onload="alert(2)">x</body></foreignObject><a xlink:href="javascript:alert(3)"><circle cx="10" cy="10" r="5" onclick="alert(4)"/></a><script>evil()';
  const extracted = extractSvgResult(`${dirty}</svg>`);
  assert.ok(extracted.svg.includes("<circle"));
  assert.doesNotMatch(extracted.svg, /<script|<foreignObject|<meta|onload=|onclick=|javascript:/i);

  const snap = buildIqBenchShareSnapshot({
    id: "iq-sec-1",
    promptTitle: "Custom Prompt",
    promptChecklist: ["检查点 A"],
    promptText: "自定义题干正文",
    fullPrompt: "INTERNAL_CONTRACT",
    items: [{
      id: "i1",
      provider: "codex",
      profileId: "p1",
      profileLabel: "Secret",
      model: "m1",
      status: "failed",
      error: "ENOENT at /Users/alice/secret/config.json from https://internal.local:8080",
      rawText: "secret raw output",
      svg: dirty + "</svg>",
    }],
  }, { hideProfileLabels: true });
  assert.deepEqual(snap.prompt.checklist, ["检查点 A"]);
  assert.equal(snap.prompt.promptText, "自定义题干正文");
  assert.doesNotMatch(snap.items[0].svg, /<script|<foreignObject|<meta|onload=|onclick=|javascript:/i);
  assert.doesNotMatch(snap.items[0].error, /\/Users\/alice|internal\.local/);
  assert.equal(snap.items[0].rawText, "");

  const dataDir = await mkdtemp(resolve(os.tmpdir(), "ac-iq-guards-"));
  let releaseGate = () => {};
  let svc = null;
  t.after(async () => {
    releaseGate();
    await svc?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  const gatePromise = new Promise((r) => { releaseGate = r; });
  svc = new IqBenchService({
    hub: { async listProvidersAndProfiles() { return { profiles: [] }; }, async listModels() { return { data: [] }; } },
    dataDir,
    runTargetImpl: async () => {
      await gatePromise;
      return { rawText: "<svg><rect/></svg>", ttftMs: 1, durationMs: 5 };
    },
  });

  await assert.rejects(() => svc.startRun({
    customPrompt: "x".repeat(16_385),
    targets: [{ provider: "codex", profileId: "default", model: "m1" }],
  }), (err) => err?.status === 400);

  const started = await svc.startRun({
    customPrompt: "queued test",
    concurrency: 1,
    targets: [
      { provider: "codex", profileId: "default", model: "m1" },
      { provider: "codex", profileId: "default", model: "m2" },
    ],
  });
  const queuedItem = started.run.items[1];
  await assert.rejects(() => svc.retryItem(started.run.id, queuedItem.id), (err) => err?.status === 409);
  await assert.rejects(() => svc.replaceItemTarget(started.run.id, queuedItem.id, { provider: "codex", model: "m3" }), (err) => err?.status === 409);
  releaseGate();
  for (let i = 0; i < 50; i += 1) {
    const cur = await svc.getRun(started.run.id);
    if (cur && cur.status !== "running") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await svc.close();
});
