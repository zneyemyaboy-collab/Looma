import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import { basename, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { resolveUserHome } from "../platform.mjs";
import { cleanPreviewText } from "../thread-display.mjs";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SESSION_CACHE = new Map();
const MAX_CACHE_ENTRIES = 180;

export const DEEPSEEK_FALLBACK_MODELS = Object.freeze([
  Object.freeze({
    id: '["deepseek-official","deepseek-v4-flash"]',
    model: '["deepseek-official","deepseek-v4-flash"]',
    displayName: "DeepSeek V4 Flash",
    provider: "deepseek",
    isDefault: true,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["off", "low", "high", "max"],
  }),
  Object.freeze({
    id: '["deepseek-official","deepseek-flash"]',
    model: '["deepseek-official","deepseek-flash"]',
    displayName: "DeepSeek-V4.1-Flash",
    provider: "deepseek",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["off", "low", "high", "max"],
  }),
  Object.freeze({
    id: '["deepseek-official","deepseek-v4-pro"]',
    model: '["deepseek-official","deepseek-v4-pro"]',
    displayName: "DeepSeek-V4-Pro",
    provider: "deepseek",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["off", "low", "high", "max"],
  }),
  Object.freeze({
    id: '["deepseek-account","deepseek-flash"]',
    model: '["deepseek-account","deepseek-flash"]',
    displayName: "DeepSeek-V4.1-Flash (账号)",
    provider: "deepseek",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["off", "low", "high", "max"],
  }),
  Object.freeze({
    id: '["deepseek-account","deepseek-v4-pro"]',
    model: '["deepseek-account","deepseek-v4-pro"]',
    displayName: "DeepSeek-V4-Pro (账号)",
    provider: "deepseek",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["off", "low", "high", "max"],
  }),
]);

function dshSessionsRoot({ env = process.env, homeDir = "" } = {}) {
  const home = String(homeDir || "").trim() || resolveUserHome(env, process.platform, os.homedir());
  return resolve(home, ".dsh", "sessions");
}

function toUnixSec(value, fallbackSec = 0) {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || num <= 0) return fallbackSec;
  return num > 10_000_000_000 ? Math.floor(num / 1000) : Math.floor(num);
}

/**
 * Node v24 zlib.zstdDecompressSync decodes only the first zstd frame in a buffer.
 * DeepSeek Harness appends one compressed zstd frame per journal flush, so we split
 * on the 4-byte zstd frame magic (0x28 0xb5 0x2f 0xfd) with greedy merging when
 * those 4 bytes occur incidentally inside a frame payload.
 */
export function decompressMultiFrameZstd(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "";
  const offsets = [];
  let pos = 0;
  while (pos <= buf.length - 4) {
    const hit = buf.indexOf(ZSTD_MAGIC, pos);
    if (hit < 0) break;
    offsets.push(hit);
    pos = hit + 4;
  }
  if (!offsets.length) return "";

  const out = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let decoded = null;
    let nextIdx = i + 1;
    const maxEndIdx = Math.min(offsets.length, i + 6);
    for (let j = i + 1; j <= maxEndIdx; j += 1) {
      const end = j < offsets.length ? offsets[j] : buf.length;
      try {
        decoded = zstdDecompressSync(buf.subarray(start, end)).toString("utf8");
        nextIdx = j;
        break;
      } catch {
        // Magic bytes inside payload: extend end to next boundary.
      }
    }
    if (decoded !== null) out.push(decoded);
    i = nextIdx;
  }
  return out.join("");
}

function toFileUrl(localPath) {
  const normalized = String(localPath || "").trim().replace(/\\/g, "/");
  if (!normalized) return "";
  if (/^file:\/\//i.test(normalized)) return normalized;
  const prefixed = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  return `file://${prefixed.split("/").map((seg, idx) => (idx === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join("/")}`;
}

function extractTextParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      parts.push(part);
    } else if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if ((part.type === "image" || part.type === "file") && (part.path || part.url)) {
      const ref = String(part.path || part.url);
      parts.push(`[${basename(ref)}](${toFileUrl(ref)})`);
    }
  }
  return parts.join("\n");
}

function formatToolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      if (part?.path) return String(part.path);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseDeepSeekSessionText(rawText, { fallbackId = "", fallbackUpdatedAt = 0 } = {}) {
  const lines = String(rawText || "").split(/\r?\n/);
  let rawId = fallbackId;
  let cwd = "";
  let title = "";
  let createdAt = fallbackUpdatedAt;
  let updatedAt = fallbackUpdatedAt;
  let firstUserText = "";
  let lastUserText = "";

  const turns = [];
  const toolMap = new Map();
  let currentTurn = null;
  let turnSeq = 0;

  const ensureTurn = (explicitTurnNo, startedAtSec) => {
    const key = explicitTurnNo ? `dsh-turn-${explicitTurnNo}` : "";
    if (currentTurn && (!key || currentTurn.id === key)) return currentTurn;
    if (key) {
      const existing = turns.find((t) => t.id === key);
      if (existing) {
        currentTurn = existing;
        return currentTurn;
      }
    }
    turnSeq += 1;
    currentTurn = {
      id: key || `dsh-turn-${turnSeq}`,
      status: "completed",
      startedAt: startedAtSec || updatedAt || createdAt,
      completedAt: startedAtSec || updatedAt || createdAt,
      items: [],
    };
    turns.push(currentTurn);
    return currentTurn;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const type = String(rec.type || "");
    const recTime = toUnixSec(rec.time || rec.createdAt, 0);
    if (recTime > updatedAt) updatedAt = recTime;

    if (type === "session") {
      if (rec.id) rawId = String(rec.id);
      if (rec.cwd) cwd = String(rec.cwd);
      const cSec = toUnixSec(rec.createdAt, 0);
      if (cSec) {
        createdAt = cSec;
        if (cSec > updatedAt) updatedAt = cSec;
      }
      continue;
    }

    if (type === "session/title") {
      const candidate = String(rec.data?.title || "").trim();
      if (candidate) title = candidate;
      continue;
    }

    if (type === "turn/start") {
      ensureTurn(rec.data?.turn, recTime);
      continue;
    }

    if (type === "turn/end") {
      if (currentTurn) {
        const reason = String(rec.data?.reason?.kind || "completed");
        currentTurn.status = reason === "cancelled" || reason === "interrupted"
          ? "interrupted"
          : (reason === "failed" || reason === "error" ? "failed" : "completed");
        if (recTime) currentTurn.completedAt = recTime;
      }
      currentTurn = null;
      continue;
    }

    if (type === "user/message") {
      const sourceKind = String(rec.data?.source?.kind || "user");
      if (sourceKind && sourceKind !== "user") continue;
      const text = extractTextParts(rec.data?.content).trim();
      if (!text) continue;
      if (!firstUserText) firstUserText = text;
      lastUserText = text;
      const turn = ensureTurn(rec.data?.turn, recTime);
      turn.items.push({
        id: String(rec.data?.id || `dsh-u-${rec.seq || turn.items.length}`),
        type: "userMessage",
        content: [{ type: "text", text }],
      });
      continue;
    }

    if (type === "assistant/message") {
      const content = Array.isArray(rec.data?.message?.content) ? rec.data.message.content : [];
      if (!content.length) continue;
      const turn = ensureTurn(rec.data?.turn, recTime);
      const reasoningParts = [];
      const textParts = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "reasoning" && block.text) reasoningParts.push(String(block.text));
        else if (block.type === "text" && block.text) textParts.push(String(block.text));
      }
      if (reasoningParts.length) {
        turn.items.push({
          id: `dsh-r-${rec.seq || turn.items.length}`,
          type: "reasoning",
          text: reasoningParts.join("\n"),
        });
      }
      const msgText = textParts.join("\n").trim();
      if (msgText) {
        turn.items.push({
          id: `dsh-a-${rec.seq || turn.items.length}`,
          type: "agentMessage",
          text: msgText,
        });
      }
      continue;
    }

    if (type === "tool/call") {
      const turn = ensureTurn(rec.data?.turn, recTime);
      const callId = String(rec.data?.callId || `dsh-call-${rec.seq || turn.items.length}`);
      let parsedArgs = rec.data?.arguments ?? "";
      if (typeof parsedArgs === "string") {
        try {
          parsedArgs = JSON.parse(parsedArgs);
        } catch {
          // Keep raw string.
        }
      }
      const item = {
        id: callId,
        type: "mcpToolCall",
        tool: String(rec.data?.name || "工具"),
        server: "deepseek",
        status: "completed",
        arguments: parsedArgs,
      };
      turn.items.push(item);
      toolMap.set(callId, item);
      continue;
    }

    if (type === "tool/result") {
      const callId = String(rec.data?.message?.toolCallId || rec.data?.message?.source?.callId || "");
      const item = callId ? toolMap.get(callId) : null;
      if (item) {
        const resultText = formatToolResultText(rec.data?.message?.content);
        if (rec.data?.message?.isError) {
          item.status = "failed";
          item.error = resultText.slice(0, 1500) || "执行失败";
        } else {
          item.status = "completed";
          if (resultText) item.result = resultText.slice(0, 2000);
        }
      }
      continue;
    }

    if (type === "deliverables/presented") {
      const files = Array.isArray(rec.data?.files) ? rec.data.files : [];
      if (!files.length) continue;
      const turn = ensureTurn(rec.data?.turn, recTime);
      const mdLines = files
        .filter((f) => f && f.path)
        .map((f) => {
          const label = String(f.description || basename(String(f.path))).trim();
          return `- [${label}](${toFileUrl(f.path)})`;
        });
      if (mdLines.length) {
        turn.items.push({
          id: `dsh-deliv-${rec.seq || turn.items.length}`,
          type: "agentMessage",
          text: mdLines.join("\n"),
        });
      }
    }
  }

  const nonEmptyTurns = turns.filter((t) => Array.isArray(t.items) && t.items.length > 0);
  if (!rawId) return null;
  const fallbackPreview = cleanPreviewText(lastUserText || firstUserText || title || "");
  return {
    rawId,
    cwd: cwd || resolveUserHome(process.env, process.platform, os.homedir()),
    name: title || cleanPreviewText(firstUserText || "") || "DeepSeek 会话",
    preview: fallbackPreview,
    firstUserText,
    lastUserText,
    model: DEEPSEEK_FALLBACK_MODELS[0].id,
    reasoningEffort: "high",
    permissionMode: "workspace",
    createdAt: createdAt || updatedAt || Math.floor(Date.now() / 1000),
    updatedAt: updatedAt || createdAt || Math.floor(Date.now() / 1000),
    nativeSource: "dsh",
    turns: nonEmptyTurns,
  };
}

function pruneCache() {
  if (SESSION_CACHE.size <= MAX_CACHE_ENTRIES) return;
  const entries = [...SESSION_CACHE.entries()].sort((a, b) => a[1].accessedAt - b[1].accessedAt);
  const removeCount = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < removeCount; i += 1) {
    SESSION_CACHE.delete(entries[i][0]);
  }
}

async function readParsedSessionFile(filePath, fallbackId, fileStat = null) {
  const info = fileStat || await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) return null;
  const cached = SESSION_CACHE.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    cached.accessedAt = Date.now();
    return cached.thread;
  }
  const rawBuf = await readFile(filePath).catch(() => null);
  if (!rawBuf || rawBuf.length < 4) return null;
  const text = decompressMultiFrameZstd(rawBuf);
  const thread = parseDeepSeekSessionText(text, {
    fallbackId,
    fallbackUpdatedAt: Math.floor(info.mtimeMs / 1000),
  });
  if (!thread) return null;
  SESSION_CACHE.set(filePath, {
    mtimeMs: info.mtimeMs,
    size: info.size,
    accessedAt: Date.now(),
    thread,
  });
  pruneCache();
  return thread;
}

async function scanSessionEntries({ env = process.env, homeDir = "" } = {}) {
  const root = dshSessionsRoot({ env, homeDir });
  const workspaceDirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  const entries = [];
  for (const ws of workspaceDirs) {
    if (!ws.isDirectory()) continue;
    const wsPath = join(root, ws.name);
    const sessionDirs = await readdir(wsPath, { withFileTypes: true }).catch(() => []);
    for (const sd of sessionDirs) {
      if (!sd.isDirectory()) continue;
      const filePath = join(wsPath, sd.name, "session.v4.jsonl.zstd");
      const info = await stat(filePath).catch(() => null);
      if (!info || !info.isFile()) continue;
      entries.push({
        sessionDirName: sd.name,
        filePath,
        stat: info,
      });
    }
  }
  entries.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return entries;
}

export async function listDeepSeekNativeSessions({
  env = process.env,
  homeDir = "",
  limit = 120,
} = {}) {
  const entries = await scanSessionEntries({ env, homeDir });
  const cap = Math.max(1, Math.min(Number(limit) || 120, 200));
  const out = [];
  for (const entry of entries) {
    if (out.length >= cap) break;
    const thread = await readParsedSessionFile(entry.filePath, entry.sessionDirName, entry.stat);
    if (!thread) continue;
    // Skip blank ephemeral probe sessions that have zero user/assistant turns.
    if (!thread.turns.length && !thread.firstUserText) continue;
    out.push(thread);
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

export async function readDeepSeekNativeSession(rawId, {
  env = process.env,
  homeDir = "",
} = {}) {
  const targetId = String(rawId || "").trim();
  if (!targetId) return null;
  const entries = await scanSessionEntries({ env, homeDir });
  const direct = entries.find((e) => e.sessionDirName === targetId);
  if (direct) {
    return readParsedSessionFile(direct.filePath, direct.sessionDirName, direct.stat);
  }
  for (const entry of entries.slice(0, 80)) {
    const parsed = await readParsedSessionFile(entry.filePath, entry.sessionDirName, entry.stat);
    if (parsed?.rawId === targetId) return parsed;
  }
  return null;
}

export async function findDeepSeekNativeSessionContext(rawId, options = {}) {
  const thread = await readDeepSeekNativeSession(rawId, options);
  if (!thread) return null;
  return { cwd: thread.cwd };
}
