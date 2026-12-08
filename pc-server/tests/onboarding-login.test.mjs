import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AntigravityProvider } from "../src/providers/antigravity-provider.mjs";
import { ClaudeProvider } from "../src/providers/claude-provider.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { GrokProvider } from "../src/providers/grok-provider.mjs";
import { QoderProvider } from "../src/providers/qoder-provider.mjs";
import { ZCodeProvider } from "../src/providers/zcode-provider.mjs";
import { TerminalService } from "../src/terminal-service.mjs";

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

async function writeExecutable(dir, name, content) {
  const filePath = join(dir, name);
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o755 });
  await chmod(filePath, 0o755);
  return filePath;
}

test("CodexProvider.startProfileLogin supports embedded, device, and secret-safe apikey modes", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-login-codex-"));
  const binDir = resolve(root, "bin");
  const codexHome = resolve(root, "codex-home");
  await Promise.all([mkdir(binDir, { recursive: true }), mkdir(codexHome, { recursive: true })]);

  const capturedStdinFile = resolve(root, "captured-key.txt");
  const mockCodex = await writeExecutable(binDir, "codex", `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "login" && args.includes("--with-api-key")) {
  let buf = "";
  process.stdin.on("data", (d) => { buf += d.toString("utf8"); });
  process.stdin.on("end", () => {
    fs.writeFileSync(${JSON.stringify(capturedStdinFile)}, buf.trim(), "utf8");
    process.exit(0);
  });
} else if (args[0] === "login" && args.includes("--device-auth")) {
  console.log("Open https://auth.openai.com/codex/device and enter code ABCD-1234");
  process.exit(0);
} else {
  console.log("Open https://auth.openai.com/authorize?client_id=mock");
  process.exit(0);
}
`);

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CODEX_BIN: mockCodex,
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: codexHome }]),
  };
  const terminals = new TerminalService({ env });
  const provider = new CodexProvider({ env });
  t.after(async () => {
    await terminals.closeAll();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Device-auth embedded terminal
  const devRes = await provider.startProfileLogin("default", {
    mode: "device",
    createLoginTerminal: (opts) => terminals.createSession({ ...opts, kind: "login" }),
  });
  assert.equal(devRes.mode, "embedded");
  assert.ok(devRes.terminalSessionId);
  await waitFor(() => terminals.getSession(devRes.terminalSessionId)?.status === "exited");
  assert.equal(
    terminals.getSession(devRes.terminalSessionId).detectedAuthUrl,
    "https://auth.openai.com/codex/device",
  );

  // 2. API key login writes to stdin only and never echoes secret in response
  const secret = "sk-test-secret-do-not-leak";
  const keyRes = await provider.startProfileLogin("default", {
    mode: "apikey",
    apiKey: secret,
  });
  assert.equal(keyRes.ok, true);
  assert.equal(keyRes.mode, "apikey");
  assert.equal(keyRes.signedIn, true);
  assert.equal(JSON.stringify(keyRes).includes(secret), false);
  assert.equal(await readFile(capturedStdinFile, "utf8"), secret);
});

test("ClaudeProvider and AntigravityProvider startProfileLogin launch inside embedded terminal and capture OAuth URLs", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-login-multi-"));
  const binDir = resolve(root, "bin");
  const claudeDir = resolve(root, ".claude");
  const agyDir = resolve(root, ".gemini", "antigravity");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(claudeDir, { recursive: true }),
    mkdir(agyDir, { recursive: true }),
  ]);

  const mockClaude = await writeExecutable(binDir, "claude", `#!/usr/bin/env node
console.log("Args:", process.argv.slice(2).join(" "));
console.log("Authorize at https://claude.ai/oauth/authorize?client_id=test-claude");
`);
  const mockAgy = await writeExecutable(binDir, "agy", `#!/usr/bin/env node
console.log("Please sign in: https://accounts.google.com/o/oauth2/v2/auth?client_id=agy");
`);

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CLAUDE_BIN: mockClaude,
    AGY_BIN: mockAgy,
    AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", home: claudeDir }]),
    AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "desktop", home: agyDir }]),
  };
  const terminals = new TerminalService({ env });
  const claude = new ClaudeProvider({ env });
  const agy = new AntigravityProvider({ env });
  t.after(async () => {
    await terminals.closeAll();
    await claude.close();
    await agy.close();
    await rm(root, { recursive: true, force: true });
  });

  const claudeRes = await claude.startProfileLogin("default", {
    mode: "embedded",
    subMode: "console",
    createLoginTerminal: (opts) => terminals.createSession({ ...opts, kind: "login" }),
  });
  assert.equal(claudeRes.mode, "embedded");
  assert.ok(claudeRes.terminalSessionId);
  await waitFor(() => terminals.getSession(claudeRes.terminalSessionId)?.status === "exited");
  assert.match(terminals.getRecentText(claudeRes.terminalSessionId), /auth login --console/);
  assert.equal(
    terminals.getSession(claudeRes.terminalSessionId).detectedAuthUrl,
    "https://claude.ai/oauth/authorize?client_id=test-claude",
  );

  const agyRes = await agy.startProfileLogin("desktop", {
    mode: "embedded",
    createLoginTerminal: (opts) => terminals.createSession({ ...opts, kind: "login" }),
  });
  assert.equal(agyRes.mode, "embedded");
  assert.ok(agyRes.terminalSessionId);
  await waitFor(() => terminals.getSession(agyRes.terminalSessionId)?.status === "exited");
  assert.equal(
    terminals.getSession(agyRes.terminalSessionId).detectedAuthUrl,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=agy",
  );
});

test("GrokProvider and QoderProvider report clear cli_not_installed when binaries are missing", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-login-missing-"));
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    PATH: resolve(root, "empty-path"),
    GROK_BIN: "",
    QODER_BIN: "",
    ZCODE_BIN: resolve(root, "missing-zcode"),
  };
  const grok = new GrokProvider({ env });
  const qoder = new QoderProvider({ env, dataDir: root });
  const zcode = new ZCodeProvider({ env });
  try {
    await assert.rejects(
      () => grok.startProfileLogin("default", { mode: "embedded" }),
      (err) => err?.code === "cli_not_installed" && Number(err?.status) === 503,
    );
    await assert.rejects(
      () => qoder.startProfileLogin("default", { mode: "embedded" }),
      (err) => err?.code === "cli_not_installed" && Number(err?.status) === 503,
    );
    await assert.rejects(
      () => zcode.startProfileLogin("default", { mode: "embedded" }),
      (err) => err?.code === "cli_not_installed" && Number(err?.status) === 503,
    );
  } finally {
    await grok.close();
    await qoder.close();
    await zcode.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("ClaudeProvider configures Anthropic-compatible & official API keys securely, updates models, probes gateways cleanly, and clears cleanly", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "ac-claude-apikey-"));
  const binDir = resolve(root, "bin");
  const claudeDir = resolve(root, ".claude-api-test");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(claudeDir, { recursive: true }),
  ]);
  await writeFile(resolve(claudeDir, "settings.json"), JSON.stringify({
    permissions: { allow: ["Read"] },
    env: { CUSTOM_KEEP: "preserve-me" },
  }), "utf8");

  const probeCaptureFile = resolve(root, "probe-capture.json");
  const mockClaude = await writeExecutable(binDir, "claude", `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: false, authMethod: "none" }));
  process.exit(0);
}
const settings = JSON.parse(fs.readFileSync(${JSON.stringify(resolve(claudeDir, "settings.json"))}, "utf8"));
fs.writeFileSync(${JSON.stringify(probeCaptureFile)}, JSON.stringify({
  args,
  baseUrl: settings.env?.ANTHROPIC_BASE_URL || "",
  model: settings.env?.ANTHROPIC_MODEL || "",
  hasAuthToken: Boolean(settings.env?.ANTHROPIC_AUTH_TOKEN),
}), "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK" }));
`);

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CLAUDE_BIN: mockClaude,
    AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", label: "Claude 测试", home: claudeDir }]),
  };
  const provider = new ClaudeProvider({ env });
  t.after(async () => {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Validation rejects invalid Base URL and missing key
  await assert.rejects(
    () => provider.startProfileLogin("default", { mode: "apikey", apiKey: "sk-x", baseUrl: "ftp://bad.example.com" }),
    (err) => err?.status === 400,
  );
  await assert.rejects(
    () => provider.startProfileLogin("default", { mode: "apikey", baseUrl: "https://api.deepseek.com/anthropic" }),
    (err) => err?.status === 400,
  );

  // 2. Save DeepSeek Anthropic-compatible config -> secret never echoed, settings merged, .claude.json onboarding marked complete
  const secret1 = "sk-ds-test-secret-never-echo";
  const dsRes = await provider.startProfileLogin("default", {
    mode: "apikey",
    apiKey: secret1,
    baseUrl: "https://api.deepseek.com/anthropic/",
    model: "deepseek-chat",
  });
  assert.equal(dsRes.ok, true);
  assert.equal(dsRes.mode, "apikey");
  assert.equal(dsRes.signedIn, true);
  assert.equal(dsRes.baseUrl, "https://api.deepseek.com/anthropic");
  assert.equal(dsRes.model, "deepseek-chat");
  assert.equal(dsRes.endpointLabel, "DeepSeek");
  assert.equal(JSON.stringify(dsRes).includes(secret1), false);

  const savedSettings = JSON.parse(await readFile(resolve(claudeDir, "settings.json"), "utf8"));
  assert.deepEqual(savedSettings.permissions, { allow: ["Read"] });
  assert.equal(savedSettings.env.CUSTOM_KEEP, "preserve-me");
  assert.equal(savedSettings.env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
  assert.equal(savedSettings.env.ANTHROPIC_AUTH_TOKEN, secret1);
  assert.equal(savedSettings.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(savedSettings.env.ANTHROPIC_MODEL, "deepseek-chat");
  assert.equal(savedSettings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-chat");

  const dotClaude = JSON.parse(await readFile(resolve(claudeDir, ".claude.json"), "utf8"));
  assert.equal(dotClaude.hasCompletedOnboarding, true);

  // 3. listProfiles exposes non-secret apiConfig without leaking key
  const profiles = await provider.listProfiles();
  assert.equal(profiles[0].endpointLabel, "DeepSeek");
  assert.equal(profiles[0].apiConfig?.configured, true);
  assert.equal(profiles[0].apiConfig?.hasApiKey, true);
  assert.equal(profiles[0].apiConfig?.model, "deepseek-chat");
  assert.equal(profiles[0].authenticated, true);
  assert.equal(JSON.stringify(profiles).includes(secret1), false);

  // 4. listModels places custom model at head as default
  const models = await provider.listModels("default");
  assert.equal(models[0].id, "deepseek-chat");
  assert.equal(models[0].isDefault, true);

  // 5. probeProfile routes through gateway with configured model instead of hardcoded claude-haiku-4-5
  const probeOk = await provider.probeProfile("default");
  assert.equal(probeOk.ok, true);
  const capturedProbe = JSON.parse(await readFile(probeCaptureFile, "utf8"));
  const modelFlagIdx = capturedProbe.args.indexOf("--model");
  assert.ok(modelFlagIdx >= 0);
  assert.equal(capturedProbe.args[modelFlagIdx + 1], "deepseek-chat");
  assert.equal(capturedProbe.hasAuthToken, true);

  // 6. Updating baseUrl/model with blank apiKey preserves existing secret & clearing model omits --model on probe
  const secret2Preserved = await provider.startProfileLogin("default", {
    mode: "apikey",
    apiKey: "",
    baseUrl: "https://api.moonshot.cn/anthropic",
    model: "",
  });
  assert.equal(secret2Preserved.endpointLabel, "Kimi");
  const afterUpdateSettings = JSON.parse(await readFile(resolve(claudeDir, "settings.json"), "utf8"));
  assert.equal(afterUpdateSettings.env.ANTHROPIC_AUTH_TOKEN, secret1);
  assert.equal(afterUpdateSettings.env.ANTHROPIC_MODEL, undefined);

  await provider.probeProfile("default");
  const capturedNoModelProbe = JSON.parse(await readFile(probeCaptureFile, "utf8"));
  assert.equal(capturedNoModelProbe.args.includes("--model"), false);

  // 7. Switching to official Anthropic API sets ANTHROPIC_API_KEY and clears ANTHROPIC_BASE_URL/AUTH_TOKEN
  const offSecret = "sk-ant-official-test-key";
  const offRes = await provider.startProfileLogin("default", {
    mode: "apikey",
    apiKey: offSecret,
    baseUrl: "",
    model: "",
  });
  assert.equal(offRes.baseUrl, "");
  assert.equal(offRes.endpointLabel, "Anthropic API");
  const offSettings = JSON.parse(await readFile(resolve(claudeDir, "settings.json"), "utf8"));
  assert.equal(offSettings.env.ANTHROPIC_API_KEY, offSecret);
  assert.equal(offSettings.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(offSettings.env.ANTHROPIC_BASE_URL, undefined);

  // 8. clear-apikey removes API keys while preserving unrelated settings
  const clearedRes = await provider.startProfileLogin("default", { mode: "clear-apikey" });
  assert.equal(clearedRes.ok, true);
  assert.equal(clearedRes.cleared, true);
  const afterClear = JSON.parse(await readFile(resolve(claudeDir, "settings.json"), "utf8"));
  assert.equal(afterClear.env.CUSTOM_KEEP, "preserve-me");
  assert.equal(afterClear.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(afterClear.env.ANTHROPIC_BASE_URL, undefined);
});
