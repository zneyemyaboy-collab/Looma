import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildWebhookRequest,
  cleanPlainPreview,
  MobileNotificationService,
} from "../src/notification-service.mjs";
import {
  classifyProfileError,
  isTurnTimeoutError,
  normalizeProfileHealth,
} from "../src/profile-health.mjs";

function createFakeHub() {
  return {
    listThreadsMeta: () => ({
      "codex:default:t1": { customName: "修复登录鉴权" },
      "antigravity:desktop:t2": { customName: "小学英语课件制作" },
      "codex:default:internal_1": { internal: true },
    }),
    getCachedThreadTitle: (tid) => (tid === "deepseek:default:t3" ? "数据库索引优化" : ""),
  };
}

test("config persistence, secret redaction, and URL validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "looma-notify-test-"));
  try {
    const svc = new MobileNotificationService({ dataDir: dir, hub: createFakeHub() });
    const initial = await svc.load();
    assert.equal(initial.enabled, false);
    assert.equal(initial.onTaskCompleted, true);
    assert.equal(initial.onApprovalRequired, true);
    assert.equal(initial.onModelIssue, true);
    assert.equal(initial.webhook.secretConfigured, false);

    await assert.rejects(
      () => svc.updateConfig({ webhook: { enabled: true, url: "ftp://invalid.local/hook" } }),
      /http:\/\/ 或 https:\/\//,
    );

    const updated = await svc.updateConfig({
      enabled: true,
      onTaskCompleted: true,
      onApprovalRequired: true,
      onModelIssue: false,
      quotaLowThreshold: 15,
      webhook: {
        enabled: true,
        preset: "feishu",
        url: "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
        secret: "super-secret-key",
      },
    });
    assert.equal(updated.enabled, true);
    assert.equal(updated.onModelIssue, false);
    assert.equal(updated.quotaLowThreshold, 15);
    assert.equal(updated.webhook.preset, "feishu");
    assert.equal(updated.webhook.secretConfigured, true);
    assert.equal("secret" in updated.webhook, false);

    // Reload from disk and verify secret stays preserved even if omitted in next update
    const svc2 = new MobileNotificationService({ dataDir: dir, hub: createFakeHub() });
    const reloaded = await svc2.load();
    assert.equal(reloaded.enabled, true);
    assert.equal(reloaded.webhook.secretConfigured, true);
    assert.equal(svc2.getRawConfig().webhook.secret, "super-secret-key");

    const cleared = await svc2.updateConfig({ webhook: { clearSecret: true } });
    assert.equal(cleared.webhook.secretConfigured, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("classifies task completed, approval required, and model issues with dedupe", async () => {
  let nowMs = 1_700_000_000_000;
  const emitted = [];
  const svc = new MobileNotificationService({
    hub: createFakeHub(),
    onNotice: (n) => emitted.push(n),
    now: () => nowMs,
  });

  // Disabled by default -> no notices
  svc.handleHubEvent("server_request", {
    request: { id: "req_0", provider: "codex", threadId: "codex:default:t1", title: "执行命令", command: "npm test" },
  });
  assert.equal(emitted.length, 0);

  await svc.updateConfig({ enabled: true });

  // 1. Approval request & deduplication by request id
  svc.handleHubEvent("server_request", {
    request: { id: "req_1", provider: "codex", threadId: "codex:default:t1", title: "执行命令", command: "npm run build" },
  });
  svc.handleHubEvent("server_request", {
    request: { id: "req_1", provider: "codex", threadId: "codex:default:t1", title: "执行命令", command: "npm run build" },
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, "approval_required");
  assert.equal(emitted[0].severity, "urgent");
  assert.match(emitted[0].title, /权限待审批 · Codex/);
  assert.match(emitted[0].body, /修复登录鉴权/);

  // 1b. UserInput confirmation & human verification
  svc.handleHubEvent("server_request", {
    request: { id: "req_2", kind: "userInput", provider: "antigravity", threadId: "antigravity:desktop:t2", title: "请选择模板风格" },
  });
  assert.equal(emitted.length, 2);
  assert.match(emitted[1].title, /需要你的确认 · Antigravity/);

  svc.handleHubEvent("human_verify_created", { id: "hv_1", title: "请输入短信验证码", threadId: "codex:default:t1" });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].kind, "approval_required");

  // 2. Task completed (Codex + Unified), ignoring interrupted & internal thread
  svc.handleHubEvent("provider_event", {
    type: "codex_notification",
    method: "turn/completed",
    provider: "codex",
    threadId: "codex:default:t1",
    params: {
      turn: {
        id: "turn_1",
        status: "completed",
        items: [{ type: "agentMessage", text: "已完成 **鉴权修复**，详见 [server.mjs](file:///a/server.mjs)" }],
      },
    },
  });
  // Duplicate same turnId -> ignored
  svc.handleHubEvent("provider_event", {
    type: "codex_notification",
    method: "turn/completed",
    provider: "codex",
    threadId: "codex:default:t1",
    params: { turn: { id: "turn_1", status: "completed" } },
  });
  // Interrupted turn -> ignored
  svc.handleHubEvent("provider_event", {
    type: "turn_completed",
    provider: "antigravity",
    threadId: "antigravity:desktop:t2",
    turnId: "turn_2",
    status: "interrupted",
  });
  // Internal thread -> ignored
  svc.handleHubEvent("provider_event", {
    type: "turn_completed",
    provider: "codex",
    threadId: "codex:default:internal_1",
    turnId: "turn_int",
    status: "completed",
  });
  assert.equal(emitted.length, 4);
  assert.equal(emitted[3].kind, "task_completed");
  assert.match(emitted[3].title, /任务已完成 · Codex/);
  assert.match(emitted[3].body, /已完成 鉴权修复/);

  // 3. Model issues: stream error + failed turn within 8s collapses into 1 alert
  svc.handleHubEvent("provider_event", {
    type: "codex_notification",
    method: "error",
    provider: "codex",
    threadId: "codex:default:t1",
    params: { willRetry: false, error: { message: "429 Too Many Requests: rate limit exceeded" } },
  });
  nowMs += 1_500;
  svc.handleHubEvent("provider_event", {
    type: "codex_notification",
    method: "turn/completed",
    provider: "codex",
    threadId: "codex:default:t1",
    params: { turn: { id: "turn_err_1", status: "failed", error: { message: "429 rate limit exceeded" } } },
  });
  assert.equal(emitted.length, 5);
  assert.equal(emitted[4].kind, "model_issue");
  assert.match(emitted[4].title, /模型限流\/额度不足 · Codex/);

  // Ignorable writer lock conflict should NOT alert
  nowMs += 15_000;
  svc.handleHubEvent("provider_event", {
    type: "turn_completed",
    provider: "codex",
    threadId: "codex:default:t1",
    turnId: "turn_lock",
    status: "failed",
    error: { message: "thread already has an active writer" },
  });
  assert.equal(emitted.length, 5);

  // Profile health degradation (first snapshot seeds, second triggers on transition)
  svc.handleHubEvent("profiles_updated", {
    profiles: [{ key: "deepseek:default", provider: "deepseek", id: "default", installed: true, health: { status: "healthy" } }],
  });
  assert.equal(emitted.length, 5);
  svc.handleHubEvent("profiles_updated", {
    profiles: [{
      key: "deepseek:default",
      provider: "deepseek",
      id: "default",
      installed: true,
      identityLabel: "主力账号",
      health: { status: "unavailable", reasonCode: "auth", shortReason: "鉴权失效", detail: "401 invalid_api_key" },
    }],
  });
  assert.equal(emitted.length, 6);
  assert.match(emitted[5].title, /模型鉴权失效 · DeepSeek/);

  // Quota low alert (first snapshot seeds, subsequent drop triggers)
  svc.handleQuotaSnapshot([{ provider: "antigravity", buckets: [{ label: "5h 窗口", remainingPercent: 45 }] }]);
  assert.equal(emitted.length, 6);
  svc.handleQuotaSnapshot([{ provider: "antigravity", buckets: [{ label: "5h 窗口", remainingPercent: 8, resetAtText: "20:00" }] }]);
  assert.equal(emitted.length, 7);
  assert.match(emitted[6].title, /模型额度告急 · Antigravity/);
  assert.match(emitted[6].body, /剩余 8%/);

  // Per-event toggle respects disabling onTaskCompleted
  await svc.updateConfig({ onTaskCompleted: false });
  svc.handleHubEvent("provider_event", {
    type: "turn_completed",
    provider: "deepseek",
    threadId: "deepseek:default:t3",
    turnId: "turn_muted",
    status: "completed",
    lastAgentMessage: "索引已建好",
  });
  assert.equal(emitted.length, 7);
});

test("webhook payload formatters and test dispatch", async () => {
  const sample = {
    id: "ntf_1",
    kind: "approval_required",
    severity: "urgent",
    title: "权限待审批 · Codex",
    body: "「部署脚本」命令：npm run deploy",
    threadId: "codex:default:t1",
    provider: "codex",
  };

  const sc = buildWebhookRequest({ preset: "serverchan", url: "https://sctapi.ftqq.com/SCT123.send" }, sample);
  assert.equal(JSON.parse(sc.body).desp, sample.body);

  const wecom = buildWebhookRequest({ preset: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x" }, sample);
  assert.equal(JSON.parse(wecom.body).msgtype, "markdown");

  const feishu = buildWebhookRequest({ preset: "feishu", url: "https://open.feishu.cn/hook/1", secret: "sec1" }, sample, { now: 1700000000000 });
  const feishuJson = JSON.parse(feishu.body);
  assert.equal(feishuJson.msg_type, "text");
  assert.ok(feishuJson.sign);

  const ding = buildWebhookRequest({ preset: "dingtalk", url: "https://oapi.dingtalk.com/robot/send?access_token=abc", secret: "SEC123" }, sample, { now: 1700000000000 });
  assert.match(ding.url, /timestamp=1700000000000&sign=/);

  const ntfy = buildWebhookRequest({ preset: "ntfy", url: "https://ntfy.sh/looma-demo", secret: "tok" }, sample);
  assert.equal(ntfy.headers.Priority, "high");
  assert.equal(ntfy.headers.Authorization, "Bearer tok");

  assert.equal(cleanPlainPreview("```js\nconst a=1;\n```\n已更新 **配置**"), "[代码] 已更新 配置");

  // Mocked fetch test notification
  const calls = [];
  const svc = new MobileNotificationService({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ errcode: 0, errmsg: "ok" }),
      };
    },
  });
  const res = await svc.sendTestNotification({
    testWebhook: true,
    webhookOverride: { enabled: true, preset: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo" },
  });
  assert.equal(res.ok, true);
  assert.equal(res.webhookResult.ok, true);
  assert.equal(calls.length, 1);

  // Business-level errcode != 0 reported as failure
  const failSvc = new MobileNotificationService({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ errcode: 93000, errmsg: "invalid webhook url" }),
    }),
  });
  const failRes = await failSvc.sendTestNotification({
    testWebhook: true,
    webhookOverride: { enabled: true, preset: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=bad" },
  });
  assert.equal(failRes.webhookResult.ok, false);
  assert.match(failRes.webhookResult.detail, /invalid webhook url/);
});

test("turn_timeout classifies separately from network errors, cleans legacy health, and titles notifications accurately", async () => {
  const legacyErr = new Error("Antigravity ACP 请求超时 (session/prompt)");
  assert.equal(isTurnTimeoutError(legacyErr), true);
  assert.equal(classifyProfileError(legacyErr).reasonCode, "turn_timeout");

  const idleErr = Object.assign(new Error("Antigravity 单回合超过 20 分钟无新响应 (session/prompt)"), {
    code: "turn_timeout",
  });
  assert.equal(isTurnTimeoutError(idleErr), true);
  assert.equal(classifyProfileError(idleErr).reasonCode, "turn_timeout");

  const cleaned = normalizeProfileHealth({
    status: "unavailable",
    reasonCode: "network",
    shortReason: "线路不通",
    detail: "Antigravity ACP 请求超时 (session/prompt)",
  });
  assert.equal(cleaned.status, "unknown");
  assert.equal(cleaned.reasonCode, "");
  assert.equal(cleaned.detail, "");

  const emitted = [];
  const svc = new MobileNotificationService({
    hub: createFakeHub(),
    onNotice: (n) => emitted.push(n),
  });
  await svc.updateConfig({ enabled: true });
  svc.handleHubEvent("provider_event", {
    type: "turn_completed",
    provider: "antigravity",
    threadId: "antigravity:desktop:t2",
    turnId: "turn_timeout_1",
    status: "failed",
    error: idleErr,
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].title, "任务执行超时 · Antigravity");
  assert.match(emitted[0].body, /小学英语课件制作/);

  // Profile health update with turn_timeout must not fire profile-level network alert
  svc.handleHubEvent("profiles_updated", {
    profiles: [{ key: "antigravity:desktop", provider: "antigravity", id: "desktop", installed: true, health: { status: "healthy" } }],
  });
  svc.handleHubEvent("profiles_updated", {
    profiles: [{ key: "antigravity:desktop", provider: "antigravity", id: "desktop", installed: true, health: { status: "unavailable", reasonCode: "turn_timeout", detail: idleErr.message } }],
  });
  assert.equal(emitted.length, 1);
});
