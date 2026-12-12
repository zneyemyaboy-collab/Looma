import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";
import { formatCompositeThreadId } from "../composite-id.mjs";
import { execFileCrossPlatform, killProcessTreeCrossPlatform, openUrlInBrowser, resolveUserHome, spawnCrossPlatform } from "../platform.mjs";
import { resolveRealCliExecutable } from "./cli-maintenance.mjs";
import { codexExecutionPolicy } from "../permissions.mjs";
import { cleanPreviewText, displayThreadTitle } from "../thread-display.mjs";
import { visibleControlThreads } from "../thread-access.mjs";
import { readCodexAccount } from "./codex-account.mjs";
import { importCodexAuth, listCodexAuthInbox, parseCodexAuthImport, restoreCodexAuth } from "./codex-auth-import.mjs";
import {
  appServerEnvironment,
  appServerExecutable,
  CodexAppServerClient,
  createServerRequestResponse,
  normalizeServerRequest,
} from "./codex-app-server-client.mjs";
import { CodexExecRunner } from "./codex-exec-runner.mjs";
import {
  buildCodexAsyncQuestionSignature,
  extractPendingCodexAsyncQuestionsFromTurns,
  formatCodexAsyncQuestionReply,
  loadCodexThreadHistory,
  normalizeCodexAsyncQuestions,
} from "./codex-thread-history.mjs";
import { readRolloutActivitySnapshot } from "./codex-thread-activity.mjs";
import {
  readCodexAutomationNames,
  readCodexQueuedCountsByThread,
  readCodexQueuedItems,
  readIndexedThreadById,
  readIndexedThreads,
  readIndexedThreadsAsync,
} from "./codex-thread-index.mjs";
import { CodexThreadWriterRegistry } from "./codex-thread-writer.mjs";
import { discoverCodexProfiles, readCodexPublicEndpoint } from "./profile-discovery.mjs";

const CODEX_ACTIVE_WRITER_RE = /already has an active writer|\bactive writer\b|thread is busy|already running|turn in progress/i;
const CODEX_STEER_FALLBACK_RE = /thread not found|no active turn|turn.*not.*in progress|turn not found|expectedTurnId/i;
const CODEX_ARCHIVED_RE = /\bis archived\b|codex unarchive\b/i;
const CODEX_ALREADY_UNARCHIVED_RE = /\bnot archived\b|already unarchived|already active/i;
const CODEX_ALREADY_ARCHIVED_RE = /already archived/i;
const CODEX_AUTH_RETRY_RE = /\b401\b|unauthorized|token_revoked|invalid_token|invalid_grant|token expired|authentication/i;
const CODEX_DEPLETED_REACHED_RE = /depleted|limit_reached|usage_limit|exceeded|exhausted/i;

function hasRateLimitWindowBuckets(rl) {
  if (!rl || typeof rl !== "object") return false;
  return Boolean(
    (rl.primary && typeof rl.primary === "object")
    || (rl.secondary && typeof rl.secondary === "object"),
  );
}

export function mergeCodexRateLimitUpdate(prevEntry, incomingRl, incomingByLimit = null, nowSec = Math.floor(Date.now() / 1000)) {
  if (!incomingRl || typeof incomingRl !== "object") return prevEntry || null;
  const prevRl = prevEntry?.rateLimits && typeof prevEntry.rateLimits === "object"
    ? prevEntry.rateLimits
    : null;
  const mergedByLimit = {
    ...(prevEntry?.rateLimitsByLimitId && typeof prevEntry.rateLimitsByLimitId === "object"
      ? prevEntry.rateLimitsByLimitId
      : {}),
    ...(incomingByLimit && typeof incomingByLimit === "object" ? incomingByLimit : {}),
  };
  const incomingLimitId = String(incomingRl.limitId || incomingRl.limit_id || "").trim();
  if (incomingLimitId) {
    mergedByLimit[incomingLimitId] = incomingRl;
  }

  const incomingHasBuckets = hasRateLimitWindowBuckets(incomingRl);
  const prevHasBuckets = hasRateLimitWindowBuckets(prevRl);
  const reachedType = String(
    incomingRl.rateLimitReachedType
    || incomingRl.rate_limit_reached_type
    || "",
  ).trim();
  const isDepleted = Boolean(
    (reachedType && CODEX_DEPLETED_REACHED_RE.test(reachedType))
    || incomingRl.spendControlReached
    || incomingRl.spend_control_reached,
  );

  let nextRateLimits;
  if (!incomingHasBuckets && prevHasBuckets) {
    nextRateLimits = {
      ...prevRl,
      ...(incomingRl.credits && typeof incomingRl.credits === "object" ? { credits: incomingRl.credits } : {}),
      ...(incomingRl.planType || incomingRl.plan_type
        ? { planType: incomingRl.planType || incomingRl.plan_type, plan_type: incomingRl.plan_type || incomingRl.planType }
        : {}),
      ...(reachedType ? { rateLimitReachedType: reachedType, rate_limit_reached_type: reachedType } : {}),
      ...(incomingRl.spendControlReached !== undefined || incomingRl.spend_control_reached !== undefined
        ? {
          spendControlReached: Boolean(incomingRl.spendControlReached ?? incomingRl.spend_control_reached),
          spend_control_reached: Boolean(incomingRl.spend_control_reached ?? incomingRl.spendControlReached),
        }
        : {}),
    };
  } else {
    nextRateLimits = { ...incomingRl };
  }

  return {
    rateLimits: nextRateLimits,
    rateLimitsByLimitId: Object.keys(mergedByLimit).length ? mergedByLimit : null,
    ordinaryUsageAllowed: isDepleted
      ? false
      : (typeof prevEntry?.ordinaryUsageAllowed === "boolean" ? prevEntry.ordinaryUsageAllowed : null),
    accountId: String(prevEntry?.accountId || "").trim(),
    rateLimitUpsell: prevEntry?.rateLimitUpsell || null,
    updatedAt: nowSec,
    source: "rpc-push",
  };
}

function normalizeCodexTurnError(error, { steer = false, idleLock = false } = {}) {
  const msg = String(error?.message || error || "").trim();
  if (CODEX_ARCHIVED_RE.test(msg)) {
    return Object.assign(
      new Error(`该会话已在 Codex 中归档，解除归档后即可继续发送（${msg}）`),
      {
        status: 409,
        code: "thread_archived",
        rawMessage: msg,
      },
    );
  }
  if (CODEX_ACTIVE_WRITER_RE.test(msg)) {
    let text;
    if (idleLock) {
      text = `当前会话锁仍被本地 Codex 客户端占用（桌面端可能仍停留在当前会话），请在桌面端切走或关闭该会话后重试（${msg}）`;
    } else if (steer) {
      text = `当前会话正由本地 Codex 客户端执行，控制端无法直接引导插话，请留在排队等待当前轮次完成后自动发送（${msg}）`;
    } else {
      text = `当前会话正被其他任务占用（${msg}）`;
    }
    return Object.assign(
      new Error(text),
      {
        status: 409,
        code: "thread_busy",
        rawMessage: msg,
        idleLock: Boolean(idleLock),
      },
    );
  }
  return error;
}

function toTimestampSeconds(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : fallback;
}

function buildCodexInputItems(text, images = []) {
  const items = [];
  for (const image of images || []) {
    if (typeof image === "string" && image) {
      items.push({ type: "image", url: image });
    } else if (image?.dataUrl) {
      items.push({ type: "image", url: image.dataUrl });
    } else if (image?.url) {
      items.push({ type: "image", url: image.url });
    } else if (image?.path) {
      items.push({ type: "localImage", path: image.path });
    }
  }
  if (String(text || "").trim() || !items.length) {
    items.push({ type: "text", text: String(text || "") });
  }
  return items;
}

function shellQuote(value) {
  const str = String(value || "");
  if (/^[A-Za-z0-9_./:-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function applescriptQuote(value) {
  return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function isPendingCodexStatus(status) {
  const raw = String(status || "").toLowerCase();
  return raw === "inprogress" || raw === "running";
}

export function settleStaleCodexTurns(turns, fallbackStatus = "interrupted") {
  if (!Array.isArray(turns) || !turns.length) return turns;
  const settledStatus = fallbackStatus === "completed" ? "completed" : "interrupted";
  let changed = false;
  const nextTurns = turns.map((turn) => {
    if (!turn || typeof turn !== "object") return turn;
    const turnStale = isPendingCodexStatus(turn.status);
    const items = Array.isArray(turn.items) ? turn.items : null;
    let itemsChanged = false;
    const nextItems = items
      ? items.map((item) => {
        if (item && typeof item === "object" && isPendingCodexStatus(item.status)) {
          itemsChanged = true;
          return { ...item, status: settledStatus };
        }
        return item;
      })
      : turn.items;
    if (!turnStale && !itemsChanged) return turn;
    changed = true;
    return {
      ...turn,
      ...(turnStale ? { status: settledStatus } : {}),
      ...(itemsChanged ? { items: nextItems } : {}),
    };
  });
  return changed ? nextTurns : turns;
}

export class CodexProvider {
  id = "codex";
  label = "Codex";
  #env;
  #dataDir;
  #profiles = [];
  #clients = new Map();
  #clientAuthFingerprint = new Map();
  #writers = new CodexThreadWriterRegistry();
  #modelsCache = new Map();
  #modelsRefreshInFlight = new Map();
  #rateLimitsByProfile = new Map();
  #lastDepletedRefreshAt = new Map();
  #resumedThreads = new Set();
  #dismissedRolloutCursor = new Map();
  #resolvedAskKeys = new Set();
  #resolvedAskSignatures = new Map();
  #recentlyEmittedAsyncAsk = new Map();
  #execFileImpl;
  #execRunner;
  #onEvent;
  #onServerRequest;

  constructor({
    env = process.env,
    dataDir = "",
    execFileImpl = execFileCrossPlatform,
    spawnImpl = undefined,
    onEvent = () => {},
    onServerRequest = () => {},
  } = {}) {
    this.#env = env;
    this.#dataDir = dataDir;
    this.#execFileImpl = execFileImpl;
    this.#onEvent = onEvent;
    this.#onServerRequest = onServerRequest;
    this.#execRunner = new CodexExecRunner({
      env: this.#env,
      ...(spawnImpl ? { spawnImpl } : {}),
      onNotification: (profileId, msg) => this.#handleNotification(profileId, msg),
    });
  }

  setCallbacks({ onEvent, onServerRequest } = {}) {
    if (onEvent) this.#onEvent = onEvent;
    if (onServerRequest) this.#onServerRequest = onServerRequest;
  }

  async refreshProfiles() {
    const discovered = await discoverCodexProfiles({ env: this.#env, dataDir: this.#dataDir });
    const hasEnvApiKey = Boolean(String(this.#env?.OPENAI_API_KEY || "").trim());
    this.#profiles = await Promise.all(discovered.map(async (profile) => {
      const [account, endpoint] = await Promise.all([
        readCodexAccount(profile.home),
        readCodexPublicEndpoint(profile.home),
      ]);
      const needsLogin = Boolean(
        !account.signedIn
        && !endpoint.endpointHost
        && !hasEnvApiKey
        && (profile.managed || (profile.exists && profile.id !== "default")),
      );
      return {
        ...profile,
        account,
        modelProvider: endpoint.modelProvider || "",
        endpointHost: endpoint.endpointHost || "",
        endpointLabel: endpoint.endpointLabel || "",
        needsLogin,
        loginCommand: `CODEX_HOME=${shellQuote(profile.home)} codex login`,
        installed: Boolean(profile.exists || account.signedIn),
      };
    }));
    return this.#profiles;
  }

  async #syncProfileAccount(profile) {
    if (!profile?.home) return { account: profile?.account || null, authChanged: false };
    const latestAccount = await readCodexAccount(profile.home);
    const prevFp = String(profile.account?.authFingerprint || "");
    const nextFp = String(latestAccount?.authFingerprint || "");
    const prevAccountId = String(profile.account?.accountId || "");
    const nextAccountId = String(latestAccount?.accountId || "");
    const authChanged = prevFp !== nextFp || prevAccountId !== nextAccountId;
    if (authChanged) {
      const hasEnvApiKey = Boolean(String(this.#env?.OPENAI_API_KEY || "").trim());
      profile.account = latestAccount;
      profile.installed = Boolean(profile.exists || latestAccount.signedIn);
      profile.needsLogin = Boolean(
        !latestAccount.signedIn
        && !profile.endpointHost
        && !hasEnvApiKey
        && (profile.managed || (profile.exists && profile.id !== "default")),
      );
      this.#modelsCache.delete(profile.id);
      this.#modelsRefreshInFlight.delete(profile.id);
      this.#rateLimitsByProfile.delete(profile.id);
    }
    return { account: latestAccount, authChanged };
  }

  async listProfiles() {
    if (!this.#profiles.length) await this.refreshProfiles();
    await Promise.all(this.#profiles.map((profile) => this.#syncProfileAccount(profile).catch(() => null)));
    return this.#profiles.map((profile) => ({
      ...profile,
      online: Boolean(this.#clients.get(profile.id)?.isConnected),
    }));
  }

  async #getProfile(profileId) {
    const profiles = await this.listProfiles();
    const found = profiles.find((item) => item.id === profileId);
    if (!found) {
      throw Object.assign(new Error(`未知的 Codex 实例配置：${profileId}`), { status: 404 });
    }
    return found;
  }

  async #getClient(profileId) {
    const existing = this.#clients.get(profileId);
    if (existing) return existing;
    const profile = await this.#getProfile(profileId);
    const authFp = String(profile.account?.authFingerprint || "");
    const client = new CodexAppServerClient({
      codexHome: profile.home,
      env: this.#env,
    });
    client.on("notification", (msg) => this.#handleNotification(profileId, msg));
    client.on("serverRequest", (msg) => this.#handleServerRequest(profileId, msg));
    client.on("exit", (info) => {
      if (this.#clients.get(profileId) === client) {
        this.#clients.delete(profileId);
        this.#clientAuthFingerprint.delete(profileId);
      }
      this.#resumedThreads.forEach((key) => {
        if (key.startsWith(`${profileId}:`)) this.#resumedThreads.delete(key);
      });
      this.#onEvent({
        type: "provider_exit",
        provider: "codex",
        profileId,
        info,
      });
    });
    this.#clients.set(profileId, client);
    this.#clientAuthFingerprint.set(profileId, authFp);
    return client;
  }

  #handleNotification(profileId, msg) {
    const method = msg?.method || "";
    const params = msg?.params || {};
    const rawId = params.threadId || params.thread?.id || "";
    const compositeId = rawId ? formatCompositeThreadId("codex", profileId, rawId) : "";

    if (method === "turn/started" && rawId) {
      this.#writers.markActive(rawId, { turnId: params.turn?.id || "" });
      this.#recentlyEmittedAsyncAsk.delete(`${profileId}:${rawId}`);
      this.#onEvent({
        type: "ask_question_cleared",
        provider: "codex",
        profileId,
        rawId,
        threadId: compositeId,
      });
    } else if (method === "turn/completed" && rawId) {
      this.#writers.clearActive(rawId, params.turn?.id || "");
    } else if (method === "account/login/completed" || method === "account/updated") {
      this.#modelsCache.delete(profileId);
      this.#modelsRefreshInFlight.delete(profileId);
      this.#rateLimitsByProfile.delete(profileId);
      this.#onEvent({
        type: "profile_auth_updated",
        provider: "codex",
        profileId,
        loginId: params?.loginId || null,
        success: method === "account/login/completed" ? Boolean(params?.success) : true,
        error: params?.error || null,
      });
    } else if (method === "account/rateLimits/updated") {
      const rl = params?.rateLimits || params?.rate_limits || params;
      const byLimit = params?.rateLimitsByLimitId || params?.rate_limits_by_limit_id || null;
      if (rl && typeof rl === "object") {
        const prev = this.#rateLimitsByProfile.get(profileId) || null;
        const merged = mergeCodexRateLimitUpdate(prev, rl, byLimit, Math.floor(Date.now() / 1000));
        if (merged) {
          this.#rateLimitsByProfile.set(profileId, merged);
        }
        const reachedType = String(rl.rateLimitReachedType || rl.rate_limit_reached_type || "").trim();
        if (reachedType && CODEX_DEPLETED_REACHED_RE.test(reachedType)) {
          const nowMs = Date.now();
          const lastAt = this.#lastDepletedRefreshAt.get(profileId) || 0;
          if (nowMs - lastAt >= 5_000) {
            this.#lastDepletedRefreshAt.set(profileId, nowMs);
            void this.readRateLimits(profileId, { refresh: true, timeoutMs: 4_000 }).catch(() => null);
          }
        }
      }
    }

    this.#onEvent({
      type: "codex_notification",
      provider: "codex",
      profileId,
      rawId,
      threadId: compositeId,
      method,
      params,
    });

    if (method === "item/completed" && rawId && params?.item) {
      const itemType = String(params.item.type || "").toLowerCase();
      if (itemType === "agentmessage" || itemType === "agent_message") {
        const questions = normalizeCodexAsyncQuestions(params.item.questions);
        if (questions.length) {
          this.#emitAsyncQuestionRequest(profileId, rawId, {
            turnId: String(params.turnId || params.turn_id || ""),
            itemId: String(params.item.id || ""),
            questions,
          });
        } else {
          const completedText = String(
            params.item.text
            || (Array.isArray(params.item.content) ? params.item.content.map((p) => p?.text || "").join("") : "")
            || "",
          ).trim();
          if (params.item.delivery !== "async" && params.item.phase !== "commentary" && completedText) {
            this.#clearAsyncAskState(profileId, rawId, compositeId);
          }
        }
      } else if (itemType === "usermessage" || itemType === "user_message") {
        this.#clearAsyncAskState(profileId, rawId, compositeId);
      }
    }
  }

  #clearAsyncAskState(profileId, rawId, compositeId) {
    this.#recentlyEmittedAsyncAsk.delete(`${profileId}:${rawId}`);
    this.#onEvent({
      type: "ask_question_cleared",
      provider: "codex",
      profileId,
      rawId,
      threadId: compositeId,
    });
  }

  #emitAsyncQuestionRequest(profileId, rawId, { turnId = "", itemId = "", questions = [] } = {}) {
    if (!rawId || !Array.isArray(questions) || !questions.length) return false;
    const askKey = `${profileId}:${rawId}:${itemId || turnId || questions[0]?.question || "ask"}`;
    if (this.#resolvedAskKeys.has(askKey)) return false;
    const askSignature = buildCodexAsyncQuestionSignature(questions);
    const sigKey = askSignature ? `${profileId}:${rawId}:${askSignature}` : "";
    if (sigKey && this.#resolvedAskSignatures.has(sigKey)) {
      const entry = this.#resolvedAskSignatures.get(sigKey);
      if (entry?.skipped || (Date.now() - Number(entry?.at || 0)) < 30_000) {
        return false;
      }
      this.#resolvedAskSignatures.delete(sigKey);
    }
    this.#recentlyEmittedAsyncAsk.set(`${profileId}:${rawId}`, Date.now());
    const reqId = `codex-ask-${rawId}-${itemId || turnId || "latest"}`;
    const hasOptions = questions.some((q) => Array.isArray(q.options) && q.options.length > 0);
    this.#onServerRequest({
      id: reqId,
      rawId: reqId,
      askKey,
      askSignature,
      provider: "codex",
      profileId,
      rawThreadId: rawId,
      threadId: formatCompositeThreadId("codex", profileId, rawId),
      turnId,
      itemId,
      kind: "userInput",
      isPromptFollowUp: true,
      isBlocking: false,
      title: hasOptions ? "Codex 需要你做出选择" : "Codex 需要你确认信息",
      questions,
    });
    return true;
  }

  markFollowUpRequestResolved(profileId, rawRequest, { skipped = false } = {}) {
    if (!rawRequest) return;
    const targetProfileId = rawRequest.profileId || profileId;
    if (rawRequest.askKey) this.#resolvedAskKeys.add(rawRequest.askKey);
    const sig = rawRequest.askSignature || buildCodexAsyncQuestionSignature(rawRequest.questions);
    if (rawRequest.rawThreadId && sig) {
      this.#resolvedAskSignatures.set(`${targetProfileId}:${rawRequest.rawThreadId}:${sig}`, {
        at: Date.now(),
        skipped: Boolean(skipped),
      });
    }
    if (rawRequest.rawThreadId) {
      this.#recentlyEmittedAsyncAsk.delete(`${targetProfileId}:${rawRequest.rawThreadId}`);
    }
  }

  unmarkFollowUpRequestResolved(profileId, rawRequest) {
    if (!rawRequest) return;
    const targetProfileId = rawRequest.profileId || profileId;
    if (rawRequest.askKey) this.#resolvedAskKeys.delete(rawRequest.askKey);
    const sig = rawRequest.askSignature || buildCodexAsyncQuestionSignature(rawRequest.questions);
    if (rawRequest.rawThreadId && sig) {
      this.#resolvedAskSignatures.delete(`${targetProfileId}:${rawRequest.rawThreadId}:${sig}`);
    }
  }

  #handleServerRequest(profileId, msg) {
    const normalized = normalizeServerRequest(msg);
    const rawId = normalized.threadId || "";
    this.#onServerRequest({
      ...normalized,
      provider: "codex",
      profileId,
      rawThreadId: rawId,
      threadId: rawId ? formatCompositeThreadId("codex", profileId, rawId) : "",
    });
  }

  respondServerRequest(profileId, rawRequest, input = {}) {
    if (rawRequest?.kind === "userInput" && rawRequest?.isPromptFollowUp) {
      const decision = String(input?.decision || "accept");
      if (decision === "decline" || decision === "cancel") {
        this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: true });
        return { ok: true, skipped: true };
      }
      const followUpText = formatCodexAsyncQuestionReply(rawRequest.questions, input?.answers);
      if (!followUpText) {
        this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: true });
        return { ok: true, skipped: true };
      }
      this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: false });
      return {
        ok: true,
        followUpText,
        preferSteer: true,
      };
    }
    const client = this.#clients.get(profileId);
    if (!client) {
      throw Object.assign(new Error("Codex 实例客户端未连接"), { status: 409 });
    }
    if (input?.rejectError) {
      client.respondError(rawRequest.rawId, -32000, input.rejectError);
      return { ok: true };
    }
    const payload = input?.payload ?? createServerRequestResponse(rawRequest, input);
    client.respond(rawRequest.rawId, payload);
    return { ok: true };
  }

  async #maybeRecycleStaleClient(profileId = "default") {
    if (!this.#profiles.length) await this.refreshProfiles();
    const rawProfile = this.#profiles.find((item) => item.id === profileId) || null;
    const synced = rawProfile
      ? await this.#syncProfileAccount(rawProfile).catch(() => ({ account: rawProfile.account, authChanged: false }))
      : { account: null, authChanged: false };

    const existing = this.#clients.get(profileId);
    if (!existing) {
      return { recycled: false, authChanged: Boolean(synced.authChanged) };
    }

    const latestExecutable = String(appServerExecutable(this.#env) || "").trim();
    const currentExecutable = String(existing.executable || "").trim();
    const execChanged = Boolean(
      latestExecutable
      && currentExecutable
      && (process.platform === "win32"
        ? latestExecutable.toLowerCase() !== currentExecutable.toLowerCase()
        : latestExecutable !== currentExecutable),
    );
    const recordedFp = this.#clientAuthFingerprint.get(profileId);
    const currentFp = String(synced.account?.authFingerprint || "");
    const clientAuthChanged = Boolean(
      recordedFp !== undefined && recordedFp !== currentFp,
    );
    const authChanged = Boolean(synced.authChanged || clientAuthChanged);

    if (!execChanged && !clientAuthChanged) {
      return { recycled: false, authChanged };
    }
    if (this.#writers.hasAnyActive()) {
      return { recycled: false, authChanged, busy: true };
    }
    this.#clients.delete(profileId);
    this.#clientAuthFingerprint.delete(profileId);
    this.#modelsCache.delete(profileId);
    this.#modelsRefreshInFlight.delete(profileId);
    this.#rateLimitsByProfile.delete(profileId);
    this.#resumedThreads.forEach((key) => {
      if (key.startsWith(`${profileId}:`)) this.#resumedThreads.delete(key);
    });
    await existing.close().catch(() => {});
    return { recycled: true, authChanged, execChanged };
  }

  #refreshModelsForProfile(profileId = "default") {
    let pending = this.#modelsRefreshInFlight.get(profileId);
    if (!pending) {
      pending = (async () => {
        await this.#maybeRecycleStaleClient(profileId);
        const client = await this.#getClient(profileId);
        const result = await client.request("model/list", { limit: 100 });
        const items = (result?.data || result?.models || []).map((model) => ({
          id: model.id || model.model,
          model: model.model || model.id,
          displayName: model.displayName || model.model || model.id,
          description: model.description || "",
          provider: "codex",
          profileId,
          isDefault: Boolean(model.isDefault),
          defaultReasoningEffort: model.defaultReasoningEffort || "medium",
          supportedReasoningEfforts: (model.supportedReasoningEfforts || []).map((item) =>
            typeof item === "string" ? item : item.reasoningEffort,
          ).filter(Boolean),
        }));
        const profile = await this.#getProfile(profileId).catch(() => null);
        if (profile?.home) {
          const isRealOpenAiProfile = !profile.endpointHost || String(profile.modelProvider || "").includes("openai");
          const isTempTestHome = String(profile.home).startsWith(os.tmpdir());
          const cachePaths = [resolve(profile.home, "models_cache.json")];
          if (isRealOpenAiProfile && !isTempTestHome) {
            const defaultCodexCache = resolve(this.#env.HOME || os.homedir(), ".codex", "models_cache.json");
            if (defaultCodexCache !== cachePaths[0]) cachePaths.push(defaultCodexCache);
          }
          const existingIds = new Set(items.map((item) => item.id));
          const extra = [];
          for (const cachePath of cachePaths) {
            try {
              const rawCache = JSON.parse(readFileSync(cachePath, "utf8"));
              for (const entry of Array.isArray(rawCache?.models) ? rawCache.models : []) {
                const slug = String(entry?.slug || entry?.id || "").trim();
                if (!slug || existingIds.has(slug) || entry?.visibility !== "list") continue;
                existingIds.add(slug);
                extra.push({
                  id: slug,
                  model: slug,
                  displayName: String(entry.display_name || slug),
                  description: String(entry.description || ""),
                  provider: "codex",
                  profileId,
                  isDefault: false,
                  defaultReasoningEffort: String(entry.default_reasoning_level || "medium"),
                  supportedReasoningEfforts: (entry.supported_reasoning_levels || [])
                    .map((lvl) => (typeof lvl === "string" ? lvl : lvl?.effort))
                    .filter(Boolean),
                });
              }
            } catch {
              // Ignore missing or unreadable models_cache.json.
            }
          }
          if (extra.length) items.unshift(...extra);
        }
        this.#modelsCache.set(profileId, { at: Date.now(), items });
        return items;
      })().finally(() => {
        this.#modelsRefreshInFlight.delete(profileId);
      });
      this.#modelsRefreshInFlight.set(profileId, pending);
    }
    return pending;
  }

  async readRateLimits(profileId = "default", { refresh = false, timeoutMs = 3_000 } = {}) {
    const recycleState = await this.#maybeRecycleStaleClient(profileId).catch(() => ({ recycled: false, authChanged: false }));
    const authInvalidated = Boolean(recycleState?.recycled || recycleState?.authChanged);
    const effectiveRefresh = Boolean(refresh || authInvalidated);

    if (!effectiveRefresh) {
      const cached = this.#rateLimitsByProfile.get(profileId);
      if (cached) return cached;
    }

    const existingClient = this.#clients.get(profileId);
    const shouldQuery = Boolean(existingClient?.isConnected || effectiveRefresh);
    if (!shouldQuery) return null;

    const profile = await this.#getProfile(profileId).catch(() => null);
    if (!profile?.installed) return null;
    if (profile.endpointHost && !profile.modelProvider?.includes("openai") && profile.modelProvider) {
      // Custom third-party endpoints usually do not expose ChatGPT rate limits.
      if (!existingClient?.isConnected && !effectiveRefresh) return null;
    }

    const queryOnce = async (allowRetry) => {
      let timer;
      try {
        const client = this.#clients.get(profileId) || await this.#getClient(profileId);
        const res = await Promise.race([
          client.request("account/rateLimits/read", {}),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Codex rateLimits read timeout")), timeoutMs);
            timer.unref?.();
          }),
        ]);
        const rateLimits = res?.rateLimits || res?.rate_limits || null;
        const byLimit = res?.rateLimitsByLimitId || res?.rate_limits_by_limit_id || null;
        const ordinaryUsageAllowed = typeof res?.ordinaryUsageAllowed === "boolean"
          ? res.ordinaryUsageAllowed
          : (typeof res?.ordinary_usage_allowed === "boolean" ? res.ordinary_usage_allowed : null);
        const accountId = String(res?.accountId || res?.account_id || profile.account?.accountId || "").trim();
        const rateLimitUpsell = res?.rateLimitUpsell || res?.rate_limit_upsell || null;
        if (!rateLimits && (!byLimit || typeof byLimit !== "object") && ordinaryUsageAllowed !== false) {
          return null;
        }
        // If this running app-server refreshed its own OAuth token during the request
        // (same workspace accountId), sync our recorded fingerprint so we don't falsely recycle it.
        if (profile.home && this.#clients.get(profileId) === client) {
          const postAccount = await readCodexAccount(profile.home).catch(() => null);
          const curAccountId = String(profile.account?.accountId || "");
          if (postAccount?.authFingerprint && (!curAccountId || postAccount.accountId === curAccountId)) {
            this.#clientAuthFingerprint.set(profileId, postAccount.authFingerprint);
            profile.account = postAccount;
          }
        }
        const entry = {
          rateLimits: rateLimits && typeof rateLimits === "object" ? rateLimits : {},
          rateLimitsByLimitId: byLimit && typeof byLimit === "object" ? byLimit : null,
          ordinaryUsageAllowed,
          accountId,
          rateLimitUpsell,
          updatedAt: Math.floor(Date.now() / 1000),
          source: "rpc",
        };
        this.#rateLimitsByProfile.set(profileId, entry);
        return entry;
      } catch (error) {
        const msg = String(error?.message || error || "");
        if (allowRetry && CODEX_AUTH_RETRY_RE.test(msg) && !this.#writers.hasAnyActive()) {
          await this.closeProfile(profileId).catch(() => {});
          await this.refreshProfiles().catch(() => {});
          return queryOnce(false);
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    return queryOnce(true);
  }

  async listModels(profileId = "default", { refresh = false } = {}) {
    if (refresh) {
      this.#modelsCache.delete(profileId);
      return this.#refreshModelsForProfile(profileId);
    }
    const cached = this.#modelsCache.get(profileId);
    if (cached) {
      if (Date.now() - cached.at >= 60_000) {
        void this.#refreshModelsForProfile(profileId).catch(() => {});
      }
      return cached.items;
    }
    return this.#refreshModelsForProfile(profileId);
  }

  async probeProfile(profileId = "default", { timeoutMs = 8_000 } = {}) {
    await this.#getProfile(profileId);
    const started = Date.now();
    this.#modelsCache.delete(profileId);
    this.#modelsRefreshInFlight.delete(profileId);
    let timer;
    try {
      const items = await Promise.race([
        this.listModels(profileId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Codex 测通超时 (${timeoutMs}ms)`)), timeoutMs);
        }),
      ]);
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - started),
        modelCount: Array.isArray(items) ? items.length : 0,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  #resolveCleanThreadPreview(rawThread) {
    const candidates = [
      rawThread.preview,
      rawThread.firstUserText,
      rawThread.firstUserMessage,
      rawThread.lastUserText,
      rawThread.name,
      rawThread.title,
    ];
    for (const candidate of candidates) {
      const clean = cleanPreviewText(candidate, 120);
      if (clean) return clean;
    }
    const hintSources = [...candidates, rawThread.rawPreviewHint];
    const hadImageHint = hintSources.some((c) => /<image\b|Image attachment:\s*true/i.test(String(c || "")))
      || (Array.isArray(rawThread.turns) && rawThread.turns.some((turn) => (
        Array.isArray(turn?.items) && turn.items.some((item) => (
          item?.type === "userMessage"
          && Array.isArray(item.content)
          && item.content.some((part) => part?.type === "localImage" || part?.type === "image")
        ))
      )));
    return hadImageHint ? "[图片]" : "";
  }

  #normalizeThread(profile, rawThread) {
    const rawId = String(rawThread.id || "");
    const preview = this.#resolveCleanThreadPreview(rawThread);
    const cleanRawName = String(rawThread.name || "").trim();
    const cleanRawFirst = String(rawThread.firstUserText || rawThread.firstUserMessage || "").trim();
    const isLegacyTwoPartBracket = /^【[^】｜|]+[｜|][^】｜|]+】/.test(cleanRawName);
    const upstreamCustomTitle = (cleanRawName && cleanRawName !== cleanRawFirst && !isLegacyTwoPartBracket)
      ? cleanRawName
      : "";
    const thread = {
      id: formatCompositeThreadId("codex", profile.id, rawId),
      rawId,
      provider: "codex",
      providerLabel: "Codex",
      profileId: profile.id,
      profileLabel: profile.label,
      name: rawThread.name || "",
      upstreamTitle: rawThread.name || rawThread.title || "",
      ...(upstreamCustomTitle ? { upstreamCustomTitle } : {}),
      firstUserText: rawThread.firstUserText || rawThread.firstUserMessage || "",
      lastUserText: rawThread.lastUserText || "",
      hasFollowUpTurns: Boolean(rawThread.hasFollowUpTurns),
      title: displayThreadTitle({ ...rawThread, preview }),
      preview,
      cwd: rawThread.cwd || os.homedir(),
      createdAt: toTimestampSeconds(rawThread.createdAt),
      updatedAt: toTimestampSeconds(rawThread.updatedAt),
      model: rawThread.model || "",
      reasoningEffort: rawThread.reasoningEffort || "",
      source: rawThread.source || null,
      threadSource: rawThread.threadSource || "",
      rolloutPath: rawThread.rolloutPath || rawThread.path || "",
      archived: Boolean(rawThread.archived),
      live: Boolean(this.#writers.getActive(rawId) || rawThread.live),
      ...(rawThread.livePhase ? { livePhase: String(rawThread.livePhase) } : {}),
      ...(rawThread.liveDetail ? { liveDetail: String(rawThread.liveDetail) } : {}),
      gitInfo: rawThread.gitInfo || null,
      turns: rawThread.turns,
      largeHistory: Boolean(rawThread.largeHistory),
      nativeQueuedCount: Number(rawThread.nativeQueuedCount) || 0,
    };
    return thread;
  }

  #resolveRolloutLiveSnapshot(rawId, snapshot) {
    const activeWriter = this.#writers.getActive(rawId);
    const cursor = String(snapshot?.cursor || "");
    const dismissedCursor = this.#dismissedRolloutCursor.get(rawId);
    if (activeWriter) {
      if (dismissedCursor !== undefined) this.#dismissedRolloutCursor.delete(rawId);
      return { isLive: true, activity: snapshot?.activity || null };
    }
    if (dismissedCursor !== undefined && cursor && cursor !== dismissedCursor) {
      this.#dismissedRolloutCursor.delete(rawId);
    }
    const suppressed = Boolean(
      dismissedCursor !== undefined
      && cursor
      && cursor === dismissedCursor
      && snapshot?.activity?.status === "running",
    );
    if (suppressed) {
      return {
        isLive: false,
        activity: {
          ...snapshot.activity,
          status: "interrupted",
          phase: "已中断",
          text: "",
        },
      };
    }
    return {
      isLive: Boolean(snapshot?.activity?.status === "running"),
      activity: snapshot?.activity || null,
    };
  }

  async #markRolloutDismissed(profile, rawId, fallbackRolloutPath = "") {
    if (!rawId) return;
    let rolloutPath = fallbackRolloutPath;
    if (!rolloutPath && profile?.home) {
      rolloutPath = readIndexedThreadById(profile.home, rawId)?.rolloutPath || "";
    }
    if (!rolloutPath) return;
    const snap = await readRolloutActivitySnapshot(rolloutPath).catch(() => null);
    const cursor = String(snap?.cursor || "");
    if (cursor && cursor !== "0") {
      this.#dismissedRolloutCursor.set(rawId, cursor);
    }
  }

  async listThreads(profileId, { limit = 300, includeArchived = false } = {}) {
    const profile = await this.#getProfile(profileId);
    let rows = await readIndexedThreadsAsync(profile.home, { limit, includeArchived });
    if (!rows) {
      const client = await this.#getClient(profileId);
      const res = await client.request("thread/list", { limit, archived: includeArchived });
      rows = res?.data || res?.threads || [];
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const recentCandidates = [];
    for (const row of rows) {
      if (!row?.rolloutPath) continue;
      if (recentCandidates.length >= 16) break;
      const updatedSec = toTimestampSeconds(row.updatedAt);
      if (updatedSec > 0 && (nowSec - updatedSec) <= 15 * 60) {
        recentCandidates.push(row);
      }
    }
    if (recentCandidates.length) {
      await Promise.all(recentCandidates.map(async (row) => {
        const snap = await readRolloutActivitySnapshot(row.rolloutPath).catch(() => null);
        const resolved = this.#resolveRolloutLiveSnapshot(row.id, snap);
        if (resolved.isLive) {
          row.live = true;
          row.livePhase = resolved.activity?.phase || "Codex 执行中";
          row.liveDetail = resolved.activity?.text || "";
        }
      }));
    }
    const nativeQueuedCounts = readCodexQueuedCountsByThread(profile.home);
    return visibleControlThreads(rows.map((row) => this.#normalizeThread(profile, {
      ...row,
      nativeQueuedCount: nativeQueuedCounts.get(row.id) || row.nativeQueuedCount || 0,
    })));
  }

  async listNativeQueuedTurns(profileId, rawId) {
    const profile = await this.#getProfile(profileId);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    return readCodexQueuedItems(profile.home, rawId).map((item) => ({ ...item, threadId: compositeId }));
  }

  async resolveThreadContext(profileId, rawId) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    if (!indexed) return null;
    return {
      cwd: indexed.cwd || os.homedir(),
      rolloutPath: indexed.rolloutPath || indexed.path || "",
    };
  }

  async readThread(profileId, rawId, { cursor = null, detail = "auto", limit = 12, passive = false } = {}) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    const automationNames = readCodexAutomationNames(profile.home);
    const indexedRolloutPath = indexed?.rolloutPath || indexed?.path || "";
    const [{ thread, nextCursor }, preloadedActivitySnapshot] = await Promise.all([
      loadCodexThreadHistory({
        getClient: () => this.#getClient(profileId),
        rawId,
        indexedThread: indexed,
        cursor,
        detail,
        limit,
        automationNames,
      }),
      indexedRolloutPath ? readRolloutActivitySnapshot(indexedRolloutPath) : Promise.resolve(null),
    ]);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    const nativeQueuedTurns = readCodexQueuedItems(profile.home, rawId)
      .map((item) => ({ ...item, threadId: compositeId }));
    const resolvedRolloutPath = indexedRolloutPath || thread.rolloutPath || thread.path || "";
    const activitySnapshot = (preloadedActivitySnapshot && resolvedRolloutPath === indexedRolloutPath)
      ? preloadedActivitySnapshot
      : await readRolloutActivitySnapshot(resolvedRolloutPath);
    const resolvedActivity = this.#resolveRolloutLiveSnapshot(rawId, activitySnapshot);
    const isLive = resolvedActivity.isLive;
    const effectiveActivity = resolvedActivity.activity;
    const hasRolloutEvidence = Boolean(resolvedRolloutPath || activitySnapshot?.activity);
    const settledTurns = (!isLive && hasRolloutEvidence && Array.isArray(thread.turns))
      ? settleStaleCodexTurns(
        thread.turns,
        effectiveActivity?.status === "completed" ? "completed" : "interrupted",
      )
      : thread.turns;
    const normalized = this.#normalizeThread(profile, {
      ...indexed,
      ...thread,
      turns: settledTurns,
      archived: Boolean(indexed?.archived ?? thread?.archived),
      cwd: indexed?.cwd || thread.cwd || "",
      firstUserText: thread.firstUserText || indexed?.firstUserText || "",
      lastUserText: thread.lastUserText || indexed?.lastUserText || "",
      hasFollowUpTurns: Boolean(thread.hasFollowUpTurns || indexed?.hasFollowUpTurns),
      nativeQueuedCount: nativeQueuedTurns.length,
      live: isLive,
      ...(isLive && effectiveActivity?.phase ? { livePhase: effectiveActivity.phase } : {}),
      ...(isLive && effectiveActivity?.text ? { liveDetail: effectiveActivity.text } : {}),
    });
    const queueSig = nativeQueuedTurns.map((item) => item.id).join(",");
    const baseCursor = String(activitySnapshot.cursor || "");
    const combinedCursor = queueSig ? `${baseCursor}|q=${queueSig}` : baseCursor;
    if (!cursor && !passive) {
      const pendingAsyncAsk = isLive
        ? extractPendingCodexAsyncQuestionsFromTurns(settledTurns)
        : null;
      if (pendingAsyncAsk) {
        this.#emitAsyncQuestionRequest(profileId, rawId, pendingAsyncAsk);
      } else {
        const recentAt = this.#recentlyEmittedAsyncAsk.get(`${profileId}:${rawId}`) || 0;
        if (!recentAt || (Date.now() - recentAt) >= 3_000) {
          this.#onEvent({
            type: "ask_question_cleared",
            provider: "codex",
            profileId,
            rawId,
            threadId: compositeId,
          });
        }
      }
    }
    return {
      thread: normalized,
      nextCursor,
      activity: effectiveActivity,
      activityCursor: combinedCursor,
      nativeQueuedTurns,
    };
  }

  async getActivity(profileId, rawId, { cursor = null, rolloutPath = "" } = {}) {
    const profile = await this.#getProfile(profileId);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    let resolvedPath = rolloutPath;
    if (!resolvedPath) {
      const indexed = readIndexedThreadById(profile.home, rawId);
      resolvedPath = indexed?.rolloutPath || "";
    }
    const baseInCursor = typeof cursor === "string" ? cursor.replace(/\|q=.*$/, "") : cursor;
    const snapshot = await readRolloutActivitySnapshot(resolvedPath, baseInCursor);
    const nativeQueuedTurns = readCodexQueuedItems(profile.home, rawId)
      .map((item) => ({ ...item, threadId: compositeId }));
    const queueSig = nativeQueuedTurns.map((item) => item.id).join(",");
    const baseCursor = String(snapshot.cursor || "");
    const combinedCursor = queueSig ? `${baseCursor}|q=${queueSig}` : baseCursor;
    const resolvedActivity = this.#resolveRolloutLiveSnapshot(rawId, snapshot);
    const live = resolvedActivity.isLive;
    const changed = Boolean(snapshot.changed || (cursor && cursor !== combinedCursor));
    return {
      ...snapshot,
      activity: resolvedActivity.activity,
      cursor: combinedCursor,
      changed,
      live,
      nativeQueuedTurns,
    };
  }

  async #ensureThreadResumed(client, profileId, rawId, cwd = "", policy = null) {
    const key = `${profileId}:${rawId}`;
    if (this.#resumedThreads.has(key)) return;
    await client.request("thread/resume", {
      threadId: rawId,
      ...(cwd ? { cwd } : {}),
      ...(policy?.approvalPolicy ? { approvalPolicy: policy.approvalPolicy } : {}),
      ...(policy?.sandbox ? { sandbox: policy.sandbox } : {}),
    }, { discardResult: true });
    this.#resumedThreads.add(key);
  }

  async startThread({
    profileId = "default",
    cwd = os.homedir(),
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    executionMode = "app-server",
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const hasInitialInput = Boolean(String(text || "").trim() || (images && images.length));
    if (executionMode === "exec" && hasInitialInput) {
      const started = await this.#execRunner.runTurn({
        profileId,
        codexHome: profile.home,
        rawId: "",
        cwd,
        text,
        images,
        model,
        effort,
        permissionMode,
      });
      const rawId = String(started?.rawId || "");
      const turn = started?.turn || { id: `exec-turn-${Date.now()}`, status: "inProgress" };
      const now = Math.floor(Date.now() / 1000);
      const isLive = this.#execRunner.isActive(rawId);
      if (isLive) {
        this.#writers.markActive(rawId, { turnId: turn.id || "" });
      }
      const thread = this.#normalizeThread(profile, {
        id: rawId,
        cwd,
        model,
        reasoningEffort: effort,
        preview: String(text || "").trim().slice(0, 120),
        firstUserText: String(text || "").trim(),
        createdAt: now,
        updatedAt: now,
        live: isLive,
      });
      return { thread, turn };
    }

    await this.#maybeRecycleStaleClient(profileId).catch(() => null);
    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const created = await client.request("thread/start", {
      cwd,
      ...(model ? { model } : {}),
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    const rawThread = created?.thread || created;
    const rawId = String(rawThread.id || "");
    this.#resumedThreads.add(`${profileId}:${rawId}`);
    const thread = this.#normalizeThread(profile, rawThread);

    if (hasInitialInput) {
      const sent = await this.sendTurn({
        profileId,
        rawId,
        cwd,
        text,
        images,
        model,
        effort,
        permissionMode,
        executionMode,
      });
      return {
        thread: sent.thread || thread,
        turn: sent.turn,
      };
    }
    return { thread, turn: null };
  }

  async forkThread({
    profileId = "default",
    rawId,
    lastTurnId = "",
    cwd = "",
    model = "",
    permissionMode = "workspace",
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const forked = await client.request("thread/fork", {
      threadId: rawId,
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    const rawThread = forked?.thread || forked;
    const newRawId = String(rawThread?.id || "");
    if (!newRawId) {
      throw Object.assign(new Error("Codex 未返回分叉后的新会话 ID"), { status: 502 });
    }
    this.#resumedThreads.add(`${profileId}:${newRawId}`);
    return {
      thread: this.#normalizeThread(profile, rawThread),
    };
  }

  async sendTurn({
    profileId = "default",
    rawId,
    cwd = "",
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    steer = false,
    expectedTurnId = "",
    writerConflictPolicy = "reject",
    executionMode = "app-server",
    allowInterruptOnSteerFallback = true,
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    const resolvedCwd = cwd || indexed?.cwd || "";
    const inMemoryActive = this.#writers.getActive(rawId);
    const ownAppServerPid = this.#clients.get(profileId)?.pid || null;
    const ignorePids = ownAppServerPid ? [ownAppServerPid] : [];

    if (executionMode === "exec") {
      if (steer && inMemoryActive) {
        if (!allowInterruptOnSteerFallback) {
          throw Object.assign(new Error("当前会话正在运行，等待当前轮次完成后自动发送"), {
            status: 409,
            code: "thread_busy",
          });
        }
        await this.interrupt({ profileId, rawId }).catch(() => {});
        this.#writers.clearActive(rawId, inMemoryActive.turnId || "");
      } else if (!steer && inMemoryActive && writerConflictPolicy === "reject") {
        throw Object.assign(new Error("当前会话正在运行，请等待完成、插入引导或加入排队"), {
          status: 409,
          code: "thread_busy",
        });
      }
      if (writerConflictPolicy === "reject") {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        });
        if (conflict.busy) {
          throw Object.assign(new Error(conflict.message || "会话正被本地客户端占用"), {
            status: 409,
            code: conflict.source || "writer_conflict",
          });
        }
      }
      this.#resumedThreads.delete(`${profileId}:${rawId}`);
      const started = await this.#execRunner.runTurn({
        profileId,
        codexHome: profile.home,
        rawId,
        cwd: resolvedCwd || os.homedir(),
        text,
        images,
        model,
        effort,
        permissionMode,
      });
      const turn = started?.turn || { id: `exec-turn-${Date.now()}`, status: "inProgress" };
      if (this.#execRunner.isActive(rawId)) {
        this.#dismissedRolloutCursor.delete(rawId);
        this.#writers.markActive(rawId, { turnId: turn.id || "" });
      }
      return {
        turn,
        thread: this.#normalizeThread(profile, indexed || { id: rawId, cwd: resolvedCwd || os.homedir() }),
      };
    }

    if (!inMemoryActive) {
      await this.#maybeRecycleStaleClient(profileId).catch(() => null);
    }
    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const input = buildCodexInputItems(text, images);

    let activeTurnId = inMemoryActive?.turnId || expectedTurnId || "";
    if (steer && !activeTurnId && inMemoryActive) {
      const read = await this.readThread(profileId, rawId, { detail: "auto" }).catch(() => null);
      const runningTurn = (read?.thread?.turns || []).find((item) => item.status === "inProgress");
      activeTurnId = runningTurn?.id || "";
    }

    if (steer && activeTurnId) {
      let externalBusy = false;
      if (!inMemoryActive && writerConflictPolicy === "reject") {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        });
        externalBusy = Boolean(conflict.busy);
        if (conflict.busy) {
          throw Object.assign(
            new Error("当前会话正由本地 Codex 客户端执行，控制端无法直接引导插话，请留在排队等待当前轮次完成后自动发送"),
            { status: 409, code: "thread_busy" },
          );
        }
      }

      try {
        await this.#ensureThreadResumed(client, profileId, rawId, resolvedCwd, policy);
      } catch (error) {
        const idleLock = Boolean(!inMemoryActive && !externalBusy);
        throw normalizeCodexTurnError(error, { steer: !idleLock, idleLock });
      }

      let steerRes;
      let shouldFallbackToTurnStart = false;
      try {
        steerRes = await client.request("turn/steer", {
          threadId: rawId,
          expectedTurnId: activeTurnId,
          input,
        });
      } catch (error) {
        const msg = String(error?.message || error || "");
        if (CODEX_STEER_FALLBACK_RE.test(msg)) {
          this.#resumedThreads.delete(`${profileId}:${rawId}`);
          this.#writers.clearActive(rawId, activeTurnId);
          shouldFallbackToTurnStart = true;
        } else {
          const idleLock = Boolean(!inMemoryActive && !externalBusy);
          throw normalizeCodexTurnError(error, { steer: !idleLock, idleLock });
        }
      }
      if (!shouldFallbackToTurnStart) {
        return {
          turn: steerRes?.turn || { id: steerRes?.turnId || activeTurnId, status: "inProgress" },
          steered: true,
        };
      }
    }

    const activeAfterSteerAttempt = this.#writers.getActive(rawId);
    if (steer && activeAfterSteerAttempt) {
      if (!allowInterruptOnSteerFallback) {
        throw Object.assign(new Error("当前会话正在运行，等待当前轮次完成后自动发送"), {
          status: 409,
          code: "thread_busy",
        });
      }
      await this.interrupt({ profileId, rawId }).catch(() => {});
      this.#writers.clearActive(rawId, activeAfterSteerAttempt.turnId || "");
    } else if (!steer && activeAfterSteerAttempt && writerConflictPolicy === "reject") {
      throw Object.assign(new Error("当前会话正在运行，请等待完成、插入引导或加入排队"), {
        status: 409,
        code: "thread_busy",
      });
    }

    if (writerConflictPolicy === "reject") {
      const conflict = await this.#writers.detectExternalWriter({
        rolloutPath: indexed?.rolloutPath || "",
        ignorePids,
      });
      if (conflict.busy) {
        throw Object.assign(new Error(conflict.message || "会话正被本地客户端占用"), {
          status: 409,
          code: conflict.source || "writer_conflict",
        });
      }
    }

    let result;
    try {
      await this.#ensureThreadResumed(client, profileId, rawId, resolvedCwd, policy);
      result = await client.request("turn/start", {
        threadId: rawId,
        input,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
      });
    } catch (error) {
      const msg = String(error?.message || error || "");
      let idleLock = false;
      if (!this.#writers.getActive(rawId) && CODEX_ACTIVE_WRITER_RE.test(msg)) {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        }).catch(() => ({ busy: false }));
        idleLock = !conflict.busy;
      }
      throw normalizeCodexTurnError(error, { steer: false, idleLock });
    }
    const turn = result?.turn || result || { id: `turn-${Date.now()}`, status: "inProgress" };
    this.#dismissedRolloutCursor.delete(rawId);
    this.#writers.markActive(rawId, { turnId: turn.id || "" });
    return {
      turn,
      thread: this.#normalizeThread(profile, indexed || { id: rawId, cwd }),
    };
  }

  async queueNative({ profileId = "default", rawId, text = "" } = {}) {
    const profile = await this.#getProfile(profileId);
    const env = { ...this.#env, CODEX_HOME: profile.home };
    const { stdout = "" } = await this.#execFileImpl(
      appServerExecutable(env),
      ["queue", "--thread", rawId, "--message", String(text || ""), "--resume"],
      { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
    );
    const messageId = String(stdout).match(/Queued message\s+(\S+)\s+for thread/i)?.[1] || "";
    return { supported: true, messageId };
  }

  async interrupt({ profileId = "default", rawId, turnId = "" } = {}) {
    const profile = await this.#getProfile(profileId).catch(() => null);
    if (this.#execRunner.isActive(rawId)) {
      const res = await this.#execRunner.interrupt(rawId);
      const interruptedTurnId = res?.turnId || turnId || "";
      this.#writers.clearActive(rawId, interruptedTurnId);
      await this.#markRolloutDismissed(profile, rawId);
      return { ok: true, turnId: interruptedTurnId };
    }
    const client = await this.#getClient(profileId);
    const activeWriter = this.#writers.getActive(rawId);
    const resolvedTurnId = turnId || activeWriter?.turnId || "";
    if (!resolvedTurnId) {
      const read = await this.readThread(profileId, rawId, { detail: "auto" }).catch(() => null);
      const active = (read?.thread?.turns || []).find((item) => item.status === "inProgress");
      if (!active?.id) {
        this.#writers.clearActive(rawId, "");
        await this.#markRolloutDismissed(profile, rawId, read?.thread?.rolloutPath || "");
        return { ok: true, alreadyIdle: true };
      }
      try {
        await client.request("turn/interrupt", { threadId: rawId, turnId: active.id });
      } catch (err) {
        if (activeWriter) throw err;
        this.#writers.clearActive(rawId, active.id);
        await this.#markRolloutDismissed(profile, rawId, read?.thread?.rolloutPath || "");
        return { ok: true, alreadyIdle: true };
      }
      this.#writers.clearActive(rawId, active.id);
      await this.#markRolloutDismissed(profile, rawId, read?.thread?.rolloutPath || "");
      return { ok: true, turnId: active.id };
    }
    try {
      await client.request("turn/interrupt", { threadId: rawId, turnId: resolvedTurnId });
    } catch (err) {
      if (activeWriter) throw err;
      this.#writers.clearActive(rawId, resolvedTurnId);
      await this.#markRolloutDismissed(profile, rawId);
      return { ok: true, alreadyIdle: true };
    }
    this.#writers.clearActive(rawId, resolvedTurnId);
    await this.#markRolloutDismissed(profile, rawId);
    return { ok: true, turnId: resolvedTurnId };
  }

  async renameThread(profileId, rawId, name) {
    const client = await this.#getClient(profileId);
    await client.request("thread/name/set", { threadId: rawId, name }).catch((err) => {
      if (err?.code === -32601) return null;
      throw err;
    });
    return { ok: true };
  }

  async archiveThread(profileId, rawId) {
    const key = `${profileId}:${rawId}`;
    this.#resumedThreads.delete(key);
    const client = await this.#getClient(profileId);
    try {
      await client.request("thread/archive", { threadId: rawId });
    } catch (err) {
      if (err?.code !== -32601) throw err;
      const profile = await this.#getProfile(profileId);
      const env = { ...this.#env, CODEX_HOME: profile.home };
      try {
        await this.#execFileImpl(
          appServerExecutable(env),
          ["archive", rawId],
          { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
        );
      } catch (cliErr) {
        const cliMsg = `${cliErr?.stderr || ""} ${cliErr?.stdout || ""} ${cliErr?.message || ""}`.trim();
        if (!CODEX_ALREADY_ARCHIVED_RE.test(cliMsg)) throw cliErr;
      }
    }
    this.#resumedThreads.delete(key);
    return { ok: true };
  }

  async unarchiveThread(profileId, rawId) {
    const key = `${profileId}:${rawId}`;
    this.#resumedThreads.delete(key);
    const client = await this.#getClient(profileId);
    try {
      await client.request("thread/unarchive", { threadId: rawId });
    } catch (rpcErr) {
      const profile = await this.#getProfile(profileId);
      const env = { ...this.#env, CODEX_HOME: profile.home };
      try {
        await this.#execFileImpl(
          appServerExecutable(env),
          ["unarchive", rawId],
          { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
        );
      } catch (cliErr) {
        const cliMsg = `${cliErr?.stderr || ""} ${cliErr?.stdout || ""} ${cliErr?.message || ""}`.trim();
        if (CODEX_ALREADY_UNARCHIVED_RE.test(cliMsg)) {
          this.#resumedThreads.delete(key);
          return { ok: true, alreadyUnarchived: true };
        }
        const detail = String(cliErr?.stderr || cliErr?.message || rpcErr?.message || "解除归档失败").trim();
        throw Object.assign(new Error(detail), { status: 502, code: "unarchive_failed", cause: cliErr });
      }
    }
    this.#resumedThreads.delete(key);
    return { ok: true };
  }

  async setNativeGoal(profileId, rawId, enabled, options = {}) {
    const client = await this.#getClient(profileId);
    try {
      const result = await client.request("thread/goal/set", {
        threadId: rawId,
        enabled: Boolean(enabled),
        ...options,
      });
      return { supported: true, goalState: result?.goalState || result };
    } catch (error) {
      if (error?.code === -32601 || /unknown method|not found/i.test(String(error?.message || ""))) {
        return { supported: false };
      }
      throw error;
    }
  }

  async listProfileAuthInbox(profileId = "default") {
    const profile = await this.#getProfile(profileId);
    return { items: await listCodexAuthInbox(profile.home) };
  }

  async startProfileLogin(profileId = "default", {
    mode = "oauth",
    subMode = "",
    apiKey = "",
    authJson = "",
    archiveId = "",
    openOnHost = false,
    createLoginTerminal = null,
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const loginCommand = `CODEX_HOME=${shellQuote(profile.home)} codex login`;
    const canOpenHost = Boolean(openOnHost && this.#env.AGENT_CONTROL_NO_HOST_OPEN !== "1");

    if (mode === "token" || mode === "restore-token") {
      const auth = mode === "token" ? parseCodexAuthImport(authJson) : null;
      await this.closeProfile(profileId);
      const saved = mode === "token"
        ? await importCodexAuth(profile.home, auth)
        : await restoreCodexAuth(profile.home, archiveId);
      await this.refreshProfiles();
      return { ok: true, provider: "codex", profileId, mode, ...saved };
    }

    if (mode === "refresh") {
      const client = await this.#getClient(profileId);
      let result;
      try {
        result = await client.request("account/read", { refreshToken: true });
      } catch (error) {
        // Never forward provider diagnostics that could include credentials.
        const unsupported = error?.code === -32601;
        throw Object.assign(new Error(unsupported
          ? "当前 Codex CLI 不支持刷新凭证，请升级后重试"
          : "Token 刷新失败，请检查网络或重新登录后重试"), {
          status: unsupported ? 400 : 502,
          code: "codex_token_refresh_failed",
        });
      }
      if (result?.account?.type !== "chatgpt") {
        throw Object.assign(new Error("该实例没有可刷新的 ChatGPT 登录凭证，请先登录或导入 Token"), {
          status: 400, code: "codex_oauth_required",
        });
      }
      this.#modelsCache.delete(profileId);
      this.#rateLimitsByProfile.delete(profileId);
      await this.refreshProfiles();
      const updatedProfile = this.#profiles.find((item) => item.id === profileId);
      if (updatedProfile?.account?.authFingerprint && this.#clients.has(profileId)) {
        this.#clientAuthFingerprint.set(profileId, updatedProfile.account.authFingerprint);
      }
      return { ok: true, provider: "codex", profileId, mode: "refresh" };
    }

    if (mode === "app") {
      try {
        const child = spawn(appServerExecutable(this.#env), ["app"], {
          env: appServerEnvironment(this.#env, profile.home),
          detached: true,
          stdio: "ignore",
        });
        child.on("error", () => {});
        child.unref();
      } catch {}
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "app",
        loginCommand,
        message: "已使用独立实例目录启动 Codex 桌面端，登录或查看后可随时关闭窗口。",
      };
    }

    if (mode === "apikey") {
      const cleanKey = String(apiKey || "").trim();
      if (!cleanKey) {
        throw Object.assign(new Error("API Key 不能为空"), { status: 400, code: "invalid_api_key" });
      }
      const exe = resolveRealCliExecutable("codex", { env: this.#env });
      if (!exe) {
        throw Object.assign(new Error("未安装 Codex CLI，请先安装后再登录"), { status: 503, code: "cli_not_installed" });
      }
      await new Promise((resolveLogin, rejectLogin) => {
        const child = spawnCrossPlatform(exe, ["login", "--with-api-key"], {
          env: appServerEnvironment(this.#env, profile.home),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        child.stdin?.on("error", () => {});
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          killProcessTreeCrossPlatform(child);
          rejectLogin(Object.assign(new Error("Codex API Key 登录超时"), { status: 504 }));
        }, 20_000);
        timer.unref?.();
        child.stderr?.resume?.();
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectLogin(err);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0) {
            resolveLogin();
          } else {
            rejectLogin(Object.assign(new Error(`Codex API Key 登录失败（退出码 ${code ?? "unknown"}），请检查 Key 是否有效或稍后重试`), { status: 400 }));
          }
        });
        try {
          child.stdin?.write(`${cleanKey}\n`);
          child.stdin?.end();
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectLogin(err);
          }
        }
      });
      await this.closeProfile(profileId).catch(() => {});
      await this.refreshProfiles().catch(() => {});
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "apikey",
        signedIn: true,
      };
    }

    if (mode === "embedded" || mode === "device") {
      const isDevice = mode === "device" || subMode === "device";
      const effectiveCommand = isDevice ? `${loginCommand} --device-auth` : loginCommand;
      const exe = resolveRealCliExecutable("codex", { env: this.#env });
      if (!exe) {
        throw Object.assign(new Error("未安装 Codex CLI，请先安装后再登录"), { status: 503, code: "cli_not_installed" });
      }
      if (typeof createLoginTerminal === "function") {
        const session = await createLoginTerminal({
          command: exe,
          args: isDevice ? ["login", "--device-auth"] : ["login"],
          cwd: resolveUserHome(this.#env),
          envOverrides: { CODEX_HOME: profile.home },
          title: isDevice ? "Codex 设备码登录" : "登录 Codex",
          meta: { provider: "codex", profileId },
        });
        return {
          ok: true,
          provider: "codex",
          profileId,
          mode: "embedded",
          terminalSessionId: session.id,
          loginCommand: effectiveCommand,
        };
      }
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "terminal",
        openedTerminal: false,
        loginCommand: effectiveCommand,
      };
    }

    if (mode === "terminal") {
      let openedTerminal = false;
      if (process.platform === "darwin" && canOpenHost) {
        try {
          await this.#execFileImpl("osascript", [
            "-e",
            `tell application "Terminal" to do script ${applescriptQuote(loginCommand)}`,
            "-e",
            `tell application "Terminal" to activate`,
          ]);
          openedTerminal = true;
        } catch {}
      }
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "terminal",
        openedTerminal,
        loginCommand,
      };
    }

    const client = await this.#getClient(profileId);
    const res = await client.request("account/login/start", { type: "chatgpt" });
    const authUrl = String(res?.authUrl || "");
    const loginId = String(res?.loginId || "");
    const openedBrowser = Boolean(canOpenHost && authUrl && openUrlInBrowser(authUrl, { env: this.#env }));
    return {
      ok: true,
      provider: "codex",
      profileId,
      mode: "oauth",
      authUrl,
      loginId,
      openedBrowser,
      loginCommand,
    };
  }

  async closeProfile(profileId = "default") {
    this.#modelsCache.delete(profileId);
    this.#modelsRefreshInFlight.delete(profileId);
    this.#rateLimitsByProfile.delete(profileId);
    this.#clientAuthFingerprint.delete(profileId);
    const client = this.#clients.get(profileId);
    if (client) {
      this.#clients.delete(profileId);
      await client.close().catch(() => {});
    }
  }

  async close() {
    await this.#execRunner.close().catch(() => {});
    for (const client of this.#clients.values()) {
      await client.close();
    }
    this.#clients.clear();
    this.#clientAuthFingerprint.clear();
  }
}
