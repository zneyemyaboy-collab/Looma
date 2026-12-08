import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  execFileCrossPlatform,
  normalizePlatform,
  pathModuleForPlatform,
  resolveExecutableCrossPlatform,
  resolveUserHome,
} from "./platform.mjs";

export const SKILL_NAME = "remodeck-memory";
export const COMPUTER_USE_SKILL_NAME = "remodeck-computer-use";
export const USAGE_SKILL_NAME = "remodeck-usage";
export const BUILTIN_SKILLS = Object.freeze([SKILL_NAME, COMPUTER_USE_SKILL_NAME, USAGE_SKILL_NAME]);
export const MANAGED_MARKER = ".remodeck-managed";
export const SKILL_CLIENTS = Object.freeze(["claude", "codex", "antigravity"]);

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SKILL_SOURCE_DIR = resolve(__dirname, "..", "skills", SKILL_NAME);

export function skillSourceDir(skillName = SKILL_NAME) {
  const clean = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  if (!BUILTIN_SKILLS.includes(clean)) {
    throw Object.assign(new Error(`未知的内置技能：${clean}`), { status: 400 });
  }
  return resolve(__dirname, "..", "skills", clean);
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function assertValidSkillName(skillName) {
  const clean = String(skillName || "").trim();
  if (!SKILL_NAME_RE.test(clean)) {
    throw Object.assign(new Error(`非法技能名称：${skillName}`), { status: 400 });
  }
  return clean;
}

function clientSkillsRoot(home, client) {
  if (client === "claude") return resolve(home, ".claude", "skills");
  if (client === "codex") return resolve(home, ".codex", "skills");
  if (client === "antigravity") return resolve(home, ".gemini", "antigravity", "skills");
  throw Object.assign(new Error(`未知客户端：${client}`), { status: 400 });
}

export function skillTargetPaths({ homeDir = os.homedir(), skillName = SKILL_NAME } = {}) {
  const home = resolve(homeDir || os.homedir());
  const cleanName = assertValidSkillName(skillName);
  return {
    claude: join(clientSkillsRoot(home, "claude"), cleanName),
    codex: join(clientSkillsRoot(home, "codex"), cleanName),
    antigravity: join(clientSkillsRoot(home, "antigravity"), cleanName),
  };
}

function sha256(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

async function readIfFile(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function inspectTarget(client, targetPath, sourceDir, sourceHash) {
  const parentExists = await lstat(dirname(targetPath)).then((st) => st.isDirectory()).catch(() => false);
  const st = await lstat(targetPath).catch(() => null);
  if (!st) {
    return {
      client,
      path: targetPath,
      parentExists,
      installed: false,
      managed: false,
      upToDate: false,
      conflict: false,
      mode: "none",
    };
  }
  const absSource = resolve(sourceDir);
  if (st.isSymbolicLink()) {
    const rawLink = await readlink(targetPath).catch(() => "");
    const resolvedLink = rawLink ? resolve(dirname(targetPath), rawLink) : "";
    const isSameSource = resolvedLink === absSource;
    return {
      client,
      path: targetPath,
      parentExists,
      installed: true,
      managed: isSameSource,
      upToDate: isSameSource,
      conflict: !isSameSource,
      mode: "symlink",
    };
  }
  if (st.isDirectory()) {
    const marker = await readIfFile(join(targetPath, MANAGED_MARKER));
    const managed = marker !== null;
    const targetSkill = await readIfFile(join(targetPath, "SKILL.md"));
    const upToDate = Boolean(managed && sourceHash && targetSkill !== null && sha256(targetSkill) === sourceHash);
    return {
      client,
      path: targetPath,
      parentExists,
      installed: true,
      managed,
      upToDate,
      conflict: !managed,
      mode: "copy",
    };
  }
  return {
    client,
    path: targetPath,
    parentExists,
    installed: true,
    managed: false,
    upToDate: false,
    conflict: true,
    mode: "file",
  };
}

function resolveClientsList(clients) {
  if (!clients || !clients.length) return [...SKILL_CLIENTS];
  const requested = (Array.isArray(clients) ? clients : String(clients).split(","))
    .map((c) => String(c || "").trim().toLowerCase())
    .filter(Boolean);
  const invalid = requested.filter((c) => !SKILL_CLIENTS.includes(c));
  if (invalid.length) {
    throw Object.assign(new Error(`未知客户端：${invalid.join(", ")}（支持 claude / codex / antigravity）`), { status: 400 });
  }
  return [...new Set(requested)];
}

export async function getSkillSyncStatus({
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
  clients = SKILL_CLIENTS,
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const sourceSkill = await readIfFile(join(absSource, "SKILL.md"));
  const sourceExists = sourceSkill !== null;
  const sourceHash = sourceExists ? sha256(sourceSkill) : "";
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const targets = [];
  for (const client of selected) {
    targets.push(await inspectTarget(client, paths[client], absSource, sourceHash));
  }
  return {
    skillName: resolvedName,
    sourceDir: absSource,
    sourceExists,
    targets,
  };
}

export async function installSkill({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
  force = false,
  preferCopy = process.platform === "win32",
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const sourceSkill = await readIfFile(join(absSource, "SKILL.md"));
  if (sourceSkill === null) {
    throw Object.assign(new Error(`技能源目录缺少 SKILL.md：${absSource}`), { status: 404 });
  }
  const sourceHash = sha256(sourceSkill);
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const results = [];

  for (const client of selected) {
    const targetPath = paths[client];
    const info = await inspectTarget(client, targetPath, absSource, sourceHash);
    if (info.installed && info.upToDate) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "up_to_date" });
      continue;
    }
    if (info.installed && !info.managed && !force) {
      results.push({
        client,
        skillName: resolvedName,
        path: targetPath,
        action: "skipped_unmanaged",
        reason: "已存在非 RemoDeck 管理的同名技能，跳过覆盖",
      });
      continue;
    }

    const home = resolve(homeDir || os.homedir());
    const expectedRoot = clientSkillsRoot(home, client);
    await mkdir(dirname(targetPath), { recursive: true });
    if (info.installed) {
      if (dirname(resolve(targetPath)) !== expectedRoot) {
        throw Object.assign(new Error(`拒绝删除越界技能目录：${targetPath}`), { status: 400 });
      }
      await rm(targetPath, { recursive: true, force: true });
    }

    let mode = "symlink";
    if (!preferCopy) {
      try {
        await symlink(absSource, targetPath, "dir");
      } catch {
        mode = "copy";
      }
    } else {
      mode = "copy";
    }
    if (mode === "copy") {
      await cp(absSource, targetPath, { recursive: true });
      await writeFile(
        join(targetPath, MANAGED_MARKER),
        `${JSON.stringify({ managedBy: "remodeck", skillName: resolvedName, sourceDir: absSource, installedAt: new Date().toISOString() }, null, 2)}\n`,
      );
    }
    results.push({ client, skillName: resolvedName, path: targetPath, action: info.installed ? "updated" : "installed", mode });
  }

  return {
    skillName: resolvedName,
    sourceDir: absSource,
    results,
    status: await getSkillSyncStatus({ homeDir, skillName: resolvedName, sourceDir: absSource }),
  };
}

export async function uninstallSkill({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const results = [];

  for (const client of selected) {
    const targetPath = paths[client];
    const info = await inspectTarget(client, targetPath, absSource, "");
    if (!info.installed) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "not_installed" });
      continue;
    }
    if (!info.managed) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "skipped_unmanaged" });
      continue;
    }
    const home = resolve(homeDir || os.homedir());
    const expectedRoot = clientSkillsRoot(home, client);
    if (dirname(resolve(targetPath)) !== expectedRoot) {
      throw Object.assign(new Error(`拒绝删除越界技能目录：${targetPath}`), { status: 400 });
    }
    await rm(targetPath, { recursive: true, force: true });
    results.push({ client, skillName: resolvedName, path: targetPath, action: "removed" });
  }

  return {
    skillName: resolvedName,
    sourceDir: absSource,
    results,
    status: await getSkillSyncStatus({ homeDir, skillName: resolvedName, sourceDir: absSource }),
  };
}

export async function getAllSkillsSyncStatus({
  homeDir = os.homedir(),
  clients = SKILL_CLIENTS,
} = {}) {
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    skills.push(await getSkillSyncStatus({ homeDir, skillName, clients }));
  }
  return { skills };
}

export async function installAllSkills({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  force = false,
  preferCopy = process.platform === "win32",
} = {}) {
  const results = [];
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    const res = await installSkill({ clients, homeDir, skillName, force, preferCopy });
    results.push(...res.results);
    skills.push(res.status);
  }
  return { results, skills };
}

export async function uninstallAllSkills({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
} = {}) {
  const results = [];
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    const res = await uninstallSkill({ clients, homeDir, skillName });
    results.push(...res.results);
    skills.push(res.status);
  }
  return { results, skills };
}

function agentDesktopCandidates({ env = process.env, platform = process.platform } = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = resolveUserHome(env, norm);
  if (norm === "win32") {
    const appData = String(env?.APPDATA || "").trim() || p.join(home, "AppData", "Roaming");
    return [
      p.join(appData, "npm", "agent-desktop.cmd"),
      p.join(home, ".local", "bin", "agent-desktop.exe"),
    ];
  }
  return [
    p.join(home, ".local", "bin", "agent-desktop"),
    "/opt/homebrew/bin/agent-desktop",
    "/usr/local/bin/agent-desktop",
  ];
}

export function inspectComputerUseRuntime({
  env = process.env,
  platform = process.platform,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const executable = resolveExecutableImpl({
    envVar: "AGENT_DESKTOP_BIN",
    binaryName: "agent-desktop",
    candidates: agentDesktopCandidates({ env, platform: norm }),
    env,
    platform: norm,
  }) || "";
  return {
    tool: "agent-desktop",
    installed: Boolean(executable),
    executable,
    installCommand: "npm install -g agent-desktop",
    brewCommand: norm === "darwin" ? "brew install agent-desktop" : "",
  };
}

export async function installComputerUseRuntime({
  env = process.env,
  platform = process.platform,
  execImpl = null,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const existing = inspectComputerUseRuntime({ env, platform, resolveExecutableImpl });
  if (existing.installed) {
    return {
      ok: true,
      alreadyInstalled: true,
      runtime: existing,
      message: "agent-desktop 已就绪",
    };
  }
  const norm = normalizePlatform(platform);
  const npmBin = resolveExecutableImpl({
    binaryName: "npm",
    env,
    platform: norm,
  }) || (norm === "win32" ? "npm.cmd" : "npm");
  const runner = typeof execImpl === "function"
    ? execImpl
    : (cmd, args, opts) => execFileCrossPlatform(cmd, args, opts, { platform: norm });

  try {
    await runner(
      npmBin,
      ["install", "-g", "agent-desktop", "--no-audit", "--no-fund"],
      { env, timeout: 180_000, windowsHide: true, shell: false },
    );
    const runtime = inspectComputerUseRuntime({ env, platform: norm, resolveExecutableImpl });
    return {
      ok: runtime.installed,
      alreadyInstalled: false,
      runtime,
      message: runtime.installed
        ? "agent-desktop 安装完成"
        : "已执行安装，但未在 PATH 中检测到 agent-desktop，请执行 npm install -g agent-desktop",
    };
  } catch (err) {
    return {
      ok: false,
      alreadyInstalled: false,
      runtime: inspectComputerUseRuntime({ env, platform: norm, resolveExecutableImpl }),
      message: String(err?.stderr || err?.message || err || "安装 agent-desktop 失败").trim().slice(0, 300),
    };
  }
}
