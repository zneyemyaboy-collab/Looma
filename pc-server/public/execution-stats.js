import { escapeHtml } from "./markdown.js";
import { compactModelBadgeLabel, providerDisplayName } from "./instance-switcher.js";

export const EXECUTION_HUMAN_SORT_DEFAULTS = {
  name: "asc",
  count: "desc",
  completed: "desc",
  successRate: "desc",
  firstResponseMs: "asc",
  speed: "desc",
  medianMs: "asc",
};

export const EXECUTION_RAW_SORT_DEFAULTS = {
  provider: "asc",
  model: "asc",
  effort: "desc",
  completed: "desc",
  medianMs: "asc",
  p90Ms: "asc",
  firstResponseMs: "asc",
  speed: "desc",
  meanInputTokens: "desc",
  meanOutputTokens: "desc",
  meanCachedTokens: "desc",
  meanReasoningTokens: "desc",
  meanToolCalls: "desc",
  reportedCount: "desc",
};

const EFFORT_RANK = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const TREND_PALETTE = [
  "#2563eb",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#64748b",
];

const TREND_RANGE_OPTIONS = [
  [7, "近7天"],
  [14, "近14天"],
  [30, "近30天"],
  [90, "近90天"],
  [0, "全部"],
];

const TREND_METRICS = {
  speed: { key: "speed", label: "吐字速度", unit: "tok/s", higherIsBetter: true },
  firstResponseMs: { key: "firstResponseMs", label: "首次延迟", unit: "秒", higherIsBetter: false },
  medianMs: { key: "medianMs", label: "整轮耗时", unit: "秒", higherIsBetter: false },
};

const TREND_SVG_WIDTH = 680;
const TREND_SVG_HEIGHT = 216;
const TREND_PAD = { top: 20, right: 16, bottom: 28, left: 46 };
const TREND_PLOT_W = TREND_SVG_WIDTH - TREND_PAD.left - TREND_PAD.right;
const TREND_PLOT_H = TREND_SVG_HEIGHT - TREND_PAD.top - TREND_PAD.bottom;

export function formatExecutionDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "—";
  const seconds = Math.max(0, Number(ms) / 1000);
  if (seconds < 60) return `${Number(seconds.toFixed(1))}秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${Math.floor(seconds % 60)}秒`;
  return `${Math.floor(seconds / 3600)}小时${Math.floor(seconds / 60) % 60}分`;
}

export function formatTokensPerSec(value, source = "reported") {
  if (value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) <= 0) return "—";
  const n = Number(value);
  const formatted = n >= 10 ? String(Math.round(n)) : n.toFixed(1);
  return `${source === "estimated" ? "≈" : ""}${formatted} tok/s`;
}

function resolveGroupSpeed(group = {}) {
  const direct = Number(group?.medianTokensPerSec);
  if (group?.medianTokensPerSec !== null && group?.medianTokensPerSec !== undefined && Number.isFinite(direct) && direct > 0) {
    return {
      value: direct,
      source: group.tokensPerSecSource || "reported",
      samples: Number(group.speedSampleCount) || Number(group.completed) || 0,
    };
  }
  const meanOut = Number(group?.meanOutputTokens);
  const medMs = Number(group?.medianMs);
  if (
    group?.meanOutputTokens !== null && group?.meanOutputTokens !== undefined && Number.isFinite(meanOut) && meanOut > 0
    && group?.medianMs !== null && group?.medianMs !== undefined && Number.isFinite(medMs) && medMs > 0
  ) {
    const firstMs = (group?.firstResponseMs !== null && group?.firstResponseMs !== undefined && Number.isFinite(Number(group.firstResponseMs)) && Number(group.firstResponseMs) >= 0)
      ? Number(group.firstResponseMs)
      : null;
    const genMs = (firstMs !== null && medMs > firstMs + 100) ? (medMs - firstMs) : medMs;
    if (genMs >= 200) {
      const rate = meanOut / (genMs / 1000);
      if (rate > 0 && rate <= 2000) {
        return {
          value: rate,
          source: "estimated",
          samples: Number(group.reportedCount) || Number(group.completed) || 0,
        };
      }
    }
  }
  return { value: null, source: "unavailable", samples: 0 };
}

const number = (value) => value === null || value === undefined ? "—" : Math.round(value).toLocaleString("zh-CN");
const shortEffortLabel = (effort) => ({ minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" }[effort] || effort || "");
const effortLabel = (effort) => shortEffortLabel(effort) || "默认 / 未提供";
const statusLabel = (status) => ({ completed: "完成", failed: "失败", interrupted: "中断", running: "执行中", incomplete: "结束状态未记录" }[status] || status);
const sourceLabel = (source) => ({ reported: "协议上报", partial: "部分上报", estimated: "文本估算", unavailable: "未上报" }[source] || "未上报");

function formatGroupShortName(group = {}) {
  const rawModel = String(group.model || "").trim();
  const base = rawModel ? (compactModelBadgeLabel(rawModel) || rawModel) : "未记录模型";
  const eff = shortEffortLabel(group.effort);
  return eff ? `${base}（${eff}）` : base;
}

function formatGroupHeadlineName(group = {}) {
  const prov = providerDisplayName(group.provider);
  return `${prov} · ${formatGroupShortName(group)}`;
}

function latencyToneClass(firstMs) {
  if (firstMs === null || firstMs === undefined || !Number.isFinite(Number(firstMs))) return "";
  if (Number(firstMs) <= 5000) return "execution-latency-fast";
  if (Number(firstMs) >= 15000) return "execution-latency-slow";
  return "";
}

function selectWinner(candidates, scoreFn, betterFn) {
  let best = null;
  let bestScore = null;
  for (const g of candidates) {
    const sc = scoreFn(g);
    if (sc === null || sc === undefined || !Number.isFinite(Number(sc))) continue;
    if (!best || betterFn(sc, bestScore, g, best)) {
      best = g;
      bestScore = sc;
    }
  }
  return best;
}

function compareNullableNumber(a, b, dir = "desc") {
  const na = a !== null && a !== undefined && Number.isFinite(Number(a)) ? Number(a) : null;
  const nb = b !== null && b !== undefined && Number.isFinite(Number(b)) ? Number(b) : null;
  if (na === null && nb === null) return 0;
  if (na === null) return 1;
  if (nb === null) return -1;
  if (na === nb) return 0;
  return dir === "asc" ? (na - nb) : (nb - na);
}

function compareNullableString(a, b, dir = "asc") {
  const sa = String(a || "").trim();
  const sb = String(b || "").trim();
  if (!sa && !sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  const cmp = sa.localeCompare(sb, "zh-CN");
  return dir === "asc" ? cmp : -cmp;
}

export function getNextExecutionSort(current, clickedKey, table = "human") {
  const defaults = table === "raw" ? EXECUTION_RAW_SORT_DEFAULTS : EXECUTION_HUMAN_SORT_DEFAULTS;
  if (!clickedKey || !Object.hasOwn(defaults, clickedKey)) {
    return current?.key ? { key: current.key, dir: current.dir === "asc" ? "asc" : "desc" } : { key: "completed", dir: "desc" };
  }
  if (current?.key === clickedKey) {
    return { key: clickedKey, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return { key: clickedKey, dir: defaults[clickedKey] };
}

export function sortExecutionGroups(groups, { key = "completed", dir = "desc" } = {}) {
  const list = Array.isArray(groups) ? [...groups] : [];
  const sortDir = dir === "asc" ? "asc" : "desc";
  return list.sort((a, b) => {
    let diff = 0;
    if (key === "name") {
      diff = compareNullableString(formatGroupShortName(a), formatGroupShortName(b), sortDir)
        || compareNullableString(providerDisplayName(a?.provider), providerDisplayName(b?.provider), sortDir);
    } else if (key === "provider") {
      diff = compareNullableString(providerDisplayName(a?.provider), providerDisplayName(b?.provider), sortDir)
        || compareNullableString(a?.model, b?.model, "asc");
    } else if (key === "model") {
      diff = compareNullableString(a?.model, b?.model, sortDir)
        || compareNullableString(providerDisplayName(a?.provider), providerDisplayName(b?.provider), "asc");
    } else if (key === "effort") {
      diff = compareNullableNumber(EFFORT_RANK[a?.effort] ?? null, EFFORT_RANK[b?.effort] ?? null, sortDir);
    } else if (key === "completed") {
      diff = compareNullableNumber(Number(a?.completed) || 0, Number(b?.completed) || 0, sortDir)
        || compareNullableNumber(Number(a?.count) || 0, Number(b?.count) || 0, sortDir);
    } else if (key === "count") {
      diff = compareNullableNumber(Number(a?.count) || 0, Number(b?.count) || 0, sortDir)
        || compareNullableNumber(Number(a?.completed) || 0, Number(b?.completed) || 0, sortDir);
    } else if (key === "successRate") {
      const rateA = (Number(a?.count) || 0) > 0 ? (Number(a?.completed) || 0) / Number(a.count) : null;
      const rateB = (Number(b?.count) || 0) > 0 ? (Number(b?.completed) || 0) / Number(b.count) : null;
      diff = compareNullableNumber(rateA, rateB, sortDir);
    } else if (key === "speed") {
      const sa = resolveGroupSpeed(a);
      const sb = resolveGroupSpeed(b);
      diff = compareNullableNumber(sa.value, sb.value, sortDir);
      if (diff === 0 && sa.value !== null && sb.value !== null) {
        diff = (sb.source === "reported" ? 1 : 0) - (sa.source === "reported" ? 1 : 0);
      }
    } else if (Object.hasOwn(EXECUTION_RAW_SORT_DEFAULTS, key) || Object.hasOwn(EXECUTION_HUMAN_SORT_DEFAULTS, key)) {
      diff = compareNullableNumber(a?.[key], b?.[key], sortDir);
    }

    if (diff !== 0) return diff;
    return ((Number(b?.completed) || 0) - (Number(a?.completed) || 0))
      || ((Number(b?.count) || 0) - (Number(a?.count) || 0))
      || compareNullableNumber(a?.medianMs, b?.medianMs, "asc");
  });
}

export function groupExecutionGroupsByAgent(groups, sort = { key: "completed", dir: "desc" }) {
  const list = Array.isArray(groups) ? groups : [];
  const buckets = new Map();
  for (const g of list) {
    const provider = String(g?.provider || "").trim();
    let bucket = buckets.get(provider);
    if (!bucket) {
      bucket = {
        provider,
        label: provider ? providerDisplayName(provider) : "未知 Agent",
        count: 0,
        completed: 0,
        list: [],
      };
      buckets.set(provider, bucket);
    }
    bucket.count += Number(g?.count) || 0;
    bucket.completed += Number(g?.completed) || 0;
    bucket.list.push(g);
  }
  const result = [...buckets.values()].map((bucket) => ({
    provider: bucket.provider,
    label: bucket.label,
    count: bucket.count,
    completed: bucket.completed,
    successRate: bucket.count > 0 ? Math.round((bucket.completed / bucket.count) * 100) : 0,
    groups: sortExecutionGroups(bucket.list, sort),
  }));
  const sortKey = sort?.key || "completed";
  const sortDir = sort?.dir === "asc" ? "asc" : "desc";
  result.sort((a, b) => {
    if (sortKey === "provider") {
      return compareNullableString(a.label, b.label, sortDir);
    }
    return (b.completed - a.completed)
      || (b.count - a.count)
      || compareNullableString(a.label, b.label, "asc");
  });
  return result;
}

function renderSortIconSvg(activeDir = "") {
  const upCls = activeDir === "asc" ? " is-active" : "";
  const downCls = activeDir === "desc" ? " is-active" : "";
  return `<svg class="execution-sort-icon" width="10" height="12" viewBox="0 0 10 12" aria-hidden="true">`
    + `<path class="execution-sort-arrow${upCls}" d="M5 1.2L8.2 4.8H1.8Z"/>`
    + `<path class="execution-sort-arrow${downCls}" d="M5 10.8L1.8 7.2H8.2Z"/>`
    + `</svg>`;
}

function renderSortButton({ key, label, table = "human", activeSort }) {
  const isSorted = activeSort?.key === key;
  const activeDir = isSorted ? (activeSort.dir === "asc" ? "asc" : "desc") : "";
  return `<button type="button" class="execution-sort-btn${isSorted ? " is-sorted" : ""}" data-execution-sort="${escapeHtml(key)}" data-execution-sort-table="${escapeHtml(table)}" aria-pressed="${isSorted ? "true" : "false"}"><span>${escapeHtml(label)}</span>${renderSortIconSvg(activeDir)}</button>`;
}

function ariaSortAttr(activeSort, keys) {
  if (activeSort && keys.includes(activeSort.key)) {
    return `aria-sort="${activeSort.dir === "asc" ? "ascending" : "descending"}"`;
  }
  return `aria-sort="none"`;
}

function getTrendPointValue(point, metric = "speed") {
  if (!point || typeof point !== "object") return null;
  if (metric === "firstResponseMs") {
    const v = Number(point.firstResponseMs);
    return point.firstResponseMs !== null && point.firstResponseMs !== undefined && Number.isFinite(v) && v >= 0 ? v / 1000 : null;
  }
  if (metric === "medianMs") {
    const v = Number(point.medianMs);
    return point.medianMs !== null && point.medianMs !== undefined && Number.isFinite(v) && v >= 0 ? v / 1000 : null;
  }
  const v = Number(point.medianTokensPerSec);
  return point.medianTokensPerSec !== null && point.medianTokensPerSec !== undefined && Number.isFinite(v) && v > 0 ? v : null;
}

function getMetricMeta(metric = "speed") {
  return TREND_METRICS[metric] || TREND_METRICS.speed;
}

function buildSeriesColorMap(series = []) {
  const map = new Map();
  series.forEach((s, idx) => {
    if (s?.key) map.set(s.key, TREND_PALETTE[idx % TREND_PALETTE.length]);
  });
  return map;
}

export function resolveActiveTrendSeriesKeys(dailyTrend, { metric = "speed", selectedKeys = null } = {}) {
  const allSeries = Array.isArray(dailyTrend?.series) ? dailyTrend.series : [];
  const validSeries = allSeries.filter((s) => Array.isArray(s?.points) && s.points.some((p) => getTrendPointValue(p, metric) !== null));
  const validKeySet = new Set(validSeries.map((s) => s.key));

  if (selectedKeys === null || selectedKeys === undefined) {
    const named = validSeries.filter((s) => String(s.model || "").trim());
    const pool = named.length ? named : validSeries;
    return pool.slice(0, 4).map((s) => s.key);
  }

  const list = selectedKeys instanceof Set ? [...selectedKeys] : (Array.isArray(selectedKeys) ? selectedKeys : []);
  const out = [];
  const seen = new Set();
  for (const k of list) {
    if (validKeySet.has(k) && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

function computeNiceAxisMax(rawMax) {
  const val = Number(rawMax);
  if (!Number.isFinite(val) || val <= 0) return 1;
  const exp = Math.floor(Math.log10(val));
  const pow = Math.pow(10, exp);
  const norm = val / pow;
  let step = 10;
  if (norm <= 1) step = 1;
  else if (norm <= 2) step = 2;
  else if (norm <= 2.5) step = 2.5;
  else if (norm <= 5) step = 5;
  return step * pow;
}

function formatTrendAxisTick(val, metric = "speed") {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (metric === "speed") {
    return num >= 10 || Number.isInteger(num) ? String(Math.round(num)) : num.toFixed(1);
  }
  return num >= 10 || Number.isInteger(num) ? `${Math.round(num)}s` : `${num.toFixed(1)}s`;
}

function formatTrendPointValue(point, metric = "speed") {
  const val = getTrendPointValue(point, metric);
  if (val === null) return "—";
  if (metric === "speed") {
    return formatTokensPerSec(val, point?.tokensPerSecSource || "reported");
  }
  return formatExecutionDuration(val * 1000);
}

function formatShortDayLabel(dayKey) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(dayKey || ""));
  return m ? `${Number(m[1])}/${Number(m[2])}` : String(dayKey || "");
}

function buildTrendSeriesTooltipName(series = {}) {
  return `${formatGroupShortName(series)} · ${providerDisplayName(series.provider)}`;
}

export function renderExecutionTrendTooltipHtml(dailyTrend, dayIdx, { metric = "speed", selectedKeys = null } = {}) {
  const dates = Array.isArray(dailyTrend?.dates) ? dailyTrend.dates : [];
  const idx = Number(dayIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= dates.length) return "";
  const day = dates[idx];
  const allSeries = Array.isArray(dailyTrend?.series) ? dailyTrend.series : [];
  const colorMap = buildSeriesColorMap(allSeries);
  const activeKeys = new Set(resolveActiveTrendSeriesKeys(dailyTrend, { metric, selectedKeys }));
  const meta = getMetricMeta(metric);

  const entries = [];
  for (const s of allSeries) {
    if (!activeKeys.has(s.key)) continue;
    const point = s.points?.[idx] || null;
    const val = getTrendPointValue(point, metric);
    if (val === null) continue;
    entries.push({
      series: s,
      point,
      val,
      color: colorMap.get(s.key) || TREND_PALETTE[0],
    });
  }

  entries.sort((a, b) => (meta.higherIsBetter ? (b.val - a.val) : (a.val - b.val)) || ((b.point?.completed || 0) - (a.point?.completed || 0)));

  const rowsHtml = entries.length
    ? entries.map(({ series, point, color }) => {
        const sourceTag = metric === "speed"
          ? ` · ${point?.tokensPerSecSource === "estimated" ? "估算" : "上报"}`
          : "";
        return `<div class="execution-trend-tooltip-row">`
          + `<span class="execution-trend-tooltip-name"><span class="execution-trend-swatch" style="background:${escapeHtml(color)}"></span><span>${escapeHtml(buildTrendSeriesTooltipName(series))}</span></span>`
          + `<span class="execution-trend-tooltip-val"><strong>${escapeHtml(formatTrendPointValue(point, metric))}</strong><span class="execution-trend-tooltip-meta">${Number(point?.completed) || 0} 轮${escapeHtml(sourceTag)}</span></span>`
          + `</div>`;
      }).join("")
    : `<div class="execution-trend-tooltip-empty">当日无有效样本</div>`;

  return `<div class="execution-trend-tooltip-date">${escapeHtml(day)}</div><div class="execution-trend-tooltip-rows">${rowsHtml}</div>`;
}

export function updateExecutionTrendHover(chartWrapEl, dayIdx, snapshot, { metric = "speed", selectedKeys = null } = {}) {
  if (!chartWrapEl) return;
  const crosshair = chartWrapEl.querySelector?.(".execution-trend-crosshair");
  const tooltip = chartWrapEl.querySelector?.(".execution-trend-tooltip");
  const dots = chartWrapEl.querySelectorAll ? chartWrapEl.querySelectorAll(".execution-trend-dot") : [];
  const idx = dayIdx === null || dayIdx === undefined ? -1 : Number(dayIdx);
  const dates = Array.isArray(snapshot?.dailyTrend?.dates) ? snapshot.dailyTrend.dates : [];

  if (!Number.isInteger(idx) || idx < 0 || idx >= dates.length) {
    if (crosshair) {
      crosshair.setAttribute?.("hidden", "");
      if (crosshair.style) crosshair.style.display = "none";
    }
    if (tooltip) {
      tooltip.hidden = true;
      tooltip.innerHTML = "";
    }
    for (const dot of dots) {
      dot.classList?.remove("is-hovered");
      dot.setAttribute?.("r", "3.2");
    }
    return;
  }

  const hit = chartWrapEl.querySelector?.(`[data-trend-day-idx="${idx}"]`);
  const xAttr = hit?.getAttribute?.("data-trend-day-x") || hit?.dataset?.trendDayX || "";
  if (crosshair && xAttr) {
    crosshair.setAttribute?.("x1", xAttr);
    crosshair.setAttribute?.("x2", xAttr);
    crosshair.removeAttribute?.("hidden");
    if (crosshair.style) crosshair.style.display = "";
  }

  for (const dot of dots) {
    const dotDay = Number(dot.getAttribute?.("data-trend-dot-day") ?? dot.dataset?.trendDotDay);
    const active = dotDay === idx;
    dot.classList?.toggle("is-hovered", active);
    dot.setAttribute?.("r", active ? "4.8" : "3.2");
  }

  if (tooltip) {
    const html = renderExecutionTrendTooltipHtml(snapshot?.dailyTrend, idx, { metric, selectedKeys });
    if (!html) {
      tooltip.hidden = true;
      tooltip.innerHTML = "";
      return;
    }
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    const xNum = Number(xAttr);
    const leftPct = Number.isFinite(xNum) && xNum > 0
      ? (xNum / TREND_SVG_WIDTH) * 100
      : (dates.length <= 1 ? 50 : ((TREND_PAD.left + (idx / (dates.length - 1)) * TREND_PLOT_W) / TREND_SVG_WIDTH) * 100);
    if (tooltip.style) {
      if (leftPct > 58) {
        tooltip.style.left = "auto";
        tooltip.style.right = `${Math.max(2, 100 - leftPct + 2).toFixed(1)}%`;
      } else {
        tooltip.style.right = "auto";
        tooltip.style.left = `${Math.min(72, leftPct + 2).toFixed(1)}%`;
      }
    }
  }
}

export function renderExecutionTrendHtml(
  dailyTrend,
  { trendDays = null, metric = "speed", selectedKeys = null, loading = false } = {},
) {
  const activeMetric = TREND_METRICS[metric] ? metric : "speed";
  const meta = getMetricMeta(activeMetric);
  const resolvedDays = trendDays !== null && trendDays !== undefined && Number.isFinite(Number(trendDays))
    ? Number(trendDays)
    : (Number.isFinite(Number(dailyTrend?.days)) ? Number(dailyTrend.days) : 7);

  const rangeBtnsHtml = TREND_RANGE_OPTIONS.map(([val, label]) => {
    const isActive = resolvedDays === val;
    return `<button type="button" class="execution-trend-seg-btn${isActive ? " is-active" : ""}" data-execution-trend-days="${val}" aria-pressed="${isActive ? "true" : "false"}"${loading ? " disabled" : ""}>${label}</button>`;
  }).join("");

  const metricBtnsHtml = Object.values(TREND_METRICS).map((m) => {
    const isActive = activeMetric === m.key;
    return `<button type="button" class="execution-trend-seg-btn${isActive ? " is-active" : ""}" data-execution-trend-metric="${escapeHtml(m.key)}" aria-pressed="${isActive ? "true" : "false"}">${escapeHtml(m.label)}</button>`;
  }).join("");

  const headerHtml = `<div class="execution-trend-header">
    <div class="execution-trend-title-wrap">
      <strong class="execution-trend-title">模型多日速度趋势</strong>
      <span class="execution-trend-sub">${escapeHtml(meta.label)}（按日均中位数，单位 ${escapeHtml(meta.unit)}；虚线跨过无样本日期）</span>
    </div>
    <div class="execution-trend-controls">
      <div class="execution-trend-seg" role="group" aria-label="趋势指标">${metricBtnsHtml}</div>
      <div class="execution-trend-seg" role="group" aria-label="趋势时间范围">${rangeBtnsHtml}</div>
    </div>
  </div>`;

  if (!dailyTrend || !Array.isArray(dailyTrend.dates) || !dailyTrend.dates.length) {
    return `<section class="execution-trend-card" aria-label="模型多日速度趋势">${headerHtml}<p class="execution-trend-empty">${loading ? "正在加载多日趋势数据…" : "暂无多日趋势数据，新轮次完成后将自动累计按日轨迹。"}</p></section>`;
  }

  const dates = dailyTrend.dates;
  const allSeries = Array.isArray(dailyTrend.series) ? dailyTrend.series : [];
  const availableSeries = allSeries.filter((s) => Array.isArray(s?.points) && s.points.some((p) => getTrendPointValue(p, activeMetric) !== null));

  if (!availableSeries.length) {
    return `<section class="execution-trend-card" aria-label="模型多日速度趋势">${headerHtml}<p class="execution-trend-empty">所选范围内暂无可用${escapeHtml(meta.label)}样本。</p></section>`;
  }

  const colorMap = buildSeriesColorMap(allSeries);
  const activeKeys = new Set(resolveActiveTrendSeriesKeys(dailyTrend, { metric: activeMetric, selectedKeys }));
  const isCustomSelection = selectedKeys !== null && selectedKeys !== undefined;

  const legendHtml = `<div class="execution-trend-legend" role="group" aria-label="切换模型曲线">
    ${availableSeries.map((s) => {
      const active = activeKeys.has(s.key);
      const color = colorMap.get(s.key) || TREND_PALETTE[0];
      return `<button type="button" class="execution-trend-pill${active ? " is-active" : ""}" data-execution-trend-series="${escapeHtml(s.key)}" aria-pressed="${active ? "true" : "false"}" title="${escapeHtml(buildTrendSeriesTooltipName(s))} · ${Number(s.totalCompleted) || 0} 轮完成">`
        + `<span class="execution-trend-swatch" style="background:${escapeHtml(color)}"></span>`
        + `<span>${escapeHtml(formatGroupShortName(s))}</span>`
        + `<span class="execution-trend-pill-prov">${escapeHtml(providerDisplayName(s.provider))}</span>`
        + `</button>`;
    }).join("")}
    ${isCustomSelection ? `<button type="button" class="execution-trend-reset" data-execution-trend-reset>默认主力</button>` : ""}
  </div>`;

  const activeSeries = availableSeries.filter((s) => activeKeys.has(s.key));
  if (!activeSeries.length) {
    return `<section class="execution-trend-card" aria-label="模型多日速度趋势">${headerHtml}${legendHtml}<p class="execution-trend-empty">点击上方模型胶囊即可显示对应折线。</p></section>`;
  }

  let rawMax = 0;
  for (const s of activeSeries) {
    for (let i = 0; i < dates.length; i += 1) {
      const val = getTrendPointValue(s.points?.[i], activeMetric);
      if (val !== null && val > rawMax) rawMax = val;
    }
  }
  const axisMax = computeNiceAxisMax(rawMax * 1.12);
  const xAt = (idx) => (dates.length <= 1
    ? TREND_PAD.left + TREND_PLOT_W / 2
    : TREND_PAD.left + (idx / (dates.length - 1)) * TREND_PLOT_W);
  const yAt = (val) => TREND_PAD.top + TREND_PLOT_H - Math.max(0, Math.min(1, val / axisMax)) * TREND_PLOT_H;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
    const val = axisMax * frac;
    const y = yAt(val).toFixed(1);
    return `<line class="execution-trend-grid" x1="${TREND_PAD.left}" y1="${y}" x2="${TREND_PAD.left + TREND_PLOT_W}" y2="${y}" />`
      + `<text class="execution-trend-axis-label is-y" x="${TREND_PAD.left - 7}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end">${escapeHtml(formatTrendAxisTick(val, activeMetric))}</text>`;
  }).join("");

  const labelStep = dates.length <= 8 ? 1 : Math.ceil((dates.length - 1) / 6);
  const labelIndices = new Set([0, dates.length - 1]);
  for (let i = labelStep; i < dates.length - 1; i += labelStep) {
    if (dates.length - 1 - i >= Math.max(1, Math.floor(labelStep * 0.55))) {
      labelIndices.add(i);
    }
  }
  const xLabelsHtml = [...labelIndices].sort((a, b) => a - b).map((idx) => {
    const x = xAt(idx);
    const anchor = dates.length <= 1 ? "middle" : (idx === 0 ? "start" : (idx === dates.length - 1 ? "end" : "middle"));
    return `<text class="execution-trend-axis-label is-x" x="${x.toFixed(1)}" y="${TREND_SVG_HEIGHT - 8}" text-anchor="${anchor}">${escapeHtml(formatShortDayLabel(dates[idx]))}</text>`;
  }).join("");

  const seriesSvgHtml = activeSeries.map((s) => {
    const color = colorMap.get(s.key) || TREND_PALETTE[0];
    const pts = [];
    for (let i = 0; i < dates.length; i += 1) {
      const point = s.points?.[i] || null;
      const val = getTrendPointValue(point, activeMetric);
      if (val === null) continue;
      pts.push({ idx: i, x: xAt(i), y: yAt(val), val, point });
    }

    const solidSegments = [];
    const gapSegments = [];
    let currentRun = [];
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      if (!currentRun.length) {
        currentRun.push(p);
      } else {
        const prev = currentRun[currentRun.length - 1];
        if (p.idx === prev.idx + 1) {
          currentRun.push(p);
        } else {
          if (currentRun.length >= 2) {
            solidSegments.push(`M ${currentRun.map((pt) => `${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" L ")}`);
          }
          gapSegments.push(`M ${prev.x.toFixed(1)} ${prev.y.toFixed(1)} L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`);
          currentRun = [p];
        }
      }
    }
    if (currentRun.length >= 2) {
      solidSegments.push(`M ${currentRun.map((pt) => `${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" L ")}`);
    }

    const dotsHtml = pts.map((pt) => {
      const isEst = activeMetric === "speed" && pt.point?.tokensPerSecSource === "estimated";
      return `<circle class="execution-trend-dot${isEst ? " is-estimated" : ""}" data-trend-dot-day="${pt.idx}" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="${isEst ? "var(--bg-elevated)" : escapeHtml(color)}" stroke="${escapeHtml(color)}" stroke-width="${isEst ? "1.8" : "1.2"}" />`;
    }).join("");

    return `<g class="execution-trend-series" data-trend-series-group="${escapeHtml(s.key)}">`
      + (gapSegments.length ? `<path class="execution-trend-gap" d="${gapSegments.join(" ")}" stroke="${escapeHtml(color)}" />` : "")
      + (solidSegments.length ? `<path class="execution-trend-line" d="${solidSegments.join(" ")}" stroke="${escapeHtml(color)}" />` : "")
      + dotsHtml
      + `</g>`;
  }).join("");

  const hitColsHtml = dates.map((day, idx) => {
    const xCur = xAt(idx);
    const xLeft = dates.length <= 1 ? TREND_PAD.left : (idx === 0 ? TREND_PAD.left : (xAt(idx - 1) + xCur) / 2);
    const xRight = dates.length <= 1 ? TREND_PAD.left + TREND_PLOT_W : (idx === dates.length - 1 ? TREND_PAD.left + TREND_PLOT_W : (xCur + xAt(idx + 1)) / 2);
    const width = Math.max(4, xRight - xLeft);
    return `<rect class="execution-trend-hit" data-trend-day-idx="${idx}" data-trend-day-x="${xCur.toFixed(1)}" x="${xLeft.toFixed(1)}" y="${TREND_PAD.top}" width="${width.toFixed(1)}" height="${TREND_PLOT_H}" fill="transparent" aria-label="${escapeHtml(day)}" />`;
  }).join("");

  return `<section class="execution-trend-card" aria-label="模型多日速度趋势">
    ${headerHtml}
    ${legendHtml}
    <div class="execution-trend-chart-wrap">
      <svg class="execution-trend-svg" viewBox="0 0 ${TREND_SVG_WIDTH} ${TREND_SVG_HEIGHT}" role="img" aria-label="${escapeHtml(meta.label)}多日变化折线图">
        <text class="execution-trend-axis-label is-unit" x="${TREND_PAD.left - 7}" y="11" text-anchor="end">${escapeHtml(meta.unit)}</text>
        ${yTicks}
        ${xLabelsHtml}
        <line class="execution-trend-crosshair" x1="${TREND_PAD.left}" y1="${TREND_PAD.top}" x2="${TREND_PAD.left}" y2="${TREND_PAD.top + TREND_PLOT_H}" hidden />
        ${seriesSvgHtml}
        ${hitColsHtml}
      </svg>
      <div class="execution-trend-tooltip" hidden></div>
    </div>
  </section>`;
}

export function buildExecutionSummary(snapshot, { days = 7 } = {}) {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  let totalRuns = 0;
  let totalCompleted = 0;
  for (const g of groups) {
    totalRuns += Number(g?.count) || 0;
    totalCompleted += Number(g?.completed) || 0;
  }
  const overallSuccessRate = totalRuns > 0 ? Math.round((totalCompleted / totalRuns) * 100) : null;

  const hasReliableNamed = groups.filter((g) => (Number(g?.completed) || 0) >= 3 && String(g?.model || "").trim());
  const hasNamed = groups.filter((g) => (Number(g?.completed) || 0) >= 1 && String(g?.model || "").trim());
  const hasCompleted = groups.filter((g) => (Number(g?.completed) || 0) >= 1);
  const candidates = hasReliableNamed.length ? hasReliableNamed : (hasNamed.length ? hasNamed : hasCompleted);

  const fastestFirstOutput = selectWinner(
    candidates,
    (g) => g.firstResponseMs,
    (a, b, ga, gb) => a < b || (a === b && (ga.completed || 0) > (gb.completed || 0)),
  );
  const fastestThroughput = selectWinner(
    candidates,
    (g) => resolveGroupSpeed(g).value,
    (a, b, ga, gb) => {
      if (a !== b) return a > b;
      const repA = resolveGroupSpeed(ga).source === "reported" ? 1 : 0;
      const repB = resolveGroupSpeed(gb).source === "reported" ? 1 : 0;
      return repA !== repB ? repA > repB : (ga.completed || 0) > (gb.completed || 0);
    },
  );
  const fastestTurn = selectWinner(
    candidates,
    (g) => g.medianMs,
    (a, b, ga, gb) => a < b || (a === b && (ga.completed || 0) > (gb.completed || 0)),
  );
  const mostUsed = selectWinner(
    groups,
    (g) => Number(g?.count) || 0,
    (a, b, ga, gb) => a > b || (a === b && (ga.completed || 0) > (gb.completed || 0)),
  );
  const slowestCandidate = selectWinner(
    candidates.filter((g) => (Number(g?.completed) || 0) >= 3 && (Number(g?.medianMs) || 0) >= 120000),
    (g) => g.medianMs,
    (a, b) => a > b,
  );
  const slowestNotable = slowestCandidate && slowestCandidate !== fastestTurn ? slowestCandidate : null;

  const windowLabel = { 1: "近24小时", 7: "近7天", 14: "近14天", 30: "近30天", 90: "近90天", 0: "全部" }[Number(days)] || `近${days}天`;
  const sentences = [];
  if (totalRuns > 0) {
    sentences.push(`${windowLabel}共完成 ${totalCompleted.toLocaleString("zh-CN")} / ${totalRuns.toLocaleString("zh-CN")} 轮（成功率 ${overallSuccessRate}%）。`);
  }
  const highlights = [];
  if (mostUsed && totalRuns > 0) {
    highlights.push(`最常用主力是 ${formatGroupHeadlineName(mostUsed)}（${mostUsed.count} 轮，中位 ${formatExecutionDuration(mostUsed.medianMs)}）`);
  }
  if (fastestFirstOutput) {
    highlights.push(`开口最快的是 ${formatGroupHeadlineName(fastestFirstOutput)}（首次延迟 ${formatExecutionDuration(fastestFirstOutput.firstResponseMs)}）`);
  }
  if (fastestThroughput) {
    const fastestSpeed = resolveGroupSpeed(fastestThroughput);
    highlights.push(`出字最快的是 ${formatGroupHeadlineName(fastestThroughput)}（${formatTokensPerSec(fastestSpeed.value, fastestSpeed.source)}）`);
  }
  if (highlights.length) sentences.push(`${highlights.join("；")}。`);
  if (slowestNotable) {
    sentences.push(`耗时最重的是 ${formatGroupHeadlineName(slowestNotable)}（中位 ${formatExecutionDuration(slowestNotable.medianMs)}）。`);
  }

  return {
    totalRuns,
    totalCompleted,
    overallSuccessRate,
    fastestFirstOutput,
    fastestThroughput,
    fastestTurn,
    mostUsed,
    slowestNotable,
    headlineText: sentences.join(""),
  };
}

export function renderExecutionStatsHtml(
  snapshot,
  {
    days = 7,
    provider = "all",
    providers = [],
    loading = false,
    error = "",
    sort = null,
    rawSort = null,
    groupByAgent = false,
    trendDays = null,
    trendMetric = "speed",
    trendSelectedKeys = null,
  } = {},
) {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const summary = buildExecutionSummary(snapshot, { days });

  const humanSort = sort?.key ? sort : { key: "completed", dir: "desc" };
  const activeRawSort = rawSort?.key ? rawSort : { key: "completed", dir: "desc" };

  const frequentGroups = groups.filter((g) => (Number(g?.count) || 0) >= 2);
  const baseDisplayGroups = frequentGroups.length >= 3 ? frequentGroups : groups;
  const displayGroups = sortExecutionGroups(baseDisplayGroups, humanSort);
  const sortedRawGroups = sortExecutionGroups(groups, activeRawSort);

  const maxSpeed = Math.max(1, ...displayGroups.map((g) => resolveGroupSpeed(g).value || 0));
  const fastestSpeed = summary.fastestThroughput ? resolveGroupSpeed(summary.fastestThroughput) : null;
  const hiddenNoiseCount = Math.max(0, groups.length - baseDisplayGroups.length);

  const summaryCardsHtml = groups.length ? `
    <div class="execution-summary-grid" role="region" aria-label="核心结论概览">
      <div class="execution-summary-card">
        <div class="execution-summary-label">开口最快（首次延迟）</div>
        <div class="execution-summary-value ${latencyToneClass(summary.fastestFirstOutput?.firstResponseMs)}">${summary.fastestFirstOutput ? escapeHtml(formatExecutionDuration(summary.fastestFirstOutput.firstResponseMs)) : "—"}</div>
        <div class="execution-summary-model" title="${escapeHtml(summary.fastestFirstOutput ? formatGroupHeadlineName(summary.fastestFirstOutput) : "")}">${summary.fastestFirstOutput ? escapeHtml(formatGroupShortName(summary.fastestFirstOutput)) : "暂无达标样本"}</div>
        <div class="execution-summary-sub">${summary.fastestFirstOutput ? `${escapeHtml(providerDisplayName(summary.fastestFirstOutput.provider))} · ${summary.fastestFirstOutput.completed} 轮完成` : "等待新轮次采样"}</div>
      </div>
      <div class="execution-summary-card">
        <div class="execution-summary-label">出字最快（吐字速度）</div>
        <div class="execution-summary-value">${fastestSpeed?.value ? escapeHtml(formatTokensPerSec(fastestSpeed.value, fastestSpeed.source)) : "暂无速率"}</div>
        <div class="execution-summary-model" title="${escapeHtml(summary.fastestThroughput ? formatGroupHeadlineName(summary.fastestThroughput) : "")}">${summary.fastestThroughput ? escapeHtml(formatGroupShortName(summary.fastestThroughput)) : "暂无输出 Token 样本"}</div>
        <div class="execution-summary-sub">${summary.fastestThroughput && fastestSpeed ? `${escapeHtml(providerDisplayName(summary.fastestThroughput.provider))} · ${fastestSpeed.source === "estimated" ? "文本估算" : "协议上报"}（${fastestSpeed.samples} 轮）` : "部分 Agent 未上报输出 Token"}</div>
      </div>
      <div class="execution-summary-card">
        <div class="execution-summary-label">完事最快（整轮中位）</div>
        <div class="execution-summary-value">${summary.fastestTurn ? escapeHtml(formatExecutionDuration(summary.fastestTurn.medianMs)) : "—"}</div>
        <div class="execution-summary-model" title="${escapeHtml(summary.fastestTurn ? formatGroupHeadlineName(summary.fastestTurn) : "")}">${summary.fastestTurn ? escapeHtml(formatGroupShortName(summary.fastestTurn)) : "暂无达标样本"}</div>
        <div class="execution-summary-sub">${summary.fastestTurn ? `${escapeHtml(providerDisplayName(summary.fastestTurn.provider))} · 90% 在 ${escapeHtml(formatExecutionDuration(summary.fastestTurn.p90Ms))} 内` : "含工具与思考总耗时"}</div>
      </div>
      <div class="execution-summary-card">
        <div class="execution-summary-label">最常用主力</div>
        <div class="execution-summary-value">${summary.mostUsed ? `${Number(summary.mostUsed.count).toLocaleString("zh-CN")} 轮` : "—"}</div>
        <div class="execution-summary-model" title="${escapeHtml(summary.mostUsed ? formatGroupHeadlineName(summary.mostUsed) : "")}">${summary.mostUsed ? escapeHtml(formatGroupShortName(summary.mostUsed)) : "—"}</div>
        <div class="execution-summary-sub">${summary.mostUsed && summary.totalRuns ? `${escapeHtml(providerDisplayName(summary.mostUsed.provider))} · 占 ${Math.round((summary.mostUsed.count / summary.totalRuns) * 100)}% · 成功率 ${Math.round((summary.mostUsed.completed / Math.max(1, summary.mostUsed.count)) * 100)}%` : "暂无"}</div>
      </div>
    </div>
    ${summary.headlineText ? `<div class="execution-summary-verdict">${escapeHtml(summary.headlineText)}</div>` : ""}
  ` : "";

  const renderHumanRow = (group) => {
    const rate = group.count > 0 ? Math.round((group.completed / group.count) * 100) : 0;
    const sp = resolveGroupSpeed(group);
    const speedVal = sp.value;
    const speedText = formatTokensPerSec(speedVal, sp.source);
    const speedPct = speedVal ? Math.max(8, Math.min(100, Math.round((Number(speedVal) / maxSpeed) * 100))) : 0;
    const toneCls = latencyToneClass(group.firstResponseMs);
    const titleTip = [
      `完整模型: ${group.model || "模型未提供"}`,
      `思考强度: ${effortLabel(group.effort)}`,
      group.p90Ms !== null && group.p90Ms !== undefined ? `90% 耗时在 ${formatExecutionDuration(group.p90Ms)} 内` : "",
      group.meanToolCalls !== null && group.meanToolCalls !== undefined ? `平均调用工具 ${Number(group.meanToolCalls).toFixed(1)} 次` : "",
    ].filter(Boolean).join(" · ");
    return `<tr title="${escapeHtml(titleTip)}">
      <td class="execution-model"><span class="execution-human-name">${escapeHtml(formatGroupShortName(group))}</span><span class="execution-human-prov">${escapeHtml(providerDisplayName(group.provider))}</span></td>
      <td>${group.completed}/${group.count} 轮（${rate}%）</td>
      <td class="${toneCls}">${escapeHtml(formatExecutionDuration(group.firstResponseMs))}</td>
      <td>${speedVal ? `<span class="execution-speed-cell"><span>${escapeHtml(speedText)}</span><span class="execution-speed-bar" aria-hidden="true"><span class="execution-speed-fill" style="width:${speedPct}%"></span></span></span>` : "—"}</td>
      <td>${escapeHtml(formatExecutionDuration(group.medianMs))}</td>
    </tr>`;
  };

  const renderAgentGroupHeaderRow = (bucket, colSpan) =>
    `<tr class="execution-agent-group-row" data-execution-agent-group="${escapeHtml(bucket.provider)}">`
    + `<td colspan="${colSpan}"><div class="execution-agent-group-cell">`
    + `<span class="execution-agent-group-title">${escapeHtml(bucket.label)}</span>`
    + `<span class="execution-agent-group-meta">${bucket.groups.length} 组 · ${bucket.completed}/${bucket.count} 轮（${bucket.successRate}%）</span>`
    + `</div></td></tr>`;

  const humanRows = groupByAgent
    ? groupExecutionGroupsByAgent(baseDisplayGroups, humanSort)
        .map((bucket) => renderAgentGroupHeaderRow(bucket, 5) + bucket.groups.map(renderHumanRow).join(""))
        .join("")
    : displayGroups.map(renderHumanRow).join("");

  const rawCols = [
    ["provider", "Agent"],
    ["model", "模型"],
    ["effort", "思考强度"],
    ["completed", "完成 / 轮次"],
    ["medianMs", "中位用时"],
    ["p90Ms", "P90 用时"],
    ["firstResponseMs", "中位首输出"],
    ["speed", "吐字速度"],
    ["meanInputTokens", "均输入"],
    ["meanOutputTokens", "均输出"],
    ["meanCachedTokens", "均缓存读取"],
    ["meanReasoningTokens", "均推理"],
    ["meanToolCalls", "均工具次数"],
    ["reportedCount", "协议样本"],
  ];

  const rawHeadHtml = rawCols.map(([colKey, label]) => {
    const isSorted = activeRawSort.key === colKey;
    return `<th class="is-sortable${isSorted ? " is-sorted" : ""}" ${ariaSortAttr(activeRawSort, [colKey])}>${renderSortButton({ key: colKey, label, table: "raw", activeSort: activeRawSort })}</th>`;
  }).join("");

  const renderRawRow = (group) => {
    const sp = resolveGroupSpeed(group);
    return `<tr>
    <td>${escapeHtml(providerDisplayName(group.provider))}</td>
    <td class="execution-model" title="${escapeHtml(group.model || "模型未提供")}">${escapeHtml(group.model || "模型未提供")}</td>
    <td>${escapeHtml(effortLabel(group.effort))}</td>
    <td title="完成 ${group.completed}，失败 ${group.failed}，中断 ${group.interrupted}，执行中 ${group.running}，结束未记录 ${group.incomplete}">${group.completed} / ${group.count}</td>
    <td>${formatExecutionDuration(group.medianMs)}</td><td>${formatExecutionDuration(group.p90Ms)}</td>
    <td>${formatExecutionDuration(group.firstResponseMs)}</td>
    <td>${escapeHtml(formatTokensPerSec(sp.value, sp.source))}</td>
    <td>${number(group.meanInputTokens)}</td><td>${number(group.meanOutputTokens)}</td>
    <td>${number(group.meanCachedTokens)}</td><td>${number(group.meanReasoningTokens)}</td>
    <td>${group.meanToolCalls === null ? "—" : Number(group.meanToolCalls.toFixed(1))}</td>
    <td>${group.reportedCount} / ${group.completed}</td>
  </tr>`;
  };

  const groupRows = groupByAgent
    ? groupExecutionGroupsByAgent(groups, activeRawSort)
        .map((bucket) => renderAgentGroupHeaderRow(bucket, rawCols.length) + bucket.groups.map(renderRawRow).join(""))
        .join("")
    : sortedRawGroups.map(renderRawRow).join("");

  const recentRows = runs.map((run) => `<tr>
    <td>${escapeHtml(new Date(run.startedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }))}</td>
    <td><button type="button" class="execution-thread-link" data-execution-thread="${escapeHtml(run.threadId)}" title="打开对应会话">${escapeHtml(providerDisplayName(run.provider))} · ${escapeHtml(run.profileId || "默认")}</button></td>
    <td class="execution-model" title="${escapeHtml(run.model || "模型未提供")}">${escapeHtml(run.model || "模型未提供")}</td><td>${escapeHtml(effortLabel(run.effort))}</td>
    <td>${escapeHtml(statusLabel(run.status))}${run.goalMode ? " · /goal" : ""}</td>
    <td>${formatExecutionDuration(run.durationMs)}</td><td>${formatExecutionDuration(run.firstResponseMs)}</td>
    <td>${number(run.inputTokens)}</td><td>${run.outputTokens !== null ? number(run.outputTokens) : (run.estimatedOutputTokens > 0 ? `≈${number(run.estimatedOutputTokens)}` : "—")}</td>
    <td>${run.toolCalls}</td><td>${escapeHtml(sourceLabel(run.tokenSource))}</td>
  </tr>`).join("");

  const showTrend = Boolean(snapshot?.dailyTrend || groups.length);
  const trendHtml = showTrend
    ? renderExecutionTrendHtml(snapshot?.dailyTrend, {
        trendDays: trendDays ?? snapshot?.dailyTrend?.days ?? (Number(days) === 1 ? 7 : Number(days)),
        metric: trendMetric,
        selectedKeys: trendSelectedKeys,
        loading,
      })
    : "";

  const groupToggleHtml = groups.length ? `<div class="execution-trend-seg" role="group" aria-label="表格分组方式">`
    + `<button type="button" class="execution-trend-seg-btn${!groupByAgent ? " is-active" : ""}" data-execution-group-agent="0" aria-pressed="${!groupByAgent ? "true" : "false"}">平铺</button>`
    + `<button type="button" class="execution-trend-seg-btn${groupByAgent ? " is-active" : ""}" data-execution-group-agent="1" aria-pressed="${groupByAgent ? "true" : "false"}">按 Agent</button>`
    + `</div>` : "";

  const filterProviderIds = ["all", "codex", "claude", "antigravity", "grok", "qoder", "zcode"];
  const seenFilterProviders = new Set(filterProviderIds);
  for (const p of Array.isArray(providers) ? providers : []) {
    const id = typeof p === "string" ? p : p?.id;
    if (id && !seenFilterProviders.has(id)) {
      seenFilterProviders.add(id);
      filterProviderIds.push(id);
    }
  }
  for (const g of groups) {
    if (g?.provider && !seenFilterProviders.has(g.provider)) {
      seenFilterProviders.add(g.provider);
      filterProviderIds.push(g.provider);
    }
  }
  if (provider && provider !== "all" && !seenFilterProviders.has(provider)) {
    filterProviderIds.push(provider);
  }

  return `<section class="execution-stats" aria-label="Agent 执行统计">
    <div class="execution-stats-heading"><strong>执行统计</strong><div class="execution-stats-controls">
      <label>范围 <select data-execution-days aria-label="统计时间范围" ${loading ? "disabled" : ""}>${[[1, "近24小时"], [7, "近7天"], [14, "近14天"], [30, "近30天"], [0, "全部"]].map(([value, label]) => `<option value="${value}"${Number(days) === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>
      <label>Agent <select data-execution-provider aria-label="统计 Agent" ${loading ? "disabled" : ""}>${filterProviderIds.map((value) => `<option value="${escapeHtml(value)}"${provider === value ? " selected" : ""}>${value === "all" ? "全部" : escapeHtml(providerDisplayName(value))}</option>`).join("")}</select></label>
      <button type="button" class="telemetry-action-btn" data-execution-refresh ${loading ? "disabled" : ""}>${loading ? "读取中…" : "刷新统计"}</button>
    </div></div>
    ${error ? `<p class="execution-stats-error" role="status">${escapeHtml(error)}</p>` : ""}
    ${summaryCardsHtml}
    <div class="execution-stats-table-bar">
      <p class="execution-stats-note">整轮耗时含工具与审批等待；标 ≈ 为流式估算速度，不同任务复杂度仅供参考。${snapshot ? `记录起于 ${escapeHtml(new Date(snapshot.startedAt).toLocaleDateString("zh-CN"))}，更新于 ${escapeHtml(new Date(snapshot.updatedAt).toLocaleTimeString("zh-CN", { hour12: false }))}。` : ""}</p>
      ${groupToggleHtml}
    </div>
    ${groups.length ? `<div class="execution-stats-scroll" role="region" aria-label="模型速度与稳定性人话榜" tabindex="0"><table class="execution-stats-table is-human"><thead><tr>
      <th class="is-sortable${humanSort.key === "name" ? " is-sorted" : ""}" ${ariaSortAttr(humanSort, ["name"])}>${renderSortButton({ key: "name", label: "模型与档位", table: "human", activeSort: humanSort })}</th>
      <th class="is-sortable${["completed", "count", "successRate"].includes(humanSort.key) ? " is-sorted" : ""}" ${ariaSortAttr(humanSort, ["completed", "count", "successRate"])}><span class="execution-sort-dual">${renderSortButton({ key: "completed", label: "常用", table: "human", activeSort: humanSort })}<span class="execution-sort-sep" aria-hidden="true">/</span>${renderSortButton({ key: "successRate", label: "成功率", table: "human", activeSort: humanSort })}</span></th>
      <th class="is-sortable${humanSort.key === "firstResponseMs" ? " is-sorted" : ""}" ${ariaSortAttr(humanSort, ["firstResponseMs"])}>${renderSortButton({ key: "firstResponseMs", label: "首次延迟", table: "human", activeSort: humanSort })}</th>
      <th class="is-sortable${humanSort.key === "speed" ? " is-sorted" : ""}" ${ariaSortAttr(humanSort, ["speed"])}>${renderSortButton({ key: "speed", label: "吐字速度", table: "human", activeSort: humanSort })}</th>
      <th class="is-sortable${humanSort.key === "medianMs" ? " is-sorted" : ""}" ${ariaSortAttr(humanSort, ["medianMs"])}>${renderSortButton({ key: "medianMs", label: "整轮中位耗时", table: "human", activeSort: humanSort })}</th>
    </tr></thead><tbody>${humanRows}</tbody></table></div>` : (!error ? `<p class="execution-stats-note">${loading ? "正在读取执行记录…" : "暂无执行样本。启用后从新轮次开始记录，不推算历史耗时和 Token。"}</p>` : "")}
    ${trendHtml}
    ${groups.length ? `<details class="execution-stats-raw"><summary>查看完整原始指标表（共 ${groups.length} 组${hiddenNoiseCount > 0 ? `，含 ${hiddenNoiseCount} 组仅 1 轮样本` : ""} · 含 P90 与 Token 均值）</summary><div class="execution-stats-scroll" role="region" aria-label="模型与思考强度对比" tabindex="0"><table class="execution-stats-table"><thead><tr>${rawHeadHtml}</tr></thead><tbody>${groupRows}</tbody></table></div></details>` : ""}
    ${runs.length ? `<details class="execution-stats-recent"><summary>最近 ${runs.length} 轮执行明细 · 最多保留 ${snapshot.retainedLimit} 轮</summary><div class="execution-stats-scroll" role="region" aria-label="执行明细" tabindex="0"><table class="execution-stats-table"><thead><tr><th>开始时间</th><th>会话入口</th><th>模型</th><th>强度</th><th>状态</th><th>耗时</th><th>首输出</th><th>输入</th><th>输出 / 估算</th><th>工具次数</th><th>Token 来源</th></tr></thead><tbody>${recentRows}</tbody></table></div></details>` : ""}
  </section>`;
}
