import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  execFileCrossPlatform,
  normalizePlatform,
  providerCandidatePaths,
  resolveExecutableCrossPlatform,
} from "../platform.mjs";
import { resolveAcpCliCandidatePaths } from "./generic-acp-catalog.mjs";
import { buildZCodeEnv, resolveZCodeLaunchSpec } from "./zcode-app-server-client.mjs";

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function extractSemver(text) {
  const m = String(text || "").match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return m ? m[1] : "";
}

export function compareSemver(a, b) {
  const parse = (v) => String(v || "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export const CLI_SPECS = Object.freeze({
  codex: {
    provider: "codex",
    label: "Codex CLI",
    binaryName: "codex",
    envVar: "CODEX_BIN",
    npmPackage: "@openai/codex",
    autoInstallable: true,
    manualHint: "请执行 npm install -g @openai/codex",
  },
  claude: {
    provider: "claude",
    label: "Claude Code CLI",
    binaryName: "claude",
    envVar: "CLAUDE_BIN",
    npmPackage: "@anthropic-ai/claude-code",
    autoInstallable: true,
    manualHint: "请执行 npm install -g @anthropic-ai/claude-code",
  },
  antigravity: {
    provider: "antigravity",
    label: "Antigravity CLI (agy)",
    binaryName: "agy",
    envVar: "AGY_BIN",
    npmPackage: "",
    selfUpdate: {
      upgradeArgs: ["update"],
      selfUpdateOnly: true,
    },
    scriptInstaller: {
      win32: {
        cmd: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
      },
      unix: {
        cmd: "bash",
        args: ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"],
      },
    },
    autoInstallable: true,
    manualHint: "请运行 agy update 或官方脚本安装 agy CLI（https://antigravity.google/cli/install.ps1 或 install.sh）",
  },
  grok: {
    provider: "grok",
    label: "Grok CLI",
    binaryName: "grok",
    envVar: "GROK_BIN",
    npmPackage: "",
    selfUpdate: {
      checkArgs: ["update", "--check", "--json"],
      checkFormat: "json",
      upgradeArgs: ["update"],
    },
    autoInstallable: false,
    manualHint: "请执行 grok update 或按官方文档安装 grok CLI",
  },
  qoder: {
    provider: "qoder",
    label: "Qoder CLI",
    binaryName: "qoder",
    altBinaries: ["qodercli"],
    envVar: "QODER_BIN",
    npmPackage: "@qoder-ai/qodercli",
    selfUpdate: {
      checkArgs: ["update", "--check"],
      checkFormat: "arrow",
      upgradeArgs: ["update"],
    },
    autoInstallable: true,
    manualHint: "请执行 qoder update 或 npm install -g @qoder-ai/qodercli",
  },
  zcode: {
    provider: "zcode",
    label: "ZCode CLI",
    binaryName: "zcode",
    envVar: "ZCODE_BIN",
    npmPackage: "",
    useZCodeLaunchResolver: true,
    autoInstallable: false,
    manualHint: "请通过 ZCode 桌面端更新，或安装独立 zcode CLI 后更新",
  },
});

export function resolveRealCliExecutable(provider, {
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  resolveImpl = resolveExecutableCrossPlatform,
  specOverride = null,
} = {}) {
  const spec = specOverride || CLI_SPECS[provider];
  if (!spec) return null;

  let candidates = providerCandidatePaths(provider, { env, homeDir: home, platform });
  if (!candidates.length && spec.binaryName) {
    candidates = resolveAcpCliCandidatePaths(spec.binaryName, { env, homeDir: home, platform });
  }
  if (provider === "codex" && normalizePlatform(platform) !== "win32") {
    candidates.push("/usr/local/bin/codex");
  }

  const primary = resolveImpl({
    envVar: spec.envVar,
    candidates,
    binaryName: spec.binaryName,
    env,
    platform,
    strictExplicit: false,
  }) || null;
  if (primary) return primary;

  if (Array.isArray(spec.altBinaries)) {
    for (const alt of spec.altBinaries) {
      const cleanAlt = String(alt || "").trim();
      if (!cleanAlt) continue;
      const altCandidates = resolveAcpCliCandidatePaths(cleanAlt, { env, homeDir: home, platform });
      const hit = resolveImpl({
        candidates: altCandidates,
        binaryName: cleanAlt,
        env,
        platform,
        strictExplicit: false,
      }) || null;
      if (hit) return hit;
    }
  }
  return null;
}

export function hasSignedInProfile(profiles = [], provider) {
  return Array.isArray(profiles) && profiles.some(
    (profile) => profile?.provider === provider && Boolean(profile?.account?.signedIn || profile?.authenticated),
  );
}

export function resolveHomebrewCask(executablePath, { realpathImpl = fs.realpathSync } = {}) {
  if (!executablePath) return "";
  let target = String(executablePath);
  try {
    target = realpathImpl(executablePath) || target;
  } catch {
    // Fall back to executablePath as-is when symlink cannot be resolved on disk.
  }
  const match = target.match(/\/Caskroom\/([^/]+)\//);
  return match ? match[1] : "";
}

/**
 * Extract the npm package name (scoped or unscoped) from a resolved node_modules executable path.
 */
export function extractNpmPackageFromPath(realPath = "") {
  const clean = String(realPath || "").trim();
  if (!clean) return "";
  const match = clean.match(/[\\/]node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^@\\/][^\\/]*)[\\/]/i);
  return match ? match[1].replace(/\\/g, "/") : "";
}

export function detectCliInstallSource(executablePath, {
  realpathImpl = fs.realpathSync,
  launchKind = "",
} = {}) {
  if (!executablePath) {
    return { source: "", caskName: "", formulaName: "", realPath: "" };
  }
  let realPath = String(executablePath);
  try {
    realPath = realpathImpl(executablePath) || realPath;
  } catch {
    // Fall back to raw executablePath when realpath fails.
  }

  if (
    launchKind === "bundled-script"
    || /\.app[\\/]Contents[\\/]Resources[\\/]/i.test(realPath)
    || /[\\/]resources[\\/](?:app|glm)[\\/]/i.test(realPath)
  ) {
    return {
      source: "desktop-bundle",
      caskName: "",
      formulaName: "",
      realPath,
    };
  }

  const caskMatch = realPath.match(/\/Caskroom\/([^/]+)\//);
  if (caskMatch) {
    return {
      source: "homebrew-cask",
      caskName: caskMatch[1],
      formulaName: "",
      realPath,
    };
  }

  const cellarMatch = realPath.match(/\/Cellar\/([^/]+)\//);
  if (cellarMatch && !/[\\/]node_modules[\\/]/i.test(realPath)) {
    return {
      source: "homebrew-formula",
      caskName: "",
      formulaName: cellarMatch[1],
      realPath,
    };
  }

  if (/[\\/]node_modules[\\/]/i.test(realPath)) {
    return {
      source: "npm",
      caskName: "",
      formulaName: "",
      realPath,
    };
  }

  return {
    source: "standalone",
    caskName: "",
    formulaName: "",
    realPath,
  };
}

export function resolveSiblingTool(executablePath, toolName, { existsSyncImpl = fs.existsSync } = {}) {
  if (!executablePath || !toolName) return "";
  try {
    const dir = path.dirname(String(executablePath));
    if (!dir || dir === ".") return "";
    const candidate = path.join(dir, toolName);
    if (existsSyncImpl(candidate)) {
      return candidate;
    }
  } catch {
    // Ignore invalid paths.
  }
  return "";
}

export class CliMaintenanceManager {
  #env;
  #home;
  #platform;
  #resolveExecutable;
  #realpathImpl;
  #existsSyncImpl;
  #execImpl;
  #cooldownMs;
  #state = new Map();
  #inFlight = new Map();
  #dynamicSpecs = new Map();
  #onUpdated;

  constructor({
    env = process.env,
    home = os.homedir(),
    platform = process.platform,
    resolveExecutableImpl = resolveExecutableCrossPlatform,
    realpathImpl = fs.realpathSync,
    existsSyncImpl = fs.existsSync,
    execImpl = null,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    onUpdated = null,
    dynamicSpecs = null,
  } = {}) {
    this.#env = env;
    this.#home = home;
    this.#platform = platform;
    this.#resolveExecutable = resolveExecutableImpl;
    this.#realpathImpl = typeof realpathImpl === "function" ? realpathImpl : fs.realpathSync;
    this.#existsSyncImpl = typeof existsSyncImpl === "function" ? existsSyncImpl : fs.existsSync;
    this.#execImpl = typeof execImpl === "function"
      ? execImpl
      : (cmd, args, opts) => execFileCrossPlatform(cmd, args, opts, { platform: this.#platform });
    this.#cooldownMs = cooldownMs;
    this.#onUpdated = typeof onUpdated === "function" ? onUpdated : null;
    if (Array.isArray(dynamicSpecs)) {
      this.registerSpecs(dynamicSpecs);
    }
  }

  registerSpec(spec) {
    if (!spec || typeof spec !== "object") return;
    const provider = String(spec.provider || spec.id || "").trim();
    if (!provider || CLI_SPECS[provider]) return;
    this.#dynamicSpecs.set(provider, {
      provider,
      label: spec.label || provider,
      binaryName: spec.binaryName || spec.binary || provider,
      altBinaries: Array.isArray(spec.altBinaries) ? [...spec.altBinaries] : [],
      envVar: spec.envVar || "",
      npmPackage: spec.npmPackage || "",
      selfUpdate: spec.selfUpdate && typeof spec.selfUpdate === "object" ? { ...spec.selfUpdate } : null,
      autoInstallable: Boolean(spec.autoInstallable ?? spec.npmPackage),
      autoDiscovered: Boolean(spec.autoDiscovered),
      manualHint: spec.manualHint || `请参考 ${spec.label || provider} 官方文档安装并更新`,
    });
  }

  registerSpecs(specs = []) {
    if (!Array.isArray(specs)) return;
    for (const spec of specs) {
      this.registerSpec(spec);
    }
  }

  unregisterSpec(provider) {
    this.#dynamicSpecs.delete(String(provider || "").trim());
  }

  #allSpecs() {
    const out = { ...CLI_SPECS };
    for (const [provider, spec] of this.#dynamicSpecs.entries()) {
      if (!out[provider]) out[provider] = spec;
    }
    return out;
  }

  #getSpec(provider) {
    return CLI_SPECS[provider] || this.#dynamicSpecs.get(provider) || null;
  }

  #resolveCliLaunch(provider, spec) {
    const executable = resolveRealCliExecutable(provider, {
      env: this.#env,
      home: this.#home,
      platform: this.#platform,
      resolveImpl: this.#resolveExecutable,
      specOverride: spec,
    });
    if (executable) {
      return {
        executable,
        versionCmd: executable,
        versionArgs: ["--version"],
        launchKind: "cli",
        buildEnv: (baseEnv) => baseEnv,
      };
    }

    if (spec?.useZCodeLaunchResolver && this.#resolveExecutable === resolveExecutableCrossPlatform) {
      const zcodeSpec = resolveZCodeLaunchSpec({
        env: this.#env,
        platform: this.#platform,
        existsSyncImpl: this.#existsSyncImpl,
      });
      if (zcodeSpec?.entrypoint) {
        return {
          executable: zcodeSpec.entrypoint,
          versionCmd: zcodeSpec.command,
          versionArgs: [...zcodeSpec.args, "--version"],
          launchKind: zcodeSpec.kind || "bundled-script",
          buildEnv: (baseEnv) => (zcodeSpec.builtinConfigPath
            ? buildZCodeEnv(baseEnv, { builtinConfigPath: zcodeSpec.builtinConfigPath })
            : baseEnv),
        };
      }
    }

    return {
      executable: null,
      versionCmd: "",
      versionArgs: [],
      launchKind: "",
      buildEnv: (baseEnv) => baseEnv,
    };
  }

  #resolveUpdateStrategy(spec, installInfo, executablePath) {
    if (!executablePath) {
      return {
        updatable: false,
        canCheckRemote: false,
        selfUpdateOnly: false,
        channel: "",
        npmPackage: "",
      };
    }
    if (installInfo?.source === "desktop-bundle") {
      return {
        updatable: false,
        canCheckRemote: false,
        selfUpdateOnly: false,
        channel: "desktop-bundle",
        npmPackage: "",
      };
    }
    if (installInfo?.source === "homebrew-cask" && installInfo.caskName) {
      return {
        updatable: true,
        canCheckRemote: true,
        selfUpdateOnly: false,
        channel: "homebrew-cask",
        npmPackage: "",
      };
    }
    if (installInfo?.source === "homebrew-formula" && installInfo.formulaName) {
      return {
        updatable: true,
        canCheckRemote: true,
        selfUpdateOnly: false,
        channel: "homebrew-formula",
        npmPackage: "",
      };
    }
    if (installInfo?.source === "npm") {
      const npmPackage = extractNpmPackageFromPath(installInfo.realPath) || spec.npmPackage || "";
      if (npmPackage) {
        return {
          updatable: true,
          canCheckRemote: true,
          selfUpdateOnly: false,
          channel: "npm",
          npmPackage,
        };
      }
      if (spec.selfUpdate?.upgradeArgs?.length) {
        return {
          updatable: true,
          canCheckRemote: Boolean(spec.selfUpdate.checkArgs?.length),
          selfUpdateOnly: Boolean(spec.selfUpdate.selfUpdateOnly || !spec.selfUpdate.checkArgs?.length),
          channel: "self-update",
          npmPackage: "",
        };
      }
      return {
        updatable: false,
        canCheckRemote: false,
        selfUpdateOnly: false,
        channel: "npm",
        npmPackage: "",
      };
    }

    if (spec.selfUpdate?.upgradeArgs?.length) {
      const hasCheck = Boolean(spec.selfUpdate.checkArgs?.length);
      return {
        updatable: true,
        canCheckRemote: hasCheck,
        selfUpdateOnly: Boolean(spec.selfUpdate.selfUpdateOnly || !hasCheck),
        channel: "self-update",
        npmPackage: "",
      };
    }

    if (spec.npmPackage) {
      return {
        updatable: true,
        canCheckRemote: true,
        selfUpdateOnly: false,
        channel: "npm",
        npmPackage: spec.npmPackage,
      };
    }

    return {
      updatable: false,
      canCheckRemote: false,
      selfUpdateOnly: false,
      channel: "manual",
      npmPackage: "",
    };
  }

  inspect(profiles = []) {
    const out = {};
    for (const [provider, spec] of Object.entries(this.#allSpecs())) {
      const hasAuth = hasSignedInProfile(profiles, provider);
      const launch = this.#resolveCliLaunch(provider, spec);
      const executable = launch.executable;
      const prev = this.#state.get(provider) || {};
      const cliInstalled = Boolean(executable);
      const installInfo = cliInstalled
        ? detectCliInstallSource(executable, {
            realpathImpl: this.#realpathImpl,
            launchKind: launch.launchKind,
          })
        : { source: "", caskName: "", formulaName: "", realPath: "" };
      const strategy = this.#resolveUpdateStrategy(spec, installInfo, executable);

      let manualHint = spec.manualHint;
      if (installInfo.source === "desktop-bundle") {
        manualHint = `请通过 ${spec.label.replace(/\s*CLI$/i, "")} 桌面客户端自动更新`;
      } else if (installInfo.source === "homebrew-cask" && installInfo.caskName) {
        manualHint = `请执行 brew upgrade --cask ${installInfo.caskName}`;
      } else if (installInfo.source === "homebrew-formula" && installInfo.formulaName) {
        manualHint = `请执行 brew upgrade ${installInfo.formulaName}`;
      } else if (strategy.channel === "npm" && strategy.npmPackage && installInfo.source === "npm" && !spec.npmPackage) {
        manualHint = `请执行 npm install -g ${strategy.npmPackage}@latest`;
      }

      let status = "idle";
      if (this.#inFlight.has(provider)) {
        status = "installing";
      } else if (cliInstalled) {
        status = "ready";
      } else if (hasAuth && spec.autoInstallable) {
        status = prev.lastError ? "error" : "missing_auto";
      } else if (hasAuth) {
        status = "missing_manual";
      }
      const installedVersion = cliInstalled ? (prev.installedVersion || "") : "";
      const latestVersion = cliInstalled ? (prev.latestVersion || "") : "";
      const updateAvailable = Boolean(
        cliInstalled
        && installedVersion
        && latestVersion
        && compareSemver(latestVersion, installedVersion) > 0,
      );
      out[provider] = {
        provider,
        label: spec.label,
        hasAuth,
        cliInstalled,
        executable,
        installSource: cliInstalled ? installInfo.source : "",
        installedVersion,
        latestVersion,
        updateAvailable,
        updatable: cliInstalled ? strategy.updatable : Boolean(spec.npmPackage || spec.selfUpdate),
        canCheckRemote: cliInstalled ? strategy.canCheckRemote : false,
        selfUpdateOnly: cliInstalled ? strategy.selfUpdateOnly : false,
        autoInstallable: Boolean(spec.autoInstallable),
        autoDiscovered: Boolean(spec.autoDiscovered),
        status,
        installing: this.#inFlight.has(provider),
        lastError: cliInstalled ? (prev.lastUpgradeError || "") : (prev.lastError || ""),
        lastCheckedAt: prev.lastCheckedAt || 0,
        lastUpdateCheckAt: prev.lastUpdateCheckAt || 0,
        lastAttemptAt: prev.lastAttemptAt || 0,
        manualHint,
      };
    }
    return out;
  }

  async installCli(provider, { force = false } = {}) {
    const spec = this.#getSpec(provider);
    if (!spec) throw new Error(`Unsupported CLI provider: ${provider}`);
    const existingLaunch = this.#resolveCliLaunch(provider, spec);
    if (existingLaunch.executable) {
      this.#state.set(provider, {
        ...(this.#state.get(provider) || {}),
        lastCheckedAt: Date.now(),
        lastAttemptAt: Date.now(),
        lastError: "",
      });
      return { provider, ok: true, alreadyInstalled: true, executable: existingLaunch.executable };
    }
    if (!spec.autoInstallable || (!spec.npmPackage && !spec.scriptInstaller)) {
      this.#state.set(provider, {
        ...(this.#state.get(provider) || {}),
        lastCheckedAt: Date.now(),
        lastAttemptAt: Date.now(),
        lastError: spec.manualHint,
      });
      return { provider, ok: false, manualRequired: true, message: spec.manualHint };
    }
    if (this.#inFlight.has(provider)) return this.#inFlight.get(provider);

    const prev = this.#state.get(provider);
    if (!force && prev?.lastAttemptAt && (Date.now() - prev.lastAttemptAt) < this.#cooldownMs) {
      return { provider, ok: false, skippedCooldown: true, message: prev.lastError || "冷却中" };
    }

    const run = (async () => {
      const isWin = normalizePlatform(this.#platform) === "win32";
      let installCmd = "";
      let installArgs = [];
      if (spec.npmPackage) {
        installCmd = this.#resolveNpmBin();
        installArgs = ["install", "-g", spec.npmPackage, "--no-audit", "--no-fund"];
      } else if (spec.scriptInstaller) {
        const entry = isWin ? spec.scriptInstaller.win32 : spec.scriptInstaller.unix;
        installCmd = entry.cmd;
        installArgs = entry.args;
      }
      try {
        await this.#execImpl(
          installCmd,
          installArgs,
          {
            env: this.#env,
            timeout: 180_000,
            windowsHide: true,
            shell: false,
          },
        );
        const resolvedAfter = resolveRealCliExecutable(provider, {
          env: this.#env,
          home: this.#home,
          platform: this.#platform,
          resolveImpl: this.#resolveExecutable,
          specOverride: spec,
        });
        this.#state.set(provider, {
          ...(this.#state.get(provider) || {}),
          lastCheckedAt: Date.now(),
          lastAttemptAt: Date.now(),
          lastError: resolvedAfter ? "" : `已执行安装，但未检测到 ${spec.binaryName}，${spec.manualHint}`,
        });
        if (resolvedAfter && this.#onUpdated) {
          try { await this.#onUpdated(provider, resolvedAfter); } catch {}
        }
        return {
          provider,
          ok: Boolean(resolvedAfter),
          executable: resolvedAfter,
          message: resolvedAfter ? `${spec.label} 安装成功` : spec.manualHint,
        };
      } catch (err) {
        const message = String(err?.stderr || err?.message || err || "安装失败").trim().slice(0, 400);
        this.#state.set(provider, {
          ...(this.#state.get(provider) || {}),
          lastCheckedAt: Date.now(),
          lastAttemptAt: Date.now(),
          lastError: message,
        });
        return { provider, ok: false, message };
      } finally {
        this.#inFlight.delete(provider);
      }
    })();

    this.#inFlight.set(provider, run);
    return run;
  }

  ensureMissingClis(profiles = []) {
    const snapshot = this.inspect(profiles);
    const triggered = [];
    for (const item of Object.values(snapshot)) {
      if (!item.hasAuth || item.cliInstalled || !item.autoInstallable || item.installing) continue;
      if (item.lastAttemptAt && (Date.now() - item.lastAttemptAt) < this.#cooldownMs) continue;
      triggered.push(item.provider);
      void this.installCli(item.provider);
    }
    return triggered;
  }

  #resolveNpmBin() {
    const isWin = normalizePlatform(this.#platform) === "win32";
    return this.#resolveExecutable({
      binaryName: "npm",
      env: this.#env,
      platform: this.#platform,
    }) || (isWin ? "npm.cmd" : "npm");
  }

  #resolveBrewBin(executablePath = "") {
    const sibling = resolveSiblingTool(executablePath, "brew", { existsSyncImpl: this.#existsSyncImpl });
    if (sibling) return sibling;
    return this.#resolveExecutable({
      binaryName: "brew",
      env: this.#env,
      platform: this.#platform,
    }) || "brew";
  }

  #resolveMatchingNpmBin(executablePath = "") {
    const isWin = normalizePlatform(this.#platform) === "win32";
    const toolName = isWin ? "npm.cmd" : "npm";
    const sibling = resolveSiblingTool(executablePath, toolName, { existsSyncImpl: this.#existsSyncImpl });
    if (sibling) return sibling;
    return this.#resolveNpmBin();
  }

  async #fetchLatestVersionForSource(spec, installInfo, executablePath, strategy, {
    env = this.#env,
    installedVersion = "",
  } = {}) {
    if (strategy?.channel === "homebrew-cask" && installInfo?.caskName) {
      const brewBin = this.#resolveBrewBin(executablePath);
      const res = await this.#execImpl(
        brewBin,
        ["info", "--cask", "--json=v2", installInfo.caskName],
        {
          env,
          timeout: 20_000,
          windowsHide: true,
          shell: false,
        },
      ).catch(() => null);
      if (!res?.stdout) return "";
      try {
        const parsed = JSON.parse(res.stdout);
        return extractSemver(parsed?.casks?.[0]?.version || "");
      } catch {
        return "";
      }
    }

    if (strategy?.channel === "homebrew-formula" && installInfo?.formulaName) {
      const brewBin = this.#resolveBrewBin(executablePath);
      const res = await this.#execImpl(
        brewBin,
        ["info", "--json=v2", installInfo.formulaName],
        {
          env,
          timeout: 20_000,
          windowsHide: true,
          shell: false,
        },
      ).catch(() => null);
      if (!res?.stdout) return "";
      try {
        const parsed = JSON.parse(res.stdout);
        return extractSemver(parsed?.formulae?.[0]?.versions?.stable || "");
      } catch {
        return "";
      }
    }

    if (strategy?.channel === "self-update" && spec.selfUpdate?.checkArgs?.length) {
      let res = null;
      try {
        res = await this.#execImpl(
          executablePath,
          spec.selfUpdate.checkArgs,
          {
            env,
            timeout: 20_000,
            windowsHide: true,
            shell: false,
          },
        );
      } catch (err) {
        if (err && (err.stdout || err.stderr)) {
          res = { stdout: err.stdout || "", stderr: err.stderr || "" };
        }
      }
      if (!res) return "";
      const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
      if (spec.selfUpdate.checkFormat === "json") {
        try {
          const parsed = JSON.parse(String(res.stdout || "").trim() || "{}");
          if (parsed?.currentVersion && !installedVersion) {
            const cur = extractSemver(parsed.currentVersion);
            if (cur) {
              const prev = this.#state.get(spec.provider) || {};
              this.#state.set(spec.provider, { ...prev, installedVersion: cur });
            }
          }
          return extractSemver(parsed?.latestVersion || parsed?.latest_version || parsed?.latest || "");
        } catch {
          return "";
        }
      }
      const arrowMatch = combined.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*(?:->|→)\s*(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
      if (arrowMatch?.[2]) {
        return extractSemver(arrowMatch[2]);
      }
      if (/up[- ]?to[- ]?date|已.?最新|no update/i.test(combined)) {
        return installedVersion || extractSemver(combined);
      }
      return extractSemver(combined);
    }

    const pkg = strategy?.npmPackage || spec.npmPackage;
    if (!pkg) return "";
    const npmBin = this.#resolveMatchingNpmBin(executablePath);
    const latestRes = await this.#execImpl(npmBin, ["view", pkg, "version"], {
      env,
      timeout: 15_000,
      windowsHide: true,
      shell: false,
    }).catch(() => null);
    return extractSemver(latestRes?.stdout || latestRes || "");
  }

  async readInstalledVersion(provider) {
    const spec = this.#getSpec(provider);
    if (!spec) return "";
    const launch = this.#resolveCliLaunch(provider, spec);
    if (!launch.executable) return "";
    try {
      const res = await this.#execImpl(launch.versionCmd, launch.versionArgs, {
        env: launch.buildEnv(this.#env),
        timeout: 5_000,
        windowsHide: true,
        shell: false,
      });
      const version = extractSemver(res?.stdout || res?.stderr || "");
      if (version) {
        const prev = this.#state.get(provider) || {};
        this.#state.set(provider, { ...prev, installedVersion: version });
      }
      return version;
    } catch {
      return "";
    }
  }

  async checkUpdates(profiles = [], { force = false, checkIntervalMs = DEFAULT_UPDATE_CHECK_INTERVAL_MS } = {}) {
    const snapshot = this.inspect(profiles);
    const now = Date.now();
    await Promise.all(Object.values(snapshot).map(async (item) => {
      const spec = this.#getSpec(item.provider);
      if (!item.cliInstalled || !spec) return;
      const prev = this.#state.get(item.provider) || {};
      if (!force && prev.lastUpdateCheckAt && (now - prev.lastUpdateCheckAt) < checkIntervalMs) {
        return;
      }
      const launch = this.#resolveCliLaunch(item.provider, spec);
      const installInfo = detectCliInstallSource(item.executable, {
        realpathImpl: this.#realpathImpl,
        launchKind: launch.launchKind,
      });
      const strategy = this.#resolveUpdateStrategy(spec, installInfo, item.executable);

      const installedVersion = await this.readInstalledVersion(item.provider);
      const fetchedLatest = strategy.canCheckRemote
        ? await this.#fetchLatestVersionForSource(spec, installInfo, item.executable, strategy, {
            installedVersion,
          })
        : "";
      const latestVersion = fetchedLatest || prev.latestVersion || "";
      const nextPrev = this.#state.get(item.provider) || {};
      this.#state.set(item.provider, {
        ...nextPrev,
        ...(installedVersion ? { installedVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        lastUpdateCheckAt: Date.now(),
      });
    }));
    return this.inspect(profiles);
  }

  async upgradeCli(provider, { force = false } = {}) {
    const spec = this.#getSpec(provider);
    if (!spec) throw new Error(`Unsupported CLI provider: ${provider}`);
    const launch = this.#resolveCliLaunch(provider, spec);
    const existing = launch.executable;
    if (!existing) {
      return this.installCli(provider, { force });
    }
    const installInfo = detectCliInstallSource(existing, {
      realpathImpl: this.#realpathImpl,
      launchKind: launch.launchKind,
    });
    const strategy = this.#resolveUpdateStrategy(spec, installInfo, existing);
    if (!strategy.updatable) {
      const hint = installInfo.source === "desktop-bundle"
        ? `请通过 ${spec.label.replace(/\s*CLI$/i, "")} 桌面客户端自动更新`
        : spec.manualHint;
      return { provider, ok: false, manualRequired: true, message: hint };
    }
    if (this.#inFlight.has(provider)) return this.#inFlight.get(provider);

    const prev = this.#state.get(provider) || {};
    if (!force && prev.lastAttemptAt && (Date.now() - prev.lastAttemptAt) < this.#cooldownMs) {
      return { provider, ok: false, skippedCooldown: true, message: prev.lastUpgradeError || "冷却中" };
    }

    const run = (async () => {
      const isHomebrew = strategy.channel === "homebrew-cask" || strategy.channel === "homebrew-formula";
      let upgradeCmd = "";
      let upgradeArgs = [];
      let upgradeEnv = this.#env;

      if (strategy.channel === "homebrew-cask" && installInfo.caskName) {
        upgradeCmd = this.#resolveBrewBin(existing);
        upgradeArgs = ["upgrade", "--cask", installInfo.caskName];
        upgradeEnv = { HOMEBREW_AUTO_UPDATE_SECS: "60", ...this.#env };
      } else if (strategy.channel === "homebrew-formula" && installInfo.formulaName) {
        upgradeCmd = this.#resolveBrewBin(existing);
        upgradeArgs = ["upgrade", installInfo.formulaName];
        upgradeEnv = { HOMEBREW_AUTO_UPDATE_SECS: "60", ...this.#env };
      } else if (strategy.channel === "self-update") {
        upgradeCmd = existing;
        upgradeArgs = [...(spec.selfUpdate?.upgradeArgs || ["update"])];
      } else {
        upgradeCmd = this.#resolveMatchingNpmBin(existing);
        upgradeArgs = ["install", "-g", `${strategy.npmPackage}@latest`, "--no-audit", "--no-fund"];
        // A sibling npm can still inherit another Node installation's global prefix.
        const prefix = normalizePlatform(this.#platform) !== "win32"
          ? installInfo.realPath.match(/^(.+)\/lib\/node_modules\//)?.[1]
          : "";
        if (prefix) upgradeArgs.push("--prefix", prefix);
      }

      const beforeVersion = await this.readInstalledVersion(provider);
      const expectedLatest = prev.latestVersion || "";
      try {
        await this.#execImpl(
          upgradeCmd,
          upgradeArgs,
          {
            env: upgradeEnv,
            timeout: 180_000,
            windowsHide: true,
            shell: false,
          },
        );
        const afterVersion = await this.readInstalledVersion(provider);
        const resolvedAfter = resolveRealCliExecutable(provider, {
          env: this.#env,
          home: this.#home,
          platform: this.#platform,
          resolveImpl: this.#resolveExecutable,
          specOverride: spec,
        });

        const expectedUpgrade = Boolean(beforeVersion && expectedLatest && compareSemver(expectedLatest, beforeVersion) > 0);
        const versionAdvanced = Boolean(afterVersion && (!beforeVersion || compareSemver(afterVersion, beforeVersion) > 0));

        if (expectedUpgrade && !versionAdvanced) {
          if (isHomebrew) {
            const sourceLatest = await this.#fetchLatestVersionForSource(spec, installInfo, resolvedAfter || existing, strategy, {
              env: upgradeEnv,
              installedVersion: afterVersion,
            });
            if (sourceLatest && afterVersion && compareSemver(sourceLatest, afterVersion) <= 0) {
              const sourceLabel = installInfo.source === "homebrew-cask" ? `Homebrew Cask (${installInfo.caskName})` : `Homebrew (${installInfo.formulaName})`;
              const message = `${sourceLabel} 当前最新即为 v${afterVersion}，尚未同步更高版本`;
              const prevState = this.#state.get(provider) || {};
              this.#state.set(provider, {
                ...prevState,
                installedVersion: afterVersion,
                latestVersion: sourceLatest,
                lastCheckedAt: Date.now(),
                lastAttemptAt: Date.now(),
                lastUpdateCheckAt: Date.now(),
                lastUpgradeError: message,
              });
              return {
                provider,
                ok: false,
                upgraded: false,
                beforeVersion,
                version: afterVersion,
                executable: resolvedAfter || existing,
                message,
              };
            }
          }

          const currentVerLabel = afterVersion ? `v${afterVersion}` : "旧版本";
          const message = isHomebrew
            ? `已执行 ${upgradeCmd}，但当前版本仍为 ${currentVerLabel}，请检查本机包管理器状态`
            : strategy.channel === "self-update"
              ? `已执行 ${upgradeCmd} ${upgradeArgs.join(" ")}，但当前版本仍为 ${currentVerLabel}`
              : `已执行更新命令，但当前生效路径（${resolvedAfter || existing}）仍为 ${currentVerLabel}，可能存在多份安装路径遮蔽（如 Homebrew 与 nvm 并存）`;
          const prevState = this.#state.get(provider) || {};
          this.#state.set(provider, {
            ...prevState,
            ...(afterVersion ? { installedVersion: afterVersion } : {}),
            lastCheckedAt: Date.now(),
            lastAttemptAt: Date.now(),
            lastUpdateCheckAt: Date.now(),
            lastUpgradeError: message,
          });
          return {
            provider,
            ok: false,
            upgraded: false,
            beforeVersion,
            version: afterVersion,
            executable: resolvedAfter || existing,
            message,
          };
        }

        const prevState = this.#state.get(provider) || {};
        const nextLatest = strategy.selfUpdateOnly
          ? ""
          : ((expectedLatest && afterVersion && compareSemver(afterVersion, expectedLatest) >= 0)
              ? afterVersion
              : (afterVersion || prevState.latestVersion || ""));
        this.#state.set(provider, {
          ...prevState,
          installedVersion: afterVersion || prevState.installedVersion || "",
          ...(nextLatest ? { latestVersion: nextLatest } : {}),
          lastCheckedAt: Date.now(),
          lastAttemptAt: Date.now(),
          lastUpdateCheckAt: Date.now(),
          lastUpgradeError: "",
        });
        if ((resolvedAfter || existing) && this.#onUpdated) {
          try {
            await this.#onUpdated(provider, resolvedAfter || existing, {
              upgraded: true,
              beforeVersion,
              version: afterVersion,
            });
          } catch {}
        }
        const message = strategy.selfUpdateOnly && !versionAdvanced && afterVersion
          ? `${spec.label} 已是最新版本 v${afterVersion}`
          : (afterVersion ? `${spec.label} 已更新到 v${afterVersion}` : `${spec.label} 更新完成`);
        return {
          provider,
          ok: true,
          upgraded: versionAdvanced,
          beforeVersion,
          version: afterVersion,
          executable: resolvedAfter || existing,
          message,
        };
      } catch (err) {
        const message = String(err?.stderr || err?.message || err || "升级失败").trim().slice(0, 400);
        const prevState = this.#state.get(provider) || {};
        this.#state.set(provider, {
          ...prevState,
          lastCheckedAt: Date.now(),
          lastAttemptAt: Date.now(),
          lastUpgradeError: message,
        });
        return { provider, ok: false, message };
      } finally {
        this.#inFlight.delete(provider);
      }
    })();

    this.#inFlight.set(provider, run);
    return run;
  }

  async ensureUpToDateClis(profiles = [], { isIdle = () => true, autoUpgrade = true, forceCheck = false } = {}) {
    const snapshot = await this.checkUpdates(profiles, { force: forceCheck });
    if (!autoUpgrade || !isIdle()) {
      return { checked: snapshot, upgraded: [] };
    }
    const upgraded = [];
    for (const item of Object.values(snapshot)) {
      if (!item.cliInstalled || !item.updatable || !item.updateAvailable || item.selfUpdateOnly || item.installing) continue;
      if (item.lastAttemptAt && (Date.now() - item.lastAttemptAt) < this.#cooldownMs) continue;
      if (!isIdle()) break;
      const res = await this.upgradeCli(item.provider);
      if (res?.ok) upgraded.push(item.provider);
    }
    return { checked: this.inspect(profiles), upgraded };
  }
}
