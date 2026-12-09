import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { resolve } from "node:path";

function loadMobileMarkdownHelpers() {
  const mobileJsPath = resolve(process.cwd(), "public", "mobile.js");
  const src = fs.readFileSync(mobileJsPath, "utf8");
  const start = src.indexOf("function escapeHtml(");
  const end = src.indexOf("function extractUserMessageParts(");
  assert.ok(start >= 0 && end > start, "should locate markdown helpers in mobile.js");

  const snippet = [
    "const MEDIA_EXT_RE = /\\.(?:png|jpe?g|webp|gif|svg|mp4|m4v|webm|mov)$/i;",
    src.slice(start, end),
    "globalThis.__exports = { renderMarkdown, renderInlineMarkdown, splitMdTableCells, parseMdTableAlignments };",
  ].join("\n");

  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(snippet, sandbox);
  return sandbox.__exports;
}

test("mobile renderMarkdown parses GFM tables, hrs, alerts, nested lists, file chips, and collapsible code blocks", () => {
  const { renderMarkdown, splitMdTableCells } = loadMobileMarkdownHelpers();

  const md = [
    "### 1. 线路概览",
    "",
    "- **主通道**：`cloudflared`",
    "  - 协议：`http2`",
    "",
    "---",
    "",
    "参见 [quick-tunnel.mjs](file:///C:/repo/quick-tunnel.mjs#L10-L20) 与 https://example.com/docs。",
    "",
    "| 项 | 值 |",
    "| :--- | ---: |",
    "| 协议 | `http2` |",
    "",
    "| 方案 | 费用 | 稳定性 & 体验 | 前置条件 |",
    "| :--- | :--- | :--- | :--- |",
    "| **方案 A** | 约 ¥10/年 | **最推荐**。电脑重启、宽带重拨、断网恢复后地址永远不变，复用本机 `cloudflared`。 | 有 1 个托管在 Cloudflare 的域名 |",
    "| **方案 B** | 完全免费 | 永久 `ts.net` 域名，无需手机安装客户端，内置一键开启。 | 登录 Tailscale 账号 |",
    "",
    "> [!TIP]",
    "> 优先选方案 A 或 B。",
    "",
    "- [x] 表格渲染",
    "- [ ] 手机刷新验证",
    "",
    "```js",
    ...Array.from({ length: 20 }, (_, i) => `const n${i + 1} = ${i + 1};`),
    "```",
  ].join("\n");

  const html = renderMarkdown(md, { isStreaming: false });

  assert.ok(html.includes("<h3>1. 线路概览</h3>"), "heading rendered");
  assert.ok(html.includes('<hr class="md-hr" />'), "horizontal rule rendered");
  assert.ok(!html.includes("<p>---</p>"), "no raw hr text");
  assert.ok(!html.includes("| :--- |"), "no raw table separator");
  assert.ok(html.includes('<span class="md-file-chip">'), "local file link rendered as file chip");
  assert.ok(html.includes('href="https://example.com/docs"'), "bare https link auto-linked");
  assert.ok(html.includes('<div class="md-table-card">'), "2-col table stays compact table view");
  assert.ok(html.includes('<div class="md-table-card is-wide is-card-view">'), "4-col comparison table defaults to card view");
  assert.ok(html.includes('data-label="稳定性 &amp; 体验"'), "card view labels populated");
  assert.ok(html.includes("<ul><li><strong>主通道</strong>") && html.includes("<ul><li>协议："), "nested list preserved");
  assert.ok(html.includes('<div class="md-alert is-tip">'), "GitHub alert rendered");
  assert.ok(html.includes('class="md-task-list"'), "task list rendered");
  assert.ok(html.includes("is-collapsible is-collapsed"), "long code block auto-collapsed");

  assert.deepEqual(
    Array.from(splitMdTableCells("| `a | b` | c \\| d |")),
    ["`a | b`", "c | d"],
  );
});

test("mobile renderMarkdown handles streaming fences, internal citation tags, identifiers, and XSS safely", () => {
  const { renderMarkdown } = loadMobileMarkdownHelpers();

  const streamingCode = renderMarkdown("输出中：\n```py\nprint(1)\n", { isStreaming: true });
  assert.ok(streamingCode.includes('<div class="code-block"'), "unclosed streaming fence rendered");
  assert.ok(!streamingCode.includes("is-collapsed"), "streaming code block not collapsed prematurely");
  assert.ok(!streamingCode.includes("```"), "no raw backticks");

  const streamingCite = renderMarkdown("结果正常<oai-mem-citation><rollout_ids>abc", { isStreaming: true });
  assert.ok(!streamingCite.includes("oai-mem-citation"), "incomplete oai tag stripped");

  const xss = renderMarkdown("<img src=x onerror=alert(1)> [click](javascript:alert(1))");
  assert.ok(!xss.includes("<img"), "html escaped");
  assert.ok(!xss.includes("javascript:"), "javascript scheme blocked");

  const ident = renderMarkdown("字段 my_var_name 不斜体，_强调_ 才斜体，~~删除线~~ 生效。");
  assert.ok(ident.includes("my_var_name"), "snake_case preserved");
  assert.ok(ident.includes("<em>强调</em>"), "italic works");
  assert.ok(ident.includes("<del>删除线</del>"), "strikethrough works");
});
