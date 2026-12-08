import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, resolve, sep } from "node:path";
import { createGzip } from "node:zlib";
import {
  acceptsGzip,
  GZIP_MIN_BYTES,
  isCompressibleContentType,
  mergeVaryHeader,
} from "./http-response.mjs";
import {
  execFileCrossPlatform,
  expandHomePath,
  normalizePlatform,
  resolvePlatformAppsDir,
  resolveUserHome,
} from "./platform.mjs";

const localAppFileCache = new Map();
const bundleIdProbeCache = new Map();
const BUNDLE_PROBE_TTL_MS = 30_000;
const localAppProxyStates = new Map();

export const DEFAULT_LOCAL_APP_PROXY_LIMITS = Object.freeze({
  maxConcurrentRequests: 24,
  maxQueuedRequests: 48,
  queueTimeoutMs: 5_000,
  maxConcurrentSse: 6,
  maxRequestBodyBytes: 32 * 1024 * 1024,
  upstreamHeadersTimeoutMs: 60_000,
  sseHeadersTimeoutMs: 15_000,
  maxCompressBytes: 8 * 1024 * 1024,
  circuitFailureThreshold: 3,
  circuitCooldownMs: 2_500,
});

function getLocalAppProxyState(appId) {
  let state = localAppProxyStates.get(appId);
  if (!state) {
    state = {
      activeRequests: 0,
      activeSse: 0,
      queue: [],
      consecutiveFailures: 0,
      openUntil: 0,
    };
    localAppProxyStates.set(appId, state);
  }
  return state;
}

export function resetLocalAppProxyGuards(appId = "") {
  const cleanId = String(appId || "").trim();
  if (cleanId) {
    const state = localAppProxyStates.get(cleanId);
    if (state) {
      for (const waiter of state.queue.splice(0)) {
        if (!waiter || waiter.settled) continue;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.resolve({ acquired: false, reason: "aborted" });
      }
      localAppProxyStates.delete(cleanId);
    }
    return;
  }
  for (const state of localAppProxyStates.values()) {
    for (const waiter of state.queue.splice(0)) {
      if (!waiter || waiter.settled) continue;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.resolve({ acquired: false, reason: "aborted" });
    }
  }
  localAppProxyStates.clear();
}

export function getLocalAppProxyStateSnapshot(appId) {
  const state = localAppProxyStates.get(String(appId || "").trim());
  if (!state) {
    return {
      activeRequests: 0,
      activeSse: 0,
      queuedRequests: 0,
      consecutiveFailures: 0,
      openUntil: 0,
    };
  }
  return {
    activeRequests: state.activeRequests,
    activeSse: state.activeSse,
    queuedRequests: state.queue.length,
    consecutiveFailures: state.consecutiveFailures,
    openUntil: state.openUntil,
  };
}

function wakeNextQueuedRequest(state) {
  while (state.queue.length > 0) {
    const waiter = state.queue.shift();
    if (!waiter || waiter.settled) continue;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    state.activeRequests += 1;
    waiter.resolve(waiter.buildHandle());
    return true;
  }
  return false;
}

function makeSlotHandle(state, initialKind, limits) {
  let released = false;
  let kind = initialKind;
  const release = () => {
    if (released) return;
    released = true;
    if (kind === "sse") {
      state.activeSse = Math.max(0, state.activeSse - 1);
      return;
    }
    state.activeRequests = Math.max(0, state.activeRequests - 1);
    if (state.activeRequests < limits.maxConcurrentRequests) {
      wakeNextQueuedRequest(state);
    }
  };
  const promoteToSse = () => {
    if (released || kind === "sse") return true;
    if (state.activeSse >= limits.maxConcurrentSse) return false;
    state.activeSse += 1;
    kind = "sse";
    state.activeRequests = Math.max(0, state.activeRequests - 1);
    if (state.activeRequests < limits.maxConcurrentRequests) {
      wakeNextQueuedRequest(state);
    }
    return true;
  };
  return { acquired: true, kind: initialKind, release, promoteToSse };
}

function acquireLocalAppSlot(state, { isSse, limits, signal }) {
  if (signal?.aborted) {
    return Promise.resolve({ acquired: false, reason: "aborted" });
  }
  if (isSse) {
    if (state.activeSse >= limits.maxConcurrentSse) {
      return Promise.resolve({ acquired: false, reason: "sse_limit" });
    }
    state.activeSse += 1;
    return Promise.resolve(makeSlotHandle(state, "sse", limits));
  }
  if (state.activeRequests < limits.maxConcurrentRequests) {
    state.activeRequests += 1;
    return Promise.resolve(makeSlotHandle(state, "request", limits));
  }
  if (state.queue.length >= limits.maxQueuedRequests) {
    return Promise.resolve({ acquired: false, reason: "queue_full" });
  }
  return new Promise((resolveAcquire) => {
    const waiter = {
      settled: false,
      timer: null,
      signal,
      onAbort: null,
      buildHandle: () => makeSlotHandle(state, "request", limits),
      resolve: resolveAcquire,
    };
    const cleanupAndResolve = (reason) => {
      if (waiter.settled) return;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      const idx = state.queue.indexOf(waiter);
      if (idx >= 0) state.queue.splice(idx, 1);
      resolveAcquire({ acquired: false, reason });
    };
    waiter.onAbort = () => cleanupAndResolve("aborted");
    if (signal) {
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    waiter.timer = setTimeout(() => cleanupAndResolve("queue_timeout"), limits.queueTimeoutMs);
    waiter.timer.unref?.();
    state.queue.push(waiter);
  });
}

export const LOCAL_APPS_DIR = resolvePlatformAppsDir();

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function sanitizeProxyHeaders(headers, { response = false } = {}) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => {
    const lower = name.toLowerCase();
    if (
      lower === "x-ac-bridge-token"
      || lower === "x-ac-share-app"
      || lower === "x-ac-via-relay"
      || lower === "x-ac-same-lan"
    ) return false;
    return !HOP_BY_HOP_HEADERS.has(lower) && (!response || lower !== "set-cookie");
  }));
}

function normalizeDesktopAppEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawBundleId = typeof raw.bundleId === "string" ? raw.bundleId.trim() : "";
  const bundleId = (
    rawBundleId
    && rawBundleId.length <= 160
    && !rawBundleId.startsWith("-")
    && /^[A-Za-z0-9._-]+$/.test(rawBundleId)
  ) ? rawBundleId : "";

  const rawAppName = typeof raw.appName === "string" ? raw.appName.trim() : "";
  const appName = (
    rawAppName
    && rawAppName.length <= 200
    && !rawAppName.includes("\0")
    && !rawAppName.includes("/")
    && !rawAppName.includes("\\")
    && !rawAppName.startsWith("-")
  ) ? rawAppName : "";

  const rawAppPath = typeof raw.appPath === "string" ? raw.appPath.trim() : "";
  const appPath = (
    rawAppPath
    && rawAppPath.length <= 512
    && !rawAppPath.includes("\0")
  ) ? rawAppPath : "";

  if (!bundleId && !appName && !appPath) return null;
  return { bundleId, appName, appPath };
}

function parseDesktopApp(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const defaultEntry = normalizeDesktopAppEntry(raw);
  const darwin = normalizeDesktopAppEntry(raw.macos || raw.darwin);
  const win32 = normalizeDesktopAppEntry(raw.win32 || raw.windows);
  const linux = normalizeDesktopAppEntry(raw.linux);
  if (!defaultEntry && !darwin && !win32 && !linux) return null;
  return { default: defaultEntry, darwin, win32, linux };
}

export function resolveDesktopAppConfig(desktopApp, platform = process.platform) {
  if (!desktopApp || typeof desktopApp !== "object") return null;
  const norm = normalizePlatform(platform);
  return desktopApp[norm] || desktopApp.default || null;
}

export function serializeLocalAppForClient(app, { nativeAppAvailable = false } = {}) {
  const { desktopApp: _internalDesktopApp, ...publicFields } = app || {};
  return {
    ...publicFields,
    nativeAppAvailable: Boolean(nativeAppAvailable),
  };
}

function validApp(value) {
  if (!value || !/^[a-z0-9-]+$/.test(value.id || "") || !value.name || !value.origin) return null;
  const origin = new URL(value.origin);
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) return null;
  return {
    id: value.id,
    name: String(value.name),
    description: String(value.description || ""),
    capabilities: Array.isArray(value.capabilities) ? value.capabilities.map(String).slice(0, 6) : [],
    enabledInstanceIds: Array.isArray(value.enabledInstanceIds)
      ? [...new Set(value.enabledInstanceIds.map(String).map((item) => item.trim()).filter(Boolean))].slice(0, 32)
      : [],
    disabledInstanceIds: Array.isArray(value.disabledInstanceIds)
      ? [...new Set(value.disabledInstanceIds.map(String).map((item) => item.trim()).filter(Boolean))].slice(0, 32)
      : [],
    enabledAccountEmails: Array.isArray(value.enabledAccountEmails)
      ? [...new Set(value.enabledAccountEmails.map(String).map((item) => item.trim().toLowerCase()).filter(Boolean))].slice(0, 32)
      : [],
    disabledAccountEmails: Array.isArray(value.disabledAccountEmails)
      ? [...new Set(value.disabledAccountEmails.map(String).map((item) => item.trim().toLowerCase()).filter(Boolean))].slice(0, 32)
      : [],
    desktopApp: parseDesktopApp(value.desktopApp),
    origin: origin.origin,
    href: `/apps/${value.id}/`,
  };
}

function appEnabledForContext(app, { instanceId = "", accountEmail = "" } = {}) {
  const normalizedEmail = accountEmail.trim().toLowerCase();
  if (instanceId && app.disabledInstanceIds.includes(instanceId)) return false;
  if (app.enabledInstanceIds.length && !app.enabledInstanceIds.includes(instanceId)) return false;
  if (normalizedEmail && app.disabledAccountEmails.includes(normalizedEmail)) return false;
  return !app.enabledAccountEmails.length || app.enabledAccountEmails.includes(normalizedEmail);
}

export async function detectInstalledDesktopApp(desktopApp, {
  platform = process.platform,
  env = process.env,
  statImpl = stat,
  execFileImpl = execFileCrossPlatform,
} = {}) {
  const cfg = resolveDesktopAppConfig(desktopApp, platform);
  if (!cfg) {
    return { installed: false, appPath: "", bundleId: "", appName: "" };
  }
  const norm = normalizePlatform(platform);
  const candidates = [];
  const pushCandidate = (candidatePath) => {
    const clean = String(candidatePath || "").trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  if (cfg.appPath) {
    pushCandidate(expandHomePath(cfg.appPath, env, norm));
  }
  if (norm === "darwin" && cfg.appName) {
    const bundleName = cfg.appName.endsWith(".app") ? cfg.appName : `${cfg.appName}.app`;
    pushCandidate(`/Applications/${bundleName}`);
    const home = resolveUserHome(env, "darwin");
    if (home) {
      pushCandidate(join(home, "Applications", bundleName));
    }
  }

  const isValidCandidateStat = (info) => (
    norm === "darwin"
      ? Boolean(info?.isDirectory?.() || info?.isFile?.())
      : Boolean(info?.isFile?.())
  );

  for (const candidate of candidates) {
    const info = await statImpl(candidate).catch(() => null);
    if (isValidCandidateStat(info)) {
      return {
        installed: true,
        appPath: candidate,
        bundleId: cfg.bundleId,
        appName: cfg.appName,
      };
    }
  }

  if (norm === "darwin" && cfg.bundleId) {
    const useCache = execFileImpl === execFileCrossPlatform && statImpl === stat;
    if (useCache) {
      const cached = bundleIdProbeCache.get(cfg.bundleId);
      if (cached && (Date.now() - cached.checkedAt) < BUNDLE_PROBE_TTL_MS) {
        if (cached.installed && cached.appPath) {
          const cachedInfo = await statImpl(cached.appPath).catch(() => null);
          if (isValidCandidateStat(cachedInfo)) {
            return {
              installed: true,
              appPath: cached.appPath,
              bundleId: cfg.bundleId,
              appName: cfg.appName,
            };
          }
          bundleIdProbeCache.delete(cfg.bundleId);
        } else if (!cached.installed) {
          return {
            installed: false,
            appPath: "",
            bundleId: cfg.bundleId,
            appName: cfg.appName,
          };
        }
      }
    }

    try {
      const res = await execFileImpl(
        "mdfind",
        [`kMDItemCFBundleIdentifier == '${cfg.bundleId}'`],
        { timeout: 1500 },
      );
      const lines = String(res?.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && line.endsWith(".app"));
      const ordered = [
        ...lines.filter((line) => line.startsWith("/Applications/")),
        ...lines.filter((line) => !line.startsWith("/Applications/")),
      ];
      for (const matchedPath of ordered) {
        const info = await statImpl(matchedPath).catch(() => null);
        if (isValidCandidateStat(info)) {
          if (useCache) {
            bundleIdProbeCache.set(cfg.bundleId, {
              installed: true,
              appPath: matchedPath,
              checkedAt: Date.now(),
            });
          }
          return {
            installed: true,
            appPath: matchedPath,
            bundleId: cfg.bundleId,
            appName: cfg.appName,
          };
        }
      }
      if (useCache) {
        bundleIdProbeCache.set(cfg.bundleId, {
          installed: false,
          appPath: "",
          checkedAt: Date.now(),
        });
      }
    } catch {
      // Ignore Spotlight query errors and treat as unavailable.
    }
  }

  return {
    installed: false,
    appPath: "",
    bundleId: cfg.bundleId,
    appName: cfg.appName,
  };
}

export async function launchLocalDesktopApp(app, {
  platform = process.platform,
  env = process.env,
  statImpl = stat,
  execFileImpl = execFileCrossPlatform,
  spawnImpl = spawn,
} = {}) {
  const detected = await detectInstalledDesktopApp(app?.desktopApp, {
    platform,
    env,
    statImpl,
    execFileImpl,
  });
  if (!detected.installed) {
    return { launched: false, reason: "not_installed" };
  }
  const norm = normalizePlatform(platform);
  if (norm === "darwin") {
    if (detected.appPath) {
      await execFileImpl("open", ["-a", detected.appPath], { timeout: 5000 });
    } else if (detected.bundleId) {
      await execFileImpl("open", ["-b", detected.bundleId], { timeout: 5000 });
    } else if (detected.appName) {
      await execFileImpl("open", ["-a", detected.appName], { timeout: 5000 });
    } else {
      return { launched: false, reason: "not_installed" };
    }
    return { launched: true, mode: "native", appId: app.id };
  }
  if (!detected.appPath) {
    return { launched: false, reason: "not_installed" };
  }
  await new Promise((resolveLaunch, rejectLaunch) => {
    let settled = false;
    const child = spawnImpl(detected.appPath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      rejectLaunch(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref?.();
      resolveLaunch();
    });
  });
  return { launched: true, mode: "native", appId: app.id };
}

export async function listLocalApps(directory = LOCAL_APPS_DIR, context = {}) {
  const resolvedDir = resolve(directory);
  const names = await readdir(resolvedDir).catch(() => []);
  const jsonNames = names.filter((name) => name.endsWith(".json"));
  const seenPaths = new Set(jsonNames.map((name) => resolve(resolvedDir, name)));
  const cachePrefix = `${resolvedDir}${sep}`;
  for (const cachedPath of localAppFileCache.keys()) {
    if (cachedPath.startsWith(cachePrefix) && !seenPaths.has(cachedPath)) {
      localAppFileCache.delete(cachedPath);
    }
  }
  const apps = await Promise.all(jsonNames.map(async (name) => {
    const filePath = resolve(resolvedDir, name);
    try {
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) {
        localAppFileCache.delete(filePath);
        return null;
      }
      const cached = localAppFileCache.get(filePath);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.app;
      }
      const app = validApp(JSON.parse(await readFile(filePath, "utf8")));
      localAppFileCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, app });
      return app;
    } catch {
      return null;
    }
  }));
  return apps.filter(Boolean).filter((app) => appEnabledForContext(app, context)).sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

function sendProxyErrorJson(response, status, payload, extraHeaders = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

export async function proxyLocalApp(request, response, url, directory = LOCAL_APPS_DIR, context = {}) {
  const match = url.pathname.match(/^\/apps\/([a-z0-9-]+)(\/.*)?$/);
  if (!match) return false;
  const app = (await listLocalApps(directory, context)).find((item) => item.id === match[1]);
  if (!app) {
    sendProxyErrorJson(response, 404, { error: { message: "本机扩展未安装" } });
    return true;
  }
  if (!match[2]) {
    response.writeHead(302, { Location: `./${encodeURIComponent(match[1])}/${url.search}` });
    response.end();
    return true;
  }
  if (match[2].startsWith("//") || match[2].includes("\\") || /^\/%(?:2f|5c)/i.test(match[2])) {
    sendProxyErrorJson(response, 400, { error: { code: "invalid_path", message: "非法应用路径" } });
    return true;
  }

  let upstreamUrl;
  try {
    upstreamUrl = new URL(`${match[2]}${url.search}`, app.origin);
  } catch {
    sendProxyErrorJson(response, 400, { error: { code: "invalid_path", message: "非法应用路径" } });
    return true;
  }
  if (upstreamUrl.origin !== new URL(app.origin).origin) {
    sendProxyErrorJson(response, 400, { error: { code: "invalid_path", message: "非法应用路径" } });
    return true;
  }

  const limits = { ...DEFAULT_LOCAL_APP_PROXY_LIMITS, ...(context?.proxyLimits || {}) };
  const proxyState = getLocalAppProxyState(app.id);
  const nowMs = Date.now();
  if (nowMs < proxyState.openUntil) {
    const retryAfterSec = Math.max(1, Math.ceil((proxyState.openUntil - nowMs) / 1000));
    sendProxyErrorJson(
      response,
      503,
      { error: { code: "app_circuit_open", message: `${app.name} 暂时不可用，请稍后重试` } },
      { "Retry-After": String(retryAfterSec) },
    );
    return true;
  }

  const clientAcceptsGzip = acceptsGzip(request.headers["accept-encoding"]);
  const headers = {
    ...sanitizeProxyHeaders(request.headers),
    host: upstreamUrl.host,
    "x-ac-proxied-app": app.id,
    ...(context?.viaRelay ? { "x-ac-via-relay": "1" } : {}),
    ...(context?.sameLan ? { "x-ac-same-lan": "1" } : {}),
  };
  delete headers.cookie;
  delete headers["content-length"];
  headers["accept-encoding"] = "identity";

  const isSseHint = String(request.headers.accept || "").toLowerCase().includes("text/event-stream");
  const abortController = new AbortController();
  let clientAborted = false;
  let upstreamTimedOut = false;
  const onClientAbort = () => {
    if (!response.writableEnded && !response.writableFinished) {
      clientAborted = true;
      abortController.abort();
    }
  };
  request.once("aborted", onClientAbort);
  response.once("close", onClientAbort);

  const slot = await acquireLocalAppSlot(proxyState, {
    isSse: isSseHint,
    limits,
    signal: abortController.signal,
  });
  if (!slot.acquired) {
    request.off("aborted", onClientAbort);
    response.off("close", onClientAbort);
    if (slot.reason !== "aborted") {
      sendProxyErrorJson(
        response,
        429,
        {
          error: {
            code: slot.reason === "sse_limit" ? "app_sse_limited" : "app_rate_limited",
            message: slot.reason === "sse_limit"
              ? `${app.name} 实时连接数已达上限，请稍后重试`
              : `${app.name} 当前请求过多，请稍后重试`,
          },
        },
        { "Retry-After": "1" },
      );
    }
    return true;
  }

  let headersTimeoutTimer = null;
  let upstreamBodyStream = null;
  try {
    const methodUpper = String(request.method || "GET").toUpperCase();
    const chunks = [];
    let bodyBytes = 0;
    if (methodUpper !== "GET" && methodUpper !== "HEAD") {
      for await (const chunk of request) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bodyBytes += buf.length;
        if (bodyBytes > limits.maxRequestBodyBytes) {
          sendProxyErrorJson(response, 413, {
            error: { code: "payload_too_large", message: "请求体过大" },
          });
          return true;
        }
        chunks.push(buf);
      }
    }

    const headersTimeoutMs = isSseHint ? limits.sseHeadersTimeoutMs : limits.upstreamHeadersTimeoutMs;
    if (headersTimeoutMs > 0) {
      headersTimeoutTimer = setTimeout(() => {
        upstreamTimedOut = true;
        abortController.abort();
      }, headersTimeoutMs);
      headersTimeoutTimer.unref?.();
    }

    const upstreamResponse = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
      redirect: "manual",
      signal: abortController.signal,
    });
    clearTimeout(headersTimeoutTimer);
    headersTimeoutTimer = null;

    proxyState.consecutiveFailures = 0;
    proxyState.openUntil = 0;
    upstreamBodyStream = upstreamResponse.body || null;

    const responseHeaders = sanitizeProxyHeaders(Object.fromEntries(upstreamResponse.headers), { response: true });
    const hadUpstreamEncoding = Boolean(upstreamResponse.headers.get("content-encoding"));
    delete responseHeaders["content-encoding"];
    if (hadUpstreamEncoding) {
      delete responseHeaders["content-length"];
    }

    const contentType = String(responseHeaders["content-type"] || "");
    if (contentType.toLowerCase().startsWith("text/event-stream")) {
      if (!slot.promoteToSse()) {
        if (upstreamBodyStream && !upstreamBodyStream.locked) {
          await upstreamBodyStream.cancel().catch(() => {});
        }
        sendProxyErrorJson(
          response,
          429,
          { error: { code: "app_sse_limited", message: `${app.name} 实时连接数已达上限，请稍后重试` } },
          { "Retry-After": "1" },
        );
        return true;
      }
      responseHeaders["cache-control"] = responseHeaders["cache-control"] || "no-cache, no-store";
      responseHeaders["x-accel-buffering"] = "no";
      delete responseHeaders["content-length"];
      response.writeHead(upstreamResponse.status, responseHeaders);
      response.flushHeaders?.();
      if (upstreamBodyStream) {
        try {
          await pipeline(Readable.fromWeb(upstreamBodyStream), response, { signal: abortController.signal });
        } catch (error) {
          if (!abortController.signal.aborted) throw error;
        } finally {
          if (abortController.signal.aborted && !upstreamBodyStream.locked) {
            await upstreamBodyStream.cancel().catch(() => {});
          }
        }
      } else {
        response.end();
      }
      return true;
    }

    const status = upstreamResponse.status;
    const isHead = methodUpper === "HEAD";
    if (status === 204 || status === 304 || isHead) {
      if (upstreamBodyStream && !upstreamBodyStream.locked) {
        await upstreamBodyStream.cancel().catch(() => {});
      }
      if (status === 204 || status === 304) {
        delete responseHeaders["content-length"];
      }
      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      response.writeHead(status, responseHeaders);
      response.end();
      return true;
    }

    if (!upstreamBodyStream) {
      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      response.writeHead(status, responseHeaders);
      response.end();
      return true;
    }

    const rawLenHeader = responseHeaders["content-length"];
    const parsedContentLength = rawLenHeader !== undefined && String(rawLenHeader).trim() !== ""
      ? Number(rawLenHeader)
      : NaN;
    const hasKnownLength = Number.isFinite(parsedContentLength) && parsedContentLength >= 0;

    const shouldSkipCompression = (
      status === 206
      || !clientAcceptsGzip
      || !isCompressibleContentType(contentType)
      || (hasKnownLength && parsedContentLength < GZIP_MIN_BYTES)
      || (hasKnownLength && parsedContentLength > limits.maxCompressBytes)
    );

    if (shouldSkipCompression) {
      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      response.writeHead(status, responseHeaders);
      try {
        await pipeline(Readable.fromWeb(upstreamBodyStream), response, { signal: abortController.signal });
      } catch (error) {
        if (!abortController.signal.aborted) throw error;
      } finally {
        if (abortController.signal.aborted && !upstreamBodyStream.locked) {
          await upstreamBodyStream.cancel().catch(() => {});
        }
      }
      return true;
    }

    if (hasKnownLength) {
      delete responseHeaders["content-length"];
      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      responseHeaders["content-encoding"] = "gzip";
      response.writeHead(status, responseHeaders);
      try {
        await pipeline(
          Readable.fromWeb(upstreamBodyStream),
          createGzip({ level: 1 }),
          response,
          { signal: abortController.signal },
        );
      } catch (error) {
        if (!abortController.signal.aborted) throw error;
      } finally {
        if (abortController.signal.aborted && !upstreamBodyStream.locked) {
          await upstreamBodyStream.cancel().catch(() => {});
        }
      }
      return true;
    }

    // Unknown Content-Length (chunked): peek up to GZIP_MIN_BYTES before deciding gzip vs raw.
    const reader = upstreamBodyStream.getReader();
    const buffered = [];
    let bufferedBytes = 0;
    let reachedEof = false;
    try {
      while (bufferedBytes < GZIP_MIN_BYTES) {
        const { done, value } = await reader.read();
        if (done) {
          reachedEof = true;
          break;
        }
        if (abortController.signal.aborted || response.destroyed) {
          await reader.cancel().catch(() => {});
          return true;
        }
        if (value?.length) {
          buffered.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          bufferedBytes += value.length;
        }
      }

      if (abortController.signal.aborted || response.headersSent || response.destroyed) {
        await reader.cancel().catch(() => {});
        return true;
      }

      responseHeaders["vary"] = mergeVaryHeader(responseHeaders["vary"]);
      if (reachedEof && bufferedBytes < GZIP_MIN_BYTES) {
        const smallBody = buffered.length ? Buffer.concat(buffered) : Buffer.alloc(0);
        responseHeaders["content-length"] = String(smallBody.length);
        response.writeHead(status, responseHeaders);
        response.end(smallBody);
        return true;
      }

      delete responseHeaders["content-length"];
      responseHeaders["content-encoding"] = "gzip";
      response.writeHead(status, responseHeaders);

      async function* sourceChunks() {
        for (const chunk of buffered) {
          if (chunk.length) yield chunk;
        }
        if (reachedEof) return;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.length) {
            yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          }
        }
      }

      await pipeline(
        Readable.from(sourceChunks()),
        createGzip({ level: 1 }),
        response,
        { signal: abortController.signal },
      );
    } catch (error) {
      if (!abortController.signal.aborted) throw error;
    } finally {
      if (abortController.signal.aborted) {
        await reader.cancel().catch(() => {});
      } else {
        reader.releaseLock?.();
      }
    }
  } catch {
    if (clientAborted || response.headersSent || response.destroyed) return true;
    proxyState.consecutiveFailures += 1;
    if (proxyState.consecutiveFailures >= limits.circuitFailureThreshold) {
      proxyState.openUntil = Date.now() + limits.circuitCooldownMs;
    }
    if (upstreamTimedOut) {
      sendProxyErrorJson(response, 504, { error: { code: "gateway_timeout", message: `${app.name} 响应超时` } });
    } else {
      sendProxyErrorJson(response, 502, { error: { message: `${app.name} 暂未启动` } });
    }
  } finally {
    if (headersTimeoutTimer) clearTimeout(headersTimeoutTimer);
    slot.release();
    request.off("aborted", onClientAbort);
    response.off("close", onClientAbort);
  }
  return true;
}
