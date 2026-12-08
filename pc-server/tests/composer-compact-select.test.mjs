import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { extractSelectDescriptor, renderCustomSelectMenuHtml, renderCustomSelectTriggerInnerHtml } from "../public/custom-select.js";
import {
  ensurePreferredModelInList,
  pickDefaultModelForProvider,
  resolveAntigravityModelSelection,
} from "../public/instance-switcher.js";

test("composer compact labels preserve selected values and full dropdown information", () => {
  for (const [id, value, full, compact] of [
    ["permissionSelect", "turbo", "Turbo（自动批准）", "Turbo"],
    ["permissionSelect", "workspace", "工作区读写", "工作区"],
    ["modelSelect", "gemini-4-carbon-high", "Gemini 4 Carbon (High)", "Carbon H"],
    ["modelSelect", "gemini-4-hydrogen", "Gemini 4 Hydrogen", "Hydrogen"],
    ["modelSelect", "gemini-4-argon", "Gemini 4 Argon", "Argon"],
    ["modelSelect", "claude-opus-5-5", "Claude Opus 5.5", "Opus 5.5"],
    ["effortSelect", "high", "高思考", "高思考"],
  ]) {
    const descriptor = extractSelectDescriptor({ id, value, options: [{ value, textContent: full }] });
    assert.equal(descriptor.value, value);
    assert.equal(descriptor.selectedLabel, full);
    assert.equal(descriptor.triggerLabel, compact);
    assert.ok(renderCustomSelectTriggerInnerHtml(descriptor).includes(`>${compact}<`));
    assert.ok(renderCustomSelectMenuHtml(descriptor).includes(full));
  }

  assert.deepEqual(resolveAntigravityModelSelection("gemini-4-hydrogen-medium"), {
    baseModel: "gemini-4-hydrogen",
    effort: "medium",
  });
  const mergedAgyModels = [
    { id: "gemini-pro-orchestrator", model: "gemini-pro-orchestrator", baseModel: "gemini-pro-orchestrator", provider: "antigravity" },
    { id: "gemini-4-hydrogen", model: "gemini-4-hydrogen", baseModel: "gemini-4-hydrogen", provider: "antigravity" },
  ];
  const dedupedList = ensurePreferredModelInList(mergedAgyModels, "antigravity", "gemini-4-hydrogen-medium");
  assert.equal(dedupedList.length, 2);
  assert.equal(pickDefaultModelForProvider(dedupedList, "antigravity", "gemini-4-hydrogen-medium")?.id, "gemini-4-hydrogen");
});

test("composer profile trigger uses account label while menu retains health and quota details", () => {
  const descriptor = extractSelectDescriptor({
    id: "composerProfileSelect",
    value: "work",
    options: [{ value: "work", textContent: "Codex · guuguo自用 · alice@qq.com · 可用 · 周95%", dataset: { compactLabel: "guuguo自用" } }],
  });
  assert.equal(descriptor.triggerLabel, "guuguo自用");
  const trigger = renderCustomSelectTriggerInnerHtml(descriptor);
  assert.match(trigger, /guuguo自用/);
  assert.doesNotMatch(trigger, /Codex|qq.com|周95%/);
  assert.match(renderCustomSelectMenuHtml(descriptor), /Codex · guuguo自用 · alice@qq.com · 可用 · 周95%/);
});

test("continue modal selects use field variant with provider icon, full labels, and dialog top-layer wiring", async () => {
  const agentDesc = extractSelectDescriptor({
    id: "continueAgentSelect",
    value: "codex:work",
    options: [
      { value: "codex:work", textContent: "Codex · Work", selected: true },
      { value: "", textContent: "暂无已安装的 Agent", selected: false },
    ],
  });
  assert.equal(agentDesc.variant, "field");
  assert.match(agentDesc.leadingHtml, /ac-provider-icon is-codex/);
  const agentTriggerHtml = renderCustomSelectTriggerInnerHtml(agentDesc);
  assert.match(agentTriggerHtml, /ac-provider-icon is-codex/);
  assert.match(agentTriggerHtml, /Codex · Work/);

  const agentMenuHtml = renderCustomSelectMenuHtml(agentDesc);
  assert.match(agentMenuHtml, /data-ac-option-value="codex:work"[^>]*>[\s\S]*ac-provider-icon is-codex/);

  const emptyAgentDesc = extractSelectDescriptor({
    id: "continueAgentSelect",
    value: "",
    options: [{ value: "", textContent: "暂无已安装的 Agent", selected: true }],
  });
  assert.equal(emptyAgentDesc.variant, "field");
  assert.equal(emptyAgentDesc.leadingHtml, "");
  assert.doesNotMatch(renderCustomSelectTriggerInnerHtml(emptyAgentDesc), /ac-provider-icon/);

  const modelDesc = extractSelectDescriptor({
    id: "continueModelSelect",
    value: "gemini-4-carbon-high",
    options: [{ value: "gemini-4-carbon-high", textContent: "Gemini 4 Carbon (High)", selected: true }],
  });
  assert.equal(modelDesc.variant, "field");
  assert.equal(modelDesc.triggerLabel, "Gemini 4 Carbon (High)");
  assert.ok(renderCustomSelectTriggerInnerHtml(modelDesc).includes(">Gemini 4 Carbon (High)<"));

  const effortDesc = extractSelectDescriptor({
    id: "continueEffortSelect",
    disabled: true,
    value: "",
    options: [{ value: "", textContent: "默认强度", selected: true }],
  });
  assert.equal(effortDesc.variant, "field");
  assert.equal(effortDesc.disabled, true);
  assert.ok(renderCustomSelectTriggerInnerHtml(effortDesc).includes(">默认强度<"));

  const [indexHtml, appJs, appCss, customSelectJs] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/app.css", import.meta.url), "utf8"),
    readFile(new URL("../public/custom-select.js", import.meta.url), "utf8"),
  ]);

  assert.match(indexHtml, /<div class="field"><span>Agent · 账号实例<\/span><select id="continueAgentSelect"/);
  assert.match(indexHtml, /<div class="field"><span>模型<\/span><select id="continueModelSelect"/);
  assert.match(indexHtml, /<div class="field"><span>思考强度<\/span><select id="continueEffortSelect"/);

  const initMatch = appJs.match(/initComposerCustomSelects\(\[([\s\S]*?)\]\)/);
  assert.ok(initMatch?.[1], "app.js should invoke initComposerCustomSelects");
  for (const id of ["continueAgentSelect", "continueModelSelect", "continueEffortSelect"]) {
    assert.ok(initMatch[1].includes(`"${id}"`), `initComposerCustomSelects missing ${id}`);
  }

  assert.match(customSelectJs, /closest\?\.\("dialog\[open\]"\)/);
  assert.match(appCss, /select\.is-custom-enhanced[\s\S]*?display:\s*none\s*!important;/);
  assert.match(appCss, /\.ac-select-trigger\.is-variant-field\s*\{/);
});
