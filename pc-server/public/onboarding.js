import { apiPost, apiRequest } from "./api-client.js?v=20261203v";
import { CLAUDE_API_PRESETS } from "./instance-switcher.js?v=20261203u";
import { mountEmbeddedTerminal } from "./terminal-drawer.js";

function escapeHtml(text = "") {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeExternalHttpUrl(rawUrl = "") {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function isProfileReady(profile) {
  if (!profile || !profile.installed) return false;
  if (profile.needsLogin) return false;
  if (profile.provider === "qoder") return Boolean(profile.online);
  if (profile.autoDiscovered || profile.customConfigured) return Boolean(profile.online);
  return Boolean(profile.account?.signedIn || profile.authenticated);
}

export function isFirstRunNeedsOnboarding({ profiles = [], threads = [] } = {}) {
  if (Array.isArray(threads) && threads.length > 0) return false;
  const list = Array.isArray(profiles) ? profiles : [];
  return !list.some((p) => isProfileReady(p));
}

export function renderOnboardingWelcomeHtml({ profiles = [], threads = [] } = {}) {
  if (!isFirstRunNeedsOnboarding({ profiles, threads })) return "";
  return `
    <section class="onboarding-welcome-card" aria-label="新手连接 AI 引擎引导">
      <h3>欢迎使用 RemoDeck — 先连接一个 AI 引擎即可开始</h3>
      <p>无需手动配置终端或切换客户端。支持在应用内一键安装、登录或填写 API Key：<strong>Codex</strong>、<strong>Claude Code（支持 API）</strong>、<strong>Antigravity (agy)</strong>、Grok、Qoder 与 ZCode，所有凭据仍保存在官方原生目录中。</p>
      <div class="engine-card-actions">
        <button type="button" class="btn-primary btn-sm" data-open-engine-connect>立即安装并登录 AI 引擎</button>
      </div>
    </section>
  `;
}

const PRIMARY_ENGINES = [
  {
    id: "codex",
    name: "Codex",
    desc: "OpenAI 官方 CLI：支持浏览器 OAuth、设备码或 API Key 登录，自动同步多账号额度。",
    autoInstallable: true,
  },
  {
    id: "claude",
    name: "Claude Code（支持 API）",
    desc: "Anthropic 官方 CLI：支持 Claude.ai 订阅、官方 API Key，以及 DeepSeek / Kimi / 智谱 GLM / MiniMax / 阿里百炼 / 火山方舟等 Anthropic 兼容接口。",
    autoInstallable: true,
  },
  {
    id: "antigravity",
    name: "Antigravity (agy)",
    desc: "Google Antigravity CLI：一键运行官方安装脚本并在内置终端中完成登录。",
    autoInstallable: true,
  },
];

const EXTRA_ENGINES = [
  {
    id: "grok",
    name: "Grok CLI",
    desc: "xAI Grok Build CLI（需已在本机安装 grok 命令，或配置 XAI_API_KEY）。",
    autoInstallable: false,
    installHint: "请先按官方文档安装 grok CLI",
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    desc: "Qoder ACP 编程助手，支持应用内执行 qoder login 登录。",
    autoInstallable: false,
    installHint: "npm install -g @qoder-ai/qodercli",
  },
  {
    id: "zcode",
    name: "ZCode (Z.AI)",
    desc: "Z.AI / 智谱 ZCode 编程智能体，支持应用内执行 zcode login 完成 Z.AI OAuth 登录，或自动复用本机 ZCode 桌面端与历史会话。",
    autoInstallable: false,
    installHint: "安装 ZCode 桌面端或 zcode CLI 后点击登录（zcode login）",
  },
];

export function createEngineConnectController({
  modalEl,
  getSnapshot = () => ({ profiles: [], cliStatus: {} }),
  onRefreshAll = async () => {},
  onStartChat = () => {},
  onToast = () => {},
} = {}) {
  let busyProvider = "";
  let busyLabel = "";
  let activeSessionId = "";
  let activeProvider = "";
  let activeProfileId = "default";
  let mountedTerminal = null;
  let oauthBanner = null;
  let codexApiKeyOpen = false;
  let claudeApiOpen = false;
  let claudeApiPreset = CLAUDE_API_PRESETS[0]?.id || "deepseek";
  let claudeApiBaseUrl = CLAUDE_API_PRESETS[0]?.baseUrl || "";
  let claudeApiModel = CLAUDE_API_PRESETS[0]?.defaultModel || "";
  let claudeApiIsolate = false;
  let claudeApiName = CLAUDE_API_PRESETS[0]?.shortName ? `${CLAUDE_API_PRESETS[0].shortName} API` : "Claude API";

  const els = {
    primaryGrid: modalEl?.querySelector?.("#engineConnectPrimaryGrid"),
    extraGrid: modalEl?.querySelector?.("#engineConnectExtraGrid"),
    statusBar: modalEl?.querySelector?.("#engineConnectStatus"),
    loginStage: modalEl?.querySelector?.("#engineLoginStage"),
    loginTitle: modalEl?.querySelector?.("#engineLoginStageTitle"),
    loginAuthBar: modalEl?.querySelector?.("#engineLoginAuthBar"),
    loginTermHost: modalEl?.querySelector?.("#engineLoginTerminal"),
    probeBtn: modalEl?.querySelector?.("#engineLoginProbeBtn"),
    closeStageBtn: modalEl?.querySelector?.("#engineLoginCloseBtn"),
  };

  const setStatus = (msg = "", isError = false) => {
    if (!els.statusBar) return;
    if (!msg) {
      els.statusBar.hidden = true;
      els.statusBar.textContent = "";
      els.statusBar.classList.remove("is-error");
      return;
    }
    els.statusBar.hidden = false;
    els.statusBar.textContent = msg;
    els.statusBar.classList.toggle("is-error", Boolean(isError));
  };

  const cleanupTerminalStage = async ({ deleteServerSession = false } = {}) => {
    mountedTerminal?.dispose?.();
    mountedTerminal = null;
    oauthBanner = null;
    if (deleteServerSession && activeSessionId) {
      const killId = activeSessionId;
      activeSessionId = "";
      await apiRequest(`api/terminals/${encodeURIComponent(killId)}`, { method: "DELETE" }).catch(() => {});
    } else {
      activeSessionId = "";
    }
    if (els.loginStage) els.loginStage.hidden = true;
    if (els.loginAuthBar) {
      els.loginAuthBar.hidden = true;
      els.loginAuthBar.innerHTML = "";
    }
  };

  const renderAuthBar = () => {
    if (!els.loginAuthBar) return;
    if (!oauthBanner?.url) {
      els.loginAuthBar.hidden = true;
      els.loginAuthBar.innerHTML = "";
      return;
    }
    const url = String(oauthBanner.url || "").trim();
    const safeHref = safeExternalHttpUrl(url);
    els.loginAuthBar.hidden = false;
    els.loginAuthBar.innerHTML = `
      <span>${escapeHtml(oauthBanner.title || "检测到登录授权链接：")}</span>
      ${safeHref ? `<a class="btn-primary btn-xs" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">打开浏览器授权</a>` : ""}
      ${safeHref ? `<button type="button" class="btn-secondary btn-xs" data-engine-copy="${escapeHtml(safeHref)}">复制链接</button>` : ""}
    `;
  };

  const probeAndRefresh = async (provider = activeProvider, profileId = activeProfileId) => {
    setStatus("正在检测登录状态…");
    try {
      if (provider) {
        await apiPost("api/profile/probe", { provider, profileId: profileId || "default" }).catch(() => {});
      }
      await onRefreshAll();
      render();
      const { profiles = [] } = getSnapshot();
      const ready = profiles.some((p) => p.provider === provider && isProfileReady(p));
      if (ready) {
        setStatus(`${provider} 已连接就绪！可以直接开始对话。`);
        onToast(`${provider} 已连接就绪`);
        await cleanupTerminalStage({ deleteServerSession: true });
      } else {
        setStatus("尚未检测到有效登录态，请先在浏览器或下方终端完成授权后重试。", true);
      }
    } catch (err) {
      setStatus(err?.message || "检测失败", true);
    }
  };

  const openEmbeddedLogin = (provider, profileId, sessionId, title) => {
    mountedTerminal?.dispose?.();
    mountedTerminal = null;
    activeSessionId = sessionId;
    activeProvider = provider;
    activeProfileId = profileId || "default";
    oauthBanner = null;
    renderAuthBar();
    if (els.loginStage) els.loginStage.hidden = false;
    if (els.loginTitle) els.loginTitle.textContent = title || `应用内登录 · ${provider}`;
    if (els.loginTermHost) {
      mountedTerminal = mountEmbeddedTerminal(els.loginTermHost, sessionId, {
        onAuthUrl: (url) => {
          oauthBanner = { url, title: "已捕获授权链接：" };
          renderAuthBar();
        },
        onExit: (payload) => {
          if (Number(payload?.code) === 0) {
            void probeAndRefresh(provider, profileId);
          }
        },
      });
      requestAnimationFrame(() => {
        mountedTerminal?.fit?.();
        mountedTerminal?.focus?.();
      });
    }
  };

  const renderCardHtml = (spec) => {
    const { profiles = [], cliStatus = {} } = getSnapshot();
    const scopedProfiles = profiles.filter((p) => p.provider === spec.id);
    const defaultProfile = scopedProfiles.find((p) => isProfileReady(p))
      || scopedProfiles.find((p) => p.id === "default" || p.id === "desktop")
      || scopedProfiles[0]
      || null;
    const cliInfo = cliStatus?.[spec.id] || null;
    const installed = Boolean(cliInfo?.cliInstalled || scopedProfiles.some((p) => p.installed));
    const readyProfile = scopedProfiles.find((p) => isProfileReady(p)) || null;
    const isBusy = busyProvider === spec.id;

    let pillCls = "";
    let pillText = "未安装";
    if (readyProfile) {
      pillCls = "is-ready";
      pillText = readyProfile.account?.email
        || (readyProfile.apiConfig?.configured
          ? `API · ${readyProfile.apiConfig.endpointLabel || "已配置"}`
          : (spec.autoDiscovered ? "已自动接入" : (readyProfile.account?.label || "已就绪")));
    } else if (installed) {
      pillCls = "is-warn";
      pillText = "待登录";
    }

    const pid = defaultProfile?.id || (spec.id === "antigravity" ? "desktop" : "default");
    let actionsHtml = "";

    if (isBusy) {
      actionsHtml = `<button type="button" class="btn-secondary btn-xs" disabled>${escapeHtml(busyLabel || "处理中…")}</button>`;
    } else if (readyProfile) {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-chat="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(readyProfile.id)}">立即对话</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(readyProfile.id)}" data-engine-mode="${spec.id === "codex" ? "oauth" : "embedded"}">重新登录</button>
        ${spec.id === "claude" ? `<button type="button" class="btn-secondary btn-xs" data-engine-toggle-claude-api="${escapeHtml(readyProfile.id)}">配置 API / 国产模型</button>` : ""}
      `;
    } else if (!installed) {
      if (spec.autoInstallable) {
        actionsHtml = `
          <button type="button" class="btn-primary btn-xs" data-engine-install-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}">一键安装并登录</button>
          ${spec.id === "claude" ? `<button type="button" class="btn-secondary btn-xs" data-engine-toggle-claude-api="${escapeHtml(pid)}">API Key / 国产模型</button>` : ""}
        `;
      } else {
        actionsHtml = `
          ${spec.installHint ? `<button type="button" class="btn-secondary btn-xs" data-engine-copy="${escapeHtml(spec.installHint)}">复制安装命令</button>` : ""}
          <button type="button" class="btn-secondary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded">尝试登录</button>
        `;
      }
    } else if (spec.id === "codex") {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-login="codex" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="oauth">浏览器 OAuth 登录</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-login="codex" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="device">设备码登录</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-toggle-apikey>API Key</button>
      `;
    } else if (spec.id === "claude") {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-login="claude" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded" data-engine-submode="claudeai">订阅登录</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-login="claude" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded" data-engine-submode="console">API Console</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-toggle-claude-api="${escapeHtml(pid)}">API Key / 国产模型</button>
      `;
    } else {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded">应用内登录</button>
      `;
    }

    const apiKeyBoxHtml = spec.id === "codex" && !isBusy && installed ? `
      <form class="engine-apikey-box" id="engineCodexApiKeyForm" ${codexApiKeyOpen ? "" : "hidden"}>
        <input id="engineCodexApiKeyInput" class="engine-apikey-input" type="password" autocomplete="off" placeholder="输入 OpenAI API Key (sk-...)" />
        <button type="submit" class="btn-primary btn-xs">提交</button>
      </form>
    ` : "";

    const activePresetMeta = CLAUDE_API_PRESETS.find((item) => item.id === claudeApiPreset) || CLAUDE_API_PRESETS[0];
    const targetClaudeProfile = scopedProfiles.find((p) => p.id === pid) || defaultProfile;
    const keepSavedKeyAllowed = Boolean(!claudeApiIsolate && targetClaudeProfile?.apiConfig?.hasApiKey);
    const claudeApiBoxHtml = spec.id === "claude" && !isBusy && claudeApiOpen ? `
      <form class="engine-claude-api-form" id="engineClaudeApiForm" data-target-profile="${escapeHtml(pid)}">
        <div class="engine-claude-api-grid">
          <label class="engine-api-field">
            <span>接口预设（支持国产兼容 / 官方 / 中转）</span>
            <select id="engineClaudeApiPreset" class="engine-apikey-input">
              ${CLAUDE_API_PRESETS.map((item) => `<option value="${escapeHtml(item.id)}"${item.id === claudeApiPreset ? " selected" : ""}>${escapeHtml(item.label)}</option>`).join("")}
            </select>
          </label>
          <label class="engine-api-field">
            <span>Base URL（Anthropic 官方留空即可）</span>
            <input id="engineClaudeApiBaseUrl" class="engine-apikey-input" type="url" autocomplete="off" spellcheck="false" value="${escapeHtml(claudeApiBaseUrl)}" placeholder="例如 https://api.deepseek.com/anthropic" />
          </label>
          <label class="engine-api-field">
            <span>API Key（仅写入本机原生 settings.json）</span>
            <input id="engineClaudeApiKey" class="engine-apikey-input" type="password" autocomplete="off" placeholder="${keepSavedKeyAllowed ? "已配置 Key（留空保持不变）" : "输入 API Key (sk-...)"}" />
          </label>
          <label class="engine-api-field">
            <span>默认模型 ID（可选，留空沿用端点默认）</span>
            <input id="engineClaudeApiModel" class="engine-apikey-input" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(claudeApiModel)}" placeholder="例如 deepseek-chat / glm-4.7 / kimi-k2.5" />
          </label>
        </div>
        <div class="engine-claude-api-isolate">
          <label class="engine-claude-api-check">
            <input id="engineClaudeApiIsolate" type="checkbox"${claudeApiIsolate ? " checked" : ""} />
            <span>新建独立隔离实例（保留现有 Claude 订阅登录不被覆盖）</span>
          </label>
          <input id="engineClaudeApiName" class="engine-apikey-input" type="text" maxlength="40" value="${escapeHtml(claudeApiName)}" placeholder="新实例名称，例如 DeepSeek API"${claudeApiIsolate ? "" : " hidden"} />
        </div>
        <p class="engine-claude-api-hint" id="engineClaudeApiHint">${escapeHtml(activePresetMeta?.hint || "")}</p>
        <div class="engine-card-actions">
          <button type="submit" class="btn-primary btn-xs">保存并测通</button>
          <button type="button" class="btn-secondary btn-xs" data-engine-cancel-claude-api>取消</button>
        </div>
      </form>
    ` : "";

    const expandedCls = spec.id === "claude" && claudeApiOpen ? " is-expanded" : "";

    return `
      <article class="engine-card ${readyProfile ? "is-ready" : ""}${expandedCls}">
        <div>
          <div class="engine-card-head">
            <span class="engine-card-title">${escapeHtml(spec.name)}</span>
            <span class="engine-status-pill ${pillCls}" title="${escapeHtml(pillText)}">${escapeHtml(pillText)}</span>
          </div>
          <p class="engine-card-desc">${escapeHtml(spec.desc)}</p>
        </div>
        <div>
          <div class="engine-card-actions">${actionsHtml}</div>
          ${apiKeyBoxHtml}
          ${claudeApiBoxHtml}
        </div>
      </article>
    `;
  };

  const buildExtraSpecs = () => {
    const baseIds = new Set([...PRIMARY_ENGINES.map((e) => e.id), ...EXTRA_ENGINES.map((e) => e.id)]);
    const { providers = [] } = getSnapshot();
    const dynamicSpecs = [];
    for (const p of Array.isArray(providers) ? providers : []) {
      const id = String(p?.id || "").trim();
      if (!id || baseIds.has(id)) continue;
      baseIds.add(id);
      dynamicSpecs.push({
        id,
        name: p.label || id,
        desc: p.customConfigured && !p.autoDiscovered
          ? `来自 custom-clis.json 的自定义 ${p.protocol === "acp" ? "ACP" : ""} 引擎。`.replace("  ", " ")
          : `本机已安装并自动接入的 ACP 引擎（${p.label || id}）。`,
        autoDiscovered: Boolean(p.autoDiscovered),
        autoInstallable: false,
        installHint: p.manualHint || "",
      });
    }
    return [...EXTRA_ENGINES, ...dynamicSpecs];
  };

  const render = () => {
    if (!modalEl?.open) return;
    if (els.primaryGrid) {
      els.primaryGrid.innerHTML = PRIMARY_ENGINES.map(renderCardHtml).join("");
    }
    if (els.extraGrid) {
      els.extraGrid.innerHTML = buildExtraSpecs().map(renderCardHtml).join("");
    }
  };

  const runLogin = async ({ provider, profileId = "default", mode = "", subMode = "", apiKey = "" }) => {
    busyProvider = provider;
    busyLabel = "启动登录中…";
    render();
    setStatus(`正在为 ${provider} 发起登录…`);
    try {
      const res = await apiPost("api/profile/login", {
        provider,
        profileId,
        mode,
        subMode,
        ...(apiKey ? { apiKey } : {}),
        openOnHost: true,
      });
      busyProvider = "";
      busyLabel = "";
      render();

      if (res?.mode === "embedded" && res?.terminalSessionId) {
        setStatus("请在下方内置终端中按提示完成授权；若出现授权链接，顶部会自动出现直达按钮。");
        openEmbeddedLogin(provider, profileId, res.terminalSessionId, `应用内登录 · ${provider}`);
      } else if (res?.mode === "oauth" && res?.authUrl) {
        activeProvider = provider;
        activeProfileId = profileId;
        oauthBanner = { url: res.authUrl, title: "已在浏览器打开 OAuth 登录页：" };
        if (els.loginStage) els.loginStage.hidden = false;
        if (els.loginTitle) els.loginTitle.textContent = `${provider} OAuth 登录`;
        if (els.loginTermHost) els.loginTermHost.innerHTML = "";
        renderAuthBar();
        setStatus("请在浏览器完成授权，完成后点击「我已登录，立即测通」。");
      } else if (res?.mode === "apikey" && res?.signedIn) {
        await onRefreshAll();
        render();
        setStatus("Codex API Key 登录成功！");
        onToast("Codex API Key 登录成功");
      } else {
        setStatus(res?.message || "已准备好登录引导");
      }
    } catch (err) {
      busyProvider = "";
      busyLabel = "";
      render();
      const msg = err?.message || "发起登录失败";
      setStatus(msg, true);
      onToast(msg, { error: true });
    }
  };

  const runInstallAndLogin = async (provider, profileId) => {
    busyProvider = provider;
    busyLabel = "正在安装 CLI…";
    render();
    setStatus(`正在自动安装 ${provider} 官方 CLI（可能需要 10~60 秒）…`);
    try {
      const res = await apiPost("api/cli/install", { provider, force: true });
      await onRefreshAll();
      if (!res?.ok) {
        busyProvider = "";
        busyLabel = "";
        render();
        setStatus(res?.message || `安装 ${provider} CLI 失败`, true);
        return;
      }
      await runLogin({
        provider,
        profileId,
        mode: provider === "codex" ? "oauth" : "embedded",
      });
    } catch (err) {
      busyProvider = "";
      busyLabel = "";
      render();
      setStatus(err?.message || "安装失败", true);
    }
  };

  const saveClaudeApiAndProbe = async ({ profileId, apiKey, baseUrl, model, isolate, instanceName }) => {
    busyProvider = "claude";
    busyLabel = "保存并测通 API 中…";
    render();
    setStatus("正在保存 Claude API 配置并通过真实 CLI 测通…");
    try {
      let targetProfileId = profileId || "default";
      if (isolate) {
        const cleanName = String(instanceName || "").trim() || "Claude API";
        const created = await apiPost("api/profile/create", {
          provider: "claude",
          name: cleanName,
        });
        if (!created?.created?.id) {
          throw new Error("创建独立 Claude 实例失败");
        }
        targetProfileId = created.created.id;
      }

      const saveRes = await apiPost("api/profile/login", {
        provider: "claude",
        profileId: targetProfileId,
        mode: "apikey",
        apiKey,
        baseUrl,
        model,
      });

      await onRefreshAll();
      let probeRes = null;
      let probeTransportErr = "";
      try {
        probeRes = await apiPost("api/profile/probe", {
          provider: "claude",
          profileId: targetProfileId,
        });
      } catch (err) {
        probeTransportErr = err?.message || "测通请求失败";
      }
      await onRefreshAll();

      const entry = Array.isArray(probeRes?.results)
        ? (probeRes.results.find((r) => r.profileId === targetProfileId) || probeRes.results[0])
        : null;
      busyProvider = "";
      busyLabel = "";

      if (entry?.ok) {
        claudeApiOpen = false;
        render();
        const endpointName = saveRes?.endpointLabel || "API";
        const latencyText = entry.latencyMs ? `（${Math.round(entry.latencyMs)}ms）` : "";
        setStatus(`Claude Code（${endpointName}）已配置并测通${latencyText}，可以直接开始对话！`);
        onToast(`Claude API 已就绪 · ${endpointName}`);
      } else {
        claudeApiOpen = true;
        render();
        const errText = entry?.error || probeTransportErr || "CLI 测通未通过";
        setStatus(`API 配置已保存到实例「${targetProfileId}」，但测通失败：${errText}（可检查 Key、Base URL 或模型 ID 后重试）`, true);
        onToast("API 配置已保存，测通未通过", { error: true });
      }
    } catch (err) {
      busyProvider = "";
      busyLabel = "";
      render();
      const msg = err?.message || "保存 API 配置失败";
      setStatus(msg, true);
      onToast(msg, { error: true });
    }
  };

  modalEl?.addEventListener("click", async (e) => {
    if (e.target === modalEl) {
      modalEl.close();
      return;
    }
    const copyBtn = e.target?.closest?.("[data-engine-copy]");
    if (copyBtn) {
      const txt = copyBtn.dataset.engineCopy || "";
      if (txt) {
        try {
          await navigator.clipboard?.writeText?.(txt);
          onToast("已复制到剪贴板");
        } catch {}
      }
      return;
    }
    if (e.target?.closest?.("[data-engine-toggle-apikey]")) {
      codexApiKeyOpen = !codexApiKeyOpen;
      render();
      modalEl.querySelector("#engineCodexApiKeyInput")?.focus();
      return;
    }
    if (e.target?.closest?.("[data-engine-toggle-claude-api]")) {
      claudeApiOpen = !claudeApiOpen;
      if (claudeApiOpen) {
        const { profiles = [] } = getSnapshot();
        const readyClaude = profiles.filter((p) => p.provider === "claude" && isProfileReady(p));
        const hasNonApiReady = readyClaude.some((p) => !p.apiConfig?.configured);
        claudeApiIsolate = hasNonApiReady;
        const presetMeta = CLAUDE_API_PRESETS.find((item) => item.id === claudeApiPreset) || CLAUDE_API_PRESETS[0];
        if (!claudeApiName && presetMeta) {
          claudeApiName = presetMeta.shortName.endsWith("API") ? presetMeta.shortName : `${presetMeta.shortName} API`;
        }
      }
      render();
      modalEl.querySelector("#engineClaudeApiKey")?.focus();
      return;
    }
    if (e.target?.closest?.("[data-engine-cancel-claude-api]")) {
      claudeApiOpen = false;
      render();
      return;
    }
    const installBtn = e.target?.closest?.("[data-engine-install-login]");
    if (installBtn) {
      void runInstallAndLogin(installBtn.dataset.engineInstallLogin, installBtn.dataset.engineProfile || "default");
      return;
    }
    const loginBtn = e.target?.closest?.("[data-engine-login]");
    if (loginBtn) {
      void runLogin({
        provider: loginBtn.dataset.engineLogin,
        profileId: loginBtn.dataset.engineProfile || "default",
        mode: loginBtn.dataset.engineMode || "",
        subMode: loginBtn.dataset.engineSubmode || "",
      });
      return;
    }
    const chatBtn = e.target?.closest?.("[data-engine-chat]");
    if (chatBtn) {
      const prov = chatBtn.dataset.engineChat;
      const prof = chatBtn.dataset.engineProfile || "default";
      modalEl.close();
      onStartChat(prov, prof);
    }
  });

  modalEl?.addEventListener("change", (e) => {
    const presetSel = e.target?.closest?.("#engineClaudeApiPreset");
    if (presetSel) {
      claudeApiPreset = presetSel.value || "deepseek";
      const preset = CLAUDE_API_PRESETS.find((item) => item.id === claudeApiPreset);
      if (preset) {
        claudeApiBaseUrl = preset.baseUrl || "";
        claudeApiModel = preset.defaultModel || "";
        claudeApiName = preset.shortName.endsWith("API") ? preset.shortName : `${preset.shortName} API`;
        const baseInput = modalEl.querySelector("#engineClaudeApiBaseUrl");
        const modelInput = modalEl.querySelector("#engineClaudeApiModel");
        const nameInput = modalEl.querySelector("#engineClaudeApiName");
        const hintEl = modalEl.querySelector("#engineClaudeApiHint");
        if (baseInput) baseInput.value = claudeApiBaseUrl;
        if (modelInput) modelInput.value = claudeApiModel;
        if (nameInput) nameInput.value = claudeApiName;
        if (hintEl) hintEl.textContent = preset.hint || "";
      }
      return;
    }
    const isoBox = e.target?.closest?.("#engineClaudeApiIsolate");
    if (isoBox) {
      claudeApiIsolate = Boolean(isoBox.checked);
      const nameInput = modalEl.querySelector("#engineClaudeApiName");
      if (nameInput) nameInput.hidden = !claudeApiIsolate;
      if (claudeApiIsolate && nameInput && !nameInput.value.trim()) {
        const preset = CLAUDE_API_PRESETS.find((item) => item.id === claudeApiPreset);
        if (preset) {
          claudeApiName = preset.shortName.endsWith("API") ? preset.shortName : `${preset.shortName} API`;
          nameInput.value = claudeApiName;
        }
      }
    }
  });

  modalEl?.addEventListener("submit", (e) => {
    const claudeForm = e.target?.closest?.("#engineClaudeApiForm");
    if (claudeForm) {
      e.preventDefault();
      const baseInput = claudeForm.querySelector("#engineClaudeApiBaseUrl");
      const keyInput = claudeForm.querySelector("#engineClaudeApiKey");
      const modelInput = claudeForm.querySelector("#engineClaudeApiModel");
      const isoInput = claudeForm.querySelector("#engineClaudeApiIsolate");
      const nameInput = claudeForm.querySelector("#engineClaudeApiName");
      const profileId = claudeForm.dataset.targetProfile || "default";
      const apiKey = String(keyInput?.value || "").trim();
      if (keyInput) keyInput.value = "";
      claudeApiBaseUrl = String(baseInput?.value || "").trim();
      claudeApiModel = String(modelInput?.value || "").trim();
      claudeApiIsolate = Boolean(isoInput?.checked);
      claudeApiName = String(nameInput?.value || "").trim();

      const { profiles = [] } = getSnapshot();
      const existingProfile = profiles.find((p) => p.provider === "claude" && p.id === profileId);
      const hasSavedKey = Boolean(!claudeApiIsolate && existingProfile?.apiConfig?.hasApiKey);
      if (!apiKey && !hasSavedKey) {
        setStatus("请输入有效的 API Key", true);
        keyInput?.focus();
        return;
      }
      void saveClaudeApiAndProbe({
        profileId,
        apiKey,
        baseUrl: claudeApiBaseUrl,
        model: claudeApiModel,
        isolate: claudeApiIsolate,
        instanceName: claudeApiName,
      });
      return;
    }

    const form = e.target?.closest?.("#engineCodexApiKeyForm");
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector("#engineCodexApiKeyInput");
    const apiKey = String(input?.value || "").trim();
    if (input) input.value = "";
    if (!apiKey) {
      setStatus("请输入有效的 OpenAI API Key", true);
      return;
    }
    codexApiKeyOpen = false;
    void runLogin({ provider: "codex", profileId: "default", mode: "apikey", apiKey });
  });

  els.probeBtn?.addEventListener("click", () => void probeAndRefresh());
  els.closeStageBtn?.addEventListener("click", () => void cleanupTerminalStage({ deleteServerSession: true }));
  modalEl?.addEventListener("close", () => {
    void cleanupTerminalStage({ deleteServerSession: true });
  });

  return {
    open() {
      setStatus("");
      if (modalEl && !modalEl.open) {
        modalEl.showModal();
      }
      render();
    },
    refresh() {
      render();
    },
  };
}
