#!/usr/bin/env node
/**
 * ac-usage: inspect or analyze local RemoDeck UI usage analytics (100% local & privacy-safe).
 *
 *   remodeck usage summary [--days 14] [--json] [--offline] [--url <url>] [--data-dir <dir>]
 *   remodeck usage events  [--days 7] [--limit 100] [--area <area>] [--type <type>] [--json] [--offline] [--data-dir <dir>]
 *   remodeck usage status  [--json] [--offline] [--data-dir <dir>]
 *   remodeck usage clear   --yes [--offline] [--data-dir <dir>]
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultDataDir } from "../src/instance-identity.mjs";
import { formatUsageSummaryText, UsageAnalyticsStore } from "../src/usage-analytics.mjs";

const VALUE_FLAGS = new Set(["days", "limit", "area", "type", "url", "data-dir"]);

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (VALUE_FLAGS.has(k) && i + 1 < argv.length) flags[k] = argv[++i];
      else flags[k] = true;
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function baseUrlFrom(flags) {
  if (flags.offline || process.env.AGENT_CONTROL_OFFLINE === "1") return "";
  const raw = flags.url || process.env.AGENT_CONTROL_URL || `http://127.0.0.1:${process.env.PORT || 43310}`;
  return String(raw).replace(/\/+$/, "");
}

async function tryApi(url, path, { method = "GET", body = null } = {}) {
  if (!url) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 800);
  try {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      if (res.status === 404) return null;
      const data = await res.json().catch(() => null);
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err?.httpStatus && err.httpStatus < 500) throw err;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readLocalTrackingSetting(dataDir) {
  try {
    const raw = await readFile(resolve(dataDir, "thread-meta.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.settings?.localUsageTracking !== false;
  } catch {
    return true;
  }
}

function print(value) {
  process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const [cmd = "summary", ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  if (cmd === "help" || cmd === "-h" || cmd === "--help" || flags.help) {
    const src = await readFile(new URL(import.meta.url), "utf8");
    print(src.match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim());
    return;
  }

  const dataDir = flags["data-dir"] || defaultDataDir();
  const enabledLocal = await readLocalTrackingSetting(dataDir);
  const store = new UsageAnalyticsStore({
    dataDir,
    isEnabled: () => enabledLocal,
  });
  const apiUrl = flags["data-dir"] ? "" : baseUrlFrom(flags);

  switch (cmd) {
    case "summary": {
      const days = Math.max(1, Math.min(365, Number(flags.days ?? 14) || 14));
      const viaApi = await tryApi(apiUrl, `/api/usage/summary?days=${days}`);
      const summary = viaApi || (await store.getSummary({ days }));
      print(flags.json ? summary : formatUsageSummaryText(summary));
      return;
    }

    case "events": {
      const days = Math.max(1, Math.min(365, Number(flags.days ?? 7) || 7));
      const limit = Math.max(1, Math.min(1000, Number(flags.limit ?? 100) || 100));
      const area = flags.area ? String(flags.area) : "";
      const type = flags.type ? String(flags.type) : "";
      const qs = new URLSearchParams({ days: String(days), limit: String(limit) });
      if (area) qs.set("area", area);
      if (type) qs.set("type", type);
      const viaApi = await tryApi(apiUrl, `/api/usage/events?${qs.toString()}`);
      const res = viaApi || { enabled: enabledLocal, ...(await store.listEvents({ days, limit, area, type })) };
      if (flags.json) {
        print(res);
        return;
      }
      const list = Array.isArray(res.events) ? res.events : [];
      if (!list.length) {
        print("暂无匹配的操作事件");
        return;
      }
      const lines = [`最近 ${list.length} 条本地操作记录（共匹配 ${res.totalMatched || list.length} 条）：`];
      for (const evt of list) {
        const t = new Date(evt.ts).toISOString().replace("T", " ").slice(0, 19);
        const dur = evt.durationMs ? ` (${Math.round(evt.durationMs / 1000)}s)` : "";
        const meta = evt.meta ? ` ${JSON.stringify(evt.meta)}` : "";
        lines.push(`- ${t} [${evt.view}/${evt.area}] ${evt.target} (${evt.label || "-"})${dur}${meta}`);
      }
      print(lines.join("\n"));
      return;
    }

    case "status": {
      const viaApi = await tryApi(apiUrl, "/api/usage/summary?days=14");
      const summary = viaApi || (await store.getSummary({ days: 14 }));
      const payload = {
        enabled: summary.enabled !== false,
        filePath: summary.filePath || store.filePath,
        fileBytes: summary.fileBytes || 0,
        totalEventsAllTime: summary.totalEventsAllTime || 0,
        last14dEvents: summary.totalEvents || 0,
        activeDays14d: summary.activeDays || 0,
        lastEventAt: summary.lastEventAt || null,
      };
      if (flags.json) {
        print(payload);
        return;
      }
      print([
        `本地埋点状态：${payload.enabled ? "已开启" : "已关闭"}`,
        `存储文件：${payload.filePath}（${Math.round((payload.fileBytes / 1024) * 10) / 10} KB）`,
        `累计事件：${payload.totalEventsAllTime} 条（近 14 天 ${payload.last14dEvents} 条 · 活跃 ${payload.activeDays14d} 天）`,
        payload.lastEventAt ? `最近记录：${new Date(payload.lastEventAt).toISOString()}` : "最近记录：暂无",
      ].join("\n"));
      return;
    }

    case "clear": {
      if (!flags.yes) {
        throw new Error("清空埋点需要显式确认：remodeck usage clear --yes");
      }
      const viaApi = await tryApi(apiUrl, "/api/usage/clear", { method: "POST", body: {} });
      if (!viaApi) {
        await store.clear();
      }
      print(flags.json ? { ok: true } : "已清空本机使用埋点记录。");
      return;
    }

    default:
      throw new Error(`未知子命令：${cmd}（remodeck usage help 查看用法）`);
  }
}

main().catch((err) => {
  process.stderr.write(`ac-usage: ${err?.message || err}\n`);
  process.exit(1);
});
