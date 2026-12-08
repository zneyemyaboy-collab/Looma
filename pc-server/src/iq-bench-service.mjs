import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { defaultDataDir } from "./instance-identity.mjs";
import {
  IQ_BENCH_CATEGORIES,
  IQ_BENCH_PROMPTS,
  buildIqBenchPrompt,
  extractSvgResult,
  findIqBenchPrompt,
} from "./iq-bench-prompts.mjs";
import { killProcessTreeCrossPlatform, normalizePlatform, prepareCrossPlatformSpawn } from "./platform.mjs";
import { appServerEnvironment, appServerExecutable } from "./providers/codex-app-server-client.mjs";
import { claudeEnvironment, claudeExecutable } from "./providers/claude-runner.mjs";
import { estimateTextTokens } from "./telemetry-service.mjs";

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_CONCURRENCY = 4;
const MAX_TARGETS_PER_RUN = 16;
const MAX_HISTORY_RUNS = 30;
const MAX_ACTIVE_RUNS = 4;
const MAX_CUSTOM_PROMPT_CHARS = 16_384;
const MAX_RAW_TEXT_CHARS = 512 * 1024;
const PROGRESS_THROTTLE_MS = 220;
const BLIND_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function clipText(value = "", maxChars = 300) {
  return Array.from(String(value || "").trim()).slice(0, maxChars).join("");
}

function extractItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function normalizeUsage(raw = null) {
  if (!raw || typeof raw !== "object") return null;
  const num = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
  const inputTokens = num(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens);
  const outputTokens = num(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens);
  const cachedInputTokens = num(raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cache_read_input_tokens);
  const reasoningTokens = num(raw.reasoningTokens ?? raw.reasoning_tokens ?? raw.reasoningOutputTokens);
  if (inputTokens === null && outputTokens === null && cachedInputTokens === null && reasoningTokens === null) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningTokens,
  };
}

function generateShuffledBlindLabels(count) {
  const letters = Array.from({ length: count }, (_, idx) => {
    if (idx < BLIND_ALPHABET.length) return BLIND_ALPHABET[idx];
    return `P${idx + 1}`;
  });
  for (let i = letters.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [letters[i], letters[j]] = [letters[j], letters[i]];
  }
  return letters.map((letter) => `参赛者 ${letter}`);
}

function generateAdditionalBlindLabels(existingItems = [], count = 0) {
  if (count <= 0) return [];
  const used = new Set((existingItems || []).map((i) => i?.blindLabel).filter(Boolean));
  const picked = [];
  for (let idx = 0; picked.length < count; idx += 1) {
    const candidate = idx < BLIND_ALPHABET.length ? `参赛者 ${BLIND_ALPHABET[idx]}` : `参赛者 P${idx + 1}`;
    if (used.has(candidate)) continue;
    used.add(candidate);
    picked.push(candidate);
  }
  for (let i = picked.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  return picked;
}

function computeEstTps({ charCount = 0, text = "", elapsedMs = 0, ttftMs = null }) {
  const tokens = text ? estimateTextTokens(text) : Math.max(0, Math.ceil(Number(charCount || 0) / 3));
  if (!tokens || elapsedMs <= 200) return null;
  const genMs = (Number.isFinite(ttftMs) && ttftMs > 0 && elapsedMs > ttftMs + 150)
    ? (elapsedMs - ttftMs)
    : elapsedMs;
  if (genMs < 200) return null;
  const rate = tokens / (genMs / 1000);
  return rate > 0 && rate <= 2000 ? Number(rate.toFixed(1)) : null;
}

function extractRunPreviewSvg(run = null, maxChars = 96_000) {
  const items = Array.isArray(run?.items) ? run.items : [];
  for (const item of items) {
    const svg = String(item?.svg || "").trim();
    if (item?.status === "completed" && item?.metrics?.svgStatus === "ok" && svg && svg.length <= maxChars) {
      return svg;
    }
  }
  for (const item of items) {
    const svg = String(item?.svg || "").trim();
    if (svg && svg.length <= maxChars) {
      return svg;
    }
  }
  return "";
}

function summarizeRunForList(run) {
  return {
    id: run.id,
    promptId: run.promptId || "",
    promptTitle: run.promptTitle || "自定义 SVG 测智",
    promptCategory: run.promptCategory || "custom",
    promptDifficulty: Number(run.promptDifficulty) || 3,
    promptSummary: run.promptSummary || "",
    previewSvg: extractRunPreviewSvg(run),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    completedAt: run.completedAt || 0,
    status: run.status,
    blindMode: Boolean(run.blindMode),
    blindRevealed: Boolean(run.blindRevealed),
    share: run.share ? cloneJson(run.share) : null,
    items: (run.items || []).map((item) => ({
      id: item.id,
      provider: item.provider,
      profileId: item.profileId,
      profileLabel: item.profileLabel || item.profileId,
      model: item.model,
      displayName: item.displayName || item.model,
      effort: item.effort || "",
      effectiveEffort: item.effectiveEffort || "",
      blindLabel: item.blindLabel || "",
      status: item.status,
      durationMs: item.durationMs || 0,
      ttftMs: item.ttftMs ?? null,
      charCount: item.charCount || 0,
      estTokensPerSec: item.estTokensPerSec ?? null,
      rating: Number(item.rating) || 0,
      error: item.error || "",
      metrics: item.metrics || null,
    })),
  };
}

export function extractCodexMcpServerNames(tomlText = "") {
  const names = [];
  const seen = new Set();
  const re = /^\s*\[\s*mcp_servers\.((?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+))(?:\.|\s*\])/gm;
  let match;
  while ((match = re.exec(String(tomlText || "")))) {
    const name = String(match[1] || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function resolveClaudeProfileConfigDir(profile = null) {
  return String(
    profile?.cliConfigDir
    || profile?.cliDir
    || profile?.dedicatedCliConfigDir
    || profile?.home
    || "",
  ).trim();
}

export function extractCodexDefaultReasoningEffort(tomlText = "") {
  const lines = String(tomlText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (/^\[/.test(line)) break;
    const match = line.match(/^model_reasoning_effort\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/);
    if (match) {
      return String(match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
    }
  }
  return "";
}

export function extractClaudeDefaultReasoningEffort(settingsText = "") {
  try {
    const parsed = JSON.parse(String(settingsText || ""));
    return String(parsed?.effortLevel || "").trim().toLowerCase();
  } catch {
    return "";
  }
}

export class IqBenchService {
  #hub;
  #dataDir;
  #dataPath;
  #workerCwd;
  #env;
  #platform;
  #onEvent;
  #runTargetImpl;
  #maxHistory;
  #defaultTimeoutMs;
  #defaultConcurrency;
  #loaded = null;
  #writes = Promise.resolve();
  #runs = [];
  #activeRuns = new Map();
  #closed = false;

  constructor({
    hub,
    dataDir = "",
    env = process.env,
    platform = process.platform,
    onEvent = () => {},
    runTargetImpl = null,
    maxHistory = MAX_HISTORY_RUNS,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    defaultConcurrency = DEFAULT_CONCURRENCY,
  } = {}) {
    this.#hub = hub;
    this.#env = env;
    this.#platform = normalizePlatform(platform);
    this.#dataDir = dataDir || defaultDataDir(env);
    this.#dataPath = resolve(this.#dataDir, "iq-bench-runs.json");
    this.#workerCwd = resolve(this.#dataDir, "iq-bench-worker");
    this.#onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.#runTargetImpl = typeof runTargetImpl === "function" ? runTargetImpl : null;
    this.#maxHistory = Math.max(5, Number(maxHistory) || MAX_HISTORY_RUNS);
    this.#defaultTimeoutMs = Math.max(10_000, Number(defaultTimeoutMs) || DEFAULT_TIMEOUT_MS);
    this.#defaultConcurrency = Math.max(1, Math.min(8, Number(defaultConcurrency) || DEFAULT_CONCURRENCY));
  }

  async #ensureLoaded() {
    if (!this.#loaded) {
      this.#loaded = (async () => {
        const raw = await readFile(this.#dataPath, "utf8").catch((err) => {
          if (err?.code !== "ENOENT") throw err;
          return "";
        });
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.runs)) {
            this.#runs = parsed.runs.map((run) => this.#normalizeLoadedRun(run));
          }
        } catch {
          this.#runs = [];
        }
      })();
    }
    await this.#loaded;
  }

  #normalizeLoadedRun(run) {
    if (!run || typeof run !== "object") return run;
    const items = (Array.isArray(run.items) ? run.items : []).map((item) => {
      if (item.status === "queued" || item.status === "running") {
        return {
          ...item,
          status: "cancelled",
          error: item.error || "服务重启导致测评中断",
          completedAt: item.completedAt || Date.now(),
        };
      }
      return item;
    });
    const status = (run.status === "running" || run.status === "queued")
      ? this.#computeRunStatus({ ...run, items })
      : run.status;
    return {
      ...run,
      items,
      status,
      completedAt: run.completedAt || (status !== "running" ? (run.updatedAt || Date.now()) : 0),
    };
  }

  #save() {
    const payload = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      runs: this.#runs.slice(0, this.#maxHistory),
    });
    this.#writes = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.#dataPath), { recursive: true, mode: 0o700 });
      const tmp = `${this.#dataPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.#dataPath);
    });
    return this.#writes;
  }

  #findRun(runId) {
    const cleanId = String(runId || "").trim();
    return this.#runs.find((r) => r.id === cleanId) || null;
  }

  #computeRunStatus(run) {
    const items = run?.items || [];
    if (!items.length) return "completed";
    if (items.some((i) => i.status === "queued" || i.status === "running")) return "running";
    if (items.every((i) => i.status === "cancelled")) return "cancelled";
    if (items.every((i) => i.status === "completed")) return "completed";
    if (items.some((i) => i.status === "completed")) return "partial";
    return "failed";
  }

  #emit(payload) {
    try {
      this.#onEvent(cloneJson(payload));
    } catch {}
  }

  async getCatalog() {
    await this.#ensureLoaded();
    const { profiles = [] } = await this.#hub.listProvidersAndProfiles().catch(() => ({ profiles: [] }));
    const modelsByProfileKey = {};
    const modelsByProvider = {};

    const eligible = profiles.filter((p) => p?.installed !== false && !p?.health?.disabled);
    const sharedProviderCache = new Map();

    await Promise.allSettled(
      eligible.map(async (profile) => {
        const provider = String(profile.provider || "").trim();
        const profileId = String(profile.id || "default").trim();
        const key = profile.key || `${provider}:${profileId}`;
        if (!provider) return;

        let list = [];
        if (
          provider === "antigravity"
          || provider === "qoder"
          || provider === "zcode"
          || this.#hub.getProvider?.(provider)?.isGenericAcp
        ) {
          if (!sharedProviderCache.has(provider)) {
            sharedProviderCache.set(
              provider,
              this.#hub.listModels({ provider, profileId }).then((res) => (Array.isArray(res?.data) ? res.data : [])).catch(() => []),
            );
          }
          list = await sharedProviderCache.get(provider);
        } else {
          const res = await this.#hub.listModels({ provider, profileId }).catch(() => null);
          list = Array.isArray(res?.data) ? res.data : [];
        }
        modelsByProfileKey[key] = list;
        if (!modelsByProvider[provider]?.length && list.length) {
          modelsByProvider[provider] = list;
        }
      }),
    );

    // Ensure modelsByProvider covers providers even if a profile lacked models or wasn't eligible.
    const allRes = await this.#hub.listModels().catch(() => null);
    if (allRes?.byProvider && typeof allRes.byProvider === "object") {
      for (const [prov, list] of Object.entries(allRes.byProvider)) {
        if (!modelsByProvider[prov]?.length && Array.isArray(list)) {
          modelsByProvider[prov] = list;
        }
      }
    }

    return {
      ok: true,
      prompts: IQ_BENCH_PROMPTS,
      categories: IQ_BENCH_CATEGORIES,
      defaults: {
        timeoutMs: this.#defaultTimeoutMs,
        concurrency: this.#defaultConcurrency,
      },
      profiles,
      modelsByProfileKey,
      modelsByProvider,
    };
  }

  async listRuns({ limit = 25 } = {}) {
    await this.#ensureLoaded();
    const cap = Math.max(1, Math.min(100, Number(limit) || 25));
    return this.#runs.slice(0, cap).map(summarizeRunForList);
  }

  async getRun(runId) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    return cloneJson(run);
  }

  async deleteRun(runId) {
    await this.#ensureLoaded();
    const cleanId = String(runId || "").trim();
    const idx = this.#runs.findIndex((r) => r.id === cleanId);
    if (idx < 0) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    if (this.#activeRuns.has(cleanId)) {
      await this.cancelRun(cleanId).catch(() => {});
    }
    this.#runs.splice(idx, 1);
    await this.#save();
    this.#emit({ kind: "run_deleted", runId: cleanId });
    return { ok: true, id: cleanId };
  }

  async startRun({
    promptId = "",
    customPrompt = "",
    title = "",
    targets = [],
    effort = "",
    timeoutMs,
    concurrency,
    blindMode = false,
    enforceSvgContract = true,
  } = {}) {
    await this.#ensureLoaded();
    if (this.#closed) {
      throw Object.assign(new Error("测智服务已关闭"), { status: 503 });
    }
    if (this.#activeRuns.size >= MAX_ACTIVE_RUNS) {
      throw Object.assign(new Error(`同时运行的 SVG 测智任务已达上限（最多 ${MAX_ACTIVE_RUNS} 组），请等待完成或取消后再试`), { status: 429 });
    }
    if (String(customPrompt || "").length > MAX_CUSTOM_PROMPT_CHARS) {
      throw Object.assign(new Error(`自定义题目提示词过长（最多 ${MAX_CUSTOM_PROMPT_CHARS} 字）`), { status: 400 });
    }

    const rawTargets = Array.isArray(targets) ? targets : [];
    if (!rawTargets.length) {
      throw Object.assign(new Error("请至少选择一个 Agent 实例与模型"), { status: 400 });
    }

    const deduped = [];
    const seen = new Set();
    for (const raw of rawTargets) {
      const provider = String(raw?.provider || "").trim().toLowerCase();
      const profileId = String(raw?.profileId || "default").trim() || "default";
      const model = String(raw?.model || "").trim();
      const targetEffort = String(raw?.effort ?? effort ?? "").trim();
      if (!provider || !model) continue;
      const key = `${provider}::${profileId}::${model}::${targetEffort}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({
        provider,
        profileId,
        profileLabel: String(raw?.profileLabel || profileId).trim() || profileId,
        model,
        displayName: String(raw?.displayName || raw?.label || model).trim() || model,
        effort: targetEffort,
      });
      if (deduped.length >= MAX_TARGETS_PER_RUN) break;
    }

    if (!deduped.length) {
      throw Object.assign(new Error("未解析出有效的模型评测目标"), { status: 400 });
    }

    const preset = promptId ? findIqBenchPrompt(promptId) : null;
    const promptText = String(customPrompt || "").trim() || preset?.prompt || "";
    if (!promptText) {
      throw Object.assign(new Error("请输入或选择一道 SVG 测智题目"), { status: 400 });
    }

    const effectiveTimeoutMs = Math.max(10_000, Math.min(1_800_000, Number(timeoutMs) || this.#defaultTimeoutMs));
    const effectiveConcurrency = Math.max(1, Math.min(8, Number(concurrency) || this.#defaultConcurrency));
    const fullPrompt = buildIqBenchPrompt(promptText, { enforceSvgContract: enforceSvgContract !== false });

    const now = Date.now();
    const blindLabels = generateShuffledBlindLabels(deduped.length);
    const items = deduped.map((t, idx) => ({
      id: `item-${idx + 1}-${randomUUID().slice(0, 6)}`,
      provider: t.provider,
      profileId: t.profileId,
      profileLabel: t.profileLabel,
      model: t.model,
      displayName: t.displayName,
      effort: t.effort,
      effectiveEffort: "",
      blindLabel: blindLabels[idx],
      status: "queued",
      phase: "排队等待",
      startedAt: 0,
      completedAt: 0,
      durationMs: 0,
      ttftMs: null,
      charCount: 0,
      estTokensPerSec: null,
      usage: null,
      rawText: "",
      svg: "",
      metrics: null,
      error: "",
      rating: 0,
      checkedCriteria: [],
      note: "",
    }));

    const run = {
      id: `iq-${now}-${randomUUID().slice(0, 8)}`,
      promptId: preset?.id || String(promptId || "").trim(),
      promptTitle: clipText(title || preset?.title || "自定义 SVG 测智", 80) || "自定义 SVG 测智",
      promptCategory: preset?.category || "custom",
      promptDifficulty: Number(preset?.difficulty) || 3,
      promptOrigin: preset?.origin || "自定义命题",
      promptSummary: preset?.summary || "",
      promptChecklist: Array.isArray(preset?.checklist)
        ? [...preset.checklist]
        : ["图形结构完整且主体明确", "包含独立动画且流畅循环", "空间位置与透视逻辑合理", "代码闭合无语法错误"],
      promptText,
      fullPrompt,
      blindMode: Boolean(blindMode),
      blindRevealed: !blindMode,
      timeoutMs: effectiveTimeoutMs,
      concurrency: effectiveConcurrency,
      status: "running",
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      completedAt: 0,
      items,
    };

    this.#runs.unshift(run);
    this.#trimHistory();
    await this.#save();
    this.#emit({ kind: "run_started", run: cloneJson(run) });

    void this.#runBatch(run, items, effectiveConcurrency, effectiveTimeoutMs).catch(() => {});
    return { ok: true, run: cloneJson(run) };
  }

  #trimHistory() {
    if (this.#runs.length <= this.#maxHistory) return;
    const kept = [];
    for (const run of this.#runs) {
      if (kept.length < this.#maxHistory || this.#activeRuns.has(run.id)) {
        kept.push(run);
      }
    }
    this.#runs = kept;
  }

  #ensureRunActiveEntry(runId) {
    let entry = this.#activeRuns.get(runId);
    if (!entry || entry.controller.signal.aborted) {
      entry = {
        controller: new AbortController(),
        itemControllers: new Map(),
        activeWorkers: 0,
      };
      this.#activeRuns.set(runId, entry);
    }
    return entry;
  }

  async #runBatch(run, targetItems, concurrency, timeoutMs) {
    const entry = this.#ensureRunActiveEntry(run.id);
    const queue = [...targetItems];
    entry.activeWorkers += 1;
    try {
      const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length > 0) {
          if (entry.controller.signal.aborted || this.#closed) return;
          const item = queue.shift();
          if (!item || item.status === "cancelled") continue;
          await this.#runSingleItem(run, item, timeoutMs, entry);
        }
      });
      await Promise.allSettled(workers);
    } finally {
      entry.activeWorkers -= 1;
      if (entry.activeWorkers <= 0 && this.#activeRuns.get(run.id) === entry) {
        this.#activeRuns.delete(run.id);
      }
      await this.#finalizeRunIfSettled(run);
    }
  }

  async #finalizeRunIfSettled(run) {
    const nextStatus = this.#computeRunStatus(run);
    run.status = nextStatus;
    run.updatedAt = Date.now();
    if (nextStatus !== "running") {
      run.completedAt = run.completedAt || run.updatedAt;
    }
    await this.#save();
    if (nextStatus !== "running") {
      this.#emit({ kind: "run_completed", run: cloneJson(run) });
    }
  }

  async #runSingleItem(run, item, timeoutMs, runEntry) {
    if (runEntry.controller.signal.aborted || this.#closed) {
      if (item.status === "queued") {
        item.status = "cancelled";
        item.phase = "已取消";
        item.completedAt = Date.now();
      }
      return;
    }

    const itemController = new AbortController();
    runEntry.itemControllers.set(item.id, itemController);
    const onRunAbort = () => itemController.abort(runEntry.controller.signal.reason || new Error("测评已取消"));
    if (runEntry.controller.signal.aborted) {
      onRunAbort();
    } else {
      runEntry.controller.signal.addEventListener("abort", onRunAbort, { once: true });
    }

    const startedAt = Date.now();
    item.status = "running";
    item.phase = "启动模型…";
    item.startedAt = startedAt;
    item.completedAt = 0;
    item.durationMs = 0;
    item.ttftMs = null;
    item.charCount = 0;
    item.estTokensPerSec = null;
    item.error = "";
    run.updatedAt = startedAt;
    item.effectiveEffort = await this.#resolveEffectiveEffort(item).catch(() => String(item.effort || "").trim().toLowerCase());

    this.#emit({
      kind: "item_updated",
      runId: run.id,
      item: cloneJson(item),
    });

    let lastProgressEmitAt = 0;
    const onProgress = ({ phase = "", charCount = 0, ttftMs = null, text = "" } = {}) => {
      if (itemController.signal.aborted) return;
      const now = Date.now();
      const elapsedMs = Math.max(0, now - startedAt);
      if (phase) item.phase = phase;
      if (Number.isFinite(charCount) && charCount >= item.charCount) {
        item.charCount = charCount;
      }
      if (ttftMs !== null && item.ttftMs === null) {
        item.ttftMs = ttftMs;
      }
      item.durationMs = elapsedMs;
      const tps = computeEstTps({ charCount: item.charCount, text, elapsedMs, ttftMs: item.ttftMs });
      if (tps !== null) item.estTokensPerSec = tps;

      if ((now - lastProgressEmitAt) >= PROGRESS_THROTTLE_MS) {
        lastProgressEmitAt = now;
        this.#emit({
          kind: "item_updated",
          runId: run.id,
          item: cloneJson(item),
        });
      }
    };

    try {
      await mkdir(this.#workerCwd, { recursive: true }).catch(() => {});
      const outcome = await this.#executeTarget(item, run.fullPrompt, {
        signal: itemController.signal,
        timeoutMs,
        onProgress,
      });

      const finishedAt = Date.now();
      const rawText = String(outcome?.rawText || "");
      const { svg, metrics } = extractSvgResult(rawText);
      const durationMs = Number(outcome?.durationMs) > 0 ? Number(outcome.durationMs) : (finishedAt - startedAt);
      const ttftMs = outcome?.ttftMs ?? item.ttftMs ?? null;
      const usage = normalizeUsage(outcome?.usage);
      let tps = computeEstTps({ charCount: rawText.length, text: rawText, elapsedMs: durationMs, ttftMs });
      if (usage?.outputTokens && durationMs > 200) {
        const genMs = (ttftMs !== null && ttftMs > 0 && durationMs > ttftMs + 150) ? (durationMs - ttftMs) : durationMs;
        if (genMs >= 200) {
          const reportedRate = usage.outputTokens / (genMs / 1000);
          if (reportedRate > 0 && reportedRate <= 2000) {
            tps = Number(reportedRate.toFixed(1));
          }
        }
      }

      item.status = "completed";
      item.phase = metrics.svgStatus === "ok" ? "已完成" : (metrics.svgStatus === "truncated" ? "SVG 标签截断" : "未检测到 SVG");
      item.completedAt = finishedAt;
      item.durationMs = durationMs;
      item.ttftMs = ttftMs;
      item.charCount = rawText.length;
      item.estTokensPerSec = tps;
      item.usage = usage;
      item.rawText = rawText;
      item.svg = svg;
      item.metrics = metrics;
      item.error = "";
    } catch (error) {
      const finishedAt = Date.now();
      const cancelled = itemController.signal.aborted || error?.aborted || error?.code === "prompt_aborted";
      item.status = cancelled ? "cancelled" : "failed";
      item.phase = cancelled ? "已取消" : "执行失败";
      item.completedAt = finishedAt;
      item.durationMs = finishedAt - startedAt;
      item.error = cancelled
        ? (error?.message || "测评已取消")
        : String(error?.message || "执行失败");
    } finally {
      runEntry.controller.signal.removeEventListener("abort", onRunAbort);
      runEntry.itemControllers.delete(item.id);
      run.updatedAt = Date.now();
      await this.#save();
      this.#emit({
        kind: "item_completed",
        runId: run.id,
        item: cloneJson(item),
      });
    }
  }

  async retryItem(runId, itemId) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const cleanItemId = String(itemId || "").trim();
    const item = (run.items || []).find((i) => i.id === cleanItemId);
    if (!item) {
      throw Object.assign(new Error("找不到对应的参赛模型项"), { status: 404 });
    }
    if (item.status === "running" || item.status === "queued") {
      throw Object.assign(new Error("该参赛模型正在运行或排队中"), { status: 409 });
    }

    item.status = "queued";
    item.phase = "准备重测…";
    item.effectiveEffort = "";
    item.startedAt = 0;
    item.completedAt = 0;
    item.durationMs = 0;
    item.ttftMs = null;
    item.charCount = 0;
    item.estTokensPerSec = null;
    item.usage = null;
    item.rawText = "";
    item.svg = "";
    item.metrics = null;
    item.error = "";
    item.rating = 0;
    item.checkedCriteria = [];
    item.note = "";

    const timeoutMs = this.#defaultTimeoutMs;
    run.status = "running";
    run.completedAt = 0;
    run.timeoutMs = timeoutMs;
    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "item_updated",
      runId: run.id,
      item: cloneJson(item),
    });

    void this.#runBatch(run, [item], 1, timeoutMs).catch(() => {});
    return { ok: true, run: cloneJson(run) };
  }

  async addTargets(runId, { targets = [], effort = "" } = {}) {
    if (this.#closed) {
      throw Object.assign(new Error("测智服务已关闭"), { status: 503 });
    }
    if (!this.#activeRuns.has(String(runId || "").trim()) && this.#activeRuns.size >= MAX_ACTIVE_RUNS) {
      throw Object.assign(new Error(`同时运行的 SVG 测智任务已达上限（最多 ${MAX_ACTIVE_RUNS} 组），请等待完成或取消后再试`), { status: 429 });
    }
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    if (!Array.isArray(run.items)) {
      run.items = [];
    }
    const existingItems = run.items;
    const remaining = Math.max(0, MAX_TARGETS_PER_RUN - existingItems.length);
    if (remaining <= 0) {
      throw Object.assign(new Error(`当前同台对比已达上限（最多 ${MAX_TARGETS_PER_RUN} 个参赛模型）`), { status: 400 });
    }

    const rawTargets = Array.isArray(targets) ? targets : [];
    if (!rawTargets.length) {
      throw Object.assign(new Error("请至少选择一个要加入的模型"), { status: 400 });
    }

    if (!run.fullPrompt) {
      const basePrompt = String(run.promptText || (run.promptId ? findIqBenchPrompt(run.promptId)?.prompt : "") || "").trim();
      if (!basePrompt) {
        throw Object.assign(new Error("当前比拼缺少题目提示词，无法追加模型"), { status: 400 });
      }
      run.fullPrompt = buildIqBenchPrompt(basePrompt);
    }

    const existingKeys = new Set(
      existingItems.map((i) => `${String(i?.provider || "").trim().toLowerCase()}::${String(i?.profileId || "default").trim() || "default"}::${String(i?.model || "").trim()}::${String(i?.effort || "").trim()}`),
    );
    const deduped = [];
    const seen = new Set();
    for (const raw of rawTargets) {
      const provider = String(raw?.provider || "").trim().toLowerCase();
      const profileId = String(raw?.profileId || "default").trim() || "default";
      const model = String(raw?.model || "").trim();
      const targetEffort = String(raw?.effort ?? effort ?? "").trim();
      if (!provider || !model) continue;
      const key = `${provider}::${profileId}::${model}::${targetEffort}`;
      if (existingKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      deduped.push({
        provider,
        profileId,
        profileLabel: String(raw?.profileLabel || profileId).trim() || profileId,
        model,
        displayName: String(raw?.displayName || raw?.label || model).trim() || model,
        effort: targetEffort,
      });
      if (deduped.length >= remaining) break;
    }

    if (!deduped.length) {
      throw Object.assign(new Error("所选模型（及对应思考强度）已在当前比拼中"), { status: 400 });
    }

    const blindLabels = generateAdditionalBlindLabels(existingItems, deduped.length);
    const baseIndex = existingItems.length;
    const newItems = deduped.map((t, idx) => ({
      id: `item-${baseIndex + idx + 1}-${randomUUID().slice(0, 6)}`,
      provider: t.provider,
      profileId: t.profileId,
      profileLabel: t.profileLabel,
      model: t.model,
      displayName: t.displayName,
      effort: t.effort,
      effectiveEffort: "",
      blindLabel: blindLabels[idx],
      status: "queued",
      phase: "排队等待",
      startedAt: 0,
      completedAt: 0,
      durationMs: 0,
      ttftMs: null,
      charCount: 0,
      estTokensPerSec: null,
      usage: null,
      rawText: "",
      svg: "",
      metrics: null,
      error: "",
      rating: 0,
      checkedCriteria: [],
      note: "",
    }));

    run.items.push(...newItems);
    const timeoutMs = this.#defaultTimeoutMs;
    run.status = "running";
    run.completedAt = 0;
    run.timeoutMs = timeoutMs;
    run.updatedAt = Date.now();
    await this.#save();

    this.#emit({
      kind: "items_added",
      runId: run.id,
      items: cloneJson(newItems),
      run: cloneJson(run),
    });

    const batchConcurrency = Math.max(1, Math.min(Number(run.concurrency) || this.#defaultConcurrency, newItems.length));
    void this.#runBatch(run, newItems, batchConcurrency, timeoutMs).catch(() => {});
    return {
      ok: true,
      addedItems: cloneJson(newItems),
      run: cloneJson(run),
    };
  }

  async replaceItemTarget(runId, itemId, target = {}) {
    if (this.#closed) {
      throw Object.assign(new Error("测智服务已关闭"), { status: 503 });
    }
    if (!this.#activeRuns.has(String(runId || "").trim()) && this.#activeRuns.size >= MAX_ACTIVE_RUNS) {
      throw Object.assign(new Error(`同时运行的 SVG 测智任务已达上限（最多 ${MAX_ACTIVE_RUNS} 组），请等待完成或取消后再试`), { status: 429 });
    }
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const cleanItemId = String(itemId || "").trim();
    const item = (run.items || []).find((i) => i.id === cleanItemId);
    if (!item) {
      throw Object.assign(new Error("找不到对应的参赛模型项"), { status: 404 });
    }
    if (item.status === "running" || item.status === "queued") {
      throw Object.assign(new Error("该参赛模型正在运行或排队中，请先停止后再换模型"), { status: 409 });
    }

    const src = target && typeof target === "object" ? target : {};
    const provider = String(src.provider || "").trim().toLowerCase();
    const profileId = String(src.profileId || "default").trim() || "default";
    const model = String(src.model || "").trim();
    const effort = String(src.effort || "").trim();
    if (!provider || !model) {
      throw Object.assign(new Error("请选择有效的新模型"), { status: 400 });
    }

    if (!run.fullPrompt) {
      const basePrompt = String(run.promptText || (run.promptId ? findIqBenchPrompt(run.promptId)?.prompt : "") || "").trim();
      if (!basePrompt) {
        throw Object.assign(new Error("当前比拼缺少题目提示词，无法更换模型"), { status: 400 });
      }
      run.fullPrompt = buildIqBenchPrompt(basePrompt);
    }

    const targetKey = `${provider}::${profileId}::${model}::${effort}`;
    const conflict = (run.items || []).some((other) => {
      if (!other || other.id === item.id) return false;
      const key = `${String(other.provider || "").trim().toLowerCase()}::${String(other.profileId || "default").trim() || "default"}::${String(other.model || "").trim()}::${String(other.effort || "").trim()}`;
      return key === targetKey;
    });
    if (conflict) {
      throw Object.assign(new Error("该模型（及对应思考强度）已在当前比拼中"), { status: 400 });
    }

    item.provider = provider;
    item.profileId = profileId;
    item.profileLabel = String(src.profileLabel || profileId).trim() || profileId;
    item.model = model;
    item.displayName = String(src.displayName || src.label || model).trim() || model;
    item.effort = effort;
    item.effectiveEffort = "";
    item.status = "queued";
    item.phase = "换模型准备中…";
    item.startedAt = 0;
    item.completedAt = 0;
    item.durationMs = 0;
    item.ttftMs = null;
    item.charCount = 0;
    item.estTokensPerSec = null;
    item.usage = null;
    item.rawText = "";
    item.svg = "";
    item.metrics = null;
    item.error = "";
    item.rating = 0;
    item.checkedCriteria = [];
    item.note = "";

    const timeoutMs = this.#defaultTimeoutMs;
    run.status = "running";
    run.completedAt = 0;
    run.timeoutMs = timeoutMs;
    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "item_updated",
      runId: run.id,
      item: cloneJson(item),
    });

    void this.#runBatch(run, [item], 1, timeoutMs).catch(() => {});
    return {
      ok: true,
      item: cloneJson(item),
      run: cloneJson(run),
    };
  }

  async cancelRun(runId, { itemId = "" } = {}) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const entry = this.#activeRuns.get(run.id);
    const cleanItemId = String(itemId || "").trim();
    const now = Date.now();

    if (cleanItemId) {
      const item = (run.items || []).find((i) => i.id === cleanItemId);
      if (!item) {
        throw Object.assign(new Error("找不到对应的参赛模型项"), { status: 404 });
      }
      entry?.itemControllers.get(cleanItemId)?.abort(new Error("已取消单项测评"));
      if (item.status === "queued" || item.status === "running") {
        item.status = "cancelled";
        item.phase = "已取消";
        item.completedAt = now;
        item.durationMs = item.startedAt ? Math.max(0, now - item.startedAt) : 0;
        item.error = "已取消单项测评";
        this.#emit({ kind: "item_completed", runId: run.id, item: cloneJson(item) });
      }
    } else {
      entry?.controller.abort(new Error("测评已取消"));
      for (const item of run.items || []) {
        if (item.status === "queued" || item.status === "running") {
          item.status = "cancelled";
          item.phase = "已取消";
          item.completedAt = now;
          item.durationMs = item.startedAt ? Math.max(0, now - item.startedAt) : 0;
          item.error = "测评已取消";
          this.#emit({ kind: "item_completed", runId: run.id, item: cloneJson(item) });
        }
      }
    }

    await this.#finalizeRunIfSettled(run);
    return { ok: true, run: cloneJson(run) };
  }

  async rateItem(runId, itemId, { rating, checkedCriteria, note, blindRevealed } = {}) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const cleanItemId = String(itemId || "").trim();
    const item = cleanItemId ? (run.items || []).find((i) => i.id === cleanItemId) : null;
    if (cleanItemId && !item) {
      throw Object.assign(new Error("找不到对应的参赛模型项"), { status: 404 });
    }

    if (item) {
      if (rating !== undefined && rating !== null) {
        const num = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
        item.rating = num;
      }
      if (Array.isArray(checkedCriteria)) {
        item.checkedCriteria = [...new Set(checkedCriteria.map((c) => clipText(c, 160)).filter(Boolean))].slice(0, 12);
      }
      if (note !== undefined) {
        item.note = clipText(note, 300);
      }
    }
    if (typeof blindRevealed === "boolean") {
      run.blindRevealed = blindRevealed;
    }

    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "run_updated",
      runId: run.id,
      itemId: item?.id || "",
      item: item ? cloneJson(item) : null,
      blindRevealed: Boolean(run.blindRevealed),
    });
    return { ok: true, run: cloneJson(run) };
  }

  async revealRun(runId) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    run.blindRevealed = true;
    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "run_updated",
      runId: run.id,
      itemId: "",
      item: null,
      blindRevealed: true,
    });
    return { ok: true, run: cloneJson(run) };
  }

  async setRunShare(runId, shareRecord = {}) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const clean = shareRecord && typeof shareRecord === "object" ? cloneJson(shareRecord) : {};
    const runToken = String(clean.runToken || run.share?.runToken || randomBytes(18).toString("base64url")).trim();
    run.share = {
      runToken,
      url: String(clean.url || "").trim(),
      mode: String(clean.mode || "").trim(),
      relayShareId: String(clean.relayShareId || "").trim(),
      appShareToken: String(clean.appShareToken || "").trim(),
      hideProfileLabels: clean.hideProfileLabels !== false,
      backdrop: String(clean.backdrop || "dark").trim() || "dark",
      createdAt: Number(clean.createdAt || run.share?.createdAt) || Date.now(),
      updatedAt: Date.now(),
    };
    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "run_updated",
      runId: run.id,
      share: cloneJson(run.share),
    });
    return cloneJson(run.share);
  }

  async clearRunShare(runId) {
    await this.#ensureLoaded();
    const run = this.#findRun(runId);
    if (!run) {
      throw Object.assign(new Error("找不到该 SVG 测智记录"), { status: 404 });
    }
    const previous = run.share ? cloneJson(run.share) : null;
    delete run.share;
    run.updatedAt = Date.now();
    await this.#save();
    this.#emit({
      kind: "run_updated",
      runId: run.id,
      share: null,
    });
    return { ok: true, previous };
  }

  async getRunByShareToken(token) {
    await this.#ensureLoaded();
    const clean = String(token || "").trim();
    if (!clean) return null;
    const found = this.#runs.find((r) => String(r?.share?.runToken || "").trim() === clean);
    return found ? cloneJson(found) : null;
  }

  async #resolveProfile(provider, profileId) {
    try {
      const impl = this.#hub.getProvider(provider);
      const list = await impl.listProfiles?.();
      if (Array.isArray(list) && list.length) {
        return list.find((p) => p.id === profileId) || list[0];
      }
    } catch {}
    const all = await this.#hub?.listProvidersAndProfiles?.().catch(() => ({ profiles: [] })) || { profiles: [] };
    return (all.profiles || []).find((p) => p.provider === provider && p.id === profileId) || null;
  }

  async #resolveEffectiveEffort(item = {}) {
    const explicit = String(item?.effort || "").trim().toLowerCase();
    if (explicit) return explicit;

    const provider = String(item?.provider || "").trim().toLowerCase();
    const profileId = String(item?.profileId || "default").trim() || "default";
    if (provider === "codex") {
      const profile = await this.#resolveProfile("codex", profileId).catch(() => null);
      const codexHome = profile?.home || profile?.codexHome || "";
      if (codexHome) {
        const configText = await readFile(resolve(codexHome, "config.toml"), "utf8").catch(() => "");
        const configured = extractCodexDefaultReasoningEffort(configText);
        if (configured) return configured;
      }
    } else if (provider === "claude") {
      const profile = await this.#resolveProfile("claude", profileId).catch(() => null);
      const configDir = resolveClaudeProfileConfigDir(profile);
      if (configDir) {
        const settingsText = await readFile(resolve(configDir, "settings.json"), "utf8").catch(() => "");
        const configured = extractClaudeDefaultReasoningEffort(settingsText);
        if (configured) return configured;
      }
    }

    const modelRes = await this.#hub?.listModels?.({ provider, profileId }).catch(() => null);
    const models = Array.isArray(modelRes?.data) ? modelRes.data : [];
    const targetModel = String(item?.model || "").trim();
    const matched = models.find((m) => m?.id === targetModel || m?.model === targetModel);
    return String(matched?.defaultReasoningEffort || "").trim().toLowerCase();
  }

  async #executeTarget(item, fullPrompt, { signal, timeoutMs, onProgress }) {
    if (this.#runTargetImpl) {
      return this.#runTargetImpl({
        provider: item.provider,
        profileId: item.profileId,
        model: item.model,
        effort: item.effort,
        prompt: fullPrompt,
        cwd: this.#workerCwd,
        signal,
        timeoutMs,
        onProgress,
      });
    }

    if (item.provider === "codex") {
      return this.#runCodexEphemeral(item, fullPrompt, { signal, timeoutMs, onProgress });
    }
    if (item.provider === "claude") {
      return this.#runClaudeEphemeral(item, fullPrompt, { signal, timeoutMs, onProgress });
    }
    return this.#runViaInternalHubThread(item, fullPrompt, { signal, timeoutMs, onProgress });
  }

  async #runCodexEphemeral(item, fullPrompt, { signal, timeoutMs, onProgress }) {
    const profile = await this.#resolveProfile("codex", item.profileId);
    if (profile?.health?.disabled) {
      throw new Error("该 Codex 实例已停用");
    }
    const codexCmd = appServerExecutable(this.#env) || "codex";
    const codexHome = profile?.home || profile?.codexHome || "";
    const disabledMcpArgs = [];
    if (codexHome) {
      const configText = await readFile(resolve(codexHome, "config.toml"), "utf8").catch(() => "");
      for (const serverName of extractCodexMcpServerNames(configText)) {
        disabledMcpArgs.push("-c", `mcp_servers.${serverName}.enabled=false`);
      }
    }
    const args = [
      "exec",
      "--ephemeral",
      "--json",
      "--skip-git-repo-check",
      "-C",
      this.#workerCwd,
      "-s",
      "read-only",
      "-c",
      "features.plugins=false",
      "-c",
      "notify=[]",
      ...disabledMcpArgs,
      ...(item.model ? ["-m", item.model] : []),
      ...(item.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(item.effort)}`] : []),
      "-",
    ];

    const prepared = prepareCrossPlatformSpawn(
      codexCmd,
      args,
      {
        cwd: this.#workerCwd,
        env: appServerEnvironment(this.#env, codexHome),
        stdio: ["pipe", "pipe", "pipe"],
      },
      { platform: this.#platform },
    );

    const startedAt = Date.now();
    return new Promise((resolveRun, rejectRun) => {
      const proc = spawn(prepared.command, prepared.args, prepared.options);
      proc.stdin?.on("error", () => {});
      let settled = false;
      let lastText = "";
      let streamError = "";
      let stderrTail = "";
      let ttftMs = null;
      let usage = null;
      let reasoningChars = 0;
      let onAbort = null;
      let rl = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        try { rl?.close?.(); } catch {}
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRun(err);
      };

      const succeed = (rawText) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRun({
          rawText,
          ttftMs,
          durationMs: Date.now() - startedAt,
          usage,
        });
      };

      const timer = setTimeout(() => {
        killProcessTreeCrossPlatform(proc, { signal: "SIGTERM", platform: this.#platform });
        fail(new Error(`Codex 测智超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => {
          killProcessTreeCrossPlatform(proc, { signal: "SIGTERM", platform: this.#platform });
          fail(Object.assign(new Error("测评已取消"), { aborted: true }));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        const evType = String(event?.type || "");
        if (evType === "item.started" || evType === "item.updated" || evType === "item.completed") {
          const evItem = event.item || {};
          const itemType = String(evItem.type || "");
          if (itemType === "agent_message" || itemType === "agentMessage") {
            const txt = extractItemText(evItem);
            if (txt) {
              if (ttftMs === null) ttftMs = Date.now() - startedAt;
              lastText = txt.length > MAX_RAW_TEXT_CHARS ? txt.slice(0, MAX_RAW_TEXT_CHARS) : txt;
              onProgress({
                phase: "正在生成 SVG…",
                charCount: lastText.length,
                ttftMs,
                text: lastText,
              });
            }
          } else if (itemType === "reasoning") {
            const txt = extractItemText(evItem);
            if (txt) {
              if (ttftMs === null) ttftMs = Date.now() - startedAt;
              reasoningChars = Math.max(reasoningChars, txt.length);
              onProgress({
                phase: "深度构思空间结构…",
                charCount: lastText.length || reasoningChars,
                ttftMs,
              });
            }
          }
        } else if (evType === "turn.completed") {
          if (event.usage) usage = normalizeUsage(event.usage);
        } else if (evType === "turn.failed") {
          streamError = String(event.error?.message || event.message || streamError || "Codex 执行失败").trim();
        } else if (evType === "error") {
          const msg = String(event.message || event.error?.message || "").trim();
          if (msg) streamError = msg;
        }
      });

      proc.stderr?.on("data", (chunk) => {
        if (stderrTail.length < 4000) stderrTail += String(chunk);
      });

      proc.once("error", (err) => fail(err));
      proc.once("close", (code) => {
        if (settled) return;
        if (code === 0 && lastText.trim()) {
          succeed(lastText.trim());
        } else {
          const msg = streamError || stderrTail.trim().split("\n").pop() || `Codex 退出码 ${code}`;
          fail(new Error(msg));
        }
      });

      try {
        proc.stdin.write(fullPrompt);
        proc.stdin.end();
      } catch (err) {
        fail(err);
      }
    });
  }

  async #runClaudeEphemeral(item, fullPrompt, { signal, timeoutMs, onProgress }) {
    const profile = await this.#resolveProfile("claude", item.profileId);
    if (profile?.health?.disabled) {
      throw new Error("该 Claude 实例已停用");
    }
    const cmd = claudeExecutable(this.#env) || "claude";
    const configDir = resolveClaudeProfileConfigDir(profile);
    const args = [
      "-p",
      "--no-session-persistence",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(item.model ? ["--model", item.model] : []),
      ...(item.effort ? ["--effort", item.effort] : []),
      "--permission-mode",
      "plan",
    ];

    const prepared = prepareCrossPlatformSpawn(
      cmd,
      args,
      {
        cwd: this.#workerCwd,
        env: claudeEnvironment(this.#env, configDir, { platform: this.#platform }),
        stdio: ["pipe", "pipe", "pipe"],
      },
      { platform: this.#platform },
    );

    const startedAt = Date.now();
    return new Promise((resolveRun, rejectRun) => {
      const proc = spawn(prepared.command, prepared.args, prepared.options);
      proc.stdin?.on("error", () => {});
      let settled = false;
      let streamedText = "";
      let assistantText = "";
      let resultText = "";
      let resultError = "";
      let isError = false;
      let stderrTail = "";
      let ttftMs = null;
      let usage = null;
      let reasoningChars = 0;
      let onAbort = null;
      let rl = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        try { rl?.close?.(); } catch {}
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRun(err);
      };

      const succeed = (rawText) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRun({
          rawText,
          ttftMs,
          durationMs: Date.now() - startedAt,
          usage,
        });
      };

      const timer = setTimeout(() => {
        killProcessTreeCrossPlatform(proc, { signal: "SIGTERM", platform: this.#platform });
        fail(new Error(`Claude 测智超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => {
          killProcessTreeCrossPlatform(proc, { signal: "SIGTERM", platform: this.#platform });
          fail(Object.assign(new Error("测评已取消"), { aborted: true }));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.type === "stream_event" && msg.event?.type === "content_block_delta") {
          const delta = msg.event.delta || {};
          if (delta.type === "text_delta" && delta.text) {
            if (ttftMs === null) ttftMs = Date.now() - startedAt;
            if (streamedText.length < MAX_RAW_TEXT_CHARS) {
              streamedText = (streamedText + delta.text).slice(0, MAX_RAW_TEXT_CHARS);
            }
            onProgress({
              phase: "正在生成 SVG…",
              charCount: streamedText.length,
              ttftMs,
              text: streamedText,
            });
          } else if (delta.type === "thinking_delta" && delta.thinking) {
            if (ttftMs === null) ttftMs = Date.now() - startedAt;
            reasoningChars += delta.thinking.length;
            onProgress({
              phase: "深度构思空间结构…",
              charCount: streamedText.length || reasoningChars,
              ttftMs,
            });
          }
        } else if (msg.type === "assistant" && msg.message) {
          const content = Array.isArray(msg.message.content) ? msg.message.content : [];
          const txt = content.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("");
          if (txt) assistantText = txt;
        } else if (msg.type === "control_request" && msg.request_id) {
          try {
            if (proc.stdin?.writable) {
              proc.stdin.write(`${JSON.stringify({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  response: { behavior: "deny", message: "SVG 测智模式禁止工具调用，请直接输出 SVG 代码" },
                },
              })}\n`);
            }
          } catch {}
        } else if (msg.type === "result") {
          if (msg.usage) usage = normalizeUsage(msg.usage);
          isError = Boolean(msg.is_error);
          if (typeof msg.result === "string" && msg.result.trim()) {
            if (isError) resultError = msg.result.trim();
            else resultText = msg.result.trim();
          }
          try { proc.stdin.end(); } catch {}
        }
      });

      proc.stderr?.on("data", (chunk) => {
        if (stderrTail.length < 4000) stderrTail += String(chunk);
      });

      proc.once("error", (err) => fail(err));
      proc.once("close", (code) => {
        if (settled) return;
        const bestText = (assistantText || resultText || streamedText).trim();
        if (!isError && code === 0 && bestText) {
          succeed(bestText);
        } else {
          const errMsg = resultError || stderrTail.trim().split("\n").pop() || `Claude 退出码 ${code}`;
          fail(new Error(errMsg));
        }
      });

      try {
        proc.stdin.write(`${JSON.stringify({
          type: "user",
          message: { role: "user", content: fullPrompt },
        })}\n`);
      } catch (err) {
        fail(err);
      }
    });
  }

  async #runViaInternalHubThread(item, fullPrompt, { signal, timeoutMs, onProgress }) {
    if (signal?.aborted) {
      throw Object.assign(new Error("测评已取消"), { aborted: true });
    }
    const startedAt = Date.now();
    let threadId = "";
    let rawId = "";
    let settled = false;
    let streamedText = "";
    let finalText = "";
    let reasoningChars = 0;
    let ttftMs = null;
    let usage = null;
    const bufferedEvents = [];

    let resolveTurn;
    let rejectTurn;
    const completionPromise = new Promise((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });

    const handleEvent = (evt) => {
      if (!evt || settled) return;
      if (evt.threadId !== threadId) return;

      if (evt.type === "stream_delta" && evt.delta) {
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        if (evt.kind === "text") {
          if (streamedText.length < MAX_RAW_TEXT_CHARS) {
            streamedText = (streamedText + String(evt.delta)).slice(0, MAX_RAW_TEXT_CHARS);
          }
          onProgress({
            phase: "正在生成 SVG…",
            charCount: streamedText.length,
            ttftMs,
            text: streamedText,
          });
        } else if (evt.kind === "reasoning") {
          reasoningChars += String(evt.delta).length;
          onProgress({
            phase: "深度构思空间结构…",
            charCount: streamedText.length || reasoningChars,
            ttftMs,
          });
        }
      } else if (evt.type === "item_completed" && evt.item?.type === "agentMessage" && evt.item.text) {
        finalText = String(evt.item.text);
      } else if (evt.type === "token_usage" && evt.usage) {
        usage = normalizeUsage(evt.usage);
      } else if (evt.type === "turn_completed") {
        settled = true;
        if (evt.usage) usage = normalizeUsage(evt.usage) || usage;
        if (evt.status === "failed") {
          rejectTurn(new Error(evt.error?.message || evt.error?.shortError || "模型执行失败"));
        } else if (evt.status === "interrupted") {
          rejectTurn(Object.assign(new Error("测评已取消"), { aborted: true }));
        } else {
          resolveTurn(String(evt.lastAgentMessage || finalText || streamedText).trim());
        }
      }
    };

    const unsubscribe = typeof this.#hub?.subscribeRawEvents === "function"
      ? this.#hub.subscribeRawEvents((evt) => {
          if (!threadId) {
            bufferedEvents.push(evt);
            return;
          }
          handleEvent(evt);
        })
      : () => {};

    let timer = null;
    let onAbort = null;
    try {
      const started = await this.#hub.startThread({
        provider: item.provider,
        profileId: item.profileId,
        cwd: this.#workerCwd,
        model: item.model,
        effort: item.effort,
        text: fullPrompt,
        permissionMode: item.provider === "antigravity" ? "safe" : "plan",
        internal: true,
        memoryBrief: false,
      });

      threadId = String(started?.thread?.id || "").trim();
      rawId = String(started?.thread?.rawId || "").trim();
      if (!threadId) {
        throw new Error("未获取到内部测评会话 ID");
      }

      for (const buffered of bufferedEvents.splice(0, bufferedEvents.length)) {
        handleEvent(buffered);
      }

      if (!settled) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          void this.#hub.interrupt?.({ threadId }).catch(() => {});
          rejectTurn(new Error(`${item.provider} 测智超时 (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
        timer.unref?.();

        if (signal) {
          onAbort = () => {
            if (settled) return;
            settled = true;
            void this.#hub.interrupt?.({ threadId }).catch(() => {});
            rejectTurn(Object.assign(new Error("测评已取消"), { aborted: true }));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      let rawText = await completionPromise;
      if (!rawText) {
        const readRes = await this.#hub.readThread?.(threadId, { limit: 4 }).catch(() => null);
        const items = readRes?.thread?.turns?.at(-1)?.items || [];
        const agentItem = [...items].reverse().find((it) => it?.type === "agentMessage" && it.text);
        if (agentItem?.text) rawText = String(agentItem.text).trim();
      }
      if (!rawText) {
        throw new Error(`${item.provider} 返回空内容`);
      }

      return {
        rawText,
        ttftMs,
        durationMs: Date.now() - startedAt,
        usage,
      };
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      unsubscribe();
      if (threadId) {
        await this.#hub.archiveThreads?.([threadId], true).catch(() => {});
      }
      const providerInst = (rawId && item?.provider) ? this.#hub.getProvider?.(item.provider) : null;
      if ((item.provider === "qoder" || item.provider === "zcode" || providerInst?.isGenericAcp) && rawId) {
        await providerInst?.closeThreadClient?.(rawId).catch(() => {});
      }
    }
  }

  async close() {
    this.#closed = true;
    for (const entry of this.#activeRuns.values()) {
      try {
        entry.controller.abort(new Error("服务已关闭"));
      } catch {}
    }
    this.#activeRuns.clear();
    await this.#writes.catch(() => {});
  }
}
