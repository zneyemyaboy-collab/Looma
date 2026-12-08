import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { parseCompositeThreadId } from "./composite-id.mjs";
import { executeSearchQuery } from "./search-index-query.mjs";
import { normalizeProjectCwd } from "./thread-meta-store.mjs";

const WORKER_FILE = fileURLToPath(new URL("./search-index-worker.mjs", import.meta.url));
const MAX_SEARCH_TERMS = 6;
const SINGLE_DIRTY_DEBOUNCE_MS = 1500;

export function searchIndexDbPath(dataDir) {
  return resolve(String(dataDir || ""), "search-index.sqlite");
}

function escapeLikePattern(term) {
  return `%${String(term || "").replace(/[\\%_]/g, "\\$&")}%`;
}

export function splitSearchTerms(query) {
  const seen = new Set();
  const terms = [];
  for (const part of String(query || "").trim().split(/\s+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    terms.push(clean);
    if (terms.length >= MAX_SEARCH_TERMS) break;
  }
  return terms;
}

function buildAliasMatchedCwdsByTerm(terms, projectsMeta = {}) {
  const entries = Object.entries(projectsMeta || {});
  return terms.map((term) => {
    const lower = term.toLowerCase();
    const cwds = [];
    for (const [cwd, meta] of entries) {
      const alias = String(meta?.alias || "").trim().toLowerCase();
      if (alias && alias.includes(lower)) {
        cwds.push(cwd);
      }
    }
    return cwds;
  });
}

function buildMetaTermCondition(term, aliasCwds = []) {
  const pat = escapeLikePattern(term);
  const parts = [
    "t.title LIKE ? ESCAPE '\\'",
    "t.preview LIKE ? ESCAPE '\\'",
    "t.cwd LIKE ? ESCAPE '\\'",
  ];
  const params = [pat, pat, pat];
  if (aliasCwds.length > 0) {
    const placeholders = aliasCwds.map(() => "?").join(", ");
    parts.push(`t.cwd IN (${placeholders})`);
    params.push(...aliasCwds);
  }
  return {
    sql: `(${parts.join(" OR ")})`,
    params,
  };
}

function evaluateMetaMatchFlags(row, terms, aliasCwdsByTerm, metaStore) {
  const applied = metaStore?.applyToThread
    ? metaStore.applyToThread({
        id: row.thread_id,
        provider: row.provider,
        profileId: row.profile_id,
        profileLabel: row.profile_label,
        rawId: row.raw_id,
        title: row.title,
        preview: row.preview,
        cwd: row.cwd,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        archived: Boolean(row.archived),
      })
    : {
        id: row.thread_id,
        provider: row.provider,
        profileId: row.profile_id,
        profileLabel: row.profile_label,
        rawId: row.raw_id,
        title: row.title,
        preview: row.preview,
        cwd: row.cwd,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        archived: Boolean(row.archived),
      };
  const hay = [
    applied.title || "",
    applied.preview || "",
    applied.cwd || "",
    applied.provider || "",
    applied.profileLabel || "",
  ].join(" ").toLowerCase();

  let allMatched = terms.length > 0;
  let anyMatched = false;
  for (let i = 0; i < terms.length; i += 1) {
    const lower = terms[i].toLowerCase();
    const aliasHit = aliasCwdsByTerm[i]?.includes(applied.cwd);
    if (hay.includes(lower) || aliasHit) {
      anyMatched = true;
    } else {
      allMatched = false;
    }
  }
  return { applied, allMatched, anyMatched };
}

/**
 * Coordinates the background SQLite search index worker and runs fast read-only queries.
 */
export class SearchIndexService {
  #dataDir;
  #getProfileDescriptors;
  #metaStore;
  #enabled;
  #autoStartDelayMs;
  #sweepIntervalMs;
  #worker = null;
  #queryWorker = null;
  #readDb = null;
  #closed = false;
  #started = false;
  #startupTimer = null;
  #sweepTimer = null;
  #singleDirtyTimers = new Map();
  #syncInFlight = null;
  #nextRequestId = 1;
  #pendingRequests = new Map();
  #queryPending = new Map();
  #status = {
    ready: false,
    indexing: false,
    indexedThreads: 0,
    totalThreads: 0,
    lastSyncAt: 0,
    lastError: "",
  };

  constructor({
    dataDir = "",
    getProfileDescriptors = async () => [],
    metaStore = null,
    enabled = true,
    autoStartDelayMs = 1500,
    sweepIntervalMs = 60_000,
  } = {}) {
    this.#dataDir = String(dataDir || "").trim();
    this.#getProfileDescriptors = getProfileDescriptors;
    this.#metaStore = metaStore;
    this.#enabled = Boolean(enabled && this.#dataDir);
    this.#autoStartDelayMs = Math.max(0, Number(autoStartDelayMs) || 0);
    this.#sweepIntervalMs = Math.max(0, Number(sweepIntervalMs) || 0);
  }

  getStatus() {
    return { ...this.#status };
  }

  start() {
    if (!this.#enabled || this.#closed || this.#started) return;
    this.#started = true;
    if (this.#autoStartDelayMs === 0) {
      void this.syncNow().catch(() => {});
    } else {
      this.#startupTimer = setTimeout(() => {
        this.#startupTimer = null;
        void this.syncNow().catch(() => {});
      }, this.#autoStartDelayMs);
      this.#startupTimer.unref?.();
    }
    if (this.#sweepIntervalMs > 0) {
      this.#sweepTimer = setInterval(() => {
        if (this.#closed || this.#syncInFlight) return;
        void this.syncNow().catch(() => {});
      }, this.#sweepIntervalMs);
      this.#sweepTimer.unref?.();
    }
  }

  #ensureWorker() {
    if (this.#closed || !this.#enabled) return null;
    if (this.#worker) return this.#worker;
    const worker = new Worker(WORKER_FILE);
    worker.unref?.();
    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "progress") {
        this.#status.indexing = Boolean(msg.indexing);
        this.#status.indexedThreads = Number(msg.indexedThreads) || 0;
        this.#status.totalThreads = Number(msg.totalThreads) || 0;
        return;
      }
      if (msg.type === "sync_done") {
        this.#status.ready = true;
        this.#status.indexing = false;
        this.#status.indexedThreads = Number(msg.indexedThreads) || 0;
        this.#status.totalThreads = Number(msg.totalThreads) || 0;
        this.#status.lastSyncAt = Math.floor(Date.now() / 1000);
        this.#status.lastError = "";
        this.#closeReadDb();
        try { this.#queryWorker?.postMessage({ type: "reset_read_db" }); } catch {}
        const pending = this.#pendingRequests.get(msg.requestId);
        if (pending) {
          this.#pendingRequests.delete(msg.requestId);
          pending.resolve(msg);
        }
        return;
      }
      if (msg.type === "sync_error") {
        this.#status.indexing = false;
        this.#status.lastError = String(msg.message || "索引同步失败");
        const pending = this.#pendingRequests.get(msg.requestId);
        if (pending) {
          this.#pendingRequests.delete(msg.requestId);
          pending.reject(new Error(this.#status.lastError));
        }
        return;
      }
      if (msg.type === "sync_single_done") {
        const pending = this.#pendingRequests.get(msg.requestId);
        if (pending) {
          this.#pendingRequests.delete(msg.requestId);
          pending.resolve(msg);
        }
      }
    });
    worker.on("error", (err) => {
      this.#status.indexing = false;
      this.#status.lastError = err?.message || String(err);
      for (const pending of this.#pendingRequests.values()) {
        pending.reject(err);
      }
      this.#pendingRequests.clear();
      this.#worker = null;
    });
    worker.on("exit", () => {
      if (this.#worker === worker) {
        this.#worker = null;
      }
      for (const pending of this.#pendingRequests.values()) {
        pending.reject(new Error("搜索索引工作线程已退出"));
      }
      this.#pendingRequests.clear();
    });
    this.#worker = worker;
    return worker;
  }

  #ensureQueryWorker() {
    if (this.#closed || !this.#enabled) return null;
    if (this.#queryWorker) return this.#queryWorker;
    const worker = new Worker(WORKER_FILE, { workerData: { role: "query" } });
    worker.unref?.();
    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "query_done") {
        const pending = this.#queryPending.get(msg.requestId);
        if (pending) {
          this.#queryPending.delete(msg.requestId);
          pending.resolve(Array.isArray(msg.hits) ? msg.hits : []);
        }
      }
    });
    worker.on("error", (err) => {
      for (const pending of this.#queryPending.values()) {
        pending.reject(err);
      }
      this.#queryPending.clear();
      if (this.#queryWorker === worker) {
        this.#queryWorker = null;
      }
    });
    worker.on("exit", () => {
      if (this.#queryWorker === worker) {
        this.#queryWorker = null;
      }
      for (const pending of this.#queryPending.values()) {
        pending.reject(new Error("搜索查询工作线程已退出"));
      }
      this.#queryPending.clear();
    });
    this.#queryWorker = worker;
    return worker;
  }

  #buildCompactMetaThreadsMap() {
    const rawMap = this.#metaStore?.listThreads?.() || {};
    const compact = {};
    for (const [tid, item] of Object.entries(rawMap)) {
      if (!tid || !item || typeof item !== "object") continue;
      if (!item.customName && item.archived === undefined && !item.cwd && !item.internal) continue;
      compact[tid] = {
        ...(item.customName ? { customName: item.customName } : {}),
        ...(item.archived !== undefined && item.archived !== null ? { archived: item.archived } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {}),
        ...(item.internal ? { internal: true } : {}),
      };
    }
    return compact;
  }

  async syncNow() {
    if (!this.#enabled || this.#closed) return this.getStatus();
    if (this.#syncInFlight) return this.#syncInFlight;
    const run = (async () => {
      const worker = this.#ensureWorker();
      if (!worker) return this.getStatus();
      const [profiles] = await Promise.all([
        this.#getProfileDescriptors(),
        this.#metaStore?.load?.().catch(() => {}),
      ]);
      if (this.#closed) return this.getStatus();
      const metaOverrides = this.#metaStore?.listThreads?.() || {};
      this.#status.indexing = true;
      const requestId = this.#nextRequestId++;
      const res = await new Promise((resolveReq, rejectReq) => {
        this.#pendingRequests.set(requestId, { resolve: resolveReq, reject: rejectReq });
        worker.postMessage({
          type: "sync_all",
          requestId,
          profiles,
          dataDir: this.#dataDir,
          metaOverrides,
        });
      });
      return {
        ...this.getStatus(),
        updatedCount: Number(res?.updatedCount) || 0,
        removedCount: Number(res?.removedCount) || 0,
      };
    })().finally(() => {
      if (this.#syncInFlight === run) {
        this.#syncInFlight = null;
      }
    });
    this.#syncInFlight = run;
    return run;
  }

  markThreadDirty(compositeId) {
    if (!this.#enabled || this.#closed) return;
    const id = String(compositeId || "").trim();
    if (!id) return;
    const prevTimer = this.#singleDirtyTimers.get(id);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this.#singleDirtyTimers.delete(id);
      void this.#syncSingleNow(id).catch(() => {});
    }, SINGLE_DIRTY_DEBOUNCE_MS);
    timer.unref?.();
    this.#singleDirtyTimers.set(id, timer);
  }

  async #syncSingleNow(compositeId) {
    if (!this.#enabled || this.#closed) return;
    let parsed;
    try {
      parsed = parseCompositeThreadId(compositeId);
    } catch {
      return;
    }
    const profiles = await this.#getProfileDescriptors().catch(() => []);
    const profile = profiles.find((p) => p.provider === parsed.provider && p.profileId === parsed.profileId);
    if (!profile) return;
    const worker = this.#ensureWorker();
    if (!worker) return;
    await this.#metaStore?.load?.().catch(() => {});
    const metaOverride = this.#metaStore?.get?.(compositeId) || null;
    const requestId = this.#nextRequestId++;
    await new Promise((resolveReq, rejectReq) => {
      this.#pendingRequests.set(requestId, { resolve: resolveReq, reject: rejectReq });
      worker.postMessage({
        type: "sync_single",
        requestId,
        profile,
        rawId: parsed.rawId,
        dataDir: this.#dataDir,
        metaOverride,
      });
    }).catch(() => {});
  }

  updateThreadMeta(compositeId, patch = {}) {
    if (!this.#enabled || this.#closed || !compositeId) return;
    if (!existsSync(searchIndexDbPath(this.#dataDir)) && !this.#worker) return;
    const worker = this.#ensureWorker();
    if (!worker) return;
    worker.postMessage({
      type: "update_meta",
      dataDir: this.#dataDir,
      threadId: String(compositeId),
      patch,
    });
  }

  #openReadDb() {
    if (!this.#enabled || this.#closed) return null;
    const dbPath = searchIndexDbPath(this.#dataDir);
    if (!existsSync(dbPath)) return null;
    if (this.#readDb) return this.#readDb;
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000;");
      this.#readDb = db;
      return db;
    } catch {
      return null;
    }
  }

  #closeReadDb() {
    if (!this.#readDb) return;
    try {
      this.#readDb.close();
    } catch {
      // Ignore close error.
    }
    this.#readDb = null;
  }

  #runSearchQuery(db, options) {
    return executeSearchQuery(db, {
      ...options,
      metaThreadsMap: this.#metaStore?.listThreads?.() || {},
      hasUnarchivedOverrides: Boolean(this.#metaStore?.hasUnarchivedOverrides?.()),
      applyThreadMeta: this.#metaStore?.applyToThread
        ? (base) => this.#metaStore.applyToThread(base)
        : null,
    });
  }

  async searchAsync({
    query = "",
    provider = "",
    profileId = "",
    archived = "0",
    cwd = "",
    limit = 60,
    projectsMeta = {},
  } = {}) {
    const terms = splitSearchTerms(query);
    if (!terms.length || !this.#enabled || this.#closed) {
      return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
    }

    if (!this.#status.ready && !this.#syncInFlight) {
      void this.syncNow().catch(() => {});
    }

    const dbPath = searchIndexDbPath(this.#dataDir);
    if (!existsSync(dbPath)) {
      return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
    }

    const worker = this.#ensureQueryWorker();
    if (!worker) {
      return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
    }

    const requestId = this.#nextRequestId++;
    try {
      const rawHits = await new Promise((resolveReq, rejectReq) => {
        this.#queryPending.set(requestId, { resolve: resolveReq, reject: rejectReq });
        worker.postMessage({
          type: "query",
          requestId,
          dataDir: this.#dataDir,
          params: {
            terms,
            provider,
            profileId,
            archived,
            cwd,
            limit,
            projectsMeta,
            metaThreadsMap: this.#buildCompactMetaThreadsMap(),
            hasUnarchivedOverrides: Boolean(this.#metaStore?.hasUnarchivedOverrides?.()),
          },
        });
      });
      const hits = this.#metaStore?.applyToThread
        ? rawHits.map((hit) => ({
            ...hit,
            thread: this.#metaStore.applyToThread(hit.thread),
          }))
        : rawHits;
      return { query: String(query || ""), terms, hits, indexStatus: this.getStatus() };
    } catch {
      return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
    }
  }

  search({
    query = "",
    provider = "",
    profileId = "",
    archived = "0",
    cwd = "",
    limit = 60,
    projectsMeta = {},
  } = {}) {
    const terms = splitSearchTerms(query);
    if (!terms.length || !this.#enabled || this.#closed) {
      return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
    }

    if (!this.#status.ready && !this.#syncInFlight) {
      void this.syncNow().catch(() => {});
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const db = this.#openReadDb();
      if (!db) {
        return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
      }
      try {
        const hits = this.#runSearchQuery(db, {
          terms,
          provider,
          profileId,
          archived,
          cwd,
          limit,
          projectsMeta,
        });
        return { query: String(query || ""), terms, hits, indexStatus: this.getStatus() };
      } catch {
        this.#closeReadDb();
      }
    }

    return { query: String(query || ""), terms, hits: [], indexStatus: this.getStatus() };
  }

  async close() {
    this.#closed = true;
    if (this.#startupTimer) {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = null;
    }
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    for (const timer of this.#singleDirtyTimers.values()) {
      clearTimeout(timer);
    }
    this.#singleDirtyTimers.clear();
    this.#closeReadDb();

    for (const pending of this.#pendingRequests.values()) {
      pending.reject(new Error("搜索索引服务已关闭"));
    }
    this.#pendingRequests.clear();
    for (const pending of this.#queryPending.values()) {
      pending.reject(new Error("搜索查询服务已关闭"));
    }
    this.#queryPending.clear();

    const worker = this.#worker;
    this.#worker = null;
    const queryWorker = this.#queryWorker;
    this.#queryWorker = null;
    await Promise.all([
      worker ? (async () => {
        try { worker.postMessage({ type: "close" }); } catch {}
        await worker.terminate().catch(() => {});
      })() : Promise.resolve(),
      queryWorker ? (async () => {
        try { queryWorker.postMessage({ type: "close" }); } catch {}
        await queryWorker.terminate().catch(() => {});
      })() : Promise.resolve(),
    ]);
  }
}
