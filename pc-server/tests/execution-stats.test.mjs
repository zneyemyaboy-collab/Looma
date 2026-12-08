import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ExecutionStats } from "../src/execution-stats.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";

test("execution comparisons separate model/effort, failures and unreported tokens", () => {
  let now = 1794823200000;
  const stats = new ExecutionStats({ now: () => now });
  const threadId = "antigravity:cli:one";
  for (const [id, effort, duration, status] of [["a", "low", 1000, "completed"], ["b", "low", 3000, "completed"], ["c", "low", 10000, "failed"], ["d", "high", 8000, "completed"]]) {
    stats.handle({ type: "turn_started", threadId, turn: { id }, provider: "antigravity", model: "gemini-4-carbon", effort });
    now += 200;
    stats.handle({ type: "stream_delta", threadId, turnId: id, kind: "reasoning", delta: "正在思考" });
    for (let i = 0; i < 2; i++) stats.handle({ type: "acp_tool_update", threadId, turnId: id, update: { toolCallId: "same-tool" } });
    now += duration - 200;
    stats.handle({ type: "turn_completed", threadId, turnId: id, status });
  }
  const snapshot = stats.snapshot();
  const low = snapshot.groups.find((g) => g.effort === "low");
  assert.equal(low.count, 3);
  assert.equal(low.completed, 2);
  assert.equal(low.failed, 1);
  assert.equal(low.medianMs, 1000);
  assert.equal(low.p90Ms, 3000);
  assert.equal(low.firstResponseMs, 200);
  assert.equal(low.meanToolCalls, 1);
  assert.equal(low.meanInputTokens, null);
  assert.equal(low.meanOutputTokens, null);
  assert.equal(snapshot.runs[0].tokenSource, "estimated");
  assert.equal(stats.snapshot({ provider: "codex" }).count, 0);
});

test("Codex token counters use per-turn deltas, deduplicate snapshots, and label an unknown baseline partial", () => {
  let now = 1794823200000;
  const stats = new ExecutionStats({ now: () => now });
  const threadId = "codex:work:one";
  const update = (turnId, input, output) => stats.handle({ threadId, method: "thread/tokenUsage/updated", params: {
    turnId, tokenUsage: { total: { inputTokens: input, outputTokens: output, cachedInputTokens: 10, reasoningOutputTokens: output / 2 },
      last: { inputTokens: 20, outputTokens: 4 } },
  } });
  update("", 100, 20);
  stats.handle({ method: "turn/started", provider: "codex", threadId, params: { turn: { id: "a" } } });
  update("a", 120, 24); update("a", 150, 30); update("a", 150, 30);
  now += 500;
  stats.handle({ method: "turn/completed", threadId, params: { turn: { id: "a", status: "completed" } } });
  const row = stats.snapshot().runs[0];
  assert.equal(row.inputTokens, 50);
  assert.equal(row.outputTokens, 10);
  assert.equal(row.reasoningTokens, 5);
  assert.equal(row.tokenSource, "reported");
  const other = "codex:work:other";
  stats.handle({ method: "turn/started", provider: "codex", threadId: other, params: { turn: { id: "x" } } });
  stats.handle({ method: "thread/tokenUsage/updated", threadId: other, params: {
    turnId: "x", tokenUsage: { total: { inputTokens: 1000 }, last: { inputTokens: 30 } },
  } });
  assert.equal(stats.snapshot().runs[0].tokenSource, "partial");
  assert.equal(stats.snapshot().runs[0].inputTokens, 30);
});

test("Claude usage includes cached input, keeps missing reasoning unknown and survives late metadata", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1794823200000;
  const filePath = resolve(root, "stats.json");
  const stats = new ExecutionStats({ filePath, now: () => now });
  const threadId = "claude:work:one";
  stats.handle({ type: "turn_started", threadId, provider: "claude", turn: { id: "a" } });
  now += 2000;
  const done = { type: "turn_completed", threadId, provider: "claude", turnId: "a", status: "completed",
    usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 20 },
    lastAgentMessage: "不要持久化这段正文" };
  stats.handle(done); stats.handle(done);
  stats.context(threadId, "a", { model: "claude-haiku-5-5", effort: "high" });
  stats.handle({ type: "turn_started", threadId, provider: "claude", turn: { id: "b" } });
  await stats.flush();
  const raw = await readFile(filePath, "utf8");
  assert.doesNotMatch(raw, /不要持久化/);
  const reloaded = new ExecutionStats({ filePath, now: () => now });
  await reloaded.load();
  const snapshot = reloaded.snapshot();
  assert.equal(snapshot.runs[0].status, "incomplete");
  const finished = snapshot.runs[1];
  assert.equal(finished.model, "claude-haiku-5-5");
  assert.equal(finished.effort, "high");
  assert.equal(finished.inputTokens, 550);
  assert.equal(finished.cachedInputTokens, 400);
  assert.equal(finished.outputTokens, 20);
  assert.equal(finished.reasoningTokens, null);
  assert.equal(snapshot.count, 2);
  stats.context(threadId, "a", { internal: true });
  assert.equal(stats.snapshot().count, 1);
  await stats.flush();
});

test("ProviderHub records actual Mock Codex, Claude and Agy rounds with chosen model and effort", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-hub-"));
  const homes = Object.fromEntries(["codex", "claude", "agy"].map((p) => [p, resolve(root, p)]));
  await Promise.all(Object.values(homes).map((p) => mkdir(p, { recursive: true })));
  const bin = (name) => fileURLToPath(new URL(`./helpers/mock-${name}-cli.mjs`, import.meta.url));
  const hub = new ProviderHub({ dataDir: resolve(root, "data"), enableQueueDrain: false, env: {
    ...process.env, HOME: root, USERPROFILE: root,
    CODEX_BIN: bin("codex"), CLAUDE_BIN: bin("claude"), AGY_BIN: bin("agy"),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: homes.codex }]),
    AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", home: homes.claude }]),
    AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", home: homes.agy, profileType: "cli" }]),
    AGENT_CONTROL_GROK_HOMES: "[]",
  } });
  t.after(async () => { await hub.close(); await rm(root, { recursive: true, force: true }); });
  await hub.init();
  for (const [provider, model] of [["codex", "gpt-5.4"], ["claude", "claude-haiku-5-5"], ["antigravity", "gemini-4-carbon-high"]]) {
    await hub.startThread({ provider, profileId: provider === "antigravity" ? "cli" : "default", cwd: root,
      text: "统计测试 [COMPLETE_NOW]", model, effort: "high" });
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && hub.getExecutionStats().runs.filter((r) => r.status === "completed").length < 3) await new Promise((r) => setTimeout(r, 20));
  const stats = hub.getExecutionStats();
  assert.equal(stats.runs.length, 3);
  assert.equal(stats.runs.every((r) => r.status === "completed" && r.effort === "high" && r.durationMs >= 0), true, JSON.stringify(stats.runs));
  assert.deepEqual(new Set(stats.groups.map((g) => g.model)), new Set(["gpt-5.4", "claude-haiku-5-5", "gemini-4-carbon"]));
});

test("Antigravity model names normalize effort suffixes on record and load", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-agy-norm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1794823200000;
  const filePath = resolve(root, "stats.json");
  const stats = new ExecutionStats({ filePath, now: () => now });
  const threadId = "antigravity:desktop:one";

  stats.handle({ type: "turn_started", threadId, turn: { id: "t1" }, provider: "antigravity", model: "gemini-4-hydrogen-high", effort: "medium" });
  now += 1000;
  stats.handle({ type: "turn_completed", threadId, turnId: "t1", status: "completed" });

  stats.handle({ type: "turn_started", threadId, turn: { id: "t2" }, provider: "antigravity", model: "gemini-4-hydrogen", effort: "medium" });
  now += 2000;
  stats.handle({ type: "turn_completed", threadId, turnId: "t2", status: "completed" });

  stats.handle({ type: "turn_started", threadId, turn: { id: "t3" }, provider: "antigravity", model: "gemini-4-hydrogen-high", effort: "" });
  now += 3000;
  stats.handle({ type: "turn_completed", threadId, turnId: "t3", status: "completed" });

  await stats.flush();
  // Existing records may still contain suffixed model IDs. The explicit effort
  // remains authoritative even when it disagrees with the model-name suffix.
  const saved = JSON.parse(await readFile(filePath, "utf8"));
  saved.runs.find((row) => row.turnId === "t1").model = "gemini-4-hydrogen-high";
  saved.runs.find((row) => row.turnId === "t2").model = "gemini-4-hydrogen-medium";
  await writeFile(filePath, JSON.stringify(saved));
  const reloaded = new ExecutionStats({ filePath, now: () => now });
  await reloaded.load();
  const groups = reloaded.snapshot().groups;
  assert.equal(groups.length, 2);
  const med = groups.find((g) => g.model === "gemini-4-hydrogen" && g.effort === "medium");
  const high = groups.find((g) => g.model === "gemini-4-hydrogen" && g.effort === "high");
  assert.equal(med?.count, 2);
  assert.equal(high?.count, 1);
});

test("ExecutionStats computes medianTokensPerSec, handles short turns, and sorts groups by volume", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ExecutionStats, computeRunTokensPerSec } = await import("../src/execution-stats.mjs");

  assert.equal(
    computeRunTokensPerSec({
      durationMs: 3000,
      firstResponseMs: 1000,
      outputTokens: 200,
      tokenSource: "reported",
    }),
    100,
  );
  // Estimated tokens are ignored unless useEstimated is enabled
  assert.equal(
    computeRunTokensPerSec({
      durationMs: 3000,
      firstResponseMs: 1000,
      outputTokens: null,
      estimatedOutputTokens: 160,
      tokenSource: "estimated",
    }),
    null,
  );
  assert.equal(
    computeRunTokensPerSec(
      {
        durationMs: 3000,
        firstResponseMs: 1000,
        outputTokens: null,
        estimatedOutputTokens: 160,
        tokenSource: "estimated",
      },
      { useEstimated: true },
    ),
    80,
  );
  // Short generation (< 200ms) is ignored to prevent Infinity/distorted speeds
  assert.equal(
    computeRunTokensPerSec({
      durationMs: 1150,
      firstResponseMs: 1000,
      outputTokens: 50,
      tokenSource: "reported",
    }),
    null,
  );
  assert.equal(
    computeRunTokensPerSec({
      durationMs: 150,
      firstResponseMs: 0,
      outputTokens: 50,
      tokenSource: "reported",
    }),
    null,
  );
  // ACP history-replay burst (>2000 tok/s) is excluded as implausible
  assert.equal(
    computeRunTokensPerSec(
      {
        durationMs: 349,
        firstResponseMs: 47,
        outputTokens: null,
        estimatedOutputTokens: 41092,
        tokenSource: "estimated",
      },
      { useEstimated: true },
    ),
    null,
  );

  const dir = await mkdtemp(join(tmpdir(), "ac-exec-speed-"));
  const filePath = join(dir, "execution-stats.json");
  const now = 1_795_000_000_000;
  try {
    await writeFile(
      filePath,
      JSON.stringify({
        startedAt: now - 20_000,
        runs: [
          // Small volume group (1 completed) with high reported speed
          {
            id: "codex-1",
            threadId: "codex:default:th-1",
            provider: "codex",
            model: "gpt-6.1-sol",
            effort: "medium",
            status: "completed",
            startedAt: now - 10_000,
            endedAt: now - 5_000,
            durationMs: 5000,
            firstResponseMs: 1000,
            inputTokens: 1000,
            outputTokens: 400,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            toolIds: [],
            tokenSource: "reported",
          },
          // Ultra-short turn in another group (<200ms generation) -> unavailable speed
          {
            id: "fast-1",
            threadId: "claude:default:th-short",
            provider: "claude",
            model: "claude-sonnet-5-5",
            effort: "low",
            status: "completed",
            startedAt: now - 9_000,
            endedAt: now - 8_850,
            durationMs: 150,
            firstResponseMs: 0,
            inputTokens: 100,
            outputTokens: 20,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            toolIds: [],
            tokenSource: "reported",
          },
          // High volume group (3 completed) with estimated streaming speed
          {
            id: "agy-1",
            threadId: "antigravity:default:th-2",
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            effort: "medium",
            status: "completed",
            startedAt: now - 8_000,
            endedAt: now - 5_000,
            durationMs: 3000,
            firstResponseMs: 1000,
            inputTokens: null,
            outputTokens: null,
            estimatedOutputTokens: 100,
            cachedInputTokens: null,
            reasoningTokens: null,
            toolIds: [],
            tokenSource: "estimated",
          },
          {
            id: "agy-2",
            threadId: "antigravity:default:th-2",
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            effort: "medium",
            status: "completed",
            startedAt: now - 7_000,
            endedAt: now - 3_000,
            durationMs: 4000,
            firstResponseMs: 1000,
            inputTokens: null,
            outputTokens: null,
            estimatedOutputTokens: 180,
            cachedInputTokens: null,
            reasoningTokens: null,
            toolIds: [],
            tokenSource: "estimated",
          },
          {
            id: "agy-3",
            threadId: "antigravity:default:th-2",
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            effort: "medium",
            status: "completed",
            startedAt: now - 6_000,
            endedAt: now - 3_000,
            durationMs: 3000,
            firstResponseMs: 1000,
            inputTokens: null,
            outputTokens: null,
            estimatedOutputTokens: 140,
            cachedInputTokens: null,
            reasoningTokens: null,
            toolIds: [],
            tokenSource: "estimated",
          },
        ],
      }),
    );

    const stats = new ExecutionStats({ filePath, now: () => now });
    await stats.load();
    const snap = stats.snapshot({ days: 7 });
    assert.equal(snap.groups.length, 3);
    // Sorted descending by completed count (3 -> 1 -> 1)
    assert.equal(snap.groups[0].model, "gemini-4-hydrogen");
    assert.equal(snap.groups[0].completed, 3);
    assert.equal(snap.groups[0].tokensPerSecSource, "estimated");
    assert.equal(snap.groups[0].speedSampleCount, 3);
    assert.equal(snap.groups[0].medianTokensPerSec, 60);

    const codexGroup = snap.groups.find((g) => g.model === "gpt-6.1-sol");
    assert.equal(codexGroup?.tokensPerSecSource, "reported");
    assert.equal(codexGroup?.speedSampleCount, 1);
    assert.equal(codexGroup?.medianTokensPerSec, 100);

    const shortGroup = snap.groups.find((g) => g.model === "claude-sonnet-5-5");
    assert.equal(shortGroup?.tokensPerSecSource, "unavailable");
    assert.equal(shortGroup?.speedSampleCount, 0);
    assert.equal(shortGroup?.medianTokensPerSec, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("execution-stats UI builds human summary ignoring 1-turn outliers, renders collapsible raw metrics, escapes XSS, and uses no emojis", async () => {
  const { buildExecutionSummary, renderExecutionStatsHtml } = await import("../public/execution-stats.js");

  const snapshot = {
    days: 7,
    startedAt: 1_794_400_000_000,
    updatedAt: 1_795_000_000_000,
    groups: [
      {
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        effort: "medium",
        count: 737,
        completed: 681,
        failed: 56,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 52_500,
        p90Ms: 240_000,
        firstResponseMs: 7_700,
        medianTokensPerSec: 60,
        tokensPerSecSource: "estimated",
        speedSampleCount: 400,
        meanInputTokens: null,
        meanOutputTokens: null,
        meanCachedTokens: null,
        meanReasoningTokens: null,
        meanToolCalls: 2,
        reportedCount: 0,
      },
      {
        provider: "codex",
        model: "gpt-6.1-sol",
        effort: "medium",
        count: 46,
        completed: 46,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 72_000,
        p90Ms: 497_000,
        firstResponseMs: 6_000,
        medianTokensPerSec: 120,
        tokensPerSecSource: "reported",
        speedSampleCount: 46,
        meanInputTokens: 3_044_377,
        meanOutputTokens: 3_492,
        meanCachedTokens: 1_200_000,
        meanReasoningTokens: 500,
        meanToolCalls: 3,
        reportedCount: 46,
      },
      {
        provider: "antigravity",
        model: "gemini-3.8-flash",
        effort: "low",
        count: 18,
        completed: 18,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 13_700,
        p90Ms: 33_700,
        firstResponseMs: 2_600,
        medianTokensPerSec: 85,
        tokensPerSecSource: "estimated",
        speedSampleCount: 18,
        meanInputTokens: null,
        meanOutputTokens: null,
        meanCachedTokens: null,
        meanReasoningTokens: null,
        meanToolCalls: 1,
        reportedCount: 0,
      },
      // 1-turn fast outlier should NOT beat high-sample groups
      {
        provider: "codex",
        model: "gpt-outlier-fast",
        effort: "low",
        count: 1,
        completed: 1,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 1_000,
        p90Ms: 1_000,
        firstResponseMs: 400,
        medianTokensPerSec: 999,
        tokensPerSecSource: "reported",
        speedSampleCount: 1,
        meanInputTokens: 1000,
        meanOutputTokens: 500,
        meanCachedTokens: 0,
        meanReasoningTokens: 0,
        meanToolCalls: 0,
        reportedCount: 1,
      },
      // 1-turn slow outlier
      {
        provider: "grok",
        model: "grok-4.7",
        effort: "default",
        count: 1,
        completed: 1,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 1_265_000,
        p90Ms: 1_265_000,
        firstResponseMs: 148_000,
        medianTokensPerSec: 12,
        tokensPerSecSource: "estimated",
        speedSampleCount: 1,
        meanInputTokens: null,
        meanOutputTokens: null,
        meanCachedTokens: null,
        meanReasoningTokens: null,
        meanToolCalls: 0,
        reportedCount: 0,
      },
      // Group with script tag in model name to verify HTML escaping
      {
        provider: "codex",
        model: "<script>alert(1)</script>",
        effort: "high",
        count: 4,
        completed: 4,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 90_000,
        p90Ms: 150_000,
        firstResponseMs: 8_000,
        medianTokensPerSec: 50,
        tokensPerSecSource: "reported",
        speedSampleCount: 4,
        meanInputTokens: 20_000,
        meanOutputTokens: 1_000,
        meanCachedTokens: 0,
        meanReasoningTokens: 100,
        meanToolCalls: 1,
        reportedCount: 4,
      },
    ],
    runs: [
      {
        id: "recent-1",
        startedAt: 1_794_999_000_000,
        threadId: "codex:default:th-recent-1",
        profileId: "default",
        provider: "codex",
        model: "<script>xss</script>",
        effort: "medium",
        status: "completed",
        durationMs: 72_000,
        firstResponseMs: 6_000,
        inputTokens: 10_000,
        outputTokens: 3_492,
        estimatedOutputTokens: 0,
        toolCalls: 2,
        tokenSource: "reported",
      },
    ],
  };

  const summary = buildExecutionSummary(snapshot, { days: 7 });
  assert.equal(summary.fastestFirstOutput?.model, "gemini-3.8-flash");
  assert.equal(summary.fastestThroughput?.model, "gpt-6.1-sol");
  assert.equal(summary.fastestTurn?.model, "gemini-3.8-flash");
  assert.equal(summary.mostUsed?.model, "gemini-4-hydrogen");
  assert.ok(typeof summary.headlineText === "string" && summary.headlineText.length > 0);

  const html = renderExecutionStatsHtml(snapshot, { days: 7, provider: "all" });
  assert.match(html, /class="execution-summary-grid"/);
  assert.match(html, /class="execution-summary-verdict"/);
  assert.match(html, /class="execution-stats-table is-human"/);
  assert.match(html, /<details class="execution-stats-raw"/);
  assert.match(html, /<details class="execution-stats-recent"/);
  assert.match(html, /class="execution-stats-scroll"/);
  assert.match(html, /data-execution-days/);
  assert.match(html, /data-execution-provider/);
  assert.match(html, /data-execution-refresh/);
  assert.match(html, /data-execution-thread/);
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("&lt;script&gt;"), true);

  // Legacy backend payload omitting medianTokensPerSec falls back cleanly to meanOutputTokens/medianMs estimation
  const legacySnapshot = {
    days: 7,
    startedAt: 1_794_400_000_000,
    updatedAt: 1_795_000_000_000,
    groups: [
      {
        provider: "codex",
        model: "gpt-6.1-sol",
        effort: "medium",
        count: 46,
        completed: 46,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 72_000,
        p90Ms: 497_000,
        firstResponseMs: 6_000,
        meanInputTokens: 3_044_377,
        meanOutputTokens: 3_492,
        meanCachedTokens: 1_200_000,
        meanReasoningTokens: 500,
        meanToolCalls: 3,
        reportedCount: 46,
      },
    ],
    runs: [],
  };
  const legacySummary = buildExecutionSummary(legacySnapshot, { days: 7 });
  assert.equal(legacySummary.fastestThroughput?.model, "gpt-6.1-sol");
  const legacyHtml = renderExecutionStatsHtml(legacySnapshot, { days: 7, provider: "all" });
  assert.equal(legacyHtml.includes("暂无速率"), false);
  assert.match(legacyHtml, /≈53 tok\/s/);
});

test("ExecutionStats debounces rapid persist calls and writes cleanly on flush()", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-debounce-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = resolve(root, "stats.json");
  let now = 1794823200000;
  const stats = new ExecutionStats({ filePath, now: () => now, persistDebounceMs: 500 });

  for (let i = 0; i < 5; i += 1) {
    stats.handle({ type: "turn_started", threadId: `codex:default:t${i}`, provider: "codex", turn: { id: `u${i}` }, model: "gpt-6.1-sol" });
    now += 1000;
    stats.handle({ type: "turn_completed", threadId: `codex:default:t${i}`, provider: "codex", turnId: `u${i}`, status: "completed" });
  }

  let existsBeforeFlush = false;
  try {
    await readFile(filePath, "utf8");
    existsBeforeFlush = true;
  } catch {}
  assert.equal(existsBeforeFlush, false, "debounced persist should not write synchronously on every handle()");

  await stats.flush();
  const reloaded = new ExecutionStats({ filePath, now: () => now });
  await reloaded.load();
  assert.equal(reloaded.snapshot().count, 5);
});

test("ExecutionStats migrates legacy toolIds arrays to integer toolCalls without persisting toolIds", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-slim-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = resolve(root, "execution-stats.json");
  const now = 1794823200000;

  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      startedAt: now - 10_000,
      runs: [
        {
          id: "codex:default:legacy/u1",
          threadId: "codex:default:legacy",
          turnId: "u1",
          provider: "codex",
          profileId: "default",
          model: "gpt-6.1-sol",
          effort: "medium",
          startedAt: now - 5_000,
          endedAt: now - 1_000,
          durationMs: 4_000,
          firstResponseMs: 500,
          status: "completed",
          inputTokens: 100,
          outputTokens: 200,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          tokenSource: "reported",
          estimatedOutputTokens: 200,
          toolIds: ["tool-a", "tool-b", "tool-c"],
          goalMode: false,
        },
      ],
    }),
    "utf8",
  );

  const stats = new ExecutionStats({ filePath, now: () => now + 1000, persistDebounceMs: 50 });
  await stats.load();

  stats.handle({ type: "turn_started", threadId: "codex:default:new", provider: "codex", turn: { id: "u2" }, model: "gpt-6.1-sol", effort: "medium" });
  stats.handle({ type: "tool_use", threadId: "codex:default:new", turnId: "u2", toolUse: { id: "call-1" } });
  stats.handle({ type: "tool_use", threadId: "codex:default:new", turnId: "u2", toolUse: { id: "call-1" } });
  stats.handle({ type: "tool_use", threadId: "codex:default:new", turnId: "u2", toolUse: { id: "call-2" } });
  stats.handle({ type: "turn_completed", threadId: "codex:default:new", turnId: "u2", status: "completed" });

  await stats.flush();
  const persistedRaw = await readFile(filePath, "utf8");
  const persisted = JSON.parse(persistedRaw);
  assert.equal(persistedRaw.includes("toolIds"), false);
  assert.equal(persisted.runs.length, 2);
  assert.equal(persisted.runs[0].toolCalls, 3);
  assert.equal(persisted.runs[1].toolCalls, 2);
  assert.equal(stats.snapshot().groups[0].meanToolCalls, 2.5);
});

test("ExecutionStats builds dailyTrend across ranges, defaults 24h to 7d trend, filters provider, and keeps missing days null", () => {
  const anchor = new Date(2026, 11, 3, 12, 0, 0, 0).getTime();
  const DAY = 86400000;
  let now = anchor;
  const stats = new ExecutionStats({ now: () => now });

  const addRun = ({ dayOffset, threadId, turnId, provider, model, effort, firstMs, durMs, outTokens, estTokens, status = "completed" }) => {
    now = anchor - dayOffset * DAY;
    stats.handle({ type: "turn_started", threadId, turn: { id: turnId }, provider, model, effort });
    if (firstMs !== null) {
      now += firstMs;
      stats.handle({ type: "stream_delta", threadId, turnId, kind: "text", delta: "ok" });
    }
    now += Math.max(0, durMs - (firstMs ?? 0));
    stats.handle({
      type: "turn_completed",
      threadId,
      turnId,
      status,
      ...(outTokens ? { usage: { input_tokens: 100, output_tokens: outTokens } } : {}),
    });
    if (!outTokens && estTokens) {
      // Force deterministic estimated token count via direct snapshot mutation on row isn't needed; stream delta gives estimate,
      // or test reported vs estimated through direct stream text length:
    }
  };

  // Codex runs on day -11 (outside 7d, inside 14d/30d/all), day -2, day 0
  addRun({ dayOffset: 11, threadId: "codex:d:1", turnId: "t1", provider: "codex", model: "gpt-6.1-sol", effort: "high", firstMs: 1000, durMs: 3000, outTokens: 100 });
  addRun({ dayOffset: 2, threadId: "codex:d:2", turnId: "t2", provider: "codex", model: "gpt-6.1-sol", effort: "high", firstMs: 1000, durMs: 3000, outTokens: 160 });
  addRun({ dayOffset: 0, threadId: "codex:d:3", turnId: "t3", provider: "codex", model: "gpt-6.1-sol", effort: "high", firstMs: 500, durMs: 2500, outTokens: 200 });
  // Failed-only run on day -1 -> completed === 0 -> trend point must be null, never 0
  addRun({ dayOffset: 1, threadId: "codex:d:4", turnId: "t4", provider: "codex", model: "gpt-6.1-sol", effort: "high", firstMs: 1000, durMs: 3000, outTokens: 50, status: "failed" });
  // Antigravity estimated run on day 0
  now = anchor;
  stats.handle({ type: "turn_started", threadId: "antigravity:cli:1", turn: { id: "a1" }, provider: "antigravity", model: "gemini-4-hydrogen", effort: "medium" });
  now += 1000;
  stats.handle({ type: "stream_delta", threadId: "antigravity:cli:1", turnId: "a1", kind: "text", delta: "a".repeat(200) });
  now += 2000;
  stats.handle({ type: "turn_completed", threadId: "antigravity:cli:1", turnId: "a1", status: "completed" });

  now = anchor;
  const snap24hDefault = stats.snapshot({ days: 1 });
  assert.equal(snap24hDefault.dailyTrend.days, 7);
  assert.equal(snap24hDefault.dailyTrend.dates.length, 7);

  const snap14 = stats.snapshot({ days: 1, trendDays: 14 });
  assert.equal(snap14.dailyTrend.days, 14);
  assert.equal(snap14.dailyTrend.dates.length, 14);
  const codexSeries = snap14.dailyTrend.series.find((s) => s.provider === "codex");
  assert.ok(codexSeries);
  // day -11 is index 2 in 14-day window (13 - 11 = 2), day -2 is index 11, day -1 is index 12 (failed only -> null), day 0 is index 13
  assert.equal(codexSeries.points[2]?.medianTokensPerSec, 50);
  assert.equal(codexSeries.points[11]?.medianTokensPerSec, 80);
  assert.equal(codexSeries.points[12], null);
  assert.equal(codexSeries.points[13]?.medianTokensPerSec, 100);
  assert.equal(codexSeries.points[13]?.firstResponseMs, 500);
  assert.equal(codexSeries.points[13]?.medianMs, 2500);

  const snap30 = stats.snapshot({ days: 7, trendDays: 30 });
  assert.equal(snap30.dailyTrend.days, 30);
  assert.equal(snap30.dailyTrend.dates.length, 30);

  const snapAll = stats.snapshot({ days: 7, trendDays: 0 });
  assert.equal(snapAll.dailyTrend.days, 0);
  assert.equal(snapAll.dailyTrend.dates.length, 12);

  const snapCodexOnly = stats.snapshot({ provider: "codex", trendDays: 14 });
  assert.equal(snapCodexOnly.dailyTrend.series.every((s) => s.provider === "codex"), true);

  const agySeries = snap14.dailyTrend.series.find((s) => s.provider === "antigravity");
  assert.equal(agySeries?.tokensPerSecSource, "estimated");
  assert.ok((agySeries?.points[13]?.medianTokensPerSec || 0) > 0);
});

test("ExecutionStats archives FIFO-evicted runs into dailyArchive and avoids double-counting boundary days", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-exec-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = resolve(root, "execution-stats.json");
  const anchor = new Date(2026, 11, 3, 12, 0, 0, 0).getTime();
  const DAY = 86400000;
  let now = anchor;

  const stats = new ExecutionStats({ filePath, now: () => now, persistDebounceMs: 0, limit: 3 });

  const record = (dayOffset, turnId, outTokens) => {
    now = anchor - dayOffset * DAY;
    stats.handle({ type: "turn_started", threadId: "codex:default:arc", turn: { id: turnId }, provider: "codex", model: "gpt-6.2-sol", effort: "medium" });
    now += 1000;
    stats.handle({ type: "stream_delta", threadId: "codex:default:arc", turnId, kind: "text", delta: "hi" });
    now += 2000;
    stats.handle({ type: "turn_completed", threadId: "codex:default:arc", turnId, status: "completed", usage: { input_tokens: 50, output_tokens: outTokens } });
  };

  // 3 runs on day -2 (speeds: 40, 60, 80 tok/s -> median 60) + 2 runs on day -1 (evicts first 2 runs of day -2, keeping 3rd run of day -2 in #rows!)
  record(2, "u1", 80);   // 40 tok/s -> evicted
  record(2, "u2", 120);  // 60 tok/s -> evicted
  record(2, "u3", 160);  // 80 tok/s -> stays in #rows (boundary day!)
  record(1, "u4", 200);  // 100 tok/s -> stays in #rows
  record(1, "u5", 240);  // 120 tok/s -> stays in #rows

  now = anchor;
  await stats.flush();

  const saved = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(saved.runs.length, 3);
  assert.equal(saved.dailyArchive.length, 1);
  assert.equal(saved.dailyArchive[0].completed, 2);

  const reloaded = new ExecutionStats({ filePath, now: () => anchor, limit: 3 });
  await reloaded.load();
  const snap = reloaded.snapshot({ days: 0, trendDays: 7 });
  assert.equal(snap.count, 3);
  assert.equal(snap.retainedLimit, 3);
  const series = snap.dailyTrend.series[0];
  // 7-day array: index 4 is day -2, index 5 is day -1, index 6 is today
  assert.equal(series.points[4]?.completed, 3);
  assert.equal(series.points[4]?.medianTokensPerSec, 60);
  assert.equal(series.points[5]?.completed, 2);
  assert.equal(series.points[5]?.medianTokensPerSec, 100);
  assert.equal(series.points[6], null);
});

test("sortExecutionGroups and getNextExecutionSort sort cleanly, preserve immutability, and keep nulls at the bottom", async () => {
  const { getNextExecutionSort, sortExecutionGroups } = await import("../public/execution-stats.js");

  assert.deepEqual(getNextExecutionSort({ key: "completed", dir: "desc" }, "firstResponseMs", "human"), { key: "firstResponseMs", dir: "asc" });
  assert.deepEqual(getNextExecutionSort({ key: "firstResponseMs", dir: "asc" }, "firstResponseMs", "human"), { key: "firstResponseMs", dir: "desc" });
  assert.deepEqual(getNextExecutionSort({ key: "completed", dir: "desc" }, "p90Ms", "raw"), { key: "p90Ms", dir: "asc" });
  assert.deepEqual(getNextExecutionSort({ key: "completed", dir: "desc" }, "meanInputTokens", "raw"), { key: "meanInputTokens", dir: "desc" });

  const input = [
    { provider: "codex", model: "gpt-b", effort: "low", count: 10, completed: 8, firstResponseMs: 3000, medianMs: 20_000, p90Ms: 50_000, medianTokensPerSec: 40, tokensPerSecSource: "reported", meanInputTokens: 1000 },
    { provider: "antigravity", model: "gemini-a", effort: "high", count: 10, completed: 10, firstResponseMs: 1000, medianMs: 10_000, p90Ms: 25_000, medianTokensPerSec: null, tokensPerSecSource: "unavailable", meanInputTokens: null },
    { provider: "claude", model: "claude-c", effort: "medium", count: 5, completed: 5, firstResponseMs: null, medianMs: 15_000, p90Ms: 30_000, medianTokensPerSec: 90, tokensPerSecSource: "reported", meanInputTokens: 5000 },
  ];
  const snapshotBefore = JSON.stringify(input);

  // Speed desc & asc both keep null speed last
  const speedDesc = sortExecutionGroups(input, { key: "speed", dir: "desc" });
  assert.deepEqual(speedDesc.map((g) => g.model), ["claude-c", "gpt-b", "gemini-a"]);
  const speedAsc = sortExecutionGroups(input, { key: "speed", dir: "asc" });
  assert.deepEqual(speedAsc.map((g) => g.model), ["gpt-b", "claude-c", "gemini-a"]);

  // First response asc & desc both keep null firstResponseMs last
  const firstAsc = sortExecutionGroups(input, { key: "firstResponseMs", dir: "asc" });
  assert.deepEqual(firstAsc.map((g) => g.model), ["gemini-a", "gpt-b", "claude-c"]);
  const firstDesc = sortExecutionGroups(input, { key: "firstResponseMs", dir: "desc" });
  assert.deepEqual(firstDesc.map((g) => g.model), ["gpt-b", "gemini-a", "claude-c"]);

  // Success rate desc (100% tied -> higher completed first)
  const rateDesc = sortExecutionGroups(input, { key: "successRate", dir: "desc" });
  assert.deepEqual(rateDesc.map((g) => g.model), ["gemini-a", "claude-c", "gpt-b"]);

  // Effort desc (high > medium > low)
  const effortDesc = sortExecutionGroups(input, { key: "effort", dir: "desc" });
  assert.deepEqual(effortDesc.map((g) => g.model), ["gemini-a", "claude-c", "gpt-b"]);

  // meanInputTokens asc still keeps null last
  const inAsc = sortExecutionGroups(input, { key: "meanInputTokens", dir: "asc" });
  assert.deepEqual(inAsc.map((g) => g.model), ["gpt-b", "claude-c", "gemini-a"]);

  assert.equal(JSON.stringify(input), snapshotBefore);
});

test("execution-stats UI renders sortable headers, multi-day SVG speed chart with gap bridges, tooltip, 1-day safety, and no emojis", async () => {
  const {
    renderExecutionStatsHtml,
    renderExecutionTrendHtml,
    renderExecutionTrendTooltipHtml,
  } = await import("../public/execution-stats.js");

  const snapshot = {
    days: 7,
    startedAt: 1_794_400_000_000,
    updatedAt: 1_795_000_000_000,
    retainedLimit: 5000,
    groups: [
      {
        provider: "codex",
        model: "gpt-6.1-sol",
        effort: "high",
        count: 50,
        completed: 48,
        failed: 2,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 60_000,
        p90Ms: 140_000,
        firstResponseMs: 5_000,
        medianTokensPerSec: 30,
        tokensPerSecSource: "reported",
        speedSampleCount: 48,
        meanInputTokens: 20_000,
        meanOutputTokens: 1_200,
        meanCachedTokens: 5_000,
        meanReasoningTokens: 300,
        meanToolCalls: 2,
        reportedCount: 48,
      },
      {
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        effort: "medium",
        count: 20,
        completed: 20,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 25_000,
        p90Ms: 60_000,
        firstResponseMs: 2_000,
        medianTokensPerSec: 95,
        tokensPerSecSource: "estimated",
        speedSampleCount: 20,
        meanInputTokens: null,
        meanOutputTokens: null,
        meanCachedTokens: null,
        meanReasoningTokens: null,
        meanToolCalls: 1,
        reportedCount: 0,
      },
      {
        provider: "claude",
        model: "<script>xss</script>",
        effort: "low",
        count: 5,
        completed: 5,
        failed: 0,
        interrupted: 0,
        running: 0,
        incomplete: 0,
        medianMs: 12_000,
        p90Ms: 20_000,
        firstResponseMs: 1_500,
        medianTokensPerSec: 65,
        tokensPerSecSource: "reported",
        speedSampleCount: 5,
        meanInputTokens: 5_000,
        meanOutputTokens: 500,
        meanCachedTokens: 0,
        meanReasoningTokens: null,
        meanToolCalls: 1,
        reportedCount: 5,
      },
    ],
    runs: [],
    dailyTrend: {
      days: 7,
      dates: ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"],
      series: [
        {
          key: "codex::gpt-6.1-sol::high",
          provider: "codex",
          model: "gpt-6.1-sol",
          effort: "high",
          totalCount: 50,
          totalCompleted: 48,
          activeDays: 4,
          tokensPerSecSource: "reported",
          points: [
            { day: "2026-11-27", count: 10, completed: 10, medianTokensPerSec: 28, tokensPerSecSource: "reported", speedSampleCount: 10, firstResponseMs: 4800, medianMs: 55_000 },
            { day: "2026-11-28", count: 12, completed: 11, medianTokensPerSec: 32, tokensPerSecSource: "reported", speedSampleCount: 11, firstResponseMs: 5100, medianMs: 60_000 },
            null,
            null,
            { day: "2026-12-01", count: 14, completed: 13, medianTokensPerSec: 35, tokensPerSecSource: "reported", speedSampleCount: 13, firstResponseMs: 4900, medianMs: 58_000 },
            { day: "2026-12-02", count: 10, completed: 10, medianTokensPerSec: 31, tokensPerSecSource: "reported", speedSampleCount: 10, firstResponseMs: 5200, medianMs: 61_000 },
            { day: "2026-12-03", count: 4, completed: 4, medianTokensPerSec: 36, tokensPerSecSource: "reported", speedSampleCount: 4, firstResponseMs: 4600, medianMs: 52_000 },
          ],
        },
        {
          key: "claude::<script>xss</script>::low",
          provider: "claude",
          model: "<script>xss</script>",
          effort: "low",
          totalCount: 5,
          totalCompleted: 5,
          activeDays: 2,
          tokensPerSecSource: "reported",
          points: [
            null,
            null,
            null,
            null,
            { day: "2026-12-01", count: 3, completed: 3, medianTokensPerSec: 64, tokensPerSecSource: "reported", speedSampleCount: 3, firstResponseMs: 1500, medianMs: 12_000 },
            null,
            { day: "2026-12-03", count: 2, completed: 2, medianTokensPerSec: 70, tokensPerSecSource: "reported", speedSampleCount: 2, firstResponseMs: 1400, medianMs: 11_000 },
          ],
        },
      ],
    },
  };

  const html = renderExecutionStatsHtml(snapshot, {
    days: 7,
    provider: "all",
    sort: { key: "speed", dir: "desc" },
    rawSort: { key: "firstResponseMs", dir: "asc" },
    trendDays: 7,
    trendMetric: "speed",
  });

  // Sorted order in human table: Hydrogen (95) -> <script>xss</script> (65) -> GPT-6.1-SOL (30)
  const humanTableSlice = html.slice(html.indexOf('is-human'), html.indexOf('execution-trend-card'));
  assert.ok(humanTableSlice.indexOf("Hydrogen") < humanTableSlice.indexOf("&lt;script&gt;xss&lt;/script&gt;"));
  assert.ok(humanTableSlice.indexOf("&lt;script&gt;xss&lt;/script&gt;") < humanTableSlice.indexOf("GPT-6.1-SOL"));
  assert.match(humanTableSlice, /aria-sort="descending"/);
  assert.match(html, /data-execution-sort-table="raw"/);
  assert.match(html, /class="execution-trend-card"/);
  assert.match(html, /data-execution-trend-days="30"/);
  assert.match(html, /data-execution-trend-metric="firstResponseMs"/);
  assert.match(html, /data-execution-trend-series="codex::gpt-6\.1-sol::high"/);
  assert.match(html, /class="execution-trend-line"/);
  assert.match(html, /class="execution-trend-gap"/);
  assert.match(html, /class="execution-trend-dot"/);
  assert.match(html, /class="execution-trend-hit"/);
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("&lt;script&gt;"), true);

  // Tooltip sorts best-first and escapes XSS
  const tooltipHtml = renderExecutionTrendTooltipHtml(snapshot.dailyTrend, 6, { metric: "speed" });
  assert.match(tooltipHtml, /2026-12-03/);
  assert.ok(tooltipHtml.indexOf("70 tok/s") < tooltipHtml.indexOf("36 tok/s"));
  assert.equal(tooltipHtml.includes("<script>"), false);
  const emptyDayTooltip = renderExecutionTrendTooltipHtml(snapshot.dailyTrend, 2, { metric: "speed" });
  assert.match(emptyDayTooltip, /当日无有效样本/);

  // 1-day trend safety (no division by zero / NaN)
  const oneDayHtml = renderExecutionTrendHtml({
    days: 7,
    dates: ["2026-12-03"],
    series: [
      {
        key: "codex::gpt-6.1-sol::high",
        provider: "codex",
        model: "gpt-6.1-sol",
        effort: "high",
        totalCount: 4,
        totalCompleted: 4,
        activeDays: 1,
        tokensPerSecSource: "reported",
        points: [
          { day: "2026-12-03", count: 4, completed: 4, medianTokensPerSec: 42, tokensPerSecSource: "reported", speedSampleCount: 4, firstResponseMs: 2000, medianMs: 15_000 },
        ],
      },
    ],
  }, { trendDays: 7, metric: "speed" });
  assert.equal(oneDayHtml.includes("NaN"), false);
  assert.match(oneDayHtml, /class="execution-trend-dot"/);
});

test("groupExecutionGroupsByAgent and renderExecutionStatsHtml group models by Agent while sorting within each block", async () => {
  const { groupExecutionGroupsByAgent, renderExecutionStatsHtml } = await import("../public/execution-stats.js");

  const groups = [
    {
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
      count: 30,
      completed: 27,
      failed: 3,
      interrupted: 0,
      running: 0,
      incomplete: 0,
      medianMs: 40_000,
      p90Ms: 90_000,
      firstResponseMs: 4_000,
      medianTokensPerSec: 30,
      tokensPerSecSource: "reported",
      speedSampleCount: 27,
      meanInputTokens: 10_000,
      meanOutputTokens: 800,
      meanCachedTokens: 2_000,
      meanReasoningTokens: 100,
      meanToolCalls: 2,
      reportedCount: 27,
    },
    {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "medium",
      count: 20,
      completed: 20,
      failed: 0,
      interrupted: 0,
      running: 0,
      incomplete: 0,
      medianMs: 30_000,
      p90Ms: 70_000,
      firstResponseMs: 3_000,
      medianTokensPerSec: 25,
      tokensPerSecSource: "estimated",
      speedSampleCount: 20,
      meanInputTokens: null,
      meanOutputTokens: null,
      meanCachedTokens: null,
      meanReasoningTokens: null,
      meanToolCalls: 1,
      reportedCount: 0,
    },
    {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      count: 10,
      completed: 10,
      failed: 0,
      interrupted: 0,
      running: 0,
      incomplete: 0,
      medianMs: 12_000,
      p90Ms: 25_000,
      firstResponseMs: 2_000,
      medianTokensPerSec: 85,
      tokensPerSecSource: "reported",
      speedSampleCount: 10,
      meanInputTokens: 8_000,
      meanOutputTokens: 500,
      meanCachedTokens: 1_000,
      meanReasoningTokens: 50,
      meanToolCalls: 1,
      reportedCount: 10,
    },
    {
      provider: "antigravity",
      model: "<script>xss-agy</script>",
      effort: "low",
      count: 5,
      completed: 5,
      failed: 0,
      interrupted: 0,
      running: 0,
      incomplete: 0,
      medianMs: 10_000,
      p90Ms: 20_000,
      firstResponseMs: 1_500,
      medianTokensPerSec: 95,
      tokensPerSecSource: "estimated",
      speedSampleCount: 5,
      meanInputTokens: null,
      meanOutputTokens: null,
      meanCachedTokens: null,
      meanReasoningTokens: null,
      meanToolCalls: 1,
      reportedCount: 0,
    },
  ];
  const before = JSON.stringify(groups);

  const buckets = groupExecutionGroupsByAgent(groups, { key: "speed", dir: "desc" });
  assert.equal(JSON.stringify(groups), before);
  // Codex total completed = 37, Antigravity total completed = 25
  assert.deepEqual(buckets.map((b) => b.provider), ["codex", "antigravity"]);
  assert.equal(buckets[0].count, 40);
  assert.equal(buckets[0].completed, 37);
  assert.equal(buckets[0].successRate, 93);
  assert.deepEqual(buckets[0].groups.map((g) => g.model), ["gpt-6.2-sol", "gpt-6.1-sol"]);
  assert.deepEqual(buckets[1].groups.map((g) => g.model), ["<script>xss-agy</script>", "gemini-4-hydrogen"]);

  // Sorting by provider asc puts Antigravity before Codex
  const byProviderAsc = groupExecutionGroupsByAgent(groups, { key: "provider", dir: "asc" });
  assert.deepEqual(byProviderAsc.map((b) => b.provider), ["antigravity", "codex"]);

  const html = renderExecutionStatsHtml(
    {
      days: 7,
      startedAt: 1_794_400_000_000,
      updatedAt: 1_795_000_000_000,
      retainedLimit: 5000,
      groups,
      runs: [],
    },
    {
      days: 7,
      provider: "all",
      groupByAgent: true,
      sort: { key: "speed", dir: "desc" },
      rawSort: { key: "firstResponseMs", dir: "asc" },
    },
  );

  assert.match(html, /class="execution-trend-seg-btn is-active" data-execution-group-agent="1" aria-pressed="true"/);
  const humanBody = html.slice(html.indexOf("is-human"), html.indexOf("execution-trend-card"));
  assert.match(humanBody, /data-execution-agent-group="codex"/);
  assert.match(humanBody, /data-execution-agent-group="antigravity"/);
  // Codex group header -> GPT-6.2-SOL -> GPT-6.1-SOL -> Antigravity group header -> escaped xss-agy -> Hydrogen
  const idxCodexHdr = humanBody.indexOf('data-execution-agent-group="codex"');
  const idx62 = humanBody.indexOf("GPT-6.2-SOL");
  const idx61 = humanBody.indexOf("GPT-6.1-SOL");
  const idxAgyHdr = humanBody.indexOf('data-execution-agent-group="antigravity"');
  const idxXss = humanBody.indexOf("&lt;script&gt;xss-agy&lt;/script&gt;");
  const idxHyd = humanBody.indexOf("Hydrogen");
  assert.ok(idxCodexHdr > 0 && idxCodexHdr < idx62 && idx62 < idx61 && idx61 < idxAgyHdr && idxAgyHdr < idxXss && idxXss < idxHyd);

  const rawSection = html.slice(html.indexOf('class="execution-stats-raw"'));
  assert.match(rawSection, /data-execution-agent-group="codex"/);
  assert.match(rawSection, /data-execution-agent-group="antigravity"/);
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
  assert.equal(html.includes("<script>"), false);
});
