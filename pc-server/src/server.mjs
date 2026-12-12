import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync, renameSync, statSync, writeSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { basename, dirname, extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  getCompressedImagePreview,
  isBlockedPreviewFile,
  lookupFileMimeType,
  readPreviewableDirectoryMeta,
  readPreviewableFileMeta,
} from "./file-preview.mjs";
import {
  acceptsGzip,
  compressBufferAsync,
  GZIP_MIN_BYTES,
  isCompressibleContentType,
  matchesIfNoneMatch,
  sendJson,
} from "./http-response.mjs";
import { defaultDataDir, ensureInstanceIdentity } from "./instance-identity.mjs";
import { listLanUrls } from "./lan-network.mjs";
import {
  detectInstalledDesktopApp,
  launchLocalDesktopApp,
  listLocalApps,
  LOCAL_APPS_DIR,
  proxyLocalApp,
  serializeLocalAppForClient,
} from "./local-apps.mjs";
import {
  execFileCrossPlatform,
  expandHomePath,
  isSubpathOrEqual,
  normalizeWorkspacePath,
  pickNativeDirectory,
  resolveUserHome,
} from "./platform.mjs";
import { ProviderHub } from "./provider-hub.mjs";
import { listSlashCommands } from "./slash-commands.mjs";
import {
  isDirectLoopbackRequest,
  isHttpsForwardedRequest,
  isLoopbackSocketAddress,
  PROXY_SIGNAL_HEADERS,
  QuickTunnelManager,
  TailscaleFunnelManager,
  TunnelAuthGateway,
} from "./quick-tunnel.mjs";
import { RemoteBridge } from "./remote-bridge.mjs";
import { logRequestError } from "./request-logging.mjs";
import { redactLogText } from "./log-redaction.mjs";
import { acquireRuntimeLease } from "./runtime-lease.mjs";
import { AutomationScheduler } from "./automation-scheduler.mjs";
import {
  defaultVaultPath,
  MemoryVault,
  readMemoryConfig,
  resolveEffectiveVaultPath,
  resolveVaultPath,
  writeMemoryConfig,
} from "./memory-vault.mjs";
import { MissionOverviewService, slimOverviewForHttp } from "./mission-overview-service.mjs";
import { buildFollowUpContextFromThread, extractHeuristicFollowUpNote } from "./thread-followup.mjs";
import { IqBenchService } from "./iq-bench-service.mjs";
import { renderIqBenchShareHtml } from "./iq-bench-share-html.mjs";
import { SpritePhoneArchive } from "./sprite-phone-archive.mjs";
import { WeChatImportService } from "./wechat-import-service.mjs";

function sendIqShareHtmlResponse(response, run, method = "GET") {
  const isHead = String(method || "GET").toUpperCase() === "HEAD";
  if (!run || !run.share) {
    const notFoundHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>分享已失效</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;padding:24px}.card{max-width:420px;background:#161b22;border:1px solid #30363d;border-radius:16px;padding:24px;text-align:center}h1{margin:0 0 8px;font-size:18px}p{margin:0;font-size:13px;color:#8b949e;line-height:1.6}</style></head><body><div class="card"><h1>该 SVG 测智分享链接不存在或已被撤销</h1><p>请向分享者重新获取有效链接或离线 .html 文件。</p></div></body></html>`;
    const buf = Buffer.from(notFoundHtml, "utf8");
    response.writeHead(404, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(buf.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    response.end(isHead ? undefined : buf);
    return;
  }
  const html = renderIqBenchShareHtml(run, {
    hideProfileLabels: run.share.hideProfileLabels !== false,
    backdrop: run.share.backdrop || "dark",
  });
  const buf = Buffer.from(html, "utf8");
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    "Content-Security-Policy": "sandbox allow-scripts allow-downloads",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  });
  response.end(isHead ? undefined : buf);
}

function splitSpeechSegments(text = "") {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const rawParts = clean.match(/[^。！？；.!?\n]+[。！？；.!?\n]*/g) || [clean];
  const segments = [];
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (segments.length > 0 && Array.from(segments[segments.length - 1]).length < 8) {
      segments[segments.length - 1] = `${segments[segments.length - 1]} ${trimmed}`.trim();
    } else if (segments.length > 1 && Array.from(trimmed).length < 8) {
      segments[segments.length - 1] = `${segments[segments.length - 1]} ${trimmed}`.trim();
    } else {
      segments.push(trimmed);
    }
  }
  return segments.length ? segments : [clean];
}

function extractOverviewLocale(request, url, body = null) {
  return String(
    body?.locale
    || url?.searchParams?.get("locale")
    || url?.searchParams?.get("lang")
    || request?.headers?.["accept-language"]
    || "",
  ).trim();
}
import {
  BUILTIN_SKILLS,
  getAllSkillsSyncStatus,
  getSkillSyncStatus,
  inspectComputerUseRuntime,
  installAllSkills,
  installComputerUseRuntime,
  installSkill,
  uninstallAllSkills,
  uninstallSkill,
} from "./skill-sync.mjs";
import { buildTaskTree, TaskStore } from "./task-store.mjs";
import {
  buildTerminalPresetConfig,
  detectInstalledCliPresets,
  TerminalService,
} from "./terminal-service.mjs";
import { UpdateService } from "./update-service.mjs";
import { UsageAnalyticsStore } from "./usage-analytics.mjs";
import { createUsagePing } from "./usage-ping.mjs";
import { VoiceCallService } from "./voice-call-service.mjs";
import { HumanVerifyManager } from "./human-verify.mjs";
import { MobileNotificationService } from "./notification-service.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, "..", "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

async function readJsonBody(request, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("请求体过大"), { status: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("请求 JSON 格式无效"), { status: 400 });
  }
}

async function serveStaticFile(response, urlPath, publicDir = PUBLIC_DIR, request = null) {
  let clean = decodeURIComponent(urlPath.split("?")[0] || "/");
  if (clean === "/") clean = "/index.html";
  if (clean === "/m" || clean === "/m/") clean = "/mobile.html";
  const resolved = resolve(publicDir, `.${clean}`);
  if (!isSubpathOrEqual(publicDir, resolved)) {
    sendJson(response, 403, { error: { message: "禁止访问路径" } });
    return;
  }
  const info = await stat(resolved).catch(() => null);
  if (!info?.isFile()) {
    sendJson(response, 404, { error: { message: "静态资源不存在" } });
    return;
  }
  const ext = extname(resolved).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  const hasVersionParam = /[?&]v=[^&]+/.test(String(request?.url || urlPath || ""));
  const isCodeAsset = ext === ".js" || ext === ".mjs" || ext === ".css";
  const isFontAsset = ext === ".woff2" || ext === ".woff" || ext === ".ttf" || ext === ".otf";
  const noStore = ext === ".html" || (isCodeAsset && !hasVersionParam);
  const cacheControl = noStore
    ? "no-store"
    : ((isFontAsset || (hasVersionParam && isCodeAsset)) ? "private, max-age=31536000, immutable" : "private, no-cache");
  const etag = `W/"${info.size}-${Math.trunc(info.mtimeMs)}"`;
  if (matchesIfNoneMatch(request?.headers?.["if-none-match"], etag)) {
    response.writeHead(304, {
      "Cache-Control": cacheControl,
      ETag: etag,
      Vary: "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
    });
    response.end();
    return;
  }
  const content = await readFile(resolved);
  const useGzip = content.length >= GZIP_MIN_BYTES
    && isCompressibleContentType(mime)
    && acceptsGzip(request?.headers?.["accept-encoding"]);
  const isHead = String(request?.method || "GET").toUpperCase() === "HEAD";
  const compressed = (!isHead && useGzip)
    ? await compressBufferAsync(content, { level: 1 })
    : { body: content, compressed: false };
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  const body = compressed.body;
  response.writeHead(200, {
    "Content-Type": mime,
    "Cache-Control": cacheControl,
    ETag: etag,
    Vary: "Accept-Encoding",
    "Content-Length": String(body.length),
    ...(compressed.compressed ? { "Content-Encoding": "gzip" } : {}),
    "X-Content-Type-Options": "nosniff",
  });
  response.end(isHead ? undefined : body);
}

function truncateCompactText(raw, maxLen) {
  const s = typeof raw === "string" ? raw : "";
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n…（移动端已精简，原文共 ${s.length} 字符）`;
}

function preserveCompactMedia(item) {
  return Array.isArray(item?.media) && item.media.length ? { media: item.media.slice(0, 8) } : {};
}

function compactThreadItemForMobile(item, isRecent) {
  if (!item || typeof item !== "object") return item;
  const type = String(item.type || "");
  if (type === "userMessage" || type === "agentMessage") return item;
  const mediaField = preserveCompactMedia(item);
  const reasonCap = isRecent ? 700 : 180;
  const cmdCap = isRecent ? 600 : 160;
  const outCap = isRecent ? 800 : 200;
  const argCap = isRecent ? 320 : 120;
  const resCap = isRecent ? 650 : 180;
  const diffCap = isRecent ? 800 : 220;
  if (type === "imageGeneration" || type === "ImageGeneration") {
    const out = {
      type: "imageGeneration",
      id: item.id,
      status: item.status || "completed",
      ...(item.savedPath ? { savedPath: item.savedPath } : {}),
      ...mediaField,
    };
    if (typeof item.revisedPrompt === "string" && item.revisedPrompt) {
      out.revisedPrompt = truncateCompactText(item.revisedPrompt, isRecent ? 240 : 100);
    }
    return out;
  }
  if (type === "imageView" || type === "ImageView") {
    return {
      type: "imageView",
      id: item.id,
      status: item.status || "completed",
      ...(item.path ? { path: item.path } : {}),
      ...mediaField,
    };
  }
  if (type === "reasoning") {
    const out = { type: "reasoning", id: item.id, ...mediaField };
    const summaryText = Array.isArray(item.summary)
      ? item.summary.map((s) => String(s || "").trim()).filter(Boolean).join("\n")
      : (typeof item.summary === "string" ? item.summary.trim() : "");
    const contentText = Array.isArray(item.content)
      ? item.content.map((c) => (typeof c === "string" ? c : String(c?.text || ""))).map((s) => s.trim()).filter(Boolean).join("\n")
      : (typeof item.content === "string" ? item.content.trim() : "");
    const plainText = typeof item.text === "string" ? item.text.trim() : "";
    if (summaryText) {
      out.summary = Array.isArray(item.summary) ? [truncateCompactText(summaryText, reasonCap)] : truncateCompactText(summaryText, reasonCap);
    } else if (contentText) {
      out.content = truncateCompactText(contentText, reasonCap);
    } else if (plainText) {
      out.text = truncateCompactText(plainText, reasonCap);
    }
    return out;
  }
  if (type === "commandExecution") {
    return {
      type: "commandExecution",
      id: item.id,
      status: item.status,
      command: truncateCompactText(String(item.command || ""), cmdCap),
      aggregatedOutput: truncateCompactText(String(item.aggregatedOutput || item.output || ""), outCap),
      ...mediaField,
    };
  }
  if (type === "fileChange" || type === "patch") {
    const out = { type, id: item.id, status: item.status, path: item.path, filePath: item.filePath, ...mediaField };
    if (typeof item.diff === "string") out.diff = truncateCompactText(item.diff, diffCap);
    if (typeof item.patch === "string") out.patch = truncateCompactText(item.patch, diffCap);
    if (typeof item.text === "string") out.text = truncateCompactText(item.text, diffCap);
    if (Array.isArray(item.changes)) {
      out.changes = item.changes.slice(0, isRecent ? 12 : 4).map((c) => {
        if (!c || typeof c !== "object") return c;
        return {
          path: c.path || c.filePath || "",
          diff: truncateCompactText(String(c.diff || c.patch || ""), isRecent ? 500 : 140),
        };
      });
    }
    return out;
  }
  if (type === "mcpToolCall" || type === "toolCall" || type === "toolUse") {
    const rawToolName = String(item.tool || item.name || item.toolName || "工具");
    const isPlanTool = /^(?:update_steps|todowrite|todo_write|update_plan)$/i.test(rawToolName.trim());
    const effArgCap = isPlanTool ? (isRecent ? 6000 : 2000) : argCap;
    const out = {
      type,
      id: item.id,
      tool: rawToolName,
      status: item.status,
      ...mediaField,
    };
    if (item.error) {
      const errStr = typeof item.error === "string" ? item.error : JSON.stringify(item.error);
      out.error = truncateCompactText(errStr, resCap);
    }
    if (item.arguments !== undefined && item.arguments !== null) {
      const argStr = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments);
      out.arguments = truncateCompactText(argStr, effArgCap);
    }
    if (item.result !== undefined && item.result !== null) {
      const resStr = typeof item.result === "string" ? item.result : JSON.stringify(item.result);
      out.result = truncateCompactText(resStr, resCap);
    }
    return out;
  }
  return item;
}

function compactTurnItemsForMobile(items, isRecent) {
  if (!Array.isArray(items) || !items.length) return items;
  if (isRecent) return items.map((it) => compactThreadItemForMobile(it, true));
  // 早期历史轮次：保留全部用户/助手正文，中间超长连续工具/思考流最多保留最近 4 条并给出折叠计数，避免手机渲染上千 DOM 节点
  const out = [];
  let traceRun = [];
  const flushRun = () => {
    if (!traceRun.length) return;
    if (traceRun.length > 5) {
      const skippedItems = traceRun.slice(0, -4);
      const skipped = skippedItems.length;
      const skippedMedia = [];
      const seen = new Set();
      for (const sk of skippedItems) {
        if (!Array.isArray(sk?.media)) continue;
        for (const m of sk.media) {
          const key = String(m?.path || "").replace(/\\/g, "/").toLowerCase();
          if (!key || seen.has(key) || skippedMedia.length >= 12) continue;
          seen.add(key);
          skippedMedia.push(m);
        }
      }
      out.push({
        type: "reasoning",
        summary: `已自动折叠 ${skipped} 条早期思考/工具调用记录（完整日志可在电脑端查看）`,
        ...(skippedMedia.length ? { media: skippedMedia } : {}),
      });
      traceRun = traceRun.slice(-4);
    }
    for (const tr of traceRun) out.push(compactThreadItemForMobile(tr, false));
    traceRun = [];
  };
  for (const it of items) {
    const t = String(it?.type || "");
    if (t === "userMessage" || t === "agentMessage") {
      flushRun();
      out.push(it);
    } else {
      traceRun.push(it);
    }
  }
  flushRun();
  return out;
}

function compactThreadResultForMobile(result) {
  if (!result || typeof result !== "object") return result;
  const thread = result.thread && typeof result.thread === "object" ? result.thread : null;
  if (!thread || !Array.isArray(thread.turns)) return result;
  const total = thread.turns.length;
  return {
    ...result,
    compact: true,
    thread: {
      ...thread,
      turns: thread.turns.map((turn, idx) => {
        if (!turn || !Array.isArray(turn.items)) return turn;
        const isRecent = idx >= total - 5;
        return {
          ...turn,
          items: compactTurnItemsForMobile(turn.items, isRecent),
        };
      }),
    },
  };
}

export async function createAgentControlServer({
  port = Number(process.env.PORT ?? 43310),
  host = process.env.HOST || "127.0.0.1",
  env = process.env,
  dataDir = defaultDataDir(env),
  appsDir = dataDir ? resolve(dataDir, "apps") : LOCAL_APPS_DIR,
  publicDir = PUBLIC_DIR,
  disableRelay = env.AGENT_CONTROL_DISABLE_RELAY === "1",
  disableTunnel = env.AGENT_CONTROL_DISABLE_TUNNEL === "1",
  tunnelToken = env.CLOUDFLARED_TUNNEL_TOKEN,
  disableUpdateCheck = env.AGENT_CONTROL_DISABLE_AUTO_UPDATE === "1",
  disableTelemetry = disableUpdateCheck,
  requireAuth = env.AGENT_CONTROL_REQUIRE_AUTH === "1",
  providers = null,
  hub: customHub = null,
  remoteBridgeOptions = null,
  updateServiceOptions = null,
  humanVerifyOptions = null,
  iqBenchOptions = null,
  revealFileImpl = null,
  pickDirectoryImpl = null,
  detectLocalAppImpl = null,
  openLocalAppImpl = null,
  followUpSummarizeImpl = null,
  writeErrorLog,
} = {}) {
  const identity = await ensureInstanceIdentity({ dataDir });
  const bootId = randomUUID();
  const lineId = createHmac("sha256", identity.instanceId).update("looma-line-v1").digest("hex").slice(0, 32);
  const sseClients = new Set();
  const broadcastSse = (eventName, payload) => {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      res.write(chunk);
    }
  };
  let hubRef = null;
  const projectTaskToVault = async (task, logs, { parentTitle = "", childTitles = [] } = {}) => {
    if (!dataDir) return;
    const enabled = hubRef ? hubRef.getSettings?.().sharedMemoryEnabled !== false : true;
    if (!enabled) return;
    const vaultRoot = await resolveEffectiveVaultPath({ env, dataDir, enabled });
    if (!vaultRoot) return;
    const vault = new MemoryVault(vaultRoot);
    const scope = await vault.resolveTopic({ topic: task.topicId, cwd: task.cwd }).catch(() => "");
    await vault.projectTask(task, logs, { scope: scope || task.topicId || "", parentTitle, childTitles });
  };
  let overviewService = null;
  const taskStore = customHub?.taskStore || (dataDir ? new TaskStore({
    dataDir,
    onChange: (evt) => {
      overviewService?.invalidateCache?.();
      broadcastSse("task_updated", evt);
    },
    projectToVault: projectTaskToVault,
  }) : null);
  const terminalService = new TerminalService({ env });
  const hub = customHub || new ProviderHub({ env, dataDir, providers, taskStore, terminalService });
  if (customHub && typeof customHub.setTerminalService === "function") {
    customHub.setTerminalService(terminalService);
  }
  hubRef = hub;
  await hub.init();

  const notificationService = new MobileNotificationService({
    dataDir,
    hub,
    onNotice: (notice) => broadcastSse("mobile_notice", { notice }),
  });
  await notificationService.load();

  const wechatImportService = new WeChatImportService({
    dataDir,
    onProgress: (progress) => broadcastSse("wechat_capture_progress", progress),
    onNewItem: (item) => {
      broadcastSse("wechat_inbox_item", {
        item,
        config: wechatImportService.getPublicConfig(),
      });
      const preview = String(item.recordTitle || item.text || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 68);
      const fileHint = item.files?.length ? `（附 ${item.files.length} 个截图/文件）` : "";
      notificationService.emitExternalNotice({
        kind: "task_completed",
        severity: "urgent",
        title: "收到微信新需求 · 文件传输助手",
        body: `${preview || "已自动抓取最新转发内容"}${fileHint}`,
        dedupeKey: `wx_inbox:${item.signature || item.id}`,
        createdAtMs: item.createdAtMs || Date.now(),
      });
    },
  });
  await wechatImportService.load();

  const usageAnalytics = new UsageAnalyticsStore({
    dataDir,
    isEnabled: () => hub.getSettings().localUsageTracking !== false,
  });

  const voiceService = new VoiceCallService({
    hub,
    env,
    dataDir,
  });

  const iqBenchService = new IqBenchService({
    hub,
    dataDir,
    env,
    onEvent: (payload) => broadcastSse("iq_bench_event", payload),
    ...(iqBenchOptions && typeof iqBenchOptions === "object" ? iqBenchOptions : {}),
  });

  overviewService = new MissionOverviewService({
    hub,
    env,
    dataDir,
    broadcast: (eventName, payload) => broadcastSse(eventName, payload),
    assistantOptions: { taskStore },
  });
  overviewService.voiceService = voiceService;
  // Main tasks resolve their project with the shared placement rule so the
  // same work lands under the same factory → project chain every time.
  if (taskStore && typeof taskStore.setTopicResolver === "function" && typeof overviewService.resolveTaskTopic === "function") {
    taskStore.setTopicResolver((input) => overviewService.resolveTaskTopic(input));
  }

  const OVERVIEW_INVALIDATING_EVENTS = new Set([
    "thread_list_changed",
    "thread_archived",
    "threads_archived",
    "thread_renamed",
    "thread_prefs_updated",
    "project_meta_updated",
    "profiles_updated",
    "goal_state",
    "queued_turn_event",
    "server_request",
    "server_request_resolved",
  ]);
  const unsubscribeHub = hub.subscribe((eventName, payload) => {
    if (
      OVERVIEW_INVALIDATING_EVENTS.has(eventName)
      || (eventName === "provider_event" && (
        payload?.type === "turn_started"
        || payload?.type === "turn_completed"
        || payload?.method === "turn/started"
        || payload?.method === "turn/completed"
      ))
    ) {
      overviewService.invalidateCache();
    }
    broadcastSse(eventName, payload);
    void overviewService.assistant?.handleHubEvent?.(eventName, payload);
    notificationService.handleHubEvent(eventName, payload);
  });

  const bridgeInternalToken = randomBytes(32).toString("hex");
  const bridgeInternalTokenBuf = Buffer.from(bridgeInternalToken);
  const hasValidBridgeToken = (request) => {
    if (!isLoopbackSocketAddress(request.socket?.remoteAddress)) return false;
    const raw = request.headers?.["x-ac-bridge-token"];
    if (!raw || Array.isArray(raw)) return false;
    const candidateBuf = Buffer.from(String(raw));
    return candidateBuf.length === bridgeInternalTokenBuf.length
      && timingSafeEqual(candidateBuf, bridgeInternalTokenBuf);
  };

  const bridge = new RemoteBridge({
    ...(remoteBridgeOptions || {}),
    dataDir,
    instanceId: identity.instanceId,
    label: identity.label,
    disabled: disableRelay,
    internalAuthToken: bridgeInternalToken,
    onStateChange: (snapshot) => broadcastSse("remote_status", { ...snapshot, pairUrl: "" }),
  });
  await bridge.load();

  const tunnelAuth = new TunnelAuthGateway({
    dataDir,
    instanceId: identity.instanceId,
  });
  await tunnelAuth.load();

  const tailscaleFunnel = new TailscaleFunnelManager({
    env,
    authGateway: tunnelAuth,
    disabled: disableTunnel,
  });
  const quickTunnel = new QuickTunnelManager({
    env,
    authGateway: tunnelAuth,
    disabled: disableTunnel,
    tunnelToken,
    discoverTailscale: async () => {
      const status = await tailscaleFunnel.status();
      return status.active ? status.publicUrl : "";
    },
    onDiagnostic: (message) => process.stderr.write(redactLogText(message) + "\n"),
    onStateChange: (snapshot) => broadcastSse("tunnel_status", snapshot),
  });

  let closeServerResources = null;
  const effectiveEnv = Number(port) > 0 ? { ...env, PORT: String(port) } : env;
  const updateService = new UpdateService({
    dataDir,
    env: effectiveEnv,
    ...(updateServiceOptions || {}),
    canAutoUpdateIdle: async () => {
      if (typeof updateServiceOptions?.canAutoUpdateIdle === "function") {
        return updateServiceOptions.canAutoUpdateIdle();
      }
      const tel = await hub.getTelemetry().catch(() => null);
      if (Number(tel?.totals?.runningCount || 0) > 0) return false;
      return (hub.allQueuedTurns()?.length || 0) === 0;
    },
    onUnattendedRestart: async () => {
      await closeServerResources?.();
    },
    onStatusChange: (snap) => broadcastSse("update_status", snap),
  });
  await updateService.load();

  const automationScheduler = new AutomationScheduler({
    hub,
    dataDir,
    onEvent: (eventName, payload) => broadcastSse(eventName, payload),
  });
  await automationScheduler.load();
  // The park assistant surfaces failed scheduled runs and can retry them.
  overviewService.assistant.automations = { list: () => automationScheduler.listTasks(), run: (taskKey) => automationScheduler.runNow(taskKey) };

  const humanVerify = new HumanVerifyManager({
    dataDir,
    env,
    onEvent: (eventName, payload) => {
      broadcastSse(eventName, payload);
      notificationService.handleHubEvent(eventName, payload);
    },
    ...(humanVerifyOptions || {}),
  });

  const spritePhoneArchive = new SpritePhoneArchive({ dataDir });
  spritePhoneArchive.startCleanupTimer();

  const heartbeat = setInterval(() => {
    if (sseClients.size) broadcastSse("ping", { bootId });
  }, 15_000);
  heartbeat.unref?.();

  let actualPort = port;
  let leaseHandle = null;
  let lastKnownRemoteFallbackUrl = "";
  const pendingLanAppTickets = new Map();
  const lastKnownAppFallbackUrls = new Map();
  const LAN_APP_TICKET_TTL_MS = 90_000;
  const MAX_LAN_APP_TICKETS = 128;
  const LAN_APP_COOKIE_TTL_SEC = 30 * 24 * 3600;
  const lanAppEpochsPath = dataDir ? resolve(dataDir, "lan-app-epochs.json") : "";
  let lanAppEpochs = null;
  let lanAppEpochsLoadPromise = null;

  const loadLanAppEpochs = async () => {
    if (lanAppEpochs) return lanAppEpochs;
    if (!lanAppEpochsLoadPromise) {
      lanAppEpochsLoadPromise = (async () => {
        const next = new Map();
        if (lanAppEpochsPath) {
          try {
            const parsed = JSON.parse(await readFile(lanAppEpochsPath, "utf8"));
            if (parsed?.epochs && typeof parsed.epochs === "object") {
              for (const [k, v] of Object.entries(parsed.epochs)) {
                if (/^[a-z0-9-]+$/.test(k) && typeof v === "string" && v.trim()) {
                  next.set(k, v.trim());
                }
              }
            }
          } catch {}
        }
        lanAppEpochs = next;
        return lanAppEpochs;
      })();
    }
    return lanAppEpochsLoadPromise;
  };

  const persistLanAppEpochs = async () => {
    if (!lanAppEpochsPath || !lanAppEpochs) return;
    await mkdir(dirname(lanAppEpochsPath), { recursive: true, mode: 0o700 });
    const tmp = `${lanAppEpochsPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    await writeFile(
      tmp,
      `${JSON.stringify({ version: 1, epochs: Object.fromEntries(lanAppEpochs.entries()) }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(tmp, lanAppEpochsPath);
  };

  const ensureLanAppEpoch = async (appId) => {
    const map = await loadLanAppEpochs();
    let epoch = map.get(appId);
    if (!epoch) {
      epoch = randomBytes(16).toString("hex");
      map.set(appId, epoch);
      await persistLanAppEpochs().catch(() => {});
    }
    return epoch;
  };

  const rotateLanAppEpoch = async (appId = "") => {
    const map = await loadLanAppEpochs();
    const cleanId = String(appId || "").trim();
    if (cleanId) {
      map.set(cleanId, randomBytes(16).toString("hex"));
    } else {
      for (const key of [...map.keys()]) {
        map.set(key, randomBytes(16).toString("hex"));
      }
    }
    await persistLanAppEpochs().catch(() => {});
  };

  const normalizeSocketIp = (rawAddr) => {
    let ip = String(rawAddr || "").trim().toLowerCase();
    const zoneIdx = ip.indexOf("%");
    if (zoneIdx > 0) ip = ip.slice(0, zoneIdx);
    if (ip.startsWith("::ffff:")) ip = ip.slice(7);
    return ip;
  };

  const isPrivateOrLoopbackIp = (rawAddr) => {
    const ip = normalizeSocketIp(rawAddr);
    if (!ip) return false;
    if (ip === "::1" || ip === "localhost") return true;
    const parts = ip.split(".");
    if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p) && Number(p) <= 255)) {
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      if (a === 127 || a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 169 && b === 254) return true;
      return false;
    }
    if (ip.includes(":")) {
      const firstHex = parseInt(ip.split(":")[0] || "0", 16);
      if (Number.isFinite(firstHex)) {
        if ((firstHex & 0xfe00) === 0xfc00) return true;
        if ((firstHex & 0xffc0) === 0xfe80) return true;
      }
    }
    return false;
  };

  const isCrossSiteBrowserRequest = (request, { isViaRelay = false } = {}) => {
    const headers = request?.headers || {};
    const secFetchSite = String(headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") return true;
    const rawOrigin = String(headers.origin || "").trim();
    if (!rawOrigin) return false;
    let originUrl;
    try {
      originUrl = new URL(rawOrigin);
    } catch {
      return true;
    }
    const allowedOrigins = new Set();
    if (!isViaRelay) {
      const hostHeader = String(headers.host || "").trim().toLowerCase();
      if (hostHeader && originUrl.host.toLowerCase() === hostHeader) {
        return false;
      }
    } else {
      const forwardedHost = String(headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
      if (forwardedHost && originUrl.host.toLowerCase() === forwardedHost) {
        return false;
      }
      for (const candidate of [
        bridge.statusSnapshot?.()?.relayUrl,
        tunnelAuth.fixedPublicUrl,
        quickTunnel.statusSnapshot?.()?.publicUrl,
      ]) {
        if (!candidate) continue;
        try { allowedOrigins.add(new URL(candidate).origin); } catch {}
      }
      if (allowedOrigins.size === 0) {
        return false;
      }
    }
    return !allowedOrigins.has(originUrl.origin);
  };

  const isDirectLanSocketRequest = (request) => {
    const headers = request?.headers || {};
    for (const h of PROXY_SIGNAL_HEADERS) {
      const val = headers[h];
      if (Array.isArray(val) ? val.join("").trim() : String(val ?? "").trim()) return false;
    }
    if (String(headers["x-ac-via-relay"] ?? "").trim()) return false;
    if (String(headers["x-ac-bridge-token"] ?? "").trim()) return false;
    return isPrivateOrLoopbackIp(request?.socket?.remoteAddress);
  };

  const parseRequestCookies = (headerValue) => {
    const out = {};
    for (const part of String(headerValue || "").split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      const rawVal = part.slice(idx + 1).trim();
      if (!name) continue;
      try {
        out[name] = decodeURIComponent(rawVal);
      } catch {
        out[name] = rawVal;
      }
    }
    return out;
  };

  const lanAppCookieName = (appId) => `ac_lan_app_${appId}`;

  const sanitizeAppRedirectSearch = (rawSearch) => {
    const text = String(rawSearch || "").trim();
    if (!text || text.length > 512) return "";
    if (!text.startsWith("?")) return "";
    if (/[\r\n\\\0]/.test(text)) return "";
    return text;
  };

  const signLanAppCookieValue = async (appId, expSec) => {
    const secret = String(tunnelAuth.browserToken || "").trim();
    if (!secret || !appId || !Number.isFinite(expSec)) return "";
    const epoch = await ensureLanAppEpoch(appId);
    const sig = createHmac("sha256", secret)
      .update(`lan-app:${appId}:${epoch}:${expSec}`)
      .digest("base64url");
    return `${expSec}.${sig}`;
  };

  const verifyLanAppCookieRequest = async (request, appId) => {
    if (!appId || !/^[a-z0-9-]+$/.test(appId)) return false;
    if (!isDirectLanSocketRequest(request)) return false;
    const cookies = parseRequestCookies(request?.headers?.cookie);
    const raw = String(cookies[lanAppCookieName(appId)] || "").trim();
    const dotIdx = raw.indexOf(".");
    if (dotIdx <= 0) return false;
    const expStr = raw.slice(0, dotIdx);
    if (!/^\d+$/.test(expStr)) return false;
    const expSec = Number(expStr);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expSec) || expSec < nowSec || expSec > nowSec + LAN_APP_COOKIE_TTL_SEC + 300) return false;
    const expected = await signLanAppCookieValue(appId, expSec);
    if (!expected) return false;
    const left = Buffer.from(raw);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  };

  const normalizeFallbackUrl = (rawUrl) => {
    const text = String(rawUrl || "").trim();
    if (!text) return "";
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return "";
    }
  };

  const normalizeTrustedAppFallbackUrl = (rawUrl, targetAppId) => {
    const normalized = normalizeFallbackUrl(rawUrl);
    if (!normalized) return "";
    try {
      const parsed = new URL(normalized);
      const allowedOrigins = new Set();
      for (const candidate of [
        bridge.statusSnapshot().relayUrl,
        tunnelAuth.fixedPublicUrl,
        quickTunnel.statusSnapshot().publicUrl,
      ]) {
        if (!candidate) continue;
        try { allowedOrigins.add(new URL(candidate).origin); } catch {}
      }
      if (!allowedOrigins.has(parsed.origin)) return "";
      const marker = `/apps/${encodeURIComponent(targetAppId)}/`;
      if (!parsed.pathname.endsWith(marker) && !parsed.pathname.includes(marker)) return "";
      return normalized;
    } catch {
      return "";
    }
  };

  const resolveRemoteFallbackUrl = () => {
    if (lastKnownRemoteFallbackUrl) return lastKnownRemoteFallbackUrl;
    const remoteSnap = bridge.statusSnapshot();
    if (remoteSnap.connected && remoteSnap.relayUrl) {
      return `${String(remoteSnap.relayUrl).replace(/\/+$/, "")}/i/${encodeURIComponent(identity.instanceId)}/`;
    }
    const tunnelSnap = quickTunnel.statusSnapshot();
    if (tunnelSnap.publicUrl) {
      return `${String(tunnelSnap.publicUrl).replace(/\/+$/, "")}/`;
    }
    if (tunnelAuth.fixedPublicUrl) {
      return `${String(tunnelAuth.fixedPublicUrl).replace(/\/+$/, "")}/`;
    }
    return "";
  };

  const resolveAppFallbackUrl = (appId, baseFallback = "") => {
    const saved = lastKnownAppFallbackUrls.get(appId);
    if (saved) return saved;
    if (!baseFallback) return "";
    try {
      return new URL(`apps/${encodeURIComponent(appId)}/`, baseFallback).toString();
    } catch {
      return "";
    }
  };

  const getLanStatusSnapshot = ({ sameLan = false } = {}) => ({
    ...listLanUrls({ port: actualPort, host }),
    fallbackUrl: resolveRemoteFallbackUrl(),
    sameLan: Boolean(sameLan),
  });

  const server = http.createServer(async (request, response) => {
    const requestId = randomUUID().slice(0, 8);
    const context = {
      requestId,
      method: request.method || "GET",
      path: request.url || "/",
      startedAt: Date.now(),
      threadId: "",
    };

    try {
      const origin = `http://${request.headers.host || `${host}:${actualPort}`}`;
      const url = new URL(request.url || "/", origin);
      const pathname = url.pathname;

      const directLoopback = isDirectLoopbackRequest(request);
      const trustedBridge = hasValidBridgeToken(request);
      const viaRelay = Boolean(trustedBridge);
      const sameLan = Boolean(trustedBridge && String(request.headers["x-ac-same-lan"] || "").trim() === "1");
      const tunnelAuthed = tunnelAuth.isAuthenticatedRequest(request);
      const appRouteMatch = pathname.match(/^\/apps\/([a-z0-9-]+)(?:\/|$)/);
      const lanAppAuthedId = (!directLoopback && !trustedBridge && !tunnelAuthed && appRouteMatch)
        ? ((await verifyLanAppCookieRequest(request, appRouteMatch[1])) ? appRouteMatch[1] : "")
        : "";
      const isAuthorized = trustedBridge || (!requireAuth && directLoopback) || tunnelAuthed || Boolean(lanAppAuthedId);
      const canManageRemote = !requireAuth && !trustedBridge && directLoopback;

      const connectAppMatch = pathname.match(/^\/connect-app\/([a-z0-9-]+)\/([^/]+)\/?$/);
      if (connectAppMatch && request.method === "GET") {
        if (!isDirectLanSocketRequest(request)) {
          response.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(tunnelAuth.unauthorizedHtml("局域网直连票据仅支持同一局域网直连兑换。"));
          return;
        }
        const targetAppId = connectAppMatch[1];
        let decodedTicket = "";
        try {
          decodedTicket = decodeURIComponent(connectAppMatch[2]);
        } catch {
          decodedTicket = "";
        }
        const ticketEntry = decodedTicket ? pendingLanAppTickets.get(decodedTicket) : null;
        if (decodedTicket) pendingLanAppTickets.delete(decodedTicket);
        if (!ticketEntry || ticketEntry.appId !== targetAppId || Date.now() > ticketEntry.expiresAt) {
          response.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(tunnelAuth.unauthorizedHtml("局域网直连票据无效或已过期，请在原页面重新切换。"));
          return;
        }
        if (!tunnelAuth.browserToken) await tunnelAuth.load();
        const secureSuffix = isHttpsForwardedRequest(request) ? "; Secure" : "";
        let setCookieHeader = "";
        if (ticketEntry.scope === "owner") {
          const sessionToken = await tunnelAuth.redeemConnectToken(tunnelAuth.browserToken);
          if (!sessionToken) {
            response.writeHead(403, {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            });
            response.end(tunnelAuth.unauthorizedHtml("局域网配对令牌无效，请重试。"));
            return;
          }
          setCookieHeader = `${tunnelAuth.cookieName()}=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=${LAN_APP_COOKIE_TTL_SEC}; HttpOnly; SameSite=Lax${secureSuffix}`;
        } else {
          const expSec = Math.floor(Date.now() / 1000) + LAN_APP_COOKIE_TTL_SEC;
          const cookieVal = await signLanAppCookieValue(targetAppId, expSec);
          if (!cookieVal) {
            response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
            response.end("LAN cookie signing unavailable");
            return;
          }
          setCookieHeader = `${lanAppCookieName(targetAppId)}=${encodeURIComponent(cookieVal)}; Path=/apps/${encodeURIComponent(targetAppId)}/; Max-Age=${LAN_APP_COOKIE_TTL_SEC}; HttpOnly; SameSite=Lax${secureSuffix}`;
        }
        const redirectLocation = `/apps/${encodeURIComponent(targetAppId)}/${ticketEntry.search || ""}`;
        response.writeHead(302, {
          Location: redirectLocation,
          "Cache-Control": "no-store",
          "Set-Cookie": setCookieHeader,
          "X-Content-Type-Options": "nosniff",
        });
        response.end();
        return;
      }

      const connectMatch = pathname.match(/^\/connect\/([^/]+)\/?$/);
      if (connectMatch && (request.method === "GET" || request.method === "HEAD")) {
        let decodedToken = "";
        try {
          decodedToken = decodeURIComponent(connectMatch[1]);
        } catch {
          decodedToken = "";
        }
        const sessionToken = await tunnelAuth.redeemConnectToken(decodedToken);
        if (!sessionToken) {
          response.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(request.method === "HEAD" ? undefined : tunnelAuth.unauthorizedHtml("配对链接无效或已重置，请在本机控制台重新扫码。"));
          return;
        }
        const secureSuffix = isHttpsForwardedRequest(request) ? "; Secure" : "";
        const nextThread = String(url.searchParams.get("thread") || "").trim();
        const viewParam = String(url.searchParams.get("view") || "").trim().toLowerCase();
        const ua = String(request.headers["user-agent"] || "");
        const preferMobile = viewParam === "mobile"
          || (viewParam !== "desktop" && /AgentRemote|HarmonyOS|OpenHarmony|Mobile|Android|iPhone|iPad/i.test(ua));
        const basePath = preferMobile ? "/m" : "/";
        const redirectLocation = nextThread ? `${basePath}?thread=${encodeURIComponent(nextThread)}` : basePath;
        response.writeHead(302, {
          Location: redirectLocation,
          "Cache-Control": "no-store",
          "Set-Cookie": `${tunnelAuth.cookieName()}=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=${30 * 24 * 3600}; HttpOnly; SameSite=Lax${secureSuffix}`,
          "X-Content-Type-Options": "nosniff",
        });
        response.end();
        return;
      }

      if (pathname === "/health" && request.method === "GET") {
        const lite = url.searchParams.get("lite") === "1";
        if (lite || !isAuthorized) {
          response.setHeader("Cache-Control", "no-store");
          sendJson(response, 200, {
            ok: true,
            service: "agent-control",
            ...(lite ? { bootId, lineId } : {}),
            ...(!isAuthorized ? { authRequired: true } : {
              instanceId: identity.instanceId,
              label: identity.label,
              url: `http://${host}:${actualPort}`,
            }),
          }, { requestId });
          return;
        }
        const providerSummary = await hub.listProvidersAndProfiles();
        const remoteSnap = bridge.statusSnapshot();
        sendJson(response, 200, {
          ok: true,
          service: "agent-control",
          instanceId: identity.instanceId,
          label: identity.label,
          url: `http://${host}:${actualPort}`,
          ...providerSummary,
          remote: canManageRemote ? remoteSnap : { ...remoteSnap, pairUrl: "" },
          tunnel: quickTunnel.statusSnapshot({ includeSecrets: canManageRemote }),
          lan: getLanStatusSnapshot({ sameLan }),
          update: updateService.statusSnapshot(),
        }, { requestId });
        return;
      }

      const iqPublicShareMatch = pathname.match(/^\/iq-share\/([a-zA-Z0-9_-]+)\/?$/);
      if (iqPublicShareMatch && (request.method === "GET" || request.method === "HEAD")) {
        const shareToken = iqPublicShareMatch[1];
        const sharedRun = await iqBenchService.getRunByShareToken(shareToken);
        sendIqShareHtmlResponse(response, sharedRun, request.method);
        return;
      }

      if (!isAuthorized) {
        const isHtmlRequest = (request.method === "GET" || request.method === "HEAD")
          && !pathname.startsWith("/api/")
          && (pathname === "/" || pathname === "/index.html" || String(request.headers.accept || "").includes("text/html"));
        if (isHtmlRequest) {
          response.writeHead(401, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(request.method === "HEAD" ? undefined : tunnelAuth.unauthorizedHtml());
          return;
        }
        sendJson(response, 401, {
          error: {
            code: "unauthorized",
            message: "未授权访问：请在本机控制台打开「手机远程」扫码配对连接",
          },
        }, { requestId });
        return;
      }

      const scopedShareApp = trustedBridge
        ? String(request.headers["x-ac-share-app"] || "").trim()
        : lanAppAuthedId;
      if (scopedShareApp) {
        const validScopedApp = /^[a-z0-9-]+$/.test(scopedShareApp);
        const allowedExact = `/apps/${scopedShareApp}`;
        const allowedPrefix = `/apps/${scopedShareApp}/`;
        if (!validScopedApp || (pathname !== allowedExact && !pathname.startsWith(allowedPrefix))) {
          sendJson(response, 403, {
            error: { code: "forbidden", message: "当前分享链接仅允许访问指定扩展" },
          }, { requestId });
          return;
        }
      }

      if (
        (pathname === "/apps/iq-bench-share" || pathname === "/apps/iq-bench-share/")
        && (request.method === "GET" || request.method === "HEAD")
      ) {
        const shareToken = String(url.searchParams.get("t") || "").trim();
        const sharedRun = shareToken ? await iqBenchService.getRunByShareToken(shareToken) : null;
        sendIqShareHtmlResponse(response, sharedRun, request.method);
        return;
      }

      const acAppLanMatch = pathname.match(/^\/apps\/([a-z0-9-]+)\/_ac\/(lan-status|lan-switch)$/);
      if (acAppLanMatch) {
        const targetAppId = acAppLanMatch[1];
        const action = acAppLanMatch[2];
        const app = (await listLocalApps(appsDir, { instanceId: identity.instanceId }))
          .find((item) => item.id === targetAppId);
        if (!app) {
          sendJson(response, 404, { error: { code: "not_found", message: "本机扩展未安装" } }, { requestId });
          return;
        }
        if (action === "lan-status" && request.method === "GET") {
          const lan = getLanStatusSnapshot({ sameLan });
          sendJson(response, 200, {
            ok: true,
            appId: targetAppId,
            viaRelay,
            isLan: !viaRelay && !directLoopback,
            sameLan,
            lanEnabled: Boolean(lan.enabled && lan.primaryUrl),
            lanPrimaryUrl: lan.primaryUrl || "",
            fallbackUrl: resolveAppFallbackUrl(targetAppId, lan.fallbackUrl),
          }, { requestId });
          return;
        }
        if (action === "lan-switch" && request.method === "POST") {
          if (!sameLan && !directLoopback && !(viaRelay === false && isDirectLanSocketRequest(request))) {
            sendJson(response, 403, {
              error: {
                code: "lan_switch_not_same_lan",
                message: "仅允许在同一局域网内切换直连",
              },
            }, { requestId });
            return;
          }
          const body = await readJsonBody(request);
          const normalizedFallback = normalizeTrustedAppFallbackUrl(body?.fallbackUrl, targetAppId);
          if (normalizedFallback && !scopedShareApp) {
            if (lastKnownAppFallbackUrls.size >= 64 && !lastKnownAppFallbackUrls.has(targetAppId)) {
              const oldestKey = lastKnownAppFallbackUrls.keys().next().value;
              if (oldestKey) lastKnownAppFallbackUrls.delete(oldestKey);
            }
            lastKnownAppFallbackUrls.set(targetAppId, normalizedFallback);
          }
          const lan = getLanStatusSnapshot({ sameLan });
          if (!lan.enabled || !lan.primaryUrl) {
            sendJson(response, 409, {
              error: {
                code: "lan_unavailable",
                message: !lan.enabled
                  ? "当前服务仅监听本机回环地址，请以 HOST=0.0.0.0 或重启后台服务后再试"
                  : "未检测到可用的局域网 IPv4 地址",
              },
            }, { requestId });
            return;
          }
          if (!tunnelAuth.browserToken) await tunnelAuth.load();
          const now = Date.now();
          for (const [k, v] of pendingLanAppTickets.entries()) {
            if (!v || v.expiresAt <= now) pendingLanAppTickets.delete(k);
          }
          while (pendingLanAppTickets.size >= MAX_LAN_APP_TICKETS) {
            const oldestKey = pendingLanAppTickets.keys().next().value;
            if (!oldestKey) break;
            pendingLanAppTickets.delete(oldestKey);
          }
          const scope = scopedShareApp ? "app" : "owner";
          const ticket = randomBytes(24).toString("base64url");
          pendingLanAppTickets.set(ticket, {
            appId: targetAppId,
            scope,
            search: sanitizeAppRedirectSearch(body?.search),
            expiresAt: now + LAN_APP_TICKET_TTL_MS,
          });
          const appFallback = resolveAppFallbackUrl(targetAppId, lan.fallbackUrl);
          const connectUrl = `${lan.primaryUrl}/connect-app/${encodeURIComponent(targetAppId)}/${encodeURIComponent(ticket)}`;
          sendJson(response, 200, {
            ok: true,
            appId: targetAppId,
            scope,
            lan: { ...lan, fallbackUrl: appFallback },
            connectUrl,
          }, { requestId });
          return;
        }
      }

      if (pathname.startsWith("/apps/")) {
        const handled = await proxyLocalApp(request, response, url, appsDir, {
          instanceId: identity.instanceId,
          viaRelay,
          sameLan,
        });
        if (handled) return;
      }

      if (pathname === "/api/providers" && request.method === "GET") {
        const rescan = url.searchParams.get("rescan") === "1" || url.searchParams.get("rescan") === "true";
        const providerSummary = rescan
          ? await hub.rescanAutoProviders()
          : await hub.listProvidersAndProfiles();
        sendJson(response, 200, {
          ...providerSummary,
          instanceId: identity.instanceId,
          label: identity.label,
        }, { requestId });
        return;
      }

      if (pathname === "/api/providers/rescan" && request.method === "POST") {
        await readJsonBody(request).catch(() => ({}));
        const rescanResult = await hub.rescanAutoProviders();
        sendJson(response, 200, {
          ok: true,
          ...rescanResult,
          instanceId: identity.instanceId,
          label: identity.label,
        }, { requestId });
        return;
      }

      if (pathname === "/api/cli/status" && request.method === "GET") {
        const cliStatus = await hub.getCliStatus();
        sendJson(response, 200, { cliStatus }, { requestId });
        return;
      }

      if (pathname === "/api/cli/check" && request.method === "POST") {
        await readJsonBody(request).catch(() => ({}));
        const cliStatus = await hub.checkCliUpdates({ force: true });
        sendJson(response, 200, { cliStatus }, { requestId });
        return;
      }

      if (pathname === "/api/cli/upgrade" && request.method === "POST") {
        const body = await readJsonBody(request);
        const provider = String(body.provider || "").trim();
        if (!provider) {
          sendJson(response, 400, { error: { code: "BAD_REQUEST", message: "provider 不能为空" } }, { requestId });
          return;
        }
        const result = await hub.upgradeCli(provider, { force: body.force !== false });
        const cliStatus = await hub.getCliStatus();
        sendJson(response, 200, { ...result, cliStatus }, { requestId });
        return;
      }

      if (pathname === "/api/cli/install" && request.method === "POST") {
        const body = await readJsonBody(request);
        const provider = String(body.provider || "").trim();
        if (!provider) {
          sendJson(response, 400, { error: { code: "BAD_REQUEST", message: "provider 不能为空" } }, { requestId });
          return;
        }
        const result = body.upgrade
          ? await hub.upgradeCli(provider, { force: body.force !== false })
          : await hub.repairCli(provider, { force: body.force !== false });
        const cliStatus = await hub.getCliStatus();
        sendJson(response, 200, { ...result, cliStatus }, { requestId });
        return;
      }

      if (pathname === "/api/quotas" && request.method === "GET") {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const quotaSummary = await hub.listQuotas({ refresh });
        notificationService.handleQuotaSnapshot(quotaSummary?.quotas);
        sendJson(response, 200, {
          ...quotaSummary,
          instanceId: identity.instanceId,
          label: identity.label,
        }, { requestId });
        return;
      }

      if (pathname === "/api/quotas/refresh" && request.method === "POST") {
        await readJsonBody(request).catch(() => ({}));
        const quotaSummary = await hub.listQuotas({ refresh: true });
        notificationService.handleQuotaSnapshot(quotaSummary?.quotas);
        sendJson(response, 200, {
          ...quotaSummary,
          instanceId: identity.instanceId,
          label: identity.label,
        }, { requestId });
        return;
      }

      if (pathname === "/api/executions" && request.method === "GET") {
        const rawTrendDays = url.searchParams.get("trendDays");
        sendJson(response, 200, hub.getExecutionStats({
          days: Number(url.searchParams.get("days") ?? 7),
          provider: url.searchParams.get("provider") || "all",
          ...(rawTrendDays !== null && rawTrendDays !== "" ? { trendDays: Number(rawTrendDays) } : {}),
        }), { requestId });
        return;
      }

      if (pathname === "/api/usage/events" && request.method === "POST") {
        const body = await readJsonBody(request, 64 * 1024);
        if (hub.getSettings().localUsageTracking === false) {
          sendJson(response, 200, { ok: true, accepted: 0, disabled: true }, { requestId });
          return;
        }
        const result = await usageAnalytics.recordBatch(body?.events || []);
        sendJson(response, 200, { ok: true, ...result }, { requestId });
        return;
      }

      if (pathname === "/api/usage/summary" && request.method === "GET") {
        const rawDays = Number(url.searchParams.get("days") ?? 14);
        const days = Math.max(1, Math.min(365, Number.isFinite(rawDays) ? Math.round(rawDays) : 14));
        const summary = await usageAnalytics.getSummary({ days });
        sendJson(response, 200, { ok: true, ...summary }, { requestId });
        return;
      }

      if (pathname === "/api/usage/events" && request.method === "GET") {
        const rawDays = Number(url.searchParams.get("days") ?? 7);
        const rawLimit = Number(url.searchParams.get("limit") ?? 200);
        const days = Math.max(1, Math.min(365, Number.isFinite(rawDays) ? Math.round(rawDays) : 7));
        const limit = Math.max(1, Math.min(1000, Number.isFinite(rawLimit) ? Math.round(rawLimit) : 200));
        const area = url.searchParams.get("area") || "";
        const type = url.searchParams.get("type") || "";
        const list = await usageAnalytics.listEvents({ days, limit, area, type });
        sendJson(response, 200, {
          ok: true,
          enabled: hub.getSettings().localUsageTracking !== false,
          ...list,
        }, { requestId });
        return;
      }

      if ((pathname === "/api/usage/events" && request.method === "DELETE") || (pathname === "/api/usage/clear" && request.method === "POST")) {
        await usageAnalytics.clear();
        sendJson(response, 200, { ok: true }, { requestId });
        return;
      }

      if (pathname === "/api/telemetry" && request.method === "GET") {
        const telemetry = await hub.getTelemetry();
        sendJson(response, 200, {
          ...telemetry,
          instanceId: identity.instanceId,
          label: identity.label,
        }, { requestId });
        return;
      }

      if (pathname === "/api/models" && request.method === "GET") {
        const provider = url.searchParams.get("provider") || "";
        const profileId = url.searchParams.get("profileId") || "";
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const models = await hub.listModels({ provider, profileId, refresh });
        sendJson(response, 200, models, { requestId });
        return;
      }

      if (pathname === "/api/slash-commands" && request.method === "GET") {
        const provider = url.searchParams.get("provider") || "";
        const cwd = url.searchParams.get("cwd") || "";
        const query = url.searchParams.get("q") || "";
        const items = await listSlashCommands({ provider, cwd, query });
        sendJson(response, 200, { ok: true, provider, items }, { requestId });
        return;
      }

      if (pathname === "/api/threads" && request.method === "GET") {
        const provider = url.searchParams.get("provider") || "";
        const profileId = url.searchParams.get("profileId") || "";
        const archived = url.searchParams.get("archived") || "0";
        const limit = Number(url.searchParams.get("limit") || 300);
        const result = await hub.listThreads({ provider, profileId, archived, limit });
        const slimThreads = Array.isArray(result?.threads)
          ? result.threads.map(({
            rolloutPath: _rp,
            path: _p,
            gitInfo: _git,
            firstUserText: _fut,
            lastUserText: _lut,
            upstreamTitle: _ut,
            autoTitle: _at,
            autoTitleSourceSig: _ats,
            autoTitleIsDrift: _atd,
            ...rest
          }) => rest)
          : [];
        sendJson(response, 200, { ...result, threads: slimThreads }, { requestId });
        return;
      }

      if (pathname === "/api/threads/search" && request.method === "GET") {
        const query = url.searchParams.get("q") || "";
        const provider = url.searchParams.get("provider") || "";
        const profileId = url.searchParams.get("profileId") || "";
        const archived = url.searchParams.get("archived") || "0";
        const cwd = url.searchParams.get("cwd") || "";
        const limit = Math.max(1, Math.min(150, Number(url.searchParams.get("limit") || 60)));
        const result = await hub.searchThreads({ query, provider, profileId, archived, cwd, limit });
        const slimThreads = Array.isArray(result?.threads)
          ? result.threads.map(({
            rolloutPath: _rp,
            path: _p,
            sourcePath: _sp,
            gitInfo: _git,
            firstUserText: _fut,
            lastUserText: _lut,
            upstreamTitle: _ut,
            autoTitle: _at,
            autoTitleSourceSig: _ats,
            autoTitleIsDrift: _atd,
            ...rest
          }) => rest)
          : [];
        sendJson(response, 200, {
          ok: true,
          query: result.query,
          terms: result.terms,
          threads: slimThreads,
          indexStatus: result.indexStatus,
        }, { requestId });
        return;
      }

      if (pathname === "/api/projects/meta" && request.method === "GET") {
        sendJson(response, 200, { projectsMeta: hub.listProjectsMeta() }, { requestId });
        return;
      }

      if (pathname === "/api/project/meta" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.updateProjectMeta(body.cwd, {
          ...(Object.hasOwn(body, "pinned") ? { pinned: body.pinned } : {}),
          ...(Object.hasOwn(body, "alias") ? { alias: body.alias } : {}),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/overview" && request.method === "GET") {
        const trigger = url.searchParams.get("trigger") || "view";
        const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
        const locale = extractOverviewLocale(request, url);
        const result = await overviewService.getOverview({ trigger, force, locale });
        sendJson(response, 200, slimOverviewForHttp(result), { requestId });
        return;
      }

      if (pathname === "/api/assistant/ask" && request.method === "POST") {
        const body = await readJsonBody(request);
        const streaming = String(request.headers.accept || "").includes("application/x-ndjson");
        const abortController = new AbortController();
        const onDisconnect = () => {
          if (!response.writableEnded) abortController.abort();
        };
        request.once("aborted", onDisconnect);
        response.once("close", onDisconnect);
        const writeLine = (value) => {
          if (response.writableEnded || response.destroyed || abortController.signal.aborted) return;
          if (!response.headersSent) {
            response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
          }
          response.write(`${JSON.stringify(value)}\n`);
        };
        let heartbeatTimer = null;
        if (streaming) {
          heartbeatTimer = setInterval(() => {
            if (response.headersSent && !response.writableEnded && !abortController.signal.aborted) {
              writeLine({ type: "ping", ts: Date.now() });
            }
          }, 8_000);
          heartbeatTimer.unref?.();
        }
        try {
          const result = await overviewService.assistant.ask(body, {
            onTrace: streaming ? (item) => writeLine({ type: "trace", ...item }) : undefined,
            signal: abortController.signal,
          });
          if (abortController.signal.aborted || response.writableEnded || response.destroyed) return;
          if (streaming) {
            const { trace: _trace, ...answer } = result;
            writeLine({ type: "answer", ...answer });
            response.end();
          } else sendJson(response, 200, result, { requestId });
        } catch (error) {
          if (abortController.signal.aborted || error?.aborted || error?.name === "AbortError") {
            if (response.headersSent && !response.writableEnded) response.end();
            return;
          }
          if (!response.headersSent) throw error;
          writeLine({ type: "error", message: error.message || "检索失败" });
          response.end();
        } finally {
          clearInterval(heartbeatTimer);
          request.removeListener("aborted", onDisconnect);
          response.removeListener("close", onDisconnect);
        }
        return;
      }

      if (pathname === "/api/assistant/tour" && request.method === "GET") {
        sendJson(response, 200, await overviewService.assistant.tour({ since: url.searchParams.get("since") || "" }), { requestId });
        return;
      }
      if (pathname === "/api/assistant/profile" && ["GET", "DELETE"].includes(request.method)) {
        const result = request.method === "DELETE" ? await overviewService.assistant.clearProfile() : await overviewService.assistant.profile();
        sendJson(response, 200, result, { requestId });
        return;
      }
      if (pathname === "/api/assistant/profile/aliases" && request.method === "POST") {
        sendJson(response, 200, await overviewService.assistant.addAlias(await readJsonBody(request)), { requestId });
        return;
      }
      if (pathname === "/api/assistant/tickets" && ["GET", "POST"].includes(request.method)) {
        const result = request.method === "POST" ? await overviewService.assistant.createTicket(await readJsonBody(request))
          : await overviewService.assistant.listTickets({ status: url.searchParams.get("status") || "open" });
        sendJson(response, 200, result, { requestId });
        return;
      }
      const assistantTicket = pathname.match(/^\/api\/assistant\/tickets\/([^/]+)$/);
      if (assistantTicket && request.method === "POST") {
        sendJson(response, 200, await overviewService.assistant.updateTicket(decodeURIComponent(assistantTicket[1]), await readJsonBody(request)), { requestId });
        return;
      }

      if (pathname === "/api/tasks" && request.method === "GET") {
        const status = url.searchParams.get("status") || "open";
        const topicId = url.searchParams.get("topicId") || "";
        const cwd = url.searchParams.get("cwd") || "";
        const threadId = url.searchParams.get("threadId") || "";
        const { tasks, suggestions = [], domains = [] } = await overviewService.assistant.listTickets({ status });
        let filtered = tasks;
        if (topicId) filtered = filtered.filter((t) => (t.placement?.projectId ?? t.topicId) === topicId);
        if (cwd) {
          const norm = normalizeWorkspacePath(cwd);
          filtered = filtered.filter((t) => normalizeWorkspacePath(t.cwd || "") === norm);
        }
        if (threadId) filtered = filtered.filter((t) => (t.threadIds || []).includes(threadId));
        sendJson(response, 200, { tasks: filtered, tree: buildTaskTree(filtered), suggestions, domains }, { requestId });
        return;
      }

      if (pathname === "/api/tasks" && request.method === "POST") {
        if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
        const body = await readJsonBody(request);
        const initialThreads = Array.isArray(body.threadIds) ? [...body.threadIds] : [];
        if (body.sourceThreadId && !initialThreads.includes(body.sourceThreadId)) {
          initialThreads.unshift(String(body.sourceThreadId).trim());
        }
        const rawTopicId = String(body.topicId || "").trim();
        const canonicalTopicId = rawTopicId && typeof overviewService.resolveExplicitTopicId === "function"
          ? await overviewService.resolveExplicitTopicId(rawTopicId)
          : "";
        const task = await taskStore.create({
          title: body.title,
          goal: body.goal || "",
          criteria: body.criteria ?? [],
          parentId: body.parentId || "",
          topicId: canonicalTopicId || rawTopicId,
          topicLocked: Boolean(canonicalTopicId),
          cwd: body.cwd ? normalizeWorkspacePath(expandHomePath(String(body.cwd), env)) : "",
          threadIds: initialThreads,
          actor: "user",
        });
        for (const tid of task.threadIds) {
          await hub.setThreadTask?.(tid, task.id).catch(() => {});
        }
        sendJson(response, 200, { ok: true, task }, { requestId });
        return;
      }

      if (pathname === "/api/tasks/suggestions/apply" && request.method === "POST") {
        const body = await readJsonBody(request);
        const action = String(body.action || "").trim();
        const bindTasksToTopic = async (taskIds, targetTopicId) => {
          let updatedCount = 0;
          for (const rawId of Array.isArray(taskIds) ? taskIds : []) {
            const tid = String(rawId || "").trim();
            if (!tid) continue;
            const existing = await taskStore.get(tid);
            if (!existing || existing.parentId) continue;
            await taskStore.update(tid, { topicId: targetTopicId, topicLocked: true, actor: "user" });
            updatedCount += 1;
          }
          return updatedCount;
        };
        const parseKeywords = (raw) => (
          Array.isArray(raw)
            ? raw.map((k) => String(k || "").trim()).filter(Boolean)
            : String(raw || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean)
        );
        if (action === "promote") {
          if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
          const name = String(body.name || "").trim();
          if (!name) throw Object.assign(new Error("项目名称不能为空"), { status: 400 });
          const primaryCwd = body.primaryCwd ? normalizeWorkspacePath(expandHomePath(String(body.primaryCwd), env)) : "";
          const keywords = parseKeywords(body.keywords);
          const res = await overviewService.upsertTopic({
            name,
            domainId: String(body.domainId || "indie-lab").trim(),
            primaryCwd,
            keywords,
          });
          const updatedCount = await bindTasksToTopic(body.taskIds, res.topic.id);
          overviewService.invalidateCache();
          const overview = slimOverviewForHttp(await overviewService.getOverview({ trigger: "view", force: false }));
          sendJson(response, 200, { ok: true, action: "promote", topic: res.topic, updatedCount, overview }, { requestId });
          return;
        }
        if (action === "merge") {
          if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
          const targetTopicId = String(body.targetTopicId || "").trim();
          if (!targetTopicId) throw Object.assign(new Error("缺少目标项目"), { status: 400 });
          const primaryCwd = body.primaryCwd ? normalizeWorkspacePath(expandHomePath(String(body.primaryCwd), env)) : "";
          const keywords = parseKeywords(body.keywords);
          const res = await overviewService.enrichTopic(targetTopicId, {
            keywords,
            cwdPrefixes: primaryCwd ? [primaryCwd] : [],
          });
          const updatedCount = await bindTasksToTopic(body.taskIds, res.topic.id);
          overviewService.invalidateCache();
          const overview = slimOverviewForHttp(await overviewService.getOverview({ trigger: "view", force: false }));
          sendJson(response, 200, { ok: true, action: "merge", topic: res.topic, updatedCount, overview }, { requestId });
          return;
        }
        if (action === "dismiss") {
          const key = String(body.key || "").trim();
          if (!key) throw Object.assign(new Error("缺少要忽略的方向标识"), { status: 400 });
          await overviewService.dismissTaskCluster(key);
          sendJson(response, 200, { ok: true, action: "dismiss", key }, { requestId });
          return;
        }
        throw Object.assign(new Error("不支持的建议操作"), { status: 400 });
      }

      const taskPlanMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/plan$/);
      if (taskPlanMatch && request.method === "POST") {
        if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
        const id = decodeURIComponent(taskPlanMatch[1]);
        const body = await readJsonBody(request);
        const task = await taskStore.pinPlan(id, {
          threadId: body.threadId,
          turnId: body.turnId || "",
          turnIndex: Number.isInteger(Number(body.turnIndex)) ? Number(body.turnIndex) : -1,
          excerpt: body.excerpt || "",
          actor: "user",
        });
        await hub.setThreadTask?.(body.threadId, task.id).catch(() => {});
        sendJson(response, 200, { ok: true, task }, { requestId });
        return;
      }

      const taskLogMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/log$/);
      if (taskLogMatch && request.method === "POST") {
        if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
        const id = decodeURIComponent(taskLogMatch[1]);
        const body = await readJsonBody(request);
        const entry = await taskStore.appendLog(id, {
          kind: body.kind || "agent_log",
          actor: body.actor || "user",
          threadId: body.threadId || "",
          text: body.text || "",
        });
        sendJson(response, 200, { ok: true, entry }, { requestId });
        return;
      }

      const taskItemMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskItemMatch && request.method === "GET") {
        if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
        const id = decodeURIComponent(taskItemMatch[1]);
        const task = await taskStore.get(id);
        if (!task) throw Object.assign(new Error("任务不存在"), { status: 404 });
        const [ancestors, children, logs, listed] = await Promise.all([
          taskStore.getAncestors(id),
          taskStore.getChildren(id),
          taskStore.readLogs(id, { limit: Number(url.searchParams.get("limit")) || 50 }),
          hub.listThreads({ archived: "all", limit: 200 }).catch(() => ({ threads: [] })),
        ]);
        const threadById = new Map((listed.threads || []).map((t) => [t.id, t]));
        const threads = task.threadIds.map((tid) => threadById.get(tid) || { id: tid, title: tid, missing: true });
        sendJson(response, 200, { task, ancestors, children, logs, threads }, { requestId });
        return;
      }

      if (taskItemMatch && request.method === "POST") {
        const id = decodeURIComponent(taskItemMatch[1]);
        const result = await overviewService.assistant.updateTicket(id, await readJsonBody(request));
        sendJson(response, 200, { ok: true, task: result.ticket }, { requestId });
        return;
      }

      if (pathname === "/api/thread/pin-plan" && request.method === "POST") {
        if (!taskStore) throw Object.assign(new Error("任务存储未就绪"), { status: 500 });
        const body = await readJsonBody(request);
        const threadId = String(body.threadId || "").trim();
        if (!threadId) throw Object.assign(new Error("缺少会话 ID"), { status: 400 });
        context.threadId = threadId;
        let task = null;
        if (body.taskId) {
          task = await taskStore.get(body.taskId);
        }
        if (!task) {
          const metaTaskId = hub.listThreadsMeta?.()?.[threadId]?.taskId;
          task = (metaTaskId ? await taskStore.get(metaTaskId) : null) || await taskStore.findByThreadId(threadId);
        }
        if (!task) {
          const readRes = await hub.readThread(threadId, { limit: 1, detail: "auto" }).catch(() => null);
          const th = readRes?.thread || {};
          const fallbackTitle = String(body.taskTitle || th.title || th.name || body.excerpt || "规划任务").replace(/\s+/g, " ").trim().slice(0, 48);
          task = await taskStore.create({
            title: fallbackTitle,
            cwd: th.cwd || "",
            threadIds: [threadId],
            actor: "user",
          });
        }
        task = await taskStore.pinPlan(task.id, {
          threadId,
          turnId: body.turnId || "",
          turnIndex: Number.isInteger(Number(body.turnIndex)) ? Number(body.turnIndex) : -1,
          excerpt: body.excerpt || "",
          actor: "user",
        });
        await hub.setThreadTask?.(threadId, task.id).catch(() => {});
        sendJson(response, 200, { ok: true, task }, { requestId });
        return;
      }

      if (pathname === "/api/memory/config" && request.method === "GET") {
        const enabled = hub.getSettings().sharedMemoryEnabled !== false;
        const memCfg = await readMemoryConfig(dataDir).catch(() => ({}));
        const explicit = await resolveVaultPath({ env, dataDir });
        const effective = await resolveEffectiveVaultPath({ env, dataDir, enabled });
        sendJson(response, 200, {
          enabled,
          vaultPath: explicit === defaultVaultPath(dataDir) ? "" : explicit,
          envVaultPath: env?.AC_MEMORY_VAULT || "",
          effectiveVaultPath: effective,
          defaultVaultPath: defaultVaultPath(dataDir),
          isDefaultVault: !explicit && !env?.AC_MEMORY_VAULT,
          weeklyCompactEnabled: Boolean(memCfg.weeklyCompactEnabled),
          lastWeeklyCompactAt: memCfg.lastWeeklyCompactAt || "",
        }, { requestId });
        return;
      }

      if (pathname === "/api/memory/config" && request.method === "POST") {
        const body = await readJsonBody(request);
        if (Object.hasOwn(body || {}, "enabled")) {
          await hub.setSettings({ sharedMemoryEnabled: Boolean(body.enabled) });
        }
        const cfgPatch = {};
        if (Object.hasOwn(body || {}, "vaultPath")) {
          const rawVault = String(body.vaultPath || "").trim();
          cfgPatch.vaultPath = rawVault ? expandHomePath(rawVault, env) : "";
        }
        if (Object.hasOwn(body || {}, "weeklyCompactEnabled")) {
          cfgPatch.weeklyCompactEnabled = Boolean(body.weeklyCompactEnabled);
        }
        if (Object.keys(cfgPatch).length) {
          await writeMemoryConfig(dataDir, cfgPatch);
        }
        const enabled = hub.getSettings().sharedMemoryEnabled !== false;
        const memCfg = await readMemoryConfig(dataDir).catch(() => ({}));
        const explicit = await resolveVaultPath({ env, dataDir });
        const effective = await resolveEffectiveVaultPath({ env, dataDir, enabled });
        sendJson(response, 200, {
          ok: true,
          enabled,
          vaultPath: explicit,
          effectiveVaultPath: effective,
          defaultVaultPath: defaultVaultPath(dataDir),
          isDefaultVault: !explicit && !env?.AC_MEMORY_VAULT,
          weeklyCompactEnabled: Boolean(memCfg.weeklyCompactEnabled),
          lastWeeklyCompactAt: memCfg.lastWeeklyCompactAt || "",
        }, { requestId });
        return;
      }

      if (pathname === "/api/memory/compact" && request.method === "POST") {
        const body = await readJsonBody(request);
        const scope = String(body?.scope || "").trim();
        const apply = Boolean(body?.apply);
        const includeSemantic = body?.includeSemantic !== false;
        const preferredModel = String(body?.preferredModel || "auto").trim() || "auto";
        const result = scope
          ? await overviewService.compactMemoryScope({ scope, apply, includeSemantic, preferredModel })
          : await overviewService.compactMemoryVault({ apply, includeSemantic, preferredModel });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/memory/rollback" && request.method === "POST") {
        const body = await readJsonBody(request);
        const enabled = hub.getSettings().sharedMemoryEnabled !== false;
        const root = await resolveEffectiveVaultPath({ env, dataDir, enabled });
        if (!root) {
          sendJson(response, 400, { error: { code: "MEMORY_DISABLED", message: "未配置或已禁用共享记忆库" } }, { requestId });
          return;
        }
        const vault = new MemoryVault(root);
        const result = await vault.rollbackSnapshot(String(body?.snapshotId || "").trim());
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/skills/status" && request.method === "GET") {
        const [memoryStatus, allSkills] = await Promise.all([
          getSkillSyncStatus(),
          getAllSkillsSyncStatus(),
        ]);
        sendJson(response, 200, {
          ...memoryStatus,
          skills: allSkills.skills,
          computerUseRuntime: inspectComputerUseRuntime({ env }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/skills/sync" && request.method === "POST") {
        const body = await readJsonBody(request);
        const action = String(body?.action || "install").trim();
        const clients = Array.isArray(body?.clients) ? body.clients : undefined;
        const skillName = String(body?.skillName || "all").trim();
        let syncRes;
        if (skillName === "all") {
          syncRes = action === "uninstall"
            ? await uninstallAllSkills({ ...(clients ? { clients } : {}) })
            : await installAllSkills({ ...(clients ? { clients } : {}), force: Boolean(body?.force) });
        } else {
          if (!BUILTIN_SKILLS.includes(skillName)) {
            sendJson(response, 400, { error: { code: "BAD_REQUEST", message: `未知技能：${skillName}` } }, { requestId });
            return;
          }
          syncRes = action === "uninstall"
            ? await uninstallSkill({ ...(clients ? { clients } : {}), skillName })
            : await installSkill({ ...(clients ? { clients } : {}), skillName, force: Boolean(body?.force) });
        }
        const [memoryStatus, allSkills] = await Promise.all([
          getSkillSyncStatus(),
          getAllSkillsSyncStatus(),
        ]);
        sendJson(response, 200, {
          ok: true,
          ...syncRes,
          status: memoryStatus,
          skills: allSkills.skills,
          computerUseRuntime: inspectComputerUseRuntime({ env }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/skills/install-runtime" && request.method === "POST") {
        await readJsonBody(request).catch(() => ({}));
        const result = await installComputerUseRuntime({ env });
        sendJson(response, result.ok ? 200 : 500, result, { requestId });
        return;
      }
      const assistantCardAction = pathname.match(/^\/api\/assistant\/cards\/([^/]+)\/action$/);
      if (assistantCardAction && request.method === "POST") {
        sendJson(response, 200, await overviewService.assistant.cardAction(decodeURIComponent(assistantCardAction[1]), await readJsonBody(request)), { requestId });
        return;
      }

      if (pathname === "/api/assistant/models" && request.method === "GET") {
        sendJson(response, 200, await voiceService.listVoiceModelOptions(), { requestId });
        return;
      }

      if (pathname === "/api/assistant/action" && request.method === "POST") {
        sendJson(response, 200, await overviewService.assistant.executeProposedAction(await readJsonBody(request)), { requestId });
        return;
      }

      if (pathname === "/api/assistant/dispatch-preview" && request.method === "POST") {
        sendJson(response, 200, await overviewService.assistant.createDispatchProposal(await readJsonBody(request)), { requestId });
        return;
      }

      if (pathname === "/api/assistant/notices" && request.method === "GET") {
        const limit = Number(url.searchParams.get("limit") || 10);
        sendJson(response, 200, await overviewService.assistant.listUnreadNotices({ limit }), { requestId });
        return;
      }

      if (pathname === "/api/assistant/notices/ack" && request.method === "POST") {
        const body = await readJsonBody(request);
        sendJson(response, 200, await overviewService.assistant.ackNotices(body.ids), { requestId });
        return;
      }

      if (pathname === "/api/assistant/call/warm" && request.method === "POST") {
        const [warm, popped] = await Promise.all([
          voiceService.warmAssistantCall(),
          overviewService.assistant.popPendingVoiceNotices({ limit: 2 }).catch(() => ({ notices: [], remainingCount: 0 })),
        ]);
        sendJson(response, 200, {
          ...warm,
          notices: popped.notices || [],
          remainingNoticeCount: popped.remainingCount || 0,
        }, { requestId });
        return;
      }

      if (pathname === "/api/assistant/phone-log" && request.method === "POST") {
        const body = await readJsonBody(request);
        await spritePhoneArchive.logEvent({
          stage: "client",
          requestId,
          callId: String(body.callId || "").trim(),
          turnId: String(body.turnId || "").trim(),
          event: String(body.event || "state_change").trim(),
          fromPhase: String(body.fromPhase || "").trim(),
          toPhase: String(body.toPhase || "").trim(),
          detail: body.detail && typeof body.detail === "object" ? body.detail : String(body.detail || "").slice(0, 200),
        });
        sendJson(response, 200, { ok: true }, { requestId });
        return;
      }

      if (pathname === "/api/assistant/voice-turn" && request.method === "POST") {
        const body = await readJsonBody(request);
        const wantsNdjson = String(request.headers.accept || "").includes("application/x-ndjson");
        const audioBase64 = String(body.audioBase64 || "").trim();
        const callId = String(body.callId || "").trim();
        const turnId = String(body.turnId || "").trim() || `spturn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const turnStartedAt = Date.now();
        let heardText = String(body.transcriptText || "").trim();
        let asrResult = null;
        let ndjsonStarted = false;
        let ndjsonPing = null;
        const userAudioTask = audioBase64
          ? spritePhoneArchive.saveAudio({
              callId,
              turnId,
              role: "user",
              audioBase64,
              mimeType: body.audioMimeType || "audio/wav",
            })
          : Promise.resolve(null);
        const writeNdjson = (obj) => {
          if (response.destroyed || response.writableEnded) return false;
          response.write(`${JSON.stringify(obj)}\n`);
          return true;
        };
        const ensureNdjson = () => {
          if (!wantsNdjson || ndjsonStarted) return;
          ndjsonStarted = true;
          response.writeHead(200, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            ...(requestId ? { "X-Request-Id": requestId } : {}),
          });
          ndjsonPing = setInterval(() => {
            writeNdjson({ type: "ping" });
          }, 8000);
          ndjsonPing.unref?.();
        };

        try {
          if (wantsNdjson) ensureNdjson();
          if (audioBase64 && !heardText) {
            const asrStartedAt = Date.now();
            asrResult = await voiceService.transcribeAudio({
              audioBase64,
              audioMimeType: body.audioMimeType || "audio/wav",
              language: body.language || "zh",
              promptHints: await voiceService.getAsrPromptHints(),
              overlapMs: Number(body.overlapDurationMs) || 0,
            });
            const asrMs = Date.now() - asrStartedAt;
            const userAudioMeta = await userAudioTask;
            const isNoSpeech = Boolean(asrResult?.noSpeech || !String(asrResult?.text || "").trim());
            void spritePhoneArchive.logEvent({
              stage: "asr",
              event: "asr_done",
              requestId,
              callId,
              turnId,
              asrMs,
              noSpeech: isNoSpeech,
              silenceReason: asrResult?.silenceReason || (isNoSpeech ? "no_speech" : ""),
              localAudioFiltered: Boolean(asrResult?.localAudioFiltered),
              asrEngine: asrResult?.engine || "",
              heardText: String(asrResult?.text || "").trim().slice(0, 300),
              userAudioPath: userAudioMeta?.path || "",
              userAudioBytes: userAudioMeta?.bytes || 0,
            });
            if (isNoSpeech) {
              const noSpeechPayload = {
                ok: true,
                noSpeech: true,
                turnId,
                silenceReason: asrResult?.silenceReason || "no_speech",
                localAudioFiltered: Boolean(asrResult?.localAudioFiltered),
                asrEngine: asrResult?.engine || "",
                heardText: "",
              };
              if (wantsNdjson) {
                writeNdjson({ type: "no_speech", ...noSpeechPayload });
                response.end();
              } else {
                sendJson(response, 200, noSpeechPayload, { requestId });
              }
              return;
            }
            heardText = String(asrResult.text || "").trim();
          } else if (heardText) {
            void spritePhoneArchive.logEvent({
              stage: "asr",
              event: "transcript_input",
              requestId,
              callId,
              turnId,
              heardText: heardText.slice(0, 300),
            });
          }
          if (!heardText) {
            const emptyPayload = { ok: true, noSpeech: true, turnId, silenceReason: "empty_input", heardText: "" };
            if (wantsNdjson) {
              writeNdjson({ type: "no_speech", ...emptyPayload });
              response.end();
            } else {
              sendJson(response, 200, emptyPayload, { requestId });
            }
            return;
          }

          if (wantsNdjson) {
            writeNdjson({ type: "heard", turnId, heardText, asrEngine: asrResult?.engine || "" });
          }

          const wantTts = body.tts !== false;
          const llmStartedAt = Date.now();
          const overlapMs = Math.max(0, Math.round(Number(body.overlapDurationMs) || 0));
          const callKey = String(body.sessionId || callId || "").trim();
          const proposalId = String(body.proposalId || body.pendingProposal?.id || "").trim();
          const pendingEntry = proposalId
            ? overviewService.assistant.getPendingProposal(proposalId, { callKey })
            : null;
          const fastConfirmRe = /^(?:确认|确定|好|好的|好呀|好啊|行|行的|可以|执行|同意|批准|发吧|发|做吧|开工|派吧|对|对的|是的|是|嗯|嗯嗯|嗯对|没问题|没毛病|就这么办|yes|ok|okay|confirm)[!！。.,，~～]*$/i;
          const fastCancelRe = /^(?:取消|算了|不要|别|别发|别派|不用了|不用|放弃|不执行|停|cancel|no)[!！。.,，~～]*$/i;

          let prefetchedTts = null;
          let spokenReadyMs = 0;
          let firstTtsChunkMs = 0;
          let prefetchedTtsHit = false;
          let answer = null;

          if (pendingEntry && overlapMs === 0 && fastConfirmRe.test(heardText)) {
            let executedAction = null;
            let replyText = "";
            let mood = "good";
            try {
              executedAction = await overviewService.assistant.executeProposedAction({ proposalId: pendingEntry.id });
              replyText = `好的，${executedAction.summary || "已经执行"}。`;
            } catch (err) {
              executedAction = { ok: false, intent: pendingEntry.intent || "", error: err?.message || "执行失败" };
              replyText = `执行没有成功：${executedAction.error}`;
              mood = "worry";
            }
            answer = { kind: "answer", text: replyText, spokenReply: replyText, executedAction, clearedProposal: true, usedModel: true, sources: [], actions: [], mood };
          } else if (pendingEntry && overlapMs === 0 && fastCancelRe.test(heardText)) {
            overviewService.assistant.cancelProposal(pendingEntry.id);
            const replyText = "好的，已经取消，不执行刚才的操作。";
            answer = { kind: "answer", text: replyText, spokenReply: replyText, clearedProposal: true, usedModel: true, sources: [], actions: [], mood: "idle" };
          } else if (proposalId && !pendingEntry && overlapMs === 0 && fastConfirmRe.test(heardText)) {
            const replyText = "刚才那个待确认操作已经过期或已经执行过了，需要的话请重新告诉我。";
            answer = { kind: "answer", text: replyText, spokenReply: replyText, clearedProposal: true, usedModel: true, sources: [], actions: [], mood: "idle" };
          } else if (proposalId && !pendingEntry && overlapMs === 0 && fastCancelRe.test(heardText)) {
            const replyText = "好的，已经取消。";
            answer = { kind: "answer", text: replyText, spokenReply: replyText, clearedProposal: true, usedModel: true, sources: [], actions: [], mood: "idle" };
          } else {
            const speechTiming = (overlapMs > 0 || asrResult?.duringPlaybackText)
              ? {
                  overlapDurationMs: overlapMs,
                  overlapBotText: String(body.overlapBotText || "").trim(),
                  duringPlaybackText: String(asrResult?.duringPlaybackText || "").trim() || (overlapMs > 0 ? heardText : ""),
                  afterPlaybackText: String(asrResult?.afterPlaybackText || "").trim(),
                }
              : null;
            const onSpokenReply = (wantsNdjson && wantTts)
              ? (earlyText) => {
                  const cleanEarly = String(earlyText || "").trim();
                  if (!cleanEarly || prefetchedTts) return;
                  spokenReadyMs = Date.now() - llmStartedAt;
                  const segments = splitSpeechSegments(cleanEarly);
                  if (!segments.length) return;
                  const tasks = segments.map((seg) =>
                    voiceService.synthesizeSpeech({ text: seg, callId, source: "turn", register: false })
                      .catch(() => ({ audioBase64: "", mimeType: "", provider: "none", text: seg, expectedMs: 0 })),
                  );
                  prefetchedTts = { text: cleanEarly, segments, tasks };
                }
              : null;
            answer = await overviewService.assistant.ask({
              text: heardText,
              history: body.history,
              focus: body.focus,
              contextTopicId: body.contextTopicId,
              mode: "phone",
              modelKey: body.modelKey || "auto",
              sessionId: body.sessionId || callId,
              callId,
              proposalId: pendingEntry?.id || "",
              autoExecute: Boolean(body.autoExecute),
              ...(speechTiming ? { speechTiming } : {}),
            }, { onSpokenReply });
          }

          if (answer && !answer.proposal) {
            const poppedNotices = await overviewService.assistant.popPendingVoiceNotices({ limit: 1 }).catch(() => ({ notices: [], remainingCount: 0 }));
            if (poppedNotices.notices.length) {
              answer.notices = poppedNotices.notices;
              const noticePhrase = `顺便说一下，${poppedNotices.notices[0].text}。`;
              const baseSpoken = String(answer.spokenReply || answer.text || "").trim();
              answer.spokenReply = baseSpoken ? `${baseSpoken} ${noticePhrase}` : noticePhrase;
            }
          }

          const llmMs = Date.now() - llmStartedAt;
          const spokenText = String(answer?.spokenReply || answer?.text || "").trim();
          void spritePhoneArchive.logEvent({
            stage: "llm",
            event: "llm_done",
            requestId,
            callId,
            turnId,
            llmMs,
            ...(spokenReadyMs > 0 ? { spokenReadyMs } : {}),
            modelKey: body.modelKey || "auto",
            usedModel: Boolean(answer?.usedModel),
            mood: answer?.mood || "",
            hasProposal: Boolean(answer?.proposal),
            executedAction: answer?.executedAction?.intent || "",
            replyLen: String(answer?.text || "").length,
            spokenLen: spokenText.length,
          });
          if (response.destroyed || response.writableEnded || Boolean(response.socket?.destroyed)) {
            void spritePhoneArchive.logEvent({
              stage: "tts",
              event: "client_disconnected",
              requestId,
              callId,
              turnId,
              totalTurnMs: Date.now() - turnStartedAt,
            });
            return;
          }

          if (wantsNdjson) {
            writeNdjson({ type: "answer", turnId, heardText, asrEngine: asrResult?.engine || "", answer });
            if (wantTts && spokenText && !response.destroyed) {
              const ttsStartedAt = Date.now();
              const usePrefetch = Boolean(prefetchedTts && prefetchedTts.text === spokenText);
              prefetchedTtsHit = usePrefetch;
              const segments = usePrefetch ? prefetchedTts.segments : splitSpeechSegments(spokenText);
              const total = segments.length;
              const synthTasks = usePrefetch
                ? prefetchedTts.tasks
                : segments.map((seg) =>
                    voiceService.synthesizeSpeech({ text: seg, callId, source: "turn", register: false })
                      .catch(() => ({ audioBase64: "", mimeType: "", provider: "none", text: seg, expectedMs: 0 })),
                  );
              const aiAudioPaths = [];
              let totalTtsBytes = 0;
              let lastProvider = "none";
              for (let i = 0; i < total; i += 1) {
                if (response.destroyed || response.writableEnded) break;
                const chunkTts = await synthTasks[i];
                if (chunkTts?.provider) lastProvider = chunkTts.provider;
                if (chunkTts?.audioBase64) {
                  const savedAi = await spritePhoneArchive.saveAudio({
                    callId,
                    turnId,
                    role: "ai",
                    index: i,
                    audioBase64: chunkTts.audioBase64,
                    mimeType: chunkTts.mimeType || "audio/mp3",
                  });
                  if (savedAi) {
                    aiAudioPaths.push(savedAi.path);
                    totalTtsBytes += savedAi.bytes;
                  }
                }
                if (!firstTtsChunkMs) firstTtsChunkMs = Date.now() - turnStartedAt;
                writeNdjson({ type: "tts_chunk", index: i, total, text: segments[i], tts: chunkTts });
              }
              void spritePhoneArchive.logEvent({
                stage: "tts",
                event: "tts_done",
                requestId,
                callId,
                turnId,
                ttsMs: Date.now() - ttsStartedAt,
                totalTurnMs: Date.now() - turnStartedAt,
                ...(spokenReadyMs > 0 ? { spokenReadyMs } : {}),
                ...(firstTtsChunkMs > 0 ? { firstTtsChunkMs } : {}),
                prefetchedTtsHit,
                provider: lastProvider,
                segments: total,
                aiAudioPaths,
                totalBytes: totalTtsBytes,
              });
            }
            writeNdjson({ type: "done", turnId });
            response.end();
            return;
          }

          const ttsStartedAt = Date.now();
          const tts = wantTts && spokenText
            ? await voiceService.synthesizeSpeech({ text: spokenText, callId, source: "turn", register: false }).catch(() => ({ audioBase64: "", mimeType: "", provider: "none", text: spokenText, expectedMs: 0 }))
            : { audioBase64: "", mimeType: "", provider: "none", text: spokenText, expectedMs: 0 };
          const savedAi = tts?.audioBase64
            ? await spritePhoneArchive.saveAudio({
                callId,
                turnId,
                role: "ai",
                index: 0,
                audioBase64: tts.audioBase64,
                mimeType: tts.mimeType || "audio/mp3",
              })
            : null;
          if (wantTts && spokenText) {
            void spritePhoneArchive.logEvent({
              stage: "tts",
              event: "tts_done",
              requestId,
              callId,
              turnId,
              ttsMs: Date.now() - ttsStartedAt,
              totalTurnMs: Date.now() - turnStartedAt,
              provider: tts?.provider || "none",
              segments: 1,
              aiAudioPaths: savedAi ? [savedAi.path] : [],
              totalBytes: savedAi?.bytes || 0,
            });
          }
          sendJson(response, 200, {
            ok: true,
            noSpeech: false,
            turnId,
            heardText,
            asrEngine: asrResult?.engine || "",
            answer,
            tts,
          }, { requestId });
          return;
        } catch (err) {
          void spritePhoneArchive.logEvent({
            stage: "error",
            event: "turn_error",
            requestId,
            callId,
            turnId,
            totalTurnMs: Date.now() - turnStartedAt,
            message: err?.message || "语音通话请求失败",
          });
          if (wantsNdjson && ndjsonStarted) {
            writeNdjson({ type: "error", message: err?.message || "语音通话请求失败" });
            response.end();
            return;
          }
          throw err;
        } finally {
          if (ndjsonPing) clearInterval(ndjsonPing);
        }
      }

      const slimOverviewResult = (res) => (
        res && typeof res === "object" && res.overview
          ? { ...res, overview: slimOverviewForHttp(res.overview) }
          : res
      );

      if (pathname === "/api/overview/refresh" && request.method === "POST") {
        const body = await readJsonBody(request);
        await overviewService.triggerRefresh({
          force: true,
          preferredModel: body.preferredModel || "",
          cooldownMinutes: Number(body.cooldownMinutes) || 0,
        });
        const result = await overviewService.getOverview({ trigger: "view", force: false });
        sendJson(response, 200, slimOverviewForHttp(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/assign" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.assignThreadTopic(
          body.threadId || "",
          body.topicId || "",
          body.stageTag || "",
        );
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/topic" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.upsertTopic(body);
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/sync" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.syncProjects({
          clearExisting: Boolean(body.clearExisting),
          locale: extractOverviewLocale(request, url, body),
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/spark" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.handleSparkAction(body);
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/focus" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.toggleBossFocus(body.topicId || "");
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/metrics" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.upsertTopicMetrics(body);
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/dispatch-prefs" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.updateDispatchPrefs({
          strategy: body.strategy || "",
          providerOrder: Array.isArray(body.providerOrder) ? body.providerOrder : null,
          excludedAgentKeys: Array.isArray(body.excludedAgentKeys) ? body.excludedAgentKeys : null,
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/dispatch" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.dispatchTask({
          text: body.text || "",
          topicId: body.topicId || "",
          cwdOverride: body.cwdOverride || "",
          mode: body.mode || "auto",
          preferredProvider: body.preferredProvider || "auto",
          agentKey: body.agentKey || "auto",
          model: body.model || "",
          effort: body.effort || "",
          priorityStrategy: body.priorityStrategy || "",
          providerOrder: Array.isArray(body.providerOrder) ? body.providerOrder : null,
          excludedAgentKeys: Array.isArray(body.excludedAgentKeys) ? body.excludedAgentKeys : null,
          remember: body.remember !== false,
          confirmOnly: Boolean(body.confirmOnly),
          sparkId: body.sparkId || "",
          inheritContext: body.inheritContext !== false,
          useAiPlanner: Boolean(body.useAiPlanner),
          ...(body.allowChat === false ? { allowChat: false } : {}),
          approvedRoutes: Array.isArray(body.approvedRoutes) ? body.approvedRoutes : null,
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/archive-digest" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.archiveAndSummarizeTopic({
          topicId: body.topicId || "",
          staleDays: body.staleDays ?? 3,
          confirmOnly: Boolean(body.confirmOnly),
          threadIds: Array.isArray(body.threadIds) ? body.threadIds : null,
          preferredModel: body.preferredModel || "auto",
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/context" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.upsertTopicArchiveContext({
          topicId: body.topicId || "",
          summary: body.summary || "",
          clear: Boolean(body.clear),
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/overview/reorganize" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await overviewService.planAndApplyBlueprintEdit({
          instruction: body.instruction || "",
          confirmOnly: body.confirmOnly !== false,
          operations: Array.isArray(body.operations) ? body.operations : null,
          preferredModel: body.preferredModel || "auto",
          locale: extractOverviewLocale(request, url, body),
        });
        sendJson(response, 200, slimOverviewResult(result), { requestId });
        return;
      }

      if (pathname === "/api/iq-bench/catalog" && request.method === "GET") {
        const result = await iqBenchService.getCatalog();
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/iq-bench/runs" && request.method === "GET") {
        const limit = Number(url.searchParams.get("limit") || 25);
        const runs = await iqBenchService.listRuns({ limit });
        sendJson(response, 200, { ok: true, runs }, { requestId });
        return;
      }

      if (pathname === "/api/iq-bench/runs" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await iqBenchService.startRun(body);
        sendJson(response, 201, result, { requestId });
        return;
      }

      const iqBenchRunActionMatch = pathname.match(/^\/api\/iq-bench\/runs\/([^/]+)\/(cancel|retry|rate|reveal|add-targets|replace-item)$/);
      if (iqBenchRunActionMatch && request.method === "POST") {
        const runId = decodeURIComponent(iqBenchRunActionMatch[1]);
        const action = iqBenchRunActionMatch[2];
        const body = await readJsonBody(request);
        let result;
        if (action === "cancel") {
          result = await iqBenchService.cancelRun(runId, body);
        } else if (action === "retry") {
          result = await iqBenchService.retryItem(runId, body.itemId || "");
        } else if (action === "rate") {
          result = await iqBenchService.rateItem(runId, body.itemId || "", body);
        } else if (action === "add-targets") {
          result = await iqBenchService.addTargets(runId, body);
        } else if (action === "replace-item") {
          result = await iqBenchService.replaceItemTarget(runId, body.itemId || "", body.target || body);
        } else {
          result = await iqBenchService.revealRun(runId);
        }
        sendJson(response, 200, result, { requestId });
        return;
      }

      const iqBenchExportMatch = pathname.match(/^\/api\/iq-bench\/runs\/([^/]+)\/export\.html$/);
      if (iqBenchExportMatch && (request.method === "GET" || request.method === "HEAD")) {
        const runId = decodeURIComponent(iqBenchExportMatch[1]);
        const run = await iqBenchService.getRun(runId);
        const backdrop = String(url.searchParams.get("backdrop") || run.share?.backdrop || "dark").trim() || "dark";
        const hideParam = url.searchParams.get("hideProfiles");
        const hideProfileLabels = hideParam === null ? (run.share?.hideProfileLabels !== false) : hideParam !== "0";
        const html = renderIqBenchShareHtml(run, { hideProfileLabels, backdrop });
        const buf = Buffer.from(html, "utf8");
        const asciiName = `svg-iq-${String(run.promptId || "result").replace(/[^a-zA-Z0-9._-]+/g, "-")}.html`;
        const rawTitle = String(run.promptTitle || run.promptId || "svg-iq-share").replace(/[\r\n"\\/;]+/g, "-").slice(0, 60);
        const utf8Name = encodeURIComponent(`${rawTitle || "svg-iq-share"}.html`);
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(buf.length),
          "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(request.method === "HEAD" ? undefined : buf);
        return;
      }

      const iqBenchShareMatch = pathname.match(/^\/api\/iq-bench\/runs\/([^/]+)\/share$/);
      if (iqBenchShareMatch && request.method === "POST") {
        const runId = decodeURIComponent(iqBenchShareMatch[1]);
        const body = await readJsonBody(request);
        const run = await iqBenchService.getRun(runId);
        const hideProfileLabels = body.hideProfileLabels !== false;
        const backdrop = ["dark", "light", "grid"].includes(body.backdrop) ? body.backdrop : "dark";
        const prevShare = run.share || null;
        const runToken = String(prevShare?.runToken || randomBytes(18).toString("base64url")).trim();
        const existingStaticId = prevShare?.mode === "relay-static" ? String(prevShare.relayShareId || "").trim() : "";

        const html = renderIqBenchShareHtml({ ...run, share: undefined }, { hideProfileLabels, backdrop });
        let relayPublished = null;
        try {
          relayPublished = await bridge.publishIqShare({
            html,
            title: run.promptTitle || "SVG 测智结果对比",
            shareId: existingStaticId,
            runToken,
          });
        } catch {
          relayPublished = null;
        }

        if (
          prevShare?.relayShareId
          && prevShare.relayShareId !== relayPublished?.relayShareId
          && prevShare.mode === "relay-app-share"
        ) {
          void bridge.revokeIqShare({ relayShareId: prevShare.relayShareId, mode: prevShare.mode }).catch(() => {});
        }

        let shareRecord;
        if (relayPublished?.url) {
          shareRecord = {
            runToken,
            url: relayPublished.url,
            mode: relayPublished.mode,
            relayShareId: relayPublished.relayShareId,
            appShareToken: relayPublished.appShareToken || "",
            hideProfileLabels,
            backdrop,
          };
        } else {
          const tunnelSnap = quickTunnel.statusSnapshot?.({ includeSecrets: false }) || {};
          const tunnelBase = tunnelSnap.publicUrl || tunnelAuth.fixedPublicUrl || "";
          const lanPrimary = listLanUrls({ port: actualPort, host }).primaryUrl || "";
          const directBase = tunnelBase
            ? String(tunnelBase).replace(/\/+$/, "")
            : lanPrimary
              ? String(lanPrimary).replace(/\/+$/, "")
              : `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;
          const mode = tunnelBase ? "tunnel-direct" : "lan-direct";
          shareRecord = {
            runToken,
            url: `${directBase}/iq-share/${encodeURIComponent(runToken)}`,
            mode,
            relayShareId: "",
            appShareToken: "",
            hideProfileLabels,
            backdrop,
          };
        }

        const share = await iqBenchService.setRunShare(runId, shareRecord);
        sendJson(response, 200, {
          ok: true,
          share,
          localPath: `/iq-share/${encodeURIComponent(runToken)}`,
        }, { requestId });
        return;
      }

      if (iqBenchShareMatch && request.method === "DELETE") {
        const runId = decodeURIComponent(iqBenchShareMatch[1]);
        const cleared = await iqBenchService.clearRunShare(runId);
        if (cleared.previous?.relayShareId) {
          void bridge.revokeIqShare({
            relayShareId: cleared.previous.relayShareId,
            mode: cleared.previous.mode,
          }).catch(() => {});
        }
        sendJson(response, 200, { ok: true }, { requestId });
        return;
      }

      const iqBenchRunMatch = pathname.match(/^\/api\/iq-bench\/runs\/([^/]+)$/);
      if (iqBenchRunMatch && request.method === "GET") {
        const runId = decodeURIComponent(iqBenchRunMatch[1]);
        const run = await iqBenchService.getRun(runId);
        sendJson(response, 200, { ok: true, run }, { requestId });
        return;
      }

      if (iqBenchRunMatch && request.method === "DELETE") {
        const runId = decodeURIComponent(iqBenchRunMatch[1]);
        const existing = await iqBenchService.getRun(runId).catch(() => null);
        const result = await iqBenchService.deleteRun(runId);
        if (existing?.share?.relayShareId) {
          void bridge.revokeIqShare({
            relayShareId: existing.share.relayShareId,
            mode: existing.share.mode,
          }).catch(() => {});
        }
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/probe" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.probeProfiles({
          provider: body.provider || "",
          profileId: body.profileId || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/meta" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.updateProfileMeta({
          provider: body.provider || "",
          profileId: body.profileId || "",
          ...(Object.hasOwn(body, "disabled") ? { disabled: Boolean(body.disabled) } : {}),
          ...(Object.hasOwn(body, "alias") ? { alias: body.alias } : {}),
          ...(Object.hasOwn(body, "codexExecMode") ? { codexExecMode: Boolean(body.codexExecMode) } : {}),
          ...(Object.hasOwn(body, "codexExecSuggested") ? { codexExecSuggested: Boolean(body.codexExecSuggested) } : {}),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/create" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.createProfile({
          provider: body.provider || "",
          name: body.name || "",
          customHome: body.customHome || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/delete" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.deleteProfile({
          provider: body.provider || "",
          profileId: body.profileId || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/auth-inbox" && request.method === "GET") {
        const result = await hub.listProfileAuthInbox({
          provider: url.searchParams.get("provider") || "codex",
          profileId: url.searchParams.get("profileId") || "default",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/profile/login" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.startProfileLogin({
          provider: body.provider || "",
          profileId: body.profileId || "",
          mode: body.mode || "",
          subMode: body.subMode || "",
          apiKey: body.apiKey || "",
          baseUrl: body.baseUrl || "",
          model: body.model || "",
          authJson: body.authJson || "",
          archiveId: body.archiveId || "",
          openOnHost: body.openOnHost !== false,
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/terminals" && request.method === "GET") {
        sendJson(response, 200, {
          sessions: terminalService.listSessions(),
          presets: detectInstalledCliPresets({ env }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/terminals" && request.method === "POST") {
        if (isCrossSiteBrowserRequest(request, { isViaRelay: viaRelay })) {
          sendJson(response, 403, { error: { code: "forbidden", message: "禁止跨站请求终端控制接口" } }, { requestId });
          return;
        }
        const contentType = String(request.headers["content-type"] || "").toLowerCase();
        if (!contentType.includes("application/json")) {
          sendJson(response, 415, { error: { code: "unsupported_media_type", message: "Content-Type 必须为 application/json" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request, 64 * 1024);
        const preset = body?.presetId ? buildTerminalPresetConfig(body.presetId, { env }) : null;
        const session = terminalService.createSession({
          cwd: body?.cwd || "",
          title: body?.title || (preset ? preset.label : ""),
          cols: body?.cols,
          rows: body?.rows,
          command: preset ? preset.command : "",
          args: preset ? preset.args : [],
          kind: "shell",
        });
        sendJson(response, 201, { ok: true, session }, { requestId });
        return;
      }

      const termMatch = pathname.match(/^\/api\/terminals\/([^/]+)(?:\/(stream|input|resize|tail))?$/);
      if (termMatch) {
        const termId = decodeURIComponent(termMatch[1]);
        const termAction = termMatch[2] || "";
        if (request.method === "POST" || request.method === "DELETE") {
          if (isCrossSiteBrowserRequest(request, { isViaRelay: viaRelay })) {
            sendJson(response, 403, { error: { code: "forbidden", message: "禁止跨站请求终端控制接口" } }, { requestId });
            return;
          }
          if (request.method === "POST") {
            const contentType = String(request.headers["content-type"] || "").toLowerCase();
            if (!contentType.includes("application/json")) {
              sendJson(response, 415, { error: { code: "unsupported_media_type", message: "Content-Type 必须为 application/json" } }, { requestId });
              return;
            }
          }
        }
        if (termAction === "stream" && request.method === "GET") {
          const session = terminalService.getSession(termId);
          if (!session) {
            sendJson(response, 404, { error: { code: "terminal_not_found", message: "终端会话不存在或已关闭" } }, { requestId });
            return;
          }
          let clientClosed = false;
          let unsubscribe = null;
          let keepalive = null;
          const cleanupStream = () => {
            if (clientClosed) return;
            clientClosed = true;
            if (keepalive) {
              clearInterval(keepalive);
              keepalive = null;
            }
            try { unsubscribe?.(); } catch {}
            unsubscribe = null;
          };
          request.once("close", cleanupStream);
          response.once("close", cleanupStream);
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-store",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff",
          });
          response.write(`retry: 2000\n\nevent: ready\ndata: ${JSON.stringify({ session })}\n\n`);
          unsubscribe = terminalService.subscribe(termId, (evt) => {
            if (clientClosed || response.writableEnded || response.destroyed) return;
            if (evt.type === "replay") {
              response.write(`event: replay\ndata: ${JSON.stringify({ data: evt.data })}\n\n`);
            } else if (evt.type === "data") {
              response.write(`event: data\ndata: ${JSON.stringify({ data: evt.data })}\n\n`);
            } else if (evt.type === "auth_url") {
              response.write(`event: auth_url\ndata: ${JSON.stringify({ url: evt.url })}\n\n`);
            } else if (evt.type === "exit") {
              response.write(`event: exit\ndata: ${JSON.stringify({ code: evt.code, signal: evt.signal })}\n\n`);
            } else if (evt.type === "closed") {
              cleanupStream();
              if (!response.writableEnded && !response.destroyed) {
                response.end();
              }
            }
          });
          keepalive = setInterval(() => {
            if (!clientClosed && !response.writableEnded && !response.destroyed) {
              response.write(": ping\n\n");
            }
          }, 15_000);
          keepalive.unref?.();
          return;
        }
        if (termAction === "input" && request.method === "POST") {
          const body = await readJsonBody(request, 64 * 1024);
          sendJson(response, 200, terminalService.writeInput(termId, body?.data ?? "", {
            encoding: body?.encoding || "utf8",
          }), { requestId });
          return;
        }
        if (termAction === "resize" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          sendJson(response, 200, terminalService.resize(termId, body?.cols, body?.rows), { requestId });
          return;
        }
        if (termAction === "tail" && request.method === "GET") {
          const maxChars = Number(url.searchParams.get("maxChars") || 6000);
          sendJson(response, 200, { ok: true, text: terminalService.getRecentText(termId, maxChars) }, { requestId });
          return;
        }
        if (!termAction && request.method === "DELETE") {
          const res = await terminalService.closeSession(termId);
          sendJson(response, 200, res, { requestId });
          return;
        }
      }

      if (pathname === "/api/thread" && request.method === "GET") {
        const threadId = url.searchParams.get("id") || "";
        context.threadId = threadId;
        const cursor = url.searchParams.get("cursor") || null;
        const detail = url.searchParams.get("detail") || "auto";
        const limit = Number(url.searchParams.get("limit") || 20);
        const compact = url.searchParams.get("compact") === "1" || url.searchParams.get("compact") === "true";
        const rawResult = await hub.readThread(threadId, { cursor, detail, limit });
        const result = compact ? compactThreadResultForMobile(rawResult) : rawResult;
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/turn" && request.method === "GET") {
        const threadId = url.searchParams.get("id") || "";
        const turnId = url.searchParams.get("turnId") || "";
        context.threadId = threadId;
        const result = await hub.readThreadTurnDetail(threadId, turnId);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/image" && (request.method === "GET" || request.method === "HEAD")) {
        const threadId = url.searchParams.get("threadId") || "";
        const rawPath = url.searchParams.get("path") || "";
        const maxDimParam = url.searchParams.get("w");
        const qualityParam = url.searchParams.get("q");
        const rawMode = url.searchParams.get("raw") === "1" || url.searchParams.get("raw") === "true";
        context.threadId = threadId;
        let resolved;
        try {
          resolved = await hub.resolveThreadImageFile(threadId, rawPath);
        } catch (err) {
          if (Number(err?.status) === 404) {
            const payloadBuf = Buffer.from(JSON.stringify({
              error: {
                code: err?.code || null,
                message: err?.message || "图片文件不存在",
              },
            }), "utf8");
            response.writeHead(404, {
              "Cache-Control": "private, max-age=60",
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": String(payloadBuf.length),
              "X-Content-Type-Options": "nosniff",
              ...(requestId ? { "X-Request-Id": requestId } : {}),
            });
            response.end(request.method === "HEAD" ? undefined : payloadBuf);
            return;
          }
          throw err;
        }
        const out = await getCompressedImagePreview(resolved.filePath, {
          size: resolved.size,
          mtimeMs: resolved.mtimeMs,
          mimeType: resolved.mimeType,
          maxDim: maxDimParam ? Number(maxDimParam) : 1280,
          quality: qualityParam ? Number(qualityParam) : 74,
          raw: rawMode,
        });
        const etag = `W/"${out.size}-${Math.trunc(out.mtimeMs)}-${out.compressed ? 1 : 0}"`;
        const commonHeaders = {
          "Cache-Control": "private, max-age=600, stale-while-revalidate=3600",
          ETag: etag,
          "X-Original-Bytes": String(out.originalSize || resolved.size),
          "X-Compressed": out.compressed ? "1" : "0",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; img-src 'self'",
        };
        if (matchesIfNoneMatch(request?.headers?.["if-none-match"], etag)) {
          response.writeHead(304, commonHeaders);
          response.end();
          return;
        }
        const content = await readFile(out.filePath);
        response.writeHead(200, {
          ...commonHeaders,
          "Content-Type": out.mimeType,
          "Content-Length": String(content.length),
        });
        response.end(request.method === "HEAD" ? undefined : content);
        return;
      }

      if (pathname === "/api/thread/file" && (request.method === "GET" || request.method === "HEAD")) {
        const threadId = url.searchParams.get("threadId") || "";
        const rawPath = url.searchParams.get("path") || "";
        const mode = url.searchParams.get("mode") || "meta";
        const download = url.searchParams.get("download") === "1" || url.searchParams.get("download") === "true";
        context.threadId = threadId;
        const resolved = await hub.resolveThreadOutputFile(threadId, rawPath, { allowDirectory: mode !== "raw" });
        if (mode !== "raw") {
          const meta = resolved.isDirectory
            ? await readPreviewableDirectoryMeta(resolved.filePath)
            : await readPreviewableFileMeta(resolved.filePath, { size: resolved.size });
          sendJson(response, 200, {
            ...meta,
            isDirectory: Boolean(resolved.isDirectory),
            threadId,
            displayPath: resolved.displayPath,
            startLine: resolved.startLine,
            endLine: resolved.endLine,
            mtimeMs: resolved.mtimeMs,
          }, { requestId });
          return;
        }

        const mime = resolved.mimeType || lookupFileMimeType(resolved.filePath);
        const isActiveDocMime = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/xml|text\/xml|application\/javascript)/i.test(mime);
        const totalSize = resolved.size;
        const etag = `W/"${totalSize}-${Math.trunc(resolved.mtimeMs)}"`;
        const asciiFallbackName = String(resolved.name || "download")
          .replace(/[^\x20-\x7e]+/g, "_")
          .replace(/["\\/;]+/g, "_")
          .replace(/^_+|_+$/g, "") || "download";
        const securityHeaders = {
          "Content-Type": mime,
          "Cache-Control": "private, max-age=120",
          "Accept-Ranges": "bytes",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": isActiveDocMime
            ? "sandbox; default-src 'none'"
            : "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
          ...(download ? { "Content-Disposition": `attachment; filename="${asciiFallbackName}"; filename*=UTF-8''${encodeURIComponent(resolved.name)}` } : {}),
        };

        const rangeHeader = String(request.headers?.range || "").trim();
        if (!rangeHeader && matchesIfNoneMatch(request?.headers?.["if-none-match"], etag)) {
          response.writeHead(304, securityHeaders);
          response.end();
          return;
        }

        let start = 0;
        let end = Math.max(0, totalSize - 1);
        let statusCode = 200;
        if (rangeHeader && totalSize > 0) {
          const rangeMatch = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
          if (!rangeMatch || (rangeMatch[1] === "" && rangeMatch[2] === "")) {
            response.writeHead(416, { "Content-Range": `bytes */${totalSize}`, "X-Content-Type-Options": "nosniff" });
            response.end();
            return;
          }
          if (rangeMatch[1] === "") {
            const suffixLen = Math.max(0, Number(rangeMatch[2]) || 0);
            start = Math.max(0, totalSize - suffixLen);
            end = totalSize - 1;
          } else {
            start = Number(rangeMatch[1]);
            end = rangeMatch[2] !== "" ? Math.min(totalSize - 1, Number(rangeMatch[2])) : totalSize - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
            response.writeHead(416, { "Content-Range": `bytes */${totalSize}`, "X-Content-Type-Options": "nosniff" });
            response.end();
            return;
          }
          statusCode = 206;
          securityHeaders["Content-Range"] = `bytes ${start}-${end}/${totalSize}`;
        }

        const contentLen = totalSize === 0 ? 0 : (end - start + 1);
        securityHeaders["Content-Length"] = String(contentLen);
        response.writeHead(statusCode, securityHeaders);
        if (request.method === "HEAD" || contentLen === 0) {
          response.end();
          return;
        }
        await new Promise((resolveStream, rejectStream) => {
          const rs = createReadStream(resolved.filePath, { start, end });
          const onClose = () => {
            rs.destroy();
            resolveStream();
          };
          request.once("close", onClose);
          rs.on("error", (err) => {
            request.off("close", onClose);
            rejectStream(err);
          });
          rs.on("end", () => {
            request.off("close", onClose);
            resolveStream();
          });
          rs.pipe(response);
        });
        return;
      }

      if (pathname === "/api/thread/upload" && request.method === "POST") {
        const body = await readJsonBody(request, 85 * 1024 * 1024);
        context.threadId = body.threadId || "";
        const result = await hub.saveUploadedFiles({
          threadId: body.threadId || "",
          files: Array.isArray(body.files) ? body.files : [],
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/reveal" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "LOCAL_ONLY", message: "仅支持在本机控制台打开访达" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const threadId = String(body?.threadId || "").trim();
        const rawPath = String(body?.path || "").trim();
        context.threadId = threadId;
        const resolved = await hub.resolveThreadRevealTarget(threadId, rawPath);
        const isDirectory = Boolean(resolved.isDirectory);
        if (revealFileImpl) {
          await revealFileImpl(resolved.filePath, { isDirectory });
        } else if (process.platform === "darwin") {
          await execFileCrossPlatform("open", isDirectory ? [resolved.filePath] : ["-R", resolved.filePath], { timeout: 5000 });
        } else if (process.platform === "win32") {
          const args = isDirectory ? [resolved.filePath] : [`/select,${resolved.filePath}`];
          await execFileCrossPlatform("explorer.exe", args, { timeout: 5000 }).catch((err) => {
            if (Number(err?.code) !== 1) throw err;
          });
        } else {
          await execFileCrossPlatform("xdg-open", [isDirectory ? resolved.filePath : dirname(resolved.filePath)], { timeout: 5000 });
        }
        sendJson(response, 200, { ok: true, path: resolved.filePath, isDirectory }, { requestId });
        return;
      }

      if (pathname === "/api/fs/pick-directory" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "LOCAL_ONLY", message: "仅支持在本机控制台选择文件夹" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request).catch(() => ({}));
        const initialDir = String(body?.initialDir || "").trim();
        const picked = pickDirectoryImpl
          ? await pickDirectoryImpl({ initialDir })
          : await pickNativeDirectory({ initialDir, env });
        const rawPath = typeof picked === "string" ? picked : String(picked?.path || "");
        const cleanPath = rawPath.trim() ? normalizeWorkspacePath(rawPath) : "";
        const canceled = typeof picked === "object" && picked !== null && "canceled" in picked
          ? Boolean(picked.canceled || !cleanPath)
          : !cleanPath;
        sendJson(response, 200, { ok: true, canceled, path: cleanPath }, { requestId });
        return;
      }

      if (pathname === "/api/fs/workspaces" && request.method === "GET") {
        const homeDir = resolveUserHome(env);
        const candidateBases = [
          { label: "Scratch 项目区", path: resolve(homeDir, ".gemini", "antigravity", "scratch") },
          { label: "桌面", path: resolve(homeDir, "Desktop") },
          { label: "文档", path: resolve(homeDir, "Documents") },
          { label: "DeepSeek 工作区", path: resolve(homeDir, "Documents", "DeepSeekHarness") },
        ];
        const baseDirs = [];
        for (const item of candidateBases) {
          const info = await stat(item.path).catch(() => null);
          if (info?.isDirectory()) baseDirs.push(item);
        }
        if (!baseDirs.length) baseDirs.push({ label: "主目录", path: homeDir });
        const defaultBaseDir = baseDirs[0].path;

        const existingFolders = [];
        const dirents = await readdir(defaultBaseDir, { withFileTypes: true }).catch(() => []);
        for (const d of dirents) {
          if (!d.isDirectory() || d.name.startsWith(".")) continue;
          existingFolders.push({
            name: d.name,
            path: resolve(defaultBaseDir, d.name),
          });
        }
        sendJson(response, 200, {
          ok: true,
          defaultBaseDir,
          baseDirs,
          folders: existingFolders.slice(0, 40),
        }, { requestId });
        return;
      }

      if (pathname === "/api/fs/create-workspace" && request.method === "POST") {
        const body = await readJsonBody(request).catch(() => ({}));
        const homeDir = resolveUserHome(env);
        const rawName = String(body?.name || "").trim();
        if (!rawName || rawName.length > 80) {
          sendJson(response, 400, { error: { code: "INVALID_NAME", message: "请输入 1–80 字的新工作区名称" } }, { requestId });
          return;
        }
        if (/[<>:"/\\|?*\x00-\x1f]/.test(rawName) || rawName === "." || rawName === ".." || /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)$/i.test(rawName)) {
          sendJson(response, 400, { error: { code: "INVALID_NAME", message: "工作区名称包含非法字符" } }, { requestId });
          return;
        }
        const defaultParent = resolve(homeDir, ".gemini", "antigravity", "scratch");
        const rawParent = String(body?.parentDir || "").trim();
        const expandedParent = rawParent ? expandHomePath(rawParent, env) : defaultParent;
        const parentPath = resolve(expandedParent);
        if (!isSubpathOrEqual(homeDir, parentPath) || isBlockedPreviewFile(parentPath)) {
          sendJson(response, 403, { error: { code: "FORBIDDEN_PARENT", message: "仅允许在用户主目录安全路径下新建工作区" } }, { requestId });
          return;
        }
        const targetPath = resolve(parentPath, rawName);
        if (!isSubpathOrEqual(parentPath, targetPath) || isBlockedPreviewFile(targetPath)) {
          sendJson(response, 403, { error: { code: "FORBIDDEN_PATH", message: "目标路径不合法" } }, { requestId });
          return;
        }
        const existingInfo = await stat(targetPath).catch(() => null);
        if (existingInfo && !existingInfo.isDirectory()) {
          sendJson(response, 409, { error: { code: "PATH_CONFLICT", message: "同名文件已存在" } }, { requestId });
          return;
        }
        if (!existingInfo) {
          await mkdir(targetPath, { recursive: true });
        }
        sendJson(response, 200, {
          ok: true,
          name: basename(targetPath),
          path: targetPath,
          created: !existingInfo,
        }, { requestId });
        return;
      }

      if (pathname === "/api/thread/activity" && request.method === "GET") {
        const threadId = url.searchParams.get("id") || "";
        context.threadId = threadId;
        const cursor = url.searchParams.get("cursor") || null;
        const result = await hub.getActivity(threadId, { cursor });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/new" && request.method === "POST") {
        const body = await readJsonBody(request);
        const text = String(body.text ?? body.prompt ?? "");
        const rawCwd = String(body.cwd || "").trim();
        const expandedCwd = rawCwd ? expandHomePath(rawCwd, env) : "";
        const result = await hub.startThread({
          provider: body.provider || "codex",
          profileId: body.profileId || "default",
          cwd: expandedCwd,
          text,
          images: Array.isArray(body.images) ? body.images : [],
          model: body.model || "",
          effort: body.effort || "",
          permissionMode: body.permissionMode || "workspace",
          runMode: body.runMode || "normal",
          goalMode: Boolean(body.goalMode),
          ...(body.taskId ? { taskId: String(body.taskId) } : {}),
          ...(body.parentTaskId ? { parentTaskId: String(body.parentTaskId) } : {}),
          ...(body.sourceThreadId ? { sourceThreadId: String(body.sourceThreadId) } : {}),
          ...(body.taskTitle ? { taskTitle: String(body.taskTitle) } : {}),
          ...(body.taskMode ? { taskMode: String(body.taskMode) } : {}),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/prefs" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.updateThreadPrefs(body.threadId, {
          model: body.model || "",
          effort: typeof body.effort === "string" ? body.effort : "",
          permissionMode: body.permissionMode || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/turn" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const text = String(body.text ?? body.prompt ?? "");
        const result = await hub.sendTurn({
          threadId: body.threadId,
          cwd: body.cwd || "",
          text,
          images: Array.isArray(body.images) ? body.images : [],
          model: body.model || "",
          effort: body.effort || "",
          permissionMode: body.permissionMode || "",
          steer: Boolean(body.steer),
          expectedTurnId: body.expectedTurnId || "",
          runMode: body.runMode || "normal",
          goalMode: Boolean(body.goalMode),
          writerConflictPolicy: body.writerConflictPolicy || "reject",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue" && request.method === "GET") {
        const threadId = url.searchParams.get("id") || "";
        context.threadId = threadId;
        sendJson(response, 200, {
          threadId,
          items: await hub.listQueuedTurns(threadId),
        }, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue/entry" && request.method === "GET") {
        const threadId = url.searchParams.get("threadId") || "";
        const entryId = url.searchParams.get("id") || "";
        context.threadId = threadId;
        const result = await hub.getQueuedTurnEntry(threadId, entryId);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.queueTurn({
          threadId: body.threadId,
          text: String(body.text ?? body.prompt ?? ""),
          images: Array.isArray(body.images) ? body.images : [],
          model: body.model || "",
          effort: body.effort || "",
          permissionMode: body.permissionMode || "workspace",
          goalMode: Boolean(body.goalMode),
          preferNative: Boolean(body.preferNative),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue/update" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.updateQueuedTurn(body.threadId, body.id, {
          ...(Object.hasOwn(body, "text") || Object.hasOwn(body, "prompt")
            ? { text: String(body.text ?? body.prompt ?? "") }
            : {}),
          ...(Object.hasOwn(body, "images") ? { images: Array.isArray(body.images) ? body.images : [] } : {}),
          ...(Object.hasOwn(body, "model") ? { model: body.model || "" } : {}),
          ...(Object.hasOwn(body, "effort") ? { effort: body.effort || "" } : {}),
          ...(Object.hasOwn(body, "permissionMode") ? { permissionMode: body.permissionMode || "workspace" } : {}),
          ...(Object.hasOwn(body, "goalMode") ? { goalMode: Boolean(body.goalMode) } : {}),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue/cancel" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.cancelQueuedTurn(body.threadId, body.id);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/queue/steer" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.steerQueuedTurn(body.threadId, body.id, {
          expectedTurnId: body.expectedTurnId || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/goal" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.setGoalMode(body.threadId, {
          enabled: body.enabled !== false,
          maxTurns: body.maxTurns,
          model: body.model || "",
          effort: body.effort || "",
          permissionMode: body.permissionMode || "workspace",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/interrupt" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.interrupt({
          threadId: body.threadId,
          turnId: body.turnId || "",
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/settings" && request.method === "GET") {
        sendJson(response, 200, { settings: hub.getSettings() }, { requestId });
        return;
      }

      if (pathname === "/api/settings" && request.method === "POST") {
        const body = await readJsonBody(request);
        const settings = await hub.setSettings(body || {});
        sendJson(response, 200, { ok: true, settings }, { requestId });
        return;
      }

      if (pathname === "/api/notifications/config" && request.method === "GET") {
        sendJson(response, 200, {
          config: notificationService.getPublicConfig(),
          recentNotices: notificationService.listRecent({ limit: 15 }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/notifications/config" && request.method === "POST") {
        const body = await readJsonBody(request);
        const config = await notificationService.updateConfig(body || {});
        broadcastSse("notification_config_updated", { config });
        sendJson(response, 200, { ok: true, config }, { requestId });
        return;
      }

      if (pathname === "/api/notifications/test" && request.method === "POST") {
        const body = await readJsonBody(request).catch(() => ({}));
        const result = await notificationService.sendTestNotification({
          testWebhook: Boolean(body?.testWebhook),
          webhookOverride: body?.webhook || null,
        });
        sendJson(response, 200, {
          ...result,
          config: notificationService.getPublicConfig(),
        }, { requestId });
        return;
      }

      if (pathname === "/api/notifications/history" && request.method === "GET") {
        const since = Number(url.searchParams.get("since") || 0);
        const limit = Number(url.searchParams.get("limit") || 20);
        sendJson(response, 200, {
          notices: notificationService.listRecent({ since, limit }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/wechat/inbox" && request.method === "GET") {
        sendJson(response, 200, {
          ok: true,
          config: wechatImportService.getPublicConfig(),
          items: wechatImportService.listItems(),
        }, { requestId });
        return;
      }

      if (pathname === "/api/wechat/config" && request.method === "POST") {
        const body = await readJsonBody(request).catch(() => ({}));
        const config = await wechatImportService.updateConfig(body || {});
        broadcastSse("wechat_inbox_config", { config });
        sendJson(response, 200, { ok: true, config }, { requestId });
        return;
      }

      if (pathname === "/api/wechat/inbox/ack" && request.method === "POST") {
        const body = await readJsonBody(request).catch(() => ({}));
        const res = await wechatImportService.ackInbox({
          action: String(body?.action || "imported").trim(),
          id: String(body?.id || "").trim(),
        });
        sendJson(response, 200, res, { requestId });
        return;
      }

      if (pathname === "/api/wechat/file" && request.method === "GET") {
        const batchId = url.searchParams.get("batch") || "";
        const fileName = url.searchParams.get("name") || "";
        const info = await wechatImportService.resolveInboxFile(batchId, fileName);
        const mime = lookupFileMimeType(info.name);
        response.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": info.size,
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        });
        createReadStream(info.path).pipe(response);
        return;
      }

      if (pathname === "/api/wechat/capture" && request.method === "POST") {
        const body = await readJsonBody(request).catch(() => ({}));
        const result = await wechatImportService.captureFromDesktop({
          mode: "transfer",
          captureScreenshots: body?.captureScreenshots,
          recentCount: body?.recentCount,
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/name" && request.method === "POST") {
        const body = await readJsonBody(request);
        const rawSource = String(body.source || "user").trim().toLowerCase();
        const source = rawSource === "agent" || rawSource === "domain" ? rawSource : "user";
        const action = String(body.action || "set").trim().toLowerCase() === "append" ? "append" : "set";
        if (source === "agent" && hub.getSettings().agentAutoTitle === false) {
          sendJson(response, 200, { ok: true, skipped: true, reason: "agent_auto_title_disabled" }, { requestId });
          return;
        }
        let threadId = String(body.threadId || "").trim();
        const rawId = String(body.rawId || "").trim();
        if (!threadId || !threadId.includes(":")) {
          threadId = await hub.resolveCompositeThreadId({
            rawId: rawId || threadId,
            provider: body.provider || "",
            cwd: body.cwd || "",
          });
        }
        context.threadId = threadId;
        const result = await hub.renameThread(threadId, body.name, {
          source,
          action,
          suffix: body.suffix || "",
          lock: Boolean(body.lock),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (["/api/thread/fork", "/api/thread/continue"].includes(pathname) && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.forkThread({
          threadId: body.threadId,
          targetProvider: body.targetProvider || "",
          targetProfileId: body.targetProfileId || "",
          model: body.model || "",
          effort: body.effort || "",
          ...(body.upToTurnIndex !== undefined && body.upToTurnIndex !== null ? { upToTurnIndex: Number(body.upToTurnIndex) } : {}),
          ...(body.upToTurnId ? { upToTurnId: String(body.upToTurnId) } : {}),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/pin" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.pinThread(body.threadId, body.pinned !== false);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/followup" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const nextFollowUp = body.followUp !== false;
        const hasNote = Object.hasOwn(body, "note") && body.note !== undefined && body.note !== null;
        const autoSummarize = nextFollowUp && !hasNote && body.autoSummarize !== false;
        const summarizeImpl = autoSummarize
          ? async ({ thread, signal }) => {
              const ctx = buildFollowUpContextFromThread(thread);
              if (typeof followUpSummarizeImpl === "function") {
                const custom = await followUpSummarizeImpl({ thread, context: ctx, signal });
                if (custom) return custom;
              }
              const llmSummary = await overviewService?.assistant?.llm?.summarizeFollowUp?.({
                ...ctx,
                background: true,
                signal,
              }).catch(() => null);
              if (llmSummary) return llmSummary;
              return extractHeuristicFollowUpNote(ctx);
            }
          : null;
        const result = await hub.setFollowUp(body.threadId, {
          followUp: nextFollowUp,
          ...(hasNote ? { note: body.note } : {}),
          autoSummarize,
          summarizeImpl,
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/archive" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.archiveThread(body.threadId, body.archived !== false);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/thread/unarchive" && request.method === "POST") {
        const body = await readJsonBody(request);
        context.threadId = body.threadId || "";
        const result = await hub.archiveThread(body.threadId, false);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/threads/archive" && request.method === "POST") {
        const body = await readJsonBody(request);
        const threadIds = Array.isArray(body.threadIds)
          ? body.threadIds
          : (body.threadId ? [body.threadId] : []);
        const result = await hub.archiveThreads(threadIds, body.archived !== false);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if ((pathname === "/api/approval" || pathname === "/api/server-request") && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await hub.respondToRequest(body.requestId, body);
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/voice/tts" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await voiceService.synthesizeSpeech({
          text: body.text || "",
          voice: body.voice || undefined,
          callId: body.callId || "",
          utteranceId: body.utteranceId || "",
          source: body.source || "notice",
          priority: body.priority || "normal",
          preferOffline: Boolean(body.preferOffline),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/voice/transcribe" && request.method === "POST") {
        const body = await readJsonBody(request);
        const audioBase64 = String(body.audioBase64 || "").trim();
        if (!audioBase64) {
          sendJson(response, 400, { error: { message: "未收到音频数据" } }, { requestId });
          return;
        }
        const result = await voiceService.transcribeAudio({
          audioBase64,
          audioMimeType: body.audioMimeType || "audio/wav",
          language: body.language || "zh",
          promptHints: await voiceService.getAsrPromptHints(),
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/events" && request.method === "GET") {
        let clientClosed = false;
        request.on("close", () => {
          clientClosed = true;
          sseClients.delete(response);
        });
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        });
        const remoteSnap = bridge.statusSnapshot();
        const initial = {
          bootId,
          instanceId: identity.instanceId,
          label: identity.label,
          pendingRequests: hub.allPendingRequests(),
          pendingHumanVerifications: humanVerify.listPending(),
          queuedTurns: hub.allQueuedTurns(),
          telemetry: await hub.getTelemetry().catch(() => null),
          remote: canManageRemote ? remoteSnap : { ...remoteSnap, pairUrl: "" },
          tunnel: quickTunnel.statusSnapshot({ includeSecrets: canManageRemote }),
          lan: getLanStatusSnapshot({ sameLan }),
          update: updateService.statusSnapshot(),
          notifications: notificationService.getPublicConfig(),
        };
        if (clientClosed || response.writableEnded) return;
        response.write(`retry: 2000\n\nevent: ready\ndata: ${JSON.stringify(initial)}\n\n`);
        sseClients.add(response);
        return;
      }

      if (pathname === "/api/tunnel" && request.method === "GET") {
        const status = await quickTunnel.status({
          includeQr: canManageRemote,
          includeSecrets: canManageRemote,
        });
        sendJson(response, 200, { ...status, canManage: canManageRemote }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/start" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台开启或管理隧道" } }, { requestId });
          return;
        }
        await readJsonBody(request);
        const status = await quickTunnel.start();
        sendJson(response, 200, { ...status, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/stop" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台开启或管理隧道" } }, { requestId });
          return;
        }
        await readJsonBody(request);
        const status = await quickTunnel.stop();
        sendJson(response, 200, { ...status, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/rotate" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台开启或管理隧道" } }, { requestId });
          return;
        }
        await readJsonBody(request);
        const status = await quickTunnel.rotate();
        const fixedTunnel = await tailscaleFunnel.status({ includeQr: true, includeSecrets: true });
        sendJson(response, 200, { ...status, fixedTunnel, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/fixed-pair" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台配置固定链接配对" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        await tunnelAuth.setFixedPublicUrl(body.publicUrl || "");
        const fixedTunnel = await tailscaleFunnel.status({ includeQr: true, includeSecrets: true });
        sendJson(response, 200, { ...fixedTunnel, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/tailscale/start" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台开启或管理隧道" } }, { requestId });
          return;
        }
        await readJsonBody(request);
        const fixedTunnel = await tailscaleFunnel.start();
        sendJson(response, 200, { ...fixedTunnel, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/tunnel/tailscale/stop" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台开启或管理隧道" } }, { requestId });
          return;
        }
        await readJsonBody(request);
        const fixedTunnel = await tailscaleFunnel.stop();
        sendJson(response, 200, { ...fixedTunnel, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/remote" && request.method === "GET") {
        const status = await bridge.status({ includeQr: canManageRemote });
        if (!canManageRemote) {
          status.pairUrl = "";
          delete status.qrDataUrl;
        }
        const [tunnel, fixedTunnel] = await Promise.all([
          quickTunnel.status({
            includeQr: canManageRemote,
            includeSecrets: canManageRemote,
          }),
          canManageRemote
            ? tailscaleFunnel.status({ includeQr: true, includeSecrets: true })
            : Promise.resolve({ fixedPublicUrl: "", pairUrl: "" }),
        ]);
        sendJson(response, 200, {
          ...status,
          canManage: canManageRemote,
          tunnel: { ...tunnel, canManage: canManageRemote },
          fixedTunnel: { ...fixedTunnel, canManage: canManageRemote },
          lan: getLanStatusSnapshot({ sameLan }),
        }, { requestId });
        return;
      }

      if (pathname === "/api/remote/lan-switch" && request.method === "POST") {
        const body = await readJsonBody(request);
        const normalizedFallback = normalizeFallbackUrl(body.fallbackUrl);
        if (normalizedFallback) {
          lastKnownRemoteFallbackUrl = normalizedFallback;
        }
        const lan = getLanStatusSnapshot({ sameLan });
        if (!lan.enabled || !lan.primaryUrl) {
          sendJson(response, 409, {
            error: {
              code: "lan_unavailable",
              message: !lan.enabled
                ? "当前服务仅监听本机回环地址，请以 HOST=0.0.0.0 或重启后台服务后再试"
                : "未检测到可用的局域网 IPv4 地址",
            },
          }, { requestId });
          return;
        }
        if (!tunnelAuth.browserToken) await tunnelAuth.load();
        const threadId = String(body.threadId || "").trim();
        const threadSuffix = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
        const connectUrl = `${lan.primaryUrl}/connect/${encodeURIComponent(tunnelAuth.browserToken)}${threadSuffix}`;
        sendJson(response, 200, {
          ok: true,
          lan,
          connectUrl,
        }, { requestId });
        return;
      }

      if (pathname === "/api/remote/pair" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台修改远程中继配对" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const status = await bridge.pair(body);
        sendJson(response, 200, { ...status, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/remote/unpair" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台修改远程中继配对" } }, { requestId });
          return;
        }
        const status = await bridge.unpair();
        await rotateLanAppEpoch();
        sendJson(response, 200, { ...status, canManage: true }, { requestId });
        return;
      }

      if (pathname === "/api/apps" && request.method === "GET") {
        const rawApps = await listLocalApps(appsDir, { instanceId: identity.instanceId });
        const apps = await Promise.all(rawApps.map(async (app) => {
          let nativeAppAvailable = false;
          if (canManageRemote && app.desktopApp) {
            const detected = detectLocalAppImpl
              ? await detectLocalAppImpl(app)
              : await detectInstalledDesktopApp(app.desktopApp, { env });
            nativeAppAvailable = Boolean(typeof detected === "boolean" ? detected : detected?.installed);
          }
          return serializeLocalAppForClient(app, { nativeAppAvailable });
        }));
        sendJson(response, 200, { apps }, { requestId });
        return;
      }

      if (pathname === "/api/apps/open" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "LOCAL_ONLY", message: "仅支持在本机控制台打开桌面应用" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const appId = String(body?.appId || "").trim();
        const apps = await listLocalApps(appsDir, { instanceId: identity.instanceId });
        const app = apps.find((item) => item.id === appId);
        if (!app) {
          sendJson(response, 404, { error: { code: "not_found", message: "未找到对应的本机扩展" } }, { requestId });
          return;
        }
        if (!app.desktopApp) {
          sendJson(response, 200, { ok: true, launched: false, mode: "web", reason: "not_configured", appId: app.id }, { requestId });
          return;
        }
        const result = openLocalAppImpl
          ? await openLocalAppImpl(app)
          : await launchLocalDesktopApp(app, { env });
        const launched = Boolean(result === true || result?.launched);
        sendJson(response, 200, {
          ok: true,
          launched,
          mode: launched ? "native" : "web",
          reason: launched ? "" : String(result?.reason || "not_installed"),
          appId: app.id,
        }, { requestId });
        return;
      }

      if (pathname === "/api/remote/app-shares" && request.method === "GET") {
        if (!canManageRemote) {
          sendJson(response, 200, { ok: true, canManage: false, shares: [] }, { requestId });
          return;
        }
        const shares = await bridge.listAppShares({ includeSecrets: true });
        sendJson(response, 200, { ok: true, canManage: true, shares }, { requestId });
        return;
      }

      if (pathname === "/api/remote/app-shares" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台管理扩展分享链接" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const appId = String(body?.appId || "").trim();
        const apps = await listLocalApps(appsDir, { instanceId: identity.instanceId });
        if (!apps.some((item) => item.id === appId)) {
          sendJson(response, 404, { error: { code: "not_found", message: "未找到对应的本机扩展" } }, { requestId });
          return;
        }
        const share = await bridge.createAppShare({
          appId,
          label: body?.label,
          readOnly: Boolean(body?.readOnly),
        });
        sendJson(response, 201, { ok: true, share }, { requestId });
        return;
      }

      if (pathname === "/api/remote/app-shares/revoke" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台管理扩展分享链接" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const result = await bridge.revokeAppShare({ shareId: body?.shareId });
        await rotateLanAppEpoch(result?.appId || "");
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/update" && request.method === "GET") {
        sendJson(response, 200, updateService.statusSnapshot(), { requestId });
        return;
      }

      if (pathname === "/api/update/check" && request.method === "POST") {
        await readJsonBody(request);
        const status = await updateService.checkForUpdates({ silent: false });
        sendJson(response, 200, status, { requestId });
        return;
      }

      if (pathname === "/api/update/config" && request.method === "POST") {
        const body = await readJsonBody(request);
        const status = await updateService.configure(body);
        sendJson(response, 200, status, { requestId });
        return;
      }

      if (pathname === "/api/update/apply" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await updateService.applyUpdate({ reason: body?.reason || "manual" });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/update/restart" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await updateService.restartService({ reason: body?.reason || "manual" });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/update/desktop" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await updateService.applyDesktopUpdate({
          reason: body?.reason || "manual",
          relaunchIfRunning: body?.relaunchIfRunning !== false,
          openAfterBuild: typeof body?.openAfterBuild === "boolean" ? body.openAfterBuild : undefined,
        });
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/automations" && request.method === "GET") {
        const snapshot = await automationScheduler.getSnapshot();
        sendJson(response, 200, snapshot, { requestId });
        return;
      }

      if (pathname === "/api/automations/toggle" && request.method === "POST") {
        const body = await readJsonBody(request);
        const snapshot = await automationScheduler.configure({
          ...(typeof body?.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(body?.taskKey ? { taskKey: body.taskKey } : {}),
          ...(typeof body?.managed === "boolean" ? { managed: body.managed } : {}),
        });
        sendJson(response, 200, snapshot, { requestId });
        return;
      }

      if (pathname === "/api/automations/run" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await automationScheduler.runNow(body?.taskKey || "");
        sendJson(response, 200, result, { requestId });
        return;
      }

      if (pathname === "/api/automations/custom" && request.method === "POST") {
        const body = await readJsonBody(request);
        const snapshot = await automationScheduler.saveCustomTask(body || {});
        sendJson(response, 200, snapshot, { requestId });
        return;
      }

      if (pathname === "/api/automations/delete" && request.method === "POST") {
        const body = await readJsonBody(request);
        const snapshot = await automationScheduler.deleteTask(body?.taskKey || body?.id || "");
        sendJson(response, 200, snapshot, { requestId });
        return;
      }

      if (pathname === "/api/human-verify" && request.method === "GET") {
        sendJson(response, 200, { ok: true, items: humanVerify.listPending() }, { requestId });
        return;
      }

      if (pathname === "/api/human-verify" && request.method === "POST") {
        if (!canManageRemote) {
          sendJson(response, 403, { error: { code: "forbidden", message: "仅限在本机控制台发起动态验证" } }, { requestId });
          return;
        }
        const body = await readJsonBody(request);
        const created = await humanVerify.create(body);
        if (body.wait === false) {
          sendJson(response, 200, { ok: true, item: created.item }, { requestId });
          return;
        }
        let finished = false;
        const onClientDisconnect = () => {
          if (finished || response.writableFinished || body.keepAliveOnDisconnect === true) return;
          humanVerify.cancel(created.item.id, { reason: "disconnected" });
        };
        request.on("aborted", onClientDisconnect);
        response.on("close", onClientDisconnect);
        const outcome = await created.wait();
        finished = true;
        request.off("aborted", onClientDisconnect);
        response.off("close", onClientDisconnect);
        if (!response.writableEnded && !response.destroyed) {
          sendJson(response, 200, outcome, { requestId });
        }
        return;
      }

      const hvActionMatch = pathname.match(/^\/api\/human-verify\/([^/]+)(?:\/(submit|cancel|refresh))?\/?$/);
      if (hvActionMatch) {
        const hvId = decodeURIComponent(hvActionMatch[1]);
        const hvAction = hvActionMatch[2] || "";
        if (!hvAction && request.method === "GET") {
          const item = humanVerify.get(hvId);
          if (!item) {
            sendJson(response, 404, { error: { code: "not_found", message: "验证请求不存在或已结束" } }, { requestId });
            return;
          }
          sendJson(response, 200, { ok: true, item }, { requestId });
          return;
        }
        if (hvAction === "submit" && request.method === "POST") {
          const body = await readJsonBody(request);
          const result = humanVerify.submit(hvId, {
            value: body.value,
            values: body.values,
            submittedBy: body.submittedBy || (canManageRemote ? "web" : "remote"),
          });
          sendJson(response, 200, result, { requestId });
          return;
        }
        if (hvAction === "cancel" && request.method === "POST") {
          const body = await readJsonBody(request);
          const result = humanVerify.cancel(hvId, {
            reason: body.reason || "cancelled",
            submittedBy: body.submittedBy || (canManageRemote ? "web" : "remote"),
          });
          sendJson(response, 200, result, { requestId });
          return;
        }
        if (hvAction === "refresh" && request.method === "POST") {
          await readJsonBody(request);
          const item = await humanVerify.refresh(hvId);
          sendJson(response, 200, { ok: true, item }, { requestId });
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        sendJson(response, 404, { error: { message: "API 路由不存在" } }, { requestId });
        return;
      }

      if (request.method === "GET" || request.method === "HEAD") {
        await serveStaticFile(response, request.url || pathname, publicDir, request);
        return;
      }

      sendJson(response, 405, { error: { message: "不支持的请求方法" } }, { requestId });
    } catch (error) {
      logRequestError(context, error, {
        ...(writeErrorLog ? { write: writeErrorLog } : {}),
      });
      sendJson(response, Number(error?.status) || 500, {
        error: {
          code: error?.code || null,
          message: error?.message || "Agent Control 服务处理失败",
        },
      }, { requestId });
    }
  });

  const usagePing = createUsagePing({
    dataDir,
    instanceId: identity.instanceId,
    env,
    disabled: disableTelemetry,
  });

  const isTestEnv = Boolean(
    env?.NODE_ENV === "test"
    || env?.NODE_TEST_CONTEXT
    || process.env?.NODE_TEST_CONTEXT
    || process.execArgv?.some((arg) => arg.includes("--test")),
  );
  let weeklyMemoryTimer = null;
  let weeklyMemoryStartupTimer = null;
  let weeklyCompactRunning = false;
  const runWeeklyMemoryMaintenance = async () => {
    if (weeklyCompactRunning || env.AGENT_CONTROL_DISABLE_AUTOMATIONS || isTestEnv) return;
    if (hub.getSettings().sharedMemoryEnabled === false) return;
    const memCfg = await readMemoryConfig(dataDir).catch(() => ({}));
    if (!memCfg.weeklyCompactEnabled) return;
    const lastMs = memCfg.lastWeeklyCompactAt ? Date.parse(memCfg.lastWeeklyCompactAt) : 0;
    if (Number.isFinite(lastMs) && lastMs > 0 && (Date.now() - lastMs) < 7 * 86400 * 1000) return;
    weeklyCompactRunning = true;
    try {
      const res = await overviewService.compactMemoryVault({ apply: true, includeSemantic: true });
      const attempted = Array.isArray(res?.semantic) ? res.semantic.length : 0;
      const errCount = Number(res?.semanticErrors) || 0;
      const allSemanticFailed = attempted > 0 && errCount >= attempted;
      if (res?.ok && !allSemanticFailed) {
        await writeMemoryConfig(dataDir, { lastWeeklyCompactAt: new Date().toISOString() }).catch(() => {});
      }
    } finally {
      weeklyCompactRunning = false;
    }
  };

  const closeResources = async () => {
    clearInterval(heartbeat);
    if (weeklyMemoryStartupTimer) {
      clearTimeout(weeklyMemoryStartupTimer);
      weeklyMemoryStartupTimer = null;
    }
    if (weeklyMemoryTimer) {
      clearInterval(weeklyMemoryTimer);
      weeklyMemoryTimer = null;
    }
    humanVerify.close();
    automationScheduler.close();
    updateService.close();
    usagePing.close();
    unsubscribeHub();
    for (const res of [...sseClients]) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    await Promise.allSettled([
      terminalService.closeAll(),
      quickTunnel.close(),
      bridge.close(),
      voiceService.close(),
      iqBenchService.close(),
      spritePhoneArchive.close(),
      hub.close(),
      taskStore?.flush?.(),
    ]);
    await leaseHandle?.release().catch(() => {});
    server.closeIdleConnections?.();
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  };
  closeServerResources = closeResources;

  return {
    server,
    hub,
    terminalService,
    taskStore,
    bridge,
    quickTunnel,
    tunnelAuth,
    updateService,
    overviewService,
    iqBenchService,
    humanVerify,
    usageAnalytics,
    identity,
    get port() {
      return actualPort;
    },
    get url() {
      return `http://${host}:${actualPort}`;
    },
    async start() {
      await new Promise((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(port, host, () => {
          server.off("error", rejectStart);
          const addr = server.address();
          actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolveStart();
        });
      });
      const loopbackHost = (host === "0.0.0.0" || host === "::" || host === "[::]") ? "127.0.0.1" : host;
      const localOrigin = `http://${loopbackHost}:${actualPort}`;
      quickTunnel.setTargetOrigin(localOrigin);
      tailscaleFunnel.setTargetOrigin(localOrigin);
      bridge.setTargetOrigin(localOrigin);
      humanVerify.setTargetOrigin(localOrigin);
      bridge.connect();
      if (!disableUpdateCheck) {
        updateService.start();
      }
      usagePing.start();
      if (!env.AGENT_CONTROL_DISABLE_AUTOMATIONS) {
        automationScheduler.start();
        if (!isTestEnv) {
          weeklyMemoryStartupTimer = setTimeout(() => {
            weeklyMemoryStartupTimer = null;
            void runWeeklyMemoryMaintenance().catch(() => {});
          }, 5 * 60 * 1000);
          weeklyMemoryStartupTimer.unref?.();
          weeklyMemoryTimer = setInterval(() => {
            void runWeeklyMemoryMaintenance().catch(() => {});
          }, 6 * 3600 * 1000);
          weeklyMemoryTimer.unref?.();
        }
      }
      hub.startSearchIndex?.();
      leaseHandle = await acquireRuntimeLease({
        dataDir,
        host,
        port: actualPort,
        instanceId: identity.instanceId,
        label: identity.label,
      });
      return this;
    },
    async close() {
      await closeResources();
    },
  };
}

const entryArg = process.argv[1] ? resolve(process.argv[1]) : "";
const entrySelf = resolve(fileURLToPath(import.meta.url));
const isMain = Boolean(
  entryArg
  && (process.platform === "win32" ? entryArg.toLowerCase() === entrySelf.toLowerCase() : entryArg === entrySelf),
);
if (isMain) {
  const TRANSIENT_ERROR_CODES = new Set([
    "EPIPE",
    "ECONNRESET",
    "ECONNABORTED",
    "ECANCELED",
    "ETIMEDOUT",
    "ERR_STREAM_PREMATURE_CLOSE",
    "ERR_STREAM_DESTROYED",
  ]);
  const lifecyclePath = process.env.AGENT_CONTROL_LIFECYCLE_LOG
    || resolve(defaultDataDir(process.env), "logs", "server-lifecycle.log");
  const logLifecycle = (event, level, error, detail) => {
    const message = error == null ? "" : redactLogText(error instanceof Error ? (error.stack || error.message) : error);
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      memoryBytes: process.memoryUsage(),
      ...(detail ? { detail: redactLogText(detail) } : {}),
      ...(message ? { message: message.slice(0, 24_000) } : {}),
    }) + "\n";
    try {
      mkdirSync(dirname(lifecyclePath), { recursive: true });
      const size = statSync(lifecyclePath, { throwIfNoEntry: false })?.size || 0;
      if (size + Buffer.byteLength(entry) > 5 * 1024 * 1024) {
        for (let history = 3; history >= 1; history -= 1) {
          const previous = history === 1 ? lifecyclePath : lifecyclePath + "." + (history - 1);
          if (statSync(previous, { throwIfNoEntry: false })) {
            renameSync(previous, lifecyclePath + "." + history);
          }
        }
      }
      appendFileSync(lifecyclePath, entry, { encoding: "utf8", flush: true, mode: 0o600 });
    } catch {
      // Retain the synchronous stderr copy if the lifecycle path is unavailable.
    }
    try { writeSync(2, entry); } catch {}
  };
  process.on("unhandledRejection", (reason) => {
    logLifecycle("unhandledRejection", "warn", reason);
  });
  process.on("uncaughtException", (err) => {
    const code = String(err?.code || "");
    const transient = TRANSIENT_ERROR_CODES.has(code);
    logLifecycle("uncaughtException", transient ? "warn" : "fatal", err, code);
    if (!transient) process.exit(1);
  });

  try {
    const tunnelToken = process.env.CLOUDFLARED_TUNNEL_TOKEN;
    delete process.env.CLOUDFLARED_TUNNEL_TOKEN;
    const control = await createAgentControlServer({ tunnelToken });
    await control.start();
    process.stdout.write(`Agent Control listening at ${control.url} (instance=${control.identity.instanceId})\n`);

    let shuttingDown = false;
    const shutdown = async (reason) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logLifecycle("shutdown", "info", null, reason);
      const timeout = setTimeout(() => {
        logLifecycle("shutdownTimeout", "fatal", null, reason);
        process.exit(1);
      }, 3_500);
      timeout.unref();
      try {
        await control.close();
        process.exit(0);
      } catch (err) {
        logLifecycle("shutdownError", "fatal", err, reason);
        process.exit(1);
      }
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    if (process.env.AGENT_CONTROL_DAEMON_CONTROL === "1") {
      const commands = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
      commands.on("line", (line) => {
        if (line.trim() === "shutdown") void shutdown("daemon-stop");
      });
      commands.on("close", () => void shutdown("daemon-stdin-closed"));
    }

    const autoTunnelFlag = String(process.env.AGENT_CONTROL_AUTO_TUNNEL || "").trim().toLowerCase();
    if (autoTunnelFlag === "1" || autoTunnelFlag === "true" || autoTunnelFlag === "yes") {
      const startAutoTunnelWithRetry = async () => {
        const retryDelays = [0, 5_000, 15_000, 30_000];
        for (let i = 0; i < retryDelays.length; i += 1) {
          if (retryDelays[i] > 0) {
            await new Promise((r) => setTimeout(r, retryDelays[i]));
          }
          if (shuttingDown) return;
          try {
            const st = await control.quickTunnel.start({ includeSecrets: false });
            if (st?.publicUrl) {
              return;
            }
          } catch (err) {
            process.stderr.write(`[Cantor][warn] Auto tunnel attempt ${i + 1} failed: ${err?.message || err}\n`);
          }
        }
      };
      void startAutoTunnelWithRetry();
    }

  } catch (err) {
    const port = process.env.PORT || "43310";
    const host = process.env.HOST || "127.0.0.1";
    let hint = "请检查下方错误详情与最近日志。";
    if (err?.code === "EADDRINUSE") {
      hint = `端口 ${port} 已被占用，可设置 PORT=43315 后重启服务。`;
    } else if (err?.code === "EACCES") {
      hint = `无权监听 ${host}:${port}（Windows 常见于 Hyper-V/WSL2 保留端口段），可改用 PORT=43315 重试。`;
    }
    logLifecycle("startupFailed", "fatal", err, hint);
    process.exit(1);
  }
}
