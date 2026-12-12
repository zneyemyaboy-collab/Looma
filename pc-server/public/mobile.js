import { bindMobileRealtime, isWeChatCaptureNetworkError, recoverWeChatCaptureResult } from "./mobile-realtime.js";

const ALLOWED_PROVIDERS = new Set(["codex", "antigravity", "deepseek"]);

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|mov|mkv|avi)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|ogg|flac|aac|opus)$/i;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|mp4|m4v|webm|mov|mkv|avi|mp3|wav|m4a|ogg|flac|aac|opus)$/i;
const DELIVERABLE_BARE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|mp4|m4v|webm|mov|mkv|avi|mp3|wav|m4a|ogg|flac|aac|opus|pdf|pptx?|docx?|xlsx?|wps|et|dps|key|pages|numbers|odt|ods|odp|epub|csv|tsv|html?|zip|rar|7z|tar|gz|tgz|bz2|xz|apk|hap|ipa|exe|msi|dmg|deb|rpm|plecs|stl|step|stp|dxf|dwg|psd|ai|sketch|fig|kicad_pcb|kicad_sch|epro|slx)$/i;
const BLOCKED_LOCAL_FILE_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|auth\.json|dshgo-auth\.json|tunnel-auth\.json|relay-auth\.json|relay-app-shares\.json|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|.*\.(?:pem|key))$/i;
const UPLOAD_NOTE_LINE_RE = /^\[(?:附件(?:文件|视频|音频|图片)?|电脑微信采集(?:文件|截屏|图片|视频|音频)?)\]\s+(.+?)\s*\(([^)\n]+)\)\s*->\s*(.+)$/;

const PERMISSION_OPTIONS = [
  { id: "safe", short: "只读安全", label: "只读安全 (Safe)", desc: "只允许读取，修改文件或执行命令前会弹窗确认" },
  { id: "workspace", short: "工作区", label: "工作区读写 (Workspace)", desc: "可直接修改当前项目文件，高危命令需确认（推荐）" },
  { id: "plan", short: "规划", label: "规划模式 (Plan)", desc: "只做方案分析与规划，不修改代码也不执行命令" },
  { id: "full", short: "全自动", label: "全自动 (Full)", desc: "允许自动修改与执行命令，不再逐项弹窗打断" },
  { id: "turbo", short: "极速全自动", label: "极速全自动 (Turbo)", desc: "全自动执行，并立即放行当前所有待确认权限" },
];

const EFFORT_LABELS = {
  off: { short: "关闭", label: "关闭思考 (Off)", desc: "最快响应，适合简单直接的修改或问答" },
  low: { short: "低", label: "低思考 (Low)", desc: "轻量思考，低延迟高性价比" },
  medium: { short: "中", label: "中思考 (Medium)", desc: "速度与质量的日常默认平衡" },
  high: { short: "高", label: "高思考 (High)", desc: "深度分析，适合复杂代码与定位排错" },
  xhigh: { short: "超高", label: "超高思考 (XHigh)", desc: "更长推理链，适合疑难架构或跨模块重构" },
  max: { short: "极限", label: "极限思考 (Max)", desc: "最大推理深度，追求极限准确率" },
  ultra: { short: "终极", label: "终极思考 (Ultra)", desc: "最高档位深度推理" },
};

const SKIN_STORAGE_KEY = "ar-skin-v1";
const SKIN_ACCENT_PRESETS = [
  { id: "terracotta", label: "暖陶橙", light: "#D97757", dark: "#E08B6C", darkText: "#141413" },
  { id: "cobalt", label: "深海蓝", light: "#2563EB", dark: "#60A5FA", darkText: "#0B1220" },
  { id: "teal", label: "松石绿", light: "#0D9488", dark: "#2DD4BF", darkText: "#091A18" },
  { id: "violet", label: "星云紫", light: "#7C3AED", dark: "#A78BFA", darkText: "#130D24" },
  { id: "rose", label: "绯樱粉", light: "#DB2777", dark: "#F472B6", darkText: "#230B16" },
  { id: "mono", label: "极简墨", light: "#1F1E1C", dark: "#ECEAE4", darkText: "#141413" },
];

const SKIN_SURFACE_PRESETS = {
  warm: {
    label: "暖纸米炭",
    light: { bg: "#FAF9F5", surface: "#FFFFFF", subtle: "#F3F1EA", pill: "#EEEBE2", border: "#E7E3D8", bubble: "#EFEAE0", code: "#F3F1EA" },
    dark: { bg: "#141413", surface: "#1D1C1A", subtle: "#242320", pill: "#2A2825", border: "#2C2A27", bubble: "#272522", code: "#1C1B19" },
  },
  pure: {
    label: "纯净白黑",
    light: { bg: "#F7F7F8", surface: "#FFFFFF", subtle: "#F0F0F2", pill: "#E8E8EC", border: "#E3E3E8", bubble: "#EBEBEF", code: "#F2F2F5" },
    dark: { bg: "#0B0B0C", surface: "#151517", subtle: "#1D1D20", pill: "#252529", border: "#27272B", bubble: "#222226", code: "#141416" },
  },
  slate: {
    label: "冷灰极客",
    light: { bg: "#F4F6FA", surface: "#FFFFFF", subtle: "#EBF0F7", pill: "#E2E8F2", border: "#D9E2EF", bubble: "#E6ECF6", code: "#EEF2F8" },
    dark: { bg: "#0F131A", surface: "#171D27", subtle: "#1E2633", pill: "#252F3F", border: "#283244", bubble: "#202A3A", code: "#151B24" },
  },
  sage: {
    label: "护眼竹韵",
    light: { bg: "#F3F7F4", surface: "#FFFFFF", subtle: "#E8F0EA", pill: "#DFEAE2", border: "#D5E3D9", bubble: "#E2ECE5", code: "#EAF2EC" },
    dark: { bg: "#101613", surface: "#17201B", subtle: "#1E2923", pill: "#25332B", border: "#28372F", bubble: "#1F2D25", code: "#151E19" },
  },
};

const SKIN_HEADER_STYLES = [
  { id: "blend", label: "通透融合" },
  { id: "tinted", label: "主题轻染" },
  { id: "card", label: "微灰分层" },
];

const SKIN_BUBBLE_STYLES = [
  { id: "neutral", label: "柔和中性" },
  { id: "accent-soft", label: "主题轻色" },
  { id: "accent-solid", label: "主题实心" },
];

const SKIN_CHAT_BGS = [
  { id: "solid", label: "纯色极简" },
  { id: "dots", label: "细密点阵" },
  { id: "aurora", label: "柔和极光" },
  { id: "paper", label: "宣纸微纹" },
];

const DEFAULT_SKIN = {
  mode: "system",
  accent: "terracotta",
  customAccent: "#2563EB",
  surface: "warm",
  headerStyle: "blend",
  bubbleStyle: "neutral",
  chatBg: "solid",
  customBgDataUrl: "",
  bgMask: 72,
};

const NOTIFY_STORAGE_KEY = "ar-notify-v1";
const NOTIFY_RECENT_KEY = "ar-notify-recent-v1";
const DEFAULT_NOTIFY_PREFS = {
  enabled: false,
  onTaskCompleted: true,
  onApprovalRequired: true,
  onModelIssue: true,
  onlyWhenBackground: true,
  sound: true,
  vibrate: true,
  quotaLowThreshold: 10,
  webhook: {
    enabled: false,
    preset: "serverchan",
    url: "",
    secretConfigured: false,
  },
};

const WEBHOOK_PRESETS_UI = [
  {
    id: "serverchan",
    label: "Server酱",
    placeholder: "https://sctapi.ftqq.com/SCTxxxx.send",
    hint: "微信直接收推送（Server酱 Turbo / 3）：粘贴 SendKey 对应 URL 即可",
    secretHint: "Server酱无需填写密钥，留空即可",
  },
  {
    id: "pushplus",
    label: "PushPlus",
    placeholder: "https://www.pushplus.plus/send",
    hint: "微信公众号消息推送：URL 填发送地址，下方密钥填你的 Token（或把 token 拼进 URL）",
    secretHint: "填写 PushPlus Token（若已在 URL 中携带可留空）",
  },
  {
    id: "wecom",
    label: "企业微信",
    placeholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxx",
    hint: "企业微信群机器人（可同步到微信）：粘贴机器人 Webhook 地址",
    secretHint: "企业微信机器人无需填写密钥，留空即可",
  },
  {
    id: "feishu",
    label: "飞书",
    placeholder: "https://open.feishu.cn/open-apis/bot/v2/hook/xxxx",
    hint: "飞书群自定义机器人：粘贴 Webhook 地址，若开启签名校验请在下方填密钥",
    secretHint: "可选：飞书机器人签名密钥",
  },
  {
    id: "dingtalk",
    label: "钉钉",
    placeholder: "https://oapi.dingtalk.com/robot/send?access_token=xxxx",
    hint: "钉钉群自定义机器人：粘贴 Webhook 地址，若开启加签请在下方填 SEC 密钥",
    secretHint: "可选：钉钉机器人加签密钥（SEC...）",
  },
  {
    id: "bark",
    label: "Bark",
    placeholder: "https://api.day.app/你的Key/",
    hint: "Bark 推送：粘贴你的 Bark 推送地址（支持自建服务器）",
    secretHint: "可选：Bearer Token（一般留空）",
  },
  {
    id: "ntfy",
    label: "ntfy",
    placeholder: "https://ntfy.sh/你的私密主题名",
    hint: "ntfy 免费开源推送（手机装 ntfy App 订阅同一主题即可锁屏秒收）",
    secretHint: "可选：ntfy 访问令牌（Bearer Token）",
  },
  {
    id: "custom",
    label: "自定义",
    placeholder: "https://your-server.example.com/webhook",
    hint: "发送标准 JSON：{ event, kind, title, body, text, threadId, provider }",
    secretHint: "可选：放入 Authorization: Bearer 请求头",
  },
];

const state = {
  filter: "all",
  threads: [],
  profiles: [],
  quotas: [],
  quotasUpdatedAt: 0,
  modelsByProvider: new Map(),
  modelsFetchedAt: new Map(),
  workspacesInfo: null,
  selectedWsParent: "",
  pendingRequests: [],
  activeThreadId: "",
  loadingThreadId: "",
  activeThread: null,
  queuedTurns: [],
  livePhaseByThread: new Map(),
  liveStartedAtByThread: new Map(),
  liveFalseStreakByThread: new Map(),
  livePlanByThread: new Map(),
  sendingThreadId: "",
  planDockExpanded: null,
  planDockDismissedSig: "",
  streamingText: "",
  streamingThought: "",
  streamingTurnId: "",
  retiringLiveText: false,
  retiringLiveThought: false,
  activityCursor: "",
  pendingUserMessages: new Map(),
  threadCache: new Map(),
  prefetchInFlight: new Map(),
  lastRenderedStreamKey: "",
  lastRenderedStreamThreadId: "",
  lastLiveBodyHtml: "",
  lastLiveMdHtml: "",
  lastLiveMediaHtml: "",
  lastLiveThoughtMediaHtml: "",
  lastThreadReloadAt: 0,
  threadReloadInFlight: "",
  pendingReloadAfterFlight: false,
  lockConflict: null,
  sseConnected: false,
  newProvider: "codex",
  newModel: "",
  newEffort: "",
  newPermissionMode: "workspace",
  pickerMode: "",
  lightboxDownloadUrl: "",
  lightboxFileName: "",
  filePreview: null,
  fileProbeCache: new Map(),
  fileProbeInFlight: new Set(),
  skin: { ...DEFAULT_SKIN },
  notifyPrefs: {
    ...DEFAULT_NOTIFY_PREFS,
    webhook: { ...DEFAULT_NOTIFY_PREFS.webhook },
  },
  notifyServerSupported: true,
  notifyLastWebhookStatus: null,
  recentNotices: [],
  unreadNoticeCount: 0,
  seenNoticeKeys: new Map(),
  lastThreadIssueAt: new Map(),
  lastCompletedNoticeAtByThread: new Map(),
  runningThreadsSnapshot: new Map(),
  lastNoticePollMs: 0,
  quotaAlertSeeded: false,
  lastQuotaAlertAt: new Map(),
  activeBannerNotice: null,
  swReg: null,
  chatAttachments: [],
  newAttachments: [],
  wxAttachments: [],
  wxCapturedFiles: [],
  wxInboxItems: [],
  wxConfig: {
    captureScreenshots: true,
    unreadCount: 0,
  },
  wxTarget: "new",
  wxAutoFormat: true,
  sending: false,
  autoScroll: true,
};

let reloadActiveTimer = null;
let refreshListTimer = null;
let toastTimer = null;
let noticeBannerTimer = null;
let notifyAudioCtx = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatAttachBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function stripWinLongPrefix(rawPath) {
  return String(rawPath || "").replace(/^\\\\\?\\/, "").trim();
}

function normalizeLocalMediaPath(raw) {
  let clean = String(raw || "").trim();
  if (!clean) return "";
  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/+/i, "");
    try {
      clean = decodeURIComponent(clean);
    } catch {}
    if (!/^[A-Za-z]:[\\/]/.test(clean) && !clean.startsWith("/")) {
      clean = `/${clean}`;
    }
  }
  clean = stripWinLongPrefix(clean).replace(/#L\d+(?:-L?\d+)?$/i, "");
  return clean;
}

function shortDirName(cwd) {
  const clean = stripWinLongPrefix(cwd).replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function shortenLocalPathLabel(raw) {
  let clean = String(raw || "").trim();
  if (!clean) return "";
  clean = clean.replace(/^file:\/+/i, "").replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/[\\/]+$/, "");
  try {
    clean = decodeURIComponent(clean);
  } catch {}
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function providerName(provider) {
  if (provider === "antigravity") return "Antigravity";
  if (provider === "deepseek") return "DeepSeek";
  return "Codex";
}

function providerIconClass(provider) {
  if (provider === "antigravity") return "is-antigravity";
  if (provider === "deepseek") return "is-deepseek";
  return "is-codex";
}

function brandIconHtml(provider, sizeCls = "") {
  const cls = [providerIconClass(provider), sizeCls].filter(Boolean).join(" ");
  return `<span class="brand-icon ${cls}" aria-hidden="true"></span>`;
}

function permShortLabel(mode) {
  const hit = PERMISSION_OPTIONS.find((p) => p.id === mode);
  return hit ? hit.short : "工作区";
}

function effortShortLabel(effort) {
  const key = String(effort || "").trim().toLowerCase();
  if (!key) return "默认";
  return EFFORT_LABELS[key]?.short || key;
}

function formatRelativeTime(unixSec) {
  const sec = Number(unixSec || 0);
  if (!sec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  if (diff < 45) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  const days = Math.floor(diff / 86400);
  if (days === 1) return "昨天";
  if (days < 7) return `${days}天前`;
  const d = new Date(sec * 1000);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatResetCountdown(resetsAtSec) {
  const sec = Number(resetsAtSec || 0);
  if (!sec) return "";
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = sec - nowSec;
  const dt = new Date(sec * 1000);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const weekDays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const clockStr = diff > 64_800
    ? `${weekDays[dt.getDay()]} ${hh}:${mm}`
    : `${hh}:${mm}`;
  if (diff <= 0) return `即将重置 (${clockStr})`;
  if (diff < 3600) return `${Math.max(1, Math.ceil(diff / 60))} 分钟后重置 · ${clockStr}`;
  if (diff < 86400) {
    const h = Math.floor(diff / 3600);
    const m = Math.floor((diff % 3600) / 60);
    return m > 0 ? `${h} 小时 ${m} 分后重置 · ${clockStr}` : `${h} 小时后重置 · ${clockStr}`;
  }
  const d = Math.floor(diff / 86400);
  const h = Math.floor((diff % 86400) / 3600);
  return h > 0 ? `${d} 天 ${h} 小时后重置 · ${clockStr}` : `${d} 天后重置 · ${clockStr}`;
}

const THREADS_CACHE_KEY = "ar-threads-cache-v1";
const THREAD_CACHE_MAX = 24;
let pendingMsgSeq = 0;
let mobiusLoaderRaf = 0;
let liveTurnRenderTimer = 0;

const MORPH_TARGETS = (() => {
  const ga = Math.PI * (3 - Math.sqrt(5));
  const cube = [];
  for (let y = -1; y <= 1; y += 1) {
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        cube.push([x * 0.72, y * 0.72, z * 0.72]);
      }
    }
  }
  const sphere = [];
  for (let i = 0; i < 27; i += 1) {
    const yn = 1 - ((i + 0.5) / 27) * 2;
    const rr = Math.sqrt(Math.max(0, 1 - yn * yn));
    const th = ga * i;
    sphere.push([Math.cos(th) * rr * 1.12, yn * 1.12, Math.sin(th) * rr * 1.12]);
  }
  const torus = [];
  for (let i = 0; i < 9; i += 1) {
    const u = (i / 9) * Math.PI * 2;
    for (let j = 0; j < 3; j += 1) {
      const v = (j / 3 + i * 0.11) * Math.PI * 2;
      torus.push([
        (0.88 + 0.36 * Math.cos(v)) * Math.cos(u),
        0.36 * Math.sin(v) * 1.15,
        (0.88 + 0.36 * Math.cos(v)) * Math.sin(u),
      ]);
    }
  }
  const octa = sphere.map(([x, y, z]) => {
    const s = 1.32 / (Math.abs(x) + Math.abs(y) + Math.abs(z) + 1e-6);
    return [x * s, y * s, z * s];
  });
  return [cube, sphere, torus, octa];
})();

function drawMobiusDotFrame(canvas, nowMs) {
  const isMini = canvas.classList.contains("is-mini");
  const cssSize = isMini ? 24 : 96;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const px = Math.round(cssSize * dpr);
  if (canvas.width !== px || canvas.height !== px) {
    canvas.width = px;
    canvas.height = px;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, px, px);

  // 09 多面体粒子蜕变：点魔方 → 斐波那契球 → 环面 → 正八面体 丝滑磁吸循环
  const tau = Math.PI * 2;
  const phase = (nowMs % 6000) / 6000;
  const ang = phase * tau;
  const sf = phase * 4;
  const si = Math.floor(sf) % 4;
  const st = sf - Math.floor(sf);
  let mt = 0;
  if (st >= 0.30) {
    const u = Math.max(0, Math.min(1, (st - 0.30) / 0.70));
    mt = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
  }
  const src = MORPH_TARGETS[si];
  const dst = MORPH_TARGETS[(si + 1) % 4];
  const energy = Math.sin(mt * Math.PI);
  const cSw = Math.cos(energy * 0.48);
  const sSw = Math.sin(energy * 0.48);

  const ay = ang + 0.52;
  const ax = 0.46 + Math.sin(ang) * 0.20;
  const cay = Math.cos(ay), say = Math.sin(ay);
  const cax = Math.cos(ax), sax = Math.sin(ax);

  const cx = px * 0.5;
  const cy = px * 0.5;
  const sc = px * 0.295;
  const rScale = px / 180;
  const miniMul = isMini ? 1.55 : 1;

  const dots = [];
  for (let i = 0; i < 27; i += 1) {
    let x = src[i][0] * (1 - mt) + dst[i][0] * mt;
    let y = src[i][1] * (1 - mt) + dst[i][1] * mt;
    let z = src[i][2] * (1 - mt) + dst[i][2] * mt;
    const nx = x * cSw - z * sSw;
    z = x * sSw + z * cSw;
    x = nx;

    const x1 = x * cay + z * say;
    const z1 = -x * say + z * cay;
    const y2 = y * cax - z1 * sax;
    const z2 = y * sax + z1 * cax;

    const p = 4.6 / Math.max(1, 4.6 - z2);
    const sx = cx + x1 * sc * p;
    const sy = cy + y2 * sc * p;
    const dp = Math.max(0, Math.min(1, (z2 + 1.35) / 2.7));
    const rad = (4.0 + dp * 4.8 + energy * 0.9) * rScale * miniMul;
    const alpha = 0.24 + dp * 0.76;
    dots.push({ z: z2, sx, sy, rad, alpha, dp });
  }

  dots.sort((a, b) => a.z - b.z);
  const accentHex = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#D97757";
  const { r, g, b } = hexToRgb(accentHex);

  for (let i = 0; i < dots.length; i += 1) {
    const d = dots[i];
    ctx.beginPath();
    ctx.arc(d.sx, d.sy, Math.max(0.75, d.rad), 0, tau);
    if (!isMini && d.rad > 2.6) {
      const hiBoost = Math.round(energy * 26);
      const gr = ctx.createRadialGradient(
        d.sx - d.rad * 0.3,
        d.sy - d.rad * 0.32,
        d.rad * 0.08,
        d.sx,
        d.sy,
        d.rad
      );
      gr.addColorStop(0, `rgba(${Math.min(255, r + 32 + hiBoost)},${Math.min(255, g + 34 + hiBoost)},${Math.min(255, b + 24 + hiBoost)},${d.alpha.toFixed(3)})`);
      gr.addColorStop(0.75, `rgba(${r},${g},${b},${d.alpha.toFixed(3)})`);
      gr.addColorStop(1, `rgba(${Math.max(0, r - 18)},${Math.max(0, g - 16)},${Math.max(0, b - 12)},${d.alpha.toFixed(3)})`);
      ctx.fillStyle = gr;
    } else {
      ctx.fillStyle = `rgba(${r},${g},${b},${d.alpha.toFixed(3)})`;
    }
    ctx.fill();
  }
}

function getVisibleMobiusCanvases() {
  const list = document.querySelectorAll(".mobius-dot-canvas");
  if (!list.length) return [];
  const visible = [];
  for (const el of list) {
    if (el.isConnected && !el.closest("[hidden]")) visible.push(el);
  }
  return visible;
}

function stopMobiusLoaderLoop() {
  if (mobiusLoaderRaf) {
    cancelAnimationFrame(mobiusLoaderRaf);
    mobiusLoaderRaf = 0;
  }
}

function ensureMobiusLoaderLoop() {
  if (document.visibilityState === "hidden") return;
  const now0 = performance.now();
  const initial = getVisibleMobiusCanvases();
  if (!initial.length) {
    stopMobiusLoaderLoop();
    return;
  }
  for (const c of initial) drawMobiusDotFrame(c, now0);
  if (mobiusLoaderRaf) return;
  const tick = (now) => {
    if (document.visibilityState === "hidden") {
      mobiusLoaderRaf = 0;
      return;
    }
    const active = getVisibleMobiusCanvases();
    if (!active.length) {
      mobiusLoaderRaf = 0;
      return;
    }
    for (const c of active) drawMobiusDotFrame(c, now);
    mobiusLoaderRaf = requestAnimationFrame(tick);
  };
  mobiusLoaderRaf = requestAnimationFrame(tick);
}

function renderMobiusSvg({ mini = false } = {}) {
  return `<canvas class="mobius-dot-canvas ${mini ? "is-mini" : ""}" aria-hidden="true"></canvas>`;
}

function renderMobiusLoader(label = "正在加载会话…") {
  return `<div class="mobius-loader-wrap">${renderMobiusSvg({ mini: false })}<span class="mobius-loader-text">${escapeHtml(label)}</span></div>`;
}

const AGENT_CUBE_DOTS = (() => {
  const pts = [];
  for (let x = -1; x <= 1; x += 1) {
    for (let y = -1; y <= 1; y += 1) {
      for (let z = -1; z <= 1; z += 1) {
        pts.push([x, y, z]);
      }
    }
  }
  return pts;
})();

const AGENT_CUBE_MOVES = [
  { axis: 1, layer: 1, dir: 1 },
  { axis: 0, layer: 1, dir: -1 },
  { axis: 2, layer: 1, dir: 1 },
  { axis: 1, layer: -1, dir: -1 },
  { axis: 0, layer: -1, dir: 1 },
  { axis: 2, layer: -1, dir: -1 },
];

let agentCubeRaf = 0;

function drawAgentCubeFrame(canvas, nowMs) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const cssSize = 22;
  const pxSize = Math.round(cssSize * dpr);
  if (canvas.width !== pxSize || canvas.height !== pxSize) {
    canvas.width = pxSize;
    canvas.height = pxSize;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.clearRect(0, 0, pxSize, pxSize);

  const tSec = nowMs * 0.001;
  const cycleMs = 1050;
  const moveIdx = Math.floor(nowMs / cycleMs) % AGENT_CUBE_MOVES.length;
  const localT = (nowMs % cycleMs) / cycleMs;
  const move = AGENT_CUBE_MOVES[moveIdx];
  const twistFrac = localT < 0.72 ? (localT / 0.72) : 1;
  const eased = twistFrac < 0.5
    ? 4 * twistFrac * twistFrac * twistFrac
    : 1 - Math.pow(-2 * twistFrac + 2, 3) / 2;
  const sliceAngle = eased * (Math.PI * 0.5) * move.dir;
  const cs = Math.cos(sliceAngle);
  const sn = Math.sin(sliceAngle);

  // Smooth continuous 3D tumble
  const gY = tSec * 0.72;
  const gX = 0.54 + Math.sin(tSec * 0.48) * 0.24;
  const gZ = Math.cos(tSec * 0.36) * 0.14;
  const cy = Math.cos(gY), sy = Math.sin(gY);
  const cx = Math.cos(gX), sx = Math.sin(gX);
  const cz = Math.cos(gZ), sz = Math.sin(gZ);

  const projected = [];
  for (let i = 0; i < AGENT_CUBE_DOTS.length; i += 1) {
    let x = AGENT_CUBE_DOTS[i][0];
    let y = AGENT_CUBE_DOTS[i][1];
    let z = AGENT_CUBE_DOTS[i][2];

    // Apply Rubik's 90-degree slice twist to the active 9-dot face
    if (move.axis === 0 && x === move.layer) {
      const ny = y * cs - z * sn;
      const nz = y * sn + z * cs;
      y = ny; z = nz;
    } else if (move.axis === 1 && y === move.layer) {
      const nx = x * cs + z * sn;
      const nz = -x * sn + z * cs;
      x = nx; z = nz;
    } else if (move.axis === 2 && z === move.layer) {
      const nx = x * cs - y * sn;
      const ny = x * sn + y * cs;
      x = nx; y = ny;
    }

    // Global 3D orientation (Y -> X -> Z)
    const x1 = x * cy + z * sy;
    const z1 = -x * sy + z * cy;
    const y2 = y * cx - z1 * sx;
    const z2 = y * sx + z1 * cx;
    const x3 = x1 * cz - y2 * sz;
    const y3 = x1 * sz + y2 * cz;

    const persp = 4.2 / (4.2 - z2);
    const screenX = pxSize * 0.5 + x3 * pxSize * 0.215 * persp;
    const screenY = pxSize * 0.5 + y3 * pxSize * 0.215 * persp;
    projected.push({ x: screenX, y: screenY, z: z2 });
  }

  projected.sort((a, b) => a.z - b.z);

  const accentHex = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#D97757";
  const rgb = hexToRgb(accentHex);

  for (let i = 0; i < projected.length; i += 1) {
    const p = projected[i];
    const depth = Math.max(0, Math.min(1, (p.z + 1.85) / 3.7));
    const radius = dpr * (0.78 + depth * 0.88);
    const alpha = 0.22 + depth * 0.78;
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha.toFixed(3)})`;
    ctx.fill();
  }
}

function stopAgentCubeLoop() {
  if (agentCubeRaf) {
    cancelAnimationFrame(agentCubeRaf);
    agentCubeRaf = 0;
  }
}

function ensureAgentCubeLoop() {
  if (agentCubeRaf) return;
  const tick = (now) => {
    const box = $("liveTurnBox");
    const canvas = box && !box.hidden ? box.querySelector(".agent-cube-canvas") : null;
    if (!canvas || document.visibilityState === "hidden") {
      agentCubeRaf = 0;
      return;
    }
    drawAgentCubeFrame(canvas, now);
    agentCubeRaf = requestAnimationFrame(tick);
  };
  agentCubeRaf = requestAnimationFrame(tick);
}

function formatElapsedCompact(ms) {
  const sec = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  if (sec < 3) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function ensureLiveStartedAt(threadId, fallbackSec = 0) {
  if (!threadId) return Date.now();
  const existing = state.liveStartedAtByThread.get(threadId);
  const fromSec = Number(fallbackSec) > 0 ? Number(fallbackSec) * 1000 : 0;
  const now = Date.now();
  const validFallback = (fromSec > 0 && fromSec <= now + 5_000 && (now - fromSec) < 6 * 3_600_000)
    ? Math.min(fromSec, now)
    : 0;
  if (existing && existing > 0) {
    if (validFallback && validFallback > existing + 10_000) {
      state.liveStartedAtByThread.set(threadId, validFallback);
      return validFallback;
    }
    return existing;
  }
  const initial = validFallback || now;
  state.liveStartedAtByThread.set(threadId, initial);
  return initial;
}

function clearLiveTrackingForThread(threadId) {
  if (!threadId) return;
  state.livePhaseByThread.delete(threadId);
  state.liveStartedAtByThread.delete(threadId);
  state.liveFalseStreakByThread.delete(threadId);
}

function isThreadSendProtected(threadId, { windowMs = 45_000 } = {}) {
  if (!threadId) return false;
  if (state.sending && state.sendingThreadId === threadId) return true;
  const list = state.pendingUserMessages.get(threadId) || [];
  if (!list.length) return false;
  const lastPending = list[list.length - 1];
  return Boolean(lastPending && (Date.now() - lastPending.sentAt) < windowMs);
}

function updateWorkingElapsedDom() {
  const t = state.activeThread;
  const box = $("liveTurnBox");
  if (!t || !box || box.hidden || !isThreadRunning(t)) return;
  const workEl = box.querySelector(":scope > .live-working-slot");
  if (!workEl) return;
  const elapsedEl = workEl.querySelector(".agent-working-elapsed");
  if (!elapsedEl) return;
  const startedAtMs = ensureLiveStartedAt(t.id);
  const elapsedMs = Math.max(0, Date.now() - startedAtMs);
  const elapsedLabel = formatElapsedCompact(elapsedMs);
  if (elapsedEl.textContent !== elapsedLabel) elapsedEl.textContent = elapsedLabel;
  elapsedEl.hidden = !elapsedLabel;
}

function renderAgentWorkingIndicator(phaseText, elapsedLabel = "") {
  const clean = formatLivePhaseLabel(phaseText, state.activeThread?.provider);
  const elapsed = String(elapsedLabel || "").trim();
  return `
    <div class="live-phase-row">
      <canvas class="agent-cube-canvas" width="44" height="44" aria-hidden="true"></canvas>
      <span class="live-phase-text agent-working-text">${escapeHtml(clean)}</span>
      <span class="live-phase-elapsed agent-working-elapsed"${elapsed ? "" : " hidden"}>${escapeHtml(elapsed)}</span>
    </div>
  `;
}

function showToast(message, durationMs = 2400) {
  const el = $("toast");
  if (!el) return;
  el.textContent = String(message || "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, durationMs);
}

function syncNativeTheme(isDark) {
  try {
    if (window.HarmonyBridge && typeof window.HarmonyBridge.syncTheme === "function") {
      window.HarmonyBridge.syncTheme(Boolean(isDark));
    }
  } catch {}
}

function hexToRgb(hex) {
  const clean = String(hex || "").replace(/^#/, "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return { r: 217, g: 119, b: 87 };
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

function rgbaStr(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function contrastTextForHex(hex) {
  const { r, g, b } = hexToRgb(hex);
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma > 162 ? "#141413" : "#FFFFFF";
}

function loadSavedSkin() {
  try {
    const raw = localStorage.getItem(SKIN_STORAGE_KEY);
    if (raw) {
      return { ...DEFAULT_SKIN, ...JSON.parse(raw) };
    }
    const legacy = localStorage.getItem("ar-theme");
    if (legacy === "light" || legacy === "dark") {
      return { ...DEFAULT_SKIN, mode: legacy };
    }
  } catch {}
  return { ...DEFAULT_SKIN };
}

function saveSkin() {
  try {
    localStorage.setItem(SKIN_STORAGE_KEY, JSON.stringify(state.skin));
    localStorage.setItem("ar-theme", state.skin.mode || "system");
  } catch {
    showToast("本地存储空间不足，背景图过大未能保存");
  }
}

function applySkin() {
  const sk = state.skin || DEFAULT_SKIN;
  const pref = sk.mode === "light" || sk.mode === "dark" ? sk.mode : "system";
  const prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
  const resolved = pref === "system" ? (prefersLight ? "light" : "dark") : pref;
  const isDark = resolved === "dark";
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;

  // 1. 界面画布色
  const surfSpec = SKIN_SURFACE_PRESETS[sk.surface] || SKIN_SURFACE_PRESETS.warm;
  const pal = isDark ? surfSpec.dark : surfSpec.light;
  root.style.setProperty("--bg", pal.bg);
  root.style.setProperty("--surface", pal.surface);
  root.style.setProperty("--surface-subtle", pal.subtle);
  root.style.setProperty("--surface-pill", pal.pill);
  root.style.setProperty("--border", pal.border);
  root.style.setProperty("--code-bg", pal.code);

  // 2. 强调色
  let accentHex = "#D97757";
  let accentText = "#FFFFFF";
  if (sk.accent === "custom" && /^#[0-9a-f]{6}$/i.test(sk.customAccent || "")) {
    accentHex = sk.customAccent;
    accentText = contrastTextForHex(accentHex);
  } else {
    const preset = SKIN_ACCENT_PRESETS.find((p) => p.id === sk.accent) || SKIN_ACCENT_PRESETS[0];
    accentHex = isDark ? preset.dark : preset.light;
    accentText = isDark ? preset.darkText : "#FFFFFF";
  }
  root.style.setProperty("--accent", accentHex);
  root.style.setProperty("--accent-soft", rgbaStr(accentHex, isDark ? 0.17 : 0.13));
  root.style.setProperty("--accent-text", accentText);

  // 3. 顶栏与筛选区色调
  if (sk.headerStyle === "tinted") {
    root.style.setProperty("--header-bg", `color-mix(in srgb, ${pal.bg} 90%, ${accentHex} 10%)`);
  } else if (sk.headerStyle === "card") {
    root.style.setProperty("--header-bg", pal.surface);
  } else {
    root.style.setProperty("--header-bg", pal.bg);
  }

  // 4. 用户消息气泡色
  if (sk.bubbleStyle === "accent-soft") {
    root.style.setProperty("--user-bubble", rgbaStr(accentHex, isDark ? 0.22 : 0.14));
    root.style.setProperty("--user-bubble-text", isDark ? "#ECEAE4" : "#1F1E1C");
  } else if (sk.bubbleStyle === "accent-solid") {
    root.style.setProperty("--user-bubble", accentHex);
    root.style.setProperty("--user-bubble-text", accentText);
  } else {
    root.style.setProperty("--user-bubble", pal.bubble);
    root.style.setProperty("--user-bubble-text", isDark ? "#ECEAE4" : "#1F1E1C");
  }

  // 5. 会话背景（预设纹理或自定义图片）
  const scroller = $("chatScroll");
  root.style.setProperty("--chat-bg", pal.bg);
  if (scroller) scroller.classList.remove("is-photo-bg");
  if (sk.chatBg === "custom" && sk.customBgDataUrl) {
    const maskAlpha = Math.max(0.35, Math.min(0.92, Number(sk.bgMask || 72) / 100));
    const mask = rgbaStr(pal.bg, maskAlpha);
    root.style.setProperty("--chat-bg-image", `linear-gradient(${mask}, ${mask}), url("${sk.customBgDataUrl}")`);
    root.style.setProperty("--chat-bg-size", "cover");
    if (scroller) scroller.classList.add("is-photo-bg");
  } else if (sk.chatBg === "dots") {
    const dotColor = isDark ? "rgba(255,255,255,0.065)" : "rgba(31,30,28,0.075)";
    root.style.setProperty("--chat-bg-image", `radial-gradient(${dotColor} 1px, transparent 1px)`);
    root.style.setProperty("--chat-bg-size", "18px 18px");
  } else if (sk.chatBg === "aurora") {
    const glow = rgbaStr(accentHex, isDark ? 0.14 : 0.11);
    const glow2 = rgbaStr(accentHex, isDark ? 0.06 : 0.05);
    root.style.setProperty("--chat-bg-image", `radial-gradient(ellipse 85% 42% at 50% 0%, ${glow}, transparent 72%), radial-gradient(ellipse 70% 36% at 85% 100%, ${glow2}, transparent 70%)`);
    root.style.setProperty("--chat-bg-size", "100% 100%");
  } else if (sk.chatBg === "paper") {
    const lineCol = isDark ? "rgba(255,255,255,0.025)" : "rgba(31,30,28,0.032)";
    root.style.setProperty("--chat-bg-image", `repeating-linear-gradient(0deg, transparent, transparent 27px, ${lineCol} 27px, ${lineCol} 28px)`);
    root.style.setProperty("--chat-bg-size", "100% 28px");
  } else {
    root.style.setProperty("--chat-bg-image", "none");
    root.style.setProperty("--chat-bg-size", "auto");
  }

  syncNativeTheme(isDark);
}

function renderSkinSheet() {
  const sk = state.skin;
  $("skinModeSeg")?.querySelectorAll("[data-skin-mode]").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.skinMode === sk.mode);
  });

  const accentRoot = $("skinAccentGrid");
  if (accentRoot) {
    const isDark = document.documentElement.dataset.theme === "dark";
    const items = SKIN_ACCENT_PRESETS.map((p) => {
      const col = isDark ? p.dark : p.light;
      return `<button type="button" class="swatch-btn ${sk.accent === p.id ? "is-active" : ""}" data-skin-accent="${p.id}"><span class="swatch-dot" style="background:${col}"></span><span>${escapeHtml(p.label)}</span></button>`;
    });
    const customCol = sk.customAccent || "#2563EB";
    items.push(`<label class="swatch-btn swatch-custom-label ${sk.accent === "custom" ? "is-active" : ""}"><span class="swatch-dot" style="background:${escapeHtml(customCol)}"></span><span>自定义</span><input type="color" id="skinCustomAccentInput" value="${escapeHtml(customCol)}" /></label>`);
    accentRoot.innerHTML = items.join("");
  }

  const surfRoot = $("skinSurfaceRow");
  if (surfRoot) {
    surfRoot.innerHTML = Object.entries(SKIN_SURFACE_PRESETS).map(([id, s]) => (
      `<button type="button" class="dir-chip ${sk.surface === id ? "is-active" : ""}" data-skin-surface="${id}">${escapeHtml(s.label)}</button>`
    )).join("");
  }

  const headRoot = $("skinHeaderRow");
  if (headRoot) {
    headRoot.innerHTML = SKIN_HEADER_STYLES.map((h) => (
      `<button type="button" class="dir-chip ${sk.headerStyle === h.id ? "is-active" : ""}" data-skin-header="${h.id}">${escapeHtml(h.label)}</button>`
    )).join("");
  }

  const bubRoot = $("skinBubbleRow");
  if (bubRoot) {
    bubRoot.innerHTML = SKIN_BUBBLE_STYLES.map((b) => (
      `<button type="button" class="dir-chip ${sk.bubbleStyle === b.id ? "is-active" : ""}" data-skin-bubble="${b.id}">${escapeHtml(b.label)}</button>`
    )).join("");
  }

  const bgRoot = $("skinChatBgRow");
  if (bgRoot) {
    const opts = [...SKIN_CHAT_BGS];
    if (sk.customBgDataUrl) opts.push({ id: "custom", label: "已选相册图" });
    bgRoot.innerHTML = opts.map((b) => (
      `<button type="button" class="dir-chip ${sk.chatBg === b.id ? "is-active" : ""}" data-skin-chatbg="${b.id}">${escapeHtml(b.label)}</button>`
    )).join("");
  }

  const customCtrl = $("skinCustomBgCtrl");
  if (customCtrl) {
    customCtrl.hidden = !sk.customBgDataUrl;
    const range = $("skinBgMaskRange");
    if (range) range.value = String(sk.bgMask || 72);
  }
}

function openSkinSheet() {
  renderSkinSheet();
  $("skinSheetBackdrop").hidden = false;
}

function closeSkinSheet() {
  $("skinSheetBackdrop").hidden = true;
}

function handleSkinBgUpload(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 960;
      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, w, h);
      state.skin.customBgDataUrl = canvas.toDataURL("image/jpeg", 0.72);
      state.skin.chatBg = "custom";
      applySkin();
      saveSkin();
      renderSkinSheet();
      showToast("已设为会话背景");
    };
    img.src = String(reader.result || "");
  };
  reader.readAsDataURL(file);
}

function initTheme() {
  state.skin = loadSavedSkin();
  applySkin();
  window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener?.("change", () => {
    if (state.skin.mode === "system") {
      applySkin();
      if (!$("skinSheetBackdrop").hidden) renderSkinSheet();
    }
  });
  $("themeBtn")?.addEventListener("click", openSkinSheet);
}

async function apiGet(path) {
  const res = await fetch(path, { credentials: "same-origin" });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status, data });
  }
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status, data });
  }
  return data;
}

/* 模型与额度加载 */
const MODELS_CACHE_TTL_MS = 60_000;

async function ensureModelsLoaded(provider, { force = false } = {}) {
  const key = String(provider || "").trim();
  if (!key || !ALLOWED_PROVIDERS.has(key)) return [];
  const cached = state.modelsByProvider.get(key);
  const fetchedAt = state.modelsFetchedAt.get(key) || 0;
  if (!force && Array.isArray(cached) && cached.length && Date.now() - fetchedAt < MODELS_CACHE_TTL_MS) {
    return cached;
  }
  try {
    const query = `/api/models?provider=${encodeURIComponent(key)}${force ? "&refresh=1" : ""}`;
    const res = await apiGet(query);
    const list = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
    if (list.length || !Array.isArray(cached) || !cached.length) {
      state.modelsByProvider.set(key, list);
      state.modelsFetchedAt.set(key, Date.now());
      return list;
    }
    return cached;
  } catch {
    return Array.isArray(cached) ? cached : [];
  }
}

function findModelEntry(provider, modelId) {
  const list = state.modelsByProvider.get(provider) || [];
  if (!list.length) return null;
  if (modelId) {
    const exact = list.find((m) => m.id === modelId || m.model === modelId || m.baseModel === modelId);
    if (exact) return exact;
  }
  return list.find((m) => m.isDefault) || list[0] || null;
}

function shortModelDisplay(provider, modelId) {
  const hit = findModelEntry(provider, modelId);
  if (hit?.displayName) return hit.displayName;
  if (!modelId || modelId === "default" || modelId === "auto") return "默认模型";
  try {
    const arr = JSON.parse(modelId);
    if (Array.isArray(arr) && arr.length >= 2) return String(arr[1]);
  } catch {}
  return String(modelId);
}

async function refreshQuotas({ force = false } = {}) {
  try {
    const data = force
      ? await apiPost("/api/quotas/refresh", {})
      : await apiGet("/api/quotas");
    const list = Array.isArray(data?.quotas) ? data.quotas : [];
    const prevByKey = new Map(
      (state.quotas || []).map((q) => [`${q.provider}:${q.profileId || "default"}`, q]),
    );
    const hasQuotaData = (q) => Boolean(
      q && (
        (Array.isArray(q.buckets) && q.buckets.length > 0)
        || q.credits
        || q.statusTone === "exhausted"
        || Boolean(String(q.summaryText || "").trim())
      ),
    );
    state.quotas = list
      .filter((q) => ALLOWED_PROVIDERS.has(q.provider))
      .map((q) => {
        if (hasQuotaData(q)) return q;
        const prev = prevByKey.get(`${q.provider}:${q.profileId || "default"}`)
          || (state.quotas || []).find((item) => item.provider === q.provider && hasQuotaData(item));
        if (prev && q?.workspaceId && prev.workspaceId && q.workspaceId !== prev.workspaceId) {
          return q;
        }
        return prev || q;
      });
    state.quotasUpdatedAt = Number(data?.updatedAt || Math.floor(Date.now() / 1000));
    renderQuotaTrigger();
    checkClientQuotaLowAlerts(state.quotas);
    if (!$("quotaSheetBackdrop").hidden) renderQuotaSheet();
  } catch {
    // Keep silent if quota telemetry unavailable.
  }
}

function renderQuotaTrigger() {
  const btn = $("quotaBtn");
  const dot = $("quotaAlertDot");
  const percents = [];
  let hasLowBalance = false;
  for (const q of state.quotas) {
    const rem = q?.primary?.remainingPercent;
    if (typeof rem === "number" && Number.isFinite(rem)) percents.push(rem);
    if (q?.statusTone === "exhausted") percents.push(0);
    if (q?.provider === "deepseek" && q?.statusTone === "low") hasLowBalance = true;
  }
  if (btn && dot) {
    btn.classList.remove("is-warn", "is-low");
    const minPct = percents.length ? Math.min(...percents) : 100;
    if (minPct <= 15 || hasLowBalance) {
      btn.classList.add("is-low");
      dot.hidden = false;
    } else if (minPct <= 35) {
      btn.classList.add("is-warn");
      dot.hidden = false;
    } else {
      dot.hidden = true;
    }
  }

  // 同步更新对话页顶栏额度胶囊（优先展示当前会话所属引擎的实时剩余额度/余额）
  const chatBtn = $("chatQuotaBtn");
  const chatLabel = $("chatQuotaLabel");
  const chatDot = $("chatQuotaAlertDot");
  if (chatBtn && chatLabel && chatDot) {
    const activeProv = state.activeThread?.provider || "";
    const curQ = (activeProv && state.quotas.find((item) => item.provider === activeProv)) || state.quotas[0] || null;
    let labelText = "额度";
    let tone = "";
    if (curQ?.credits?.formatted) {
      labelText = String(curQ.credits.formatted).trim();
      if (curQ.statusTone === "low" || curQ.statusTone === "exhausted") tone = "is-low";
      else if (curQ.statusTone === "warn") tone = "is-warn";
    } else if (curQ?.statusTone === "exhausted") {
      const rem = typeof curQ?.primary?.remainingPercent === "number" && Number.isFinite(curQ.primary.remainingPercent)
        ? Math.round(curQ.primary.remainingPercent)
        : null;
      labelText = rem === 0 ? "0%" : "耗尽";
      tone = "is-low";
    } else if (typeof curQ?.primary?.remainingPercent === "number" && Number.isFinite(curQ.primary.remainingPercent)) {
      const rem = Math.round(curQ.primary.remainingPercent);
      labelText = `${rem}%`;
      if (rem <= 15) tone = "is-low";
      else if (rem <= 35) tone = "is-warn";
    }
    chatLabel.textContent = labelText;
    chatBtn.classList.remove("is-warn", "is-low");
    if (tone) {
      chatBtn.classList.add(tone);
      chatDot.hidden = false;
    } else {
      chatDot.hidden = true;
    }
  }
}

function providerQuotaSummaryLine(provider) {
  const q = state.quotas.find((item) => item.provider === provider);
  if (!q) return "";
  if (q.credits?.formatted) {
    return `DeepSeek 账户可用余额：${q.credits.formatted}`;
  }
  const buckets = Array.isArray(q.buckets) ? q.buckets : [];
  const pieces = [];
  for (const b of buckets.slice(0, 2)) {
    if (typeof b.remainingPercent !== "number") continue;
    const resetStr = b.resetsAt ? `（${formatResetCountdown(b.resetsAt)}）` : "";
    pieces.push(`${b.label} 余 ${b.remainingPercent}%${resetStr}`);
  }
  return pieces.join(" · ");
}

function renderQuotaSheet() {
  const root = $("quotaCardsRoot");
  if (!root) return;
  const orderedProviders = ["codex", "antigravity", "deepseek"];
  const cards = orderedProviders.map((prov) => {
    const q = state.quotas.find((item) => item.provider === prov);
    const hasCardData = Boolean(
      q && (q.buckets?.length || q.credits || q.statusTone === "exhausted" || q.statusDetail),
    );
    if (!hasCardData) {
      const prof = state.profiles.find((p) => p.provider === prov);
      const wsShort = q?.workspaceId ? String(q.workspaceId).trim().slice(0, 6) : "";
      const fallbackBadge = [q?.planLabel || (prof?.online ? "在线" : "就绪"), wsShort ? `WS ${wsShort}` : ""].filter(Boolean).join(" · ");
      const statusText = prof?.online ? "本机 CLI 已接入（暂无余额快照）" : "未检测到额度信息";
      return `
        <div class="quota-card">
          <div class="quota-card-head">
            <span class="quota-provider"><span class="brand-badge">${brandIconHtml(prov, "is-lg")}</span><span>${escapeHtml(providerName(prov))}</span></span>
            <span class="quota-plan">${escapeHtml(fallbackBadge)}</span>
          </div>
          <div class="quota-reset-line">${escapeHtml(statusText)}</div>
        </div>
      `;
    }
    const buckets = Array.isArray(q.buckets) && q.buckets.length ? q.buckets : (q.primary ? [q.primary] : []);
    const bucketHtml = buckets.map((b) => {
      if (b.windowKind === "balance" || b.amountText) {
        const amtCls = q.statusTone === "low" ? "is-low" : (q.statusTone === "warn" ? "is-warn" : "");
        const syncNote = q.updatedAt ? `最近同步 · ${formatRelativeTime(q.updatedAt)}` : "DeepSeek 官方余额快照";
        return `
          <div class="quota-bucket">
            <div class="quota-amount-row">
              <span class="quota-bucket-label">${escapeHtml(b.label || "账户余额")}</span>
              <span class="quota-amount-val ${amtCls}">${escapeHtml(b.amountText || b.detail || "")}</span>
            </div>
            <div class="quota-reset-line">${escapeHtml(syncNote)}</div>
          </div>
        `;
      }
      const pct = typeof b.remainingPercent === "number" ? Math.max(0, Math.min(100, Math.round(b.remainingPercent))) : null;
      const barCls = pct === null ? "" : (pct <= 15 ? "is-low" : (pct <= 40 ? "is-warn" : ""));
      const resetText = b.resetsAt ? formatResetCountdown(b.resetsAt) : (b.detail || "当前窗口无限制");
      return `
        <div class="quota-bucket">
          <div class="quota-bucket-row">
            <span class="quota-bucket-label">${escapeHtml(b.label || "额度")}</span>
            <span class="quota-bucket-val">${pct !== null ? `剩余 ${pct}%` : escapeHtml(b.detail || "正常")}</span>
          </div>
          ${pct !== null ? `<div class="quota-bar-track"><div class="quota-bar-fill ${barCls}" style="width:${pct}%"></div></div>` : ""}
          <div class="quota-reset-line">${escapeHtml(resetText)}</div>
        </div>
      `;
    }).join("");
    const wsShort = q.workspaceId ? String(q.workspaceId).trim().slice(0, 6) : "";
    const planBadgeText = [q.planLabel, wsShort ? `WS ${wsShort}` : ""].filter(Boolean).join(" · ");
    const depletedBannerHtml = q.statusTone === "exhausted" && (q.statusDetail || !buckets.length)
      ? `<div class="quota-reset-line is-low">${escapeHtml(q.statusDetail || "当前工作空间额度已耗尽")}</div>`
      : "";
    return `
      <div class="quota-card">
        <div class="quota-card-head">
          <span class="quota-provider"><span class="brand-badge">${brandIconHtml(prov, "is-lg")}</span><span>${escapeHtml(providerName(prov))}</span></span>
          ${planBadgeText ? `<span class="quota-plan">${escapeHtml(planBadgeText)}</span>` : ""}
        </div>
        ${bucketHtml || (!depletedBannerHtml ? `<div class="quota-reset-line">${escapeHtml(q.summaryText || "状态正常")}</div>` : "")}
        ${depletedBannerHtml}
      </div>
    `;
  });
  root.innerHTML = cards.join("");
}

/* 全格式附件与媒体 URL 构造、分类、提取与卡片渲染（图片/视频/音频/PDF/Office/HTML/MD/代码/压缩包等全格式） */
function splitLocalFileAnchor(raw) {
  let working = String(raw || "").trim();
  let lineAnchor = null;
  const hashMatch = working.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    lineAnchor = Number(hashMatch[1]) || null;
    working = working.slice(0, hashMatch.index);
  } else if (!/^[A-Za-z]:[\\/]?$/.test(working)) {
    const colonMatch = working.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch && colonMatch.index > 2) {
      lineAnchor = Number(colonMatch[1]) || null;
      working = working.slice(0, colonMatch.index);
    }
  }
  return { cleanTarget: working, lineAnchor };
}

function getFileTypeMeta(filePath = "") {
  const clean = String(filePath || "").split(/[?#]/)[0].trim();
  const base = shortenLocalPathLabel(clean);
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx > 0 && dotIdx < base.length - 1 ? base.slice(dotIdx + 1).toLowerCase() : "";
  const extUpper = ext ? ext.toUpperCase().slice(0, 5) : "FILE";

  if (IMAGE_EXT_RE.test(clean)) return { kind: "image", ext, badge: extUpper, label: "图片", tone: "rose" };
  if (VIDEO_EXT_RE.test(clean)) return { kind: "video", ext, badge: extUpper, label: "视频", tone: "violet" };
  if (AUDIO_EXT_RE.test(clean)) return { kind: "audio", ext, badge: extUpper, label: "音频", tone: "teal" };
  if (ext === "pdf") return { kind: "file", ext, badge: "PDF", label: "PDF 文档", tone: "red" };
  if (/^(?:pptx?|key|odp|dps)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "演示文稿", tone: "orange" };
  if (/^(?:docx?|pages|odt|wps|rtf)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "Word 文档", tone: "blue" };
  if (/^(?:xlsx?|numbers|ods|et)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "电子表格", tone: "green" };
  if (/^(?:csv|tsv)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "数据表", tone: "green" };
  if (/^html?$/.test(ext)) return { kind: "file", ext, badge: "HTML", label: "交互网页", tone: "violet" };
  if (/^mdx?$/.test(ext)) return { kind: "file", ext, badge: "MD", label: "Markdown 文档", tone: "slate" };
  if (ext === "epub") return { kind: "file", ext, badge: "EPUB", label: "电子书", tone: "amber" };
  if (/^(?:zip|rar|7z|tar|gz|tgz|bz2|xz)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "压缩包", tone: "amber" };
  if (ext === "hap") return { kind: "file", ext, badge: "HAP", label: "鸿蒙安装包", tone: "teal" };
  if (ext === "apk") return { kind: "file", ext, badge: "APK", label: "Android 安装包", tone: "green" };
  if (/^(?:ipa|exe|msi|dmg|deb|rpm)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "安装包", tone: "teal" };
  if (/^(?:json|jsonl|ya?ml|toml|xml|ini|conf|cfg|properties)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "配置 / 数据", tone: "indigo" };
  if (/^(?:txt|log)$/.test(ext)) return { kind: "file", ext, badge: extUpper, label: "文本文档", tone: "slate" };
  if (/^(?:js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|ps1|bat|cmd|sql|go|rs|java|kt|kts|swift|vue|svelte|css|scss|less|c|cpp|cc|h|hpp|cs|rb|php|dart|ets|r|tex)$/.test(ext)) {
    return { kind: "file", ext, badge: extUpper, label: "源码文件", tone: "indigo" };
  }
  if (/^(?:plecs|slx|mdl|kicad_pcb|kicad_sch|epro|dwg|dxf|step|stp|stl|obj|glb|gltf|psd|ai|sketch|fig|xd)$/.test(ext)) {
    return { kind: "file", ext, badge: extUpper, label: "工程 / 设计", tone: "violet" };
  }
  return { kind: "file", ext, badge: extUpper, label: ext ? `${extUpper} 附件` : "附件文件", tone: "slate" };
}

const MD_LINK_RE = /(!?)\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|((?:\([^()\n]*\)|(?!\]\()[^()\n])+?))(?:\s+"[^"\n]*")?\s*\)/g;
const BARE_FILE_URI_WITH_EXT_RE = /\bfile:\/\/\/[^\r\n"'<>|*?)）\]】，。；！？、]+?\.(?:7z|[A-Za-z][A-Za-z0-9_-]{0,11})(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?(?=$|[\s)）\]】"'>，。；！？、,;])/gi;
const BARE_FILE_URI_RE = /\bfile:\/\/\/[^\s)）\]】"'>]+/gi;

function isPlausibleMdLinkTarget(target, { fromAngle = false } = {}) {
  const s = String(target || "").trim();
  if (!s) return false;
  if (fromAngle) return true;
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(s)) return !/\s/.test(s);
  if (/^(?:file:\/\/|data:|javascript:|vbscript:)/i.test(s)) return true;
  if (/^(?:\\\\\?\\|\\\\|[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|opt|etc)\/|\.{1,2}[\\/])/.test(s)) return true;
  if (/\s/.test(s)) {
    if (/[。；！？]/.test(s)) return false;
    return isLikelyLocalFileRef(s);
  }
  return /[\\/.:#]/.test(s);
}

const SOURCE_HTML_DIR_RE = /(?:^|[\\/])(?:src|public|tests?|__tests__|spec|scripts|lib|components|pages|views|templates|layouts|entry|app|android-app|harmony-app|pc-server|node_modules|\.github)[\\/]/i;
const SOURCE_HTML_NAME_RE = /^(?:index|mobile|desktop|app|main|404|500|error|loaders-showcase|template|layout|popup|options|background|devtools)\.html?$/i;
const EXPLICIT_ATTACHMENT_LABEL_RE = /^(?:下载|附件|导出|获取|点击下载|保存|download\b|attachment\b)/i;

function isLikelyLocalFileRef(rawTarget) {
  const { cleanTarget } = splitLocalFileAnchor(rawTarget);
  if (!cleanTarget) return false;
  if (/^(?:https?:|mailto:|tel:|data:|javascript:|#)/i.test(cleanTarget)) return false;
  if (/[\\/]$/.test(cleanTarget)) return false;
  const localPath = normalizeLocalMediaPath(cleanTarget);
  if (!localPath || BLOCKED_LOCAL_FILE_RE.test(localPath)) return false;
  const base = shortenLocalPathLabel(localPath);
  if (!base || base.startsWith(".")) return false;
  return /\.[a-zA-Z0-9][a-zA-Z0-9_-]{0,11}$/.test(base);
}

function shouldAutoPromoteFileCard(rawTarget, { label = "", explicit = false } = {}) {
  if (explicit) return true;
  const { cleanTarget, lineAnchor } = splitLocalFileAnchor(rawTarget);
  if (!cleanTarget || lineAnchor) return false;
  if (/^(?:https?:|mailto:|tel:|data:|javascript:|#)/i.test(cleanTarget)) return false;
  if (/[\\/]$/.test(cleanTarget)) return false;
  const localPath = normalizeLocalMediaPath(cleanTarget);
  if (!localPath || BLOCKED_LOCAL_FILE_RE.test(localPath)) return false;
  if (MEDIA_EXT_RE.test(localPath)) {
    if (/\.ico$/i.test(localPath)) return false;
    if (/\.svg$/i.test(localPath) && SOURCE_HTML_DIR_RE.test(localPath)) return false;
    return true;
  }
  const cleanLabel = String(label || "").trim();
  if (cleanLabel && EXPLICIT_ATTACHMENT_LABEL_RE.test(cleanLabel)) {
    return isLikelyLocalFileRef(cleanTarget);
  }
  if (!DELIVERABLE_BARE_EXT_RE.test(localPath)) return false;
  if (/\.html?$/i.test(localPath)) {
    const base = shortenLocalPathLabel(localPath);
    if (SOURCE_HTML_NAME_RE.test(base) || SOURCE_HTML_DIR_RE.test(localPath)) {
      return false;
    }
  }
  return true;
}

function buildPromotedMediaPathSet(mediaItems) {
  const set = new Set();
  if (!Array.isArray(mediaItems) || !mediaItems.length) return set;
  for (const item of mediaItems) {
    if (!item || item.verifyRequired) continue;
    const fp = String(item.filePath || "").trim();
    if (!fp) continue;
    set.add(fp.replace(/\\/g, "/").toLowerCase());
  }
  return set;
}

function buildMediaUrls(rawTarget, threadId, opts = {}) {
  const rawStr = String(rawTarget || "").trim();
  if (!rawStr) return null;
  if (/^data:image\//i.test(rawStr)) {
    return { kind: "image", previewUrl: rawStr, downloadUrl: rawStr, name: opts.name || "image.png", badge: "IMG", label: "图片", tone: "rose" };
  }
  if (/^https?:\/\//i.test(rawStr)) {
    const cleanUrl = rawStr.split(/[?#]/)[0];
    if (VIDEO_EXT_RE.test(cleanUrl)) {
      return { kind: "video", previewUrl: rawStr, downloadUrl: rawStr, name: opts.name || shortenLocalPathLabel(cleanUrl) || "video.mp4" };
    }
    if (IMAGE_EXT_RE.test(cleanUrl)) {
      return { kind: "image", previewUrl: rawStr, downloadUrl: rawStr, name: opts.name || shortenLocalPathLabel(cleanUrl) || "image.png" };
    }
    if (AUDIO_EXT_RE.test(cleanUrl)) {
      const meta = getFileTypeMeta(cleanUrl);
      return { kind: "audio", previewUrl: rawStr, downloadUrl: rawStr, name: opts.name || shortenLocalPathLabel(cleanUrl) || "audio.mp3", ...meta };
    }
    return null;
  }
  if (!threadId) return null;
  const { cleanTarget, lineAnchor } = splitLocalFileAnchor(rawStr);
  if (!cleanTarget || /^(?:mailto:|tel:|data:|javascript:|#)/i.test(cleanTarget)) return null;
  if (/[\\/]$/.test(cleanTarget)) return null;

  const localPath = normalizeLocalMediaPath(cleanTarget);
  if (!localPath || BLOCKED_LOCAL_FILE_RE.test(localPath)) return null;
  const meta = getFileTypeMeta(localPath);
  if (meta.kind === "file" && !meta.ext) return null;

  const name = String(opts.name || "").trim() || shortenLocalPathLabel(localPath) || "download";
  const qThread = encodeURIComponent(threadId);
  const qPath = encodeURIComponent(localPath);
  const rawUrl = `/api/thread/file?threadId=${qThread}&path=${qPath}&mode=raw`;
  const downloadUrl = `${rawUrl}&download=1`;
  const isRasterThumb = meta.kind === "image" && /\.(?:png|jpe?g|webp|gif)$/i.test(localPath);
  const previewUrl = isRasterThumb
    ? `/api/thread/image?threadId=${qThread}&path=${qPath}&w=1280`
    : rawUrl;
  const normKeyPath = localPath.replace(/\\/g, "/").toLowerCase();
  return {
    kind: meta.kind,
    ext: meta.ext,
    badge: meta.badge,
    label: meta.label,
    tone: meta.tone,
    filePath: localPath,
    lineAnchor: lineAnchor || null,
    previewUrl,
    downloadUrl,
    probeUrl: rawUrl,
    name,
    sizeLabel: String(opts.sizeLabel || "").trim(),
    verifyRequired: Boolean(opts.verifyRequired),
    key: `${meta.kind}:${normKeyPath}`,
  };
}

function extractMediaFromText(rawText, threadId) {
  const text = String(rawText || "");
  if (!text || !threadId) return [];
  const found = [];
  const seen = new Set();
  const seenByName = new Set();
  let fileCardCount = 0;
  const MAX_FILE_CARDS = 12;

  const push = (target, opts = {}) => {
    const built = buildMediaUrls(target, threadId, opts);
    if (!built) return;
    const key = built.key || built.previewUrl;
    if (seen.has(key)) return;
    if (opts.verifyRequired && seenByName.has(built.name.toLowerCase())) return;
    if (built.kind === "file") {
      if (fileCardCount >= MAX_FILE_CARDS) return;
      fileCardCount += 1;
    }
    seen.add(key);
    seenByName.add(built.name.toLowerCase());
    const cleanLabel = String(opts.label || "").trim();
    if (
      cleanLabel
      && !/^[A-Za-z]:[\\/]|^file:\/\//i.test(cleanLabel)
      && !/^(?:打开|查看|定位|进入|下载).*(?:目录|文件夹|路径|本地|位置)$/.test(cleanLabel)
      && cleanLabel.length <= 48
    ) {
      built.caption = cleanLabel;
    }
    found.push(built);
  };

  // 0. 用户上传的附件记录：[附件文件] 需求.docx (1.2 MB) -> C:\...\需求.docx
  const nonUploadLines = [];
  for (const line of text.split(/\r?\n/)) {
    const um = line.trim().match(UPLOAD_NOTE_LINE_RE);
    if (um) {
      push(um[3].trim(), { name: um[1].trim(), sizeLabel: um[2].trim() });
    } else {
      nonUploadLines.push(line);
    }
  }
  let prose = nonUploadLines.join("\n");

  // 1. Markdown 图片、媒体或本地可交付文件链接 ![alt](target) / [label](target)（源码/配置引用保留行内胶囊，不刷屏弹出底部附件卡）
  prose = prose.replace(MD_LINK_RE, (full, _bang = "", label = "", angleTarget = "", plainTarget = "") => {
    const target = String(angleTarget || plainTarget || "").trim();
    if (!isPlausibleMdLinkTarget(target, { fromAngle: Boolean(angleTarget) })) {
      return full;
    }
    const cleanLabel = String(label || "").trim().replace(/^`([^`]+)`$/, "$1");
    const cleanNoQuery = target.split(/[?#]/)[0];
    const isImgSyntax = _bang === "!";
    const isRemoteMedia = /^https?:\/\/|^data:image\//i.test(target) && (MEDIA_EXT_RE.test(cleanNoQuery) || /^data:image\//i.test(target));
    if (isImgSyntax || isRemoteMedia) {
      push(target, { label: cleanLabel });
      return " ";
    }
    if (/^(?:打开|查看|定位|进入|浏览).*(?:目录|文件夹|路径|本地|资源管理器)$/.test(cleanLabel)) {
      return " ";
    }
    if (shouldAutoPromoteFileCard(target, { label: cleanLabel })) {
      push(target, { label: cleanLabel });
    }
    return " ";
  });

  // 2. 裸露 file:///... 本地可交付文件/媒体链接（优先支持含空格文件名，再兜底无空格 URI）
  const handleBareFileUri = (rawUri) => {
    if (shouldAutoPromoteFileCard(rawUri)) {
      push(rawUri);
    }
    return " ";
  };
  prose = prose.replace(BARE_FILE_URI_WITH_EXT_RE, handleBareFileUri);
  prose = prose.replace(BARE_FILE_URI_RE, handleBareFileUri);

  // 3. 反引号内的本地绝对路径（支持含空格文件名）、工作区相对路径或可交付文件名（仅交付类格式自动出卡）
  const codeRefRe = /`([^`\n]{2,360})`/g;
  prose = prose.replace(codeRefRe, (_, rawInner = "") => {
    const inner = String(rawInner).trim();
    if (!inner || /[;&|><$]/.test(inner)) return " ";
    const { cleanTarget, lineAnchor } = splitLocalFileAnchor(inner);
    if (lineAnchor || !shouldAutoPromoteFileCard(cleanTarget)) return " ";
    const isAbs = /^(?:\\\\\?\\)?(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var)\/)/.test(cleanTarget);
    if (isAbs) {
      push(cleanTarget);
      return " ";
    }
    if (!/\s/.test(cleanTarget) && (cleanTarget.includes("/") || cleanTarget.includes("\\"))) {
      push(cleanTarget, { verifyRequired: true });
      return " ";
    }
    if (!/\s/.test(cleanTarget)) {
      push(cleanTarget, { verifyRequired: true });
    }
    return " ";
  });

  // 4. 正文中的裸露本地绝对路径（仅可交付文件与媒体，不含空格避免跨句误吞，排除 #L 行号锚点）
  const absLocalRe = /(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var)\/)[^\s`"'<>|*?)）\]】，。；！？、,;]+?\.[A-Za-z0-9][A-Za-z0-9_-]{0,11}(?![A-Za-z0-9_-]|#L\d|:\d)/gi;
  let m;
  while ((m = absLocalRe.exec(prose)) !== null) {
    const cand = m[0].trim();
    if (shouldAutoPromoteFileCard(cand)) {
      push(cand);
    }
  }
  return found;
}

function renderUserMediaGridHtml(mediaItems) {
  if (!Array.isArray(mediaItems) || !mediaItems.length) return "";
  const imageOnly = mediaItems.every((it) => it.kind === "image");
  const isSingle = imageOnly && mediaItems.length === 1;
  const tiles = mediaItems.map((item) => {
    const title = item.caption || item.name || (item.kind === "video" ? "视频" : item.kind === "image" ? "图片" : "附件");
    const safeName = escapeHtml(item.name || "download");
    const safeTitle = escapeHtml(title);
    const safePrev = escapeHtml(item.previewUrl || "");
    const safeDl = escapeHtml(item.downloadUrl || item.previewUrl || "");
    if (item.kind === "video") {
      return `
        <div class="user-media-video-tile">
          <video class="user-media-video" controls playsinline preload="metadata" src="${safePrev}"></video>
        </div>
      `;
    }
    if (item.kind === "image") {
      return `
        <button type="button" class="user-media-thumb-btn ${isSingle ? "is-single" : ""}" data-lightbox-src="${safePrev}" data-lightbox-dl="${safeDl}" data-lightbox-name="${safeName}" title="${safeTitle}" aria-label="查看图片 ${safeTitle}">
          <img class="user-media-thumb" loading="lazy" src="${safePrev}" alt="${safeTitle}" />
        </button>
      `;
    }
    const meta = getFileTypeMeta(item.name || item.filePath || "");
    const badge = escapeHtml(item.badge || meta.badge);
    const tone = escapeHtml(item.tone || meta.tone);
    const subText = [item.label || meta.label, item.sizeLabel].filter(Boolean).join(" · ");
    const safePath = escapeHtml(item.filePath || "");
    const safeProbe = escapeHtml(item.probeUrl || "");
    return `
      <button type="button" class="user-file-tile" ${safePath ? `data-file-preview-path="${safePath}"` : `data-dl-url="${safeDl}"`} data-file-preview-name="${safeName}" data-dl-name="${safeName}" ${safeProbe ? `data-probe-url="${safeProbe}"` : ""} data-file-label="${escapeHtml(item.label || meta.label)}" title="${safeTitle}">
        <span class="file-badge is-sm tone-${tone}">${badge}</span>
        <span class="user-file-tile-meta">
          <span class="user-file-tile-name">${safeTitle}</span>
          <span class="user-file-tile-sub">${escapeHtml(subText || "点击查看")}</span>
        </span>
      </button>
    `;
  });
  return `<div class="user-media-grid ${isSingle ? "is-single" : ""}">${tiles.join("")}</div>`;
}

function renderMediaCardsHtml(mediaItems) {
  if (!Array.isArray(mediaItems) || !mediaItems.length) return "";
  const visualItems = mediaItems.filter((it) => it.kind === "image" || it.kind === "video");
  const audioItems = mediaItems.filter((it) => it.kind === "audio");
  const fileItems = mediaItems.filter((it) => it.kind !== "image" && it.kind !== "video" && it.kind !== "audio");
  const sections = [];

  if (visualItems.length) {
    const allImages = visualItems.every((it) => it.kind === "image");
    const isGrid = allImages && visualItems.length >= 2;
    const cards = visualItems.map((item) => {
      const title = item.caption || item.name || (item.kind === "video" ? "视频" : "图片");
      const safeName = escapeHtml(item.name || "download");
      const safeTitle = escapeHtml(title);
      const safePrev = escapeHtml(item.previewUrl);
      const safeDl = escapeHtml(item.downloadUrl);
      if (item.kind === "video") {
        return `
          <div class="media-card">
            <video class="media-video" controls playsinline preload="metadata" src="${safePrev}"></video>
            <div class="media-footer">
              <span class="media-name">${safeTitle}</span>
              <button type="button" class="media-dl-btn" data-dl-url="${safeDl}" data-dl-name="${safeName}">下载视频</button>
            </div>
          </div>
        `;
      }
      return `
        <div class="media-card ${isGrid ? "is-compact" : ""}">
          <button type="button" class="media-img-btn" data-lightbox-src="${safePrev}" data-lightbox-dl="${safeDl}" data-lightbox-name="${safeName}">
            <img class="media-img" loading="lazy" src="${safePrev}" alt="${safeTitle}" />
          </button>
          <div class="media-footer">
            <span class="media-name">${safeTitle}</span>
            <button type="button" class="media-dl-btn" data-dl-url="${safeDl}" data-dl-name="${safeName}">下载</button>
          </div>
        </div>
      `;
    });
    sections.push(`<div class="media-stack ${isGrid ? "is-grid" : ""}">${cards.join("")}</div>`);
  }

  if (audioItems.length) {
    const cards = audioItems.map((item) => {
      const probeUrl = item.probeUrl || "";
      const cached = probeUrl ? state.fileProbeCache.get(probeUrl) : null;
      if (cached && !cached.ok && item.verifyRequired) return "";
      const title = item.caption || item.name || "音频";
      const safeName = escapeHtml(item.name || "audio");
      const safeTitle = escapeHtml(title);
      const safePrev = escapeHtml(item.previewUrl || "");
      const safeDl = escapeHtml(item.downloadUrl || item.previewUrl || "");
      const safeProbe = escapeHtml(probeUrl);
      const badge = escapeHtml(item.badge || "AUDIO");
      const label = item.label || "音频";
      const sizePart = cached
        ? (cached.ok ? (Number.isFinite(cached.size) && cached.size >= 0 ? formatAttachBytes(cached.size) : (item.sizeLabel || "")) : "电脑端暂不可访问")
        : (item.sizeLabel || "");
      const subText = [label, sizePart].filter(Boolean).join(" · ");
      const unavailCls = cached && !cached.ok ? " is-unavailable" : "";
      const probedAttr = cached ? ` data-probed="1"` : "";
      return `
        <div class="media-card is-audio${unavailCls}" ${safeProbe ? `data-probe-url="${safeProbe}"` : ""} data-file-label="${escapeHtml(label)}" data-verify-required="${item.verifyRequired ? "1" : "0"}"${probedAttr}>
          <div class="media-audio-head">
            <span class="file-badge is-sm tone-teal">${badge}</span>
            <div class="media-audio-info">
              <span class="media-audio-title">${safeTitle}</span>
              <span class="media-audio-sub">${escapeHtml(subText)}</span>
            </div>
            <button type="button" class="media-dl-btn" data-dl-url="${safeDl}" data-dl-name="${safeName}">下载</button>
          </div>
          <audio class="media-audio" controls preload="metadata" src="${safePrev}"></audio>
        </div>
      `;
    }).filter(Boolean);
    if (cards.length) sections.push(`<div class="media-stack">${cards.join("")}</div>`);
  }

  if (fileItems.length) {
    const cards = fileItems.map((item) => {
      const probeUrl = item.probeUrl || "";
      const cached = probeUrl ? state.fileProbeCache.get(probeUrl) : null;
      if (cached && !cached.ok && item.verifyRequired) return "";
      const title = item.name || item.caption || "附件";
      const safeName = escapeHtml(item.name || "download");
      const safeTitle = escapeHtml(title);
      const safePath = escapeHtml(item.filePath || "");
      const safeDl = escapeHtml(item.downloadUrl || "");
      const safeProbe = escapeHtml(probeUrl);
      const badge = escapeHtml(item.badge || "FILE");
      const tone = escapeHtml(item.tone || "slate");
      const label = item.label || "附件文件";
      const sizePart = cached
        ? (cached.ok ? (Number.isFinite(cached.size) && cached.size >= 0 ? formatAttachBytes(cached.size) : (item.sizeLabel || "")) : "电脑端暂不可访问")
        : (item.sizeLabel || "");
      const subText = [label, sizePart].filter(Boolean).join(" · ");
      const unavailCls = cached && !cached.ok ? " is-unavailable" : "";
      const probedAttr = cached ? ` data-probed="1"` : "";
      return `
        <div class="file-card${unavailCls}" ${safeProbe ? `data-probe-url="${safeProbe}"` : ""} data-file-label="${escapeHtml(label)}" data-verify-required="${item.verifyRequired ? "1" : "0"}"${probedAttr}>
          <button type="button" class="file-card-main" data-file-preview-path="${safePath}" data-file-preview-name="${safeName}" ${item.lineAnchor ? `data-file-preview-line="${item.lineAnchor}"` : ""} title="预览 ${safeTitle}">
            <span class="file-badge tone-${tone}">${badge}</span>
            <span class="file-card-info">
              <span class="file-card-name">${safeTitle}</span>
              <span class="file-card-meta">${escapeHtml(subText)}</span>
            </span>
          </button>
          <div class="file-card-actions">
            <button type="button" class="file-act-btn" data-file-preview-path="${safePath}" data-file-preview-name="${safeName}" ${item.lineAnchor ? `data-file-preview-line="${item.lineAnchor}"` : ""}>预览</button>
            <button type="button" class="media-dl-btn" data-dl-url="${safeDl}" data-dl-name="${safeName}">下载</button>
          </div>
        </div>
      `;
    }).filter(Boolean);
    if (cards.length) sections.push(`<div class="file-stack">${cards.join("")}</div>`);
  }

  return sections.join("");
}

function triggerMediaDownload(url, fileName) {
  if (!url) return;
  const cleanName = String(fileName || "download").trim() || "download";
  const absUrl = new URL(url, window.location.origin).href;
  try {
    if (window.HarmonyBridge && typeof window.HarmonyBridge.downloadFile === "function") {
      window.HarmonyBridge.downloadFile(absUrl, cleanName);
      showToast(`正在准备保存：${cleanName}`);
      return;
    }
  } catch {}
  const a = document.createElement("a");
  a.href = absUrl;
  a.download = cleanName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast(`开始下载：${cleanName}`);
}

function hydrateAttachmentCards(root) {
  if (!root || typeof fetch !== "function") return;
  const nodes = Array.from(root.querySelectorAll("[data-probe-url]"));
  if (!nodes.length) return;

  const applyProbeResult = (el, res) => {
    el.dataset.probed = "1";
    const metaEl = el.querySelector(".file-card-meta, .media-audio-sub, .user-file-tile-sub");
    const baseLabel = el.dataset.fileLabel || "";
    if (!res.ok) {
      if (el.dataset.verifyRequired === "1") {
        const stack = el.parentElement;
        el.remove();
        if (stack && (stack.classList.contains("file-stack") || stack.classList.contains("media-stack")) && !stack.children.length) {
          stack.remove();
        }
        return;
      }
      el.classList.add("is-unavailable");
      if (metaEl) metaEl.textContent = [baseLabel, "电脑端暂不可访问"].filter(Boolean).join(" · ");
      return;
    }
    if (metaEl && Number.isFinite(res.size) && res.size >= 0) {
      metaEl.textContent = [baseLabel, formatAttachBytes(res.size)].filter(Boolean).join(" · ");
    }
  };

  for (const el of nodes) {
    if (el.dataset.probed === "1") continue;
    const probeUrl = el.dataset.probeUrl || "";
    if (!probeUrl) continue;
    const cached = state.fileProbeCache.get(probeUrl);
    if (cached) {
      applyProbeResult(el, cached);
      continue;
    }
    if (state.fileProbeInFlight.has(probeUrl)) continue;
    state.fileProbeInFlight.add(probeUrl);
    fetch(probeUrl, { method: "HEAD", credentials: "same-origin" })
      .then((resp) => {
        const lenHeader = resp.headers.get("content-length");
        const size = lenHeader !== null && lenHeader !== "" ? Number(lenHeader) : NaN;
        const result = { ok: resp.ok, size };
        if (state.fileProbeCache.size > 200) {
          const oldest = state.fileProbeCache.keys().next().value;
          state.fileProbeCache.delete(oldest);
        }
        state.fileProbeCache.set(probeUrl, result);
        for (const matchEl of document.querySelectorAll(`[data-probe-url="${CSS.escape(probeUrl)}"]`)) {
          applyProbeResult(matchEl, result);
        }
      })
      .catch(() => {})
      .finally(() => {
        state.fileProbeInFlight.delete(probeUrl);
      });
  }
}

function openLightbox(src, downloadUrl, fileName) {
  const box = $("mediaLightbox");
  const img = $("lightboxImg");
  if (!box || !img || !src) return;
  state.lightboxDownloadUrl = downloadUrl || src;
  state.lightboxFileName = fileName || "image.png";
  $("lightboxTitle").textContent = state.lightboxFileName;
  img.src = src;
  box.hidden = false;
}

function closeLightbox() {
  const box = $("mediaLightbox");
  if (!box) return;
  box.hidden = true;
  $("lightboxImg").src = "";
}

function parseDelimitedTableRows(rawText, delimiter = ",", maxRows = 300) {
  const text = String(rawText || "").replace(/\r\n?/g, "\n");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRows + 1) break;
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c || "").trim() !== ""));
}

function renderFileCodeLinesHtml(content, { startLine = null, endLine = null } = {}) {
  const lines = String(content ?? "").replace(/\r\n?/g, "\n").split("\n");
  const sLine = Number(startLine) || 0;
  const eLine = Number(endLine) || sLine;
  const rows = lines.map((line, idx) => {
    const ln = idx + 1;
    const hit = sLine > 0 && ln >= sLine && ln <= eLine;
    return `<div class="file-code-line${hit ? " is-highlight" : ""}" data-line-no="${ln}"><span class="file-code-ln">${ln}</span><span class="file-code-txt">${escapeHtml(line || " ")}</span></div>`;
  });
  return `<div class="file-viewer-code-wrap">${rows.join("")}</div>`;
}

function renderCsvPreviewHtml(content, ext) {
  const delimiter = ext === "tsv" ? "\t" : ",";
  const rows = parseDelimitedTableRows(content, delimiter, 260);
  if (!rows.length) return `<div class="file-viewer-state">表格内容为空</div>`;
  const headers = rows[0];
  const bodyRows = rows.slice(1);
  const colCount = Math.max(headers.length, ...bodyRows.map((r) => r.length));
  const paddedHeaders = Array.from({ length: colCount }, (_, i) => headers[i] || `列 ${i + 1}`);
  const thead = `<thead><tr>${paddedHeaders.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`;
  const tbody = `<tbody>${bodyRows.map((r) => `<tr>${Array.from({ length: colCount }, (_, i) => `<td data-label="${escapeHtml(paddedHeaders[i])}">${escapeHtml(r[i] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
  return `
    <div class="file-viewer-csv-wrap">
      <div class="md-table-card">
        <div class="md-table-bar">
          <span class="md-table-meta">${colCount} 列 · ${bodyRows.length} 行</span>
          <div class="md-table-actions">
            <button type="button" class="md-table-btn" data-copy-table="1">${MD_COPY_ICON_SVG}<span>复制</span></button>
          </div>
        </div>
        <div class="md-table-scroll"><table class="md-table">${thead}${tbody}</table></div>
      </div>
    </div>
  `;
}

function renderFilePreviewBody() {
  const pv = state.filePreview;
  const bodyEl = $("filePreviewBody");
  const toggleBtn = $("filePreviewToggleBtn");
  const copyBtn = $("filePreviewCopyBtn");
  const dlBtn = $("filePreviewDownloadBtn");
  if (!pv || !bodyEl) return;

  const meta = pv.meta;
  if (!meta) return;

  const fileMeta = getFileTypeMeta(meta.name || pv.path);
  const isDir = meta.kind === "directory" || meta.isDirectory;
  const isHtml = /^html?$/i.test(fileMeta.ext) && meta.kind !== "binary";
  const isCsv = /^(?:csv|tsv)$/i.test(fileMeta.ext) && meta.kind !== "binary";
  const isMd = meta.kind === "markdown";

  if (dlBtn) dlBtn.hidden = isDir;
  if (copyBtn) {
    copyBtn.hidden = isDir || !meta.content;
    copyBtn.textContent = "复制";
  }
  if (toggleBtn) {
    if (isMd) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = pv.mode === "raw" ? "排版" : "源码";
    } else if (isHtml) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = pv.mode === "raw" ? "网页" : "源码";
    } else if (isCsv) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = pv.mode === "raw" ? "表格" : "源码";
    } else {
      toggleBtn.hidden = true;
    }
  }

  if (isDir) {
    const entries = Array.isArray(meta.entries) ? meta.entries : [];
    if (!entries.length) {
      bodyEl.innerHTML = `<div class="file-viewer-state">该文件夹为空</div>`;
      return;
    }
    const truncNote = meta.truncated
      ? `<div class="file-viewer-banner"><span>目录内容较多，仅显示前 ${entries.length} 项（共 ${Number(meta.entryCount) || entries.length} 项）</span></div>`
      : "";
    bodyEl.innerHTML = `${truncNote}<div class="file-viewer-dir-list">${entries.map((entry) => {
      const subDir = entry?.kind === "directory";
      const subMeta = subDir ? { badge: "DIR", tone: "amber" } : getFileTypeMeta(entry?.name || "");
      const sizeStr = subDir ? "文件夹" : formatAttachBytes(entry?.size || 0);
      return `
        <button type="button" class="file-viewer-dir-item" data-file-preview-path="${escapeHtml(entry?.path || "")}" data-file-preview-name="${escapeHtml(entry?.name || "")}">
          <span class="file-badge is-sm tone-${escapeHtml(subMeta.tone)}">${escapeHtml(subMeta.badge)}</span>
          <span class="file-viewer-dir-name">${escapeHtml(entry?.name || "")}${subDir ? "/" : ""}</span>
          <span class="file-viewer-dir-meta">${escapeHtml(sizeStr)}</span>
        </button>
      `;
    }).join("")}</div>`;
    return;
  }

  if (meta.kind === "video") {
    bodyEl.innerHTML = `
      <div class="file-viewer-media-stage">
        <video class="file-viewer-video" controls playsinline preload="metadata" src="${escapeHtml(pv.rawUrl)}"></video>
      </div>
    `;
    return;
  }

  if (meta.kind === "audio") {
    bodyEl.innerHTML = `
      <div class="file-viewer-media-stage">
        <div class="file-viewer-audio-card">
          <span class="file-badge is-lg tone-teal">${escapeHtml(fileMeta.badge)}</span>
          <div class="file-viewer-binary-name">${escapeHtml(meta.name || pv.name)}</div>
          <div class="file-viewer-binary-meta">${escapeHtml(fileMeta.label)} · ${escapeHtml(formatAttachBytes(meta.size || 0))}</div>
          <audio controls preload="metadata" src="${escapeHtml(pv.rawUrl)}"></audio>
        </div>
      </div>
    `;
    return;
  }

  if (meta.kind === "pdf") {
    bodyEl.innerHTML = `
      <div class="file-viewer-iframe-wrap">
        <div class="file-viewer-banner">
          <span>若内置浏览器无法直接渲染 PDF，请点右上角「下载」用本机文档应用打开</span>
          <a class="file-viewer-banner-link" href="${escapeHtml(pv.rawUrl)}" target="_blank" rel="noopener noreferrer">新窗口打开</a>
        </div>
        <iframe class="file-viewer-iframe" src="${escapeHtml(pv.rawUrl)}" title="${escapeHtml(meta.name || "PDF 预览")}"></iframe>
      </div>
    `;
    return;
  }

  if (isHtml && pv.mode !== "raw") {
    const htmlSource = pv.htmlFullContent || meta.content || "";
    const truncBanner = meta.truncated && !pv.htmlFullContent
      ? `<div class="file-viewer-banner"><span>HTML 体积较大（${escapeHtml(formatAttachBytes(meta.size || 0))}），当前仅载入头部</span><button type="button" class="file-act-btn" data-load-full-html="1">加载完整网页</button></div>`
      : `<div class="file-viewer-banner"><span>沙箱安全预览（如需最佳体验可点右上角「下载」本地打开）</span></div>`;
    bodyEl.innerHTML = `
      <div class="file-viewer-iframe-wrap">
        ${truncBanner}
        <iframe class="file-viewer-iframe" sandbox="allow-scripts" title="${escapeHtml(meta.name || "网页预览")}"></iframe>
      </div>
    `;
    const iframe = bodyEl.querySelector("iframe.file-viewer-iframe");
    if (iframe) iframe.srcdoc = htmlSource;
    return;
  }

  if (isMd && pv.mode !== "raw") {
    const truncBanner = meta.truncated
      ? `<div class="file-viewer-banner"><span>文件较大，仅展示前 ${escapeHtml(formatAttachBytes(256 * 1024))}（完整内容请点右上角「下载」）</span></div>`
      : "";
    bodyEl.innerHTML = `${truncBanner}<div class="file-viewer-md msg-agent">${renderMarkdown(meta.content || "", { isStreaming: false })}</div>`;
    return;
  }

  if (isCsv && pv.mode !== "raw") {
    const truncBanner = meta.truncated
      ? `<div class="file-viewer-banner"><span>表格较大，仅预览前 ${escapeHtml(formatAttachBytes(256 * 1024))}（完整文件请点右上角「下载」）</span></div>`
      : "";
    bodyEl.innerHTML = `${truncBanner}${renderCsvPreviewHtml(meta.content || "", fileMeta.ext)}`;
    return;
  }

  if (meta.kind === "binary") {
    bodyEl.innerHTML = `
      <div class="file-viewer-binary">
        <span class="file-badge is-lg tone-${escapeHtml(fileMeta.tone)}">${escapeHtml(fileMeta.badge)}</span>
        <div class="file-viewer-binary-name">${escapeHtml(meta.name || pv.name)}</div>
        <div class="file-viewer-binary-meta">${escapeHtml(fileMeta.label)} · ${escapeHtml(formatAttachBytes(meta.size || 0))}</div>
        ${meta.displayPath ? `<div class="file-viewer-binary-path">${escapeHtml(meta.displayPath)}</div>` : ""}
        <div class="file-viewer-binary-hint">此类文件（如 PPT / Word / Excel / 压缩包 / 安装包）需保存到手机后使用 WPS、系统文档查看器或对应应用打开。</div>
        <button type="button" class="primary-full-btn" data-dl-url="${escapeHtml(pv.downloadUrl)}" data-dl-name="${escapeHtml(meta.name || pv.name)}">下载到手机（${escapeHtml(formatAttachBytes(meta.size || 0))}）</button>
      </div>
    `;
    return;
  }

  const truncBanner = meta.truncated
    ? `<div class="file-viewer-banner"><span>文件较大，仅展示前 ${escapeHtml(formatAttachBytes(256 * 1024))}（完整文件请点右上角「下载」）</span></div>`
    : "";
  bodyEl.innerHTML = `${truncBanner}${renderFileCodeLinesHtml(meta.content || "", { startLine: meta.startLine, endLine: meta.endLine })}`;
  const targetLine = Number(meta.startLine || pv.lineAnchor || 0);
  if (targetLine > 0) {
    const row = bodyEl.querySelector(`[data-line-no="${targetLine}"]`);
    row?.scrollIntoView?.({ block: "center" });
  }
}

async function openFilePreviewModal(rawPath, { name = "", lineAnchor = null, threadId = "" } = {}) {
  const cleanThreadId = String(threadId || state.activeThreadId || state.activeThread?.id || "").trim();
  const { cleanTarget, lineAnchor: parsedAnchor } = splitLocalFileAnchor(rawPath);
  const localPath = normalizeLocalMediaPath(cleanTarget);
  const finalLine = Number(lineAnchor || parsedAnchor || 0) || null;
  if (!cleanThreadId || !localPath) return;

  const metaGuess = getFileTypeMeta(localPath);
  const qThread = encodeURIComponent(cleanThreadId);
  const qPath = encodeURIComponent(localPath);
  const rawUrl = `/api/thread/file?threadId=${qThread}&path=${qPath}&mode=raw`;
  const downloadUrl = `${rawUrl}&download=1`;
  const displayName = String(name || "").trim() || shortenLocalPathLabel(localPath) || "附件";

  if (metaGuess.kind === "image") {
    const isRaster = /\.(?:png|jpe?g|webp|gif)$/i.test(localPath);
    const prevUrl = isRaster ? `/api/thread/image?threadId=${qThread}&path=${qPath}&w=1280` : rawUrl;
    openLightbox(prevUrl, downloadUrl, displayName);
    return;
  }

  const modal = $("filePreviewModal");
  const titleEl = $("filePreviewTitle");
  const subEl = $("filePreviewSub");
  const bodyEl = $("filePreviewBody");
  const toggleBtn = $("filePreviewToggleBtn");
  const copyBtn = $("filePreviewCopyBtn");
  const dlBtn = $("filePreviewDownloadBtn");
  if (!modal || !bodyEl) return;

  if (titleEl) titleEl.textContent = displayName;
  if (subEl) subEl.textContent = metaGuess.label;
  if (toggleBtn) toggleBtn.hidden = true;
  if (copyBtn) copyBtn.hidden = true;
  if (dlBtn) dlBtn.hidden = false;
  bodyEl.innerHTML = `<div class="file-viewer-state">正在加载附件信息…</div>`;

  const reqToken = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  state.filePreview = {
    reqToken,
    threadId: cleanThreadId,
    path: localPath,
    name: displayName,
    lineAnchor: finalLine,
    rawUrl,
    downloadUrl,
    meta: null,
    mode: "preview",
    htmlFullContent: "",
  };
  modal.hidden = false;

  try {
    const refWithLine = finalLine ? `${localPath}#L${finalLine}` : localPath;
    const res = await apiGet(`/api/thread/file?threadId=${qThread}&path=${encodeURIComponent(refWithLine)}`);
    if (!state.filePreview || state.filePreview.reqToken !== reqToken) return;
    const meta = {
      ...res,
      startLine: Number(res?.startLine) || finalLine || null,
      endLine: Number(res?.endLine) || finalLine || null,
    };
    state.filePreview.meta = meta;
    state.filePreview.name = meta.name || displayName;
    if (titleEl) titleEl.textContent = state.filePreview.name;
    if (subEl) {
      if (meta.kind === "directory" || meta.isDirectory) {
        subEl.textContent = `文件夹 · 共 ${Number(meta.entryCount) || 0} 项`;
      } else {
        const parts = [
          getFileTypeMeta(meta.name || localPath).label,
          formatAttachBytes(meta.size || 0),
          meta.lineCount ? `${meta.lineCount} 行` : "",
        ].filter(Boolean);
        subEl.textContent = parts.join(" · ");
      }
    }
    renderFilePreviewBody();
  } catch (err) {
    if (!state.filePreview || state.filePreview.reqToken !== reqToken) return;
    if (dlBtn) dlBtn.hidden = true;
    bodyEl.innerHTML = `
      <div class="file-viewer-state">
        <div>无法读取该附件</div>
        <div style="font-size:12.5px;opacity:0.8;max-width:300px">${escapeHtml(err?.message || "文件不存在或不在当前会话可访问范围内")}</div>
      </div>
    `;
  }
}

function closeFilePreviewModal() {
  const modal = $("filePreviewModal");
  const bodyEl = $("filePreviewBody");
  if (modal) modal.hidden = true;
  if (bodyEl) bodyEl.innerHTML = "";
  state.filePreview = null;
}

/* 判断一行文本是否属于已被下方卡片替代的纯图片或纯附件链接行 */
function isMobileUnpreviewableLine(line, promotedPaths = null) {
  const t = String(line || "").trim();
  if (!t) return false;
  const withoutBullet = t.replace(/^(?:[-*+•]|\d+[.)])\s+/, "").trim();
  const unwrapped = withoutBullet
    .replace(/^(?:\*\*|__)(.+)(?:\*\*|__)$/, "$1")
    .trim()
    .replace(/[\s（(]+\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)[\s）)]*$/i, "")
    .trim();

  // 1. 整行是纯 Markdown 图片标签（下方媒体卡片已直接预览，无需再留一行文字占位）
  const imgMatch = unwrapped.match(/^!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:\([^()\n]*\)|(?!\]\()[^()\n])+?))(?:\s+"[^"\n]*")?\s*\)$/);
  if (imgMatch && isPlausibleMdLinkTarget(imgMatch[1] || imgMatch[2] || "", { fromAngle: Boolean(imgMatch[1]) })) {
    return true;
  }

  if (!promotedPaths || promotedPaths.size === 0) return false;

  const isPromotedTarget = (rawTarget) => {
    const { cleanTarget, lineAnchor } = splitLocalFileAnchor(rawTarget);
    if (!cleanTarget || lineAnchor) return false;
    const localPath = normalizeLocalMediaPath(cleanTarget);
    if (!localPath) return false;
    return promotedPaths.has(localPath.replace(/\\/g, "/").toLowerCase());
  };

  // 2. 整行是纯 Markdown 本地文件链接，且下方已有对应附件卡片（避免正文与底部附件卡双重重复）
  const linkMatch = unwrapped.match(/^\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:\([^()\n]*\)|(?!\]\()[^()\n])+?))(?:\s+"[^"\n]*")?\s*\)$/);
  if (linkMatch) {
    const target = String(linkMatch[1] || linkMatch[2] || "").trim();
    if (isPlausibleMdLinkTarget(target, { fromAngle: Boolean(linkMatch[1]) }) && isPromotedTarget(target)) {
      return true;
    }
  }

  // 3. 整行是纯 file:///... 或纯本地绝对路径（可带反引号），且下方已有对应附件卡片
  const bareTarget = unwrapped.replace(/^`([^`\n]+)`$/, "$1").trim();
  if (/^(?:file:\/\/\/|(?:\\\\\?\\)?[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var)\/)/i.test(bareTarget)) {
    if (isPromotedTarget(bareTarget)) return true;
  }

  return false;
}

/* Claude 手机端风格 GFM Markdown 渲染器（表格/卡片双视图、分割线、嵌套列表、任务清单、引用、Alerts、代码块折叠、安全过滤本地路径） */
const MD_FILE_CHIP_SVG = `<svg class="md-file-chip-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z"/><path d="M9.5 2v3.5H13"/></svg>`;
const MD_FOLDER_CHIP_SVG = `<svg class="md-file-chip-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.4 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z"/></svg>`;
const MD_COPY_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6"/></svg>`;
const MD_CHECK_ICON_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.6 11.5 12.5 4.5"/></svg>`;
const MD_CARD_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.5" width="11.6" height="4.4" rx="1.3"/><rect x="2.2" y="9.1" width="11.6" height="4.4" rx="1.3"/></svg>`;
const MD_TABLE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.5"/><line x1="2.2" y1="6.3" x2="13.8" y2="6.3"/><line x1="6.4" y1="6.3" x2="6.4" y2="13.2"/></svg>`;

const MD_LIST_START_RE = /^(\s*)(?:([-*+•])|(\d+)[.)])\s+(.*)$/;
const MD_HR_RE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const MD_HEADING_RE = /^\s*(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const MD_FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^\n]*)$/;

const MD_ALERT_META = {
  note: { label: "说明", cls: "is-note" },
  tip: { label: "建议", cls: "is-tip" },
  important: { label: "重要", cls: "is-important" },
  warning: { label: "注意", cls: "is-warning" },
  caution: { label: "警告", cls: "is-caution" },
};

const WBR_SENTINEL = "\u0001WBR\u0001";

function insertCodeSoftBreakSentinels(rawText) {
  let out = String(rawText ?? "");
  if (!out || out.length < 4) return out;
  // 1. 协议分隔符 :// 后允许断行（不拆开 : 与 //）
  out = out.replace(/:\/\//g, `://${WBR_SENTINEL}`);
  // 2. 路径/URL/参数分隔符后允许断行（排除 // 与 \\）
  out = out.replace(/(^|[^:])\/(?!\/)/g, `$1/${WBR_SENTINEL}`);
  out = out.replace(/(^|[^\\])\\(?!\\)/g, `$1\\${WBR_SENTINEL}`);
  out = out.replace(/([=?&;+|])(?=\S)/g, `$1${WBR_SENTINEL}`);
  out = out.replace(/([^\s:]):(?=[^\s/:])/g, `$1:${WBR_SENTINEL}`);
  // 3. 扩展名与域名点号前允许断行（如 mobile.js、litter.catbox.moe；跳过省略号 ... 与小数点 26.24）
  out = out.replace(/([A-Za-z0-9_\-\u4e00-\u9fff])\.(?=[A-Za-z])/g, `$1${WBR_SENTINEL}.`);
  // 4. 仅在较长 ASCII/数字标识符的 _ 与 - 后插入断行点（不拆短中文字段如 内部底稿_无水印）
  out = out.replace(/[A-Za-z0-9][A-Za-z0-9_.\-]{9,}/g, (seg) => (
    seg.replace(/([A-Za-z0-9])([_-])(?=[A-Za-z0-9])/g, `$1$2${WBR_SENTINEL}`)
  ));
  // 5. 较长驼峰标识符（>= 12 字符）在大小写边界插入软断点
  out = out.replace(/[A-Za-z][A-Za-z0-9]{11,}/g, (ident) => (
    ident
      .replace(/([a-z0-9])([A-Z])/g, `$1${WBR_SENTINEL}$2`)
      .replace(/([A-Z]+)([A-Z][a-z])/g, `$1${WBR_SENTINEL}$2`)
  ));
  out = out.replace(/(?:\u0001WBR\u0001){2,}/g, WBR_SENTINEL);
  out = out.replace(/^\u0001WBR\u0001|\u0001WBR\u0001$/g, "");
  return out;
}

function hasLongUnbrokenToken(rawText, minLen = 14) {
  const s = String(rawText ?? "");
  if (s.length < minLen) return false;
  const marked = insertCodeSoftBreakSentinels(s);
  return marked
    .split(WBR_SENTINEL)
    .some((seg) => seg.split(/\s+/).some((part) => /^[A-Za-z0-9]+$/.test(part) && part.length >= minLen));
}

function formatBreakableCodeHtml(rawText) {
  const marked = insertCodeSoftBreakSentinels(rawText);
  return escapeHtml(marked).replace(/\u0001WBR\u0001/g, "<wbr>");
}

function insertProseSoftBreaks(htmlChunk) {
  const src = String(htmlChunk ?? "");
  if (!src) return src;
  return src
    .split(/(<[^>]+>|\u0000MDT\d+\u0000)/g)
    .map((part) => {
      if (!part || part.startsWith("<") || part.startsWith("\u0000MDT")) return part;
      let next = part.replace(/([A-Za-z0-9\u4e00-\u9fff])\/(?=[A-Za-z0-9.\u4e00-\u9fff])/g, "$1/<wbr>");
      next = next.replace(/[A-Za-z0-9][A-Za-z0-9_.\-]{13,}/g, (tok) => (
        tok
          .replace(/([A-Za-z0-9])([_-])(?=[A-Za-z0-9])/g, "$1$2<wbr>")
          .replace(/([A-Za-z0-9_-])\.(?=[A-Za-z])/g, "$1<wbr>.")
      ));
      return next;
    })
    .join("");
}

function renderMdFileChip(label, rawTarget = "", { isDir = false, promotedPaths = null } = {}) {
  const text = String(label || "").trim();
  if (!text) return "";
  const { cleanTarget, lineAnchor } = splitLocalFileAnchor(rawTarget);
  const localPath = cleanTarget && !/^(?:https?:|mailto:|tel:|data:|javascript:|#)/i.test(cleanTarget)
    ? normalizeLocalMediaPath(cleanTarget)
    : "";
  const dirMode = Boolean(isDir || (localPath && (/[\\/]$/.test(cleanTarget) || !isLikelyLocalFileRef(cleanTarget))));
  const isCardRef = Boolean(
    !dirMode
    && !lineAnchor
    && localPath
    && promotedPaths
    && promotedPaths.has(localPath.replace(/\\/g, "/").toLowerCase()),
  );
  const iconSvg = dirMode ? MD_FOLDER_CHIP_SVG : MD_FILE_CHIP_SVG;
  const extraCls = `${dirMode ? " is-dir" : ""}${isCardRef ? " is-card-ref" : ""}`;
  const labelHtml = formatBreakableCodeHtml(text);
  if (localPath && !BLOCKED_LOCAL_FILE_RE.test(localPath)) {
    const fileName = shortenLocalPathLabel(localPath) || text;
    const hint = dirMode ? `浏览文件夹 ${fileName}` : `预览或下载 ${fileName}`;
    return `<span role="button" tabindex="0" class="md-file-chip is-clickable${extraCls}" data-file-preview-path="${escapeHtml(localPath)}" data-file-preview-name="${escapeHtml(fileName)}"${lineAnchor ? ` data-file-preview-line="${lineAnchor}"` : ""} title="${escapeHtml(hint)}">${iconSvg}<span>${labelHtml}</span></span>`;
  }
  return `<span class="md-file-chip${extraCls}">${iconSvg}<span>${labelHtml}</span></span>`;
}

function applyInlineEmphasis(escaped) {
  let out = String(escaped || "");
  out = out.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<strong><em>$1</em></strong>");
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, "$1<strong>$2</strong>");
  out = out.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, (full, inner) => {
    if (!inner || /^\s|\s$/.test(inner)) return full;
    return `<em>${inner}</em>`;
  });
  out = out.replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, (full, pre, inner) => {
    if (!inner || /^\s|\s$/.test(inner)) return full;
    return `${pre}<em>${inner}</em>`;
  });
  return out;
}

function renderInlineMarkdown(text, opts = {}) {
  const promotedPaths = opts && opts.promotedPaths instanceof Set ? opts.promotedPaths : null;
  let raw = String(text ?? "");
  if (!raw) return "";
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000MDT${idx}\u0000`;
  };

  // 1. 先保护行内代码 `...`，防止内部链接/星号/下划线被误解析，并注入语义软断点
  raw = raw.replace(/`([^`\n]+)`/g, (_, code) => {
    const trimmed = code.trim();
    const isLongWinPath = /^(?:\\\\\?\\)?[A-Za-z]:[\\/][^\r\n]+/.test(trimmed) && !/\s--?[A-Za-z]/.test(trimmed) && trimmed.length > 28;
    const isLongUnixPath = /^\/(?:Users|home|opt|var|etc)\/[^\r\n]+/.test(trimmed) && !/\s--?[A-Za-z]/.test(trimmed) && trimmed.length > 28;
    const display = (isLongWinPath || isLongUnixPath) ? shortenLocalPathLabel(trimmed) : code;
    const breakCls = hasLongUnbrokenToken(display, 14) ? ' class="is-breakable"' : "";
    return stash(`<code${breakCls}>${formatBreakableCodeHtml(display)}</code>`);
  });

  // 2 & 3. Markdown 图片与链接：图片移除（下方卡片直接预览）；http(s) 保留外链；本地文件/文件夹转为可点击胶囊（支持含空格与括号路径）
  raw = raw.replace(MD_LINK_RE, (full, bang, label, angleTarget, plainTarget) => {
    const target = String(angleTarget || plainTarget || "").trim();
    if (!isPlausibleMdLinkTarget(target, { fromAngle: Boolean(angleTarget) })) {
      return full;
    }
    if (bang === "!") {
      return "";
    }
    const rawLabel = String(label || "").trim();
    if (/^https?:\/\//i.test(target)) {
      const urlLikeLabel = !rawLabel || /^https?:\/\//i.test(rawLabel);
      const labelHtml = urlLikeLabel
        ? formatBreakableCodeHtml(rawLabel || target)
        : applyInlineEmphasis(escapeHtml(rawLabel))
          .replace(/\u0000MDT(\d+)\u0000/g, (__, idx) => tokens[Number(idx)] || "");
      const linkCls = urlLikeLabel && hasLongUnbrokenToken(rawLabel || target, 16) ? "md-link is-breakable" : "md-link";
      return stash(`<a class="${linkCls}" href="${escapeHtml(target)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`);
    }
    if (/^(?:javascript|vbscript):/i.test(target)) {
      return rawLabel ? escapeHtml(rawLabel) : "";
    }
    const unwrappedLabel = rawLabel.replace(/\u0000MDT(\d+)\u0000/g, (__, idx) => (
      String(tokens[Number(idx)] || "").replace(/<[^>]+>/g, "")
    )).trim();
    const isDirActionLabel = /^(?:打开|查看|定位|进入|浏览).*(?:目录|文件夹|路径|本地|资源管理器)$/.test(unwrappedLabel);
    const isDirTarget = !isLikelyLocalFileRef(target) && (/^file:\/\//i.test(target) || /^[A-Za-z]:[\\/]|^\/(?:Users|home|var|tmp|opt|etc)\/|^\.{1,2}[\\/]|[\\/]$/.test(target));
    const display = isDirActionLabel
      ? (shortenLocalPathLabel(target) || unwrappedLabel)
      : (/^[A-Za-z]:[\\/]|^\/(?:Users|home|var|tmp)\//i.test(unwrappedLabel)
        ? shortenLocalPathLabel(unwrappedLabel)
        : (unwrappedLabel || shortenLocalPathLabel(target)));
    return display ? stash(renderMdFileChip(display, target, { isDir: isDirActionLabel || isDirTarget, promotedPaths })) : "";
  });

  // 4. 处理裸露的 file:///... 本地链接（图片/视频/音频下方已有卡片，其余文件/目录转为可点击胶囊，支持含空格文件名）
  const replaceBareFileUri = (m) => {
    if (MEDIA_EXT_RE.test(m.split(/[?#]/)[0])) return "";
    return stash(renderMdFileChip(shortenLocalPathLabel(m), m, { promotedPaths }));
  };
  raw = raw.replace(BARE_FILE_URI_WITH_EXT_RE, replaceBareFileUri);
  raw = raw.replace(BARE_FILE_URI_RE, replaceBareFileUri);

  // 5. 自动识别裸露的 https:// / http:// 链接（智能剥离尾部标点）
  raw = raw.replace(/https?:\/\/[^\s<>"{}|\\^`[\]（）【】《》，。；！？、]+/gi, (rawMatch) => {
    let url = rawMatch;
    let suffix = "";
    while (url.length > 8) {
      const last = url[url.length - 1];
      if (/[.,;:!?]/.test(last)) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")" && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
        suffix = ")" + suffix;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (url.length <= 8) return rawMatch;
    const linkCls = hasLongUnbrokenToken(url, 16) ? "md-link is-breakable" : "md-link";
    return stash(`<a class="${linkCls}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${formatBreakableCodeHtml(url)}</a>`) + suffix;
  });

  // 6. 缩短正文里残留的冗长 Windows 绝对路径（点击可直接预览/下载）
  raw = raw.replace(/(?<![A-Za-z])(?:[A-Za-z]:(?:\\|\/)[^\s,，。；;：:()（）<>「」"']+)/g, (m) => (
    m.length > 28 ? stash(renderMdFileChip(shortenLocalPathLabel(m), m, { promotedPaths })) : m
  ));

  let out = insertProseSoftBreaks(applyInlineEmphasis(escapeHtml(raw)));
  out = out.replace(/\u0000MDT(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
  return out.trim();
}

function splitMdTableCells(line) {
  let s = String(line || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "\\" && !inCode && i + 1 < s.length && s[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isFullMdPipeRow(line) {
  return /^\s*\|.+\|\s*$/.test(String(line || ""));
}

function parseMdTableAlignments(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed.includes("|")) return null;
  const cells = splitMdTableCells(trimmed);
  const minCells = isFullMdPipeRow(trimmed) ? 1 : 2;
  if (cells.length < minCells) return null;
  const alignments = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else if (cell.startsWith(":")) alignments.push("left");
    else alignments.push("");
  }
  return alignments;
}

function stripMdForWidth(raw) {
  return String(raw || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();
}

function visualTextUnits(text) {
  let units = 0;
  for (const ch of String(text || "")) {
    units += ch.charCodeAt(0) > 255 ? 2 : 1;
  }
  return units;
}

function classifyTableColumnClasses(headerCells, bodyRows, colCount) {
  const classes = [];
  for (let c = 0; c < colCount; c += 1) {
    let maxUnits = visualTextUnits(stripMdForWidth(headerCells?.[c] || ""));
    for (const row of bodyRows) {
      const u = visualTextUnits(stripMdForWidth(row?.[c] || ""));
      if (u > maxUnits) maxUnits = u;
    }
    if (colCount <= 2) {
      classes.push(c === 0 && maxUnits <= 20 ? "col-compact" : "col-auto");
    } else if (maxUnits <= 16) {
      classes.push("col-compact");
    } else if (maxUnits <= 34) {
      classes.push("col-medium");
    } else {
      classes.push("col-wide");
    }
  }
  return classes;
}

function renderMdTableHtml({ headerCells = null, bodyRows = [], alignments = [], promotedPaths = null }) {
  const colCount = Math.max(
    headerCells ? headerCells.length : 0,
    alignments.length,
    ...bodyRows.map((r) => r.length),
  );
  if (colCount <= 0) return "";
  const colClasses = classifyTableColumnClasses(headerCells, bodyRows, colCount);
  const plainHeaders = Array.from({ length: colCount }, (_, idx) => (
    stripMdForWidth(headerCells?.[idx] || `列 ${idx + 1}`) || `列 ${idx + 1}`
  ));
  const maxRowUnits = bodyRows.reduce((best, row) => {
    const sum = Array.from({ length: colCount }, (_, c) => visualTextUnits(stripMdForWidth(row?.[c] || ""))).reduce((a, b) => a + b, 0);
    return Math.max(best, sum);
  }, 0);
  const isWideTable = colCount >= 3;
  const hasCardSwitch = Boolean(headerCells && colCount >= 3 && bodyRows.length > 0);
  // 窄屏手机上，>=4 列长文对比表或超宽 3 列表默认用竖排对照卡首屏展示，零左右拖拉，一键可切回传统表格
  const defaultCardView = Boolean(
    hasCardSwitch && ((colCount >= 4 && maxRowUnits > 72) || (colCount >= 3 && maxRowUnits > 108)),
  );

  const thead = headerCells
    ? `<thead><tr>${Array.from({ length: colCount }, (_, c) => {
      const align = alignments[c] || "";
      const styleAttr = align ? ` style="text-align:${align}"` : "";
      const cls = colClasses[c] || "";
      return `<th class="${cls}"${styleAttr}>${renderInlineMarkdown(headerCells[c] || "", { promotedPaths })}</th>`;
    }).join("")}</tr></thead>`
    : "";

  const tbody = bodyRows.length
    ? `<tbody>${bodyRows.map((cells) => (
      `<tr>${Array.from({ length: colCount }, (_, c) => {
        const align = alignments[c] || "";
        const styleAttr = align ? ` style="text-align:${align}"` : "";
        const cls = colClasses[c] || "";
        const labelAttr = ` data-label="${escapeHtml(plainHeaders[c])}"`;
        return `<td class="${cls}"${labelAttr}${styleAttr}>${renderInlineMarkdown(cells[c] || "", { promotedPaths })}</td>`;
      }).join("")}</tr>`
    )).join("")}</tbody>`
    : "";

  const metaText = defaultCardView
    ? `${colCount} 项对照 · ${bodyRows.length} 条`
    : [
      `${colCount} 列`,
      bodyRows.length ? `${bodyRows.length} 行` : "",
      isWideTable ? "可左右滑动" : "",
    ].filter(Boolean).join(" · ");

  const toggleBtnHtml = hasCardSwitch
    ? `<button type="button" class="md-table-btn${defaultCardView ? " is-active" : ""}" data-toggle-table-view="1" aria-pressed="${defaultCardView ? "true" : "false"}" title="切换表格与卡片视图">${defaultCardView ? MD_TABLE_ICON_SVG : MD_CARD_ICON_SVG}<span>${defaultCardView ? "表格" : "卡片"}</span></button>`
    : "";

  const toolbarHtml = `
    <div class="md-table-bar">
      <span class="md-table-meta" data-cols="${colCount}" data-rows="${bodyRows.length}" data-wide="${isWideTable ? "1" : "0"}">${escapeHtml(metaText)}</span>
      <div class="md-table-actions">
        ${toggleBtnHtml}
        <button type="button" class="md-table-btn" data-copy-table="1" title="复制表格">${MD_COPY_ICON_SVG}<span>复制</span></button>
      </div>
    </div>`;

  const tableCls = `md-table${headerCells ? "" : " is-headless"}${isWideTable ? " is-wide" : " is-compact"}`;
  const cardCls = `md-table-card${isWideTable ? " is-wide" : ""}${defaultCardView ? " is-card-view" : ""}`;
  return `<div class="${cardCls}">${toolbarHtml}<div class="md-table-scroll"><table class="${tableCls}">${thead}${tbody}</table></div></div>`;
}

function renderMdListItemsHtml(items, promotedPaths = null) {
  if (!items.length) return "";
  const html = [];
  const stack = [];

  const openListTag = (ordered, start, isTaskList) => {
    if (ordered) return `<ol${start > 1 ? ` start="${start}"` : ""}>`;
    return isTaskList ? `<ul class="md-task-list">` : "<ul>";
  };

  for (const item of items) {
    const tag = item.ordered ? "ol" : "ul";
    const isTask = item.taskChecked !== null;
    while (stack.length > 0 && item.indent < stack[stack.length - 1].baseIndent - 1) {
      const popped = stack.pop();
      if (popped.liOpen) html.push("</li>");
      html.push(`</${popped.tag}>`);
    }

    if (stack.length === 0 || item.indent > stack[stack.length - 1].baseIndent + 1) {
      stack.push({ baseIndent: item.indent, tag, isTask, liOpen: false });
      html.push(openListTag(item.ordered, item.start, isTask));
    } else {
      const top = stack[stack.length - 1];
      if (top.liOpen) {
        html.push("</li>");
        top.liOpen = false;
      }
      if (top.tag !== tag || top.isTask !== isTask) {
        stack.pop();
        html.push(`</${top.tag}>`);
        stack.push({ baseIndent: item.indent, tag, isTask, liOpen: false });
        html.push(openListTag(item.ordered, item.start, isTask));
      }
    }

    const bodyHtml = item.lines.map((ln) => renderInlineMarkdown(ln, { promotedPaths })).filter(Boolean).join("<br />");
    if (isTask) {
      const checkedCls = item.taskChecked ? " is-checked" : "";
      html.push(
        `<li class="md-task-item${checkedCls}"><span class="md-checkbox${checkedCls}" aria-hidden="true">${item.taskChecked ? MD_CHECK_ICON_SVG : ""}</span><span class="md-task-body">${bodyHtml}</span>`,
      );
    } else {
      html.push(`<li>${bodyHtml}`);
    }
    stack[stack.length - 1].liOpen = true;
  }

  while (stack.length > 0) {
    const popped = stack.pop();
    if (popped.liOpen) html.push("</li>");
    html.push(`</${popped.tag}>`);
  }
  return html.join("");
}

function isMdBlockBoundary(lines, index, promotedPaths = null) {
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (!trimmed || isMobileUnpreviewableLine(trimmed, promotedPaths)) return true;
  if (MD_FENCE_OPEN_RE.test(line)) return true;
  if (MD_HR_RE.test(line)) return true;
  if (MD_HEADING_RE.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (MD_LIST_START_RE.test(line)) return true;
  if (/^\s*\$\$/.test(line)) return true;
  if (/^\s*<details(?:\s+open)?>\s*$/i.test(line)) return true;
  if (line.includes("|") && parseMdTableAlignments(lines[index + 1])) return true;
  if (
    isFullMdPipeRow(line)
    && splitMdTableCells(line).length >= 2
    && isFullMdPipeRow(lines[index + 1] || "")
    && splitMdTableCells(lines[index + 1] || "").length >= 2
  ) {
    return true;
  }
  return false;
}

function renderMdCodeBlockHtml(langRaw, codeRaw, { isStreaming = false } = {}) {
  const cleanCode = String(codeRaw || "").replace(/\n$/, "");
  const lineCount = cleanCode ? cleanCode.split("\n").length : 0;
  const langLabel = String(langRaw || "").trim() || "code";
  const shouldCollapse = !isStreaming && lineCount > 16;
  const hiddenLines = Math.max(0, lineCount - 8);
  const headMeta = lineCount > 1 ? `${langLabel} · ${lineCount} 行` : langLabel;

  return `<div class="code-block${shouldCollapse ? " is-collapsible is-collapsed" : ""}" data-line-count="${lineCount}">
    <div class="code-head">
      <span class="code-lang">${escapeHtml(headMeta)}</span>
      <div class="code-actions">
        ${shouldCollapse ? `<button type="button" class="code-action-btn" data-toggle-code="1" aria-expanded="false">展开</button>` : ""}
        <button type="button" class="copy-code-btn" data-copy-code="1">${MD_COPY_ICON_SVG}<span>复制</span></button>
      </div>
    </div>
    <div class="code-body">
      <pre><code>${escapeHtml(cleanCode)}</code></pre>
      ${shouldCollapse ? `<button type="button" class="code-expand-bar" data-toggle-code="1">展开全部 ${lineCount} 行${hiddenLines > 0 ? `（另有 ${hiddenLines} 行）` : ""}</button>` : ""}
    </div>
  </div>`;
}

const AGENT_INTERNAL_BLOCK_RE = /<(oai-mem-[a-z0-9_-]+|memory_citation|citation_entries|rollout_ids)\b[^>]*>[\s\S]*?<\/\1>/gi;
const AGENT_INTERNAL_INCOMPLETE_RE = /<(?:oai-mem-[a-z0-9_-]+|memory_citation|citation_entries|rollout_ids)\b[\s\S]*$/i;
const AGENT_INTERNAL_PARTIAL_OPEN_RE = /<(?:oai-mem(?:-[a-z0-9_-]*)?|memory_citation(?:[a-z0-9_-]*)?|citation_entries|rollout_ids)$/i;

function stripAgentInternalMarkup(raw, { allowIncomplete = false } = {}) {
  const normalized = String(raw || "").replace(/\r\n?/g, "\n");
  if (!normalized || !normalized.includes("<")) return normalized;
  const segments = normalized.split(/(```[\s\S]*?```)/g);
  const lastIdx = segments.length - 1;
  let changed = false;
  for (let i = 0; i < segments.length; i += 1) {
    if (i % 2 === 1) continue;
    const orig = segments[i];
    let next = orig.replace(AGENT_INTERNAL_BLOCK_RE, "\n");
    if (allowIncomplete && i === lastIdx) {
      const fenceTicks = next.match(/```/g);
      const insideUnclosedFence = Boolean(fenceTicks && fenceTicks.length % 2 === 1);
      if (!insideUnclosedFence) {
        next = next
          .replace(AGENT_INTERNAL_INCOMPLETE_RE, "\n")
          .replace(AGENT_INTERNAL_PARTIAL_OPEN_RE, "");
      }
    }
    if (next !== orig) {
      segments[i] = next;
      changed = true;
    }
  }
  if (!changed) return normalized;
  return segments.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function renderMarkdown(raw, { isStreaming = false, depth = 0, promotedPaths = null } = {}) {
  const src = stripAgentInternalMarkup(raw, { allowIncomplete: isStreaming })
    .replace(/<!--\s*GOAL_COMPLETE\s*-->/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!src) return "";

  const lines = src.split("\n");
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. 空行或已被下方附件卡片替代的纯图片/纯附件链接行
    if (!trimmed || isMobileUnpreviewableLine(trimmed, promotedPaths)) {
      i += 1;
      continue;
    }

    // 2. 围栏代码块（``` 或 ~~~，兼容流式未闭合围栏）
    const fenceMatch = line.match(MD_FENCE_OPEN_RE);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const codeLang = String(fenceMatch[2] || "").trim().split(/\s+/)[0] || "";
      const codeLines = [];
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      html.push(renderMdCodeBlockHtml(codeLang, codeLines.join("\n"), { isStreaming }));
      continue;
    }

    // 3. 块级数学公式 ($$ ... $$)
    const singleMath = line.match(/^\s*\$\$(.+?)\$\$\s*$/);
    if (singleMath) {
      html.push(`<div class="md-math-block">${escapeHtml(singleMath[1].trim())}</div>`);
      i += 1;
      continue;
    }
    if (/^\s*\$\$\s*$/.test(line)) {
      const mathLines = [];
      let closedAt = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s*\$\$\s*$/.test(lines[j])) {
          closedAt = j;
          break;
        }
        mathLines.push(lines[j]);
      }
      if (closedAt >= 0) {
        html.push(`<div class="md-math-block">${escapeHtml(mathLines.join("\n").trim())}</div>`);
        i = closedAt + 1;
        continue;
      }
    }

    // 4. 安全 <details> 折叠块
    const detailsOpen = line.match(/^\s*<details(\s+open)?>\s*$/i);
    if (detailsOpen && depth < 4) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s*<\/details>\s*$/i.test(lines[j])) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i) {
        const innerLines = lines.slice(i + 1, closeIdx);
        let summaryText = "展开详情";
        const firstNonEmpty = innerLines.findIndex((ln) => ln.trim().length > 0);
        if (firstNonEmpty >= 0) {
          const sumMatch = innerLines[firstNonEmpty].match(/^\s*<summary>([\s\S]*?)<\/summary>\s*$/i);
          if (sumMatch) {
            summaryText = sumMatch[1].trim() || "展开详情";
            innerLines.splice(firstNonEmpty, 1);
          }
        }
        const bodyHtml = renderMarkdown(innerLines.join("\n"), { isStreaming, depth: depth + 1, promotedPaths });
        const openAttr = detailsOpen[1] ? " open" : "";
        html.push(`<details class="md-details"${openAttr}><summary>${renderInlineMarkdown(summaryText, { promotedPaths })}</summary><div class="md-details-body">${bodyHtml}</div></details>`);
        i = closeIdx + 1;
        continue;
      }
    }

    // 5. 标准 GFM 表格（表头 + |---|---| 分割行 + 表体）
    const nextAligns = line.includes("|") ? parseMdTableAlignments(lines[i + 1]) : null;
    if (nextAligns) {
      const headerCells = splitMdTableCells(line);
      if (headerCells.length >= 1) {
        const bodyRows = [];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i];
          if (!rowLine.trim() || !rowLine.includes("|")) break;
          if (MD_FENCE_OPEN_RE.test(rowLine) || MD_HR_RE.test(rowLine) || MD_HEADING_RE.test(rowLine)) break;
          bodyRows.push(splitMdTableCells(rowLine));
          i += 1;
        }
        html.push(renderMdTableHtml({ headerCells, bodyRows, alignments: nextAligns, promotedPaths }));
        continue;
      }
    }

    // 6. 无表头连续管道表格（2 行以上 | a | b |）
    if (
      isFullMdPipeRow(line)
      && splitMdTableCells(line).length >= 2
      && isFullMdPipeRow(lines[i + 1] || "")
      && splitMdTableCells(lines[i + 1] || "").length >= 2
    ) {
      const rows = [];
      while (i < lines.length && isFullMdPipeRow(lines[i])) {
        const cells = splitMdTableCells(lines[i]);
        if (cells.length < 2) break;
        rows.push(cells);
        i += 1;
      }
      html.push(renderMdTableHtml({ headerCells: null, bodyRows: rows, alignments: [], promotedPaths }));
      continue;
    }

    // 7. 水平分割线（--- / *** / ___）
    if (MD_HR_RE.test(line)) {
      html.push(`<hr class="md-hr" />`);
      i += 1;
      continue;
    }

    // 8. 标题（h1 - h6）
    const headingMatch = line.match(MD_HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level}>${renderInlineMarkdown(headingMatch[2], { promotedPaths })}</h${level}>`);
      i += 1;
      continue;
    }

    // 9. 引用块 & GitHub Alerts（连续 > 行自动合并）
    if (/^\s*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const alertMatch = (quoteLines[0] || "").match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i);
      if (alertMatch && depth < 4) {
        const kind = alertMatch[1].toLowerCase();
        const meta = MD_ALERT_META[kind] || MD_ALERT_META.note;
        const rest = [
          ...(alertMatch[2] ? [alertMatch[2]] : []),
          ...quoteLines.slice(1),
        ].join("\n").trim();
        const bodyHtml = rest ? renderMarkdown(rest, { isStreaming, depth: depth + 1, promotedPaths }) : "";
        html.push(`<div class="md-alert ${meta.cls}"><div class="md-alert-title">${escapeHtml(meta.label)}</div>${bodyHtml ? `<div class="md-alert-body">${bodyHtml}</div>` : ""}</div>`);
      } else {
        const innerHtml = depth < 4
          ? renderMarkdown(quoteLines.join("\n"), { isStreaming, depth: depth + 1, promotedPaths })
          : `<p>${quoteLines.map((ln) => renderInlineMarkdown(ln, { promotedPaths })).filter(Boolean).join("<br />")}</p>`;
        if (innerHtml) html.push(`<blockquote>${innerHtml}</blockquote>`);
      }
      continue;
    }

    // 10. 列表（支持嵌套 ul/ol、起始编号、任务复选框、列表内空行与续行）
    if (MD_LIST_START_RE.test(line)) {
      const listItems = [];
      while (i < lines.length) {
        const cur = lines[i];
        const lm = cur.match(MD_LIST_START_RE);
        if (lm) {
          if (isMobileUnpreviewableLine(cur.trim(), promotedPaths)) {
            i += 1;
            continue;
          }
          const indent = lm[1].replace(/\t/g, "  ").length;
          const ordered = Boolean(lm[3]);
          const start = ordered ? Math.max(1, Number(lm[3]) || 1) : 1;
          let itemText = lm[4];
          let taskChecked = null;
          const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
          if (taskMatch) {
            taskChecked = taskMatch[1].toLowerCase() === "x";
            itemText = taskMatch[2];
          }
          listItems.push({ indent, ordered, start, taskChecked, lines: [itemText] });
          i += 1;
          continue;
        }
        if (!cur.trim()) {
          if (i + 1 < lines.length && MD_LIST_START_RE.test(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        if (listItems.length > 0 && /^\s{2,}\S/.test(cur) && !isMdBlockBoundary(lines, i, promotedPaths)) {
          listItems[listItems.length - 1].lines.push(cur.trim());
          i += 1;
          continue;
        }
        break;
      }
      if (listItems.length) html.push(renderMdListItemsHtml(listItems, promotedPaths));
      continue;
    }

    // 11. 普通段落（合并连续文本行）
    const paraLines = [];
    while (i < lines.length && !isMdBlockBoundary(lines, i, promotedPaths)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length) {
      const rendered = paraLines.map((ln) => renderInlineMarkdown(ln, { promotedPaths })).filter(Boolean);
      if (rendered.length) html.push(`<p>${rendered.join("<br />")}</p>`);
    } else {
      const single = renderInlineMarkdown(lines[i], { promotedPaths });
      if (single) html.push(`<p>${single}</p>`);
      i += 1;
    }
  }

  return html.join("");
}

function extractUserMessageParts(item, threadId) {
  const texts = [];
  const media = [];
  if (!item) return { text: "", media };
  if (typeof item.text === "string" && item.text.trim()) {
    texts.push(item.text.trim());
  }
  const content = item.content;
  if (typeof content === "string" && content.trim()) {
    texts.push(content.trim());
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (part?.type === "text" && part.text) {
        texts.push(String(part.text));
      } else if (part?.type === "image" || part?.type === "localImage" || part?.type === "input_image") {
        const ref = part.path || part.url || part.image_url?.url || part.image_url || "";
        const built = buildMediaUrls(ref, threadId);
        if (built) media.push(built);
      } else if (part?.type === "localFile" && part.path) {
        const built = buildMediaUrls(part.path, threadId, { name: part.name || "" });
        if (built) media.push(built);
      }
    }
  }
  const rawJoined = texts.join("\n").trim();
  const seen = new Set(media.map((m) => m.key || m.previewUrl));
  const cleanUserLines = [];
  for (const line of rawJoined.split(/\r?\n/)) {
    const um = line.trim().match(UPLOAD_NOTE_LINE_RE);
    if (um) {
      const built = buildMediaUrls(um[3].trim(), threadId, {
        name: um[1].trim(),
        sizeLabel: um[2].trim(),
      });
      if (built) {
        const k = built.key || built.previewUrl;
        if (!seen.has(k)) {
          seen.add(k);
          media.push(built);
        }
        continue;
      }
    }
    cleanUserLines.push(line);
  }
  const joined = cleanUserLines.join("\n").trim();
  const inlineMedia = extractMediaFromText(joined, threadId);
  for (const m of inlineMedia) {
    const k = m.key || m.previewUrl;
    if (!seen.has(k)) {
      seen.add(k);
      media.push(m);
    }
  }
  return { text: joined, media };
}

function summarizeCommand(rawCmd) {
  const single = String(rawCmd || "").replace(/\s+/g, " ").trim();
  if (!single) return "执行命令";
  const stripped = single.replace(/^.*?(?:pwsh|powershell|cmd|bash|sh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*/i, "").trim();
  const display = stripped || single;
  return display.length > 42 ? `${display.slice(0, 42)}…` : display;
}

function shortFileTarget(rawPath) {
  let clean = String(rawPath || "").trim();
  if (!clean) return "";
  clean = clean.replace(/^file:\/+/i, "").replace(/^\/+(?=[A-Za-z]:[\\/])/, "").replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/[\\/]+$/, "");
  try {
    clean = decodeURIComponent(clean);
  } catch {}
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return "";
  const base = parts[parts.length - 1];
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  if (parent && parent.length <= 16 && (parent.length + base.length) <= 32) {
    return `${parent}/${base}`;
  }
  return base.length > 34 ? `${base.slice(0, 34)}…` : base;
}

function cleanToolDisplayName(rawName) {
  const s = String(rawName || "").trim();
  if (!s) return "Tool";
  if (/^(?:update_steps|todowrite|todo_write|update_plan|task_plan)$/i.test(s)) return "Plan";
  if (/^read_file$|^view_file$|^view_code_item$/i.test(s)) return "Read";
  if (/^edit_file$|^write_file$|^replace_file_content$|^multi_replace_file_content$|apply_edits$/i.test(s)) return "Edit";
  if (/batch_search$|^grep_search$|^find_by_name$|^search_web$|quick_outline$|read_slices$/i.test(s)) return "Search";
  if (/^run_command$|run_checks$/i.test(s)) return "Bash";
  const stripped = s.replace(/^mcp_[a-z0-9_-]+?_(?:fast_)?/i, "").replace(/_/g, " ").trim();
  return stripped.length > 22 ? `${stripped.slice(0, 22)}…` : (stripped || s);
}

function isPlanToolName(rawName) {
  return /^(?:update_steps|todowrite|todo_write|update_plan|task_plan|plan)$/i.test(String(rawName || "").trim());
}

function normalizePlanStatus(raw) {
  const s = String(raw || "pending").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "done" || s === "completed" || s === "complete" || s === "finished" || s === "success") return "done";
  if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active" || s === "working" || s === "doing") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
}

function normalizePlanEntries(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const entry of rawList) {
    if (!entry) continue;
    if (typeof entry === "string") {
      const title = entry.trim();
      if (title) out.push({ title, status: "pending" });
      continue;
    }
    if (typeof entry !== "object") continue;
    const title = String(
      entry.title
      || entry.content
      || entry.step
      || entry.activeForm
      || entry.text
      || entry.label
      || ""
    ).replace(/\s+/g, " ").trim();
    if (!title) continue;
    out.push({
      title,
      status: normalizePlanStatus(entry.status || entry.state),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function extractTruncatedPlanStepsFromText(rawStr) {
  const s = String(rawStr || "");
  if (!s || !/(?:title|content|step|status)/i.test(s)) return [];
  // 还原双重转义的 JSON 字符串（例如 Antigravity transcript 中 args.steps 为字符串再被 compact 截断）
  const unescaped = s.replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
  const out = [];
  const objRe = /\{[^{}]*\}/g;
  let m;
  while ((m = objRe.exec(unescaped)) !== null) {
    const chunk = m[0];
    let parsed = null;
    try {
      parsed = JSON.parse(chunk);
    } catch {
      const tMatch = chunk.match(/"(?:title|content|step|text)"\s*:\s*"([^"]+)"/i);
      const sMatch = chunk.match(/"(?:status|state)"\s*:\s*"([^"]+)"/i);
      if (tMatch) parsed = { title: tMatch[1], status: sMatch ? sMatch[1] : "pending" };
    }
    if (parsed && typeof parsed === "object") {
      const title = String(parsed.title || parsed.content || parsed.step || parsed.text || "").replace(/\s+/g, " ").trim();
      if (title) {
        out.push({
          title,
          status: normalizePlanStatus(parsed.status || parsed.state),
        });
      }
    }
    if (out.length >= 20) break;
  }
  return out;
}

function extractPlanStepsFromPayload(raw, depth = 0) {
  if (!raw || depth > 3) return [];
  if (Array.isArray(raw)) return normalizePlanEntries(raw);
  if (typeof raw === "string") {
    const parsed = parseMaybeJson(raw);
    if (parsed) {
      const res = extractPlanStepsFromPayload(parsed, depth + 1);
      if (res.length) return res;
    }
    return extractTruncatedPlanStepsFromText(raw);
  }
  if (typeof raw === "object") {
    const candidates = [raw.steps, raw.todos, raw.plan, raw.entries, raw.items, raw.update?.entries, raw.arguments, raw.input];
    for (const c of candidates) {
      if (!c) continue;
      const res = extractPlanStepsFromPayload(c, depth + 1);
      if (res.length) return res;
    }
  }
  return [];
}

function summarizePlanSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const total = list.length;
  const done = list.filter((s) => s.status === "done").length;
  const skipped = list.filter((s) => s.status === "skipped").length;
  const failed = list.filter((s) => s.status === "failed").length;
  const current = list.find((s) => s.status === "in_progress") || null;
  const nextPending = list.find((s) => s.status === "pending") || null;
  const allDone = total > 0 && (done + skipped) === total;
  const pct = total > 0 ? Math.round(((done + skipped) / total) * 100) : 0;
  return { total, done, skipped, failed, current, nextPending, allDone, pct };
}

function planStepsSignature(steps) {
  if (!Array.isArray(steps) || !steps.length) return "";
  return steps.map((s) => `${s.status}:${s.title}`).join("|");
}

function extractLatestPlanFromThread(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  if (!turns.length) return null;
  const lastTurnIdx = turns.length - 1;
  const startIdx = Math.max(0, lastTurnIdx - 2);
  for (let ti = lastTurnIdx; ti >= startIdx; ti -= 1) {
    const turn = turns[ti];
    const items = Array.isArray(turn?.items) ? turn.items : [];
    for (let ii = items.length - 1; ii >= 0; ii -= 1) {
      const it = items[ii];
      if (!it || typeof it !== "object") continue;
      const t = String(it.type || "");
      const toolName = String(it.tool || it.name || it.toolName || "");
      if (t === "plan" || ((t === "mcpToolCall" || t === "toolCall" || t === "toolUse") && isPlanToolName(toolName))) {
        const steps = extractPlanStepsFromPayload(it.arguments ?? it.steps ?? it.entries ?? it.plan ?? it.todos ?? it.input);
        if (steps.length) {
          return {
            steps,
            turnId: turn.id || "",
            isLatestTurn: ti === lastTurnIdx,
            source: "history",
          };
        }
      }
    }
  }
  return null;
}

function updateLivePlanForThread(threadId, rawPayload, turnId = "") {
  if (!threadId) return false;
  const steps = extractPlanStepsFromPayload(rawPayload);
  if (!steps.length) return false;
  state.livePlanByThread.set(threadId, {
    steps,
    turnId: turnId || "",
    updatedAt: Date.now(),
    isLatestTurn: true,
    source: "live",
  });
  return true;
}

function getActiveThreadPlan() {
  const t = state.activeThread;
  if (!t || !state.activeThreadId) return null;
  const running = isThreadRunning(t);
  const livePlan = state.livePlanByThread.get(t.id) || null;
  const histPlan = extractLatestPlanFromThread(t);

  let chosen = null;
  if (livePlan?.steps?.length) {
    if (!running && histPlan?.steps?.length && histPlan.isLatestTurn) {
      // 回合结束后优先信任落盘后的完整历史状态（防止错过最后一次 done 推送）
      const histSum = summarizePlanSteps(histPlan.steps);
      const liveSum = summarizePlanSteps(livePlan.steps);
      chosen = histSum.done >= liveSum.done ? histPlan : livePlan;
    } else {
      chosen = livePlan;
    }
  } else if (histPlan?.steps?.length) {
    chosen = histPlan;
  }

  if (!chosen || !chosen.steps?.length) return null;
  const sum = summarizePlanSteps(chosen.steps);
  // 早期历史轮次的旧任务编排在当前空闲时不再常驻吸底遮挡新对话
  if (!chosen.isLatestTurn && !running) return null;
  return { ...chosen, summary: sum, running };
}

function renderClaudePlanIconHtml(status) {
  if (status === "done") {
    return `<span class="task-plan-icon is-done" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" fill="currentColor"/><path d="M5.2 8.2L7.1 10.1L10.9 6.1" stroke="#fff" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
  }
  if (status === "in_progress") {
    return `<span class="task-plan-icon is-run" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.6"/><path class="cc-plan-spinner" d="M8 2.2A5.8 5.8 0 0 1 13.8 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg></span>`;
  }
  if (status === "failed") {
    return `<span class="task-plan-icon is-fail" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" fill="currentColor"/><path d="M5.7 5.7L10.3 10.3M10.3 5.7L5.7 10.3" stroke="#fff" stroke-width="1.55" stroke-linecap="round"/></svg></span>`;
  }
  if (status === "skipped") {
    return `<span class="task-plan-icon is-skip" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2.5 2.2"/><path d="M5.5 8H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></span>`;
  }
  return `<span class="task-plan-icon is-pending" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.45"/></svg></span>`;
}

function renderTaskPlanChecklistHtml(steps, { compact = false, running = true } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return "";
  return `
    <ul class="${compact ? "cc-plan-inline-list" : "task-plan-list"}">
      ${list.map((s) => {
        const rawSt = s.status || "pending";
        const st = (!running && rawSt === "in_progress") ? "pending" : rawSt;
        return `
          <li class="task-plan-row is-${st}">
            ${renderClaudePlanIconHtml(st)}
            <span class="task-plan-text">${escapeHtml(s.title)}</span>
          </li>
        `;
      }).join("")}
    </ul>
  `;
}

function resolveTaskPlanExpanded(summary, running) {
  if (typeof state.planDockExpanded === "boolean") return state.planDockExpanded;
  return Boolean(running && !summary.allDone);
}

function renderTaskPlanDock() {
  const dock = $("taskPlanDock");
  if (!dock) return;
  if (!state.activeThreadId || (state.loadingThreadId && state.loadingThreadId === state.activeThreadId)) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }
  const plan = getActiveThreadPlan();
  if (!plan) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }
  const { steps, summary, running } = plan;
  const sig = `${state.activeThreadId}::${planStepsSignature(steps)}`;
  if (!running && state.planDockDismissedSig === sig) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }

  const expanded = resolveTaskPlanExpanded(summary, running);
  let leadStatus = "pending";
  let headline = "";
  if (summary.allDone) {
    leadStatus = "done";
    headline = expanded ? "任务清单" : `已完成全部 ${summary.total} 项任务`;
  } else if (summary.current) {
    leadStatus = running ? "in_progress" : (summary.failed > 0 ? "failed" : "pending");
    headline = expanded ? "任务清单" : (running ? summary.current.title : `本轮已结束 · ${summary.current.title}`);
  } else if (summary.failed > 0 && !running) {
    leadStatus = "failed";
    headline = expanded ? "任务清单" : `任务受阻（${summary.done}/${summary.total}）`;
  } else if (summary.nextPending) {
    leadStatus = running ? "in_progress" : "pending";
    headline = expanded ? "任务清单" : (running ? summary.nextPending.title : `本轮已结束 · ${summary.nextPending.title}`);
  } else {
    headline = "任务清单";
  }

  dock.hidden = false;
  dock.innerHTML = `
    <div class="task-plan-card ${expanded ? "is-expanded" : ""} ${summary.allDone ? "is-all-done" : ""}" data-plan-sig="${escapeHtml(sig)}">
      <div class="task-plan-bar" data-plan-toggle="1" role="button" tabindex="0" aria-expanded="${expanded ? "true" : "false"}">
        ${renderClaudePlanIconHtml(leadStatus)}
        <span class="task-plan-headline">${escapeHtml(headline)}</span>
        <span class="task-plan-count">${summary.done}/${summary.total}</span>
        ${!running ? `<button type="button" class="task-plan-dismiss" data-plan-dismiss="${escapeHtml(sig)}" aria-label="收起任务清单"><svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7"/></svg></button>` : ""}
        <span class="task-plan-chevron" aria-hidden="true"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 9.8L8 6.3L11.5 9.8"/></svg></span>
      </div>
      ${expanded ? `<div class="task-plan-body">${renderTaskPlanChecklistHtml(steps, { running })}</div>` : ""}
    </div>
  `;
}

function formatLivePhaseLabel(rawPhase, provider = "") {
  let text = String(rawPhase || "").replace(/\s+/g, " ").trim();
  if (!text) return provider ? `${providerName(provider)} 正在处理…` : "正在处理…";

  // 去掉前缀引擎名以便统一提取动作（如 "Antigravity · File /C:/.../mobile.js"）
  const stripped = text.replace(/^(?:Antigravity|Codex|DeepSeek)\s*[·:\-]\s*/i, "").trim();

  // 0. 统一纯思考类阶段文案，避免 SSE（"Antigravity 思考中…"）与轮询（"正在思考分析…"）来回跳动
  const thinkingMatch = stripped.match(/^(?:(Antigravity|Codex|DeepSeek)\s*)?(?:正在)?(?:思考中|思考分析|思考下一步|思考与规划|思考|thinking|reasoning)[….\s]*$/i);
  if (thinkingMatch) {
    const labelProvider = provider ? providerName(provider) : (thinkingMatch[1] || "");
    return labelProvider ? `${labelProvider} 思考中…` : "思考中…";
  }

  // 1. 识别 "File /C:/..." 或 "Read /C:/..." 等 ACP 文件事件
  const fileActMatch = stripped.match(/^(?:File|Read|View|Open|Inspect)\s*[·:\-]?\s*(.+)$/i);
  if (fileActMatch) {
    const rawTarget = fileActMatch[1].replace(/^[·:\-\s]+/, "").trim();
    const f = shortFileTarget(rawTarget);
    return f ? `Read · ${f}` : "正在查阅文件…";
  }
  const editActMatch = stripped.match(/^(?:Edit|Write|Patch|Modify|Update|Save)\s*[·:\-]?\s*(.+)$/i);
  if (editActMatch) {
    const rawTarget = editActMatch[1].replace(/^[·:\-\s]+/, "").trim();
    const f = shortFileTarget(rawTarget);
    return f ? `Edit · ${f}` : "正在修改代码…";
  }
  const bashActMatch = stripped.match(/^(?:Run|Exec|Bash|Shell|Terminal|Command|执行命令)\s*[·:\-]?\s*(.+)$/i);
  if (bashActMatch && !/^[正在]+/.test(bashActMatch[1])) {
    const rawCmd = bashActMatch[1].replace(/^[·:\-\s]+/, "").trim();
    return `Bash · ${summarizeCommand(rawCmd)}`;
  }

  // 2. 替换文本中任意裸露的绝对长路径为短文件名，彻底杜绝路径撑爆屏幕
  let compact = stripped.replace(/(?:file:\/\/\/)?(?:\/?[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|opt|etc)\/)[^\s"'<>|）\]】]+/g, (m) => shortFileTarget(m) || m);
  // 3. 缩短冗长的 mcp_* 工具名
  compact = compact.replace(/\bmcp_[a-z0-9_-]+\b/gi, (m) => cleanToolDisplayName(m));
  compact = compact.replace(/\bread_file\b/gi, "Read")
    .replace(/\bedit_file\b|\bwrite_file\b/gi, "Edit")
    .replace(/\brun_command\b/gi, "Bash")
    .replace(/\b(?:update_steps|todowrite|todo_write|update_plan)\b/gi, "Plan · 更新任务进度")
    .replace(/\s*·\s*(?:·\s*)+/g, " · ")
    .trim();

  if (compact.length > 44) {
    compact = `${compact.slice(0, 44)}…`;
  }
  return compact || `${providerName(provider)} 正在处理…`;
}

function isThinkingPhaseText(phaseText) {
  const s = String(phaseText || "").trim();
  if (!s) return true;
  return /^(?:(?:Antigravity|Codex|DeepSeek)\s*)?(?:正在)?(?:思考|处理|执行|准备|连接|启动)|thinking|reasoning/i.test(s)
    && !/(?:Read|Edit|Bash|Search|命令|修改|查阅|调用|工具|回复)/i.test(s);
}

function parseMaybeJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractReasoningTextFromItem(item) {
  if (!item || typeof item !== "object") return "";
  const summaryText = Array.isArray(item.summary)
    ? item.summary.map((s) => String(s || "").trim()).filter(Boolean).join("\n")
    : (typeof item.summary === "string" ? item.summary.trim() : "");
  if (summaryText) return summaryText;
  const contentText = Array.isArray(item.content)
    ? item.content.map((p) => (typeof p === "string" ? p : String(p?.text || ""))).map((s) => s.trim()).filter(Boolean).join("\n")
    : (typeof item.content === "string" ? item.content.trim() : "");
  if (contentText) return contentText;
  return typeof item.text === "string" ? item.text.trim() : "";
}

function extractVisualMediaFromTraceItem(item, threadId, fallbackText = "") {
  if (!item || typeof item !== "object" || !threadId) return [];
  const out = [];
  const seen = new Set();
  const pushBuilt = (built, fallbackCaption = "") => {
    if (!built || (built.kind !== "image" && built.kind !== "video")) return;
    const key = built.key || built.previewUrl;
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (!built.caption && fallbackCaption) built.caption = fallbackCaption;
    out.push(built);
  };
  const pushTarget = (target, opts = {}) => {
    const built = buildMediaUrls(target, threadId, opts);
    pushBuilt(built, opts.label || "");
  };

  if (Array.isArray(item.media)) {
    for (const m of item.media) {
      if (!m?.path) continue;
      pushTarget(m.path, { name: m.name || "", label: m.caption || "" });
    }
  }
  const type = String(item.type || "");
  if (type === "imageGeneration" || type === "ImageGeneration") {
    const saved = item.savedPath || item.saved_path || "";
    if (saved) pushTarget(saved);
  } else if (type === "imageView" || type === "ImageView") {
    const viewPath = item.path || item.file_path || item.filePath || "";
    if (viewPath) pushTarget(viewPath);
  } else if (item.result && typeof item.result === "object" && Array.isArray(item.result.content)) {
    for (const part of item.result.content) {
      if (!part || typeof part !== "object") continue;
      if ((part.type === "localImage" || part.type === "image" || part.type === "video") && (part.path || part.url)) {
        pushTarget(part.path || part.url, { name: part.name || "", label: part.name || "" });
      }
    }
  }
  if (!out.length && fallbackText && type === "reasoning") {
    for (const m of extractMediaFromText(fallbackText, threadId)) {
      if (m.kind === "image" || m.kind === "video") {
        pushBuilt(m);
      }
    }
  }
  return out.slice(0, 8);
}

function collectTurnAgentVisualKeys(items, threadId) {
  const keys = new Set();
  if (!Array.isArray(items) || !items.length || !threadId) return keys;
  for (const item of items) {
    if (item?.type !== "agentMessage") continue;
    const aText = stripAgentInternalMarkup(item.text || "", { allowIncomplete: false }).trim();
    if (!aText) continue;
    for (const m of extractMediaFromText(aText, threadId)) {
      if (m.kind !== "image" && m.kind !== "video") continue;
      if (m.key) keys.add(m.key);
      if (m.filePath) keys.add(m.filePath.replace(/\\/g, "/").toLowerCase());
    }
  }
  return keys;
}

function collectUniqueTraceVisualMedia(traces, excludeKeys = null) {
  const list = Array.isArray(traces) ? traces : [];
  const out = [];
  const seen = new Set();
  for (const tr of list) {
    if (!Array.isArray(tr?.media) || !tr.media.length) continue;
    for (const m of tr.media) {
      if (!m || (m.kind !== "image" && m.kind !== "video")) continue;
      const key = m.key || m.previewUrl;
      const fpKey = m.filePath ? m.filePath.replace(/\\/g, "/").toLowerCase() : "";
      if (!key || seen.has(key) || (fpKey && seen.has(fpKey))) continue;
      if (excludeKeys && (excludeKeys.has(key) || (fpKey && excludeKeys.has(fpKey)))) continue;
      seen.add(key);
      if (fpKey) seen.add(fpKey);
      out.push(m);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

function renderClaudeTraceMediaBlockHtml(mediaItems, { variant = "surface" } = {}) {
  const visual = (Array.isArray(mediaItems) ? mediaItems : []).filter((m) => m && (m.kind === "image" || m.kind === "video"));
  if (!visual.length) return "";
  const allImages = visual.every((m) => m.kind === "image");
  const isGrid = allImages && visual.length >= 2;
  const isInline = variant === "inline";
  const cards = visual.map((item) => {
    const safeName = escapeHtml(item.name || (item.kind === "video" ? "video" : "image"));
    const safeAlt = escapeHtml(item.name || (item.kind === "video" ? "视频" : "图片"));
    const safePrev = escapeHtml(item.previewUrl || "");
    const safeDl = escapeHtml(item.downloadUrl || item.previewUrl || "");
    if (item.kind === "video") {
      return `
        <div class="media-card is-trace-card is-video">
          <video class="media-video" controls playsinline preload="metadata" src="${safePrev}"></video>
        </div>
      `;
    }
    return `
      <div class="media-card is-trace-card is-image ${isGrid ? "is-compact" : ""}">
        <button type="button" class="media-img-btn" data-lightbox-src="${safePrev}" data-lightbox-dl="${safeDl}" data-lightbox-name="${safeName}">
          <img class="media-img" loading="lazy" src="${safePrev}" alt="${safeAlt}" />
        </button>
      </div>
    `;
  }).join("");

  const stackCls = `media-stack ${isInline ? "is-trace-inline" : "is-trace-surface"}${isGrid ? " is-grid" : ""}`;
  if (isInline) {
    return `<div class="cc-trace-inline-media"><div class="${stackCls}">${cards}</div></div>`;
  }
  return `<div class="cc-thought-media"><div class="${stackCls}">${cards}</div></div>`;
}

function buildTraceItem(item, threadId = "") {
  const type = String(item?.type || "");
  if (type === "reasoning") {
    const text = extractReasoningTextFromItem(item);
    const media = extractVisualMediaFromTraceItem(item, threadId, text);
    if (!text && !media.length) return null;
    return {
      kind: "thinking",
      verb: "Thinking",
      target: "",
      meta: "",
      status: "done",
      isFail: false,
      detail: text,
      isProse: true,
      media,
    };
  }
  if (type === "processSummary") {
    const media = extractVisualMediaFromTraceItem(item, threadId);
    const count = Number(item.totalItems) || 0;
    const detail = count > 0 ? `已折叠 ${count} 条早期过程记录` : "早期过程记录";
    if (!media.length && !count) return null;
    return {
      kind: "thinking",
      verb: "Thinking",
      target: "",
      meta: "",
      status: "done",
      isFail: Boolean(item.failedCommandCount),
      detail,
      isProse: true,
      media,
    };
  }
  if (type === "imageGeneration" || type === "ImageGeneration") {
    const saved = String(item.savedPath || item.saved_path || "").trim();
    const prompt = String(item.revisedPrompt || item.revised_prompt || "").trim();
    const rawSt = String(item.status || "").toLowerCase();
    const isFail = rawSt === "failed" || Boolean(item.failure);
    const status = isFail ? "failed" : (rawSt === "inprogress" || rawSt === "running" ? "running" : "done");
    const media = extractVisualMediaFromTraceItem(item, threadId);
    return {
      kind: "image",
      verb: "Image",
      target: shortFileTarget(saved),
      meta: "",
      status,
      isFail,
      detail: prompt || (saved ? `已生成：${saved}` : "已生成图片"),
      isProse: false,
      media,
    };
  }
  if (type === "imageView" || type === "ImageView") {
    const viewPath = String(item.path || item.file_path || item.filePath || "").trim();
    const media = extractVisualMediaFromTraceItem(item, threadId);
    if (!viewPath && !media.length) return null;
    return {
      kind: "image",
      verb: "View",
      target: shortFileTarget(viewPath),
      meta: "",
      status: "done",
      isFail: false,
      detail: viewPath || "查看画面",
      isProse: false,
      media,
    };
  }
  if (type === "commandExecution") {
    const cmd = String(item.command || "").trim();
    const out = String(item.aggregatedOutput || item.output || "").trim();
    const rawSt = String(item.status || "").toLowerCase();
    const status = rawSt === "failed" ? "failed" : (rawSt === "inprogress" || rawSt === "running" ? "running" : "done");
    const detail = [cmd ? `$ ${cmd}` : "", out].filter(Boolean).join("\n\n");
    const media = extractVisualMediaFromTraceItem(item, threadId);
    return {
      kind: "bash",
      verb: "Bash",
      target: summarizeCommand(cmd),
      meta: "",
      status,
      isFail: status === "failed",
      detail: detail || "无输出",
      isProse: false,
      media,
    };
  }
  if (type === "fileChange" || type === "patch") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes.map((c) => shortFileTarget(c.path || c.filePath || "")).filter(Boolean);
    const target = paths.length
      ? `${paths.slice(0, 2).join(", ")}${paths.length > 2 ? ` +${paths.length - 2}` : ""}`
      : shortFileTarget(item.path || item.filePath || "代码改动");
    const detail = changes.length
      ? changes.map((c) => `--- ${c.path || c.filePath || ""}\n${c.diff || c.patch || ""}`).join("\n\n")
      : String(item.diff || item.patch || item.text || "").trim();
    const isFail = String(item.status || "").toLowerCase() === "failed";
    const media = extractVisualMediaFromTraceItem(item, threadId);
    return {
      kind: "edit",
      verb: "Edit",
      target,
      meta: "",
      status: isFail ? "failed" : "done",
      isFail,
      detail: detail || "已更新文件",
      isProse: false,
      media,
    };
  }
  if (type === "plan") {
    const planSteps = extractPlanStepsFromPayload(item.steps ?? item.entries ?? item.plan ?? item.todos);
    if (!planSteps.length) return null;
    const sum = summarizePlanSteps(planSteps);
    return {
      kind: "plan",
      verb: "Plan",
      target: sum.allDone
        ? `已完成全部 ${sum.total} 步`
        : (sum.current ? sum.current.title : `规划 ${sum.total} 个步骤`),
      meta: `${sum.done}/${sum.total}`,
      status: sum.allDone ? "done" : (sum.current ? "running" : "done"),
      isFail: sum.failed > 0,
      planSteps,
      detail: "",
      isProse: false,
    };
  }
  if (type === "mcpToolCall" || type === "toolCall" || type === "toolUse") {
    const rawTool = String(item.tool || item.name || item.toolName || "Tool").trim();
    const rawSt = String(item.status || "").toLowerCase();
    const isFail = rawSt === "failed" || Boolean(item.error);
    const status = isFail ? "failed" : (rawSt === "inprogress" || rawSt === "running" ? "running" : "done");
    const argsObj = parseMaybeJson(item.arguments);
    const verb = cleanToolDisplayName(rawTool);
    let kind = "tool";
    let target = "";
    let meta = "";

    if (isPlanToolName(rawTool)) {
      const planSteps = extractPlanStepsFromPayload(item.arguments ?? item.input);
      if (planSteps.length) {
        const sum = summarizePlanSteps(planSteps);
        return {
          kind: "plan",
          verb: "Plan",
          target: sum.allDone
            ? `已完成全部 ${sum.total} 步`
            : (sum.current ? sum.current.title : `规划 ${sum.total} 个步骤`),
          meta: `${sum.done}/${sum.total}`,
          status: isFail ? "failed" : (sum.allDone ? "done" : "done"),
          isFail,
          planSteps,
          detail: "",
          isProse: false,
        };
      }
      kind = "plan";
      target = "更新任务进度";
    } else if (verb === "Read") {
      kind = "read";
      const p = argsObj?.Path || argsObj?.path || argsObj?.filePath || argsObj?.AbsolutePath || "";
      target = shortFileTarget(p) || "";
      if (argsObj?.StartLine && argsObj?.EndLine) {
        meta = `L${argsObj.StartLine}–${argsObj.EndLine}`;
      }
    } else if (verb === "Edit") {
      kind = "edit";
      if (Array.isArray(argsObj?.edits) && argsObj.edits.length) {
        const names = argsObj.edits.map((e) => shortFileTarget(e?.path || "")).filter(Boolean);
        target = names.length ? `${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}` : `${argsObj.edits.length} files`;
      } else {
        target = shortFileTarget(argsObj?.Path || argsObj?.path || argsObj?.TargetFile || "") || "";
      }
    } else if (verb === "Search") {
      kind = "search";
      if (Array.isArray(argsObj?.queries) && argsObj.queries.length) {
        const firstPat = String(argsObj.queries[0]?.pattern || "").trim();
        target = argsObj.queries.length > 1
          ? `${firstPat.slice(0, 22)}${firstPat.length > 22 ? "…" : ""} (+${argsObj.queries.length - 1})`
          : (firstPat.length > 34 ? `${firstPat.slice(0, 34)}…` : firstPat);
      } else if (Array.isArray(argsObj?.paths) && argsObj.paths.length) {
        target = `${shortFileTarget(argsObj.paths[0])}${argsObj.paths.length > 1 ? ` +${argsObj.paths.length - 1}` : ""}`;
      } else {
        const q = String(argsObj?.Query || argsObj?.query || argsObj?.pattern || argsObj?.toolSummary || "").trim();
        target = q.length > 36 ? `${q.slice(0, 36)}…` : q;
      }
    } else if (verb === "Bash") {
      kind = "bash";
      const cmd = argsObj?.CommandLine || argsObj?.command || (Array.isArray(argsObj?.commands) ? argsObj.commands[0]?.command : "") || "";
      target = cmd ? summarizeCommand(cmd) : (argsObj?.toolSummary || "");
    } else {
      const hint = argsObj?.toolSummary || argsObj?.path || argsObj?.Path || argsObj?.query || "";
      target = typeof hint === "string" && hint.trim()
        ? (/[\\/]/.test(hint) ? shortFileTarget(hint) : (hint.length > 32 ? `${hint.slice(0, 32)}…` : hint))
        : "";
    }

    const argStr = item.arguments ? (typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments, null, 2)) : "";
    const resStr = item.error
      ? `错误：${typeof item.error === "string" ? item.error : JSON.stringify(item.error)}`
      : (item.result ? (typeof item.result === "string" ? item.result : JSON.stringify(item.result, null, 2)).slice(0, 2000) : "");
    const media = extractVisualMediaFromTraceItem(item, threadId);
    return {
      kind,
      verb,
      target,
      meta,
      status,
      isFail,
      detail: [argStr ? `参数:\n${argStr.slice(0, 800)}` : "", resStr ? `结果:\n${resStr}` : ""].filter(Boolean).join("\n\n") || "已执行",
      isProse: false,
      media,
    };
  }
  return null;
}

function renderClaudeChevronSvg() {
  return `<svg class="cc-chevron-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 4.2L10 8l-3.8 3.8"/></svg>`;
}

function renderClaudeStepIconSvg(tr) {
  if (tr.status === "running") {
    return `<svg class="cc-tl-icon is-spin" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5" opacity="0.22"/><path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>`;
  }
  if (tr.isFail) {
    return `<svg class="cc-tl-icon is-fail" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.4"/><path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  switch (tr.kind) {
    case "read":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 2.4h5l2.6 2.6v8.6H4.2z"/><path d="M9.2 2.4v2.6h2.6"/><path d="M6 8h4M6 10.6h2.6"/></svg>`;
    case "edit":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.2 2.8l2 2-7.2 7.2-2.6.6.6-2.6z"/><path d="M9.6 4.4l2 2"/></svg>`;
    case "search":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.2"/><path d="M10.5 10.5L13.4 13.4"/></svg>`;
    case "bash":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 5.2L6.4 8 3.2 10.8"/><path d="M8.2 11.2h4.6"/></svg>`;
    case "plan":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.8l1.2 1.2 2.2-2.2M8.2 5h4.8"/><path d="M3 10.8l1.2 1.2 2.2-2.2M8.2 11h4.8"/></svg>`;
    case "image":
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8"/><circle cx="5.8" cy="6.2" r="1.1"/><path d="M2.6 11.2l3.1-3 2.4 2.2 2-1.8 3.3 3"/></svg>`;
    default:
      return `<svg class="cc-tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.8v1.6M8 11.6v1.6M2.8 8h1.6M11.6 8h1.6"/></svg>`;
  }
}

function renderClaudeStepRowHtml(tr, { inTimeline = false } = {}) {
  const inlineMediaHtml = Array.isArray(tr.media) && tr.media.length
    ? renderClaudeTraceMediaBlockHtml(tr.media, { variant: "inline" })
    : "";
  const bodyHtml = tr.kind === "plan" && Array.isArray(tr.planSteps) && tr.planSteps.length
    ? `<div class="cc-step-output is-plan"><span class="cc-elbow" aria-hidden="true">⎿</span>${renderTaskPlanChecklistHtml(tr.planSteps, { compact: true })}</div>`
    : `<div class="cc-step-output"><span class="cc-elbow" aria-hidden="true">⎿</span><pre class="cc-step-pre">${escapeHtml(tr.detail)}</pre></div>${inlineMediaHtml}`;
  const inner = `
    <details class="cc-step-item">
      <summary>
        ${inTimeline ? "" : `<span class="cc-step-icon-wrap">${renderClaudeStepIconSvg(tr)}</span>`}
        <span class="cc-step-verb">${escapeHtml(tr.verb)}</span>
        ${tr.target ? `<span class="cc-step-target">${escapeHtml(tr.target)}</span>` : ""}
        ${tr.meta ? `<span class="cc-step-meta">${escapeHtml(tr.meta)}</span>` : ""}
        ${tr.isFail ? `<span class="cc-step-badge is-fail">失败</span>` : ""}
        ${renderClaudeChevronSvg()}
      </summary>
      ${bodyHtml}
    </details>
  `;
  if (!inTimeline) return inner;
  return `
    <div class="cc-tl-node is-step ${tr.status === "running" ? "is-running" : ""}">
      <div class="cc-tl-rail" aria-hidden="true">${renderClaudeStepIconSvg(tr)}</div>
      <div class="cc-tl-content">${inner}</div>
    </div>
  `;
}

function buildClaudeTraceSummary(traces) {
  const list = Array.isArray(traces) ? traces : [];
  const stepItems = list.filter((x) => x.kind !== "thinking");
  const thoughtItems = list.filter((x) => x.kind === "thinking");
  const uniqueMedia = collectUniqueTraceVisualMedia(list);
  let mediaImgCount = 0;
  let mediaVidCount = 0;
  for (const m of uniqueMedia) {
    if (m.kind === "video") mediaVidCount += 1;
    else if (m.kind === "image") mediaImgCount += 1;
  }
  if (!stepItems.length) {
    return thoughtItems.length > 1 ? `思考过程（${thoughtItems.length} 段）` : "思考过程";
  }
  const counts = { read: 0, search: 0, edit: 0, bash: 0, plan: 0, image: 0, tool: 0 };
  for (const s of stepItems) {
    if (s.kind in counts) counts[s.kind] += 1;
    else counts.tool += 1;
  }
  const clauses = [];
  if (counts.read) clauses.push(counts.read > 1 ? `查看了 ${counts.read} 个文件` : "查看了文件");
  if (counts.search) clauses.push(counts.search > 1 ? `搜索了 ${counts.search} 次` : "搜索了代码");
  if (counts.edit) clauses.push(counts.edit > 1 ? `修改了 ${counts.edit} 个文件` : "修改了文件");
  if (counts.bash) clauses.push(counts.bash > 1 ? `运行了 ${counts.bash} 条命令` : "运行了命令");
  if (mediaImgCount) clauses.push(mediaImgCount > 1 ? `生成了 ${mediaImgCount} 张图片` : "生成了图片");
  if (mediaVidCount) clauses.push(mediaVidCount > 1 ? `生成了 ${mediaVidCount} 段视频` : "生成了视频");
  if (!mediaImgCount && counts.image) clauses.push(counts.image > 1 ? `查看了 ${counts.image} 张画面` : "查看了画面");
  if (counts.plan) clauses.push("更新了任务计划");
  if (counts.tool) clauses.push(counts.tool > 1 ? `调用了 ${counts.tool} 个工具` : "调用了工具");
  if (clauses.length) return clauses.slice(0, 3).join("，");
  return `完成了 ${stepItems.length} 项操作`;
}

function renderClaudeTraceGroupHtml(traces) {
  const list = Array.isArray(traces) ? traces : [];
  if (!list.length) return "";
  // 纯单段思考：使用极简 Claude 思考折叠行
  if (list.length === 1 && list[0].kind === "thinking") {
    return renderClaudeThinkingHtml(list[0].detail, {
      isLive: false,
      showCube: false,
      label: "思考过程",
      media: list[0].media || [],
    });
  }
  const hasRunning = list.some((tr) => tr.status === "running");
  const hasAnyFail = list.some((tr) => tr.isFail);
  const summaryLabel = buildClaudeTraceSummary(list);
  const nodesHtml = list.map((tr) => {
    if (tr.kind === "thinking") {
      const inlineMediaHtml = Array.isArray(tr.media) && tr.media.length
        ? renderClaudeTraceMediaBlockHtml(tr.media, { variant: "inline" })
        : "";
      return `
        <div class="cc-tl-node is-thought">
          <div class="cc-tl-rail" aria-hidden="true"><span class="cc-tl-dot"></span></div>
          <div class="cc-tl-content">${tr.detail ? `<div class="cc-tl-thought-body">${escapeHtml(tr.detail)}</div>` : ""}${inlineMediaHtml}</div>
        </div>
      `;
    }
    return renderClaudeStepRowHtml(tr, { inTimeline: true });
  }).join("");
  const doneCapHtml = !hasRunning
    ? `
      <div class="cc-tl-node is-done-cap ${hasAnyFail ? "is-fail" : ""}">
        <div class="cc-tl-rail" aria-hidden="true">
          ${hasAnyFail
            ? `<svg class="cc-tl-icon is-fail" viewBox="0 0 16 16" width="14" height="14" fill="none"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.4"/><path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`
            : `<svg class="cc-tl-icon is-done" viewBox="0 0 16 16" width="14" height="14" fill="none"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.35"/><path d="M5.4 8.2l1.8 1.8 3.5-3.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`}
        </div>
        <div class="cc-tl-content"><span class="cc-tl-done-text">${hasAnyFail ? "执行存在异常" : "完成"}</span></div>
      </div>
    `
    : "";
  return `
    <details class="cc-trace-group">
      <summary>
        <span class="cc-trace-summary-text">${escapeHtml(summaryLabel)}</span>
        ${renderClaudeChevronSvg()}
      </summary>
      <div class="cc-timeline">${nodesHtml}${doneCapHtml}</div>
    </details>
  `;
}

function renderClaudeThinkingHtml(text, { isLive = false, showCube = false, label = "思考过程", media = [] } = {}) {
  const iconHtml = showCube
    ? `<canvas class="agent-cube-canvas is-inline" width="44" height="44" aria-hidden="true"></canvas>`
    : "";
  const inlineMediaHtml = Array.isArray(media) && media.length
    ? renderClaudeTraceMediaBlockHtml(media, { variant: "inline" })
    : "";
  return `
    <details class="cc-thinking ${isLive ? "is-live" : ""}">
      <summary>
        ${iconHtml}
        <span class="cc-think-label ${showCube ? "live-phase-text" : ""}">${escapeHtml(label)}</span>
        ${renderClaudeChevronSvg()}
      </summary>
      ${text ? `<div class="cc-thinking-body">${escapeHtml(text)}</div>` : ""}
      ${inlineMediaHtml}
    </details>
  `;
}

function threadPendingCount(thread) {
  const fromSse = state.pendingRequests.filter((r) => r.threadId === thread.id).length;
  return Math.max(fromSse, Number(thread.blockingPendingCount || 0), Number(thread.pendingCount || 0));
}

function isThreadRunning(thread) {
  if (!thread) return false;
  if (state.livePhaseByThread.has(thread.id)) return true;
  if (typeof thread.live === "boolean") return thread.live;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  if (turns.length && turns[turns.length - 1]?.status === "inProgress") return true;
  return false;
}

function setConnDot(status) {
  const dot = $("connDot");
  if (!dot) return;
  dot.classList.toggle("is-online", status === "online");
  dot.classList.toggle("is-error", status === "error");
}

/* 渲染页面 1：极简任务列表 */
function renderThreadList() {
  const root = $("threadListRoot");
  if (!root) return;

  const filtered = state.threads
    .filter((t) => ALLOWED_PROVIDERS.has(t.provider) && !t.archived)
    .filter((t) => state.filter === "all" || t.provider === state.filter);

  if (!filtered.length) {
    root.innerHTML = `<div class="empty-state">暂无相关任务<br />点右下角 <strong>+</strong> 可直接发起新任务</div>`;
    return;
  }

  const waiting = [];
  const running = [];
  const recent = [];

  for (const t of filtered) {
    if (threadPendingCount(t) > 0) waiting.push(t);
    else if (isThreadRunning(t)) running.push(t);
    else recent.push(t);
  }

  const sortByTime = (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  waiting.sort(sortByTime);
  running.sort(sortByTime);
  recent.sort(sortByTime);

  const renderRow = (t, bucket) => {
    const title = String(t.name || t.title || "未命名任务").trim();
    const dir = shortDirName(t.cwd);
    const rawPhase = state.livePhaseByThread.get(t.id) || "";
    const phase = rawPhase ? formatLivePhaseLabel(rawPhase, t.provider) : "";
    const pendingCnt = threadPendingCount(t);
    const dotCls = bucket === "waiting"
      ? "is-waiting"
      : (bucket === "running" ? "is-running" : (t.lastTurnStatus === "failed" ? "is-failed" : ""));
    const subSnippet = pendingCnt > 0
      ? `等待你确认（${pendingCnt} 项）`
      : (phase || (t.lastTurnStatus === "failed" && t.lastError ? t.lastError : ""));
    const rawPreview = String(t.preview || "").trim();
    const snippet = subSnippet || (rawPreview && rawPreview !== title ? rawPreview : "");
    return `
      <button type="button" class="thread-row" data-open-thread="${escapeHtml(t.id)}">
        <span class="status-dot ${dotCls}"></span>
        <div class="thread-body">
          <div class="thread-top">
            <span class="thread-title">${escapeHtml(title)}</span>
            <span class="thread-time">${escapeHtml(formatRelativeTime(t.updatedAt))}</span>
          </div>
          <div class="thread-sub">
            <span class="engine-tag ${pendingCnt > 0 ? "is-wait" : ""}">${brandIconHtml(t.provider, "is-xs")}<span>${escapeHtml(providerName(t.provider))}</span></span>
            ${dir ? `<span>${escapeHtml(dir)}</span>` : ""}
          </div>
          ${snippet ? `<div class="thread-snippet">${escapeHtml(snippet)}</div>` : ""}
        </div>
      </button>
    `;
  };

  const groups = [];
  if (waiting.length) groups.push({ label: `等待确认 · ${waiting.length}`, items: waiting, bucket: "waiting" });
  if (running.length) groups.push({ label: `进行中 · ${running.length}`, items: running, bucket: "running" });
  if (recent.length) groups.push({ label: "最近", items: recent, bucket: "recent" });

  root.innerHTML = groups.map((g) => `
    <div class="group-block">
      <div class="group-label">${escapeHtml(g.label)}</div>
      <div class="group-card">${g.items.map((t) => renderRow(t, g.bucket)).join("")}</div>
    </div>
  `).join("");
}

/* 渲染对话底栏的模型 / 思考强度 / 权限胶囊 */
function renderChatControlChips() {
  const t = state.activeThread;
  if (!t) return;
  const prov = t.provider;
  const modelEntry = findModelEntry(prov, t.model);
  const effectiveModelId = t.model || modelEntry?.id || "";
  const supportedEfforts = Array.isArray(modelEntry?.supportedReasoningEfforts)
    ? modelEntry.supportedReasoningEfforts
    : [];
  const effectiveEffort = t.reasoningEffort || modelEntry?.defaultReasoningEffort || "";
  const effectivePerm = t.permissionMode || "workspace";

  const modelIcon = $("chatModelBrandIcon");
  if (modelIcon) {
    modelIcon.className = `brand-icon is-xs ${providerIconClass(prov)}`;
  }
  $("chatModelLabel").textContent = shortModelDisplay(prov, effectiveModelId);
  const effortChip = $("chatEffortChip");
  if (supportedEfforts.length) {
    effortChip.hidden = false;
    $("chatEffortLabel").textContent = `思考·${effortShortLabel(effectiveEffort || supportedEfforts[0])}`;
  } else {
    effortChip.hidden = true;
  }
  $("chatPermLabel").textContent = permShortLabel(effectivePerm);
}

function renderNewControlChips() {
  const prov = state.newProvider;
  const modelEntry = findModelEntry(prov, state.newModel);
  if (!state.newModel && modelEntry?.id) state.newModel = modelEntry.id;
  const supportedEfforts = Array.isArray(modelEntry?.supportedReasoningEfforts)
    ? modelEntry.supportedReasoningEfforts
    : [];
  if (supportedEfforts.length && !supportedEfforts.includes(state.newEffort)) {
    state.newEffort = modelEntry?.defaultReasoningEffort || supportedEfforts[0] || "";
  } else if (!supportedEfforts.length) {
    state.newEffort = "";
  }

  $("newModelLabel").textContent = shortModelDisplay(prov, state.newModel);
  const effortChip = $("newEffortChip");
  if (supportedEfforts.length) {
    effortChip.hidden = false;
    $("newEffortLabel").textContent = `思考·${effortShortLabel(state.newEffort)}`;
  } else {
    effortChip.hidden = true;
  }
  $("newPermLabel").textContent = permShortLabel(state.newPermissionMode);
}

/* 渲染页面 2：纯粹对话流 */
function renderChatHeader() {
  const t = state.activeThread;
  if (!t) return;
  $("chatTitle").textContent = String(t.name || t.title || "任务详情").trim();
  const dir = shortDirName(t.cwd);
  const metaText = [providerName(t.provider), dir].filter(Boolean).join(" · ");
  $("chatMeta").innerHTML = `${brandIconHtml(t.provider, "is-xs")}<span>${escapeHtml(metaText)}</span>`;

  const badge = $("chatStateBadge");
  const pendingCnt = threadPendingCount(t);
  const running = isThreadRunning(t);
  if (pendingCnt > 0) {
    badge.textContent = "待确认";
    badge.hidden = false;
  } else if (running) {
    badge.textContent = "运行中";
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  const stopBtn = $("stopBtn");
  if (stopBtn) stopBtn.hidden = !running;
  renderQuotaTrigger();
  renderChatControlChips();
  updateComposerButtons();
}

function normalizeMsgText(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

function countMatchingUserMessages(turns, normTarget, threadId) {
  if (!normTarget || !Array.isArray(turns) || !turns.length) return 0;
  let count = 0;
  for (const turn of turns) {
    for (const item of Array.isArray(turn?.items) ? turn.items : []) {
      if (item?.type !== "userMessage") continue;
      const { text } = extractUserMessageParts(item, threadId);
      if (normalizeMsgText(text) === normTarget) count += 1;
    }
  }
  return count;
}

function addPendingUserMessage(threadId, text, currentTurns = [], extra = {}) {
  const clean = String(text || "").trim();
  const norm = normalizeMsgText(clean);
  const media = Array.isArray(extra?.media) ? extra.media : [];
  if (!threadId || (!norm && !media.length)) return null;
  const list = state.pendingUserMessages.get(threadId) || [];
  // 避免短时间内重复插入同一条待确认消息（如排队转正 + 手动发送重叠）
  const dup = norm ? list.find((e) => e.normText === norm && (Date.now() - e.sentAt) < 1200) : null;
  if (dup) return dup;
  const turns = Array.isArray(currentTurns) ? currentTurns : [];
  const samePending = norm ? list.filter((e) => e.normText === norm).length : 0;
  const displayText = typeof extra?.displayText === "string" ? extra.displayText.trim() : clean;
  const entry = {
    id: `pm_${++pendingMsgSeq}_${Date.now()}`,
    threadId,
    text: clean,
    displayText,
    media,
    normText: norm,
    isSteer: Boolean(extra?.isSteer),
    sentAt: Date.now(),
    baseTurnCount: turns.length,
    baseMatchCount: norm ? (countMatchingUserMessages(turns, norm, threadId) + samePending) : 0,
  };
  list.push(entry);
  state.pendingUserMessages.set(threadId, list);
  return entry;
}

function removePendingUserMessage(threadId, entryId) {
  const list = state.pendingUserMessages.get(threadId);
  if (!list || !list.length) return;
  const next = list.filter((e) => e.id !== entryId);
  if (next.length) state.pendingUserMessages.set(threadId, next);
  else state.pendingUserMessages.delete(threadId);
}

function matchesPendingUserItem(entry, item, threadId) {
  if (item?.type !== "userMessage") return false;
  const { text, media } = extractUserMessageParts(item, threadId);
  const nt = normalizeMsgText(text);
  if (entry.normText && nt) {
    if (
      nt === entry.normText
      || nt.startsWith(`${entry.normText} `)
      || nt.startsWith(`${entry.normText}---`)
      || (entry.normText.length >= 6 && (nt.includes(entry.normText) || entry.normText.includes(nt)))
    ) {
      return true;
    }
  }
  if (Array.isArray(entry.media) && entry.media.length > 0 && media.length > 0) {
    const isEntryAttachmentOnly = !String(entry.displayText || "").trim()
      || /^(?:请查看我上传的图片。|请查看我上传的附件。)$/.test(entry.normText);
    const isItemAttachmentOnly = !nt
      || /^(?:请查看我上传的图片。|请查看我上传的附件。)(?:\s|$)/.test(nt);
    if (isEntryAttachmentOnly && isItemAttachmentOnly) {
      return true;
    }
  }
  return false;
}

function reconcilePendingUserMessages(thread, turns) {
  const tid = typeof thread === "string" ? thread : thread?.id;
  if (!tid) return [];
  const threadRef = typeof thread === "string"
    ? (state.activeThread?.id === thread ? state.activeThread : { id: thread })
    : thread;
  const list = state.pendingUserMessages.get(tid);
  if (!list || !list.length) return [];
  const now = Date.now();
  const running = isThreadRunning(threadRef);
  const maxAge = running ? 600_000 : 90_000;
  const kept = [];
  for (const entry of list) {
    if ((now - entry.sentAt) >= maxAge) continue;
    // 1. 总匹配次数严格大于发送前基线（完美兼容连续发送相同短句如“继续”）
    if (entry.normText) {
      const curCount = countMatchingUserMessages(turns, entry.normText, tid);
      if (curCount > entry.baseMatchCount) continue;
    }
    // 2. 在发送后新增的 turn（或 steer 所在 turn 的后续 userMessage）中做前缀/包含/附件匹配
    let foundInNewTurn = false;
    const startTurnIdx = entry.isSteer ? Math.max(0, entry.baseTurnCount - 1) : entry.baseTurnCount;
    if (turns.length > startTurnIdx) {
      for (let ti = startTurnIdx; ti < turns.length; ti += 1) {
        const items = Array.isArray(turns[ti]?.items) ? turns[ti].items : [];
        let seenUserInTurn = 0;
        for (const item of items) {
          if (item?.type !== "userMessage") continue;
          seenUserInTurn += 1;
          if (entry.isSteer && ti === entry.baseTurnCount - 1 && seenUserInTurn === 1) continue;
          if (matchesPendingUserItem(entry, item, tid)) {
            foundInNewTurn = true;
            break;
          }
        }
        if (foundInNewTurn) break;
      }
    }
    if (foundInNewTurn) continue;
    kept.push(entry);
  }
  if (kept.length) state.pendingUserMessages.set(tid, kept);
  else state.pendingUserMessages.delete(tid);
  return kept;
}

function renderOptimisticBubbleHtml(entry) {
  const mediaHtml = renderUserMediaGridHtml(entry.media || []);
  const shownText = String(entry.displayText ?? entry.text ?? "").trim();
  const bubbleHtml = shownText
    ? `<div class="msg-user"><div class="msg-user-text">${escapeHtml(shownText)}</div></div>`
    : "";
  return `<div class="msg-user-wrap is-optimistic" data-pending-id="${escapeHtml(entry.id)}">${mediaHtml}${bubbleHtml}</div>`;
}

function setThreadCache(threadId, data) {
  if (!threadId || !data) return;
  if (state.threadCache.has(threadId)) state.threadCache.delete(threadId);
  state.threadCache.set(threadId, { data, cachedAt: Date.now() });
  while (state.threadCache.size > THREAD_CACHE_MAX) {
    const oldest = state.threadCache.keys().next().value;
    state.threadCache.delete(oldest);
  }
}

function fetchThreadCompact(threadId) {
  const existing = state.prefetchInFlight.get(threadId);
  if (existing) return existing;
  const p = apiGet(`/api/thread?id=${encodeURIComponent(threadId)}&compact=1&limit=30`)
    .then((data) => {
      setThreadCache(threadId, data);
      return data;
    })
    .finally(() => {
      if (state.prefetchInFlight.get(threadId) === p) {
        state.prefetchInFlight.delete(threadId);
      }
    });
  state.prefetchInFlight.set(threadId, p);
  return p;
}

function extractTurnNormalizedUserText(turn, threadId) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const texts = [];
  for (const it of items) {
    if (it?.type !== "userMessage") continue;
    const { text } = extractUserMessageParts(it, threadId);
    if (text) texts.push(text);
  }
  return normalizeMsgText(texts.join("\n"));
}

function isTextAlreadyPersistedInTurns(turns, rawText) {
  const textTrim = stripAgentInternalMarkup(rawText || "", { allowIncomplete: true }).trim();
  if (!textTrim || !Array.isArray(turns) || !turns.length) return false;
  const normStream = textTrim.replace(/\s+/g, " ");
  const startIdx = Math.max(0, turns.length - 2);
  for (let ti = turns.length - 1; ti >= startIdx; ti -= 1) {
    const items = Array.isArray(turns[ti]?.items) ? turns[ti].items : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it?.type !== "agentMessage") continue;
      const persisted = stripAgentInternalMarkup(it.text || "", { allowIncomplete: false }).trim();
      if (!persisted) continue;
      const normPersisted = persisted.replace(/\s+/g, " ");
      if (
        normPersisted === normStream
        || (normStream.length >= 10 && normPersisted.includes(normStream))
        || (normPersisted.length >= 10 && normStream.endsWith(normPersisted) && normPersisted.length >= normStream.length * 0.9)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isThoughtAlreadyPersistedInTurns(turns, rawThought) {
  const thoughtTrim = String(rawThought || "").trim();
  if (!thoughtTrim || !Array.isArray(turns) || !turns.length) return false;
  const normThought = thoughtTrim.replace(/\s+/g, " ");
  const startIdx = Math.max(0, turns.length - 2);
  for (let ti = turns.length - 1; ti >= startIdx; ti -= 1) {
    const items = Array.isArray(turns[ti]?.items) ? turns[ti].items : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (it?.type !== "reasoning") continue;
      const persisted = Array.isArray(it.summary)
        ? it.summary.join("\n").trim()
        : String(it.summary || it.content || it.text || "").trim();
      if (!persisted) continue;
      const normPersisted = persisted.replace(/\s+/g, " ");
      if (
        normPersisted === normThought
        || (normThought.length >= 12 && normPersisted.includes(normThought))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 防御性兜底：若后端把运行中的合成 turn（如 agy-turn-*）重复追加在已落盘的同一次请求 turn 之后，
 * 合并非重复回复并去掉重复用户气泡，避免同一句话在对话中出现两遍。
 */
function dedupeSyntheticTrailingTurns(turns, threadId) {
  if (!Array.isArray(turns) || turns.length < 2) return Array.isArray(turns) ? turns : [];
  const last = turns[turns.length - 1];
  const prev = turns[turns.length - 2];
  const lastId = String(last?.id || "");
  const isSyntheticActive = /^(?:agy|claude|grok)-turn-\d+/.test(lastId);
  if (!isSyntheticActive || !prev) return turns;

  const lastUser = extractTurnNormalizedUserText(last, threadId);
  const prevUser = extractTurnNormalizedUserText(prev, threadId);
  const samePrompt = Boolean(
    lastUser
    && prevUser
    && (lastUser === prevUser || (lastUser.length >= 6 && (prevUser.includes(lastUser) || lastUser.includes(prevUser)))),
  );
  if (!samePrompt) return turns;

  const lastStarted = Number(last?.startedAt) || 0;
  const prevStarted = Number(prev?.startedAt) || 0;
  const timeMatches = Boolean(lastStarted > 0 && prevStarted > 0 && prevStarted >= lastStarted - 5);
  const prevInProgress = prev?.status === "inProgress" && !(lastStarted > 0 && prevStarted > 0 && lastStarted - prevStarted > 15);
  if (!timeMatches && !prevInProgress) return turns;

  const mergedItems = Array.isArray(prev.items) ? [...prev.items] : [];
  const lastItems = Array.isArray(last.items) ? last.items : [];
  for (const it of lastItems) {
    if (it?.type === "agentMessage" && String(it.text || "").trim()) {
      if (!isTextAlreadyPersistedInTurns([{ items: mergedItems }], it.text)) {
        mergedItems.push(it);
      }
    }
  }
  const next = turns.slice(0, -1);
  next[next.length - 1] = {
    ...prev,
    status: last.status === "inProgress" ? "inProgress" : prev.status,
    items: mergedItems,
  };
  return next;
}

function parseStreamBlockElement(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  const el = tpl.content.childElementCount === 1
    ? tpl.content.firstElementChild
    : (() => {
        const wrap = document.createElement("div");
        wrap.className = "stream-block";
        wrap.appendChild(tpl.content);
        return wrap;
      })();
  el.__loomaBlockHtml = html;
  return el;
}

function collectOpenDetailKeys(root) {
  const openKeys = new Set();
  if (!root) return openKeys;
  const detailsList = root.matches?.("details") ? [root, ...root.querySelectorAll("details")] : Array.from(root.querySelectorAll("details"));
  detailsList.forEach((d, idx) => {
    if (!d.open) return;
    const sum = (d.querySelector(":scope > summary")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 64);
    openKeys.add(`${idx}::${sum}`);
    if (sum) openKeys.add(`s::${sum}`);
  });
  return openKeys;
}

function restoreOpenDetailKeys(root, openKeys) {
  if (!root || !openKeys || !openKeys.size) return;
  const detailsList = root.matches?.("details") ? [root, ...root.querySelectorAll("details")] : Array.from(root.querySelectorAll("details"));
  detailsList.forEach((d, idx) => {
    const sum = (d.querySelector(":scope > summary")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 64);
    if (openKeys.has(`${idx}::${sum}`) || (sum && openKeys.has(`s::${sum}`))) {
      d.open = true;
    }
  });
}

function reconcileStreamBlocks(stream, threadId, parts, { forceDom = false } = {}) {
  const sameThread = state.lastRenderedStreamThreadId === threadId;
  const hasManagedChildren = stream.children.length > 0 && typeof stream.children[0].__loomaBlockHtml === "string";
  if (!sameThread || (forceDom && !hasManagedChildren) || (stream.children.length > 0 && !hasManagedChildren)) {
    const frag = document.createDocumentFragment();
    const inserted = [];
    for (const html of parts) {
      const el = parseStreamBlockElement(html);
      frag.appendChild(el);
      inserted.push(el);
    }
    stream.textContent = "";
    stream.appendChild(frag);
    state.lastRenderedStreamThreadId = threadId;
    for (const el of inserted) hydrateAttachmentCards(el);
    return;
  }

  for (let i = 0; i < parts.length; i += 1) {
    const html = parts[i];
    const existing = stream.children[i];
    if (existing && existing.__loomaBlockHtml === html) {
      continue;
    }
    const nextEl = parseStreamBlockElement(html);
    if (existing) {
      const openKeys = collectOpenDetailKeys(existing);
      if (openKeys.size) restoreOpenDetailKeys(nextEl, openKeys);
      stream.replaceChild(nextEl, existing);
    } else {
      stream.appendChild(nextEl);
    }
    hydrateAttachmentCards(nextEl);
  }
  while (stream.children.length > parts.length) {
    stream.lastElementChild.remove();
  }
  state.lastRenderedStreamThreadId = threadId;
}

function prefetchProbeUrls(urls) {
  if (typeof fetch !== "function" || !Array.isArray(urls) || !urls.length) return;
  for (const probeUrl of urls) {
    if (!probeUrl || state.fileProbeCache.has(probeUrl) || state.fileProbeInFlight.has(probeUrl)) continue;
    state.fileProbeInFlight.add(probeUrl);
    fetch(probeUrl, { method: "HEAD", credentials: "same-origin" })
      .then((resp) => {
        const lenHeader = resp.headers.get("content-length");
        const size = lenHeader !== null && lenHeader !== "" ? Number(lenHeader) : NaN;
        if (state.fileProbeCache.size > 200) {
          const oldest = state.fileProbeCache.keys().next().value;
          state.fileProbeCache.delete(oldest);
        }
        state.fileProbeCache.set(probeUrl, { ok: resp.ok, size });
        if (resp.ok) scheduleLiveTurnRender(60);
      })
      .catch(() => {})
      .finally(() => {
        state.fileProbeInFlight.delete(probeUrl);
      });
  }
}

function renderChatStream({ forceDom = false } = {}) {
  const stream = $("chatStream");
  const t = state.activeThread;
  if (!stream || !t) return;

  const turns = dedupeSyntheticTrailingTurns(Array.isArray(t.turns) ? t.turns : [], t.id);
  const pendingList = reconcilePendingUserMessages(t, turns);

  if (!turns.length && !pendingList.length) {
    const runningNow = isThreadRunning(t);
    const hasStreamNow = Boolean(state.streamingText.trim() || state.streamingThought.trim());
    const emptyHtml = (runningNow || hasStreamNow) ? "" : `<div class="empty-state">暂无对话内容</div>`;
    if (forceDom || state.lastRenderedStreamKey !== `${t.id}::${emptyHtml}`) {
      stream.innerHTML = emptyHtml;
      state.lastRenderedStreamKey = `${t.id}::${emptyHtml}`;
      state.lastRenderedStreamThreadId = t.id;
    }
    stopMobiusLoaderLoop();
    renderLiveTurn();
    return;
  }

  const beforeTurnPending = new Map();
  const afterTurnPending = new Map();
  const trailingPending = [];
  for (const entry of pendingList) {
    if (entry.isSteer) {
      const steerIdx = Math.max(0, Number(entry.baseTurnCount || 0) - 1);
      if (steerIdx < turns.length) {
        const bucket = afterTurnPending.get(steerIdx) || [];
        bucket.push(entry);
        afterTurnPending.set(steerIdx, bucket);
      } else {
        trailingPending.push(entry);
      }
    } else {
      const targetIdx = Math.max(0, Number(entry.baseTurnCount || 0));
      if (targetIdx < turns.length) {
        const bucket = beforeTurnPending.get(targetIdx) || [];
        bucket.push(entry);
        beforeTurnPending.set(targetIdx, bucket);
      } else {
        trailingPending.push(entry);
      }
    }
  }

  const parts = [];
  for (let turnIdx = 0; turnIdx < turns.length; turnIdx += 1) {
    const preEntries = beforeTurnPending.get(turnIdx);
    if (preEntries) {
      for (const entry of preEntries) {
        parts.push(renderOptimisticBubbleHtml(entry));
      }
    }
    const turn = turns[turnIdx];
    const items = Array.isArray(turn.items) ? turn.items : [];
    const turnAgentVisualKeys = collectTurnAgentVisualKeys(items, t.id);
    const surfacedTraceVisualKeys = new Set();
    let pendingTraces = [];
    let lastAgentNorm = "";

    const flushTraces = () => {
      if (!pendingTraces.length) return;
      const activeSteps = pendingTraces.filter((tr) => tr.status === "running");
      const settledTraces = pendingTraces.filter((tr) => tr.status !== "running");
      if (settledTraces.length) {
        parts.push(renderClaudeTraceGroupHtml(settledTraces));
      }
      if (activeSteps.length) {
        parts.push(`<div class="cc-step-list is-flat">${activeSteps.map((tr) => renderClaudeStepRowHtml(tr, { inTimeline: false })).join("")}</div>`);
      }
      const excludeKeys = new Set([...turnAgentVisualKeys, ...surfacedTraceVisualKeys]);
      const surfacedMedia = collectUniqueTraceVisualMedia(pendingTraces, excludeKeys);
      if (surfacedMedia.length) {
        for (const m of surfacedMedia) {
          if (m.key) surfacedTraceVisualKeys.add(m.key);
          if (m.filePath) surfacedTraceVisualKeys.add(m.filePath.replace(/\\/g, "/").toLowerCase());
        }
        parts.push(renderClaudeTraceMediaBlockHtml(surfacedMedia, { variant: "surface" }));
      }
      pendingTraces = [];
      lastAgentNorm = "";
    };

    for (const item of items) {
      if (item.type === "userMessage") {
        flushTraces();
        lastAgentNorm = "";
        const { text: uText, media: uMedia } = extractUserMessageParts(item, t.id);
        if (uText || uMedia.length) {
          const isPlaceholderOnly = uMedia.length > 0 && /^(?:请查看我上传的图片。|请查看我上传的附件。)$/.test(uText.trim());
          const mediaHtml = renderUserMediaGridHtml(uMedia);
          const bubbleHtml = (!isPlaceholderOnly && uText)
            ? `<div class="msg-user"><div class="msg-user-text">${escapeHtml(uText)}</div></div>`
            : "";
          parts.push(`<div class="msg-user-wrap">${mediaHtml}${bubbleHtml}</div>`);
        }
        continue;
      }
      if (item.type === "agentMessage") {
        const aText = stripAgentInternalMarkup(item.text || "", { allowIncomplete: false }).trim();
        if (aText) {
          const aNorm = normalizeMsgText(aText);
          if (!pendingTraces.length && aNorm && aNorm === lastAgentNorm) {
            continue;
          }
          const mediaItems = extractMediaFromText(aText, t.id);
          const promotedPaths = buildPromotedMediaPathSet(mediaItems);
          const renderedMd = renderMarkdown(aText, { isStreaming: false, promotedPaths });
          if (renderedMd || mediaItems.length) {
            flushTraces();
            lastAgentNorm = aNorm;
            parts.push(`<div class="msg-agent">${renderedMd ? `<div class="msg-agent-body">${renderedMd}</div>` : ""}${renderMediaCardsHtml(mediaItems)}</div>`);
          }
        }
        continue;
      }
      const trace = buildTraceItem(item, t.id);
      if (trace) {
        pendingTraces.push(trace);
        lastAgentNorm = "";
      }
    }
    flushTraces();

    if (turn.status === "failed" && turn.error) {
      const errMsg = typeof turn.error === "string" ? turn.error : (turn.error.shortError || turn.error.message || "执行失败");
      parts.push(`<div class="turn-error-note">${escapeHtml(errMsg)}</div>`);
    }
    const postEntries = afterTurnPending.get(turnIdx);
    if (postEntries) {
      for (const entry of postEntries) {
        parts.push(renderOptimisticBubbleHtml(entry));
      }
    }
  }

  for (const entry of trailingPending) {
    parts.push(renderOptimisticBubbleHtml(entry));
  }

  const nextHtml = parts.join("");
  const nextKey = `${t.id}::${nextHtml}`;
  if (forceDom || state.lastRenderedStreamKey !== nextKey) {
    reconcileStreamBlocks(stream, t.id, parts, { forceDom });
    state.lastRenderedStreamKey = nextKey;
  }
  stopMobiusLoaderLoop();
  renderLiveTurn();
  scrollChatToBottomIfAuto();
}

function clearLiveTurnBox() {
  clearTimeout(liveTurnRenderTimer);
  liveTurnRenderTimer = 0;
  stopAgentCubeLoop();
  state.lastLiveBodyHtml = "";
  state.lastLiveMdHtml = "";
  state.lastLiveMediaHtml = "";
  state.lastLiveThoughtMediaHtml = "";
  const box = $("liveTurnBox");
  if (!box) return;
  box.hidden = true;
  box.innerHTML = "";
}

function scheduleLiveTurnRender(delayMs = 48) {
  if (liveTurnRenderTimer) return;
  liveTurnRenderTimer = setTimeout(() => {
    liveTurnRenderTimer = 0;
    renderLiveTurn();
  }, delayMs);
}

function renderLiveTurn() {
  const box = $("liveTurnBox");
  const t = state.activeThread;
  if (!box || !t) return;
  if (state.loadingThreadId && state.loadingThreadId === t.id) {
    clearLiveTurnBox();
    return;
  }
  const running = isThreadRunning(t);
  const isSendingCurrent = Boolean(state.sending && state.sendingThreadId === t.id);
  const rawPhase = isSendingCurrent
    ? `${providerName(t.provider)} 正在载入会话并发送…`
    : (state.livePhaseByThread.get(t.id) || (running ? `${providerName(t.provider)} 正在处理…` : ""));
  const phase = formatLivePhaseLabel(rawPhase, t.provider);
  const thoughtTrim = state.streamingThought.trim();
  const textTrim = stripAgentInternalMarkup(state.streamingText, { allowIncomplete: true }).trim();

  // 若最新 turn 已把同一段思考内容或过渡回复落盘到 #chatStream，避免在 #liveTurnBox 再重复渲染一遍
  const turns = dedupeSyntheticTrailingTurns(Array.isArray(t.turns) ? t.turns : [], t.id);
  const thoughtAlreadyPersisted = isThoughtAlreadyPersistedInTurns(turns, thoughtTrim);
  const textAlreadyPersisted = isTextAlreadyPersistedInTurns(turns, textTrim);

  const showThought = Boolean(thoughtTrim && !thoughtAlreadyPersisted);
  const showText = Boolean(textTrim && !textAlreadyPersisted);
  const hasStream = Boolean(showText || showThought);

  if (!running && !hasStream) {
    clearLiveTurnBox();
    return;
  }

  let thoughtSlot = box.querySelector(":scope > .live-thought-slot");
  let textSlot = box.querySelector(":scope > .live-text-slot");
  let workEl = box.querySelector(":scope > .live-working-slot");
  if (!thoughtSlot || !textSlot || !workEl) {
    box.innerHTML = `<div class="live-thought-slot"></div><div class="live-text-slot"></div><div class="live-working-slot"></div>`;
    thoughtSlot = box.querySelector(":scope > .live-thought-slot");
    textSlot = box.querySelector(":scope > .live-text-slot");
    workEl = box.querySelector(":scope > .live-working-slot");
    state.lastLiveBodyHtml = "";
    state.lastLiveMdHtml = "";
    state.lastLiveMediaHtml = "";
    state.lastLiveThoughtMediaHtml = "";
  }

  // 思考块与底部运行指示栏解耦：运行期间底栏始终常驻，避免思考落盘/续吐交替导致“正在处理”反复消失再出现
  const pendingProbeUrls = [];
  if (showThought) {
    let thoughtDetailsSlot = thoughtSlot.querySelector(":scope > .live-thought-details-slot");
    let thoughtMediaSlot = thoughtSlot.querySelector(":scope > .live-thought-media-slot");
    if (!thoughtDetailsSlot || !thoughtMediaSlot) {
      thoughtSlot.innerHTML = `<div class="live-thought-details-slot"></div><div class="live-thought-media-slot"></div>`;
      thoughtDetailsSlot = thoughtSlot.querySelector(":scope > .live-thought-details-slot");
      thoughtMediaSlot = thoughtSlot.querySelector(":scope > .live-thought-media-slot");
      state.lastLiveThoughtMediaHtml = "";
    }
    const rawThoughtMedia = extractMediaFromText(thoughtTrim, t.id).filter((item) => item.kind === "image" || item.kind === "video");
    const liveThoughtMedia = rawThoughtMedia.filter((item) => {
      if (!item.probeUrl) return true;
      const cached = state.fileProbeCache.get(item.probeUrl);
      if (cached) return Boolean(cached.ok);
      pendingProbeUrls.push(item.probeUrl);
      return false;
    });
    const wantLabel = "思考过程";
    const existingDetails = thoughtDetailsSlot.querySelector("details.cc-thinking");
    if (existingDetails && !existingDetails.querySelector(".agent-cube-canvas")) {
      const lbl = existingDetails.querySelector(".cc-think-label");
      const body = existingDetails.querySelector(".cc-thinking-body");
      if (lbl && lbl.textContent !== wantLabel) lbl.textContent = wantLabel;
      if (body && body.textContent !== thoughtTrim) body.textContent = thoughtTrim;
    } else {
      const wasOpen = Boolean(existingDetails?.open);
      thoughtDetailsSlot.innerHTML = renderClaudeThinkingHtml(thoughtTrim, {
        isLive: running,
        showCube: false,
        label: wantLabel,
      });
      const nextDetails = thoughtDetailsSlot.querySelector("details.cc-thinking");
      if (nextDetails && wasOpen) nextDetails.open = true;
    }
    const liveThoughtMediaHtml = liveThoughtMedia.length
      ? renderClaudeTraceMediaBlockHtml(liveThoughtMedia, { variant: "surface" })
      : "";
    if (liveThoughtMediaHtml !== state.lastLiveThoughtMediaHtml) {
      thoughtMediaSlot.innerHTML = liveThoughtMediaHtml;
      state.lastLiveThoughtMediaHtml = liveThoughtMediaHtml;
      if (liveThoughtMediaHtml) hydrateAttachmentCards(thoughtMediaSlot);
    }
  } else if (thoughtSlot.innerHTML) {
    thoughtSlot.innerHTML = "";
    state.lastLiveThoughtMediaHtml = "";
  }

  const rawLiveMedia = showText ? extractMediaFromText(textTrim, t.id) : [];
  const liveMediaItems = running
    ? rawLiveMedia.filter((item) => {
        if (!item.verifyRequired || !item.probeUrl) return true;
        const cached = state.fileProbeCache.get(item.probeUrl);
        if (cached) return Boolean(cached.ok);
        pendingProbeUrls.push(item.probeUrl);
        return false;
      })
    : rawLiveMedia;
  if (pendingProbeUrls.length) prefetchProbeUrls(pendingProbeUrls);
  const liveRenderedMd = showText
    ? renderMarkdown(textTrim, { isStreaming: running, promotedPaths: buildPromotedMediaPathSet(liveMediaItems) })
    : "";
  const liveMediaHtml = liveMediaItems.length ? renderMediaCardsHtml(liveMediaItems) : "";
  if (liveRenderedMd || liveMediaHtml) {
    let mdSlot = textSlot.querySelector(":scope > .msg-agent > .live-md-slot");
    let mediaSlot = textSlot.querySelector(":scope > .msg-agent > .live-media-slot");
    if (!mdSlot || !mediaSlot) {
      textSlot.innerHTML = `<div class="msg-agent"><div class="live-md-slot"></div><div class="live-media-slot"></div></div>`;
      mdSlot = textSlot.querySelector(":scope > .msg-agent > .live-md-slot");
      mediaSlot = textSlot.querySelector(":scope > .msg-agent > .live-media-slot");
      state.lastLiveMdHtml = "";
      state.lastLiveMediaHtml = "";
    }
    const wrappedMd = liveRenderedMd ? `<div class="msg-agent-body">${liveRenderedMd}</div>` : "";
    if (wrappedMd !== state.lastLiveMdHtml) {
      mdSlot.innerHTML = wrappedMd;
      state.lastLiveMdHtml = wrappedMd;
    }
    if (liveMediaHtml !== state.lastLiveMediaHtml) {
      mediaSlot.innerHTML = liveMediaHtml;
      state.lastLiveMediaHtml = liveMediaHtml;
      if (liveMediaHtml) hydrateAttachmentCards(mediaSlot);
    }
  } else if (state.lastLiveMdHtml || state.lastLiveMediaHtml || textSlot.innerHTML) {
    textSlot.innerHTML = "";
    state.lastLiveMdHtml = "";
    state.lastLiveMediaHtml = "";
  }

  if (running) {
    const lastTurnStarted = turns.length ? Number(turns[turns.length - 1]?.startedAt || 0) : 0;
    const startedAtMs = ensureLiveStartedAt(t.id, lastTurnStarted);
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    const elapsedLabel = formatElapsedCompact(elapsedMs);
    const existingCanvas = workEl.querySelector(".agent-cube-canvas");
    const existingLabel = workEl.querySelector(".agent-working-text");
    const existingElapsed = workEl.querySelector(".agent-working-elapsed");
    if (existingCanvas && existingLabel && existingElapsed) {
      if (existingLabel.textContent !== phase) existingLabel.textContent = phase;
      if (existingElapsed.textContent !== elapsedLabel) existingElapsed.textContent = elapsedLabel;
      existingElapsed.hidden = !elapsedLabel;
    } else {
      workEl.innerHTML = renderAgentWorkingIndicator(phase, elapsedLabel);
      const c = workEl.querySelector(".agent-cube-canvas");
      if (c) drawAgentCubeFrame(c, performance.now());
    }
    box.hidden = false;
    ensureAgentCubeLoop();
  } else {
    if (workEl.innerHTML) workEl.innerHTML = "";
    stopAgentCubeLoop();
    box.hidden = false;
  }
  scrollChatToBottomIfAuto();
}

function decisionLabel(decision) {
  switch (decision) {
    case "accept":
    case "approved":
      return "允许";
    case "acceptForSession":
    case "approved_for_session":
      return "本会话允许";
    case "decline":
    case "denied":
      return "拒绝";
    case "cancel":
    case "abort":
      return "终止";
    default:
      return decision;
  }
}

function renderApprovalDock() {
  const dock = $("approvalDock");
  if (!dock) return;
  const list = state.pendingRequests.filter((r) => r.threadId === state.activeThreadId);
  if (!state.activeThreadId || !list.length) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }

  dock.hidden = false;
  dock.innerHTML = list.map((req) => {
    const id = escapeHtml(req.id);
    if (req.kind === "userInput") {
      const qs = Array.isArray(req.questions) ? req.questions : [];
      const qHtml = qs.map((q, idx) => {
        const qId = escapeHtml(q.id || `q_${idx}`);
        const opts = Array.isArray(q.options) ? q.options : [];
        const inputType = q.multiSelect ? "checkbox" : "radio";
        const optsHtml = opts.map((opt) => {
          const label = escapeHtml(typeof opt === "string" ? opt : (opt.label || opt.name || opt.value || ""));
          return `<label class="q-opt"><input type="${inputType}" name="q_${idx}" value="${label}" /><span>${label}</span></label>`;
        }).join("");
        return `
          <div class="q-block" data-q-id="${qId}">
            <div class="q-text">${escapeHtml(q.question || q.header || `问题 ${idx + 1}`)}</div>
            ${optsHtml}
            <input type="text" class="q-free-input" data-q-free="${qId}" placeholder="${opts.length ? "或自行补充…" : "输入回答…"}" />
          </div>
        `;
      }).join("");
      return `
        <form class="approval-card" data-req-form="${id}">
          <div class="approval-title">${escapeHtml(req.title || "需要你的选择")}</div>
          ${qHtml}
          <div class="approval-actions">
            <button type="submit" class="apr-btn is-primary">提交</button>
            <button type="button" class="apr-btn" data-decline-req="${id}">跳过</button>
          </div>
        </form>
      `;
    }

    if (req.kind === "acpPermission" && Array.isArray(req.options) && req.options.length) {
      const btns = req.options.map((opt) => {
        const optId = escapeHtml(opt.optionId || opt.id || "");
        const isDeny = String(opt.kind || "").includes("reject");
        return `<button type="button" class="apr-btn ${isDeny ? "is-danger" : "is-primary"}" data-acp-req="${id}" data-opt-id="${optId}">${escapeHtml(opt.name || optId)}</button>`;
      }).join("");
      return `
        <div class="approval-card">
          <div class="approval-title">${escapeHtml(req.title || "请求授权")}</div>
          ${req.command ? `<pre class="approval-cmd">${escapeHtml(req.command)}</pre>` : ""}
          ${req.reason ? `<p class="approval-reason">${escapeHtml(req.reason)}</p>` : ""}
          <div class="approval-actions">${btns}</div>
        </div>
      `;
    }

    const decisions = Array.isArray(req.availableDecisions) && req.availableDecisions.length
      ? req.availableDecisions
      : ["accept", "acceptForSession", "decline"];
    return `
      <div class="approval-card">
        <div class="approval-title">${escapeHtml(req.title || "请求执行权限")}</div>
        ${req.command ? `<pre class="approval-cmd">${escapeHtml(req.command)}</pre>` : ""}
        ${req.filePath ? `<p class="approval-reason">文件：${escapeHtml(shortenLocalPathLabel(req.filePath))}</p>` : ""}
        ${req.reason ? `<p class="approval-reason">${escapeHtml(req.reason)}</p>` : ""}
        <div class="approval-actions">
          ${decisions.map((d) => {
            const cls = (d === "decline" || d === "denied" || d === "cancel" || d === "abort")
              ? "is-danger"
              : (d === "accept" || d === "approved" ? "is-primary" : "");
            return `<button type="button" class="apr-btn ${cls}" data-apr-req="${id}" data-decision="${escapeHtml(d)}">${escapeHtml(decisionLabel(d))}</button>`;
          }).join("")}
        </div>
      </div>
    `;
  }).join("");
}

function renderLockConflictDock() {
  const dock = $("lockConflictDock");
  if (!dock) return;
  const info = state.lockConflict;
  if (!info || info.threadId !== state.activeThreadId) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }
  dock.hidden = false;
  dock.innerHTML = `
    <div class="approval-card">
      <div class="approval-title">该 Codex 会话正由电脑桌面端锁定</div>
      <p class="approval-reason">Codex 桌面端采用官方单写入锁，停留在同一会话时会阻止其他端直接写入。你可以在电脑切走或关闭该会话后重试，或直接选择：</p>
      <div class="approval-actions">
        <button type="button" class="apr-btn is-primary" data-lock-action="fork">分叉续写</button>
        <button type="button" class="apr-btn" data-lock-action="queue">交由桌面排队</button>
        <button type="button" class="apr-btn" data-lock-action="dismiss">稍后</button>
      </div>
    </div>
  `;
}

function renderQueuedStrip() {
  const strip = $("queuedStrip");
  if (!strip) return;
  if (!state.activeThreadId || !state.queuedTurns.length) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }
  strip.hidden = false;
  strip.innerHTML = state.queuedTurns.map((q) => `
    <div class="queued-item">
      <span class="queued-text">排队中：${escapeHtml(q.text || "")}</span>
      <button type="button" class="queued-cancel" data-cancel-queue="${escapeHtml(q.id)}">取消</button>
    </div>
  `).join("");
}

function scrollChatToBottomIfAuto(force = false) {
  const scroller = $("chatScroll");
  if (!scroller) return;
  if (!force && !state.autoScroll) return;
  requestAnimationFrame(() => {
    scroller.scrollTop = scroller.scrollHeight;
  });
}

function updateComposerButtons() {
  const input = $("promptInput");
  const sendBtn = $("sendBtn");
  if (!input || !sendBtn) return;
  const running = isThreadRunning(state.activeThread);
  input.placeholder = running ? "输入实时引导指令…" : "继续补充指令…";
  const hasContent = Boolean(input.value.trim()) || state.chatAttachments.length > 0;
  sendBtn.disabled = state.sending || !hasContent;
}

/* 附件（图片 / 视频 / 音频 / 文档）选择、压缩与上传 */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}

function compressImageIfNeeded(file, rawDataUrl) {
  return new Promise((resolve) => {
    if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.type || "") || file.size <= 900 * 1024) {
      resolve(rawDataUrl);
      return;
    }
    const img = new Image();
    img.onload = () => {
      try {
        const maxSide = 2048;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          const ratio = Math.min(maxSide / width, maxSide / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL("image/jpeg", 0.88);
        resolve(compressed.length < rawDataUrl.length ? compressed : rawDataUrl);
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

function getAttachList(target) {
  if (target === "new") return state.newAttachments;
  if (target === "wx") return state.wxAttachments;
  return state.chatAttachments;
}

function renderAttachStrip(target) {
  const strip = $(target === "new" ? "newAttachStrip" : (target === "wx" ? "wxAttachStrip" : "chatAttachStrip"));
  if (!strip) return;
  const list = getAttachList(target);
  if (!list.length) {
    strip.hidden = true;
    strip.innerHTML = "";
    if (target === "chat") updateComposerButtons();
    return;
  }
  strip.hidden = false;
  strip.innerHTML = list.map((item) => {
    const isImg = item.isImage && item.previewUrl;
    if (isImg) {
      return `
        <div class="attach-chip is-image" data-attach-id="${escapeHtml(item.id)}" title="${escapeHtml(item.name)}">
          <img class="attach-thumb-sq" src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.name)}" />
          <button type="button" class="attach-remove" data-remove-attach="${escapeHtml(item.id)}" data-attach-target="${target}" aria-label="移除图片">×</button>
        </div>
      `;
    }
    const fMeta = getFileTypeMeta(item.name || "");
    return `
      <div class="attach-chip" data-attach-id="${escapeHtml(item.id)}">
        <span class="file-badge is-sm tone-${escapeHtml(fMeta.tone)}" aria-hidden="true">${escapeHtml(fMeta.badge)}</span>
        <div class="attach-meta">
          <span class="attach-name">${escapeHtml(item.name)}</span>
          <span class="attach-size">${escapeHtml(formatAttachBytes(item.size))}</span>
        </div>
        <button type="button" class="attach-remove" data-remove-attach="${escapeHtml(item.id)}" data-attach-target="${target}" aria-label="移除附件">×</button>
      </div>
    `;
  }).join("");
  if (target === "chat") updateComposerButtons();
}

async function addAttachments(target, fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const list = getAttachList(target);
  const MAX_FILES = 10;
  const MAX_SINGLE = 40 * 1024 * 1024;
  const MAX_TOTAL = 60 * 1024 * 1024;
  let totalBytes = list.reduce((sum, item) => sum + (item.size || 0), 0);

  for (const file of files) {
    if (list.length >= MAX_FILES) {
      showToast(`最多同时添加 ${MAX_FILES} 个附件`);
      break;
    }
    if (file.size > MAX_SINGLE) {
      showToast(`${file.name} 超过 40 MB 上限`, 2800);
      continue;
    }
    if (totalBytes + file.size > MAX_TOTAL) {
      showToast("附件总大小不能超过 60 MB", 2800);
      break;
    }
    const mime = String(file.type || "").toLowerCase();
    const isImage = mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(file.name);
    const isVideo = mime.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(file.name);
    const isAudio = mime.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name);
    const previewUrl = isImage ? URL.createObjectURL(file) : "";
    list.push({
      id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      name: file.name || "未命名文件",
      type: mime || "application/octet-stream",
      size: file.size || 0,
      isImage,
      isVideo,
      isAudio,
      previewUrl,
    });
    totalBytes += file.size || 0;
  }
  renderAttachStrip(target);
}

function removeAttachment(target, id) {
  const list = getAttachList(target);
  const idx = list.findIndex((item) => item.id === id);
  if (idx < 0) return;
  const [removed] = list.splice(idx, 1);
  if (removed?.previewUrl) {
    try { URL.revokeObjectURL(removed.previewUrl); } catch {}
  }
  renderAttachStrip(target);
}

function clearAttachments(target) {
  const list = getAttachList(target);
  for (const item of list) {
    if (item?.previewUrl) {
      try { URL.revokeObjectURL(item.previewUrl); } catch {}
    }
  }
  list.length = 0;
  renderAttachStrip(target);
}

async function uploadAndPrepareAttachments(threadId, items) {
  if (!items.length) return { images: [], extraText: "", savedFiles: [] };
  showToast(items.length === 1 ? `正在上传 ${items[0].name}…` : `正在上传 ${items.length} 个附件…`, 2200);
  const images = [];
  const uploadPayload = [];

  for (const item of items) {
    const rawDataUrl = await readFileAsDataUrl(item.file);
    const finalDataUrl = item.isImage ? await compressImageIfNeeded(item.file, rawDataUrl) : rawDataUrl;
    const commaIdx = finalDataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? finalDataUrl.slice(commaIdx + 1) : finalDataUrl;
    uploadPayload.push({
      name: item.name,
      type: item.type,
      dataBase64: base64,
    });
    if (item.isImage) {
      images.push({ name: item.name, dataUrl: finalDataUrl });
    }
  }

  const uploaded = await apiPost("/api/thread/upload", {
    threadId: threadId || "",
    files: uploadPayload,
  });
  const savedFiles = Array.isArray(uploaded?.files) ? uploaded.files : [];
  const fileNotes = [];
  const nonImageSaved = [];
  savedFiles.forEach((saved, idx) => {
    const src = items[idx];
    if (!src?.isImage && saved?.path) {
      const kind = src?.isVideo ? "视频" : src?.isAudio ? "音频" : "文件";
      const sizeStr = formatAttachBytes(saved.size ?? src?.size ?? 0);
      fileNotes.push(`[附件${kind}] ${saved.name} (${sizeStr}) -> ${saved.path}`);
      nonImageSaved.push({
        name: saved.name || src?.name || "附件",
        path: saved.path,
        sizeLabel: sizeStr,
      });
    }
  });
  return {
    images,
    extraText: fileNotes.length ? `\n\n${fileNotes.join("\n")}` : "",
    savedFiles: nonImageSaved,
  };
}

function resizeTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
}

/* 通用精简选择器（模型 / 思考强度 / 权限） */
async function openPickerSheet(mode) {
  state.pickerMode = mode;
  const isChat = mode.startsWith("chat-");
  const provider = isChat ? state.activeThread?.provider : state.newProvider;
  if (!provider) return;

  const titleEl = $("pickerSheetTitle");
  const subEl = $("pickerSheetSub");
  const listEl = $("pickerOptionsList");
  subEl.hidden = true;
  subEl.textContent = "";

  if (mode.endsWith("-model")) {
    titleEl.innerHTML = `${brandIconHtml(provider, "is-lg")}<span>选择 ${escapeHtml(providerName(provider))} 模型</span>`;
    const quotaLine = providerQuotaSummaryLine(provider);
    if (quotaLine) {
      subEl.textContent = quotaLine;
      subEl.hidden = false;
    }
    listEl.innerHTML = `<div class="empty-state" style="padding:20px">加载模型列表…</div>`;
    $("pickerSheetBackdrop").hidden = false;
    const models = await ensureModelsLoaded(provider, { force: true });
    const currentId = isChat
      ? (state.activeThread?.model || findModelEntry(provider, "")?.id || "")
      : (state.newModel || findModelEntry(provider, "")?.id || "");
    if (!models.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:20px">暂无可选模型</div>`;
      return;
    }
    listEl.innerHTML = models.map((m) => {
      const selected = m.id === currentId || m.model === currentId;
      const efforts = Array.isArray(m.supportedReasoningEfforts) && m.supportedReasoningEfforts.length
        ? `支持思考强度：${m.supportedReasoningEfforts.map(effortShortLabel).join(" / ")}`
        : (m.description || "");
      return `
        <button type="button" class="picker-opt ${selected ? "is-selected" : ""}" data-pick-val="${escapeHtml(m.id)}">
          <div class="picker-opt-main">
            <span class="picker-opt-title">${escapeHtml(m.displayName || m.id)}</span>
            ${efforts ? `<span class="picker-opt-desc">${escapeHtml(efforts)}</span>` : ""}
          </div>
          ${selected ? `<span class="picker-opt-check">✓</span>` : ""}
        </button>
      `;
    }).join("");
    return;
  }

  if (mode.endsWith("-effort")) {
    titleEl.textContent = "思考强度";
    await ensureModelsLoaded(provider);
    const modelId = isChat ? state.activeThread?.model : state.newModel;
    const entry = findModelEntry(provider, modelId);
    const efforts = Array.isArray(entry?.supportedReasoningEfforts) && entry.supportedReasoningEfforts.length
      ? entry.supportedReasoningEfforts
      : ["low", "medium", "high"];
    const currentEffort = isChat
      ? (state.activeThread?.reasoningEffort || entry?.defaultReasoningEffort || efforts[0])
      : (state.newEffort || entry?.defaultReasoningEffort || efforts[0]);
    listEl.innerHTML = efforts.map((ef) => {
      const info = EFFORT_LABELS[ef] || { label: ef, desc: "" };
      const selected = ef === currentEffort;
      return `
        <button type="button" class="picker-opt ${selected ? "is-selected" : ""}" data-pick-val="${escapeHtml(ef)}">
          <div class="picker-opt-main">
            <span class="picker-opt-title">${escapeHtml(info.label)}</span>
            ${info.desc ? `<span class="picker-opt-desc">${escapeHtml(info.desc)}</span>` : ""}
          </div>
          ${selected ? `<span class="picker-opt-check">✓</span>` : ""}
        </button>
      `;
    }).join("");
    $("pickerSheetBackdrop").hidden = false;
    return;
  }

  if (mode.endsWith("-perm")) {
    titleEl.textContent = "执行权限";
    const currentPerm = isChat
      ? (state.activeThread?.permissionMode || "workspace")
      : (state.newPermissionMode || "workspace");
    listEl.innerHTML = PERMISSION_OPTIONS.map((opt) => {
      const selected = opt.id === currentPerm;
      return `
        <button type="button" class="picker-opt ${selected ? "is-selected" : ""}" data-pick-val="${escapeHtml(opt.id)}">
          <div class="picker-opt-main">
            <span class="picker-opt-title">${escapeHtml(opt.label)}</span>
            <span class="picker-opt-desc">${escapeHtml(opt.desc)}</span>
          </div>
          ${selected ? `<span class="picker-opt-check">✓</span>` : ""}
        </button>
      `;
    }).join("");
    $("pickerSheetBackdrop").hidden = false;
  }
}

function closePickerSheet() {
  $("pickerSheetBackdrop").hidden = true;
  state.pickerMode = "";
}

async function applyPickerValue(value) {
  const mode = state.pickerMode;
  closePickerSheet();
  if (!mode) return;

  if (mode.startsWith("new-")) {
    if (mode === "new-model") {
      state.newModel = value;
      const entry = findModelEntry(state.newProvider, value);
      const effs = Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [];
      if (effs.length && !effs.includes(state.newEffort)) {
        state.newEffort = entry.defaultReasoningEffort || effs[0];
      }
    } else if (mode === "new-effort") {
      state.newEffort = value;
    } else if (mode === "new-perm") {
      state.newPermissionMode = value;
    }
    renderNewControlChips();
    return;
  }

  const t = state.activeThread;
  if (!t) return;
  const payload = { threadId: t.id };
  if (mode === "chat-model") {
    t.model = value;
    payload.model = value;
    const entry = findModelEntry(t.provider, value);
    const effs = Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [];
    if (effs.length && !effs.includes(t.reasoningEffort)) {
      t.reasoningEffort = entry.defaultReasoningEffort || effs[0];
      payload.effort = t.reasoningEffort;
    }
  } else if (mode === "chat-effort") {
    t.reasoningEffort = value;
    payload.effort = value;
  } else if (mode === "chat-perm") {
    t.permissionMode = value;
    payload.permissionMode = value;
  }
  renderChatControlChips();
  try {
    const res = await apiPost("/api/thread/prefs", payload);
    if (res?.autoApprovedCount > 0) {
      showToast(`已切换并自动放行 ${res.autoApprovedCount} 项待审批`);
    } else {
      showToast("已更新当前会话配置");
    }
  } catch (err) {
    showToast(`配置保存失败：${err.message}`);
  }
}

function applyLoadedThreadData(threadId, data, { forceScroll = false } = {}) {
  if (!data || threadId !== state.activeThreadId) return;
  const threadObj = data.thread || data;
  const turns = Array.isArray(threadObj?.turns) ? threadObj.turns : [];
  const lastTurn = turns.length ? turns[turns.length - 1] : null;
  const hasExplicitLiveFlag = typeof threadObj?.live === "boolean";
  const activityStatus = String(data.activity?.status || "").trim();
  const hasActiveActivity = activityStatus === "running" || activityStatus === "inProgress";
  const hasExplicitNonRunningActivity = Boolean(activityStatus && !hasActiveActivity);
  const hasStreamingEvidence = Boolean(data.streaming && (data.streaming.text || data.streaming.thought));
  const hasRealRunningEvidence = Boolean(hasActiveActivity || hasStreamingEvidence);
  const rawServerRunning = hasExplicitLiveFlag
    ? Boolean(threadObj.live || hasRealRunningEvidence)
    : Boolean(hasRealRunningEvidence || (!hasExplicitNonRunningActivity && lastTurn?.status === "inProgress"));

  // 先核对乐观消息是否已落盘，再决定是否需要保留“正在处理”保护
  reconcilePendingUserMessages({ ...threadObj, id: threadId }, turns);
  const sendProtected = isThreadSendProtected(threadId, { windowMs: 45_000 });
  const falseStreak = Number(state.liveFalseStreakByThread.get(threadId) || 0);
  // 若轮询已连续确认 activity=false，而 /api/thread 仅残留无 activity/无 inProgress 的僵尸 live=true，不再反向拉活
  const serverRunning = rawServerRunning && !(falseStreak >= 2 && !hasRealRunningEvidence);
  const keepDebouncedLive = Boolean(
    !serverRunning
    && state.activeThread?.id === threadId
    && state.livePhaseByThread.has(threadId)
    && falseStreak < 2,
  );

  const prevTurns = (state.activeThread?.id === threadId && Array.isArray(state.activeThread?.turns)) ? state.activeThread.turns : [];
  const prevLastItems = prevTurns.length && Array.isArray(prevTurns[prevTurns.length - 1]?.items)
    ? prevTurns[prevTurns.length - 1].items.length
    : 0;
  const nextLastItems = Array.isArray(lastTurn?.items) ? lastTurn.items.length : 0;
  const turnsAdvanced = state.activeThread?.id === threadId && (turns.length > prevTurns.length || nextLastItems > prevLastItems);

  if (serverRunning) {
    threadObj.live = true;
    state.liveFalseStreakByThread.delete(threadId);
    ensureLiveStartedAt(threadId, Number(lastTurn?.startedAt || 0));
    const actPhase = String(data.activity?.phase || "").trim();
    if (actPhase) {
      state.livePhaseByThread.set(threadId, formatLivePhaseLabel(actPhase, threadObj?.provider));
    } else if (!state.livePhaseByThread.has(threadId)) {
      state.livePhaseByThread.set(threadId, `${providerName(threadObj?.provider)} 正在处理…`);
    }
    if (state.retiringLiveText && (turnsAdvanced || isTextAlreadyPersistedInTurns(turns, state.streamingText))) {
      state.streamingText = "";
      state.retiringLiveText = false;
    }
    if (state.retiringLiveThought && (turnsAdvanced || isThoughtAlreadyPersistedInTurns(turns, state.streamingThought))) {
      state.streamingThought = "";
      state.retiringLiveThought = false;
    }
  } else if (sendProtected || keepDebouncedLive) {
    // 发送请求仍在加载会话上下文，或仅有单次瞬态抖动：保持运行态防“正在处理”闪消失
    threadObj.live = true;
  } else {
    // 服务端已明确结束且最新 turns 已拿到：与下文 renderChatStream() 同帧无缝替换，杜绝空窗闪烁
    threadObj.live = false;
    const preservedStreak = falseStreak >= 2 ? falseStreak : 0;
    clearLiveTrackingForThread(threadId);
    if (preservedStreak) state.liveFalseStreakByThread.set(threadId, preservedStreak);
    state.streamingText = "";
    state.streamingThought = "";
    state.streamingTurnId = "";
    state.retiringLiveText = false;
    state.retiringLiveThought = false;
  }
  state.activeThread = threadObj;
  state.loadingThreadId = "";
  if (typeof data.activityCursor === "string" && data.activityCursor) {
    state.activityCursor = data.activityCursor;
  }
  state.queuedTurns = Array.isArray(data.queuedTurns) ? data.queuedTurns : [];
  if (Array.isArray(data.pendingRequests)) {
    const others = state.pendingRequests.filter((r) => r.threadId !== threadId);
    state.pendingRequests = [...others, ...data.pendingRequests];
  }
  if (data.streaming && typeof data.streaming.text === "string" && data.streaming.text && !state.streamingText) {
    state.streamingText = data.streaming.text;
  }
  if (data.plan) {
    updateLivePlanForThread(threadId, data.plan, data.streaming?.turnId || "");
  }
  renderChatHeader();
  renderChatStream();
  renderTaskPlanDock();
  renderApprovalDock();
  renderQueuedStrip();
  if (forceScroll) scrollChatToBottomIfAuto(true);
  if (threadObj?.provider) {
    void ensureModelsLoaded(threadObj.provider).then(() => {
      if (state.activeThreadId === threadId) renderChatControlChips();
    }).catch(() => {});
  }
}

/* 页面切换 */
function showHomeView({ pushState = false } = {}) {
  state.activeThreadId = "";
  state.loadingThreadId = "";
  state.activeThread = null;
  state.queuedTurns = [];
  state.streamingText = "";
  state.streamingThought = "";
  state.streamingTurnId = "";
  state.retiringLiveText = false;
  state.retiringLiveThought = false;
  state.activityCursor = "";
  state.lastRenderedStreamKey = "";
  state.lastRenderedStreamThreadId = "";
  state.lockConflict = null;
  state.planDockExpanded = null;
  clearLiveTurnBox();
  stopMobiusLoaderLoop();
  renderTaskPlanDock();
  renderLockConflictDock();
  $("chatView").hidden = true;
  $("homeView").hidden = false;
  renderThreadList();
  if (pushState) {
    history.pushState({ view: "home" }, "", "/m");
  }
}

async function openThread(threadId, { pushState = true, seedThread = null } = {}) {
  if (!threadId) return;
  state.activeThreadId = threadId;
  state.streamingText = "";
  state.streamingThought = "";
  state.streamingTurnId = "";
  state.retiringLiveText = false;
  state.retiringLiveThought = false;
  state.activityCursor = "";
  state.lastRenderedStreamKey = "";
  state.lastRenderedStreamThreadId = "";
  state.planDockExpanded = null;
  if (state.lockConflict?.threadId !== threadId) {
    state.lockConflict = null;
  }
  state.autoScroll = true;

  const cached = state.threadCache.get(threadId)?.data || null;
  const summary = state.threads.find((t) => t.id === threadId);
  const hasSeedWithPending = Boolean(seedThread && state.pendingUserMessages.get(threadId)?.length);

  $("homeView").hidden = true;
  $("chatView").hidden = false;

  if (pushState) {
    history.pushState({ view: "chat", threadId }, "", `/m?thread=${encodeURIComponent(threadId)}`);
  }

  if (cached) {
    // 命中内存缓存：0ms 秒开历史对话，随后静默后台同步最新 turn
    state.loadingThreadId = "";
    clearLiveTurnBox();
    applyLoadedThreadData(threadId, cached, { forceScroll: true });
    renderLockConflictDock();
    void loadActiveThread(threadId, { forceScroll: false, silent: true });
    return;
  }

  if (hasSeedWithPending) {
    // 新建/分叉任务：立刻渲染用户刚发的消息气泡 + 3D 橙色点魔方，无需干等接口往返
    state.loadingThreadId = "";
    state.activeThread = { ...seedThread, live: true, turns: Array.isArray(seedThread.turns) ? seedThread.turns : [] };
    clearLiveTurnBox();
    renderChatHeader();
    renderChatStream({ forceDom: true });
    renderApprovalDock();
    renderLockConflictDock();
    renderQueuedStrip();
    scrollChatToBottomIfAuto(true);
    void loadActiveThread(threadId, { forceScroll: false, silent: true });
    return;
  }

  state.loadingThreadId = threadId;
  if (summary) {
    state.activeThread = { ...summary, turns: [] };
  } else if (seedThread) {
    state.activeThread = { ...seedThread, turns: [] };
  }
  renderChatHeader();
  clearLiveTurnBox();
  renderTaskPlanDock();
  $("chatStream").innerHTML = renderMobiusLoader("正在加载会话…");
  ensureMobiusLoaderLoop();
  renderApprovalDock();
  renderLockConflictDock();
  renderQueuedStrip();

  if (summary?.provider) {
    void ensureModelsLoaded(summary.provider).then(() => renderChatControlChips()).catch(() => {});
  }
  await loadActiveThread(threadId, { forceScroll: true });
}

async function loadActiveThread(threadId, { forceScroll = false, silent = false } = {}) {
  if (!threadId || threadId !== state.activeThreadId) return;
  if (state.threadReloadInFlight === threadId) {
    state.pendingReloadAfterFlight = true;
    return;
  }
  const wasInitialLoad = state.loadingThreadId === threadId;
  state.threadReloadInFlight = threadId;
  state.pendingReloadAfterFlight = false;
  state.lastThreadReloadAt = Date.now();
  try {
    const data = await fetchThreadCompact(threadId);
    if (threadId !== state.activeThreadId) return;
    applyLoadedThreadData(threadId, data, { forceScroll });
  } catch (err) {
    if (threadId === state.activeThreadId) {
      if (wasInitialLoad) {
        state.loadingThreadId = "";
        clearLiveTurnBox();
        stopMobiusLoaderLoop();
        const stream = $("chatStream");
        if (stream) {
          stream.innerHTML = `<div class="empty-state is-error"><div>会话加载失败：${escapeHtml(err.message || "网络异常")}</div><button type="button" class="inline-retry-btn" id="retryThreadBtn">重新加载</button></div>`;
          state.lastRenderedStreamKey = "";
          const btn = $("retryThreadBtn");
          if (btn) {
            btn.addEventListener("click", () => {
              state.loadingThreadId = threadId;
              clearLiveTurnBox();
              stream.innerHTML = renderMobiusLoader("正在加载会话…");
              ensureMobiusLoaderLoop();
              void loadActiveThread(threadId, { forceScroll: true });
            });
          }
        }
      }
      if (!silent || wasInitialLoad) {
        showToast(`加载失败：${err.message}`);
      }
    }
  } finally {
    if (state.threadReloadInFlight === threadId) {
      state.threadReloadInFlight = "";
      if (state.pendingReloadAfterFlight && state.activeThreadId === threadId) {
        state.pendingReloadAfterFlight = false;
        scheduleActiveThreadReload(420, { force: false });
      }
    }
  }
}

function scheduleActiveThreadReload(delayMs = 300, { force = false } = {}) {
  if (!state.activeThreadId) return;
  const targetId = state.activeThreadId;
  clearTimeout(reloadActiveTimer);
  let wait = delayMs;
  if (!force) {
    // 活跃工具调用高频触发时合并节流，兼顾实时同步与隧道吞吐
    const elapsed = Date.now() - state.lastThreadReloadAt;
    const minInterval = 700;
    if (elapsed < minInterval) wait = Math.max(delayMs, minInterval - elapsed);
  }
  reloadActiveTimer = setTimeout(() => {
    void loadActiveThread(targetId, { silent: true });
  }, wait);
}

function hydrateCachedThreads() {
  try {
    const raw = localStorage.getItem(THREADS_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length) {
      state.threads = parsed.filter((t) => ALLOWED_PROVIDERS.has(t.provider));
      if (state.threads.length) {
        renderThreadList();
        return true;
      }
    }
  } catch {}
  return false;
}

async function refreshThreads({ silent = false } = {}) {
  try {
    if (!state.profiles.length) {
      void apiGet("/health").then((h) => {
        if (h?.profiles) state.profiles = h.profiles.filter((p) => ALLOWED_PROVIDERS.has(p.provider));
      }).catch(() => {});
    }
    const thData = await apiGet("/api/threads?limit=80");
    state.threads = (Array.isArray(thData.threads) ? thData.threads : [])
      .filter((t) => ALLOWED_PROVIDERS.has(t.provider));
    syncRunningThreadsFromList(state.threads);
    try {
      localStorage.setItem(THREADS_CACHE_KEY, JSON.stringify(state.threads.slice(0, 60)));
    } catch {}
    stopMobiusLoaderLoop();
    renderThreadList();
    if (state.activeThreadId) {
      const updatedSummary = state.threads.find((t) => t.id === state.activeThreadId);
      if (updatedSummary && state.activeThread) {
        const protectActiveLive = isThreadSendProtected(state.activeThreadId, { windowMs: 45_000 })
          || state.livePhaseByThread.has(state.activeThreadId);
        const confirmedIdle = Number(state.liveFalseStreakByThread.get(state.activeThreadId) || 0) >= 2;
        if (updatedSummary.live && !confirmedIdle) {
          state.activeThread.live = true;
        } else if (!updatedSummary.live && !protectActiveLive) {
          state.activeThread.live = false;
        }
        state.activeThread.name = updatedSummary.name || state.activeThread.name;
        renderChatHeader();
      }
    }
  } catch (err) {
    if (!silent) showToast(`刷新任务失败：${err.message}`);
  }
}

function scheduleRefreshThreads(delayMs = 450) {
  clearTimeout(refreshListTimer);
  refreshListTimer = setTimeout(() => {
    void refreshThreads({ silent: true });
  }, delayMs);
}

/* 发送指令 / 排队 / 中止 */
async function handleSendPrompt() {
  const input = $("promptInput");
  const rawText = String(input?.value || "").trim();
  const thread = state.activeThread;
  const attachSnapshot = state.chatAttachments.slice();
  if ((!rawText && !attachSnapshot.length) || !thread || state.sending) return;

  state.sending = true;
  state.sendingThreadId = thread.id;
  updateComposerButtons();
  const running = isThreadRunning(thread);

  const opts = {
    model: thread.model || "",
    effort: thread.reasoningEffort || "",
    permissionMode: thread.permissionMode || "workspace",
  };

  try {
    const { images, extraText, savedFiles } = await uploadAndPrepareAttachments(thread.id, attachSnapshot);
    const baseText = rawText || (images.length && !extraText ? "请查看我上传的图片。" : "请查看我上传的附件。");
    const text = `${baseText}${extraText}`.trim();
    const optimisticMedia = [
      ...images.map((img) => ({
        kind: "image",
        previewUrl: img.dataUrl,
        downloadUrl: img.dataUrl,
        name: img.name || "image.jpg",
      })),
      ...savedFiles
        .map((sf) => buildMediaUrls(sf.path, thread.id, { name: sf.name, sizeLabel: sf.sizeLabel }))
        .filter(Boolean),
    ];
    const displayText = rawText;

    if (running) {
      // 运行中优先实时引导（steer: true），立即乐观上屏；若该智能体不支持实时引导则自动降级排队
      const turns = Array.isArray(thread.turns) ? thread.turns : [];
      const activeTurn = turns.length ? turns[turns.length - 1] : null;
      input.value = "";
      resizeTextarea(input);
      clearAttachments("chat");
      state.autoScroll = true;
      const pendingEntry = addPendingUserMessage(thread.id, baseText, thread.turns, {
        displayText: displayText || (optimisticMedia.length ? "" : baseText),
        media: optimisticMedia,
        isSteer: true,
      });
      const stream = $("chatStream");
      if (stream && pendingEntry && state.loadingThreadId !== thread.id) {
        stream.appendChild(parseStreamBlockElement(renderOptimisticBubbleHtml(pendingEntry)));
        state.lastRenderedStreamKey = "";
        renderLiveTurn();
      }
      scrollChatToBottomIfAuto(true);

      try {
        await apiPost("/api/turn", {
          threadId: thread.id,
          cwd: stripWinLongPrefix(thread.cwd),
          text,
          images,
          steer: true,
          expectedTurnId: activeTurn?.id || state.streamingTurnId || "",
          ...opts,
        });
        showToast("已发送实时引导");
        scheduleActiveThreadReload(650, { force: true });
      } catch (steerErr) {
        if (pendingEntry) removePendingUserMessage(thread.id, pendingEntry.id);
        const errStatus = Number(steerErr?.status || 0);
        const errMsg = String(steerErr?.message || "");
        const canFallbackToQueue = (
          errStatus === 400 || errStatus === 409 || errStatus === 422 || errStatus === 501
          || /steer|实时引导|暂不支持|不支持引导|thread_busy|active writer|正在运行|占用/i.test(errMsg)
        );
        if (!canFallbackToQueue) {
          input.value = rawText;
          resizeTextarea(input);
          renderChatStream({ forceDom: true });
          scheduleActiveThreadReload(300, { force: true });
          throw steerErr;
        }
        // 若不支持实时引导，自动降级加入队列，不丢消息
        try {
          const res = await apiPost("/api/thread/queue", {
            threadId: thread.id,
            text,
            images,
            ...opts,
          });
          if (Array.isArray(res?.queuedTurns)) {
            state.queuedTurns = res.queuedTurns;
            renderQueuedStrip();
          }
          renderChatStream({ forceDom: true });
          showToast("暂不支持实时引导，已自动加入队列", 2600);
        } catch {
          input.value = rawText;
          resizeTextarea(input);
          renderChatStream({ forceDom: true });
          throw steerErr;
        }
      }
    } else {
      // 乐观立即上屏：直接把用户消息气泡增量追加到 #chatStream 底部（零重排、不重解析旧 Markdown），再展示 3D 魔方处理状态
      input.value = "";
      resizeTextarea(input);
      clearAttachments("chat");
      state.autoScroll = true;
      const pendingEntry = addPendingUserMessage(thread.id, baseText, thread.turns, {
        displayText: displayText || (optimisticMedia.length ? "" : baseText),
        media: optimisticMedia,
      });
      state.livePhaseByThread.set(thread.id, `${providerName(thread.provider)} 正在处理…`);
      state.liveFalseStreakByThread.delete(thread.id);
      state.liveStartedAtByThread.set(thread.id, Date.now());
      trackRunningThread(thread.id, { provider: thread.provider, title: thread.name });
      state.streamingText = "";
      state.streamingThought = "";
      state.retiringLiveText = false;
      state.retiringLiveThought = false;
      if (state.activeThread) state.activeThread.live = true;
      renderChatHeader();
      const stream = $("chatStream");
      if (stream && pendingEntry && state.loadingThreadId !== thread.id) {
        const emptyNode = stream.querySelector(":scope > .empty-state");
        if (emptyNode) emptyNode.remove();
        const optHtml = renderOptimisticBubbleHtml(pendingEntry);
        stream.appendChild(parseStreamBlockElement(optHtml));
        state.lastRenderedStreamKey = "";
        state.lastRenderedStreamThreadId = thread.id;
        renderLiveTurn();
      } else {
        renderChatStream({ forceDom: true });
      }
      scrollChatToBottomIfAuto(true);

      try {
        state.lockConflict = null;
        renderLockConflictDock();
        await apiPost("/api/turn", {
          threadId: thread.id,
          cwd: stripWinLongPrefix(thread.cwd),
          text,
          images,
          ...opts,
        });
        scheduleActiveThreadReload(650, { force: true });
      } catch (sendErr) {
        if (pendingEntry) removePendingUserMessage(thread.id, pendingEntry.id);
        untrackRunningThread(thread.id);
        clearLiveTrackingForThread(thread.id);
        if (state.activeThread?.id === thread.id) state.activeThread.live = false;
        input.value = rawText;
        resizeTextarea(input);
        renderChatHeader();
        renderChatStream({ forceDom: true });
        const errMsg = String(sendErr?.message || "");
        const isCodexLock = thread.provider === "codex" && (
          Number(sendErr?.status) === 409
          || /already has an active writer|active writer|会话锁|本地.*占用/i.test(errMsg)
        );
        if (isCodexLock) {
          state.lockConflict = { threadId: thread.id, text, opts, message: errMsg };
          renderLockConflictDock();
          showToast("桌面端正在占用该会话，可点「分叉续写」或「交由桌面排队」", 3200);
          return;
        }
        throw sendErr;
      }
    }
  } catch (err) {
    showToast(`发送失败：${err.message}`, 3200);
  } finally {
    const finishedThreadId = state.sendingThreadId;
    state.sending = false;
    state.sendingThreadId = "";
    updateComposerButtons();
    if (finishedThreadId && finishedThreadId === state.activeThreadId) {
      renderLiveTurn();
    }
  }
}

async function handleStopTurn() {
  const thread = state.activeThread;
  if (!thread) return;
  const tid = thread.id;
  const stopBtn = $("stopBtn");
  if (stopBtn?.disabled) return;
  if (stopBtn) stopBtn.disabled = true;

  // 0ms 即时反馈：先切换状态文字与顶栏徽章，避免等待公网往返和后端 2s 轮询时像“没点上”
  untrackRunningThread(tid);
  const prevPhase = state.livePhaseByThread.get(tid) || `${providerName(thread.provider)} 正在处理…`;
  state.livePhaseByThread.set(tid, "正在停止…");
  const badge = $("chatStateBadge");
  if (badge && !badge.hidden) badge.textContent = "停止中";
  renderLiveTurn();

  try {
    await apiPost("/api/interrupt", {
      threadId: tid,
      turnId: state.streamingTurnId || "",
    });
    if (state.activeThreadId === tid) {
      clearLiveTrackingForThread(tid);
      state.liveFalseStreakByThread.set(tid, 99);
      if (state.activeThread) state.activeThread.live = false;
      state.streamingTurnId = "";
      renderChatHeader();
      renderLiveTurn();
      scheduleActiveThreadReload(180, { force: true });
    }
    showToast("已停止当前任务");
    scheduleRefreshThreads(300);
  } catch (err) {
    if (state.activeThreadId === tid) {
      state.livePhaseByThread.set(tid, prevPhase);
      renderChatHeader();
      renderLiveTurn();
    }
    showToast(`停止失败：${err.message}`, 3000);
  } finally {
    if (stopBtn) stopBtn.disabled = false;
  }
}

/* 新建任务 + 新建工作区弹层 */
function renderRecentDirChips() {
  const dirs = [];
  const seen = new Set();
  const pushDir = (d) => {
    const clean = stripWinLongPrefix(d);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(clean);
  };
  for (const t of state.threads) {
    pushDir(t.cwd);
    if (dirs.length >= 6) break;
  }
  for (const f of state.workspacesInfo?.folders || []) {
    pushDir(f.path);
    if (dirs.length >= 10) break;
  }
  const chipsRoot = $("recentDirChips");
  const cwdInput = $("newCwdInput");
  if (dirs.length && !cwdInput.value.trim()) {
    cwdInput.value = dirs[0];
  }
  chipsRoot.innerHTML = dirs.slice(0, 8).map((d) => {
    const active = cwdInput.value.trim().toLowerCase() === d.toLowerCase();
    return `<button type="button" class="dir-chip ${active ? "is-active" : ""}" data-pick-dir="${escapeHtml(d)}">${escapeHtml(shortDirName(d))}</button>`;
  }).join("");
}

function renderWsBaseChips() {
  const root = $("wsBaseChips");
  if (!root) return;
  const bases = state.workspacesInfo?.baseDirs || [];
  if (!state.selectedWsParent && bases.length) {
    state.selectedWsParent = bases[0].path;
  }
  root.innerHTML = bases.map((b) => {
    const active = state.selectedWsParent.toLowerCase() === b.path.toLowerCase();
    return `<button type="button" class="dir-chip ${active ? "is-active" : ""}" data-ws-base="${escapeHtml(b.path)}">${escapeHtml(b.label)}</button>`;
  }).join("");
}

async function openNewSheet() {
  $("createWsBox").hidden = true;
  $("newSheetBackdrop").hidden = false;
  renderRecentDirChips();
  await ensureModelsLoaded(state.newProvider);
  renderNewControlChips();
  if (!state.workspacesInfo) {
    apiGet("/api/fs/workspaces").then((info) => {
      state.workspacesInfo = info;
      state.selectedWsParent = info?.defaultBaseDir || "";
      renderWsBaseChips();
      renderRecentDirChips();
    }).catch(() => {});
  } else {
    renderWsBaseChips();
  }
  setTimeout(() => $("newPromptInput")?.focus(), 80);
}

function closeNewSheet() {
  $("newSheetBackdrop").hidden = true;
}

async function handleCreateWorkspace() {
  const input = $("newWsNameInput");
  const btn = $("confirmCreateWsBtn");
  const name = String(input?.value || "").trim();
  if (!name) {
    showToast("请输入新工作区名称");
    return;
  }
  btn.disabled = true;
  try {
    const res = await apiPost("/api/fs/create-workspace", {
      parentDir: state.selectedWsParent || "",
      name,
    });
    if (res?.path) {
      $("newCwdInput").value = res.path;
      if (state.workspacesInfo?.folders) {
        state.workspacesInfo.folders.unshift({ name: res.name, path: res.path });
      }
      renderRecentDirChips();
      input.value = "";
      $("createWsBox").hidden = true;
      showToast(res.created ? `已创建工作区：${res.name}` : `已选中已有目录：${res.name}`);
    }
  } catch (err) {
    showToast(`创建失败：${err.message}`, 3200);
  } finally {
    btn.disabled = false;
  }
}

async function submitNewTask() {
  const btn = $("submitNewTaskBtn");
  const rawPrompt = String($("newPromptInput")?.value || "").trim();
  const cwd = String($("newCwdInput")?.value || "").trim();
  const attachSnapshot = state.newAttachments.slice();
  if (!rawPrompt && !attachSnapshot.length) {
    showToast("请先输入任务指令或添加附件");
    return;
  }
  const provider = state.newProvider;
  const matchedProfile = state.profiles.find((p) => p.provider === provider);
  const profileId = matchedProfile?.id || (provider === "antigravity" ? "desktop" : "default");

  btn.disabled = true;
  btn.textContent = attachSnapshot.length ? "上传并启动中…" : "启动中…";
  try {
    const { images, extraText, savedFiles } = await uploadAndPrepareAttachments("", attachSnapshot);
    const basePrompt = rawPrompt || (images.length && !extraText ? "请查看我上传的图片。" : "请查看我上传的附件。");
    const prompt = `${basePrompt}${extraText}`.trim();
    const res = await apiPost("/api/thread/new", {
      provider,
      profileId,
      cwd,
      text: prompt,
      images,
      model: state.newModel || "",
      effort: state.newEffort || "",
      permissionMode: state.newPermissionMode || "workspace",
    });
    const newThread = res?.thread || null;
    const newId = newThread?.id || res?.threadId || res?.id || "";
    $("newPromptInput").value = "";
    clearAttachments("new");
    closeNewSheet();
    void refreshThreads();
    if (newId) {
      const optimisticMedia = [
        ...images.map((img) => ({
          kind: "image",
          previewUrl: img.dataUrl,
          downloadUrl: img.dataUrl,
          name: img.name || "image.jpg",
        })),
        ...savedFiles
          .map((sf) => buildMediaUrls(sf.path, newId, { name: sf.name, sizeLabel: sf.sizeLabel }))
          .filter(Boolean),
      ];
      addPendingUserMessage(newId, basePrompt, [], {
        displayText: rawPrompt || (optimisticMedia.length ? "" : basePrompt),
        media: optimisticMedia,
      });
      state.livePhaseByThread.set(newId, `${providerName(provider)} 正在处理…`);
      state.liveFalseStreakByThread.delete(newId);
      state.liveStartedAtByThread.set(newId, Date.now());
      trackRunningThread(newId, { provider, title: newThread?.name || prompt.slice(0, 42) });
      await openThread(newId, {
        seedThread: newThread || {
          id: newId,
          provider,
          profileId,
          cwd,
          name: prompt.slice(0, 42),
          model: state.newModel || "",
          reasoningEffort: state.newEffort || "",
          permissionMode: state.newPermissionMode || "workspace",
          live: true,
          turns: [],
        },
      });
    } else {
      showToast("任务已发起");
    }
  } catch (err) {
    showToast(`发起失败：${err.message}`, 3500);
  } finally {
    btn.disabled = false;
    btn.textContent = "开始任务";
  }
}

/* 额度与连接弹层 */
function openQuotaSheet() {
  renderQuotaSheet();
  $("quotaSheetBackdrop").hidden = false;
  void refreshQuotas({ force: false });
}

function closeQuotaSheet() {
  $("quotaSheetBackdrop").hidden = true;
}

/* 手机通知系统（原生通知桥接 + PWA Web Notification + 应用内悬浮横幅 + 电脑端直推配置） */
function mergeNotifyPrefs(raw = {}, base = DEFAULT_NOTIFY_PREFS) {
  const src = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : DEFAULT_NOTIFY_PREFS;
  const rawWh = src.webhook && typeof src.webhook === "object" ? src.webhook : {};
  const bWh = b.webhook && typeof b.webhook === "object" ? b.webhook : DEFAULT_NOTIFY_PREFS.webhook;
  const preset = WEBHOOK_PRESETS_UI.some((p) => p.id === rawWh.preset)
    ? rawWh.preset
    : (WEBHOOK_PRESETS_UI.some((p) => p.id === bWh.preset) ? bWh.preset : "serverchan");
  return {
    enabled: Boolean(src.enabled ?? b.enabled ?? false),
    onTaskCompleted: (src.onTaskCompleted ?? b.onTaskCompleted ?? true) !== false,
    onApprovalRequired: (src.onApprovalRequired ?? b.onApprovalRequired ?? true) !== false,
    onModelIssue: (src.onModelIssue ?? b.onModelIssue ?? true) !== false,
    onlyWhenBackground: (src.onlyWhenBackground ?? b.onlyWhenBackground ?? true) !== false,
    sound: (src.sound ?? b.sound ?? true) !== false,
    vibrate: (src.vibrate ?? b.vibrate ?? true) !== false,
    quotaLowThreshold: Number.isFinite(Number(src.quotaLowThreshold ?? b.quotaLowThreshold))
      ? Math.max(0, Math.min(50, Math.round(Number(src.quotaLowThreshold ?? b.quotaLowThreshold))))
      : 10,
    webhook: {
      enabled: Boolean(rawWh.enabled ?? bWh.enabled ?? false),
      preset,
      url: String(rawWh.url ?? bWh.url ?? "").trim(),
      secretConfigured: Boolean(rawWh.secretConfigured ?? bWh.secretConfigured ?? false),
    },
  };
}

function loadNotifyPrefsLocal() {
  try {
    const raw = localStorage.getItem(NOTIFY_STORAGE_KEY);
    if (raw) {
      state.notifyPrefs = mergeNotifyPrefs(JSON.parse(raw), DEFAULT_NOTIFY_PREFS);
    }
  } catch {}
  try {
    const rawRecent = localStorage.getItem(NOTIFY_RECENT_KEY);
    if (rawRecent) {
      const parsed = JSON.parse(rawRecent);
      if (Array.isArray(parsed)) {
        state.recentNotices = parsed.slice(0, 15);
      }
    }
  } catch {}
}

function saveNotifyPrefsLocal() {
  try {
    localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(state.notifyPrefs));
  } catch {}
}

function saveRecentNoticesLocal() {
  try {
    localStorage.setItem(NOTIFY_RECENT_KEY, JSON.stringify(state.recentNotices.slice(0, 15)));
  } catch {}
}

function hasNativeNotificationBridge() {
  return Boolean(window.HarmonyBridge && typeof window.HarmonyBridge.showNotification === "function");
}

function isLegacyNativeShell() {
  return Boolean(window.HarmonyBridge && typeof window.HarmonyBridge.showNotification !== "function");
}

function trackRunningThread(threadId, meta = {}) {
  const tid = String(threadId || "").trim();
  if (!tid) return;
  const prev = state.runningThreadsSnapshot.get(tid);
  state.runningThreadsSnapshot.set(tid, {
    provider: String(meta.provider || prev?.provider || "").trim(),
    title: String(meta.title || prev?.title || "").trim(),
    startedAt: prev?.startedAt || Date.now(),
  });
}

function untrackRunningThread(threadId) {
  const tid = String(threadId || "").trim();
  if (!tid) return;
  state.runningThreadsSnapshot.delete(tid);
}

function triggerPollingTurnCompleted(threadId, meta = {}) {
  const tid = String(threadId || "").trim();
  if (!tid) return;
  untrackRunningThread(tid);
  const lastAt = state.lastCompletedNoticeAtByThread.get(tid) || 0;
  if (Date.now() - lastAt < 15_000) return;

  const pName = providerName(meta.provider || (state.activeThread?.id === tid ? state.activeThread.provider : ""));
  const titleLabel = resolveLocalThreadTitle(tid, meta.title);
  let rawMsg = "";
  if (state.activeThread?.id === tid && Array.isArray(state.activeThread.turns)) {
    const turns = state.activeThread.turns;
    for (let i = turns.length - 1; i >= 0 && !rawMsg; i -= 1) {
      const items = Array.isArray(turns[i]?.items) ? turns[i].items : [];
      for (let j = items.length - 1; j >= 0; j -= 1) {
        if (items[j]?.type === "agentMessage" && items[j].text) {
          rawMsg = String(items[j].text);
          break;
        }
      }
    }
  }
  const preview = rawMsg
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 68);
  deliverMobileNotice({
    kind: "task_completed",
    severity: "normal",
    title: `任务已完成 · ${pName}`,
    body: `「${titleLabel}」${preview || "已执行完毕，点击查看结果"}`,
    threadId: tid,
    provider: String(meta.provider || ""),
    dedupeKey: `completed:${tid}:poll_${Math.floor(Date.now() / 12_000)}`,
    createdAtMs: Date.now(),
  });
}

function syncRunningThreadsFromList(threads = []) {
  const now = Date.now();
  const byId = new Map();
  for (const t of threads) {
    if (!t?.id) continue;
    byId.set(t.id, t);
    if (t.live) {
      trackRunningThread(t.id, { provider: t.provider, title: t.name });
    }
  }
  for (const [tid, prev] of Array.from(state.runningThreadsSnapshot.entries())) {
    const found = byId.get(tid);
    if (!found || found.live) continue;
    const hasPending = Boolean(state.pendingUserMessages.get(tid)?.length);
    if (hasPending || (now - Number(prev.startedAt || 0)) < 3_500) continue;
    triggerPollingTurnCompleted(tid, {
      provider: found.provider || prev.provider,
      title: found.name || prev.title,
    });
  }
}

function getDeviceNotificationPermission() {
  try {
    if (window.HarmonyBridge && typeof window.HarmonyBridge.getNotificationPermission === "function") {
      const res = String(window.HarmonyBridge.getNotificationPermission() || "").trim().toLowerCase();
      if (res === "granted" || res === "denied" || res === "prompt") return res;
    }
  } catch {}
  if (typeof Notification !== "undefined" && Notification) {
    const perm = String(Notification.permission || "default").toLowerCase();
    if (perm === "granted") return "granted";
    if (perm === "denied") return "denied";
    return "prompt";
  }
  return "in-app";
}

async function requestDeviceNotificationPermission() {
  try {
    if (window.HarmonyBridge && typeof window.HarmonyBridge.requestNotificationPermission === "function") {
      window.HarmonyBridge.requestNotificationPermission();
      setTimeout(() => renderNotifySheet(), 600);
      return getDeviceNotificationPermission();
    }
  } catch {}
  if (typeof Notification !== "undefined" && typeof Notification.requestPermission === "function") {
    try {
      const perm = await Notification.requestPermission();
      renderNotifySheet();
      return String(perm || "default").toLowerCase();
    } catch {
      return "in-app";
    }
  }
  return "in-app";
}

function registerNotificationServiceWorker() {
  if (hasNativeNotificationBridge()) return;
  if (!("serviceWorker" in navigator)) return;
  const isSecure = window.location.protocol === "https:"
    || window.location.hostname === "127.0.0.1"
    || window.location.hostname === "localhost";
  if (!isSecure) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/" })
    .then((reg) => {
      state.swReg = reg;
    })
    .catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event?.data;
    if (data?.type === "looma_open_thread" && data.threadId) {
      void openThread(String(data.threadId));
    }
  });
}

async function syncNotifyConfigFromServer() {
  try {
    const data = await apiGet("/api/notifications/config");
    state.notifyServerSupported = true;
    if (data?.config) {
      const srv = mergeNotifyPrefs(data.config, state.notifyPrefs);
      // 若本地已经开启但服务端仍是初次默认关闭态，以本地偏好同步回服务端
      if (state.notifyPrefs.enabled && !srv.enabled && !data.config.webhook?.url) {
        await persistNotifyConfig(state.notifyPrefs, { silent: true });
      } else {
        state.notifyPrefs = srv;
        saveNotifyPrefsLocal();
      }
      state.notifyLastWebhookStatus = data.config.lastWebhookStatus || null;
    }
    if (Array.isArray(data?.recentNotices) && data.recentNotices.length) {
      mergeRecentNotices(data.recentNotices);
    }
    renderNotifyTrigger();
    if (!$("notifySheetBackdrop")?.hidden) renderNotifySheet();
  } catch (err) {
    if (Number(err?.status) === 404) {
      state.notifyServerSupported = false;
    }
  }
}

async function persistNotifyConfig(patch = {}, { silent = false } = {}) {
  state.notifyPrefs = mergeNotifyPrefs(patch, state.notifyPrefs);
  saveNotifyPrefsLocal();
  renderNotifyTrigger();
  if (!$("notifySheetBackdrop")?.hidden) renderNotifySheet();

  if (!state.notifyServerSupported) return true;
  try {
    const payload = {
      enabled: state.notifyPrefs.enabled,
      onTaskCompleted: state.notifyPrefs.onTaskCompleted,
      onApprovalRequired: state.notifyPrefs.onApprovalRequired,
      onModelIssue: state.notifyPrefs.onModelIssue,
      onlyWhenBackground: state.notifyPrefs.onlyWhenBackground,
      sound: state.notifyPrefs.sound,
      vibrate: state.notifyPrefs.vibrate,
      quotaLowThreshold: state.notifyPrefs.quotaLowThreshold,
      webhook: {
        enabled: state.notifyPrefs.webhook.enabled,
        preset: state.notifyPrefs.webhook.preset,
        url: state.notifyPrefs.webhook.url,
        ...(patch?.webhook?.secret ? { secret: patch.webhook.secret } : {}),
        ...(patch?.webhook?.clearSecret ? { clearSecret: true } : {}),
      },
    };
    const res = await apiPost("/api/notifications/config", payload);
    if (res?.config) {
      state.notifyPrefs = mergeNotifyPrefs(res.config, state.notifyPrefs);
      state.notifyLastWebhookStatus = res.config.lastWebhookStatus || null;
      saveNotifyPrefsLocal();
      renderNotifyTrigger();
      if (!$("notifySheetBackdrop")?.hidden) renderNotifySheet();
    }
    return true;
  } catch (err) {
    if (Number(err?.status) === 404) {
      state.notifyServerSupported = false;
      return true;
    }
    if (!silent) showToast(`保存通知配置失败：${err.message}`, 3000);
    return false;
  }
}

function mergeRecentNotices(incoming = []) {
  const byKey = new Map();
  for (const n of [...incoming, ...state.recentNotices]) {
    if (!n || typeof n !== "object") continue;
    const key = String(n.dedupeKey || n.id || "");
    if (!key || byKey.has(key)) continue;
    byKey.set(key, n);
  }
  state.recentNotices = [...byKey.values()]
    .sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))
    .slice(0, 15);
  saveRecentNoticesLocal();
}

function rememberClientDedupeKey(key, ttlMs = 30 * 60_000) {
  if (!key) return true;
  const now = Date.now();
  for (const [k, exp] of state.seenNoticeKeys.entries()) {
    if (exp <= now) state.seenNoticeKeys.delete(k);
  }
  if (state.seenNoticeKeys.has(key)) return false;
  state.seenNoticeKeys.set(key, now + ttlMs);
  while (state.seenNoticeKeys.size > 250) {
    const oldest = state.seenNoticeKeys.keys().next().value;
    if (oldest === undefined) break;
    state.seenNoticeKeys.delete(oldest);
  }
  return true;
}

function resolveLocalThreadTitle(threadId = "", fallback = "") {
  if (threadId) {
    if (state.activeThread?.id === threadId && state.activeThread.name) {
      return String(state.activeThread.name).slice(0, 26);
    }
    const found = state.threads.find((t) => t.id === threadId);
    if (found?.name) return String(found.name).slice(0, 26);
  }
  const clean = String(fallback || "").trim();
  return clean ? clean.slice(0, 26) : "当前任务";
}

function isNotifyKindAllowed(kind = "") {
  const prefs = state.notifyPrefs;
  if (!prefs.enabled) return false;
  if (kind === "task_completed") return prefs.onTaskCompleted !== false;
  if (kind === "approval_required") return prefs.onApprovalRequired !== false;
  if (kind === "model_issue") return prefs.onModelIssue !== false;
  if (kind === "test") return true;
  return false;
}

function playNoticeTone(kind = "task_completed") {
  if (!state.notifyPrefs.sound) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!notifyAudioCtx) notifyAudioCtx = new AudioCtx();
    if (notifyAudioCtx.state === "suspended") {
      void notifyAudioCtx.resume().catch(() => {});
    }
    const now = notifyAudioCtx.currentTime;
    const notes = kind === "model_issue"
      ? [{ f: 420, t: 0, d: 0.14 }, { f: 340, t: 0.16, d: 0.18 }]
      : (kind === "approval_required"
        ? [{ f: 660, t: 0, d: 0.11 }, { f: 880, t: 0.14, d: 0.14 }]
        : [{ f: 587, t: 0, d: 0.10 }, { f: 784, t: 0.11, d: 0.15 }]);
    for (const n of notes) {
      const osc = notifyAudioCtx.createOscillator();
      const gain = notifyAudioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(n.f, now + n.t);
      gain.gain.setValueAtTime(0.0001, now + n.t);
      gain.gain.exponentialRampToValueAtTime(0.09, now + n.t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      osc.connect(gain);
      gain.connect(notifyAudioCtx.destination);
      osc.start(now + n.t);
      osc.stop(now + n.t + n.d + 0.02);
    }
  } catch {}
}

function vibrateNotice(kind = "task_completed") {
  if (!state.notifyPrefs.vibrate) return;
  try {
    if (typeof navigator.vibrate === "function") {
      if (kind === "approval_required" || kind === "model_issue") {
        navigator.vibrate([120, 70, 140]);
      } else {
        navigator.vibrate(90);
      }
    }
  } catch {}
}

function noticeKindIconSvg(kind = "") {
  if (kind === "approval_required") {
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8v4"/><circle cx="12" cy="16" r=".8" fill="currentColor"/></svg>`;
  }
  if (kind === "model_issue") {
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><circle cx="12" cy="17" r=".8" fill="currentColor"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
}

function showInAppNoticeBanner(notice) {
  const el = $("noticeBanner");
  if (!el || !notice) return;
  state.activeBannerNotice = notice;
  el.classList.remove("is-completed", "is-approval", "is-issue");
  if (notice.kind === "approval_required") el.classList.add("is-approval");
  else if (notice.kind === "model_issue") el.classList.add("is-issue");
  else el.classList.add("is-completed");
  $("noticeBannerIcon").innerHTML = noticeKindIconSvg(notice.kind);
  $("noticeBannerTitle").textContent = notice.title || "Cantor 通知";
  $("noticeBannerBody").textContent = notice.body || "";
  el.hidden = false;
  clearTimeout(noticeBannerTimer);
  const autoHideMs = notice.severity === "urgent" ? 9000 : 5800;
  noticeBannerTimer = setTimeout(() => {
    hideInAppNoticeBanner();
  }, autoHideMs);
}

function hideInAppNoticeBanner() {
  clearTimeout(noticeBannerTimer);
  const el = $("noticeBanner");
  if (el) el.hidden = true;
  state.activeBannerNotice = null;
}

function dispatchSystemNotification(notice) {
  const payload = {
    id: notice.id || `ntf_${Date.now()}`,
    kind: notice.kind || "task_completed",
    severity: notice.severity || "normal",
    title: notice.title || "Cantor 通知",
    body: notice.body || "",
    threadId: notice.threadId || "",
    sound: Boolean(state.notifyPrefs.sound),
    vibrate: Boolean(state.notifyPrefs.vibrate),
  };

  // 1. 优先走鸿蒙 / 安卓原生系统通知桥接
  if (hasNativeNotificationBridge()) {
    try {
      window.HarmonyBridge.showNotification(JSON.stringify(payload));
      return true;
    } catch {}
  }

  // 2. 浏览器 / PWA 系统通知
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    const opts = {
      body: payload.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: notice.dedupeKey || payload.id,
      renotify: true,
      silent: !payload.sound,
      data: { threadId: payload.threadId, kind: payload.kind },
    };
    if (state.swReg && typeof state.swReg.showNotification === "function") {
      void state.swReg.showNotification(payload.title, opts).catch(() => {});
      return true;
    }
    try {
      const n = new Notification(payload.title, opts);
      n.onclick = () => {
        try { window.focus(); } catch {}
        if (payload.threadId) void openThread(payload.threadId);
        n.close();
      };
      return true;
    } catch {}
  }
  return false;
}

function deliverMobileNotice(rawNotice, { force = false } = {}) {
  if (!rawNotice || typeof rawNotice !== "object") return false;
  const kind = String(rawNotice.kind || "task_completed");
  if (!force && !isNotifyKindAllowed(kind)) return false;

  const dedupeKey = String(rawNotice.dedupeKey || `${kind}:${rawNotice.id || Date.now()}`);
  if (!force && !rememberClientDedupeKey(dedupeKey)) return false;

  const nowMs = Number(rawNotice.createdAtMs || Date.now());
  const notice = {
    id: String(rawNotice.id || `ntf_${nowMs}_${Math.random().toString(36).slice(2, 6)}`),
    kind,
    severity: rawNotice.severity === "urgent" ? "urgent" : "normal",
    title: String(rawNotice.title || "Cantor 通知").trim(),
    body: String(rawNotice.body || "").trim(),
    threadId: String(rawNotice.threadId || "").trim(),
    provider: String(rawNotice.provider || "").trim(),
    requestId: String(rawNotice.requestId || "").trim(),
    dedupeKey,
    createdAtMs: nowMs,
  };

  state.lastNoticePollMs = Math.max(state.lastNoticePollMs, nowMs);
  if (kind === "task_completed" && notice.threadId) {
    state.lastCompletedNoticeAtByThread.set(notice.threadId, nowMs);
    untrackRunningThread(notice.threadId);
  }
  if (kind !== "test") {
    mergeRecentNotices([notice]);
  }

  const isVisible = document.visibilityState === "visible";
  const isViewingSameThread = isVisible && Boolean(notice.threadId) && notice.threadId === state.activeThreadId;
  const suppressForActiveChat = !force
    && state.notifyPrefs.onlyWhenBackground
    && isViewingSameThread
    && kind === "task_completed";

  if (!suppressForActiveChat && kind !== "test" && $("notifySheetBackdrop")?.hidden) {
    state.unreadNoticeCount += 1;
  }
  renderNotifyTrigger();
  if (!$("notifySheetBackdrop")?.hidden) renderNotifyRecentList();

  if (suppressForActiveChat) return false;

  const shouldSendSystem = force || !isVisible || !state.notifyPrefs.onlyWhenBackground || !isViewingSameThread;
  if (shouldSendSystem) {
    dispatchSystemNotification(notice);
  }
  if (isVisible) {
    showInAppNoticeBanner(notice);
    playNoticeTone(kind);
    vibrateNotice(kind);
  }
  return true;
}

function buildFallbackApprovalNotice(req) {
  if (!req?.id) return null;
  const pName = providerName(req.provider);
  const titleLabel = resolveLocalThreadTitle(req.threadId, req.threadTitle);
  const isUserInput = req.kind === "userInput";
  const parts = [];
  if (req.title) parts.push(String(req.title).trim());
  if (req.command) parts.push(`命令：${summarizeCommand(req.command)}`);
  else if (req.filePath) parts.push(`文件：${shortenLocalPathLabel(req.filePath)}`);
  else if (req.reason) parts.push(String(req.reason).trim().slice(0, 56));
  const detail = parts.filter(Boolean).join(" · ") || (isUserInput ? "请打开确认你的选项" : "需要你授权后才能继续执行");
  return {
    kind: "approval_required",
    severity: "urgent",
    title: `${isUserInput ? "需要你的确认" : "权限待审批"} · ${pName}`,
    body: `「${titleLabel}」${detail}`,
    threadId: String(req.threadId || ""),
    provider: String(req.provider || ""),
    requestId: String(req.id),
    dedupeKey: `approval:${req.id}`,
    createdAtMs: Date.now(),
  };
}

function classifyClientModelErrorTitle(errText = "", pName = "AI") {
  const s = String(errText || "");
  if (/(?:429|rate[_\s-]?limit|usage[_\s-]?limit|too many requests|quota|overloaded|限额|额度|限流|频控)/i.test(s)) {
    return `模型限流/额度不足 · ${pName}`;
  }
  if (/only allows codex official clients/i.test(s)) {
    return `模型受客户端限制 · ${pName}`;
  }
  if (/(?:401|403|unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|token expired|鉴权|未登录|认证失败)/i.test(s)) {
    return `模型鉴权失效 · ${pName}`;
  }
  if (/(?:单回合.*(?:无新响应|超过上限)|ACP 请求超时 \(session\/prompt\)|\bturn_timeout\b)/i.test(s)) {
    return `任务执行超时 · ${pName}`;
  }
  if (/(?:502|503|504|timeout|econnrefused|fetch failed|bad gateway|线路|网络|超时)/i.test(s)) {
    return `模型线路异常 · ${pName}`;
  }
  return `模型执行异常 · ${pName}`;
}

function extractClientErrText(err) {
  if (!err) return "";
  if (typeof err === "string") return err.trim();
  return String(err.shortError || err.additionalDetails || err.message || err.reason || err.error?.message || "").trim();
}

function isIgnorableClientErrText(errText = "") {
  return /already has an active writer|\bactive writer\b|会话锁/i.test(String(errText || ""));
}

function triggerClientModelIssue({ threadId = "", provider = "", error = null, turnId = "", fallbackTitle = "" }) {
  const errText = extractClientErrText(error);
  if (isIgnorableClientErrText(errText)) return;
  const now = Date.now();
  if (threadId) {
    const prevAt = state.lastThreadIssueAt.get(threadId) || 0;
    if (now - prevAt < 8_000) return;
    state.lastThreadIssueAt.set(threadId, now);
  }
  const pName = providerName(provider);
  const titleLabel = threadId ? resolveLocalThreadTitle(threadId, fallbackTitle) : "";
  const cleanDetail = (errText || "模型响应异常，请查看详情").slice(0, 90);
  deliverMobileNotice({
    kind: "model_issue",
    severity: "urgent",
    title: classifyClientModelErrorTitle(errText, pName),
    body: titleLabel ? `「${titleLabel}」${cleanDetail}` : cleanDetail,
    threadId,
    provider: String(provider || ""),
    dedupeKey: `issue:${threadId || provider}:${turnId || "err"}:${Math.floor(now / 10_000)}`,
    createdAtMs: now,
  });
}

function triggerClientTurnCompleted(evt, isCodex = false) {
  const tid = String(evt?.threadId || "").trim();
  if (!tid) return;
  const turn = isCodex ? (evt.params?.turn || {}) : (evt.turn || {});
  const status = String(isCodex ? (turn.status || "completed") : (evt.status || "completed")).toLowerCase();
  if (status === "interrupted" || status === "cancelled" || status === "canceled") return;
  const turnId = String(isCodex ? (turn.id || evt.params?.turnId || "") : (evt.turnId || turn.id || "")).trim();
  if (status === "failed") {
    const rawErr = isCodex ? (turn.error || evt.params?.error || "执行失败") : (evt.error || "执行失败");
    triggerClientModelIssue({
      threadId: tid,
      provider: evt.provider || (isCodex ? "codex" : ""),
      error: rawErr,
      turnId,
      fallbackTitle: evt.title,
    });
    return;
  }
  const pName = providerName(evt.provider || (isCodex ? "codex" : ""));
  const titleLabel = resolveLocalThreadTitle(tid, evt.title);
  let rawMsg = "";
  if (isCodex) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.type === "agentMessage" && items[i].text) {
        rawMsg = items[i].text;
        break;
      }
    }
  } else {
    rawMsg = String(evt.lastAgentMessage || "");
  }
  const preview = rawMsg
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 68);
  deliverMobileNotice({
    kind: "task_completed",
    severity: "normal",
    title: `任务已完成 · ${pName}`,
    body: `「${titleLabel}」${preview || "已执行完毕，点击查看结果"}`,
    threadId: tid,
    provider: String(evt.provider || (isCodex ? "codex" : "")),
    dedupeKey: `completed:${tid}:${turnId || Math.floor(Date.now() / 4000)}`,
    createdAtMs: Date.now(),
  });
}

function checkClientQuotaLowAlerts(quotas = []) {
  const threshold = Number(state.notifyPrefs.quotaLowThreshold ?? 10);
  if (threshold <= 0) return;
  const list = Array.isArray(quotas) ? quotas : [];
  const firstPass = !state.quotaAlertSeeded;
  state.quotaAlertSeeded = true;
  const now = Date.now();

  for (const q of list) {
    if (!q?.provider) continue;
    const buckets = Array.isArray(q.buckets) ? q.buckets : [];
    for (const b of buckets) {
      const bLabel = String(b.label || "当前窗口").trim();
      const bKey = `${q.provider}:${bLabel}`;
      if (b.windowKind === "balance") {
        if (q.statusTone === "low") {
          const alertKey = `${bKey}:low`;
          if (firstPass) {
            state.lastQuotaAlertAt.set(alertKey, now);
          } else if (now - (state.lastQuotaAlertAt.get(alertKey) || 0) >= 3_600_000) {
            state.lastQuotaAlertAt.set(alertKey, now);
            deliverMobileNotice({
              kind: "model_issue",
              severity: "urgent",
              title: `账户余额不足 · ${providerName(q.provider)}`,
              body: `${bLabel}当前仅剩 ${b.amountText || q.summaryText || "低余额"}，请及时充值`,
              provider: q.provider,
              dedupeKey: `quota:${alertKey}:${Math.floor(now / 3_600_000)}`,
              createdAtMs: now,
            });
          }
        }
        continue;
      }
      if (typeof b.remainingPercent === "number" && Number.isFinite(b.remainingPercent)) {
        const pct = Math.round(b.remainingPercent);
        if (pct <= threshold) {
          const level = pct <= 0 ? "empty" : "low";
          const alertKey = `${bKey}:${level}`;
          if (firstPass) {
            state.lastQuotaAlertAt.set(alertKey, now);
          } else if (now - (state.lastQuotaAlertAt.get(alertKey) || 0) >= 3_600_000) {
            state.lastQuotaAlertAt.set(alertKey, now);
            deliverMobileNotice({
              kind: "model_issue",
              severity: "urgent",
              title: pct <= 0 ? `模型额度已耗尽 · ${providerName(q.provider)}` : `模型额度告急 · ${providerName(q.provider)}`,
              body: `${bLabel}剩余 ${pct}%${b.resetAtText ? `（预计 ${b.resetAtText} 重置）` : ""}`,
              provider: q.provider,
              dedupeKey: `quota:${alertKey}:${Math.floor(now / 3_600_000)}`,
              createdAtMs: now,
            });
          }
        }
      }
    }
  }
}

function renderNotifyTrigger() {
  const enabled = Boolean(state.notifyPrefs.enabled);
  const hasUnread = state.unreadNoticeCount > 0;
  for (const [btnId, dotId] of [["notifyBtn", "notifyBadgeDot"], ["chatNotifyBtn", "chatNotifyBadgeDot"]]) {
    const btn = $(btnId);
    const dot = $(dotId);
    if (!btn || !dot) continue;
    btn.classList.toggle("is-enabled", enabled);
    btn.classList.toggle("has-unread", hasUnread);
    dot.hidden = !enabled && !hasUnread;
  }
}

function renderNotifyRecentList() {
  const wrap = $("notifyRecentWrap");
  const listEl = $("notifyRecentList");
  if (!wrap || !listEl) return;
  const items = state.recentNotices.slice(0, 8);
  if (!items.length) {
    wrap.hidden = true;
    listEl.innerHTML = "";
    return;
  }
  wrap.hidden = false;
  listEl.innerHTML = items.map((n) => {
    const dotCls = n.kind === "approval_required"
      ? "is-approval"
      : (n.kind === "model_issue" ? "is-issue" : "is-completed");
    const unixSec = Math.floor(Number(n.createdAtMs || Date.now()) / 1000);
    const timeLabel = formatRelativeTime(unixSec) || "刚刚";
    return `
      <button type="button" class="notify-recent-item" data-notice-thread="${escapeHtml(n.threadId || "")}">
        <span class="notify-recent-dot ${dotCls}" aria-hidden="true"></span>
        <div class="notify-recent-copy">
          <div class="notify-recent-head">
            <span class="notify-recent-title">${escapeHtml(n.title || "Cantor 通知")}</span>
            <span class="notify-recent-time">${escapeHtml(timeLabel)}</span>
          </div>
          ${n.body ? `<div class="notify-recent-body">${escapeHtml(n.body)}</div>` : ""}
        </div>
      </button>
    `;
  }).join("");
}

function renderNotifyWebhookMeta() {
  const wh = state.notifyPrefs.webhook || DEFAULT_NOTIFY_PREFS.webhook;
  const preset = WEBHOOK_PRESETS_UI.find((p) => p.id === wh.preset) || WEBHOOK_PRESETS_UI[0];
  const row = $("notifyWebhookPresetRow");
  if (row) {
    row.innerHTML = WEBHOOK_PRESETS_UI.map((p) => (
      `<button type="button" class="dir-chip ${p.id === preset.id ? "is-active" : ""}" data-wh-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>`
    )).join("");
  }
  const urlInput = $("notifyWebhookUrlInput");
  if (urlInput) {
    urlInput.placeholder = preset.placeholder;
    if (document.activeElement !== urlInput) urlInput.value = wh.url || "";
  }
  const hint = $("notifyWebhookHint");
  if (hint) hint.textContent = preset.hint;
  const secretInput = $("notifyWebhookSecretInput");
  if (secretInput) {
    secretInput.placeholder = wh.secretConfigured
      ? "已保存密钥（留空保持不变，输入新值可覆盖）"
      : preset.secretHint;
  }
  const tag = $("notifyWebhookStateTag");
  if (tag) {
    const active = Boolean(wh.enabled && wh.url);
    tag.textContent = active ? `已启用 · ${preset.label}` : "未启用";
    tag.classList.toggle("is-on", active);
  }
  const statusEl = $("notifyWebhookStatusLine");
  if (statusEl) {
    const st = state.notifyLastWebhookStatus;
    if (!state.notifyServerSupported) {
      statusEl.hidden = false;
      statusEl.className = "notify-webhook-status";
      statusEl.textContent = "提示：远程直推需在电脑端重启 Cantor 守护服务后生效（应用内/系统通知已立即可用）。";
    } else if (st) {
      statusEl.hidden = false;
      statusEl.className = `notify-webhook-status ${st.ok ? "is-ok" : "is-err"}`;
      statusEl.textContent = st.ok
        ? `最近远程推送成功（${st.detail || "OK"}）`
        : `最近远程推送失败：${st.detail || "请检查地址与密钥"}`;
    } else {
      statusEl.hidden = true;
    }
  }
}

function renderNotifySheet() {
  const p = state.notifyPrefs;
  const master = $("notifyMasterSwitch");
  if (master) master.checked = Boolean(p.enabled);
  const sDone = $("notifyTaskCompletedSwitch");
  if (sDone) sDone.checked = p.onTaskCompleted !== false;
  const sApr = $("notifyApprovalSwitch");
  if (sApr) sApr.checked = p.onApprovalRequired !== false;
  const sErr = $("notifyModelIssueSwitch");
  if (sErr) sErr.checked = p.onModelIssue !== false;
  const sBg = $("notifyOnlyBgSwitch");
  if (sBg) sBg.checked = p.onlyWhenBackground !== false;
  const sWh = $("notifyWebhookSwitch");
  if (sWh) sWh.checked = Boolean(p.webhook?.enabled);

  const eventsCard = $("notifyEventsCard");
  if (eventsCard) eventsCard.classList.toggle("is-muted", !p.enabled);

  const soundChip = $("notifySoundChip");
  if (soundChip) {
    soundChip.classList.toggle("is-active", p.sound !== false);
    soundChip.setAttribute("aria-pressed", p.sound !== false ? "true" : "false");
  }
  const vibChip = $("notifyVibrateChip");
  if (vibChip) {
    vibChip.classList.toggle("is-active", p.vibrate !== false);
    vibChip.setAttribute("aria-pressed", p.vibrate !== false ? "true" : "false");
  }

  const perm = getDeviceNotificationPermission();
  const permBar = $("notifyPermBar");
  const permBadge = $("notifyPermBadge");
  const grantBtn = $("notifyGrantBtn");
  if (permBar && permBadge && grantBtn) {
    permBar.classList.remove("is-ok", "is-warn");
    if (!p.enabled) {
      permBar.hidden = true;
    } else if (perm === "granted") {
      permBar.hidden = false;
      permBar.classList.add("is-ok");
      permBadge.textContent = hasNativeNotificationBridge()
        ? "系统通知权限已开启 · 支持通知栏横幅提醒"
        : "浏览器系统通知已授权 · 支持弹窗提醒";
      grantBtn.hidden = true;
    } else if (perm === "denied") {
      permBar.hidden = false;
      permBar.classList.add("is-warn");
      permBadge.textContent = "系统通知已被禁用（请在手机系统设置中开启，当前仍保留应用内横幅提醒）";
      grantBtn.hidden = true;
    } else if (perm === "prompt") {
      permBar.hidden = false;
      permBar.classList.add("is-warn");
      permBadge.textContent = "尚未授予系统通知权限，授权后可在手机通知栏弹出横幅";
      grantBtn.hidden = false;
    } else if (isLegacyNativeShell()) {
      permBar.hidden = false;
      permBar.classList.add("is-warn");
      permBadge.textContent = "检测到旧版鸿蒙安装包，缺少系统通知栏权限：用数据线重装新版即可弹系统通知（当前仅应用内横幅生效）";
      grantBtn.hidden = true;
    } else {
      permBar.hidden = false;
      permBadge.textContent = "当前环境使用应用内横幅 + 提示音提醒（需要息屏推送可展开下方远程推送）";
      grantBtn.hidden = true;
    }
  }

  renderNotifyWebhookMeta();
  renderNotifyRecentList();
}

function openNotifySheet() {
  state.unreadNoticeCount = 0;
  renderNotifyTrigger();
  renderNotifySheet();
  $("notifySheetBackdrop").hidden = false;
  void syncNotifyConfigFromServer();
}

function closeNotifySheet() {
  $("notifySheetBackdrop").hidden = true;
}

function initNotifications() {
  loadNotifyPrefsLocal();
  renderNotifyTrigger();
  registerNotificationServiceWorker();
  window.LoomaOpenThread = (threadId) => {
    const tid = String(threadId || "").trim();
    if (!tid) return;
    closeNotifySheet();
    void openThread(tid);
  };
  window.LoomaNotificationPermissionChanged = (perm) => {
    renderNotifySheet();
    if (String(perm || "").toLowerCase() === "granted") {
      showToast("系统通知权限已开启");
    }
  };
  void syncNotifyConfigFromServer();
}

function openConnSheet() {
  const hasNative = Boolean(window.HarmonyBridge && typeof window.HarmonyBridge.openScanner === "function");
  $("nativeScanBtn").hidden = !hasNative;
  $("nativeLinesBtn").hidden = !hasNative;
  let hostLabel = window.location.host;
  try {
    if (hasNative && typeof window.HarmonyBridge.getActiveLabel === "function") {
      const nativeLbl = window.HarmonyBridge.getActiveLabel();
      if (nativeLbl) hostLabel = nativeLbl;
    }
  } catch {}
  $("connSheetInfo").textContent = `当前已连接：${hostLabel}（${state.sseConnected ? "实时通道在线" : "正在重连…"}）`;
  $("connSheetBackdrop").hidden = false;
}

function closeConnSheet() {
  $("connSheetBackdrop").hidden = true;
}

/* 导入微信需求 / 合并聊天记录（文件传输助手一键抓取 + 鸿蒙系统分享接收） */
const WX_HEADER_RE = /^([^\r\n:：]{1,200}?)\s+((?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s+)?\d{1,2}:\d{2}(?::\d{2})?)$/;
const WX_CN_DATE_TAIL_RE = /\s+\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}(?::\d{2})?$/;
const WX_NON_BODY_NEXT_RE = /^(?:聊天记录|【嵌套记录|【\/嵌套记录】|(?:文件|图片|视频|语音|动画表情)(?:\s|$)|未下载(?:\s|$))/;
const WX_COLON_HEADER_RE = /^([^\r\n:：]{1,36})[：:]\s*$/;
const WX_DATE_SEP_RE = /^[—\-–=_]{2,}\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?.*\s*[—\-–=_]{0,}$/;
const WX_MEDIA_TAG_RE = /\[(?:图片|文件|视频|语音|动画表情|链接|聊天记录|位置|小程序|音乐)(?:[^\]]{0,80})\]/g;

const WX_DEFAULT_PROMPT = "以下是从微信转发/导入的客户聊天记录与附带素材，请先通读文字与全部图片/文档，提炼一份清晰的结构化需求清单（项目目标、核心内容与硬性要求、交付物格式、时间节点、尚待与客户确认的模糊点）：";

function parseWeChatTextClient(rawText = "") {
  const normalized = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) {
    return { formatted: "", senders: [], mediaCount: 0, messageCount: 0, isStructured: false };
  }
  const lines = normalized.split("\n");
  const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
  let isWeixin4InlineStream = false;
  for (let i = 1; i < nonEmptyLines.length; i += 1) {
    if (WX_CN_DATE_TAIL_RE.test(nonEmptyLines[i - 1]) && WX_CN_DATE_TAIL_RE.test(nonEmptyLines[i])) {
      isWeixin4InlineStream = true;
      break;
    }
  }
  const messages = [];
  const senderSet = new Set();
  let mediaCount = 0;
  let current = null;
  let currentDate = "";

  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body) messages.push({ sender: current.sender, time: current.time, body });
    else if (current.sender) messages.push({ sender: "", time: current.time, body: current.sender });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (current && current.lines.length && current.lines[current.lines.length - 1] !== "") {
        current.lines.push("");
      }
      continue;
    }
    const mm = trimmed.match(WX_MEDIA_TAG_RE);
    if (mm) mediaCount += mm.length;
    if (WX_DATE_SEP_RE.test(trimmed)) {
      currentDate = trimmed.replace(/^[—\-–=_\s]+|[—\-–=_\s]+$/g, "");
      continue;
    }
    const hm = trimmed.match(WX_HEADER_RE);
    if (hm) {
      let nextNonEmpty = "";
      for (let j = i + 1; j < lines.length; j += 1) {
        const cand = lines[j].trim();
        if (cand) { nextNonEmpty = cand; break; }
      }
      const headText = hm[1].trim();
      const rawTime = hm[2].trim();
      const time = currentDate && !/\d{4}/.test(rawTime) ? `${currentDate} ${rawTime}` : rawTime;
      const looksLikeInlineMsg = !nextNonEmpty
        || (isWeixin4InlineStream && WX_CN_DATE_TAIL_RE.test(trimmed))
        || WX_HEADER_RE.test(nextNonEmpty)
        || WX_DATE_SEP_RE.test(nextNonEmpty)
        || WX_NON_BODY_NEXT_RE.test(nextNonEmpty)
        || WX_NON_BODY_NEXT_RE.test(headText)
        || !/[\p{L}\p{N}]/u.test(headText)
        || /[，。！？?!,]/.test(headText)
        || headText.length > 18;
      flush();
      if (looksLikeInlineMsg) {
        messages.push({ sender: "", time, body: headText });
      } else {
        senderSet.add(headText);
        current = { sender: headText, time, lines: [] };
      }
      continue;
    }
    const cm = trimmed.match(WX_COLON_HEADER_RE);
    if (cm && cm[1].length <= 24 && !/^(?:时间|地点|主题|要求|备注|说明|附件|链接|总结|结论|引用|方式[一二三四五\d])$/.test(cm[1].trim())) {
      flush();
      const sender = cm[1].trim();
      senderSet.add(sender);
      current = { sender, time: currentDate, lines: [] };
      continue;
    }
    if (!current) current = { sender: "", time: "", lines: [trimmed] };
    else current.lines.push(trimmed);
  }
  flush();

  const structured = messages.filter((m) => m.sender);
  const timedInlineCount = messages.filter((m) => !m.sender && m.time).length;
  const isStructured = structured.length >= 2 || (structured.length === 1 && Boolean(structured[0].time));
  const formatted = isStructured
    ? messages.map((m) => {
      if (!m.sender) return m.time ? `（${m.time}）${m.body}` : m.body;
      const head = m.time ? `**${m.sender}**（${m.time}）` : `**${m.sender}**`;
      return m.body.includes("\n") ? `${head}：\n${m.body}` : `${head}：${m.body}`;
    }).join("\n\n")
    : (timedInlineCount >= 2
      ? messages.map((m) => (m.time ? `（${m.time}）${m.body}` : m.body)).join("\n")
      : normalized.replace(/\n{3,}/g, "\n\n"));

  return {
    formatted,
    senders: [...senderSet],
    mediaCount,
    messageCount: isStructured ? structured.length : (timedInlineCount >= 2 ? messages.length : lines.filter((l) => l.trim()).length),
    isStructured: isStructured || timedInlineCount >= 2,
  };
}

function setWxCaptureStatus(text = "", tone = "") {
  const el = $("wxCaptureStatus");
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    el.className = "wx-capture-status";
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.className = `wx-capture-status${tone ? ` is-${tone}` : ""}`;
}

function renderWxParseMeta() {
  const metaEl = $("wxParseMeta");
  const raw = String($("wxRawTextInput")?.value || "");
  if (!metaEl) return;
  const parsed = parseWeChatTextClient(raw);
  if (!raw.trim()) {
    metaEl.hidden = true;
    metaEl.textContent = "";
    return;
  }
  const bits = [];
  if (parsed.isStructured) {
    bits.push(`已识别 ${parsed.messageCount} 条聊天消息`);
    if (parsed.senders.length) bits.push(`${parsed.senders.length} 位发送者`);
  } else {
    bits.push(`共 ${parsed.messageCount} 行文本`);
  }
  if (parsed.mediaCount > 0) bits.push(`提及 ${parsed.mediaCount} 处图片/文件`);
  metaEl.hidden = false;
  metaEl.textContent = bits.join(" · ");
}

function renderWxBadge() {
  const btn = $("wechatImportBtn");
  const dot = $("wxInboxBadgeDot");
  if (!btn || !dot) return;
  const unread = state.wxInboxItems.filter((it) => !it.imported).length || Number(state.wxConfig?.unreadCount || 0);
  btn.classList.remove("is-enabled");
  btn.classList.toggle("has-unread", unread > 0);
  dot.hidden = unread <= 0;
}

function renderWxConfigUi() {
  const cfg = state.wxConfig || {};
  const shotBtn = $("wxShotToggleChip");
  const shotOn = cfg.captureScreenshots !== false;
  if (shotBtn) {
    shotBtn.classList.toggle("is-active", shotOn);
    shotBtn.setAttribute("aria-pressed", shotOn ? "true" : "false");
  }
  renderWxBadge();
}

function renderWxInboxList() {
  const sec = $("wxInboxSection");
  const listEl = $("wxInboxList");
  if (!sec || !listEl) return;
  const items = state.wxInboxItems.slice(0, 8);
  if (!items.length) {
    sec.hidden = true;
    listEl.innerHTML = "";
    return;
  }
  sec.hidden = false;
  listEl.innerHTML = items.map((it) => {
    const title = it.recordTitle || it.sourceWindow || "微信转发记录";
    const preview = String(it.text || "").replace(/\s+/g, " ").trim().slice(0, 92)
      || (it.files?.length ? `包含 ${it.files.length} 个截图/文件` : "点击载入查看");
    const fileTag = it.files?.length ? ` · ${it.files.length} 附件` : "";
    const unixSec = Math.floor(Number(it.createdAtMs || Date.now()) / 1000);
    const timeLabel = formatRelativeTime(unixSec) || "刚刚";
    return `
      <button type="button" class="wx-inbox-item ${it.imported ? "" : "is-unread"}" data-load-wx-inbox="${escapeHtml(it.id)}">
        <span class="wx-inbox-dot" aria-hidden="true"></span>
        <div class="wx-inbox-body">
          <div class="wx-inbox-head">
            <span class="wx-inbox-title">${escapeHtml(title)}${escapeHtml(fileTag)}</span>
            <span class="wx-inbox-time">${escapeHtml(timeLabel)}</span>
          </div>
          <div class="wx-inbox-preview">${escapeHtml(preview)}</div>
        </div>
      </button>
    `;
  }).join("");
}

async function syncWeChatInboxFromServer() {
  try {
    const res = await apiGet("/api/wechat/inbox");
    if (res?.config) state.wxConfig = { ...state.wxConfig, ...res.config };
    if (Array.isArray(res?.items)) state.wxInboxItems = res.items;
    renderWxConfigUi();
    renderWxInboxList();
  } catch {}
}

async function updateWeChatWatchConfig(patch = {}) {
  state.wxConfig = { ...state.wxConfig, ...patch };
  renderWxConfigUi();
  try {
    const res = await apiPost("/api/wechat/config", patch);
    if (res?.config) {
      state.wxConfig = { ...state.wxConfig, ...res.config };
      renderWxConfigUi();
    }
    return true;
  } catch (err) {
    showToast(Number(err?.status) === 404 ? "请先重启电脑端 Cantor 服务以启用自动监听" : `保存失败：${err.message}`, 3000);
    return false;
  }
}

function loadWeChatInboxEntry(itemId) {
  const item = state.wxInboxItems.find((x) => x.id === itemId);
  if (!item) return;
  const textarea = $("wxRawTextInput");
  if (textarea) textarea.value = String(item.text || "").trim();
  state.wxCapturedFiles = Array.isArray(item.files) ? item.files.slice(0, 10) : [];
  renderWxCapturedFiles();
  renderWxParseMeta();
  const title = item.recordTitle || item.sourceWindow || "文件传输助手";
  setWxCaptureStatus(`已载入：${title}${item.files?.length ? `（含 ${item.files.length} 个截图/文件）` : ""}`, "ok");
  state.wxPendingAckId = !item.imported ? item.id : "";
}

function resolveWxCapturedPreviewUrl(file, width = 720) {
  const raw = String(file?.previewUrl || "").trim();
  const absPath = String(file?.path || "").trim();
  if (absPath && raw.startsWith("/api/wechat/file?")) {
    const m = raw.match(/[?&]batch=([^&]+)/);
    const batch = m ? decodeURIComponent(m[1]) : "";
    // 兼容旧版运行中守护进程 BATCH_ID_RE 仅放行 [0-9T_-] 的 400 限制，含十六进制字母时走 /api/thread/image
    if (batch && !/^[0-9T_-]{10,36}$/.test(batch)) {
      const tid = state.activeThreadId || state.threads?.[0]?.id || "";
      if (tid) {
        const wParam = width > 0 ? `&w=${encodeURIComponent(String(width))}` : "";
        return `/api/thread/image?threadId=${encodeURIComponent(tid)}&path=${encodeURIComponent(absPath)}${wParam}`;
      }
    }
  }
  return raw;
}

function syncWxMediaFieldVisibility() {
  const field = $("wxMediaField");
  if (!field) return;
  field.hidden = !state.wxAttachments.length && !state.wxCapturedFiles.length;
}

function renderWxCapturedFiles() {
  const listEl = $("wxCapturedFilesList");
  if (!listEl) return;
  if (!state.wxCapturedFiles.length) {
    listEl.hidden = true;
    listEl.innerHTML = "";
    syncWxMediaFieldVisibility();
    return;
  }
  listEl.hidden = false;
  listEl.innerHTML = state.wxCapturedFiles.map((f, idx) => {
    const isImg = Boolean(f.isImage || f.kind === "screenshot");
    const isVid = /\.(?:mp4|mov|mkv|avi|webm|m4v)$/i.test(f.name || "");
    const isAud = /\.(?:mp3|m4a|wav|aac|flac|ogg)$/i.test(f.name || "");
    const kindLabel = f.kind === "screenshot"
      ? "记录内嵌截屏"
      : (isImg ? "微信图片原件" : (isVid ? "微信视频原件" : (isAud ? "微信音频原件" : "微信文件原件")));
    const resolvedThumb = isImg ? resolveWxCapturedPreviewUrl(f, 720) : "";
    const thumbHtml = isImg && resolvedThumb
      ? `<img class="wx-captured-thumb" src="${escapeHtml(resolvedThumb)}" alt="${escapeHtml(f.name || "截屏")}" data-preview-wx-img="${idx}" />`
      : "";
    return `
      <div class="wx-captured-item">
        <div class="wx-captured-left">
          ${thumbHtml}
          <div class="wx-captured-info">
            <span class="wx-captured-name">${escapeHtml(f.name || "已采集文件")}</span>
            <span class="wx-captured-size">${kindLabel} · ${escapeHtml(f.sizeLabel || formatAttachBytes(f.size || 0))}</span>
          </div>
        </div>
        <button type="button" class="wx-captured-rm" data-rm-wx-captured="${idx}" aria-label="移除已采集文件">×</button>
      </div>
    `;
  }).join("");
  syncWxMediaFieldVisibility();
}

function renderWxImportControls() {
  const hasChat = Boolean(state.activeThreadId);
  if (!hasChat) state.wxTarget = "new";
  const targetField = $("wxTargetField");
  if (targetField) targetField.hidden = !hasChat;
  $("wxTargetSeg")?.querySelectorAll("[data-wx-target]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.wxTarget === state.wxTarget);
  });
  const fmtChip = $("wxFormatChip");
  if (fmtChip) {
    fmtChip.classList.toggle("is-active", state.wxAutoFormat);
    fmtChip.setAttribute("aria-pressed", state.wxAutoFormat ? "true" : "false");
  }
  const fillBtn = $("wxFillDraftBtn");
  const submitBtn = $("wxSubmitBtn");
  if (state.wxTarget === "chat" && hasChat) {
    if (fillBtn) fillBtn.hidden = false;
    if (submitBtn) submitBtn.textContent = "立即发送到当前对话";
  } else {
    if (fillBtn) fillBtn.hidden = true;
    if (submitBtn) submitBtn.textContent = "导入到新建任务";
  }
  renderWxConfigUi();
  renderWxInboxList();
  renderAttachStrip("wx");
  renderWxCapturedFiles();
  renderWxParseMeta();
}

function openWechatImportSheet({ preferredTarget = "" } = {}) {
  if (preferredTarget === "new" || (preferredTarget === "chat" && state.activeThreadId)) {
    state.wxTarget = preferredTarget;
  } else {
    state.wxTarget = state.activeThreadId ? "chat" : "new";
  }
  renderWxImportControls();
  $("wechatImportBackdrop").hidden = false;
  void syncWeChatInboxFromServer();
}

function closeWechatImportSheet() {
  $("wechatImportBackdrop").hidden = true;
}

function buildWeChatComposedPrompt() {
  const raw = String($("wxRawTextInput")?.value || "").trim();
  const parsed = parseWeChatTextClient(raw);
  const body = state.wxAutoFormat ? parsed.formatted : raw;
  const header = WX_DEFAULT_PROMPT;
  const sections = [];
  if (body || state.wxAttachments.length || state.wxCapturedFiles.length) {
    sections.push(header);
  }
  if (body) {
    sections.push(body);
  }
  if (state.wxCapturedFiles.length) {
    const lines = state.wxCapturedFiles.map((f) => {
      const nm = f.name || "";
      const tag = (f.kind === "screenshot" || f.isImage)
        ? "电脑微信采集图片"
        : (/\.(?:mp4|mov|mkv|avi|webm|m4v)$/i.test(nm)
          ? "电脑微信采集视频"
          : (/\.(?:mp3|m4a|wav|aac|flac|ogg)$/i.test(nm) ? "电脑微信采集音频" : "电脑微信采集文件"));
      return `[${tag}] ${nm} (${f.sizeLabel || formatAttachBytes(f.size || 0)}) -> ${f.path}`;
    });
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n").trim();
}

async function handleWxAddLocalFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  await addAttachments("wx", files);
  const textarea = $("wxRawTextInput");
  if (textarea && !textarea.value.trim()) {
    const textDoc = files.find((f) => f.size > 0 && f.size <= 262_144 && /\.(?:txt|md|markdown|html?|eml|csv|log)$/i.test(f.name || ""));
    if (textDoc) {
      try {
        let content = await textDoc.text();
        if (/\.html?$/i.test(textDoc.name || "")) {
          content = content
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
            .replace(/<[^>]+>/g, "")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
        }
        if (content.trim()) {
          textarea.value = content.trim().slice(0, 24_000);
          renderWxParseMeta();
          showToast(`已自动提取 ${textDoc.name} 文本`);
        }
      } catch {}
    }
  }
}

let wxProgressCreepTimer = null;
let wxProgressHideTimer = null;
let wxCurrentProgressPct = 0;

function stopWxProgressTimers() {
  clearInterval(wxProgressCreepTimer);
  clearTimeout(wxProgressHideTimer);
  wxProgressCreepTimer = null;
  wxProgressHideTimer = null;
}

function renderWxProgressBar(pct, label = "", { error = false, monotonic = false } = {}) {
  const wrap = $("wxProgressWrap");
  const fill = $("wxProgressFill");
  const pctEl = $("wxProgressPct");
  const lblEl = $("wxProgressLabel");
  if (!wrap || !fill || !pctEl || !lblEl) return;
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct || 0))));
  const nextPct = monotonic ? Math.max(wxCurrentProgressPct, clamped) : clamped;
  wxCurrentProgressPct = nextPct;
  wrap.hidden = false;
  wrap.classList.toggle("is-error", Boolean(error));
  wrap.setAttribute("aria-valuenow", String(nextPct));
  fill.style.width = `${nextPct}%`;
  pctEl.textContent = `${nextPct}%`;
  if (label) lblEl.textContent = label;
}

function startWxProgressBar(initialLabel = "正在启动「文件传输助手」采集…") {
  stopWxProgressTimers();
  wxCurrentProgressPct = 0;
  renderWxProgressBar(8, initialLabel, { error: false, monotonic: false });
  wxProgressCreepTimer = setInterval(() => {
    if (wxCurrentProgressPct >= 90) return;
    const step = wxCurrentProgressPct < 45 ? 4 : (wxCurrentProgressPct < 75 ? 2 : 1);
    renderWxProgressBar(Math.min(90, wxCurrentProgressPct + step), "", { monotonic: true });
  }, 650);
}

function finishWxProgressBar({ ok = true, label = "" } = {}) {
  stopWxProgressTimers();
  renderWxProgressBar(ok ? 100 : Math.max(12, wxCurrentProgressPct), label || (ok ? "抓取完成" : "抓取未完成"), { error: !ok, monotonic: false });
  wxProgressHideTimer = setTimeout(() => {
    const wrap = $("wxProgressWrap");
    if (wrap) wrap.hidden = true;
    wxCurrentProgressPct = 0;
  }, ok ? 1400 : 2800);
}

function applyWeChatCaptureResult(res, { recovered = false } = {}) {
  if (res?.config) state.wxConfig = { ...state.wxConfig, ...res.config };
  if (Array.isArray(res?.items)) state.wxInboxItems = res.items;
  renderWxConfigUi();
  renderWxInboxList();

  const incomingText = String(res?.text || "").trim();
  const textarea = $("wxRawTextInput");
  if (incomingText && textarea) {
    textarea.value = incomingText;
  }
  const incomingFiles = Array.isArray(res?.files) ? res.files : [];
  if (incomingText || incomingFiles.length) {
    state.wxCapturedFiles = incomingFiles.slice(0, 10);
  }
  renderWxCapturedFiles();
  renderWxParseMeta();
  const parts = [];
  if (recovered) parts.push("公网抖动已自动回查恢复");
  if (res?.sourceWindow) parts.push(`来源：${res.sourceWindow}`);
  if (res?.isMergedRecord) parts.push("已展开合并聊天记录");
  if (incomingText) {
    const clientParsed = parseWeChatTextClient(incomingText);
    parts.push(`已获取 ${clientParsed.messageCount || res.messageCount || 1} 段文本`);
  }
  if (incomingFiles.length) {
    const shots = incomingFiles.filter((f) => f.kind === "screenshot").length;
    const docs = incomingFiles.length - shots;
    const fBits = [];
    if (shots) fBits.push(`${shots} 张截屏`);
    if (docs) fBits.push(`${docs} 个文件`);
    parts.push(`附 ${fBits.join(" + ")}`);
  }
  const hasData = Boolean(incomingText || incomingFiles.length);
  finishWxProgressBar({
    ok: hasData,
    label: hasData ? (recovered ? "已自动回查并载入结果" : "抓取完成") : "未获取到新内容",
  });
  if (res?.warning) {
    setWxCaptureStatus(parts.length ? `${parts.join(" · ")}。${res.warning}` : res.warning, hasData ? "ok" : "warn");
  } else if (parts.length) {
    setWxCaptureStatus(parts.join(" · "), "ok");
  } else {
    setWxCaptureStatus("未获取到新内容，请先在手机微信转发到「文件传输助手」后再试。", "warn");
  }
}

async function triggerPcWeChatCapture() {
  const trBtn = $("wxCaptureTransferBtn");
  const origTrLabel = trBtn?.textContent || "一键抓取「文件传输助手」最新记录";
  if (trBtn) {
    trBtn.disabled = true;
    trBtn.textContent = "正在自动抓取…";
  }
  startWxProgressBar("正在连接电脑并唤起微信…");
  setWxCaptureStatus("");
  const baselineTop = state.wxInboxItems?.[0] || null;
  const baselineId = String(baselineTop?.id || "");
  const baselineCreatedAtMs = Number(baselineTop?.createdAtMs || 0);
  const startedAt = Date.now();
  const payload = {
    mode: "transfer",
    captureScreenshots: state.wxConfig?.captureScreenshots !== false,
  };
  try {
    let res = null;
    try {
      res = await apiPost("/api/wechat/capture", payload);
    } catch (firstErr) {
      if (!isWeChatCaptureNetworkError(firstErr)) throw firstErr;
      if (Date.now() - startedAt < 4_000) {
        renderWxProgressBar(18, "网络短暂波动，正在自动重连电脑…", { monotonic: true });
        await new Promise((r) => setTimeout(r, 1500));
        try {
          res = await apiPost("/api/wechat/capture", payload);
        } catch (retryErr) {
          if (!isWeChatCaptureNetworkError(retryErr)) throw retryErr;
        }
      }
      if (!res) {
        renderWxProgressBar(Math.max(wxCurrentProgressPct, 58), "公网抖动，正在自动回查电脑抓取结果…", { monotonic: true });
        setWxCaptureStatus("公网连接短暂抖动，电脑端仍在后台采集，正在自动回查结果…", "warn");
        const recovered = await recoverWeChatCaptureResult({
          baselineId,
          baselineCreatedAtMs,
          fetchInbox: () => apiGet("/api/wechat/inbox"),
          maxWaitMs: 55_000,
          intervalMs: 2_000,
          onPoll: (attempt) => {
            renderWxProgressBar(Math.min(94, 60 + attempt * 2), `公网抖动，正在回查电脑抓取结果（第 ${attempt} 次）…`, { monotonic: true });
          },
        });
        if (recovered.recovered && recovered.res) {
          applyWeChatCaptureResult(recovered.res, { recovered: true });
          return;
        }
        if (recovered.lastInbox) {
          if (recovered.lastInbox.config) state.wxConfig = { ...state.wxConfig, ...recovered.lastInbox.config };
          if (Array.isArray(recovered.lastInbox.items)) state.wxInboxItems = recovered.lastInbox.items;
          renderWxConfigUi();
          renderWxInboxList();
        }
        throw Object.assign(new Error("公网连接中断且暂未查到新批次；若电脑刚抓完，点下方记录即可直接载入或稍后重试"), {
          isRecoveredTimeout: true,
        });
      }
    }
    applyWeChatCaptureResult(res, { recovered: false });
  } catch (err) {
    finishWxProgressBar({ ok: false, label: err?.isRecoveredTimeout ? "等待回查超时" : "抓取失败" });
    if (Number(err?.status) === 404) {
      setWxCaptureStatus("电脑端守护服务尚未加载微信采集接口，重启服务（install-daemon.bat -Restart）后生效。", "warn");
    } else if (err?.isRecoveredTimeout) {
      setWxCaptureStatus(err.message, "warn");
    } else {
      setWxCaptureStatus(`采集失败：${err.message}`, "warn");
    }
  } finally {
    if (trBtn) {
      trBtn.disabled = false;
      trBtn.textContent = origTrLabel;
    }
  }
}

function transferWxAttachmentsTo(target) {
  const dest = getAttachList(target);
  const MAX_FILES = 10;
  let moved = 0;
  while (state.wxAttachments.length && dest.length < MAX_FILES) {
    dest.push(state.wxAttachments.shift());
    moved += 1;
  }
  if (state.wxAttachments.length) {
    showToast(`目标附件已满 ${MAX_FILES} 个，剩余保留在导入面板中`, 2800);
  }
  renderAttachStrip("wx");
  renderAttachStrip(target);
  return moved;
}

async function applyWeChatImport({ autoSend = true } = {}) {
  const composed = buildWeChatComposedPrompt();
  if (!composed && !state.wxAttachments.length) {
    showToast("请先点上方抓取「文件传输助手」或输入内容");
    return;
  }
  const target = (state.wxTarget === "chat" && state.activeThreadId) ? "chat" : "new";
  const ackId = String(state.wxPendingAckId || "").trim();
  if (ackId) {
    state.wxPendingAckId = "";
    const ackItem = state.wxInboxItems.find((x) => x.id === ackId);
    if (ackItem && !ackItem.imported) {
      ackItem.imported = true;
      renderWxInboxList();
      renderWxBadge();
    }
    void apiPost("/api/wechat/inbox/ack", { action: "imported", id: ackId }).catch(() => {});
  }
  transferWxAttachmentsTo(target);
  state.wxCapturedFiles = [];
  if ($("wxRawTextInput")) $("wxRawTextInput").value = "";
  setWxCaptureStatus("");
  renderWxCapturedFiles();
  renderWxParseMeta();
  closeWechatImportSheet();

  if (target === "chat") {
    const input = $("promptInput");
    if (input) {
      const prev = input.value.trim();
      input.value = prev ? `${prev}\n\n${composed}` : composed;
      resizeTextarea(input);
      updateComposerButtons();
    }
    if (autoSend) {
      await handleSendPrompt();
    } else {
      input?.focus();
      showToast("已填入输入框，检查后点击发送");
    }
  } else {
    openNewSheet();
    const newInput = $("newPromptInput");
    if (newInput) {
      const prev = newInput.value.trim();
      newInput.value = prev ? `${prev}\n\n${composed}` : composed;
      newInput.focus();
    }
    showToast("已导入到新建任务，确认工作区与模型后启动", 2600);
  }
}

function decodeBase64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function consumeNativeSharedPayload() {
  if (!window.HarmonyBridge || typeof window.HarmonyBridge.consumePendingShare !== "function") return;
  let rawJson = "";
  try {
    rawJson = String(window.HarmonyBridge.consumePendingShare() || "").trim();
  } catch {
    return;
  }
  if (!rawJson) return;
  let payload;
  try {
    payload = JSON.parse(rawJson);
  } catch {
    return;
  }
  const sharedText = [payload?.title, payload?.text].filter((s) => typeof s === "string" && s.trim()).join("\n").trim();
  const sharedFilesMeta = Array.isArray(payload?.files) ? payload.files : [];
  const reconstructed = [];
  const tokensToRelease = [];
  const canReadChunk = typeof window.HarmonyBridge.readSharedFileChunk === "function";
  const CHUNK_BYTES = 512 * 1024;

  for (const fm of sharedFilesMeta.slice(0, 10)) {
    const token = String(fm?.token || "").trim();
    if (!token) continue;
    tokensToRelease.push(token);
    if (!canReadChunk) continue;
    const totalSize = Number(fm?.size || 0);
    if (totalSize <= 0 || totalSize > 40 * 1024 * 1024) {
      showToast(`${fm?.name || "文件"} 超过 40 MB，已跳过`, 2800);
      continue;
    }
    const parts = [];
    let offset = 0;
    let failed = false;
    while (offset < totalSize) {
      const len = Math.min(CHUNK_BYTES, totalSize - offset);
      try {
        const b64 = String(window.HarmonyBridge.readSharedFileChunk(token, offset, len) || "");
        if (!b64) {
          failed = true;
          break;
        }
        parts.push(decodeBase64ToBytes(b64));
        offset += len;
      } catch {
        failed = true;
        break;
      }
    }
    if (!failed && parts.length) {
      reconstructed.push(new File(parts, fm?.name || "wechat-shared-file", {
        type: fm?.mime || "application/octet-stream",
      }));
    }
  }
  if (tokensToRelease.length && typeof window.HarmonyBridge.releaseSharedFiles === "function") {
    try {
      window.HarmonyBridge.releaseSharedFiles(JSON.stringify(tokensToRelease));
    } catch {}
  }

  if (!sharedText && !reconstructed.length) return;
  const textarea = $("wxRawTextInput");
  if (sharedText && textarea) {
    const prev = textarea.value.trim();
    textarea.value = prev ? `${prev}\n\n${sharedText}` : sharedText;
  }
  if (reconstructed.length) {
    await handleWxAddLocalFiles(reconstructed);
    syncWxMediaFieldVisibility();
  }
  openWechatImportSheet();
  const summary = [];
  if (reconstructed.length) summary.push(`${reconstructed.length} 个文件`);
  if (sharedText) summary.push("文本内容");
  showToast(`已接收系统分享的${summary.join("与")}`, 2600);
}

let activityPollTimer = null;
let activityPollInFlight = false;
let activityPollTick = 0;

/* 超轻量实时同步心跳：兜底 SSE 丢包/代理缓冲与电脑端直接执行时的进度同步 */
function startLiveActivityPolling() {
  if (activityPollTimer) return;
  activityPollTimer = setInterval(async () => {
    if (document.visibilityState === "hidden" || activityPollInFlight) return;
    activityPollInFlight = true;
    activityPollTick += 1;
    try {
      const targetId = state.activeThreadId;
      if (targetId && !state.loadingThreadId) {
        const wasRunning = isThreadRunning(state.activeThread);
        const hasPending = Boolean(state.pendingUserMessages.get(targetId)?.length);
        const hasQueued = (state.queuedTurns || []).length > 0;
        const shouldPoll = wasRunning || hasPending || hasQueued || !state.sseConnected || (activityPollTick % 4 === 0);
        if (shouldPoll) {
          const cursorQs = state.activityCursor ? `&cursor=${encodeURIComponent(state.activityCursor)}` : "";
          const act = await apiGet(`/api/thread/activity?id=${encodeURIComponent(targetId)}${cursorQs}`).catch(() => null);
          if (act && state.activeThreadId === targetId) {
            const prevLive = Boolean(state.activeThread?.live);
            if (act.cursor) state.activityCursor = act.cursor;
            if (Array.isArray(act.queuedTurns)) {
              state.queuedTurns = act.queuedTurns;
              renderQueuedStrip();
            }

            const pName = providerName(state.activeThread?.provider);
            const sendProtected = isThreadSendProtected(targetId, { windowMs: 45_000 });

            if (act.live) {
              state.liveFalseStreakByThread.delete(targetId);
              if (state.activeThread) state.activeThread.live = true;
              ensureLiveStartedAt(targetId);
              trackRunningThread(targetId, {
                provider: state.activeThread?.provider,
                title: state.activeThread?.name,
              });
              const rawPhaseText = String(act.activity?.phase || "").trim();
              const phaseText = rawPhaseText ? formatLivePhaseLabel(rawPhaseText, state.activeThread?.provider) : "";
              const prevPhase = state.livePhaseByThread.get(targetId) || "";
              if (phaseText) {
                state.livePhaseByThread.set(targetId, phaseText);
              } else if (!state.livePhaseByThread.has(targetId)) {
                state.livePhaseByThread.set(targetId, `${pName} 正在处理…`);
              }
              const phaseChanged = Boolean(phaseText && phaseText !== prevPhase);

              // 兜底流式文本/思考：即使 SSE 丢包或由电脑端直接发起，也能实时看到输出
              const srvText = typeof act.streaming?.text === "string" ? act.streaming.text : "";
              const srvThought = typeof act.streaming?.thought === "string" ? act.streaming.thought : "";
              let streamUpdated = false;
              const effectiveTurns = dedupeSyntheticTrailingTurns(state.activeThread?.turns || [], targetId);
              if (srvText) {
                if (state.retiringLiveText) {
                  if (!isTextAlreadyPersistedInTurns(effectiveTurns, srvText) && srvText !== state.streamingText) {
                    state.streamingText = srvText;
                    state.retiringLiveText = false;
                    streamUpdated = true;
                  }
                } else if (srvText !== state.streamingText && (srvText.length > state.streamingText.length || !state.streamingText.startsWith(srvText))) {
                  state.streamingText = srvText;
                  streamUpdated = true;
                }
              } else if (state.streamingText && act.streaming && isTextAlreadyPersistedInTurns(effectiveTurns, state.streamingText)) {
                state.streamingText = "";
                state.retiringLiveText = false;
                streamUpdated = true;
              }
              if (srvThought) {
                if (state.retiringLiveThought) {
                  if (!isThoughtAlreadyPersistedInTurns(effectiveTurns, srvThought) && srvThought !== state.streamingThought) {
                    state.streamingThought = srvThought;
                    state.retiringLiveThought = false;
                    streamUpdated = true;
                  }
                } else if (srvThought !== state.streamingThought && (srvThought.length > state.streamingThought.length || !state.streamingThought.startsWith(srvThought))) {
                  state.streamingThought = srvThought;
                  streamUpdated = true;
                }
              } else if (state.streamingThought && act.streaming && isThoughtAlreadyPersistedInTurns(effectiveTurns, state.streamingThought)) {
                state.streamingThought = "";
                state.retiringLiveThought = false;
                streamUpdated = true;
              }
              if (act.streaming?.turnId && act.streaming.turnId !== state.streamingTurnId) {
                state.streamingTurnId = act.streaming.turnId;
                state.streamingText = srvText;
                state.streamingThought = srvThought;
                state.retiringLiveText = false;
                state.retiringLiveThought = false;
                streamUpdated = true;
              }
              if (act.plan) {
                if (updateLivePlanForThread(targetId, act.plan, act.streaming?.turnId || "")) {
                  renderTaskPlanDock();
                }
              }
              if (streamUpdated || phaseChanged || !prevLive || !wasRunning) {
                renderChatHeader();
                renderLiveTurn();
              } else {
                updateWorkingElapsedDom();
              }
              const periodicSyncDue = (Date.now() - state.lastThreadReloadAt) >= 12_000;
              if (act.changed || !prevLive || periodicSyncDue) {
                scheduleActiveThreadReload(120, { force: false });
              }
            } else if (sendProtected) {
              // 仍在发送或会话加载保护期内：维持运行指示与实时计时，绝不误清或误报结束
              updateWorkingElapsedDom();
            } else {
              // 对单次瞬态 live=false 做 2 拍防抖（约 2.4s），避免引擎换步/写盘瞬间导致“正在处理”闪消失
              if (wasRunning || prevLive || state.livePhaseByThread.has(targetId)) {
                const nextStreak = Number(state.liveFalseStreakByThread.get(targetId) || 0) + 1;
                state.liveFalseStreakByThread.set(targetId, nextStreak);
                if (nextStreak < 2) {
                  updateWorkingElapsedDom();
                  if (act.changed) scheduleActiveThreadReload(120, { force: false });
                } else {
                  const trackedRunning = state.runningThreadsSnapshot.get(targetId);
                  clearLiveTrackingForThread(targetId);
                  state.liveFalseStreakByThread.set(targetId, 99);
                  state.retiringLiveText = true;
                  state.retiringLiveThought = true;
                  if (state.activeThread) state.activeThread.live = false;
                  renderChatHeader();
                  renderLiveTurn();
                  if (trackedRunning) {
                    triggerPollingTurnCompleted(targetId, {
                      provider: state.activeThread?.provider || trackedRunning.provider,
                      title: state.activeThread?.name || trackedRunning.title,
                    });
                  }
                  scheduleActiveThreadReload(80, { force: true });
                  scheduleRefreshThreads(300);
                }
              } else if (act.changed) {
                scheduleActiveThreadReload(120, { force: false });
              }
            }
          }
        }
      } else if (!targetId && activityPollTick % 5 === 0) {
        // 首页任务清单：静默保持列表最新状态
        void refreshThreads({ silent: true });
      }
    } catch {
      // 忽略单次心跳网络抖动
    } finally {
      activityPollInFlight = false;
    }
  }, 1200);
}

/* SSE 实时流监听 */
function bindSseEvents(listen) {
  listen("ready", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      if (Array.isArray(data.pendingRequests)) {
        state.pendingRequests = data.pendingRequests;
        // 首次连接或重连快照里已存在的待审批项仅记录去重键，避免刚打开 App 重复弹窗
        for (const r of data.pendingRequests) {
          if (r?.id) rememberClientDedupeKey(`approval:${r.id}`);
        }
        renderThreadList();
        renderApprovalDock();
        renderChatHeader();
      }
      if (data.notifications && typeof data.notifications === "object") {
        state.notifyServerSupported = true;
        if (!state.notifyPrefs.enabled || data.notifications.enabled) {
          state.notifyPrefs = mergeNotifyPrefs(data.notifications, state.notifyPrefs);
          saveNotifyPrefsLocal();
          renderNotifyTrigger();
        }
        state.notifyLastWebhookStatus = data.notifications.lastWebhookStatus || null;
      }
    } catch {}
    if (state.activeThreadId && !state.loadingThreadId) {
      scheduleActiveThreadReload(150, { force: true });
    }
  });

  listen("mobile_notice", (ev) => {
    try {
      const { notice } = JSON.parse(ev.data || "{}");
      if (notice) deliverMobileNotice(notice, { force: notice.kind === "test" });
    } catch {}
  });

  listen("notification_config_updated", (ev) => {
    try {
      const { config } = JSON.parse(ev.data || "{}");
      if (config) {
        state.notifyPrefs = mergeNotifyPrefs(config, state.notifyPrefs);
        state.notifyLastWebhookStatus = config.lastWebhookStatus || null;
        saveNotifyPrefsLocal();
        renderNotifyTrigger();
        if (!$("notifySheetBackdrop")?.hidden) renderNotifySheet();
      }
    } catch {}
  });

  listen("wechat_inbox_item", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      if (data.config) state.wxConfig = { ...state.wxConfig, ...data.config };
      if (data.item?.id) {
        state.wxInboxItems = [data.item, ...state.wxInboxItems.filter((x) => x.id !== data.item.id && x.signature !== data.item.signature)].slice(0, 20);
        renderWxConfigUi();
        renderWxInboxList();
        showToast(`已自动抓回微信需求：${data.item.recordTitle || "文件传输助手"}`, 3200);
      }
    } catch {}
  });

  listen("wechat_inbox_config", (ev) => {
    try {
      const { config } = JSON.parse(ev.data || "{}");
      if (config) {
        state.wxConfig = { ...state.wxConfig, ...config };
        renderWxConfigUi();
      }
    } catch {}
  });

  listen("wechat_capture_progress", (ev) => {
    try {
      const prog = JSON.parse(ev.data || "{}");
      if (prog?.active) {
        renderWxProgressBar(prog.pct, prog.label || "正在抓取…", { error: false, monotonic: true });
      }
    } catch {}
  });

  listen("human_verify_created", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      deliverMobileNotice({
        kind: "approval_required",
        severity: "urgent",
        title: "需要人工验证 · Cantor",
        body: String(data.title || data.prompt || "当前任务需要输入验证码或确认信息").slice(0, 96),
        threadId: String(data.threadId || ""),
        provider: String(data.provider || ""),
        requestId: String(data.id || ""),
        dedupeKey: `human_verify:${data.id || Date.now()}`,
        createdAtMs: Date.now(),
      });
    } catch {}
  });

  listen("profile_auth_updated", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      if (data.success === false) {
        const pName = providerName(data.provider);
        deliverMobileNotice({
          kind: "model_issue",
          severity: "urgent",
          title: `模型鉴权失效 · ${pName}`,
          body: extractClientErrText(data.error) || "登录状态已失效，请重新登录或切换账号",
          provider: String(data.provider || ""),
          dedupeKey: `auth_fail:${data.provider || ""}:${data.profileId || ""}:${Math.floor(Date.now() / 300_000)}`,
          createdAtMs: Date.now(),
        });
      }
    } catch {}
  });

  listen("thread_prefs_updated", (ev) => {
    try {
      const { threadId, prefs } = JSON.parse(ev.data || "{}");
      if (state.activeThread?.id === threadId && prefs) {
        if (prefs.model) state.activeThread.model = prefs.model;
        if (prefs.reasoningEffort !== undefined) state.activeThread.reasoningEffort = prefs.reasoningEffort;
        if (prefs.permissionMode) state.activeThread.permissionMode = prefs.permissionMode;
        renderChatControlChips();
      }
    } catch {}
  });

  listen("server_request", (ev) => {
    try {
      const { request } = JSON.parse(ev.data || "{}");
      if (!request?.id) return;
      if (!state.pendingRequests.some((r) => r.id === request.id)) {
        state.pendingRequests.push(request);
      }
      renderThreadList();
      if (request.threadId === state.activeThreadId) {
        renderApprovalDock();
        renderChatHeader();
        scrollChatToBottomIfAuto();
      }
      const notice = buildFallbackApprovalNotice(request);
      if (notice) deliverMobileNotice(notice);
    } catch {}
  });

  listen("server_request_resolved", (ev) => {
    try {
      const { requestId } = JSON.parse(ev.data || "{}");
      state.pendingRequests = state.pendingRequests.filter((r) => r.id !== requestId);
      renderThreadList();
      renderApprovalDock();
      renderChatHeader();
    } catch {}
  });

  listen("queued_turn_event", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      if (data.threadId === state.activeThreadId && Array.isArray(data.queuedTurns)) {
        const prevQueue = Array.isArray(state.queuedTurns) ? state.queuedTurns : [];
        const nextIds = new Set(data.queuedTurns.map((q) => q?.id).filter(Boolean));
        state.queuedTurns = data.queuedTurns;
        renderQueuedStrip();
        if (data.eventType === "started") {
          const promoted = prevQueue.find((q) => (q?.id ? !nextIds.has(q.id) : true) && String(q?.text || "").trim());
          if (promoted) {
            addPendingUserMessage(data.threadId, promoted.text, state.activeThread?.turns || []);
            if (state.activeThread) state.activeThread.live = true;
            state.livePhaseByThread.set(data.threadId, `${providerName(state.activeThread?.provider)} 正在处理…`);
            renderChatStream({ forceDom: true });
          }
          state.streamingText = "";
          state.streamingThought = "";
          scheduleActiveThreadReload(450, { force: true });
        }
      }
    } catch {}
  });

  listen("thread_renamed", (ev) => {
    try {
      const { threadId, name } = JSON.parse(ev.data || "{}");
      const target = state.threads.find((t) => t.id === threadId);
      if (target) target.name = name;
      if (state.activeThread?.id === threadId) {
        state.activeThread.name = name;
        renderChatHeader();
      }
      renderThreadList();
    } catch {}
  });

  listen("provider_event", (ev) => {
    let evt;
    try {
      evt = JSON.parse(ev.data || "{}");
    } catch {
      return;
    }
    const tid = evt?.threadId;
    if (!tid) return;

    const isActive = tid === state.activeThreadId;
    const pName = providerName(evt.provider);

    if (evt.type === "codex_notification") {
      const { method, params } = evt;
      if (method === "turn/started") {
        state.livePhaseByThread.set(tid, "Codex 正在执行…");
        state.liveFalseStreakByThread.delete(tid);
        state.liveStartedAtByThread.set(tid, Date.now());
        trackRunningThread(tid, { provider: evt.provider || "codex", title: evt.title });
        if (isActive) {
          state.streamingText = "";
          state.streamingThought = "";
          state.streamingTurnId = params?.turn?.id || "";
          state.retiringLiveText = false;
          state.retiringLiveThought = false;
          if (state.activeThread) state.activeThread.live = true;
          renderChatHeader();
          renderLiveTurn();
        }
        renderThreadList();
      } else if (method === "item/started") {
        const it = params?.item || {};
        if (it.type === "plan" || isPlanToolName(it.tool || it.name || it.toolName)) {
          if (updateLivePlanForThread(tid, it.arguments ?? it.steps ?? it.plan ?? it.entries ?? it.input, state.streamingTurnId)) {
            if (isActive) renderTaskPlanDock();
          }
        }
        const desc = it.type === "commandExecution"
          ? `执行命令 · ${summarizeCommand(it.command)}`
          : (it.type === "reasoning" ? "Codex 思考中…" : "Codex 执行工具…");
        state.livePhaseByThread.set(tid, desc);
        if (isActive) {
          renderLiveTurn();
          if (it.type !== "agentMessage" && it.type !== "reasoning") {
            scheduleActiveThreadReload(350);
          }
        }
        renderThreadList();
      } else if (method === "turn/plan/updated") {
        if (updateLivePlanForThread(tid, params?.plan ?? params?.steps ?? params?.entries, params?.turnId || "")) {
          if (isActive) renderTaskPlanDock();
        }
      } else if (method === "item/agentMessage/delta" || method === "codex/event/agent_message_content_delta") {
        state.livePhaseByThread.set(tid, "Codex 回复中…");
        if (isActive) {
          if (state.retiringLiveText) {
            state.streamingText = "";
            state.retiringLiveText = false;
          }
          state.streamingText += String(params?.delta || params?.msg?.delta || "");
          scheduleLiveTurnRender(48);
        }
      } else if (method === "item/reasoning/summaryTextDelta") {
        state.livePhaseByThread.set(tid, "Codex 思考中…");
        if (isActive) {
          if (state.retiringLiveThought) {
            state.streamingThought = "";
            state.retiringLiveThought = false;
          }
          state.streamingThought += String(params?.delta || "");
          scheduleLiveTurnRender(64);
        }
      } else if (method === "error") {
        const errObj = params?.error || params;
        const willRetry = params?.willRetry === true;
        const errText = extractClientErrText(errObj);
        const isCritical = !willRetry || /only allows codex official clients|401|403|429|rate.?limit|quota|鉴权|限流/i.test(errText);
        if (isCritical) {
          triggerClientModelIssue({
            threadId: tid,
            provider: evt.provider || "codex",
            error: errObj,
            turnId: String(params?.turnId || ""),
            fallbackTitle: evt.title,
          });
        }
      } else if (method === "item/completed") {
        if (isActive) scheduleActiveThreadReload(420, { force: false });
      } else if (method === "turn/completed") {
        untrackRunningThread(tid);
        clearLiveTrackingForThread(tid);
        state.liveFalseStreakByThread.set(tid, 99);
        if (isActive) {
          state.retiringLiveText = true;
          state.retiringLiveThought = true;
          if (state.activeThread) state.activeThread.live = false;
          renderChatHeader();
          renderLiveTurn();
          scheduleActiveThreadReload(100, { force: true });
        }
        triggerClientTurnCompleted(evt, true);
        scheduleRefreshThreads(300);
        void refreshQuotas();
      }
      return;
    }

    if (evt.type === "turn_started") {
      state.livePhaseByThread.set(tid, `${pName} 正在执行…`);
      state.liveFalseStreakByThread.delete(tid);
      state.liveStartedAtByThread.set(tid, Date.now());
      trackRunningThread(tid, { provider: evt.provider, title: evt.title });
      if (isActive) {
        state.streamingText = "";
        state.streamingThought = "";
        state.streamingTurnId = evt.turn?.id || "";
        state.retiringLiveText = false;
        state.retiringLiveThought = false;
        if (state.activeThread) state.activeThread.live = true;
        renderChatHeader();
        renderLiveTurn();
      }
      renderThreadList();
    } else if (evt.type === "stream_delta") {
      state.liveFalseStreakByThread.delete(tid);
      ensureLiveStartedAt(tid);
      if (isActive && state.activeThread) state.activeThread.live = true;
      if (evt.kind === "text") {
        state.livePhaseByThread.set(tid, `${pName} 回复中…`);
        if (isActive) {
          if (state.retiringLiveText) {
            state.streamingText = "";
            state.retiringLiveText = false;
          }
          state.streamingText += String(evt.delta || evt.text || "");
          scheduleLiveTurnRender(48);
        }
      } else if (evt.kind === "reasoning") {
        state.livePhaseByThread.set(tid, `${pName} 思考中…`);
        if (isActive) {
          if (state.retiringLiveThought) {
            state.streamingThought = "";
            state.retiringLiveThought = false;
          }
          state.streamingThought += String(evt.delta || evt.text || "");
          scheduleLiveTurnRender(64);
        }
      }
    } else if (evt.type === "acp_plan_update") {
      const planPayload = evt.entries || evt.update?.entries || evt.steps || evt.plan;
      if (updateLivePlanForThread(tid, planPayload, evt.turnId || "")) {
        if (isActive) renderTaskPlanDock();
      }
    } else if (evt.type === "tool_use" || evt.type === "acp_tool_update") {
      if (evt.toolUse && isPlanToolName(evt.toolUse.name)) {
        if (updateLivePlanForThread(tid, evt.toolUse.input ?? evt.toolUse.arguments, evt.turnId || "")) {
          if (isActive) renderTaskPlanDock();
        }
      }
      const rawLabel = evt.update?.title || evt.toolUse?.name || "执行工具中…";
      state.livePhaseByThread.set(tid, formatLivePhaseLabel(rawLabel, evt.provider));
      state.liveFalseStreakByThread.delete(tid);
      ensureLiveStartedAt(tid);
      if (isActive) {
        if (state.activeThread) state.activeThread.live = true;
        if (evt.type === "tool_use" || evt.update?.sessionUpdate === "tool_call") {
          state.retiringLiveText = true;
          state.retiringLiveThought = true;
        }
        renderLiveTurn();
        scheduleActiveThreadReload(260, { force: false });
      }
      renderThreadList();
    } else if (evt.type === "tool_result") {
      if (isActive) scheduleActiveThreadReload(450, { force: false });
    } else if (evt.type === "error") {
      triggerClientModelIssue({
        threadId: tid,
        provider: evt.provider || "",
        error: evt.error || evt.message || `${pName} 模型异常`,
        turnId: String(evt.turnId || ""),
        fallbackTitle: evt.title,
      });
    } else if (evt.type === "turn_completed") {
      untrackRunningThread(tid);
      clearLiveTrackingForThread(tid);
      state.liveFalseStreakByThread.set(tid, 99);
      if (isActive) {
        state.retiringLiveText = true;
        state.retiringLiveThought = true;
        if (state.activeThread) state.activeThread.live = false;
        renderChatHeader();
        renderLiveTurn();
        scheduleActiveThreadReload(100, { force: true });
      }
      triggerClientTurnCompleted(evt, false);
      scheduleRefreshThreads(300);
      void refreshQuotas();
    }
  });
}

/* 事件绑定 */
function bindEvents() {
  document.querySelector(".filter-bar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-filter]");
    if (!btn) return;
    state.filter = btn.dataset.filter || "all";
    document.querySelectorAll(".filter-pill").forEach((el) => {
      const active = el.dataset.filter === state.filter;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", active ? "true" : "false");
    });
    renderThreadList();
  });

  // 手指按下即提前预取会话，抵消 ~120ms 点击抬起延迟
  $("threadListRoot")?.addEventListener("pointerdown", (e) => {
    const row = e.target.closest("[data-open-thread]");
    const tid = row?.dataset?.openThread;
    if (!tid) return;
    const cached = state.threadCache.get(tid);
    if (!cached || (Date.now() - cached.cachedAt) > 15_000) {
      void fetchThreadCompact(tid).catch(() => {});
    }
  }, { passive: true });

  $("threadListRoot")?.addEventListener("click", (e) => {
    const row = e.target.closest("[data-open-thread]");
    if (!row) return;
    void openThread(row.dataset.openThread);
  });

  $("backBtn")?.addEventListener("click", () => {
    if (history.state?.view === "chat") {
      history.back();
    } else {
      showHomeView({ pushState: false });
      history.replaceState({ view: "home" }, "", "/m");
    }
  });

  window.addEventListener("popstate", (ev) => {
    const st = ev.state;
    if (st?.view === "chat" && st.threadId) {
      void openThread(st.threadId, { pushState: false });
    } else {
      showHomeView({ pushState: false });
    }
  });

  $("chatScroll")?.addEventListener("scroll", (e) => {
    const el = e.currentTarget;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    state.autoScroll = dist < 80;
  }, { passive: true });

  // 对话区委托：复制代码 / 折叠长代码 / 表格视图切换与复制 / 复制整条回复 / 图片灯箱与下载
  const flashCopyLabel = (btn, doneText = "已复制") => {
    const labelEl = btn.querySelector("span");
    const target = labelEl || btn;
    if (!btn.dataset.origLabel) btn.dataset.origLabel = target.textContent || "复制";
    target.textContent = doneText;
    btn.classList.add("is-copied");
    clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(() => {
      target.textContent = btn.dataset.origLabel || "复制";
      btn.classList.remove("is-copied");
    }, 1600);
  };

  const handleMediaOrCodeClick = (e) => {
    const toggleCodeBtn = e.target.closest("[data-toggle-code]");
    if (toggleCodeBtn) {
      const block = toggleCodeBtn.closest(".code-block");
      if (!block) return;
      const collapsed = block.classList.toggle("is-collapsed");
      const total = Number(block.dataset.lineCount || 0);
      const hiddenLines = Math.max(0, total - 8);
      const headBtn = block.querySelector(".code-head [data-toggle-code]");
      const barBtn = block.querySelector(".code-expand-bar");
      if (headBtn) {
        headBtn.textContent = collapsed ? "展开" : "收起";
        headBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      }
      if (barBtn) {
        barBtn.textContent = collapsed
          ? `展开全部 ${total} 行${hiddenLines > 0 ? `（另有 ${hiddenLines} 行）` : ""}`
          : "收起代码";
      }
      return;
    }
    const copyBtn = e.target.closest("[data-copy-code]");
    if (copyBtn) {
      const code = copyBtn.closest(".code-block")?.querySelector("pre code")?.textContent || "";
      if (!code) return;
      navigator.clipboard?.writeText(code)
        .then(() => {
          flashCopyLabel(copyBtn, "已复制");
          showToast("代码已复制");
        })
        .catch(() => showToast("复制失败"));
      return;
    }
    const toggleTableBtn = e.target.closest("[data-toggle-table-view]");
    if (toggleTableBtn) {
      const card = toggleTableBtn.closest(".md-table-card");
      if (!card) return;
      const isCard = card.classList.toggle("is-card-view");
      toggleTableBtn.setAttribute("aria-pressed", isCard ? "true" : "false");
      toggleTableBtn.classList.toggle("is-active", isCard);
      toggleTableBtn.innerHTML = `${isCard ? MD_TABLE_ICON_SVG : MD_CARD_ICON_SVG}<span>${isCard ? "表格" : "卡片"}</span>`;
      const meta = card.querySelector(".md-table-meta");
      if (meta) {
        const cols = Number(meta.dataset.cols || 0);
        const rows = Number(meta.dataset.rows || 0);
        const wide = meta.dataset.wide === "1";
        meta.textContent = isCard
          ? `${cols} 项对照 · ${rows} 条`
          : [`${cols} 列`, rows ? `${rows} 行` : "", wide ? "可左右滑动" : ""].filter(Boolean).join(" · ");
      }
      return;
    }
    const copyTableBtn = e.target.closest("[data-copy-table]");
    if (copyTableBtn) {
      const table = copyTableBtn.closest(".md-table-card")?.querySelector("table");
      if (!table) return;
      const rows = Array.from(table.querySelectorAll("tr")).map((tr) => (
        Array.from(tr.children).map((cell) => String(cell.textContent || "").replace(/\s+/g, " ").trim()).join("\t")
      ));
      const tsv = rows.join("\n").trim();
      if (!tsv) return;
      navigator.clipboard?.writeText(tsv)
        .then(() => {
          flashCopyLabel(copyTableBtn, "已复制");
          showToast("表格已复制");
        })
        .catch(() => showToast("复制失败"));
      return;
    }
    const dlBtn = e.target.closest("[data-dl-url]");
    if (dlBtn) {
      triggerMediaDownload(dlBtn.dataset.dlUrl, dlBtn.dataset.dlName);
      return;
    }
    const previewTrigger = e.target.closest("[data-file-preview-path]");
    if (previewTrigger) {
      const fPath = previewTrigger.dataset.filePreviewPath || "";
      if (fPath) {
        void openFilePreviewModal(fPath, {
          name: previewTrigger.dataset.filePreviewName || "",
          lineAnchor: Number(previewTrigger.dataset.filePreviewLine) || null,
        });
      }
      return;
    }
    const lbBtn = e.target.closest("[data-lightbox-src]");
    if (lbBtn) {
      openLightbox(lbBtn.dataset.lightboxSrc, lbBtn.dataset.lightboxDl, lbBtn.dataset.lightboxName);
    }
  };
  const handleInlineChipKeydown = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const chip = e.target.closest?.('[role="button"][data-file-preview-path]');
    if (!chip) return;
    e.preventDefault();
    handleMediaOrCodeClick(e);
  };
  $("chatStream")?.addEventListener("click", handleMediaOrCodeClick);
  $("chatStream")?.addEventListener("keydown", handleInlineChipKeydown);
  $("liveTurnBox")?.addEventListener("click", handleMediaOrCodeClick);
  $("liveTurnBox")?.addEventListener("keydown", handleInlineChipKeydown);
  $("filePreviewBody")?.addEventListener("keydown", handleInlineChipKeydown);
  $("filePreviewBody")?.addEventListener("click", (e) => {
    const loadFullHtmlBtn = e.target.closest("[data-load-full-html]");
    if (loadFullHtmlBtn && state.filePreview?.rawUrl) {
      loadFullHtmlBtn.disabled = true;
      loadFullHtmlBtn.textContent = "加载中…";
      fetch(state.filePreview.rawUrl, { credentials: "same-origin" })
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((htmlText) => {
          if (!state.filePreview) return;
          state.filePreview.htmlFullContent = htmlText;
          renderFilePreviewBody();
        })
        .catch(() => {
          loadFullHtmlBtn.disabled = false;
          loadFullHtmlBtn.textContent = "重试加载";
          showToast("加载完整网页失败，可直接点击右上角下载");
        });
      return;
    }
    handleMediaOrCodeClick(e);
  });

  // 全格式附件预览器顶栏事件
  $("filePreviewCloseBtn")?.addEventListener("click", closeFilePreviewModal);
  $("filePreviewDownloadBtn")?.addEventListener("click", () => {
    if (state.filePreview?.downloadUrl) {
      triggerMediaDownload(state.filePreview.downloadUrl, state.filePreview.name);
    }
  });
  $("filePreviewToggleBtn")?.addEventListener("click", () => {
    if (!state.filePreview) return;
    state.filePreview.mode = state.filePreview.mode === "raw" ? "preview" : "raw";
    renderFilePreviewBody();
  });
  $("filePreviewCopyBtn")?.addEventListener("click", () => {
    const content = state.filePreview?.htmlFullContent || state.filePreview?.meta?.content || "";
    if (!content) return;
    navigator.clipboard?.writeText(content)
      .then(() => showToast("文件内容已复制"))
      .catch(() => showToast("复制失败"));
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if ($("mediaLightbox") && !$("mediaLightbox").hidden) closeLightbox();
      else if ($("filePreviewModal") && !$("filePreviewModal").hidden) closeFilePreviewModal();
    }
  });

  // 若某个图片或视频在电脑端已不存在/无法预览，自动隐藏破损卡片，绝不推送坏图占位
  const handleMediaLoadError = (e) => {
    const target = e.target;
    if (!target || (target.tagName !== "IMG" && target.tagName !== "VIDEO")) return;
    const card = target.closest?.(".media-card, .user-media-thumb-btn, .user-media-video-tile");
    if (!card) return;
    const stack = card.parentElement;
    card.remove();
    if (stack && (stack.classList.contains("media-stack") || stack.classList.contains("user-media-grid")) && !stack.children.length) {
      const traceWrap = stack.closest?.(".cc-thought-media, .cc-trace-inline-media");
      stack.remove();
      if (traceWrap && !traceWrap.querySelector(".media-card")) {
        traceWrap.remove();
      }
    }
  };
  $("chatStream")?.addEventListener("error", handleMediaLoadError, true);
  $("liveTurnBox")?.addEventListener("error", handleMediaLoadError, true);

  // 灯箱事件
  $("lightboxCloseBtn")?.addEventListener("click", closeLightbox);
  $("lightboxStage")?.addEventListener("click", (e) => {
    if (e.target === $("lightboxStage")) closeLightbox();
  });
  $("lightboxDownloadBtn")?.addEventListener("click", () => {
    triggerMediaDownload(state.lightboxDownloadUrl, state.lightboxFileName);
  });

  // 模型 / 思考强度 / 权限胶囊点击
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-pick-mode]");
    if (!chip) return;
    void openPickerSheet(chip.dataset.pickMode);
  });

  $("closePickerSheetBtn")?.addEventListener("click", closePickerSheet);
  $("pickerSheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("pickerSheetBackdrop")) closePickerSheet();
  });
  $("pickerOptionsList")?.addEventListener("click", (e) => {
    const opt = e.target.closest("[data-pick-val]");
    if (!opt) return;
    void applyPickerValue(opt.dataset.pickVal || "");
  });

  // 额度抽屉（首页 + 对话页顶栏共用）
  $("quotaBtn")?.addEventListener("click", openQuotaSheet);
  $("chatQuotaBtn")?.addEventListener("click", openQuotaSheet);
  $("closeQuotaSheetBtn")?.addEventListener("click", closeQuotaSheet);
  $("quotaSheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("quotaSheetBackdrop")) closeQuotaSheet();
  });

  // 外观与皮肤抽屉
  $("closeSkinSheetBtn")?.addEventListener("click", closeSkinSheet);
  $("skinSheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("skinSheetBackdrop")) closeSkinSheet();
  });
  $("skinModeSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-mode]");
    if (!btn) return;
    state.skin.mode = btn.dataset.skinMode || "system";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinAccentGrid")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-accent]");
    if (!btn) return;
    state.skin.accent = btn.dataset.skinAccent || "terracotta";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinAccentGrid")?.addEventListener("input", (e) => {
    if (e.target?.id === "skinCustomAccentInput") {
      state.skin.accent = "custom";
      state.skin.customAccent = e.target.value;
      applySkin();
      saveSkin();
    }
  });
  $("skinSurfaceRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-surface]");
    if (!btn) return;
    state.skin.surface = btn.dataset.skinSurface || "warm";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinHeaderRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-header]");
    if (!btn) return;
    state.skin.headerStyle = btn.dataset.skinHeader || "blend";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinBubbleRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-bubble]");
    if (!btn) return;
    state.skin.bubbleStyle = btn.dataset.skinBubble || "neutral";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinChatBgRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-skin-chatbg]");
    if (!btn) return;
    state.skin.chatBg = btn.dataset.skinChatbg || "solid";
    applySkin();
    saveSkin();
    renderSkinSheet();
  });
  $("skinBgFileInput")?.addEventListener("change", (e) => {
    const file = e.target?.files?.[0];
    if (file) handleSkinBgUpload(file);
    e.target.value = "";
  });
  $("skinBgMaskRange")?.addEventListener("input", (e) => {
    state.skin.bgMask = Number(e.target.value || 72);
    applySkin();
    saveSkin();
  });
  $("clearSkinBgBtn")?.addEventListener("click", () => {
    state.skin.customBgDataUrl = "";
    state.skin.chatBg = "solid";
    applySkin();
    saveSkin();
    renderSkinSheet();
    showToast("已清除自定义背景");
  });
  $("resetSkinBtn")?.addEventListener("click", () => {
    state.skin = { ...DEFAULT_SKIN };
    applySkin();
    saveSkin();
    renderSkinSheet();
    showToast("已恢复默认外观");
  });
  $("refreshQuotaBtn")?.addEventListener("click", async () => {
    const btn = $("refreshQuotaBtn");
    btn.disabled = true;
    btn.textContent = "刷新中…";
    await refreshQuotas({ force: true });
    btn.disabled = false;
    btn.textContent = "刷新最新额度";
    showToast("额度已更新");
  });

  const promptInput = $("promptInput");
  promptInput?.addEventListener("input", () => {
    resizeTextarea(promptInput);
    updateComposerButtons();
  });
  promptInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void handleSendPrompt();
    }
  });

  $("sendBtn")?.addEventListener("click", () => void handleSendPrompt());
  $("stopBtn")?.addEventListener("click", () => void handleStopTurn());

  $("chatAttachBtn")?.addEventListener("click", () => {
    const fileInput = $("chatAttachInput");
    if (fileInput) {
      fileInput.value = "";
      fileInput.click();
    }
  });
  $("chatAttachInput")?.addEventListener("change", (e) => {
    void addAttachments("chat", e.target?.files);
  });
  $("newAttachBtn")?.addEventListener("click", () => {
    const fileInput = $("newAttachInput");
    if (fileInput) {
      fileInput.value = "";
      fileInput.click();
    }
  });
  $("newAttachInput")?.addEventListener("change", (e) => {
    void addAttachments("new", e.target?.files);
  });
  document.addEventListener("click", (e) => {
    const rmBtn = e.target.closest?.("[data-remove-attach]");
    if (!rmBtn) return;
    removeAttachment(rmBtn.dataset.attachTarget || "chat", rmBtn.dataset.removeAttach || "");
  });

  $("lockConflictDock")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-lock-action]");
    if (!btn || !state.lockConflict) return;
    const action = btn.dataset.lockAction;
    const conflict = { ...state.lockConflict };
    if (action === "dismiss") {
      state.lockConflict = null;
      renderLockConflictDock();
      return;
    }
    btn.disabled = true;
    try {
      if (action === "queue") {
        const res = await apiPost("/api/thread/queue", {
          threadId: conflict.threadId,
          text: conflict.text,
          ...conflict.opts,
          preferNative: true,
        });
        state.lockConflict = null;
        renderLockConflictDock();
        const input = $("promptInput");
        if (input && input.value.trim() === conflict.text.trim()) {
          input.value = "";
          resizeTextarea(input);
          updateComposerButtons();
        }
        if (Array.isArray(res?.items)) {
          state.queuedTurns = res.items;
          renderQueuedStrip();
        }
        showToast(res?.native ? "已发到 Codex 桌面端排队执行" : "已加入控制端等待队列，解锁后自动发送", 3000);
        scheduleActiveThreadReload(500);
      } else if (action === "fork") {
        const res = await apiPost("/api/thread/fork", {
          threadId: conflict.threadId,
          model: conflict.opts.model || "",
          effort: conflict.opts.effort || "",
        });
        const newThread = res?.thread || null;
        const newId = newThread?.id || res?.threadId || "";
        if (!newId) throw new Error("未能创建分叉会话");
        state.lockConflict = null;
        renderLockConflictDock();
        const input = $("promptInput");
        if (input) {
          input.value = "";
          resizeTextarea(input);
          updateComposerButtons();
        }
        const forkBaseTurns = Array.isArray(newThread?.turns) ? newThread.turns : (state.activeThread?.turns || []);
        addPendingUserMessage(newId, conflict.text, forkBaseTurns);
        state.livePhaseByThread.set(newId, "Codex 正在处理…");
        void refreshThreads();
        await openThread(newId, { seedThread: newThread || { ...(state.activeThread || {}), id: newId, live: true, turns: forkBaseTurns } });
        await apiPost("/api/turn", {
          threadId: newId,
          cwd: stripWinLongPrefix(newThread?.cwd || state.activeThread?.cwd || ""),
          text: conflict.text,
          ...conflict.opts,
        });
        scheduleActiveThreadReload(600, { force: true });
        showToast("已完整保留上下文并在新会话继续执行");
      }
    } catch (err) {
      showToast(`操作失败：${err.message}`, 3500);
      btn.disabled = false;
    }
  });

  $("taskPlanDock")?.addEventListener("click", (e) => {
    const dismissBtn = e.target.closest("[data-plan-dismiss]");
    if (dismissBtn) {
      e.stopPropagation();
      state.planDockDismissedSig = dismissBtn.dataset.planDismiss || "";
      state.planDockExpanded = false;
      renderTaskPlanDock();
      return;
    }
    const toggle = e.target.closest("[data-plan-toggle]");
    if (toggle) {
      const plan = getActiveThreadPlan();
      const currentlyExpanded = plan ? resolveTaskPlanExpanded(plan.summary, plan.running) : Boolean(state.planDockExpanded);
      state.planDockExpanded = !currentlyExpanded;
      renderTaskPlanDock();
    }
  });

  $("queuedStrip")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-cancel-queue]");
    if (!btn || !state.activeThreadId) return;
    try {
      await apiPost("/api/thread/queue/cancel", {
        threadId: state.activeThreadId,
        id: btn.dataset.cancelQueue,
      });
      state.queuedTurns = state.queuedTurns.filter((q) => q.id !== btn.dataset.cancelQueue);
      renderQueuedStrip();
    } catch (err) {
      showToast(`取消排队失败：${err.message}`);
    }
  });

  $("approvalDock")?.addEventListener("click", async (e) => {
    const aprBtn = e.target.closest("[data-apr-req]");
    if (aprBtn) {
      const requestId = aprBtn.dataset.aprReq;
      const decision = aprBtn.dataset.decision;
      aprBtn.disabled = true;
      try {
        await apiPost("/api/approval", { requestId, decision });
        state.pendingRequests = state.pendingRequests.filter((r) => r.id !== requestId);
        renderApprovalDock();
        renderChatHeader();
        renderThreadList();
      } catch (err) {
        showToast(`审批失败：${err.message}`);
        aprBtn.disabled = false;
      }
      return;
    }

    const acpBtn = e.target.closest("[data-acp-req]");
    if (acpBtn) {
      const requestId = acpBtn.dataset.acpReq;
      const optionId = acpBtn.dataset.optId;
      acpBtn.disabled = true;
      try {
        await apiPost("/api/server-request", { requestId, optionId });
        state.pendingRequests = state.pendingRequests.filter((r) => r.id !== requestId);
        renderApprovalDock();
        renderChatHeader();
        renderThreadList();
      } catch (err) {
        showToast(`响应失败：${err.message}`);
        acpBtn.disabled = false;
      }
      return;
    }

    const decBtn = e.target.closest("[data-decline-req]");
    if (decBtn) {
      const requestId = decBtn.dataset.declineReq;
      decBtn.disabled = true;
      try {
        await apiPost("/api/server-request", { requestId, decision: "decline" });
        state.pendingRequests = state.pendingRequests.filter((r) => r.id !== requestId);
        renderApprovalDock();
        renderChatHeader();
        renderThreadList();
      } catch (err) {
        showToast(`跳过失败：${err.message}`);
        decBtn.disabled = false;
      }
    }
  });

  $("approvalDock")?.addEventListener("submit", async (e) => {
    const form = e.target.closest("form[data-req-form]");
    if (!form) return;
    e.preventDefault();
    const requestId = form.dataset.reqForm;
    const req = state.pendingRequests.find((r) => r.id === requestId);
    const answers = {};
    let answered = 0;
    form.querySelectorAll(".q-block").forEach((blk) => {
      const qId = blk.dataset.qId;
      const checked = [...blk.querySelectorAll("input:checked")].map((i) => i.value).filter(Boolean);
      const freeVal = String(blk.querySelector("[data-q-free]")?.value || "").trim();
      if (freeVal) checked.push(freeVal);
      if (checked.length) answered += 1;
      answers[qId] = { answers: checked };
    });
    if (answered === 0 && (req?.questions?.length || 0) > 0) {
      showToast("请先选择或填写回答");
      return;
    }
    const submitBtn = form.querySelector("[type='submit']");
    if (submitBtn) submitBtn.disabled = true;
    try {
      await apiPost("/api/server-request", { requestId, decision: "accept", answers });
      state.pendingRequests = state.pendingRequests.filter((r) => r.id !== requestId);
      renderApprovalDock();
      renderChatHeader();
      renderThreadList();
      showToast("已提交回答");
    } catch (err) {
      showToast(`提交失败：${err.message}`);
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  /* 新建任务与新建工作区弹层 */
  $("newTaskFab")?.addEventListener("click", () => void openNewSheet());
  $("closeNewSheetBtn")?.addEventListener("click", closeNewSheet);
  $("newSheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("newSheetBackdrop")) closeNewSheet();
  });
  $("newProviderSeg")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-provider]");
    if (!btn) return;
    state.newProvider = btn.dataset.provider || "codex";
    state.newModel = "";
    state.newEffort = "";
    $("newProviderSeg").querySelectorAll(".seg-btn").forEach((el) => {
      el.classList.toggle("is-active", el.dataset.provider === state.newProvider);
    });
    await ensureModelsLoaded(state.newProvider);
    renderNewControlChips();
  });
  $("toggleCreateWsBtn")?.addEventListener("click", () => {
    const box = $("createWsBox");
    box.hidden = !box.hidden;
    if (!box.hidden) {
      renderWsBaseChips();
      setTimeout(() => $("newWsNameInput")?.focus(), 40);
    }
  });
  $("wsBaseChips")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-ws-base]");
    if (!chip) return;
    state.selectedWsParent = chip.dataset.wsBase || "";
    renderWsBaseChips();
  });
  $("confirmCreateWsBtn")?.addEventListener("click", () => void handleCreateWorkspace());
  $("newWsNameInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void handleCreateWorkspace();
    }
  });
  $("recentDirChips")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-pick-dir]");
    if (!chip) return;
    $("newCwdInput").value = chip.dataset.pickDir || "";
    $("recentDirChips").querySelectorAll(".dir-chip").forEach((el) => {
      el.classList.toggle("is-active", el === chip);
    });
  });
  $("submitNewTaskBtn")?.addEventListener("click", () => void submitNewTask());

  /* 手机通知设置抽屉 & 悬浮横幅 */
  $("notifyBtn")?.addEventListener("click", openNotifySheet);
  $("chatNotifyBtn")?.addEventListener("click", openNotifySheet);
  $("closeNotifySheetBtn")?.addEventListener("click", closeNotifySheet);
  $("notifySheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("notifySheetBackdrop")) closeNotifySheet();
  });
  $("notifyMasterSwitch")?.addEventListener("change", async (e) => {
    const enabled = Boolean(e.target?.checked);
    await persistNotifyConfig({ enabled });
    if (enabled) {
      const perm = getDeviceNotificationPermission();
      if (perm === "prompt") {
        await requestDeviceNotificationPermission();
      }
      showToast("已开启手机通知");
    } else {
      showToast("已关闭手机通知");
    }
  });
  $("notifyGrantBtn")?.addEventListener("click", async () => {
    const perm = await requestDeviceNotificationPermission();
    if (perm === "granted") showToast("系统通知权限已开启");
    else if (perm === "denied") showToast("权限被拒绝，请在手机系统设置中开启", 3000);
  });
  $("notifyTaskCompletedSwitch")?.addEventListener("change", (e) => {
    void persistNotifyConfig({ onTaskCompleted: Boolean(e.target?.checked) });
  });
  $("notifyApprovalSwitch")?.addEventListener("change", (e) => {
    void persistNotifyConfig({ onApprovalRequired: Boolean(e.target?.checked) });
  });
  $("notifyModelIssueSwitch")?.addEventListener("change", (e) => {
    void persistNotifyConfig({ onModelIssue: Boolean(e.target?.checked) });
  });
  $("notifyOnlyBgSwitch")?.addEventListener("change", (e) => {
    void persistNotifyConfig({ onlyWhenBackground: Boolean(e.target?.checked) });
  });
  $("notifySoundChip")?.addEventListener("click", () => {
    void persistNotifyConfig({ sound: !state.notifyPrefs.sound });
  });
  $("notifyVibrateChip")?.addEventListener("click", () => {
    void persistNotifyConfig({ vibrate: !state.notifyPrefs.vibrate });
  });
  $("notifyWebhookSwitch")?.addEventListener("change", (e) => {
    const enabled = Boolean(e.target?.checked);
    const url = String($("notifyWebhookUrlInput")?.value || state.notifyPrefs.webhook?.url || "").trim();
    if (enabled && !url) {
      e.target.checked = false;
      showToast("请先填写远程推送地址 URL", 2600);
      $("notifyWebhookUrlInput")?.focus();
      return;
    }
    void persistNotifyConfig({ webhook: { enabled, url } });
  });
  $("notifyWebhookPresetRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-wh-preset]");
    if (!btn) return;
    const preset = btn.dataset.whPreset || "custom";
    state.notifyPrefs.webhook = { ...(state.notifyPrefs.webhook || {}), preset };
    renderNotifyWebhookMeta();
  });
  $("notifyWebhookSaveBtn")?.addEventListener("click", async () => {
    const url = String($("notifyWebhookUrlInput")?.value || "").trim();
    const secret = String($("notifyWebhookSecretInput")?.value || "").trim();
    const enabled = Boolean($("notifyWebhookSwitch")?.checked && url);
    if (enabled && !/^https?:\/\//i.test(url)) {
      showToast("请输入有效的 http:// 或 https:// 地址", 2800);
      return;
    }
    const ok = await persistNotifyConfig({
      webhook: {
        enabled,
        preset: state.notifyPrefs.webhook?.preset || "custom",
        url,
        ...(secret ? { secret } : {}),
      },
    });
    if (ok) {
      if ($("notifyWebhookSecretInput")) $("notifyWebhookSecretInput").value = "";
      showToast(state.notifyServerSupported ? "推送配置已保存" : "已暂存本地（电脑端重启服务后生效）");
    }
  });
  $("notifyWebhookTestBtn")?.addEventListener("click", async () => {
    const url = String($("notifyWebhookUrlInput")?.value || state.notifyPrefs.webhook?.url || "").trim();
    const secret = String($("notifyWebhookSecretInput")?.value || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      showToast("请先填写有效的远程推送 URL", 2600);
      return;
    }
    if (!state.notifyServerSupported) {
      showToast("需先在电脑端重启 Cantor 服务后才能发送远程推送", 3200);
      return;
    }
    const btn = $("notifyWebhookTestBtn");
    btn.disabled = true;
    btn.textContent = "推送中…";
    try {
      const res = await apiPost("/api/notifications/test", {
        testWebhook: true,
        webhook: {
          enabled: true,
          preset: state.notifyPrefs.webhook?.preset || "custom",
          url,
          ...(secret ? { secret } : {}),
        },
      });
      state.notifyLastWebhookStatus = res?.webhookResult || null;
      renderNotifyWebhookMeta();
      if (res?.webhookResult?.ok) {
        showToast("远程测试推送已发送成功");
      } else {
        showToast(`远程推送失败：${res?.webhookResult?.detail || "请检查地址"}`, 3400);
      }
    } catch (err) {
      showToast(`远程推送失败：${err.message}`, 3200);
    } finally {
      btn.disabled = false;
      btn.textContent = "测试远程推送";
    }
  });
  $("notifyTestBtn")?.addEventListener("click", async () => {
    if (getDeviceNotificationPermission() === "prompt") {
      await requestDeviceNotificationPermission();
    }
    deliverMobileNotice({
      kind: "test",
      severity: "urgent",
      title: "Cantor 通知测试成功",
      body: "任务完成、权限待审批、模型有问题时都会这样第一时间提醒你。",
      threadId: state.activeThreadId || "",
      dedupeKey: `test:${Date.now()}`,
      createdAtMs: Date.now(),
    }, { force: true });
    const perm = getDeviceNotificationPermission();
    if (hasNativeNotificationBridge()) {
      showToast(
        perm === "granted"
          ? "已发送手机系统通知 + 应用内横幅"
          : "已弹出应用内横幅（开启系统通知权限后可弹手机通知栏）",
        2800,
      );
    } else if (isLegacyNativeShell()) {
      showToast("已弹出应用内横幅（系统通知栏需先连数据线安装新版鸿蒙安装包）", 3400);
    } else if (perm === "granted") {
      showToast("已发送浏览器系统通知 + 应用内横幅", 2600);
    } else {
      showToast("已弹出应用内横幅", 2200);
    }
  });
  $("notifyClearRecentBtn")?.addEventListener("click", () => {
    state.recentNotices = [];
    state.unreadNoticeCount = 0;
    saveRecentNoticesLocal();
    renderNotifyTrigger();
    renderNotifyRecentList();
  });
  $("notifyRecentList")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-notice-thread]");
    if (!btn) return;
    const tid = btn.dataset.noticeThread || "";
    closeNotifySheet();
    if (tid) void openThread(tid);
  });
  $("noticeBannerMain")?.addEventListener("click", () => {
    const tid = state.activeBannerNotice?.threadId || "";
    hideInAppNoticeBanner();
    if (tid) void openThread(tid);
  });
  $("noticeBannerCloseBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    hideInAppNoticeBanner();
  });

  /* 导入微信需求弹层 */
  $("wechatImportBtn")?.addEventListener("click", () => openWechatImportSheet({ preferredTarget: "new" }));
  $("chatWechatImportChip")?.addEventListener("click", () => openWechatImportSheet({ preferredTarget: "chat" }));
  $("newWechatImportBtn")?.addEventListener("click", () => {
    closeNewSheet();
    openWechatImportSheet({ preferredTarget: "new" });
  });
  $("closeWechatImportBtn")?.addEventListener("click", closeWechatImportSheet);
  $("wechatImportBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("wechatImportBackdrop")) closeWechatImportSheet();
  });
  $("wxCaptureTransferBtn")?.addEventListener("click", () => void triggerPcWeChatCapture());
  $("wxShotToggleChip")?.addEventListener("click", () => {
    void updateWeChatWatchConfig({ captureScreenshots: state.wxConfig?.captureScreenshots === false });
  });
  $("wxInboxList")?.addEventListener("click", (e) => {
    const row = e.target.closest("[data-load-wx-inbox]");
    if (row) loadWeChatInboxEntry(row.dataset.loadWxInbox);
  });
  $("wxClearInboxBtn")?.addEventListener("click", async () => {
    state.wxInboxItems = [];
    state.wxConfig.unreadCount = 0;
    renderWxInboxList();
    renderWxBadge();
    await apiPost("/api/wechat/inbox/ack", { action: "clear" }).catch(() => {});
  });
  $("wxRawTextInput")?.addEventListener("input", renderWxParseMeta);
  $("wxFormatChip")?.addEventListener("click", () => {
    state.wxAutoFormat = !state.wxAutoFormat;
    renderWxImportControls();
  });
  $("wxClearBtn")?.addEventListener("click", () => {
    if ($("wxRawTextInput")) $("wxRawTextInput").value = "";
    clearAttachments("wx");
    state.wxCapturedFiles = [];
    setWxCaptureStatus("");
    renderWxCapturedFiles();
    renderWxParseMeta();
  });
  $("wxAttachStrip")?.addEventListener("click", (e) => {
    const rm = e.target.closest("[data-remove-attach]");
    if (rm) {
      removeAttachment("wx", rm.dataset.removeAttach);
      syncWxMediaFieldVisibility();
    }
  });
  $("wxCapturedFilesList")?.addEventListener("click", (e) => {
    const thumb = e.target.closest("[data-preview-wx-img]");
    if (thumb) {
      const idx = Number(thumb.dataset.previewWxImg);
      const file = state.wxCapturedFiles[idx];
      const fullUrl = resolveWxCapturedPreviewUrl(file, 1600);
      if (fullUrl) openLightbox(fullUrl, fullUrl, file.name || "微信截屏");
      return;
    }
    const rm = e.target.closest("[data-rm-wx-captured]");
    if (!rm) return;
    const idx = Number(rm.dataset.rmWxCaptured);
    if (Number.isInteger(idx) && idx >= 0 && idx < state.wxCapturedFiles.length) {
      state.wxCapturedFiles.splice(idx, 1);
      renderWxCapturedFiles();
    }
  });
  $("wxTargetSeg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-wx-target]");
    if (!btn) return;
    state.wxTarget = btn.dataset.wxTarget === "chat" && state.activeThreadId ? "chat" : "new";
    renderWxImportControls();
  });
  $("wxFillDraftBtn")?.addEventListener("click", () => void applyWeChatImport({ autoSend: false }));
  $("wxSubmitBtn")?.addEventListener("click", () => void applyWeChatImport({ autoSend: true }));

  /* 连接与原生扫码桥接 */
  $("connectBtn")?.addEventListener("click", openConnSheet);
  $("closeConnSheetBtn")?.addEventListener("click", closeConnSheet);
  $("connSheetBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("connSheetBackdrop")) closeConnSheet();
  });
  $("nativeScanBtn")?.addEventListener("click", () => {
    closeConnSheet();
    try { window.HarmonyBridge?.openScanner?.(); } catch {}
  });
  $("nativeLinesBtn")?.addEventListener("click", () => {
    closeConnSheet();
    try { window.HarmonyBridge?.openLineManager?.(); } catch {}
  });
  $("refreshAllBtn")?.addEventListener("click", async () => {
    closeConnSheet();
    await Promise.all([refreshThreads(), refreshQuotas({ force: true })]);
    if (state.activeThreadId) await loadActiveThread(state.activeThreadId);
    showToast("已同步最新状态");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void consumeNativeSharedPayload();
      if (state.notifyServerSupported && state.notifyPrefs.enabled && state.lastNoticePollMs > 0) {
        void apiGet(`/api/notifications/history?since=${state.lastNoticePollMs}&limit=8`)
          .then((res) => {
            const list = Array.isArray(res?.notices) ? res.notices : [];
            if (list.length) {
              mergeRecentNotices(list);
              for (const n of list.slice().reverse()) {
                deliverMobileNotice(n);
              }
            }
          })
          .catch(() => {});
      }
      if ($("liveTurnBox")?.querySelector(".agent-cube-canvas")) ensureAgentCubeLoop();
      ensureMobiusLoaderLoop();
    } else {
      stopAgentCubeLoop();
      stopMobiusLoaderLoop();
    }
  });
}

async function boot() {
  initTheme();
  bindEvents();
  window.LoomaImportPendingShare = () => {
    void consumeNativeSharedPayload();
  };
  initNotifications();
  const hadCache = hydrateCachedThreads();
  if (!hadCache) ensureMobiusLoaderLoop();
  const connectionBase = window.location.pathname.match(/^\/i\/[^/]+(?=\/|$)/)?.[0] || "";
  bindMobileRealtime({
    document,
    window,
    connect: () => new EventSource(connectionBase + "/api/events"),
    probe: async () => {
      const abort = new AbortController();
      const deadline = setTimeout(() => abort.abort(), 3_000);
      try {
        const response = await fetch(connectionBase + "/health?lite=1", { cache: "no-store", signal: abort.signal });
        if (!response.ok) return null;
        const health = await response.json();
        return health?.ok && health.service === "agent-control" ? health : null;
      } finally {
        clearTimeout(deadline);
      }
    },
    bindEvents: bindSseEvents,
    onState: (status) => {
      state.sseConnected = status === "online";
      setConnDot(status);
    },
    onSync: () => {
      scheduleRefreshThreads(100);
      void refreshQuotas();
      if (state.activeThreadId) scheduleActiveThreadReload(150, { force: true });
    },
    onOffline: () => {
      deliverMobileNotice({
        kind: "model_issue",
        severity: "urgent",
        title: "电脑端连接暂时中断 · Cantor",
        body: "正在自动重连，如长时间未恢复请检查电脑端服务或切换线路",
        dedupeKey: "host_offline:" + Math.floor(Date.now() / 120_000),
        createdAtMs: Date.now(),
      });
    },
  });
  startLiveActivityPolling();
  void consumeNativeSharedPayload();
  void syncWeChatInboxFromServer();

  const params = new URLSearchParams(window.location.search);
  const initialThread = params.get("thread");
  void refreshQuotas();
  if (initialThread) {
    history.replaceState({ view: "chat", threadId: initialThread }, "", `/m?thread=${encodeURIComponent(initialThread)}`);
    void refreshThreads({ silent: true });
    await openThread(initialThread, { pushState: false });
  } else {
    history.replaceState({ view: "home" }, "", "/m");
    await refreshThreads({ silent: true });
  }
}

void boot();
