import { randomUUID } from "node:crypto";
import os from "node:os";
import { resolve } from "node:path";
import { formatCompositeThreadId } from "../composite-id.mjs";
import { isBypassPermissionMode, normalizePermissionMode } from "../permissions.mjs";
import { normalizePlatform, resolveUserHome } from "../platform.mjs";
import { cleanPreviewText, displayThreadTitle } from "../thread-display.mjs";
import {
  buildZCodeEnv,
  createZCodePermissionResponse,
  createZCodeUserInputResponse,
  normalizeZCodePermissionRequest,
  normalizeZCodeUserInputRequest,
  permissionModeFromZCodeMode,
  resolveZCodeLaunchSpec,
  ZCodeAppServerClient,
  zcodeModeFromPermissionMode,
} from "./zcode-app-server-client.mjs";
import {
  convertZCodeProtocolMessagesToTurns,
  DEFAULT_ZCODE_MODELS,
  formatZCodeModelOption,
  listZCodeSqliteSessions,
  parseZCodeModelId,
  readZCodeLocalConfigStatus,
  readZCodeSqliteThread,
  resolveZCodeHome,
} from "./zcode-history.mjs";

function formatAttachmentForZCode(raw, idx = 0) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const match = raw.match(/^data:([^;]+);base64,([\s\S]+)$/);
    if (!match) return null;
    const mimeType = match[1].trim().toLowerCase();
    return {
      kind: mimeType === "application/pdf" ? "pdf" : "image",
      filename: `attachment-${idx + 1}`,
      mimeType,
      dataBase64: match[2],
    };
  }
  if (typeof raw === "object") {
    const url = String(raw.dataUrl || raw.url || "").trim();
    const localPath = String(raw.localPath || raw.path || "").trim();
    const mimeType = String(raw.mimeType || raw.mime || "").trim().toLowerCase();
    const filename = String(raw.filename || raw.name || `attachment-${idx + 1}`).trim();
    if (url.startsWith("data:")) {
      const match = url.match(/^data:([^;]+);base64,([\s\S]+)$/);
      if (!match) return null;
      const detectedMime = match[1].trim().toLowerCase();
      return {
        kind: detectedMime === "application/pdf" ? "pdf" : "image",
        filename,
        mimeType: mimeType || detectedMime,
        dataBase64: match[2],
      };
    }
    if (raw.dataBase64) {
      return {
        kind: mimeType === "application/pdf" ? "pdf" : (raw.kind || "image"),
        filename,
        ...(mimeType ? { mimeType } : {}),
        dataBase64: String(raw.dataBase64),
      };
    }
    if (localPath) {
      const kind = mimeType === "application/pdf"
        ? "pdf"
        : (mimeType.startsWith("image/") ? "image" : (mimeType.startsWith("video/") ? "video" : "file"));
      return {
        kind,
        filename,
        ...(mimeType ? { mimeType } : {}),
        localPath,
      };
    }
  }
  return null;
}

function mapTurnUsage(rawUsage, tokenCount = 0) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return tokenCount > 0 ? { outputTokens: Number(tokenCount) || 0 } : null;
  }
  const inputTokens = rawUsage.inputTokens ?? rawUsage.input_tokens ?? rawUsage.input;
  const outputTokens = rawUsage.outputTokens ?? rawUsage.output_tokens ?? rawUsage.output;
  const reasoningTokens = rawUsage.reasoningTokens ?? rawUsage.reasoning_tokens ?? rawUsage.reasoning;
  const cachedInputTokens = rawUsage.cachedInputTokens ?? rawUsage.cache_read_input_tokens ?? rawUsage.cacheReadTokens ?? rawUsage.cache?.read;
  const out = {};
  if (Number.isFinite(Number(inputTokens))) out.inputTokens = Number(inputTokens);
  if (Number.isFinite(Number(outputTokens))) out.outputTokens = Number(outputTokens);
  if (Number.isFinite(Number(reasoningTokens))) out.reasoningTokens = Number(reasoningTokens);
  if (Number.isFinite(Number(cachedInputTokens))) out.cachedInputTokens = Number(cachedInputTokens);
  return Object.keys(out).length ? out : null;
}

function serializeToolOutput(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

export class ZCodeProvider {
  id = "zcode";
  label = "ZCode";
  #env;
  #platform;
  #onEvent;
  #onServerRequest;
  #client = null;
  #clientReadyPromise = null;
  #subscribedSessions = new Set();
  #threads = new Map();
  #active = new Map();
  #starting = new Set();
  #pendingRequests = new Map();
  #cachedModels = DEFAULT_ZCODE_MODELS.map((m) => ({ ...m }));
  #hasLiveModels = false;
  #defaultModelId = DEFAULT_ZCODE_MODELS[0].id;
  #profiles = [];

  constructor({
    env = process.env,
    platform = process.platform,
    onEvent = () => {},
    onServerRequest = () => {},
  } = {}) {
    this.#env = env;
    this.#platform = normalizePlatform(platform);
    this.setCallbacks({ onEvent, onServerRequest });
  }

  setCallbacks({ onEvent, onServerRequest } = {}) {
    if (onEvent) this.#onEvent = onEvent;
    if (onServerRequest) this.#onServerRequest = onServerRequest;
  }

  #zcodeHome() {
    return resolveZCodeHome(this.#env, this.#platform);
  }

  #launchSpec() {
    return resolveZCodeLaunchSpec({ env: this.#env, platform: this.#platform });
  }

  async refreshProfiles() {
    const zcodeHome = this.#zcodeHome();
    const spec = this.#launchSpec();
    const status = await readZCodeLocalConfigStatus(zcodeHome, spec?.builtinConfigPath || "");
    if (!this.#hasLiveModels && Array.isArray(status.models) && status.models.length) {
      this.#cachedModels = status.models.map((m) => ({ ...m }));
    }
    if (status.defaultModelId) {
      this.#defaultModelId = status.defaultModelId;
    }
    const label = spec?.kind === "bundled-script" ? "ZCode 桌面端" : "ZCode CLI";
    this.#profiles = [{
      id: "default",
      provider: "zcode",
      label,
      home: zcodeHome,
      executable: spec?.entrypoint || null,
      launchKind: spec?.kind || "",
      installed: Boolean(spec),
      online: Boolean(spec && status.signedIn),
      authenticated: Boolean(status.signedIn),
      needsLogin: Boolean(spec && !status.signedIn),
      account: {
        signedIn: Boolean(status.signedIn),
        label: status.accountLabel,
      },
    }];
    return this.#profiles.map((p) => ({ ...p }));
  }

  async listProfiles() {
    if (!this.#profiles.length) return this.refreshProfiles();
    return this.#profiles.map((p) => ({ ...p }));
  }

  #assertProfileId(profileId = "default") {
    const clean = String(profileId || "default").trim() || "default";
    if (clean !== "default") {
      throw Object.assign(new Error(`未知的 ZCode 实例：${clean}`), { status: 404 });
    }
    return clean;
  }

  async listModels(profileId = "default") {
    this.#assertProfileId(profileId);
    if (!this.#hasLiveModels) {
      const zcodeHome = this.#zcodeHome();
      const spec = this.#launchSpec();
      const status = await readZCodeLocalConfigStatus(zcodeHome, spec?.builtinConfigPath || "");
      if (Array.isArray(status.models) && status.models.length) {
        this.#cachedModels = status.models.map((m) => ({ ...m }));
      }
      if (status.defaultModelId) {
        this.#defaultModelId = status.defaultModelId;
      }
    }
    return this.#cachedModels.map((item) => ({ ...item, profileId: "default" }));
  }

  #hydrateModelsFromSnapshot(snapshot) {
    const available = snapshot?.settings?.model?.available;
    if (!Array.isArray(available) || !available.length) return;
    const normalized = [];
    const seen = new Set();
    for (let i = 0; i < available.length; i += 1) {
      const formatted = formatZCodeModelOption(available[i], i === 0);
      if (!formatted || seen.has(formatted.id)) continue;
      seen.add(formatted.id);
      normalized.push(formatted);
    }
    if (normalized.length) {
      this.#cachedModels = normalized;
      this.#hasLiveModels = true;
    }
  }

  #emit(type, rawId, payload = {}) {
    this.#onEvent({
      type,
      provider: "zcode",
      profileId: "default",
      rawId,
      threadId: formatCompositeThreadId("zcode", "default", rawId),
      ...payload,
    });
  }

  #decorateThread(rawThread, includeTurns = false) {
    const rawId = String(rawThread.rawId || rawThread.id || "").trim();
    const active = this.#active.get(rawId);
    const { turns, ...rest } = rawThread;
    const profileLabel = this.#profiles[0]?.label || "ZCode CLI";
    const isLive = Boolean(active);
    const title = displayThreadTitle({
      ...rawThread,
      name: rawThread.name || rawThread.upstreamTitle || "",
      preview: rawThread.preview || "",
    });
    return {
      ...rest,
      id: formatCompositeThreadId("zcode", "default", rawId),
      rawId,
      provider: "zcode",
      providerLabel: "ZCode",
      profileId: "default",
      profileLabel,
      title,
      cwd: rawThread.cwd || resolveUserHome(this.#env, this.#platform, os.homedir()),
      model: rawThread.model || this.#defaultModelId || DEFAULT_ZCODE_MODELS[0].id,
      reasoningEffort: rawThread.reasoningEffort || "",
      permissionMode: rawThread.permissionMode || "workspace",
      live: isLive,
      hasActiveTurn: isLive,
      ...(includeTurns ? { turns: Array.isArray(turns) ? turns : [] } : {}),
    };
  }

  async #ensureClient() {
    if (this.#client?.isConnected) return this.#client;
    if (this.#clientReadyPromise) return this.#clientReadyPromise;

    this.#clientReadyPromise = (async () => {
      const spec = this.#launchSpec();
      if (!spec) {
        throw Object.assign(new Error("未检测到 ZCode CLI 或桌面端内嵌运行时，请先安装 ZCode 后登录"), {
          status: 503,
          code: "zcode_not_installed",
        });
      }
      const client = new ZCodeAppServerClient({
        command: spec.command,
        baseArgs: spec.args,
        builtinConfigPath: spec.builtinConfigPath,
        env: this.#env,
        cwd: resolveUserHome(this.#env, this.#platform, os.homedir()),
        platform: this.#platform,
      });

      client.on("sessionEvent", (params) => this.#handleSessionEvent(params));
      client.on("stateUpdated", (params) => this.#handleStateUpdated(params));
      client.on("serverRequest", (msg) => this.#handleServerRequest(msg));
      client.once("close", ({ error } = {}) => {
        if (this.#client === client) {
          this.#client = null;
          this.#subscribedSessions.clear();
        }
        for (const [rawId] of [...this.#active.entries()]) {
          void this.#finishTurn(rawId, {
            status: "failed",
            error: error || new Error("ZCode 客户端连接已断开"),
          });
        }
      });

      await client.ensureReady();
      this.#client = client;
      return client;
    })();

    try {
      return await this.#clientReadyPromise;
    } finally {
      this.#clientReadyPromise = null;
    }
  }

  #advanceSegmentIfNeeded(active) {
    const turnId = active.turn.id;
    const prefixText = `${turnId}:agent:${active.segment}`;
    const prefixThought = `${turnId}:thought:${active.segment}`;
    const hasCurrent = active.turn.items.some((it) => it.id === prefixText || it.id === prefixThought);
    if (hasCurrent) {
      active.segment += 1;
    }
  }

  #handleSessionEvent(params = {}) {
    const rawId = String(params?.sessionId || "").trim();
    const active = this.#active.get(rawId);
    if (!active) return;

    const eventType = String(params?.type || "").trim();
    const payload = params?.payload && typeof params.payload === "object" ? params.payload : {};
    active.seq += 1;

    if (eventType === "turn.started") {
      active.phase = "ZCode 思考中…";
      return;
    }

    if (eventType === "model.streaming") {
      const kind = String(payload.kind || "").trim();
      if (kind === "text_delta" || kind === "reasoning_delta") {
        const delta = String(payload.delta || "");
        if (!delta) return;
        const thought = kind === "reasoning_delta";
        const itemId = `${active.turn.id}:${thought ? "thought" : "agent"}:${active.segment}`;
        let item = active.turn.items.find((entry) => entry.id === itemId);
        if (!item) {
          item = { id: itemId, type: thought ? "reasoning" : "agentMessage", text: "" };
          active.turn.items.push(item);
        }
        item.text += delta;
        if (thought) {
          active.thought += delta;
          active.phase = "ZCode 思考中…";
        } else {
          active.text += delta;
          active.phase = "ZCode 回复中…";
        }
        this.#emit("stream_delta", rawId, {
          turnId: active.turn.id,
          itemId,
          kind: thought ? "reasoning" : "text",
          delta,
        });
        return;
      }

      if (kind === "tool_input_start" || kind === "tool_call") {
        this.#advanceSegmentIfNeeded(active);
        const callId = String(payload.toolCallId || payload.partId || `ztool-${active.seq}`);
        const toolName = String(payload.toolName || "ZCode 工具").trim();
        let item = active.turn.items.find((entry) => entry.id === callId);
        if (!item) {
          item = {
            id: callId,
            type: "mcpToolCall",
            server: "zcode",
            tool: toolName,
            status: "inProgress",
            ...(payload.input !== undefined ? { arguments: payload.input } : {}),
          };
          active.turn.items.push(item);
        } else if (payload.input !== undefined) {
          item.arguments = payload.input;
        }
        active.phase = `正在调用 ${toolName}`;
        this.#emit("acp_tool_update", rawId, {
          turnId: active.turn.id,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: callId,
            title: toolName,
            kind: toolName,
            status: "inProgress",
          },
        });
      }
      return;
    }

    if (eventType === "tool.updated") {
      const kind = String(payload.kind || "").trim();
      const callId = String(payload.toolCallId || `ztool-${active.seq}`);
      const toolName = String(payload.toolName || "ZCode 工具").trim();
      let item = active.turn.items.find((entry) => entry.id === callId);
      if (kind === "scheduled" || kind === "started") {
        if (!item) {
          this.#advanceSegmentIfNeeded(active);
          item = {
            id: callId,
            type: "mcpToolCall",
            server: "zcode",
            tool: toolName,
            status: "inProgress",
            ...(payload.input !== undefined ? { arguments: payload.input } : {}),
          };
          active.turn.items.push(item);
        } else {
          item.status = "inProgress";
          if (payload.input !== undefined) item.arguments = payload.input;
        }
        active.phase = `正在执行 ${toolName}`;
        this.#emit("acp_tool_update", rawId, {
          turnId: active.turn.id,
          update: {
            sessionUpdate: kind === "scheduled" ? "tool_call" : "tool_call_update",
            toolCallId: callId,
            title: toolName,
            kind: toolName,
            status: "inProgress",
          },
        });
      } else if (kind === "progress") {
        const progressText = serializeToolOutput(payload.outputTail || payload.stdoutTail || payload.status || "");
        active.phase = `正在执行 ${toolName}`;
        this.#emit("acp_tool_update", rawId, {
          turnId: active.turn.id,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            title: toolName,
            status: progressText || "inProgress",
          },
        });
      } else if (kind === "result") {
        if (!item) {
          this.#advanceSegmentIfNeeded(active);
          item = { id: callId, type: "mcpToolCall", server: "zcode", tool: toolName };
          active.turn.items.push(item);
        }
        const ok = payload.result?.success !== false;
        item.status = ok ? "completed" : "failed";
        const rawOut = payload.result?.output ?? payload.output ?? payload.result;
        if (rawOut !== undefined) {
          item.result = { content: [{ type: "text", text: serializeToolOutput(rawOut) }] };
        }
        if (!ok && payload.result?.error) {
          item.error = { message: String(payload.result.error?.message || payload.result.error) };
        }
        this.#advanceSegmentIfNeeded(active);
        this.#emit("acp_tool_update", rawId, {
          turnId: active.turn.id,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            title: toolName,
            status: item.status,
          },
        });
      } else if (kind === "error") {
        if (!item) {
          this.#advanceSegmentIfNeeded(active);
          item = { id: callId, type: "mcpToolCall", server: "zcode", tool: toolName };
          active.turn.items.push(item);
        }
        const errMsg = String(payload.error?.message || payload.error || "工具执行失败");
        item.status = "failed";
        item.error = { message: errMsg };
        this.#advanceSegmentIfNeeded(active);
        this.#emit("acp_tool_update", rawId, {
          turnId: active.turn.id,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            title: toolName,
            status: errMsg,
          },
        });
      }
      return;
    }

    if (eventType === "turn.completed") {
      const responseText = typeof payload.response === "string" ? payload.response : "";
      if (responseText && !active.text) {
        const itemId = `${active.turn.id}:agent:${active.segment}`;
        let item = active.turn.items.find((entry) => entry.id === itemId);
        if (!item) {
          item = { id: itemId, type: "agentMessage", text: responseText };
          active.turn.items.push(item);
        } else {
          item.text = responseText;
        }
        active.text = responseText;
      }
      const usage = mapTurnUsage(payload.usage, payload.tokenCount);
      const resultType = String(payload.resultType || "success");
      const status = active.interrupted || resultType === "cancelled"
        ? "interrupted"
        : (resultType.startsWith("error_") ? "failed" : "completed");
      void this.#finishTurn(rawId, {
        status,
        usage,
        lastAgentMessage: active.text || responseText,
        ...(status === "failed" ? { error: { message: `ZCode 执行终止 (${resultType})` } } : {}),
      });
      return;
    }

    if (eventType === "turn.failed") {
      const errMsg = String(payload.error?.message || payload.message || "ZCode 执行失败");
      void this.#finishTurn(rawId, {
        status: active.interrupted ? "interrupted" : "failed",
        error: { message: errMsg },
      });
    }
  }

  #handleStateUpdated(params = {}) {
    const rawId = String(params?.sessionId || "").trim();
    const active = this.#active.get(rawId);
    if (!active) return;

    const reason = String(params?.reason || "").trim();
    if (reason === "session_stop_goal_paused") {
      active.interrupted = true;
      return;
    }
    if (reason === "prompt_completed") {
      void this.#finishTurn(rawId, {
        status: active.interrupted ? "interrupted" : "completed",
      });
      return;
    }
    if (reason === "prompt_failed") {
      void this.#finishTurn(rawId, {
        status: active.interrupted ? "interrupted" : "failed",
        error: { message: "ZCode 任务执行失败" },
      });
    }
  }

  #handleServerRequest(msg) {
    const method = String(msg?.method || "").trim();
    const params = msg?.params || {};
    const rawId = String(params.sessionId || "").trim();
    const client = this.#client;

    if (method === "interaction/requestPermission") {
      const req = normalizeZCodePermissionRequest(msg);
      const thread = this.#threads.get(rawId);
      const permMode = normalizePermissionMode(thread?.permissionMode || "workspace");
      if (permMode === "plan") {
        client?.respond(msg.id, createZCodePermissionResponse(req, { decision: "decline" }));
        return;
      }
      if (isBypassPermissionMode(permMode)) {
        client?.respond(msg.id, createZCodePermissionResponse(req, { decision: "acceptForSession" }));
        return;
      }
      this.#pendingRequests.set(req.id, req);
      this.#onServerRequest({
        ...req,
        profileId: "default",
        threadId: rawId ? formatCompositeThreadId("zcode", "default", rawId) : "",
      });
      return;
    }

    if (method === "interaction/requestUserInput") {
      const req = normalizeZCodeUserInputRequest(msg);
      this.#pendingRequests.set(req.id, req);
      this.#onServerRequest({
        ...req,
        profileId: "default",
        threadId: rawId ? formatCompositeThreadId("zcode", "default", rawId) : "",
      });
      return;
    }

    client?.respondError(msg.id, -32601, `Unsupported client request: ${method}`);
  }

  async #finishTurn(rawId, { status = "", usage = null, lastAgentMessage = "", error = null } = {}) {
    const active = this.#active.get(rawId);
    if (!active || active.finished) return;
    active.finished = true;
    this.#active.delete(rawId);

    const finalStatus = active.interrupted
      ? "interrupted"
      : (status || (error ? "failed" : "completed"));
    const nowSec = Math.floor(Date.now() / 1000);
    active.turn.status = finalStatus;
    active.turn.completedAt = nowSec;
    if (usage) active.turn.usage = usage;
    if (error && finalStatus === "failed") {
      active.turn.error = { message: String(error.message || error) };
    }

    const thread = this.#threads.get(rawId);
    if (thread) {
      thread.updatedAt = nowSec;
      const finalText = String(lastAgentMessage || active.text || "").trim();
      if (finalText) {
        thread.preview = cleanPreviewText(finalText, 120);
      }
    }

    this.#emit("turn_completed", rawId, {
      turnId: active.turn.id,
      status: finalStatus,
      lastAgentMessage: lastAgentMessage || active.text || "",
      ...(usage ? { usage } : {}),
      error: active.turn.error || null,
    });
  }

  async listThreads(profileId = "default", { limit = 300, includeArchived = false } = {}) {
    this.#assertProfileId(profileId);
    await this.listProfiles();
    const safeLimit = Math.max(1, Number(limit) || 300);
    const sqliteSessions = listZCodeSqliteSessions(this.#zcodeHome(), {
      limit: safeLimit,
      includeArchived,
    });
    const merged = new Map();
    for (const s of sqliteSessions) {
      const mem = this.#threads.get(s.rawId);
      merged.set(s.rawId, mem ? { ...s, ...mem, turns: mem.turns } : s);
    }
    for (const [rawId, mem] of this.#threads.entries()) {
      if (!merged.has(rawId)) {
        merged.set(rawId, mem);
      }
    }
    return [...merged.values()]
      .filter((t) => includeArchived || !t.archived)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, safeLimit)
      .map((t) => this.#decorateThread(t, false));
  }

  async readThread(profileId = "default", rawId = "") {
    this.#assertProfileId(profileId);
    await this.listProfiles();
    const cleanId = String(rawId || "").trim();
    if (!cleanId) {
      throw Object.assign(new Error("找不到 ZCode 会话"), { status: 404 });
    }

    const sqliteThread = readZCodeSqliteThread(this.#zcodeHome(), cleanId);
    const memThread = this.#threads.get(cleanId);
    let baseThread = sqliteThread || memThread || null;

    if (!baseThread && this.#client?.isConnected) {
      const snapshot = await this.#client.resumeSession({ sessionId: cleanId }).catch(() => null);
      if (snapshot?.session) {
        this.#hydrateModelsFromSnapshot(snapshot);
        const s = snapshot.session;
        const turns = convertZCodeProtocolMessagesToTurns(snapshot.messages || []);
        baseThread = {
          rawId: cleanId,
          id: cleanId,
          cwd: s.workspace?.workspacePath || resolveUserHome(this.#env, this.#platform, os.homedir()),
          upstreamTitle: s.title || "",
          name: s.title || "",
          title: s.title || "",
          preview: cleanPreviewText(s.title || "", 120),
          model: s.model ? `${s.model.providerId}/${s.model.modelId}` : this.#defaultModelId,
          permissionMode: permissionModeFromZCodeMode(snapshot.settings?.mode?.current || s.mode),
          createdAt: s.createdAt > 1e12 ? Math.floor(s.createdAt / 1000) : (s.createdAt || 0),
          updatedAt: s.updatedAt > 1e12 ? Math.floor(s.updatedAt / 1000) : (s.updatedAt || 0),
          turns,
        };
      }
    }

    if (!baseThread) {
      throw Object.assign(new Error("找不到 ZCode 会话"), { status: 404 });
    }

    const active = this.#active.get(cleanId);
    let turns = Array.isArray(sqliteThread?.turns) ? [...sqliteThread.turns] : [];
    if (memThread?.turns?.length && memThread.turns.length > turns.length) {
      turns = [...memThread.turns];
    }
    if (active) {
      const baseCount = Math.min(active.baseTurnCount, turns.length);
      turns = [...turns.slice(0, baseCount), active.turn];
    }

    const combined = {
      ...(memThread || {}),
      ...baseThread,
      ...(memThread?.model ? { model: memThread.model } : {}),
      ...(memThread?.reasoningEffort ? { reasoningEffort: memThread.reasoningEffort } : {}),
      ...(memThread?.permissionMode ? { permissionMode: memThread.permissionMode } : {}),
      turns,
    };
    const activity = await this.getActivity(profileId, cleanId);
    return {
      thread: this.#decorateThread(combined, true),
      nextCursor: null,
      activity: activity.activity,
      activityCursor: activity.cursor,
      streaming: activity.streaming,
    };
  }

  async getActivity(profileId = "default", rawId = "", { cursor = null } = {}) {
    this.#assertProfileId(profileId);
    const active = this.#active.get(String(rawId || "").trim());
    const next = active ? `${active.turn.id}:${active.seq}` : "idle";
    return {
      live: Boolean(active),
      cursor: next,
      changed: cursor !== next,
      activity: active
        ? {
            turnId: active.turn.id,
            status: "running",
            phase: active.phase,
            updatedAt: Math.floor(Date.now() / 1000),
          }
        : null,
      streaming: active
        ? {
            turnId: active.turn.id,
            text: active.text,
            thought: active.thought,
          }
        : null,
      nativeQueuedTurns: [],
    };
  }

  async startThread({
    profileId = "default",
    cwd = resolveUserHome(this.#env, this.#platform, os.homedir()),
    text = "",
    prompt = "",
    images = [],
    model = "",
    effort = "",
    reasoningEffort = "",
    permissionMode = "workspace",
  } = {}) {
    this.#assertProfileId(profileId);
    await this.listProfiles();

    const cleanCwd = resolve(String(cwd || resolveUserHome(this.#env, this.#platform, os.homedir())));
    const inputText = String(text || prompt || "");
    const cleanPerm = normalizePermissionMode(permissionMode || "workspace");
    const cleanEffort = String(effort || reasoningEffort || "").trim();
    const availableModels = await this.listModels(profileId);
    const parsedModel = parseZCodeModelId(model || this.#defaultModelId, availableModels, cleanEffort);

    const client = await this.#ensureClient();
    const snapshot = await client.createSession({
      cwd: cleanCwd,
      mode: zcodeModeFromPermissionMode(cleanPerm),
      ...(parsedModel ? { model: parsedModel } : {}),
      ...(cleanEffort ? { thoughtLevel: cleanEffort } : {}),
    });

    this.#hydrateModelsFromSnapshot(snapshot);
    const sessionId = String(snapshot?.session?.sessionId || "").trim();
    if (!sessionId) {
      throw new Error("ZCode 未返回会话 ID");
    }

    await client.subscribeSession(sessionId);
    this.#subscribedSessions.add(sessionId);

    const nowSec = Math.floor(Date.now() / 1000);
    const effectiveModel = snapshot?.session?.model
      ? `${snapshot.session.model.providerId}/${snapshot.session.model.modelId}`
      : (model || this.#defaultModelId);

    const thread = {
      rawId: sessionId,
      id: sessionId,
      cwd: snapshot?.session?.workspace?.workspacePath || cleanCwd,
      model: effectiveModel,
      reasoningEffort: cleanEffort,
      permissionMode: cleanPerm,
      createdAt: nowSec,
      updatedAt: nowSec,
      preview: cleanPreviewText(inputText || snapshot?.session?.title || "新 ZCode 会话", 120),
      firstUserText: inputText,
      upstreamTitle: snapshot?.session?.title || "",
      name: snapshot?.session?.title || "",
      turns: [],
    };
    this.#threads.set(sessionId, thread);

    const hasInput = Boolean(inputText.trim() || (Array.isArray(images) && images.length > 0));
    const sent = hasInput
      ? await this.sendTurn({
          profileId,
          rawId: sessionId,
          text: inputText,
          images,
          model: effectiveModel,
          effort: cleanEffort,
          permissionMode: cleanPerm,
          _skipPreUpdate: true,
        })
      : { turn: null };

    return {
      thread: this.#decorateThread(thread, false),
      turn: sent.turn,
    };
  }

  async sendTurn({
    profileId = "default",
    rawId = "",
    text = "",
    prompt = "",
    images = [],
    model = "",
    effort = "",
    reasoningEffort = "",
    permissionMode = "",
    _skipPreUpdate = false,
  } = {}) {
    this.#assertProfileId(profileId);
    const cleanId = String(rawId || "").trim();
    if (!cleanId) {
      throw Object.assign(new Error("缺少 ZCode 会话 ID"), { status: 400 });
    }
    if (this.#active.has(cleanId) || this.#starting.has(cleanId)) {
      throw Object.assign(new Error("ZCode 会话正在运行，请加入排队"), {
        status: 409,
        code: "thread_busy",
      });
    }
    this.#starting.add(cleanId);

    let turn;
    let client;
    const inputText = String(text || prompt || "");
    const cleanEffort = String(effort || reasoningEffort || "").trim();
    const attachments = (Array.isArray(images) ? images : [])
      .map((img, idx) => formatAttachmentForZCode(img, idx))
      .filter(Boolean);

    try {
      client = await this.#ensureClient();

      let thread = this.#threads.get(cleanId);
      const sqliteThread = readZCodeSqliteThread(this.#zcodeHome(), cleanId);
      if (!thread) {
        if (sqliteThread) {
          thread = { ...sqliteThread };
        } else {
          const snapshot = await client.resumeSession({ sessionId: cleanId }).catch(() => null);
          if (!snapshot?.session) {
            throw Object.assign(new Error("找不到 ZCode 会话"), { status: 404 });
          }
          this.#hydrateModelsFromSnapshot(snapshot);
          thread = {
            rawId: cleanId,
            id: cleanId,
            cwd: snapshot.session.workspace?.workspacePath || resolveUserHome(this.#env, this.#platform, os.homedir()),
            model: snapshot.session.model ? `${snapshot.session.model.providerId}/${snapshot.session.model.modelId}` : this.#defaultModelId,
            reasoningEffort: cleanEffort,
            permissionMode: permissionModeFromZCodeMode(snapshot.settings?.mode?.current || snapshot.session.mode),
            createdAt: Math.floor(Date.now() / 1000),
            updatedAt: Math.floor(Date.now() / 1000),
            turns: convertZCodeProtocolMessagesToTurns(snapshot.messages || []),
          };
        }
        this.#threads.set(cleanId, thread);
      }

      if (!this.#subscribedSessions.has(cleanId)) {
        const snapshot = await client.resumeSession({ sessionId: cleanId, cwd: thread.cwd });
        this.#hydrateModelsFromSnapshot(snapshot);
        await client.subscribeSession(cleanId);
        this.#subscribedSessions.add(cleanId);
      }

      const nextPerm = permissionMode ? normalizePermissionMode(permissionMode) : (thread.permissionMode || "workspace");
      const nextModel = String(model || thread.model || this.#defaultModelId).trim();
      const nextEffort = cleanEffort || thread.reasoningEffort || "";

      if (!_skipPreUpdate) {
        if (permissionMode && nextPerm !== thread.permissionMode) {
          await client.setMode(cleanId, zcodeModeFromPermissionMode(nextPerm)).catch(() => {});
        }
        const availableModels = await this.listModels(profileId);
        const parsedModel = parseZCodeModelId(nextModel, availableModels, nextEffort);
        if (model && nextModel !== thread.model && parsedModel) {
          await client.setModel(cleanId, parsedModel).catch(() => {});
        }
        if (cleanEffort && cleanEffort !== thread.reasoningEffort) {
          await client.setThoughtLevel(cleanId, cleanEffort).catch(() => {});
        }
      }

      thread.permissionMode = nextPerm;
      thread.model = nextModel;
      thread.reasoningEffort = nextEffort;

      const baseTurnCount = Math.max(
        Array.isArray(sqliteThread?.turns) ? sqliteThread.turns.length : 0,
        Array.isArray(thread.turns) ? thread.turns.length : 0,
      );

      const nowSec = Math.floor(Date.now() / 1000);
      turn = {
        id: `zcode-turn-${randomUUID()}`,
        status: "inProgress",
        startedAt: nowSec,
        model: thread.model,
        effort: thread.reasoningEffort,
        items: [{
          id: randomUUID(),
          type: "userMessage",
          content: [
            ...(inputText ? [{ type: "text", text: inputText }] : []),
            ...(Array.isArray(images) ? images : []).map((img) => ({
              type: "image",
              url: typeof img === "string" ? img : (img?.dataUrl || img?.url || ""),
            })).filter((c) => c.url),
          ],
        }],
      };

      const active = {
        turn,
        text: "",
        thought: "",
        phase: "ZCode 执行中…",
        seq: 0,
        segment: 0,
        baseTurnCount,
        interrupted: false,
        finished: false,
      };
      this.#active.set(cleanId, active);
      thread.turns = [...(Array.isArray(thread.turns) ? thread.turns : []), turn];
      thread.updatedAt = nowSec;
      if (inputText.trim()) {
        thread.preview = cleanPreviewText(inputText, 120);
        if (!thread.firstUserText) thread.firstUserText = inputText;
        thread.lastUserText = inputText;
      }

      this.#emit("turn_started", cleanId, {
        turn,
        model: thread.model,
        effort: thread.reasoningEffort,
      });

      try {
        const availableModels = await this.listModels(profileId);
        const modelSelection = parseZCodeModelId(thread.model, availableModels, thread.reasoningEffort);
        await client.sendMessage({
          sessionId: cleanId,
          content: inputText,
          ...(attachments.length ? { attachments } : {}),
          ...(modelSelection ? { modelSelection } : {}),
        });
      } catch (error) {
        await this.#finishTurn(cleanId, {
          status: "failed",
          error,
        });
        throw error;
      }

      return {
        thread: this.#decorateThread(thread, false),
        turn: {
          id: turn.id,
          status: "inProgress",
          startedAt: turn.startedAt,
        },
      };
    } finally {
      this.#starting.delete(cleanId);
    }
  }

  async setPermissionMode(profileId = "default", rawId = "", permissionMode = "workspace") {
    this.#assertProfileId(profileId);
    const cleanId = String(rawId || "").trim();
    const cleanPerm = normalizePermissionMode(permissionMode);
    const thread = this.#threads.get(cleanId);
    if (thread) thread.permissionMode = cleanPerm;
    if (this.#client?.isConnected && this.#subscribedSessions.has(cleanId)) {
      await this.#client.setMode(cleanId, zcodeModeFromPermissionMode(cleanPerm));
    }
    return { ok: true, permissionMode: cleanPerm };
  }

  respondServerRequest(profileId = "default", request = {}, input = {}) {
    this.#assertProfileId(profileId);
    if (!this.#client?.isConnected) {
      throw new Error("ZCode 客户端已断开");
    }
    const stored = this.#pendingRequests.get(String(request.id || "")) || request;
    this.#pendingRequests.delete(String(request.id || ""));

    if (stored.method === "interaction/requestUserInput" || stored.kind === "userInput") {
      this.#client.respond(stored.rawId ?? request.rawId, createZCodeUserInputResponse(stored, input));
    } else {
      this.#client.respond(stored.rawId ?? request.rawId, createZCodePermissionResponse(stored, input));
    }
    return { ok: true };
  }

  async interrupt({ rawId = "" } = {}) {
    const cleanId = String(rawId || "").trim();
    const active = this.#active.get(cleanId);
    if (!active) return { ok: true, alreadyIdle: true };
    active.interrupted = true;
    await this.#client?.stopSession(cleanId).catch(() => {});
    return { ok: true, turnId: active.turn.id };
  }

  async probeProfile(profileId = "default") {
    this.#assertProfileId(profileId);
    const profiles = await this.refreshProfiles();
    const profile = profiles[0];
    if (!profile?.installed) {
      return { ok: false, error: "未检测到 ZCode CLI 或桌面端内嵌运行时" };
    }
    const started = Date.now();
    const client = await this.#ensureClient();
    await client.ensureReady();
    return {
      ok: true,
      latencyMs: Date.now() - started,
      signedIn: Boolean(profile.authenticated),
      note: profile.authenticated
        ? "ZCode 协议可连接且检测到本地登录态"
        : "ZCode 协议可连接，请运行 zcode login 完成 Z.AI 登录",
    };
  }

  async startProfileLogin(profileId = "default", {
    mode = "embedded",
    createLoginTerminal = null,
  } = {}) {
    this.#assertProfileId(profileId);
    const spec = this.#launchSpec();
    if (!spec) {
      throw Object.assign(new Error("未安装 ZCode，请先安装 ZCode 桌面端或 zcode CLI 后再登录"), {
        status: 503,
        code: "cli_not_installed",
      });
    }
    const zcodeHome = this.#zcodeHome();
    const loginEnv = buildZCodeEnv(this.#env, {
      zcodeHome,
      builtinConfigPath: spec.builtinConfigPath,
    });
    const envOverrides = {};
    for (const key of [
      "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
      "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
      "ZCODE_DATA_BASE_DIR",
    ]) {
      if (loginEnv[key]) envOverrides[key] = loginEnv[key];
    }

    if (typeof createLoginTerminal === "function" && mode !== "terminal") {
      const session = await createLoginTerminal({
        command: spec.command,
        args: [...spec.args, "login"],
        cwd: resolveUserHome(this.#env, this.#platform, os.homedir()),
        envOverrides,
        title: "登录 ZCode (Z.AI)",
        meta: { provider: "zcode", profileId },
      });
      return {
        ok: true,
        provider: "zcode",
        profileId,
        mode: "embedded",
        terminalSessionId: session.id,
        loginCommand: "zcode login",
      };
    }
    return {
      ok: true,
      provider: "zcode",
      profileId,
      mode: "terminal",
      openedTerminal: false,
      loginCommand: "zcode login",
    };
  }

  async closeThreadClient(rawId = "") {
    const cleanId = String(rawId || "").trim();
    if (!cleanId) return;
    this.#subscribedSessions.delete(cleanId);
    if (this.#client?.isConnected) {
      await this.#client.closeSession(cleanId).catch(() => {});
    }
  }

  async close() {
    this.#pendingRequests.clear();
    this.#subscribedSessions.clear();
    for (const [rawId] of [...this.#active.entries()]) {
      await this.#finishTurn(rawId, {
        status: "interrupted",
        error: new Error("服务已关闭"),
      });
    }
    if (this.#client) {
      const client = this.#client;
      this.#client = null;
      await client.close().catch(() => {});
    }
  }
}
