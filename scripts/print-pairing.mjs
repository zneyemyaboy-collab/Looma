import QRCode from "../pc-server/node_modules/qrcode/lib/index.js";

const PORT = Number(process.env.PORT || 43310);
const BASE = `http://127.0.0.1:${PORT}`;
const START_TUNNEL = process.argv.includes("--start-tunnel");
const JSON_OUT = process.argv.includes("--json");

async function fetchJson(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    return { status: res.status, data: { raw: text } };
  }
}

async function waitForHealth(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { status, data } = await fetchJson("/health?lite=1");
      if (status === 200 && data?.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function main() {
  const ok = await waitForHealth();
  if (!ok) {
    console.error(`[ERROR] PC 端服务未在 ${BASE} 就绪，请检查日志。`);
    process.exit(1);
  }

  const health = await fetchJson("/health");
  let tunnel = (await fetchJson("/api/tunnel")).data;
  if (START_TUNNEL && tunnel?.state !== "running") {
    const started = await fetchJson("/api/tunnel/start", { method: "POST", body: "{}" });
    tunnel = started.data;
    // Wait up to 25s for publicUrl & pairUrl to appear
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline && !tunnel?.pairUrl) {
      await new Promise((r) => setTimeout(r, 800));
      tunnel = (await fetchJson("/api/tunnel")).data;
      if (tunnel?.state === "error" || tunnel?.state === "stopped") break;
    }
  }

  const lanRes = await fetchJson("/api/remote/lan-switch", { method: "POST", body: "{}" });
  const lanPairUrl = lanRes.status === 200 ? String(lanRes.data?.connectUrl || "") : "";
  const tunnelPairUrl = String(tunnel?.pairUrl || "");

  const allProfiles = Array.isArray(health.data?.profiles) ? health.data.profiles : [];
  const summary = {
    localConsoleUrl: BASE,
    lanPairUrl,
    tunnelStatus: tunnel?.state || "unknown",
    tunnelPublicUrl: tunnel?.publicUrl || "",
    tunnelPairUrl,
    tunnelError: tunnel?.lastError || "",
    providers: (health.data?.providers || []).map((p) => {
      const profs = allProfiles.filter((pr) => pr.provider === p.id);
      return {
        id: p.id,
        label: p.label,
        online: profs.some((pr) => Boolean(pr.installed || pr.online)),
        profiles: profs.map((pr) => ({
          id: pr.id,
          label: pr.label,
          installed: Boolean(pr.installed),
          online: Boolean(pr.online),
        })),
      };
    }),
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log("\n============================================================");
  console.log("  AgentRemote PC 控制中枢已就绪（Codex + Antigravity）");
  console.log("============================================================");
  console.log(`本机管理面板 : ${BASE}`);
  for (const p of summary.providers) {
    if (!["codex", "antigravity", "claude"].includes(p.id)) continue;
    const profText = p.profiles.map((pr) => `${pr.label}(${pr.installed ? "已就绪" : "未就绪"})`).join(", ");
    console.log(`引擎 [${p.id.padEnd(11)}] : ${profText || "未检测到"}`);
  }

  if (lanPairUrl) {
    console.log("\n--- [线路 1] 同一 Wi-Fi 局域网扫码配对（最低延迟） ---");
    console.log(`链接: ${lanPairUrl}`);
    console.log(await QRCode.toString(lanPairUrl, { type: "terminal", small: true }));
  } else {
    console.log("\n[提示] 未生成局域网链接（需确保 HOST=0.0.0.0 且已连接局域网）。");
  }

  if (tunnelPairUrl) {
    console.log("--- [线路 2] Cloudflare 公网 HTTPS 隧道扫码配对（4G/5G 外出直连） ---");
    console.log(`链接: ${tunnelPairUrl}`);
    console.log(await QRCode.toString(tunnelPairUrl, { type: "terminal", small: true }));
  } else if (START_TUNNEL) {
    console.log(`\n[提示] Cloudflare 隧道当前状态: ${summary.tunnelStatus} ${summary.tunnelError || ""}`);
    console.log("       也可直接打开本机管理面板右上角「远程」按钮启动或重新生成二维码。");
  }
  console.log("============================================================\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
