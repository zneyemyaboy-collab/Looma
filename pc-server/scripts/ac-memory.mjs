#!/usr/bin/env node
/**
 * ac-memory: shared memory vault CLI for Codex / Claude Code / Antigravity.
 *
 *   ac-memory brief [--topic <id> | --cwd <path>]          compact summary to read before working
 *   ac-memory search <词...> [--topic <id>] [--kind <k>] [--all]  find notes
 *   ac-memory get <相对路径> [--raw]                        print a note (plus co-read recommendations unless --raw)
 *   ac-memory fact <归属> <键> <值> [--source user|code|agent] [--ttl 14d|--expires YYYY-MM-DD]
 *   ac-memory forget <归属> (--fact <键> | --decision <片段>) [--reason 文本]
 *   ac-memory decide <归属> <内容> [--source ...]
 *   ac-memory ledger <归属> <台账名> col=val ... [--key 列1,列2]
 *   ac-memory wip <归属> <任务slug> [--title --status --goal --state --next --tentative --artifact --log --session]
 *   ac-memory wip-list [--topic <id>] [--status active]
 *   ac-memory note <标题> [--topic <归属>] [--kind lesson|reference|note] [--when-to-read 触发场景] [--body 文本 | stdin]
 *   ac-memory when-to-read <相对路径> <触发场景>             set or clear when_to_read blurb on a note
 *   ac-memory compact [--topic <id>] [--apply] [--done-task-days 7] [--session-max-rows 60]
 *   ac-memory compact-prompt <归属> [--json]
 *   ac-memory compact-apply <归属> [--body JSON | stdin] [--base-hash HASH] [--apply]
 *   ac-memory snapshots | rollback [snapshotId]
 *   ac-memory sync-projects | lint | scan-scratch
 *   ac-memory config --vault <路径>
 *
 * 归属 = 项目 id（如 demo-shop）| area:<领域名> | me
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { defaultDataDir } from "../src/instance-identity.mjs";
import {
  MACHINE_DIR,
  MemoryVault,
  resolveEffectiveVaultPath,
  resolveVaultPath,
  scanAntigravityScratch,
  writeMemoryConfig,
} from "../src/memory-vault.mjs";

const FLAG_KEYS = new Set([
  "topic", "cwd", "kind", "limit", "source", "key", "title", "status", "goal", "state", "next",
  "tentative", "artifact", "log", "session", "body", "vault", "brain", "max-chars",
  "ttl", "expires", "fact", "decision", "reason", "done-task-days", "session-max-rows", "snapshot", "when-to-read", "base-hash",
]);

const BOOL_FLAG_KEYS = new Set(["apply", "json", "raw", "all", "help"]);

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const k = a.slice(2, eq);
        flags[k] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        if (FLAG_KEYS.has(k)) {
          if (i + 1 >= argv.length) throw new Error(`参数 --${k} 缺少值`);
          const next = argv[i + 1];
          const nextEq = next.indexOf("=");
          const nextKey = next.startsWith("--") ? next.slice(2, nextEq > 2 ? nextEq : undefined) : "";
          if (nextKey && (FLAG_KEYS.has(nextKey) || BOOL_FLAG_KEYS.has(nextKey))) {
            throw new Error(`参数 --${k} 缺少值`);
          }
          flags[k] = argv[++i];
        } else {
          flags[k] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function parseIntFlag(raw, name, { min = 0 } = {}) {
  const s = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`参数 --${name} 必须是整数：${raw}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`参数 --${name} 必须 ≥ ${min}：${raw}`);
  }
  return n;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function print(obj) {
  process.stdout.write(typeof obj === "string" ? `${obj}\n` : `${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, pos } = parseArgs(rest);
  const dataDir = defaultDataDir();

  if (!cmd || cmd === "help" || flags.help) {
    const src = await readFile(new URL(import.meta.url), "utf8");
    print(src.match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim());
    return;
  }
  if (cmd === "config") {
    if (!flags.vault) throw new Error("用法：ac-memory config --vault <路径>");
    print(await writeMemoryConfig(dataDir, { vaultPath: flags.vault }));
    return;
  }

  const root = flags.vault || (await resolveEffectiveVaultPath({ dataDir })) || (await resolveVaultPath({ dataDir }));
  const vault = new MemoryVault(root);
  const scopeOf = async (explicit) => explicit
    || (await vault.resolveTopic({ topic: flags.topic, cwd: flags.cwd || process.cwd() }));

  switch (cmd) {
    case "brief": {
      const scope = await scopeOf(pos[0] || "");
      if (!scope) {
        print(`[记忆简报] 当前目录未匹配到项目。可用 --topic 指定，或 ac-memory search 关键词。记忆库：${vault.root}`);
        return;
      }
      print(await vault.brief({
        scope,
        maxChars: flags["max-chars"] !== undefined ? parseIntFlag(flags["max-chars"], "max-chars", { min: 1 }) : 2400,
      }));
      return;
    }
    case "search": {
      const hits = await vault.search(pos.join(" "), {
        scope: flags.topic || "",
        kind: flags.kind || "",
        limit: flags.limit !== undefined ? parseIntFlag(flags.limit, "limit", { min: 1 }) : 8,
        includeArchive: Boolean(flags.all),
      });
      if (!hits.length) print("无匹配");
      for (const h of hits) {
        const blurb = h.whenToRead ? ` ｜ 何时读：${h.whenToRead}` : "";
        print(`${h.rel} [${h.kind}${h.status ? `/${h.status}` : ""}] ${h.snippet}${blurb}`);
      }
      return;
    }
    case "get": {
      const targetRel = pos.join(" ");
      if (flags.raw) {
        const note = await vault.read(targetRel);
        print(note.raw);
        return;
      }
      const note = await vault.readWithRecommendations(targetRel);
      print(note.raw);
      if (note.recommendations?.length) {
        const lines = ["---", "[你可能还需要]"];
        for (const r of note.recommendations) {
          const when = r.whenToRead ? `何时读：${r.whenToRead}｜` : "";
          lines.push(`- ${r.rel}（${when}权重 ${r.score}）`);
        }
        print(lines.join("\n"));
      }
      return;
    }
    case "fact": {
      const [scope, key, ...value] = pos;
      print(await vault.upsertFact(scope, key, value.join(" "), {
        source: flags.source || "agent",
        ...(flags.ttl !== undefined ? { ttl: flags.ttl } : {}),
        ...(flags.expires !== undefined ? { expires: flags.expires } : {}),
      }));
      return;
    }
    case "forget": {
      const [scope] = pos;
      if (!scope || (!flags.fact && !flags.decision)) {
        throw new Error("用法：ac-memory forget <归属> (--fact <键> | --decision <片段>) [--reason ...]");
      }
      if (flags.fact) {
        print(await vault.forgetFact(scope, flags.fact, { reason: flags.reason || "" }));
      } else {
        print(await vault.forgetDecision(scope, flags.decision, { reason: flags.reason || "" }));
      }
      return;
    }
    case "decide": {
      const [scope, ...text] = pos;
      print(await vault.addDecision(scope, text.join(" "), { source: flags.source || "agent" }));
      return;
    }
    case "ledger": {
      const [scope, name, ...pairs] = pos;
      const row = {};
      for (const p of pairs) {
        const i = p.indexOf("=");
        if (i > 0) row[p.slice(0, i)] = p.slice(i + 1);
      }
      const keys = flags.key ? String(flags.key).split(",").map((s) => s.trim()).filter(Boolean) : [];
      print(await vault.upsertLedger(scope, name, row, { keys }));
      return;
    }
    case "wip": {
      const [scope, slug] = pos;
      if (!scope || !slug) throw new Error("用法：ac-memory wip <归属> <任务slug> [--state ... --next ...]");
      print(await vault.updateWip(scope, slug, flags));
      return;
    }
    case "wip-list": {
      const list = await vault.listWip({ scope: flags.topic || "", status: flags.status || "" });
      if (!list.length) print("无任务卡");
      for (const w of list) print(`${w.rel} · ${w.status} · ${w.updated} · ${w.title}`);
      return;
    }
    case "note": {
      const body = typeof flags.body === "string" ? flags.body : await readStdin();
      print(await vault.addNote({
        scope: flags.topic || "",
        title: pos.join(" "),
        kind: flags.kind || "note",
        whenToRead: flags["when-to-read"] || "",
        body,
      }));
      return;
    }
    case "when-to-read": {
      const [rel, ...restText] = pos;
      if (!rel) throw new Error("用法：ac-memory when-to-read <相对路径> <触发场景>");
      print(await vault.setNoteWhenToRead(rel, restText.join(" ")));
      return;
    }
    case "sync-projects": {
      const registry = JSON.parse(await readFile(join(dataDir, "mission-domains.json"), "utf8"));
      print(await vault.syncProjects(registry));
      return;
    }
    case "lint":
      print(await vault.lint());
      return;
    case "compact": {
      const res = await vault.compactRules({
        scope: flags.topic || pos[0] || "",
        apply: Boolean(flags.apply),
        ...(flags["done-task-days"] !== undefined ? { doneTaskDays: parseIntFlag(flags["done-task-days"], "done-task-days", { min: 0 }) } : {}),
        ...(flags["session-max-rows"] !== undefined ? { sessionLedgerMaxRows: parseIntFlag(flags["session-max-rows"], "session-max-rows", { min: 1 }) } : {}),
      });
      print(res);
      return;
    }
    case "compact-prompt": {
      const scope = await scopeOf(pos[0] || "");
      if (!scope) throw new Error("用法：ac-memory compact-prompt <归属> [--json]");
      const res = await vault.buildSemanticCompactPrompt(scope);
      print(flags.json ? res : res.prompt);
      return;
    }
    case "compact-apply": {
      const scope = await scopeOf(pos[0] || "");
      if (!scope) throw new Error("用法：ac-memory compact-apply <归属> [--body JSON | stdin] [--base-hash HASH] [--apply]");
      const raw = typeof flags.body === "string" ? flags.body : await readStdin();
      const fenced = String(raw || "").trim().match(/^```(?:json)?\s*([\s\S]*?)```$/i);
      const cleanJson = (fenced ? fenced[1] : String(raw || "")).trim();
      if (!cleanJson) throw new Error("compact-apply 需要通过 stdin 或 --body 传入 JSON 方案");
      const plan = JSON.parse(cleanJson);
      print(await vault.applySemanticCompactPlan(scope, plan, {
        apply: Boolean(flags.apply),
        ...(flags["base-hash"] ? { expectedHash: flags["base-hash"] } : {}),
      }));
      return;
    }
    case "snapshots":
      print(await vault.listSnapshots());
      return;
    case "rollback":
      print(await vault.rollbackSnapshot(pos[0] || flags.snapshot || ""));
      return;
    case "scan-scratch": {
      const brain = flags.brain || join(os.homedir(), ".gemini", "antigravity", "brain");
      const sessions = await scanAntigravityScratch(brain);
      const outDir = join(vault.root, MACHINE_DIR);
      await mkdir(outDir, { recursive: true });
      const outFile = join(outDir, "agy-scratch-inventory.jsonl");
      await writeFile(outFile, sessions.map((s) => JSON.stringify(s)).join("\n") + (sessions.length ? "\n" : ""));
      const totals = {};
      for (const s of sessions) for (const [k, v] of Object.entries(s.classes)) totals[k] = (totals[k] || 0) + v;
      print({ sessions: sessions.length, files: sessions.reduce((n, s) => n + s.total, 0), classes: totals, output: outFile });
      return;
    }
    default:
      throw new Error(`未知命令：${cmd}（ac-memory help 查看用法）`);
  }
}

main().catch((err) => {
  process.stderr.write(`ac-memory: ${err?.message || err}\n`);
  process.exit(1);
});
