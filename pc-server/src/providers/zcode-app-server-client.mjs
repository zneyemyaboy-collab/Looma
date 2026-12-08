import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import os from "node:os";
import { basename, dirname, resolve } from "node:path";
import {
  killProcessTreeCrossPlatform,
  normalizePlatform,
  pathModuleForPlatform,
  prepareCrossPlatformSpawn,
  resolveExecutableCrossPlatform,
  resolveUserHome,
} from "../platform.mjs";
import { resolveBuiltinConfigFromEntrypoint, resolveZCodeHome } from "./zcode-history.mjs";

const STARTUP_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 45_000;

export function zcodeModeFromPermissionMode(permissionMode = "workspace") {
  const clean = String(permissionMode || "").trim().toLowerCase();
  if (clean === "plan") return "plan";
  if (clean === "safe") return "build";
  if (clean === "workspace") return "edit";
  if (clean === "full" || clean === "turbo" || clean === "bypass") return "yolo";
  return "edit";
}

export function permissionModeFromZCodeMode(mode = "") {
  const clean = String(mode || "").trim().toLowerCase();
  if (clean === "plan") return "plan";
  if (clean === "build") return "safe";
  if (clean === "edit") return "workspace";
  if (clean === "yolo" || clean === "auto") return "turbo";
  return "workspace";
}

export function zcodeBundledScriptCandidates({
  env = process.env,
  platform = process.platform,
  homeDir = "",
} = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = homeDir || resolveUserHome(env, norm, os.homedir());

  if (norm === "darwin") {
    return [
      "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      p.join(home, "Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"),
    ];
  }
  if (norm === "win32") {
    const localAppData = env?.LOCALAPPDATA || p.join(home, "AppData", "Local");
    const programFiles = env?.ProgramFiles || "C:\\Program Files";
    return [
      p.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
      p.join(programFiles, "ZCode", "resources", "glm", "zcode.cjs"),
    ];
  }
  return [
    "/opt/ZCode/resources/glm/zcode.cjs",
    "/usr/lib/zcode/resources/glm/zcode.cjs",
    p.join(home, ".local", "share", "ZCode", "resources", "glm", "zcode.cjs"),
  ];
}

export function resolveZCodeLaunchSpec({
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
  nodeExecPath = process.execPath,
} = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = resolveUserHome(env, norm, os.homedir());
  const explicitRaw = String(env?.ZCODE_BIN || "").trim();

  if (explicitRaw) {
    const resolved = resolveExecutableImpl({
      envVar: "ZCODE_BIN",
      binaryName: "zcode",
      env,
      platform: norm,
      strictExplicit: true,
    });
    const target = resolved || (/[\\/]/.test(explicitRaw) && existsSyncImpl(explicitRaw) ? resolve(explicitRaw) : "");
    if (!target) return null;
    const isJsScript = /\.(?:cjs|mjs|js)$/i.test(target);
    return {
      command: isJsScript ? nodeExecPath : target,
      args: isJsScript ? [target] : [],
      kind: isJsScript ? "script" : "binary",
      entrypoint: target,
      builtinConfigPath: resolveBuiltinConfigFromEntrypoint(target),
    };
  }

  const appData = env?.APPDATA || p.join(home, "AppData", "Roaming");
  const localAppData = env?.LOCALAPPDATA || p.join(home, "AppData", "Local");
  const candidates = norm === "win32"
    ? [
        p.join(home, ".local", "bin", "zcode.exe"),
        p.join(appData, "npm", "zcode.cmd"),
        p.join(localAppData, "Programs", "ZCode", "zcode.exe"),
      ]
    : (norm === "darwin"
        ? [
            p.join(home, ".local", "bin", "zcode"),
            "/opt/homebrew/bin/zcode",
            "/usr/local/bin/zcode",
          ]
        : [
            p.join(home, ".local", "bin", "zcode"),
            p.join(home, ".npm-global", "bin", "zcode"),
            "/usr/local/bin/zcode",
            "/usr/bin/zcode",
          ]);

  const binPath = resolveExecutableImpl({
    binaryName: "zcode",
    candidates,
    env,
    platform: norm,
  });
  if (binPath) {
    const isJsScript = /\.(?:cjs|mjs|js)$/i.test(binPath);
    return {
      command: isJsScript ? nodeExecPath : binPath,
      args: isJsScript ? [binPath] : [],
      kind: isJsScript ? "script" : "binary",
      entrypoint: binPath,
      builtinConfigPath: resolveBuiltinConfigFromEntrypoint(binPath),
    };
  }

  for (const scriptPath of zcodeBundledScriptCandidates({ env, platform: norm, homeDir: home })) {
    if (existsSyncImpl(scriptPath)) {
      return {
        command: nodeExecPath,
        args: [scriptPath],
        kind: "bundled-script",
        entrypoint: scriptPath,
        builtinConfigPath: resolveBuiltinConfigFromEntrypoint(scriptPath),
      };
    }
  }
  return null;
}

export function buildZCodeEnv(env = process.env, { zcodeHome = "", builtinConfigPath = "" } = {}) {
  const out = { ...env };
  delete out.CLAUDECODE;
  delete out.CLAUDE_CODE_ENTRYPOINT;

  const resolvedHome = zcodeHome || resolveZCodeHome(env);
  if (String(env?.AGENT_CONTROL_ZCODE_HOME || "").trim() && !String(out.ZCODE_DATA_BASE_DIR || "").trim()) {
    const cleanHome = resolve(resolvedHome);
    out.ZCODE_DATA_BASE_DIR = basename(cleanHome) === ".zcode" ? dirname(cleanHome) : cleanHome;
  }

  // zcode.cjs throws if only one of the two config env vars is present.
  const hasBuiltin = Boolean(String(out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || "").trim());
  const hasPersonal = Boolean(String(out.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || "").trim());
  if (!hasBuiltin && !hasPersonal && builtinConfigPath && existsSync(builtinConfigPath)) {
    out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinConfigPath;
    out.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = resolve(resolvedHome, "v2", "provider_config.json");
  }
  return out;
}

function formatToolInputPreview(toolName = "", input = undefined) {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object") {
    if (typeof input.command === "string" && input.command.trim()) {
      return input.command.trim();
    }
    if (typeof input.file_path === "string" && input.file_path.trim()) {
      return `${toolName || "文件"}: ${input.file_path.trim()}`;
    }
    if (typeof input.path === "string" && input.path.trim()) {
      return `${toolName || "路径"}: ${input.path.trim()}`;
    }
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

export function normalizeZCodePermissionRequest(msg = {}) {
  const params = msg?.params || {};
  const toolName = String(params.toolName || "").trim();
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options = rawOptions.map((opt, idx) => {
    const rawKind = String(opt?.kind || "").trim().toLowerCase();
    let kind = "allow_once";
    if (rawKind === "deny" || rawKind.includes("reject")) kind = "reject_once";
    else if (rawKind === "allow_always" || rawKind.includes("always") || rawKind.includes("session")) kind = "allow_always";
    return {
      optionId: String(opt?.optionId || `opt_${idx}`),
      name: String(opt?.name || opt?.optionId || "允许"),
      kind,
      description: String(opt?.description || ""),
    };
  });

  return {
    id: String(msg.id ?? params.requestId ?? ""),
    rawId: msg.id,
    method: "interaction/requestPermission",
    kind: "acpPermission",
    provider: "zcode",
    sessionId: String(params.sessionId || ""),
    turnId: String(params.turnId || ""),
    toolCallId: String(params.toolCallId || ""),
    toolName,
    title: toolName ? `ZCode 请求权限：${toolName}` : "ZCode 请求授权",
    command: formatToolInputPreview(toolName, params.input),
    reason: String(params.reason || ""),
    options,
    rawOptions,
    availableDecisions: ["accept", "acceptForSession", "decline"],
  };
}

export function createZCodePermissionResponse(request = {}, input = {}) {
  const rawOptions = Array.isArray(request?.rawOptions) ? request.rawOptions : [];
  const cleanOptionId = String(input?.optionId || "").trim();
  if (cleanOptionId) {
    const matched = rawOptions.find((o) => String(o?.optionId || "") === cleanOptionId);
    if (matched?.response && typeof matched.response === "object") {
      const resp = { ...matched.response };
      if (resp.decision === "deny" && input?.reason) {
        resp.reason = String(input.reason);
      }
      return resp;
    }
    if (/deny|reject|decline|cancel/i.test(cleanOptionId)) {
      return { decision: "deny", ...(input?.reason ? { reason: String(input.reason) } : { reason: "Denied by user" }) };
    }
    return { decision: "allow", reason: "Approved by user" };
  }

  const decision = String(input?.decision || "decline").trim();
  if (decision === "acceptForSession" || decision === "approved_for_session") {
    const alwaysOpt = rawOptions.find((o) => {
      const k = String(o?.kind || "").toLowerCase();
      return k === "allow_always" || k.includes("always") || k.includes("session");
    });
    if (alwaysOpt?.response && typeof alwaysOpt.response === "object") {
      return { ...alwaysOpt.response };
    }
    return { decision: "allow", reason: "Approved for this session" };
  }
  if (decision === "accept" || decision === "approved" || decision === "allow") {
    const onceOpt = rawOptions.find((o) => String(o?.kind || "").toLowerCase() === "allow_once");
    if (onceOpt?.response && typeof onceOpt.response === "object") {
      return { ...onceOpt.response };
    }
    return { decision: "allow", reason: "Approved once" };
  }
  return {
    decision: "deny",
    reason: String(input?.reason || (decision === "cancel" || decision === "abort" ? "Cancelled by user" : "Denied by user")),
  };
}

export function normalizeZCodeUserInputRequest(msg = {}) {
  const params = msg?.params || {};
  const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
  const isPlanApproval = params?.schema?.interaction === "plan_approval";

  const questions = rawQuestions.map((q, idx) => {
    const opts = Array.isArray(q?.options) ? q.options : [];
    return {
      id: `q_${idx}`,
      questionKey: String(q?.question || ""),
      header: String(q?.header || (rawQuestions.length > 1 ? `问题 ${idx + 1}` : "待确认")),
      question: String(q?.question || params.prompt || ""),
      multiSelect: Boolean(q?.multiSelect),
      isOther: !isPlanApproval,
      options: opts.map((opt) => ({
        label: String(opt?.label ?? opt?.value ?? ""),
        description: String(opt?.description || ""),
        value: String(opt?.value ?? opt?.label ?? ""),
      })),
    };
  });

  return {
    id: String(msg.id ?? params.requestId ?? ""),
    rawId: msg.id,
    method: "interaction/requestUserInput",
    kind: "userInput",
    provider: "zcode",
    sessionId: String(params.sessionId || ""),
    turnId: String(params.turnId || ""),
    toolCallId: String(params.toolCallId || ""),
    isBlocking: true,
    title: isPlanApproval ? "ZCode 请求确认执行计划" : "ZCode 需要你确认信息",
    questions,
  };
}

export function createZCodeUserInputResponse(request = {}, input = {}) {
  const action = String(input?.action || "").trim().toLowerCase();
  const decision = String(input?.decision || "").trim().toLowerCase();
  if (action === "cancel" || decision === "cancel" || decision === "abort") {
    return { action: "cancel" };
  }
  if (action === "decline" || decision === "decline" || decision === "denied") {
    return { action: "decline" };
  }

  const rawAnswers = input?.answers && typeof input.answers === "object" ? input.answers : {};
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  const answersMap = {};
  const content = { answers: answersMap };
  let firstAnswer = "";
  let anyProvided = false;

  questions.forEach((q, idx) => {
    const qId = String(q?.id || `q_${idx}`);
    const qKey = String(q?.questionKey || q?.question || qId);
    const provided = rawAnswers[qId] ?? rawAnswers[qKey];
    const values = Array.isArray(provided?.answers)
      ? provided.answers
      : (Array.isArray(provided) ? provided : (provided !== undefined && provided !== null ? [String(provided)] : []));
    const mapped = values
      .map((val) => {
        const str = String(val ?? "").trim();
        if (!str) return "";
        const opt = (q?.options || []).find((o) => o.label === str || o.value === str);
        return opt?.value ? String(opt.value) : str;
      })
      .filter(Boolean);
    const joined = mapped.join(", ");
    if (joined) {
      anyProvided = true;
      if (!firstAnswer) firstAnswer = joined;
      answersMap[qKey] = joined;
      content[`answer_${idx}`] = joined;
    }
  });

  if (!anyProvided && typeof input?.text === "string" && input.text.trim()) {
    firstAnswer = input.text.trim();
    anyProvided = true;
  }

  if (!anyProvided && Object.keys(rawAnswers).length === 0 && !action) {
    return { action: "decline" };
  }
  if (questions.length <= 1 && firstAnswer) {
    content.answer = firstAnswer;
  }
  return {
    action: "accept",
    content,
  };
}

export class ZCodeAppServerClient extends EventEmitter {
  #command;
  #baseArgs;
  #builtinConfigPath;
  #env;
  #cwd;
  #platform;
  #spawnImpl;
  #process = null;
  #ready = null;
  #storageReady = false;
  #storageReadyWaiters = [];
  #nextId = 1;
  #pending = new Map();
  #buffer = "";
  #stderrTail = [];
  #closed = false;

  constructor({
    command = "",
    baseArgs = [],
    builtinConfigPath = "",
    env = process.env,
    cwd = "",
    platform = process.platform,
    spawnImpl = spawn,
  } = {}) {
    super();
    this.#command = command;
    this.#baseArgs = Array.isArray(baseArgs) ? [...baseArgs] : [];
    this.#builtinConfigPath = String(builtinConfigPath || "").trim();
    this.#env = env;
    this.#cwd = cwd || resolveUserHome(env, platform, os.homedir());
    this.#platform = normalizePlatform(platform);
    this.#spawnImpl = spawnImpl;
  }

  get isConnected() {
    return Boolean(this.#process && this.#process.exitCode === null && !this.#closed);
  }

  get pid() {
    return this.isConnected ? (this.#process.pid || null) : null;
  }

  #resolveSpawnTarget() {
    if (this.#command) {
      const derivedBuiltin = this.#builtinConfigPath
        || resolveBuiltinConfigFromEntrypoint(this.#baseArgs[0] || this.#command);
      return { command: this.#command, args: this.#baseArgs, builtinConfigPath: derivedBuiltin };
    }
    const spec = resolveZCodeLaunchSpec({ env: this.#env, platform: this.#platform });
    if (!spec) {
      throw Object.assign(new Error("未检测到 ZCode CLI 或桌面端内嵌运行时"), {
        status: 503,
        code: "zcode_not_installed",
      });
    }
    return {
      command: spec.command,
      args: spec.args,
      builtinConfigPath: spec.builtinConfigPath,
    };
  }

  #writeLine(payload) {
    if (!this.#process?.stdin?.writable) {
      throw new Error("ZCode app-server 未就绪");
    }
    this.#process.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #resolveStorageReady(ok = true) {
    if (this.#storageReady && ok) return;
    if (ok) this.#storageReady = true;
    const waiters = this.#storageReadyWaiters.splice(0);
    for (const fn of waiters) fn(ok);
  }

  #waitStorageReady(timeoutMs = 1500) {
    if (this.#storageReady) return Promise.resolve(true);
    return new Promise((resolveWait) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolveWait(false);
      }, timeoutMs);
      this.#storageReadyWaiters.push((ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveWait(ok);
      });
    });
  }

  async ensureReady() {
    if (this.#closed) {
      throw new Error("ZCode App Server 客户端已关闭");
    }
    if (this.#ready) return this.#ready;

    this.#ready = (async () => {
      const target = this.#resolveSpawnTarget();
      const zcodeHome = resolveZCodeHome(this.#env, this.#platform);
      const spawnEnv = buildZCodeEnv(this.#env, {
        zcodeHome,
        builtinConfigPath: target.builtinConfigPath,
      });
      const spawnArgs = [...target.args, "app-server", "--surface", "terminal"];
      const prepared = prepareCrossPlatformSpawn(
        target.command,
        spawnArgs,
        {
          cwd: this.#cwd,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
        { platform: this.#platform },
      );

      const child = this.#spawnImpl(prepared.command, prepared.args, prepared.options);
      this.#process = child;
      this.#storageReady = false;
      child.stdin?.on("error", () => {});

      child.stdout?.on("data", (chunk) => this.#onStdout(chunk));
      child.stderr?.on("data", (chunk) => {
        const lines = String(chunk || "").split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          this.#stderrTail.push(line);
          if (this.#stderrTail.length > 30) this.#stderrTail.shift();
        }
      });

      child.once("error", (err) => {
        this.#resolveStorageReady(false);
        this.#failAllPending(err);
        this.#ready = null;
        this.#process = null;
        this.emit("close", { code: 1, error: err });
      });

      child.once("exit", (code, signal) => {
        this.#resolveStorageReady(false);
        const tail = this.#stderrTail.slice(-5).join(" | ");
        const err = new Error(
          `ZCode app-server 已退出 (${code ?? signal ?? "unknown"})${tail ? `: ${tail}` : ""}`,
        );
        this.#failAllPending(err);
        this.#ready = null;
        this.#process = null;
        this.emit("close", { code, signal, error: err });
      });

      // Wait briefly for startup/storageState ready (if emitted) before probing runtime/capabilities.
      await this.#waitStorageReady(1200);
      if (!this.#process || this.#process.exitCode !== null) {
        const tail = this.#stderrTail.slice(-5).join(" | ");
        throw new Error(`ZCode app-server 启动失败${tail ? `: ${tail}` : ""}`);
      }
      const caps = await this.request("runtime/capabilities", {}, STARTUP_TIMEOUT_MS);
      return caps || {};
    })();

    try {
      return await this.#ready;
    } catch (error) {
      this.#ready = null;
      await this.close().catch(() => {});
      throw error;
    }
  }

  #failAllPending(error) {
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.#pending.clear();
  }

  #onStdout(chunk) {
    this.#buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nlIdx;
    while ((nlIdx = this.#buffer.indexOf("\n")) !== -1) {
      const line = this.#buffer.slice(0, nlIdx).trim();
      this.#buffer = this.#buffer.slice(nlIdx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.#handleMessage(msg);
    }
  }

  #handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // Inbound response to one of our requests
    if (msg.id !== undefined && !msg.method) {
      const entry = this.#pending.get(String(msg.id));
      if (!entry) return;
      this.#pending.delete(String(msg.id));
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error?.message || "ZCode RPC 错误");
        err.code = msg.error?.code;
        err.data = msg.error?.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Inbound server-to-client request (has BOTH method and id)
    if (msg.method && msg.id !== undefined) {
      this.#handleInboundServerRequest(msg);
      return;
    }

    // Inbound notification
    if (msg.method) {
      if (msg.method === "startup/storageState") {
        if (msg.params?.phase === "ready") {
          this.#resolveStorageReady();
        }
        return;
      }
      if (msg.method === "startup/storagePrepared") {
        this.#resolveStorageReady();
        return;
      }
      if (msg.method === "session/event") {
        this.emit("sessionEvent", msg.params || {});
        return;
      }
      if (msg.method === "state.updated") {
        this.emit("stateUpdated", msg.params || {});
        return;
      }
      this.emit("notification", msg);
    }
  }

  #handleInboundServerRequest(msg) {
    const method = String(msg.method || "");
    if (method === "session/requestRuntimePreferences") {
      this.respond(msg.id, {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
        modelContextBudgetStrategy: "preflight-v1",
      });
      return;
    }
    if (method === "interaction/requestProviderRuntimeHeaders") {
      this.respond(msg.id, {
        headersApplied: false,
        errorMessage: "请运行 zcode login 完成 Z.AI 登录，或检查 ZCode 提供商配置",
      });
      return;
    }
    if (method === "interaction/requestOfficialMcpAuthHeaders") {
      this.respond(msg.id, {
        ok: false,
        reason: "official_auth_unavailable",
      });
      return;
    }
    this.emit("serverRequest", msg);
  }

  request(method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (!this.#process || this.#process.exitCode !== null) {
      return Promise.reject(new Error("ZCode app-server 未连接"));
    }
    const id = `ac-${this.#nextId++}`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error(`ZCode RPC 请求超时 (${method})`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.#writeLine({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectReq(err);
      }
    });
  }

  respond(rawId, result = {}) {
    if (!this.isConnected) return false;
    this.#writeLine({ id: rawId, result });
    return true;
  }

  respondError(rawId, code = -32000, message = "Request failed") {
    if (!this.isConnected) return false;
    this.#writeLine({ id: rawId, error: { code, message } });
    return true;
  }

  async listSessions(params = {}) {
    await this.ensureReady();
    return this.request("session/list", params);
  }

  async createSession({
    cwd,
    mode = "edit",
    model = undefined,
    thoughtLevel = undefined,
  } = {}) {
    await this.ensureReady();
    const workspacePath = resolve(String(cwd || this.#cwd || os.homedir()));
    const params = {
      workspace: {
        workspacePath,
        workspaceKey: workspacePath,
      },
      ...(mode ? { mode } : {}),
      ...(model ? { model } : {}),
      ...(thoughtLevel ? { thoughtLevel } : {}),
    };
    return this.request("session/create", params);
  }

  async resumeSession({ sessionId, cwd = "" } = {}) {
    await this.ensureReady();
    const params = {
      sessionId: String(sessionId),
      ...(cwd
        ? {
            workspace: {
              workspacePath: resolve(String(cwd)),
              workspaceKey: resolve(String(cwd)),
            },
          }
        : {}),
    };
    return this.request("session/resume", params);
  }

  async subscribeSession(sessionId, { deliveryKind = "desktop-continuous", includeSnapshot = false } = {}) {
    await this.ensureReady();
    return this.request("session/subscribe", {
      sessionId: String(sessionId),
      deliveryKind,
      includeSnapshot,
    });
  }

  async sendMessage({
    sessionId,
    content = "",
    attachments = undefined,
    modelSelection = undefined,
  } = {}) {
    await this.ensureReady();
    const params = {
      sessionId: String(sessionId),
      content: String(content),
      ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
      ...(modelSelection ? { modelSelection } : {}),
    };
    return this.request("session/send", params);
  }

  async setMode(sessionId, mode) {
    await this.ensureReady();
    return this.request("session/setMode", { sessionId: String(sessionId), mode });
  }

  async setModel(sessionId, model) {
    await this.ensureReady();
    return this.request("session/setModel", { sessionId: String(sessionId), model });
  }

  async setThoughtLevel(sessionId, thoughtLevel) {
    await this.ensureReady();
    return this.request("session/setThoughtLevel", { sessionId: String(sessionId), thoughtLevel });
  }

  async stopSession(sessionId) {
    if (!this.isConnected) return { ok: true };
    return this.request("session/stop", { sessionId: String(sessionId) });
  }

  async closeSession(sessionId) {
    if (!this.isConnected) return { closed: false };
    return this.request("session/close", { sessionId: String(sessionId) }).catch(() => ({ closed: false }));
  }

  async close() {
    this.#closed = true;
    this.#resolveStorageReady(false);
    const child = this.#process;
    this.#process = null;
    this.#ready = null;
    this.#failAllPending(new Error("ZCode 客户端已关闭"));
    if (child && child.exitCode === null) {
      await new Promise((resolveExit) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveExit();
        };
        const timer = setTimeout(() => {
          killProcessTreeCrossPlatform(child, { signal: "SIGKILL", platform: this.#platform });
          done();
        }, 1500);
        timer.unref?.();
        child.once?.("exit", done);
        child.once?.("close", done);
        try {
          child.stdin?.end?.();
        } catch {}
        killProcessTreeCrossPlatform(child, { signal: "SIGTERM", platform: this.#platform });
        if (child.exitCode !== null) done();
      });
    }
  }
}
