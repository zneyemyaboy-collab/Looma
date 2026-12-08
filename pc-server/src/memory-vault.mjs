// Cross-engine memory vault: an Obsidian-compatible Markdown folder shared by
// Codex / Claude Code / Antigravity. Frontmatter and tables are machine-parsed,
// prose stays human-first. Machine-only artifacts live under `.ac/` (hidden
// from Obsidian) and are not meant to be read by people.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const ROOT_MUTATION_QUEUES = new Map();
const CONFIG_WRITE_QUEUES = new Map();

function enqueueByKey(queueMap, key, fn) {
  const k = resolve(String(key || ""));
  const prev = queueMap.get(k) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {}).finally(() => {
    if (queueMap.get(k) === tail) queueMap.delete(k);
  });
  queueMap.set(k, tail);
  return run;
}

function hashCardContent(raw = "") {
  return createHash("sha256").update(String(raw || ""), "utf8").digest("hex").slice(0, 16);
}

export const MEMORY_CONFIG_FILE = "memory.json";
export const PROJECTS_DIR = "项目";
export const AREAS_DIR = "领域";
export const ME_DIR = "我";
export const INBOX_DIR = "收件箱";
export const ARCHIVE_DIR = "归档";
export const CONFLICTS_FILE = `${INBOX_DIR}/待裁决.md`;
export const MACHINE_DIR = ".ac";
export const HISTORY_DIR = `${MACHINE_DIR}/history`;
export const SNAPSHOTS_DIR = `${MACHINE_DIR}/snapshots`;
export const COMPACT_LOG_FILE = `${MACHINE_DIR}/compact-log.jsonl`;
export const TRANSITIONS_FILE = `${MACHINE_DIR}/transitions.json`;
export const STALE_FACT_DAYS = 60;
export const TRANSIENT_FACT_DAYS = 14;
export const IDLE_WIP_DAYS = 7;
export const DONE_TASK_RETENTION_DAYS = 7;
export const SESSION_LEDGER_MAX_ROWS = 60;
export const MAX_SNAPSHOTS = 20;
export const FACT_VALUE_WARN_CHARS = 180;
export const TRANSITION_WINDOW_MS = 30 * 60 * 1000;
export const TRANSITION_HALF_LIFE_DAYS = 30;
const MAX_TRANSITION_TARGETS = 12;
export const CARD_BLOAT_THRESHOLDS = Object.freeze({ facts: 15, decisions: 10, bodyChars: 5000 });

const FACT_HEADERS = ["键", "值", "确认", "来源"];
const FACT_HEADERS_TTL = ["键", "值", "确认", "来源", "有效至"];
const CONFLICT_HEADERS = ["日期", "归属", "键", "现值", "新值", "状态"];
const WIP_SECTIONS = ["目标", "当前状态", "下一步", "暂定（未定稿，勿当事实）", "中间产物", "日志"];
const TRANSIENT_FACT_KEYS = new Set(["当前进度", "下一步", "瓶颈"]);
const SOURCE_RANK = { code: 3, user: 2, agent: 1 };
const SYNC_CONFLICT_RE = /sync-conflict|conflicted copy|冲突副本/i;
const DATE_SUFFIX_KEY_RE = /(?:[_-\s（(])20\d{2}[-./]?\d{2}(?:[-./]?\d{2})?[）)]?$/;

export function today(now = new Date()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function expandHome(p) {
  const s = String(p || "").trim();
  return s.startsWith("~/") ? join(os.homedir(), s.slice(2)) : s;
}

export async function readMemoryConfig(dataDir) {
  if (!dataDir) return {};
  try {
    return JSON.parse(await readFile(join(dataDir, MEMORY_CONFIG_FILE), "utf8")) || {};
  } catch {
    return {};
  }
}

export async function writeMemoryConfig(dataDir, patch = {}) {
  return enqueueByKey(CONFIG_WRITE_QUEUES, resolve(dataDir), async () => {
    const next = { ...(await readMemoryConfig(dataDir)), ...patch };
    await mkdir(dataDir, { recursive: true });
    const target = join(dataDir, MEMORY_CONFIG_FILE);
    const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmp, target);
    return next;
  });
}

// Vault is opt-in: env wins, then `<dataDir>/memory.json`; empty means disabled.
export async function resolveVaultPath({ env = process.env, dataDir = "" } = {}) {
  const fromEnv = expandHome(env?.AC_MEMORY_VAULT);
  if (fromEnv) return resolve(fromEnv);
  const cfg = await readMemoryConfig(dataDir);
  const fromCfg = expandHome(cfg.vaultPath);
  return fromCfg ? resolve(fromCfg) : "";
}

export function defaultVaultPath(dataDir = "") {
  const clean = String(dataDir || "").trim();
  return clean ? resolve(clean, "memory") : "";
}

export async function resolveEffectiveVaultPath({ env = process.env, dataDir = "", enabled = true } = {}) {
  if (!enabled) return "";
  const explicit = await resolveVaultPath({ env, dataDir });
  if (explicit) return explicit;
  return defaultVaultPath(dataDir);
}

// ---------- frontmatter (small YAML subset: scalars, inline lists, dash lists) ----------

function parseScalar(raw) {
  const v = String(raw).trim();
  if (/^\[.*\]$/.test(v)) {
    return v.slice(1, -1).split(",").map((x) => unquote(x.trim())).filter(Boolean);
  }
  return unquote(v);
}

function unquote(v) {
  const s = String(v ?? "");
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch {}
    return s.slice(1, -1);
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function stripInlineComment(rawValue = "") {
  const s = String(rawValue || "").trimStart();
  if (!s || s.startsWith("#")) return "";
  if (s.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const after = s.slice(i + 1).replace(/\s+#.*$/, "").trim();
        return s.slice(0, i + 1) + after;
      }
    }
    return s.trimEnd();
  }
  if (s.startsWith("'")) {
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i += 1;
          continue;
        }
        const after = s.slice(i + 1).replace(/\s+#.*$/, "").trim();
        return s.slice(0, i + 1) + after;
      }
    }
    return s.trimEnd();
  }
  if (s.startsWith("[")) {
    let inQuote = "";
    let escaped = false;
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (inQuote === '"') {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inQuote = "";
      } else if (inQuote === "'") {
        if (ch === "'") {
          if (s[i + 1] === "'") i += 1;
          else inQuote = "";
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "]") {
        const after = s.slice(i + 1).replace(/\s+#.*$/, "").trim();
        return s.slice(0, i + 1) + after;
      }
    }
    return s.trimEnd();
  }
  return s.replace(/\s+#.*$/, "").trimEnd();
}

export function parseNote(raw = "") {
  const text = String(raw).replace(/\r\n/g, "\n");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let listKey = "";
  for (const line of m[1].split("\n")) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && listKey) {
      meta[listKey].push(unquote(stripInlineComment(item[1].trim())));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_\-一-鿿]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv;
    const cleaned = stripInlineComment(value);
    if (cleaned === "") {
      meta[key] = [];
      listKey = key;
    } else {
      meta[key] = parseScalar(cleaned);
      listKey = "";
    }
  }
  return { meta, body: text.slice(m[0].length).replace(/^\n+/, "") };
}

function quoteIfNeeded(v) {
  const s = String(v ?? "");
  return /^[\s\-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|^$/.test(s) ? JSON.stringify(s) : s;
}

export function renderNote(meta = {}, body = "") {
  const lines = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map((x) => quoteIfNeeded(x).replace(/,/g, "，")).join(", ")}]`);
    } else {
      lines.push(`${k}: ${quoteIfNeeded(v)}`);
    }
  }
  const cleanBody = String(body || "").replace(/^\n+/, "");
  return `---\n${lines.join("\n")}\n---\n\n${cleanBody.replace(/\n*$/, "\n")}`;
}

// ---------- sections and tables ----------

function findSection(body, heading) {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^##\s+/.test(l) && l.replace(/^##\s+/, "").trim() === heading);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,2}\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { lines, start, end, content: lines.slice(start + 1, end).join("\n").trim() };
}

export function getSection(body, heading) {
  return findSection(body, heading)?.content ?? "";
}

export function setSection(body, heading, content) {
  const found = findSection(body, heading);
  const block = [`## ${heading}`, "", String(content || "").trim(), ""];
  if (!found) {
    return `${body.replace(/\n*$/, "")}\n\n${block.join("\n")}`;
  }
  const { lines, start, end } = found;
  return [...lines.slice(0, start), ...block, ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n");
}

function removeSection(body, heading) {
  const found = findSection(body, heading);
  if (!found) return body;
  const { lines, start, end } = found;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
}

function stripSectionForSearch(body, heading) {
  return removeSection(body, heading);
}

function isValidDateStr(value) {
  const m = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function dateStrToUtcMs(dateStr) {
  const m = String(dateStr || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function ageDaysBetween(dateStr, now = new Date()) {
  const clean = String(dateStr || "").trim();
  if (!isValidDateStr(clean)) return NaN;
  const targetMs = dateStrToUtcMs(clean);
  const nowMs = dateStrToUtcMs(today(now));
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return NaN;
  return Math.floor((nowMs - targetMs) / 86400000);
}

export function parseTtlToExpires(ttl, now = new Date()) {
  const raw = String(ttl || "").trim();
  if (!raw || raw === "none" || raw === "permanent") return "";
  if (isValidDateStr(raw)) return raw;
  const m = raw.match(/^(\d+)\s*([dwDW]?)$/);
  if (!m) throw new Error(`无效的有效期格式：${ttl}（支持如 14d、2w 或 YYYY-MM-DD）`);
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`有效期天数必须大于 0：${ttl}`);
  const days = (m[2] || "d").toLowerCase() === "w" ? n * 7 : n;
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  return today(d);
}

function renderFactsTable(rows = []) {
  const hasExpires = rows.some((r) => String(r["有效至"] || "").trim() !== "");
  const headers = hasExpires ? FACT_HEADERS_TTL : FACT_HEADERS;
  const normalized = rows.map((r) => ({
    键: r["键"] || "",
    值: r["值"] || "",
    确认: r["确认"] || "",
    来源: r["来源"] || "agent",
    ...(hasExpires ? { 有效至: r["有效至"] || "" } : {}),
  }));
  return renderTable(headers, normalized);
}

async function appendJsonl(absPath, records = []) {
  if (!records.length) return;
  await mkdir(dirname(absPath), { recursive: true });
  await appendFile(absPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function scopeFromCard(card) {
  if (!card) return "";
  const kind = card.meta?.kind;
  if (kind === "me" || card.rel === `${ME_DIR}/${ME_DIR}.md`) return "me";
  if (kind === "area" || card.rel.startsWith(`${AREAS_DIR}/`)) return `area:${basename(dirname(card.rel))}`;
  return card.meta?.topic || basename(dirname(card.rel));
}

function historyRelForScope(scope) {
  const s = String(scope || "").trim();
  if (!s || s === "conflicts") return `${HISTORY_DIR}/conflicts.jsonl`;
  const slug = s === "me" ? "me" : s.startsWith("area:") ? `area-${slugify(s.slice(5))}` : slugify(s);
  return `${HISTORY_DIR}/${slug}.jsonl`;
}

function isArchivableConflictStatus(status) {
  return status === "保留现值" || status === "已忽略" || status === "忽略" || status.startsWith("已采纳");
}

function isActionableConflictStatus(status) {
  return status === "采用新值" || isArchivableConflictStatus(status);
}

function splitConflictValue(raw = "") {
  const s = String(raw || "").trim();
  const m = s.match(/^(.*)（(code|user|agent)）$/);
  return m ? { value: m[1].trim(), source: m[2] } : { value: s, source: "agent" };
}

function isCardNote(note) {
  const k = note?.meta?.kind;
  return k === "project" || k === "area" || k === "me";
}

function countDecisions(body) {
  return getSection(body, "决策").split("\n").filter((l) => l.trim().startsWith("- "));
}

function cell(v) {
  return String(v ?? "").replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();
}

function splitRow(line) {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cur = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (inner[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += inner[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function parseTable(text = "") {
  const lines = String(text).split("\n").filter((l) => l.trim().startsWith("|"));
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = splitRow(lines[0]);
  const rows = lines.slice(2).map((l) => {
    const cells = splitRow(l);
    return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]));
  });
  return { headers, rows };
}

export function renderTable(headers, rows) {
  return [
    `| ${headers.map(cell).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${headers.map((h) => cell(r[h])).join(" | ")} |`),
  ].join("\n");
}

function slugify(text) {
  const cleaned = String(text || "")
    .trim()
    .replace(/[\\/:*?"<>|#^[\]]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return (cleaned === "." || cleaned === "..") ? "" : cleaned;
}

// ---------- vault ----------

export class MemoryVault {
  constructor(root, { now = () => new Date() } = {}) {
    if (!root) throw new Error("记忆库路径未配置（设置 AC_MEMORY_VAULT 或运行 remodeck memory config --vault <路径>）");
    this.root = resolve(root);
    this.now = now;
  }

  #serialize(fn) {
    return enqueueByKey(ROOT_MUTATION_QUEUES, this.root, fn);
  }

  abs(rel) {
    const clean = String(rel || "").replace(/\\/g, "/");
    const p = resolve(this.root, clean);
    if (p !== this.root && !p.startsWith(this.root + sep)) {
      throw Object.assign(new Error(`路径越出记忆库：${rel}`), { status: 400 });
    }
    return p;
  }

  rel(abs) {
    return relative(this.root, abs).split(sep).join("/");
  }

  #normalizeRel(rel) {
    const raw = String(rel || "").trim().replace(/\\/g, "/");
    if (!raw) throw Object.assign(new Error("需要笔记相对路径"), { status: 400 });
    const absPath = this.abs(raw);
    if (absPath === this.root) throw Object.assign(new Error(`非法笔记路径：${rel}`), { status: 400 });
    return this.rel(absPath);
  }

  async listNotes() {
    const out = [];
    const walk = async (dir) => {
      let entries = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile() && e.name.endsWith(".md")) out.push(p);
      }
    };
    await walk(this.root);
    return out.map((abs) => this.rel(abs)).sort();
  }

  async #realRoot() {
    await mkdir(this.root, { recursive: true });
    return realpath(this.root);
  }

  async #assertPathWithinRoot(absPath, { mustNotBeSymlink = true } = {}) {
    const realRoot = await this.#realRoot();
    const target = resolve(absPath);
    if (mustNotBeSymlink) {
      const st = await lstat(target).catch(() => null);
      if (st?.isSymbolicLink()) {
        throw Object.assign(new Error("路径包含非法符号链接"), { status: 400 });
      }
    }
    let cur = target;
    while (true) {
      const st = await lstat(cur).catch(() => null);
      if (st) {
        if (st.isSymbolicLink()) {
          throw Object.assign(new Error("路径包含非法符号链接"), { status: 400 });
        }
        const realCur = await realpath(cur);
        if (realCur !== realRoot && !realCur.startsWith(realRoot + sep)) {
          throw Object.assign(new Error("路径越出记忆库"), { status: 400 });
        }
        return;
      }
      const parent = dirname(cur);
      if (parent === cur) {
        throw Object.assign(new Error("路径越出记忆库"), { status: 400 });
      }
      cur = parent;
    }
  }

  async #appendJsonlSafe(rel, records = []) {
    const absPath = this.abs(rel);
    await this.#assertPathWithinRoot(absPath);
    await appendJsonl(absPath, records);
  }

  async read(rel) {
    const cleanRel = this.#normalizeRel(rel);
    const absPath = this.abs(cleanRel);
    await this.#assertPathWithinRoot(absPath);
    const raw = await readFile(absPath, "utf8");
    return { rel: cleanRel, raw, ...parseNote(raw) };
  }

  async tryRead(rel) {
    try {
      return await this.read(rel);
    } catch {
      return null;
    }
  }

  async #writeUnlocked(rel, meta, body) {
    const p = this.abs(rel);
    await this.#assertPathWithinRoot(p);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, renderNote(meta, body));
      await rename(tmp, p);
      return rel;
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  async write(rel, meta, body) {
    return this.#serialize(() => this.#writeUnlocked(rel, meta, body));
  }

  // scope: "<topicId>" | "area:<name>" | "me"
  scopeDir(scope) {
    const s = String(scope || "").trim();
    if (!s) throw Object.assign(new Error("缺少归属：项目 id、area:<领域名> 或 me"), { status: 400 });
    if (s === "me") return ME_DIR;
    if (s.startsWith("area:")) {
      const slug = slugify(s.slice(5));
      if (!slug) throw Object.assign(new Error(`非法领域归属：${scope}`), { status: 400 });
      return `${AREAS_DIR}/${slug}`;
    }
    const slug = slugify(s);
    if (!slug) throw Object.assign(new Error(`非法项目归属：${scope}`), { status: 400 });
    return `${PROJECTS_DIR}/${slug}`;
  }

  cardPath(scope) {
    const dir = this.scopeDir(scope);
    return `${dir}/${basename(dir)}.md`;
  }

  async projectCards() {
    const notes = await this.listNotes();
    const cards = [];
    for (const rel of notes) {
      const parts = rel.split("/");
      if (parts.length !== 3 || parts[0] !== PROJECTS_DIR || parts[2] !== `${parts[1]}.md`) continue;
      const note = await this.tryRead(rel);
      if (note) cards.push(note);
    }
    return cards;
  }

  async #ensureCardUnlocked(scope, defaults = {}) {
    const rel = this.cardPath(scope);
    const existing = await this.tryRead(rel);
    if (existing) return existing;
    const name = defaults.name || basename(this.scopeDir(scope));
    const kind = scope === "me" ? "me" : String(scope).startsWith("area:") ? "area" : "project";
    const meta = { kind, ...(kind === "project" ? { topic: scope } : {}), name, aliases: defaults.aliases || [], updated: today(this.now()) };
    const body = `# ${name}\n\n${defaults.description || ""}\n\n## 事实\n\n${renderTable(FACT_HEADERS, [])}\n\n## 决策\n\n## 链接\n`;
    await this.#writeUnlocked(rel, meta, body);
    return this.read(rel);
  }

  async ensureCard(scope, defaults = {}) {
    return this.#serialize(() => this.#ensureCardUnlocked(scope, defaults));
  }

  // Maps a cwd or free text to a project topic id using card frontmatter (cwd prefixes, aliases).
  async resolveTopic({ topic = "", cwd = "", text = "" } = {}) {
    if (topic) return String(topic);
    const cards = await this.projectCards();
    const cleanCwd = String(cwd || "").replace(/\/+$/, "");
    if (cleanCwd) {
      let best = null;
      let bestLen = 0;
      for (const c of cards) {
        for (const prefix of [].concat(c.meta.cwd || [])) {
          const p = String(prefix).replace(/\/+$/, "");
          if (p && (cleanCwd === p || cleanCwd.startsWith(`${p}/`)) && p.length > bestLen) {
            best = c;
            bestLen = p.length;
          }
        }
      }
      if (best) return best.meta.topic || basename(dirname(best.rel));
    }
    const hay = String(text || "").toLowerCase();
    if (hay) {
      for (const c of cards) {
        const names = [c.meta.name, c.meta.topic, ...[].concat(c.meta.aliases || []), ...[].concat(c.meta.keywords || [])];
        if (names.some((n) => n && String(n).length >= 2 && hay.includes(String(n).toLowerCase()))) {
          return c.meta.topic || basename(dirname(c.rel));
        }
      }
    }
    return "";
  }

  // ----- facts: keyed, conflict-aware -----
  #applyFactToCardState(card, scope, key, value, { source = "agent", ttl, expires, force = false } = {}) {
    const cleanKey = String(key || "").trim();
    const cleanValue = String(value ?? "").trim();
    if (!cleanKey || !cleanValue) throw new Error("fact 需要键和值");
    const src = SOURCE_RANK[source] ? source : "agent";
    const date = today(this.now());
    const warnings = [];
    if (cleanValue.length > FACT_VALUE_WARN_CHARS) {
      warnings.push(`事实「${cleanKey}」值长度 ${cleanValue.length} 字（建议 ≤${FACT_VALUE_WARN_CHARS} 字，长文拆至 note 或台账）`);
    }
    if (DATE_SUFFIX_KEY_RE.test(cleanKey)) {
      warnings.push(`事实键「${cleanKey}」含日期后缀（建议复用稳定键或写入台账）`);
    }

    let nextExpires;
    if (expires !== undefined) {
      const cleanExp = String(expires ?? "").trim();
      if (cleanExp && !isValidDateStr(cleanExp)) {
        throw new Error(`无效的过期日期：${expires}（需 YYYY-MM-DD）`);
      }
      nextExpires = cleanExp;
    } else if (ttl !== undefined && String(ttl).trim() !== "") {
      nextExpires = parseTtlToExpires(ttl, this.now());
    }

    const { rows } = parseTable(getSection(card.body, "事实"));
    const idx = rows.findIndex((r) => r["键"] === cleanKey);
    let action = "inserted";
    let historyRecord = null;
    if (idx >= 0) {
      const old = rows[idx];
      const oldExp = String(old["有效至"] || "").trim();
      const keptOldExp = oldExp && oldExp >= date ? oldExp : "";
      const resolvedExp = nextExpires !== undefined ? nextExpires : keptOldExp;
      if (old["值"] === cleanValue) {
        action = "refreshed";
        rows[idx] = {
          ...old,
          确认: date,
          来源: (SOURCE_RANK[src] > (SOURCE_RANK[old["来源"]] || 0)) ? src : old["来源"],
          ...(resolvedExp ? { 有效至: resolvedExp } : { 有效至: "" }),
        };
      } else if (force || SOURCE_RANK[src] >= (SOURCE_RANK[old["来源"]] || 1)) {
        action = "superseded";
        historyRecord = {
          ts: this.now().toISOString(),
          scope,
          kind: "fact_superseded",
          key: cleanKey,
          oldValue: old["值"],
          oldSource: old["来源"] || "",
          supersededAt: date,
          newValue: cleanValue,
          newSource: src,
        };
        rows[idx] = { 键: cleanKey, 值: cleanValue, 确认: date, 来源: src, 有效至: resolvedExp };
      } else {
        return {
          result: { action: "conflict", key: cleanKey, current: old["值"], incoming: cleanValue, file: CONFLICTS_FILE },
          updatedCard: null,
          historyRecord: null,
          conflict: { scope, key: cleanKey, current: `${old["值"]}（${old["来源"]}）`, incoming: `${cleanValue}（${src}）` },
        };
      }
    } else {
      rows.push({ 键: cleanKey, 值: cleanValue, 确认: date, 来源: src, 有效至: nextExpires || "" });
    }

    const body = setSection(card.body, "事实", renderFactsTable(rows));
    const appliedExp = idx >= 0 ? (rows[idx]["有效至"] || "") : (nextExpires || "");
    return {
      result: {
        action,
        key: cleanKey,
        value: cleanValue,
        ...(appliedExp ? { expires: appliedExp } : {}),
        file: card.rel,
        ...(warnings.length ? { warnings } : {}),
      },
      updatedCard: { rel: card.rel, meta: { ...card.meta, updated: date }, body },
      historyRecord,
      conflict: null,
    };
  }

  async #upsertFactUnlocked(scope, key, value, opts = {}) {
    const card = await this.#ensureCardUnlocked(scope);
    const outcome = this.#applyFactToCardState(card, scope, key, value, opts);
    if (outcome.conflict) {
      await this.#queueConflict(outcome.conflict);
      return outcome.result;
    }
    if (outcome.historyRecord) {
      await this.#appendJsonlSafe(historyRelForScope(scope), [outcome.historyRecord]);
    }
    if (outcome.updatedCard) {
      await this.#writeUnlocked(outcome.updatedCard.rel, outcome.updatedCard.meta, outcome.updatedCard.body);
    }
    return outcome.result;
  }

  async upsertFact(scope, key, value, opts = {}) {
    return this.#serialize(() => this.#upsertFactUnlocked(scope, key, value, opts));
  }

  async forgetFact(scope, key, { reason = "" } = {}) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) throw new Error("forgetFact 需要键名");
    return this.#serialize(async () => {
      const rel = this.cardPath(scope);
      const card = await this.tryRead(rel);
      if (!card) return { action: "missing", key: cleanKey, file: rel };
      const { rows } = parseTable(getSection(card.body, "事实"));
      const idx = rows.findIndex((r) => r["键"] === cleanKey);
      if (idx < 0) return { action: "missing", key: cleanKey, file: rel };
      const removed = rows[idx];
      const nextRows = rows.filter((_, i) => i !== idx);
      const date = today(this.now());
      const nextBody = setSection(card.body, "事实", renderFactsTable(nextRows));
      await this.#appendJsonlSafe(historyRelForScope(scope), [{
        ts: this.now().toISOString(),
        scope,
        kind: "fact_forgotten",
        key: cleanKey,
        oldValue: removed["值"] || "",
        oldSource: removed["来源"] || "",
        confirm: removed["确认"] || "",
        reason: String(reason || "").trim(),
      }]);
      await this.#writeUnlocked(rel, { ...card.meta, updated: date }, nextBody);
      return { action: "forgotten", key: cleanKey, oldValue: removed["值"] || "", file: rel };
    });
  }

  async forgetDecision(scope, query, { reason = "" } = {}) {
    const cleanQuery = String(query || "").trim();
    if (!cleanQuery) throw new Error("forgetDecision 需要匹配内容");
    return this.#serialize(async () => {
      const rel = this.cardPath(scope);
      const card = await this.tryRead(rel);
      if (!card) return { action: "missing", query: cleanQuery, file: rel };
      const lines = getSection(card.body, "决策").split("\n").filter((l) => l.trim() !== "");
      const exactIdx = lines.reduce((acc, l, i) => (l.trim() === cleanQuery ? [...acc, i] : acc), []);
      const qLower = cleanQuery.toLowerCase();
      const matchedIdx = exactIdx.length
        ? exactIdx
        : lines.reduce((acc, l, i) => (l.toLowerCase().includes(qLower) ? [...acc, i] : acc), []);
      if (!matchedIdx.length) return { action: "missing", query: cleanQuery, file: rel };
      if (matchedIdx.length > 1) {
        const preview = matchedIdx.slice(0, 3).map((i) => compact(lines[i], 60)).join(" | ");
        throw new Error(`匹配到多条决策（${matchedIdx.length} 条），请提供更精确片段：${preview}`);
      }
      const targetIdx = matchedIdx[0];
      const removed = lines[targetIdx];
      const nextLines = lines.filter((_, i) => i !== targetIdx);
      const date = today(this.now());
      const nextBody = setSection(card.body, "决策", nextLines.join("\n"));
      await this.#appendJsonlSafe(historyRelForScope(scope), [{
        ts: this.now().toISOString(),
        scope,
        kind: "decision_forgotten",
        text: removed,
        reason: String(reason || "").trim(),
      }]);
      await this.#writeUnlocked(rel, { ...card.meta, updated: date }, nextBody);
      return { action: "forgotten", removed, file: rel };
    });
  }

  async #queueConflict({ scope, key, current, incoming }) {
    const note = await this.tryRead(CONFLICTS_FILE);
    const meta = note?.meta?.kind ? note.meta : { kind: "conflicts", updated: today(this.now()) };
    const body = note?.body || "# 待裁决\n\n同一个键出现两个说法且新来源权威更低时进入这里。改「状态」为「采用新值」或「保留现值」，下次体检会执行。\n";
    const rows = parseTable(getSection(body, "队列")).rows;
    if (!rows.some((r) => r["归属"] === scope && r["键"] === key && r["新值"] === incoming && r["状态"] === "待定")) {
      rows.push({ 日期: today(this.now()), 归属: scope, 键: key, 现值: current, 新值: incoming, 状态: "待定" });
    }
    await this.#writeUnlocked(CONFLICTS_FILE, { ...meta, updated: today(this.now()) }, setSection(body, "队列", renderTable(CONFLICT_HEADERS, rows)));
  }

  async addDecision(scope, text, { source = "agent" } = {}) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) throw new Error("decide 需要内容");
    return this.#serialize(async () => {
      const card = await this.#ensureCardUnlocked(scope);
      const existing = getSection(card.body, "决策");
      if (existing.includes(clean)) return { action: "exists", file: card.rel };
      const date = today(this.now());
      const line = `- ${date} ${clean}（${source}）`;
      const body = setSection(card.body, "决策", [existing, line].filter(Boolean).join("\n"));
      await this.#writeUnlocked(card.rel, { ...card.meta, updated: date }, body);
      return { action: "added", file: card.rel };
    });
  }

  // ----- ledgers: Markdown tables with primary-key upsert -----
  ledgerPath(scope, name) {
    const slug = slugify(name);
    if (!slug) throw Object.assign(new Error(`非法台账名：${name}`), { status: 400 });
    return `${this.scopeDir(scope)}/台账-${slug}.md`;
  }

  async upsertLedger(scope, name, row = {}, { keys = [] } = {}) {
    return this.#serialize(async () => {
      const rel = this.ledgerPath(scope, name);
      const note = await this.tryRead(rel);
      const meta = note?.meta?.kind ? { ...note.meta } : { kind: "ledger", scope, name, key: keys };
      const pk = [].concat(meta.key || []).filter(Boolean);
      const body = note?.body || `# 台账：${name}\n\n`;
      const table = parseTable(getSection(body, "记录"));
      const headers = [...table.headers];
      for (const h of Object.keys(row)) if (!headers.includes(h)) headers.push(h);
      if (!pk.length) throw new Error("新台账需要 --key 指定主键列（例如 --key 平台,链接）");
      const match = table.rows.findIndex((r) => pk.every((k) => String(r[k] ?? "") === String(row[k] ?? "")));
      let action = "inserted";
      if (match >= 0) {
        table.rows[match] = { ...table.rows[match], ...row };
        action = "updated";
      } else {
        table.rows.push(row);
      }
      const date = today(this.now());
      await this.#writeUnlocked(rel, { ...meta, key: pk, updated: date }, setSection(body, "记录", renderTable(headers, table.rows)));
      return { action, file: rel, rows: table.rows.length };
    });
  }

  // ----- work-in-progress task cards -----
  wipPath(scope, slug) {
    const cleanSlug = slugify(slug);
    if (!cleanSlug) throw Object.assign(new Error(`非法任务标识：${slug}`), { status: 400 });
    return `${this.scopeDir(scope)}/任务-${cleanSlug}.md`;
  }

  async updateWip(scope, slug, patch = {}) {
    return this.#serialize(async () => {
      const rel = this.wipPath(scope, slug);
      const note = await this.tryRead(rel);
      const date = today(this.now());
      const stamp = this.now().toISOString().slice(0, 16).replace("T", " ");
      const meta = note?.meta?.kind ? { ...note.meta } : { kind: "wip", task: slugify(slug), scope, title: patch.title || slug, status: "active", sessions: [] };
      let body = note?.body || `# ${patch.title || slug}\n\n${WIP_SECTIONS.map((s) => `## ${s}\n`).join("\n")}`;
      if (patch.title) meta.title = patch.title;
      if (patch.status) meta.status = patch.status;
      if (patch.session) meta.sessions = [...new Set([...[].concat(meta.sessions || []), patch.session])];
      if (patch.goal) body = setSection(body, "目标", patch.goal);
      if (patch.state) body = setSection(body, "当前状态", patch.state);
      if (patch.next) body = setSection(body, "下一步", patch.next);
      if (patch.tentative) body = setSection(body, "暂定（未定稿，勿当事实）", patch.tentative);
      if (patch.artifact) {
        const lines = getSection(body, "中间产物").split("\n").filter(Boolean);
        const [path] = String(patch.artifact).split(/\s+[—-]\s+/);
        const kept = lines.filter((l) => !l.startsWith(`- ${path} `) && l !== `- ${path}`);
        body = setSection(body, "中间产物", [...kept, `- ${patch.artifact}`].join("\n"));
      }
      if (patch.log) {
        const log = getSection(body, "日志");
        body = setSection(body, "日志", [log, `- ${stamp} ${String(patch.log).replace(/\s+/g, " ").trim()}`].filter(Boolean).join("\n"));
      }
      meta.updated = date;
      await this.#writeUnlocked(rel, meta, body);
      return { file: rel, status: meta.status };
    });
  }

  // One-way read-only Markdown projection of a RemoDeck core task.
  async projectTask(task, logs = [], { scope = "", parentTitle = "", childTitles = [] } = {}) {
    if (!task?.id) return null;
    return this.#serialize(async () => {
      const dir = scope ? this.scopeDir(scope) : INBOX_DIR;
      const taskSlug = slugify(task.id);
      if (!taskSlug) throw Object.assign(new Error(`非法任务 ID：${task.id}`), { status: 400 });
      const rel = `${dir}/任务-${taskSlug}.md`;
      const rawUpd = String(task.updatedAt || "").trim();
      const parsedUpdMs = rawUpd && !isValidDateStr(rawUpd) ? Date.parse(rawUpd) : NaN;
      const date = isValidDateStr(rawUpd)
        ? rawUpd
        : (Number.isFinite(parsedUpdMs) ? today(new Date(parsedUpdMs)) : today(this.now()));
      const meta = {
        kind: "task",
        taskId: task.id,
        ...(task.parentId ? { parentId: task.parentId } : {}),
        ...(scope ? { scope } : {}),
        title: task.title || task.id,
        status: task.status || "open",
        sessions: [].concat(task.threadIds || []),
        updated: date,
      };
      const criteriaLines = (task.criteria || []).length
        ? task.criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")
        : "（暂无）";
      const planLine = task.planRef?.threadId
        ? `- 会话：\`${task.planRef.threadId}\`${task.planRef.turnId ? `（轮次 ${task.planRef.turnId}）` : ""}${task.planRef.excerpt ? `\n- 摘要：${task.planRef.excerpt}` : ""}`
        : "（暂无）";
      const childLines = childTitles.length ? childTitles.map((t) => `- ${t}`).join("\n") : "（暂无）";
      const sessionLines = (task.threadIds || []).length ? task.threadIds.map((id) => `- \`${id}\``).join("\n") : "（暂无）";
      const logLines = (logs || []).length
        ? logs.slice(-20).map((l) => `- ${String(l.ts || "").slice(0, 16).replace("T", " ")} [${l.kind || "log"}] ${l.text || ""}`).join("\n")
        : "（暂无）";
      const parentHeader = task.parentId ? `\n> 所属父任务：${parentTitle || task.parentId}（\`${task.parentId}\`）\n` : "";
      const body = [
        `# ${task.title || task.id}`,
        parentHeader.trimEnd(),
        "<!-- 只读投影：真源由 RemoDeck tasks.json 维护，请使用 remodeck task 命令或界面操作 -->",
        "",
        "## 目标",
        "",
        task.goal || "（未写目标）",
        "",
        "## 验收标准",
        "",
        criteriaLines,
        "",
        "## 规划锚点",
        "",
        planLine,
        "",
        "## 子任务",
        "",
        childLines,
        "",
        "## 关联会话",
        "",
        sessionLines,
        "",
        "## 执行过程",
        "",
        logLines,
        "",
      ].filter((line, idx, arr) => !(line === "" && arr[idx - 1] === "")).join("\n");
      await this.#writeUnlocked(rel, meta, body);
      return { file: rel };
    });
  }

  async listWip({ scope = "", status = "" } = {}) {
    const prefix = scope ? `${this.scopeDir(scope)}/` : "";
    const out = [];
    for (const rel of await this.listNotes()) {
      if (!basename(rel).startsWith("任务-") || (prefix && !rel.startsWith(prefix))) continue;
      const note = await this.tryRead(rel);
      if (!note || note.meta.kind !== "wip") continue;
      if (status && note.meta.status !== status) continue;
      out.push({
        rel,
        title: note.meta.title || basename(rel, ".md"),
        status: note.meta.status || "active",
        updated: note.meta.updated || "",
        state: getSection(note.body, "当前状态"),
        next: getSection(note.body, "下一步"),
      });
    }
    return out;
  }

  // ----- free notes (lessons, references, inbox items) -----
  async addNote({ scope = "", title, kind = "note", body = "", tags = [], whenToRead = "" } = {}) {
    if (!title) throw new Error("note 需要标题");
    return this.#serialize(async () => {
      const dir = scope ? this.scopeDir(scope) : INBOX_DIR;
      const slug = slugify(title);
      if (!slug) throw Object.assign(new Error(`非法笔记标题：${title}`), { status: 400 });
      const rel = `${dir}/${slug}.md`;
      const existing = await this.tryRead(rel);
      if (existing) throw new Error(`已存在同名笔记：${rel}（用 get 查看后再决定合并）`);
      const date = today(this.now());
      const cleanWhen = String(whenToRead || "").replace(/\s+/g, " ").trim();
      const meta = {
        kind,
        scope: scope || "inbox",
        tags,
        ...(cleanWhen ? { when_to_read: cleanWhen } : {}),
        created: date,
        verified_at: date,
      };
      await this.#writeUnlocked(rel, meta, `# ${title}\n\n${body}`);
      return { file: rel, ...(cleanWhen ? { whenToRead: cleanWhen } : {}) };
    });
  }

  async setNoteWhenToRead(rel, whenToRead = "") {
    if (!String(rel || "").trim()) throw Object.assign(new Error("需要笔记相对路径"), { status: 400 });
    return this.#serialize(async () => {
      const note = await this.read(rel);
      const cleanWhen = String(whenToRead || "").replace(/\s+/g, " ").trim();
      const nextMeta = { ...note.meta };
      if (cleanWhen) nextMeta.when_to_read = cleanWhen;
      else delete nextMeta.when_to_read;
      await this.#writeUnlocked(note.rel, nextMeta, note.body);
      return { file: note.rel, whenToRead: cleanWhen };
    });
  }

  // ----- attention transitions (co-read association) -----
  async #readTransitions() {
    try {
      const raw = await readFile(this.abs(TRANSITIONS_FILE), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.edges && typeof parsed.edges === "object") {
        return { version: 1, lastRead: parsed.lastRead || null, edges: parsed.edges };
      }
    } catch {}
    return { version: 1, lastRead: null, edges: {} };
  }

  async #writeTransitions(data) {
    const absPath = this.abs(TRANSITIONS_FILE);
    await mkdir(dirname(absPath), { recursive: true });
    const tmp = `${absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmp, absPath);
  }

  async recordReadTransition(rel) {
    if (!String(rel || "").trim()) return { recorded: false };
    let cleanRel = "";
    try {
      cleanRel = this.#normalizeRel(rel);
    } catch {
      return { recorded: false };
    }
    if (cleanRel.startsWith(`${ARCHIVE_DIR}/`) || cleanRel.startsWith(`${MACHINE_DIR}/`)) {
      return { recorded: false };
    }
    return this.#serialize(async () => {
      const now = this.now();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const data = await this.#readTransitions();
      const prev = data.lastRead;
      let prevRel = "";
      if (prev?.rel) {
        try {
          prevRel = this.#normalizeRel(prev.rel);
        } catch {
          prevRel = "";
        }
      }
      let edgeAdded = false;

      if (
        prevRel
        && prevRel !== cleanRel
        && !prevRel.startsWith(`${ARCHIVE_DIR}/`)
        && !prevRel.startsWith(`${MACHINE_DIR}/`)
      ) {
        const prevMs = prev.at ? Date.parse(prev.at) : NaN;
        if (Number.isFinite(prevMs) && nowMs >= prevMs && (nowMs - prevMs) <= TRANSITION_WINDOW_MS) {
          const bucket = { ...(data.edges[prevRel] || {}) };
          const curEdge = bucket[cleanRel];
          const decayed = curEdge ? decayTransitionWeight(curEdge.weight, curEdge.updatedAt, now) : 0;
          bucket[cleanRel] = { weight: Number((decayed + 1).toFixed(3)), updatedAt: nowIso };
          const kept = Object.entries(bucket)
            .map(([target, edge]) => ({ target, edge, score: decayTransitionWeight(edge?.weight, edge?.updatedAt, now) }))
            .filter((x) => x.score >= 0.2)
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_TRANSITION_TARGETS);
          data.edges[prevRel] = Object.fromEntries(kept.map((x) => [x.target, x.edge]));
          edgeAdded = true;
        }
      }

      data.lastRead = { rel: cleanRel, at: nowIso };
      await this.#writeTransitions(data);
      return { recorded: true, edgeAdded };
    });
  }

  async getRecommendations(rel, { limit = 3 } = {}) {
    if (!String(rel || "").trim()) return [];
    let cleanRel = "";
    try {
      cleanRel = this.#normalizeRel(rel);
    } catch {
      return [];
    }
    if (cleanRel.startsWith(`${ARCHIVE_DIR}/`) || cleanRel.startsWith(`${MACHINE_DIR}/`)) return [];
    const data = await this.#readTransitions();
    const bucket = data.edges?.[cleanRel];
    if (!bucket || typeof bucket !== "object") return [];
    const now = this.now();
    const candidates = Object.entries(bucket)
      .map(([targetRel, edge]) => ({
        rel: targetRel,
        score: decayTransitionWeight(edge?.weight, edge?.updatedAt, now),
      }))
      .filter((x) => x.score >= 0.5 && !x.rel.startsWith(`${ARCHIVE_DIR}/`) && !x.rel.startsWith(`${MACHINE_DIR}/`))
      .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));

    const out = [];
    for (const c of candidates) {
      if (out.length >= limit) break;
      const targetNote = await this.tryRead(c.rel);
      if (!targetNote) continue;
      const whenToRead = String(targetNote.meta.when_to_read || "").trim();
      out.push({
        rel: c.rel,
        score: Number(c.score.toFixed(2)),
        ...(whenToRead ? { whenToRead } : {}),
      });
    }
    return out;
  }

  async readWithRecommendations(rel, { recordTransition = true, maxRecommendations = 3 } = {}) {
    const note = await this.read(rel);
    if (recordTransition) {
      await this.recordReadTransition(note.rel).catch(() => {});
    }
    const recommendations = await this.getRecommendations(note.rel, { limit: maxRecommendations }).catch(() => []);
    return { ...note, recommendations };
  }

  // ----- retrieval -----
  async search(query, { scope = "", kind = "", limit = 8, includeArchive = false } = {}) {
    const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const now = this.now();
    const prefix = scope ? `${this.scopeDir(scope)}/` : "";
    const hits = [];
    for (const rel of await this.listNotes()) {
      if (!includeArchive && rel.startsWith(`${ARCHIVE_DIR}/`)) continue;
      if (prefix && !rel.startsWith(prefix) && !(includeArchive && rel.startsWith(`${ARCHIVE_DIR}/${prefix}`))) continue;
      const note = await this.tryRead(rel);
      if (!note) continue;
      if (kind && note.meta.kind !== kind) continue;
      if (!includeArchive && (note.meta.kind === "task" || note.meta.kind === "wip") && note.meta.status === "done") continue;
      const searchableBody = includeArchive ? note.body : stripSectionForSearch(note.body, "历史（已取代）");
      const title = basename(rel, ".md").toLowerCase();
      const whenToReadRaw = String(note.meta.when_to_read || "").trim();
      const whenToRead = whenToReadRaw.toLowerCase();
      const tags = [...[].concat(note.meta.aliases || []), ...[].concat(note.meta.tags || []), note.meta.name || ""].join(" ").toLowerCase();
      const body = searchableBody.toLowerCase();
      let score = 0;
      let firstTerm = "";
      for (const t of terms) {
        let s = 0;
        if (title.includes(t)) s += 5;
        if (whenToRead.includes(t)) s += 4.5;
        if (tags.includes(t)) s += 4;
        const count = body.split(t).length - 1;
        s += Math.min(count, 5);
        if (!s && /[\u4e00-\u9fff]{3,}/.test(t)) {
          const grams = [];
          for (let i = 0; i < t.length - 1; i += 1) grams.push(t.slice(i, i + 2));
          const matched = grams.filter((g) => title.includes(g) || whenToRead.includes(g) || body.includes(g)).length;
          if (matched / grams.length >= 0.6) s += 1;
        }
        if (s && !firstTerm) firstTerm = t;
        score += s;
      }
      if (score <= 0) continue;
      const dateRef = note.meta.updated || note.meta.verified_at || note.meta.created || "";
      const age = ageDaysBetween(dateRef, now);
      if (Number.isFinite(age) && age >= 0) {
        if (note.meta.kind === "lesson" || note.meta.kind === "reference") {
          score *= age <= 180 ? 1.0 : 0.9;
        } else {
          score *= age <= 14 ? 1.0 : age <= 60 ? 0.88 : age <= 120 ? 0.72 : 0.55;
        }
      }
      if (note.meta.status === "superseded" || note.meta.status === "dropped") score *= 0.5;
      const bodyLine = searchableBody.split("\n").find((l) => firstTerm && l.toLowerCase().includes(firstTerm)) || "";
      const snippet = (bodyLine.trim() || whenToReadRaw).slice(0, 160);
      hits.push({
        rel,
        kind: note.meta.kind || "note",
        status: note.meta.status || "",
        score: Number(score.toFixed(3)),
        snippet,
        ...(whenToReadRaw ? { whenToRead: whenToReadRaw } : {}),
      });
    }
    return hits.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel)).slice(0, limit);
  }

  // Compact, agent-oriented summary of one scope with per-bucket budgets so key sections are never truncated away.
  async brief({ scope = "", maxChars = 2400 } = {}) {
    if (!scope) return "";
    const safeMaxChars = Math.max(0, Number(maxChars) || 0);
    const now = this.now();
    const todayStr = today(now);
    const card = await this.tryRead(this.cardPath(scope));
    const name = card?.meta?.name || scope;
    const header = `[记忆简报] ${name}（${scope}）· 记忆库 ${this.root}`;

    const statusLines = [];
    const persistentFacts = [];
    let expiredCount = 0;
    let totalFacts = 0;
    let decisionLines = [];
    let linksText = "";

    if (card) {
      const facts = parseTable(getSection(card.body, "事实")).rows;
      totalFacts = facts.length;
      const transientMap = new Map();
      for (const f of facts) {
        const exp = String(f["有效至"] || "").trim();
        const isExpired = isValidDateStr(exp) && exp < todayStr;
        if (TRANSIENT_FACT_KEYS.has(f["键"])) {
          transientMap.set(f["键"], { ...f, isExpired });
        } else if (isExpired) {
          expiredCount += 1;
        } else {
          persistentFacts.push(f);
        }
      }
      for (const key of ["当前进度", "下一步", "瓶颈"]) {
        const item = transientMap.get(key);
        if (!item) continue;
        const staleAge = ageDaysBetween(item["确认"], now);
        const flag = item.isExpired ? " ⚠已过期" : (Number.isFinite(staleAge) && staleAge > TRANSIENT_FACT_DAYS ? " ⚠待刷新" : "");
        statusLines.push(`${key}（${item["确认"] || "?"}${flag}）：${compact(item["值"], 200)}`);
      }
      decisionLines = countDecisions(card.body);
      linksText = getSection(card.body, "链接");
    }

    const tailLines = [];
    if (linksText) tailLines.push(`链接：\n${compactMultiline(linksText, 280)}`);
    const wips = (await this.listWip({ scope })).filter((w) => w.status === "active" || w.status === "paused");
    for (const w of wips.slice(0, 5)) {
      tailLines.push(`进行中任务「${w.title}」(${w.status}，${w.updated}) ${w.rel}\n  状态：${compact(w.state, 160)}\n  下一步：${compact(w.next, 160)}`);
    }
    const dir = `${this.scopeDir(scope)}/`;
    const cardRel = this.cardPath(scope);
    const scopeNotes = (await this.listNotes()).filter((r) => r.startsWith(dir));
    const ledgerRels = scopeNotes.filter((r) => basename(r).startsWith("台账-"));
    for (const rel of ledgerRels.slice(0, 6)) {
      const note = await this.tryRead(rel);
      const rows = parseTable(getSection(note?.body || "", "记录")).rows;
      tailLines.push(`台账 ${rel}：${rows.length} 行，更新于 ${note?.meta?.updated || "?"}（remodeck memory get 查看全文）`);
    }
    if (ledgerRels.length > 6) {
      tailLines.push(`其余台账 ${ledgerRels.length - 6} 个（按需 search 或查看目录）`);
    }
    const lessonEntries = [];
    for (const rel of scopeNotes) {
      if (rel === cardRel || /^(台账-|任务-)/.test(basename(rel))) continue;
      const note = await this.tryRead(rel);
      if (!note) continue;
      const when = String(note.meta.when_to_read || "").trim();
      if (!when && note.meta.kind !== "lesson") continue;
      lessonEntries.push({
        rel,
        whenToRead: when || basename(rel, ".md"),
        date: String(note.meta.verified_at || note.meta.updated || note.meta.created || ""),
      });
    }
    if (lessonEntries.length) {
      lessonEntries.sort((a, b) => b.date.localeCompare(a.date) || a.rel.localeCompare(b.rel));
      const lessonLines = ["经验书腰（按需 get）："];
      let lChars = lessonLines[0].length;
      for (const item of lessonEntries.slice(0, 4)) {
        const line = `- ${item.rel}：${compact(item.whenToRead, 72)}`;
        if (lessonLines.length > 1 && lChars + line.length + 1 > 280) break;
        lessonLines.push(line);
        lChars += line.length + 1;
      }
      tailLines.push(lessonLines.join("\n"));
    }
    const conflicts = parseTable(getSection((await this.tryRead(CONFLICTS_FILE))?.body || "", "队列")).rows
      .filter((r) => r["状态"] === "待定" && r["归属"] === scope);
    if (conflicts.length) tailLines.push(`待裁决冲突 ${conflicts.length} 条：${CONFLICTS_FILE}`);
    if (expiredCount > 0) tailLines.push(`已过期动态事实 ${expiredCount} 条（建议 compact 清理）`);

    if (card && (totalFacts > CARD_BLOAT_THRESHOLDS.facts || decisionLines.length > CARD_BLOAT_THRESHOLDS.decisions || card.body.length > CARD_BLOAT_THRESHOLDS.bodyChars)) {
      tailLines.push(`建议压缩：当前事实 ${totalFacts} 条 / 决策 ${decisionLines.length} 条 / 正文 ${card.body.length} 字，可运行 remodeck memory compact --topic ${scope}`);
    }

    // Decision bucket: reserve header + status + tail first so tail alerts are never starved.
    const baseFixedLen = [header, ...statusLines, ...tailLines].filter(Boolean).join("\n").length;
    const availForContent = Math.max(0, safeMaxChars - baseFixedLen - 24);
    const decisionBudget = Math.min(Math.max(240, Math.floor(safeMaxChars * 0.25)), Math.floor(availForContent * 0.45));
    const recentDecisions = decisionLines.slice(-6).map((l) => (l.length > 140 ? `${l.slice(0, 139)}…` : l));
    const keptDecisions = [];
    let dUsed = 4;
    for (let i = recentDecisions.length - 1; i >= 0; i -= 1) {
      const line = recentDecisions[i];
      const nextLen = dUsed + (keptDecisions.length ? 1 : 0) + line.length;
      if (nextLen > decisionBudget) break;
      keptDecisions.unshift(line);
      dUsed = nextLen;
    }
    const decisionBlock = keptDecisions.length ? `决策：\n${keptDecisions.join("\n")}` : "";

    // Persistent facts bucket: allocate remaining space without starving tail sections.
    const fixedLen = [header, ...statusLines, decisionBlock, ...tailLines].filter(Boolean).join("\n").length;
    const remaining = Math.max(0, safeMaxChars - fixedLen - 24);
    const factBudget = remaining <= 0
      ? 0
      : Math.max(Math.min(280, remaining), Math.min(Math.floor(safeMaxChars * 0.45), remaining));
    persistentFacts.sort((a, b) => String(b["确认"] || "").localeCompare(String(a["确认"] || "")));
    const factEntries = [];
    const omittedKeys = [];
    let fUsed = 3;
    for (const f of persistentFacts) {
      const entry = `${f["键"]}=${compact(f["值"], 150)}（${f["确认"] || "?"}）`;
      const addLen = (factEntries.length ? 1 : 0) + entry.length;
      if (remaining <= 0 || fUsed + addLen > factBudget) {
        omittedKeys.push(f["键"]);
      } else {
        factEntries.push(entry);
        fUsed += addLen;
      }
    }
    const factLines = [];
    if (factEntries.length) factLines.push(`事实：${factEntries.join("；")}`);
    if (omittedKeys.length) {
      const restLine = `其余常驻事实（${omittedKeys.length} 条，按需 get 查看）：${omittedKeys.slice(0, 12).join("、")}${omittedKeys.length > 12 ? "…" : ""}`;
      if (fUsed + restLine.length + 1 <= remaining) factLines.push(restLine);
    }

    const blocks = [header, ...statusLines, ...factLines, decisionBlock, ...tailLines].filter(Boolean);
    if (blocks.length === 1) blocks.push("（暂无记录）");
    const text = blocks.join("\n");
    if (text.length <= safeMaxChars) return text;
    if (safeMaxChars <= 20) return text.slice(0, safeMaxChars);
    return `${text.slice(0, safeMaxChars - 20)}\n…（已截断）`;
  }

  // One-line pointer injected into new sessions: tells the agent what exists without spending context on contents.
  async pointer({ scope = "" } = {}) {
    if (!scope) return "";
    const card = await this.tryRead(this.cardPath(scope));
    const dir = `${this.scopeDir(scope)}/`;
    const notes = (await this.listNotes()).filter((r) => r.startsWith(dir));
    const ledgers = notes.filter((r) => basename(r).startsWith("台账-")).map((r) => basename(r, ".md").slice(3));
    const wips = (await this.listWip({ scope })).filter((w) => w.status === "active" || w.status === "paused");
    const facts = card ? parseTable(getSection(card.body, "事实")).rows.length : 0;
    if (!card && !notes.length) return "";
    const parts = [`事实 ${facts} 条`];
    if (ledgers.length) parts.push(`台账：${ledgers.join("、")}`);
    if (wips.length) parts.push(`未完成任务：${wips.map((w) => w.title).join("、")}`);
    return `[共享记忆] 项目「${card?.meta?.name || scope}」（${scope}）在记忆库有记录：${parts.join("；")}。`;
  }

  // ----- registry sync, lint -----
  async syncProjects(registry = {}) {
    return this.#serialize(async () => {
      const domains = new Map((registry.domains || []).map((d) => [d.id, d]));
      const results = [];
      for (const t of registry.topics || []) {
        if (!t?.id) continue;
        const rel = this.cardPath(t.id);
        const existing = await this.tryRead(rel);
        const cwd = [...new Set([t.primaryCwd, ...(t.cwdPrefixes || [])].filter(Boolean))];
        const registryMeta = {
          kind: "project",
          topic: t.id,
          name: t.name || t.id,
          domain: domains.get(t.domainId)?.name || t.domainId || "",
          cwd,
          keywords: t.keywords || [],
        };
        if (existing) {
          const aliases = existing.meta.aliases || [];
          await this.#writeUnlocked(rel, { ...existing.meta, ...registryMeta, aliases }, existing.body);
          results.push({ topic: t.id, action: "updated" });
        } else {
          const body = `# ${registryMeta.name}\n\n${t.description || ""}\n\n## 事实\n\n${renderTable(FACT_HEADERS, [])}\n\n## 决策\n\n## 链接\n\n${cwd.map((c) => `- 规则：\`${c}/AGENTS.md\``).slice(0, 1).join("\n")}\n`;
          await this.#writeUnlocked(rel, { ...registryMeta, aliases: [], updated: today(this.now()) }, body);
          results.push({ topic: t.id, action: "created" });
        }
      }
      return results;
    });
  }

  async lint() {
    const now = this.now();
    const todayStr = today(now);
    const notes = await this.listNotes();
    const names = new Set();
    const report = {
      staleFacts: [],
      expiredFacts: [],
      duplicateKeys: [],
      brokenLinks: [],
      syncConflicts: [],
      pendingConflicts: 0,
      actionableConflicts: 0,
      idleWip: [],
      bloatedCards: [],
      inlineHistoryCards: [],
      staleDoneTasks: [],
      doneWip: [],
    };
    const activeNotes = [];
    for (const rel of notes) {
      const isArchived = rel.startsWith(`${ARCHIVE_DIR}/`);
      if (!isArchived && SYNC_CONFLICT_RE.test(rel)) report.syncConflicts.push(rel);
      const note = await this.tryRead(rel);
      if (!note) continue;
      names.add(basename(rel, ".md"));
      for (const a of [].concat(note.meta.aliases || [])) names.add(String(a));
      if (!isArchived) activeNotes.push(note);
    }
    for (const note of activeNotes) {
      const facts = parseTable(getSection(note.body, "事实")).rows;
      const seen = new Set();
      for (const f of facts) {
        if (seen.has(f["键"])) report.duplicateKeys.push(`${note.rel} · ${f["键"]}`);
        seen.add(f["键"]);
        const age = ageDaysBetween(f["确认"], now);
        if (Number.isFinite(age) && age > STALE_FACT_DAYS) report.staleFacts.push(`${note.rel} · ${f["键"]}（${f["确认"]}）`);
        const exp = String(f["有效至"] || "").trim();
        if (isValidDateStr(exp) && exp < todayStr) {
          report.expiredFacts.push(`${note.rel} · ${f["键"]}（有效至 ${exp}）`);
        } else if (TRANSIENT_FACT_KEYS.has(f["键"]) && Number.isFinite(age) && age > TRANSIENT_FACT_DAYS) {
          report.expiredFacts.push(`${note.rel} · ${f["键"]}（动态超 ${TRANSIENT_FACT_DAYS} 天未刷新：${f["确认"]}）`);
        }
      }
      if (isCardNote(note)) {
        const decisions = countDecisions(note.body);
        if (facts.length > CARD_BLOAT_THRESHOLDS.facts || decisions.length > CARD_BLOAT_THRESHOLDS.decisions || note.body.length > CARD_BLOAT_THRESHOLDS.bodyChars) {
          report.bloatedCards.push({
            rel: note.rel,
            scope: scopeFromCard(note),
            facts: facts.length,
            decisions: decisions.length,
            bodyChars: note.body.length,
          });
        }
        if (findSection(note.body, "历史（已取代）")) report.inlineHistoryCards.push(note.rel);
      }
      for (const m of note.body.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
        const target = basename(m[1].trim().replace(/\\$/, ""));
        if (!names.has(target)) report.brokenLinks.push(`${note.rel} → [[${m[1].trim().replace(/\\$/, "")}]]`);
      }
      const updatedAge = ageDaysBetween(note.meta.updated, now);
      if (note.meta.kind === "wip" && note.meta.status === "active" && Number.isFinite(updatedAge) && updatedAge > IDLE_WIP_DAYS) {
        report.idleWip.push(`${note.rel}（${note.meta.updated}）`);
      }
      if (note.meta.kind === "wip" && note.meta.status === "done") {
        report.doneWip.push(`${note.rel}（${note.meta.updated || "?"}）`);
      }
      if (note.meta.kind === "task" && note.meta.status === "done" && Number.isFinite(updatedAge) && updatedAge > DONE_TASK_RETENTION_DAYS) {
        report.staleDoneTasks.push(`${note.rel}（${note.meta.updated}）`);
      }
      if (note.rel === CONFLICTS_FILE) {
        const rows = parseTable(getSection(note.body, "队列")).rows;
        report.pendingConflicts = rows.filter((r) => String(r["状态"] || "").trim() === "待定").length;
        report.actionableConflicts = rows.filter((r) => isActionableConflictStatus(String(r["状态"] || "").trim())).length;
      }
    }
    return report;
  }

  // ----- snapshots & rollback -----
  async #createSnapshotUnlocked(relPaths = [], { label = "compact", extraNewPaths = [] } = {}) {
    const now = this.now();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const snapId = `${stamp}-${randomUUID().slice(0, 4)}`;
    const snapAbs = this.abs(`${SNAPSHOTS_DIR}/${snapId}`);
    await mkdir(snapAbs, { recursive: true });

    const seen = new Set();
    const files = [];
    for (const rel of [...relPaths, ...extraNewPaths]) {
      let cleanRel = "";
      try {
        cleanRel = this.#normalizeRel(rel);
      } catch {
        continue;
      }
      if (!cleanRel || seen.has(cleanRel)) continue;
      seen.add(cleanRel);
      const srcAbs = this.abs(cleanRel);
      await this.#assertPathWithinRoot(srcAbs);
      const st = await lstat(srcAbs).catch(() => null);
      if (st?.isFile()) {
        const destAbs = join(snapAbs, "files", cleanRel);
        await mkdir(dirname(destAbs), { recursive: true });
        await copyFile(srcAbs, destAbs);
        files.push({ rel: cleanRel, existed: true });
      } else {
        files.push({ rel: cleanRel, existed: false });
      }
    }

    const manifest = { id: snapId, createdAt: now.toISOString(), label, files };
    await writeFile(join(snapAbs, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    // Prune oldest snapshots beyond MAX_SNAPSHOTS.
    const snapsRoot = this.abs(SNAPSHOTS_DIR);
    const entries = await readdir(snapsRoot, { withFileTypes: true }).catch(() => []);
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    while (dirs.length > MAX_SNAPSHOTS) {
      const oldest = dirs.shift();
      await rm(join(snapsRoot, oldest), { recursive: true, force: true }).catch(() => {});
    }
    return { id: snapId, dir: this.rel(snapAbs), fileCount: files.length };
  }

  async createSnapshot(relPaths = [], opts = {}) {
    return this.#serialize(() => this.#createSnapshotUnlocked(relPaths, opts));
  }

  async listSnapshots() {
    const snapsRoot = this.abs(SNAPSHOTS_DIR);
    const entries = await readdir(snapsRoot, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const raw = await readFile(join(snapsRoot, e.name, "manifest.json"), "utf8").catch(() => "");
      if (!raw) continue;
      try {
        const m = JSON.parse(raw);
        out.push({
          id: m.id || e.name,
          createdAt: m.createdAt || "",
          label: m.label || "",
          fileCount: Array.isArray(m.files) ? m.files.length : 0,
        });
      } catch {}
    }
    return out.sort((a, b) => b.id.localeCompare(a.id));
  }

  async rollbackSnapshot(snapshotId = "") {
    const requestedId = String(snapshotId || "").trim();
    if (requestedId && (requestedId.includes("/") || requestedId.includes("\\") || requestedId === "." || requestedId === "..")) {
      throw Object.assign(new Error(`非法快照 ID：${snapshotId}`), { status: 400 });
    }
    return this.#serialize(async () => {
      const all = await this.listSnapshots();
      if (!all.length) throw Object.assign(new Error("没有可回滚的快照"), { status: 404 });
      const targetId = requestedId || all[0].id;
      const snapsRoot = this.abs(SNAPSHOTS_DIR);
      const snapAbs = resolve(snapsRoot, targetId);
      if (dirname(snapAbs) !== snapsRoot) {
        throw Object.assign(new Error(`非法快照 ID：${targetId}`), { status: 400 });
      }
      const raw = await readFile(join(snapAbs, "manifest.json"), "utf8").catch(() => "");
      if (!raw) throw Object.assign(new Error(`未找到快照：${targetId}`), { status: 404 });
      const manifest = JSON.parse(raw);
      const filesRoot = join(snapAbs, "files");
      await this.#assertPathWithinRoot(snapAbs);
      const planned = [];
      for (const item of manifest.files || []) {
        const itemRel = String(item?.rel || "").replace(/\\/g, "/");
        const targetAbs = itemRel ? this.abs(itemRel) : null;
        if (!itemRel || !targetAbs || targetAbs === this.root) {
          throw Object.assign(new Error(`快照清单含非法路径：${item?.rel || ""}`), { status: 400 });
        }
        const canonicalRel = this.rel(targetAbs);
        await this.#assertPathWithinRoot(targetAbs);
        if (item.existed) {
          const backupAbs = resolve(filesRoot, canonicalRel);
          if (!backupAbs.startsWith(filesRoot + sep)) {
            throw Object.assign(new Error(`快照备份路径越界：${canonicalRel}`), { status: 400 });
          }
          await this.#assertPathWithinRoot(backupAbs);
          const backupStat = await lstat(backupAbs).catch(() => null);
          if (!backupStat || backupStat.isSymbolicLink() || !backupStat.isFile()) {
            throw Object.assign(new Error(`快照备份文件缺失或非法：${canonicalRel}`), { status: 404 });
          }
          planned.push({ existed: true, targetAbs, backupAbs, canonicalRel });
        } else {
          planned.push({ existed: false, targetAbs, canonicalRel });
        }
      }

      const restored = [];
      const removedNew = [];
      for (const entry of planned) {
        if (entry.existed) {
          await mkdir(dirname(entry.targetAbs), { recursive: true });
          const tmp = `${entry.targetAbs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
          try {
            await copyFile(entry.backupAbs, tmp);
            await rename(tmp, entry.targetAbs);
          } finally {
            await rm(tmp, { force: true }).catch(() => {});
          }
          restored.push(entry.canonicalRel);
        } else {
          await rm(entry.targetAbs, { force: true });
          removedNew.push(entry.canonicalRel);
        }
      }
      await this.#appendJsonlSafe(COMPACT_LOG_FILE, [{
        ts: this.now().toISOString(),
        kind: "rollback",
        snapshotId: targetId,
        restoredCount: restored.length,
        removedNewCount: removedNew.length,
      }]);
      return { ok: true, snapshotId: targetId, restored, removedNew };
    });
  }

  // ----- deterministic rule compaction (zero tokens) -----
  async compactRules({
    scope = "",
    apply = false,
    doneTaskDays = DONE_TASK_RETENTION_DAYS,
    sessionLedgerMaxRows = SESSION_LEDGER_MAX_ROWS,
  } = {}) {
    return this.#serialize(async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const todayStr = today(now);
      const scopeFilter = String(scope || "").trim();
      const targetPrefix = scopeFilter ? `${this.scopeDir(scopeFilter)}/` : "";
      const targetCardRel = scopeFilter ? this.cardPath(scopeFilter) : "";

      const allNotes = await this.listNotes();
      const activeNotes = [];
      for (const rel of allNotes) {
        if (rel.startsWith(`${ARCHIVE_DIR}/`)) continue;
        const note = await this.tryRead(rel);
        if (note) activeNotes.push(note);
      }

      const stagedWrites = new Map(); // rel -> { meta, body }
      const stagedDeletes = new Set(); // rel
      const stagedArchiveLedgers = new Map(); // archiveRel -> { meta, body }
      const historyByRel = new Map(); // historyRel -> records[]
      const pushHistory = (hRel, rec) => {
        if (!historyByRel.has(hRel)) historyByRel.set(hRel, []);
        historyByRel.get(hRel).push(rec);
      };

      const summary = {
        scope: scopeFilter || "all",
        apply: Boolean(apply),
        inlineHistoryRemoved: 0,
        inlineHistoryCards: [],
        expiredFactsRemoved: 0,
        expiredFactDetails: [],
        expiredTransientWarnings: [],
        deletedDoneTasks: [],
        archivedDoneWip: [],
        conflictsResolved: [],
        conflictsSkippedStale: [],
        slicedLedgers: [],
        semanticCandidates: [],
        prunedTransitions: 0,
      };

      // 1-2. Cards: externalize inline history + remove expired TTL facts.
      for (const note of activeNotes) {
        if (!isCardNote(note)) continue;
        if (targetCardRel && note.rel !== targetCardRel) continue;
        const cardScope = scopeFromCard(note);
        const hRel = historyRelForScope(cardScope);
        let nextBody = note.body;
        let changed = false;

        if (findSection(nextBody, "历史（已取代）")) {
          const histRows = parseTable(getSection(nextBody, "历史（已取代）")).rows;
          for (const r of histRows) {
            pushHistory(hRel, {
              ts: nowIso,
              scope: cardScope,
              kind: "fact_superseded",
              key: r["键"] || "",
              oldValue: r["旧值"] || "",
              oldSource: r["旧来源"] || "",
              supersededAt: r["取代于"] || "",
              newValue: r["新值"] || "",
            });
          }
          nextBody = removeSection(nextBody, "历史（已取代）");
          summary.inlineHistoryRemoved += histRows.length;
          summary.inlineHistoryCards.push(note.rel);
          changed = true;
        }

        const facts = parseTable(getSection(nextBody, "事实")).rows;
        const keptFacts = [];
        const expiredRows = [];
        for (const f of facts) {
          const exp = String(f["有效至"] || "").trim();
          const isExp = isValidDateStr(exp) && exp < todayStr;
          if (isExp && !TRANSIENT_FACT_KEYS.has(f["键"])) {
            expiredRows.push(f);
            pushHistory(hRel, {
              ts: nowIso,
              scope: cardScope,
              kind: "fact_expired",
              key: f["键"] || "",
              oldValue: f["值"] || "",
              oldSource: f["来源"] || "",
              confirm: f["确认"] || "",
              expires: exp,
            });
          } else {
            keptFacts.push(f);
            if (isExp || (TRANSIENT_FACT_KEYS.has(f["键"]) && ageDaysBetween(f["确认"], now) > TRANSIENT_FACT_DAYS)) {
              summary.expiredTransientWarnings.push(`${note.rel} · ${f["键"]}（${exp ? `有效至 ${exp}` : f["确认"]}）`);
            }
          }
        }
        if (expiredRows.length) {
          nextBody = setSection(nextBody, "事实", renderFactsTable(keptFacts));
          summary.expiredFactsRemoved += expiredRows.length;
          for (const r of expiredRows) summary.expiredFactDetails.push(`${note.rel} · ${r["键"]}`);
          changed = true;
        }

        if (changed) {
          stagedWrites.set(note.rel, { meta: { ...note.meta, updated: todayStr }, body: nextBody });
        }
      }

      // 3-4. Done tasks (> retention) & done wip cards.
      for (const note of activeNotes) {
        const matchesScope = !scopeFilter || note.meta.scope === scopeFilter || note.rel.startsWith(targetPrefix);
        if (!matchesScope) continue;
        if (note.meta.kind === "task" && note.meta.status === "done") {
          const age = ageDaysBetween(note.meta.updated, now);
          if (Number.isFinite(age) && age > doneTaskDays) {
            stagedDeletes.add(note.rel);
            summary.deletedDoneTasks.push(note.rel);
          }
        } else if (note.meta.kind === "wip" && note.meta.status === "done") {
          const destRel = `${ARCHIVE_DIR}/${note.rel}`;
          stagedArchiveLedgers.set(destRel, { meta: note.meta, body: note.body });
          stagedDeletes.add(note.rel);
          summary.archivedDoneWip.push({ from: note.rel, to: destRel });
        }
      }

      // 5. Execute resolved items in 待裁决.md with anti-rollback guard.
      const conflictNote = activeNotes.find((n) => n.rel === CONFLICTS_FILE);
      if (conflictNote) {
        const rows = parseTable(getSection(conflictNote.body, "队列")).rows;
        const keepRows = [];
        let touchedConflicts = false;
        for (const r of rows) {
          const status = String(r["状态"] || "").trim();
          const rowScope = String(r["归属"] || "").trim();
          const inScope = !scopeFilter || rowScope === scopeFilter;
          if (!inScope || !isActionableConflictStatus(status)) {
            keepRows.push(r);
            continue;
          }
          touchedConflicts = true;
          if (status === "采用新值") {
            const rowKey = String(r["键"] || "").trim();
            const incoming = splitConflictValue(r["新值"]);
            if (!rowKey || !incoming.value) {
              const reason = "冲突行缺少键或新值";
              pushHistory(historyRelForScope("conflicts"), { ts: nowIso, kind: "conflict_stale_skipped", ...r, reason });
              summary.conflictsSkippedStale.push({ scope: rowScope, key: rowKey, date: r["日期"], reason });
              continue;
            }
            let cardRel = "";
            if (rowScope) {
              try { cardRel = this.cardPath(rowScope); } catch { cardRel = ""; }
            }
            const cardState = cardRel
              ? (stagedWrites.has(cardRel)
                ? { rel: cardRel, ...stagedWrites.get(cardRel) }
                : await this.tryRead(cardRel))
              : null;
            const expectedCur = splitConflictValue(r["现值"]).value;
            const existingRow = cardState
              ? parseTable(getSection(cardState.body, "事实")).rows.find((f) => f["键"] === rowKey)
              : null;
            const missingCur = Boolean(expectedCur) && !existingRow;
            const newerDate = existingRow && isValidDateStr(existingRow["确认"]) && isValidDateStr(r["日期"]) && existingRow["确认"] > r["日期"];
            const driftedCur = existingRow && existingRow["值"] !== expectedCur;
            if (!cardState || missingCur || (existingRow && (newerDate || driftedCur))) {
              const reason = !cardState
                ? "未找到对应项目主卡"
                : missingCur
                  ? "主卡该事实已移除或过期"
                  : newerDate
                    ? `主卡已有更新日期的事实（${existingRow["确认"]} > ${r["日期"]}）`
                    : "主卡现值已发生变化";
              pushHistory(historyRelForScope("conflicts"), { ts: nowIso, kind: "conflict_stale_skipped", ...r, reason });
              summary.conflictsSkippedStale.push({ scope: rowScope, key: rowKey, date: r["日期"], reason });
            } else {
              const outcome = this.#applyFactToCardState(cardState, rowScope, rowKey, incoming.value, {
                source: incoming.source,
                force: true,
              });
              if (outcome.historyRecord) pushHistory(historyRelForScope(rowScope), outcome.historyRecord);
              if (outcome.updatedCard) {
                stagedWrites.set(outcome.updatedCard.rel, { meta: outcome.updatedCard.meta, body: outcome.updatedCard.body });
              }
              pushHistory(historyRelForScope("conflicts"), { ts: nowIso, kind: "conflict_adopted", ...r });
              summary.conflictsResolved.push({ scope: rowScope, key: rowKey, status: "adopted" });
            }
          } else if (isArchivableConflictStatus(status)) {
            pushHistory(historyRelForScope("conflicts"), { ts: nowIso, kind: "conflict_archived", ...r });
            summary.conflictsResolved.push({ scope: rowScope, key: r["键"], status });
          }
        }
        if (touchedConflicts) {
          const nextConflictBody = setSection(conflictNote.body, "队列", renderTable(CONFLICT_HEADERS, keepRows));
          stagedWrites.set(CONFLICTS_FILE, { meta: { ...conflictNote.meta, updated: todayStr }, body: nextConflictBody });
        }
      }

      // 6. Cold-slice session ledgers (and opt-in max_rows / retain_days ledgers) only.
      for (const note of activeNotes) {
        if (note.meta.kind !== "ledger" && !basename(note.rel).startsWith("台账-")) continue;
        if (scopeFilter && !note.rel.startsWith(targetPrefix)) continue;
        const isSessionLedger = basename(note.rel) === "台账-会话.md";
        const optMaxRows = Number(note.meta.max_rows);
        const optRetainDays = Number(note.meta.retain_days);
        if (!isSessionLedger && !(optMaxRows > 0) && !(optRetainDays > 0)) continue;

        const table = parseTable(getSection(note.body, "记录"));
        if (!table.rows.length) continue;
        let hotIndices = null;
        if (optRetainDays > 0) {
          hotIndices = new Set();
          table.rows.forEach((row, idx) => {
            const d = extractRowDate(row);
            const age = d ? ageDaysBetween(d, now) : NaN;
            if (!Number.isFinite(age) || age <= optRetainDays) hotIndices.add(idx);
          });
        }
        const maxRows = optMaxRows > 0 ? optMaxRows : (isSessionLedger ? sessionLedgerMaxRows : 0);
        if (maxRows > 0) {
          const baseIndices = hotIndices ? [...hotIndices] : table.rows.map((_, i) => i);
          if (baseIndices.length > maxRows) {
            baseIndices.sort((ia, ib) => {
              const da = extractRowDate(table.rows[ia]);
              const db = extractRowDate(table.rows[ib]);
              if (da !== db) return db.localeCompare(da);
              return ib - ia;
            });
            hotIndices = new Set(baseIndices.slice(0, maxRows));
          }
        }
        if (!hotIndices || hotIndices.size === table.rows.length) continue;

        const hotRows = table.rows.filter((_, i) => hotIndices.has(i));
        const coldRows = table.rows.filter((_, i) => !hotIndices.has(i));
        const byMonth = new Map();
        for (const r of coldRows) {
          const d = extractRowDate(r);
          const month = d ? d.slice(0, 7) : todayStr.slice(0, 7);
          if (!byMonth.has(month)) byMonth.set(month, []);
          byMonth.get(month).push(r);
        }

        const archiveFiles = [];
        const pk = [].concat(note.meta.key || []).filter(Boolean);
        const dirRel = dirname(note.rel);
        const archiveDirPrefix = (!dirRel || dirRel === ".") ? ARCHIVE_DIR : `${ARCHIVE_DIR}/${dirRel}`;
        const stem = basename(note.rel, ".md");
        for (const [month, rowsToArchive] of byMonth) {
          const archiveRel = `${archiveDirPrefix}/${stem}-${month}.md`;
          const existingArch = stagedArchiveLedgers.get(archiveRel) || await this.tryRead(archiveRel);
          const existingTable = parseTable(getSection(existingArch?.body || "", "记录"));
          const mergedHeaders = [...new Set([...existingTable.headers, ...table.headers])];
          const mergedRows = [...existingTable.rows];
          for (const row of rowsToArchive) {
            const dupIdx = pk.length
              ? mergedRows.findIndex((er) => pk.every((k) => String(er[k] ?? "") === String(row[k] ?? "")))
              : mergedRows.findIndex((er) => JSON.stringify(er) === JSON.stringify(row));
            if (dupIdx >= 0) mergedRows[dupIdx] = { ...mergedRows[dupIdx], ...row };
            else mergedRows.push(row);
          }
          const archMeta = existingArch?.meta?.kind
            ? { ...existingArch.meta, updated: todayStr }
            : { kind: "ledger", scope: note.meta.scope || "", name: `${note.meta.name || stem}-${month}`, key: pk, updated: todayStr };
          const archBaseBody = existingArch?.body || `# ${stem}（归档 ${month}）\n\n`;
          stagedArchiveLedgers.set(archiveRel, {
            meta: archMeta,
            body: setSection(archBaseBody, "记录", renderTable(mergedHeaders, mergedRows)),
          });
          archiveFiles.push(archiveRel);
        }

        const nextBody = setSection(note.body, "记录", renderTable(table.headers, hotRows));
        stagedWrites.set(note.rel, { meta: { ...note.meta, updated: todayStr }, body: nextBody });
        summary.slicedLedgers.push({ rel: note.rel, total: table.rows.length, kept: hotRows.length, archived: coldRows.length, archiveFiles });
      }

      // 7. Identify semantic compaction candidates (evaluating post-rule card state).
      for (const note of activeNotes) {
        if (!isCardNote(note)) continue;
        if (targetCardRel && note.rel !== targetCardRel) continue;
        const staged = stagedWrites.get(note.rel);
        const body = staged ? staged.body : note.body;
        const facts = parseTable(getSection(body, "事实")).rows;
        const decisions = countDecisions(body);
        const dateSuffixedKeys = facts.map((r) => r["键"]).filter((k) => DATE_SUFFIX_KEY_RE.test(k));
        if (
          facts.length > CARD_BLOAT_THRESHOLDS.facts
          || decisions.length > CARD_BLOAT_THRESHOLDS.decisions
          || body.length > CARD_BLOAT_THRESHOLDS.bodyChars
          || dateSuffixedKeys.length > 0
        ) {
          summary.semanticCandidates.push({
            scope: scopeFromCard(note),
            rel: note.rel,
            facts: facts.length,
            decisions: decisions.length,
            bodyChars: body.length,
            dateSuffixedKeys,
          });
        }
      }

      // 8. Check dead/stale co-read transition edges.
      const survivingRels = new Set(
        activeNotes.map((n) => n.rel).filter((rel) => !stagedDeletes.has(rel)),
      );
      const transitions = await this.#readTransitions();
      const cleanedEdges = {};
      let prunedTransitions = 0;
      for (const [srcRel, targets] of Object.entries(transitions.edges || {})) {
        const srcAlive = survivingRels.has(srcRel);
        const keptTargets = {};
        for (const [targetRel, edge] of Object.entries(targets || {})) {
          const score = decayTransitionWeight(edge?.weight, edge?.updatedAt, now);
          if (!srcAlive || !survivingRels.has(targetRel) || score < 0.2) {
            prunedTransitions += 1;
          } else {
            keptTargets[targetRel] = edge;
          }
        }
        if (Object.keys(keptTargets).length) cleanedEdges[srcRel] = keptTargets;
      }
      summary.prunedTransitions = prunedTransitions;

      const hasChanges = stagedWrites.size > 0
        || stagedDeletes.size > 0
        || stagedArchiveLedgers.size > 0
        || prunedTransitions > 0;
      if (!apply || !hasChanges) {
        return { ...summary, hasChanges, snapshotId: "" };
      }

      const existingTargets = [...stagedWrites.keys(), ...stagedDeletes];
      const archiveTargets = [...stagedArchiveLedgers.keys()];
      for (const hRel of historyByRel.keys()) {
        if (existsSync(this.abs(hRel))) existingTargets.push(hRel);
        else archiveTargets.push(hRel);
      }
      if (prunedTransitions > 0) {
        if (existsSync(this.abs(TRANSITIONS_FILE))) existingTargets.push(TRANSITIONS_FILE);
        else archiveTargets.push(TRANSITIONS_FILE);
      }
      const snap = await this.#createSnapshotUnlocked(existingTargets, {
        label: `rules-compact:${summary.scope}`,
        extraNewPaths: archiveTargets,
      });

      try {
        for (const [hRel, records] of historyByRel) {
          await this.#appendJsonlSafe(hRel, records);
        }
        for (const [rel, doc] of stagedArchiveLedgers) {
          await this.#writeUnlocked(rel, doc.meta, doc.body);
        }
        for (const [rel, doc] of stagedWrites) {
          await this.#writeUnlocked(rel, doc.meta, doc.body);
        }
        for (const rel of stagedDeletes) {
          const delAbs = this.abs(rel);
          await this.#assertPathWithinRoot(delAbs);
          await rm(delAbs, { force: true });
        }
        if (prunedTransitions > 0) {
          const nextLastRead = transitions.lastRead && survivingRels.has(transitions.lastRead.rel)
            ? transitions.lastRead
            : null;
          await this.#writeTransitions({ version: 1, lastRead: nextLastRead, edges: cleanedEdges });
        }
        await this.#appendJsonlSafe(COMPACT_LOG_FILE, [{
          ts: nowIso,
          kind: "rules_compact",
          scope: summary.scope,
          snapshotId: snap.id,
          inlineHistoryRemoved: summary.inlineHistoryRemoved,
          expiredFactsRemoved: summary.expiredFactsRemoved,
          deletedDoneTasks: summary.deletedDoneTasks.length,
          archivedDoneWip: summary.archivedDoneWip.length,
          conflictsResolved: summary.conflictsResolved.length,
          slicedLedgers: summary.slicedLedgers.length,
          prunedTransitions: summary.prunedTransitions,
        }]);
      } catch (err) {
        if (err && typeof err === "object") err.snapshotId = snap.id;
        throw err;
      }
      return { ...summary, hasChanges, snapshotId: snap.id };
    });
  }

  // ----- semantic compaction contract (Phase B) -----
  async buildSemanticCompactPrompt(scope) {
    const cleanScope = String(scope || "").trim();
    if (!cleanScope) throw new Error("需要指定归属 scope");
    const rel = this.cardPath(cleanScope);
    const card = await this.read(rel);
    const todayStr = today(this.now());
    const defaultExp = parseTtlToExpires(`${TRANSIENT_FACT_DAYS}d`, this.now());
    const facts = parseTable(getSection(card.body, "事实")).rows;
    const decisions = countDecisions(card.body);
    const dateSuffixedKeys = facts.map((r) => r["键"]).filter((k) => DATE_SUFFIX_KEY_RE.test(k));
    const needed = facts.length > CARD_BLOAT_THRESHOLDS.facts
      || decisions.length > CARD_BLOAT_THRESHOLDS.decisions
      || card.body.length > CARD_BLOAT_THRESHOLDS.bodyChars
      || dateSuffixedKeys.length > 0;

    const dir = `${this.scopeDir(cleanScope)}/`;
    const siblingNotes = (await this.listNotes())
      .filter((r) => r.startsWith(dir) && r !== rel && !/^(任务-)/.test(basename(r)))
      .map((r) => basename(r, ".md"));

    const cleanCardBody = removeSection(card.body, "历史（已取代）");
    const prompt = [
      `你是共享记忆库整理管理员，请对项目主卡「${card.meta?.name || cleanScope}」（scope=${cleanScope}，今天=${todayStr}）做保守的总结、合并与遗忘瘦身。`,
      "【核心原则】",
      "1. 绝不丢失稳定基础设施与核心资产（线上域名/端口、仓库/本地/NAS路径、账号体系、现行定价、硬红线与架构约定）。",
      "2. 合并同一主题的多条分散事实，去掉重复与中间过程噪音，每条 value 尽量 ≤140 字；明细已落台账/笔记的只保留摘要+引用标题。",
      "3. 消除带日期后缀的一次性事实键（如 *_YYYY-MM-DD）：若仍有效则改用稳定键，已过时的旧快照/已恢复的单次故障放进 dropFacts。",
      `4. 区分常驻与临时状态：审核中、近期进度、下一步、瓶颈、临时待办等短期状态填写 expires（建议 ${defaultExp}）；长期稳定事实留空 ""。`,
      "5. 决策区去矛盾：同一议题先后改口或被后续规则取代的，只保留最新生效的 1 条在 keepDecisions，旧决策放进 dropDecisions。",
      "6. 遗忘前升格与自省分离：若某条即将淘汰的事实/决策里含可跨会话复用的踩坑教训或SOP经验，先提炼到 promotedLessons（标题写成「情境+做法」让失忆后的自己一眼看懂，并必填 whenToRead 书腰说明何时触发打开），再从主卡删除；禁止写情绪化过度防御禁令，结合反例写清边界。",
      "7. 严禁虚构不存在的路径、域名、数字或写入密码/token/cookie。",
      siblingNotes.length ? `\n同目录已有台账与笔记（可直接引用，避免内容重复塞回主卡）：${siblingNotes.join("、")}` : "",
      "\n只输出严格 JSON（不要加额外说明）：",
      '{"summary":"一句话说明合并与遗忘结果","keepFacts":[{"key":"","value":"","confirm":"YYYY-MM-DD","source":"code|user|agent","expires":""}],"dropFacts":[{"key":"","reason":""}],"keepDecisions":[{"date":"YYYY-MM-DD","text":"","source":"user|code|agent"}],"dropDecisions":[{"text":"","reason":""}],"promotedLessons":[{"title":"","whenToRead":"","body":""}]}',
      `\n【主卡全文：${rel}】`,
      cleanCardBody,
    ].filter(Boolean).join("\n");

    return {
      scope: cleanScope,
      rel,
      baseHash: hashCardContent(card.raw),
      needed,
      metrics: {
        facts: facts.length,
        decisions: decisions.length,
        bodyChars: card.body.length,
        dateSuffixedKeys,
      },
      prompt,
    };
  }

  async applySemanticCompactPlan(scope, plan, { apply = false, expectedHash = "" } = {}) {
    const cleanScope = String(scope || "").trim();
    if (!cleanScope) throw new Error("需要指定归属 scope");
    if (!plan || typeof plan !== "object") throw new Error("语义压缩方案必须是 JSON 对象");
    const rawKeepFacts = Array.isArray(plan.keepFacts) ? plan.keepFacts : null;
    if (!rawKeepFacts) throw new Error("语义压缩方案缺少 keepFacts 数组");

    return this.#serialize(async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const date = today(now);
      const rel = this.cardPath(cleanScope);
      const card = await this.read(rel);
      const requiredHash = String(expectedHash || plan?.baseHash || "").trim();
      if (requiredHash && hashCardContent(card.raw) !== requiredHash) {
        throw Object.assign(
          new Error(`安全拦截：主卡 ${rel} 在生成压缩方案后已被修改，请重新生成方案后再应用`),
          { status: 409, code: "SEMANTIC_COMPACT_CONFLICT" },
        );
      }
      const origFacts = parseTable(getSection(card.body, "事实")).rows;
      const origDecisions = countDecisions(card.body);

      if (origFacts.length >= 4 && rawKeepFacts.length === 0) {
        throw new Error(`安全拦截：主卡原有 ${origFacts.length} 条事实，禁止清空 keepFacts`);
      }

      const origByKey = new Map(origFacts.map((r) => [r["键"], r]));
      const dedupFacts = new Map();
      for (const item of rawKeepFacts) {
        const k = String(item?.key || item?.["键"] || "").trim();
        const v = String(item?.value ?? item?.["值"] ?? "").trim();
        if (!k || !v) continue;
        const orig = origByKey.get(k);
        const itemConfirm = String(item?.confirm || item?.["确认"] || "").trim();
        const confirm = isValidDateStr(itemConfirm) ? itemConfirm : (orig?.["确认"] || date);
        const rawSrc = String(item?.source || item?.["来源"] || "").trim();
        const origSrc = orig?.["来源"] || "";
        let src = SOURCE_RANK[rawSrc] ? rawSrc : (SOURCE_RANK[origSrc] ? origSrc : "agent");
        if (orig && (SOURCE_RANK[origSrc] || 0) > (SOURCE_RANK[src] || 0) && orig["值"] === v) {
          src = origSrc;
        }
        let exp = "";
        const rawExp = String(item?.expires ?? item?.["有效至"] ?? "").trim();
        if (rawExp && isValidDateStr(rawExp)) exp = rawExp;
        else if (item?.ttl) {
          try {
            exp = parseTtlToExpires(item.ttl, now);
          } catch {
            exp = "";
          }
        }
        dedupFacts.set(k, { 键: k, 值: v, 确认: confirm, 来源: src, 有效至: exp });
      }
      const nextFacts = [...dedupFacts.values()];
      if (origFacts.length >= 4 && nextFacts.length === 0) {
        throw new Error("安全拦截：过滤无效项后 keepFacts 为空，已拒绝覆盖");
      }

      let nextDecisions = origDecisions;
      if (Array.isArray(plan.keepDecisions)) {
        const seenDec = new Set();
        nextDecisions = [];
        for (const d of plan.keepDecisions) {
          let line = "";
          if (typeof d === "string") {
            const clean = d.trim();
            if (!clean) continue;
            line = clean.startsWith("- ") ? clean : `- ${date} ${clean}（user）`;
          } else if (d && typeof d === "object") {
            const dDate = isValidDateStr(d.date) ? d.date : date;
            const rawText = String(d.text || "").replace(/\s+/g, " ").trim()
              .replace(/（(user|code|agent)）$/i, "")
              .replace(/\((user|code|agent)\)$/i, "")
              .trim();
            const dSrc = SOURCE_RANK[d.source] ? d.source : "user";
            if (!rawText) continue;
            line = `- ${dDate} ${rawText}（${dSrc}）`;
          }
          if (line && !seenDec.has(line)) {
            seenDec.add(line);
            nextDecisions.push(line);
          }
        }
        if (origDecisions.length >= 4 && nextDecisions.length === 0) {
          throw new Error(`安全拦截：主卡原有 ${origDecisions.length} 条决策，禁止清空 keepDecisions`);
        }
      }

      const dropReasonMap = new Map();
      for (const df of [].concat(plan.dropFacts || [])) {
        const k = String(df?.key || "").trim();
        if (k) dropReasonMap.set(k, String(df?.reason || "").trim());
      }
      const keptKeys = new Set(nextFacts.map((f) => f["键"]));
      const removedFacts = origFacts.filter((f) => !keptKeys.has(f["键"]));
      const modifiedFacts = origFacts.filter((f) => {
        const nf = dedupFacts.get(f["键"]);
        return nf && nf["值"] !== f["值"];
      });

      const dropDecList = [].concat(plan.dropDecisions || []).map((dd) => ({
        text: String(dd?.text || dd || "").trim(),
        reason: String(dd?.reason || "").trim(),
      })).filter((x) => x.text);
      const normDec = (l) => String(l || "")
        .replace(/^- \d{4}-\d{2}-\d{2}\s*/, "")
        .replace(/(?:（(user|code|agent)）|\((user|code|agent)\))$/i, "")
        .replace(/\s+/g, "")
        .toLowerCase();
      const decSimilar = (a, b) => {
        if (!a || !b) return false;
        if (a === b) return true;
        if (!a.includes(b) && !b.includes(a)) return false;
        return Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.6;
      };
      const keptDecNorms = nextDecisions.map(normDec);
      const removedDecisions = origDecisions.filter((line) => {
        const n = normDec(line);
        return n && !keptDecNorms.some((kn) => decSimilar(kn, n));
      });
      const findDecReason = (line) => {
        const n = normDec(line);
        const hit = dropDecList.find((d) => {
          const dn = normDec(d.text);
          return dn && (n.includes(dn) || dn.includes(n));
        });
        return hit?.reason || "被新决策覆盖或过时";
      };

      const lessonsToCreate = [];
      const seenLessonRels = new Set();
      for (const l of [].concat(plan.promotedLessons || [])) {
        const title = String(l?.title || "").trim();
        const body = String(l?.body || "").trim();
        const whenToRead = String(l?.whenToRead ?? l?.when_to_read ?? "").replace(/\s+/g, " ").trim();
        let slug = slugify(title);
        if (!title || !body || !slug) continue;
        if (/^(台账-|任务-)/.test(slug)) {
          slug = slugify(`经验-${slug}`);
        }
        if (!slug) continue;
        const lessonRel = `${this.scopeDir(cleanScope)}/${slug}.md`;
        if (seenLessonRels.has(lessonRel)) continue;
        seenLessonRels.add(lessonRel);
        const exists = Boolean(await this.tryRead(lessonRel));
        lessonsToCreate.push({ title, body, whenToRead, rel: lessonRel, exists });
      }

      const inlineHistoryRows = findSection(card.body, "历史（已取代）")
        ? parseTable(getSection(card.body, "历史（已取代）")).rows
        : [];
      let nextBody = removeSection(card.body, "历史（已取代）");
      nextBody = setSection(nextBody, "事实", renderFactsTable(nextFacts));
      nextBody = setSection(nextBody, "决策", nextDecisions.join("\n"));

      const preview = {
        scope: cleanScope,
        rel,
        applied: false,
        summary: String(plan.summary || "").trim(),
        factsBefore: origFacts.length,
        factsAfter: nextFacts.length,
        decisionsBefore: origDecisions.length,
        decisionsAfter: nextDecisions.length,
        charsBefore: card.body.length,
        charsAfter: nextBody.length,
        inlineHistoryRemoved: inlineHistoryRows.length,
        droppedFacts: removedFacts.map((f) => ({ key: f["键"], reason: dropReasonMap.get(f["键"]) || "合并或淘汰" })),
        mergedFacts: modifiedFacts.map((f) => f["键"]),
        droppedDecisions: removedDecisions.map((line) => ({ text: line, reason: findDecReason(line) })),
        promotedLessons: lessonsToCreate.map((l) => ({ title: l.title, file: l.rel, skippedExisting: l.exists })),
      };

      if (!apply) return preview;

      const histRel = historyRelForScope(cleanScope);
      const histRecords = [
        ...inlineHistoryRows.map((r) => ({
          ts: nowIso,
          scope: cleanScope,
          kind: "fact_superseded",
          key: r["键"] || "",
          oldValue: r["旧值"] || "",
          oldSource: r["旧来源"] || "",
          supersededAt: r["取代于"] || "",
          newValue: r["新值"] || "",
        })),
        ...removedFacts.map((f) => ({
          ts: nowIso,
          scope: cleanScope,
          kind: "fact_forgotten",
          key: f["键"] || "",
          oldValue: f["值"] || "",
          oldSource: f["来源"] || "",
          confirm: f["确认"] || "",
          reason: dropReasonMap.get(f["键"]) || "语义压缩淘汰",
        })),
        ...modifiedFacts.map((f) => ({
          ts: nowIso,
          scope: cleanScope,
          kind: "fact_compacted",
          key: f["键"] || "",
          oldValue: f["值"] || "",
          oldSource: f["来源"] || "",
          supersededAt: date,
          newValue: dedupFacts.get(f["键"])?.["值"] || "",
        })),
        ...removedDecisions.map((line) => ({
          ts: nowIso,
          scope: cleanScope,
          kind: "decision_forgotten",
          text: line,
          reason: findDecReason(line),
        })),
      ];
      const snapExistingPaths = [rel];
      const extraNewPaths = lessonsToCreate.filter((l) => !l.exists).map((l) => l.rel);
      if (histRecords.length) {
        if (existsSync(this.abs(histRel))) snapExistingPaths.push(histRel);
        else extraNewPaths.push(histRel);
      }
      const snap = await this.#createSnapshotUnlocked(snapExistingPaths, { label: `semantic-compact:${cleanScope}`, extraNewPaths });

      try {
        if (histRecords.length) await this.#appendJsonlSafe(histRel, histRecords);

        for (const l of lessonsToCreate) {
          if (l.exists) continue;
          const lessonMeta = {
            kind: "lesson",
            scope: cleanScope,
            tags: [],
            ...(l.whenToRead ? { when_to_read: l.whenToRead } : {}),
            created: date,
            verified_at: date,
          };
          await this.#writeUnlocked(l.rel, lessonMeta, `# ${l.title}\n\n${l.body}\n`);
        }

        await this.#writeUnlocked(rel, { ...card.meta, updated: date }, nextBody);
        await this.#appendJsonlSafe(COMPACT_LOG_FILE, [{
          ts: nowIso,
          kind: "semantic_compact",
          scope: cleanScope,
          snapshotId: snap.id,
          factsBefore: origFacts.length,
          factsAfter: nextFacts.length,
          decisionsBefore: origDecisions.length,
          decisionsAfter: nextDecisions.length,
          charsBefore: card.body.length,
          charsAfter: nextBody.length,
          lessonsCreated: lessonsToCreate.filter((l) => !l.exists).length,
        }]);
      } catch (err) {
        if (err && typeof err === "object") err.snapshotId = snap.id;
        throw err;
      }

      return { ...preview, applied: true, snapshotId: snap.id };
    });
  }
}

function compact(text, max) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s || "（空）";
}

function compactMultiline(text, max) {
  const s = String(text || "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function extractRowDate(row = {}) {
  for (const col of ["日期", "更新", "更新日期", "归档", "快照", "发布", "date", "updated"]) {
    const m = String(row[col] || "").match(/\d{4}-\d{2}-\d{2}/);
    if (m) return m[0];
  }
  return "";
}

function decayTransitionWeight(weight, updatedAtIso, now = new Date()) {
  const w = Number(weight) || 0;
  if (w <= 0) return 0;
  const t = updatedAtIso ? Date.parse(updatedAtIso) : NaN;
  if (!Number.isFinite(t)) return w;
  const ageDays = Math.max(0, (new Date(now).getTime() - t) / 86400000);
  return w * Math.pow(0.5, ageDays / TRANSITION_HALF_LIFE_DAYS);
}

// ---------- Antigravity scratch inventory (machine-only, read-only source) ----------

const SCRATCH_CLASSES = [
  ["secret", /(session|cookie|token|auth|login|credential|storage_state|2fa|passwd|password)/i],
  ["snapshot", /\.(png|jpe?g|webp|gif|mp4)$|_snap\.txt$/i],
  ["result", /(result|_list|platforms|audit|stats|report)[^/]*\.json$/i],
  ["state", /(state|progress|checkpoint)[^/]*\.json$/i],
  ["tool", /\.(py|mjs|cjs|js|ts|sh)$/i],
  ["doc", /\.md$/i],
];

export function classifyScratchFile(name) {
  for (const [cls, re] of SCRATCH_CLASSES) if (re.test(name)) return cls;
  return "other";
}

export async function scanAntigravityScratch(brainDir, { maxFilesPerSession = 300 } = {}) {
  const sessions = [];
  let ids = [];
  try {
    ids = await readdir(brainDir);
  } catch {
    return sessions;
  }
  for (const id of ids) {
    const scratch = join(brainDir, id, "scratch");
    if (!existsSync(scratch)) continue;
    const files = [];
    const walk = async (dir, depth) => {
      let entries = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (files.length >= maxFilesPerSession) return;
        const p = join(dir, e.name);
        if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
        else if (e.isFile()) {
          const st = await stat(p).catch(() => null);
          const name = relative(scratch, p).split(sep).join("/");
          files.push({ name, size: st?.size || 0, mtime: st?.mtime?.toISOString() || "", class: classifyScratchFile(name) });
        }
      }
    };
    await walk(scratch, 0);
    if (!files.length) continue;
    const classes = {};
    for (const f of files) classes[f.class] = (classes[f.class] || 0) + 1;
    const mtime = files.reduce((m, f) => (f.mtime > m ? f.mtime : m), "");
    sessions.push({ rawId: id, dir: scratch, mtime, total: files.length, classes, files });
  }
  return sessions.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

// Wraps a pointer for a new session's first prompt: the agent pulls details itself only when the task needs history.
export function formatMemoryBriefForPrompt(pointer) {
  if (!pointer) return "";
  return `${pointer}本会话没有之前的上下文：如果任务涉及过往进展、发布记录、数据或已做的决定，先用 remodeck-memory 技能检索（remodeck memory brief / search / get），不要凭印象作答；无关则忽略本提示。`;
}
