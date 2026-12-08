import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  PROVIDER_TABS_PREF_KEY,
  computeDefaultHiddenProviderTabs,
  filterComposerProviders,
  hasSavedProviderTabsPref,
  isComposerProfileUsable,
  loadHiddenProviderTabs,
  saveHiddenProviderTabs,
  renderProviderTabsHtml,
  renderProviderTabsSettingsHtml,
  visibleProviderFilter,
} from "../public/provider-tabs.js";
import { renderProviderPillsHtml, resolveModelsForProvider } from "../public/instance-switcher.js";

test("Agent 筛选入口可隐藏并保存，全部固定保留且隐藏选中项回到全部", () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  assert.deepEqual(loadHiddenProviderTabs(storage), []);
  saveHiddenProviderTabs(["claude", "grok", "all", "unknown"], storage);
  const hidden = loadHiddenProviderTabs(storage);
  assert.deepEqual(hidden, ["claude", "grok"]);
  const html = renderProviderTabsHtml(hidden);
  assert.doesNotMatch(html, /data-provider="(?:claude|grok)"/);
  assert.match(html, /data-provider="all"/);
  assert.match(html, /data-provider="qoder"/);
  assert.match(html, /data-provider-tabs-config/);
  assert.equal(visibleProviderFilter("claude", hidden), "all");
  assert.equal(visibleProviderFilter("qoder", hidden), "qoder");
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="claude">/);
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="qoder" checked/);
  assert.doesNotMatch(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="all"/);
  data.set(PROVIDER_TABS_PREF_KEY, "broken");
  assert.deepEqual(loadHiddenProviderTabs(storage), []);
  saveHiddenProviderTabs([], storage);
  assert.match(renderProviderTabsHtml(loadHiddenProviderTabs(storage)), /data-provider="claude"/);
});

test("Qoder 在新会话选择器和模型目录中可用，隐藏筛选入口不删 Agent", () => {
  assert.match(renderProviderPillsHtml({ selectedProvider: "qoder" }), /data-select-provider="qoder"/);
  assert.deepEqual(resolveModelsForProvider({}, [], "qoder").map((model) => model.id), ["auto", "lite", "performance"]);
  assert.match(renderProviderPillsHtml(), /data-select-provider="grok"/);
});

test("页面勾选处理保存显示偏好，隐藏当前 Agent 时重置筛选，全部显示可恢复", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const change = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("change", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const click = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("click", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const handlers = {};
  const state = { hiddenProviderTabs: [], providerFilter: "qoder", threads: [{ id: "qoder:default:one" }] };
  let saved;
  vm.runInNewContext(change + "\n" + click, { state, $: () => ({ addEventListener: (type, handler) => { handlers[type] = handler; } }),
    saveHiddenProviderTabs: (hidden) => { saved = [...hidden]; },
    setProviderFilter: (selected) => { state.providerFilter = visibleProviderFilter(selected, state.hiddenProviderTabs); },
  });
  handlers.change({ target: { closest: () => ({ dataset: { providerTabVisible: "qoder" }, checked: false }) } });
  assert.deepEqual(saved, ["qoder"]);
  assert.equal(state.providerFilter, "all");
  assert.equal(state.threads.length, 1);
  handlers.click({ target: { closest: () => ({}) } });
  assert.deepEqual(saved, []);
  assert.equal(state.threads.length, 1);
});

test("未保存偏好时按登录态默认隐藏无账号智能体", () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.equal(hasSavedProviderTabsPref(storage), false);
  const hidden = computeDefaultHiddenProviderTabs([
    { provider: "codex", account: { signedIn: true } },
    { provider: "claude", account: { signedIn: false } },
    { provider: "antigravity", account: { signedIn: true } },
    { provider: "grok", authenticated: true },
    { provider: "zcode", authenticated: true, health: { status: "unavailable" } },
  ]);
  assert.deepEqual(hidden, ["claude", "qoder", "zcode"]);
  saveHiddenProviderTabs(hidden, storage);
  assert.equal(hasSavedProviderTabsPref(storage), true);
});

test("传入动态发现的 ACP 智能体列表时自动展示标签并纳入筛选偏好", () => {
  const activeProviders = [
    { id: "codex", label: "Codex" },
    { id: "gemini", label: "Gemini CLI", autoDiscovered: true },
  ];
  const hidden = computeDefaultHiddenProviderTabs([
    { provider: "codex", account: { signedIn: true } },
    { provider: "gemini", installed: true, online: true, autoDiscovered: true },
  ], activeProviders);
  assert.equal(hidden.includes("gemini"), false);
  const tabsHtml = renderProviderTabsHtml(hidden, "all", activeProviders);
  assert.match(tabsHtml, /data-provider="gemini"/);
  const settingsHtml = renderProviderTabsSettingsHtml(hidden, activeProviders);
  assert.match(settingsHtml, /data-provider-tab-visible="gemini"/);
});

test("服务端 settings 支持持久化并规范化 hiddenProviderTabs，且前端勾选同步到 api/settings", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const { join } = await import("node:path");
  const { createThreadMetaStore } = await import("../src/thread-meta-store.mjs");
  const tmpDir = await mkdtemp(join(os.tmpdir(), "ac-provider-tabs-settings-"));
  try {
    const store = createThreadMetaStore({ filePath: join(tmpDir, "thread-meta.json") });
    assert.equal(store.getSettings().hiddenProviderTabs, null);
    const updated = await store.setSettings({ hiddenProviderTabs: ["grok", "all", "grok", "claude"] });
    assert.deepEqual(updated.hiddenProviderTabs, ["grok", "claude"]);

    const reloaded = createThreadMetaStore({ filePath: join(tmpDir, "thread-meta.json") });
    await reloaded.setSettings({});
    assert.deepEqual(reloaded.getSettings().hiddenProviderTabs, ["grok", "claude"]);

    const cleared = await reloaded.setSettings({ hiddenProviderTabs: [] });
    assert.deepEqual(cleared.hiddenProviderTabs, []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const change = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("change", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const click = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("click", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const handlers = {};
  const state = { hiddenProviderTabs: [], providerFilter: "qoder", providers: [] };
  const posted = [];
  vm.runInNewContext(change + "\n" + click, {
    state,
    $: () => ({ addEventListener: (type, handler) => { handlers[type] = handler; } }),
    saveHiddenProviderTabs: () => {},
    setProviderFilter: (selected) => { state.providerFilter = visibleProviderFilter(selected, state.hiddenProviderTabs); },
    apiPost: async (path, body) => { posted.push({ path, body }); return { ok: true }; },
  });
  handlers.change({ target: { closest: () => ({ dataset: { providerTabVisible: "qoder" }, checked: false }) } });
  handlers.click({ target: { closest: () => ({}) } });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { path: "api/settings", body: { hiddenProviderTabs: ["qoder"] } },
    { path: "api/settings", body: { hiddenProviderTabs: [] } },
  ]);
});

test("filterComposerProviders 与 isComposerProfileUsable 仅保留已显示且有可用账号的 Agent", () => {
  const profiles = [
    { provider: "antigravity", id: "desktop", installed: true, online: true, health: { status: "healthy" }, account: { signedIn: true } },
    { provider: "codex", id: "codex", installed: true, online: true, health: { status: "healthy" }, account: { signedIn: true } },
    { provider: "codex", id: "default", installed: true, online: true, health: { status: "unavailable" }, account: { signedIn: true } },
    { provider: "claude", id: "claude-hotmail", installed: true, online: true, authenticated: true, health: { status: "healthy" } },
    { provider: "grok", id: "default", installed: true, online: false, authenticated: false, account: { signedIn: false }, health: { status: "unknown" } },
    { provider: "grok", id: "work", installed: true, online: true, authenticated: true, health: { status: "unavailable" } },
    { provider: "zcode", id: "default", installed: true, online: true, authenticated: true, health: { status: "unknown" } },
    { provider: "kimi", id: "default", installed: true, online: true, health: { status: "unknown" } },
  ];

  assert.equal(isComposerProfileUsable(profiles[0]), true);
  assert.equal(isComposerProfileUsable(profiles[2]), false);
  assert.equal(isComposerProfileUsable(profiles[4]), false);
  assert.equal(isComposerProfileUsable(profiles[5]), false);

  const visibleOrder = ["antigravity", "codex", "claude", "grok", "zcode", "gemini", "kimi", "codebuddy"];
  assert.deepEqual(
    filterComposerProviders(visibleOrder, profiles, ["zcode", "gemini", "kimi", "codebuddy"]),
    ["antigravity", "codex", "claude"],
  );
  assert.deepEqual(
    filterComposerProviders(visibleOrder, profiles, ["gemini", "kimi", "codebuddy"]),
    ["antigravity", "codex", "claude", "zcode"],
  );
});
