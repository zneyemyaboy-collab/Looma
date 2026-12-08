import { findIqBenchPrompt, IQ_BENCH_CATEGORIES, sanitizeSvgMarkup } from "./iq-bench-prompts.mjs";

const PROVIDER_NAMES = Object.freeze({
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
});

const CATEGORY_LABELS = new Map(
  (IQ_BENCH_CATEGORIES || []).map((c) => [c.id, c.label]),
);

const SHARE_EFFORT_LABELS = Object.freeze({
  low: "低思考",
  medium: "中思考",
  high: "高思考",
  xhigh: "超高思考",
  max: "最高思考",
  ultra: "极限思考",
});

function formatShareEffortDisplay(effort = "", effectiveEffort = "") {
  const e = String(effort || "").trim().toLowerCase();
  if (e) {
    return {
      label: SHARE_EFFORT_LABELS[e] || e,
      isDefault: false,
    };
  }
  const eff = String(effectiveEffort || "").trim().toLowerCase();
  if (eff) {
    return {
      label: `默认·${SHARE_EFFORT_LABELS[eff] || eff}`,
      isDefault: true,
    };
  }
  return {
    label: "默认思考",
    isDefault: true,
  };
}

function formatProviderName(provider = "") {
  const clean = String(provider || "").trim().toLowerCase();
  return PROVIDER_NAMES[clean] || (clean ? clean.slice(0, 1).toUpperCase() + clean.slice(1) : "Model");
}

function escapeHtml(value = "") {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function serializeSafeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function sanitizeShareSvg(svgCode = "") {
  return sanitizeSvgMarkup(svgCode);
}

function scrubShareDiagnostic(text = "") {
  return String(text || "")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/(?:\/(?:Users|Volumes|home|private|var|tmp|opt)\/[^\s"'<>]+)/g, "[path]")
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "[path]")
    .trim();
}

function resolveMaskedProfiles(items = []) {
  const byProvider = new Map();
  for (const item of items) {
    const provider = String(item?.provider || "").trim().toLowerCase() || "model";
    const profileKey = `${provider}::${String(item?.profileId || "default").trim() || "default"}`;
    let orderMap = byProvider.get(provider);
    if (!orderMap) {
      orderMap = new Map();
      byProvider.set(provider, orderMap);
    }
    if (!orderMap.has(profileKey)) {
      orderMap.set(profileKey, orderMap.size + 1);
    }
  }
  return byProvider;
}

function resolveSnapshotPrompt(run = {}) {
  const preset = run.promptId ? findIqBenchPrompt(run.promptId) : null;
  const rawChecklist = Array.isArray(run.promptChecklist) && run.promptChecklist.length
    ? run.promptChecklist
    : (Array.isArray(run.checklist) && run.checklist.length ? run.checklist : null);
  const checklist = rawChecklist
    ? rawChecklist.map((s) => String(s || "").trim()).filter(Boolean)
    : Array.isArray(preset?.checklist)
      ? preset.checklist
      : [];
  const summary = String(run.promptSummary || preset?.summary || "").trim();
  const promptText = String(run.promptText || run.customPrompt || preset?.prompt || "").trim();
  const origin = String(run.promptOrigin || preset?.origin || "").trim();
  const category = String(run.promptCategory || preset?.category || "custom").trim() || "custom";
  const categoryLabel = CATEGORY_LABELS.get(category) || (category === "custom" ? "自定义题目" : category);
  const title = String(run.promptTitle || preset?.title || "SVG 测智结果对比").trim();
  const difficulty = Math.max(1, Math.min(5, Number(run.promptDifficulty || preset?.difficulty) || 3));
  return {
    id: String(run.promptId || ""),
    title,
    origin,
    category,
    categoryLabel,
    difficulty,
    summary,
    checklist,
    promptText,
  };
}

/**
 * Builds a sanitized, privacy-safe, read-only snapshot of an IQ benchmark run
 * suitable for embedding in public static HTML shares or exporting offline.
 */
export function buildIqBenchShareSnapshot(
  run = {},
  {
    hideProfileLabels = true,
    backdrop = "dark",
  } = {},
) {
  const rawItems = Array.isArray(run?.items) ? run.items : [];
  const maskedLookup = resolveMaskedProfiles(rawItems);
  const shouldHideProfiles = hideProfileLabels !== false;
  const cleanBackdrop = ["dark", "light", "grid"].includes(backdrop) ? backdrop : "dark";
  const prompt = resolveSnapshotPrompt(run);

  const items = rawItems.map((item, idx) => {
    const provider = String(item?.provider || "").trim().toLowerCase() || "model";
    const profileId = String(item?.profileId || "default").trim() || "default";
    const provLabel = formatProviderName(provider);
    let profileText = "";
    if (shouldHideProfiles) {
      const provProfiles = maskedLookup.get(provider);
      const countForProv = provProfiles?.size || 1;
      const seq = provProfiles?.get(`${provider}::${profileId}`) || 1;
      profileText = countForProv > 1 ? `${provLabel} #${seq}` : provLabel;
    } else {
      const rawAlias = String(item?.profileLabel || profileId || "").trim();
      profileText = rawAlias ? `${provLabel} · ${rawAlias}` : provLabel;
    }

    const svg = sanitizeShareSvg(item?.svg || "");
    const metrics = item?.metrics && typeof item.metrics === "object"
      ? {
          svgStatus: String(item.metrics.svgStatus || (svg ? "ok" : "none")),
          validXml: item.metrics.validXml !== false && Boolean(svg),
          bytes: Number(item.metrics.byteSize ?? item.metrics.bytes) || (svg ? Buffer.byteLength(svg, "utf8") : 0),
          elements: Number(item.metrics.elementCount ?? item.metrics.elements) || 0,
          animations: Number(item.metrics.animationCount ?? item.metrics.animations) || 0,
          viewBox: String(item.metrics.viewBox || ""),
        }
      : {
          svgStatus: svg ? "ok" : "none",
          validXml: Boolean(svg),
          bytes: svg ? Buffer.byteLength(svg, "utf8") : 0,
          elements: 0,
          animations: 0,
          viewBox: "",
        };

    let compactRaw = "";
    if (!svg && item?.rawText && !shouldHideProfiles) {
      compactRaw = scrubShareDiagnostic(String(item.rawText).slice(0, 12_000));
    }

    const effortInfo = formatShareEffortDisplay(item?.effort, item?.effectiveEffort);
    return {
      id: String(item?.id || `item-${idx + 1}`),
      provider,
      providerName: provLabel,
      profileText,
      model: String(item?.model || ""),
      displayName: String(item?.displayName || item?.model || "Model"),
      effort: String(item?.effort || ""),
      effectiveEffort: String(item?.effectiveEffort || ""),
      effortLabel: effortInfo.label,
      effortIsDefault: effortInfo.isDefault,
      blindLabel: String(item?.blindLabel || `参赛者 ${String.fromCharCode(65 + (idx % 26))}`),
      status: String(item?.status || (svg ? "completed" : "failed")),
      phase: String(item?.phase || ""),
      durationMs: Number(item?.durationMs) || 0,
      ttftMs: item?.ttftMs === null || item?.ttftMs === undefined ? null : Number(item.ttftMs),
      charCount: Number(item?.charCount) || 0,
      estTokensPerSec: item?.estTokensPerSec === null || item?.estTokensPerSec === undefined
        ? null
        : Number(item.estTokensPerSec),
      rating: Math.max(0, Math.min(5, Number(item?.rating) || 0)),
      checkedCriteria: Array.isArray(item?.checkedCriteria)
        ? item.checkedCriteria.map((c) => String(c || "").trim()).filter(Boolean)
        : [],
      note: String(item?.note || "").trim(),
      error: scrubShareDiagnostic(item?.error || ""),
      svg,
      rawText: compactRaw,
      metrics,
    };
  });

  return {
    version: 1,
    id: String(run?.id || ""),
    createdAt: Number(run?.createdAt) || Date.now(),
    completedAt: Number(run?.completedAt) || 0,
    status: String(run?.status || "completed"),
    blindMode: Boolean(run?.blindMode),
    blindRevealed: Boolean(run?.blindRevealed),
    hideProfileLabels: shouldHideProfiles,
    backdrop: cleanBackdrop,
    prompt,
    items,
  };
}

const SHARE_CSS = `
:root {
  color-scheme: dark light;
  --bg: #0b1019;
  --bg-elev: #121a28;
  --bg-card: #151e2e;
  --bg-soft: rgba(255,255,255,0.045);
  --border: rgba(148,163,184,0.16);
  --border-strong: rgba(99,145,255,0.42);
  --text: #eef3fb;
  --text-muted: #9aa9c1;
  --accent: #4f8cff;
  --accent-soft: rgba(79,140,255,0.15);
  --ok: #34d399;
  --ok-soft: rgba(52,211,153,0.14);
  --warn: #fbbf24;
  --warn-soft: rgba(251,191,36,0.14);
  --err: #f87171;
  --err-soft: rgba(248,113,113,0.14);
  --shadow: 0 18px 48px rgba(0,0,0,0.38);
}
:root[data-theme="light"] {
  --bg: #f3f6fb;
  --bg-elev: #ffffff;
  --bg-card: #ffffff;
  --bg-soft: rgba(15,23,42,0.045);
  --border: rgba(15,23,42,0.10);
  --border-strong: rgba(37,99,235,0.38);
  --text: #0f172a;
  --text-muted: #52627a;
  --accent: #2563eb;
  --accent-soft: rgba(37,99,235,0.10);
  --ok: #059669;
  --ok-soft: rgba(16,185,129,0.12);
  --warn: #b45309;
  --warn-soft: rgba(245,158,11,0.14);
  --err: #dc2626;
  --err-soft: rgba(239,68,68,0.12);
  --shadow: 0 14px 36px rgba(15,23,42,0.08);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.page {
  max-width: 1460px;
  margin: 0 auto;
  padding: 20px 20px 44px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.topbar {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 16px 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  box-shadow: var(--shadow);
}
.title-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.brand-pill {
  font-size: 11px;
  font-weight: 700;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  border: 1px solid var(--border-strong);
}
h1 {
  margin: 0;
  font-size: 20px;
  line-height: 1.3;
  letter-spacing: -0.01em;
}
.meta-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-muted);
}
.chip {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  color: var(--text-muted);
}
.chip.ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; font-weight: 600; }
.chip.warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; font-weight: 600; }
.controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.seg {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: 9px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  gap: 2px;
}
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-muted);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background .15s, color .15s, border-color .15s;
}
.seg .btn {
  border: 0;
  background: transparent;
  padding: 4px 9px;
  border-radius: 6px;
}
.seg .btn.is-active {
  background: var(--accent);
  color: #fff;
}
.btn:hover { color: var(--text); border-color: var(--border-strong); }
.btn.primary { background: var(--accent); color: #fff; border-color: transparent; }
.btn.primary:hover { filter: brightness(1.06); }
.brief {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 12px 16px;
  font-size: 13px;
}
.brief > summary {
  cursor: pointer;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  list-style: none;
}
.brief > summary::-webkit-details-marker { display: none; }
.brief-body {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: var(--text-muted);
  line-height: 1.55;
}
.brief-body ul {
  margin: 0;
  padding-left: 18px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 4px 18px;
}
.raw-prompt {
  margin-top: 4px;
  border-top: 1px dashed var(--border);
  padding-top: 8px;
}
.raw-prompt > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--accent);
}
.raw-prompt pre {
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: var(--text);
  max-height: 240px;
  overflow: auto;
}
.arena-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
  gap: 14px;
}
.arena-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.arena-grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 15px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow);
}
.card-head {
  padding: 11px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--border);
}
.card-title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.card-title { font-size: 14px; font-weight: 700; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.card-sub { font-size: 11.5px; color: var(--text-muted); }
.effort-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid transparent;
  background: var(--accent-soft);
  color: var(--accent);
  white-space: nowrap;
  flex: none;
}
.effort-pill.is-default {
  background: var(--bg-soft);
  color: var(--text-muted);
  border-color: var(--border);
}
.status-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 999px;
  flex: none;
}
.status-pill.ok { background: var(--ok-soft); color: var(--ok); }
.status-pill.err { background: var(--err-soft); color: var(--err); }
.stage {
  position: relative;
  aspect-ratio: 16 / 10;
  width: 100%;
  background: #090d14;
  cursor: pointer;
  overflow: hidden;
}
.stage iframe {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  pointer-events: none;
}
.stage-zoom {
  position: absolute;
  right: 8px;
  bottom: 8px;
  font-size: 11px;
  padding: 4px 8px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  border: 1px solid rgba(255,255,255,0.18);
  opacity: 0;
  transition: opacity .15s;
}
.stage:hover .stage-zoom { opacity: 1; }
.stage-empty {
  aspect-ratio: 16 / 10;
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 18px;
  text-align: center;
  color: var(--text-muted);
  background: var(--bg-soft);
  font-size: 12.5px;
}
.diag-row {
  padding: 9px 14px 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.diag-tag {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--bg-soft);
  color: var(--text-muted);
}
.diag-tag.ok { background: var(--ok-soft); color: var(--ok); }
.diag-tag.warn { background: var(--warn-soft); color: var(--warn); }
.card-foot {
  padding: 8px 14px 11px;
  margin-top: auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.stars { font-size: 14px; letter-spacing: 1px; color: #f59e0b; }
.stars.empty { color: var(--text-muted); opacity: 0.45; }
.note-line {
  padding: 0 14px 10px;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.45;
}
.card-actions { display: flex; align-items: center; gap: 6px; }
.card-actions .btn { padding: 4px 8px; font-size: 11.5px; }
.footer-note {
  text-align: center;
  font-size: 11.5px;
  color: var(--text-muted);
  padding-top: 8px;
}
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(6, 9, 15, 0.88);
  backdrop-filter: blur(8px);
  display: none;
  flex-direction: column;
}
.lightbox.is-open { display: flex; }
.lb-head {
  padding: 12px 18px;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.lb-body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 16px;
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(300px, 0.85fr);
  gap: 14px;
}
.lb-stage {
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
  background: #090d14;
  min-height: 300px;
}
.lb-stage iframe { width: 100%; height: 100%; border: 0; display: block; pointer-events: none; }
.lb-side {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  overflow: auto;
}
.lb-code {
  margin: 0;
  padding: 10px;
  border-radius: 10px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  overflow: auto;
  flex: 1 1 auto;
}
.lb-check-item {
  font-size: 12px;
  display: flex;
  gap: 6px;
  align-items: flex-start;
  color: var(--text-muted);
}
.lb-check-item.is-done { color: var(--ok); font-weight: 500; }
@media (max-width: 900px) {
  .arena-grid, .arena-grid.cols-2, .arena-grid.cols-3 { grid-template-columns: minmax(0, 1fr); }
  .lb-body { grid-template-columns: minmax(0, 1fr); overflow: auto; }
  .lb-stage { aspect-ratio: 16 / 10; }
  .stage-zoom { opacity: 1; }
}
`;

const SHARE_CLIENT_JS = String.raw`
(function () {
  var dataEl = document.getElementById("iq-share-data");
  if (!dataEl) return;
  var SNAPSHOT = JSON.parse(dataEl.textContent || "{}");
  var items = Array.isArray(SNAPSHOT.items) ? SNAPSHOT.items : [];
  var state = {
    theme: SNAPSHOT.initialTheme === "light" || SNAPSHOT.initialTheme === "dark"
      ? SNAPSHOT.initialTheme
      : (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"),
    backdrop: SNAPSHOT.backdrop || "dark",
    columns: "auto",
    paused: false,
    revealed: Boolean(SNAPSHOT.blindRevealed),
    lightboxIdx: -1,
    lightboxTab: "judge",
    replayEpoch: 0
  };

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    var btns = document.querySelectorAll("[data-theme-btn]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("is-active", btns[i].getAttribute("data-theme-btn") === state.theme);
    }
  }

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeSvg(raw) {
    var out = String(raw || "");
    for (var pass = 0; pass < 5; pass += 1) {
      var prev = out;
      out = out
        .replace(/<script\b[^>]*>[\s\S]*?<\x2fscript\s*>/gi, "")
        .replace(/<script\b[^>]*\x2f>/gi, "")
        .replace(/<script\b[\s\S]*$/gi, "")
        .replace(/<foreignObject\b[^>]*>[\s\S]*?<\x2fforeignObject\s*>/gi, "")
        .replace(/<foreignObject\b[^>]*\x2f>/gi, "")
        .replace(/<meta\b[^>]*\x2f?>/gi, "")
        .replace(/<(?:iframe|object|embed)\b[^>]*>[\s\S]*?<\x2f(?:iframe|object|embed)\s*>/gi, "")
        .replace(/<(?:iframe|object|embed)\b[^>]*\x2f?>/gi, "")
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\x2fhtml)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\x2fhtml)[^']*'|[^\s>]*\b(?:javascript|vbscript):[^\s>]*)/gi, "");
      if (out === prev) break;
    }
    return out;
  }

  function buildSrcdoc(svg) {
    var clean = sanitizeSvg(svg);
    var bg = state.backdrop === "light"
      ? "background:#f8fafc;color:#0f172a;"
      : state.backdrop === "grid"
        ? "background-color:#141b26;background-image:linear-gradient(45deg,rgba(255,255,255,0.045) 25%,transparent 25%),linear-gradient(-45deg,rgba(255,255,255,0.045) 25%,transparent 25%),linear-gradient(45deg,transparent 75%,rgba(255,255,255,0.045) 75%),linear-gradient(-45deg,transparent 75%,rgba(255,255,255,0.045) 75%);background-size:20px 20px;background-position:0 0,0 10px,10px -10px,-10px 0;"
        : "background:radial-gradient(circle at 50% 35%,#121a28 0%,#090d14 100%);color:#e2e8f0;";
    var pauseCss = state.paused ? "*,*::before,*::after{animation-play-state:paused!important;transition:none!important;}" : "";
    return "<!doctype html><html><head><meta charset='utf-8'/>"
      + "<meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:;\"/>"
      + "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;display:flex;align-items:center;justify-content:center;" + bg + "}"
      + "svg{max-width:100%;max-height:100%;width:100%;height:100%;display:block;}" + pauseCss + "</style>"
      + "</head><body>" + clean + "</body></html>";
  }

  function fmtDur(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return "0.0s";
    return n < 1000 ? Math.round(n) + "ms" : (n / 1000).toFixed(1) + "s";
  }

  function fmtBytes(b) {
    var n = Number(b) || 0;
    if (n < 1024) return n + " B";
    return (n / 1024).toFixed(1) + " KB";
  }

  function isBlindHidden() {
    return Boolean(SNAPSHOT.blindMode && !state.revealed);
  }

  function orderedEntries() {
    var entries = items.map(function (item, idx) { return { item: item, idx: idx }; });
    if (SNAPSHOT.blindMode) {
      entries.sort(function (a, b) {
        return String(a.item.blindLabel || "").localeCompare(String(b.item.blindLabel || ""));
      });
    }
    return entries;
  }

  function cardHeading(item) {
    if (isBlindHidden()) {
      return {
        primary: item.blindLabel || "匿名模型",
        secondary: "盲测隐匿身份 · 点击顶部「揭晓答案」查看",
        effortLabel: "",
        effortIsDefault: false
      };
    }
    return {
      primary: item.displayName || item.model || "Model",
      secondary: item.profileText || item.providerName || "",
      effortLabel: item.effortLabel || (item.effort ? item.effort : "默认思考"),
      effortIsDefault: Boolean(item.effortIsDefault || !item.effort)
    };
  }

  function copyText(text, btn) {
    function done(ok) {
      if (!btn) return;
      var orig = btn.getAttribute("data-orig") || btn.textContent;
      btn.setAttribute("data-orig", orig);
      btn.textContent = ok ? "已复制 ✓" : "复制失败";
      setTimeout(function () { if (btn) btn.textContent = orig; }, 1600);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { fallbackCopy(); });
      return;
    }
    fallbackCopy();
    function fallbackCopy() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        var ok = document.execCommand("copy");
        ta.remove();
        done(Boolean(ok));
      } catch (err) {
        done(false);
      }
    }
  }

  function downloadSvg(item) {
    if (!item || !item.svg) return;
    var clean = sanitizeSvg(item.svg);
    if (!clean) return;
    var safeModel = String(item.model || "model").replace(/[^a-zA-Z0-9._-]+/g, "-");
    var blob = new Blob([clean], { type: "image/svg+xml;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "svg-iq-" + safeModel + ".svg";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function renderGrid() {
    var grid = document.getElementById("iqArenaGrid");
    if (!grid) return;
    grid.className = "arena-grid" + (state.columns === "2" ? " cols-2" : (state.columns === "3" ? " cols-3" : ""));
    var entries = orderedEntries();
    var html = "";
    for (var i = 0; i < entries.length; i++) {
      var item = entries[i].item;
      var origIdx = entries[i].idx;
      var head = cardHeading(item);
      var m = item.metrics || {};
      var hasSvg = Boolean(item.svg);
      var ok = item.status === "completed" && m.svgStatus === "ok";
      var statusText = ok ? "已完成" : (m.svgStatus === "truncated" ? "标签截断" : "未完成");
      var stars = item.rating > 0
        ? ("★".repeat(item.rating) + "☆".repeat(5 - item.rating))
        : "☆☆☆☆☆";

      html += "<article class='card' data-idx='" + origIdx + "'>";
      html += "<div class='card-head'>";
      html += "<div class='card-title-wrap'>";
      html += "<div class='card-title'><span>" + esc(head.primary) + "</span>"
        + (head.effortLabel ? "<span class='effort-pill" + (head.effortIsDefault ? " is-default" : "") + "'>" + esc(head.effortLabel) + "</span>" : "") + "</div>";
      html += "<div class='card-sub'>" + esc(head.secondary) + "</div>";
      html += "</div>";
      html += "<span class='status-pill " + (ok ? "ok" : "err") + "'>" + esc(statusText) + "</span>";
      html += "</div>";

      if (hasSvg) {
        html += "<div class='stage' data-open-lb='" + origIdx + "' title='点击放大对比'>";
        html += "<iframe sandbox='' data-svg-idx='" + origIdx + "'></iframe>";
        html += "<span class='stage-zoom'>放大细节</span>";
        html += "</div>";
      } else {
        html += "<div class='stage-empty'><strong>" + esc(statusText) + "</strong><span>" + esc(item.error || item.phase || "未生成有效 SVG") + "</span></div>";
      }

      html += "<div class='diag-row'>";
      if (hasSvg) {
        html += "<span class='diag-tag " + (ok ? "ok" : "warn") + "'>" + (ok ? "XML ✓" : "截断") + "</span>";
        html += "<span class='diag-tag'>动效 " + esc(m.animations || 0) + "</span>";
        html += "<span class='diag-tag'>图元 " + esc(m.elements || 0) + "</span>";
        html += "<span class='diag-tag'>" + esc(fmtBytes(m.bytes || 0)) + "</span>";
      }
      if (item.ttftMs != null) html += "<span class='diag-tag'>首字 " + esc(fmtDur(item.ttftMs)) + "</span>";
      if (item.durationMs > 0) html += "<span class='diag-tag'>耗时 " + esc(fmtDur(item.durationMs)) + "</span>";
      if (item.estTokensPerSec != null) html += "<span class='diag-tag'>" + esc(item.estTokensPerSec) + " tok/s</span>";
      html += "</div>";

      if (item.note) {
        html += "<div class='note-line'>备注：" + esc(item.note) + "</div>";
      }

      html += "<div class='card-foot'>";
      html += "<span class='stars " + (item.rating > 0 ? "" : "empty") + "' title='人工评分 " + esc(item.rating || 0) + "/5'>" + stars + "</span>";
      html += "<div class='card-actions'>";
      if (hasSvg) {
        html += "<button type='button' class='btn' data-open-lb='" + origIdx + "'>放大</button>";
        html += "<button type='button' class='btn' data-open-code='" + origIdx + "'>源码</button>";
        html += "<button type='button' class='btn' data-dl-svg='" + origIdx + "'>下载 .svg</button>";
      }
      html += "</div>";
      html += "</div>";
      html += "</article>";
    }
    grid.innerHTML = html;
    syncIframes();
  }

  function syncIframes() {
    var frames = document.querySelectorAll("iframe[data-svg-idx]");
    for (var i = 0; i < frames.length; i++) {
      var idx = Number(frames[i].getAttribute("data-svg-idx"));
      var item = items[idx];
      if (item && item.svg) {
        frames[i].srcdoc = buildSrcdoc(item.svg);
      }
    }
    var lbFrame = document.getElementById("iqLbIframe");
    if (lbFrame && state.lightboxIdx >= 0 && items[state.lightboxIdx] && items[state.lightboxIdx].svg) {
      lbFrame.srcdoc = buildSrcdoc(items[state.lightboxIdx].svg);
    }
  }

  function renderControls() {
    var bBtns = document.querySelectorAll("[data-backdrop-btn]");
    for (var i = 0; i < bBtns.length; i++) {
      bBtns[i].classList.toggle("is-active", bBtns[i].getAttribute("data-backdrop-btn") === state.backdrop);
    }
    var cBtns = document.querySelectorAll("[data-cols-btn]");
    for (var j = 0; j < cBtns.length; j++) {
      cBtns[j].classList.toggle("is-active", cBtns[j].getAttribute("data-cols-btn") === state.columns);
    }
    var pauseBtn = document.getElementById("iqPauseBtn");
    if (pauseBtn) pauseBtn.textContent = state.paused ? "继续动画" : "暂停";
    var revBtn = document.getElementById("iqRevealBtn");
    if (revBtn) {
      revBtn.style.display = SNAPSHOT.blindMode ? "" : "none";
      revBtn.textContent = state.revealed ? "恢复盲测" : "揭晓答案";
    }
  }

  function renderLightbox() {
    var box = document.getElementById("iqLightbox");
    if (!box) return;
    if (state.lightboxIdx < 0 || !items[state.lightboxIdx]) {
      box.classList.remove("is-open");
      return;
    }
    box.classList.add("is-open");
    var item = items[state.lightboxIdx];
    var head = cardHeading(item);
    document.getElementById("iqLbTitle").textContent = head.primary + (head.effortLabel ? " · " + head.effortLabel : "");
    document.getElementById("iqLbSub").textContent = head.secondary;

    var lbFrame = document.getElementById("iqLbIframe");
    if (lbFrame) {
      lbFrame.srcdoc = item.svg ? buildSrcdoc(item.svg) : "";
    }

    var judgeBtn = document.getElementById("iqLbTabJudge");
    var codeBtn = document.getElementById("iqLbTabCode");
    if (judgeBtn) judgeBtn.classList.toggle("is-active", state.lightboxTab === "judge");
    if (codeBtn) codeBtn.classList.toggle("is-active", state.lightboxTab === "code");

    var sideBody = document.getElementById("iqLbSideBody");
    if (!sideBody) return;
    if (state.lightboxTab === "code") {
      sideBody.innerHTML = "<div style='display:flex;gap:8px;'>"
        + (item.svg ? "<button type='button' class='btn' id='iqLbCopySvg'>复制 SVG</button>" : "")
        + (item.svg ? "<button type='button' class='btn' id='iqLbDlSvg'>下载 .svg</button>" : "")
        + "</div><pre class='lb-code'><code>" + esc(item.svg || item.rawText || item.error || "无内容") + "</code></pre>";
    } else {
      var checklist = (SNAPSHOT.prompt && Array.isArray(SNAPSHOT.prompt.checklist)) ? SNAPSHOT.prompt.checklist : [];
      var checkedSet = new Set(Array.isArray(item.checkedCriteria) ? item.checkedCriteria : []);
      var checksHtml = checklist.length
        ? checklist.map(function (c) {
            var done = checkedSet.has(c);
            return "<div class='lb-check-item " + (done ? "is-done" : "") + "'>"
              + "<span>" + (done ? "✓" : "○") + "</span><span>" + esc(c) + "</span></div>";
          }).join("")
        : "<div class='card-sub'>暂无结构化验收条目</div>";
      var stars = item.rating > 0 ? ("★".repeat(item.rating) + "☆".repeat(5 - item.rating)) : "未评分";
      sideBody.innerHTML = "<div><div class='card-sub' style='margin-bottom:4px;'>人工评分</div>"
        + "<div class='stars'>" + esc(stars) + "</div></div>"
        + (item.note ? "<div><div class='card-sub' style='margin-bottom:4px;'>评语备注</div><div style='font-size:13px;line-height:1.5;'>" + esc(item.note) + "</div></div>" : "")
        + "<div><div class='card-sub' style='margin-bottom:6px;'>视觉验收清单</div><div style='display:flex;flex-direction:column;gap:6px;'>" + checksHtml + "</div></div>";
    }
  }

  document.addEventListener("click", function (e) {
    var t = e.target;
    var themeBtn = t.closest("[data-theme-btn]");
    if (themeBtn) {
      state.theme = themeBtn.getAttribute("data-theme-btn");
      applyTheme();
      return;
    }
    var bBtn = t.closest("[data-backdrop-btn]");
    if (bBtn) {
      state.backdrop = bBtn.getAttribute("data-backdrop-btn");
      renderControls();
      syncIframes();
      return;
    }
    var cBtn = t.closest("[data-cols-btn]");
    if (cBtn) {
      state.columns = cBtn.getAttribute("data-cols-btn");
      renderControls();
      renderGrid();
      return;
    }
    if (t.closest("#iqReplayBtn")) {
      state.replayEpoch += 1;
      syncIframes();
      return;
    }
    if (t.closest("#iqPauseBtn")) {
      state.paused = !state.paused;
      renderControls();
      syncIframes();
      return;
    }
    if (t.closest("#iqRevealBtn")) {
      state.revealed = !state.revealed;
      renderControls();
      renderGrid();
      renderLightbox();
      return;
    }
    var openLb = t.closest("[data-open-lb]");
    if (openLb) {
      state.lightboxIdx = Number(openLb.getAttribute("data-open-lb"));
      state.lightboxTab = "judge";
      renderLightbox();
      return;
    }
    var openCode = t.closest("[data-open-code]");
    if (openCode) {
      state.lightboxIdx = Number(openCode.getAttribute("data-open-code"));
      state.lightboxTab = "code";
      renderLightbox();
      return;
    }
    var dlBtn = t.closest("[data-dl-svg]");
    if (dlBtn) {
      downloadSvg(items[Number(dlBtn.getAttribute("data-dl-svg"))]);
      return;
    }
    if (t.closest("#iqLbClose") || t === document.getElementById("iqLightbox")) {
      state.lightboxIdx = -1;
      renderLightbox();
      return;
    }
    var navBtn = t.closest("[data-lb-nav]");
    if (navBtn && state.lightboxIdx >= 0 && items.length > 1) {
      var entries = orderedEntries();
      var pos = entries.findIndex(function (en) { return en.idx === state.lightboxIdx; });
      if (pos >= 0) {
        var delta = Number(navBtn.getAttribute("data-lb-nav")) || 1;
        state.lightboxIdx = entries[(pos + delta + entries.length) % entries.length].idx;
        renderLightbox();
      }
      return;
    }
    if (t.closest("#iqLbTabJudge")) {
      state.lightboxTab = "judge";
      renderLightbox();
      return;
    }
    if (t.closest("#iqLbTabCode")) {
      state.lightboxTab = "code";
      renderLightbox();
      return;
    }
    if (t.closest("#iqLbCopySvg") && state.lightboxIdx >= 0) {
      var cur = items[state.lightboxIdx];
      if (cur && cur.svg) copyText(cur.svg, document.getElementById("iqLbCopySvg"));
      return;
    }
    if (t.closest("#iqLbDlSvg") && state.lightboxIdx >= 0) {
      downloadSvg(items[state.lightboxIdx]);
    }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && state.lightboxIdx >= 0) {
      state.lightboxIdx = -1;
      renderLightbox();
    }
  });

  applyTheme();
  renderControls();
  renderGrid();
})();
`;

export function renderIqBenchShareHtml(
  run = {},
  {
    backdrop = "dark",
    hideProfileLabels = true,
    theme = "auto",
  } = {},
) {
  const snapshot = buildIqBenchShareSnapshot(run, { hideProfileLabels, backdrop });
  const initialTheme = theme === "light" || theme === "dark" ? theme : "auto";
  snapshot.initialTheme = initialTheme;

  const okCount = snapshot.items.filter(
    (item) => item.status === "completed" && item.metrics?.svgStatus === "ok",
  ).length;
  const totalCount = snapshot.items.length;
  const starsText = "★".repeat(snapshot.prompt.difficulty) + "☆".repeat(5 - snapshot.prompt.difficulty);
  const createdStr = snapshot.createdAt
    ? new Date(snapshot.createdAt).toLocaleString("zh-CN", { hour12: false })
    : "";

  const jsonPayload = serializeSafeInlineJson(snapshot);
  const checklistHtml = snapshot.prompt.checklist.length
    ? `<ul>${snapshot.prompt.checklist.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>`
    : "";
  const rawPromptHtml = snapshot.prompt.promptText
    ? `<details class="raw-prompt"${!snapshot.prompt.summary ? " open" : ""}>
         <summary>查看发给模型的完整出题要求（Prompt 原文）</summary>
         <pre>${escapeHtml(snapshot.prompt.promptText)}</pre>
       </details>`
    : "";

  return `<!doctype html>
<html lang="zh-CN"${initialTheme !== "auto" ? ` data-theme="${escapeHtml(initialTheme)}"` : ""}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; frame-src blob: data:; connect-src 'none'; form-action 'none'; base-uri 'none'" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(snapshot.prompt.title)} · SVG 测智结果对比</title>
  <style>${SHARE_CSS}</style>
</head>
<body>
  <main class="page">
    <header class="topbar">
      <div class="title-block">
        <div class="title-row">
          <span class="brand-pill">SVG 测智实验室 · 结果分享</span>
          <h1>${escapeHtml(snapshot.prompt.title)}</h1>
        </div>
        <div class="meta-row">
          <span class="chip ${okCount > 0 ? "ok" : "warn"}">有效 SVG ${okCount}/${totalCount}</span>
          <span class="chip">${escapeHtml(snapshot.prompt.categoryLabel)}</span>
          ${snapshot.prompt.origin ? `<span class="chip">${escapeHtml(snapshot.prompt.origin)}</span>` : ""}
          <span class="chip" title="难度 ${snapshot.prompt.difficulty}/5">${starsText}</span>
          ${snapshot.blindMode ? `<span class="chip warn">盲测模式</span>` : ""}
          ${createdStr ? `<span>${escapeHtml(createdStr)}</span>` : ""}
        </div>
      </div>
      <div class="controls">
        <div class="seg" role="group" aria-label="页面主题">
          <button type="button" class="btn" data-theme-btn="dark">深色</button>
          <button type="button" class="btn" data-theme-btn="light">浅色</button>
        </div>
        <div class="seg" role="group" aria-label="舞台底板">
          <button type="button" class="btn" data-backdrop-btn="dark">暗幕</button>
          <button type="button" class="btn" data-backdrop-btn="light">亮纸</button>
          <button type="button" class="btn" data-backdrop-btn="grid">网格</button>
        </div>
        <div class="seg" role="group" aria-label="分栏密度">
          <button type="button" class="btn" data-cols-btn="auto">自动</button>
          <button type="button" class="btn" data-cols-btn="2">2列</button>
          <button type="button" class="btn" data-cols-btn="3">3列</button>
        </div>
        <button type="button" class="btn" id="iqReplayBtn">同步重播</button>
        <button type="button" class="btn" id="iqPauseBtn">暂停</button>
        <button type="button" class="btn primary" id="iqRevealBtn" style="display:none;">揭晓答案</button>
      </div>
    </header>

    ${(snapshot.prompt.summary || checklistHtml || rawPromptHtml) ? `
      <details class="brief" open>
        <summary>
          <span>题目说明与视觉验收标准</span>
          <span class="chip">${snapshot.prompt.checklist.length} 项验收点</span>
        </summary>
        <div class="brief-body">
          ${snapshot.prompt.summary ? `<div><strong>题目概述：</strong>${escapeHtml(snapshot.prompt.summary)}</div>` : ""}
          ${checklistHtml}
          ${rawPromptHtml}
        </div>
      </details>
    ` : ""}

    <section class="arena-grid" id="iqArenaGrid" aria-live="polite"></section>

    <footer class="footer-note">
      只读交互式 SVG 动画横评页面 · 所有动画代码均在隔离沙盒中运行 · 仅保留匿名模型对比信息
    </footer>
  </main>

  <div class="lightbox" id="iqLightbox" role="dialog" aria-modal="true" aria-label="大图对比">
    <div class="lb-head">
      <div>
        <div id="iqLbTitle" style="font-size:15px;font-weight:700;"></div>
        <div id="iqLbSub" class="card-sub"></div>
      </div>
      <div class="controls">
        <div class="seg">
          <button type="button" class="btn" id="iqLbTabJudge">验收与评语</button>
          <button type="button" class="btn" id="iqLbTabCode">SVG 源码</button>
        </div>
        <button type="button" class="btn" data-lb-nav="-1">上一个</button>
        <button type="button" class="btn" data-lb-nav="1">下一个</button>
        <button type="button" class="btn" id="iqLbClose">关闭</button>
      </div>
    </div>
    <div class="lb-body">
      <div class="lb-stage"><iframe id="iqLbIframe" sandbox=""></iframe></div>
      <div class="lb-side" id="iqLbSideBody"></div>
    </div>
  </div>

  <script id="iq-share-data" type="application/json">${jsonPayload}</script>
  <script>${SHARE_CLIENT_JS}</script>
</body>
</html>`;
}
