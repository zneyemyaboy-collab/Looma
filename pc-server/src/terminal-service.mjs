import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  killProcessTreeCrossPlatform,
  normalizePlatform,
  providerCandidatePaths,
  resolveExecutableCrossPlatform,
  resolveUserHome,
  spawnCrossPlatform,
} from "./platform.mjs";
import { resolveAcpCliCandidatePaths } from "./providers/generic-acp-catalog.mjs";
import { resolveZCodeLaunchSpec } from "./providers/zcode-app-server-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PTY_WORKER_SCRIPT = resolve(__dirname, "pty-worker.py");
const DEFAULT_MAX_SESSIONS = 12;
const DEFAULT_MAX_SCROLLBACK_BYTES = 256 * 1024;
const MAX_RECENT_TEXT_CHARS = 64 * 1024;
const EXITED_SESSION_TTL_SEC = 10 * 60;
const ptySupportCache = new Map();

// Matches CSI, OSC, and 2-byte ESC sequences.
const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|[\u001b]\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[\u001b][()#%+-./][A-Za-z0-9]|[\u001b][A-Za-z=<>]/g;

export function stripAnsi(text = "") {
  return String(text || "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

const AUTH_DOMAIN_RE = /(?:^|\.)(?:openai\.com|chatgpt\.com|anthropic\.com|claude\.ai|accounts\.google\.com|google\.com|x\.ai|qoder\.com|z\.ai|bigmodel\.cn|chatglm\.cn|kimi\.com|moonshot\.cn|codebuddy\.cn|tencent\.com|iflow\.cn|mistral\.ai|qwen\.ai|aliyun\.com|aws\.amazon\.com|augmentcode\.com|github\.com)$/i;
const AUTH_PATH_RE = /\/(?:oauth|auth|login|device|authorize|consent|sso|signin|verify)/i;

function trimUrlTrailingPunctuation(raw = "") {
  let out = String(raw || "").trim();
  while (out && /[.,;:!?'"`>\]\)]$/.test(out)) {
    if (out.endsWith(")")) {
      const opens = (out.match(/\(/g) || []).length;
      const closes = (out.match(/\)/g) || []).length;
      if (closes <= opens) break;
    }
    out = out.slice(0, -1);
  }
  return out;
}

export function extractAuthUrls(text = "") {
  const clean = stripAnsi(text);
  const matches = clean.match(/https?:\/\/[^\s<>"'`\u0000-\u001f]+/gi) || [];
  const scored = [];
  const seen = new Set();

  for (const raw of matches) {
    const candidate = trimUrlTrailingPunctuation(raw);
    if (!candidate || seen.has(candidate)) continue;
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    // Ignore bare local callback listeners such as http://localhost:1455/auth/callback unless no https URL exists.
    if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(parsed.hostname)) continue;

    seen.add(candidate);
    let score = 0;
    if (AUTH_DOMAIN_RE.test(parsed.hostname)) score += 10;
    if (AUTH_PATH_RE.test(parsed.pathname) || /client_id=|code_challenge=|redirect_uri=|user_code=/i.test(parsed.search)) {
      score += 8;
    }
    if (parsed.protocol === "https:") score += 2;
    scored.push({ url: candidate, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.url);
}

const CLI_PRESET_SPECS = [
  { id: "codex", label: "Codex CLI", binaryName: "codex", envVar: "CODEX_BIN", toolKey: "codex", args: [] },
  { id: "claude", label: "Claude Code", binaryName: "claude", envVar: "CLAUDE_BIN", toolKey: "claude", args: [] },
  { id: "antigravity", label: "Antigravity (agy)", binaryName: "agy", envVar: "AGY_BIN", toolKey: "antigravity", args: [] },
  { id: "grok", label: "Grok CLI", binaryName: "grok", envVar: "GROK_BIN", toolKey: "grok", args: [] },
  { id: "qoder", label: "Qoder CLI", binaryName: "qoder", envVar: "QODER_BIN", altBinaries: ["qodercli"], args: [] },
  { id: "zcode", label: "ZCode CLI", binaryName: "zcode", envVar: "ZCODE_BIN", args: [] },
  { id: "gemini", label: "Gemini CLI", binaryName: "gemini", envVar: "GEMINI_BIN", useAcpCandidates: true, args: [] },
  { id: "opencode", label: "OpenCode", binaryName: "opencode", envVar: "OPENCODE_BIN", useAcpCandidates: true, args: [] },
  { id: "qwen", label: "Qwen Code", binaryName: "qwen", envVar: "QWEN_BIN", useAcpCandidates: true, args: [] },
  { id: "cline", label: "Cline", binaryName: "cline", envVar: "CLINE_BIN", useAcpCandidates: true, args: [] },
  { id: "goose", label: "Goose", binaryName: "goose", envVar: "GOOSE_BIN", useAcpCandidates: true, args: [] },
  { id: "kiro", label: "Kiro CLI", binaryName: "kiro-cli", envVar: "KIRO_BIN", useAcpCandidates: true, args: [] },
  { id: "auggie", label: "Auggie", binaryName: "auggie", envVar: "AUGGIE_BIN", useAcpCandidates: true, args: [] },
  { id: "copilot", label: "GitHub Copilot", binaryName: "copilot", envVar: "COPILOT_BIN", useAcpCandidates: true, args: [] },
  { id: "kimi", label: "Kimi Code", binaryName: "kimi", altBinaries: ["kimi-code"], envVar: "KIMI_BIN", useAcpCandidates: true, args: [] },
  { id: "codebuddy", label: "CodeBuddy", binaryName: "codebuddy", envVar: "CODEBUDDY_BIN", useAcpCandidates: true, args: [] },
  { id: "iflow", label: "iFlow CLI", binaryName: "iflow", envVar: "IFLOW_BIN", useAcpCandidates: true, args: [] },
  { id: "vibe", label: "Mistral Vibe", binaryName: "vibe-acp", envVar: "VIBE_BIN", useAcpCandidates: true, args: [] },
  { id: "aider", label: "Aider", binaryName: "aider", args: [] },
  { id: "pi", label: "Pi Agent", binaryName: "pi", args: [] },
];

export function detectInstalledCliPresets({
  env = process.env,
  platform = process.platform,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const homeDir = resolveUserHome(env, norm);
  const out = [];

  for (const spec of CLI_PRESET_SPECS) {
    const candidates = spec.toolKey
      ? providerCandidatePaths(spec.toolKey, { env, homeDir, platform: norm })
      : (spec.useAcpCandidates
          ? resolveAcpCliCandidatePaths(spec.binaryName, { env, homeDir, platform: norm })
          : []);
    let executable = resolveExecutableImpl({
      envVar: spec.envVar,
      binaryName: spec.binaryName,
      candidates,
      env,
      platform: norm,
    }) || "";
    if (!executable && Array.isArray(spec.altBinaries)) {
      for (const alt of spec.altBinaries) {
        executable = resolveExecutableImpl({
          binaryName: alt,
          candidates: spec.useAcpCandidates
            ? resolveAcpCliCandidatePaths(alt, { env, homeDir, platform: norm })
            : [],
          env,
          platform: norm,
        }) || "";
        if (executable) break;
      }
    }
    if (spec.id === "zcode" && !executable && resolveExecutableImpl === resolveExecutableCrossPlatform) {
      const zcodeSpec = resolveZCodeLaunchSpec({ env, platform: norm });
      if (zcodeSpec) {
        out.push({
          id: spec.id,
          label: spec.label,
          command: zcodeSpec.command,
          args: [...zcodeSpec.args],
          installed: true,
          executable: zcodeSpec.entrypoint,
        });
        continue;
      }
    }
    out.push({
      id: spec.id,
      label: spec.label,
      command: executable || spec.binaryName,
      args: [...spec.args],
      installed: Boolean(executable),
      executable,
    });
  }

  return out;
}

function clampDim(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function resolveValidCwd(rawCwd, env, platform) {
  const clean = String(rawCwd || "").trim();
  if (clean) {
    const abs = resolve(clean);
    try {
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        return abs;
      }
    } catch {
      // Fall back to user home.
    }
  }
  const home = resolveUserHome(env, platform);
  try {
    if (home && existsSync(home) && statSync(home).isDirectory()) {
      return resolve(home);
    }
  } catch {}
  return process.cwd();
}

function resolveDefaultShell(env, platform) {
  const norm = normalizePlatform(platform);
  if (norm === "win32") {
    const pwsh = resolveExecutableCrossPlatform({ binaryName: "pwsh", env, platform: norm });
    if (pwsh) return { shell: pwsh, args: ["-NoLogo"] };
    const powershell = resolveExecutableCrossPlatform({ binaryName: "powershell", env, platform: norm });
    if (powershell) return { shell: powershell, args: ["-NoLogo"] };
    return { shell: env?.COMSPEC || "cmd.exe", args: [] };
  }
  const candidate = String(env?.SHELL || "").trim();
  if (candidate && existsSync(candidate)) {
    return { shell: candidate, args: [] };
  }
  if (existsSync("/bin/zsh")) return { shell: "/bin/zsh", args: [] };
  if (existsSync("/bin/bash")) return { shell: "/bin/bash", args: [] };
  return { shell: "/bin/sh", args: [] };
}

function buildPipeEnvironment(env, envOverrides) {
  const merged = { ...env };
  if (envOverrides && typeof envOverrides === "object") {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === null || v === undefined) {
        delete merged[k];
      } else {
        merged[k] = String(v);
      }
    }
  }
  if (!merged.TERM) merged.TERM = "xterm-256color";
  return merged;
}

export class TerminalService {
  #env;
  #platform;
  #maxSessions;
  #maxScrollbackBytes;
  #pythonBin;
  #workerScript;
  #spawnImpl;
  #usePty;
  #sessions = new Map();

  constructor({
    env = process.env,
    platform = process.platform,
    maxSessions = DEFAULT_MAX_SESSIONS,
    maxScrollbackBytes = DEFAULT_MAX_SCROLLBACK_BYTES,
    pythonBin = "",
    workerScript = DEFAULT_PTY_WORKER_SCRIPT,
    spawnImpl = null,
    usePty = null,
  } = {}) {
    this.#env = env;
    this.#platform = normalizePlatform(platform);
    this.#maxSessions = Math.max(1, Number(maxSessions) || DEFAULT_MAX_SESSIONS);
    this.#maxScrollbackBytes = Math.max(8 * 1024, Number(maxScrollbackBytes) || DEFAULT_MAX_SCROLLBACK_BYTES);
    this.#pythonBin = String(pythonBin || "").trim();
    this.#workerScript = workerScript;
    this.#spawnImpl = typeof spawnImpl === "function" ? spawnImpl : spawn;
    this.#usePty = typeof usePty === "boolean" ? usePty : null;
  }

  #resolvePtyMode() {
    if (this.#usePty === false) return "pipe";
    if (this.#platform === "win32") return "pipe";
    const py = this.#pythonBin || resolveExecutableCrossPlatform({
      binaryName: "python3",
      candidates: ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"],
      env: this.#env,
      platform: this.#platform,
    });
    if (!py || !this.#workerScript || !existsSync(this.#workerScript)) {
      return "pipe";
    }
    if (this.#spawnImpl === spawn && this.#usePty === null) {
      let supported = ptySupportCache.get(py);
      if (supported === undefined) {
        try {
          const probe = spawnSync(py, ["-c", "import pty"], {
            timeout: 2000,
            stdio: "ignore",
            windowsHide: true,
          });
          supported = !probe.error && probe.status === 0;
        } catch {
          supported = false;
        }
        ptySupportCache.set(py, supported);
      }
      if (!supported) return "pipe";
    }
    this.#pythonBin = py;
    return "pty";
  }

  #sessionSummary(session) {
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      kind: session.kind,
      status: session.status,
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      ptyMode: session.ptyMode,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      detectedAuthUrl: session.detectedAuthUrl,
      meta: session.meta || null,
    };
  }

  #emitSessionEvent(session, evt) {
    for (const listener of [...session.listeners]) {
      try {
        listener(evt);
      } catch {
        // Ignore downstream subscriber errors.
      }
    }
  }

  #appendOutputChunk(session, buf) {
    if (!buf || !buf.length) return;
    session.lastActiveAt = Math.floor(Date.now() / 1000);
    session.chunks.push(buf);
    session.chunkBytes += buf.length;
    while (session.chunkBytes > this.#maxScrollbackBytes && session.chunks.length > 1) {
      const removed = session.chunks.shift();
      session.chunkBytes -= removed.length;
    }
    if (session.chunkBytes > this.#maxScrollbackBytes && session.chunks.length === 1) {
      const single = session.chunks[0];
      session.chunks[0] = single.subarray(single.length - this.#maxScrollbackBytes);
      session.chunkBytes = session.chunks[0].length;
    }

    const decoded = buf.toString("utf8");
    session.textTail = (session.textTail + decoded).slice(-MAX_RECENT_TEXT_CHARS);

    const urls = extractAuthUrls(session.textTail.slice(-4096));
    if (urls.length && urls[0] !== session.detectedAuthUrl) {
      session.detectedAuthUrl = urls[0];
      this.#emitSessionEvent(session, { type: "auth_url", url: urls[0] });
    }

    this.#emitSessionEvent(session, {
      type: "data",
      data: buf.toString("base64"),
    });
  }

  #markExited(session, code = 0, signal = null) {
    if (session.status === "exited") return;
    session.status = "exited";
    session.exitCode = code === undefined ? null : code;
    session.exitSignal = signal || null;
    session.lastActiveAt = Math.floor(Date.now() / 1000);
    this.#emitSessionEvent(session, {
      type: "exit",
      code: session.exitCode,
      signal: session.exitSignal,
    });
    for (const waiter of session.exitWaiters) {
      waiter();
    }
    session.exitWaiters.clear();
  }

  createSession({
    cwd = "",
    title = "",
    cols = 100,
    rows = 28,
    command = "",
    args = [],
    envOverrides = null,
    kind = "shell",
    meta = null,
  } = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.#sessions.size >= this.#maxSessions) {
      for (const [sid, existing] of [...this.#sessions.entries()]) {
        if (existing.status === "exited" && (nowSec - existing.lastActiveAt) >= EXITED_SESSION_TTL_SEC) {
          existing.listeners.clear();
          this.#sessions.delete(sid);
        }
      }
      if (this.#sessions.size >= this.#maxSessions) {
        const exitedCandidates = [...this.#sessions.values()]
          .filter((s) => s.status === "exited")
          .sort((a, b) => {
            const aLogin = a.kind === "login" ? 0 : 1;
            const bLogin = b.kind === "login" ? 0 : 1;
            if (aLogin !== bLogin) return aLogin - bLogin;
            return (a.lastActiveAt || 0) - (b.lastActiveAt || 0);
          });
        if (exitedCandidates.length > 0) {
          const victim = exitedCandidates[0];
          victim.listeners.clear();
          this.#sessions.delete(victim.id);
        }
      }
      if (this.#sessions.size >= this.#maxSessions) {
        throw Object.assign(new Error(`终端会话数量已达上限（最多 ${this.#maxSessions} 个）`), {
          status: 429,
          code: "too_many_terminals",
        });
      }
    }

    const resolvedCwd = resolveValidCwd(cwd, this.#env, this.#platform);
    const safeCols = clampDim(cols, 10, 500, 100);
    const safeRows = clampDim(rows, 4, 500, 28);
    const ptyMode = this.#resolvePtyMode();
    const id = `term_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const cleanCommand = String(command || "").trim();
    const cleanArgs = Array.isArray(args) ? args.map((item) => String(item)) : [];
    const fallbackTitle = cleanCommand ? cleanCommand.split(/[\\/]/).pop() : "终端";

    const session = {
      id,
      title: String(title || fallbackTitle || "终端").trim().slice(0, 60),
      cwd: resolvedCwd,
      cols: safeCols,
      rows: safeRows,
      kind: String(kind || "shell"),
      status: "running",
      exitCode: null,
      exitSignal: null,
      ptyMode,
      createdAt: nowSec,
      lastActiveAt: nowSec,
      detectedAuthUrl: "",
      meta: meta && typeof meta === "object" ? meta : null,
      chunks: [],
      chunkBytes: 0,
      textTail: "",
      listeners: new Set(),
      exitWaiters: new Set(),
      proc: null,
      closing: false,
      stdoutBuf: "",
    };

    if (ptyMode === "pty") {
      const workerArgs = [
        "-u",
        this.#workerScript,
        "--cwd",
        resolvedCwd,
        "--cols",
        String(safeCols),
        "--rows",
        String(safeRows),
      ];
      if (cleanCommand) {
        workerArgs.push("--cmd-json", JSON.stringify([cleanCommand, ...cleanArgs]));
      }
      if (envOverrides && typeof envOverrides === "object" && Object.keys(envOverrides).length) {
        workerArgs.push("--env-json", JSON.stringify(envOverrides));
      }
      const proc = this.#spawnImpl(this.#pythonBin, workerArgs, {
        cwd: resolvedCwd,
        env: this.#env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      session.proc = proc;
      proc.stdin?.on("error", () => {});

      proc.stdout?.on("data", (chunk) => {
        session.stdoutBuf += chunk.toString("utf8");
        let idx = session.stdoutBuf.indexOf("\n");
        while (idx !== -1) {
          const line = session.stdoutBuf.slice(0, idx).trim();
          session.stdoutBuf = session.stdoutBuf.slice(idx + 1);
          if (line) {
            try {
              const msg = JSON.parse(line);
              if (msg.type === "data" && msg.data) {
                this.#appendOutputChunk(session, Buffer.from(msg.data, "base64"));
              } else if (msg.type === "error" && msg.message) {
                this.#appendOutputChunk(session, Buffer.from(`${msg.message}\r\n`, "utf8"));
              } else if (msg.type === "exit") {
                this.#markExited(session, msg.code ?? 0, msg.signal ?? null);
              }
            } catch {
              // Ignore non-JSON worker noise.
            }
          }
          idx = session.stdoutBuf.indexOf("\n");
        }
      });

      proc.stderr?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (text.trim()) {
          this.#appendOutputChunk(session, Buffer.from(text, "utf8"));
        }
      });

      proc.on("error", (err) => {
        this.#appendOutputChunk(session, Buffer.from(`[terminal error] ${err?.message || err}\r\n`, "utf8"));
        this.#markExited(session, 1, null);
      });

      proc.on("close", (code, signal) => {
        this.#markExited(session, code, signal);
      });
    } else {
      const shellSpec = cleanCommand
        ? { shell: cleanCommand, args: cleanArgs }
        : resolveDefaultShell(this.#env, this.#platform);
      const proc = spawnCrossPlatform(shellSpec.shell, shellSpec.args, {
        cwd: resolvedCwd,
        env: buildPipeEnvironment(this.#env, envOverrides),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }, {
        platform: this.#platform,
        spawnImpl: this.#spawnImpl,
      });
      session.proc = proc;
      proc.stdin?.on("error", () => {});

      proc.stdout?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        this.#appendOutputChunk(session, buf);
      });
      proc.stderr?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        this.#appendOutputChunk(session, buf);
      });
      proc.on("error", (err) => {
        this.#appendOutputChunk(session, Buffer.from(`[terminal error] ${err?.message || err}\r\n`, "utf8"));
        this.#markExited(session, 1, null);
      });
      proc.on("close", (code, signal) => {
        this.#markExited(session, code, signal);
      });
    }

    this.#sessions.set(id, session);
    return this.#sessionSummary(session);
  }

  listSessions() {
    return [...this.#sessions.values()].map((session) => this.#sessionSummary(session));
  }

  getSession(id) {
    const session = this.#sessions.get(String(id || "").trim());
    return session ? this.#sessionSummary(session) : null;
  }

  #requireSession(id) {
    const cleanId = String(id || "").trim();
    const session = this.#sessions.get(cleanId);
    if (!session) {
      throw Object.assign(new Error("终端会话不存在或已关闭"), { status: 404, code: "terminal_not_found" });
    }
    return session;
  }

  writeInput(id, data = "", { encoding = "utf8" } = {}) {
    const session = this.#requireSession(id);
    if (session.status !== "running" || !session.proc?.stdin || session.proc.stdin.destroyed) {
      return { ok: false, exited: true };
    }
    const buf = encoding === "base64"
      ? Buffer.from(String(data || ""), "base64")
      : Buffer.from(String(data || ""), "utf8");
    if (!buf.length) return { ok: true };
    session.lastActiveAt = Math.floor(Date.now() / 1000);
    if (session.ptyMode === "pty") {
      session.proc.stdin.write(`${JSON.stringify({ type: "input", data: buf.toString("base64") })}\n`);
    } else {
      const pipeBuf = buf.includes(0x0d)
        ? Buffer.from(buf.toString("utf8").replace(/\r(?!\n)/g, this.#platform === "win32" ? "\r\n" : "\n"), "utf8")
        : buf;
      session.proc.stdin.write(pipeBuf);
    }
    return { ok: true };
  }

  resize(id, cols, rows) {
    const session = this.#requireSession(id);
    const safeCols = clampDim(cols, 10, 500, session.cols);
    const safeRows = clampDim(rows, 4, 500, session.rows);
    session.cols = safeCols;
    session.rows = safeRows;
    if (session.status === "running" && session.ptyMode === "pty" && session.proc?.stdin && !session.proc.stdin.destroyed) {
      session.proc.stdin.write(`${JSON.stringify({ type: "resize", cols: safeCols, rows: safeRows })}\n`);
    }
    return { ok: true, cols: safeCols, rows: safeRows };
  }

  sendSignal(id, sig = "SIGINT") {
    const session = this.#requireSession(id);
    const cleanSig = String(sig || "SIGINT").toUpperCase();
    if (session.status !== "running") return { ok: false, exited: true };
    if (session.ptyMode === "pty" && session.proc?.stdin && !session.proc.stdin.destroyed) {
      session.proc.stdin.write(`${JSON.stringify({ type: "signal", sig: cleanSig })}\n`);
    } else if (session.proc) {
      killProcessTreeCrossPlatform(session.proc, { signal: cleanSig, platform: this.#platform, spawnImpl: this.#spawnImpl });
    }
    return { ok: true };
  }

  getRecentText(id, maxChars = 6000) {
    const session = this.#requireSession(id);
    const limit = Math.max(200, Math.min(MAX_RECENT_TEXT_CHARS, Number(maxChars) || 6000));
    const clean = stripAnsi(session.textTail);
    return clean.length > limit ? clean.slice(-limit) : clean;
  }

  subscribe(id, listener) {
    const session = this.#requireSession(id);
    if (typeof listener !== "function") return () => {};

    if (session.chunks.length) {
      const combined = Buffer.concat(session.chunks);
      listener({ type: "replay", data: combined.toString("base64") });
    }
    if (session.detectedAuthUrl) {
      listener({ type: "auth_url", url: session.detectedAuthUrl });
    }
    if (session.status === "exited") {
      listener({ type: "exit", code: session.exitCode, signal: session.exitSignal });
    }

    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  async closeSession(id) {
    const cleanId = String(id || "").trim();
    const session = this.#sessions.get(cleanId);
    if (!session) return { ok: true, alreadyClosed: true };
    session.closing = true;

    if (session.status === "running" && session.proc) {
      if (session.ptyMode === "pty" && session.proc.stdin && !session.proc.stdin.destroyed) {
        try {
          session.proc.stdin.write(`${JSON.stringify({ type: "close" })}\n`);
          session.proc.stdin.end();
        } catch {}
      } else {
        try {
          session.proc.stdin?.end?.();
        } catch {}
        killProcessTreeCrossPlatform(session.proc, { signal: "SIGTERM", platform: this.#platform, spawnImpl: this.#spawnImpl });
      }

      await new Promise((resolveWait) => {
        if (session.status === "exited") {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          killProcessTreeCrossPlatform(session.proc, { signal: "SIGKILL", platform: this.#platform, spawnImpl: this.#spawnImpl });
          this.#markExited(session, null, "SIGKILL");
          resolveWait();
        }, 1500);
        timer.unref?.();
        session.exitWaiters.add(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }

    this.#emitSessionEvent(session, { type: "closed" });
    session.listeners.clear();
    this.#sessions.delete(cleanId);
    return { ok: true };
  }

  async closeAll() {
    const ids = [...this.#sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.closeSession(id)));
  }
}

export function buildTerminalPresetConfig(presetId, { env = process.env, platform = process.platform } = {}) {
  const cleanId = String(presetId || "").trim().toLowerCase();
  if (!cleanId) return null;
  const presets = detectInstalledCliPresets({ env, platform });
  const match = presets.find((p) => p.id === cleanId);
  if (!match) {
    throw Object.assign(new Error(`未知的终端 CLI 预设：${cleanId}`), { status: 400, code: "unknown_terminal_preset" });
  }
  if (!match.installed) {
    throw Object.assign(new Error(`${match.label} 尚未安装或不在 PATH 中`), { status: 503, code: "cli_not_installed" });
  }
  return match;
}

export { os };
