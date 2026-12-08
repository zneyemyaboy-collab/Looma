#!/usr/bin/env node
/**
 * ac-skill: install, inspect, or uninstall built-in RemoDeck skills across Claude Code, Codex, and Antigravity.
 *
 *   remodeck skill status [--skill remodeck-memory|remodeck-computer-use|remodeck-usage|all] [--json]
 *   remodeck skill install [--skill ...] [--clients claude,codex,antigravity] [--force]
 *   remodeck skill uninstall [--skill ...] [--clients claude,codex,antigravity]
 */
import os from "node:os";
import {
  getAllSkillsSyncStatus,
  getSkillSyncStatus,
  inspectComputerUseRuntime,
  installAllSkills,
  installSkill,
  uninstallAllSkills,
  uninstallSkill,
} from "../src/skill-sync.mjs";

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if ((k === "clients" || k === "home" || k === "skill") && i + 1 < argv.length) flags[k] = argv[++i];
      else flags[k] = true;
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function formatSingleStatus(status) {
  const lines = [`技能：${status.skillName}（源目录：${status.sourceDir}）`];
  for (const t of status.targets) {
    const state = t.upToDate
      ? "已同步"
      : t.conflict
        ? "已有未托管同名目录"
        : t.installed
          ? "需更新"
          : "未安装";
    lines.push(`- ${t.client.padEnd(12)} ${state} · ${t.path}`);
  }
  return lines.join("\n");
}

function formatAllStatus(skills, runtime = null) {
  const blocks = (Array.isArray(skills) ? skills : []).map(formatSingleStatus);
  if (runtime) {
    blocks.push(
      runtime.installed
        ? `Computer Use 运行时：agent-desktop 已就绪（${runtime.executable}）`
        : `Computer Use 运行时：未检测到 agent-desktop（可执行 ${runtime.installCommand}）`,
    );
  }
  return blocks.join("\n\n");
}

async function main() {
  const [cmd = "status", ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  const homeDir = flags.home || os.homedir();
  const clients = flags.clients ? String(flags.clients).split(",") : undefined;
  const skillFlag = String(flags.skill || "all").trim();

  if (cmd === "status") {
    if (skillFlag === "all") {
      const all = await getAllSkillsSyncStatus({ homeDir, ...(clients ? { clients } : {}) });
      const runtime = inspectComputerUseRuntime();
      process.stdout.write(
        flags.json
          ? `${JSON.stringify({ ...all, computerUseRuntime: runtime }, null, 2)}\n`
          : `${formatAllStatus(all.skills, runtime)}\n`,
      );
      return;
    }
    const status = await getSkillSyncStatus({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}) });
    process.stdout.write(flags.json ? `${JSON.stringify(status, null, 2)}\n` : `${formatSingleStatus(status)}\n`);
    return;
  }

  if (cmd === "install") {
    if (skillFlag === "all") {
      const res = await installAllSkills({ homeDir, ...(clients ? { clients } : {}), force: Boolean(flags.force) });
      process.stdout.write(
        flags.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `${formatAllStatus(res.skills)}\n`,
      );
      return;
    }
    const res = await installSkill({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}), force: Boolean(flags.force) });
    process.stdout.write(flags.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatSingleStatus(res.status)}\n`);
    return;
  }

  if (cmd === "uninstall") {
    if (skillFlag === "all") {
      const res = await uninstallAllSkills({ homeDir, ...(clients ? { clients } : {}) });
      process.stdout.write(
        flags.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `${formatAllStatus(res.skills)}\n`,
      );
      return;
    }
    const res = await uninstallSkill({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}) });
    process.stdout.write(flags.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatSingleStatus(res.status)}\n`);
    return;
  }

  throw new Error(`未知子命令：${cmd}（支持 status / install / uninstall）`);
}

main().catch((err) => {
  process.stderr.write(`ac-skill: ${err?.message || err}\n`);
  process.exit(1);
});
