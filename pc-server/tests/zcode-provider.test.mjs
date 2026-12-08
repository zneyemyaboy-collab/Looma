import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseCompositeThreadId } from "../src/composite-id.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { buildZCodeEnv, resolveZCodeLaunchSpec, zcodeModeFromPermissionMode } from "../src/providers/zcode-app-server-client.mjs";
import { listZCodeSqliteSessions, readZCodeLocalConfigStatus, readZCodeSqliteThread } from "../src/providers/zcode-history.mjs";
import { ZCodeProvider } from "../src/providers/zcode-provider.mjs";
import { TerminalService } from "../src/terminal-service.mjs";

const mockBin = fileURLToPath(new URL("./helpers/mock-zcode-cli.mjs", import.meta.url));

async function setupEnv(t, cleanupHook = null) {
  const root = await mkdtemp(resolve(tmpdir(), "ac-zcode-"));
  const cwd = resolve(root, "工作区 含空格");
  const zcodeHome = resolve(root, ".zcode");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(resolve(zcodeHome, "v2"), { recursive: true }),
    mkdir(resolve(zcodeHome, "cli", "db"), { recursive: true }),
  ]);
  await writeFile(resolve(zcodeHome, "v2", "credentials.json"), JSON.stringify({ "oauth:zai:access_token": "mock" }));
  await chmod(mockBin, 0o755);

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    ZCODE_BIN: mockBin,
    ZCODE_DATA_BASE_DIR: root,
    AGENT_CONTROL_ZCODE_HOME: zcodeHome,
  };
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(async () => {
    await cleanupHook?.();
    await rm(root, { recursive: true, force: true });
  });
  return { root, cwd, zcodeHome, dataDir, env };
}

async function waitFor(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("等待 ZCode 测试状态超时");
}

test("ZCode 支持协议流式输出、图文附件、动态模型同步与多轮参数切换", async (t) => {
  const opts = await setupEnv(t);
  const provider = new ZCodeProvider({ env: opts.env });
  t.after(() => provider.close());

  const events = [];
  provider.setCallbacks({ onEvent: (evt) => events.push(evt) });

  const profiles = await provider.listProfiles();
  assert.equal(profiles[0].installed, true);
  assert.equal(profiles[0].authenticated, true);

  const first = await provider.startThread({
    cwd: opts.cwd,
    text: "检查接口",
    images: [{ dataUrl: "data:image/png;base64,AA==" }],
    model: "zai/GLM-5.3",
    effort: "high",
    permissionMode: "turbo",
  });
  assert.equal(parseCompositeThreadId(first.thread.id).provider, "zcode");

  const done1 = await waitFor(() => events.find((e) => e.type === "turn_completed"));
  assert.equal(done1.status, "completed");
  assert.equal(events.some((e) => e.type === "stream_delta" && e.kind === "reasoning"), true);
  assert.equal(events.some((e) => e.type === "stream_delta" && e.kind === "text"), true);
  assert.equal(events.some((e) => e.type === "acp_tool_update"), true);

  // Live snapshot hydrated available models
  const models = await provider.listModels();
  assert.ok(models.some((m) => m.id === "zai/GLM-5.3-Flash"));

  let read = await provider.readThread("default", first.thread.rawId);
  assert.equal(read.thread.turns[0].items.at(-1).text, "完成：检查接口");

  // Second turn changes model, effort, and permissionMode
  await provider.sendTurn({
    rawId: first.thread.rawId,
    text: "继续优化",
    model: "zai/GLM-5.3-Flash",
    effort: "low",
    permissionMode: "workspace",
  });
  await waitFor(() => events.filter((e) => e.type === "turn_completed").length === 2);

  read = await provider.readThread("default", first.thread.rawId);
  assert.equal(read.thread.turns.length, 2);

  const trace = (await readFile(resolve(opts.root, ".zcode-mock", "mock-trace.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.ok(trace.some((entry) => entry.outboundMethod === "session/requestRuntimePreferences"));
  assert.ok(trace.some((entry) => entry.method === "session/setMode" && entry.params.mode === "edit"));
  assert.ok(trace.some((entry) => entry.method === "session/setModel" && entry.params.model.modelId === "GLM-5.3-Flash"));
  assert.ok(trace.some((entry) => entry.method === "session/setThoughtLevel" && entry.params.thoughtLevel === "low"));
  const sendReq = trace.find((entry) => entry.method === "session/send");
  assert.equal(sendReq.params.attachments[0].kind, "image");

  // Runtime headers request fails fast instead of hanging
  await provider.sendTurn({ rawId: first.thread.rawId, text: "headers" });
  const failedTurn = await waitFor(() => events.filter((e) => e.type === "turn_completed")[2]);
  assert.equal(failedTurn.status, "failed");
  assert.match(failedTurn.error?.message || "", /zcode login/);
});

test("ZCode 通过 Hub 支持权限审批、AskUserQuestion 交互问答、中断及排队", async (t) => {
  let hub;
  const opts = await setupEnv(t, () => hub?.close());
  const provider = new ZCodeProvider({ env: opts.env });
  hub = new ProviderHub({ env: opts.env, dataDir: opts.dataDir, providers: [provider] });
  await hub.init();

  // 1. Permission approval
  const first = await hub.startThread({
    provider: "zcode",
    profileId: "default",
    cwd: opts.cwd,
    text: "approval",
    permissionMode: "workspace",
  });
  const permReq = await waitFor(() => hub.allPendingRequests()[0]);
  assert.equal(permReq.provider, "zcode");
  assert.equal(permReq.kind, "acpPermission");
  await hub.respondToRequest(permReq.id, { optionId: "allow_once" });
  await waitFor(async () => !(await provider.getActivity("default", first.thread.rawId)).live);

  // 2. AskUserQuestion
  await hub.sendTurn({ threadId: first.thread.id, text: "question", permissionMode: "workspace" });
  const askReq = await waitFor(() => hub.allPendingRequests()[0]);
  assert.equal(askReq.provider, "zcode");
  assert.equal(askReq.kind, "userInput");
  await hub.respondToRequest(askReq.id, { answers: { q_0: { answers: ["测试环境"] } } });
  await waitFor(async () => !(await provider.getActivity("default", first.thread.rawId)).live);

  // 3. Running telemetry + busy guard + queue + interrupt
  await hub.sendTurn({ threadId: first.thread.id, text: "wait", permissionMode: "workspace" });
  const telemetry = await hub.getTelemetry();
  assert.equal(telemetry.byProvider.zcode.runningCount, 1);

  await assert.rejects(
    hub.sendTurn({ threadId: first.thread.id, text: "冲突" }),
    (err) => err.code === "thread_busy",
  );

  const queued = await hub.queueTurn({
    threadId: first.thread.id,
    text: "排队后执行",
    model: "zai/GLM-5.3",
    effort: "high",
    permissionMode: "turbo",
  });
  assert.equal(queued.items.length, 1);

  await hub.interrupt({ threadId: first.thread.id });
  await waitFor(async () => (await provider.readThread("default", first.thread.rawId)).thread.turns.length === 4);
  await waitFor(async () => !(await provider.getActivity("default", first.thread.rawId)).live);
  assert.equal((await hub.listQueuedTurns(first.thread.id)).length, 0);
});

test("ZCode 只读解析 db.sqlite 历史会话并过滤内部子代理会话，不改写上游库", async (t) => {
  const opts = await setupEnv(t);
  const dbPath = resolve(opts.zcodeHome, "cli", "db", "db.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      workspace_id TEXT,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      path TEXT,
      title TEXT NOT NULL,
      version TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER,
      task_type TEXT NOT NULL DEFAULT 'interactive'
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      sequence INTEGER
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      sequence INTEGER
    );
  `);
  const t0 = 1789970000000;
  db.prepare(`INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated, task_type) VALUES (?, 'p1', 's1', ?, ?, ?, '1', ?, ?, ?)`)
    .run("sess_main_1", "/Users/alice/demo", "/Users/alice/demo", "排查 ZCode 登录流程", t0, t0 + 5000, "interactive");
  db.prepare(`INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated, task_type) VALUES (?, 'p1', 's2', ?, ?, ?, '1', ?, ?, ?)`)
    .run("sess_sub_1", "/Users/alice/demo", "/Users/alice/demo", "内部子任务", t0 + 1000, t0 + 2000, "subagent_child");

  db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)`)
    .run("m1", "sess_main_1", t0, t0, JSON.stringify({ role: "user", modelSelection: { providerId: "zai", modelId: "GLM-5.3" } }), 1);
  db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)`)
    .run("m2", "sess_main_1", t0 + 1000, t0 + 5000, JSON.stringify({ role: "assistant", providerId: "zai", modelId: "GLM-5.3" }), 2);

  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("p1", "m1", "sess_main_1", t0, t0, JSON.stringify({ type: "text", text: "检查 zcode login" }), 1);
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("p2", "m2", "sess_main_1", t0 + 1000, t0 + 1000, JSON.stringify({ type: "reasoning", text: "先查看配置" }), 1);
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("p3", "m2", "sess_main_1", t0 + 2000, t0 + 2000, JSON.stringify({ type: "tool", callID: "c1", tool: "Read", state: { status: "completed", input: { file_path: "a.js" }, output: "ok" } }), 2);
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("p4", "m2", "sess_main_1", t0 + 3000, t0 + 3000, JSON.stringify({ type: "text", text: "检查通过" }), 3);
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("p5", "m2", "sess_main_1", t0 + 4000, t0 + 4000, JSON.stringify({ type: "step-finish", tokens: { input: 100, output: 50, reasoning: 20, total: 170, cache: { read: 10 } } }), 4);
  db.close();

  const beforeStat = await stat(dbPath);
  const sessions = listZCodeSqliteSessions(opts.zcodeHome);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].rawId, "sess_main_1");
  assert.equal(sessions[0].createdAt, Math.floor(t0 / 1000));

  const th = readZCodeSqliteThread(opts.zcodeHome, "sess_main_1");
  assert.equal(th.turns.length, 1);
  assert.deepEqual(th.turns[0].items.map((i) => i.type), ["userMessage", "reasoning", "mcpToolCall", "agentMessage"]);
  assert.equal(th.turns[0].usage.outputTokens, 50);

  const afterStat = await stat(dbPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test("ZCode 支持桌面端内嵌 zcode.cjs 自动注入双配置环境变量、未安装报错、探测及内嵌登录", async (t) => {
  const opts = await setupEnv(t);

  // 1) Bundled script launch & paired config env injection
  const bundleRoot = resolve(opts.root, "ZCode.app", "Contents", "Resources");
  const glmDir = resolve(bundleRoot, "glm");
  const cfgDir = resolve(bundleRoot, "config", "provider");
  await Promise.all([mkdir(glmDir, { recursive: true }), mkdir(cfgDir, { recursive: true })]);
  const bundledJs = resolve(glmDir, "zcode.cjs");
  const builtinJson = resolve(cfgDir, "zcode-builtin.json");
  await writeFile(bundledJs, "console.log('mock');\n");
  await writeFile(builtinJson, JSON.stringify({
    config: {
      providerConfigRules: {
        templateRules: [{ templateId: "zai-api", templateNameMap: { "zh-CN": "Z.ai Coding Plan" }, config: { builtinModelIds: ["GLM-5.3"] } }],
      },
    },
  }));

  const launchSpec = resolveZCodeLaunchSpec({
    env: { ...opts.env, ZCODE_BIN: bundledJs },
  });
  assert.equal(launchSpec.kind, "script");
  assert.equal(launchSpec.builtinConfigPath, builtinJson);
  const builtEnv = buildZCodeEnv(opts.env, { zcodeHome: opts.zcodeHome, builtinConfigPath: launchSpec.builtinConfigPath });
  assert.equal(builtEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinJson);
  assert.equal(builtEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, resolve(opts.zcodeHome, "v2", "provider_config.json"));

  // Never leaks secrets in local status
  await writeFile(resolve(opts.zcodeHome, "v2", "provider_config.json"), JSON.stringify({
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: "zai-api",
          providerName: "Z.ai Coding Plan",
          config: { access: { type: "api-key", apiKey: "SECRET_SHOULD_NOT_LEAK" }, personalModelIds: ["GLM-5.3"] },
        }],
      },
    },
  }));
  const status = await readZCodeLocalConfigStatus(opts.zcodeHome, builtinJson);
  assert.equal(status.signedIn, true);
  assert.doesNotMatch(JSON.stringify(status), /SECRET_SHOULD_NOT_LEAK/);

  // 2) Missing binary returns zcode_not_installed
  const missingProvider = new ZCodeProvider({ env: { ...opts.env, ZCODE_BIN: resolve(opts.cwd, "missing-zcode") } });
  t.after(() => missingProvider.close());
  await assert.rejects(
    missingProvider.startThread({ cwd: opts.cwd, text: "hi" }),
    (err) => err.code === "zcode_not_installed" && err.status === 503,
  );
  assert.equal(zcodeModeFromPermissionMode("plan"), "plan");
  assert.equal(zcodeModeFromPermissionMode("turbo"), "yolo");

  // 3) Probe & embedded zcode login URL capture
  const provider = new ZCodeProvider({ env: opts.env });
  t.after(() => provider.close());
  const probe = await provider.probeProfile("default");
  assert.equal(probe.ok, true);
  assert.equal(probe.signedIn, true);

  const terminals = new TerminalService({ env: opts.env, usePty: false });
  t.after(() => terminals.closeAll());
  const loginRes = await provider.startProfileLogin("default", {
    mode: "embedded",
    createLoginTerminal: (o) => terminals.createSession({ ...o, kind: "login" }),
  });
  assert.equal(loginRes.mode, "embedded");
  await waitFor(() => terminals.getSession(loginRes.terminalSessionId)?.status === "exited");
  assert.equal(
    terminals.getSession(loginRes.terminalSessionId).detectedAuthUrl,
    "https://z.ai/oauth/authorize?client_id=mock-zcode&state=demo123",
  );
});
