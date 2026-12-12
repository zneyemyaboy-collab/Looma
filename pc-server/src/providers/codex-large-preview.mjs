import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import * as zlib from "node:zlib";
import {
  collapseSilentHeartbeatTurns,
  normalizeCodexAgentMessageItem,
  normalizeCodexUserMessageItem,
} from "../codex-input-clean.mjs";
import { DEFAULT_THREAD_TOOL_TEXT_CHARS, truncateToolTextForRead } from "../thread-display.mjs";

const DEFAULT_TAIL_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 64 * 1024 * 1024;
const FALLBACK_NO_TURN_MAX_SCAN_BYTES = 256 * 1024 * 1024;
const LARGE_PREVIEW_CACHE_MAX = 64;
const COMPRESSED_PREVIEW_CACHE_MAX = 16;
const CURSOR_PREFIX = "tail:";
const ZST_CURSOR_PREFIX = "zst-turn:";
const ZST_LINE_PREFIX_BYTES = 1024;
const MAX_ZST_RECORD_LINE_BYTES = 24 * 1024 * 1024;
const MAX_OVERSIZED_PREVIEW_LINE_BYTES = MAX_ZST_RECORD_LINE_BYTES;
const OVERSIZED_LINE_PROBE_CHUNK_BYTES = 256 * 1024;
const DUPLICATE_MESSAGE_WINDOW_MS = 2_000;
// Leave space for the omission marker so the API limit does not truncate it again.
const MAX_PREVIEW_TOOL_TEXT_CHARS = DEFAULT_THREAD_TOOL_TEXT_CHARS - 64;
const BUF_TYPE_EVENT_MSG = Buffer.from('"type":"event_msg"');
const BUF_TYPE_RESPONSE_ITEM = Buffer.from('"type":"response_item"');
const BUF_PAYLOAD_MESSAGE = Buffer.from('"payload":{"type":"message"');
const BUF_PAYLOAD_FUNCTION_CALL = Buffer.from('"payload":{"type":"function_call"');
const BUF_PAYLOAD_FUNCTION_CALL_OUTPUT = Buffer.from('"payload":{"type":"function_call_output"');
const BUF_CLOCK_SLEEP_NAME = Buffer.from('"name":"sleep"');
const BUF_CLOCK_SLEEP_FULL_NAME = Buffer.from('"name":"clock.sleep"');
const BUF_TYPE_TURN_CONTEXT = Buffer.from('"type":"turn_context"');
const MAX_FUNCTION_CALL_OUTPUT_LINE_BYTES = 4096;
const largePreviewCache = new Map();
const compressedPreviewCache = new Map();
const PREVIEW_EVENT_TYPES = new Set([
  "task_started",
  "task_complete",
  "turn_aborted",
  "user_message",
  "agent_message",
]);
const PREVIEW_PROCESS_ITEM_TYPES = new Set([
  "CommandExecution",
  "FileChange",
  "McpToolCall",
  "Extension",
  "Reasoning",
  "ImageGeneration",
  "ImageView",
]);

function extractEmbeddedImagePartsFromText(rawText) {
  const s = String(rawText || "").trim();
  if (!s || s.length < 40 || !s.includes('"image"')) return [];
  if (!(s.startsWith("{") || s.startsWith("["))) return [];
  try {
    const parsed = JSON.parse(s);
    const list = Array.isArray(parsed?.content)
      ? parsed.content
      : (Array.isArray(parsed) ? parsed : (parsed?.type === "image" ? [parsed] : []));
    const parts = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "image" && typeof entry.data === "string" && entry.data.length > 32) {
        const mime = String(entry.mimeType || entry.mime_type || "image/png").trim() || "image/png";
        parts.push({
          type: "image",
          url: entry.data.startsWith("data:") ? entry.data : `data:${mime};base64,${entry.data}`,
          ...(entry.name ? { name: String(entry.name) } : {}),
        });
      } else if ((entry.type === "input_image" || entry.type === "image_url") && (entry.image_url || entry.url)) {
        const url = typeof entry.image_url === "string" ? entry.image_url : (entry.image_url?.url || entry.url || "");
        if (url) parts.push({ type: "image", url });
      }
    }
    return parts;
  } catch {
    return [];
  }
}

function compactPreviewToolResult(result) {
  if (!result || typeof result !== "object") return undefined;
  const rawContent = Array.isArray(result.content) ? result.content : [];
  const nextContent = [];
  let hasMedia = false;
  for (const part of rawContent) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image" || part.type === "input_image" || part.type === "localImage" || part.type === "image_url") {
      nextContent.push(part);
      hasMedia = true;
      continue;
    }
    if (part.type === "text" && typeof part.text === "string") {
      const embedded = extractEmbeddedImagePartsFromText(part.text);
      if (embedded.length) {
        nextContent.push(...embedded);
        hasMedia = true;
        continue;
      }
      if (/\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|m4v|webm|mov|mkv|avi)\b/i.test(part.text)) {
        nextContent.push({
          type: "text",
          text: truncateToolTextForRead(part.text, MAX_PREVIEW_TOOL_TEXT_CHARS),
        });
        hasMedia = true;
      }
    }
  }
  if (!hasMedia && typeof result.output === "string" && /\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|m4v|webm|mov|mkv|avi)\b/i.test(result.output)) {
    return { output: truncateToolTextForRead(result.output, MAX_PREVIEW_TOOL_TEXT_CHARS) };
  }
  if (!nextContent.length) return undefined;
  return { content: nextContent };
}

function isClockSleepCallPayload(payload = {}) {
  const name = String(payload?.name || "").trim();
  const namespace = String(payload?.namespace || "").trim();
  return (name === "sleep" && (!namespace || namespace === "clock")) || name === "clock.sleep";
}

function previewRecordType(record) {
  const payload = record?.payload || {};
  if (record?.type === "event_msg") {
    if (PREVIEW_EVENT_TYPES.has(payload.type)) return payload.type;
    if (payload.type === "item_completed") {
      if (payload.item?.type === "UserMessage") return "item_user_message";
      if (payload.item?.type === "AgentMessage") return "item_agent_message";
      if (PREVIEW_PROCESS_ITEM_TYPES.has(payload.item?.type)) return "item_process";
    }
  }
  if (record?.type === "response_item") {
    if (payload.type === "message") {
      if (payload.role === "user") return "response_user_message";
      if (payload.role === "assistant") return "response_agent_message";
    }
    if (payload.type === "function_call" && isClockSleepCallPayload(payload)) {
      return "response_clock_sleep";
    }
    if (payload.type === "function_call_output" && payload.call_id) {
      return "response_function_call_output";
    }
  }
  if (record?.type === "turn_context") return "turn_context";
  return "";
}

function previewProcessItem(item, payload = null) {
  const { id, status } = item;
  switch (item.type) {
    case "CommandExecution":
      return {
        type: "commandExecution",
        id,
        status,
        command: Array.isArray(item.command) ? item.command.join(" ") : item.command,
        aggregatedOutput: truncateToolTextForRead(item.aggregated_output || "", MAX_PREVIEW_TOOL_TEXT_CHARS),
      };
    case "FileChange":
      return {
        type: "fileChange",
        id,
        status,
        changes: Object.keys(item.changes || {}).map((path) => ({ path })),
        ...(status === "failed" && item.stderr
          ? { error: { message: truncateToolTextForRead(item.stderr, MAX_PREVIEW_TOOL_TEXT_CHARS) } }
          : {}),
      };
    case "McpToolCall": {
      const compactResult = compactPreviewToolResult(item.result);
      return {
        type: "mcpToolCall",
        id,
        status,
        tool: item.tool,
        arguments: item.arguments,
        ...(compactResult ? { result: compactResult } : {}),
        error: item.error,
      };
    }
    case "ImageGeneration": {
      const savedPath = String(item.savedPath || item.saved_path || "").trim();
      const revisedPrompt = String(item.revisedPrompt || item.revised_prompt || "").trim();
      const startedAtMs = Number(payload?.started_at_ms ?? item.startedAtMs);
      const completedAtMs = Number(payload?.completed_at_ms ?? item.completedAtMs);
      return {
        type: "imageGeneration",
        id,
        status: status || "completed",
        ...(savedPath ? { savedPath } : {}),
        ...(revisedPrompt ? { revisedPrompt: revisedPrompt.slice(0, 400) } : {}),
        ...(!savedPath && typeof item.result === "string" && item.result.length > 64 ? { result: item.result } : {}),
        ...(Number.isFinite(startedAtMs) && startedAtMs > 0 ? { startedAtMs } : {}),
        ...(Number.isFinite(completedAtMs) && completedAtMs > 0 ? { completedAtMs } : {}),
      };
    }
    case "ImageView": {
      const viewPath = String(item.path || item.file_path || item.filePath || "").trim();
      if (!viewPath) return null;
      return {
        type: "imageView",
        id,
        status: status || "completed",
        path: viewPath,
      };
    }
    case "Extension": {
      const rawDuration = Number(item.durationMs ?? item.duration_ms);
      const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
      const startedAtMs = Number(payload?.started_at_ms ?? item.startedAtMs);
      const completedAtMs = Number(payload?.completed_at_ms ?? item.completedAtMs);
      const savedPath = String(item.savedPath || item.saved_path || "").trim();
      const isImageGen = item.kind === "image_gen.generation" || Boolean(savedPath);
      if (isImageGen) {
        const revisedPrompt = String(item.revisedPrompt || item.revised_prompt || "").trim();
        return {
          type: "imageGeneration",
          id,
          status: status || "completed",
          ...(savedPath ? { savedPath } : {}),
          ...(revisedPrompt ? { revisedPrompt: revisedPrompt.slice(0, 400) } : {}),
          ...(!savedPath && typeof item.result === "string" && item.result.length > 64 ? { result: item.result } : {}),
          ...(Number.isFinite(startedAtMs) && startedAtMs > 0 ? { startedAtMs } : {}),
          ...(Number.isFinite(completedAtMs) && completedAtMs > 0 ? { completedAtMs } : {}),
        };
      }
      return {
        type: "mcpToolCall",
        id,
        status: status || "completed",
        tool: item.kind,
        ...(durationMs ? { durationMs, arguments: { duration_ms: durationMs } } : {}),
        ...(Number.isFinite(startedAtMs) && startedAtMs > 0 ? { startedAtMs } : {}),
        ...(Number.isFinite(completedAtMs) && completedAtMs > 0 ? { completedAtMs } : {}),
      };
    }
    case "Reasoning":
      return item.summary_text?.length ? { type: "reasoning", id, summary: item.summary_text } : null;
    default:
      return null;
  }
}

function extractFunctionCallOutputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => (typeof part === "string" ? part : (typeof part?.text === "string" ? part.text : "")))
      .filter(Boolean)
      .join("\n");
  }
  if (output && typeof output === "object" && typeof output.text === "string") {
    return output.text;
  }
  return "";
}

function parseClockSleepCallItem(record) {
  const payload = record?.payload || {};
  const callId = String(payload.call_id || payload.id || "").trim();
  if (!callId) return null;
  let parsedArgs = {};
  if (typeof payload.arguments === "string" && payload.arguments.trim()) {
    try {
      parsedArgs = JSON.parse(payload.arguments);
    } catch {
      parsedArgs = {};
    }
  } else if (payload.arguments && typeof payload.arguments === "object") {
    parsedArgs = payload.arguments;
  }
  const rawDuration = Number(parsedArgs?.duration_ms ?? parsedArgs?.durationMs);
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
  const parsedTs = Date.parse(record?.timestamp || "");
  const startedAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : null;
  const namespace = String(payload.namespace || "").trim();
  const name = String(payload.name || "sleep").trim();
  const tool = name.includes(".") ? name : (namespace ? `${namespace}.${name}` : "clock.sleep");
  return {
    type: "mcpToolCall",
    id: callId,
    status: "inProgress",
    tool,
    ...(durationMs ? { durationMs, arguments: { duration_ms: durationMs } } : {}),
    ...(startedAtMs ? { startedAtMs } : {}),
  };
}

function responseMessageText(payload) {
  return (Array.isArray(payload?.content) ? payload.content : [])
    .filter((item) => ["input_text", "output_text", "text"].includes(item?.type) && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

function userItemImagePathCount(item) {
  return (Array.isArray(item?.content) ? item.content : [])
    .filter((part) => part?.type === "localImage" && part.path)
    .length;
}

function previewMessageIdentity(item) {
  if (item?.type === "userMessage") {
    const content = Array.isArray(item.content) ? item.content : [];
    const text = content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join("\n");
    const replies = Array.isArray(item.questionReplies)
      ? item.questionReplies.map((r) => `${r.question || ""}:${r.answer || ""}`).join("|")
      : "";
    const goal = item.goalContext?.objective || "";
    if (text || replies || goal) {
      return `user\n${text}\n${replies}${goal ? `\ngoal\n${goal}` : ""}`.trim();
    }
    const imgKey = content
      .map((part) => part?.path || part?.url || part?.name || "")
      .filter(Boolean)
      .join("\n");
    return `user-img\n${imgKey}`;
  }
  return item?.type === "agentMessage" ? `agent\n${String(item.text || "").trim()}` : "";
}

function previewMessageSource(type) {
  return type.startsWith("response_") ? "response" : "event";
}

function sameRecordedMessage(previous, candidate) {
  return previous
    && (previous.source !== candidate.source || previous.recordType !== candidate.recordType)
    && previous.identity
    && previous.identity === candidate.identity
    && Number.isFinite(previous.timestamp)
    && Number.isFinite(candidate.timestamp)
    && Math.abs(previous.timestamp - candidate.timestamp) <= DUPLICATE_MESSAGE_WINDOW_MS;
}

function isInjectedUserContext(text) {
  return /^(?:# AGENTS\.md instructions\b|<environment_context\b|<recommended_plugins\b|<skills_instructions\b|<permissions instructions\b|<collaboration_mode\b|<multi_agent_|<external_codex_apps_|<codex_apps_)/i.test(
    String(text || "").trimStart(),
  );
}

export function encodeTailCursor(offset) {
  return `${CURSOR_PREFIX}${Math.max(0, Number(offset) || 0)}`;
}

export function decodeTailCursor(cursor) {
  if (!String(cursor || "").startsWith(CURSOR_PREFIX)) return null;
  const offset = Number(String(cursor).slice(CURSOR_PREFIX.length));
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
}

export function encodeZstTurnCursor(index) {
  return `${ZST_CURSOR_PREFIX}${Math.max(0, Math.trunc(Number(index) || 0))}`;
}

export function decodeZstTurnCursor(cursor) {
  if (!String(cursor || "").startsWith(ZST_CURSOR_PREFIX)) return null;
  const index = Number(String(cursor).slice(ZST_CURSOR_PREFIX.length));
  return Number.isSafeInteger(index) && index >= 0 ? index : null;
}

function timestampSeconds(record, fallback = null) {
  const value = Date.parse(record?.timestamp || "");
  return Number.isFinite(value) ? Math.floor(value / 1000) : fallback;
}

function previewItem(turn, record, sequence, { automationNames = null } = {}) {
  const payload = record.payload || {};
  const type = previewRecordType(record);
  const id = payload.id || payload.item?.id || `tail-${turn.id}-${sequence}`;
  if (type === "item_user_message") {
    return normalizeCodexUserMessageItem({
      type: "userMessage",
      id,
      clientId: payload.client_id || null,
      content: Array.isArray(payload.item?.content) ? payload.item.content : [],
    }, { automationNames });
  }
  if (type === "user_message" || type === "response_user_message") {
    const rawContent = [];
    if (type === "response_user_message") {
      if (Array.isArray(payload.content)) rawContent.push(...payload.content);
    } else {
      for (const localPath of Array.isArray(payload.local_images) ? payload.local_images : []) {
        if (typeof localPath === "string" && localPath.trim()) {
          rawContent.push({ type: "local_image", path: localPath.trim() });
        } else if (localPath && typeof localPath === "object" && localPath.path) {
          rawContent.push({ type: "local_image", path: String(localPath.path) });
        }
      }
      for (const imgUrl of Array.isArray(payload.images) ? payload.images : []) {
        if (typeof imgUrl === "string" && imgUrl.trim()) {
          rawContent.push({ type: "image", url: imgUrl.trim() });
        } else if (imgUrl && typeof imgUrl === "object") {
          rawContent.push({ type: "image", ...(imgUrl.path ? { path: imgUrl.path } : { url: imgUrl.url || imgUrl.image_url || "" }) });
        }
      }
      rawContent.push({
        type: "text",
        text: payload.message || "",
        text_elements: payload.text_elements || [],
      });
    }
    return normalizeCodexUserMessageItem({
      type: "userMessage",
      id,
      clientId: payload.client_id || null,
      content: rawContent,
    }, { automationNames });
  }
  if (type === "item_agent_message") {
    const item = payload.item || {};
    const text = (Array.isArray(item.content) ? item.content : [])
      .filter((c) => typeof c?.text === "string")
      .map((c) => c.text)
      .join("\n");
    const delivery = item.delivery || payload.delivery || null;
    const questions = Array.isArray(item.questions) && item.questions.length
      ? item.questions
      : (Array.isArray(payload.questions) && payload.questions.length ? payload.questions : null);
    return normalizeCodexAgentMessageItem({
      type: "agentMessage",
      id,
      text,
      phase: item.phase || payload.phase || null,
      memoryCitation: item.memory_citation || payload.memory_citation || null,
      ...(delivery ? { delivery } : {}),
      ...(questions ? { questions } : {}),
    }, { automationNames });
  }
  return normalizeCodexAgentMessageItem({
    type: "agentMessage",
    id,
    text: type === "response_agent_message" ? responseMessageText(payload) : payload.message || "",
    phase: payload.phase || null,
    memoryCitation: payload.memory_citation || null,
  }, { automationNames });
}

function extractUserItemPlainText(item) {
  return (Array.isArray(item?.content) ? item.content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function isMessageRecordType(type) {
  return [
    "user_message",
    "agent_message",
    "response_user_message",
    "response_agent_message",
    "item_user_message",
    "item_agent_message",
  ].includes(type);
}

function createPreviewTurnBuilder({ automationNames = null } = {}) {
  const turns = [];
  const turnById = new Map();
  const pendingSleepCalls = new Map();
  let current = null;
  let pendingTurnCtx = null;
  let previousMessage = null;
  let sequence = 0;

  return {
    push(record, offset = 0) {
      const payload = record.payload || {};
      const type = previewRecordType(record);
      if (type === "turn_context") {
        const targetId = String(payload.turn_id || "").trim();
        const targetTurn = targetId ? (turnById.get(targetId) || (current?.id === targetId ? current : null)) : current;
        const ctxModel = String(payload.model || "").trim();
        const ctxEffort = String(payload.effort || payload.reasoning_effort || "").trim().toLowerCase();
        if (targetTurn) {
          if (ctxModel) targetTurn.model = ctxModel;
          if (ctxEffort) targetTurn.effort = ctxEffort;
        } else if (targetId) {
          pendingTurnCtx = { turnId: targetId, model: ctxModel, effort: ctxEffort };
        }
        return;
      }
      if (type === "task_started" && payload.turn_id) {
        const matchedCtx = pendingTurnCtx?.turnId === payload.turn_id ? pendingTurnCtx : null;
        pendingTurnCtx = null;
        current = {
          id: payload.turn_id,
          items: [],
          itemsView: "summary",
          status: "inProgress",
          error: null,
          startedAt: payload.started_at || timestampSeconds(record),
          completedAt: null,
          durationMs: null,
          ...(matchedCtx?.model ? { model: matchedCtx.model } : {}),
          ...(matchedCtx?.effort ? { effort: matchedCtx.effort } : {}),
          _offset: offset,
        };
        turns.push(current);
        turnById.set(current.id, current);
        previousMessage = null;
        sequence = 0;
        return;
      }
      if (!current) return;
      if (isMessageRecordType(type)) {
        const item = previewItem(current, record, sequence, { automationNames });
        const userPlainText = item.type === "userMessage" ? extractUserItemPlainText(item) : "";
        if (item.type !== "userMessage" || !isInjectedUserContext(userPlainText)) {
          const candidate = {
            identity: previewMessageIdentity(item),
            source: previewMessageSource(type),
            recordType: type,
            pathCount: item.type === "userMessage" ? userItemImagePathCount(item) : 0,
            timestamp: Date.parse(record.timestamp || ""),
          };
          if (sameRecordedMessage(previousMessage, candidate)) {
            const shouldReplace = item.type === "userMessage"
              ? (candidate.pathCount > previousMessage.pathCount || (candidate.pathCount === previousMessage.pathCount && candidate.recordType === "item_user_message"))
              : (candidate.source === "response" || candidate.recordType === "item_agent_message");
            if (shouldReplace) {
              const prevItem = current.items[previousMessage.index];
              let mergedItem = item;
              if (item.type === "agentMessage" && prevItem?.type === "agentMessage") {
                const preservedDelivery = item.delivery || prevItem.delivery || null;
                const preservedQuestions = Array.isArray(item.questions) && item.questions.length
                  ? item.questions
                  : (Array.isArray(prevItem.questions) && prevItem.questions.length ? prevItem.questions : null);
                const preservedMemoryCitation = item.memoryCitation || prevItem.memoryCitation || null;
                if (
                  preservedDelivery !== (item.delivery || null)
                  || preservedQuestions !== (item.questions || null)
                  || preservedMemoryCitation !== (item.memoryCitation || null)
                ) {
                  mergedItem = {
                    ...item,
                    ...(preservedDelivery ? { delivery: preservedDelivery } : {}),
                    ...(preservedQuestions ? { questions: preservedQuestions } : {}),
                    ...(preservedMemoryCitation ? { memoryCitation: preservedMemoryCitation } : {}),
                  };
                }
              }
              current.items[previousMessage.index] = mergedItem;
              previousMessage = { ...candidate, index: previousMessage.index };
            }
          } else {
            current.items.push(item);
            previousMessage = { ...candidate, index: current.items.length - 1 };
          }
        }
        sequence += 1;
      } else if (type === "response_clock_sleep") {
        const callTurnId = String(payload.internal_chat_message_metadata_passthrough?.turn_id || payload.turn_id || "").trim();
        const targetTurn = (callTurnId && turnById.get(callTurnId)) || current;
        const sleepItem = parseClockSleepCallItem(record);
        if (targetTurn && sleepItem && !pendingSleepCalls.has(sleepItem.id)) {
          const index = targetTurn.items.length;
          targetTurn.items.push(sleepItem);
          pendingSleepCalls.set(sleepItem.id, { turn: targetTurn, index });
        }
      } else if (type === "item_process") {
        const targetTurn = payload.turn_id ? turnById.get(payload.turn_id) : current;
        const item = previewProcessItem(payload.item, payload);
        if (targetTurn && item) {
          const pending = item.id ? pendingSleepCalls.get(item.id) : null;
          if (pending && pending.turn === targetTurn) {
            targetTurn.items[pending.index] = item;
            pendingSleepCalls.delete(item.id);
          } else {
            targetTurn.items.push(item);
          }
        }
      } else if (type === "response_function_call_output") {
        const callId = String(payload.call_id || "").trim();
        const pending = callId ? pendingSleepCalls.get(callId) : null;
        if (!pending) return;
        const targetItem = pending.turn.items[pending.index];
        const outText = extractFunctionCallOutputText(payload.output).trim();
        if (targetItem) {
          targetItem.status = /^aborted\b/i.test(outText) ? "interrupted" : "completed";
          if (outText) {
            targetItem.resultText = truncateToolTextForRead(outText, MAX_PREVIEW_TOOL_TEXT_CHARS);
          }
        }
        pendingSleepCalls.delete(callId);
      } else if (type === "task_complete" && payload.turn_id === current.id) {
        current.status = "completed";
        current.completedAt = payload.completed_at || timestampSeconds(record);
        current.durationMs = payload.duration_ms || null;
        for (const [callId, pending] of pendingSleepCalls.entries()) {
          if (pending.turn === current) {
            const targetItem = pending.turn.items[pending.index];
            if (targetItem && targetItem.status === "inProgress") {
              targetItem.status = "completed";
            }
            pendingSleepCalls.delete(callId);
          }
        }
      } else if (type === "turn_aborted" && (!payload.turn_id || payload.turn_id === current.id)) {
        current.status = "interrupted";
        current.completedAt = timestampSeconds(record);
        for (const [callId, pending] of pendingSleepCalls.entries()) {
          if (pending.turn === current) {
            const targetItem = pending.turn.items[pending.index];
            if (targetItem && targetItem.status === "inProgress") {
              targetItem.status = "interrupted";
            }
            pendingSleepCalls.delete(callId);
          }
        }
      }
    },
    finish(limit = null) {
      const collapsed = collapseSilentHeartbeatTurns(turns);
      if (limit === null || limit === undefined) return collapsed;
      return collapsed.slice(-Math.max(1, Number(limit) || 1));
    },
  };
}

function previewTurns(records, limit, { automationNames = null } = {}) {
  const builder = createPreviewTurnBuilder({ automationNames });
  for (const { record, offset } of records) {
    builder.push(record, offset);
  }
  return builder.finish(limit);
}

function matchesPreviewLinePrefix(prefixBuf) {
  if (prefixBuf.includes(BUF_TYPE_EVENT_MSG) || prefixBuf.includes(BUF_TYPE_TURN_CONTEXT)) {
    return true;
  }
  if (!prefixBuf.includes(BUF_TYPE_RESPONSE_ITEM)) {
    return false;
  }
  return Boolean(
    prefixBuf.includes(BUF_PAYLOAD_MESSAGE)
    || prefixBuf.includes(BUF_PAYLOAD_FUNCTION_CALL)
    || prefixBuf.includes(BUF_PAYLOAD_FUNCTION_CALL_OUTPUT),
  );
}

function matchesOversizedPreviewLinePrefix(prefixBuf, lineLength) {
  if (lineLength <= 0 || lineLength > MAX_OVERSIZED_PREVIEW_LINE_BYTES) {
    return false;
  }
  if (prefixBuf.includes(BUF_TYPE_EVENT_MSG) || prefixBuf.includes(BUF_TYPE_TURN_CONTEXT)) {
    return true;
  }
  if (!prefixBuf.includes(BUF_TYPE_RESPONSE_ITEM)) {
    return false;
  }
  if (prefixBuf.includes(BUF_PAYLOAD_MESSAGE)) {
    return true;
  }
  if (
    prefixBuf.includes(BUF_PAYLOAD_FUNCTION_CALL)
    && (prefixBuf.includes(BUF_CLOCK_SLEEP_NAME) || prefixBuf.includes(BUF_CLOCK_SLEEP_FULL_NAME))
  ) {
    return true;
  }
  return lineLength <= MAX_FUNCTION_CALL_OUTPUT_LINE_BYTES
    && prefixBuf.includes(BUF_PAYLOAD_FUNCTION_CALL_OUTPUT);
}

function matchesPreviewLineBuffer(lineBuf) {
  const mayBeEvent = lineBuf.includes(BUF_TYPE_EVENT_MSG);
  const mayBeResponseItem = lineBuf.includes(BUF_TYPE_RESPONSE_ITEM);
  const mayBeMessage = mayBeResponseItem
    && lineBuf.includes(BUF_PAYLOAD_MESSAGE);
  const mayBeClockSleepCall = mayBeResponseItem
    && lineBuf.includes(BUF_PAYLOAD_FUNCTION_CALL)
    && (lineBuf.includes(BUF_CLOCK_SLEEP_NAME) || lineBuf.includes(BUF_CLOCK_SLEEP_FULL_NAME));
  const mayBeShortFunctionCallOutput = lineBuf.length <= MAX_FUNCTION_CALL_OUTPUT_LINE_BYTES
    && mayBeResponseItem
    && lineBuf.includes(BUF_PAYLOAD_FUNCTION_CALL_OUTPUT);
  const mayBeTurnCtx = lineBuf.includes(BUF_TYPE_TURN_CONTEXT);
  return Boolean(mayBeEvent || mayBeMessage || mayBeClockSleepCall || mayBeShortFunctionCallOutput || mayBeTurnCtx);
}

function automationCacheSig(automationNames) {
  if (!(automationNames instanceof Map) || !automationNames.size) return "";
  return [...automationNames.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .join("|");
}

function getCachedLargePreview(cacheKey, mtimeMs, size) {
  const entry = largePreviewCache.get(cacheKey);
  if (!entry) return null;
  if (entry.mtimeMs !== mtimeMs || entry.size !== size) {
    largePreviewCache.delete(cacheKey);
    return null;
  }
  // Refresh insertion order for LRU eviction.
  largePreviewCache.delete(cacheKey);
  largePreviewCache.set(cacheKey, entry);
  return {
    turns: structuredClone(entry.result.turns),
    nextCursor: entry.result.nextCursor,
  };
}

function setCachedLargePreview(cacheKey, mtimeMs, size, result) {
  if (largePreviewCache.has(cacheKey)) {
    largePreviewCache.delete(cacheKey);
  }
  largePreviewCache.set(cacheKey, {
    mtimeMs,
    size,
    result: {
      turns: structuredClone(result.turns),
      nextCursor: result.nextCursor,
    },
  });
  while (largePreviewCache.size > LARGE_PREVIEW_CACHE_MAX) {
    const oldestKey = largePreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    largePreviewCache.delete(oldestKey);
  }
}

export async function readLargeThreadPreview(path, {
  endOffset = null,
  limit = 12,
  maxBytes = DEFAULT_TAIL_BYTES,
  maxScanBytes = null,
  automationNames = null,
} = {}) {
  const chunkBytes = Math.max(1024, Number(maxBytes) || DEFAULT_TAIL_BYTES);
  const explicitMaxScan = Number(maxScanBytes);
  const hasExplicitMaxScan = Number.isFinite(explicitMaxScan) && explicitMaxScan > 0;
  const baseScanLimit = hasExplicitMaxScan
    ? explicitMaxScan
    : Math.max(DEFAULT_MAX_SCAN_BYTES, chunkBytes * 4);
  const extendedScanLimit = hasExplicitMaxScan
    ? baseScanLimit
    : Math.max(baseScanLimit, FALLBACK_NO_TURN_MAX_SCAN_BYTES);

  const file = await open(path, "r");
  try {
    const fileStat = await file.stat();
    const size = fileStat.size;
    const end = Number.isSafeInteger(endOffset) ? Math.min(Math.max(0, endOffset), size) : size;
    const cacheKey = `${path}\0${end}\0${limit}\0${chunkBytes}\0${baseScanLimit}\0${automationCacheSig(automationNames)}`;
    const cached = getCachedLargePreview(cacheKey, fileStat.mtimeMs, size);
    if (cached) return cached;

    const chunks = [];
    let scanEnd = end;
    let scanned = 0;
    let taskStartedCount = 0;
    let totalMatchedRecords = 0;

    while (scanEnd > 0) {
      const activeLimit = taskStartedCount === 0 && totalMatchedRecords > 0
        ? extendedScanLimit
        : baseScanLimit;
      if (scanned >= activeLimit) break;

      const start = Math.max(0, scanEnd - Math.min(chunkBytes, activeLimit - scanned));
      const buffer = Buffer.allocUnsafe(scanEnd - start);
      if (buffer.length) await file.read(buffer, 0, buffer.length, start);
      scanned += buffer.length;

      const firstNewline = start > 0 ? buffer.indexOf(0x0a) : -1;
      if (start > 0 && (firstNewline < 0 || firstNewline === buffer.length - 1)) {
        if (firstNewline === buffer.length - 1) {
          // Chunk ends on the trailing '\n' of a single line longer than chunkBytes.
          // Probe backward without UTF-8 decoding to locate its start, then check the prefix
          // so oversized user/agent messages (e.g. inline base64 images) are preserved while
          // giant tool outputs / compaction records are skipped cheaply.
          let probeEnd = start;
          let lineStart = 0;
          let foundBoundary = false;
          while (probeEnd > 0 && scanned < activeLimit) {
            const probeSize = Math.min(OVERSIZED_LINE_PROBE_CHUNK_BYTES, probeEnd, activeLimit - scanned);
            if (probeSize <= 0) break;
            const probeStart = probeEnd - probeSize;
            const probeBuf = Buffer.allocUnsafe(probeSize);
            await file.read(probeBuf, 0, probeSize, probeStart);
            scanned += probeSize;
            const prevNl = probeBuf.lastIndexOf(0x0a);
            if (prevNl >= 0) {
              lineStart = probeStart + prevNl + 1;
              foundBoundary = true;
              break;
            }
            probeEnd = probeStart;
          }
          if (!foundBoundary && probeEnd === 0) {
            lineStart = 0;
            foundBoundary = true;
          }
          if (!foundBoundary) {
            scanEnd = probeEnd;
            break;
          }
          const lineEnd = scanEnd - 1;
          const lineLength = lineEnd - lineStart;
          if (lineLength > 0 && lineLength <= MAX_OVERSIZED_PREVIEW_LINE_BYTES) {
            const prefixLen = Math.min(ZST_LINE_PREFIX_BYTES, lineLength);
            const prefixBuf = Buffer.allocUnsafe(prefixLen);
            await file.read(prefixBuf, 0, prefixLen, lineStart);
            if (matchesOversizedPreviewLinePrefix(prefixBuf, lineLength)) {
              const fullLineBuf = Buffer.allocUnsafe(lineLength);
              await file.read(fullLineBuf, 0, lineLength, lineStart);
              if (matchesPreviewLineBuffer(fullLineBuf)) {
                let record = null;
                try { record = JSON.parse(fullLineBuf.toString("utf8")); } catch {}
                const recType = record ? previewRecordType(record) : "";
                if (recType) {
                  chunks.push([{ record, offset: lineStart }]);
                  totalMatchedRecords += 1;
                  if (recType === "task_started") {
                    taskStartedCount += 1;
                  }
                }
              }
            }
          }
          scanEnd = lineStart;
          if (scanEnd === 0) break;
          if (taskStartedCount >= limit) {
            const ordered = [];
            for (let i = chunks.length - 1; i >= 0; i -= 1) {
              ordered.push(...chunks[i]);
            }
            const collapsedCount = previewTurns(ordered, limit * 8, { automationNames }).length;
            if (collapsedCount >= limit) break;
          }
          continue;
        }
        // Chunk sits entirely inside an unterminated trailing line; step back without UTF-8 allocation.
        scanEnd = start;
        continue;
      }
      let position = start > 0 ? firstNewline + 1 : 0;
      const olderBoundary = start + position;
      const chunkRecords = [];
      while (position < buffer.length) {
        const newline = buffer.indexOf(0x0a, position);
        if (newline < 0) break;
        const offset = start + position;
        const lineBuf = buffer.subarray(position, newline);
        position = newline + 1;

        if (!matchesPreviewLineBuffer(lineBuf)) continue;

        const line = lineBuf.toString("utf8");
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const recType = previewRecordType(record);
        if (recType) {
          chunkRecords.push({ record, offset });
          totalMatchedRecords += 1;
          if (recType === "task_started") {
            taskStartedCount += 1;
          }
        }
      }
      if (chunkRecords.length) {
        chunks.push(chunkRecords);
      }
      if (start === 0) break;
      if (taskStartedCount >= limit) {
        const ordered = [];
        for (let i = chunks.length - 1; i >= 0; i -= 1) {
          ordered.push(...chunks[i]);
        }
        const collapsedCount = previewTurns(ordered, limit * 8, { automationNames }).length;
        if (collapsedCount >= limit) break;
      }
      scanEnd = olderBoundary > start && olderBoundary < scanEnd ? olderBoundary : start;
    }

    const records = [];
    for (let i = chunks.length - 1; i >= 0; i -= 1) {
      records.push(...chunks[i]);
    }
    const selected = previewTurns(records, limit, { automationNames });
    const nextOffset = selected[0]?._offset ?? scanEnd;
    const turns = selected.map(({ _offset, ...turn }) => turn);
    const result = {
      turns,
      nextCursor: nextOffset > 0 ? encodeTailCursor(nextOffset) : null,
    };
    setCachedLargePreview(cacheKey, fileStat.mtimeMs, size, result);
    return result;
  } finally {
    await file.close();
  }
}

function getCachedCompressedPreview(cacheKey, mtimeMs, size) {
  const entry = compressedPreviewCache.get(cacheKey);
  if (!entry) return null;
  if (entry.mtimeMs !== mtimeMs || entry.size !== size) {
    compressedPreviewCache.delete(cacheKey);
    return null;
  }
  compressedPreviewCache.delete(cacheKey);
  compressedPreviewCache.set(cacheKey, entry);
  return entry.turns;
}

function setCachedCompressedPreview(cacheKey, mtimeMs, size, turns) {
  if (compressedPreviewCache.has(cacheKey)) {
    compressedPreviewCache.delete(cacheKey);
  }
  compressedPreviewCache.set(cacheKey, {
    mtimeMs,
    size,
    turns: structuredClone(turns),
  });
  while (compressedPreviewCache.size > COMPRESSED_PREVIEW_CACHE_MAX) {
    const oldestKey = compressedPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    compressedPreviewCache.delete(oldestKey);
  }
}

function sliceCompressedPreviewTurns(allTurns, { endIndex = null, limit = 12 } = {}) {
  const totalTurns = allTurns.length;
  if (limit === null || limit === undefined) {
    return {
      turns: structuredClone(allTurns),
      nextCursor: null,
      totalTurns,
    };
  }
  const end = Number.isSafeInteger(endIndex)
    ? Math.min(totalTurns, Math.max(0, endIndex))
    : totalTurns;
  const lim = Math.max(1, Number(limit) || 12);
  const start = Math.max(0, end - lim);
  return {
    turns: structuredClone(allTurns.slice(start, end)),
    nextCursor: start > 0 ? encodeZstTurnCursor(start) : null,
    totalTurns,
  };
}

/**
 * Stream-decompress a `.jsonl.zst` Codex rollout file while early-dropping
 * oversized tool-output / compaction records so multi-hundred-MB rollouts load quickly.
 */
export async function readCompressedThreadPreview(zstPath, {
  endIndex = null,
  limit = 12,
  automationNames = null,
} = {}) {
  if (!zstPath || typeof zlib.createZstdDecompress !== "function") {
    return { turns: [], nextCursor: null, totalTurns: 0 };
  }
  const fileStat = await stat(zstPath);
  if (!fileStat.isFile() || fileStat.size <= 0) {
    return { turns: [], nextCursor: null, totalTurns: 0 };
  }

  const cacheKey = `${zstPath}\0${automationCacheSig(automationNames)}`;
  const cachedTurns = getCachedCompressedPreview(cacheKey, fileStat.mtimeMs, fileStat.size);
  if (cachedTurns) {
    return sliceCompressedPreviewTurns(cachedTurns, { endIndex, limit });
  }

  const builder = createPreviewTurnBuilder({ automationNames });
  const processLineBuffer = (lineBuf) => {
    if (!lineBuf.length || lineBuf.length > MAX_ZST_RECORD_LINE_BYTES) return;
    if (!matchesPreviewLineBuffer(lineBuf)) return;
    let record;
    try {
      record = JSON.parse(lineBuf.toString("utf8"));
    } catch {
      return;
    }
    if (previewRecordType(record)) {
      builder.push(record, 0);
    }
  };

  const rs = createReadStream(zstPath, { highWaterMark: 256 * 1024 });
  const dec = zlib.createZstdDecompress();
  rs.on("error", (err) => {
    if (!dec.destroyed) dec.destroy(err);
  });
  rs.pipe(dec);

  let lineChunks = [];
  let lineBytes = 0;
  let dropping = false;
  let prefixChecked = false;
  let prefixIsFco = false;

  try {
    for await (const chunk of dec) {
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl < 0) {
          if (!dropping) {
            const slice = chunk.subarray(pos);
            if (slice.length) {
              if (lineBytes + slice.length > MAX_ZST_RECORD_LINE_BYTES) {
                dropping = true;
                lineChunks = [];
                lineBytes = 0;
                prefixChecked = false;
                prefixIsFco = false;
              } else {
                lineChunks.push(Buffer.from(slice));
                lineBytes += slice.length;
                if (!prefixChecked && lineBytes >= ZST_LINE_PREFIX_BYTES) {
                  prefixChecked = true;
                  const firstBuf = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
                  const prefixView = firstBuf.subarray(0, ZST_LINE_PREFIX_BYTES);
                  if (!matchesPreviewLinePrefix(prefixView)) {
                    dropping = true;
                    lineChunks = [];
                    lineBytes = 0;
                    prefixIsFco = false;
                  } else {
                    prefixIsFco = !prefixView.includes(BUF_TYPE_EVENT_MSG)
                      && prefixView.includes(BUF_TYPE_RESPONSE_ITEM)
                      && prefixView.includes(BUF_PAYLOAD_FUNCTION_CALL_OUTPUT);
                  }
                }
                if (!dropping && prefixIsFco && lineBytes > MAX_FUNCTION_CALL_OUTPUT_LINE_BYTES) {
                  dropping = true;
                  lineChunks = [];
                  lineBytes = 0;
                }
              }
            }
          }
          break;
        }

        if (dropping) {
          dropping = false;
          lineChunks = [];
          lineBytes = 0;
          prefixChecked = false;
          prefixIsFco = false;
        } else if (lineChunks.length === 0) {
          processLineBuffer(chunk.subarray(pos, nl));
        } else {
          const tail = chunk.subarray(pos, nl);
          if (lineBytes + tail.length <= MAX_ZST_RECORD_LINE_BYTES) {
            if (tail.length) lineChunks.push(Buffer.from(tail));
            const fullLine = lineChunks.length === 1
              ? lineChunks[0]
              : Buffer.concat(lineChunks, lineBytes + tail.length);
            processLineBuffer(fullLine);
          }
          lineChunks = [];
          lineBytes = 0;
          prefixChecked = false;
          prefixIsFco = false;
        }
        pos = nl + 1;
      }
    }
    if (!dropping && lineChunks.length > 0 && lineBytes <= MAX_ZST_RECORD_LINE_BYTES) {
      const fullLine = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
      processLineBuffer(fullLine);
    }
  } finally {
    if (!rs.destroyed) rs.destroy();
    if (!dec.destroyed) dec.destroy();
  }

  const allTurns = builder.finish(null).map(({ _offset, ...turn }) => turn);
  setCachedCompressedPreview(cacheKey, fileStat.mtimeMs, fileStat.size, allTurns);
  return sliceCompressedPreviewTurns(allTurns, { endIndex, limit });
}
