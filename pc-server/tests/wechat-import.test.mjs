import assert from "node:assert/strict";
import test from "node:test";
import { formatByteSize, parseWeChatChatText } from "../src/wechat-import-service.mjs";

test("parseWeChatChatText parses multi-sender WeChat transcripts with dates and media mentions", () => {
  const sample = [
    "———— 2026-12-09 ————",
    "张老师 14:20",
    "麻烦把这节课做成 20 页英语课件，绘本水彩风",
    "[图片]",
    "张老师 14:21:05",
    "附件在下面，周五前定稿",
    "[文件] 教学设计初稿.docx",
    "助教小李 14:23",
    "收到，我再补两张学生作文扫描件",
  ].join("\n");

  const parsed = parseWeChatChatText(sample);
  assert.equal(parsed.isStructured, true);
  assert.equal(parsed.messageCount, 3);
  assert.deepEqual(parsed.senders, ["张老师", "助教小李"]);
  assert.equal(parsed.mediaMentions.length, 2);
  assert.match(parsed.formatted, /\*\*张老师\*\*（2026-12-09 14:20）/);
  assert.match(parsed.formatted, /\*\*助教小李\*\*（2026-12-09 14:23）：收到/);
});

test("parseWeChatChatText leaves unstructured plain notes intact", () => {
  const sample = "主题：新能源科普\n页数：15页\n要求：字体放大，不要塑料感";
  const parsed = parseWeChatChatText(sample);
  assert.equal(parsed.isStructured, false);
  assert.equal(parsed.messageCount, 3);
  assert.equal(parsed.formatted, sample);
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(2 * 1024 * 1024), "2.0 MB");
});
