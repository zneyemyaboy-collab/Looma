import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ClaudeProvider } from "../src/providers/claude-provider.mjs";
import { defaultClaudeDesktopUserDataDir, discoverClaudeProfiles, discoverCodexProfiles } from "../src/providers/profile-discovery.mjs";
import { extractClaudeRateLimitWindows, parseClaudeErrorResetSec, QuotaService, statusToneFromPercent } from "../src/quota-service.mjs";

function seedCockpitSqlite(sqlitePath, rows = []) {
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(`
      CREATE TABLE summaries (
        source TEXT,
        position INTEGER,
        account_id TEXT,
        email TEXT,
        name TEXT,
        created_at INTEGER,
        last_used INTEGER,
        plan_type TEXT,
        subscription_active_until TEXT,
        provider_login TEXT,
        provider_user_id TEXT,
        payload TEXT
      );
    `);
    const stmt = db.prepare(`
      INSERT INTO summaries (account_id, email, name, plan_type, payload)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      stmt.run(
        row.account_id || "acc-1",
        row.email || "",
        row.name || "",
        row.plan_type || "",
        row.payload || '{"secret_token":"MUST_NOT_LEAK"}',
      );
    }
  } finally {
    db.close();
  }
}

test("QuotaService classifies 5h/weekly windows, Codex rateLimitsByLimitId, and Claude dual buckets", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-win-"));
  try {
    const claudeHome = join(root, "claude");
    const claudeProj = join(claudeHome, "projects", "-tmp-proj");
    await mkdir(claudeProj, { recursive: true });
    const nowIso = new Date().toISOString();
    await writeFile(
      join(claudeProj, "s1.jsonl"),
      [
        JSON.stringify({
          type: "system",
          subtype: "quota_limit",
          timestamp: nowIso,
          quotaLimits: { seven_day: { utilization: 0.35, resetsAt: Math.floor(Date.now() / 1000) + 86400 } },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          message: { usage: { output_tokens: 420 }, content: [{ type: "text", text: "ok" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const fakeCodexProvider = {
      id: "codex",
      readRateLimits: async () => ({
        rateLimitsByLimitId: {
          codex: {
            primary: { windowDurationMins: 300, usedPercent: 18, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
            secondary: { windowDurationMins: 10080, usedPercent: 33, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
            credits: { balance: "12500", hasCredits: true, unlimited: false },
          },
        },
      }),
    };

    const svc = new QuotaService({
      homeDir: root,
      cockpitSqlitePath: join(root, "missing.sqlite"),
      codexQuotaReader: async () => fakeCodexProvider.readRateLimits(),
    });
    const res = await svc.collectAll([
      { provider: "codex", id: "default", key: "codex:default", installed: true, home: join(root, "codex") },
      { provider: "claude", id: "default", key: "claude:default", installed: true, home: claudeHome },
    ], { refresh: true });

    const codexQ = res.byKey["codex:default"];
    assert.ok(codexQ.windows?.fiveHour);
    assert.equal(codexQ.windows.fiveHour.remainingPercent, 82);
    assert.ok(codexQ.windows?.weekly);
    assert.equal(codexQ.windows.weekly.remainingPercent, 67);
    assert.equal(String(codexQ.credits?.balance), "12500");

    const claudeQ = res.byKey["claude:default"];
    assert.ok(claudeQ.buckets.some((b) => b.id === "five_hour"));
    assert.ok(claudeQ.buckets.some((b) => b.id === "seven_day"));
    assert.ok(claudeQ.windows?.fiveHour);
    assert.ok(claudeQ.windows?.weekly);
    assert.equal(claudeQ.windows.weekly.remainingPercent, 65);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("statusToneFromPercent classifies thresholds cleanly", () => {
  assert.equal(statusToneFromPercent(null), "unknown");
  assert.equal(statusToneFromPercent(0), "exhausted");
  assert.equal(statusToneFromPercent(10), "warn");
  assert.equal(statusToneFromPercent(19), "warn");
  assert.equal(statusToneFromPercent(20), "ok");
  assert.equal(statusToneFromPercent(100), "ok");
});

test("QuotaService aggregates Antigravity, Codex, Claude, and Grok safely with caching and refresh", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-quota-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const homeDir = resolve(root, "home");
  const cockpitDir = resolve(root, "cockpit");
  const grokAppDir = resolve(root, "grok-app");
  const agyCacheDir = resolve(cockpitDir, "cache", "quota_api_v1_desktop", "authorized");
  const codexHome = resolve(homeDir, ".codex");
  const codexSessions = resolve(codexHome, "sessions", "2026", "11", "15");
  const claudeHome = resolve(homeDir, ".claude");
  const claudeProjects = resolve(claudeHome, "projects", "-tmp-proj");
  const grokAuthedHome = resolve(homeDir, "grok-authed");
  const grokDefaultHome = resolve(homeDir, ".grok");

  await Promise.all([
    mkdir(agyCacheDir, { recursive: true }),
    mkdir(codexSessions, { recursive: true }),
    mkdir(claudeProjects, { recursive: true }),
    mkdir(grokAppDir, { recursive: true }),
    mkdir(resolve(grokAuthedHome, "sessions", "proj", "s1"), { recursive: true }),
    mkdir(grokDefaultHome, { recursive: true }),
  ]);

  const nowMs = Date.now() + 10_000;
  const nowSec = Math.floor(nowMs / 1000);

  seedCockpitSqlite(join(cockpitDir, "antigravity_accounts.sqlite"), [
    { account_id: "agy-1", email: "agy@example.com", plan_type: "pro" },
  ]);
  seedCockpitSqlite(join(cockpitDir, "codex_accounts.sqlite"), [
    { account_id: "codex-1", email: "codex@example.com", plan_type: "prolite" },
  ]);
  seedCockpitSqlite(join(cockpitDir, "grok_accounts.sqlite"), [
    { account_id: "grok-1", email: "grok@example.com", plan_type: "GrokPro" },
  ]);

  await writeFile(join(agyCacheDir, "acc.json"), JSON.stringify({
    email: "agy@example.com",
    updatedAt: nowSec - 60,
    payload: {
      quota_summary: {
        groups: [
          {
            buckets: [
              { bucketId: "gemini-5h", remainingFraction: 0.72, resetTime: nowSec + 3600 },
              { bucketId: "gemini-weekly", remainingFraction: 0.1, resetTime: nowSec - 10 },
              { bucketId: "3p-5h", remainingFraction: 0.95, resetTime: nowSec + 7200 },
            ],
          },
        ],
      },
    },
  }));

  await writeFile(join(codexSessions, "rollout-1.jsonl"), JSON.stringify({
    timestamp: new Date(nowMs - 5000).toISOString(),
    payload: {
      rate_limits: {
        plan_type: "pro",
        primary: { used_percent: 25, window_minutes: 300, resets_at: nowSec + 1800 },
        secondary: { used_percent: 5, window_minutes: 10080, resets_at: nowSec + 86400 },
        credits: { balance: 12345 },
      },
    },
  }) + "\n");

  await writeFile(join(claudeProjects, "sess-1.jsonl"), [
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(nowMs - 10_000).toISOString(),
      quotaLimits: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: nowSec + 2400,
      },
    }),
  ].join("\n") + "\n");

  await writeFile(join(grokAppDir, "account_billing_cache.json"), JSON.stringify({
    available: true,
    subscriptionTier: "SuperGrok",
    creditUsagePercent: 18,
    resetsAt: new Date((nowSec + 5000) * 1000).toISOString(),
    products: [{ productId: 1, label: "Grok Build", usedPercent: 12 }],
    fetchedAt: nowSec - 20,
  }));

  await writeFile(join(grokAuthedHome, "sessions", "proj", "s1", "usage.json"), JSON.stringify({
    session: { totalTokens: 5000, costUsdTicks: 2_500_000_000 },
  }));

  let rpcCalls = 0;
  let fakeNow = nowMs;
  const service = new QuotaService({
    homeDir,
    cockpitDir,
    grokAppDir,
    ttlMs: 30_000,
    nowFn: () => fakeNow,
    codexQuotaReader: async (profile) => {
      if (profile.id === "rpc") {
        rpcCalls += 1;
        return {
          planType: "prolite",
          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: nowSec + 1200 },
          credits: { balance: 999 },
        };
      }
      return null;
    },
  });

  const profiles = [
    { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root, account: { email: "agy@example.com" } },
    { id: "default", provider: "codex", installed: true, home: codexHome, account: { email: "codex@example.com" } },
    { id: "rpc", provider: "codex", installed: true, home: root, account: { email: "codex@example.com" } },
    { id: "default", provider: "claude", installed: true, home: claudeHome, account: { email: "claude@example.com" } },
    { id: "cockpit-1", provider: "grok", installed: true, authenticated: true, home: grokAuthedHome, account: { email: "grok@example.com" } },
    { id: "default", provider: "grok", installed: true, authenticated: false, home: grokDefaultHome, account: { label: "未登录" } },
  ];

  const first = await service.collectAll(profiles);
  assert.equal(rpcCalls, 1);

  const agyQ = first.byKey["antigravity:desktop"];
  assert.equal(agyQ.summaryText, "余 72%");
  const expiredWeekly = agyQ.buckets.find((b) => b.id === "gemini-weekly");
  assert.equal(expiredWeekly.remainingPercent, 100);
  assert.equal(expiredWeekly.resetsAt, null);

  const codexRolloutQ = first.byKey["codex:default"];
  assert.equal(codexRolloutQ.planLabel, "Pro");
  assert.equal(codexRolloutQ.summaryText, "余 75%");
  assert.equal(codexRolloutQ.credits.balance, "12345");

  const codexRpcQ = first.byKey["codex:rpc"];
  assert.equal(codexRpcQ.planLabel, "Pro Lite");
  assert.equal(codexRpcQ.summaryText, "余 85%");
  assert.equal(codexRpcQ.source, "rpc");

  const claudeQ = first.byKey["claude:default"];
  assert.equal(claudeQ.statusTone, "exhausted");
  assert.equal(claudeQ.summaryText, "5h 耗尽");

  const grokAuthQ = first.byKey["grok:cockpit-1"];
  assert.equal(grokAuthQ.planLabel, "SuperGrok");
  assert.equal(grokAuthQ.summaryText, "余 82%");
  assert.equal(grokAuthQ.buckets.some((b) => b.label === "Grok Build" && b.remainingPercent === 88), true);

  const grokAnonQ = first.byKey["grok:default"];
  assert.equal(grokAnonQ.available, false);
  assert.equal(grokAnonQ.planLabel, "未登录");
  assert.equal(grokAnonQ.summaryText, "仅历史");

  // 30s TTL cache avoids duplicate RPC collection without refresh=true
  fakeNow += 5_000;
  await service.collectAll(profiles);
  assert.equal(rpcCalls, 1);

  await service.collectAll(profiles, { refresh: true });
  assert.equal(rpcCalls, 2);

  // Zero secrets exposed
  const serialized = JSON.stringify(first);
  assert.doesNotMatch(serialized, /MUST_NOT_LEAK|secret_token/);
});

test("parseClaudeErrorResetSec parses timezone reset wall-clock strings and next-day rollovers", () => {
  const anchorMs = 1794671302419; // 2026-11-14T23:48:22.419+08:00
  assert.equal(
    parseClaudeErrorResetSec("You've hit your 5-hour limit · resets 2:50am (Asia/Taipei)", anchorMs),
    1794682200,
  );
  assert.equal(parseClaudeErrorResetSec("no reset timestamp here", anchorMs), null);
});

test("discovers dual Cockpit Claude instances and Codex Cockpit labels with isolated quotas and rollover", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-cockpit-dual-claude-"));
  try {
    const cockpitDir = join(root, ".antigravity_cockpit");
    const cockpitInstDir = join(root, ".cockpit_tools", "instances", "claude", "06c986e6488fe0fa");
    const defaultDesktopDir = defaultClaudeDesktopUserDataDir({ env: {}, home: root });
    const codexHome = join(root, ".codex");
    const claudeHome = join(root, ".claude");
    const claudeProjDir = join(claudeHome, "projects", "-tmp-workspace");

    await mkdir(cockpitDir, { recursive: true });
    await mkdir(join(cockpitInstDir, "claude-code-sessions", "acct-hotmail", "org-hotmail"), { recursive: true });
    await mkdir(join(defaultDesktopDir, "claude-code-sessions", "acct-icloud", "org-icloud"), { recursive: true });
    await mkdir(codexHome, { recursive: true });
    await mkdir(claudeProjDir, { recursive: true });

    await writeFile(
      join(cockpitDir, "codex_instances.json"),
      JSON.stringify({
        instances: [{ id: "inst-codex-1", name: "personal", userDataDir: codexHome }],
      }),
      "utf8",
    );

    await writeFile(
      join(cockpitDir, "claude_accounts.json"),
      JSON.stringify({
        accounts: [
          {
            id: "acc_icloud",
            email: "alice@example.com",
            account_uuid: "acct-icloud",
            organization_uuid: "org-icloud",
            plan_type: "max",
          },
          {
            id: "acc_hotmail_desktop",
            email: "bob@example.com",
            account_uuid: "acct-hotmail",
            organization_uuid: "org-hotmail",
            plan_type: null,
          },
          {
            id: "acc_hotmail_oauth",
            email: "bob@example.com",
            account_uuid: "acct-hotmail",
            organization_uuid: "org-hotmail",
            plan_type: "Pro",
          },
        ],
      }),
      "utf8",
    );

    await writeFile(
      join(cockpitDir, "claude_instances.json"),
      JSON.stringify({
        defaultSettings: { bindAccountId: "acc_icloud", followLocalAccount: false },
        instances: [
          {
            id: "inst-hotmail",
            name: "claude hotmail",
            userDataDir: cockpitInstDir,
            bindAccountId: "acc_hotmail_desktop",
          },
        ],
      }),
      "utf8",
    );

    // Local .claude.json is currently signed in to hotmail, but claude:default must honor bindAccountId=acc_icloud.
    await writeFile(
      join(claudeHome, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          emailAddress: "bob@example.com",
          accountUuid: "acct-hotmail",
          organizationUuid: "org-hotmail",
          organizationType: "claude_pro",
        },
      }),
      "utf8",
    );

    const anchorMs = 1794671302419; // 2026-11-14T23:48:22+08:00
    await writeFile(
      join(defaultDesktopDir, "plan-usage-history.json"),
      JSON.stringify({
        samples: [{ t: anchorMs - 60_000, org: "org-icloud", u: { fh: 8, sd: 79 } }],
      }),
      "utf8",
    );
    await writeFile(
      join(cockpitInstDir, "plan-usage-history.json"),
      JSON.stringify({
        samples: [
          { t: anchorMs - 300_000, org: "org-icloud", u: { fh: 50, sd: 50 } },
          { t: anchorMs - 500, org: "org-hotmail", u: { fh: 100, sd: 72 } },
        ],
      }),
      "utf8",
    );

    // Session claimed by claude-hotmail (plus desktop rate-limit error).
    const hotmailSid = "22561d92-dfd7-44fb-b6ab-5d5035bb0240";
    const icloudSid = "11111111-2222-3333-4444-555555555555";
    await writeFile(
      join(cockpitInstDir, "claude-code-sessions", "acct-hotmail", "org-hotmail", "local_1.json"),
      JSON.stringify({
        cliSessionId: hotmailSid,
        error: "You've hit your 5-hour limit · resets 2:50am (Asia/Taipei)",
        errorAt: anchorMs,
      }),
      "utf8",
    );

    const hotmailJsonl = join(claudeProjDir, `${hotmailSid}.jsonl`);
    const icloudJsonl = join(claudeProjDir, `${icloudSid}.jsonl`);
    await writeFile(
      hotmailJsonl,
      `${JSON.stringify({ type: "user", timestamp: new Date(anchorMs - 2000).toISOString(), cwd: root, message: { content: "Hotmail 桌面会话" } })}\n`,
      "utf8",
    );
    await writeFile(
      icloudJsonl,
      `${JSON.stringify({ type: "user", timestamp: new Date(anchorMs - 1000).toISOString(), cwd: root, message: { content: "Default 主号会话" } })}\n`,
      "utf8",
    );
    await utimes(hotmailJsonl, new Date(anchorMs), new Date(anchorMs));
    await utimes(icloudJsonl, new Date(anchorMs), new Date(anchorMs));

    const env = { HOME: root };
    const codexProfiles = await discoverCodexProfiles({ env, home: root });
    assert.equal(codexProfiles[0].id, "default");
    assert.equal(codexProfiles[0].label, "Codex · personal");

    const claudeProfiles = await discoverClaudeProfiles({ env, home: root });
    assert.equal(claudeProfiles.length, 2);
    assert.equal(claudeProfiles[0].id, "default");
    assert.equal(claudeProfiles[0].cockpitAccount.email, "alice@example.com");
    assert.equal(claudeProfiles[1].id, "claude-hotmail");
    assert.equal(claudeProfiles[1].label, "Claude · claude hotmail");
    assert.equal(claudeProfiles[1].cockpitAccount.email, "bob@example.com");

    // Verify threads stay partitioned cleanly across both Claude profiles.
    const claudeProvider = new ClaudeProvider({ env });
    await claudeProvider.refreshProfiles();
    const defaultThreads = await claudeProvider.listThreads("default", { limit: 20 });
    const hotmailThreads = await claudeProvider.listThreads("claude-hotmail", { limit: 20 });
    assert.deepEqual(defaultThreads.map((t) => t.rawId), [icloudSid]);
    assert.deepEqual(hotmailThreads.map((t) => t.rawId), [hotmailSid]);

    // Verify quota isolation and real 5h/weekly percentages.
    let nowMs = anchorMs + 10_000;
    const quotaSvc = new QuotaService({ env, homeDir: root, cockpitDir, nowFn: () => nowMs });
    const initial = await quotaSvc.collectAll(claudeProfiles, { refresh: true });

    const qDefault = initial.byKey["claude:default"];
    assert.equal(qDefault.accountLabel, "alice@example.com");
    assert.equal(qDefault.planLabel, "Max");
    assert.equal(qDefault.windows.fiveHour.remainingPercent, 92);
    assert.equal(qDefault.windows.weekly.remainingPercent, 21);
    assert.equal(qDefault.summaryText, "余 21%");

    const qHotmail = initial.byKey["claude:claude-hotmail"];
    assert.equal(qHotmail.accountLabel, "bob@example.com");
    assert.equal(qHotmail.planLabel, "Pro");
    assert.equal(qHotmail.statusTone, "exhausted");
    assert.equal(qHotmail.summaryText, "5h 耗尽");
    assert.equal(qHotmail.windows.fiveHour.remainingPercent, 0);
    assert.equal(qHotmail.windows.fiveHour.resetsAt, 1794682200);
    assert.equal(qHotmail.windows.weekly.remainingPercent, 28);

    // After 5h resets (>1794682200), hotmail's stale 5h exhaustion expires while weekly 28% remains active.
    nowMs = 1794682200 * 1000 + 60_000;
    const rolled = await quotaSvc.collectAll(claudeProfiles, { refresh: true });
    const qHotmailRolled = rolled.byKey["claude:claude-hotmail"];
    assert.equal(qHotmailRolled.windows.fiveHour.remainingPercent, null);
    assert.equal(qHotmailRolled.windows.weekly.remainingPercent, 28);
    assert.equal(qHotmailRolled.summaryText, "余 28%");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("QuotaService consumes Claude CLI unifiedWindows stream events, expires stale plan samples, and replaces fallback 充足 with 未限流", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-cli-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const homeDir = join(root, "home");
  const claudeHome = join(homeDir, ".claude");
  const desktopDir = join(homeDir, "Library", "Application Support", "Claude");
  await Promise.all([
    mkdir(join(claudeHome, "projects"), { recursive: true }),
    mkdir(desktopDir, { recursive: true }),
  ]);

  const anchorMs = 1795340000_000;
  const anchorSec = Math.floor(anchorMs / 1000);
  const reset5hSec = anchorSec + 3600;
  const reset7dSec = anchorSec + 86400 * 3;

  // Verify pure extractor handles official rate_limit_info.unifiedWindows shape.
  const extracted = extractClaudeRateLimitWindows({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      resetsAt: reset5hSec,
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.75, resetsAt: reset5hSec, status: "allowed" },
        seven_day: { utilization: 0.34, resetsAt: reset7dSec, status: "allowed" },
      },
    },
  });
  assert.equal(extracted.fiveHour?.utilization, 0.75);
  assert.equal(extracted.sevenDay?.utilization, 0.34);

  // Older desktop sample (4 days stale) and recent desktop sample overridden by fresher CLI stream.
  await writeFile(
    join(desktopDir, "plan-usage-history.json"),
    JSON.stringify({
      samples: [
        { t: anchorMs - 4 * 86400 * 1000, org: "org-stale", u: { fh: 0, sd: 14 } },
        { t: anchorMs - 3600 * 1000, org: "org-live", u: { fh: 10, sd: 82 } },
      ],
    }),
    "utf8",
  );

  let fakeNowMs = anchorMs;
  const svc = new QuotaService({
    homeDir,
    cockpitDir: join(root, ".cockpit"),
    ttlMs: 0,
    nowFn: () => fakeNowMs,
    claudeQuotaReader: async (profile) => {
      if (profile.id !== "live") return null;
      return {
        fiveHour: { utilization: 0.75, resetsAt: reset5hSec, status: "allowed", observedAtMs: anchorMs - 10_000 },
        sevenDay: { utilization: 0.34, resetsAt: reset7dSec, status: "allowed", observedAtMs: anchorMs - 10_000 },
        updatedAtMs: anchorMs - 10_000,
        updatedAt: anchorSec - 10,
        source: "claude-cli-stream",
      };
    },
  });

  const profiles = [
    {
      provider: "claude",
      id: "live",
      installed: true,
      home: claudeHome,
      cockpitAccount: { email: "live@example.com", organizationUuid: "org-live", planType: "Pro" },
    },
    {
      provider: "claude",
      id: "stale",
      installed: true,
      home: join(root, "empty-claude"),
      cockpitAccount: { email: "stale@example.com", organizationUuid: "org-stale", planType: "Pro" },
    },
  ];

  const first = await svc.collectAll(profiles, { refresh: true });
  const qLive = first.byKey["claude:live"];
  assert.equal(qLive.windows.fiveHour.remainingPercent, 25);
  assert.equal(qLive.windows.fiveHour.resetsAt, reset5hSec);
  assert.equal(qLive.windows.weekly.remainingPercent, 66);
  assert.equal(qLive.windows.weekly.resetsAt, reset7dSec);
  assert.equal(qLive.summaryText, "余 25%");
  assert.equal(qLive.source, "claude-cli-stream");

  // 4-day-old plan-usage-history sample must be expired, not masquerading as 86% or "充足".
  const qStale = first.byKey["claude:stale"];
  assert.equal(qStale.windows.fiveHour.remainingPercent, null);
  assert.equal(qStale.windows.fiveHour.detail, "未限流");
  assert.equal(qStale.windows.weekly.remainingPercent, null);
  assert.equal(qStale.windows.weekly.detail, "未限流");

  // After 5h resetsAt passes, 5h clears cleanly while active weekly stays at 66%.
  fakeNowMs = (reset5hSec + 60) * 1000;
  const rolled = await svc.collectAll(profiles, { refresh: true });
  const qRolled = rolled.byKey["claude:live"];
  assert.equal(qRolled.windows.fiveHour.remainingPercent, null);
  assert.equal(qRolled.windows.fiveHour.resetsAt, null);
  assert.equal(qRolled.windows.fiveHour.detail, "未限流");
  assert.equal(qRolled.windows.weekly.remainingPercent, 66);
  assert.equal(qRolled.summaryText, "余 66%");
});

test("QuotaService merges live Antigravity daemon status over stale Cockpit cache", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-daemon-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const homeDir = join(root, "home");
  const cockpitDir = join(root, "cockpit");
  const agyCacheDir = join(cockpitDir, "cache", "quota_api_v1_desktop", "authorized");
  await mkdir(agyCacheDir, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const staleSec = nowSec - 12 * 3600;
  await writeFile(join(agyCacheDir, "acc.json"), JSON.stringify({
    email: "alice@example.com",
    updatedAt: staleSec,
    payload: {
      quota_summary: {
        groups: [
          {
            buckets: [
              { bucketId: "gemini-5h", remainingFraction: 0.8, resetTime: staleSec + 3600 },
              { bucketId: "gemini-weekly", remainingFraction: 0.61, resetTime: nowSec + 3 * 86400 },
              { bucketId: "3p-5h", remainingFraction: 1, resetTime: staleSec + 3600 },
            ],
          },
        ],
      },
    },
  }));

  const svc = new QuotaService({
    homeDir,
    cockpitDir,
    nowFn: () => nowSec * 1000,
    env: { AGENT_CONTROL_STRICT_OFFICIAL_ACP: "0" },
    antigravityDaemonReader: async () => ({
      observedAtSec: nowSec,
      userStatus: {
        email: "alice@example.com",
        userTier: { name: "Google AI Ultra" },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: "Gemini 4 Hydrogen (Medium)",
              quotaInfo: { remainingFraction: 0.9047, resetTime: new Date((nowSec + 14940) * 1000).toISOString() },
            },
            {
              label: "Claude Opus 5.5 (High)",
              quotaInfo: { remainingFraction: 1, resetTime: new Date((nowSec + 18000) * 1000).toISOString() },
            },
          ],
        },
      },
    }),
  });

  const res = await svc.collectAll([
    { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root },
  ], { refresh: true });

  const q = res.byKey["antigravity:desktop"];
  assert.equal(q.source, "daemon+cockpit-cache");
  assert.equal(q.planLabel, "AI Ultra");
  assert.equal(q.windows.fiveHour.remainingPercent, 90);
  assert.equal(q.windows.thirdPartyFiveHour.remainingPercent, 100);
  assert.equal(q.windows.weekly.remainingPercent, 61);
  assert.equal(q.windows.weekly.detail, "Cockpit 缓存旧");
  assert.equal(q.updatedAt, nowSec);
});

test("QuotaService uses RetrieveUserQuotaSummary from Antigravity daemon without Cockpit", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nowSec = Math.floor(Date.now() / 1000);
  const svc = new QuotaService({
    homeDir: root,
    cockpitDir: join(root, "no-cockpit"),
    nowFn: () => nowSec * 1000,
    env: { AGENT_CONTROL_STRICT_OFFICIAL_ACP: "0" },
    antigravityDaemonReader: async () => ({
      observedAtSec: nowSec,
      quotaSummary: {
        groups: [
          {
            buckets: [
              { bucketId: "gemini-weekly", remainingFraction: 0.3207, resetTime: new Date((nowSec + 3 * 86400) * 1000).toISOString() },
              { bucketId: "gemini-5h", remainingFraction: 0.882, resetTime: new Date((nowSec + 14400) * 1000).toISOString() },
            ],
          },
          {
            buckets: [
              { bucketId: "3p-weekly", remainingFraction: 1 },
              { bucketId: "3p-5h", remainingFraction: 1 },
            ],
          },
        ],
      },
      userStatus: {
        email: "alice@example.com",
        userTier: { name: "Google AI Ultra" },
      },
    }),
  });

  const res = await svc.collectAll([
    { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root },
  ], { refresh: true });

  const q = res.byKey["antigravity:desktop"];
  assert.equal(q.source, "daemon");
  assert.equal(q.planLabel, "AI Ultra");
  assert.equal(q.accountLabel, "alice@example.com");
  assert.equal(q.windows.fiveHour.remainingPercent, 88);
  assert.equal(q.windows.weekly.remainingPercent, 32);
  assert.equal(q.windows.thirdPartyFiveHour.remainingPercent, 100);
  assert.equal(q.windows.thirdPartyWeekly.remainingPercent, 100);
  assert.equal(q.summaryText, "余 32%");
});

test("QuotaService ignores stale Cockpit cache when Antigravity daemon is unavailable", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cockpitDir = join(root, "cockpit");
  const agyCacheDir = join(cockpitDir, "cache", "quota_api_v1_desktop", "authorized");
  await mkdir(agyCacheDir, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const staleSec = nowSec - 10 * 3600;
  await writeFile(join(agyCacheDir, "acc.json"), JSON.stringify({
    email: "alice@example.com",
    updatedAt: staleSec,
    payload: {
      quota_summary: {
        groups: [
          {
            buckets: [
              { bucketId: "gemini-weekly", remainingFraction: 0.61, resetTime: nowSec + 3 * 86400 },
              { bucketId: "gemini-5h", remainingFraction: 0.8, resetTime: staleSec + 3600 },
            ],
          },
        ],
      },
    },
  }));

  const svc = new QuotaService({
    homeDir: root,
    cockpitDir,
    nowFn: () => nowSec * 1000,
    env: { AGENT_CONTROL_STRICT_OFFICIAL_ACP: "0" },
    antigravityDaemonReader: async () => null,
  });

  const res = await svc.collectAll([
    { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root },
  ], { refresh: true });

  const q = res.byKey["antigravity:desktop"];
  assert.equal(q.source, "none");
  assert.equal(q.summaryText, "待连接");
  assert.equal(q.buckets.length, 0);
});

test("strict official ACP mode skips private Antigravity RPC even with a live advertised daemon", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-strict-"));
  const daemonDir = join(root, ".gemini", "antigravity", "daemon");
  let requests = 0;
  const daemon = createServer((req, res) => {
    requests++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ response: { groups: [] } }));
  });
  await new Promise((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => daemon.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(daemonDir, { recursive: true });
  await writeFile(join(daemonDir, "hub_fixture.json"), JSON.stringify({
    httpPort: daemon.address().port, csrfToken: "fixture-csrf",
  }));

  const profile = { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root };
  for (const env of [{ AGENT_CONTROL_STRICT_OFFICIAL_ACP: "1" }, {}]) {
    const strict = new QuotaService({ homeDir: root, env });
    const result = await strict.collectAll([profile], { refresh: true });
    assert.notEqual(result.quotas[0].source, "daemon");
    assert.equal(requests, 0);
  }

  const legacy = new QuotaService({ homeDir: root, env: { AGENT_CONTROL_STRICT_OFFICIAL_ACP: "0" } });
  assert.equal((await legacy.collectAll([profile], { refresh: true })).quotas[0].source, "daemon");
  assert.equal(requests, 2);
});

test("QuotaService reads official agy usage --json in strict official ACP mode with zero token cost", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const nowSec = Math.floor(Date.now() / 1000);
  const reset5hIso = new Date((nowSec + 2 * 3600) * 1000).toISOString();
  const resetWeeklyIso = new Date((nowSec + 6 * 86400) * 1000).toISOString();
  const mockAgy = join(root, "mock-agy.mjs");
  await writeFile(mockAgy, [
    "#!/usr/bin/env node",
    'if (process.argv[2] !== "usage" || process.argv[3] !== "--json") process.exit(2);',
    `process.stdout.write(JSON.stringify(${JSON.stringify({
      status: "SUCCESS",
      usage: { total_tokens: 0 },
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.582, reset_time: resetWeeklyIso },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.3604, reset_time: reset5hIso },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    })}));`,
  ].join("\n"), "utf8");
  await chmod(mockAgy, 0o755);

  const svc = new QuotaService({
    homeDir: root,
    cockpitDir: join(root, "no-cockpit"),
    nowFn: () => nowSec * 1000,
    env: { ...process.env, AGY_BIN: mockAgy, AGENT_CONTROL_STRICT_OFFICIAL_ACP: "1" },
  });

  const res = await svc.collectAll([
    { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root },
  ], { refresh: true });

  const q = res.byKey["antigravity:desktop"];
  assert.equal(q.source, "agy-cli");
  assert.equal(q.summaryText, "余 36%");
  assert.equal(q.windows.fiveHour.remainingPercent, 36);
  assert.equal(q.windows.weekly.remainingPercent, 58);
  assert.equal(q.windows.thirdPartyFiveHour.remainingPercent, 100);
  assert.equal(q.windows.thirdPartyWeekly.remainingPercent, 100);
  assert.deepEqual(q.buckets.map((b) => b.id), ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
  assert.equal(q.buckets[2].detail, "满额");
});

test("QuotaService keeps last-known-good Antigravity CLI quota on transient failure and recovers", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-agy-fallback-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  let nowMs = Math.floor(Date.now() / 1000) * 1000;
  let phase = "ok";
  const reset5hIso = new Date(nowMs + 2 * 3600 * 1000).toISOString();
  const svc = new QuotaService({
    homeDir: root,
    cockpitDir: join(root, "no-cockpit"),
    nowFn: () => nowMs,
    env: { ...process.env, AGENT_CONTROL_STRICT_OFFICIAL_ACP: "1" },
    antigravityCliReader: async () => {
      if (phase === "fail") throw new Error("timeout");
      const frac = phase === "recovered" ? 0.82 : 0.64;
      return {
        quotaSummary: {
          groups: [
            {
              buckets: [
                { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", remainingFraction: frac, resetTime: reset5hIso },
              ],
            },
          ],
        },
        observedAtSec: Math.floor(nowMs / 1000),
      };
    },
  });

  const profile = { id: "desktop", provider: "antigravity", profileType: "desktop", installed: true, home: root };

  const r1 = await svc.collectAll([profile], { refresh: true });
  assert.equal(r1.byKey["antigravity:desktop"].source, "agy-cli");
  assert.equal(r1.byKey["antigravity:desktop"].windows.fiveHour.remainingPercent, 64);

  // Transient CLI timeout/failure falls back to last-known-good snapshot instead of blanking out.
  nowMs += 60_000;
  phase = "fail";
  const r2 = await svc.collectAll([profile], { refresh: true });
  assert.equal(r2.byKey["antigravity:desktop"].source, "agy-cli-cached");
  assert.equal(r2.byKey["antigravity:desktop"].windows.fiveHour.remainingPercent, 64);

  // Degraded cache retries after 5s (not stuck for full 30s TTL) and recovers cleanly.
  nowMs += 6_000;
  phase = "recovered";
  const r3 = await svc.collectAll([profile], { refresh: false });
  assert.equal(r3.byKey["antigravity:desktop"].source, "agy-cli");
  assert.equal(r3.byKey["antigravity:desktop"].windows.fiveHour.remainingPercent, 82);
});

test("QuotaService filters Codex rollout by workspace accountId, picks latest event timestamp over mtime, and marks workspace depletion as exhausted", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-codex-ws-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const codexHome = join(root, ".codex");
  const sessionsDir = join(codexHome, "sessions", "2026", "12", "12");
  await mkdir(sessionsDir, { recursive: true });

  const nowSec = 1797059100; // 15:05 UTC+8
  const staleSnapSec = nowSec - 5 * 3600; // 10:05 UTC+8 (older event, expired 5h reset)
  const depletedSec = nowSec - 600; // 14:55 UTC+8 (newer event, exhausted)

  // File A: older session touched later (newer mtime) with stale 09:42 snapshot
  const fileStaleTouchedLate = join(sessionsDir, "rollout-stale-touched.jsonl");
  await writeFile(fileStaleTouchedLate, [
    JSON.stringify({ type: "session_meta", payload: { id: "s-stale", creator_account_id: "ws-old-746" } }),
    JSON.stringify({
      timestamp: new Date(staleSnapSec * 1000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          plan_type: "team",
          primary: { used_percent: 0, window_minutes: 300, resets_at: nowSec - 1200 },
          secondary: { used_percent: 51, window_minutes: 10080, resets_at: nowSec + 86400 },
        },
      },
    }),
  ].join("\n") + "\n", "utf8");

  // File B: truly newer depleted session with buckets followed by empty premium depleted event
  const fileDepleted = join(sessionsDir, "rollout-depleted.jsonl");
  await writeFile(fileDepleted, [
    JSON.stringify({ type: "session_meta", payload: { id: "s-dep", creator_account_id: "ws-old-746" } }),
    JSON.stringify({
      timestamp: new Date((depletedSec - 1) * 1000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          plan_type: "team",
          primary: { used_percent: 100, window_minutes: 300, resets_at: nowSec + 7000 },
          secondary: { used_percent: 16, window_minutes: 10080, resets_at: nowSec + 500000 },
        },
      },
    }),
    JSON.stringify({
      timestamp: new Date(depletedSec * 1000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "premium",
          primary: null,
          secondary: null,
          credits: { has_credits: false, unlimited: false, balance: null },
          plan_type: "team",
          rate_limit_reached_type: "workspace_member_credits_depleted",
        },
      },
    }),
  ].join("\n") + "\n", "utf8");

  // Make the stale file have a newer mtime (reproducing Codex Desktop touching an old thread)
  await utimes(fileDepleted, new Date((nowSec - 500) * 1000), new Date((nowSec - 500) * 1000));
  await utimes(fileStaleTouchedLate, new Date((nowSec - 100) * 1000), new Date((nowSec - 100) * 1000));

  let nowMs = nowSec * 1000;
  let rpcMode = "none";
  let rpcCalls = 0;
  const svc = new QuotaService({
    homeDir: root,
    cockpitDir: join(root, "no-cockpit"),
    ttlMs: 30_000,
    nowFn: () => nowMs,
    codexQuotaReader: async (_profile, { refresh }) => {
      rpcCalls += 1;
      if (rpcMode === "empty-depleted") {
        return {
          ordinaryUsageAllowed: false,
          accountId: "ws-old-746",
          rateLimits: {
            limitId: "premium",
            primary: null,
            secondary: null,
            planType: "team",
            rateLimitReachedType: "workspace_member_credits_depleted",
          },
          updatedAt: nowSec,
          source: "rpc",
        };
      }
      if (rpcMode === "new-workspace" && refresh) {
        return {
          ordinaryUsageAllowed: true,
          accountId: "ws-new-9a4",
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: nowSec + 18000 },
            secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: nowSec + 604800 },
            planType: "team",
          },
          updatedAt: nowSec,
          source: "rpc",
        };
      }
      return null;
    },
  });

  // 1) Old workspace rollout fallback must pick newer event (fileDepleted) and merge buckets + depleted status
  const oldProfile = {
    id: "default",
    provider: "codex",
    installed: true,
    home: codexHome,
    account: { email: "user@example.com", accountId: "ws-old-746", authFingerprint: "fp-old" },
  };
  const rOld = await svc.collectAll([oldProfile], { refresh: true });
  const qOld = rOld.byKey["codex:default"];
  assert.equal(qOld.statusTone, "exhausted");
  assert.equal(qOld.summaryText, "耗尽");
  assert.match(qOld.statusDetail, /工作空间额度已耗尽/);
  assert.equal(qOld.workspaceId, "ws-old-746");
  assert.equal(qOld.windows.fiveHour.remainingPercent, 0);
  assert.equal(qOld.windows.weekly.remainingPercent, 84);

  // 2) Empty-bucket workspace depletion via RPC must still produce statusTone="exhausted" (never "unknown")
  rpcMode = "empty-depleted";
  const rDep = await svc.collectAll([oldProfile], { refresh: true });
  assert.equal(rDep.byKey["codex:default"].statusTone, "exhausted");
  assert.equal(rDep.byKey["codex:default"].summaryText, "耗尽");
  assert.match(rDep.byKey["codex:default"].statusDetail, /工作空间额度已耗尽/);

  // 3) Switching workspace changes authFingerprint/accountId -> bypasses 30s TTL immediately and passes refresh=true
  rpcMode = "new-workspace";
  nowMs += 2_000; // well within 30s TTL
  const newProfile = {
    ...oldProfile,
    account: { email: "user@example.com", accountId: "ws-new-9a4", authFingerprint: "fp-new" },
  };
  const rNew = await svc.collectAll([newProfile], { refresh: false });
  const qNew = rNew.byKey["codex:default"];
  assert.equal(qNew.workspaceId, "ws-new-9a4");
  assert.equal(qNew.statusTone, "ok");
  assert.equal(qNew.summaryText, "余 100%");
  assert.equal(qNew.windows.fiveHour.remainingPercent, 100);
  assert.equal(qNew.windows.weekly.remainingPercent, 100);

  // 4) Even if RPC fails on the new workspace, rollout fallback must ignore old workspace's rollouts
  rpcMode = "none";
  const rNewFallback = await svc.collectAll([newProfile], { refresh: true });
  assert.equal(rNewFallback.byKey["codex:default"].buckets.length, 0);
  assert.equal(rNewFallback.byKey["codex:default"].workspaceId, "ws-new-9a4");
  assert.ok(rpcCalls >= 4);
});

test("QuotaService parses creator_account_id from >8KB truncated session_meta and live-queries fresh workspace on cold boot", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-quota-codex-bigmeta-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const codexHome = join(root, ".codex");
  const sessionsDir = join(codexHome, "sessions", "2026", "12", "12");
  await mkdir(sessionsDir, { recursive: true });

  const nowSec = 1797062400;
  // Real Codex session_meta line > 16KB due to base_instructions (truncated past HEAD_READ_BYTES=8KB).
  const bigSessionMeta = JSON.stringify({
    timestamp: new Date((nowSec - 300) * 1000).toISOString(),
    type: "session_meta",
    payload: {
      account_scoped: true,
      creator_account_id: "ws-old-746",
      id: "s-big",
      base_instructions: { text: "X".repeat(20_000) },
    },
  });
  await writeFile(join(sessionsDir, "rollout-big-meta.jsonl"), [
    bigSessionMeta,
    JSON.stringify({
      timestamp: new Date((nowSec - 120) * 1000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "premium",
          primary: null,
          secondary: null,
          credits: { has_credits: false, unlimited: false, balance: null },
          plan_type: "team",
          rate_limit_reached_type: "workspace_member_credits_depleted",
        },
      },
    }),
  ].join("\n") + "\n", "utf8");

  const rpcCalls = [];
  const svc = new QuotaService({
    homeDir: root,
    cockpitDir: join(root, "no-cockpit"),
    ttlMs: 30_000,
    nowFn: () => nowSec * 1000,
    codexQuotaReader: async (_profile, { refresh }) => {
      rpcCalls.push(Boolean(refresh));
      if (!refresh) return null; // cold boot: client not yet connected
      return {
        ordinaryUsageAllowed: true,
        accountId: "ws-new-9a4",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: nowSec + 18000 },
          secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: nowSec + 604800 },
          planType: "team",
        },
        updatedAt: nowSec,
        source: "rpc",
      };
    },
  });

  const coldNewWorkspaceProfile = {
    id: "default",
    provider: "codex",
    installed: true,
    home: codexHome,
    account: {
      signedIn: true,
      email: "user@example.com",
      accountId: "ws-new-9a4",
      planType: "team",
      authFingerprint: "fp-cold-new",
    },
  };

  const res = await svc.collectAll([coldNewWorkspaceProfile], { refresh: false });
  const q = res.byKey["codex:default"];
  // Must NOT leak ws-old-746's depleted rollout despite >8KB truncated session_meta,
  // and must automatically fetch fresh ws-new-9a4 quota via live RPC.
  assert.equal(q.workspaceId, "ws-new-9a4");
  assert.equal(q.statusTone, "ok");
  assert.equal(q.summaryText, "余 100%");
  assert.equal(q.windows.fiveHour.remainingPercent, 100);
  assert.equal(q.windows.weekly.remainingPercent, 100);
  assert.deepEqual(rpcCalls, [false, true]);
});
