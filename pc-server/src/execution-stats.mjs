import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { splitAntigravityModelEffort } from "./providers/antigravity-acp-client.mjs";
import { estimateTextTokens } from "./telemetry-service.mjs";

const LIMIT = 5000;
const DAY_MS = 86400000;
const ARCHIVE_MAX_DAYS = 365;
const ARCHIVE_MAX_SAMPLES = 64;
const VALID_WINDOW_DAYS = [1, 7, 14, 30, 90, 0];
const VALID_TREND_DAYS = [7, 14, 30, 90, 0];
const TOKEN_KEYS = ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens"];
const finite = (value) => value !== null && value !== undefined && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] : null;
const average = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

const MAX_PLAUSIBLE_TOKENS_PER_SEC = 2000;

function toLocalDateKey(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "";
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function listRecentDateKeys(nowMs, trendDays, earliestDayKey = "") {
  const anchor = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  anchor.setHours(12, 0, 0, 0);
  let count = trendDays;
  if (count === 0) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(earliestDayKey || "").trim());
    if (match) {
      const start = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
      const diffDays = Math.round((anchor.getTime() - start.getTime()) / DAY_MS) + 1;
      count = Math.max(1, Math.min(ARCHIVE_MAX_DAYS, diffDays));
    } else {
      count = 1;
    }
  }
  const safeCount = Math.max(1, Math.min(ARCHIVE_MAX_DAYS, Math.trunc(Number(count) || 7)));
  const dates = [];
  for (let i = safeCount - 1; i >= 0; i -= 1) {
    const d = new Date(anchor.getTime() - i * DAY_MS);
    d.setHours(12, 0, 0, 0);
    dates.push(toLocalDateKey(d.getTime()));
  }
  return dates;
}

function downsampleNumericSamples(values, maxLen = ARCHIVE_MAX_SAMPLES) {
  const clean = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= 0);
  if (clean.length <= maxLen) return clean;
  const sorted = [...clean].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < maxLen; i += 1) {
    const idx = Math.min(sorted.length - 1, Math.round((i * (sorted.length - 1)) / Math.max(1, maxLen - 1)));
    out.push(sorted[idx]);
  }
  return out;
}

export function computeRunTokensPerSec(row = {}, { useEstimated = false } = {}) {
  const durationMs = finite(row?.durationMs);
  if (durationMs === null || durationMs <= 0) return null;
  const firstMs = finite(row?.firstResponseMs);
  const genMs = (firstMs !== null && durationMs > firstMs + 100)
    ? (durationMs - firstMs)
    : durationMs;
  if (genMs < 200) return null;
  const rawTokens = useEstimated
    ? finite(row?.estimatedOutputTokens)
    : finite(row?.outputTokens);
  if (rawTokens === null || rawTokens <= 0) return null;
  const rate = rawTokens / (genMs / 1000);
  return rate > 0 && rate <= MAX_PLAUSIBLE_TOKENS_PER_SEC ? rate : null;
}

function cleanEffort(value) {
  if (!value) return "";
  if (typeof value === "object") {
    return cleanEffort(value.reasoningEffort ?? value.id ?? value.value ?? "");
  }
  const str = String(value).trim();
  return str === "[object Object]" ? "" : str;
}

function normalizeModelAndEffort(provider, model = "", effort = "") {
  const cleanModel = String(model || "").trim();
  const cleanedEffort = cleanEffort(effort);
  if (provider !== "antigravity" || !cleanModel) {
    return { model: cleanModel, effort: cleanedEffort };
  }
  const { baseModel, effort: resolvedEffort } = splitAntigravityModelEffort(cleanModel, cleanedEffort);
  return {
    model: baseModel || cleanModel,
    effort: cleanedEffort || resolvedEffort,
  };
}

function tokens(raw = {}, { claude = false } = {}) {
  const input = finite(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const read = finite(raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens);
  const write = finite(raw.cache_creation_input_tokens);
  return {
    inputTokens: input === null ? null : input + (claude ? (read || 0) + (write || 0) : 0),
    outputTokens: finite(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens),
    cachedInputTokens: read,
    reasoningTokens: finite(raw.reasoningOutputTokens ?? raw.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens),
  };
}

function normalizeLoadedRow(row) {
  const hadToolIds = Array.isArray(row?.toolIds);
  const numericToolCalls = Number(row?.toolCalls);
  const toolCalls = Number.isFinite(numericToolCalls)
    ? Math.max(0, Math.trunc(numericToolCalls))
    : (hadToolIds ? row.toolIds.length : 0);
  const { toolIds: _drop, ...clean } = row || {};
  clean.toolCalls = toolCalls;
  return { row: clean, migrated: hadToolIds };
}

function rowToolCalls(row) {
  const n = Number(row?.toolCalls);
  if (Number.isFinite(n)) return Math.max(0, Math.trunc(n));
  return Array.isArray(row?.toolIds) ? row.toolIds.length : 0;
}

export class ExecutionStats {
  #filePath;
  #now;
  #persistDebounceMs;
  #limit;
  #rows = new Map();
  #dailyArchive = new Map();
  #active = new Map();
  #activeToolIds = new Map();
  #contexts = new Map();
  #codexTotals = new Map();
  #writes = Promise.resolve();
  #persistTimer = null;
  #dirty = false;
  #startedAt;

  constructor({ filePath = "", now = () => Date.now(), persistDebounceMs = 2000, limit = LIMIT } = {}) {
    this.#filePath = filePath;
    this.#now = now;
    const numericDebounce = Number(persistDebounceMs);
    this.#persistDebounceMs = Number.isFinite(numericDebounce) ? Math.max(0, numericDebounce) : 2000;
    const numericLimit = Number(limit);
    this.#limit = Number.isFinite(numericLimit) && numericLimit > 0 ? Math.trunc(numericLimit) : LIMIT;
    this.#startedAt = now();
  }

  #ensureArchiveBucket(key, day, provider, model, effort) {
    let bucket = this.#dailyArchive.get(key);
    if (!bucket) {
      bucket = {
        day,
        provider,
        model,
        effort,
        count: 0,
        completed: 0,
        reportedSpeeds: [],
        estimatedSpeeds: [],
        firstResponses: [],
        durations: [],
      };
      this.#dailyArchive.set(key, bucket);
    }
    return bucket;
  }

  #pruneArchive() {
    const cutoffDay = toLocalDateKey(this.#now() - (ARCHIVE_MAX_DAYS - 1) * DAY_MS);
    if (!cutoffDay) return;
    for (const [key, entry] of this.#dailyArchive.entries()) {
      if (!entry?.day || entry.day < cutoffDay) {
        this.#dailyArchive.delete(key);
      }
    }
  }

  #archiveRow(row) {
    if (!row) return;
    const day = toLocalDateKey(row.startedAt);
    if (!day) return;
    const provider = String(row.provider || "").trim();
    const normalized = normalizeModelAndEffort(provider, row.model, row.effort);
    const key = JSON.stringify([day, provider, normalized.model, normalized.effort]);
    const bucket = this.#ensureArchiveBucket(key, day, provider, normalized.model, normalized.effort);
    bucket.count += 1;
    if (row.status === "completed") {
      bucket.completed += 1;
      if (row.tokenSource === "reported") {
        const rep = computeRunTokensPerSec(row, { useEstimated: false });
        if (rep !== null) bucket.reportedSpeeds.push(rep);
      }
      const est = computeRunTokensPerSec(row, { useEstimated: true });
      if (est !== null) bucket.estimatedSpeeds.push(est);
      const first = finite(row.firstResponseMs);
      if (first !== null) bucket.firstResponses.push(first);
      const dur = finite(row.durationMs);
      if (dur !== null) bucket.durations.push(dur);
      if (bucket.reportedSpeeds.length > ARCHIVE_MAX_SAMPLES * 2) bucket.reportedSpeeds = downsampleNumericSamples(bucket.reportedSpeeds);
      if (bucket.estimatedSpeeds.length > ARCHIVE_MAX_SAMPLES * 2) bucket.estimatedSpeeds = downsampleNumericSamples(bucket.estimatedSpeeds);
      if (bucket.firstResponses.length > ARCHIVE_MAX_SAMPLES * 2) bucket.firstResponses = downsampleNumericSamples(bucket.firstResponses);
      if (bucket.durations.length > ARCHIVE_MAX_SAMPLES * 2) bucket.durations = downsampleNumericSamples(bucket.durations);
    }
    this.#pruneArchive();
  }

  async load() {
    if (!this.#filePath) return;
    try {
      const saved = JSON.parse(await readFile(this.#filePath, "utf8"));
      this.#startedAt = saved.startedAt || this.#startedAt;
      let migratedLegacy = false;
      if (Array.isArray(saved.dailyArchive)) {
        for (const rawEntry of saved.dailyArchive) {
          if (!rawEntry || typeof rawEntry !== "object") continue;
          const day = String(rawEntry.day || "").trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          const provider = String(rawEntry.provider || "").trim();
          const normalized = normalizeModelAndEffort(provider, rawEntry.model, rawEntry.effort);
          const entryKey = JSON.stringify([day, provider, normalized.model, normalized.effort]);
          const target = this.#ensureArchiveBucket(entryKey, day, provider, normalized.model, normalized.effort);
          target.count += Math.max(0, Math.trunc(Number(rawEntry.count) || 0));
          target.completed += Math.max(0, Math.trunc(Number(rawEntry.completed) || 0));
          if (Array.isArray(rawEntry.reportedSpeeds)) {
            target.reportedSpeeds.push(...rawEntry.reportedSpeeds.map(finite).filter((n) => n !== null && n > 0 && n <= MAX_PLAUSIBLE_TOKENS_PER_SEC));
          }
          if (Array.isArray(rawEntry.estimatedSpeeds)) {
            target.estimatedSpeeds.push(...rawEntry.estimatedSpeeds.map(finite).filter((n) => n !== null && n > 0 && n <= MAX_PLAUSIBLE_TOKENS_PER_SEC));
          }
          if (Array.isArray(rawEntry.firstResponses)) {
            target.firstResponses.push(...rawEntry.firstResponses.map(finite).filter((n) => n !== null));
          }
          if (Array.isArray(rawEntry.durations)) {
            target.durations.push(...rawEntry.durations.map(finite).filter((n) => n !== null));
          }
          target.reportedSpeeds = downsampleNumericSamples(target.reportedSpeeds);
          target.estimatedSpeeds = downsampleNumericSamples(target.estimatedSpeeds);
          target.firstResponses = downsampleNumericSamples(target.firstResponses);
          target.durations = downsampleNumericSamples(target.durations);
        }
        this.#pruneArchive();
      }
      const allSavedRuns = Array.isArray(saved.runs) ? saved.runs : [];
      const overflowCount = Math.max(0, allSavedRuns.length - this.#limit);
      for (let i = 0; i < allSavedRuns.length; i += 1) {
        const rawRow = { ...allSavedRuns[i] };
        if (rawRow.status === "running") rawRow.status = "incomplete";
        const normalized = normalizeModelAndEffort(rawRow.provider, rawRow.model, rawRow.effort);
        rawRow.model = normalized.model;
        rawRow.effort = normalized.effort;
        const { row, migrated } = normalizeLoadedRow(rawRow);
        if (migrated) migratedLegacy = true;
        if (i < overflowCount) {
          this.#archiveRow(row);
          migratedLegacy = true;
        } else {
          this.#rows.set(row.id, row);
        }
      }
      if (migratedLegacy) {
        this.#persist();
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  #writeNow() {
    if (!this.#filePath || !this.#dirty) return;
    this.#dirty = false;
    const archiveList = this.#dailyArchive.size
      ? [...this.#dailyArchive.values()].map((entry) => ({
          ...entry,
          reportedSpeeds: downsampleNumericSamples(entry.reportedSpeeds),
          estimatedSpeeds: downsampleNumericSamples(entry.estimatedSpeeds),
          firstResponses: downsampleNumericSamples(entry.firstResponses),
          durations: downsampleNumericSamples(entry.durations),
        }))
      : null;
    const body = JSON.stringify({
      version: 1,
      startedAt: this.#startedAt,
      runs: [...this.#rows.values()],
      ...(archiveList ? { dailyArchive: archiveList } : {}),
    });
    this.#writes = this.#writes.then(async () => {
      await mkdir(dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.tmp`;
      await writeFile(tmp, body, { mode: 0o600 });
      await rename(tmp, this.#filePath);
    });
    // Do not leave an unhandled rejection while callers wait for flush().
    this.#writes.catch(() => {});
  }

  #persist() {
    if (!this.#filePath) return;
    this.#dirty = true;
    if (this.#persistDebounceMs <= 0) {
      this.#writeNow();
      return;
    }
    if (this.#persistTimer) return;
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null;
      this.#writeNow();
    }, this.#persistDebounceMs);
    this.#persistTimer.unref?.();
  }

  #row(threadId, turnId) {
    return this.#rows.get(`${threadId}/${turnId}`) || (!turnId ? this.#rows.get(this.#active.get(threadId)) : null);
  }

  context(threadId, turnId, { model = "", effort = "", internal = false, goalMode = false } = {}) {
    const provider = String(threadId || "").split(":")[0];
    const normalized = normalizeModelAndEffort(provider, model, effort);
    const row = this.#row(threadId, turnId);
    if (!row) {
      if (turnId) this.#contexts.set(`${threadId}/${turnId}`, { model: normalized.model, effort: normalized.effort, internal, goalMode });
      return;
    }
    if (internal) {
      this.#rows.delete(row.id);
      this.#activeToolIds.delete(row.id);
      if (this.#active.get(threadId) === row.id) this.#active.delete(threadId);
    } else {
      const rowNorm = normalizeModelAndEffort(
        row.provider || provider,
        model || row.model,
        cleanEffort(effort) || row.effort,
      );
      if (model) row.model = rowNorm.model;
      if (cleanEffort(effort) || (!row.effort && rowNorm.effort)) row.effort = rowNorm.effort;
      row.goalMode = Boolean(goalMode);
    }
    this.#persist();
  }

  handle(event, preferences = {}) {
    const threadId = event.threadId;
    if (!threadId) return;
    const p = event.params || {};
    const method = event.method || "";
    const turnId = event.turnId || event.turn?.id || p.turnId || p.turn?.id || "";
    const now = this.#now();
    const starts = event.type === "turn_started" || method === "turn/started";
    const ends = event.type === "turn_completed" || method === "turn/completed";
    if (starts && turnId) {
      const id = `${threadId}/${turnId}`;
      const context = this.#contexts.get(id);
      this.#contexts.delete(id);
      if (context?.internal) return;
      if (!this.#rows.has(id)) {
        const normalized = normalizeModelAndEffort(
          event.provider,
          context?.model || event.model || event.turn?.model || preferences.model || "",
          cleanEffort(context?.effort) || cleanEffort(event.effort) || cleanEffort(event.turn?.effort) || cleanEffort(preferences.reasoningEffort) || "",
        );
        this.#rows.set(id, {
          id, threadId, turnId, provider: event.provider, profileId: event.profileId || "",
          model: normalized.model,
          effort: normalized.effort,
          startedAt: now, endedAt: null, durationMs: null, firstResponseMs: null, status: "running",
          inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null,
          tokenSource: "unavailable", estimatedOutputTokens: 0, toolCalls: 0, goalMode: Boolean(context?.goalMode),
        });
        this.#activeToolIds.set(id, new Set());
      }
      this.#active.set(threadId, id);
      while (this.#rows.size > this.#limit) {
        const oldest = [...this.#rows.values()].find((row) => row.status !== "running");
        if (!oldest) break;
        this.#archiveRow(oldest);
        this.#rows.delete(oldest.id);
        this.#activeToolIds.delete(oldest.id);
      }
      this.#persist();
    }
    const row = this.#row(threadId, turnId);
    const stream = event.type === "stream_delta" && ["text", "reasoning", "toolInput"].includes(event.kind)
      ? event.delta
      : (["item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta"].includes(method) ? p.delta : "");
    if (row?.status === "running" && stream) {
      if (row.firstResponseMs === null) row.firstResponseMs = Math.max(0, now - row.startedAt);
      row.estimatedOutputTokens += estimateTextTokens(stream);
    }
    const toolId = event.type === "tool_use" ? event.toolUse?.id
      : event.type === "acp_tool_update" ? event.update?.toolCallId
      : method === "item/started" && ["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(p.item?.type) ? p.item.id : "";
    if (row && toolId) {
      let seen = this.#activeToolIds.get(row.id);
      if (!seen) {
        seen = new Set();
        this.#activeToolIds.set(row.id, seen);
      }
      if (!seen.has(toolId)) {
        seen.add(toolId);
        row.toolCalls = Math.max(rowToolCalls(row), seen.size);
      }
    }

    if (method === "thread/tokenUsage/updated") {
      const total = p.tokenUsage?.total ? tokens(p.tokenUsage.total) : null;
      const previous = this.#codexTotals.get(threadId);
      if (row && total) {
        const delta = previous ? Object.fromEntries(TOKEN_KEYS.map((key) => [key,
          total[key] !== null && previous[key] !== null && total[key] >= previous[key] ? total[key] - previous[key] : null,
        ])) : tokens(p.tokenUsage?.last);
        for (const key of TOKEN_KEYS) if (delta[key] !== null) row[key] = (row[key] || 0) + delta[key];
        if (row.tokenSource === "unavailable") row.tokenSource = previous ? "reported" : "partial";
      }
      if (total) this.#codexTotals.set(threadId, total);
    } else if (row && event.usage) {
      const usage = tokens(event.usage, { claude: event.provider === "claude" });
      // Provider result usage is a per-turn total, not a streaming increment.
      Object.assign(row, usage, { tokenSource: TOKEN_KEYS.some((key) => usage[key] !== null) ? "reported" : row.tokenSource });
    }
    if (row && row.status !== "running" && (event.usage || method === "thread/tokenUsage/updated")) this.#persist();
    if (ends && row?.status === "running") {
      row.endedAt = now;
      row.durationMs = Math.max(0, now - row.startedAt);
      row.status = event.status || p.turn?.status || "completed";
      if (!row.outputTokens && row.estimatedOutputTokens > 0 && row.tokenSource === "unavailable") row.tokenSource = "estimated";
      this.#active.delete(threadId);
      this.#activeToolIds.delete(row.id);
      this.#persist();
    }
  }

  #buildDailyTrend({ provider = "all", trendDays = 7 } = {}) {
    const providerMatches = (item) => !provider || provider === "all" || item?.provider === provider;
    const matchingRows = [...this.#rows.values()].filter(providerMatches);
    const matchingArchive = [...this.#dailyArchive.values()].filter(providerMatches);

    let earliestDayKey = "";
    if (trendDays === 0) {
      for (const entry of matchingArchive) {
        if (entry?.day && (!earliestDayKey || entry.day < earliestDayKey)) earliestDayKey = entry.day;
      }
      for (const row of matchingRows) {
        const day = toLocalDateKey(row.startedAt);
        if (day && (!earliestDayKey || day < earliestDayKey)) earliestDayKey = day;
      }
    }

    const dates = listRecentDateKeys(this.#now(), trendDays, earliestDayKey);
    const dayIdxMap = new Map(dates.map((day, idx) => [day, idx]));
    const seriesMap = new Map();

    const getSeries = (prov, model, effort) => {
      const cleanProv = String(prov || "").trim();
      const normalized = normalizeModelAndEffort(cleanProv, model, effort);
      const mapKey = JSON.stringify([cleanProv, normalized.model, normalized.effort]);
      let item = seriesMap.get(mapKey);
      if (!item) {
        item = {
          provider: cleanProv,
          model: normalized.model,
          effort: normalized.effort,
          buckets: dates.map((day) => ({
            day,
            count: 0,
            completed: 0,
            reportedSpeeds: [],
            estimatedSpeeds: [],
            firstResponses: [],
            durations: [],
          })),
        };
        seriesMap.set(mapKey, item);
      }
      return item;
    };

    for (const entry of matchingArchive) {
      const idx = dayIdxMap.get(entry?.day);
      if (idx === undefined) continue;
      const bucket = getSeries(entry.provider, entry.model, entry.effort).buckets[idx];
      bucket.count += Number(entry.count) || 0;
      bucket.completed += Number(entry.completed) || 0;
      if (Array.isArray(entry.reportedSpeeds) && entry.reportedSpeeds.length) {
        bucket.reportedSpeeds.push(...entry.reportedSpeeds);
      }
      if (Array.isArray(entry.estimatedSpeeds) && entry.estimatedSpeeds.length) {
        bucket.estimatedSpeeds.push(...entry.estimatedSpeeds);
      }
      if (Array.isArray(entry.firstResponses) && entry.firstResponses.length) {
        bucket.firstResponses.push(...entry.firstResponses);
      }
      if (Array.isArray(entry.durations) && entry.durations.length) {
        bucket.durations.push(...entry.durations);
      }
    }

    for (const row of matchingRows) {
      const day = toLocalDateKey(row.startedAt);
      const idx = dayIdxMap.get(day);
      if (idx === undefined) continue;
      const bucket = getSeries(row.provider, row.model, row.effort).buckets[idx];
      bucket.count += 1;
      if (row.status === "completed") {
        bucket.completed += 1;
        if (row.tokenSource === "reported") {
          const rep = computeRunTokensPerSec(row, { useEstimated: false });
          if (rep !== null) bucket.reportedSpeeds.push(rep);
        }
        const est = computeRunTokensPerSec(row, { useEstimated: true });
        if (est !== null) bucket.estimatedSpeeds.push(est);
        const first = finite(row.firstResponseMs);
        if (first !== null) bucket.firstResponses.push(first);
        const dur = finite(row.durationMs);
        if (dur !== null) bucket.durations.push(dur);
      }
    }

    const series = [];
    for (const item of seriesMap.values()) {
      let totalCount = 0;
      let totalCompleted = 0;
      let activeDays = 0;
      let hasAnyMetric = false;
      let repPoints = 0;
      let estPoints = 0;
      const points = item.buckets.map((bucket) => {
        totalCount += bucket.count;
        totalCompleted += bucket.completed;
        if (bucket.completed <= 0) return null;
        const hasRep = bucket.reportedSpeeds.length > 0;
        const medianTokensPerSec = hasRep
          ? percentile(bucket.reportedSpeeds, 0.5)
          : (bucket.estimatedSpeeds.length > 0 ? percentile(bucket.estimatedSpeeds, 0.5) : null);
        const tokensPerSecSource = hasRep
          ? "reported"
          : (bucket.estimatedSpeeds.length > 0 ? "estimated" : "unavailable");
        const speedSampleCount = hasRep ? bucket.reportedSpeeds.length : bucket.estimatedSpeeds.length;
        const firstResponseMs = percentile(bucket.firstResponses, 0.5);
        const medianMs = percentile(bucket.durations, 0.5);
        if (medianTokensPerSec !== null || firstResponseMs !== null || medianMs !== null) {
          hasAnyMetric = true;
        }
        if (tokensPerSecSource === "reported") repPoints += 1;
        else if (tokensPerSecSource === "estimated") estPoints += 1;
        activeDays += 1;
        return {
          day: bucket.day,
          count: bucket.count,
          completed: bucket.completed,
          medianTokensPerSec,
          tokensPerSecSource,
          speedSampleCount,
          firstResponseMs,
          medianMs,
        };
      });
      if (!hasAnyMetric) continue;
      const tokensPerSecSource = repPoints > 0
        ? (estPoints > 0 ? "mixed" : "reported")
        : (estPoints > 0 ? "estimated" : "unavailable");
      series.push({
        key: `${item.provider}::${item.model}::${item.effort}`,
        provider: item.provider,
        model: item.model,
        effort: item.effort,
        totalCount,
        totalCompleted,
        activeDays,
        tokensPerSecSource,
        points,
      });
    }

    series.sort((a, b) =>
      (Number(Boolean(b.model)) - Number(Boolean(a.model)))
      || (b.totalCompleted - a.totalCompleted)
      || (b.activeDays - a.activeDays)
      || (b.totalCount - a.totalCount)
    );

    return {
      days: trendDays,
      dates,
      series: series.slice(0, 16),
    };
  }

  snapshot({ days = 7, provider = "all", trendDays } = {}) {
    const parsedDays = Number(days);
    const windowDays = VALID_WINDOW_DAYS.includes(parsedDays) ? parsedDays : 7;
    const hasExplicitTrendDays = trendDays !== undefined && trendDays !== null && trendDays !== "" && Number.isFinite(Number(trendDays));
    const parsedTrend = hasExplicitTrendDays ? Number(trendDays) : (windowDays === 1 ? 7 : windowDays);
    const resolvedTrendDays = VALID_TREND_DAYS.includes(parsedTrend) ? parsedTrend : 7;
    const cutoff = windowDays ? this.#now() - windowDays * DAY_MS : 0;
    const runs = [...this.#rows.values()].filter((r) => r.startedAt >= cutoff && (!provider || provider === "all" || r.provider === provider));
    const grouped = new Map();
    for (const row of runs) {
      const key = JSON.stringify([row.provider, row.model, row.effort]);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
    }
    const groups = [...grouped.values()].map((list) => {
      const finished = list.filter((r) => r.status === "completed");
      const exact = finished.filter((r) => r.tokenSource === "reported");
      const reportedSpeeds = exact.map((r) => computeRunTokensPerSec(r, { useEstimated: false })).filter((n) => n !== null);
      const estimatedSpeeds = finished.map((r) => computeRunTokensPerSec(r, { useEstimated: true })).filter((n) => n !== null);
      const hasReportedSpeed = reportedSpeeds.length > 0;
      const medianTokensPerSec = hasReportedSpeed
        ? percentile(reportedSpeeds, 0.5)
        : (estimatedSpeeds.length > 0 ? percentile(estimatedSpeeds, 0.5) : null);
      const tokensPerSecSource = hasReportedSpeed
        ? "reported"
        : (estimatedSpeeds.length > 0 ? "estimated" : "unavailable");
      const speedSampleCount = hasReportedSpeed ? reportedSpeeds.length : estimatedSpeeds.length;
      return {
        provider: list[0].provider, model: list[0].model, effort: list[0].effort,
        count: list.length, completed: finished.length, failed: list.filter((r) => r.status === "failed").length,
        interrupted: list.filter((r) => r.status === "interrupted").length,
        running: list.filter((r) => r.status === "running").length,
        incomplete: list.filter((r) => r.status === "incomplete").length,
        medianMs: percentile(finished.map((r) => r.durationMs).filter((n) => n !== null), 0.5),
        p90Ms: percentile(finished.map((r) => r.durationMs).filter((n) => n !== null), 0.9),
        firstResponseMs: percentile(finished.map((r) => r.firstResponseMs).filter((n) => n !== null), 0.5),
        reportedCount: exact.length,
        meanInputTokens: average(exact.map((r) => r.inputTokens).filter((n) => n !== null)),
        meanOutputTokens: average(exact.map((r) => r.outputTokens).filter((n) => n !== null)),
        meanCachedTokens: average(exact.map((r) => r.cachedInputTokens).filter((n) => n !== null)),
        meanReasoningTokens: average(exact.map((r) => r.reasoningTokens).filter((n) => n !== null)),
        meanToolCalls: average(finished.map(rowToolCalls)),
        medianTokensPerSec,
        tokensPerSecSource,
        speedSampleCount,
      };
    }).sort((a, b) => (b.completed - a.completed) || (b.count - a.count) || ((a.medianMs ?? Infinity) - (b.medianMs ?? Infinity)));
    const dailyTrend = this.#buildDailyTrend({ provider, trendDays: resolvedTrendDays });
    return {
      startedAt: this.#startedAt,
      updatedAt: this.#now(),
      days: windowDays,
      retainedLimit: this.#limit,
      count: runs.length,
      groups,
      runs: runs.slice(-30).reverse().map(({ toolIds: _drop, ...row }) => ({ ...row, toolCalls: rowToolCalls(row) })),
      dailyTrend,
    };
  }

  async flush() {
    if (this.#persistTimer) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    }
    this.#writeNow();
    await this.#writes;
  }
}
