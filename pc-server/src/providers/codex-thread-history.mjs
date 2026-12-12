import { open, stat } from "node:fs/promises";
import {
  collapseSilentHeartbeatTurns,
  normalizeCodexAgentMessageItem,
  normalizeCodexUserMessageItem,
} from "../codex-input-clean.mjs";
import {
  decodeTailCursor,
  decodeZstTurnCursor,
  readCompressedThreadPreview,
  readLargeThreadPreview,
} from "./codex-large-preview.mjs";

export const LARGE_THREAD_BYTES = 2 * 1024 * 1024;
const ACTIVITY_SCAN_BYTES = 256 * 1024;

export function normalizeCodexAsyncQuestions(rawQuestions = []) {
  const list = Array.isArray(rawQuestions) ? rawQuestions : [];
  const validEntries = [];
  for (const q of list) {
    if (!q || typeof q !== "object") continue;
    const question = String(q.title || q.question || q.prompt || "").trim();
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((opt) => (typeof opt === "string"
        ? { label: opt.trim(), description: "" }
        : {
            label: String(opt?.label ?? opt?.name ?? opt?.value ?? "").trim(),
            description: String(opt?.description || "").trim(),
          }))
      .filter((opt) => opt.label);
    if (!question && !options.length) continue;
    validEntries.push({ raw: q, question, options });
  }
  return validEntries.map((entry, idx) => ({
    id: String(entry.raw.id || `q_${idx}`),
    header: String(entry.raw.header || (validEntries.length > 1 ? `问题 ${idx + 1}` : "待确认")),
    question: entry.question,
    isOther: true,
    multiSelect: Boolean(entry.raw.multiSelect ?? entry.raw.is_multi_select),
    options: entry.options,
  }));
}

export function buildCodexAsyncQuestionSignature(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  if (!list.length) return "";
  return JSON.stringify(
    list.map((q) => [
      String(q?.question || q?.title || "").trim(),
      Boolean(q?.multiSelect),
      (Array.isArray(q?.options) ? q.options : [])
        .map((opt) => String(opt?.label ?? opt ?? "").trim())
        .filter(Boolean),
    ]),
  );
}

export function extractPendingCodexAsyncQuestionsFromTurns(turns = []) {
  if (!Array.isArray(turns) || !turns.length) return null;
  const lastTurn = turns[turns.length - 1];
  if (!lastTurn || (lastTurn.status !== "inProgress" && lastTurn.status !== "running")) {
    return null;
  }
  const items = Array.isArray(lastTurn.items) ? lastTurn.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage") return null;
    const isAsyncQuestionMsg = item.delivery === "async" || (Array.isArray(item.questions) && item.questions.length > 0);
    if (item.type === "agentMessage" && isAsyncQuestionMsg) {
      const questions = normalizeCodexAsyncQuestions(item.questions);
      if (questions.length) {
        return {
          turnId: String(lastTurn.id || ""),
          itemId: String(item.id || ""),
          questions,
        };
      }
    }
    if (
      item.type === "agentMessage"
      && !isAsyncQuestionMsg
      && item.phase !== "commentary"
      && String(item.text || "").trim()
    ) {
      return null;
    }
  }
  return null;
}

export function formatCodexAsyncQuestionReply(questions = [], answers = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const answerMap = answers && typeof answers === "object" ? answers : {};
  const lines = [];
  list.forEach((q, idx) => {
    const qId = String(q?.id || `q_${idx}`);
    const entry = answerMap[qId];
    const values = Array.isArray(entry?.answers)
      ? entry.answers
      : (Array.isArray(entry) ? entry : (entry !== undefined && entry !== null ? [String(entry)] : []));
    const answerText = values.map((s) => String(s || "").trim()).filter(Boolean).join("、");
    if (!answerText) return;
    if (list.length === 1) {
      lines.push(answerText);
    } else {
      lines.push(`${idx + 1}. ${q?.question || q?.title || q?.header || qId}\n回答：${answerText}`);
    }
  });
  return lines.join("\n\n").trim();
}

function parseTurnRolloutMeta(chunk) {
  const times = new Map();
  const contexts = new Map();
  for (const line of chunk.split("\n")) {
    const hasStarted = line.includes('"task_started"');
    const hasContext = line.includes('"turn_context"');
    if (!hasStarted && !hasContext) continue;
    try {
      const record = JSON.parse(line);
      const payload = record?.payload;
      if (!payload || typeof payload !== "object") continue;
      if (hasStarted && record?.type === "event_msg" && payload.type === "task_started" && payload.turn_id) {
        const startedAt = Number(payload.started_at) || Math.floor(Date.parse(record.timestamp || "") / 1000);
        if (Number.isFinite(startedAt) && startedAt > 0) times.set(payload.turn_id, startedAt);
      } else if (hasContext && record?.type === "turn_context" && payload.turn_id) {
        const model = String(payload.model || "").trim();
        const effort = String(payload.effort || payload.reasoning_effort || "").trim().toLowerCase();
        if (model || effort) {
          contexts.set(payload.turn_id, { model, effort });
        }
      }
    } catch {
      // Ignore malformed trailing lines.
    }
  }
  return { times, contexts };
}

export async function readRecentRolloutTurnMeta(rolloutPath, maxBytes = ACTIVITY_SCAN_BYTES) {
  if (!rolloutPath) return { times: new Map(), contexts: new Map() };
  let file;
  try {
    file = await open(rolloutPath, "r");
    const { size } = await file.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.allocUnsafe(size - start);
    if (buf.length) await file.read(buf, 0, buf.length, start);
    return parseTurnRolloutMeta(buf.toString("utf8"));
  } catch {
    return { times: new Map(), contexts: new Map() };
  } finally {
    await file?.close().catch(() => {});
  }
}

export async function readRecentRolloutTurnTimes(rolloutPath, maxBytes = ACTIVITY_SCAN_BYTES) {
  const meta = await readRecentRolloutTurnMeta(rolloutPath, maxBytes);
  return meta.times;
}

function normalizeCodexTurns(turns = [], automationNames = null) {
  if (!Array.isArray(turns)) return turns;
  return turns.map((turn, idx) => {
    if (!turn || !Array.isArray(turn.items)) {
      return turn ? { ...turn, _sourceIndex: idx } : turn;
    }
    const normalizedItems = [];
    for (const rawItem of turn.items) {
      let item = rawItem;
      if (item?.type === "userMessage") {
        item = normalizeCodexUserMessageItem(item, { automationNames });
      } else if (item?.type === "agentMessage") {
        item = normalizeCodexAgentMessageItem(item, { automationNames });
        const prev = normalizedItems[normalizedItems.length - 1];
        const currText = String(item?.text || "").trim();
        const prevText = prev?.type === "agentMessage" ? String(prev.text || "").trim() : "";
        if (prev?.type === "agentMessage" && currText && currText === prevText) {
          const prevHasQ = Array.isArray(prev.questions) && prev.questions.length > 0;
          const currHasQ = Array.isArray(item.questions) && item.questions.length > 0;
          if (!prevHasQ || !currHasQ || JSON.stringify(prev.questions) === JSON.stringify(item.questions)) {
            normalizedItems[normalizedItems.length - 1] = {
              ...prev,
              ...item,
              phase: item.phase || prev.phase || null,
              ...(item.delivery || prev.delivery ? { delivery: item.delivery || prev.delivery } : {}),
              ...(currHasQ ? { questions: item.questions } : (prevHasQ ? { questions: prev.questions } : {})),
              ...(item.memoryCitation || prev.memoryCitation ? { memoryCitation: item.memoryCitation || prev.memoryCitation } : {}),
              ...(item.heartbeat || prev.heartbeat ? { heartbeat: item.heartbeat || prev.heartbeat } : {}),
            };
            continue;
          }
        }
      } else if (item?.type === "ImageGeneration" || item?.type === "imageGeneration") {
        const savedPath = String(item.savedPath || item.saved_path || "").trim();
        const revisedPrompt = String(item.revisedPrompt || item.revised_prompt || "").trim();
        item = {
          ...item,
          type: "imageGeneration",
          status: item.status || "completed",
          ...(savedPath ? { savedPath } : {}),
          ...(revisedPrompt ? { revisedPrompt: revisedPrompt.slice(0, 400) } : {}),
        };
      } else if (item?.type === "ImageView" || item?.type === "imageView") {
        const viewPath = String(item.path || item.file_path || item.filePath || "").trim();
        item = {
          ...item,
          type: "imageView",
          status: item.status || "completed",
          path: viewPath,
        };
      } else if (item?.type === "Extension" || item?.type === "extension") {
        const savedPath = String(item.savedPath || item.saved_path || "").trim();
        const isImageGen = item.kind === "image_gen.generation" || Boolean(savedPath);
        if (isImageGen) {
          const revisedPrompt = String(item.revisedPrompt || item.revised_prompt || "").trim();
          item = {
            type: "imageGeneration",
            id: item.id || "",
            status: item.status || "completed",
            ...(savedPath ? { savedPath } : {}),
            ...(revisedPrompt ? { revisedPrompt: revisedPrompt.slice(0, 400) } : {}),
            ...(!savedPath && typeof item.result === "string" && item.result.length > 64 ? { result: item.result } : {}),
          };
        } else {
          const rawDuration = Number(item.durationMs ?? item.duration_ms);
          const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
          item = {
            type: "mcpToolCall",
            id: item.id || "",
            status: item.status || "completed",
            tool: item.kind || item.tool || "extension",
            ...(durationMs ? { durationMs, arguments: { duration_ms: durationMs } } : {}),
          };
        }
      }
      normalizedItems.push(item);
    }
    return {
      ...turn,
      _sourceIndex: idx,
      items: normalizedItems,
    };
  });
}

function stripTurnSourceIndexes(turns = []) {
  return turns.map((turn) => {
    if (!turn || typeof turn !== "object") return turn;
    const { _sourceIndex: _si, _firstSourceIndex: _fsi, ...cleanTurn } = turn;
    return cleanTurn;
  });
}

async function resolveRolloutFiles(rolloutPath) {
  const rawPath = String(rolloutPath || "").trim();
  if (!rawPath) {
    return { jsonlPath: "", jsonlSize: 0, zstPath: "", zstSize: 0 };
  }
  if (rawPath.endsWith(".zst")) {
    try {
      const st = await stat(rawPath);
      if (st.isFile() && st.size > 0) {
        return { jsonlPath: "", jsonlSize: 0, zstPath: rawPath, zstSize: st.size };
      }
    } catch {}
    return { jsonlPath: "", jsonlSize: 0, zstPath: "", zstSize: 0 };
  }
  try {
    const st = await stat(rawPath);
    if (st.isFile() && st.size > 0) {
      return { jsonlPath: rawPath, jsonlSize: st.size, zstPath: "", zstSize: 0 };
    }
  } catch {}
  const zstCandidate = `${rawPath}.zst`;
  try {
    const st = await stat(zstCandidate);
    if (st.isFile() && st.size > 0) {
      return { jsonlPath: "", jsonlSize: 0, zstPath: zstCandidate, zstSize: st.size };
    }
  } catch {}
  return { jsonlPath: "", jsonlSize: 0, zstPath: "", zstSize: 0 };
}

export async function loadCodexThreadHistory({
  client = null,
  getClient = null,
  rawId,
  indexedThread = null,
  cursor = null,
  detail = "auto",
  limit = 12,
  largeBytesThreshold = LARGE_THREAD_BYTES,
  automationNames = null,
} = {}) {
  const rolloutPath = indexedThread?.rolloutPath || indexedThread?.path || "";
  let rolloutFiles = await resolveRolloutFiles(rolloutPath);

  const zstEndIndex = cursor ? decodeZstTurnCursor(cursor) : null;
  if (zstEndIndex !== null && rolloutFiles.zstPath) {
    const preview = await readCompressedThreadPreview(rolloutFiles.zstPath, {
      endIndex: zstEndIndex,
      limit: detail === "full" ? null : limit,
      automationNames,
    });
    const baseThread = indexedThread || {
      id: rawId,
      preview: "",
      cwd: "",
      createdAt: 0,
      updatedAt: 0,
      model: "",
      reasoningEffort: "",
    };
    return {
      thread: {
        ...baseThread,
        id: rawId,
        turns: stripTurnSourceIndexes(preview.turns),
        largeHistory: true,
      },
      nextCursor: preview.nextCursor,
    };
  }

  const endOffset = cursor ? decodeTailCursor(cursor) : null;
  const forcePreview = Boolean(endOffset !== null)
    || (detail !== "full" && rolloutFiles.jsonlSize >= largeBytesThreshold);

  if (forcePreview && rolloutFiles.jsonlPath && rolloutFiles.jsonlSize > 0) {
    const preview = await readLargeThreadPreview(rolloutFiles.jsonlPath, {
      endOffset,
      limit,
      automationNames,
    });
    const baseThread = indexedThread || {
      id: rawId,
      preview: "",
      cwd: "",
      createdAt: 0,
      updatedAt: 0,
      model: "",
      reasoningEffort: "",
    };
    return {
      thread: {
        ...baseThread,
        id: rawId,
        turns: stripTurnSourceIndexes(preview.turns),
        largeHistory: true,
      },
      nextCursor: preview.nextCursor,
    };
  }

  const hasLocalRollout = rolloutFiles.zstSize > 0 || rolloutFiles.jsonlSize > 0;
  let activeClient = client;
  let clientError = null;
  if (!activeClient && typeof getClient === "function") {
    try {
      activeClient = await getClient();
    } catch (err) {
      if (!hasLocalRollout) throw err;
      clientError = err;
    }
  }
  if (!activeClient && !hasLocalRollout) {
    throw new Error("Codex 客户端不可用");
  }

  let result = null;
  let rpcError = clientError || (!activeClient ? new Error("Codex 客户端不可用") : null);
  let preloadedMeta = null;
  if (activeClient) {
    const [rpcRes, metaRes] = await Promise.all([
      activeClient.request("thread/read", {
        threadId: rawId,
        includeTurns: true,
      }).catch((err) => {
        if (hasLocalRollout) {
          rpcError = err;
          return null;
        }
        throw err;
      }),
      rolloutFiles.jsonlPath ? readRecentRolloutTurnMeta(rolloutFiles.jsonlPath) : Promise.resolve(null),
    ]);
    result = rpcRes;
    preloadedMeta = metaRes;
  }

  const thread = result?.thread || result || { id: rawId, turns: [] };
  const rpcRolloutPath = thread.path || thread.rolloutPath || "";
  if (
    rolloutFiles.jsonlSize === 0
    && rolloutFiles.zstSize === 0
    && rpcRolloutPath
    && rpcRolloutPath !== rolloutPath
  ) {
    rolloutFiles = await resolveRolloutFiles(rpcRolloutPath);
  }

  if (rpcError || !Array.isArray(thread.turns) || thread.turns.length === 0) {
    if (rolloutFiles.zstPath && rolloutFiles.zstSize > 0) {
      const preview = await readCompressedThreadPreview(rolloutFiles.zstPath, {
        endIndex: null,
        limit: detail === "full" ? null : limit,
        automationNames,
      });
      if (preview.turns.length > 0 || !rpcError) {
        return {
          thread: {
            ...(indexedThread || {}),
            ...thread,
            id: rawId,
            turns: stripTurnSourceIndexes(preview.turns),
            ...(preview.nextCursor ? { largeHistory: true } : {}),
          },
          nextCursor: preview.nextCursor,
        };
      }
    } else if (rolloutFiles.jsonlPath && rolloutFiles.jsonlSize > 0) {
      const preview = await readLargeThreadPreview(rolloutFiles.jsonlPath, {
        endOffset: null,
        limit: detail === "full" ? 1000 : limit,
        automationNames,
      });
      if (preview.turns.length > 0) {
        return {
          thread: {
            ...(indexedThread || {}),
            ...thread,
            id: rawId,
            turns: stripTurnSourceIndexes(preview.turns),
            ...(detail !== "full" && preview.nextCursor ? { largeHistory: true } : {}),
          },
          nextCursor: detail === "full" ? null : preview.nextCursor,
        };
      }
    }
    if (rpcError) throw rpcError;
  }

  if (Array.isArray(thread.turns)) {
    thread.turns = normalizeCodexTurns(thread.turns, automationNames);
  }
  const resolvedRolloutPath = rolloutFiles.jsonlPath || rpcRolloutPath || rolloutPath;
  if (Array.isArray(thread.turns) && resolvedRolloutPath && !resolvedRolloutPath.endsWith(".zst")) {
    const meta = (preloadedMeta && resolvedRolloutPath === rolloutPath)
      ? preloadedMeta
      : await readRecentRolloutTurnMeta(resolvedRolloutPath);
    for (const turn of thread.turns) {
      if (!turn.startedAt && meta.times.has(turn.id)) {
        turn.startedAt = meta.times.get(turn.id);
      }
      const ctx = meta.contexts.get(turn.id);
      if (ctx) {
        if (!turn.model && ctx.model) turn.model = ctx.model;
        if (!turn.effort && ctx.effort) turn.effort = ctx.effort;
      }
    }
  }
  if (detail !== "full" && Array.isArray(thread.turns)) {
    const allTurns = thread.turns;
    let end = allTurns.length;
    if (typeof cursor === "string" && cursor.startsWith("turn:")) {
      const parsedEnd = Number(cursor.slice(5));
      if (Number.isFinite(parsedEnd)) {
        end = Math.min(allTurns.length, Math.max(0, Math.trunc(parsedEnd)));
      }
    }
    const collapsed = collapseSilentHeartbeatTurns(allTurns.slice(0, end));
    const lim = Math.max(1, Number(limit) || 12);
    if (end < allTurns.length || collapsed.length > lim || collapsed.length !== end) {
      const startCollapsed = Math.max(0, collapsed.length - lim);
      const sliced = collapsed.slice(startCollapsed);
      const firstSourceIdx = Number.isInteger(sliced[0]?._firstSourceIndex)
        ? sliced[0]._firstSourceIndex
        : (Number.isInteger(sliced[0]?._sourceIndex) ? sliced[0]._sourceIndex : startCollapsed);
      const hasOlder = firstSourceIdx > 0;
      return {
        thread: {
          ...thread,
          turns: stripTurnSourceIndexes(sliced),
          ...(hasOlder ? { largeHistory: true } : {}),
        },
        nextCursor: hasOlder ? `turn:${firstSourceIdx}` : null,
      };
    }
    thread.turns = stripTurnSourceIndexes(collapsed);
  } else if (Array.isArray(thread.turns)) {
    thread.turns = stripTurnSourceIndexes(thread.turns);
  }
  return {
    thread,
    nextCursor: null,
  };
}
