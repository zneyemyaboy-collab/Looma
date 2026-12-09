import { execFile } from "node:child_process";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, "..", "..");
const DEFAULT_SCRIPT_PATH = resolve(REPO_ROOT, "scripts", "capture-wechat-record.ps1");

const MAX_CAPTURED_FILES = 10;
const MAX_SINGLE_FILE_BYTES = 45 * 1024 * 1024;
const CAPTURE_TIMEOUT_MS = 18_000;

const WECHAT_HEADER_RE = /^([^\r\n:：]{1,42})\s+((?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s+)?\d{1,2}:\d{2}(?::\d{2})?)$/;
const WECHAT_COLON_HEADER_RE = /^([^\r\n:：]{1,36})[：:]\s*$/;
const WECHAT_DATE_SEP_RE = /^[—\-–=_]{2,}\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?.*\s*[—\-–=_]{0,}$/;
const WECHAT_MEDIA_TAG_RE = /\[(?:图片|文件|视频|语音|动画表情|链接|聊天记录|位置|小程序|音乐)(?:[^\]]{0,80})\]/g;

function sanitizeFileName(rawName, fallback = "wechat-file") {
  const cleaned = basename(String(rawName || "").trim())
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.slice(0, 140);
}

export function formatByteSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseWeChatChatText(rawText = "") {
  const normalized = String(rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!normalized) {
    return {
      messages: [],
      senders: [],
      mediaMentions: [],
      formatted: "",
      messageCount: 0,
      isStructured: false,
    };
  }

  const lines = normalized.split("\n");
  const messages = [];
  const senderSet = new Set();
  const mediaMentions = [];
  let current = null;
  let currentDate = "";

  const pushCurrent = () => {
    if (!current) return;
    const body = current.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body) {
      messages.push({
        sender: current.sender,
        time: current.time,
        body,
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      if (current && current.lines.length && current.lines[current.lines.length - 1] !== "") {
        current.lines.push("");
      }
      continue;
    }

    const mediaMatches = trimmed.match(WECHAT_MEDIA_TAG_RE);
    if (mediaMatches) {
      for (const tag of mediaMatches) mediaMentions.push(tag);
    }

    if (WECHAT_DATE_SEP_RE.test(trimmed)) {
      currentDate = trimmed.replace(/^[—\-–=_\s]+|[—\-–=_\s]+$/g, "");
      continue;
    }

    const hm = trimmed.match(WECHAT_HEADER_RE);
    if (hm) {
      pushCurrent();
      const sender = hm[1].trim();
      const rawTime = hm[2].trim();
      const time = currentDate && !/\d{4}/.test(rawTime) ? `${currentDate} ${rawTime}` : rawTime;
      senderSet.add(sender);
      current = { sender, time, lines: [] };
      continue;
    }

    const cm = trimmed.match(WECHAT_COLON_HEADER_RE);
    if (cm && cm[1].length <= 24 && !/^(?:时间|地点|主题|要求|备注|说明|附件|链接|总结|结论|引用|方式[一二三四五\d])$/.test(cm[1].trim())) {
      pushCurrent();
      const sender = cm[1].trim();
      senderSet.add(sender);
      current = { sender, time: currentDate, lines: [] };
      continue;
    }

    if (!current) {
      current = { sender: "", time: "", lines: [trimmed] };
    } else {
      current.lines.push(trimmed);
    }
  }
  pushCurrent();

  const structuredMessages = messages.filter((m) => m.sender);
  const isStructured = structuredMessages.length >= 2 || (structuredMessages.length === 1 && Boolean(structuredMessages[0].time));

  const formatted = isStructured
    ? messages.map((m) => {
      if (!m.sender) return m.body;
      const head = m.time ? `**${m.sender}**（${m.time}）` : `**${m.sender}**`;
      return m.body.includes("\n")
        ? `${head}：\n${m.body}`
        : `${head}：${m.body}`;
    }).join("\n\n")
    : normalized.replace(/\n{3,}/g, "\n\n");

  return {
    messages,
    senders: [...senderSet],
    mediaMentions,
    formatted,
    messageCount: isStructured ? structuredMessages.length : lines.filter((l) => l.trim()).length,
    isStructured,
  };
}

function runPowerShellCapture({ scriptPath, mode, inboxDir }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const args = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-STA",
      "-File",
      scriptPath,
      "-Mode",
      mode,
      "-InboxDir",
      inboxDir,
    ];
    execFile(
      "powershell.exe",
      args,
      {
        windowsHide: true,
        timeout: CAPTURE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const cleanOut = String(stdout || "").replace(/^\uFEFF/, "").trim();
        const jsonStart = cleanOut.indexOf("{");
        if (jsonStart >= 0) {
          try {
            const parsed = JSON.parse(cleanOut.slice(jsonStart));
            resolvePromise(parsed);
            return;
          } catch {
            // Fall through to error branch below.
          }
        }
        const detail = String(stderr || err?.message || cleanOut || "采集脚本无输出").trim().slice(0, 260);
        rejectPromise(Object.assign(new Error(`电脑微信采集失败：${detail}`), { status: 500 }));
      },
    );
  });
}

export class WeChatImportService {
  #dataDir;
  #scriptPath;
  #platform;

  constructor({ dataDir, scriptPath = DEFAULT_SCRIPT_PATH, platform = process.platform } = {}) {
    this.#dataDir = String(dataDir || "").trim();
    this.#scriptPath = scriptPath;
    this.#platform = platform;
  }

  getInboxRoot() {
    return resolve(this.#dataDir, "wechat-inbox");
  }

  async captureFromDesktop({ mode = "window" } = {}) {
    if (this.#platform !== "win32") {
      throw Object.assign(new Error("电脑微信合规采集当前仅支持 Windows 桌面端"), { status: 400 });
    }
    const cleanMode = mode === "clipboard" ? "clipboard" : "window";
    const batchId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const batchDir = resolve(this.getInboxRoot(), batchId);
    await mkdir(batchDir, { recursive: true });

    const raw = await runPowerShellCapture({
      scriptPath: this.#scriptPath,
      mode: cleanMode,
      inboxDir: batchDir,
    });

    const rawFiles = Array.isArray(raw?.files) ? raw.files : [];
    const stagedFiles = [];
    const usedNames = new Set();
    for (const item of rawFiles) {
      if (stagedFiles.length >= MAX_CAPTURED_FILES) break;
      const srcPath = typeof item === "string" ? item : String(item?.path || "").trim();
      if (!srcPath) continue;
      const st = await stat(srcPath).catch(() => null);
      if (!st?.isFile() || st.size <= 0 || st.size > MAX_SINGLE_FILE_BYTES) continue;

      let fileName = sanitizeFileName(item?.name || basename(srcPath), `file-${stagedFiles.length + 1}`);
      if (usedNames.has(fileName.toLowerCase())) {
        const ext = extname(fileName);
        const stem = ext ? fileName.slice(0, -ext.length) : fileName;
        fileName = `${stem}_${stagedFiles.length + 1}${ext}`;
      }
      usedNames.add(fileName.toLowerCase());

      let finalPath = srcPath;
      const normSrc = resolve(srcPath).toLowerCase();
      const normBatch = resolve(batchDir).toLowerCase();
      if (!normSrc.startsWith(normBatch)) {
        finalPath = resolve(batchDir, fileName);
        await copyFile(srcPath, finalPath);
      }
      stagedFiles.push({
        path: finalPath,
        name: fileName,
        size: st.size,
        sizeLabel: formatByteSize(st.size),
      });
    }

    const rawText = String(raw?.text || "").trim();
    const parsed = parseWeChatChatText(rawText);
    return {
      ok: Boolean(raw?.ok || rawText || stagedFiles.length),
      mode: cleanMode,
      sourceWindow: String(raw?.sourceWindow || "").trim(),
      text: rawText,
      formattedText: parsed.formatted,
      senders: parsed.senders,
      mediaMentions: parsed.mediaMentions,
      messageCount: parsed.messageCount,
      isStructured: parsed.isStructured,
      files: stagedFiles,
      inboxDir: stagedFiles.length ? batchDir : "",
      warning: String(raw?.warning || "").trim(),
      capturedAt: new Date().toISOString(),
    };
  }
}
