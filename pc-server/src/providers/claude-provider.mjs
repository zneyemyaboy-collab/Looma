import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { formatCompositeThreadId } from "../composite-id.mjs";
import { resolveUserHome } from "../platform.mjs";
import { resolveRealCliExecutable } from "./cli-maintenance.mjs";
import { cleanPreviewText, displayThreadTitle, mergeActiveTurnIntoHistory } from "../thread-display.mjs";
import {
  ClaudeSessionHistoryIndex,
  readClaudeExternalSessionActivity,
  readClaudeThreadHistory,
} from "./claude-history.mjs";
import {
  claudeExecutable,
  ClaudeTurnManager,
  DEFAULT_CLAUDE_MODELS,
  probeClaudeProfile,
  readClaudeCliAuthStatus,
  readClaudeModelCatalog,
} from "./claude-runner.mjs";
import {
  discoverClaudeProfiles,
  extractPublicEndpointHost,
  inferClaudeEndpointLabel,
  readClaudeDesktopSessionsMeta,
  readClaudePublicAccount,
  readClaudePublicEndpoint,
} from "./profile-discovery.mjs";

const execFileAsync = promisify(execFile);

function shellQuote(value) {
  const str = String(value || "");
  if (/^[A-Za-z0-9_./:-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

// Must mirror claudeEnvironment(): runs against ~/.claude drop CLAUDE_CONFIG_DIR,
// and the macOS keychain entry name depends on whether that variable is set
// ("Claude Code-credentials" vs "Claude Code-credentials-<hash>"), so logging in
// with an explicit CLAUDE_CONFIG_DIR=~/.claude would never be seen at runtime.
function claudeLoginCommand(cliDir, env, homeDir) {
  const resolvedDir = resolve(String(cliDir));
  if (resolvedDir === resolve(homeDir, ".claude") && !String(env?.CLAUDE_CONFIG_DIR || "").trim()) {
    return "env -u CLAUDE_CONFIG_DIR claude auth login";
  }
  return `CLAUDE_CONFIG_DIR=${shellQuote(resolvedDir)} claude auth login`;
}

function applescriptQuote(value) {
  return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const CLAUDE_API_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
];

function normalizeClaudeApiBaseUrl(rawUrl = "") {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(
      new Error("Base URL 格式无效，请填写以 http:// 或 https:// 开头的完整地址"),
      { status: 400 },
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(
      new Error("Base URL 格式无效，请填写以 http:// 或 https:// 开头的完整地址"),
      { status: 400 },
    );
  }
  if (parsed.hostname.toLowerCase() === "api.anthropic.com" && (parsed.pathname === "/" || parsed.pathname === "")) {
    return "";
  }
  return parsed.toString().replace(/\/+$/, "");
}

const CLAUDE_CONFIG_WRITE_QUEUES = new Map();

function withClaudeConfigLock(cliDir, fn) {
  const key = resolve(String(cliDir || ""));
  const prev = CLAUDE_CONFIG_WRITE_QUEUES.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => {}, () => {});
  CLAUDE_CONFIG_WRITE_QUEUES.set(key, tail);
  void tail.finally(() => {
    if (CLAUDE_CONFIG_WRITE_QUEUES.get(key) === tail) {
      CLAUDE_CONFIG_WRITE_QUEUES.delete(key);
    }
  });
  return next;
}

async function readJsonObjectOrEmpty(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Object.assign(new Error(`配置文件格式无效（非 JSON 对象）：${filePath}`), { status: 400 });
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    if (error?.status === 400) throw error;
    throw Object.assign(new Error(`读取或解析配置文件失败：${error?.message || error}`), { status: 400 });
  }
}

async function writeJsonAtomicPrivate(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function writeClaudeApiConfig(cliDir, {
  apiKey = "",
  baseUrl = "",
  model = "",
  clear = false,
} = {}) {
  return withClaudeConfigLock(cliDir, async () => {
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    const settingsPath = resolve(cliDir, "settings.json");
    const localSettingsPath = resolve(cliDir, "settings.local.json");
    const prevSettings = await readJsonObjectOrEmpty(settingsPath);
    const hasLocalFile = existsSync(localSettingsPath);
    const prevLocal = hasLocalFile ? await readJsonObjectOrEmpty(localSettingsPath) : null;
    const prevEnv = prevSettings.env && typeof prevSettings.env === "object" && !Array.isArray(prevSettings.env)
      ? prevSettings.env
      : {};
    const prevLocalEnv = prevLocal?.env && typeof prevLocal.env === "object" && !Array.isArray(prevLocal.env)
      ? prevLocal.env
      : {};

    if (clear) {
      const nextSettings = { ...prevSettings };
      const nextEnv = { ...prevEnv };
      const oldModel = String(nextEnv.ANTHROPIC_MODEL || "").trim();
      for (const k of CLAUDE_API_ENV_KEYS) delete nextEnv[k];
      if (Object.keys(nextEnv).length > 0) nextSettings.env = nextEnv;
      else delete nextSettings.env;
      if (oldModel && nextSettings.model === oldModel) {
        delete nextSettings.model;
      }
      if (existsSync(settingsPath) || Object.keys(nextSettings).length > 0) {
        await writeJsonAtomicPrivate(settingsPath, nextSettings);
      }
      if (hasLocalFile && prevLocal) {
        const nextLocal = { ...prevLocal };
        const nextLocalEnv = { ...prevLocalEnv };
        const oldLocalModel = String(nextLocalEnv.ANTHROPIC_MODEL || "").trim();
        for (const k of CLAUDE_API_ENV_KEYS) delete nextLocalEnv[k];
        if (Object.keys(nextLocalEnv).length > 0) nextLocal.env = nextLocalEnv;
        else delete nextLocal.env;
        if (oldLocalModel && nextLocal.model === oldLocalModel) {
          delete nextLocal.model;
        }
        await writeJsonAtomicPrivate(localSettingsPath, nextLocal);
      }
      return {
        baseUrl: "",
        model: "",
        endpointHost: "",
        endpointLabel: "",
        hasApiKey: false,
      };
    }

    const cleanBaseUrl = normalizeClaudeApiBaseUrl(baseUrl);
    const existingKey = String(
      prevEnv.ANTHROPIC_AUTH_TOKEN
      || prevEnv.ANTHROPIC_API_KEY
      || prevLocalEnv.ANTHROPIC_AUTH_TOKEN
      || prevLocalEnv.ANTHROPIC_API_KEY
      || "",
    ).trim();
    const cleanKey = String(apiKey || "").trim() || existingKey;
    if (!cleanKey) {
      throw Object.assign(new Error("请输入 API Key"), { status: 400 });
    }

    const nextSettings = { ...prevSettings };
    const nextEnv = { ...prevEnv };
    const oldModel = String(prevEnv.ANTHROPIC_MODEL || "").trim();

    if (!cleanBaseUrl) {
      nextEnv.ANTHROPIC_API_KEY = cleanKey;
      delete nextEnv.ANTHROPIC_AUTH_TOKEN;
      delete nextEnv.ANTHROPIC_BASE_URL;
    } else {
      nextEnv.ANTHROPIC_BASE_URL = cleanBaseUrl;
      nextEnv.ANTHROPIC_AUTH_TOKEN = cleanKey;
      delete nextEnv.ANTHROPIC_API_KEY;
    }

    const cleanModel = String(model || "").trim();
    if (cleanModel) {
      nextEnv.ANTHROPIC_MODEL = cleanModel;
      nextEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = cleanModel;
      nextEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = cleanModel;
      nextEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = cleanModel;
      nextEnv.CLAUDE_CODE_SUBAGENT_MODEL = cleanModel;
      nextSettings.model = cleanModel;
    } else {
      delete nextEnv.ANTHROPIC_MODEL;
      delete nextEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
      delete nextEnv.ANTHROPIC_DEFAULT_SONNET_MODEL;
      delete nextEnv.ANTHROPIC_DEFAULT_OPUS_MODEL;
      delete nextEnv.CLAUDE_CODE_SUBAGENT_MODEL;
      if (oldModel && nextSettings.model === oldModel) {
        delete nextSettings.model;
      }
    }

    nextSettings.env = nextEnv;
    await writeJsonAtomicPrivate(settingsPath, nextSettings);

    if (hasLocalFile && prevLocal) {
      const nextLocal = { ...prevLocal };
      const nextLocalEnv = { ...prevLocalEnv };
      let localChanged = false;
      const oldLocalModel = String(nextLocalEnv.ANTHROPIC_MODEL || "").trim();
      for (const k of CLAUDE_API_ENV_KEYS) {
        if (Object.hasOwn(nextLocalEnv, k)) {
          delete nextLocalEnv[k];
          localChanged = true;
        }
      }
      if (oldLocalModel && nextLocal.model === oldLocalModel) {
        delete nextLocal.model;
        localChanged = true;
      }
      if (localChanged) {
        if (Object.keys(nextLocalEnv).length > 0) nextLocal.env = nextLocalEnv;
        else delete nextLocal.env;
        await writeJsonAtomicPrivate(localSettingsPath, nextLocal);
      }
    }

    // Ensure Claude CLI skips the interactive first-run onboarding prompt in isolated/headless config dirs.
    const dotClaudePath = resolve(cliDir, ".claude.json");
    const prevDotClaude = await readJsonObjectOrEmpty(dotClaudePath);
    if (prevDotClaude.hasCompletedOnboarding !== true) {
      await writeJsonAtomicPrivate(dotClaudePath, {
        ...prevDotClaude,
        hasCompletedOnboarding: true,
      });
    }

    const endpointHost = extractPublicEndpointHost(cleanBaseUrl);
    const endpointLabel = inferClaudeEndpointLabel(cleanBaseUrl, true);
    return {
      baseUrl: cleanBaseUrl,
      model: cleanModel,
      endpointHost,
      endpointLabel,
      hasApiKey: true,
    };
  });
}

function normalizeClaudeWindowSnapshot(raw, observedAtMs = null) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  if (typeof raw.status === "string" && raw.status.trim()) out.status = raw.status.trim();
  if (typeof raw.rateLimitType === "string" && raw.rateLimitType.trim()) out.rateLimitType = raw.rateLimitType.trim();
  const resetsNum = Number(raw.resetsAt);
  if (Number.isFinite(resetsNum) && resetsNum > 0) out.resetsAt = resetsNum;
  const utilNum = Number(raw.utilization);
  if (Number.isFinite(utilNum)) out.utilization = utilNum;
  const remNum = Number(raw.remainingPercent);
  if (Number.isFinite(remNum)) out.remainingPercent = remNum;
  const obsNum = Number(raw.observedAtMs ?? observedAtMs);
  if (Number.isFinite(obsNum) && obsNum > 0) out.observedAtMs = obsNum;
  const hasQuotaSignal = Boolean(
    out.status
    || out.resetsAt !== undefined
    || out.utilization !== undefined
    || out.remainingPercent !== undefined,
  );
  return hasQuotaSignal ? out : null;
}

export function normalizeClaudeRateLimitInfo(raw, observedAtMs = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const src = raw.rate_limit_info && typeof raw.rate_limit_info === "object"
    ? raw.rate_limit_info
    : raw;
  const uw = src.unifiedWindows && typeof src.unifiedWindows === "object" ? src.unifiedWindows : null;

  let fiveHour = uw?.five_hour ? normalizeClaudeWindowSnapshot(uw.five_hour, observedAtMs) : null;
  let sevenDay = (uw?.seven_day || uw?.weekly)
    ? normalizeClaudeWindowSnapshot(uw.seven_day || uw.weekly, observedAtMs)
    : null;

  const single = normalizeClaudeWindowSnapshot(src, observedAtMs);
  if (single) {
    const rType = String(src.rateLimitType || "").toLowerCase();
    if (rType === "seven_day" || rType === "weekly") {
      if (!sevenDay) sevenDay = single;
    } else if (!fiveHour) {
      fiveHour = single;
    }
  }

  if (!fiveHour && !sevenDay) return null;

  const normalized = {};
  if (typeof src.status === "string" && src.status.trim()) normalized.status = src.status.trim();
  if (typeof src.rateLimitType === "string" && src.rateLimitType.trim()) normalized.rateLimitType = src.rateLimitType.trim();
  const resetsNum = Number(src.resetsAt);
  if (Number.isFinite(resetsNum) && resetsNum > 0) normalized.resetsAt = resetsNum;
  const utilNum = Number(src.utilization);
  if (Number.isFinite(utilNum)) normalized.utilization = utilNum;
  const remNum = Number(src.remainingPercent);
  if (Number.isFinite(remNum)) normalized.remainingPercent = remNum;
  if (fiveHour || sevenDay) {
    normalized.unifiedWindows = {
      ...(fiveHour ? { five_hour: fiveHour } : {}),
      ...(sevenDay ? { seven_day: sevenDay } : {}),
    };
  }
  return { normalized, fiveHour, sevenDay };
}

const CLAUDE_QUOTA_PROBE_MIN_INTERVAL_MS = 5 * 60 * 1000;

export class ClaudeProvider {
  id = "claude";
  label = "Claude Code";
  #env;
  #dataDir;
  #index = new ClaudeSessionHistoryIndex();
  #runner;
  #profiles = [];
  #knownSessions = new Map();
  #defaultModelByProfile = new Map();
  #rateLimitsByProfile = new Map();
  #quotaProbeInflight = new Map();
  #rateLimitsLoaded = false;
  #rateLimitsLoadPromise = null;
  #onEvent;
  #onServerRequest;

  constructor({
    env = process.env,
    dataDir = "",
    onEvent = () => {},
    onServerRequest = () => {},
  } = {}) {
    this.#env = env;
    this.#dataDir = dataDir;
    this.#onEvent = onEvent;
    this.#onServerRequest = onServerRequest;
    this.#runner = new ClaudeTurnManager({ env });
    this.#bindRunnerEvents();
  }

  #bindRunnerEvents() {
    const threadKey = (profileId, rawId) => formatCompositeThreadId("claude", profileId, rawId);

    this.#runner.on("turnStarted", ({ profileId, rawId, turn }) => {
      this.#onEvent({
        type: "turn_started",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turn,
      });
    });

    this.#runner.on("streamItemStart", ({ profileId, rawId, turnId, itemId, blockType, toolName }) => {
      this.#onEvent({
        type: "stream_item_start",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        itemId,
        blockType,
        toolName,
      });
    });

    this.#runner.on("streamDelta", ({ profileId, rawId, turnId, itemId, kind, delta, toolName }) => {
      this.#onEvent({
        type: "stream_delta",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        itemId,
        kind,
        delta,
        toolName,
      });
    });

    this.#runner.on("assistantMessage", ({ profileId, rawId, turnId, item }) => {
      this.#onEvent({
        type: "item_completed",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        item,
      });
    });

    this.#runner.on("reasoningMessage", ({ profileId, rawId, turnId, item }) => {
      this.#onEvent({
        type: "item_completed",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        item,
      });
    });

    this.#runner.on("toolUse", ({ profileId, rawId, turnId, toolUse }) => {
      this.#onEvent({
        type: "tool_use",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        toolUse,
      });
    });

    this.#runner.on("toolResult", ({ profileId, rawId, turnId, toolResult }) => {
      this.#onEvent({
        type: "tool_result",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        toolResult,
      });
    });

    this.#runner.on("controlRequest", ({ profileId, rawId, turnId, request }) => {
      this.#onServerRequest({
        ...request,
        provider: "claude",
        profileId,
        rawThreadId: rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
      });
    });

    this.#runner.on("rateLimitEvent", ({ profileId, rateLimitInfo, observedAtMs }) => {
      void this.#recordRateLimitEvent(profileId, rateLimitInfo, observedAtMs);
    });

    this.#runner.on("turnCompleted", ({ profileId, rawId, turnId, status, lastAgentMessage, error, durationMs, result }) => {
      this.#onEvent({
        type: "turn_completed",
        provider: "claude",
        profileId,
        rawId,
        threadId: threadKey(profileId, rawId),
        turnId,
        status,
        lastAgentMessage,
        error,
        durationMs,
        usage: result?.usage || null,
      });
    });
  }

  #rateLimitsFilePath() {
    return this.#dataDir ? resolve(this.#dataDir, "claude-rate-limits.json") : "";
  }

  async #ensureRateLimitsLoaded() {
    if (this.#rateLimitsLoaded) return;
    if (this.#rateLimitsLoadPromise) {
      await this.#rateLimitsLoadPromise;
      return;
    }
    this.#rateLimitsLoadPromise = (async () => {
      const filePath = this.#rateLimitsFilePath();
      if (!filePath) {
        this.#rateLimitsLoaded = true;
        return;
      }
      try {
        const raw = await readFile(filePath, "utf8");
        const parsed = JSON.parse(raw);
        const byProfile = parsed?.profiles && typeof parsed.profiles === "object" ? parsed.profiles : null;
        if (byProfile) {
          for (const [profileId, entry] of Object.entries(byProfile)) {
            if (!profileId || !entry || typeof entry !== "object" || this.#rateLimitsByProfile.has(profileId)) continue;
            const entryMs = Number(entry.updatedAtMs) || (Number(entry.updatedAt) ? Number(entry.updatedAt) * 1000 : Date.now());
            const fiveHour = normalizeClaudeWindowSnapshot(entry.fiveHour, entryMs);
            const sevenDay = normalizeClaudeWindowSnapshot(entry.sevenDay, entryMs);
            const normInfo = normalizeClaudeRateLimitInfo(entry.rateLimitInfo, entryMs)?.normalized
              || { unifiedWindows: { ...(fiveHour ? { five_hour: fiveHour } : {}), ...(sevenDay ? { seven_day: sevenDay } : {}) } };
            if (fiveHour || sevenDay) {
              this.#rateLimitsByProfile.set(profileId, {
                fiveHour,
                sevenDay,
                rateLimitInfo: normInfo,
                updatedAtMs: entryMs,
                updatedAt: Math.floor(entryMs / 1000),
                source: "claude-cli-stream",
              });
            }
          }
        }
      } catch {
        // Ignore missing or corrupt persisted quota cache.
      } finally {
        this.#rateLimitsLoaded = true;
      }
    })();
    await this.#rateLimitsLoadPromise;
  }

  async #persistRateLimits() {
    const filePath = this.#rateLimitsFilePath();
    if (!filePath) return;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      const payload = {
        version: 1,
        updatedAt: Math.floor(Date.now() / 1000),
        profiles: Object.fromEntries(this.#rateLimitsByProfile.entries()),
      };
      const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmpPath, filePath);
    } catch {
      // Persistence errors must never interrupt CLI execution.
    }
  }

  async #recordRateLimitEvent(profileId, rawInfo, observedAtMs = Date.now()) {
    if (!profileId || !rawInfo || typeof rawInfo !== "object") return null;
    await this.#ensureRateLimitsLoaded();
    const tsMs = Number.isFinite(Number(observedAtMs)) && Number(observedAtMs) > 0
      ? Number(observedAtMs)
      : Date.now();
    const nowSec = Math.floor(tsMs / 1000);
    const parsed = normalizeClaudeRateLimitInfo(rawInfo, tsMs);
    if (!parsed) return null;

    const prev = this.#rateLimitsByProfile.get(profileId) || null;
    const prevFiveHour = prev?.fiveHour && (!prev.fiveHour.resetsAt || prev.fiveHour.resetsAt > nowSec)
      ? prev.fiveHour
      : null;
    const prevSevenDay = prev?.sevenDay && (!prev.sevenDay.resetsAt || prev.sevenDay.resetsAt > nowSec)
      ? prev.sevenDay
      : null;

    const fiveHour = parsed.fiveHour || prevFiveHour;
    const sevenDay = parsed.sevenDay || prevSevenDay;
    const mergedUnified = {
      ...(fiveHour ? { five_hour: fiveHour } : {}),
      ...(sevenDay ? { seven_day: sevenDay } : {}),
    };
    const entry = {
      fiveHour,
      sevenDay,
      rateLimitInfo: {
        ...parsed.normalized,
        unifiedWindows: mergedUnified,
      },
      updatedAtMs: tsMs,
      updatedAt: nowSec,
      source: "claude-cli-stream",
    };
    this.#rateLimitsByProfile.set(profileId, entry);
    await this.#persistRateLimits();
    this.#onEvent({
      type: "rate_limit_updated",
      provider: "claude",
      profileId,
      observedAtMs: tsMs,
    });
    return entry;
  }

  async readRateLimits(profileId = "default", { refresh = false } = {}) {
    await this.#ensureRateLimitsLoaded();
    const cached = this.#rateLimitsByProfile.get(profileId) || null;
    const staleMs = Date.now() - (Number(cached?.updatedAtMs) || 0);
    if (refresh && staleMs > CLAUDE_QUOTA_PROBE_MIN_INTERVAL_MS) {
      // 登录态测通不发消息，拿不到 rate_limit_event；手动刷新额度时发一条最小请求补采。
      const profile = await this.#getProfile(profileId).catch(() => null);
      if (profile) {
        await this.#quotaProbeInflight.get(profileId)
          ?? await this.#probeQuota(profile);
      }
    }
    return this.#rateLimitsByProfile.get(profileId) || cached;
  }

  async refreshProfiles() {
    const homeDir = resolveUserHome(this.#env, process.platform, os.homedir());
    const defaultCliHome = resolve(String(this.#env.CLAUDE_CONFIG_DIR || "").trim() || resolve(homeDir, ".claude"));
    const discovered = await discoverClaudeProfiles({ env: this.#env, home: homeDir, dataDir: this.#dataDir });
    const hasCliBinary = Boolean(claudeExecutable(this.#env));
    const needsDefaultAuthCheck = discovered.some((p) => p.isDesktopInstance || p.cockpitAccount);
    const defaultCliAuth = needsDefaultAuthCheck
      ? await readClaudeCliAuthStatus({ configDir: defaultCliHome, env: this.#env }).catch(() => ({
          supported: false,
          loggedIn: false,
        }))
      : { supported: false, loggedIn: false };

    this.#profiles = await Promise.all(discovered.map(async (profile) => {
      const historyDir = profile.historyDir || profile.home;
      let cliDir = profile.cliConfigDir || profile.home;
      const boundEmail = String(profile.cockpitAccount?.email || "").trim().toLowerCase();

      if (profile.isDesktopInstance && profile.dedicatedCliConfigDir) {
        let useDedicated = false;
        if (existsSync(profile.dedicatedCliConfigDir)) {
          const dedAuth = await readClaudeCliAuthStatus({
            configDir: profile.dedicatedCliConfigDir,
            env: this.#env,
          }).catch(() => null);
          if (dedAuth?.loggedIn || existsSync(resolve(profile.dedicatedCliConfigDir, "settings.json"))) {
            useDedicated = true;
          }
        }
        if (useDedicated) {
          cliDir = profile.dedicatedCliConfigDir;
        } else if (
          defaultCliAuth?.loggedIn
          && (!boundEmail || String(defaultCliAuth.email || "").toLowerCase() === boundEmail)
        ) {
          cliDir = defaultCliHome;
        } else {
          cliDir = profile.dedicatedCliConfigDir;
        }
      } else if (!profile.isDesktopInstance && profile.id === "default" && boundEmail) {
        const altDefaultDir = resolve(homeDir, ".claude-default");
        if (existsSync(altDefaultDir)) {
          const altAuth = await readClaudeCliAuthStatus({
            configDir: altDefaultDir,
            env: this.#env,
          }).catch(() => null);
          if (altAuth?.loggedIn) {
            cliDir = altDefaultDir;
          }
        }
      }

      let endpoint = await readClaudePublicEndpoint(cliDir);
      if (boundEmail && !endpoint.apiConfigured) {
        const currentAuth = cliDir === defaultCliHome ? defaultCliAuth
          : await readClaudeCliAuthStatus({ configDir: cliDir, env: this.#env }).catch(() => null);
        if (!currentAuth?.loggedIn || String(currentAuth.email || "").toLowerCase() !== boundEmail) {
          const candidates = new Set([
            defaultCliHome,
            ...discovered.flatMap((p) => [p.cliConfigDir || p.home, p.dedicatedCliConfigDir]),
          ]);
          for (const candidate of candidates) {
            if (!candidate || candidate === cliDir || !existsSync(candidate)) continue;
            const auth = candidate === defaultCliHome ? defaultCliAuth
              : await readClaudeCliAuthStatus({ configDir: candidate, env: this.#env }).catch(() => null);
            if (auth?.loggedIn && String(auth.email || "").toLowerCase() === boundEmail) {
              cliDir = candidate;
              endpoint = await readClaudePublicEndpoint(cliDir);
              break;
            }
          }
        }
      }
      const allowHomeFallback = Boolean(!profile.managed && !profile.isDesktopInstance && (profile.id === "default" || resolve(cliDir) === defaultCliHome));
      const rawAccount = await readClaudePublicAccount(cliDir, homeDir, profile.cockpitAccount || null, {
        allowHomeFallback,
      });
      const account = (!rawAccount.signedIn && endpoint.hasApiKey)
        ? {
            ...rawAccount,
            signedIn: true,
            authMethod: "api_key",
            label: endpoint.endpointLabel ? `API · ${endpoint.endpointLabel}` : "API Key",
          }
        : rawAccount;
      const apiConfig = {
        configured: Boolean(endpoint.apiConfigured),
        hasApiKey: Boolean(endpoint.hasApiKey),
        baseUrl: endpoint.baseUrl || "",
        model: endpoint.model || "",
        endpointHost: endpoint.endpointHost || "",
        endpointLabel: endpoint.endpointLabel || "",
      };
      const loginCommand = claudeLoginCommand(cliDir, this.#env, homeDir);
      const needsLogin = Boolean(profile.managed && !account.signedIn && !endpoint.apiConfigured);
      return {
        ...profile,
        historyDir,
        cliConfigDir: cliDir,
        account,
        ...(account.signedIn || endpoint.hasApiKey ? { authenticated: true } : {}),
        endpointHost: endpoint.endpointHost || "",
        endpointLabel: endpoint.endpointLabel || "",
        apiConfig,
        needsLogin,
        loginCommand,
        installed: Boolean(profile.managed ? (hasCliBinary || profile.exists) : (profile.exists || account.signedIn || endpoint.apiConfigured)),
      };
    }));
    return this.#profiles;
  }

  async listProfiles() {
    if (!this.#profiles.length) await this.refreshProfiles();
    return this.#profiles.map((profile) => ({
      ...profile,
      online: Boolean(profile.installed),
    }));
  }

  #configDirFor(profile) {
    return profile?.cliConfigDir || profile?.home || resolve(os.homedir(), ".claude");
  }

  #historyDirFor(profile) {
    return profile?.historyDir || profile?.home || this.#configDirFor(profile);
  }

  async #resolveSessionStoreDir(profile, rawId) {
    const historyDir = this.#historyDirFor(profile);
    const cliDir = this.#configDirFor(profile);
    if (resolve(cliDir) !== resolve(historyDir) && existsSync(cliDir)) {
      const inCli = await this.#index.findSessionFile(cliDir, rawId);
      if (inCli) return { dir: cliDir, located: inCli };
    }
    const inHist = await this.#index.findSessionFile(historyDir, rawId);
    return { dir: historyDir, located: inHist };
  }

  async #getProfile(profileId) {
    const profiles = await this.listProfiles();
    const found = profiles.find((item) => item.id === profileId);
    if (!found) {
      throw Object.assign(new Error(`未知的 Claude 实例配置：${profileId}`), { status: 404 });
    }
    return found;
  }

  async listModels(profileId = "default") {
    const profile = await this.#getProfile(profileId).catch(() => null);
    const cliDir = this.#configDirFor(profile);
    const historyDir = this.#historyDirFor(profile);
    const catalogDir = existsSync(resolve(cliDir, "cache", "model-catalog")) || existsSync(resolve(cliDir, "settings.json"))
      ? cliDir
      : historyDir;
    const models = await readClaudeModelCatalog(catalogDir);
    const defaultEntry = models.find((item) => item.isDefault) || models[0];
    if (defaultEntry?.id) {
      this.#defaultModelByProfile.set(profileId, defaultEntry.id);
    }
    return models.map((item) => ({
      ...item,
      profileId,
    }));
  }

  #probeQuota(profile) {
    const task = probeClaudeProfile({
      configDir: this.#configDirFor(profile),
      env: this.#env,
      timeoutMs: 20_000,
      profile,
      sendMessage: true,
    })
      .then((res) => (res?.rateLimitInfo
        ? this.#recordRateLimitEvent(profile.id, res.rateLimitInfo, Date.now())
        : null))
      .catch(() => null)
      .finally(() => this.#quotaProbeInflight.delete(profile.id));
    this.#quotaProbeInflight.set(profile.id, task);
    return task;
  }

  async probeProfile(profileId = "default", { timeoutMs = 12_000 } = {}) {
    const profile = await this.#getProfile(profileId);
    const res = await probeClaudeProfile({
      configDir: this.#configDirFor(profile),
      env: this.#env,
      timeoutMs,
      profile,
    });
    if (res?.rateLimitInfo) {
      await this.#recordRateLimitEvent(profile.id, res.rateLimitInfo, Date.now());
    }
    return res;
  }

  #normalizeThread(profile, summary) {
    const rawId = String(summary.id || "");
    const running = this.#runner.isRunning(rawId);
    const fallbackDefaultModel = DEFAULT_CLAUDE_MODELS.find((item) => item.isDefault)?.id || DEFAULT_CLAUDE_MODELS[0].id;
    return {
      id: formatCompositeThreadId("claude", profile.id, rawId),
      rawId,
      provider: "claude",
      providerLabel: "Claude Code",
      profileId: profile.id,
      profileLabel: profile.label,
      name: summary.name || "",
      upstreamTitle: summary.name || "",
      upstreamCustomTitle: summary.upstreamCustomTitle || "",
      firstUserText: summary.firstUserText || "",
      lastUserText: summary.lastUserText || "",
      hasFollowUpTurns: Boolean(summary.hasFollowUpTurns),
      title: displayThreadTitle(summary),
      preview: cleanPreviewText(summary.preview || summary.name || "", 120),
      cwd: summary.cwd || os.homedir(),
      createdAt: Number(summary.createdAt) || 0,
      updatedAt: Number(summary.updatedAt) || 0,
      model: summary.model || this.#defaultModelByProfile.get(profile.id) || fallbackDefaultModel,
      reasoningEffort: summary.reasoningEffort || "medium",
      gitInfo: summary.gitInfo || null,
      turns: summary.turns,
      largeHistory: Boolean(summary.largeHistory),
      archived: false,
      live: Boolean(running || summary.live),
    };
  }

  async listThreads(profileId, { limit = 300 } = {}) {
    const profile = await this.#getProfile(profileId);
    const historyDir = this.#historyDirFor(profile);
    const cliDir = this.#configDirFor(profile);
    const resolvedHist = resolve(historyDir);

    let claimedForThisDesktop = null;
    const claimedByOtherDesktop = new Set();
    if (profile.isDesktopInstance) {
      const meta = await readClaudeDesktopSessionsMeta(profile);
      claimedForThisDesktop = meta.claimedIds;
    } else {
      const allProfiles = await this.listProfiles();
      const siblings = allProfiles.filter(
        (p) => p.id !== profile.id && p.isDesktopInstance && resolve(this.#historyDirFor(p)) === resolvedHist,
      );
      if (siblings.length) {
        const metas = await Promise.all(siblings.map((p) => readClaudeDesktopSessionsMeta(p)));
        for (const meta of metas) {
          for (const id of meta.claimedIds) claimedByOtherDesktop.add(id);
        }
      }
    }

    const fetchLimit = (claimedForThisDesktop || claimedByOtherDesktop.size > 0)
      ? Math.max(Number(limit) * 4 || 1200, 1200)
      : limit;
    const rawSessions = await this.#index.listSessions(historyDir, { limit: fetchLimit });
    const filteredHist = rawSessions.filter((item) => {
      if (claimedForThisDesktop) return claimedForThisDesktop.has(item.id);
      if (claimedByOtherDesktop.size > 0) return !claimedByOtherDesktop.has(item.id);
      return true;
    });

    const extraCliSessions = (resolve(cliDir) !== resolvedHist && existsSync(cliDir))
      ? await this.#index.listSessions(cliDir, { limit })
      : [];

    const byId = new Map(filteredHist.map((item) => [item.id, item]));
    for (const item of extraCliSessions) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    for (const [key, known] of this.#knownSessions.entries()) {
      if (!key.startsWith(`${profile.id}:`)) continue;
      if (!byId.has(known.id)) {
        byId.set(known.id, known);
      }
    }
    const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    return merged.map((item) => this.#normalizeThread(profile, item));
  }

  #externalActivityPayload(external, active = external?.live) {
    if (!active) return null;
    return {
      turnId: "",
      status: "running",
      phase: "Claude 执行中",
      text: "",
      updatedAt: external.updatedAt || Math.floor(Date.now() / 1000),
    };
  }

  async readThread(profileId, rawId, { cursor = null, limit = 40 } = {}) {
    const profile = await this.#getProfile(profileId);
    const { dir: storeDir } = await this.#resolveSessionStoreDir(profile, rawId);
    const [{ thread, nextCursor }, external] = await Promise.all([
      readClaudeThreadHistory(storeDir, rawId, {
        index: this.#index,
        cursor,
        limit,
      }),
      readClaudeExternalSessionActivity(storeDir, rawId, { index: this.#index }),
    ]);
    const known = this.#knownSessions.get(`${profileId}:${rawId}`);
    const activeTurn = this.#runner.getActiveTurn(rawId);
    const merged = {
      ...known,
      ...thread,
      firstUserText: thread.firstUserText || known?.firstUserText || "",
      lastUserText: thread.lastUserText || known?.lastUserText || "",
      hasFollowUpTurns: Boolean(thread.hasFollowUpTurns || known?.hasFollowUpTurns),
      updatedAt: Math.max(
        Number(thread.updatedAt) || 0,
        Number(external.latestUpdatedAt) || 0,
        Number(known?.updatedAt) || 0,
      ),
      live: Boolean(external.readThreadLive),
      turns: mergeActiveTurnIntoHistory(Array.isArray(thread.turns) ? thread.turns : [], activeTurn, {
        liveItemSuffix: "live",
      }),
    };
    const normalized = this.#normalizeThread(profile, merged);
    const activity = activeTurn
      ? {
          turnId: activeTurn.turnId,
          status: "running",
          phase: "Claude 执行中",
          text: activeTurn.lastText?.slice(-200) || "",
          updatedAt: Math.floor(Date.now() / 1000),
        }
      : this.#externalActivityPayload(external, external.readThreadLive);
    return {
      thread: normalized,
      nextCursor,
      activity,
      activityCursor: external.cursor || String(normalized.updatedAt || Date.now()),
    };
  }

  async getActivity(profileId, rawId, { cursor = null } = {}) {
    const activeTurn = this.#runner.getActiveTurn(rawId);
    if (activeTurn) {
      const nextCursor = `active:${activeTurn.turnId}:${(activeTurn.lastText || "").length}`;
      return {
        cursor: nextCursor,
        changed: cursor ? cursor !== nextCursor : true,
        live: true,
        activity: {
          turnId: activeTurn.turnId,
          status: "running",
          phase: "Claude 执行中",
          text: activeTurn.lastText?.slice(-200) || "",
          updatedAt: Math.floor(Date.now() / 1000),
        },
        streaming: {
          turnId: activeTurn.turnId,
          text: activeTurn.lastText || "",
          thought: "",
        },
      };
    }
    const profile = await this.#getProfile(profileId);
    const { dir: storeDir } = await this.#resolveSessionStoreDir(profile, rawId);
    const external = await readClaudeExternalSessionActivity(storeDir, rawId, {
      index: this.#index,
    });
    return {
      cursor: external.cursor,
      changed: Boolean(cursor && cursor !== external.cursor),
      live: external.live,
      activity: this.#externalActivityPayload(external),
    };
  }

  async startThread({
    profileId = "default",
    cwd = os.homedir(),
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const rawId = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const draft = {
      id: rawId,
      cwd: cwd || os.homedir(),
      createdAt: now,
      updatedAt: now,
      model: model || this.#defaultModelByProfile.get(profile.id) || DEFAULT_CLAUDE_MODELS[0].id,
      preview: cleanPreviewText(text || "新 Claude 会话", 120),
      turns: [],
    };
    this.#knownSessions.set(`${profile.id}:${rawId}`, draft);
    const thread = this.#normalizeThread(profile, draft);

    if (String(text || "").trim() || (images && images.length)) {
      const { turn } = await this.#runner.runTurn({
        profileId: profile.id,
        configDir: this.#configDirFor(profile),
        rawId,
        isNewSession: true,
        cwd: draft.cwd,
        text,
        images,
        model: model || "",
        effort: effort || "",
        permissionMode,
      });
      return { thread, turn };
    }
    return { thread, turn: null };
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
  } = {}) {
    const profile = await this.#getProfile(profileId);
    if (steer && this.#runner.isRunning(rawId)) {
      // Interrupt active run cleanly before starting follow-up turn if requested.
      await this.#runner.interrupt(rawId);
      const waitDeadline = Date.now() + 5_000;
      while (this.#runner.isRunning(rawId) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const configDir = this.#configDirFor(profile);
    const { dir: storeDir, located } = await this.#resolveSessionStoreDir(profile, rawId);
    let resolvedCwd = cwd;
    if (!resolvedCwd) {
      resolvedCwd = this.#knownSessions.get(`${profile.id}:${rawId}`)?.cwd || "";
      if (resolvedCwd && !(await stat(resolvedCwd).catch(() => null))?.isDirectory()) {
        resolvedCwd = "";
      }
      if (!resolvedCwd && located) {
        const parsed = await readClaudeThreadHistory(storeDir, rawId, { index: this.#index, limit: 1 });
        resolvedCwd = parsed.thread?.cwd || "";
      }
    }
    if (resolvedCwd && !(await stat(resolvedCwd).catch(() => null))?.isDirectory()) {
      throw Object.assign(new Error(`工作目录不存在：${resolvedCwd}`), { status: 400, code: "invalid_cwd" });
    }
    const isNewSession = !located && !this.#knownSessions.get(`${profile.id}:${rawId}`)?.hasRun;
    if (this.#knownSessions.has(`${profile.id}:${rawId}`)) {
      this.#knownSessions.get(`${profile.id}:${rawId}`).hasRun = true;
    }

    const { turn } = await this.#runner.runTurn({
      profileId: profile.id,
      configDir,
      rawId,
      isNewSession,
      cwd: resolvedCwd || os.homedir(),
      text,
      images,
      model,
      effort,
      permissionMode,
    });
    const thread = this.#normalizeThread(profile, {
      id: rawId,
      cwd: resolvedCwd || os.homedir(),
      updatedAt: Math.floor(Date.now() / 1000),
      model: model || this.#defaultModelByProfile.get(profile.id) || DEFAULT_CLAUDE_MODELS[0].id,
      preview: cleanPreviewText(text || "", 120),
    });
    return { turn, thread };
  }

  respondServerRequest(profileId, rawRequest, input) {
    return this.#runner.respondToControlRequest(rawRequest.rawThreadId, rawRequest, input);
  }

  async interrupt({ rawId } = {}) {
    return this.#runner.interrupt(rawId);
  }

  async startProfileLogin(profileId = "default", {
    mode = "",
    subMode = "",
    apiKey = "",
    baseUrl = "",
    model = "",
    openOnHost = true,
    createLoginTerminal = null,
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const cliDir = this.#configDirFor(profile);
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    if (mode === "apikey") {
      const saved = await writeClaudeApiConfig(cliDir, { apiKey, baseUrl, model, clear: false });
      this.#defaultModelByProfile.delete(profileId);
      await this.refreshProfiles();
      return {
        ok: true,
        provider: "claude",
        profileId,
        mode: "apikey",
        signedIn: true,
        baseUrl: saved.baseUrl,
        model: saved.model,
        endpointHost: saved.endpointHost,
        endpointLabel: saved.endpointLabel,
      };
    }
    if (mode === "clear-apikey") {
      await writeClaudeApiConfig(cliDir, { clear: true });
      this.#defaultModelByProfile.delete(profileId);
      await this.refreshProfiles();
      return {
        ok: true,
        provider: "claude",
        profileId,
        mode: "clear-apikey",
        cleared: true,
      };
    }
    const homeDir = resolveUserHome(this.#env, process.platform, os.homedir());
    const loginCommand = claudeLoginCommand(cliDir, this.#env, homeDir);
    const effectiveMode = mode || (typeof createLoginTerminal === "function" ? "embedded" : "terminal");

    if (effectiveMode === "embedded" && typeof createLoginTerminal === "function") {
      const exe = resolveRealCliExecutable("claude", { env: this.#env });
      if (!exe) {
        throw Object.assign(new Error("未安装 Claude Code CLI，请先安装后再登录"), { status: 503, code: "cli_not_installed" });
      }
      const authFlag = subMode === "console"
        ? "--console"
        : (subMode === "sso" ? "--sso" : "--claudeai");
      const resolvedDir = resolve(String(cliDir));
      const useDefault = resolvedDir === resolve(homeDir, ".claude") && !String(this.#env?.CLAUDE_CONFIG_DIR || "").trim();
      const envOverrides = useDefault ? { CLAUDE_CONFIG_DIR: null } : { CLAUDE_CONFIG_DIR: resolvedDir };
      const session = await createLoginTerminal({
        command: exe,
        args: ["auth", "login", authFlag],
        cwd: homeDir,
        envOverrides,
        title: subMode === "console" ? "登录 Claude Console" : "登录 Claude Code",
        meta: { provider: "claude", profileId },
      });
      return {
        ok: true,
        provider: "claude",
        profileId,
        mode: "embedded",
        terminalSessionId: session.id,
        loginCommand: `${loginCommand} ${authFlag}`,
      };
    }

    let openedTerminal = false;
    if (process.platform === "darwin" && openOnHost && this.#env.AGENT_CONTROL_NO_HOST_OPEN !== "1") {
      try {
        await execFileAsync("osascript", [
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
      provider: "claude",
      profileId,
      mode: effectiveMode || "terminal",
      openedTerminal,
      loginCommand,
    };
  }

  async close() {
    await this.#runner.close();
  }
}
