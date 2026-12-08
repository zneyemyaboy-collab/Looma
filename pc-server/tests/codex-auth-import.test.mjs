import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { importCodexAuth, listCodexAuthInbox, parseCodexAuthImport, restoreCodexAuth } from "../src/providers/codex-auth-import.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";

const claims = { email: "alice@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "account-alice" } };
const tokens = {
  id_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
  access_token: "access-mock-secret",
  refresh_token: "refresh-mock-secret",
};

test("Codex import accepts auth.json and flat tokens, rejects malformed secrets without echoing them", () => {
  const flat = parseCodexAuthImport(JSON.stringify(tokens));
  assert.equal(flat.tokens.account_id, "account-alice");
  assert.equal(flat.auth_mode, "chatgpt");
  const nested = parseCodexAuthImport(JSON.stringify({
    tokens: { ...tokens, account_id: "selected-workspace" },
    last_refresh: "2026-11-01T00:00:00Z", OPENAI_API_KEY: "ignored-key",
  }));
  assert.equal(nested.tokens.account_id, "selected-workspace");
  assert.equal(nested.last_refresh, "2026-11-01T00:00:00.000Z");
  assert.equal(nested.OPENAI_API_KEY, null);
  for (const input of ["refresh-mock-secret", "null", "[]", JSON.stringify({ access_token: tokens.access_token }),
    JSON.stringify({ ...tokens, id_token: "invalid-secret" })]) {
    assert.throws(() => parseCodexAuthImport(input), (error) => {
      assert.equal(error.status, 400);
      assert.doesNotMatch(error.message, /mock-secret|invalid-secret/);
      return true;
    });
  }
});

test("Codex import extracts credentials from prose, code fences, wrappers and encoded JSON without guessing between accounts", () => {
  const auth = { tokens, last_refresh: "2026-11-01T00:00:00Z" };
  for (const input of [
    `以下是登录凭证：\n\`\`\`json\n${JSON.stringify(auth, null, 2)}\n\`\`\`\n请导入。`,
    `说明中有 {无效花括号}。\n${JSON.stringify(auth)}\n结束。`,
    JSON.stringify({ success: true, data: { credential: auth }, note: 'braces { } and escaped "quotes"' }),
    JSON.stringify({ data: JSON.stringify(auth) }),
    JSON.stringify([auth, auth]),
    `备注 {"nested": ${JSON.stringify(auth)}, broken}\n结束`,
  ]) {
    const parsed = parseCodexAuthImport(input);
    assert.equal(parsed.tokens.refresh_token, tokens.refresh_token);
    assert.equal(parsed.tokens.account_id, "account-alice");
  }
  assert.throws(() => parseCodexAuthImport(JSON.stringify([auth, { tokens: { ...tokens, refresh_token: "other-secret" } }])), /多套/);
  assert.throws(() => parseCodexAuthImport("x".repeat(128 * 1024 + 1)), /128 KB/);
});

test("Codex inbox preserves exact originals, serializes replacements and retains the outgoing auth on restore", async (t) => {
  const home = await mkdtemp(resolve(os.tmpdir(), "ac-auth-inbox-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const authPath = resolve(home, "auth.json");
  const original = `${JSON.stringify({ OPENAI_API_KEY: "original-api-secret", extra: { keep: true } }, null, 3)}\n`;
  await writeFile(authPath, original);
  const auth1 = parseCodexAuthImport(JSON.stringify(tokens));
  const auth2 = parseCodexAuthImport(JSON.stringify({ ...tokens, access_token: "second-access", refresh_token: "second-refresh" }));
  const [first, second] = await Promise.all([importCodexAuth(home, auth1), importCodexAuth(home, auth2)]);
  assert.ok(first.archivedId);
  assert.ok(second.archivedId);
  assert.equal(await readFile(resolve(home, "auth-import-inbox", first.archivedId, "auth.json"), "utf8"), original);
  assert.deepEqual(JSON.parse(await readFile(resolve(home, "auth-import-inbox", second.archivedId, "auth.json"), "utf8")), auth1);
  assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), auth2);
  const restored = await restoreCodexAuth(home, first.archivedId);
  assert.equal(await readFile(authPath, "utf8"), original);
  assert.deepEqual(JSON.parse(await readFile(resolve(home, "auth-import-inbox", restored.archivedId, "auth.json"), "utf8")), auth2);
  const inbox = await listCodexAuthInbox(home);
  assert.equal(inbox.length, 3);
  assert.doesNotMatch(JSON.stringify(inbox), /api-secret|second-access|second-refresh|mock-secret/);
  if (process.platform !== "win32") {
    assert.equal((await stat(resolve(home, "auth-import-inbox"))).mode & 0o777, 0o700);
    assert.equal((await stat(resolve(home, "auth-import-inbox", first.archivedId, "auth.json"))).mode & 0o777, 0o600);
  }
  await assert.rejects(restoreCodexAuth(home, "../auth.json"), { status: 400 });
  await assert.rejects(restoreCodexAuth(home, "00000000-0000-0000-0000-000000000000"), { status: 404 });
  assert.equal(await readFile(authPath, "utf8"), original);
});

test("Codex replacement stops when preserving the old credential fails", async (t) => {
  const home = await mkdtemp(resolve(os.tmpdir(), "ac-auth-save-fail-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = JSON.stringify({ tokens });
  await writeFile(resolve(home, "auth.json"), original);
  await writeFile(resolve(home, "auth-import-inbox"), "blocking-file");
  await assert.rejects(importCodexAuth(home, parseCodexAuthImport(original)));
  assert.equal(await readFile(resolve(home, "auth.json"), "utf8"), original);
});

test("HTTP Codex token import and native refresh preserve isolation and keep credentials out of responses and logs", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-auth-import-"));
  const home = resolve(root, "codex");
  const otherHome = resolve(root, "other");
  await Promise.all([mkdir(home), mkdir(otherHome)]);
  const otherAuth = JSON.stringify({ tokens: { ...tokens, access_token: "other-account-secret" } });
  await writeFile(resolve(otherHome, "auth.json"), otherAuth);
  const env = {
    ...process.env, HOME: root, USERPROFILE: root,
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }, { id: "other", home: otherHome }]),
    AGENT_CONTROL_AUTO_INSTALL_CLI: "0", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
  };
  const logs = [];
  const provider = new CodexProvider({ env, dataDir: resolve(root, "data") });
  const srv = await createAgentControlServer({
    env, host: "127.0.0.1", port: 0, requireAuth: false, dataDir: resolve(root, "data"), providers: [provider],
    disableRelay: true, disableTunnel: true, disableUpdateCheck: true, disableTelemetry: true,
    writeErrorLog: (line) => logs.push(line),
  });
  await srv.start();
  t.after(async () => { await srv.close(); await rm(root, { recursive: true, force: true }); });
  const login = async (mode, authJson = "", profileId = "default", archiveId = "") => {
    const response = await fetch(`${srv.url}/api/profile/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "codex", profileId, mode, authJson, archiveId }),
    });
    const text = await response.text();
    assert.doesNotMatch(text, /mock-secret|other-account-secret|header\.|signature|mock-rotated/);
    return { status: response.status, body: JSON.parse(text) };
  };
  // Prime an existing app-server, then ensure import replaces its credentials.
  await provider.listModels("default");
  const imported = await login("token", JSON.stringify({ tokens }));
  assert.equal(imported.status, 200);
  assert.equal(imported.body.profiles.find((p) => p.id === "default").account.email, claims.email);
  const authPath = resolve(home, "auth.json");
  const original = await readFile(authPath, "utf8");
  assert.equal(JSON.parse(original).tokens.refresh_token, tokens.refresh_token);
  if (process.platform !== "win32") assert.equal((await stat(authPath)).mode & 0o777, 0o600);
  assert.equal((await login("token", "refresh-mock-secret")).status, 400);
  assert.equal(await readFile(authPath, "utf8"), original);
  assert.equal((await login("token", JSON.stringify(tokens), "missing")).status, 404);

  const bobTokens = { ...tokens, id_token: `header.${Buffer.from(JSON.stringify({ email: "bob@example.com" })).toString("base64url")}.signature` };
  const replaced = await login("token", `登录凭证如下：\n\`\`\`json\n${JSON.stringify({ data: { tokens: bobTokens } })}\n\`\`\``);
  assert.equal(replaced.status, 200);
  assert.ok(replaced.body.archivedId);
  const inboxRes = await fetch(`${srv.url}/api/profile/auth-inbox?provider=codex&profileId=default`);
  assert.equal(inboxRes.status, 200);
  const inboxText = await inboxRes.text();
  assert.doesNotMatch(inboxText, /mock-secret|header\.|signature/);
  assert.equal(JSON.parse(inboxText).items[0].label, "alice@example.com");
  const restored = await login("restore-token", "", "default", replaced.body.archivedId);
  assert.equal(restored.status, 200);
  assert.ok(restored.body.archivedId);
  assert.equal(await readFile(authPath, "utf8"), original);
  assert.equal((await login("restore-token", "", "default", "../auth.json")).status, 400);

  const runningRes = await fetch(`${srv.url}/api/thread/new`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "codex", profileId: "default", cwd: root, text: "[SLOW]" }),
  });
  assert.equal(runningRes.status, 200);
  const running = await runningRes.json();
  assert.equal((await login("token", JSON.stringify(tokens))).status, 409);
  assert.equal((await login("restore-token", "", "default", replaced.body.archivedId)).status, 409);
  assert.equal(await readFile(authPath, "utf8"), original);
  const interrupted = await fetch(`${srv.url}/api/interrupt`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: running.thread.id }),
  });
  assert.equal(interrupted.status, 200);

  const refreshed = await login("refresh");
  assert.equal(refreshed.status, 200);
  assert.equal(JSON.parse(await readFile(authPath, "utf8")).tokens.refresh_token, "refresh-mock-rotated");
  assert.equal(await readFile(resolve(otherHome, "auth.json"), "utf8"), otherAuth);

  await writeFile(resolve(home, ".mock-refresh-fail"), "1");
  const failed = await login("refresh");
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error.code, "codex_token_refresh_failed");
  await rm(resolve(home, ".mock-refresh-fail"));
  await writeFile(resolve(home, ".mock-refresh-unsupported"), "1");
  const unsupported = await login("refresh");
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.body.error.message, /升级/);
  await rm(resolve(home, ".mock-refresh-unsupported"));
  await rm(authPath);
  assert.equal((await login("refresh")).status, 400);
  await writeFile(resolve(home, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  assert.equal((await login("token", JSON.stringify(tokens))).status, 400);
  await assert.rejects(readFile(authPath), { code: "ENOENT" });
  assert.doesNotMatch(logs.join(""), /mock-secret|other-account-secret|invalid-secret/);
});
