import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import {
  annotateThreadTraceMedia,
  compactThreadProcessItems,
  offloadOversizedThreadInlineImages,
} from "../src/provider-hub.mjs";
import { readLargeThreadPreview } from "../src/providers/codex-large-preview.mjs";
import { parseAntigravityTranscript } from "../src/providers/antigravity-history.mjs";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, "base64");

test("offloadOversizedThreadInlineImages + annotateThreadTraceMedia unpacks cua_repl JSON screenshots, imageGeneration, imageView, and command/reasoning videos", async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), "cantor-trace-media-"));
  const cacheDir = join(tmpDir, "cache");
  const wsDir = join(tmpDir, "workspace");
  await mkdir(wsDir, { recursive: true });
  await mkdir(join(wsDir, "node_modules", "pkg"), { recursive: true });

  const shotPath = join(wsDir, "frontend-shot.png");
  const videoPath = join(wsDir, "interaction-demo.mp4");
  const genSavedPath = join(wsDir, "gen-emblem.png");
  const viewPath = join(tmpDir, "temp-review.png");
  const noiseIconPath = join(wsDir, "favicon.png");
  const nodeModImgPath = join(wsDir, "node_modules", "pkg", "banner.png");

  await writeFile(shotPath, TINY_PNG_BUF);
  await writeFile(videoPath, Buffer.from("00000018667479706d703432", "hex"));
  await writeFile(genSavedPath, TINY_PNG_BUF);
  await writeFile(viewPath, TINY_PNG_BUF);
  await writeFile(noiseIconPath, TINY_PNG_BUF);
  await writeFile(nodeModImgPath, TINY_PNG_BUF);

  try {
    const rawThread = {
      id: "codex:default:test-trace-media",
      cwd: wsDir,
      turns: [{
        id: "turn-1",
        status: "completed",
        items: [
          {
            type: "reasoning",
            id: "r-1",
            summary: [],
            content: [`Checking rendered UI at \`${shotPath}\` and recording \`${videoPath}\`, ignoring nonexistent \`${join(wsDir, "missing.png")}\` and \`${noiseIconPath}\` and \`${nodeModImgPath}\`.`],
          },
          {
            type: "mcpToolCall",
            id: "call-js-1",
            tool: "js",
            status: "completed",
            arguments: { title: "捕获前端页面截图" },
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  content: [{
                    type: "image",
                    mimeType: "image/png",
                    data: TINY_PNG_B64,
                  }],
                }),
              }],
            },
          },
          {
            type: "imageGeneration",
            id: "img-gen-1",
            status: "completed",
            savedPath: genSavedPath,
            revisedPrompt: "Warm ivory minimal emblem",
            result: TINY_PNG_B64.repeat(20),
          },
          {
            type: "imageGeneration",
            id: "img-gen-fallback",
            status: "completed",
            savedPath: join(wsDir, "deleted-gen.png"),
            result: TINY_PNG_B64,
          },
          {
            type: "imageView",
            id: "img-view-1",
            status: "completed",
            path: `file:///${viewPath.replace(/\\/g, "/")}`,
          },
          {
            type: "mcpToolCall",
            id: "read-code-1",
            tool: "read_file",
            status: "completed",
            arguments: { Path: join(wsDir, "README.md") },
            result: {
              content: [{ type: "text", text: `README mentions ${shotPath} in docs` }],
            },
          },
        ],
      }],
    };

    const offloaded = await offloadOversizedThreadInlineImages(rawThread, {
      cacheDir,
      threadKey: rawThread.id,
    });
    const annotated = await annotateThreadTraceMedia(offloaded, { cwd: wsDir });
    const items = annotated.turns[0].items;

    // 1. Reasoning extracts existing image + video, ignores missing / favicon / node_modules
    const reasoningMedia = items[0].media || [];
    assert.deepEqual(
      reasoningMedia.map((m) => ({ kind: m.kind, name: m.name })),
      [
        { kind: "image", name: "frontend-shot.png" },
        { kind: "video", name: "interaction-demo.mp4" },
      ],
    );

    // 2. cua_repl js JSON-wrapped screenshot was offloaded to localImage and annotated with media
    assert.equal(items[1].result.content[0].type, "localImage");
    assert.equal(items[1].media?.length, 1);
    assert.equal(items[1].media[0].kind, "image");
    assert.equal(items[1].media[0].path, items[1].result.content[0].path);
    assert.equal(items[1].media[0].caption, "捕获前端页面截图");

    // 3. imageGeneration with existing savedPath stripped huge base64 result and kept savedPath + media
    assert.equal(items[2].result, undefined);
    assert.equal(items[2].savedPath, genSavedPath);
    assert.equal(items[2].media?.length, 1);
    assert.equal(items[2].media[0].path, genSavedPath);

    // 4. imageGeneration whose savedPath was deleted recovered image from base64 result into cache dir
    assert.equal(items[3].result, undefined);
    assert.ok(items[3].savedPath.startsWith(cacheDir));
    assert.equal(items[3].media?.length, 1);
    assert.equal(items[3].media[0].path, items[3].savedPath);

    // 5. imageView decoded file:/// URI and verified disk file
    assert.equal(items[4].media?.length, 1);
    assert.equal(items[4].media[0].path, viewPath);

    // 6. read_file prose mention did NOT emit spurious media
    assert.equal(items[5].media, undefined);

    // 7. compactThreadProcessItems preserves collapsed trace media inside processSummary and keeps imageGeneration/imageView intact
    const compacted = compactThreadProcessItems(annotated, { minItemsToCompact: 1, minBytesToCompact: 1 });
    const summaryItem = compacted.turns[0].items.find((it) => it.type === "processSummary");
    assert.ok(summaryItem, "expected processSummary item");
    assert.equal(summaryItem.media?.length, 3, "processSummary should retain media from collapsed reasoning + js tool call");
    const totalRetainedMedia = compacted.turns[0].items.reduce((acc, it) => acc + (Array.isArray(it.media) ? it.media.length : 0), 0);
    assert.equal(totalRetainedMedia, 6, "all 6 trace media items remain intact across summary + imageGeneration/imageView");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("readLargeThreadPreview preserves ImageGeneration, ImageView, and cua_repl JSON screenshot result", async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), "cantor-large-preview-"));
  const rolloutPath = join(tmpDir, "rollout-test.jsonl");
  const savedPng = join(tmpDir, "gen.png");
  const viewPng = join(tmpDir, "review.png");
  await writeFile(savedPng, TINY_PNG_BUF);
  await writeFile(viewPng, TINY_PNG_BUF);

  const lines = [
    JSON.stringify({
      timestamp: "2026-12-11T18:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1", started_at: 1797012000 },
    }),
    JSON.stringify({
      timestamp: "2026-12-11T18:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: {
          type: "Extension",
          kind: "image_gen.generation",
          id: "exec-img-1",
          status: "completed",
          revisedPrompt: "Test prompt",
          savedPath: savedPng,
          result: TINY_PNG_B64,
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-11T18:00:02.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: {
          type: "ImageView",
          id: "exec-view-1",
          path: viewPng,
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-11T18:00:03.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: {
          type: "McpToolCall",
          id: "call-shot-1",
          tool: "js",
          status: "completed",
          arguments: { title: "前端页面截图" },
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({ content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_B64 }] }),
            }],
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-11T18:00:04.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "turn-1", completed_at: 1797012004 },
    }),
  ];
  await writeFile(rolloutPath, `${lines.join("\n")}\n`, "utf8");

  try {
    const preview = await readLargeThreadPreview(rolloutPath, { limit: 10 });
    assert.equal(preview.turns.length, 1);
    const items = preview.turns[0].items;
    assert.equal(items.length, 3);
    assert.equal(items[0].type, "imageGeneration");
    assert.equal(items[0].savedPath, savedPng);
    assert.equal(items[0].result, undefined);
    assert.equal(items[1].type, "imageView");
    assert.equal(items[1].path, viewPng);
    assert.equal(items[2].type, "mcpToolCall");
    assert.equal(items[2].result?.content?.[0]?.type, "image");
    assert.ok(items[2].result?.content?.[0]?.url?.startsWith("data:image/png;base64,"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseAntigravityTranscript preserves step.media and tool output media paths beyond 500 chars", () => {
  const longPrefix = "x".repeat(620);
  const videoPath = "C:\\Users\\demo\\project\\preview.mp4";
  const shotPath = "C:\\Users\\demo\\project\\step-shot.png";
  const lines = [
    JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "帮我做前端并验证效果",
      created_at: "2026-12-11T18:00:00Z",
    }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "先用浏览器检查页面交互效果",
      media: [{ uri: shotPath, mimeType: "image/png" }],
      tool_calls: [{ id: "tc-1", name: "invoke_subagent", args: { Role: "Browser Verifier" } }],
      created_at: "2026-12-11T18:00:02Z",
    }),
    JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      content: `${longPrefix}\nRecorded verification video at ${videoPath}`,
      created_at: "2026-12-11T18:00:08Z",
    }),
  ];

  const parsed = parseAntigravityTranscript(lines, { rawId: "conv-media-test", detail: "auto" });
  assert.equal(parsed.turns.length, 1);
  const items = parsed.turns[0].items;
  const reasoning = items.find((it) => it.type === "reasoning");
  const tool = items.find((it) => it.type === "mcpToolCall");
  assert.equal(reasoning?.media?.[0]?.path, shotPath);
  assert.equal(reasoning?.media?.[0]?.kind, "image");
  assert.equal(tool?.media?.[0]?.path, videoPath);
  assert.equal(tool?.media?.[0]?.kind, "video");
});

test("mobile.js Claude trace media rendering surfaces unique thinking images/videos and deduplicates against final answer", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const src = await readFile(resolve(process.cwd(), "public", "mobile.js"), "utf8");

  // Verify Claude trace media helpers and surface/inline rendering hooks exist and stay well-formed
  assert.match(src, /function extractVisualMediaFromTraceItem\(/);
  assert.match(src, /function collectTurnAgentVisualKeys\(/);
  assert.match(src, /function renderClaudeTraceMediaBlockHtml\(/);
  assert.match(src, /class="cc-thought-media"/);
  assert.doesNotMatch(src, /思考过程画面/);
  assert.doesNotMatch(src, /画面预览/);
  const traceBlockMatch = src.match(/function renderClaudeTraceMediaBlockHtml\([\s\S]*?\n\}/);
  assert.ok(traceBlockMatch, "renderClaudeTraceMediaBlockHtml should exist");
  assert.doesNotMatch(traceBlockMatch[0], /media-footer|media-dl-btn/);
  assert.match(src, /class="cc-trace-inline-media"/);
  assert.match(src, /lastLiveThoughtMediaHtml/);

  // Verify CSS defines matching Claude hairline border & compact grid rules
  const css = await readFile(resolve(process.cwd(), "public", "mobile.css"), "utf8");
  assert.match(css, /\.cc-thought-media\s*\{/);
  assert.match(css, /\.media-stack\.is-trace-surface/);
  assert.match(css, /\.media-stack\.is-trace-inline/);
});
