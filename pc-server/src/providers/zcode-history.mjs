import { existsSync, readFileSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveUserHome } from "../platform.mjs";
import { cleanPreviewText } from "../thread-display.mjs";

const INTERNAL_TASK_TYPES = new Set([
  "subagent_child",
  "workflow_child",
  "nested_workflow_child",
]);

export const DEFAULT_ZCODE_MODELS = Object.freeze([
  {
    id: "zai/GLM-5.3",
    model: "zai/GLM-5.3",
    providerId: "zai",
    modelId: "GLM-5.3",
    displayName: "GLM-5.3 (Z.AI)",
    provider: "zcode",
    isDefault: true,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
  },
  {
    id: "zai/GLM-5.3-Flash",
    model: "zai/GLM-5.3-Flash",
    providerId: "zai",
    modelId: "GLM-5.3-Flash",
    displayName: "GLM-5.3-Flash (Z.AI)",
    provider: "zcode",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
  },
  {
    id: "zai/GLM-5.1",
    model: "zai/GLM-5.1",
    providerId: "zai",
    modelId: "GLM-5.1",
    displayName: "GLM-5.1 (Z.AI)",
    provider: "zcode",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
  },
  {
    id: "zai/GLM-5",
    model: "zai/GLM-5",
    providerId: "zai",
    modelId: "GLM-5",
    displayName: "GLM-5 (Z.AI)",
    provider: "zcode",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
  },
  {
    id: "zai/GLM-5-Turbo",
    model: "zai/GLM-5-Turbo",
    providerId: "zai",
    modelId: "GLM-5-Turbo",
    displayName: "GLM-5-Turbo (Z.AI)",
    provider: "zcode",
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
]);

export function resolveZCodeHome(env = process.env, platform = process.platform) {
  const explicit = String(env?.AGENT_CONTROL_ZCODE_HOME || "").trim();
  if (explicit) return resolve(explicit);
  const dataBase = String(env?.ZCODE_DATA_BASE_DIR || "").trim();
  if (dataBase) {
    const cleanBase = resolve(dataBase);
    return basename(cleanBase) === ".zcode" ? cleanBase : resolve(cleanBase, ".zcode");
  }
  const home = resolveUserHome(env, platform, os.homedir());
  return resolve(home, ".zcode");
}

export function resolveZCodeDbPath(zcodeHome = resolveZCodeHome()) {
  return resolve(String(zcodeHome || ""), "cli", "db", "db.sqlite");
}

function normalizeTimestampSec(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
}

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function formatZCodeModelOption(entry, isFirst = false) {
  if (!entry || typeof entry !== "object") return null;
  const ref = entry.ref && typeof entry.ref === "object" ? entry.ref : entry;
  const providerId = String(ref.providerId || entry.providerId || "").trim();
  const modelId = String(ref.modelId || entry.modelId || "").trim();
  if (!providerId || !modelId) return null;

  const id = `${providerId}/${modelId}`;
  const label = String(entry.label || modelId).trim() || modelId;
  const providerLabel = String(entry.providerLabel || "").trim();
  const reasoning = entry.reasoning && typeof entry.reasoning === "object" ? entry.reasoning : {};
  const rawLevels = Array.isArray(reasoning.levels) ? reasoning.levels : [];
  const levels = rawLevels
    .map((item) => (typeof item === "string" ? item.trim() : String(item?.value || item?.label || "").trim()))
    .filter(Boolean);
  const defaultLevel = String(
    reasoning.defaultLevel || (levels.includes("high") ? "high" : levels[0] || ""),
  ).trim();

  return {
    id,
    model: id,
    providerId,
    modelId,
    displayName: providerLabel ? `${label} · ${providerLabel}` : label,
    provider: "zcode",
    isDefault: Boolean(entry.isDefault || isFirst),
    defaultReasoningEffort: defaultLevel,
    supportedReasoningEfforts: levels,
    ...(Number.isFinite(Number(entry.contextWindow)) ? { contextWindow: Number(entry.contextWindow) } : {}),
  };
}

export function parseZCodeModelId(rawModel, availableModels = [], effort = "") {
  const clean = String(rawModel || "").trim();
  if (!clean) return null;
  const cleanEffort = typeof effort === "object" && effort !== null
    ? String(effort.reasoningEffort ?? effort.id ?? effort.value ?? "").trim()
    : String(effort || "").trim();

  const list = Array.isArray(availableModels) ? availableModels : [];
  const lower = clean.toLowerCase();
  const matched = list.find((m) => String(m?.id || "").toLowerCase() === lower || String(m?.model || "").toLowerCase() === lower)
    || list.find((m) => String(m?.modelId || "").toLowerCase() === lower);

  let providerId = "";
  let modelId = "";
  if (matched) {
    providerId = String(matched.providerId || "").trim();
    modelId = String(matched.modelId || "").trim();
  }
  if (!providerId || !modelId) {
    const slashIdx = clean.indexOf("/");
    if (slashIdx > 0 && slashIdx < clean.length - 1) {
      providerId = clean.slice(0, slashIdx).trim();
      modelId = clean.slice(slashIdx + 1).trim();
    } else {
      const bareLower = clean.toLowerCase();
      const matchedByBare = list.find((m) => String(m?.modelId || "").toLowerCase() === bareLower);
      if (matchedByBare?.providerId && matchedByBare?.modelId) {
        providerId = String(matchedByBare.providerId).trim();
        modelId = String(matchedByBare.modelId).trim();
      } else {
        providerId = "zai";
        modelId = clean;
      }
    }
  }

  if (providerId === "zai" && list.length) {
    const zaiMatch = list.find((m) =>
      String(m?.modelId || "").toLowerCase() === modelId.toLowerCase()
      && /^(?:zai|zai-api|zai-standard-api|bigmodel|bigmodel-api)$/i.test(String(m?.providerId || "")),
    );
    if (zaiMatch?.providerId) {
      providerId = String(zaiMatch.providerId).trim();
      modelId = String(zaiMatch.modelId).trim();
    }
  }

  if (!providerId || !modelId) return null;
  return {
    providerId,
    modelId,
    ...(cleanEffort && cleanEffort !== "[object Object]" ? { options: { reasoningLevel: cleanEffort } } : {}),
  };
}

function readBuiltinZaiModels(builtinConfigPath) {
  if (!builtinConfigPath) return [];
  try {
    const parsed = safeParseJson(readFileSync(builtinConfigPath, "utf8"), null);
    const rules = parsed?.config?.providerConfigRules?.templateRules;
    if (!Array.isArray(rules)) return [];
    const out = [];
    const seen = new Set();
    for (const rule of rules) {
      const templateId = String(rule?.templateId || "").trim();
      if (!/^zai(?:-|$)/i.test(templateId)) continue;
      const label = String(rule?.templateNameMap?.["zh-CN"] || rule?.templateNameMap?.["en-US"] || templateId).trim();
      const ids = Array.isArray(rule?.config?.builtinModelIds) ? rule.config.builtinModelIds : [];
      for (const modelId of ids) {
        const cleanModelId = String(modelId || "").trim();
        if (!cleanModelId) continue;
        const id = `${templateId}/${cleanModelId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          model: id,
          providerId: templateId,
          modelId: cleanModelId,
          displayName: `${cleanModelId} · ${label}`,
          provider: "zcode",
          isDefault: out.length === 0,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: ["low", "medium", "high", "max"],
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function readZCodeLocalConfigStatus(zcodeHome, builtinConfigPath = "") {
  const cleanHome = String(zcodeHome || "").trim();
  let hasCredentials = false;
  let hasConfiguredProvider = false;
  let defaultModelId = "";
  const models = [];
  const seenModels = new Set();

  const pushModel = (providerId, modelId, providerLabel = "", isDefault = false) => {
    const pid = String(providerId || "").trim();
    const mid = String(modelId || "").trim();
    if (!pid || !mid) return;
    const id = `${pid}/${mid}`;
    if (seenModels.has(id)) return;
    seenModels.add(id);
    models.push({
      id,
      model: id,
      providerId: pid,
      modelId: mid,
      displayName: providerLabel ? `${mid} · ${providerLabel}` : mid,
      provider: "zcode",
      isDefault: Boolean(isDefault || models.length === 0),
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: ["low", "medium", "high", "max"],
    });
  };

  if (cleanHome) {
    // Only check whether non-empty credential keys exist; never read or return secret values.
    const credPath = resolve(cleanHome, "v2", "credentials.json");
    const credRaw = await readFile(credPath, "utf8").catch(() => "");
    const credParsed = safeParseJson(credRaw, null);
    if (credParsed && typeof credParsed === "object" && !Array.isArray(credParsed)) {
      hasCredentials = Object.keys(credParsed).length > 0;
    }

    const v2CfgPath = resolve(cleanHome, "v2", "provider_config.json");
    const v2Raw = await readFile(v2CfgPath, "utf8").catch(() => "");
    const v2Parsed = safeParseJson(v2Raw, null);
    const v2Rules = v2Parsed?.config?.providerConfigRules?.providerRules;
    const cfgDefault = v2Parsed?.config?.defaultModel || v2Parsed?.defaultModel;
    if (cfgDefault && typeof cfgDefault === "object" && cfgDefault.providerId && cfgDefault.modelId) {
      defaultModelId = `${String(cfgDefault.providerId).trim()}/${String(cfgDefault.modelId).trim()}`;
    }
    if (Array.isArray(v2Rules)) {
      for (const rule of v2Rules) {
        if (!rule || rule.enabled === false) continue;
        const pid = String(rule.providerId || "").trim();
        if (!pid) continue;
        const pName = String(rule.providerName || pid).trim();
        const modelIds = [
          ...(Array.isArray(rule?.config?.modelOrder) ? rule.config.modelOrder : []),
          ...(Array.isArray(rule?.config?.personalModelIds) ? rule.config.personalModelIds : []),
        ];
        if (modelIds.length > 0 || rule.templateId) {
          hasConfiguredProvider = true;
        }
        for (const mid of modelIds) {
          pushModel(pid, mid, pName, `${pid}/${mid}` === defaultModelId);
        }
      }
    }

    const cliCfgPath = resolve(cleanHome, "cli", "config.json");
    const cliRaw = await readFile(cliCfgPath, "utf8").catch(() => "");
    const cliParsed = safeParseJson(cliRaw, null);
    if (cliParsed && typeof cliParsed === "object") {
      if (typeof cliParsed.model === "string" && cliParsed.model.includes("/") && !defaultModelId) {
        defaultModelId = cliParsed.model.trim();
      }
      const providersObj = cliParsed.provider;
      if (providersObj && typeof providersObj === "object" && !Array.isArray(providersObj)) {
        for (const [pid, pVal] of Object.entries(providersObj)) {
          if (!pVal || typeof pVal !== "object" || pVal.enabled === false) continue;
          const pName = String(pVal.name || pid).trim();
          const mObj = pVal.models && typeof pVal.models === "object" ? pVal.models : {};
          const mKeys = Object.keys(mObj);
          if (mKeys.length > 0) hasConfiguredProvider = true;
          for (const mid of mKeys) {
            pushModel(pid, mid, pName, `${pid}/${mid}` === defaultModelId);
          }
        }
      }
    }
  }

  if (hasCredentials && builtinConfigPath) {
    for (const m of readBuiltinZaiModels(builtinConfigPath)) {
      pushModel(m.providerId, m.modelId, m.displayName.split(" · ")[1] || "Z.AI", m.isDefault);
    }
  }

  const signedIn = Boolean(hasCredentials || hasConfiguredProvider);
  const accountLabel = hasCredentials
    ? "Z.AI OAuth 登录"
    : (hasConfiguredProvider ? "本地 Provider 配置" : "未登录（运行 zcode login）");

  return {
    signedIn,
    hasCredentials,
    hasConfiguredProvider,
    accountLabel,
    models: models.length ? models : DEFAULT_ZCODE_MODELS.map((m) => ({ ...m })),
    defaultModelId: defaultModelId || models[0]?.id || DEFAULT_ZCODE_MODELS[0].id,
  };
}

function mapToolStatus(rawStatus) {
  const clean = String(rawStatus || "").trim().toLowerCase();
  if (clean === "completed" || clean === "success") return "completed";
  if (clean === "error" || clean === "failed") return "failed";
  if (clean === "pending" || clean === "running" || clean === "inprogress" || clean === "in_progress") {
    return "inProgress";
  }
  return clean || "completed";
}

function buildToolItem(part) {
  const callId = String(part?.callId || part?.callID || part?.id || part?.partId || "").trim() || `ztool-${Math.random().toString(36).slice(2, 9)}`;
  const state = part?.state && typeof part.state === "object" ? part.state : {};
  const status = mapToolStatus(state.status);
  const toolName = String(part?.tool || "ZCode Tool").trim();
  const output = state.output;
  const errorMsg = typeof state.error === "string"
    ? state.error
    : (state.error && typeof state.error === "object" ? String(state.error.message || "") : "");

  return {
    id: callId,
    type: "mcpToolCall",
    server: "zcode",
    tool: toolName,
    ...(state.input !== undefined ? { arguments: state.input } : {}),
    ...(output !== undefined && output !== null
      ? { result: { content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }] } }
      : {}),
    ...(errorMsg ? { error: { message: errorMsg } } : {}),
    status,
  };
}

function extractMessageModelId(info = {}) {
  if (info.model && typeof info.model === "object") {
    const pid = String(info.model.providerId || "").trim();
    const mid = String(info.model.modelId || "").trim();
    if (pid && mid) return `${pid}/${mid}`;
    if (mid) return mid;
  }
  if (info.modelSelection && typeof info.modelSelection === "object") {
    const pid = String(info.modelSelection.providerId || "").trim();
    const mid = String(info.modelSelection.modelId || "").trim();
    if (pid && mid) return `${pid}/${mid}`;
    if (mid) return mid;
  }
  const pid = String(info.providerId || "").trim();
  const mid = String(info.modelId || "").trim();
  if (pid && mid) return `${pid}/${mid}`;
  return mid || "";
}

function extractMessageEffort(info = {}) {
  return String(
    info?.model?.options?.reasoningLevel
    || info?.modelSelection?.options?.reasoningLevel
    || info?.reasoningLevel
    || "",
  ).trim();
}

function accumulateUsage(target, rawTokens) {
  if (!rawTokens || typeof rawTokens !== "object") return;
  const input = Number(rawTokens.input ?? rawTokens.inputTokens ?? 0) || 0;
  const output = Number(rawTokens.output ?? rawTokens.outputTokens ?? 0) || 0;
  const reasoning = Number(rawTokens.reasoning ?? rawTokens.reasoningTokens ?? 0) || 0;
  const cacheRead = Number(rawTokens.cache?.read ?? rawTokens.cacheRead ?? rawTokens.cachedInputTokens ?? 0) || 0;
  const total = Number(rawTokens.total ?? (input + output + reasoning)) || 0;
  if (input || output || reasoning || cacheRead || total) {
    target.inputTokens += input;
    target.outputTokens += output;
    target.reasoningTokens += reasoning;
    target.cachedInputTokens += cacheRead;
    target.totalTokens += total;
    target.hasUsage = true;
  }
}

export function convertZCodeProtocolMessagesToTurns(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const turns = [];
  let currentTurn = null;
  let currentUsage = null;

  const finalizeTurn = () => {
    if (!currentTurn) return;
    if (currentUsage?.hasUsage) {
      currentTurn.usage = {
        inputTokens: currentUsage.inputTokens,
        outputTokens: currentUsage.outputTokens,
        reasoningTokens: currentUsage.reasoningTokens,
        cachedInputTokens: currentUsage.cachedInputTokens,
        totalTokens: currentUsage.totalTokens,
      };
    }
    turns.push(currentTurn);
    currentTurn = null;
    currentUsage = null;
  };

  for (let mIdx = 0; mIdx < list.length; mIdx += 1) {
    const entry = list[mIdx];
    const info = entry?.info && typeof entry.info === "object" ? entry.info : {};
    const parts = Array.isArray(entry?.parts) ? entry.parts : [];
    const role = String(info.role || "").trim();
    const msgId = String(info.messageId || info.id || `zmsg-${mIdx}`).trim();
    const createdSec = normalizeTimestampSec(info.time?.created);
    const completedSec = normalizeTimestampSec(info.time?.completed);

    if (role === "user") {
      finalizeTurn();
      const content = [];
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string" && part.text) {
          content.push({ type: "text", text: part.text });
        } else if (part.type === "file") {
          const mime = String(part.mime || part.mimeType || "").toLowerCase();
          const url = String(part.url || "");
          if (mime.startsWith("image/") && url) {
            content.push({ type: "image", url });
          } else if (part.filename || url) {
            content.push({ type: "text", text: `[附件: ${part.filename || url}]` });
          }
        }
      }
      if (!content.length && typeof info?.metadata?.inputIntent?.text === "string" && info.metadata.inputIntent.text) {
        content.push({ type: "text", text: info.metadata.inputIntent.text });
      }
      currentTurn = {
        id: msgId,
        status: "completed",
        ...(createdSec ? { startedAt: createdSec } : {}),
        ...(extractMessageModelId(info) ? { model: extractMessageModelId(info) } : {}),
        ...(extractMessageEffort(info) ? { effort: extractMessageEffort(info) } : {}),
        items: [{
          id: `${msgId}:user`,
          type: "userMessage",
          content,
        }],
      };
      currentUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedInputTokens: 0, totalTokens: 0, hasUsage: false };
      continue;
    }

    if (role === "assistant") {
      if (!currentTurn) {
        currentTurn = {
          id: msgId,
          status: "completed",
          ...(createdSec ? { startedAt: createdSec } : {}),
          items: [],
        };
        currentUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedInputTokens: 0, totalTokens: 0, hasUsage: false };
      }
      const modelId = extractMessageModelId(info);
      const effort = extractMessageEffort(info);
      if (modelId && !currentTurn.model) currentTurn.model = modelId;
      if (effort && !currentTurn.effort) currentTurn.effort = effort;
      if (completedSec) currentTurn.completedAt = completedSec;
      else if (createdSec && !currentTurn.completedAt) currentTurn.completedAt = createdSec;

      let stepFinishSeen = false;
      for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
        const part = parts[pIdx];
        if (!part || typeof part !== "object") continue;
        const pid = String(part.partId || part.id || `${msgId}:p:${pIdx}`);
        if (part.type === "reasoning" && typeof part.text === "string" && part.text) {
          currentTurn.items.push({ id: pid, type: "reasoning", text: part.text });
        } else if (part.type === "text" && typeof part.text === "string" && part.text) {
          currentTurn.items.push({ id: pid, type: "agentMessage", text: part.text });
        } else if (part.type === "tool") {
          currentTurn.items.push(buildToolItem(part));
        } else if (part.type === "step-finish" && part.tokens) {
          stepFinishSeen = true;
          accumulateUsage(currentUsage, part.tokens);
        }
      }
      if (!stepFinishSeen && info.tokens) {
        accumulateUsage(currentUsage, info.tokens);
      }
      if (info.error) {
        const errMsg = String(info.error?.data?.message || info.error?.message || info.error?.name || "执行失败").trim();
        currentTurn.status = "failed";
        currentTurn.error = { message: errMsg };
      }
    }
  }

  finalizeTurn();
  return turns;
}

export function listZCodeSqliteSessions(zcodeHome, { limit = 300, includeArchived = false } = {}) {
  const dbPath = resolveZCodeDbPath(zcodeHome);
  if (!dbPath || !existsSync(dbPath)) return [];

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 300));
    const whereArchive = includeArchived ? "" : "WHERE time_archived IS NULL";
    const rows = db.prepare(`
      SELECT id, directory, path, title, task_type, time_created, time_updated, time_archived
      FROM session
      ${whereArchive}
      ORDER BY time_updated DESC, id DESC
      LIMIT ?
    `).all(safeLimit * 2);

    const out = [];
    for (const row of rows) {
      const taskType = String(row?.task_type || "interactive").trim();
      if (INTERNAL_TASK_TYPES.has(taskType)) continue;
      const rawId = String(row?.id || "").trim();
      if (!rawId) continue;
      const cwd = String(row?.path || row?.directory || "").trim() || os.homedir();
      const rawTitle = String(row?.title || "").trim();
      out.push({
        rawId,
        id: rawId,
        cwd,
        upstreamTitle: rawTitle,
        name: rawTitle,
        preview: cleanPreviewText(rawTitle, 120),
        createdAt: normalizeTimestampSec(row?.time_created),
        updatedAt: normalizeTimestampSec(row?.time_updated),
        archived: Boolean(row?.time_archived),
      });
      if (out.length >= safeLimit) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

export function readZCodeSqliteThread(zcodeHome, sessionId) {
  const cleanId = String(sessionId || "").trim();
  const dbPath = resolveZCodeDbPath(zcodeHome);
  if (!cleanId || !dbPath || !existsSync(dbPath)) return null;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(`
      SELECT id, directory, path, title, task_type, time_created, time_updated, time_archived
      FROM session
      WHERE id = ?
      LIMIT 1
    `).get(cleanId);
    if (!row) return null;

    const msgRows = db.prepare(`
      SELECT id, time_created, time_updated, data, sequence
      FROM message
      WHERE session_id = ?
      ORDER BY COALESCE(sequence, 0) ASC, time_created ASC, id ASC
    `).all(cleanId);

    const partRows = db.prepare(`
      SELECT id, message_id, time_created, time_updated, data, sequence
      FROM part
      WHERE session_id = ?
      ORDER BY COALESCE(sequence, 0) ASC, time_created ASC, id ASC
    `).all(cleanId);

    const partsByMsg = new Map();
    for (const pr of partRows) {
      const msgId = String(pr?.message_id || "").trim();
      if (!msgId) continue;
      const parsedPart = safeParseJson(pr.data, null);
      if (!parsedPart || typeof parsedPart !== "object") continue;
      if (!partsByMsg.has(msgId)) partsByMsg.set(msgId, []);
      partsByMsg.get(msgId).push({
        ...parsedPart,
        id: String(pr.id || parsedPart.id || ""),
      });
    }

    const protocolMessages = [];
    let firstUserText = "";
    let lastUserText = "";
    let userTurns = 0;
    let lastModel = "";
    let lastEffort = "";

    for (const mr of msgRows) {
      const parsedMsg = safeParseJson(mr.data, null);
      if (!parsedMsg || typeof parsedMsg !== "object") continue;
      const msgId = String(mr.id || "");
      const parts = partsByMsg.get(msgId) || [];
      const info = {
        ...parsedMsg,
        id: msgId,
        messageId: msgId,
        time: parsedMsg.time || {
          created: mr.time_created,
          completed: mr.time_updated,
        },
      };
      if (info.role === "user") {
        userTurns += 1;
        const txt = parts.filter((p) => p.type === "text" && p.text).map((p) => p.text).join("\n").trim()
          || String(info?.metadata?.inputIntent?.text || "").trim();
        if (txt) {
          if (!firstUserText) firstUserText = txt;
          lastUserText = txt;
        }
      }
      const mId = extractMessageModelId(info);
      if (mId) lastModel = mId;
      const eff = extractMessageEffort(info);
      if (eff) lastEffort = eff;
      protocolMessages.push({ info, parts });
    }

    const turns = convertZCodeProtocolMessagesToTurns(protocolMessages);
    const cwd = String(row.path || row.directory || "").trim() || os.homedir();
    const rawTitle = String(row.title || "").trim();
    const lastTurn = turns.at(-1);
    const lastTextItem = lastTurn?.items?.findLast?.((it) => it?.type === "agentMessage" && it.text);
    const preview = cleanPreviewText(lastTextItem?.text || lastUserText || rawTitle, 120);

    return {
      rawId: cleanId,
      id: cleanId,
      cwd,
      upstreamTitle: rawTitle,
      name: rawTitle,
      title: rawTitle,
      firstUserText,
      lastUserText,
      hasFollowUpTurns: userTurns > 1,
      preview,
      model: lastModel,
      reasoningEffort: lastEffort,
      createdAt: normalizeTimestampSec(row.time_created),
      updatedAt: normalizeTimestampSec(row.time_updated),
      archived: Boolean(row.time_archived),
      turns,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function resolveBuiltinConfigFromEntrypoint(entrypoint) {
  const clean = String(entrypoint || "").trim();
  if (!clean) return "";
  const dir = dirname(resolve(clean));
  const candidates = [
    resolve(dir, "provider", "zcode-builtin.json"),
    resolve(dir, "..", "config", "provider", "zcode-builtin.json"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return "";
}

export async function pathReadable(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
