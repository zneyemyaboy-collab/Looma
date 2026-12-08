import { iconSvg } from "./icons.js";
import { escapeHtml } from "./markdown.js";

const VIEW_LABELS = Object.freeze({
  tycoon3d: "3D 梦工厂",
  overview: "2D 产线概览",
  folders: "列表视图",
  chat: "会话对话页",
  sprite_fullscreen: "小精灵全屏",
  sprite_phone: "小精灵语音电话",
});

function formatBytesCompact(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDwellSec(sec = 0) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

export function buildUsageAgentPrompt({ days = 14 } = {}) {
  const windowDays = Math.max(1, Math.min(365, Math.round(Number(days) || 14)));
  return [
    `请帮我分析最近 ${windowDays} 天我在 RemoDeck 的真实使用习惯，并给出可落地的精简与提效建议。`,
    `1. 先运行 \`remodeck usage summary --days ${windowDays} --json\` 读取结构化埋点摘要（如未全局安装可改用 \`node scripts/ac-usage.mjs summary --days ${windowDays} --json\`）。`,
    `2. 结合高频动作 Top 10、零点击/低频功能列表、3D 项目弹窗转化漏斗（打开→进会话 vs 空关）、视图停留占比与时段分布进行分析。`,
    `3. 如有需要可用 \`remodeck usage events --days ${windowDays} --limit 150\` 补充查看操作链路。`,
    `4. 输出：1) 我的核心工作流画像；2) 当前界面明显冗余/零使用可隐藏或折叠的元素；3) 针对我的高频路径的 3-5 条具体改进建议。`,
  ].join("\n");
}

export function renderUsageModalHtml(
  summary,
  { days = 14, loading = false, error = "", enabled = true } = {},
) {
  const windowDays = Math.max(1, Math.min(365, Number(days) || 14));
  const isEnabled = summary ? summary.enabled !== false && enabled !== false : enabled !== false;
  const windowOptions = [
    { days: 7, label: "近 7 天" },
    { days: 14, label: "近 14 天" },
    { days: 30, label: "近 30 天" },
    { days: 90, label: "近 90 天" },
  ];

  const controlsBar = `
    <div class="usage-toolbar">
      <div class="usage-window-pills" role="tablist" aria-label="统计时间范围">
        ${windowOptions.map((opt) => `
          <button
            type="button"
            role="tab"
            aria-selected="${windowDays === opt.days ? "true" : "false"}"
            class="usage-window-pill ${windowDays === opt.days ? "is-active" : ""}"
            data-usage-days="${opt.days}"
          >${opt.label}</button>
        `).join("")}
      </div>
      <label class="usage-tracking-toggle" title="仅在本机记录控件点击与页面停留，绝不记录对话内容、提示词或敏感路径">
        <input id="localUsageTrackingToggle" type="checkbox" ${isEnabled ? "checked" : ""} />
        <span>本地埋点采集</span>
      </label>
      <div class="usage-toolbar-actions">
        <button type="button" class="btn-secondary btn-xs" data-usage-action="refresh" ${loading ? "disabled" : ""}>
          ${iconSvg("refresh", { size: 12 })}<span>${loading ? "刷新中…" : "刷新"}</span>
        </button>
        <button type="button" class="btn-secondary btn-xs" data-usage-action="clear">
          ${iconSvg("trash", { size: 12 })}<span>清空记录</span>
        </button>
      </div>
    </div>
  `;

  const agentCtaHtml = `
    <section class="usage-hero-cta">
      <div class="usage-hero-copy">
        <strong>让 AI Agent 帮你读懂自己的工作流</strong>
        <span>点击一键打开新会话并填入分析指令，Agent 会读取本机 <code>remodeck usage</code> 数据，指出高频路径与可砍掉的冗余功能。</span>
      </div>
      <div class="usage-hero-actions">
        <button type="button" class="btn-primary btn-sm" data-usage-action="ask-agent">
          ${iconSvg("sparkles", { size: 13 })}<span>一键让 Agent 分析我的习惯</span>
        </button>
        <button type="button" class="btn-secondary btn-xs" data-usage-action="copy-prompt">复制分析指令</button>
        <button type="button" class="btn-secondary btn-xs" data-usage-action="copy-cli">复制 CLI 命令</button>
      </div>
    </section>
  `;

  if (error) {
    return `
      ${controlsBar}
      ${agentCtaHtml}
      <div class="composer-status is-error" role="alert">${escapeHtml(error)}</div>
    `;
  }

  if (loading && !summary) {
    return `
      ${controlsBar}
      ${agentCtaHtml}
      <div class="empty-state">正在读取本机使用埋点摘要…</div>
    `;
  }

  const s = summary || {};
  const funnel = s.inspectorFunnel || {};
  const topActions = Array.isArray(s.topActions) ? s.topActions.slice(0, 10) : [];
  const unused = Array.isArray(s.rareOrUnusedFeatures) ? s.rareOrUnusedFeatures : [];
  const byView = Array.isArray(s.byView) ? s.byView : [];
  const insights = Array.isArray(s.autoInsights) ? s.autoInsights : [];
  const maxActionCount = Math.max(1, ...topActions.map((a) => Number(a.count) || 0));

  const kpiCards = `
    <section class="usage-kpi-grid">
      <div class="usage-kpi-card">
        <span class="usage-kpi-label">有效操作</span>
        <strong class="usage-kpi-val">${Number(s.totalActionEvents || 0)}</strong>
        <span class="usage-kpi-sub">总事件 ${Number(s.totalEvents || 0)} · 活跃 ${Number(s.activeDays || 0)} 天</span>
      </div>
      <div class="usage-kpi-card">
        <span class="usage-kpi-label">3D 弹窗直达率</span>
        <strong class="usage-kpi-val">${Number(funnel.opens || 0) > 0 ? `${funnel.threadConversionRate ?? 0}%` : "—"}</strong>
        <span class="usage-kpi-sub">打开 ${Number(funnel.opens || 0)} 次 · 点进会话 ${Number(funnel.openedThread || 0)} 次</span>
      </div>
      <div class="usage-kpi-card">
        <span class="usage-kpi-label">弹窗平均停留</span>
        <strong class="usage-kpi-val">${Number(funnel.avgDurationSec || 0) > 0 ? `${funnel.avgDurationSec}s` : "—"}</strong>
        <span class="usage-kpi-sub">展开详情 ${Number(funnel.expandedDetails || 0)} · 空关 ${Number(funnel.closedWithoutAction || 0)}</span>
      </div>
      <div class="usage-kpi-card">
        <span class="usage-kpi-label">本地日志体积</span>
        <strong class="usage-kpi-val">${formatBytesCompact(s.fileBytes || 0)}</strong>
        <span class="usage-kpi-sub">累计 ${Number(s.totalEventsAllTime || 0)} 条 · 保留 60 天</span>
      </div>
    </section>
  `;

  const insightsHtml = insights.length ? `
    <section class="usage-card">
      <div class="usage-card-head">
        <strong>${iconSvg("bulb", { size: 13 })} 自动诊断洞察</strong>
      </div>
      <ul class="usage-insights-list">
        ${insights.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}
      </ul>
    </section>
  ` : "";

  const topActionsHtml = `
    <section class="usage-card">
      <div class="usage-card-head">
        <strong>高频操作 Top 10</strong>
        <span class="usage-card-sub">真实点击与核心指令</span>
      </div>
      ${topActions.length ? `
        <div class="usage-bars">
          ${topActions.map((item) => {
            const pct = Math.max(6, Math.round(((Number(item.count) || 0) / maxActionCount) * 100));
            return `
              <div class="usage-bar-row" title="${escapeHtml(item.target)}">
                <div class="usage-bar-meta">
                  <span class="usage-bar-name">${escapeHtml(item.label || item.target)}</span>
                  <strong class="usage-bar-count">${item.count}</strong>
                </div>
                <div class="usage-bar-track"><i style="width:${pct}%"></i></div>
              </div>
            `;
          }).join("")}
        </div>
      ` : `<div class="usage-empty-hint">暂无操作记录，点击页面元素后将自动汇总在这里。</div>`}
    </section>
  `;

  const unusedHtml = `
    <section class="usage-card">
      <div class="usage-card-head">
        <strong>零点击 / 低频功能</strong>
        <span class="usage-card-sub">可考虑隐藏或折叠</span>
      </div>
      ${unused.length ? `
        <div class="usage-unused-list">
          ${unused.slice(0, 14).map((f) => `
            <span class="usage-unused-pill ${f.count === 0 ? "is-zero" : ""}" title="${escapeHtml(f.target)}">
              <span>${escapeHtml(f.label)}</span>
              <strong>${f.count}</strong>
            </span>
          `).join("")}
        </div>
      ` : `<div class="usage-empty-hint">当前窗口内所有预设功能均被频繁使用。</div>`}
    </section>
  `;

  const viewsHtml = `
    <section class="usage-card">
      <div class="usage-card-head">
        <strong>视图停留与切换分布</strong>
      </div>
      ${byView.length ? `
        <div class="usage-view-list">
          ${byView.map((v) => `
            <div class="usage-view-row">
              <span class="usage-view-name">${escapeHtml(VIEW_LABELS[v.view] || v.view)}</span>
              <span class="usage-view-meta">${formatDwellSec(v.dwellSec)} · ${v.share || 0}% · 切换 ${v.switches || 0} 次</span>
            </div>
          `).join("")}
        </div>
      ` : `<div class="usage-empty-hint">暂无视图停留数据。</div>`}
    </section>
  `;

  const fc = funnel.filterClicks || {};
  const funnelCardHtml = `
    <section class="usage-card">
      <div class="usage-card-head">
        <strong>3D 项目弹窗筛选与转化</strong>
      </div>
      <div class="usage-funnel-grid">
        <div class="usage-funnel-item"><span>待跟进</span><strong>${Number(fc.focus || 0)}</strong></div>
        <div class="usage-funnel-item"><span>运行中</span><strong>${Number(fc.live || 0)}</strong></div>
        <div class="usage-funnel-item"><span>新完成</span><strong>${Number(fc.recent || 0)}</strong></div>
        <div class="usage-funnel-item"><span>全部</span><strong>${Number(fc.all || 0)}</strong></div>
      </div>
    </section>
  `;

  return `
    ${controlsBar}
    ${agentCtaHtml}
    ${kpiCards}
    ${insightsHtml}
    <div class="usage-two-col">
      ${topActionsHtml}
      ${unusedHtml}
    </div>
    <div class="usage-two-col">
      ${viewsHtml}
      ${funnelCardHtml}
    </div>
    <footer class="usage-privacy-foot">
      <span>100% 本地存储于 <code>${escapeHtml(s.filePath || "<dataDir>/usage-events.jsonl")}</code>，绝不上传云端，不记录任何聊天正文、提示词或敏感文件路径。</span>
      <span>命令行分析：<code>remodeck usage summary --days ${windowDays}</code></span>
    </footer>
  `;
}
