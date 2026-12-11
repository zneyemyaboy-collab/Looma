import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, "..", "..");
const DEFAULT_SCRIPT_PATH = resolve(REPO_ROOT, "scripts", "capture-wechat-record.ps1");

const MAX_CAPTURED_FILES = 10;
const MAX_SINGLE_FILE_BYTES = 45 * 1024 * 1024;
const MAX_INBOX_ITEMS = 20;
const CAPTURE_TIMEOUT_MS = 85_000;
const PROGRESS_LINE_PREFIX = "@@PROGRESS@@ ";
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const BATCH_ID_RE = /^[0-9a-zA-Z_-]{10,48}$/;

const DEFAULT_CONFIG = Object.freeze({
  autoWatch: false,
  intervalSec: 45,
  captureScreenshots: true,
  recentCount: 6,
  skipIfUserActiveSec: 15,
});

const WECHAT_HEADER_RE = /^([^\r\n:：]{1,200}?)\s+((?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s+)?\d{1,2}:\d{2}(?::\d{2})?)$/;
const WECHAT_CN_DATE_TAIL_RE = /\s+\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}(?::\d{2})?$/;
const WECHAT_NON_BODY_NEXT_RE = /^(?:聊天记录|【嵌套记录|【\/嵌套记录】|(?:文件|图片|视频|语音|动画表情)(?:\s|$)|未下载(?:\s|$))/;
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

function normalizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const src = raw && typeof raw === "object" ? raw : {};
  const b = base && typeof base === "object" ? base : DEFAULT_CONFIG;
  const intervalRaw = Number(src.intervalSec ?? b.intervalSec ?? 45);
  const recentRaw = Number(src.recentCount ?? b.recentCount ?? 6);
  const idleRaw = Number(src.skipIfUserActiveSec ?? b.skipIfUserActiveSec ?? 15);
  return {
    autoWatch: Boolean(src.autoWatch ?? b.autoWatch ?? false),
    intervalSec: Number.isFinite(intervalRaw) ? Math.max(20, Math.min(300, Math.round(intervalRaw))) : 45,
    captureScreenshots: (src.captureScreenshots ?? b.captureScreenshots ?? true) !== false,
    recentCount: Number.isFinite(recentRaw) ? Math.max(1, Math.min(20, Math.round(recentRaw))) : 6,
    skipIfUserActiveSec: Number.isFinite(idleRaw) ? Math.max(0, Math.min(120, Math.round(idleRaw))) : 15,
  };
}

function computeCaptureSignature({ recordTitle = "", text = "", files = [] }) {
  const h = createHash("sha256");
  h.update(String(recordTitle || "").trim());
  h.update("\0");
  h.update(String(text || "").replace(/\s+/g, " ").trim());
  h.update("\0");
  const fileNames = files
    .filter((f) => f && f.kind !== "screenshot")
    .map((f) => `${f.name}:${f.size || 0}`)
    .sort();
  h.update(fileNames.join("|"));
  return h.digest("hex").slice(0, 24);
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
  const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
  let isWeixin4InlineStream = false;
  for (let i = 1; i < nonEmptyLines.length; i += 1) {
    if (WECHAT_CN_DATE_TAIL_RE.test(nonEmptyLines[i - 1]) && WECHAT_CN_DATE_TAIL_RE.test(nonEmptyLines[i])) {
      isWeixin4InlineStream = true;
      break;
    }
  }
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
    } else if (current.sender) {
      // 严禁丢弃微信 4.2 单行带时间戳的消息正文（如「有答题的页面呀 2026年12月9日 17:37」）
      messages.push({
        sender: "",
        time: current.time,
        body: current.sender,
      });
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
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
      let nextNonEmpty = "";
      for (let j = i + 1; j < lines.length; j += 1) {
        const cand = lines[j].trim();
        if (cand) { nextNonEmpty = cand; break; }
      }
      const headText = hm[1].trim();
      const rawTime = hm[2].trim();
      const time = currentDate && !/\d{4}/.test(rawTime) ? `${currentDate} ${rawTime}` : rawTime;
      const looksLikeInlineMsg = !nextNonEmpty
        || (isWeixin4InlineStream && WECHAT_CN_DATE_TAIL_RE.test(trimmed))
        || WECHAT_HEADER_RE.test(nextNonEmpty)
        || WECHAT_DATE_SEP_RE.test(nextNonEmpty)
        || WECHAT_NON_BODY_NEXT_RE.test(nextNonEmpty)
        || WECHAT_NON_BODY_NEXT_RE.test(headText)
        || !/[\p{L}\p{N}]/u.test(headText)
        || /[，。！？?!,]/.test(headText)
        || headText.length > 18;
      pushCurrent();
      if (looksLikeInlineMsg) {
        messages.push({ sender: "", time, body: headText });
      } else {
        senderSet.add(headText);
        current = { sender: headText, time, lines: [] };
      }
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
  const timedInlineCount = messages.filter((m) => !m.sender && m.time).length;
  const isStructured = structuredMessages.length >= 2 || (structuredMessages.length === 1 && Boolean(structuredMessages[0].time));

  const formatted = isStructured
    ? messages.map((m) => {
      if (!m.sender) return m.time ? `（${m.time}）${m.body}` : m.body;
      const head = m.time ? `**${m.sender}**（${m.time}）` : `**${m.sender}**`;
      return m.body.includes("\n")
        ? `${head}：\n${m.body}`
        : `${head}：${m.body}`;
    }).join("\n\n")
    : (timedInlineCount >= 2
      ? messages.map((m) => (m.time ? `（${m.time}）${m.body}` : m.body)).join("\n")
      : normalized.replace(/\n{3,}/g, "\n\n"));

  return {
    messages,
    senders: [...senderSet],
    mediaMentions,
    formatted,
    messageCount: isStructured ? structuredMessages.length : (timedInlineCount >= 2 ? messages.length : lines.filter((l) => l.trim()).length),
    isStructured: isStructured || timedInlineCount >= 2,
  };
}

function runPowerShellCapture({
  scriptPath,
  mode,
  inboxDir,
  recentCount = 6,
  captureScreenshots = true,
  skipIfUserActiveSec = 0,
  onProgress = () => {},
}) {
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
      "-RecentCount",
      String(recentCount),
    ];
    if (captureScreenshots) args.push("-CaptureScreenshots");
    if (skipIfUserActiveSec > 0) {
      args.push("-SkipIfUserActiveSec", String(skipIfUserActiveSec));
    }
    const child = spawn("powershell.exe", args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let lineBuf = "";
    const payloadLines = [];
    let stderrBuf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      rejectPromise(Object.assign(new Error("电脑微信采集超时（请确认微信未被弹窗阻塞）"), { status: 504 }));
    }, CAPTURE_TIMEOUT_MS);

    const handleLine = (rawLine) => {
      const line = String(rawLine || "").replace(/^\uFEFF/, "").trim();
      if (!line) return;
      if (line.startsWith(PROGRESS_LINE_PREFIX)) {
        try {
          const prog = JSON.parse(line.slice(PROGRESS_LINE_PREFIX.length));
          if (typeof prog?.pct === "number" || prog?.label) {
            onProgress({
              active: true,
              pct: Math.max(0, Math.min(100, Math.round(Number(prog.pct || 0)))),
              label: String(prog.label || "").trim(),
            });
          }
        } catch {}
        return;
      }
      payloadLines.push(line);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        handleLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 4000) stderrBuf += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(Object.assign(new Error(`无法启动微信采集脚本：${err.message}`), { status: 500 }));
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      for (let i = payloadLines.length - 1; i >= 0; i -= 1) {
        const s = payloadLines[i];
        const j = s.indexOf("{");
        if (j < 0) continue;
        try {
          resolvePromise(JSON.parse(s.slice(j)));
          return;
        } catch {}
      }
      const detail = String(stderrBuf || payloadLines.join(" ") || "采集脚本无输出").trim().slice(0, 260);
      rejectPromise(Object.assign(new Error(`电脑微信采集失败：${detail}`), { status: 500 }));
    });
  });
}

export class WeChatImportService {
  #dataDir;
  #scriptPath;
  #platform;
  #onNewItem;
  #onProgress;
  #config = { ...DEFAULT_CONFIG };
  #items = [];
  #lastSeenSignature = "";
  #lastPollAt = "";
  #lastPollNote = "";
  #timer = null;
  #closed = false;
  #inFlight = null;

  constructor({
    dataDir,
    scriptPath = DEFAULT_SCRIPT_PATH,
    platform = process.platform,
    onNewItem = () => {},
    onProgress = () => {},
  } = {}) {
    this.#dataDir = String(dataDir || "").trim();
    this.#scriptPath = scriptPath;
    this.#platform = platform;
    this.#onNewItem = onNewItem;
    this.#onProgress = onProgress;
  }

  getInboxRoot() {
    return resolve(this.#dataDir, "wechat-inbox");
  }

  #stateFilePath() {
    return resolve(this.getInboxRoot(), "state.json");
  }

  async load() {
    try {
      const raw = await readFile(this.#stateFilePath(), "utf8");
      const parsed = JSON.parse(raw);
      this.#config = normalizeConfig(parsed?.config, DEFAULT_CONFIG);
      this.#items = Array.isArray(parsed?.items) ? parsed.items.slice(0, MAX_INBOX_ITEMS) : [];
      this.#lastSeenSignature = String(parsed?.lastSeenSignature || "").trim();
    } catch {
      this.#config = { ...DEFAULT_CONFIG };
      this.#items = [];
      this.#lastSeenSignature = "";
    }
    this.#syncWatchTimer();
  }

  async #saveState() {
    const root = this.getInboxRoot();
    await mkdir(root, { recursive: true });
    const target = this.#stateFilePath();
    const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
    const body = JSON.stringify({
      config: this.#config,
      lastSeenSignature: this.#lastSeenSignature,
      items: this.#items.slice(0, MAX_INBOX_ITEMS),
    }, null, 2);
    await writeFile(tmp, body, "utf8");
    await rename(tmp, target);
  }

  getPublicConfig() {
    return {
      ...this.#config,
      lastPollAt: this.#lastPollAt,
      lastPollNote: this.#lastPollNote,
      unreadCount: this.#items.filter((it) => !it.imported).length,
    };
  }

  listItems() {
    return this.#items.slice(0, MAX_INBOX_ITEMS);
  }

  async updateConfig(patch = {}) {
    const prevWatch = this.#config.autoWatch;
    this.#config = normalizeConfig(patch, this.#config);
    if (!prevWatch && this.#config.autoWatch) {
      this.#lastPollNote = "已开启自动监听，将在电脑空闲时轮询「文件传输助手」";
    } else if (prevWatch && !this.#config.autoWatch) {
      this.#lastPollNote = "已关闭自动监听（仍可随时点按钮一键抓取）";
    }
    await this.#saveState();
    this.#syncWatchTimer();
    return this.getPublicConfig();
  }

  async ackInbox({ action = "imported", id = "" } = {}) {
    const cleanId = String(id || "").trim();
    if (action === "clear") {
      this.#items = [];
    } else if (action === "delete" && cleanId) {
      this.#items = this.#items.filter((it) => it.id !== cleanId);
    } else if (cleanId) {
      for (const it of this.#items) {
        if (it.id === cleanId) it.imported = true;
      }
    }
    await this.#saveState();
    return {
      ok: true,
      config: this.getPublicConfig(),
      items: this.listItems(),
    };
  }

  async resolveInboxFile(batchId = "", fileName = "") {
    const cleanBatch = String(batchId || "").trim();
    const cleanName = basename(String(fileName || "").trim());
    if (!BATCH_ID_RE.test(cleanBatch) || !cleanName || cleanName === "." || cleanName === "..") {
      throw Object.assign(new Error("无效的微信暂存文件参数"), { status: 400 });
    }
    const root = resolve(this.getInboxRoot());
    const full = resolve(root, cleanBatch, cleanName);
    if (!full.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`)) {
      throw Object.assign(new Error("禁止越界访问暂存目录外文件"), { status: 403 });
    }
    const st = await stat(full).catch(() => null);
    if (!st?.isFile()) {
      throw Object.assign(new Error("暂存文件不存在或已清理"), { status: 404 });
    }
    return { path: full, name: cleanName, size: st.size };
  }

  #syncWatchTimer() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#closed || !this.#config.autoWatch || this.#platform !== "win32") return;
    const ms = this.#config.intervalSec * 1000;
    this.#timer = setInterval(() => {
      if (this.#inFlight || this.#closed) return;
      void this.captureFromDesktop({
        mode: "transfer",
        captureScreenshots: this.#config.captureScreenshots,
        recentCount: this.#config.recentCount,
        skipIfUserActiveSec: this.#config.skipIfUserActiveSec,
        fromWatcher: true,
      }).catch((err) => {
        this.#lastPollAt = new Date().toISOString();
        this.#lastPollNote = `轮询异常：${String(err?.message || "").slice(0, 80)}`;
      });
    }, ms);
    if (typeof this.#timer.unref === "function") {
      this.#timer.unref();
    }
  }

  close() {
    this.#closed = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async captureFromDesktop({
    mode = "transfer",
    captureScreenshots,
    recentCount,
    skipIfUserActiveSec = 0,
    fromWatcher = false,
  } = {}) {
    if (this.#inFlight) {
      if (fromWatcher) return { ok: true, skipped: true, skipReason: "busy" };
      return this.#inFlight;
    }
    const job = this.#runCapture({
      mode,
      captureScreenshots: captureScreenshots !== undefined ? Boolean(captureScreenshots) : this.#config.captureScreenshots,
      recentCount: Number.isFinite(Number(recentCount)) ? Number(recentCount) : this.#config.recentCount,
      skipIfUserActiveSec: Math.max(0, Number(skipIfUserActiveSec || 0)),
      fromWatcher: Boolean(fromWatcher),
    });
    this.#inFlight = job;
    try {
      return await job;
    } finally {
      if (this.#inFlight === job) this.#inFlight = null;
    }
  }

  async #runCapture({ mode, captureScreenshots, recentCount, skipIfUserActiveSec, fromWatcher }) {
    if (this.#platform !== "win32") {
      throw Object.assign(new Error("电脑微信合规采集当前仅支持 Windows 桌面端"), { status: 400 });
    }
    const cleanMode = "transfer";
    const batchId = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}_${randomUUID().slice(0, 4)}`;
    const batchDir = resolve(this.getInboxRoot(), batchId);
    await mkdir(batchDir, { recursive: true });

    const emitProg = (prog) => {
      if (fromWatcher) return;
      try { this.#onProgress({ ...prog, mode: cleanMode, at: Date.now() }); } catch {}
    };
    emitProg({ active: true, pct: 6, label: "正在启动「文件传输助手」采集…" });
    let raw;
    try {
      raw = await runPowerShellCapture({
        scriptPath: this.#scriptPath,
        mode: cleanMode,
        inboxDir: batchDir,
        recentCount,
        captureScreenshots,
        skipIfUserActiveSec,
        onProgress: emitProg,
      });
    } catch (err) {
      emitProg({ active: false, pct: 0, label: err.message || "采集失败", error: true });
      throw err;
    }
    emitProg({ active: true, pct: 96, label: "正在整理聊天文本与附件…" });

    this.#lastPollAt = new Date().toISOString();
    if (raw?.skipped) {
      this.#lastPollNote = "检测到你正在使用电脑，本轮自动轮询已避让";
      return { ok: true, skipped: true, skipReason: String(raw.skipReason || "skipped") };
    }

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
      const kind = item?.kind === "screenshot" ? "screenshot" : "file";
      const isImage = kind === "screenshot" || IMAGE_EXT_RE.test(fileName);
      stagedFiles.push({
        path: finalPath,
        batchId,
        name: fileName,
        size: st.size,
        sizeLabel: formatByteSize(st.size),
        kind,
        isImage,
        previewUrl: `/api/wechat/file?batch=${encodeURIComponent(batchId)}&name=${encodeURIComponent(fileName)}`,
      });
    }

    const rawText = String(raw?.text || "").trim();
    const recordTitle = String(raw?.recordTitle || "").trim();
    const parsed = parseWeChatChatText(rawText);
    const hasContent = Boolean(rawText || stagedFiles.length);
    const signature = hasContent ? computeCaptureSignature({ recordTitle, text: rawText, files: stagedFiles }) : "";

    const entry = {
      id: `wx_${randomUUID().slice(0, 10)}`,
      signature,
      ok: Boolean(raw?.ok || hasContent),
      mode: cleanMode,
      sourceWindow: String(raw?.sourceWindow || "").trim(),
      recordTitle,
      isMergedRecord: Boolean(raw?.isMergedRecord),
      text: rawText,
      formattedText: parsed.formatted,
      senders: parsed.senders,
      mediaMentions: parsed.mediaMentions,
      messageCount: parsed.messageCount,
      isStructured: parsed.isStructured,
      files: stagedFiles,
      inboxDir: stagedFiles.length ? batchDir : "",
      warning: String(raw?.warning || "").trim(),
      capturedAt: this.#lastPollAt,
      createdAtMs: Date.now(),
      imported: !fromWatcher,
    };

    if (fromWatcher) {
      if (!hasContent) {
        this.#lastPollNote = entry.warning ? entry.warning.slice(0, 64) : "文件传输助手暂无新内容";
        return entry;
      }
      if (!this.#lastSeenSignature) {
        this.#lastSeenSignature = signature;
        this.#lastPollNote = "已建立基线，等待你转发下一条新需求";
        await this.#saveState();
        return { ...entry, seeded: true };
      }
      if (signature === this.#lastSeenSignature) {
        this.#lastPollNote = "监听正常，暂无新消息";
        return { ...entry, unchanged: true };
      }
      this.#lastSeenSignature = signature;
      this.#items = [entry, ...this.#items.filter((it) => it.signature !== signature)].slice(0, MAX_INBOX_ITEMS);
      this.#lastPollNote = `已自动抓回：${recordTitle || entry.sourceWindow || "新消息"}`;
      await this.#saveState();
      this.#onNewItem(entry);
      return { ...entry, isNew: true };
    }

    if (hasContent) {
      this.#lastSeenSignature = signature;
      this.#items = [entry, ...this.#items.filter((it) => it.signature !== signature)].slice(0, MAX_INBOX_ITEMS);
      this.#lastPollNote = `手动抓回：${recordTitle || entry.sourceWindow || "新内容"}`;
      await this.#saveState();
    } else if (entry.warning) {
      this.#lastPollNote = entry.warning.slice(0, 64);
    }

    emitProg({ active: false, pct: 100, label: hasContent ? "抓取完成" : "未获取到新内容" });
    return {
      ...entry,
      config: this.getPublicConfig(),
      items: this.listItems(),
    };
  }
}
