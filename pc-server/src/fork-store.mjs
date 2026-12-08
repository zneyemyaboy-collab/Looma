import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

const FORK_CTX_START = "<!-- AC_FORK_CONTEXT_START -->";
const FORK_CTX_END = "<!-- AC_FORK_CONTEXT_END -->";
const MAX_FORK_CONTEXT_CHARS = 16000;
const FORK_STORE_VERSION = 2;
const MAX_PREFIX_TURNS_CACHE = 8;

function safeForkTurnsFileName(forkId) {
  return `${createHash("sha256").update(String(forkId || "")).digest("hex").slice(0, 24)}.json`;
}

function slimUserContentPart(part) {
  if (!part || typeof part !== "object") return part;
  if (part.type === "text" && typeof part.text === "string") {
    return { ...part, text: stripForkContextPrefix(part.text) };
  }
  const urlVal = typeof part.url === "string" ? part.url : "";
  const imageUrlVal = typeof part.image_url === "string"
    ? part.image_url
    : (typeof part.image_url?.url === "string" ? part.image_url.url : "");
  const inlineData = urlVal.startsWith("data:")
    ? urlVal
    : (imageUrlVal.startsWith("data:") ? imageUrlVal : "");
  if (inlineData) {
    const existingPath = typeof part.path === "string" && part.path.trim() && !part.path.startsWith("data:")
      ? part.path.trim()
      : "";
    if (existingPath) {
      return { type: "image", path: existingPath };
    }
    const approxMb = inlineData.length > 1024
      ? `（约 ${Math.max(0.1, Math.round((inlineData.length * 0.75) / (1024 * 1024) * 10) / 10)} MB，已从分叉快照省略原图）`
      : "（已从分叉快照省略原图）";
    return { type: "image", path: `🖼 历史图片${approxMb}` };
  }
  return part;
}

function extractTurnRoleTexts(turn) {
  const users = [];
  const agents = [];
  for (const item of turn?.items || []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage") {
      const text = (item.content || [])
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => stripForkContextPrefix(part.text).trim())
        .filter(Boolean)
        .join("\n");
      if (text) users.push(text);
    } else if (item.type === "agentMessage") {
      const text = String(item.text || "").trim();
      if (text) agents.push(text);
    }
  }
  return {
    userText: users.join("\n\n"),
    agentText: agents.join("\n\n"),
  };
}

export function stripForkContextPrefix(text = "") {
  const raw = String(text || "");
  const startIdx = raw.indexOf(FORK_CTX_START);
  const endIdx = raw.indexOf(FORK_CTX_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return raw;
  return `${raw.slice(0, startIdx)}${raw.slice(endIdx + FORK_CTX_END.length)}`.replace(/^\s+/, "");
}

export function buildForkContextPrompt(turns = [], userText = "") {
  const blocks = [];
  let usedChars = 0;
  const list = Array.isArray(turns) ? turns : [];
  // Prefer keeping the most recent turns within the character budget.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const { userText: u, agentText: a } = extractTurnRoleTexts(list[i]);
    const parts = [];
    if (u) parts.push(`用户：${u}`);
    if (a) parts.push(`助手：${a}`);
    if (!parts.length) continue;
    const block = parts.join("\n\n");
    if (usedChars + block.length > MAX_FORK_CONTEXT_CHARS && blocks.length > 0) break;
    blocks.unshift(block.slice(-MAX_FORK_CONTEXT_CHARS));
    usedChars += block.length;
  }
  const cleanUserText = String(userText || "").trim();
  if (!blocks.length) return cleanUserText;
  return [
    FORK_CTX_START,
    "[以下是从原会话分叉保留的历史对话记录，请以此作为上下文继续完成用户的新请求]",
    "",
    blocks.join("\n\n---\n\n"),
    FORK_CTX_END,
    cleanUserText,
  ].filter(Boolean).join("\n");
}

function slimTurnForFork(turn, index) {
  const items = [];
  for (const item of turn?.items || []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage" || item.type === "agentMessage") {
      if (item.type === "userMessage" && Array.isArray(item.content)) {
        items.push({
          ...item,
          content: item.content.map(slimUserContentPart),
        });
      } else {
        items.push(item);
      }
    }
  }
  return {
    id: String(turn?.id || `fork-turn-${index + 1}`),
    status: turn?.status || "completed",
    startedAt: turn?.startedAt || 0,
    ...(turn?.model ? { model: turn.model } : {}),
    ...(turn?.effort ? { effort: turn.effort } : {}),
    items,
  };
}

export class ForkStore {
  #filePath;
  #turnsDir;
  #entries = new Map();
  #byMaterialized = new Map();
  #turnsCache = new Map();
  #writes = Promise.resolve();

  constructor({ filePath = "" } = {}) {
    this.#filePath = filePath;
    this.#turnsDir = filePath
      ? resolve(dirname(filePath), `${basename(filePath, ".json")}-turns`)
      : "";
  }

  #setCachedTurns(forkId, turns) {
    if (this.#turnsCache.has(forkId)) {
      this.#turnsCache.delete(forkId);
    } else if (this.#turnsDir && this.#turnsCache.size >= MAX_PREFIX_TURNS_CACHE) {
      const oldestKey = this.#turnsCache.keys().next().value;
      if (oldestKey !== undefined) this.#turnsCache.delete(oldestKey);
    }
    this.#turnsCache.set(forkId, turns);
  }

  #stripIndexEntry(entry, fallbackTurnCount = 0) {
    const { prefixTurns: _drop, ...meta } = entry || {};
    return {
      ...meta,
      turnCount: Number(entry?.turnCount ?? fallbackTurnCount) || 0,
    };
  }

  #enqueueWrite(taskFn) {
    const next = this.#writes.catch(() => {}).then(taskFn);
    this.#writes = next.catch(() => {});
    return next;
  }

  #writeTurnsFile(forkId, prefixTurns) {
    const cleanTurns = Array.isArray(prefixTurns) ? prefixTurns : [];
    this.#setCachedTurns(forkId, cleanTurns);
    if (!this.#turnsDir) return Promise.resolve();
    const targetPath = resolve(this.#turnsDir, safeForkTurnsFileName(forkId));
    const payload = JSON.stringify({ version: FORK_STORE_VERSION, id: forkId, turns: cleanTurns });
    return this.#enqueueWrite(async () => {
      await mkdir(this.#turnsDir, { recursive: true, mode: 0o700 });
      const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, targetPath);
    });
  }

  async load() {
    if (!this.#filePath) return;
    try {
      const saved = JSON.parse(await readFile(this.#filePath, "utf8"));
      this.#entries.clear();
      this.#byMaterialized.clear();
      this.#turnsCache.clear();
      let needsMigration = Number(saved?.version) < FORK_STORE_VERSION;
      for (const rawEntry of saved?.forks || []) {
        if (!rawEntry?.id) continue;
        if (Array.isArray(rawEntry.prefixTurns)) {
          needsMigration = true;
          const slimmed = rawEntry.prefixTurns.map(slimTurnForFork);
          await this.#writeTurnsFile(rawEntry.id, slimmed);
          this.#entries.set(rawEntry.id, this.#stripIndexEntry(rawEntry, slimmed.length));
        } else {
          this.#entries.set(rawEntry.id, this.#stripIndexEntry(rawEntry, rawEntry.turnCount || 0));
        }
        if (rawEntry.materializedThreadId) {
          this.#byMaterialized.set(rawEntry.materializedThreadId, rawEntry.id);
        }
      }
      if (needsMigration) {
        await this.#persist();
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  #persist() {
    if (!this.#filePath) return Promise.resolve();
    const forks = [...this.#entries.values()].map((entry) => this.#stripIndexEntry(entry));
    const payload = JSON.stringify({ version: FORK_STORE_VERSION, forks }, null, 2);
    return this.#enqueueWrite(async () => {
      await mkdir(dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.tmp`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.#filePath);
    });
  }

  get(id) {
    return this.#entries.get(id) || null;
  }

  getByMaterialized(threadId) {
    const forkId = this.#byMaterialized.get(threadId);
    return forkId ? (this.#entries.get(forkId) || null) : null;
  }

  async getPrefixTurns(forkId) {
    const entry = this.#entries.get(forkId);
    if (!entry) return [];
    if (this.#turnsCache.has(forkId)) {
      const cached = this.#turnsCache.get(forkId);
      this.#setCachedTurns(forkId, cached);
      return cached;
    }
    if (!this.#turnsDir) return [];
    const filePath = resolve(this.#turnsDir, safeForkTurnsFileName(forkId));
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      const turns = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.turns) ? parsed.turns : []);
      this.#setCachedTurns(forkId, turns);
      return turns;
    } catch {
      return [];
    }
  }

  async getPrefixTurnsByMaterialized(threadId) {
    const entry = this.getByMaterialized(threadId);
    return entry ? this.getPrefixTurns(entry.id) : [];
  }

  listPending() {
    return [...this.#entries.values()].filter((entry) => !entry.materializedThreadId);
  }

  async create({
    provider,
    profileId,
    profileLabel = "",
    cwd = "",
    name = "",
    model = "",
    reasoningEffort = "",
    permissionMode = "workspace",
    forkedFrom = null,
    turns = [],
  }) {
    const rawId = `fork-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const id = `${provider}:${profileId}:${rawId}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const prefixTurns = (Array.isArray(turns) ? turns : []).map(slimTurnForFork);
    const entry = {
      id,
      rawId,
      provider,
      profileId,
      profileLabel,
      cwd,
      name: String(name || "分叉会话"),
      title: String(name || "分叉会话"),
      preview: prefixTurns[0] ? extractTurnRoleTexts(prefixTurns[0]).userText.slice(0, 120) : "",
      model,
      reasoningEffort,
      permissionMode,
      createdAt: nowSec,
      updatedAt: nowSec,
      archived: false,
      forkedFrom,
      turnCount: prefixTurns.length,
      materializedThreadId: "",
      isForkDraft: true,
    };
    this.#entries.set(id, entry);
    await this.#writeTurnsFile(id, prefixTurns);
    await this.#persist();
    return entry;
  }

  async markMaterialized(forkId, realThreadId) {
    const entry = this.#entries.get(forkId);
    if (!entry) return null;
    entry.materializedThreadId = realThreadId;
    entry.isForkDraft = false;
    this.#byMaterialized.set(realThreadId, forkId);
    await this.#persist();
    return entry;
  }

  async rename(id, name) {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    entry.name = String(name || "").trim() || entry.name;
    entry.title = entry.name;
    entry.updatedAt = Math.floor(Date.now() / 1000);
    await this.#persist();
    return entry;
  }

  async archive(id, archived = true) {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    entry.archived = Boolean(archived);
    entry.updatedAt = Math.floor(Date.now() / 1000);
    await this.#persist();
    return entry;
  }

  async flush() {
    await this.#writes;
  }
}
