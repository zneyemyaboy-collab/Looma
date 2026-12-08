import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";
import {
  normalizePlatform,
  pathModuleForPlatform,
  resolveExecutableCrossPlatform,
  resolveUserHome,
} from "../platform.mjs";
import { DEEPSEEK_FALLBACK_MODELS } from "./deepseek-history.mjs";

export const RESERVED_CORE_PROVIDER_IDS = new Set([
  "all",
  "codex",
  "claude",
  "antigravity",
  "grok",
  "qoder",
  "zcode",
]);

const VALID_PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/**
 * Built-in catalog of ACP-native AI coding CLIs eligible for zero-config startup auto-discovery.
 */
export const BUILTIN_ACP_CLI_CATALOG = Object.freeze([
  Object.freeze({
    id: "gemini",
    label: "Gemini CLI",
    short: "Gemini",
    binaryName: "gemini",
    altBinaries: [],
    envVar: "GEMINI_BIN",
    acpArgs: ["--acp"],
    loginArgs: [],
    npmPackage: "@google/gemini-cli",
    manualHint: "请执行 npm install -g @google/gemini-cli",
    authDomains: ["google.com", "accounts.google.com"],
  }),
  Object.freeze({
    id: "opencode",
    label: "OpenCode",
    short: "OpenCode",
    binaryName: "opencode",
    altBinaries: [],
    envVar: "OPENCODE_BIN",
    acpArgs: ["acp"],
    loginArgs: ["auth", "login"],
    npmPackage: "opencode-ai",
    manualHint: "请执行 npm install -g opencode-ai",
    authDomains: [],
  }),
  Object.freeze({
    id: "qwen",
    label: "Qwen Code",
    short: "Qwen",
    binaryName: "qwen",
    altBinaries: [],
    envVar: "QWEN_BIN",
    acpArgs: ["--acp"],
    loginArgs: [],
    npmPackage: "@qwen-code/qwen-code",
    manualHint: "请执行 npm install -g @qwen-code/qwen-code",
    authDomains: ["qwen.ai", "aliyun.com"],
  }),
  Object.freeze({
    id: "cline",
    label: "Cline",
    short: "Cline",
    binaryName: "cline",
    altBinaries: [],
    envVar: "CLINE_BIN",
    acpArgs: ["--acp"],
    loginArgs: ["auth"],
    npmPackage: "cline",
    manualHint: "请执行 npm install -g cline",
    authDomains: [],
  }),
  Object.freeze({
    id: "goose",
    label: "Goose",
    short: "Goose",
    binaryName: "goose",
    altBinaries: [],
    envVar: "GOOSE_BIN",
    acpArgs: ["acp"],
    loginArgs: ["configure"],
    npmPackage: "",
    manualHint: "请参考 Goose 官方文档安装 goose CLI",
    authDomains: [],
  }),
  Object.freeze({
    id: "kiro",
    label: "Kiro CLI",
    short: "Kiro",
    binaryName: "kiro-cli",
    altBinaries: [],
    envVar: "KIRO_BIN",
    acpArgs: ["acp"],
    loginArgs: ["login"],
    npmPackage: "",
    manualHint: "请参考 Kiro 官方文档安装 kiro-cli",
    authDomains: ["aws.amazon.com"],
  }),
  Object.freeze({
    id: "auggie",
    label: "Auggie",
    short: "Auggie",
    binaryName: "auggie",
    altBinaries: [],
    envVar: "AUGGIE_BIN",
    acpArgs: ["--acp"],
    loginArgs: ["login"],
    npmPackage: "@augmentcode/auggie",
    manualHint: "请执行 npm install -g @augmentcode/auggie",
    authDomains: ["augmentcode.com"],
  }),
  Object.freeze({
    id: "copilot",
    label: "GitHub Copilot",
    short: "Copilot",
    binaryName: "copilot",
    altBinaries: [],
    envVar: "COPILOT_BIN",
    acpArgs: ["--acp"],
    loginArgs: ["login"],
    npmPackage: "@github/copilot",
    manualHint: "请执行 npm install -g @github/copilot",
    authDomains: ["github.com"],
  }),
  Object.freeze({
    id: "kimi",
    label: "Kimi Code",
    short: "Kimi",
    binaryName: "kimi",
    altBinaries: ["kimi-code"],
    envVar: "KIMI_BIN",
    acpArgs: ["acp"],
    loginArgs: ["login"],
    npmPackage: "@moonshot-ai/kimi-code",
    manualHint: "请执行 npm install -g @moonshot-ai/kimi-code",
    authDomains: ["kimi.com", "moonshot.cn"],
  }),
  Object.freeze({
    id: "codebuddy",
    label: "CodeBuddy",
    short: "CodeBuddy",
    binaryName: "codebuddy",
    altBinaries: [],
    envVar: "CODEBUDDY_BIN",
    acpArgs: ["--acp"],
    loginArgs: ["login"],
    npmPackage: "@tencent-ai/codebuddy-code",
    manualHint: "请执行 npm install -g @tencent-ai/codebuddy-code",
    authDomains: ["codebuddy.cn", "tencent.com"],
  }),
  Object.freeze({
    id: "iflow",
    label: "iFlow CLI",
    short: "iFlow",
    binaryName: "iflow",
    altBinaries: [],
    envVar: "IFLOW_BIN",
    acpArgs: ["--experimental-acp"],
    loginArgs: [],
    npmPackage: "@iflow-ai/iflow-cli",
    manualHint: "请执行 npm install -g @iflow-ai/iflow-cli",
    authDomains: ["iflow.cn"],
  }),
  Object.freeze({
    id: "deepseek",
    label: "DeepSeek Harness",
    short: "DeepSeek",
    binaryName: "dsh",
    altBinaries: [],
    envVar: "DSH_BIN",
    acpArgs: ["--profile", "acp"],
    loginArgs: [],
    npmPackage: "",
    manualHint: "请先安装并登录 DeepSeek Harness 桌面端",
    authDomains: ["deepseek.com"],
    env: { NO_BROWSER: "1" },
    defaultModel: DEEPSEEK_FALLBACK_MODELS[0].id,
    models: DEEPSEEK_FALLBACK_MODELS,
  }),
  Object.freeze({
    id: "vibe",
    label: "Mistral Vibe",
    short: "Vibe",
    binaryName: "vibe-acp",
    altBinaries: [],
    envVar: "VIBE_BIN",
    acpArgs: [],
    loginArgs: [],
    npmPackage: "",
    manualHint: "请参考 Mistral Vibe 官方文档安装 vibe-acp",
    authDomains: ["mistral.ai"],
  }),
]);

export const BUILTIN_ACP_PROVIDER_IDS = Object.freeze(
  BUILTIN_ACP_CLI_CATALOG.map((item) => item.id),
);

export const BUILTIN_ACP_PROVIDER_LABELS = Object.freeze(
  Object.fromEntries(BUILTIN_ACP_CLI_CATALOG.map((item) => [item.id, item.label])),
);

/**
 * Compute standard cross-platform candidate paths for a generic ACP CLI binary.
 */
export function resolveAcpCliCandidatePaths(binaryName, {
  env = process.env,
  homeDir = "",
  platform = process.platform,
} = {}) {
  const cleanBin = String(binaryName || "").trim();
  if (!cleanBin) return [];
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = String(homeDir || "").trim() || resolveUserHome(env, norm, os.homedir());

  if (norm === "win32") {
    const appData = String(env?.APPDATA || "").trim() || p.join(home, "AppData", "Roaming");
    const localAppData = String(env?.LOCALAPPDATA || "").trim() || p.join(home, "AppData", "Local");
    const programFiles = String(env?.ProgramFiles || "").trim() || "C:\\Program Files";
    const base = cleanBin.replace(/\.(?:exe|cmd|bat|com)$/i, "");
    const extra = base.toLowerCase() === "dsh"
      ? [
          p.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
          p.join(programFiles, "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
        ]
      : [];
    return [
      ...extra,
      p.join(appData, "npm", `${base}.cmd`),
      p.join(home, ".local", "bin", `${base}.exe`),
      p.join(home, ".local", "bin", `${base}.cmd`),
      p.join(home, ".bun", "bin", `${base}.exe`),
      p.join(home, ".cargo", "bin", `${base}.exe`),
      p.join(localAppData, "Microsoft", "WinGet", "Links", `${base}.exe`),
      p.join(home, "scoop", "shims", `${base}.exe`),
      p.join(home, "scoop", "shims", `${base}.cmd`),
    ];
  }

  if (norm === "darwin") {
    return [
      "/opt/homebrew/bin/" + cleanBin,
      "/usr/local/bin/" + cleanBin,
      p.join(home, ".local", "bin", cleanBin),
      p.join(home, ".npm-global", "bin", cleanBin),
      p.join(home, ".bun", "bin", cleanBin),
      p.join(home, ".volta", "bin", cleanBin),
      p.join(home, ".cargo", "bin", cleanBin),
    ];
  }

  return [
    p.join(home, ".local", "bin", cleanBin),
    p.join(home, ".npm-global", "bin", cleanBin),
    p.join(home, ".bun", "bin", cleanBin),
    p.join(home, ".volta", "bin", cleanBin),
    p.join(home, ".cargo", "bin", cleanBin),
    `/usr/local/bin/${cleanBin}`,
    `/usr/bin/${cleanBin}`,
    `/snap/bin/${cleanBin}`,
  ];
}

/**
 * Resolve an installed executable path for an ACP CLI spec across explicit env var, candidate dirs, and PATH.
 */
export function resolveAcpCliExecutable(spec, {
  env = process.env,
  platform = process.platform,
  resolveImpl = resolveExecutableCrossPlatform,
} = {}) {
  if (!spec || typeof spec !== "object") return null;
  const norm = normalizePlatform(platform);
  const homeDir = resolveUserHome(env, norm, os.homedir());
  const binaryName = String(spec.binaryName || spec.binary || spec.command || "").trim();
  const envVar = String(spec.envVar || "").trim();
  const explicit = envVar ? String(env?.[envVar] || "").trim() : "";

  if (binaryName || explicit) {
    const primary = resolveImpl({
      ...(envVar ? { envVar } : {}),
      binaryName,
      candidates: binaryName ? resolveAcpCliCandidatePaths(binaryName, { env, homeDir, platform: norm }) : [],
      env,
      platform: norm,
      strictExplicit: Boolean(explicit),
    });
    if (primary) return primary;
    if (explicit) return null;
  }

  const altList = Array.isArray(spec.altBinaries) ? spec.altBinaries : [];
  for (const alt of altList) {
    const cleanAlt = String(alt || "").trim();
    if (!cleanAlt) continue;
    const hit = resolveImpl({
      binaryName: cleanAlt,
      candidates: resolveAcpCliCandidatePaths(cleanAlt, { env, homeDir, platform: norm }),
      env,
      platform: norm,
      strictExplicit: false,
    });
    if (hit) return hit;
  }
  return null;
}

function normalizeModelEntries(rawModels, providerId) {
  if (!Array.isArray(rawModels) || !rawModels.length) return [];
  const out = [];
  for (let i = 0; i < rawModels.length; i += 1) {
    const item = rawModels[i];
    if (typeof item === "string") {
      const id = item.trim();
      if (!id) continue;
      out.push({
        id,
        model: id,
        displayName: id,
        provider: providerId,
        isDefault: i === 0,
        defaultReasoningEffort: "",
        supportedReasoningEfforts: [],
      });
    } else if (item && typeof item === "object") {
      const id = String(item.id || item.model || "").trim();
      if (!id) continue;
      out.push({
        id,
        model: String(item.model || id),
        displayName: String(item.displayName || item.name || id),
        provider: providerId,
        isDefault: Boolean(item.isDefault ?? i === 0),
        defaultReasoningEffort: String(item.defaultReasoningEffort || ""),
        supportedReasoningEfforts: Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [],
      });
    }
  }
  return out;
}

function normalizeCustomCliSpec(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim().toLowerCase();
  if (!id || !VALID_PROVIDER_ID_RE.test(id) || RESERVED_CORE_PROVIDER_IDS.has(id)) {
    return null;
  }
  const binaryName = String(raw.binaryName ?? raw.binary ?? raw.command ?? "").trim();
  const baseCatalog = BUILTIN_ACP_CLI_CATALOG.find((item) => item.id === id) || null;
  if (!baseCatalog && !binaryName && !raw.envVar && raw.enabled !== false) {
    return null;
  }
  const normalized = { id };
  if (raw.enabled !== undefined) normalized.enabled = raw.enabled !== false;
  if (raw.label) normalized.label = String(raw.label).trim();
  if (raw.short) normalized.short = String(raw.short).trim();
  if (binaryName) normalized.binaryName = binaryName;
  if (Array.isArray(raw.altBinaries)) {
    normalized.altBinaries = raw.altBinaries.map((x) => String(x || "").trim()).filter(Boolean);
  }
  if (raw.envVar) normalized.envVar = String(raw.envVar).trim();
  if (Array.isArray(raw.acpArgs)) {
    normalized.acpArgs = raw.acpArgs.map((x) => String(x));
  }
  if (Array.isArray(raw.loginArgs)) {
    normalized.loginArgs = raw.loginArgs.map((x) => String(x));
  }
  if (raw.npmPackage !== undefined) normalized.npmPackage = String(raw.npmPackage || "").trim();
  if (raw.selfUpdate && typeof raw.selfUpdate === "object") {
    normalized.selfUpdate = { ...raw.selfUpdate };
  }
  if (raw.manualHint !== undefined) normalized.manualHint = String(raw.manualHint || "").trim();
  if (Array.isArray(raw.models)) {
    normalized.models = normalizeModelEntries(raw.models, id);
  }
  if (raw.defaultModel) normalized.defaultModel = String(raw.defaultModel).trim();
  if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    normalized.env = Object.fromEntries(
      Object.entries(raw.env).map(([k, v]) => [String(k), String(v ?? "")]),
    );
  }
  if (raw.capabilities && typeof raw.capabilities === "object") {
    normalized.capabilities = { ...raw.capabilities };
  }
  if (Array.isArray(raw.authDomains)) {
    normalized.authDomains = raw.authDomains.map((d) => String(d || "").trim()).filter(Boolean);
  }
  return normalized;
}

/**
 * Load user-defined ACP CLI specs from `<dataDir>/custom-clis.json`.
 */
export function loadCustomCliSpecs(dataDir = "", {
  existsSyncImpl = existsSync,
  readFileSyncImpl = readFileSync,
} = {}) {
  const cleanDir = String(dataDir || "").trim();
  if (!cleanDir) return [];
  const filePath = resolve(cleanDir, "custom-clis.json");
  try {
    if (!existsSyncImpl(filePath)) return [];
    const parsed = JSON.parse(readFileSyncImpl(filePath, "utf8"));
    const list = Array.isArray(parsed?.providers) ? parsed.providers : (Array.isArray(parsed) ? parsed : []);
    const out = [];
    const seen = new Set();
    for (const entry of list) {
      const normalized = normalizeCustomCliSpec(entry);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Merge a built-in catalog item with optional custom-clis.json overrides without losing defaults.
 */
function mergeCatalogSpec(base, override) {
  if (!override) {
    return {
      ...base,
      altBinaries: [...(base.altBinaries || [])],
      acpArgs: [...(base.acpArgs || [])],
      loginArgs: [...(base.loginArgs || [])],
    };
  }
  return {
    ...base,
    ...override,
    id: base.id,
    label: override.label || base.label,
    short: override.short || override.label || base.short,
    binaryName: override.binaryName || base.binaryName,
    altBinaries: override.altBinaries ?? [...(base.altBinaries || [])],
    envVar: override.envVar || base.envVar,
    acpArgs: override.acpArgs ?? [...(base.acpArgs || [])],
    loginArgs: override.loginArgs ?? [...(base.loginArgs || [])],
    npmPackage: override.npmPackage ?? base.npmPackage,
    manualHint: override.manualHint || base.manualHint,
  };
}

/**
 * Discover installed built-in ACP CLIs and custom ACP providers ready to register at startup or rescan.
 */
export function discoverAutoAcpSpecs({
  env = process.env,
  dataDir = "",
  platform = process.platform,
  existingProviderIds = new Set(),
  resolveImpl = resolveExecutableCrossPlatform,
  existsSyncImpl = existsSync,
  readFileSyncImpl = readFileSync,
} = {}) {
  const customList = loadCustomCliSpecs(dataDir, { existsSyncImpl, readFileSyncImpl });
  const customById = new Map(customList.map((item) => [item.id, item]));
  const autoDiscoverEnabled = env?.AGENT_CONTROL_AUTO_DISCOVER_CLIS !== "0";
  const discovered = [];
  const seen = new Set();

  if (autoDiscoverEnabled) {
    for (const base of BUILTIN_ACP_CLI_CATALOG) {
      if (existingProviderIds?.has?.(base.id)) continue;
      const override = customById.get(base.id) || null;
      const merged = mergeCatalogSpec(base, override);
      if (merged.enabled === false) continue;

      const executable = resolveAcpCliExecutable(merged, { env, platform, resolveImpl }) || "";
      const historyPath = dataDir ? resolve(dataDir, `acp-threads-${merged.id}.json`) : "";
      const hasMirroredHistory = Boolean(historyPath && existsSyncImpl(historyPath));
      if (!executable && !hasMirroredHistory) continue;

      seen.add(merged.id);
      discovered.push({
        ...merged,
        autoDiscovered: true,
        customConfigured: Boolean(override),
        detectedExecutable: executable,
      });
    }
  }

  for (const custom of customList) {
    if (seen.has(custom.id) || existingProviderIds?.has?.(custom.id)) continue;
    if (custom.enabled === false) continue;
    if (BUILTIN_ACP_CLI_CATALOG.some((b) => b.id === custom.id)) continue;

    const executable = resolveAcpCliExecutable(custom, { env, platform, resolveImpl }) || "";
    discovered.push({
      ...custom,
      label: custom.label || custom.id,
      short: custom.short || custom.label || custom.id,
      acpArgs: Array.isArray(custom.acpArgs) ? custom.acpArgs : ["--acp"],
      loginArgs: Array.isArray(custom.loginArgs) ? custom.loginArgs : [],
      autoDiscovered: false,
      customConfigured: true,
      detectedExecutable: executable,
    });
  }

  return discovered;
}
