import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isInternalAssistantThread, shortText } from "./assistant-signals.mjs";
import {
  classifyProfileError,
  extractErrorMessage,
  isCodexOfficialClientError,
  isIgnorableTurnError,
} from "./profile-health.mjs";

export const WEBHOOK_PRESETS = new Set([
  "custom",
  "serverchan",
  "pushplus",
  "wecom",
  "feishu",
  "dingtalk",
  "bark",
  "ntfy",
]);

export const DEFAULT_NOTIFICATION_CONFIG = Object.freeze({
  enabled: false,
  onTaskCompleted: true,
  onApprovalRequired: true,
  onModelIssue: true,
  onlyWhenBackground: true,
  sound: true,
  vibrate: true,
  quotaLowThreshold: 10,
  webhook: Object.freeze({
    enabled: false,
    preset: "custom",
    url: "",
    secret: "",
  }),
});

const PROVIDER_DISPLAY = {
  codex: "Codex",
  antigravity: "Antigravity",
  deepseek: "DeepSeek",
  claude: "Claude",
  gemini: "Gemini",
  grok: "Grok",
};

function providerDisplayName(provider = "") {
  const id = String(provider || "").trim().toLowerCase();
  if (!id) return "AI";
  return PROVIDER_DISPLAY[id] || id;
}

export function cleanPlainPreview(rawText = "", maxLen = 72) {
  let text = String(rawText || "").trim();
  if (!text) return "";
  text = text
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return shortText(text, maxLen);
}

function summarizeCommand(cmd = "", maxLen = 48) {
  const text = String(cmd || "").replace(/\s+/g, " ").trim();
  return shortText(text, maxLen);
}

export function isValidWebhookUrl(rawUrl = "") {
  const text = String(rawUrl || "").trim();
  if (!text) return false;
  try {
    const parsed = new URL(text);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeNotificationConfig(raw = {}, prev = DEFAULT_NOTIFICATION_CONFIG) {
  const base = prev && typeof prev === "object" ? prev : DEFAULT_NOTIFICATION_CONFIG;
  const src = raw && typeof raw === "object" ? raw : {};
  const rawWh = src.webhook && typeof src.webhook === "object" ? src.webhook : {};
  const baseWh = base.webhook && typeof base.webhook === "object" ? base.webhook : DEFAULT_NOTIFICATION_CONFIG.webhook;

  const presetCandidate = String(rawWh.preset ?? baseWh.preset ?? "custom").trim().toLowerCase();
  const preset = WEBHOOK_PRESETS.has(presetCandidate) ? presetCandidate : "custom";

  const url = String(rawWh.url ?? baseWh.url ?? "").trim().slice(0, 1024);
  let secret = String(baseWh.secret || "");
  if (rawWh.clearSecret === true) {
    secret = "";
  } else if (typeof rawWh.secret === "string" && rawWh.secret.trim().length > 0) {
    secret = rawWh.secret.trim().slice(0, 512);
  }

  const rawThreshold = src.quotaLowThreshold ?? base.quotaLowThreshold ?? 10;
  const parsedThreshold = Number(rawThreshold);
  const quotaLowThreshold = Number.isFinite(parsedThreshold)
    ? Math.max(0, Math.min(50, Math.round(parsedThreshold)))
    : 10;

  return {
    enabled: Boolean(src.enabled ?? base.enabled ?? false),
    onTaskCompleted: (src.onTaskCompleted ?? base.onTaskCompleted ?? true) !== false,
    onApprovalRequired: (src.onApprovalRequired ?? base.onApprovalRequired ?? true) !== false,
    onModelIssue: (src.onModelIssue ?? base.onModelIssue ?? true) !== false,
    onlyWhenBackground: (src.onlyWhenBackground ?? base.onlyWhenBackground ?? true) !== false,
    sound: (src.sound ?? base.sound ?? true) !== false,
    vibrate: (src.vibrate ?? base.vibrate ?? true) !== false,
    quotaLowThreshold,
    webhook: {
      enabled: Boolean(rawWh.enabled ?? baseWh.enabled ?? false),
      preset,
      url,
      secret,
    },
  };
}

export function serializeNotificationConfigForClient(cfg = DEFAULT_NOTIFICATION_CONFIG) {
  const norm = normalizeNotificationConfig(cfg);
  return {
    enabled: norm.enabled,
    onTaskCompleted: norm.onTaskCompleted,
    onApprovalRequired: norm.onApprovalRequired,
    onModelIssue: norm.onModelIssue,
    onlyWhenBackground: norm.onlyWhenBackground,
    sound: norm.sound,
    vibrate: norm.vibrate,
    quotaLowThreshold: norm.quotaLowThreshold,
    webhook: {
      enabled: norm.webhook.enabled,
      preset: norm.webhook.preset,
      url: norm.webhook.url,
      secretConfigured: Boolean(norm.webhook.secret),
    },
  };
}

function kindEmoji(kind = "") {
  if (kind === "approval_required") return "🔐";
  if (kind === "model_issue") return "⚠️";
  if (kind === "task_completed") return "✅";
  return "🔔";
}

export function buildWebhookRequest(webhookCfg = {}, notice = {}, { now = Date.now() } = {}) {
  const preset = WEBHOOK_PRESETS.has(String(webhookCfg.preset || "").toLowerCase())
    ? String(webhookCfg.preset).toLowerCase()
    : "custom";
  let targetUrl = String(webhookCfg.url || "").trim();
  const secret = String(webhookCfg.secret || "").trim();
  const title = String(notice.title || "Cantor 通知").trim();
  const body = String(notice.body || "").trim();
  const emoji = kindEmoji(notice.kind);
  const fullText = `${emoji} ${title}${body ? `\n${body}` : ""}`;
  const headers = { "Content-Type": "application/json; charset=utf-8" };

  if (preset === "serverchan") {
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify({ title: `${emoji} ${title}`, desp: body || title }),
    };
  }

  if (preset === "pushplus") {
    const payload = {
      title: `${emoji} ${title}`,
      content: body || title,
      template: "txt",
    };
    if (secret) payload.token = secret;
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    };
  }

  if (preset === "wecom") {
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: {
          content: `**${emoji} ${title}**\n${body || ""}`.trim(),
        },
      }),
    };
  }

  if (preset === "feishu") {
    const payload = {
      msg_type: "text",
      content: { text: fullText },
    };
    if (secret) {
      const timestamp = String(Math.floor(now / 1000));
      const sign = createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
      payload.timestamp = timestamp;
      payload.sign = sign;
    }
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    };
  }

  if (preset === "dingtalk") {
    if (secret) {
      const timestamp = String(now);
      const stringToSign = `${timestamp}\n${secret}`;
      const sign = encodeURIComponent(
        createHmac("sha256", secret).update(stringToSign).digest("base64"),
      );
      const sep = targetUrl.includes("?") ? "&" : "?";
      targetUrl = `${targetUrl}${sep}timestamp=${timestamp}&sign=${sign}`;
    }
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify({
        msgtype: "text",
        text: { content: fullText },
      }),
    };
  }

  if (preset === "bark") {
    const payload = {
      title: `${emoji} ${title}`,
      body: body || title,
      group: "Cantor",
      level: notice.severity === "urgent" ? "timeSensitive" : "active",
    };
    if (secret) headers.Authorization = `Bearer ${secret}`;
    return {
      url: targetUrl,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    };
  }

  if (preset === "ntfy") {
    const ntfyHeaders = {
      "Content-Type": "text/plain; charset=utf-8",
      Title: title,
      Priority: notice.severity === "urgent" ? "high" : "default",
      Tags: notice.kind === "approval_required"
        ? "lock"
        : (notice.kind === "model_issue" ? "warning" : "white_check_mark"),
    };
    if (secret) ntfyHeaders.Authorization = `Bearer ${secret}`;
    return {
      url: targetUrl,
      method: "POST",
      headers: ntfyHeaders,
      body: body || title,
    };
  }

  // Generic custom JSON webhook
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return {
    url: targetUrl,
    method: "POST",
    headers,
    body: JSON.stringify({
      event: "looma_notification",
      id: notice.id || "",
      kind: notice.kind || "test",
      severity: notice.severity || "normal",
      title,
      body,
      text: fullText,
      provider: notice.provider || "",
      threadId: notice.threadId || "",
      requestId: notice.requestId || "",
      createdAt: notice.createdAt || new Date(now).toISOString(),
    }),
  };
}

function modelIssueTitleByReason(reasonCode = "", providerName = "AI") {
  switch (reasonCode) {
    case "rate_limit":
      return `模型限流/额度不足 · ${providerName}`;
    case "auth":
      return `模型鉴权失效 · ${providerName}`;
    case "official_client_only":
      return `模型受客户端限制 · ${providerName}`;
    case "turn_timeout":
      return `任务执行超时 · ${providerName}`;
    case "network":
      return `模型线路异常 · ${providerName}`;
    default:
      return `模型执行异常 · ${providerName}`;
  }
}

export class MobileNotificationService {
  #dataDir;
  #hub;
  #onNotice;
  #fetchImpl;
  #now;
  #config = normalizeNotificationConfig(DEFAULT_NOTIFICATION_CONFIG);
  #recentNotices = [];
  #seenDedupeKeys = new Map();
  #lastThreadIssueAt = new Map();
  #lastProfileState = new Map();
  #lastQuotaAlertAt = new Map();
  #profileStateSeeded = false;
  #quotaSeeded = false;
  #lastWebhookStatus = null;

  constructor({
    dataDir = "",
    hub = null,
    onNotice = null,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
  } = {}) {
    this.#dataDir = String(dataDir || "").trim();
    this.#hub = hub;
    this.#onNotice = typeof onNotice === "function" ? onNotice : null;
    this.#fetchImpl = fetchImpl;
    this.#now = typeof now === "function" ? now : () => Date.now();
  }

  get configPath() {
    return this.#dataDir ? resolve(this.#dataDir, "mobile-notifications.json") : "";
  }

  async load() {
    if (!this.configPath) return this.getPublicConfig();
    try {
      const raw = await readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw);
      this.#config = normalizeNotificationConfig(parsed, DEFAULT_NOTIFICATION_CONFIG);
    } catch {
      this.#config = normalizeNotificationConfig(DEFAULT_NOTIFICATION_CONFIG);
    }
    return this.getPublicConfig();
  }

  getRawConfig() {
    return {
      ...this.#config,
      webhook: { ...this.#config.webhook },
    };
  }

  getPublicConfig() {
    return {
      ...serializeNotificationConfigForClient(this.#config),
      lastWebhookStatus: this.#lastWebhookStatus,
    };
  }

  async updateConfig(patch = {}) {
    const next = normalizeNotificationConfig(patch, this.#config);
    if (next.webhook.enabled && next.webhook.url && !isValidWebhookUrl(next.webhook.url)) {
      throw Object.assign(new Error("远程推送地址必须是有效的 http:// 或 https:// 链接"), { status: 400 });
    }
    this.#config = next;
    await this.#persistConfig();
    return this.getPublicConfig();
  }

  async #persistConfig() {
    if (!this.configPath) return;
    await mkdir(this.#dataDir, { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(this.#config, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.configPath);
  }

  listRecent({ since = 0, limit = 20 } = {}) {
    const sinceMs = Number(since) || 0;
    const cap = Math.max(1, Math.min(40, Number(limit) || 20));
    const filtered = sinceMs > 0
      ? this.#recentNotices.filter((n) => Number(n.createdAtMs || 0) > sinceMs)
      : this.#recentNotices;
    return filtered.slice(-cap).reverse();
  }

  isKindEnabled(kind = "") {
    if (!this.#config.enabled) return false;
    if (kind === "task_completed") return this.#config.onTaskCompleted !== false;
    if (kind === "approval_required") return this.#config.onApprovalRequired !== false;
    if (kind === "model_issue") return this.#config.onModelIssue !== false;
    if (kind === "test") return true;
    return false;
  }

  #rememberDedupe(dedupeKey, ttlMs = 30 * 60_000) {
    const nowMs = this.#now();
    for (const [k, exp] of this.#seenDedupeKeys.entries()) {
      if (exp <= nowMs) this.#seenDedupeKeys.delete(k);
    }
    if (this.#seenDedupeKeys.has(dedupeKey)) return false;
    this.#seenDedupeKeys.set(dedupeKey, nowMs + ttlMs);
    while (this.#seenDedupeKeys.size > 400) {
      const oldest = this.#seenDedupeKeys.keys().next().value;
      if (oldest === undefined) break;
      this.#seenDedupeKeys.delete(oldest);
    }
    return true;
  }

  #resolveThreadTitle(threadId = "", fallbackTitle = "") {
    const cleanFallback = String(fallbackTitle || "").trim();
    if (threadId && this.#hub) {
      try {
        const meta = this.#hub.listThreadsMeta?.() || {};
        const custom = String(meta[threadId]?.customName || "").trim();
        if (custom) return shortText(custom, 26);
        const cached = String(this.#hub.getCachedThreadTitle?.(threadId) || "").trim();
        if (cached) return shortText(cached, 26);
      } catch {}
    }
    if (cleanFallback) return shortText(cleanFallback, 26);
    return "当前任务";
  }

  #isInternalThread(threadId = "", evt = {}) {
    if (!threadId) return false;
    try {
      const meta = this.#hub?.listThreadsMeta?.() || {};
      if (meta[threadId]?.internal) return true;
    } catch {}
    return isInternalAssistantThread({
      id: threadId,
      title: evt.title,
      cwd: evt.cwd,
      internal: evt.internal,
    });
  }

  emitExternalNotice(rawNotice, opts = {}) {
    if (!this.#config.enabled && !opts.forceEmit) return null;
    return this.#emitNotice(rawNotice, {
      forceEmit: Boolean(this.#config.enabled || opts.forceEmit),
      ttlMs: opts.ttlMs ?? 15 * 60_000,
      dispatchWebhook: opts.dispatchWebhook !== false,
    });
  }

  #emitNotice(rawNotice, { forceEmit = false, ttlMs = 30 * 60_000, dispatchWebhook = true } = {}) {
    if (!rawNotice || typeof rawNotice !== "object") return null;
    const kind = String(rawNotice.kind || "").trim();
    if (!forceEmit && !this.isKindEnabled(kind)) return null;

    const dedupeKey = String(rawNotice.dedupeKey || `${kind}:${rawNotice.id || randomUUID()}`).trim();
    if (!forceEmit && !this.#rememberDedupe(dedupeKey, ttlMs)) return null;

    const nowMs = this.#now();
    const notice = {
      id: String(rawNotice.id || `ntf_${randomUUID().slice(0, 10)}`),
      kind,
      severity: rawNotice.severity === "urgent" ? "urgent" : "normal",
      title: shortText(String(rawNotice.title || "Cantor 通知").trim(), 64),
      body: shortText(String(rawNotice.body || "").trim(), 140),
      threadId: String(rawNotice.threadId || "").trim(),
      provider: String(rawNotice.provider || "").trim(),
      requestId: String(rawNotice.requestId || "").trim(),
      dedupeKey,
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
    };

    this.#recentNotices.push(notice);
    if (this.#recentNotices.length > 40) {
      this.#recentNotices = this.#recentNotices.slice(-40);
    }

    try {
      this.#onNotice?.(notice);
    } catch {}

    if (dispatchWebhook && this.#config.webhook.enabled && isValidWebhookUrl(this.#config.webhook.url)) {
      void this.#dispatchWebhook(this.#config.webhook, notice).catch(() => null);
    }
    return notice;
  }

  async #dispatchWebhook(webhookCfg, notice) {
    if (!webhookCfg?.url || !isValidWebhookUrl(webhookCfg.url)) {
      return { ok: false, error: "未配置有效的远程推送链接" };
    }
    if (typeof this.#fetchImpl !== "function") {
      return { ok: false, error: "当前 Node 环境不支持 fetch" };
    }
    const req = buildWebhookRequest(webhookCfg, notice, { now: this.#now() });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    timer.unref?.();
    try {
      const res = await this.#fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const text = await res.text().catch(() => "");
      let ok = res.ok;
      let detail = `HTTP ${res.status}`;
      if (ok && text) {
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
            ok = false;
            detail = String(parsed.errmsg || `errcode ${parsed.errcode}`);
          } else if (typeof parsed.code === "number" && parsed.code !== 0 && parsed.code !== 200) {
            ok = false;
            detail = String(parsed.msg || parsed.message || `code ${parsed.code}`);
          }
        } catch {}
      } else if (!ok) {
        detail = shortText(text || `HTTP ${res.status}`, 100);
      }
      const status = {
        ok,
        status: res.status,
        detail,
        at: new Date(this.#now()).toISOString(),
      };
      this.#lastWebhookStatus = status;
      return status;
    } catch (err) {
      const status = {
        ok: false,
        status: 0,
        detail: err?.name === "AbortError" ? "远程推送请求超时（8s）" : String(err?.message || "网络错误"),
        at: new Date(this.#now()).toISOString(),
      };
      this.#lastWebhookStatus = status;
      return status;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendTestNotification({ testWebhook = false, webhookOverride = null } = {}) {
    const notice = this.#emitNotice({
      kind: "test",
      severity: "urgent",
      title: "Cantor 通知测试成功",
      body: "任务完成、权限待审批、模型异常都将通过此通道及时提醒你。",
      dedupeKey: `test:${this.#now()}:${randomUUID().slice(0, 6)}`,
    }, { forceEmit: true, dispatchWebhook: false });

    let webhookResult = null;
    const whCfg = webhookOverride && typeof webhookOverride === "object"
      ? normalizeNotificationConfig({ webhook: webhookOverride }, this.#config).webhook
      : this.#config.webhook;

    if (testWebhook && whCfg.url) {
      webhookResult = await this.#dispatchWebhook(whCfg, notice);
    }
    return {
      ok: true,
      notice,
      webhookResult,
    };
  }

  handleHubEvent(eventName, payload = {}) {
    const evt = payload && typeof payload === "object" ? payload : {};

    // 1. 权限待审批 / 需要用户选择
    if (eventName === "server_request") {
      const req = evt.request && typeof evt.request === "object" ? evt.request : null;
      if (!req?.id) return null;
      const tid = String(req.threadId || "").trim();
      if (this.#isInternalThread(tid, req)) return null;
      const pName = providerDisplayName(req.provider);
      const titleLabel = this.#resolveThreadTitle(tid, req.threadTitle);
      const isUserInput = req.kind === "userInput";
      const detailParts = [];
      if (req.title) detailParts.push(String(req.title).trim());
      if (req.command) detailParts.push(`命令：${summarizeCommand(req.command, 46)}`);
      else if (req.filePath) detailParts.push(`文件：${basename(String(req.filePath))}`);
      else if (req.reason) detailParts.push(shortText(req.reason, 56));
      const detail = detailParts.filter(Boolean).join(" · ") || (isUserInput ? "请打开确认你的选项" : "需要你授权后才能继续执行");
      return this.#emitNotice({
        kind: "approval_required",
        severity: "urgent",
        title: `${isUserInput ? "需要你的确认" : "权限待审批"} · ${pName}`,
        body: `「${titleLabel}」${detail}`,
        threadId: tid,
        provider: String(req.provider || ""),
        requestId: String(req.id),
        dedupeKey: `approval:${req.id}`,
      });
    }

    // 1b. 人工验证码 / 二次确认
    if (eventName === "human_verify_created") {
      const vid = String(evt.id || "").trim();
      const titleText = String(evt.title || evt.prompt || "当前任务需要人工验证码或确认").trim();
      return this.#emitNotice({
        kind: "approval_required",
        severity: "urgent",
        title: "需要人工验证 · Cantor",
        body: shortText(titleText, 96),
        threadId: String(evt.threadId || "").trim(),
        provider: String(evt.provider || "").trim(),
        requestId: vid,
        dedupeKey: `human_verify:${vid || this.#now()}`,
      });
    }

    // 2. 账号鉴权失败
    if (eventName === "profile_auth_updated") {
      if (evt.success !== false) return null;
      const pName = providerDisplayName(evt.provider);
      const detail = extractErrorMessage(evt.error) || "登录状态已失效，请重新登录或切换账号";
      return this.#emitNotice({
        kind: "model_issue",
        severity: "urgent",
        title: `模型鉴权失效 · ${pName}`,
        body: shortText(detail, 96),
        provider: String(evt.provider || ""),
        dedupeKey: `auth_fail:${evt.provider || ""}:${evt.profileId || ""}:${Math.floor(this.#now() / 300_000)}`,
      }, { ttlMs: 300_000 });
    }

    // 3. 实例健康度恶化 & 额度快照检测
    if (eventName === "profiles_updated") {
      return this.#handleProfilesUpdated(evt);
    }

    // 4. Provider 流事件（任务完成 / 任务失败 / 模型报错）
    if (eventName === "provider_event") {
      return this.#handleProviderEvent(evt);
    }

    return null;
  }

  #handleProviderEvent(evt) {
    const tid = String(evt.threadId || "").trim();
    if (tid && this.#isInternalThread(tid, evt)) return null;
    const pName = providerDisplayName(evt.provider);

    // 4a. Codex app-server notifications
    if (evt.type === "codex_notification") {
      const method = String(evt.method || "");
      const params = evt.params && typeof evt.params === "object" ? evt.params : {};

      if (method === "error") {
        const errObj = params.error || params;
        const willRetry = params.willRetry === true;
        if (isIgnorableTurnError(errObj)) return null;
        const classified = classifyProfileError(errObj);
        const isCritical = isCodexOfficialClientError(errObj)
          || classified.reasonCode === "auth"
          || classified.reasonCode === "rate_limit"
          || !willRetry;
        if (!isCritical) return null;
        return this.#emitModelIssueForThread({
          threadId: tid,
          provider: evt.provider || "codex",
          error: errObj,
          turnId: String(params.turnId || ""),
          fallbackTitle: evt.title,
        });
      }

      if (method === "turn/completed") {
        const turn = params.turn && typeof params.turn === "object" ? params.turn : {};
        const status = String(turn.status || "completed").toLowerCase();
        if (status === "interrupted" || status === "cancelled" || status === "canceled") return null;
        const turnId = String(turn.id || params.turnId || "").trim();

        if (status === "failed") {
          const rawErr = turn.error || params.error || "Codex 执行失败";
          if (isIgnorableTurnError(rawErr)) return null;
          return this.#emitModelIssueForThread({
            threadId: tid,
            provider: evt.provider || "codex",
            error: rawErr,
            turnId,
            fallbackTitle: evt.title,
          });
        }

        const titleLabel = this.#resolveThreadTitle(tid, evt.title);
        const rawPreview = this.#extractCodexPreview(params);
        const preview = cleanPlainPreview(rawPreview, 68);
        return this.#emitNotice({
          kind: "task_completed",
          severity: "normal",
          title: `任务已完成 · ${pName}`,
          body: `「${titleLabel}」${preview || "已执行完毕，点击查看结果"}`,
          threadId: tid,
          provider: String(evt.provider || "codex"),
          dedupeKey: `completed:${tid}:${turnId || Math.floor(this.#now() / 4000)}`,
        });
      }
      return null;
    }

    // 4b. Unified turn_completed (Antigravity / DeepSeek / Claude / etc.)
    if (evt.type === "turn_completed") {
      const status = String(evt.status || "completed").toLowerCase();
      if (status === "interrupted" || status === "cancelled" || status === "canceled") return null;
      const turnId = String(evt.turnId || evt.turn?.id || "").trim();

      if (status === "failed") {
        const rawErr = evt.error || `${pName} 执行失败`;
        if (isIgnorableTurnError(rawErr)) return null;
        return this.#emitModelIssueForThread({
          threadId: tid,
          provider: evt.provider || "",
          error: rawErr,
          turnId,
          fallbackTitle: evt.title,
        });
      }

      const titleLabel = this.#resolveThreadTitle(tid, evt.title);
      const preview = cleanPlainPreview(evt.lastAgentMessage || "", 68);
      return this.#emitNotice({
        kind: "task_completed",
        severity: "normal",
        title: `任务已完成 · ${pName}`,
        body: `「${titleLabel}」${preview || "已执行完毕，点击查看结果"}`,
        threadId: tid,
        provider: String(evt.provider || ""),
        dedupeKey: `completed:${tid}:${turnId || Math.floor(this.#now() / 4000)}`,
      });
    }

    // 4c. Generic provider error event
    if (evt.type === "error") {
      const rawErr = evt.error || evt.message || `${pName} 模型异常`;
      if (isIgnorableTurnError(rawErr)) return null;
      return this.#emitModelIssueForThread({
        threadId: tid,
        provider: evt.provider || "",
        error: rawErr,
        turnId: String(evt.turnId || ""),
        fallbackTitle: evt.title,
      });
    }

    return null;
  }

  #extractCodexPreview(params = {}) {
    const items = Array.isArray(params?.turn?.items) ? params.turn.items : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it?.type === "agentMessage" && typeof it.text === "string" && it.text.trim()) {
        return it.text;
      }
    }
    return String(params?.lastAgentMessage || "");
  }

  #emitModelIssueForThread({ threadId = "", provider = "", error = null, turnId = "", fallbackTitle = "" }) {
    const nowMs = this.#now();
    // Collapse back-to-back stream error + turn_failed on the same thread within 8s
    if (threadId) {
      const prevAt = this.#lastThreadIssueAt.get(threadId) || 0;
      if (nowMs - prevAt < 8_000) return null;
      this.#lastThreadIssueAt.set(threadId, nowMs);
      while (this.#lastThreadIssueAt.size > 150) {
        const oldest = this.#lastThreadIssueAt.keys().next().value;
        if (oldest === undefined) break;
        this.#lastThreadIssueAt.delete(oldest);
      }
    }
    const pName = providerDisplayName(provider);
    const classified = classifyProfileError(error);
    const detail = shortText(extractErrorMessage(error) || classified.shortReason || "模型响应异常", 90);
    const titleLabel = threadId ? this.#resolveThreadTitle(threadId, fallbackTitle) : "";
    return this.#emitNotice({
      kind: "model_issue",
      severity: "urgent",
      title: modelIssueTitleByReason(classified.reasonCode, pName),
      body: titleLabel ? `「${titleLabel}」${detail}` : detail,
      threadId,
      provider: String(provider || ""),
      dedupeKey: `issue:${threadId || provider}:${turnId || classified.reasonCode}:${Math.floor(nowMs / 10_000)}`,
    });
  }

  #handleProfilesUpdated(payload = {}) {
    const profiles = [];
    if (Array.isArray(payload.groups)) {
      for (const g of payload.groups) {
        if (Array.isArray(g?.profiles)) profiles.push(...g.profiles);
      }
    } else if (Array.isArray(payload.profiles)) {
      profiles.push(...payload.profiles);
    }

    let emitted = null;
    const firstPass = !this.#profileStateSeeded;
    this.#profileStateSeeded = true;

    for (const p of profiles) {
      if (!p || p.installed === false || p.health?.disabled) continue;
      const key = String(p.key || `${p.provider || ""}:${p.id || ""}`).trim();
      if (!key) continue;
      const nextStatus = String(p.health?.status || "unknown");
      const reasonCode = String(p.health?.reasonCode || "");
      const prev = this.#lastProfileState.get(key);
      this.#lastProfileState.set(key, { status: nextStatus, reasonCode });

      if (firstPass) continue;
      const wasOk = !prev || prev.status === "healthy" || prev.status === "unknown";
      const becameBad = (nextStatus === "cooldown" || nextStatus === "unavailable")
        && reasonCode !== "not_installed"
        && reasonCode !== "turn_timeout";
      if (wasOk && becameBad) {
        const pName = providerDisplayName(p.provider);
        const detail = shortText(
          String(p.health?.detail || p.health?.shortReason || "当前模型实例异常，请检查状态"),
          92,
        );
        const n = this.#emitNotice({
          kind: "model_issue",
          severity: "urgent",
          title: modelIssueTitleByReason(reasonCode, pName),
          body: `${p.identityLabel ? `${p.identityLabel}：` : ""}${detail}`,
          provider: String(p.provider || ""),
          dedupeKey: `profile_bad:${key}:${reasonCode}:${Math.floor(this.#now() / 600_000)}`,
        }, { ttlMs: 600_000 });
        if (n) emitted = n;
      }

      if (p.quota) {
        const qn = this.#checkSingleQuotaAlert(p.provider, p.quota);
        if (qn) emitted = qn;
      }
    }
    this.#quotaSeeded = true;
    return emitted;
  }

  handleQuotaSnapshot(quotas = []) {
    const list = Array.isArray(quotas) ? quotas : [];
    const firstPass = !this.#quotaSeeded;
    this.#quotaSeeded = true;
    if (firstPass) {
      for (const q of list) this.#seedQuotaKey(q);
      return null;
    }
    let emitted = null;
    for (const q of list) {
      const n = this.#checkSingleQuotaAlert(q?.provider, q);
      if (n) emitted = n;
    }
    return emitted;
  }

  #seedQuotaKey(q) {
    if (!q || !q.provider) return;
    const nowMs = this.#now();
    const threshold = this.#config.quotaLowThreshold;
    if (threshold <= 0) return;
    const buckets = Array.isArray(q.buckets) ? q.buckets : [];
    for (const b of buckets) {
      const bKey = `${q.provider}:${b.label || b.windowKind || "primary"}`;
      if (b.windowKind === "balance" && q.statusTone === "low") {
        this.#lastQuotaAlertAt.set(`${bKey}:low`, nowMs);
      } else if (typeof b.remainingPercent === "number" && b.remainingPercent <= threshold) {
        const level = b.remainingPercent <= 0 ? "empty" : "low";
        this.#lastQuotaAlertAt.set(`${bKey}:${level}`, nowMs);
      }
    }
  }

  #checkSingleQuotaAlert(provider, q) {
    const threshold = this.#config.quotaLowThreshold;
    if (!q || threshold <= 0) return null;
    const prov = String(provider || q.provider || "").trim();
    if (!prov) return null;
    const pName = providerDisplayName(prov);
    const nowMs = this.#now();
    const buckets = Array.isArray(q.buckets) ? q.buckets : [];

    for (const b of buckets) {
      const bLabel = String(b.label || "当前窗口").trim();
      const bKey = `${prov}:${bLabel}`;
      if (b.windowKind === "balance") {
        if (q.statusTone === "low") {
          const alertKey = `${bKey}:low`;
          const lastAt = this.#lastQuotaAlertAt.get(alertKey) || 0;
          if (nowMs - lastAt >= 3_600_000) {
            this.#lastQuotaAlertAt.set(alertKey, nowMs);
            return this.#emitNotice({
              kind: "model_issue",
              severity: "urgent",
              title: `账户余额不足 · ${pName}`,
              body: `${bLabel}当前仅剩 ${b.amountText || q.summaryText || "低余额"}，请及时充值避免中断`,
              provider: prov,
              dedupeKey: `quota:${alertKey}:${Math.floor(nowMs / 3_600_000)}`,
            }, { ttlMs: 3_600_000 });
          }
        }
        continue;
      }

      if (typeof b.remainingPercent === "number" && Number.isFinite(b.remainingPercent)) {
        const pct = Math.round(b.remainingPercent);
        if (pct <= threshold) {
          const level = pct <= 0 ? "empty" : "low";
          const alertKey = `${bKey}:${level}`;
          const lastAt = this.#lastQuotaAlertAt.get(alertKey) || 0;
          if (nowMs - lastAt >= 3_600_000) {
            this.#lastQuotaAlertAt.set(alertKey, nowMs);
            return this.#emitNotice({
              kind: "model_issue",
              severity: "urgent",
              title: pct <= 0 ? `模型额度已耗尽 · ${pName}` : `模型额度告急 · ${pName}`,
              body: `${bLabel}剩余 ${pct}%${b.resetAtText ? `（预计 ${b.resetAtText} 重置）` : ""}`,
              provider: prov,
              dedupeKey: `quota:${alertKey}:${Math.floor(nowMs / 3_600_000)}`,
            }, { ttlMs: 3_600_000 });
          }
        }
      }
    }
    return null;
  }
}
