import { t } from "./i18n.js";
import { apiGet, apiPost, apiRequest } from "./api-client.js?v=20261203v";
import { captureSubtreeUiState, restoreSubtreeUiState } from "./dom-preserve.js?v=20261119preserve";
import { iconSvg, providerIconSvg } from "./icons.js?v=20261204c";
import { escapeHtml } from "./markdown.js?v=20261204c";
import {
  CLIENT_FALLBACK_MODELS,
  pickDefaultModelForProvider,
  profileHealthVisualMeta,
  providerDisplayName,
  resolveDistinctProfileChipText,
  resolveModelsForProvider,
  sortProfilesByAvailability,
} from "./instance-switcher.js?v=20261203u";

export const CANONICAL_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]);

export const IQ_BENCH_EFFORTS = Object.freeze([
  { value: "", label: "模型默认", shortLabel: "默认" },
  { value: "low", label: "低思考", shortLabel: "低" },
  { value: "medium", label: "中思考", shortLabel: "中" },
  { value: "high", label: "高思考", shortLabel: "高" },
  { value: "xhigh", label: "超高思考", shortLabel: "超高" },
  { value: "max", label: "最高思考", shortLabel: "最高" },
  { value: "ultra", label: "极限思考", shortLabel: "极限" },
]);

const EFFORT_META_BY_VALUE = new Map(IQ_BENCH_EFFORTS.map((item) => [item.value, item]));

export function normalizeEffortValue(raw = "") {
  if (!raw) return "";
  if (typeof raw === "object") {
    return normalizeEffortValue(raw.reasoningEffort ?? raw.id ?? raw.value ?? "");
  }
  const clean = String(raw).trim().toLowerCase();
  return clean === "[object object]" ? "" : clean;
}

export function resolveModelSupportedEfforts(modelObj = null) {
  const rawList = Array.isArray(modelObj?.supportedReasoningEfforts) ? modelObj.supportedReasoningEfforts : [];
  const unique = [...new Set(rawList.map(normalizeEffortValue).filter(Boolean))];
  unique.sort((a, b) => {
    const ia = CANONICAL_EFFORTS.indexOf(a);
    const ib = CANONICAL_EFFORTS.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  return unique;
}

export function clampEffortForModel(effort = "", modelObj = null) {
  const clean = normalizeEffortValue(effort);
  if (!clean) return "";
  const supported = resolveModelSupportedEfforts(modelObj);
  if (!supported.length) return "";
  if (supported.includes(clean)) return clean;
  const targetIdx = CANONICAL_EFFORTS.indexOf(clean);
  if (targetIdx < 0) return supported[0];
  let best = supported[0];
  let bestDist = Infinity;
  for (const cand of supported) {
    const candIdx = CANONICAL_EFFORTS.indexOf(cand);
    const dist = candIdx >= 0 ? Math.abs(candIdx - targetIdx) : 99;
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

export function formatEffortLabel(effort = "", { compact = false } = {}) {
  const clean = normalizeEffortValue(effort);
  const meta = EFFORT_META_BY_VALUE.get(clean);
  if (meta) return compact ? meta.shortLabel : meta.label;
  return clean || (compact ? "默认" : "模型默认");
}

export function resolveItemEffortDisplay(item = {}, { compact = false } = {}) {
  const explicit = normalizeEffortValue(item?.effort || "");
  const effective = normalizeEffortValue(item?.effectiveEffort || "");
  if (explicit) {
    const label = formatEffortLabel(explicit, { compact });
    return {
      label,
      isDefault: false,
      title: `指定思考程度：${formatEffortLabel(explicit)}`,
    };
  }
  if (effective) {
    const effLabel = formatEffortLabel(effective, { compact });
    return {
      label: `默认·${effLabel}`,
      isDefault: true,
      title: `模型默认思考程度（实际生效：${formatEffortLabel(effective)}）`,
    };
  }
  return {
    label: compact ? "默认" : "默认思考",
    isDefault: true,
    title: "按模型/实例默认思考程度运行",
  };
}

export function buildBaseModelKey(target = {}) {
  const provider = String(target.provider || "").trim().toLowerCase();
  const profileId = String(target.profileId || "default").trim() || "default";
  const model = String(target.model || "").trim();
  return `${provider}::${profileId}::${model}`;
}

export function buildTargetKey(target = {}) {
  const effort = normalizeEffortValue(target.effort || "");
  return `${buildBaseModelKey(target)}::${effort}`;
}

export function updateTargetEffort(selectedTargets = [], targetKey = "", nextEffort = "") {
  const list = Array.isArray(selectedTargets) ? [...selectedTargets] : [];
  const idx = list.findIndex((item) => buildTargetKey(item) === targetKey);
  if (idx < 0) return list;
  const cleanEffort = normalizeEffortValue(nextEffort);
  const updated = { ...list[idx], effort: cleanEffort };
  const nextKey = buildTargetKey(updated);
  if (nextKey !== targetKey && list.some((item, i) => i !== idx && buildTargetKey(item) === nextKey)) {
    return list;
  }
  list[idx] = updated;
  return list;
}

export function duplicateTargetWithNextEffort(
  selectedTargets = [],
  targetKey = "",
  supportedEfforts = [],
  { maxTargets = 16 } = {},
) {
  const list = Array.isArray(selectedTargets) ? [...selectedTargets] : [];
  if (list.length >= maxTargets) return list;
  const idx = list.findIndex((item) => buildTargetKey(item) === targetKey);
  if (idx < 0) return list;
  const src = list[idx];
  const baseKey = buildBaseModelKey(src);
  const used = new Set(
    list.filter((item) => buildBaseModelKey(item) === baseKey).map((item) => normalizeEffortValue(item.effort)),
  );
  const normalizedSupported = [...new Set((supportedEfforts || []).map(normalizeEffortValue).filter(Boolean))];
  const contrastOrder = ["xhigh", "low", "high", "max", "medium", "ultra"];
  const candidates = [
    ...contrastOrder.filter((e) => normalizedSupported.includes(e)),
    ...normalizedSupported,
  ];
  const nextEffort = candidates.find((e) => !used.has(e));
  if (!nextEffort) return list;
  const clone = { ...src, effort: nextEffort };
  list.splice(idx + 1, 0, clone);
  return list;
}

export function formatBenchDuration(ms = 0) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "0.0s";
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

export function formatByteSize(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function toggleTargetSelection(selectedTargets = [], candidate = null, { maxTargets = 16 } = {}) {
  const list = Array.isArray(selectedTargets) ? [...selectedTargets] : [];
  if (!candidate || !candidate.provider || !candidate.model) return list;
  const normalized = {
    provider: String(candidate.provider).trim().toLowerCase(),
    profileId: String(candidate.profileId || "default").trim() || "default",
    profileLabel: String(candidate.profileLabel || candidate.profileId || "default").trim(),
    model: String(candidate.model).trim(),
    displayName: String(candidate.displayName || candidate.model).trim(),
    effort: String(candidate.effort || "").trim(),
  };
  const key = buildTargetKey(normalized);
  const existingIdx = list.findIndex((item) => buildTargetKey(item) === key);
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
    return list;
  }
  if (list.length >= maxTargets) return list;
  list.push(normalized);
  return list;
}

export function resolveProfileModelsList(profile, modelsByProfileKey = {}, modelsByProvider = {}) {
  const provider = String(profile?.provider || "").trim().toLowerCase();
  const profileId = String(profile?.id || "default").trim() || "default";
  const key = profile?.key || `${provider}:${profileId}`;
  const perProfile = Array.isArray(modelsByProfileKey?.[key]) ? modelsByProfileKey[key] : null;
  if (perProfile?.length) return perProfile;
  const resolved = resolveModelsForProvider(modelsByProvider, [], provider);
  if (resolved?.length) return resolved;
  return CLIENT_FALLBACK_MODELS[provider] || [];
}

export function isHeavyPlanningModel(modelOrId = "", displayName = "") {
  const id = typeof modelOrId === "object" && modelOrId
    ? String(modelOrId.id || modelOrId.model || "").trim()
    : String(modelOrId || "").trim();
  const label = typeof modelOrId === "object" && modelOrId
    ? String(modelOrId.displayName || displayName || "").trim()
    : String(displayName || "").trim();
  const combined = `${id} ${label}`.toLowerCase();
  if (!combined.trim()) return false;
  if (combined.includes("orchestrator")) return true;
  return /(?:^|[-_\s/])(?:orchestrator|planner|deep[-_\s]?research|deep[-_\s]?think|o1-pro|o3-pro)(?:$|[-_\s/(])/.test(combined);
}

export function pickIqBenchDefaultModelForProvider(models = [], provider = "") {
  const safeList = Array.isArray(models) ? models.filter(Boolean) : [];
  if (String(provider || "").trim().toLowerCase() === "antigravity" && safeList.length > 0) {
    const preferredIds = [
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-4-argon",
      "gemini-4-hydrogen",
    ];
    for (const id of preferredIds) {
      const hit = safeList.find((m) => String(m.id || m.model || "").trim().toLowerCase() === id);
      if (hit) return hit;
    }
    const nonOrchestrator = safeList.find((m) => {
      const id = String(m.id || m.model || "").trim().toLowerCase();
      return !isHeavyPlanningModel(m) && (id.startsWith("gemini-4") || id.includes("gemini"));
    });
    if (nonOrchestrator) return nonOrchestrator;
  }
  const picked = pickDefaultModelForProvider(safeList, provider) || safeList[0] || null;
  if (picked && isHeavyPlanningModel(picked)) {
    const directAlt = safeList.find((m) => !isHeavyPlanningModel(m));
    if (directAlt) return directAlt;
  }
  return picked;
}

export function resolveNextAddableEffort(
  existingKeysSet = new Set(),
  draftTargets = [],
  baseTarget = {},
  supportedEfforts = [],
) {
  const existing = existingKeysSet instanceof Set ? existingKeysSet : new Set(existingKeysSet || []);
  const draftKeys = new Set((Array.isArray(draftTargets) ? draftTargets : []).map((tItem) => buildTargetKey(tItem)));
  const isTaken = (eff) => {
    const k = buildTargetKey({ ...baseTarget, effort: eff });
    return existing.has(k) || draftKeys.has(k);
  };
  if (!isTaken("")) return "";
  const normalizedSupported = [...new Set((supportedEfforts || []).map(normalizeEffortValue).filter(Boolean))];
  const contrastOrder = ["xhigh", "low", "high", "medium", "max", "ultra"];
  const candidates = [
    ...contrastOrder.filter((e) => normalizedSupported.includes(e)),
    ...normalizedSupported,
  ];
  return candidates.find((e) => !isTaken(e)) ?? null;
}

export function selectFlagshipTargets(
  profiles = [],
  modelsByProfileKey = {},
  modelsByProvider = {},
  visibleProfileKeys = null,
  { limit = 6, defaultEffort = "" } = {},
) {
  const safeProfiles = Array.isArray(profiles) ? profiles : [];
  const available = sortProfilesByAvailability(safeProfiles).filter((p) => {
    const meta = profileHealthVisualMeta(p);
    return meta.available && p?.installed !== false && !p?.health?.disabled;
  });
  const pool = available.length ? available : safeProfiles.filter((p) => p?.installed !== false && !p?.health?.disabled);
  const visibleSet = visibleProfileKeys instanceof Set
    ? visibleProfileKeys
    : (Array.isArray(visibleProfileKeys) && visibleProfileKeys.length ? new Set(visibleProfileKeys) : null);

  let prioritized = pool;
  if (visibleSet && visibleSet.size > 0) {
    const matched = pool.filter((p) => visibleSet.has(p.key || `${p.provider}:${p.id}`));
    if (matched.length) prioritized = matched;
  }

  const picked = [];
  const seenKeys = new Set();
  for (const profile of prioritized) {
    if (picked.length >= limit) break;
    const provider = String(profile.provider || "").trim().toLowerCase();
    const profileId = String(profile.id || "default").trim() || "default";
    const models = resolveProfileModelsList(profile, modelsByProfileKey, modelsByProvider)
      .map((m) => (m && !m.provider ? { ...m, provider } : m));
    const chosen = pickIqBenchDefaultModelForProvider(models, provider) || models[0];
    const modelId = chosen?.id || chosen?.model || "";
    if (!modelId) continue;
    const target = {
      provider,
      profileId,
      profileLabel: resolveDistinctProfileChipText(profile, prioritized.filter((p) => p.provider === provider)),
      model: modelId,
      displayName: chosen?.displayName || chosen?.model || modelId,
      effort: clampEffortForModel(defaultEffort, chosen),
    };
    const key = buildTargetKey(target);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    picked.push(target);
  }
  return picked;
}

/**
 * Generates an isolated, zero-script HTML document for safely rendering
 * LLM-generated animated SVGs inside `<iframe sandbox="">`.
 */
export function buildSvgSandboxDoc(svgCode = "", { backdrop = "dark", paused = false } = {}) {
  const cleanSvg = String(svgCode || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "");

  const bgCss = backdrop === "light"
    ? "background: #f8fafc; color: #0f172a;"
    : backdrop === "grid"
      ? [
          "background-color: #141b26;",
          "background-image: linear-gradient(45deg, rgba(255,255,255,0.045) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.045) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.045) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.045) 75%);",
          "background-size: 20px 20px;",
          "background-position: 0 0, 0 10px, 10px -10px, -10px 0;",
        ].join(" ")
      : "background: radial-gradient(circle at 50% 35%, #121a28 0%, #090d14 100%); color: #e2e8f0;";

  const pauseCss = paused
    ? "*, *::before, *::after { animation-play-state: paused !important; transition: none !important; }"
    : "";

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    ${bgCss}
  }
  svg {
    max-width: 100%;
    max-height: 100%;
    width: 100%;
    height: 100%;
    display: block;
  }
  ${pauseCss}
</style>
</head>
<body>${cleanSvg}</body>
</html>`;
}

export function resolveRunPreviewSvg(run = null) {
  const direct = String(run?.previewSvg || "").trim();
  if (direct) return direct;
  const items = Array.isArray(run?.items) ? run.items : [];
  for (const item of items) {
    const svg = String(item?.svg || "").trim();
    if (item?.status === "completed" && item?.metrics?.svgStatus === "ok" && svg) {
      return svg;
    }
  }
  for (const item of items) {
    const svg = String(item?.svg || "").trim();
    if (svg) return svg;
  }
  return "";
}

function difficultyStars(level = 3) {
  const n = Math.max(1, Math.min(5, Math.round(Number(level) || 3)));
  return "★".repeat(n) + "☆".repeat(5 - n);
}

function formatHistoryTime(ts = 0) {
  const n = Number(ts) || 0;
  if (!n) return "";
  try {
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}

function statusBadgeMeta(item = {}) {
  switch (item.status) {
    case "queued":
      return { cls: "is-queued", text: "排队中" };
    case "running":
      return { cls: "is-running", text: "生成中" };
    case "completed":
      if (item.metrics?.svgStatus === "ok") return { cls: "is-completed", text: "已完成" };
      if (item.metrics?.svgStatus === "truncated") return { cls: "is-failed", text: "标签截断" };
      return { cls: "is-failed", text: "未输出 SVG" };
    case "cancelled":
      return { cls: "is-cancelled", text: "已取消" };
    default:
      return { cls: "is-failed", text: "失败" };
  }
}

function escapeAttrSafe(value = "") {
  return escapeHtml(String(value ?? ""));
}

function cssAttrEscape(value = "") {
  return String(value ?? "").replace(/["\\]/g, "\\$&");
}

async function copyTextFallback(text, hostEl = null) {
  const value = String(text ?? "");
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fallback to hidden textarea inside active dialog/root container.
    }
  }
  if (typeof document === "undefined") {
    throw new Error("Clipboard API unavailable");
  }
  const container = hostEl || document.body;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;";
  container.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    if (!ok) {
      throw new Error("Clipboard copy command rejected");
    }
  } finally {
    textarea.remove();
  }
}

function downloadTextFile(filename, content, mime = "image/svg+xml;charset=utf-8") {
  if (typeof document === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function createIqBenchController({
  dialogEl = null,
  rootEl = null,
  getProfiles = () => [],
  getVisibleProfileKeys = () => [],
  getModelsByProvider = () => ({}),
  onToast = () => {},
} = {}) {
  const state = {
    open: false,
    loading: false,
    launching: false,
    view: "setup", // "setup" | "arena" | "history"
    catalog: null,
    catalogError: "",
    runs: [],
    activeRun: null,
    categoryFilter: "all",
    selectedPromptId: "pelican-bicycle",
    customMode: false,
    promptTitleDraft: "",
    promptTextDraft: "",
    promptEditorOpen: false,
    selectedTargets: [],
    selectedEffort: "",
    blindMode: false,
    expandedOverflowProfiles: new Set(),
    backdrop: "dark", // "dark" | "light" | "grid"
    paused: false,
    columns: "auto", // "auto" | "2" | "3"
    lightboxItemId: "",
    lightboxTab: "judge", // "judge" | "svg" | "raw"
    shareModalOpen: false,
    shareLoading: false,
    shareError: "",
    shareHideProfiles: true,
    recordModalOpen: false,
    recordPhase: "idle", // "idle" | "recording" | "done" | "error"
    recordDurationSec: 8,
    recordHideProfiles: true,
    recordElapsedSec: 0,
    recordStatusText: "",
    recordError: "",
    recordPreviewUrl: "",
    recordDownloadName: "",
    addModelsModalOpen: false,
    addModelsSubmitting: false,
    addModelsError: "",
    addDraftTargets: [],
    swapItemId: "",
    swapDraftTarget: null,
    swapSubmitting: false,
    swapError: "",
    liveTimer: null,
    noteSaveTimer: null,
    copyFeedbackTimers: new Map(),
  };

  let activeRecordStream = null;
  let activeMediaRecorder = null;
  let activeRecordTimer = null;
  let activeRecordChunks = [];
  let activeRecordAborted = false;

  function getScopedProfiles() {
    const catProfiles = state.catalog?.profiles;
    return Array.isArray(catProfiles) && catProfiles.length ? catProfiles : (getProfiles() || []);
  }

  function resolveDistinctProfileName(profile, allProfiles) {
    const sameProv = allProfiles.filter((p) => p.provider === profile.provider);
    return resolveDistinctProfileChipText(profile, sameProv);
  }

  function isBlindHidden(run = state.activeRun) {
    return Boolean(run?.blindMode && !run?.blindRevealed);
  }

  function orderedRunItems(run = state.activeRun) {
    const items = Array.isArray(run?.items) ? [...run.items] : [];
    if (!run?.blindMode) return items;
    return items.sort((a, b) => String(a?.blindLabel || "").localeCompare(String(b?.blindLabel || "")));
  }

  function findModelForTarget(target = {}) {
    const provider = String(target.provider || "").trim().toLowerCase();
    const profileId = String(target.profileId || "default").trim() || "default";
    const modelId = String(target.model || "").trim();
    if (!provider || !modelId) return null;
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    const list = resolveProfileModelsList({ provider, id: profileId, key: `${provider}:${profileId}` }, byKey, byProv);
    return list.find((m) => m && (m.id === modelId || m.model === modelId)) || null;
  }

  function findDirectReplacementForTarget(target = {}) {
    const provider = String(target.provider || "").trim().toLowerCase();
    const profileId = String(target.profileId || "default").trim() || "default";
    if (!provider) return null;
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    const models = resolveProfileModelsList(
      { provider, id: profileId, key: `${provider}:${profileId}` },
      byKey,
      byProv,
    ).map((m) => (m && !m.provider ? { ...m, provider } : m));
    const directModels = models.filter((m) => !isHeavyPlanningModel(m));
    const chosen = directModels.length
      ? pickIqBenchDefaultModelForProvider(directModels, provider)
      : null;
    if (!chosen) return null;
    const modelId = String(chosen.id || chosen.model || "").trim();
    if (!modelId) return null;
    return {
      provider,
      profileId,
      profileLabel: String(target.profileLabel || profileId).trim() || profileId,
      model: modelId,
      displayName: String(chosen.displayName || chosen.model || modelId).trim() || modelId,
      effort: clampEffortForModel(target.effort || "", chosen),
    };
  }

  function renderHeavyWarningBarHtml(targets = [], context = "setup", { excludedKeys = null } = {}) {
    const heavyTargets = (Array.isArray(targets) ? targets : []).filter(
      (tItem) => tItem && isHeavyPlanningModel(tItem.model, tItem.displayName),
    );
    if (!heavyTargets.length) return "";
    const canReplaceAny = heavyTargets.some((tItem) => {
      const alt = findDirectReplacementForTarget(tItem);
      if (!alt) return false;
      if (excludedKeys instanceof Set && excludedKeys.has(buildTargetKey(alt))) {
        const supported = resolveModelSupportedEfforts(findModelForTarget(alt));
        return resolveNextAddableEffort(excludedKeys, [], alt, supported) !== null;
      }
      return true;
    });
    return `
      <div class="iq-heavy-warning-bar">
        <span>${iconSvg("warning", { size: 13 })}<span>已选重型规划模型（${escapeHtml(heavyTargets.map((tItem) => tItem.displayName || tItem.model).join("、"))}）：单题 SVG 测智易深度思考耗尽 10 分钟超时，建议改用直控模型。</span></span>
        ${canReplaceAny ? `<button type="button" class="iq-mini-btn" data-iq-replace-heavy="${escapeAttrSafe(context)}">一键换直控模型</button>` : ""}
      </div>
    `;
  }

  function ensureRunningStopButton() {
    if (!rootEl || state.activeRun?.status !== "running") return;
    const controls = rootEl.querySelector(".iq-arena-controls");
    if (controls && !controls.querySelector("[data-iq-cancel-run]")) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn-danger btn-xs";
      cancelBtn.setAttribute("data-iq-cancel-run", "");
      cancelBtn.innerHTML = `${iconSvg("stop", { size: 11 })}<span>停止全部</span>`;
      const shareBtn = controls.querySelector("[data-iq-open-share]");
      if (shareBtn && shareBtn.parentElement === controls) {
        controls.insertBefore(cancelBtn, shareBtn);
      } else {
        controls.appendChild(cancelBtn);
      }
    }
  }

  function formatContestantName(item, run = state.activeRun) {
    if (isBlindHidden(run)) {
      return {
        primary: item.blindLabel || "匿名参赛者",
        secondary: "盲测隐匿身份 · 评分后揭晓",
        provider: "",
        effortLabel: "",
        effortIsDefault: false,
        effortTitle: "",
      };
    }
    const provName = providerDisplayName(item.provider);
    const effortInfo = resolveItemEffortDisplay(item, { compact: false });
    return {
      primary: item.displayName || item.model,
      secondary: `${provName} · ${item.profileLabel || item.profileId}`,
      provider: item.provider,
      effortLabel: effortInfo.label,
      effortIsDefault: effortInfo.isDefault,
      effortTitle: effortInfo.title,
    };
  }

  function currentPreset() {
    const prompts = state.catalog?.prompts || [];
    return prompts.find((p) => p.id === state.selectedPromptId) || prompts[0] || null;
  }

  function resolveRunPromptMeta(run) {
    const matched = run?.promptId
      ? (state.catalog?.prompts || []).find((p) => p.id === run.promptId) || null
      : null;
    return {
      origin: run?.promptOrigin || matched?.origin || "",
      difficulty: Number(run?.promptDifficulty || matched?.difficulty) || 0,
      summary: String(run?.promptSummary || matched?.summary || "").trim(),
      promptText: String(run?.promptText || matched?.prompt || "").trim(),
    };
  }

  function syncDraftFromPreset(preset) {
    if (!preset) return;
    state.selectedPromptId = preset.id;
    state.customMode = false;
    state.promptTitleDraft = preset.title;
    state.promptTextDraft = preset.prompt;
  }

  function ensureInitialTargets() {
    if (state.selectedTargets.length) return;
    const profiles = getScopedProfiles();
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    state.selectedTargets = selectFlagshipTargets(profiles, byKey, byProv, getVisibleProfileKeys());
  }

  function stopLiveTimer() {
    if (state.liveTimer) {
      clearInterval(state.liveTimer);
      state.liveTimer = null;
    }
  }

  function syncLiveTimer() {
    const hasRunning = Boolean(
      state.open
      && state.view === "arena"
      && state.activeRun?.items?.some((item) => item.status === "running"),
    );
    if (!hasRunning) {
      stopLiveTimer();
      return;
    }
    if (state.liveTimer) return;
    state.liveTimer = setInterval(() => {
      if (!state.open || state.view !== "arena" || !state.activeRun) {
        stopLiveTimer();
        return;
      }
      const now = Date.now();
      for (const item of state.activeRun.items || []) {
        if (item.status !== "running" || !item.startedAt) continue;
        const card = rootEl?.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"]`);
        if (!card) continue;
        const elapsed = Math.max(item.durationMs || 0, now - item.startedAt);
        const timerEl = card.querySelector("[data-iq-live-elapsed]");
        if (timerEl) {
          timerEl.textContent = formatBenchDuration(elapsed);
        }
      }
    }, 500);
  }

  function renderHeaderHtml() {
    const runCount = state.runs?.length || 0;
    const activeRun = state.activeRun;
    const isRunning = activeRun?.status === "running";
    const doneCount = activeRun
      ? (activeRun.items || []).filter((i) => !["queued", "running"].includes(i.status)).length
      : 0;
    const totalCount = activeRun?.items?.length || 0;

    return `
      <div class="iq-bench-header">
        <div class="iq-bench-brand">
          <span class="iq-bench-logo">${iconSvg("sparkles", { size: 18 })}</span>
          <div class="iq-bench-title-wrap">
            <h3>
              <span>${escapeHtml(t("SVG 测智实验室"))}</span>
              <span class="iq-bench-beta-pill">${escapeHtml(t("空间 · 物理 · 动效"))}</span>
            </h3>
            <p class="iq-bench-subtitle">${escapeHtml(t("网上经典防背题 / 防降智 SVG 动画题库 · 支持多实例多模型同台横评"))}</p>
          </div>
        </div>
        <div class="iq-bench-header-right">
          <div class="iq-bench-tabs" role="tablist">
            <button type="button" class="iq-bench-tab ${state.view === "setup" ? "is-active" : ""}" data-iq-view="setup">
              <span>${escapeHtml(t("出题 & 选模型"))}</span>
              <span class="iq-tab-badge" data-iq-setup-count>${state.selectedTargets.length}</span>
            </button>
            <button type="button" class="iq-bench-tab ${state.view === "arena" ? "is-active" : ""}" data-iq-view="arena" ${activeRun ? "" : "disabled"}>
              <span>${escapeHtml(t("同台对比"))}</span>
              ${activeRun ? `<span class="iq-tab-badge ${isRunning ? "is-live" : ""}" data-iq-run-progress>${doneCount}/${totalCount}</span>` : ""}
            </button>
            <button type="button" class="iq-bench-tab ${state.view === "history" ? "is-active" : ""}" data-iq-view="history">
              <span>${escapeHtml(t("历史记录"))}</span>
              <span class="iq-tab-badge">${runCount}</span>
            </button>
          </div>
          <button type="button" class="icon-btn" data-iq-close aria-label="关闭">${iconSvg("close", { size: 15 })}</button>
        </div>
      </div>
    `;
  }

  function resolveSetupContext() {
    const categories = state.catalog?.categories || [];
    const prompts = state.catalog?.prompts || [];
    const filteredPrompts = state.categoryFilter === "all"
      ? prompts
      : prompts.filter((p) => p.category === state.categoryFilter);
    const preset = currentPreset();
    const profiles = sortProfilesByAvailability(getScopedProfiles());
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    const selectedByBaseKey = new Map();
    for (const target of state.selectedTargets) {
      const bKey = buildBaseModelKey(target);
      if (!selectedByBaseKey.has(bKey)) selectedByBaseKey.set(bKey, []);
      selectedByBaseKey.get(bKey).push(target);
    }
    return { categories, prompts, filteredPrompts, preset, profiles, byKey, byProv, selectedByBaseKey };
  }

  function renderSetupCatPillsInnerHtml(categories = []) {
    return `
      ${categories.map((cat) => `
        <button type="button" class="iq-pill-btn ${!state.customMode && state.categoryFilter === cat.id ? "is-active" : ""}" data-iq-cat="${escapeAttrSafe(cat.id)}">${escapeHtml(cat.label)}</button>
      `).join("")}
      <button type="button" class="iq-pill-btn ${state.customMode ? "is-active" : ""}" data-iq-custom-mode="1">自定义题</button>
    `;
  }

  function renderSetupPromptListInnerHtml(prompts = [], filteredPrompts = []) {
    if (state.customMode) return "";
    if (state.catalogError && !prompts.length) {
      return `<div class="iq-error-banner" role="alert">
        ${iconSvg("warning", { size: 16 })}
        <div class="iq-error-banner-body">
          <div class="iq-error-banner-title">题库暂未加载</div>
          <div class="iq-error-banner-detail">${escapeHtml(state.catalogError)}</div>
        </div>
        <button type="button" class="iq-pill-btn" data-iq-reload-catalog>
          ${iconSvg("refresh", { size: 11 })}
          <span>重新加载</span>
        </button>
      </div>`;
    }
    const promptCardsHtml = filteredPrompts.map((p) => {
      const selected = !state.customMode && state.selectedPromptId === p.id;
      return `
        <button type="button" class="iq-prompt-card ${selected ? "is-selected" : ""}" data-iq-pick-prompt="${escapeAttrSafe(p.id)}">
          <div class="iq-prompt-card-top">
            <span class="iq-prompt-origin">${escapeHtml(p.origin)}</span>
            <span class="iq-diff-stars" title="难度 ${p.difficulty}/5">${difficultyStars(p.difficulty)}</span>
          </div>
          <div class="iq-prompt-card-title">${escapeHtml(p.title)}</div>
          <div class="iq-prompt-card-desc">${escapeHtml(p.summary)}</div>
        </button>
      `;
    }).join("");
    return `<div class="iq-prompt-grid">${promptCardsHtml}</div>`;
  }

  function renderSetupPromptPreviewInnerHtml(preset) {
    if (!state.customMode && !preset) return "";
    const checklistItems = state.customMode
      ? ["图形主体清晰且构图完整", "动画流畅无报错", "空间位置逻辑自洽", "代码闭合无语法错漏"]
      : (preset?.checklist || []);
    return `<div class="iq-prompt-preview-box">
      <div class="iq-section-head">
        <strong style="font-size:12.5px;">${state.customMode ? "自定义命题配置" : escapeHtml(preset?.title || "")}</strong>
        ${state.customMode ? "" : `
          <button type="button" class="iq-pill-btn" data-iq-toggle-prompt-edit>
            ${iconSvg("edit", { size: 11 })}
            <span>${state.promptEditorOpen ? "收起题干编辑" : "微调题干"}</span>
          </button>
        `}
      </div>
      ${(!state.customMode && preset?.summary) ? `<p class="iq-prompt-brief-summary">${escapeHtml(preset.summary)}</p>` : ""}
      ${checklistItems.length ? `
        <ul class="iq-checklist-mini">
          ${checklistItems.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}
        </ul>
      ` : ""}
      ${(state.customMode || state.promptEditorOpen) ? `
        <input
          type="text"
          class="iq-prompt-title-input"
          id="iqCustomTitleInput"
          value="${escapeAttrSafe(state.promptTitleDraft)}"
          placeholder="题目名称（例如：机械章鱼弹钢琴 SVG）"
          data-no-i18n
        />
        <textarea
          id="iqPromptTextArea"
          class="iq-prompt-textarea"
          placeholder="输入你希望各模型同时绘制的 SVG 动画描述，系统会自动附加禁止调工具与纯 SVG 输出约束…"
          data-no-i18n
        >${escapeHtml(state.promptTextDraft)}</textarea>
      ` : (String(state.promptTextDraft || "").trim() ? `
        <details class="iq-prompt-raw-details">
          <summary>查看发给模型的完整出题要求（Prompt 原文）</summary>
          <pre class="iq-prompt-raw-pre" data-no-i18n>${escapeHtml(state.promptTextDraft)}</pre>
        </details>
      ` : "")}
    </div>`;
  }

  function renderSetupMatrixToolbarInnerHtml() {
    return `
      <div class="iq-effort-bar">
        <span class="iq-effort-label">思考程度</span>
        <div class="iq-effort-pills" role="group" aria-label="全局思考程度">
          ${IQ_BENCH_EFFORTS.map((opt) => `
            <button
              type="button"
              class="iq-pill-btn iq-effort-pill ${state.selectedEffort === opt.value ? "is-active" : ""}"
              data-iq-global-effort="${escapeAttrSafe(opt.value)}"
              title="批量设置已选模型思考程度为：${escapeAttrSafe(opt.label)}（自动适配各模型支持上限）"
            >${escapeHtml(opt.shortLabel)}</button>
          `).join("")}
        </div>
      </div>
      <button type="button" class="iq-blind-toggle ${state.blindMode ? "is-on" : ""}" data-iq-toggle-blind>
        ${iconSvg(state.blindMode ? "eye-off" : "eye", { size: 12 })}
        <span>${state.blindMode ? "盲测模式：隐藏模型名" : "明牌模式"}</span>
      </button>
    `;
  }

  function renderSetupSelectedChipsInnerHtml(selectedByBaseKey) {
    if (!state.selectedTargets.length) {
      return `<span class="iq-launch-sub">请从下方 Agent 实例中勾选至少一个模型（支持同一实例选多个模型，也可为同模型追加不同思考程度对比）</span>`;
    }
    return state.selectedTargets.map((target) => {
      const tKey = buildTargetKey(target);
      const bKey = buildBaseModelKey(target);
      const modelObj = findModelForTarget(target);
      const supported = resolveModelSupportedEfforts(modelObj);
      const curEffort = normalizeEffortValue(target.effort);
      const effortChoices = curEffort && !supported.includes(curEffort)
        ? [...supported, curEffort]
        : supported;
      const usedForBase = new Set(
        (selectedByBaseKey.get(bKey) || []).map((tItem) => normalizeEffortValue(tItem.effort)),
      );
      const canDupEffort = supported.length >= 2 && supported.some((e) => !usedForBase.has(e)) && state.selectedTargets.length < 16;

      const effortControlHtml = effortChoices.length
        ? `<select class="iq-chip-effort-select" data-iq-item-effort="${escapeAttrSafe(tKey)}" aria-label="模型思考程度" title="单独调整该模型的思考程度">
            <option value="" ${curEffort === "" ? "selected" : ""}>模型默认</option>
            ${effortChoices.map((e) => `
              <option value="${escapeAttrSafe(e)}" ${curEffort === e ? "selected" : ""}>${escapeHtml(formatEffortLabel(e))}</option>
            `).join("")}
          </select>`
        : `<span class="iq-chip-effort-fixed" title="该模型无独立思考程度选项">固定</span>`;

      const isHeavy = isHeavyPlanningModel(target.model, target.displayName);
      return `
        <span class="iq-selected-chip ${isHeavy ? "is-heavy-planner" : ""}" data-no-i18n>
          ${providerIconSvg(target.provider, { size: 11 })}
          <span>${escapeHtml(target.profileLabel)} · ${escapeHtml(target.displayName)}</span>
          ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
          ${effortControlHtml}
          ${canDupEffort ? `<button type="button" class="iq-chip-dup-btn" data-iq-dup-effort="${escapeAttrSafe(tKey)}" title="添加同模型另一思考程度进行对比">+强度</button>` : ""}
          <button type="button" class="iq-chip-remove-btn" data-iq-remove-target="${escapeAttrSafe(tKey)}" aria-label="移除">×</button>
        </span>
      `;
    }).join("");
  }

  function renderSetupProfileChipsInnerHtml(profile, allProfiles, selectedByBaseKey, byKey, byProv) {
    const provider = String(profile.provider || "").trim().toLowerCase();
    const profileId = String(profile.id || "default").trim() || "default";
    const profileKey = profile.key || `${provider}:${profileId}`;
    const distinctName = resolveDistinctProfileName(profile, allProfiles);
    const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
    const allModels = resolveProfileModelsList(profile, byKey, byProv);
    const mainModels = allModels.filter((m) => m?.section !== "overflow");
    const overflowModels = allModels.filter((m) => m?.section === "overflow");
    const orderedModels = [...mainModels, ...overflowModels];
    const isExpanded = state.expandedOverflowProfiles.has(profileKey);
    const visibleModels = isExpanded ? orderedModels : orderedModels.slice(0, 6);
    const hiddenCount = Math.max(0, orderedModels.length - visibleModels.length);

    const modelChipsHtml = visibleModels.map((m) => {
      const modelId = String(m.id || m.model || "").trim();
      const displayName = String(m.displayName || m.model || modelId).trim();
      const baseKey = buildBaseModelKey({ provider, profileId, model: modelId });
      const matchedTargets = selectedByBaseKey.get(baseKey) || [];
      const isSelected = matchedTargets.length > 0;
      const effortBadges = isSelected
        ? matchedTargets
            .map((tItem) => (tItem.effort ? formatEffortLabel(tItem.effort, { compact: true }) : "默认"))
            .filter((val, i, arr) => arr.indexOf(val) === i)
        : [];
      const showEffortTag = effortBadges.some((b) => b !== "默认") || matchedTargets.length > 1;
      const isHeavy = isHeavyPlanningModel(modelId, displayName);
      const chipTitle = isHeavy
        ? "重型规划模型：SVG 单题测智易深度思考超时，建议改选直控模型（如 Gemini 4 系列）"
        : "";
      return `
        <button
          type="button"
          class="iq-model-chip ${isSelected ? "is-selected" : ""} ${isHeavy ? "is-heavy-planner" : ""}"
          data-iq-toggle-model="1"
          data-provider="${escapeAttrSafe(provider)}"
          data-profile-id="${escapeAttrSafe(profileId)}"
          data-profile-label="${escapeAttrSafe(distinctName)}"
          data-model="${escapeAttrSafe(modelId)}"
          data-display-name="${escapeAttrSafe(displayName)}"
          ${chipTitle ? `title="${escapeAttrSafe(chipTitle)}"` : ""}
          ${unavailable ? "disabled" : ""}
          data-no-i18n
        >
          ${m.isDefault ? `<span class="iq-model-default-dot" title="默认模型"></span>` : ""}
          <span>${escapeHtml(displayName)}</span>
          ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
          ${showEffortTag ? `<span class="iq-model-effort-tag">${escapeHtml(effortBadges.join("/"))}</span>` : ""}
        </button>
      `;
    }).join("");

    return `
      ${modelChipsHtml || `<span class="iq-launch-sub">未获取到模型列表</span>`}
      ${hiddenCount > 0 ? `
        <button type="button" class="iq-pill-btn" data-iq-expand-models="${escapeAttrSafe(profileKey)}">+${hiddenCount} 更多</button>
      ` : ""}
      ${isExpanded && orderedModels.length > 6 ? `
        <button type="button" class="iq-pill-btn" data-iq-expand-models="${escapeAttrSafe(profileKey)}">收起</button>
      ` : ""}
    `;
  }

  function renderSetupProfileBoxHtml(profile, allProfiles, selectedByBaseKey, byKey, byProv) {
    const provider = String(profile.provider || "").trim().toLowerCase();
    const profileId = String(profile.id || "default").trim() || "default";
    const profileKey = profile.key || `${provider}:${profileId}`;
    const meta = profileHealthVisualMeta(profile);
    const distinctName = resolveDistinctProfileName(profile, allProfiles);
    const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
    const weeklyPct = profile?.quota?.secondary?.remainingPercent ?? profile?.quota?.primary?.remainingPercent;
    const quotaText = Number.isFinite(Number(weeklyPct)) ? `余 ${Math.round(Number(weeklyPct))}%` : "";
    const badgeCls = meta.status === "healthy" ? "is-healthy" : (meta.status === "cooldown" || meta.status === "needs_login" ? "is-cooldown" : (meta.available ? "" : "is-unavailable"));

    return `
      <div class="iq-profile-box ${unavailable ? "is-unavailable" : ""}" data-iq-profile-box="${escapeAttrSafe(profileKey)}">
        <div class="iq-profile-box-head">
          <div class="iq-profile-box-id">
            ${providerIconSvg(provider, { size: 14 })}
            <span class="iq-profile-box-name" data-no-i18n>${escapeHtml(distinctName)}</span>
            <span class="iq-profile-box-provider">${escapeHtml(providerDisplayName(provider))}</span>
          </div>
          <div class="iq-profile-meta-right">
            ${quotaText ? `<span class="iq-profile-box-provider">${escapeHtml(quotaText)}</span>` : ""}
            <span class="iq-health-badge ${badgeCls}">${escapeHtml(meta.badgeText)}</span>
          </div>
        </div>
        <div class="iq-model-chips">
          ${renderSetupProfileChipsInnerHtml(profile, allProfiles, selectedByBaseKey, byKey, byProv)}
        </div>
      </div>
    `;
  }

  function renderSetupLaunchBarInnerHtml() {
    return `
      <div class="iq-launch-summary">
        <strong>准备同台测智：${state.selectedTargets.length} 个参赛模型</strong>
        <span class="iq-launch-sub">全隔离只读沙箱直出 SVG，不污染用户历史会话列表，最高 4 路并发执行</span>
      </div>
      <div class="iq-matrix-actions">
        <button
          type="button"
          class="btn-primary btn-sm"
          data-iq-launch
          ${(!state.selectedTargets.length || !String(state.promptTextDraft || "").trim() || state.launching) ? "disabled" : ""}
        >
          ${iconSvg("sparkles", { size: 13 })}
          <span>${state.launching ? "正在启动测评…" : `开始同台测智 (${state.selectedTargets.length})`}</span>
        </button>
      </div>
    `;
  }

  function patchSetupSingleProfileBox(profileKey) {
    if (!rootEl || state.view !== "setup") return false;
    const { profiles, byKey, byProv, selectedByBaseKey } = resolveSetupContext();
    const profile = profiles.find((p) => (p.key || `${String(p.provider || "").trim().toLowerCase()}:${String(p.id || "default").trim() || "default"}`) === profileKey);
    const chipsEl = rootEl.querySelector(`#iqSetupProfileMatrix .iq-profile-box[data-iq-profile-box="${cssAttrEscape(profileKey)}"] .iq-model-chips`);
    if (!profile || !chipsEl) {
      renderAll();
      return true;
    }
    chipsEl.innerHTML = renderSetupProfileChipsInnerHtml(profile, profiles, selectedByBaseKey, byKey, byProv);
    return true;
  }

  function patchSetupModelSelection() {
    if (!rootEl || state.view !== "setup") return false;
    const matrixEl = rootEl.querySelector("#iqSetupProfileMatrix");
    const trayEl = rootEl.querySelector("#iqSetupSelectedTray");
    const toolbarEl = rootEl.querySelector("#iqSetupMatrixToolbar");
    const warnEl = rootEl.querySelector("#iqSetupHeavyWarning");
    const launchEl = rootEl.querySelector("#iqSetupLaunchBar");
    if (!matrixEl || !trayEl || !toolbarEl || !launchEl) {
      renderAll();
      return true;
    }
    const { profiles, byKey, byProv, selectedByBaseKey } = resolveSetupContext();
    const countBadge = rootEl.querySelector("[data-iq-setup-count]");
    if (countBadge) countBadge.textContent = String(state.selectedTargets.length);
    toolbarEl.innerHTML = renderSetupMatrixToolbarInnerHtml();
    trayEl.innerHTML = renderSetupSelectedChipsInnerHtml(selectedByBaseKey);
    if (warnEl) warnEl.innerHTML = renderHeavyWarningBarHtml(state.selectedTargets, "setup");
    launchEl.innerHTML = renderSetupLaunchBarInnerHtml();

    for (const profile of profiles) {
      const pk = profile.key || `${String(profile.provider || "").trim().toLowerCase()}:${String(profile.id || "default").trim() || "default"}`;
      const chipsEl = matrixEl.querySelector(`.iq-profile-box[data-iq-profile-box="${cssAttrEscape(pk)}"] .iq-model-chips`);
      if (chipsEl) {
        chipsEl.innerHTML = renderSetupProfileChipsInnerHtml(profile, profiles, selectedByBaseKey, byKey, byProv);
      }
    }
    return true;
  }

  function patchSetupPromptSelection() {
    if (!rootEl || state.view !== "setup") return false;
    const previewWrap = rootEl.querySelector("#iqSetupPromptPreviewWrap");
    const launchEl = rootEl.querySelector("#iqSetupLaunchBar");
    const listWrap = rootEl.querySelector("#iqSetupPromptListWrap");
    if (!previewWrap || !launchEl || !listWrap) {
      renderAll();
      return true;
    }
    for (const card of listWrap.querySelectorAll(".iq-prompt-card[data-iq-pick-prompt]")) {
      card.classList.toggle("is-selected", !state.customMode && card.dataset.iqPickPrompt === state.selectedPromptId);
    }
    const snap = captureSubtreeUiState(previewWrap);
    previewWrap.innerHTML = renderSetupPromptPreviewInnerHtml(currentPreset());
    restoreSubtreeUiState(previewWrap, snap, { restoreFocus: true });
    launchEl.innerHTML = renderSetupLaunchBarInnerHtml();
    return true;
  }

  function patchSetupCategorySection() {
    if (!rootEl || state.view !== "setup") return false;
    const pillsEl = rootEl.querySelector("#iqSetupCatPills");
    const listWrap = rootEl.querySelector("#iqSetupPromptListWrap");
    const previewWrap = rootEl.querySelector("#iqSetupPromptPreviewWrap");
    const launchEl = rootEl.querySelector("#iqSetupLaunchBar");
    if (!pillsEl || !listWrap || !previewWrap || !launchEl) {
      renderAll();
      return true;
    }
    const { categories, prompts, filteredPrompts, preset } = resolveSetupContext();
    pillsEl.innerHTML = renderSetupCatPillsInnerHtml(categories);
    listWrap.innerHTML = renderSetupPromptListInnerHtml(prompts, filteredPrompts);
    previewWrap.innerHTML = renderSetupPromptPreviewInnerHtml(preset);
    launchEl.innerHTML = renderSetupLaunchBarInnerHtml();
    return true;
  }

  function renderSetupViewHtml() {
    if (state.loading && !state.catalog) {
      return `
        <div class="iq-stage-placeholder is-running" style="min-height:280px; border-radius:14px; border:1px solid var(--border);">
          <div class="iq-spinner-ring"></div>
          <div class="iq-live-phase">正在加载 SVG 测智题库与可用模型矩阵…</div>
        </div>
      `;
    }
    const { categories, prompts, filteredPrompts, preset, profiles, byKey, byProv, selectedByBaseKey } = resolveSetupContext();

    const profileBoxesHtml = profiles.length
      ? profiles.map((profile) => renderSetupProfileBoxHtml(profile, profiles, selectedByBaseKey, byKey, byProv)).join("")
      : `<div class="empty-state">未检测到已配置的 Agent 实例</div>`;

    return `
      <div class="iq-setup-layout">
        <section class="iq-section-card">
          <div class="iq-section-head">
            <div class="iq-section-title">
              <span class="iq-step-num">1</span>
              <span>选择 SVG 测智题目</span>
            </div>
            <div class="iq-cat-pills" id="iqSetupCatPills">
              ${renderSetupCatPillsInnerHtml(categories)}
            </div>
          </div>

          <div id="iqSetupPromptListWrap">${renderSetupPromptListInnerHtml(prompts, filteredPrompts)}</div>

          <div id="iqSetupPromptPreviewWrap">${renderSetupPromptPreviewInnerHtml(preset)}</div>
        </section>

        <section class="iq-section-card">
          <div class="iq-section-head">
            <div class="iq-section-title">
              <span class="iq-step-num">2</span>
              <span>选择参赛 Agent 与模型（支持多选）</span>
            </div>
            <div class="iq-matrix-actions">
              <button type="button" class="iq-pill-btn" data-iq-select-preset="flagship">全员主力</button>
              <button type="button" class="iq-pill-btn" data-iq-select-preset="clear">清空</button>
            </div>
          </div>

          <div class="iq-matrix-toolbar" id="iqSetupMatrixToolbar">
            ${renderSetupMatrixToolbarInnerHtml()}
          </div>

          <div class="iq-selected-tray" id="iqSetupSelectedTray">${renderSetupSelectedChipsInnerHtml(selectedByBaseKey)}</div>
          <div id="iqSetupHeavyWarning">${renderHeavyWarningBarHtml(state.selectedTargets, "setup")}</div>
          <div class="iq-profile-matrix" id="iqSetupProfileMatrix">${profileBoxesHtml}</div>
        </section>
      </div>

      <div class="iq-launch-bar" id="iqSetupLaunchBar">
        ${renderSetupLaunchBarInnerHtml()}
      </div>
    `;
  }

  function renderCardHeaderInnerHtml(item, run) {
    const identity = formatContestantName(item, run);
    const badge = statusBadgeMeta(item);
    return `
      <div class="iq-card-identity">
        ${identity.provider
          ? providerIconSvg(identity.provider, { size: 15 })
          : `<span class="iq-step-num" style="width:20px;height:20px;">?</span>`}
        <div class="iq-card-names" data-no-i18n>
          <div class="iq-card-model-row">
            <span class="iq-card-model">${escapeHtml(identity.primary)}</span>
            ${identity.effortLabel ? `<span class="iq-card-effort-pill ${identity.effortIsDefault ? "is-default" : ""}" data-iq-effort-pill title="${escapeAttrSafe(identity.effortTitle)}">${escapeHtml(identity.effortLabel)}</span>` : ""}
          </div>
          <span class="iq-card-profile">${escapeHtml(identity.secondary)}</span>
        </div>
      </div>
      <span class="iq-status-pill ${badge.cls}" data-iq-status-pill>${escapeHtml(badge.text)}</span>
    `;
  }

  function renderCardHtml(item, run) {
    const isRunning = item.status === "running" || item.status === "queued";
    const hasSvg = item.status === "completed" && item.metrics?.svgStatus === "ok" && Boolean(item.svg);
    const elapsed = item.status === "running" && item.startedAt
      ? Math.max(item.durationMs || 0, Date.now() - item.startedAt)
      : (item.durationMs || 0);

    let stageInner = "";
    if (hasSvg) {
      const srcdoc = buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: state.paused });
      stageInner = `
        <iframe class="iq-svg-frame" sandbox="" referrerpolicy="no-referrer" srcdoc="${escapeAttrSafe(srcdoc)}" title="SVG 预览"></iframe>
        <button type="button" class="iq-stage-overlay-btn" data-iq-inspect="${escapeAttrSafe(item.id)}">
          ${iconSvg("maximize", { size: 11 })}
          <span>放大检视</span>
        </button>
      `;
    } else if (isRunning) {
      const streamParts = [
        `<span data-iq-live-elapsed>${escapeHtml(formatBenchDuration(elapsed))}</span>`,
        item.charCount > 0 ? `${formatByteSize(item.charCount)}` : "",
        item.estTokensPerSec ? `${item.estTokensPerSec} tok/s` : "",
      ].filter(Boolean).join(" · ");
      stageInner = `
        <div class="iq-stage-placeholder ${item.status === "running" ? "is-running" : ""}">
          <div class="iq-spinner-ring"></div>
          <div class="iq-live-phase" data-iq-live-phase>${escapeHtml(item.phase || "排队中…")}</div>
          <div class="iq-live-metrics" data-iq-live-metrics>${streamParts}</div>
        </div>
      `;
    } else {
      const reason = item.error
        || (item.metrics?.svgStatus === "truncated" ? "SVG 代码疑似被截断未闭合 </svg>" : "模型回复中未包含完整 SVG 代码");
      stageInner = `
        <div class="iq-stage-placeholder">
          ${iconSvg("warning", { size: 22 })}
          <div class="iq-live-phase">${escapeHtml(statusBadgeMeta(item).text)}</div>
          <div class="iq-live-metrics">${escapeHtml(reason)}</div>
          <div class="iq-card-actions" style="margin-top:4px;">
            ${item.rawText ? `<button type="button" class="iq-mini-btn" data-iq-inspect="${escapeAttrSafe(item.id)}" data-iq-inspect-tab="raw">查看原文</button>` : ""}
            <button type="button" class="iq-mini-btn" data-iq-retry-item="${escapeAttrSafe(item.id)}">${iconSvg("refresh", { size: 11 })}<span>重测</span></button>
            <button type="button" class="btn-primary btn-xs" data-iq-open-swap-model="${escapeAttrSafe(item.id)}">${iconSvg("split", { size: 11 })}<span>换模型</span></button>
          </div>
        </div>
      `;
    }

    const m = item.metrics || {};
    const diagTags = [];
    if (item.status === "completed") {
      diagTags.push(`<span class="iq-diag-tag ${m.validXml ? "is-ok" : "is-warn"}">XML ${m.validXml ? "✓" : "⚠"}</span>`);
      diagTags.push(`<span class="iq-diag-tag ${m.hasAnimation ? "is-ok" : "is-warn"}">动效 ${m.animationCount || 0}</span>`);
      diagTags.push(`<span class="iq-diag-tag">图元 ${m.elementCount || 0}</span>`);
      diagTags.push(`<span class="iq-diag-tag">${escapeHtml(formatByteSize(m.byteSize || 0))}</span>`);
    }
    if (item.ttftMs != null) diagTags.push(`<span class="iq-diag-tag">首字 ${escapeHtml(formatBenchDuration(item.ttftMs))}</span>`);
    if (item.durationMs > 0) diagTags.push(`<span class="iq-diag-tag">耗时 ${escapeHtml(formatBenchDuration(item.durationMs))}</span>`);
    if (item.estTokensPerSec) diagTags.push(`<span class="iq-diag-tag">${item.estTokensPerSec} tok/s</span>`);

    const rating = Number(item.rating) || 0;
    const starsHtml = [1, 2, 3, 4, 5].map((star) => `
      <button
        type="button"
        class="iq-star-btn ${star <= rating ? "is-lit" : ""}"
        data-iq-rate-item="${escapeAttrSafe(item.id)}"
        data-iq-rate-val="${star}"
        title="评分 ${star} 星"
      >★</button>
    `).join("");

    return `
      <article class="iq-card is-${escapeAttrSafe(item.status)}" data-iq-item-id="${escapeAttrSafe(item.id)}">
        <div class="iq-card-head">${renderCardHeaderInnerHtml(item, run)}</div>
        <div class="iq-stage">${stageInner}</div>
        <div class="iq-card-diag">${diagTags.join("") || `<span class="iq-diag-tag">${escapeHtml(item.phase || "准备中")}</span>`}</div>
        <div class="iq-card-foot">
          <div class="iq-star-row" role="group" aria-label="人工打分">${starsHtml}</div>
          <div class="iq-card-actions">
            ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-replay-item="${escapeAttrSafe(item.id)}" title="重播该动画">${iconSvg("play", { size: 11 })}</button>` : ""}
            ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-inspect="${escapeAttrSafe(item.id)}" data-iq-inspect-tab="svg" title="查看 / 复制 SVG 源码">${iconSvg("code", { size: 11 })}</button>` : ""}
            ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-download-svg="${escapeAttrSafe(item.id)}" title="下载 .svg 文件">${iconSvg("download", { size: 11 })}</button>` : ""}
            ${isRunning
              ? `<button type="button" class="iq-mini-btn" data-iq-cancel-item="${escapeAttrSafe(item.id)}" title="取消该项">${iconSvg("stop", { size: 11 })}</button>`
              : `<button type="button" class="iq-mini-btn" data-iq-retry-item="${escapeAttrSafe(item.id)}" title="重测此模型">${iconSvg("refresh", { size: 11 })}</button>
                 <button type="button" class="iq-mini-btn" data-iq-open-swap-model="${escapeAttrSafe(item.id)}" title="更换模型重跑此卡位">${iconSvg("split", { size: 11 })}</button>`}
          </div>
        </div>
      </article>
    `;
  }

  function renderArenaViewHtml() {
    const run = state.activeRun;
    if (!run) {
      return `<div class="empty-state">还没有加载测评记录，先去「出题 & 选模型」启动一次同台测智吧。</div>`;
    }
    const isRunning = run.status === "running";
    const colsClass = state.columns === "2" ? "cols-2" : state.columns === "3" ? "cols-3" : "";
    const blindHidden = isBlindHidden(run);
    const promptMeta = resolveRunPromptMeta(run);
    const checklist = Array.isArray(run.promptChecklist) ? run.promptChecklist : [];
    const remainingSlots = Math.max(0, 16 - (run.items?.length || 0));

    return `
      <div class="iq-arena-toolbar">
        <div class="iq-arena-meta">
          <span class="iq-arena-run-title">${escapeHtml(run.promptTitle)}</span>
          <span class="iq-status-pill is-${escapeAttrSafe(isRunning ? "running" : (run.status === "completed" ? "completed" : "queued"))}" data-iq-run-status>
            ${isRunning ? "并行测评中" : run.status === "completed" ? "测评完成" : run.status === "partial" ? "部分完成" : run.status === "cancelled" ? "已取消" : "已结束"}
          </span>
        </div>
        <div class="iq-arena-controls">
          <div class="iq-seg-group" role="group" aria-label="画布底色">
            <button type="button" class="iq-seg-btn ${state.backdrop === "dark" ? "is-active" : ""}" data-iq-backdrop="dark">暗幕</button>
            <button type="button" class="iq-seg-btn ${state.backdrop === "light" ? "is-active" : ""}" data-iq-backdrop="light">亮纸</button>
            <button type="button" class="iq-seg-btn ${state.backdrop === "grid" ? "is-active" : ""}" data-iq-backdrop="grid">网格</button>
          </div>
          <div class="iq-seg-group" role="group" aria-label="列数">
            <button type="button" class="iq-seg-btn ${state.columns === "auto" ? "is-active" : ""}" data-iq-cols="auto">自动</button>
            <button type="button" class="iq-seg-btn ${state.columns === "2" ? "is-active" : ""}" data-iq-cols="2">2列</button>
            <button type="button" class="iq-seg-btn ${state.columns === "3" ? "is-active" : ""}" data-iq-cols="3">3列</button>
          </div>
          <button type="button" class="iq-mini-btn" data-iq-replay-all>${iconSvg("refresh", { size: 11 })}<span>同步重播</span></button>
          <button type="button" class="iq-mini-btn" data-iq-toggle-pause>${iconSvg(state.paused ? "play" : "pause", { size: 11 })}<span>${state.paused ? "继续" : "暂停"}</span></button>
          ${blindHidden ? `<button type="button" class="btn-primary btn-xs" data-iq-reveal>${iconSvg("eye", { size: 11 })}<span>揭晓答案</span></button>` : ""}
          ${isRunning ? `<button type="button" class="btn-danger btn-xs" data-iq-cancel-run>${iconSvg("stop", { size: 11 })}<span>停止全部</span></button>` : ""}
          <button type="button" class="iq-mini-btn" data-iq-open-add-models ${remainingSlots <= 0 ? "disabled" : ""} title="添加更多模型加入当前题目比拼">${iconSvg("plus", { size: 11 })}<span>加模型</span></button>
          <button type="button" class="btn-primary btn-xs" data-iq-open-share>${iconSvg("send", { size: 11 })}<span>分享结果</span></button>
          <button type="button" class="iq-mini-btn" data-iq-view="setup">换题 / 重选</button>
        </div>
      </div>

      ${(promptMeta.summary || promptMeta.promptText || checklist.length) ? `
        <details class="iq-checklist-banner" open>
          <summary>
            <span class="iq-brief-summary-head">
              <span>题目说明与验收标准</span>
              ${promptMeta.origin ? `<span class="iq-prompt-origin">${escapeHtml(promptMeta.origin)}</span>` : ""}
              ${promptMeta.difficulty ? `<span class="iq-diff-stars" title="难度 ${promptMeta.difficulty}/5">${difficultyStars(promptMeta.difficulty)}</span>` : ""}
              ${checklist.length ? `<span class="iq-brief-count">${checklist.length} 项重点</span>` : ""}
            </span>
          </summary>
          ${promptMeta.summary ? `<p class="iq-prompt-brief-summary"><strong>题目概述：</strong>${escapeHtml(promptMeta.summary)}</p>` : ""}
          ${checklist.length ? `<ul>${checklist.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : ""}
          ${promptMeta.promptText ? `
            <details class="iq-prompt-raw-details" ${!promptMeta.summary ? "open" : ""}>
              <summary>查看发给模型的完整出题要求（Prompt 原文）</summary>
              <pre class="iq-prompt-raw-pre" data-no-i18n>${escapeHtml(promptMeta.promptText)}</pre>
            </details>
          ` : ""}
        </details>
      ` : ""}

      <div class="iq-arena-grid ${colsClass}">
        ${orderedRunItems(run).map((item) => renderCardHtml(item, run)).join("")}
        ${remainingSlots > 0 ? `
          <button type="button" class="iq-card iq-add-card" data-iq-open-add-models>
            <span class="iq-add-card-icon">${iconSvg("plus", { size: 22 })}</span>
            <span class="iq-add-card-title">添加模型加入比拼</span>
            <span class="iq-add-card-sub" data-iq-add-card-sub>用当前同一道题立即开跑（还可加 ${remainingSlots} 个）</span>
          </button>
        ` : ""}
      </div>
    `;
  }

  function renderHistoryViewHtml() {
    if (!state.runs?.length) {
      return `<div class="empty-state">还没有 SVG 测智历史记录，快去发起第一场对比吧。</div>`;
    }
    return `
      <div class="iq-history-list">
        ${state.runs.map((run) => {
          const blindHidden = isBlindHidden(run);
          const chips = (run.items || []).map((item) => {
            const effortPart = !blindHidden ? ` (${resolveItemEffortDisplay(item, { compact: true }).label})` : "";
            const name = blindHidden ? item.blindLabel : `${item.profileLabel || item.profileId} · ${item.displayName || item.model}${effortPart}`;
            const ratingStr = item.rating > 0 ? ` ★${item.rating}` : "";
            const ok = item.status === "completed" && item.metrics?.svgStatus === "ok";
            return `
              <span class="iq-history-chip" data-no-i18n>
                ${!blindHidden ? providerIconSvg(item.provider, { size: 11 }) : ""}
                <span>${escapeHtml(name)}</span>
                <span>${ok ? "✓" : "✕"}${escapeHtml(ratingStr)}</span>
              </span>
            `;
          }).join("");
          const previewSvg = resolveRunPreviewSvg(run);
          const thumbHtml = previewSvg
            ? `<iframe class="iq-history-thumb-frame" sandbox="" referrerpolicy="no-referrer" loading="lazy" tabindex="-1" srcdoc="${escapeAttrSafe(buildSvgSandboxDoc(previewSvg, { backdrop: state.backdrop, paused: false }))}" title=""></iframe>`
            : `<span class="iq-history-thumb-empty">${iconSvg("sparkles", { size: 16 })}</span>`;
          return `
            <div
              class="iq-history-row"
              role="button"
              tabindex="0"
              data-iq-open-run="${escapeAttrSafe(run.id)}"
              aria-label="打开对比：${escapeAttrSafe(run.promptTitle)}"
            >
              <div class="iq-history-thumb" aria-hidden="true">${thumbHtml}</div>
              <div class="iq-history-main">
                <div class="iq-history-title-row">
                  <strong style="font-size:13px;">${escapeHtml(run.promptTitle)}</strong>
                  <span class="iq-profile-box-provider">${escapeHtml(formatHistoryTime(run.createdAt))}</span>
                  <span class="iq-status-pill is-${run.status === "completed" ? "completed" : run.status === "running" ? "running" : "queued"}">${escapeHtml(run.status)}</span>
                </div>
                <div class="iq-history-chips">${chips}</div>
              </div>
              <button
                type="button"
                class="iq-mini-btn iq-history-delete-btn"
                data-iq-delete-run="${escapeAttrSafe(run.id)}"
                title="删除记录"
                aria-label="删除记录"
              >${iconSvg("trash", { size: 12 })}</button>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  function renderLightboxHtml() {
    const run = state.activeRun;
    if (!run || !state.lightboxItemId) return "";
    const items = orderedRunItems(run);
    const idx = items.findIndex((i) => i.id === state.lightboxItemId);
    if (idx < 0) return "";
    const item = items[idx];
    const identity = formatContestantName(item, run);
    const hasSvg = Boolean(item.svg);
    const srcdoc = hasSvg ? buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: state.paused }) : "";
    const checkedSet = new Set(Array.isArray(item.checkedCriteria) ? item.checkedCriteria : []);
    const criteria = Array.isArray(run.promptChecklist) ? run.promptChecklist : [];
    const promptMeta = resolveRunPromptMeta(run);
    const rating = Number(item.rating) || 0;

    return `
      <div class="iq-lightbox" role="dialog" aria-label="SVG 放大检视">
        <div class="iq-lightbox-head">
          <div class="iq-card-identity">
            ${identity.provider ? providerIconSvg(identity.provider, { size: 15 }) : ""}
            <div class="iq-card-names" data-no-i18n>
              <div class="iq-card-model-row">
                <span class="iq-card-model">${escapeHtml(identity.primary)} (${idx + 1}/${items.length})</span>
                ${identity.effortLabel ? `<span class="iq-card-effort-pill ${identity.effortIsDefault ? "is-default" : ""}" data-iq-effort-pill title="${escapeAttrSafe(identity.effortTitle)}">${escapeHtml(identity.effortLabel)}</span>` : ""}
              </div>
              <span class="iq-card-profile">${escapeHtml(identity.secondary)}</span>
            </div>
          </div>
          <div class="iq-arena-controls">
            <button type="button" class="iq-mini-btn" data-iq-lightbox-nav="-1" ${items.length <= 1 ? "disabled" : ""}>← 上一位</button>
            <button type="button" class="iq-mini-btn" data-iq-lightbox-nav="1" ${items.length <= 1 ? "disabled" : ""}>下一位 →</button>
            <div class="iq-seg-group">
              <button type="button" class="iq-seg-btn ${state.backdrop === "dark" ? "is-active" : ""}" data-iq-backdrop="dark">暗幕</button>
              <button type="button" class="iq-seg-btn ${state.backdrop === "light" ? "is-active" : ""}" data-iq-backdrop="light">亮纸</button>
              <button type="button" class="iq-seg-btn ${state.backdrop === "grid" ? "is-active" : ""}" data-iq-backdrop="grid">网格</button>
            </div>
            ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-replay-lightbox>${iconSvg("refresh", { size: 11 })}<span>重播</span></button>` : ""}
            <button type="button" class="icon-btn" data-iq-close-lightbox aria-label="退出放大">${iconSvg("close", { size: 15 })}</button>
          </div>
        </div>
        <div class="iq-lightbox-body">
          <div class="iq-lightbox-stage">
            ${hasSvg
              ? `<iframe id="iqLightboxFrame" class="iq-svg-frame" sandbox="" referrerpolicy="no-referrer" srcdoc="${escapeAttrSafe(srcdoc)}" title="SVG 大图预览"></iframe>`
              : `<div class="iq-stage-placeholder"><div class="iq-live-phase">${escapeHtml(item.error || "无 SVG 输出")}</div></div>`}
          </div>
          <div class="iq-lightbox-side">
            <div class="iq-lightbox-side-tabs">
              <button type="button" class="iq-pill-btn ${state.lightboxTab === "judge" ? "is-active" : ""}" data-iq-lightbox-tab="judge">视觉验收</button>
              <button type="button" class="iq-pill-btn ${state.lightboxTab === "svg" ? "is-active" : ""}" data-iq-lightbox-tab="svg">SVG 源码</button>
              <button type="button" class="iq-pill-btn ${state.lightboxTab === "raw" ? "is-active" : ""}" data-iq-lightbox-tab="raw">原始回复</button>
            </div>
            <div class="iq-lightbox-side-body">
              ${state.lightboxTab === "judge" ? `
                <div>
                  <div style="font-size:12px;font-weight:700;margin-bottom:6px;">人工星级评分</div>
                  <div class="iq-star-row">
                    ${[1, 2, 3, 4, 5].map((star) => `
                      <button type="button" class="iq-star-btn ${star <= rating ? "is-lit" : ""}" data-iq-rate-item="${escapeAttrSafe(item.id)}" data-iq-rate-val="${star}">★</button>
                    `).join("")}
                  </div>
                </div>
                ${(promptMeta.summary || promptMeta.promptText) ? `
                  <div class="iq-lightbox-prompt-brief">
                    ${promptMeta.summary ? `<div style="line-height:1.5;"><strong>题目说明：</strong>${escapeHtml(promptMeta.summary)}</div>` : ""}
                    ${promptMeta.promptText ? `
                      <details class="iq-prompt-raw-details" ${!promptMeta.summary ? "open" : ""} style="${promptMeta.summary ? "" : "margin-top:0;padding-top:0;border-top:0;"}">
                        <summary>完整出题要求（Prompt 原文）</summary>
                        <pre class="iq-prompt-raw-pre" data-no-i18n>${escapeHtml(promptMeta.promptText)}</pre>
                      </details>
                    ` : ""}
                  </div>
                ` : ""}
                ${criteria.length ? `
                  <div>
                    <div style="font-size:12px;font-weight:700;margin-bottom:6px;">验收清单勾选</div>
                    <div style="display:flex;flex-direction:column;gap:7px;">
                      ${criteria.map((c) => `
                        <label class="iq-criteria-item">
                          <input type="checkbox" data-iq-criterion="${escapeAttrSafe(c)}" data-iq-criterion-item="${escapeAttrSafe(item.id)}" ${checkedSet.has(c) ? "checked" : ""} />
                          <span>${escapeHtml(c)}</span>
                        </label>
                      `).join("")}
                    </div>
                  </div>
                ` : ""}
                <div>
                  <div style="font-size:12px;font-weight:700;margin-bottom:6px;">评语备注</div>
                  <textarea id="iqJudgeNoteInput" class="iq-prompt-textarea" data-iq-note-item="${escapeAttrSafe(item.id)}" placeholder="记录穿帮点、亮点或是否疑似降智…" data-no-i18n>${escapeHtml(item.note || "")}</textarea>
                </div>
              ` : state.lightboxTab === "svg" ? `
                <div class="iq-card-actions">
                  ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-copy-svg="${escapeAttrSafe(item.id)}">${iconSvg("code", { size: 11 })}<span>复制 SVG</span></button>` : ""}
                  ${hasSvg ? `<button type="button" class="iq-mini-btn" data-iq-download-svg="${escapeAttrSafe(item.id)}">${iconSvg("download", { size: 11 })}<span>下载 .svg</span></button>` : ""}
                </div>
                <pre class="iq-code-pre" data-no-i18n><code>${escapeHtml(item.svg || "无 SVG 输出")}</code></pre>
              ` : `
                <pre class="iq-code-pre" data-no-i18n><code>${escapeHtml(item.rawText || item.error || "无原始回复")}</code></pre>
              `}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function shareModeLabel(mode = "") {
    switch (mode) {
      case "relay-static":
        return "Relay 静态托管（本机离线也可看）";
      case "relay-app-share":
        return "Relay 只读分享链接";
      case "tunnel-direct":
        return "公网隧道免登录直链";
      default:
        return "局域网免登录直链";
    }
  }

  function resolveMaskedDisplayProfiles(items = []) {
    const byProv = new Map();
    for (const item of items) {
      const prov = String(item?.provider || "").trim().toLowerCase() || "model";
      const key = `${prov}::${String(item?.profileId || "default").trim() || "default"}`;
      let seqMap = byProv.get(prov);
      if (!seqMap) {
        seqMap = new Map();
        byProv.set(prov, seqMap);
      }
      if (!seqMap.has(key)) seqMap.set(key, seqMap.size + 1);
    }
    return byProv;
  }

  function formatRecordItemSubtitle(item, run) {
    if (isBlindHidden(run)) return "盲测参赛者";
    const prov = String(item?.provider || "").trim().toLowerCase() || "model";
    const provName = providerDisplayName(prov);
    if (!state.recordHideProfiles) {
      const alias = String(item?.profileLabel || item?.profileId || "").trim();
      return alias ? `${provName} · ${alias}` : provName;
    }
    const allItems = Array.isArray(run?.items) ? run.items : [];
    const lookup = resolveMaskedDisplayProfiles(allItems);
    const provMap = lookup.get(prov);
    const seq = provMap?.get(`${prov}::${String(item?.profileId || "default").trim() || "default"}`) || 1;
    return (provMap?.size || 1) > 1 ? `${provName} #${seq}` : provName;
  }

  function supportsBrowserRecording() {
    return Boolean(
      typeof navigator !== "undefined"
      && navigator.mediaDevices
      && typeof navigator.mediaDevices.getDisplayMedia === "function"
      && typeof globalThis.MediaRecorder === "function",
    );
  }

  function pickSupportedRecordingFormat() {
    const MR = globalThis.MediaRecorder;
    if (!MR) return { mimeType: "", ext: "webm", label: "WebM" };
    const candidates = [
      { mimeType: "video/mp4;codecs=avc1.42E01E", ext: "mp4", label: "MP4 (H.264)" },
      { mimeType: "video/mp4;codecs=avc1", ext: "mp4", label: "MP4 (H.264)" },
      { mimeType: "video/mp4", ext: "mp4", label: "MP4" },
      { mimeType: "video/webm;codecs=vp9", ext: "webm", label: "WebM (VP9)" },
      { mimeType: "video/webm;codecs=vp8", ext: "webm", label: "WebM (VP8)" },
      { mimeType: "video/webm", ext: "webm", label: "WebM" },
    ];
    for (const c of candidates) {
      try {
        if (typeof MR.isTypeSupported !== "function" || MR.isTypeSupported(c.mimeType)) {
          return c;
        }
      } catch {}
    }
    return { mimeType: "", ext: "webm", label: "WebM" };
  }

  function stopRecordTimer() {
    if (activeRecordTimer) {
      clearInterval(activeRecordTimer);
      activeRecordTimer = null;
    }
  }

  function cleanupRecorderResources({ revokePreview = false, abort = true } = {}) {
    stopRecordTimer();
    if (abort) activeRecordAborted = true;
    const rec = activeMediaRecorder;
    activeMediaRecorder = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {}
    }
    const stream = activeRecordStream;
    activeRecordStream = null;
    if (stream && typeof stream.getTracks === "function") {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
    }
    activeRecordChunks = [];
    if (revokePreview && state.recordPreviewUrl) {
      try {
        URL.revokeObjectURL(state.recordPreviewUrl);
      } catch {}
      state.recordPreviewUrl = "";
      state.recordDownloadName = "";
    }
  }

  function renderShareOverlayHtml() {
    if (!state.shareModalOpen || !state.activeRun || state.view !== "arena") return "";
    const run = state.activeRun;
    const share = run.share || null;
    const exportHref = `api/iq-bench/runs/${encodeURIComponent(run.id)}/export.html?backdrop=${encodeURIComponent(state.backdrop)}&hideProfiles=${state.shareHideProfiles ? "1" : "0"}`;
    return `
      <div class="iq-share-overlay" role="dialog" aria-modal="true" aria-label="分享测智结果">
        <div class="iq-share-card">
          <div class="iq-share-head">
            <div class="iq-share-title-wrap">
              <h3>${iconSvg("send", { size: 15 })}<span>分享 SVG 测智结果</span></h3>
              <p>${escapeHtml(run.promptTitle || "自定义 SVG 测智")} · 选择最适合的展示形式发给他人</p>
            </div>
            <button type="button" class="icon-btn" data-iq-close-share aria-label="关闭分享">${iconSvg("close", { size: 15 })}</button>
          </div>
          <div class="iq-share-body">
            <section class="iq-share-section">
              <div class="iq-share-sec-head">
                <div>
                  <div class="iq-share-sec-title">1. 在线交互式分享链接（最推荐）</div>
                  <div class="iq-share-sec-desc">对方点开链接即可看所有模型的真动态 SVG，支持放大细节、切底板与查看源码。</div>
                </div>
                ${share?.mode ? `<span class="iq-share-mode-badge">${escapeHtml(shareModeLabel(share.mode))}</span>` : ""}
              </div>
              <label class="iq-share-check">
                <input type="checkbox" data-iq-share-hide-profiles ${state.shareHideProfiles ? "checked" : ""} />
                <span>分享时隐藏本机账号别名（仅保留模型名与 #1 / #2 匿名序号）</span>
              </label>
              ${state.shareError ? `<div class="iq-share-error">${escapeHtml(state.shareError)}</div>` : ""}
              ${(() => {
                const safeShareUrl = (() => {
                  const clean = String(share?.url || "").trim();
                  if (!clean) return "";
                  try {
                    const parsed = new URL(clean);
                    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
                  } catch {
                    return "";
                  }
                })();
                return safeShareUrl ? `
                <div class="iq-share-url-row">
                  <input type="text" class="iq-share-url-input" value="${escapeAttrSafe(safeShareUrl)}" readonly data-iq-share-url-input data-no-i18n />
                  <button type="button" class="btn-primary btn-xs" data-iq-copy-share-url>${iconSvg("clipboard", { size: 12 })}<span>复制链接</span></button>
                  <a class="iq-mini-btn" href="${escapeAttrSafe(safeShareUrl)}" target="_blank" rel="noopener noreferrer">${iconSvg("external-link", { size: 12 })}<span>预览</span></a>
                </div>
                <div class="iq-share-actions-row">
                  <button type="button" class="iq-mini-btn" data-iq-create-share ${state.shareLoading ? "disabled" : ""}>${iconSvg("refresh", { size: 11 })}<span>${state.shareLoading ? "更新中…" : "按当前设置更新链接"}</span></button>
                  <button type="button" class="btn-danger btn-xs" data-iq-revoke-share ${state.shareLoading ? "disabled" : ""}>${iconSvg("trash", { size: 11 })}<span>撤销链接</span></button>
                </div>
              ` : `
                <div class="iq-share-actions-row">
                  <button type="button" class="btn-primary btn-xs" data-iq-create-share ${state.shareLoading ? "disabled" : ""}>${iconSvg("send", { size: 12 })}<span>${state.shareLoading ? "正在生成链接…" : "生成公开只读链接"}</span></button>
                </div>
              `;
              })()}
            </section>

            <section class="iq-share-section">
              <div class="iq-share-sec-head">
                <div>
                  <div class="iq-share-sec-title">2. 纯净同台对比录屏（发视频号 / 小红书 / 群聊动效视频）</div>
                  <div class="iq-share-sec-desc">打开无按钮纯净对比舞台，自动同步重播并录制 ${state.recordDurationSec}s 高清对比视频（${escapeHtml(pickSupportedRecordingFormat().label)}）。</div>
                </div>
              </div>
              <div class="iq-share-actions-row">
                <button type="button" class="btn-primary btn-xs" data-iq-open-recorder>${iconSvg("film", { size: 12 })}<span>进入纯净舞台录屏</span></button>
              </div>
            </section>

            <section class="iq-share-section">
              <div class="iq-share-sec-head">
                <div>
                  <div class="iq-share-sec-title">3. 零依赖离线单文件网页（.html）</div>
                  <div class="iq-share-sec-desc">把当前全部动态 SVG 打包进一个独立 .html 文件，发微信/飞书文件直接打开即可交互。</div>
                </div>
              </div>
              <div class="iq-share-actions-row">
                <button type="button" class="iq-mini-btn" data-iq-export-html data-export-href="${escapeAttrSafe(exportHref)}">${iconSvg("download", { size: 12 })}<span>导出离线 .html</span></button>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;
  }

  function renderRecordControlsInnerHtml() {
    const formatInfo = pickSupportedRecordingFormat();
    const canRec = supportsBrowserRecording();
    const isRec = state.recordPhase === "recording";
    const remaining = Math.max(0, state.recordDurationSec - Math.floor(state.recordElapsedSec));
    return `
      ${!canRec ? `
        <div class="iq-record-warn">
          当前浏览器不支持屏幕/标签页录制 API（需桌面 Chrome / Edge / Arc 且通过 <code>127.0.0.1</code> 或 <code>https://</code> 访问）。可使用「生成分享链接」或「导出离线 .html」。
        </div>
      ` : `
        <div class="iq-record-ctrl-group">
          <span class="iq-record-ctrl-label">时长</span>
          <div class="iq-seg-group">
            ${[6, 8, 12].map((sec) => `
              <button type="button" class="iq-seg-btn ${state.recordDurationSec === sec ? "is-active" : ""}" data-iq-record-dur="${sec}" ${isRec ? "disabled" : ""}>${sec}s</button>
            `).join("")}
          </div>
        </div>
        <label class="iq-share-check" style="margin:0;">
          <input type="checkbox" data-iq-record-hide-profiles ${state.recordHideProfiles ? "checked" : ""} ${isRec ? "disabled" : ""} />
          <span>隐藏本机账号别名</span>
        </label>
        <span class="iq-record-format-pill" title="当前浏览器自动优选编码">${escapeHtml(formatInfo.label)} · 6 Mbps</span>
      `}
      <div class="iq-record-ctrl-spacer"></div>
      ${state.recordStatusText ? `<span class="iq-record-status">${escapeHtml(state.recordStatusText)}</span>` : ""}
      ${state.recordError ? `<span class="iq-record-err">${escapeHtml(state.recordError)}</span>` : ""}
      ${state.recordPreviewUrl && !isRec ? `
        <a class="iq-mini-btn" href="${escapeAttrSafe(state.recordPreviewUrl)}" download="${escapeAttrSafe(state.recordDownloadName || "svg-iq-bench.webm")}">${iconSvg("download", { size: 12 })}<span>再次下载 (${escapeHtml(state.recordDownloadName)})</span></a>
      ` : ""}
      ${canRec ? (
        isRec
          ? `<button type="button" class="btn-danger btn-xs" data-iq-stop-record>${iconSvg("stop", { size: 12 })}<span>立即完成 (${remaining}s)</span></button>`
          : `<button type="button" class="btn-primary btn-xs" data-iq-start-record>${iconSvg("film", { size: 12 })}<span>${state.recordPhase === "done" ? `重新录制 (${state.recordDurationSec}s)` : `开始录制并自动裁切 (${state.recordDurationSec}s)`}</span></button>`
      ) : ""}
      <button type="button" class="iq-mini-btn" data-iq-close-recorder ${isRec ? "disabled" : ""}>关闭舞台</button>
    `;
  }

  function renderRecordControlsOnly() {
    const ctrlEl = rootEl?.querySelector("#iqRecordControls");
    const overlayEl = rootEl?.querySelector(".iq-record-overlay");
    if (!ctrlEl) {
      renderOverlayHostOnly();
      return;
    }
    ctrlEl.innerHTML = renderRecordControlsInnerHtml();
    if (overlayEl) {
      overlayEl.classList.toggle("is-recording-live", state.recordPhase === "recording");
    }
  }

  function renderRecordOverlayHtml() {
    if (!state.recordModalOpen || !state.activeRun || state.view !== "arena") return "";
    const run = state.activeRun;
    const allItems = orderedRunItems(run);
    const svgItems = allItems.filter((item) => Boolean(item.svg));
    const displayItems = svgItems.length ? svgItems : allItems;
    const colsCount = displayItems.length <= 1 ? 1 : (displayItems.length <= 2 || displayItems.length === 4 ? 2 : 3);
    const isRec = state.recordPhase === "recording";
    const promptMeta = resolveRunPromptMeta(run);
    const okCount = (run.items || []).filter((i) => i.status === "completed" && i.metrics?.svgStatus === "ok").length;

    return `
      <div class="iq-record-overlay ${isRec ? "is-recording-live" : ""}" role="dialog" aria-modal="true" aria-label="纯净对比录屏舞台">
        <div class="iq-record-shell">
          <div id="iqRecordStage" class="iq-record-stage is-backdrop-${escapeAttrSafe(state.backdrop)}">
            <div class="iq-record-stage-head">
              <div class="iq-record-stage-brand">
                <span class="iq-record-badge">SVG 测智同台横评</span>
                <strong>${escapeHtml(run.promptTitle || "自定义 SVG 测智")}</strong>
                ${promptMeta.origin ? `<span class="iq-record-origin">${escapeHtml(promptMeta.origin)}</span>` : ""}
              </div>
              <div class="iq-record-stage-meta">
                <span>有效 SVG ${okCount}/${(run.items || []).length}</span>
                <span>${difficultyStars(run.promptDifficulty || promptMeta.difficulty || 3)}</span>
              </div>
            </div>
            <div class="iq-record-grid cols-${colsCount}">
              ${displayItems.map((item) => {
                const title = isBlindHidden(run) ? (item.blindLabel || "匿名模型") : (item.displayName || item.model);
                const sub = formatRecordItemSubtitle(item, run);
                const effortInfo = !isBlindHidden(run) ? resolveItemEffortDisplay(item, { compact: false }) : null;
                const ok = item.status === "completed" && item.metrics?.svgStatus === "ok";
                return `
                  <div class="iq-record-card" data-no-i18n>
                    <div class="iq-record-card-head">
                      <div class="iq-record-card-name">
                        ${!isBlindHidden(run) ? providerIconSvg(item.provider, { size: 12 }) : ""}
                        <strong>${escapeHtml(title)}</strong>
                        ${effortInfo?.label ? `<span class="iq-record-effort ${effortInfo.isDefault ? "is-default" : ""}">${escapeHtml(effortInfo.label)}</span>` : ""}
                      </div>
                      <span class="iq-record-card-sub">${escapeHtml(sub)}${item.durationMs > 0 ? ` · ${escapeHtml(formatBenchDuration(item.durationMs))}` : ""}</span>
                    </div>
                    <div class="iq-record-card-stage">
                      ${item.svg
                        ? `<iframe class="iq-record-frame" sandbox="" data-iq-record-item-id="${escapeAttrSafe(item.id)}" srcdoc="${escapeAttrSafe(buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: false }))}"></iframe>`
                        : `<div class="iq-record-empty">${escapeHtml(ok ? "无内容" : (item.error || item.phase || "未完成"))}</div>`}
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          </div>

          <div id="iqRecordControls" class="iq-record-controls">
            ${renderRecordControlsInnerHtml()}
          </div>
        </div>
      </div>
    `;
  }

  function resolveAddModelsContext() {
    const run = state.activeRun;
    const existingItems = Array.isArray(run?.items) ? run.items : [];
    const remainingSlots = Math.max(0, 16 - existingItems.length);
    const existingKeys = new Set(existingItems.map((i) => buildTargetKey(i)));
    const existingByBaseKey = new Map();
    for (const item of existingItems) {
      const bk = buildBaseModelKey(item);
      if (!existingByBaseKey.has(bk)) existingByBaseKey.set(bk, []);
      existingByBaseKey.get(bk).push(item);
    }
    const draftByBaseKey = new Map();
    for (const target of state.addDraftTargets) {
      const bk = buildBaseModelKey(target);
      if (!draftByBaseKey.has(bk)) draftByBaseKey.set(bk, []);
      draftByBaseKey.get(bk).push(target);
    }
    const profiles = sortProfilesByAvailability(getScopedProfiles());
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    return { run, existingItems, remainingSlots, existingKeys, existingByBaseKey, draftByBaseKey, profiles, byKey, byProv };
  }

  function renderAddModelsSelectedChipsHtml(existingKeys, remainingSlots) {
    if (!state.addDraftTargets.length) {
      return `<span class="iq-launch-sub">点选下方模型加入本次比拼；已在场但支持多思考强度的模型也可追加不同强度对比</span>`;
    }
    return state.addDraftTargets.map((target, tIdx) => {
      const tKey = buildTargetKey(target);
      const modelObj = findModelForTarget(target);
      const supported = resolveModelSupportedEfforts(modelObj);
      const curEffort = normalizeEffortValue(target.effort);
      const effortChoices = curEffort && !supported.includes(curEffort)
        ? [...supported, curEffort]
        : supported;
      const isEffortTakenByOther = (eff) => {
        const candidateKey = buildTargetKey({ ...target, effort: eff });
        if (existingKeys.has(candidateKey)) return true;
        return state.addDraftTargets.some((other, oIdx) => oIdx !== tIdx && buildTargetKey(other) === candidateKey);
      };
      const canDupEffort = supported.length >= 2
        && resolveNextAddableEffort(existingKeys, state.addDraftTargets, target, supported) !== null
        && state.addDraftTargets.length < remainingSlots;
      const effortControlHtml = effortChoices.length
        ? `<select class="iq-chip-effort-select" data-iq-add-item-effort="${escapeAttrSafe(tKey)}" aria-label="模型思考程度" title="单独调整该模型的思考程度">
            <option value="" ${curEffort === "" ? "selected" : ""} ${curEffort !== "" && isEffortTakenByOther("") ? "disabled" : ""}>模型默认</option>
            ${effortChoices.map((e) => `
              <option value="${escapeAttrSafe(e)}" ${curEffort === e ? "selected" : ""} ${curEffort !== e && isEffortTakenByOther(e) ? "disabled" : ""}>${escapeHtml(formatEffortLabel(e))}</option>
            `).join("")}
          </select>`
        : `<span class="iq-chip-effort-fixed" title="该模型无独立思考程度选项">固定</span>`;
      const isHeavy = isHeavyPlanningModel(target.model, target.displayName);
      return `
        <span class="iq-selected-chip ${isHeavy ? "is-heavy-planner" : ""}" data-no-i18n>
          ${providerIconSvg(target.provider, { size: 11 })}
          <span>${escapeHtml(target.profileLabel)} · ${escapeHtml(target.displayName)}</span>
          ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
          ${effortControlHtml}
          ${canDupEffort ? `<button type="button" class="iq-chip-dup-btn" data-iq-add-dup-effort="${escapeAttrSafe(tKey)}" title="追加同模型另一思考强度一起对比">+强度</button>` : ""}
          <button type="button" class="iq-chip-remove-btn" data-iq-add-remove-target="${escapeAttrSafe(tKey)}" aria-label="移除">×</button>
        </span>
      `;
    }).join("");
  }

  function renderAddModelsProfileChipsInnerHtml(profile, allProfiles, existingKeys, existingByBaseKey, draftByBaseKey, byKey, byProv) {
    const provider = String(profile.provider || "").trim().toLowerCase();
    const profileId = String(profile.id || "default").trim() || "default";
    const profileKey = profile.key || `${provider}:${profileId}`;
    const distinctName = resolveDistinctProfileName(profile, allProfiles);
    const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
    const allModels = resolveProfileModelsList(profile, byKey, byProv);
    const mainModels = allModels.filter((m) => m?.section !== "overflow");
    const overflowModels = allModels.filter((m) => m?.section === "overflow");
    const orderedModels = [...mainModels, ...overflowModels];
    const isExpanded = state.expandedOverflowProfiles.has(profileKey);
    const visibleModels = isExpanded ? orderedModels : orderedModels.slice(0, 6);
    const hiddenCount = Math.max(0, orderedModels.length - visibleModels.length);

    const modelChipsHtml = visibleModels.map((m) => {
      const modelId = String(m.id || m.model || "").trim();
      const displayName = String(m.displayName || m.model || modelId).trim();
      const bKey = buildBaseModelKey({ provider, profileId, model: modelId });
      const matchedDraft = draftByBaseKey.get(bKey) || [];
      const matchedExisting = existingByBaseKey.get(bKey) || [];
      const isSelected = matchedDraft.length > 0;
      const isInRun = matchedExisting.length > 0;
      const supported = resolveModelSupportedEfforts(m);
      const nextAddable = resolveNextAddableEffort(existingKeys, state.addDraftTargets, { provider, profileId, model: modelId }, supported);
      const fullyInRun = isInRun && !isSelected && nextAddable === null;
      const isDisabled = unavailable || fullyInRun;
      const effortBadges = isSelected
        ? matchedDraft
            .map((tItem) => (tItem.effort ? formatEffortLabel(tItem.effort, { compact: true }) : "默认"))
            .filter((val, i, arr) => arr.indexOf(val) === i)
        : [];
      const showEffortTag = effortBadges.some((b) => b !== "默认") || matchedDraft.length > 1 || (isInRun && isSelected);
      const isHeavy = isHeavyPlanningModel(modelId, displayName);
      const chipTitle = fullyInRun
        ? "该模型（所有可用思考强度）已在当前比拼中"
        : isHeavy
          ? "重型规划模型：SVG 单题测智易深度思考超时，建议改选直控模型（如 Gemini 4 系列）"
          : "";
      return `
        <button
          type="button"
          class="iq-model-chip ${isSelected ? "is-selected" : ""} ${isInRun ? "is-already-in-run" : ""} ${isHeavy ? "is-heavy-planner" : ""}"
          data-iq-add-toggle-model="1"
          data-provider="${escapeAttrSafe(provider)}"
          data-profile-id="${escapeAttrSafe(profileId)}"
          data-profile-label="${escapeAttrSafe(distinctName)}"
          data-model="${escapeAttrSafe(modelId)}"
          data-display-name="${escapeAttrSafe(displayName)}"
          ${chipTitle ? `title="${escapeAttrSafe(chipTitle)}"` : ""}
          ${isDisabled ? "disabled" : ""}
          data-no-i18n
        >
          ${m.isDefault ? `<span class="iq-model-default-dot" title="默认模型"></span>` : ""}
          <span>${escapeHtml(displayName)}</span>
          ${isInRun ? `<span class="iq-model-in-run-tag">已在场</span>` : ""}
          ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
          ${showEffortTag ? `<span class="iq-model-effort-tag">${escapeHtml(effortBadges.join("/"))}</span>` : ""}
        </button>
      `;
    }).join("");

    return `
      ${modelChipsHtml || `<span class="iq-launch-sub">未获取到模型列表</span>`}
      ${hiddenCount > 0 ? `
        <button type="button" class="iq-pill-btn" data-iq-add-expand-models="${escapeAttrSafe(profileKey)}">+${hiddenCount} 更多</button>
      ` : ""}
      ${isExpanded && orderedModels.length > 6 ? `
        <button type="button" class="iq-pill-btn" data-iq-add-expand-models="${escapeAttrSafe(profileKey)}">收起</button>
      ` : ""}
    `;
  }

  function renderAddModelsSubmitInnerHtml() {
    return `${iconSvg("rocket", { size: 12 })}<span>${state.addModelsSubmitting ? "正在派发…" : `加入并立即开跑 (${state.addDraftTargets.length})`}</span>`;
  }

  function patchAddModelsModalInPlace({ onlyProfileKey = "" } = {}) {
    if (!rootEl || !state.addModelsModalOpen || !state.activeRun || state.view !== "arena") return false;
    const matrixEl = rootEl.querySelector("#iqAddMatrix");
    if (!matrixEl) {
      renderOverlayHostOnly();
      return true;
    }
    const { remainingSlots, existingKeys, existingByBaseKey, draftByBaseKey, profiles, byKey, byProv } = resolveAddModelsContext();
    if (onlyProfileKey) {
      const profile = profiles.find((p) => (p.key || `${String(p.provider || "").trim().toLowerCase()}:${String(p.id || "default").trim() || "default"}`) === onlyProfileKey);
      const chipsEl = matrixEl.querySelector(`.iq-profile-box[data-iq-profile-box="${cssAttrEscape(onlyProfileKey)}"] .iq-model-chips`);
      if (!profile || !chipsEl) {
        renderOverlayHostOnly();
        return true;
      }
      chipsEl.innerHTML = renderAddModelsProfileChipsInnerHtml(profile, profiles, existingKeys, existingByBaseKey, draftByBaseKey, byKey, byProv);
      return true;
    }
    const stripEl = rootEl.querySelector("#iqAddSelectedStrip");
    const warnEl = rootEl.querySelector("#iqAddHeavyWarning");
    const errEl = rootEl.querySelector("#iqAddError");
    const submitBtn = rootEl.querySelector("#iqAddSubmitBtn");
    if (!stripEl || !submitBtn) {
      renderOverlayHostOnly();
      return true;
    }
    stripEl.innerHTML = renderAddModelsSelectedChipsHtml(existingKeys, remainingSlots);
    if (warnEl) warnEl.innerHTML = renderHeavyWarningBarHtml(state.addDraftTargets, "add", { excludedKeys: existingKeys });
    if (errEl) errEl.innerHTML = state.addModelsError ? `<div class="iq-share-error">${escapeHtml(state.addModelsError)}</div>` : "";
    submitBtn.innerHTML = renderAddModelsSubmitInnerHtml();
    submitBtn.disabled = !state.addDraftTargets.length || state.addModelsSubmitting;
    for (const closeBtn of rootEl.querySelectorAll("[data-iq-close-add-models]")) {
      closeBtn.disabled = state.addModelsSubmitting;
    }
    for (const profile of profiles) {
      const pk = profile.key || `${String(profile.provider || "").trim().toLowerCase()}:${String(profile.id || "default").trim() || "default"}`;
      const chipsEl = matrixEl.querySelector(`.iq-profile-box[data-iq-profile-box="${cssAttrEscape(pk)}"] .iq-model-chips`);
      if (chipsEl) {
        chipsEl.innerHTML = renderAddModelsProfileChipsInnerHtml(profile, profiles, existingKeys, existingByBaseKey, draftByBaseKey, byKey, byProv);
      }
    }
    return true;
  }

  function renderAddModelsOverlayHtml() {
    if (!state.addModelsModalOpen || !state.activeRun || state.view !== "arena") return "";
    const { run, existingItems, remainingSlots, existingKeys, existingByBaseKey, draftByBaseKey, profiles, byKey, byProv } = resolveAddModelsContext();
    const selectedChipsHtml = renderAddModelsSelectedChipsHtml(existingKeys, remainingSlots);

    const profileBoxesHtml = profiles.length
      ? profiles.map((profile) => {
          const provider = String(profile.provider || "").trim().toLowerCase();
          const profileId = String(profile.id || "default").trim() || "default";
          const profileKey = profile.key || `${provider}:${profileId}`;
          const meta = profileHealthVisualMeta(profile);
          const distinctName = resolveDistinctProfileName(profile, profiles);
          const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
          const weeklyPct = profile?.quota?.secondary?.remainingPercent ?? profile?.quota?.primary?.remainingPercent;
          const quotaText = Number.isFinite(Number(weeklyPct)) ? `余 ${Math.round(Number(weeklyPct))}%` : "";
          const badgeCls = meta.status === "healthy" ? "is-healthy" : (meta.status === "cooldown" || meta.status === "needs_login" ? "is-cooldown" : (meta.available ? "" : "is-unavailable"));

          return `
            <div class="iq-profile-box ${unavailable ? "is-unavailable" : ""}" data-iq-profile-box="${escapeAttrSafe(profileKey)}">
              <div class="iq-profile-box-head">
                <div class="iq-profile-box-id">
                  ${providerIconSvg(provider, { size: 14 })}
                  <span class="iq-profile-box-name" data-no-i18n>${escapeHtml(distinctName)}</span>
                  <span class="iq-profile-box-provider">${escapeHtml(providerDisplayName(provider))}</span>
                </div>
                <div class="iq-profile-meta-right">
                  ${quotaText ? `<span class="iq-profile-box-provider">${escapeHtml(quotaText)}</span>` : ""}
                  <span class="iq-health-badge ${badgeCls}">${escapeHtml(meta.badgeText)}</span>
                </div>
              </div>
              <div class="iq-model-chips">
                ${renderAddModelsProfileChipsInnerHtml(profile, profiles, existingKeys, existingByBaseKey, draftByBaseKey, byKey, byProv)}
              </div>
            </div>
          `;
        }).join("")
      : `<div class="empty-state">未检测到已配置的 Agent 实例</div>`;

    return `
      <div class="iq-share-overlay iq-add-overlay" role="dialog" aria-modal="true" aria-label="添加新模型加入比拼">
        <div class="iq-share-card iq-add-modal-card">
          <div class="iq-share-head">
            <div class="iq-share-title-wrap">
              <h3>${iconSvg("plus", { size: 15 })}<span>添加新模型加入当前比拼</span></h3>
              <p>${escapeHtml(run.promptTitle || "自定义 SVG 测智")} · 当前 ${existingItems.length}/16 个（还可追加 ${remainingSlots} 个，不影响正在运行的动画）</p>
            </div>
            <button type="button" class="icon-btn" data-iq-close-add-models ${state.addModelsSubmitting ? "disabled" : ""} aria-label="关闭">${iconSvg("close", { size: 15 })}</button>
          </div>
          <div class="iq-share-body">
            <div class="iq-selected-strip" id="iqAddSelectedStrip">${selectedChipsHtml}</div>
            <div id="iqAddHeavyWarning">${renderHeavyWarningBarHtml(state.addDraftTargets, "add", { excludedKeys: existingKeys })}</div>
            <div id="iqAddError">${state.addModelsError ? `<div class="iq-share-error">${escapeHtml(state.addModelsError)}</div>` : ""}</div>
            <div class="iq-profile-matrix" id="iqAddMatrix">${profileBoxesHtml}</div>
          </div>
          <div class="iq-add-modal-foot">
            <button type="button" class="iq-mini-btn" data-iq-close-add-models ${state.addModelsSubmitting ? "disabled" : ""}>取消</button>
            <button type="button" id="iqAddSubmitBtn" class="btn-primary btn-xs" data-iq-submit-add-models ${!state.addDraftTargets.length || state.addModelsSubmitting ? "disabled" : ""}>
              ${renderAddModelsSubmitInnerHtml()}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function resolveSwapModelContext() {
    const run = state.activeRun;
    const item = (run?.items || []).find((i) => i.id === state.swapItemId) || null;
    const otherItems = (run?.items || []).filter((other) => other && other.id !== item?.id);
    const otherExistingKeys = new Set(otherItems.map((other) => buildTargetKey(other)));
    const otherExistingByBase = new Map();
    for (const other of otherItems) {
      const bk = buildBaseModelKey(other);
      if (!otherExistingByBase.has(bk)) otherExistingByBase.set(bk, []);
      otherExistingByBase.get(bk).push(other);
    }
    const profiles = sortProfilesByAvailability(getScopedProfiles()).sort((a, b) => {
      const aMatch = a.provider === item?.provider ? 0 : 1;
      const bMatch = b.provider === item?.provider ? 0 : 1;
      return aMatch - bMatch;
    });
    const byKey = state.catalog?.modelsByProfileKey || {};
    const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
    return { run, item, otherExistingKeys, otherExistingByBase, profiles, byKey, byProv };
  }

  function renderSwapSelectedPreviewInnerHtml(otherExistingKeys) {
    if (!state.swapDraftTarget) {
      return `<span class="iq-launch-sub">请在下方选择一个替代模型，提交后将保留原卡位并立即按当前同一道题重跑（超时 10 分钟）</span>`;
    }
    const target = state.swapDraftTarget;
    const modelObj = findModelForTarget(target);
    const supported = resolveModelSupportedEfforts(modelObj);
    const curEffort = normalizeEffortValue(target.effort);
    const effortChoices = curEffort && !supported.includes(curEffort)
      ? [...supported, curEffort]
      : supported;
    const isEffortTaken = (eff) => otherExistingKeys.has(buildTargetKey({ ...target, effort: eff }));
    const isHeavy = isHeavyPlanningModel(target.model, target.displayName);
    const effortControlHtml = effortChoices.length
      ? `<select class="iq-chip-effort-select" data-iq-swap-effort aria-label="模型思考程度" title="设置新模型的思考程度">
          <option value="" ${curEffort === "" ? "selected" : ""} ${curEffort !== "" && isEffortTaken("") ? "disabled" : ""}>模型默认</option>
          ${effortChoices.map((e) => `
            <option value="${escapeAttrSafe(e)}" ${curEffort === e ? "selected" : ""} ${curEffort !== e && isEffortTaken(e) ? "disabled" : ""}>${escapeHtml(formatEffortLabel(e))}</option>
          `).join("")}
        </select>`
      : `<span class="iq-chip-effort-fixed" title="该模型无独立思考程度选项">固定</span>`;
    return `
      <span class="iq-selected-chip ${isHeavy ? "is-heavy-planner" : ""}" data-no-i18n>
        ${providerIconSvg(target.provider, { size: 11 })}
        <span>${escapeHtml(target.profileLabel)} · ${escapeHtml(target.displayName)}</span>
        ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
        ${effortControlHtml}
      </span>
    `;
  }

  function renderSwapProfileChipsInnerHtml(profile, allProfiles, otherExistingKeys, otherExistingByBase, selectedBaseKey, byKey, byProv) {
    const provider = String(profile.provider || "").trim().toLowerCase();
    const profileId = String(profile.id || "default").trim() || "default";
    const profileKey = profile.key || `${provider}:${profileId}`;
    const distinctName = resolveDistinctProfileName(profile, allProfiles);
    const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
    const allModels = resolveProfileModelsList(profile, byKey, byProv);
    const mainModels = allModels.filter((m) => m?.section !== "overflow");
    const overflowModels = allModels.filter((m) => m?.section === "overflow");
    const orderedModels = [...mainModels, ...overflowModels];
    const isExpanded = state.expandedOverflowProfiles.has(profileKey);
    const visibleModels = isExpanded ? orderedModels : orderedModels.slice(0, 6);
    const hiddenCount = Math.max(0, orderedModels.length - visibleModels.length);

    const modelChipsHtml = visibleModels.map((m) => {
      const modelId = String(m.id || m.model || "").trim();
      const displayName = String(m.displayName || m.model || modelId).trim();
      const bKey = buildBaseModelKey({ provider, profileId, model: modelId });
      const isSelected = selectedBaseKey === bKey;
      const isInRun = (otherExistingByBase.get(bKey) || []).length > 0;
      const supported = resolveModelSupportedEfforts(m);
      const nextAddable = resolveNextAddableEffort(otherExistingKeys, [], { provider, profileId, model: modelId }, supported);
      const fullyInRun = nextAddable === null;
      const isDisabled = unavailable || fullyInRun;
      const isHeavy = isHeavyPlanningModel(modelId, displayName);
      const chipTitle = fullyInRun
        ? "该模型（所有可用思考强度）已在当前比拼其他卡位中"
        : isHeavy
          ? "重型规划模型：SVG 单题测智易深度思考超时，建议改选直控模型（如 Gemini 4 系列）"
          : "";
      return `
        <button
          type="button"
          class="iq-model-chip ${isSelected ? "is-selected" : ""} ${isInRun ? "is-already-in-run" : ""} ${isHeavy ? "is-heavy-planner" : ""}"
          data-iq-swap-pick-model="1"
          data-provider="${escapeAttrSafe(provider)}"
          data-profile-id="${escapeAttrSafe(profileId)}"
          data-profile-label="${escapeAttrSafe(distinctName)}"
          data-model="${escapeAttrSafe(modelId)}"
          data-display-name="${escapeAttrSafe(displayName)}"
          ${chipTitle ? `title="${escapeAttrSafe(chipTitle)}"` : ""}
          ${isDisabled ? "disabled" : ""}
          data-no-i18n
        >
          ${m.isDefault ? `<span class="iq-model-default-dot" title="默认模型"></span>` : ""}
          <span>${escapeHtml(displayName)}</span>
          ${isInRun ? `<span class="iq-model-in-run-tag">已在场</span>` : ""}
          ${isHeavy ? `<span class="iq-model-heavy-tag">重规划·易超时</span>` : ""}
        </button>
      `;
    }).join("");

    return `
      ${modelChipsHtml || `<span class="iq-launch-sub">未获取到模型列表</span>`}
      ${hiddenCount > 0 ? `
        <button type="button" class="iq-pill-btn" data-iq-swap-expand-models="${escapeAttrSafe(profileKey)}">+${hiddenCount} 更多</button>
      ` : ""}
      ${isExpanded && orderedModels.length > 6 ? `
        <button type="button" class="iq-pill-btn" data-iq-swap-expand-models="${escapeAttrSafe(profileKey)}">收起</button>
      ` : ""}
    `;
  }

  function renderSwapSubmitInnerHtml() {
    return `${iconSvg("rocket", { size: 12 })}<span>${state.swapSubmitting ? "正在切换…" : "确认换模型并开跑"}</span>`;
  }

  function patchSwapModelModalInPlace({ onlyProfileKey = "" } = {}) {
    if (!rootEl || !state.swapItemId || !state.activeRun || state.view !== "arena") return false;
    const matrixEl = rootEl.querySelector("#iqSwapMatrix");
    if (!matrixEl) {
      renderOverlayHostOnly();
      return true;
    }
    const { item, otherExistingKeys, otherExistingByBase, profiles, byKey, byProv } = resolveSwapModelContext();
    if (!item) {
      renderOverlayHostOnly();
      return true;
    }
    const selectedBaseKey = state.swapDraftTarget ? buildBaseModelKey(state.swapDraftTarget) : "";
    if (onlyProfileKey) {
      const profile = profiles.find((p) => (p.key || `${String(p.provider || "").trim().toLowerCase()}:${String(p.id || "default").trim() || "default"}`) === onlyProfileKey);
      const chipsEl = matrixEl.querySelector(`.iq-profile-box[data-iq-profile-box="${cssAttrEscape(onlyProfileKey)}"] .iq-model-chips`);
      if (!profile || !chipsEl) {
        renderOverlayHostOnly();
        return true;
      }
      chipsEl.innerHTML = renderSwapProfileChipsInnerHtml(profile, profiles, otherExistingKeys, otherExistingByBase, selectedBaseKey, byKey, byProv);
      return true;
    }
    const stripEl = rootEl.querySelector("#iqSwapSelectedStrip");
    const warnEl = rootEl.querySelector("#iqSwapHeavyWarning");
    const errEl = rootEl.querySelector("#iqSwapError");
    const submitBtn = rootEl.querySelector("#iqSwapSubmitBtn");
    if (!stripEl || !submitBtn) {
      renderOverlayHostOnly();
      return true;
    }
    stripEl.innerHTML = renderSwapSelectedPreviewInnerHtml(otherExistingKeys);
    if (warnEl) warnEl.innerHTML = renderHeavyWarningBarHtml(state.swapDraftTarget ? [state.swapDraftTarget] : [], "swap", { excludedKeys: otherExistingKeys });
    if (errEl) errEl.innerHTML = state.swapError ? `<div class="iq-share-error">${escapeHtml(state.swapError)}</div>` : "";
    submitBtn.innerHTML = renderSwapSubmitInnerHtml();
    submitBtn.disabled = !state.swapDraftTarget || state.swapSubmitting;
    for (const closeBtn of rootEl.querySelectorAll("[data-iq-close-swap-model]")) {
      closeBtn.disabled = state.swapSubmitting;
    }
    for (const profile of profiles) {
      const pk = profile.key || `${String(profile.provider || "").trim().toLowerCase()}:${String(profile.id || "default").trim() || "default"}`;
      const chipsEl = matrixEl.querySelector(`.iq-profile-box[data-iq-profile-box="${cssAttrEscape(pk)}"] .iq-model-chips`);
      if (chipsEl) {
        chipsEl.innerHTML = renderSwapProfileChipsInnerHtml(profile, profiles, otherExistingKeys, otherExistingByBase, selectedBaseKey, byKey, byProv);
      }
    }
    return true;
  }

  function renderSwapModelOverlayHtml() {
    if (!state.swapItemId || !state.activeRun || state.view !== "arena") return "";
    const { run, item, otherExistingKeys, otherExistingByBase, profiles, byKey, byProv } = resolveSwapModelContext();
    if (!item) return "";
    const blindHidden = isBlindHidden(run);
    const slotDesc = blindHidden
      ? (item.blindLabel || "匿名参赛者")
      : `${item.profileLabel || item.profileId} · ${item.displayName || item.model}`;

    const selectedPreviewHtml = renderSwapSelectedPreviewInnerHtml(otherExistingKeys);
    const selectedBaseKey = state.swapDraftTarget ? buildBaseModelKey(state.swapDraftTarget) : "";
    const profileBoxesHtml = profiles.length
      ? profiles.map((profile) => {
          const provider = String(profile.provider || "").trim().toLowerCase();
          const profileId = String(profile.id || "default").trim() || "default";
          const profileKey = profile.key || `${provider}:${profileId}`;
          const meta = profileHealthVisualMeta(profile);
          const distinctName = resolveDistinctProfileName(profile, profiles);
          const unavailable = profile?.installed === false || profile?.health?.disabled || profile?.needsLogin || profile?.authenticated === false;
          const weeklyPct = profile?.quota?.secondary?.remainingPercent ?? profile?.quota?.primary?.remainingPercent;
          const quotaText = Number.isFinite(Number(weeklyPct)) ? `余 ${Math.round(Number(weeklyPct))}%` : "";
          const badgeCls = meta.status === "healthy" ? "is-healthy" : (meta.status === "cooldown" || meta.status === "needs_login" ? "is-cooldown" : (meta.available ? "" : "is-unavailable"));

          return `
            <div class="iq-profile-box ${unavailable ? "is-unavailable" : ""}" data-iq-profile-box="${escapeAttrSafe(profileKey)}">
              <div class="iq-profile-box-head">
                <div class="iq-profile-box-id">
                  ${providerIconSvg(provider, { size: 14 })}
                  <span class="iq-profile-box-name" data-no-i18n>${escapeHtml(distinctName)}</span>
                  <span class="iq-profile-box-provider">${escapeHtml(providerDisplayName(provider))}</span>
                </div>
                <div class="iq-profile-meta-right">
                  ${quotaText ? `<span class="iq-profile-box-provider">${escapeHtml(quotaText)}</span>` : ""}
                  <span class="iq-health-badge ${badgeCls}">${escapeHtml(meta.badgeText)}</span>
                </div>
              </div>
              <div class="iq-model-chips">
                ${renderSwapProfileChipsInnerHtml(profile, profiles, otherExistingKeys, otherExistingByBase, selectedBaseKey, byKey, byProv)}
              </div>
            </div>
          `;
        }).join("")
      : `<div class="empty-state">未检测到已配置的 Agent 实例</div>`;

    return `
      <div class="iq-share-overlay iq-swap-overlay" role="dialog" aria-modal="true" aria-label="更换参赛模型">
        <div class="iq-share-card iq-add-modal-card">
          <div class="iq-share-head">
            <div class="iq-share-title-wrap">
              <h3>${iconSvg("split", { size: 15 })}<span>更换参赛模型</span></h3>
              <p>正在替换：${escapeHtml(slotDesc)}（保留当前卡位与原题，更换后立即重跑）</p>
            </div>
            <button type="button" class="icon-btn" data-iq-close-swap-model ${state.swapSubmitting ? "disabled" : ""} aria-label="关闭">${iconSvg("close", { size: 15 })}</button>
          </div>
          <div class="iq-share-body">
            <div class="iq-selected-strip" id="iqSwapSelectedStrip">${selectedPreviewHtml}</div>
            <div id="iqSwapHeavyWarning">${renderHeavyWarningBarHtml(state.swapDraftTarget ? [state.swapDraftTarget] : [], "swap", { excludedKeys: otherExistingKeys })}</div>
            <div id="iqSwapError">${state.swapError ? `<div class="iq-share-error">${escapeHtml(state.swapError)}</div>` : ""}</div>
            <div class="iq-profile-matrix" id="iqSwapMatrix">${profileBoxesHtml}</div>
          </div>
          <div class="iq-add-modal-foot">
            <button type="button" class="iq-mini-btn" data-iq-close-swap-model ${state.swapSubmitting ? "disabled" : ""}>取消</button>
            <button type="button" id="iqSwapSubmitBtn" class="btn-primary btn-xs" data-iq-submit-swap-model ${!state.swapDraftTarget || state.swapSubmitting ? "disabled" : ""}>
              ${renderSwapSubmitInnerHtml()}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function renderOverlayHostOnly({ preserveScroll = true } = {}) {
    const host = rootEl?.querySelector("#iqOverlayHost");
    if (!host) return;
    const snap = preserveScroll ? captureSubtreeUiState(host) : null;
    host.innerHTML = `${renderShareOverlayHtml()}${renderRecordOverlayHtml()}${renderAddModelsOverlayHtml()}${renderSwapModelOverlayHtml()}`;
    if (snap) {
      restoreSubtreeUiState(host, snap, { restoreFocus: true });
    }
  }

  function renderLightboxHostOnly({ preserveScroll = true } = {}) {
    const host = rootEl?.querySelector("#iqLightboxHost");
    if (!host) {
      renderAll({ preserveScroll });
      return;
    }
    const snap = preserveScroll ? captureSubtreeUiState(host) : null;
    host.innerHTML = renderLightboxHtml();
    if (snap) {
      restoreSubtreeUiState(host, snap, { restoreFocus: true });
    }
  }

  function appendNewCardsToArenaDom(addedItems = []) {
    if (!rootEl || !state.activeRun || state.view !== "arena") return false;
    const grid = rootEl.querySelector(".iq-arena-grid");
    if (!grid) return false;
    const addCard = grid.querySelector(".iq-add-card");
    for (const item of Array.isArray(addedItems) ? addedItems : []) {
      if (!item?.id) continue;
      if (grid.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"]`)) continue;
      const wrapper = document.createElement("div");
      wrapper.innerHTML = renderCardHtml(item, state.activeRun);
      const nextCard = wrapper.firstElementChild;
      if (!nextCard) continue;
      if (addCard && addCard.parentElement === grid) {
        grid.insertBefore(nextCard, addCard);
      } else {
        grid.appendChild(nextCard);
      }
    }
    const totalCount = state.activeRun.items?.length || 0;
    const remainingSlots = Math.max(0, 16 - totalCount);
    const subEl = grid.querySelector("[data-iq-add-card-sub]");
    if (remainingSlots <= 0) {
      if (addCard) addCard.remove();
    } else if (subEl) {
      subEl.textContent = `用当前同一道题立即开跑（还可加 ${remainingSlots} 个）`;
    }
    const openBtn = rootEl.querySelector("[data-iq-open-add-models]");
    if (openBtn) {
      openBtn.disabled = remainingSlots <= 0;
    }
    ensureRunningStopButton();
    patchRunProgressHeader();
    syncLiveTimer();
    return true;
  }

  function resetRecordStageFramesSync() {
    if (!rootEl || !state.activeRun) return;
    for (const frame of rootEl.querySelectorAll("iframe.iq-record-frame[data-iq-record-item-id]")) {
      const item = state.activeRun.items?.find((i) => i.id === frame.dataset.iqRecordItemId);
      if (item?.svg) {
        frame.srcdoc = buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: false });
      }
    }
  }

  async function startStageVideoRecording() {
    if (!supportsBrowserRecording() || !state.activeRun || state.recordPhase === "recording") return;
    cleanupRecorderResources({ revokePreview: true, abort: false });
    activeRecordAborted = false;
    state.recordError = "";
    state.recordStatusText = "请在浏览器弹窗中选择「当前标签页」并允许共享…";
    renderRecordControlsOnly();

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 30, max: 60 },
        },
        audio: false,
        preferCurrentTab: true,
        selfBrowserSurface: "include",
        surfaceSwitching: "exclude",
      });
    } catch (err) {
      state.recordPhase = "error";
      state.recordStatusText = "";
      state.recordError = err?.name === "NotAllowedError"
        ? "已取消屏幕共享授权"
        : (err?.message || "无法启动浏览器录屏");
      renderRecordControlsOnly();
      return;
    }

    if (!state.recordModalOpen || !state.open || activeRecordAborted) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      return;
    }

    activeRecordStream = stream;
    const videoTrack = stream.getVideoTracks()[0];
    const stageEl = rootEl?.querySelector("#iqRecordStage");
    if (
      videoTrack
      && stageEl
      && typeof videoTrack.cropTo === "function"
      && globalThis.CropTarget
      && typeof globalThis.CropTarget.fromElement === "function"
    ) {
      try {
        const cropTarget = await globalThis.CropTarget.fromElement(stageEl);
        await videoTrack.cropTo(cropTarget);
      } catch {
        // Fallback silently to full captured tab if CropTarget is declined or non-current tab picked.
      }
    }

    const format = pickSupportedRecordingFormat();
    const MR = globalThis.MediaRecorder;
    let recorder;
    try {
      const opts = format.mimeType
        ? { mimeType: format.mimeType, videoBitsPerSecond: 6_000_000 }
        : { videoBitsPerSecond: 6_000_000 };
      recorder = new MR(stream, opts);
    } catch {
      recorder = new MR(stream);
    }
    activeMediaRecorder = recorder;
    activeRecordChunks = [];

    resetRecordStageFramesSync();
    await new Promise((r) => setTimeout(r, 140));

    if (!state.recordModalOpen || activeRecordAborted) {
      cleanupRecorderResources({ revokePreview: false, abort: true });
      return;
    }

    const targetDurationMs = Math.max(3, Number(state.recordDurationSec) || 8) * 1000;
    const startedAt = Date.now();
    state.recordPhase = "recording";
    state.recordElapsedSec = 0;
    state.recordStatusText = "同步重播录制中…";
    renderRecordControlsOnly();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        activeRecordChunks.push(ev.data);
      }
    };

    const finishStop = () => {
      stopRecordTimer();
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch {}
      }
    };

    if (videoTrack) {
      videoTrack.addEventListener("ended", () => {
        finishStop();
      }, { once: true });
    }

    recorder.onstop = () => {
      stopRecordTimer();
      const chunks = [...activeRecordChunks];
      const streamRef = activeRecordStream;
      activeMediaRecorder = null;
      activeRecordStream = null;
      activeRecordChunks = [];
      if (streamRef) {
        for (const tTrack of streamRef.getTracks()) {
          try { tTrack.stop(); } catch {}
        }
      }
      if (activeRecordAborted || !chunks.length) {
        state.recordPhase = "idle";
        state.recordStatusText = "";
        if (state.open && state.recordModalOpen) renderRecordControlsOnly();
        return;
      }
      const actualMime = recorder.mimeType || format.mimeType || "video/webm";
      const ext = actualMime.includes("mp4") ? "mp4" : "webm";
      const blob = new Blob(chunks, { type: actualMime });
      const objUrl = URL.createObjectURL(blob);
      const safeId = String(state.activeRun?.promptId || "svg-iq").replace(/[^a-zA-Z0-9._-]+/g, "-");
      const filename = `svg-iq-${safeId}-${state.recordDurationSec}s.${ext}`;
      if (state.recordPreviewUrl) {
        try { URL.revokeObjectURL(state.recordPreviewUrl); } catch {}
      }
      state.recordPreviewUrl = objUrl;
      state.recordDownloadName = filename;
      state.recordPhase = "done";
      state.recordElapsedSec = state.recordDurationSec;
      state.recordStatusText = `录制完成（${formatByteSize(blob.size)}），已自动下载`;

      if (typeof document !== "undefined") {
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      if (state.open && state.recordModalOpen) {
        renderRecordControlsOnly();
      }
      onToast("对比视频已保存", { detail: filename });
    };

    recorder.onerror = () => {
      cleanupRecorderResources({ revokePreview: false, abort: true });
      state.recordPhase = "error";
      state.recordStatusText = "";
      state.recordError = "视频编码器异常，请重试或改用 HTML 链接分享";
      if (state.open && state.recordModalOpen) renderRecordControlsOnly();
    };

    recorder.start(250);
    activeRecordTimer = setInterval(() => {
      const elapsedMs = Date.now() - startedAt;
      state.recordElapsedSec = Math.min(state.recordDurationSec, elapsedMs / 1000);
      const statusEl = rootEl?.querySelector(".iq-record-status");
      const stopBtn = rootEl?.querySelector("[data-iq-stop-record] span");
      const rem = Math.max(0, Math.ceil((targetDurationMs - elapsedMs) / 1000));
      if (statusEl) statusEl.textContent = `同步重播录制中… ${rem}s`;
      if (stopBtn) stopBtn.textContent = `立即完成 (${rem}s)`;
      if (elapsedMs >= targetDurationMs) {
        finishStop();
      }
    }, 250);
  }

  function renderAll({ preserveScroll = true } = {}) {
    if (!rootEl) return;
    const snap = preserveScroll ? captureSubtreeUiState(rootEl) : null;
    let bodyHtml = "";
    if (state.view === "arena") bodyHtml = renderArenaViewHtml();
    else if (state.view === "history") bodyHtml = renderHistoryViewHtml();
    else bodyHtml = renderSetupViewHtml();

    rootEl.innerHTML = `
      ${renderHeaderHtml()}
      <div class="iq-bench-body">${bodyHtml}</div>
      <div id="iqLightboxHost">${renderLightboxHtml()}</div>
      <div id="iqOverlayHost">${renderShareOverlayHtml()}${renderRecordOverlayHtml()}${renderAddModelsOverlayHtml()}${renderSwapModelOverlayHtml()}</div>
    `;
    if (snap) {
      restoreSubtreeUiState(rootEl, snap, { restoreFocus: true });
    }
    syncLiveTimer();
  }

  function patchRunProgressHeader() {
    const run = state.activeRun;
    if (!run || !rootEl) return;
    const done = (run.items || []).filter((i) => !["queued", "running"].includes(i.status)).length;
    const total = run.items?.length || 0;
    const badge = rootEl.querySelector("[data-iq-run-progress]");
    if (badge) {
      badge.textContent = `${done}/${total}`;
      badge.classList.toggle("is-live", run.status === "running");
    }
    const statusPill = rootEl.querySelector("[data-iq-run-status]");
    if (statusPill) {
      statusPill.className = `iq-status-pill is-${run.status === "running" ? "running" : (run.status === "completed" ? "completed" : "queued")}`;
      statusPill.textContent = run.status === "running"
        ? "并行测评中"
        : run.status === "completed"
          ? "测评完成"
          : run.status === "partial"
            ? "部分完成"
            : run.status === "cancelled"
              ? "已取消"
              : "已结束";
    }
  }

  function patchSingleCardDom(item) {
    if (!rootEl || !state.activeRun || state.view !== "arena") return false;
    const card = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"]`);
    if (!card) return false;
    const wrapper = document.createElement("div");
    wrapper.innerHTML = renderCardHtml(item, state.activeRun);
    const nextCard = wrapper.firstElementChild;
    if (!nextCard) return false;
    card.replaceWith(nextCard);
    patchRunProgressHeader();
    syncLiveTimer();
    return true;
  }

  function patchCardProgressInPlace(item) {
    if (!rootEl || !state.activeRun || state.view !== "arena") return false;
    const card = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"]`);
    if (!card) return false;
    if (item.status === "queued" || !card.classList.contains("is-running")) {
      return patchSingleCardDom(item);
    }
    const badge = card.querySelector("[data-iq-status-pill]");
    const effortPill = card.querySelector("[data-iq-effort-pill]");
    const phaseEl = card.querySelector("[data-iq-live-phase]");
    const metricsEl = card.querySelector("[data-iq-live-metrics]");
    if (!phaseEl || !metricsEl) {
      return patchSingleCardDom(item);
    }
    if (effortPill) {
      const identity = formatContestantName(item, state.activeRun);
      effortPill.textContent = identity.effortLabel || "";
      effortPill.classList.toggle("is-default", Boolean(identity.effortIsDefault));
      effortPill.title = identity.effortTitle || "";
      effortPill.hidden = !identity.effortLabel;
    }
    if (badge) badge.textContent = statusBadgeMeta(item).text;
    phaseEl.textContent = item.phase || "生成中…";
    const elapsed = item.startedAt ? Math.max(item.durationMs || 0, Date.now() - item.startedAt) : (item.durationMs || 0);
    const parts = [
      `<span data-iq-live-elapsed>${escapeHtml(formatBenchDuration(elapsed))}</span>`,
      item.charCount > 0 ? formatByteSize(item.charCount) : "",
      item.estTokensPerSec ? `${item.estTokensPerSec} tok/s` : "",
    ].filter(Boolean);
    metricsEl.innerHTML = parts.join(" · ");
    patchRunProgressHeader();
    return true;
  }

  function patchAllIframeDocs() {
    if (!rootEl || !state.activeRun || state.view !== "arena") return;
    for (const item of state.activeRun.items || []) {
      if (!item.svg) continue;
      const frame = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"] iframe.iq-svg-frame`);
      if (frame) {
        frame.srcdoc = buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: state.paused });
      }
    }
    const lbFrame = rootEl.querySelector("#iqLightboxFrame");
    if (lbFrame && state.lightboxItemId) {
      const lbItem = state.activeRun.items?.find((i) => i.id === state.lightboxItemId);
      if (lbItem?.svg) {
        lbFrame.srcdoc = buildSvgSandboxDoc(lbItem.svg, { backdrop: state.backdrop, paused: state.paused });
      }
    }
  }

  async function refreshCatalogAndRuns() {
    state.loading = true;
    state.catalogError = "";
    if (state.open && !state.catalog) {
      renderAll();
    }
    try {
      const [catalogResult, runsResult] = await Promise.allSettled([
        apiGet("api/iq-bench/catalog"),
        apiGet("api/iq-bench/runs?limit=25"),
      ]);
      if (catalogResult.status === "fulfilled") {
        if (Array.isArray(catalogResult.value?.prompts) && catalogResult.value.prompts.length > 0) {
          state.catalog = catalogResult.value;
          state.catalogError = "";
        } else {
          state.catalogError = "题库返回为空，请点击重新加载重试";
        }
      } else {
        const err = catalogResult.reason;
        if (Number(err?.status) === 404 || /路由不存在/.test(String(err?.message || ""))) {
          state.catalogError = "后端服务尚未加载测智接口（404），请重启 Agent Control 服务后点击重新加载";
        } else {
          state.catalogError = err?.message || "加载题库失败，请检查网络连接后重试";
        }
        onToast("加载测智题库失败", { detail: err?.message || "", error: true });
      }
      if (runsResult.status === "fulfilled" && Array.isArray(runsResult.value?.runs)) {
        state.runs = runsResult.value.runs;
      }
      const preset = currentPreset();
      if (preset && !state.customMode && !state.promptTextDraft) {
        syncDraftFromPreset(preset);
      }
      ensureInitialTargets();
    } finally {
      state.loading = false;
      if (state.open) renderAll();
    }
  }

  async function open({ runId = "" } = {}) {
    if (!dialogEl || !rootEl) return;
    state.open = true;
    state.lightboxItemId = "";
    if (runId) {
      await openRunById(runId);
    } else {
      renderAll();
    }
    if (!dialogEl.open && typeof dialogEl.showModal === "function") {
      dialogEl.showModal();
    }
    await refreshCatalogAndRuns();
  }

  function teardownModalState() {
    state.open = false;
    state.lightboxItemId = "";
    state.shareModalOpen = false;
    state.recordModalOpen = false;
    state.recordPhase = "idle";
    state.recordStatusText = "";
    state.recordError = "";
    state.addModelsModalOpen = false;
    state.addModelsSubmitting = false;
    state.addModelsError = "";
    state.addDraftTargets = [];
    state.swapItemId = "";
    state.swapDraftTarget = null;
    state.swapSubmitting = false;
    state.swapError = "";
    if (state.noteSaveTimer) {
      clearTimeout(state.noteSaveTimer);
      state.noteSaveTimer = null;
    }
    cleanupRecorderResources({ revokePreview: true, abort: true });
    stopLiveTimer();
  }

  function close() {
    teardownModalState();
    if (dialogEl?.open) dialogEl.close();
  }

  async function openRunById(runId) {
    try {
      const res = await apiGet(`api/iq-bench/runs/${encodeURIComponent(runId)}`);
      if (res?.run) {
        const previewSvg = resolveRunPreviewSvg(res.run);
        if (previewSvg) {
          const existing = (state.runs || []).find((r) => r.id === res.run.id);
          if (existing && !existing.previewSvg) existing.previewSvg = previewSvg;
        }
        state.activeRun = res.run;
        state.view = "arena";
        state.lightboxItemId = "";
        state.shareModalOpen = false;
        state.shareError = "";
        state.recordModalOpen = false;
        state.recordPhase = "idle";
        state.addModelsModalOpen = false;
        state.addModelsSubmitting = false;
        state.addModelsError = "";
        state.addDraftTargets = [];
        state.swapItemId = "";
        state.swapDraftTarget = null;
        state.swapSubmitting = false;
        state.swapError = "";
        cleanupRecorderResources({ revokePreview: true, abort: true });
        renderAll({ preserveScroll: false });
      }
    } catch (err) {
      onToast("加载测智记录失败", { detail: err?.message || "", error: true });
    }
  }

  async function launchRun() {
    if (state.launching || !state.selectedTargets.length) return;
    const promptText = String(state.promptTextDraft || "").trim();
    if (!promptText) {
      onToast("请填写或选择测智题目", { error: true });
      return;
    }
    state.launching = true;
    renderAll();
    try {
      const res = await apiPost("api/iq-bench/runs", {
        promptId: state.customMode ? "" : state.selectedPromptId,
        customPrompt: promptText,
        title: state.promptTitleDraft,
        targets: state.selectedTargets,
        effort: "",
        blindMode: state.blindMode,
      });
      if (res?.run) {
        state.activeRun = res.run;
        state.runs = [res.run, ...(state.runs || []).filter((r) => r.id !== res.run.id)];
        state.view = "arena";
        state.lightboxItemId = "";
      }
    } catch (err) {
      onToast("启动 SVG 测智失败", { detail: err?.message || "", error: true });
    } finally {
      state.launching = false;
      renderAll({ preserveScroll: state.view !== "arena" });
    }
  }

  async function saveEvaluation(itemId, patch) {
    if (!state.activeRun) return;
    try {
      const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/rate`, {
        itemId,
        ...patch,
      });
      if (res?.run) {
        state.activeRun = res.run;
        const idx = state.runs.findIndex((r) => r.id === res.run.id);
        if (idx >= 0) state.runs[idx] = res.run;
      }
    } catch (err) {
      onToast("保存评分失败", { detail: err?.message || "", error: true });
    }
  }

  function handleSseEvent(payload = {}) {
    if (!payload?.kind) return;
    if (payload.kind === "run_started" && payload.run) {
      state.runs = [payload.run, ...(state.runs || []).filter((r) => r.id !== payload.run.id)];
      if (state.activeRun?.id === payload.run.id) {
        state.activeRun = payload.run;
        if (state.open && state.view === "arena") renderAll();
      }
      return;
    }

    if (payload.kind === "run_deleted" && payload.runId) {
      state.runs = (state.runs || []).filter((r) => r.id !== payload.runId);
      if (state.activeRun?.id === payload.runId) {
        state.activeRun = null;
        if (state.open && state.view === "arena") {
          state.view = "setup";
          renderAll();
        }
      } else if (state.open && state.view === "history") {
        renderAll();
      }
      return;
    }

    if (payload.kind === "run_completed" && payload.run) {
      const idx = (state.runs || []).findIndex((r) => r.id === payload.run.id);
      if (idx >= 0) state.runs[idx] = payload.run;
      if (state.activeRun?.id === payload.run.id) {
        state.activeRun = payload.run;
        if (state.open && state.view === "arena") {
          const toolbar = rootEl?.querySelector(".iq-arena-toolbar");
          if (toolbar) {
            patchRunProgressHeader();
            const cancelBtn = rootEl.querySelector("[data-iq-cancel-run]");
            if (cancelBtn) cancelBtn.remove();
          }
          syncLiveTimer();
        }
      }
      return;
    }

    if (payload.kind === "items_added" && payload.runId) {
      if (payload.run) {
        const idx = (state.runs || []).findIndex((r) => r.id === payload.run.id);
        if (idx >= 0) state.runs[idx] = payload.run;
      }
      if (state.activeRun?.id === payload.runId) {
        if (!Array.isArray(state.activeRun.items)) state.activeRun.items = [];
        const existingIds = new Set(state.activeRun.items.map((i) => i.id));
        const newlyMerged = [];
        for (const added of Array.isArray(payload.items) ? payload.items : []) {
          if (!added?.id || existingIds.has(added.id)) continue;
          existingIds.add(added.id);
          state.activeRun.items.push(added);
          newlyMerged.push(added);
        }
        state.activeRun.status = payload.run?.status || "running";
        state.activeRun.completedAt = 0;
        if (state.open && state.view === "arena") {
          appendNewCardsToArenaDom(newlyMerged);
        }
      }
      return;
    }

    if ((payload.kind === "item_updated" || payload.kind === "item_completed") && payload.runId && payload.item) {
      if (state.activeRun?.id !== payload.runId) return;
      const items = state.activeRun.items || (state.activeRun.items = []);
      const idx = items.findIndex((i) => i.id === payload.item.id);
      if (idx < 0) {
        items.push(payload.item);
        if (state.open && state.view === "arena") {
          appendNewCardsToArenaDom([payload.item]);
        }
        return;
      }
      items[idx] = payload.item;
      if (!state.open || state.view !== "arena") return;
      if (payload.kind === "item_updated") {
        patchCardProgressInPlace(payload.item);
      } else {
        patchSingleCardDom(payload.item);
        if (state.lightboxItemId === payload.item.id) {
          renderLightboxHostOnly();
        }
      }
      return;
    }

    if (payload.kind === "run_updated" && payload.runId && state.activeRun?.id === payload.runId) {
      if (typeof payload.blindRevealed === "boolean") {
        const changed = state.activeRun.blindRevealed !== payload.blindRevealed;
        state.activeRun.blindRevealed = payload.blindRevealed;
        if (changed && state.open && state.view === "arena" && rootEl) {
          for (const item of state.activeRun.items || []) {
            const head = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"] .iq-card-head`);
            if (head) head.innerHTML = renderCardHeaderInnerHtml(item, state.activeRun);
          }
          const revealBtn = rootEl.querySelector("[data-iq-reveal]");
          if (revealBtn) revealBtn.remove();
        }
      }
      if (payload.item) {
        const idx = (state.activeRun.items || []).findIndex((i) => i.id === payload.item.id);
        if (idx >= 0) state.activeRun.items[idx] = payload.item;
      }
    }
  }

  function bindDomEvents() {
    if (!dialogEl || !rootEl) return;

    dialogEl.addEventListener("close", () => {
      teardownModalState();
    });

    dialogEl.addEventListener("click", (e) => {
      if (e.target === dialogEl) close();
    });

    rootEl.addEventListener("input", (e) => {
      if (e.target.id === "iqPromptTextArea") {
        state.promptTextDraft = e.target.value;
        const launchBtn = rootEl.querySelector("[data-iq-launch]");
        if (launchBtn) {
          launchBtn.disabled = !state.selectedTargets.length || !state.promptTextDraft.trim() || state.launching;
        }
      } else if (e.target.id === "iqCustomTitleInput") {
        state.promptTitleDraft = e.target.value;
      } else if (e.target.id === "iqJudgeNoteInput") {
        const itemId = e.target.dataset.iqNoteItem || "";
        const item = state.activeRun?.items?.find((i) => i.id === itemId);
        if (item) item.note = e.target.value;
        clearTimeout(state.noteSaveTimer);
        state.noteSaveTimer = setTimeout(() => {
          void saveEvaluation(itemId, { note: e.target.value });
        }, 450);
      }
    });

    rootEl.addEventListener("change", (e) => {
      if (e.target.matches("[data-iq-item-effort]")) {
        const targetKey = e.target.dataset.iqItemEffort || "";
        const nextEffort = e.target.value || "";
        state.selectedTargets = updateTargetEffort(state.selectedTargets, targetKey, nextEffort);
        patchSetupModelSelection();
        return;
      }
      if (e.target.matches("[data-iq-add-item-effort]")) {
        const targetKey = e.target.dataset.iqAddItemEffort || "";
        const nextEffort = normalizeEffortValue(e.target.value || "");
        const existingKeys = new Set((state.activeRun?.items || []).map((i) => buildTargetKey(i)));
        const idx = state.addDraftTargets.findIndex((tItem) => buildTargetKey(tItem) === targetKey);
        if (idx >= 0) {
          const updated = { ...state.addDraftTargets[idx], effort: nextEffort };
          const nextKey = buildTargetKey(updated);
          const collidesExisting = existingKeys.has(nextKey);
          const collidesDraft = state.addDraftTargets.some((tItem, i) => i !== idx && buildTargetKey(tItem) === nextKey);
          if (!collidesExisting && !collidesDraft) {
            state.addDraftTargets[idx] = updated;
            state.addModelsError = "";
          }
        }
        patchAddModelsModalInPlace();
        return;
      }
      if (e.target.matches("[data-iq-swap-effort]") && state.swapDraftTarget && state.activeRun) {
        const nextEffort = normalizeEffortValue(e.target.value || "");
        const otherKeys = new Set(
          (state.activeRun.items || [])
            .filter((other) => other.id !== state.swapItemId)
            .map((other) => buildTargetKey(other)),
        );
        const updated = { ...state.swapDraftTarget, effort: nextEffort };
        if (!otherKeys.has(buildTargetKey(updated))) {
          state.swapDraftTarget = updated;
          state.swapError = "";
        }
        patchSwapModelModalInPlace();
        return;
      }
      if (e.target.matches("[data-iq-criterion]")) {
        const itemId = e.target.dataset.iqCriterionItem || "";
        const criterion = e.target.dataset.iqCriterion || "";
        const item = state.activeRun?.items?.find((i) => i.id === itemId);
        if (!item || !criterion) return;
        const nextSet = new Set(Array.isArray(item.checkedCriteria) ? item.checkedCriteria : []);
        if (e.target.checked) nextSet.add(criterion);
        else nextSet.delete(criterion);
        item.checkedCriteria = [...nextSet];
        void saveEvaluation(itemId, { checkedCriteria: item.checkedCriteria });
        return;
      }
      if (e.target.matches("[data-iq-share-hide-profiles]")) {
        state.shareHideProfiles = Boolean(e.target.checked);
        return;
      }
      if (e.target.matches("[data-iq-record-hide-profiles]")) {
        state.recordHideProfiles = Boolean(e.target.checked);
        renderOverlayHostOnly();
      }
    });

    rootEl.addEventListener("click", async (e) => {
      if (e.target.closest("[data-iq-close]")) {
        close();
        return;
      }
      const replaceHeavyBtn = e.target.closest("[data-iq-replace-heavy]");
      if (replaceHeavyBtn) {
        const ctx = replaceHeavyBtn.dataset.iqReplaceHeavy;
        if (ctx === "setup") {
          const next = [];
          const seen = new Set();
          for (const tItem of state.selectedTargets) {
            const candidate = isHeavyPlanningModel(tItem.model, tItem.displayName)
              ? (findDirectReplacementForTarget(tItem) || tItem)
              : tItem;
            const k = buildTargetKey(candidate);
            if (seen.has(k)) continue;
            seen.add(k);
            next.push(candidate);
          }
          state.selectedTargets = next;
          patchSetupModelSelection();
          onToast("已切换为直控模型");
        } else if (ctx === "add" && state.activeRun) {
          const existingKeys = new Set((state.activeRun.items || []).map((i) => buildTargetKey(i)));
          const next = [];
          for (const tItem of state.addDraftTargets) {
            if (!isHeavyPlanningModel(tItem.model, tItem.displayName)) {
              next.push(tItem);
              continue;
            }
            const alt = findDirectReplacementForTarget(tItem);
            if (!alt) {
              next.push(tItem);
              continue;
            }
            const supported = resolveModelSupportedEfforts(findModelForTarget(alt));
            const nextEff = resolveNextAddableEffort(existingKeys, next, alt, supported);
            next.push(nextEff === null ? tItem : { ...alt, effort: nextEff });
          }
          state.addDraftTargets = next;
          state.addModelsError = "";
          patchAddModelsModalInPlace();
          onToast("已切换为直控模型");
        } else if (ctx === "swap" && state.swapDraftTarget && state.activeRun) {
          const alt = findDirectReplacementForTarget(state.swapDraftTarget);
          if (alt) {
            const otherKeys = new Set(
              (state.activeRun.items || [])
                .filter((other) => other.id !== state.swapItemId)
                .map((other) => buildTargetKey(other)),
            );
            const supported = resolveModelSupportedEfforts(findModelForTarget(alt));
            const nextEff = resolveNextAddableEffort(otherKeys, [], alt, supported);
            if (nextEff !== null) {
              state.swapDraftTarget = { ...alt, effort: nextEff };
              state.swapError = "";
              patchSwapModelModalInPlace();
              onToast("已切换为直控模型");
            }
          }
        }
        return;
      }
      const openSwapBtn = e.target.closest("[data-iq-open-swap-model]");
      if (openSwapBtn && state.activeRun) {
        const itemId = openSwapBtn.dataset.iqOpenSwapModel;
        const item = (state.activeRun.items || []).find((i) => i.id === itemId);
        if (!item || item.status === "running") return;
        const otherKeys = new Set(
          (state.activeRun.items || [])
            .filter((other) => other.id !== item.id)
            .map((other) => buildTargetKey(other)),
        );
        let initialDraft = null;
        const alt = findDirectReplacementForTarget(item);
        if (alt && buildBaseModelKey(alt) !== buildBaseModelKey(item)) {
          const supported = resolveModelSupportedEfforts(findModelForTarget(alt));
          const eff = resolveNextAddableEffort(otherKeys, [], alt, supported);
          if (eff !== null) {
            initialDraft = { ...alt, effort: eff };
          }
        }
        state.shareModalOpen = false;
        state.recordModalOpen = false;
        state.addModelsModalOpen = false;
        state.swapItemId = item.id;
        state.swapDraftTarget = initialDraft;
        state.swapSubmitting = false;
        state.swapError = "";
        renderOverlayHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-close-swap-model]") || e.target.classList?.contains("iq-swap-overlay")) {
        if (state.swapSubmitting) return;
        state.swapItemId = "";
        state.swapDraftTarget = null;
        state.swapError = "";
        renderOverlayHostOnly();
        return;
      }
      const swapExpandBtn = e.target.closest("[data-iq-swap-expand-models]");
      if (swapExpandBtn) {
        const key = swapExpandBtn.dataset.iqSwapExpandModels;
        if (state.expandedOverflowProfiles.has(key)) state.expandedOverflowProfiles.delete(key);
        else state.expandedOverflowProfiles.add(key);
        patchSwapModelModalInPlace({ onlyProfileKey: key });
        return;
      }
      const swapPickChip = e.target.closest("[data-iq-swap-pick-model]");
      if (swapPickChip && !swapPickChip.disabled && state.activeRun) {
        const candidateBase = {
          provider: swapPickChip.dataset.provider,
          profileId: swapPickChip.dataset.profileId,
          profileLabel: swapPickChip.dataset.profileLabel,
          model: swapPickChip.dataset.model,
          displayName: swapPickChip.dataset.displayName,
        };
        const otherKeys = new Set(
          (state.activeRun.items || [])
            .filter((other) => other.id !== state.swapItemId)
            .map((other) => buildTargetKey(other)),
        );
        const supported = resolveModelSupportedEfforts(findModelForTarget(candidateBase));
        const nextEffort = resolveNextAddableEffort(otherKeys, [], candidateBase, supported);
        if (nextEffort === null) {
          state.swapError = "该模型（所有可用思考强度）已在当前比拼其他卡位中";
          patchSwapModelModalInPlace();
          return;
        }
        state.swapDraftTarget = { ...candidateBase, effort: nextEffort };
        state.swapError = "";
        patchSwapModelModalInPlace();
        return;
      }
      if (e.target.closest("[data-iq-submit-swap-model]") && state.activeRun && state.swapItemId && state.swapDraftTarget && !state.swapSubmitting) {
        state.swapSubmitting = true;
        state.swapError = "";
        patchSwapModelModalInPlace();
        try {
          const runId = state.activeRun.id;
          const itemId = state.swapItemId;
          const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(runId)}/replace-item`, {
            itemId,
            target: state.swapDraftTarget,
          });
          if (state.activeRun?.id === runId) {
            const updatedItem = res?.item;
            if (updatedItem) {
              const idx = (state.activeRun.items || []).findIndex((i) => i.id === itemId);
              if (idx >= 0) state.activeRun.items[idx] = updatedItem;
            }
            state.activeRun.status = res?.run?.status || "running";
            state.activeRun.completedAt = 0;
            if (res?.run) {
              state.activeRun.timeoutMs = res.run.timeoutMs || state.activeRun.timeoutMs;
              const runIdx = (state.runs || []).findIndex((r) => r.id === res.run.id);
              if (runIdx >= 0) state.runs[runIdx] = res.run;
            }
            state.swapItemId = "";
            state.swapDraftTarget = null;
            state.swapError = "";
            renderOverlayHostOnly();
            if (updatedItem) patchSingleCardDom(updatedItem);
            ensureRunningStopButton();
            syncLiveTimer();
            onToast("已更换模型并重新开跑");
          }
        } catch (err) {
          state.swapError = err?.message || "换模型失败";
        } finally {
          state.swapSubmitting = false;
          if (state.open && state.swapItemId) patchSwapModelModalInPlace();
        }
        return;
      }
      if (e.target.closest("[data-iq-open-add-models]") && state.activeRun) {
        if ((state.activeRun.items?.length || 0) >= 16) {
          onToast("当前同台对比已达上限（最多 16 个模型）", { error: true });
          return;
        }
        state.shareModalOpen = false;
        state.recordModalOpen = false;
        state.addModelsModalOpen = true;
        state.addModelsSubmitting = false;
        state.addModelsError = "";
        state.addDraftTargets = [];
        renderOverlayHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-close-add-models]") || e.target.classList?.contains("iq-add-overlay")) {
        if (state.addModelsSubmitting) return;
        state.addModelsModalOpen = false;
        state.addModelsError = "";
        state.addDraftTargets = [];
        renderOverlayHostOnly();
        return;
      }
      const addExpandBtn = e.target.closest("[data-iq-add-expand-models]");
      if (addExpandBtn) {
        const key = addExpandBtn.dataset.iqAddExpandModels;
        if (state.expandedOverflowProfiles.has(key)) state.expandedOverflowProfiles.delete(key);
        else state.expandedOverflowProfiles.add(key);
        patchAddModelsModalInPlace({ onlyProfileKey: key });
        return;
      }
      const addDupBtn = e.target.closest("[data-iq-add-dup-effort]");
      if (addDupBtn && state.activeRun) {
        const targetKey = addDupBtn.dataset.iqAddDupEffort || "";
        const existingItems = state.activeRun.items || [];
        const remainingSlots = Math.max(0, 16 - existingItems.length);
        if (state.addDraftTargets.length < remainingSlots) {
          const src = state.addDraftTargets.find((tItem) => buildTargetKey(tItem) === targetKey);
          if (src) {
            const existingKeys = new Set(existingItems.map((i) => buildTargetKey(i)));
            const supported = resolveModelSupportedEfforts(findModelForTarget(src));
            const nextEff = resolveNextAddableEffort(existingKeys, state.addDraftTargets, src, supported);
            if (nextEff !== null) {
              state.addDraftTargets = [...state.addDraftTargets, { ...src, effort: nextEff }];
              state.addModelsError = "";
              patchAddModelsModalInPlace();
            }
          }
        }
        return;
      }
      const addRemoveBtn = e.target.closest("[data-iq-add-remove-target]");
      if (addRemoveBtn) {
        const key = addRemoveBtn.dataset.iqAddRemoveTarget || "";
        state.addDraftTargets = state.addDraftTargets.filter((tItem) => buildTargetKey(tItem) !== key);
        state.addModelsError = "";
        patchAddModelsModalInPlace();
        return;
      }
      const addChip = e.target.closest("[data-iq-add-toggle-model]");
      if (addChip && !addChip.disabled && state.activeRun) {
        const existingItems = state.activeRun.items || [];
        const remainingSlots = Math.max(0, 16 - existingItems.length);
        const candidateBase = {
          provider: addChip.dataset.provider,
          profileId: addChip.dataset.profileId,
          profileLabel: addChip.dataset.profileLabel,
          model: addChip.dataset.model,
          displayName: addChip.dataset.displayName,
        };
        const bKey = buildBaseModelKey(candidateBase);
        if (state.addDraftTargets.some((tItem) => buildBaseModelKey(tItem) === bKey)) {
          state.addDraftTargets = state.addDraftTargets.filter((tItem) => buildBaseModelKey(tItem) !== bKey);
          state.addModelsError = "";
          patchAddModelsModalInPlace();
          return;
        }
        if (state.addDraftTargets.length >= remainingSlots) {
          state.addModelsError = `当前最多还可追加 ${remainingSlots} 个参赛模型（上限 16 个）`;
          patchAddModelsModalInPlace();
          return;
        }
        const existingKeys = new Set(existingItems.map((i) => buildTargetKey(i)));
        const supported = resolveModelSupportedEfforts(findModelForTarget(candidateBase));
        const nextEffort = resolveNextAddableEffort(existingKeys, state.addDraftTargets, candidateBase, supported);
        if (nextEffort === null) {
          state.addModelsError = "该模型的所有可用思考强度已在当前比拼中";
          patchAddModelsModalInPlace();
          return;
        }
        state.addDraftTargets = [
          ...state.addDraftTargets,
          { ...candidateBase, effort: nextEffort },
        ];
        state.addModelsError = "";
        patchAddModelsModalInPlace();
        return;
      }
      if (e.target.closest("[data-iq-submit-add-models]") && state.activeRun && !state.addModelsSubmitting) {
        if (!state.addDraftTargets.length) return;
        state.addModelsSubmitting = true;
        state.addModelsError = "";
        patchAddModelsModalInPlace();
        try {
          const runId = state.activeRun.id;
          const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(runId)}/add-targets`, {
            targets: state.addDraftTargets,
          });
          if (state.activeRun?.id === runId) {
            if (!Array.isArray(state.activeRun.items)) state.activeRun.items = [];
            const existingIds = new Set(state.activeRun.items.map((i) => i.id));
            const newlyMerged = [];
            for (const added of res?.addedItems || []) {
              if (!added?.id || existingIds.has(added.id)) continue;
              existingIds.add(added.id);
              state.activeRun.items.push(added);
              newlyMerged.push(added);
            }
            if (res?.run) {
              state.activeRun.status = res.run.status || "running";
              state.activeRun.completedAt = res.run.completedAt || 0;
              state.activeRun.timeoutMs = res.run.timeoutMs || state.activeRun.timeoutMs;
              const runIdx = (state.runs || []).findIndex((r) => r.id === res.run.id);
              if (runIdx >= 0) state.runs[runIdx] = res.run;
            }
            state.addModelsModalOpen = false;
            state.addDraftTargets = [];
            state.addModelsError = "";
            renderOverlayHostOnly();
            appendNewCardsToArenaDom(newlyMerged);
            onToast(`已加入 ${res?.addedItems?.length || newlyMerged.length} 个新模型开始比拼`);
          }
        } catch (err) {
          state.addModelsError = err?.message || "加入新模型失败";
        } finally {
          state.addModelsSubmitting = false;
          if (state.open && state.addModelsModalOpen) patchAddModelsModalInPlace();
        }
        return;
      }
      if (e.target.closest("[data-iq-open-share]") && state.activeRun) {
        state.shareError = "";
        state.shareHideProfiles = state.activeRun.share?.hideProfileLabels !== false;
        state.shareModalOpen = true;
        renderOverlayHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-close-share]") || e.target.classList?.contains("iq-share-overlay")) {
        state.shareModalOpen = false;
        renderOverlayHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-create-share]") && state.activeRun && !state.shareLoading) {
        state.shareLoading = true;
        state.shareError = "";
        renderOverlayHostOnly();
        try {
          const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/share`, {
            hideProfileLabels: state.shareHideProfiles,
            backdrop: state.backdrop,
          });
          if (res?.share) {
            state.activeRun = { ...state.activeRun, share: res.share };
            if (res.share.url) {
              await copyTextFallback(res.share.url, rootEl).catch(() => {});
              onToast("分享链接已生成并复制");
            }
          }
        } catch (err) {
          state.shareError = err?.message || "生成分享链接失败";
        } finally {
          state.shareLoading = false;
          if (state.open && state.shareModalOpen) renderOverlayHostOnly();
        }
        return;
      }
      if (e.target.closest("[data-iq-copy-share-url]") && state.activeRun?.share?.url) {
        await copyTextFallback(state.activeRun.share.url, rootEl).then(() => {
          onToast("已复制分享链接");
        }).catch(() => {
          onToast("复制失败，请手动选中文本框复制", { error: true });
        });
        return;
      }
      if (e.target.closest("[data-iq-revoke-share]") && state.activeRun && !state.shareLoading) {
        state.shareLoading = true;
        state.shareError = "";
        renderOverlayHostOnly();
        try {
          await apiRequest(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/share`, { method: "DELETE" });
          state.activeRun = { ...state.activeRun };
          delete state.activeRun.share;
          onToast("已撤销分享链接");
        } catch (err) {
          state.shareError = err?.message || "撤销分享链接失败";
        } finally {
          state.shareLoading = false;
          if (state.open && state.shareModalOpen) renderOverlayHostOnly();
        }
        return;
      }
      const exportBtn = e.target.closest("[data-iq-export-html]");
      if (exportBtn && state.activeRun) {
        const href = exportBtn.dataset.exportHref;
        if (href) {
          try {
            const resp = await fetch(href, { credentials: "same-origin" });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const htmlText = await resp.text();
            const safePrompt = String(state.activeRun.promptId || "result").replace(/[^a-zA-Z0-9._-]+/g, "-");
            downloadTextFile(`svg-iq-${safePrompt}.html`, htmlText, "text/html;charset=utf-8");
            onToast("已下载离线交互式 .html 结果页");
          } catch (err) {
            onToast("导出 HTML 失败", { detail: err?.message || "", error: true });
          }
        }
        return;
      }
      if (e.target.closest("[data-iq-open-recorder]") && state.activeRun) {
        state.shareModalOpen = false;
        state.recordModalOpen = true;
        state.recordPhase = "idle";
        state.recordError = "";
        state.recordStatusText = "";
        renderOverlayHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-close-recorder]")) {
        if (state.recordPhase === "recording") return;
        state.recordModalOpen = false;
        state.recordPhase = "idle";
        state.recordStatusText = "";
        state.recordError = "";
        cleanupRecorderResources({ revokePreview: true, abort: true });
        renderOverlayHostOnly();
        return;
      }
      const recDurBtn = e.target.closest("[data-iq-record-dur]");
      if (recDurBtn && state.recordPhase !== "recording") {
        const sec = Number(recDurBtn.dataset.iqRecordDur);
        if ([6, 8, 12].includes(sec)) {
          state.recordDurationSec = sec;
          renderRecordControlsOnly();
        }
        return;
      }
      if (e.target.closest("[data-iq-start-record]")) {
        void startStageVideoRecording();
        return;
      }
      if (e.target.closest("[data-iq-stop-record]")) {
        stopRecordTimer();
        if (activeMediaRecorder && activeMediaRecorder.state !== "inactive") {
          try { activeMediaRecorder.stop(); } catch {}
        }
        return;
      }
      const viewBtn = e.target.closest("[data-iq-view]");
      if (viewBtn && !viewBtn.disabled) {
        state.view = viewBtn.dataset.iqView || "setup";
        state.lightboxItemId = "";
        state.shareModalOpen = false;
        state.recordModalOpen = false;
        state.recordPhase = "idle";
        state.recordStatusText = "";
        state.recordError = "";
        state.addModelsModalOpen = false;
        state.addModelsSubmitting = false;
        state.addModelsError = "";
        state.addDraftTargets = [];
        state.swapItemId = "";
        state.swapDraftTarget = null;
        state.swapSubmitting = false;
        state.swapError = "";
        cleanupRecorderResources({ revokePreview: true, abort: true });
        renderAll({ preserveScroll: false });
        return;
      }
      if (e.target.closest("[data-iq-reload-catalog]")) {
        await refreshCatalogAndRuns();
        return;
      }
      const catBtn = e.target.closest("[data-iq-cat]");
      if (catBtn) {
        state.customMode = false;
        state.categoryFilter = catBtn.dataset.iqCat || "all";
        patchSetupCategorySection();
        return;
      }
      if (e.target.closest("[data-iq-custom-mode]")) {
        state.customMode = true;
        if (!state.promptTitleDraft || state.promptTitleDraft === currentPreset()?.title) {
          state.promptTitleDraft = "自定义 SVG 测智";
          state.promptTextDraft = "";
        }
        patchSetupCategorySection();
        return;
      }
      const promptBtn = e.target.closest("[data-iq-pick-prompt]");
      if (promptBtn) {
        const found = (state.catalog?.prompts || []).find((p) => p.id === promptBtn.dataset.iqPickPrompt);
        if (found) {
          syncDraftFromPreset(found);
          patchSetupPromptSelection();
        }
        return;
      }
      if (e.target.closest("[data-iq-toggle-prompt-edit]")) {
        state.promptEditorOpen = !state.promptEditorOpen;
        patchSetupPromptSelection();
        return;
      }
      if (e.target.closest("[data-iq-toggle-blind]")) {
        state.blindMode = !state.blindMode;
        patchSetupModelSelection();
        return;
      }
      const globalEffortBtn = e.target.closest("[data-iq-global-effort]");
      if (globalEffortBtn) {
        const nextEffort = globalEffortBtn.dataset.iqGlobalEffort || "";
        state.selectedEffort = nextEffort;
        const nextTargets = [];
        const seenKeys = new Set();
        for (const tItem of state.selectedTargets) {
          const clamped = clampEffortForModel(nextEffort, findModelForTarget(tItem));
          const updated = { ...tItem, effort: clamped };
          const key = buildTargetKey(updated);
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          nextTargets.push(updated);
        }
        state.selectedTargets = nextTargets;
        patchSetupModelSelection();
        return;
      }
      const dupEffortBtn = e.target.closest("[data-iq-dup-effort]");
      if (dupEffortBtn) {
        const targetKey = dupEffortBtn.dataset.iqDupEffort || "";
        const src = state.selectedTargets.find((tItem) => buildTargetKey(tItem) === targetKey);
        if (src) {
          const supported = resolveModelSupportedEfforts(findModelForTarget(src));
          state.selectedTargets = duplicateTargetWithNextEffort(state.selectedTargets, targetKey, supported);
          patchSetupModelSelection();
        }
        return;
      }
      const presetBtn = e.target.closest("[data-iq-select-preset]");
      if (presetBtn) {
        const mode = presetBtn.dataset.iqSelectPreset;
        if (mode === "clear") {
          state.selectedTargets = [];
        } else if (mode === "flagship") {
          const profiles = getScopedProfiles();
          const byKey = state.catalog?.modelsByProfileKey || {};
          const byProv = state.catalog?.modelsByProvider || getModelsByProvider() || {};
          state.selectedTargets = selectFlagshipTargets(profiles, byKey, byProv, getVisibleProfileKeys(), {
            defaultEffort: state.selectedEffort,
          });
        }
        patchSetupModelSelection();
        return;
      }
      const expandBtn = e.target.closest("[data-iq-expand-models]");
      if (expandBtn) {
        const key = expandBtn.dataset.iqExpandModels;
        if (state.expandedOverflowProfiles.has(key)) state.expandedOverflowProfiles.delete(key);
        else state.expandedOverflowProfiles.add(key);
        patchSetupSingleProfileBox(key);
        return;
      }
      const modelChip = e.target.closest("[data-iq-toggle-model]");
      if (modelChip && !modelChip.disabled) {
        const candidateBase = {
          provider: modelChip.dataset.provider,
          profileId: modelChip.dataset.profileId,
          profileLabel: modelChip.dataset.profileLabel,
          model: modelChip.dataset.model,
          displayName: modelChip.dataset.displayName,
        };
        const baseKey = buildBaseModelKey(candidateBase);
        const existsForBase = state.selectedTargets.some((tItem) => buildBaseModelKey(tItem) === baseKey);
        if (existsForBase) {
          state.selectedTargets = state.selectedTargets.filter((tItem) => buildBaseModelKey(tItem) !== baseKey);
        } else if (state.selectedTargets.length < 16) {
          const clamped = clampEffortForModel(state.selectedEffort, findModelForTarget(candidateBase));
          state.selectedTargets = toggleTargetSelection(state.selectedTargets, {
            ...candidateBase,
            effort: clamped,
          });
        }
        patchSetupModelSelection();
        return;
      }
      const removeChip = e.target.closest("[data-iq-remove-target]");
      if (removeChip) {
        const targetKey = removeChip.dataset.iqRemoveTarget;
        state.selectedTargets = state.selectedTargets.filter((tItem) => buildTargetKey(tItem) !== targetKey);
        patchSetupModelSelection();
        return;
      }
      if (e.target.closest("[data-iq-launch]")) {
        await launchRun();
        return;
      }
      const backdropBtn = e.target.closest("[data-iq-backdrop]");
      if (backdropBtn) {
        state.backdrop = backdropBtn.dataset.iqBackdrop || "dark";
        for (const btn of rootEl.querySelectorAll("[data-iq-backdrop]")) {
          btn.classList.toggle("is-active", btn.dataset.iqBackdrop === state.backdrop);
        }
        patchAllIframeDocs();
        return;
      }
      const colBtn = e.target.closest("[data-iq-cols]");
      if (colBtn) {
        state.columns = colBtn.dataset.iqCols || "auto";
        const grid = rootEl.querySelector(".iq-arena-grid");
        if (grid) {
          grid.classList.remove("cols-2", "cols-3");
          if (state.columns === "2") grid.classList.add("cols-2");
          if (state.columns === "3") grid.classList.add("cols-3");
        }
        for (const btn of rootEl.querySelectorAll("[data-iq-cols]")) {
          btn.classList.toggle("is-active", btn.dataset.iqCols === state.columns);
        }
        return;
      }
      if (e.target.closest("[data-iq-toggle-pause]")) {
        state.paused = !state.paused;
        patchAllIframeDocs();
        const pauseBtn = rootEl.querySelector("[data-iq-toggle-pause]");
        if (pauseBtn) {
          pauseBtn.innerHTML = `${iconSvg(state.paused ? "play" : "pause", { size: 11 })}<span>${state.paused ? "继续" : "暂停"}</span>`;
        }
        return;
      }
      if (e.target.closest("[data-iq-replay-all]")) {
        state.paused = false;
        patchAllIframeDocs();
        return;
      }
      const replayBtn = e.target.closest("[data-iq-replay-item]");
      if (replayBtn && state.activeRun) {
        const item = state.activeRun.items?.find((i) => i.id === replayBtn.dataset.iqReplayItem);
        const frame = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(replayBtn.dataset.iqReplayItem)}"] iframe.iq-svg-frame`);
        if (item?.svg && frame) {
          frame.srcdoc = buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: false });
        }
        return;
      }
      if (e.target.closest("[data-iq-replay-lightbox]") && state.activeRun && state.lightboxItemId) {
        const item = state.activeRun.items?.find((i) => i.id === state.lightboxItemId);
        const frame = rootEl.querySelector("#iqLightboxFrame");
        if (item?.svg && frame) {
          frame.srcdoc = buildSvgSandboxDoc(item.svg, { backdrop: state.backdrop, paused: false });
        }
        return;
      }
      const copyBtn = e.target.closest("[data-iq-copy-svg]");
      if (copyBtn && state.activeRun) {
        const item = state.activeRun.items?.find((i) => i.id === copyBtn.dataset.iqCopySvg);
        if (item?.svg) {
          const origHtml = copyBtn.dataset.iqOrigHtml || copyBtn.innerHTML;
          copyBtn.dataset.iqOrigHtml = origHtml;
          const prevTimer = state.copyFeedbackTimers.get(copyBtn);
          if (prevTimer) clearTimeout(prevTimer);
          const showBtnLabel = (label) => {
            if (!copyBtn.isConnected) return;
            copyBtn.innerHTML = `${iconSvg("code", { size: 11 })}<span>${label}</span>`;
            const tid = setTimeout(() => {
              state.copyFeedbackTimers.delete(copyBtn);
              if (copyBtn.isConnected) {
                copyBtn.innerHTML = origHtml;
              }
            }, 1600);
            state.copyFeedbackTimers.set(copyBtn, tid);
          };
          await copyTextFallback(item.svg, rootEl).then(() => {
            showBtnLabel("已复制 ✓");
            onToast("已复制 SVG 源码");
          }).catch(() => {
            showBtnLabel("复制失败");
            onToast("复制失败，请手动展开源码复制", { error: true });
          });
        }
        return;
      }
      const dlBtn = e.target.closest("[data-iq-download-svg]");
      if (dlBtn && state.activeRun) {
        const item = state.activeRun.items?.find((i) => i.id === dlBtn.dataset.iqDownloadSvg);
        if (item?.svg) {
          const safeModel = String(item.model || "model").replace(/[^a-zA-Z0-9._-]+/g, "-");
          downloadTextFile(`svg-iq-${state.activeRun.promptId || "custom"}-${safeModel}.svg`, item.svg);
        }
        return;
      }
      const rateBtn = e.target.closest("[data-iq-rate-item]");
      if (rateBtn && state.activeRun) {
        const itemId = rateBtn.dataset.iqRateItem;
        const val = Number(rateBtn.dataset.iqRateVal) || 0;
        const item = state.activeRun.items?.find((i) => i.id === itemId);
        if (item) {
          const nextRating = item.rating === val ? 0 : val;
          item.rating = nextRating;
          for (const starEl of rootEl.querySelectorAll(`[data-iq-rate-item="${cssAttrEscape(itemId)}"]`)) {
            starEl.classList.toggle("is-lit", Number(starEl.dataset.iqRateVal) <= nextRating);
          }
          void saveEvaluation(itemId, { rating: nextRating });
        }
        return;
      }
      if (e.target.closest("[data-iq-reveal]") && state.activeRun) {
        try {
          const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/reveal`, {});
          if (res?.run) {
            state.activeRun = res.run;
            for (const item of state.activeRun.items || []) {
              const head = rootEl.querySelector(`.iq-card[data-iq-item-id="${cssAttrEscape(item.id)}"] .iq-card-head`);
              if (head) head.innerHTML = renderCardHeaderInnerHtml(item, state.activeRun);
            }
            rootEl.querySelector("[data-iq-reveal]")?.remove();
          }
        } catch (err) {
          onToast("揭晓答案失败", { detail: err?.message || "", error: true });
        }
        return;
      }
      if (e.target.closest("[data-iq-cancel-run]") && state.activeRun) {
        await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/cancel`, {}).catch(() => null);
        return;
      }
      const cancelItemBtn = e.target.closest("[data-iq-cancel-item]");
      if (cancelItemBtn && state.activeRun) {
        await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/cancel`, {
          itemId: cancelItemBtn.dataset.iqCancelItem,
        }).catch(() => null);
        return;
      }
      const retryBtn = e.target.closest("[data-iq-retry-item]");
      if (retryBtn && state.activeRun) {
        try {
          const res = await apiPost(`api/iq-bench/runs/${encodeURIComponent(state.activeRun.id)}/retry`, {
            itemId: retryBtn.dataset.iqRetryItem,
          });
          if (res?.run) {
            state.activeRun = res.run;
            const retried = res.run.items?.find((i) => i.id === retryBtn.dataset.iqRetryItem);
            if (retried) patchSingleCardDom(retried);
          }
        } catch (err) {
          onToast("重测失败", { detail: err?.message || "", error: true });
        }
        return;
      }
      const inspectBtn = e.target.closest("[data-iq-inspect]");
      if (inspectBtn && state.activeRun) {
        state.lightboxItemId = inspectBtn.dataset.iqInspect || "";
        state.lightboxTab = inspectBtn.dataset.iqInspectTab || "judge";
        renderLightboxHostOnly();
        return;
      }
      if (e.target.closest("[data-iq-close-lightbox]")) {
        state.lightboxItemId = "";
        renderLightboxHostOnly();
        return;
      }
      const navBtn = e.target.closest("[data-iq-lightbox-nav]");
      if (navBtn && state.activeRun && state.lightboxItemId) {
        const items = orderedRunItems(state.activeRun);
        const curIdx = items.findIndex((i) => i.id === state.lightboxItemId);
        if (curIdx >= 0 && items.length > 1) {
          const delta = Number(navBtn.dataset.iqLightboxNav) || 1;
          const nextIdx = (curIdx + delta + items.length) % items.length;
          state.lightboxItemId = items[nextIdx].id;
          renderLightboxHostOnly();
        }
        return;
      }
      const lbTabBtn = e.target.closest("[data-iq-lightbox-tab]");
      if (lbTabBtn) {
        state.lightboxTab = lbTabBtn.dataset.iqLightboxTab || "judge";
        renderLightboxHostOnly();
        return;
      }
      const delRunBtn = e.target.closest("[data-iq-delete-run]");
      if (delRunBtn) {
        e.stopPropagation();
        const id = delRunBtn.dataset.iqDeleteRun;
        await apiRequest(`api/iq-bench/runs/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
        state.runs = (state.runs || []).filter((r) => r.id !== id);
        if (state.activeRun?.id === id) state.activeRun = null;
        renderAll();
        return;
      }
      const openRunBtn = e.target.closest("[data-iq-open-run]");
      if (openRunBtn) {
        await openRunById(openRunBtn.dataset.iqOpenRun);
        return;
      }
    });

    rootEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target.closest?.("[data-iq-delete-run]")) return;
      const row = e.target.closest?.(".iq-history-row[data-iq-open-run]");
      if (!row) return;
      e.preventDefault();
      void openRunById(row.dataset.iqOpenRun);
    });
  }

  bindDomEvents();

  return {
    open,
    close,
    handleSseEvent,
    getState: () => state,
  };
}
