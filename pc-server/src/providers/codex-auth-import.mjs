import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readCodexAccount } from "./codex-account.mjs";

const writes = new Map();
const INBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: "invalid_codex_auth" });
}

export function parseCodexAuthImport(input) {
  const text = String(input || "").trim();
  if (Buffer.byteLength(text) > 128 * 1024) throw invalid("导入内容不能超过 128 KB");
  const candidates = [];
  function visit(value, depth = 0) {
    if (depth > 32) return;
    if (typeof value === "string") {
      try { visit(JSON.parse(value), depth + 1); } catch {}
    } else if (value && typeof value === "object") {
      const source = value.tokens || value;
      if (["id_token", "access_token", "refresh_token"].every((key) => typeof source?.[key] === "string")) {
        candidates.push(value);
      } else {
        for (const child of Object.values(value)) visit(child, depth + 1);
      }
    }
  }
  try {
    visit(JSON.parse(text.replace(/^\uFEFF/, "")));
  } catch {
    // Locate complete JSON objects inside prose or fenced code, without eval or repair.
    const starts = [];
    let quoted = false;
    let escaped = false;
    for (let end = 0; end < text.length; end++) {
      const char = text[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"' && starts.length) quoted = true;
      else if (char === "{") starts.push(end);
      else if (char === "}" && starts.length) {
        const start = starts.pop();
        if (starts.length <= 32) {
          try { visit(JSON.parse(text.slice(start, end + 1))); } catch {}
        }
      }
    }
  }
  const unique = new Map(candidates.map((item) => {
    const source = item.tokens || item;
    return [JSON.stringify([source.id_token, source.access_token, source.refresh_token, source.account_id || null]), item];
  }));
  if (unique.size > 1) throw invalid("识别到多套登录凭证，请分开导入，避免替换错账号");
  const auth = [...unique.values()][0];
  if (!auth) throw invalid("未识别到完整登录凭证，请提供含 id_token、access_token、refresh_token 的 JSON 内容");
  const source = auth?.tokens || auth;
  const tokens = {};
  for (const key of ["id_token", "access_token", "refresh_token"]) {
    if (typeof source?.[key] !== "string" || !source[key].trim()) {
      throw invalid(`Token JSON 缺少 ${key}，请导入完整登录凭证`);
    }
    tokens[key] = source[key].trim();
  }
  let claims;
  try {
    const parts = tokens.id_token.split(".");
    if (parts.length !== 3 || parts.some((part) => !part)) throw new Error();
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error();
  } catch {
    throw invalid("id_token 格式无效，请导入完整的 Codex 登录凭证");
  }
  tokens.account_id = typeof source.account_id === "string" && source.account_id.trim()
    ? source.account_id.trim()
    : (typeof claims["https://api.openai.com/auth"]?.chatgpt_account_id === "string"
      ? claims["https://api.openai.com/auth"].chatgpt_account_id : null);
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens,
    last_refresh: typeof auth.last_refresh === "string" && Number.isFinite(Date.parse(auth.last_refresh))
      ? new Date(auth.last_refresh).toISOString() : new Date().toISOString(),
  };
}

async function assertFileStore(home) {
  const config = await readFile(resolve(home, "config.toml"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (/^\s*cli_auth_credentials_store\s*=\s*["'](?:keyring|auto)["']/m.test(config)) {
    throw invalid('该实例使用系统钥匙串，请先将 cli_auth_credentials_store 设置为 "file" 再导入');
  }
}

function serializeWrite(home, action) {
  const key = resolve(home);
  const pending = (writes.get(key) || Promise.resolve()).catch(() => {}).then(action);
  writes.set(key, pending);
  return pending.finally(() => { if (writes.get(key) === pending) writes.delete(key); });
}

async function replaceAuth(home, content) {
  await assertFileStore(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const tempPath = resolve(home, `.auth-import-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, { mode: 0o600, flag: "wx" });
    const savedId = randomUUID();
    const savedHome = resolve(home, "auth-import-inbox", savedId);
    await mkdir(savedHome, { recursive: true, mode: 0o700 });
    let archivedId = savedId;
    try {
      await copyFile(resolve(home, "auth.json"), resolve(savedHome, "auth.json"), constants.COPYFILE_EXCL);
      await chmod(resolve(savedHome, "auth.json"), 0o600);
    } catch (error) {
      await rm(savedHome, { recursive: true, force: true });
      if (error.code !== "ENOENT") throw error;
      archivedId = null;
    }
    await rename(tempPath, resolve(home, "auth.json"));
    return { archivedId };
  } finally {
    await rm(tempPath, { force: true });
  }
}

export function importCodexAuth(home, auth) {
  return serializeWrite(home, () => replaceAuth(home, `${JSON.stringify(auth, null, 2)}\n`));
}

export async function listCodexAuthInbox(home) {
  const dir = resolve(home, "auth-import-inbox");
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const items = await Promise.all(entries.filter((entry) => entry.isDirectory() && INBOX_ID.test(entry.name)).map(async (entry) => {
    const savedHome = resolve(dir, entry.name);
    const [account, info] = await Promise.all([readCodexAccount(savedHome), stat(resolve(savedHome, "auth.json"))]);
    return { id: entry.name, label: account.signedIn ? account.label : "原始登录凭证（账号无法识别）", savedAt: info.mtime.toISOString() };
  }));
  return items.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export async function restoreCodexAuth(home, archiveId) {
  if (!INBOX_ID.test(String(archiveId || ""))) throw invalid("请选择收集箱中的凭证");
  return serializeWrite(home, async () => {
    let content;
    try {
      content = await readFile(resolve(home, "auth-import-inbox", archiveId, "auth.json"));
    } catch (error) {
      if (error.code === "ENOENT") throw Object.assign(new Error("收集箱凭证不存在"), { status: 404, code: "codex_auth_archive_missing" });
      throw error;
    }
    return replaceAuth(home, content);
  });
}
