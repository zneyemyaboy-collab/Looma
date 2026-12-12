import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { MemoryVault, defaultVaultPath, formatMemoryBriefForPrompt, resolveVaultPath } from "./memory-vault.mjs";
import { TaskStore } from "./task-store.mjs";
import os from "node:os";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import {
  formatCompositeThreadId,
  formatProfileKey,
  getProviderLabel,
  parseCompositeThreadId,
  PROVIDER_LABELS,
  PROVIDERS,
  registerDynamicProvider,
} from "./composite-id.mjs";
import {
  ALLOWED_PREVIEW_IMAGE_MIMES,
  findWorkspaceFileByBasename,
  hasValidImageMagic,
  isBlockedPreviewFile,
  splitFilePathAndAnchor,
} from "./file-preview.mjs";
import { createGoalController, GOAL_COMPLETE_MARKER } from "./goal-controller.mjs";
import { createInflightTurnStore, inflightTurnsPath } from "./inflight-turns.mjs";
import { ExecutionStats } from "./execution-stats.mjs";
import { ForkStore, buildForkContextPrompt, stripForkContextPrefix } from "./fork-store.mjs";
import { createManagedProfile, deleteManagedProfile } from "./managed-profiles.mjs";
import { isInternalSubagentThread, isInternalVoiceCallThread } from "./thread-access.mjs";
import { defaultDataDir } from "./instance-identity.mjs";
import { discoverAutoAcpSpecs } from "./providers/generic-acp-catalog.mjs";
import { GenericAcpProvider } from "./providers/generic-acp-provider.mjs";
import { CliMaintenanceManager } from "./providers/cli-maintenance.mjs";
import { QoderProvider } from "./providers/qoder-provider.mjs";
import { ZCodeProvider } from "./providers/zcode-provider.mjs";
import { isTurboPermissionMode, normalizePermissionMode } from "./permissions.mjs";
import { isSubpathOrEqual, isUserHomePath, resolveUserHome } from "./platform.mjs";
import { readClaudeDesktopSessionsMeta } from "./providers/profile-discovery.mjs";
import {
  classifyProfileError,
  isCodexOfficialClientError,
  isIgnorableTurnError,
  isTurnTimeoutError,
  normalizeProfileHealth,
  sortProfilesByHealth,
} from "./profile-health.mjs";
import {
  computeMultiProfileSignature,
  isAutoAliasUpgradeCandidate,
  resolveAutoProfileAliases,
  suggestFallbackDistinctAliases,
} from "./profile-auto-alias.mjs";
import { createQueuedTurnQueue, queuedTurnsPath } from "./queued-turns.mjs";
import { SearchIndexService, splitSearchTerms } from "./search-index.mjs";
import { createThreadMetaStore, normalizeProjectCwd, threadMetaPath } from "./thread-meta-store.mjs";
import { cleanFollowUpNote } from "./thread-followup.mjs";
import { DEFAULT_THREAD_TOOL_TEXT_CHARS, stripPromptNoise, truncateToolTextForRead } from "./thread-display.mjs";
import { stripCodexAgentInternalTags } from "./codex-input-clean.mjs";
import {
  isCanonicalDomainTitle,
  resolveEffectiveTitleMeta,
  stripForkAndContinueWrappers,
  validateAgentBaseTitle,
} from "./thread-title-policy.mjs";
import { goalStatePath } from "./goal-controller.mjs";
import { AntigravityProvider } from "./providers/antigravity-provider.mjs";
import { ClaudeProvider } from "./providers/claude-provider.mjs";
import { CodexProvider } from "./providers/codex-provider.mjs";
import { recoverCodexImagePreview } from "./providers/codex-image-preview.mjs";
import { GrokProvider } from "./providers/grok-provider.mjs";
import { QuotaService } from "./quota-service.mjs";
import { AgentTelemetryService } from "./telemetry-service.mjs";
import { isRecoverableToolExecutionError } from "./tool-errors.mjs";
import { isInternalAssistantThread } from "./assistant-signals.mjs";

function sanitizeUploadedFilename(rawName = "") {
  const baseOnly = String(rawName || "").trim().split(/[\\/]/).pop() || "";
  const sanitized = baseOnly
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*#%]/g, "_")
    .replace(/^\.+/, (dots) => dots.replace(/\./g, "_"))
    .trim()
    .replace(/[.\s]+$/g, "");
  let ext = extname(sanitized);
  let stem = ext ? sanitized.slice(0, -ext.length) : sanitized;
  if (Buffer.byteLength(ext, "utf8") > 24) {
    stem = sanitized;
    ext = "";
  }
  let safeStem = stem.replace(/[.\s]+$/g, "").trim() || "pasted-file";
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(safeStem)) {
    safeStem = `_${safeStem}`;
  }
  const maxStemBytes = Math.max(16, 180 - Buffer.byteLength(ext, "utf8"));
  if (Buffer.byteLength(safeStem, "utf8") > maxStemBytes) {
    let acc = "";
    let bytes = 0;
    for (const ch of safeStem) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (bytes + chBytes > maxStemBytes) break;
      acc += ch;
      bytes += chBytes;
    }
    safeStem = acc.replace(/[.\s]+$/g, "") || "pasted-file";
  }
  return `${safeStem}${ext}`;
}

async function pruneUploadsDir(uploadsRoot, {
  maxBatches = 40,
  maxTotalBytes = 200 * 1024 * 1024,
  maxAgeMs = 14 * 24 * 3600 * 1000,
  keepBatchName = "",
} = {}) {
  const entries = await readdir(uploadsRoot, { withFileTypes: true }).catch(() => []);
  const batches = [];
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = resolve(uploadsRoot, entry.name);
    const dirStat = await stat(dirPath).catch(() => null);
    if (!dirStat) continue;
    let sizeBytes = 0;
    const files = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile()) continue;
      const fst = await stat(resolve(dirPath, f.name)).catch(() => null);
      if (fst?.isFile()) sizeBytes += fst.size;
    }
    batches.push({ name: entry.name, dirPath, mtimeMs: dirStat.mtimeMs, sizeBytes });
  }
  const survivors = [];
  let totalBytes = 0;
  for (const batch of batches) {
    if (batch.name !== keepBatchName && now - batch.mtimeMs > maxAgeMs) {
      await rm(batch.dirPath, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    survivors.push(batch);
    totalBytes += batch.sizeBytes;
  }
  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingCount = survivors.length;
  for (const batch of survivors) {
    if (remainingCount <= maxBatches && totalBytes <= maxTotalBytes) break;
    if (batch.name === keepBatchName) continue;
    await rm(batch.dirPath, { recursive: true, force: true }).catch(() => {});
    remainingCount -= 1;
    totalBytes = Math.max(0, totalBytes - batch.sizeBytes);
  }
}

function extractLastAgentMessageFromCodexParams(params) {
  if (typeof params?.turn?.lastAgentMessage === "string") {
    return stripCodexAgentInternalTags(params.turn.lastAgentMessage, { allowIncomplete: false });
  }
  const items = Array.isArray(params?.turn?.items) ? params.turn.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.type === "agentMessage" && items[i].text) {
      return stripCodexAgentInternalTags(items[i].text, { allowIncomplete: false });
    }
  }
  return "";
}

const DEFAULT_SSE_INLINE_DATA_CHARS = 24 * 1024;
const DEFAULT_THREAD_SINGLE_IMAGE_CHARS = 2_200_000;
const DEFAULT_THREAD_TOTAL_IMAGE_CHARS = 4_200_000;
const MAX_PREVIEW_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_OUTPUT_FILE_BYTES = 250 * 1024 * 1024;

function extractFileRefsFromMarkdownText(text = "") {
  const refs = [];
  const raw = String(text || "");
  if (!raw) return refs;

  const linkRe = /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:\([^()\n]*\)|(?!\]\()[^()\n])+?))(?:\s+"[^"\n]*")?\s*\)/g;
  let m;
  while ((m = linkRe.exec(raw)) !== null) {
    const target = String(m[1] || m[2] || "").trim();
    if (target && !/^(?:https?:|mailto:|data:|#)/i.test(target)) {
      refs.push(target);
    }
  }

  const fileUriWithExtRe = /\bfile:\/\/\/[^\r\n"'<>|*?)）\]】，。；！？、]+?\.(?:7z|[A-Za-z][A-Za-z0-9_-]{0,11})(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?(?=$|[\s)）\]】"'>，。；！？、,;])/gi;
  while ((m = fileUriWithExtRe.exec(raw)) !== null) {
    refs.push(m[0]);
  }

  const fileUriRe = /\bfile:\/\/\/[^\s)）\]】"'>]+/gi;
  while ((m = fileUriRe.exec(raw)) !== null) {
    refs.push(m[0]);
  }

  const uploadNoteRe = /\[附件(?:文件|视频|音频|图片)?\]\s+.+?\([^)\n]+\)\s*->\s*([^\r\n]+)/g;
  while ((m = uploadNoteRe.exec(raw)) !== null) {
    const target = String(m[1] || "").trim();
    if (target) refs.push(target);
  }

  const codeRe = /`([^`\n]{2,400})`/g;
  while ((m = codeRe.exec(raw)) !== null) {
    const inner = String(m[1] || "").trim();
    if (!inner || /[;&|><$]/.test(inner)) continue;
    const isAbsWithExt = /^(?:\\\\\?\\)?(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var)\/).+\.[a-z0-9][a-z0-9_-]{0,11}(?:[:#].*)?$/i.test(inner);
    const isMediaPath = /\.(?:png|jpe?g|webp|gif|svg|mp4|m4v|webm|mov|mp3|wav|m4a|ogg|flac|aac)(?:[:#].*)?$/i.test(inner);
    if (!isMediaPath && !isAbsWithExt && /\s/.test(inner)) continue;
    if (inner.includes("/") || inner.includes("\\") || /\.[a-z0-9][a-z0-9_-]{0,11}(?:[:#].*)?$/i.test(inner)) {
      refs.push(inner);
    }
  }

  const bareLocalFileRe = /(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var)\/)[^\s`"'<>|*?)）\]】，。；！？、,;]+?\.[a-z0-9][a-z0-9_-]{0,11}\b/gi;
  while ((m = bareLocalFileRe.exec(raw)) !== null) {
    refs.push(m[0].trim());
  }
  return refs;
}

export function summarizeQueuedTurnEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const rawImages = Array.isArray(entry.images) ? entry.images : [];
  const cleanImages = rawImages
    .filter(Boolean)
    .map((img, idx) => ({
      name: (typeof img === "object" && img.name) ? String(img.name) : `图片${idx + 1}`,
      omitted: true,
    }));
  const source = entry.source || "control";
  const summary = {
    id: entry.id,
    threadId: entry.threadId,
    createdAt: entry.createdAt,
    text: String(entry.text || ""),
    model: entry.model || "",
    effort: entry.effort || "",
    permissionMode: entry.permissionMode || (source === "control" ? "workspace" : ""),
    goalMode: Boolean(entry.goalMode),
    imageCount: cleanImages.length,
    images: cleanImages,
    source,
    sourceLabel: entry.sourceLabel || "控制端队列",
    canCancel: entry.canCancel !== undefined ? Boolean(entry.canCancel) : source === "control",
  };
  if (entry.position !== undefined) summary.position = entry.position;
  const blockedReason = String(entry.lastRetryError || entry.blockedReason || "").trim();
  if (blockedReason) summary.blockedReason = blockedReason;
  return summary;
}

function mergeQueuedTurnLists(nativeItems = [], controlItems = []) {
  const merged = [
    ...(Array.isArray(nativeItems) ? nativeItems : []).map((item) => summarizeQueuedTurnEntry({
      ...item,
      source: item.source || "native",
      canCancel: false,
    })),
    ...(Array.isArray(controlItems) ? controlItems : []).map((item) => summarizeQueuedTurnEntry({
      ...item,
      source: item.source || "control",
      sourceLabel: item.sourceLabel || (item.source === "resume" ? "断点优先恢复" : "控制端队列"),
      canCancel: true,
    })),
  ];
  return merged.map((item, idx) => ({ ...item, position: idx + 1 }));
}

function inlineImagePayloadString(part) {
  if (!part || typeof part !== "object") return "";
  if (typeof part.url === "string" && /^data:image\//i.test(part.url)) return part.url;
  if (typeof part.image_url === "string" && /^data:image\//i.test(part.image_url)) return part.image_url;
  if (typeof part.image_url?.url === "string" && /^data:image\//i.test(part.image_url.url)) return part.image_url.url;
  if (typeof part.data === "string" && /^data:image\//i.test(part.data)) return part.data;
  return "";
}

function truncateSseText(str, maxChars) {
  if (typeof str !== "string" || str.length <= maxChars) return str;
  const cleaned = str.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{256,}/gi, "[图片Base64已省略]");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}…[已省略 ${cleaned.length - maxChars} 字符]`;
}

function sanitizeImagePartForSse(part, maxInlineDataChars) {
  if (!part || typeof part !== "object") return part;
  const inlineUrl = inlineImagePayloadString(part);
  if (inlineUrl && inlineUrl.length > maxInlineDataChars) {
    return { type: "image", path: "[图片] 附件图片" };
  }
  if (part.source?.type === "base64" && typeof part.source.data === "string" && part.source.data.length > maxInlineDataChars) {
    return { type: "image", path: "[图片] 附件图片" };
  }
  if ((part.type === "image" || part.type === "input_image" || part.type === "image_url")
    && typeof part.data === "string" && part.data.length > maxInlineDataChars) {
    return { type: "image", path: "[图片] 附件图片" };
  }
  return part;
}

function sanitizePartListForSse(parts, maxInlineDataChars, { truncateText = false } = {}) {
  if (!Array.isArray(parts) || !parts.length) return parts;
  let contentChanged = false;
  const mapped = parts.map((part) => {
    const cleanImg = sanitizeImagePartForSse(part, maxInlineDataChars);
    if (cleanImg !== part) {
      contentChanged = true;
      return cleanImg;
    }
    if (truncateText && part && typeof part === "object") {
      if (typeof part.text === "string" && part.text.length > maxInlineDataChars) {
        contentChanged = true;
        return { ...part, text: truncateSseText(part.text, maxInlineDataChars) };
      }
      if (typeof part.content === "string" && part.content.length > maxInlineDataChars) {
        contentChanged = true;
        return { ...part, content: truncateSseText(part.content, maxInlineDataChars) };
      }
    }
    return part;
  });
  return contentChanged ? mapped : parts;
}

function sanitizeItemForSse(item, maxInlineDataChars) {
  if (!item || typeof item !== "object") return item;
  const directClean = sanitizeImagePartForSse(item, maxInlineDataChars);
  if (directClean !== item) return directClean;

  const isAgentMsg = item.type === "agentMessage";
  let next = null;
  const ensureCopy = () => {
    if (!next) next = { ...item };
    return next;
  };

  if (Array.isArray(item.content)) {
    const mapped = sanitizePartListForSse(item.content, maxInlineDataChars, { truncateText: !isAgentMsg });
    if (mapped !== item.content) {
      ensureCopy().content = mapped;
    }
  } else if (!isAgentMsg && typeof item.content === "string" && item.content.length > maxInlineDataChars) {
    ensureCopy().content = truncateSseText(item.content, maxInlineDataChars);
  }

  if (item.result && typeof item.result === "object") {
    let nextResult = null;
    const ensureResult = () => {
      if (!nextResult) nextResult = { ...item.result };
      return nextResult;
    };
    if (Array.isArray(item.result.content)) {
      const mappedRes = sanitizePartListForSse(item.result.content, maxInlineDataChars, { truncateText: !isAgentMsg });
      if (mappedRes !== item.result.content) {
        ensureResult().content = mappedRes;
      }
    }
    if (!isAgentMsg && typeof item.result.output === "string" && item.result.output.length > maxInlineDataChars) {
      ensureResult().output = truncateSseText(item.result.output, maxInlineDataChars);
    }
    if (nextResult) {
      ensureCopy().result = nextResult;
    }
  }

  if (!isAgentMsg && typeof item.aggregatedOutput === "string" && item.aggregatedOutput.length > maxInlineDataChars) {
    ensureCopy().aggregatedOutput = truncateSseText(item.aggregatedOutput, maxInlineDataChars);
  }
  if (!isAgentMsg && typeof item.output === "string" && item.output.length > maxInlineDataChars) {
    ensureCopy().output = truncateSseText(item.output, maxInlineDataChars);
  }

  return next || item;
}

function sanitizeItemsListForSse(items, maxInlineDataChars) {
  if (!Array.isArray(items) || !items.length) return items;
  let changed = false;
  const next = items.map((item) => {
    const clean = sanitizeItemForSse(item, maxInlineDataChars);
    if (clean !== item) changed = true;
    return clean;
  });
  return changed ? next : items;
}

export function sanitizeEventForSse(event, data, { maxInlineDataChars = DEFAULT_SSE_INLINE_DATA_CHARS } = {}) {
  if (!data || typeof data !== "object") return data;
  if (event === "queued_turn_event") {
    return {
      ...data,
      entry: summarizeQueuedTurnEntry(data.entry),
      queuedTurns: Array.isArray(data.queuedTurns) ? data.queuedTurns.map(summarizeQueuedTurnEntry) : [],
    };
  }
  if (event !== "provider_event") return data;

  let next = null;
  const ensureCopy = () => {
    if (!next) next = { ...data };
    return next;
  };

  if (data.type === "acp_tool_update" && data.update && typeof data.update === "object") {
    const u = data.update;
    const rawStatus = u.status !== undefined && u.status !== null ? String(u.status) : "";
    ensureCopy().update = {
      ...(u.sessionUpdate ? { sessionUpdate: u.sessionUpdate } : {}),
      ...(u.toolCallId ? { toolCallId: u.toolCallId } : {}),
      ...(u.id ? { id: u.id } : {}),
      ...(u.title ? { title: u.title } : {}),
      ...(u.kind ? { kind: u.kind } : {}),
      ...(rawStatus ? { status: rawStatus.length > 600 ? `${rawStatus.slice(0, 600)}…` : rawStatus } : {}),
    };
  }
  if (data.type === "tool_result" && data.toolResult && typeof data.toolResult === "object") {
    const cleanResult = sanitizeItemForSse(data.toolResult, maxInlineDataChars);
    if (cleanResult !== data.toolResult) {
      ensureCopy().toolResult = cleanResult;
    }
  }
  if (
    data.type === "tool_use"
    && data.toolUse
    && typeof data.toolUse === "object"
    && data.toolUse.input
    && typeof data.toolUse.input === "object"
    && !Array.isArray(data.toolUse.input)
  ) {
    let inputChanged = false;
    const nextInput = { ...data.toolUse.input };
    for (const [k, v] of Object.entries(nextInput)) {
      if (typeof v === "string" && v.length > maxInlineDataChars) {
        nextInput[k] = truncateSseText(v, maxInlineDataChars);
        inputChanged = true;
      }
    }
    if (inputChanged) {
      ensureCopy().toolUse = { ...data.toolUse, input: nextInput };
    }
  }

  if (data.turn && Array.isArray(data.turn.items)) {
    const cleanItems = sanitizeItemsListForSse(data.turn.items, maxInlineDataChars);
    if (cleanItems !== data.turn.items) {
      ensureCopy().turn = { ...data.turn, items: cleanItems };
    }
  }
  if (Array.isArray(data.items)) {
    const cleanItems = sanitizeItemsListForSse(data.items, maxInlineDataChars);
    if (cleanItems !== data.items) {
      ensureCopy().items = cleanItems;
    }
  }
  if (data.item) {
    const cleanItem = sanitizeItemForSse(data.item, maxInlineDataChars);
    if (cleanItem !== data.item) {
      ensureCopy().item = cleanItem;
    }
  }
  if (data.params && typeof data.params === "object") {
    let nextParams = null;
    const ensureParams = () => {
      if (!nextParams) nextParams = { ...data.params };
      return nextParams;
    };
    if (data.params.turn && Array.isArray(data.params.turn.items)) {
      const cleanItems = sanitizeItemsListForSse(data.params.turn.items, maxInlineDataChars);
      if (cleanItems !== data.params.turn.items) {
        ensureParams().turn = { ...data.params.turn, items: cleanItems };
      }
    }
    if (data.params.item) {
      const cleanItem = sanitizeItemForSse(data.params.item, maxInlineDataChars);
      if (cleanItem !== data.params.item) {
        ensureParams().item = cleanItem;
      }
    }
    if (data.params.msg && Array.isArray(data.params.msg.images)) {
      const hasLargeImg = data.params.msg.images.some(
        (img) => typeof img === "string" && img.length > maxInlineDataChars,
      );
      if (hasLargeImg) {
        ensureParams().msg = {
          ...data.params.msg,
          images: data.params.msg.images.map((img) => (
            typeof img === "string" && img.length > maxInlineDataChars ? "[图片]" : img
          )),
        };
      }
    }
    if (nextParams) {
      ensureCopy().params = nextParams;
    }
  }
  return next || data;
}

function inlinePartPayloadLength(part) {
  if (!part || typeof part !== "object") return 0;
  const inlineUrl = inlineImagePayloadString(part);
  if (inlineUrl) return inlineUrl.length;
  if (part.source?.type === "base64" && typeof part.source.data === "string") {
    return part.source.data.length;
  }
  if ((part.type === "image" || part.type === "input_image" || part.type === "image_url")
    && typeof part.data === "string") {
    return part.data.length;
  }
  return 0;
}

const DEFAULT_INLINE_IMAGE_OFFLOAD_MIN_CHARS = 16 * 1024;
const TOOL_INLINE_IMAGE_OFFLOAD_MIN_CHARS = 64;
const INLINE_IMAGE_EXT_BY_SUBTYPE = {
  png: ".png",
  jpg: ".jpg",
  jpeg: ".jpg",
  webp: ".webp",
  gif: ".gif",
};
const TRACE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const TRACE_VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|mov|mkv|avi)$/i;
const TRACE_MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|m4v|webm|mov|mkv|avi)$/i;
const TRACE_NOISE_MEDIA_NAME_RE = /^(?:favicon(?:\.[^.]+)?|icon-\d+x?\d*\.png|apple-touch-icon[^.]*\.png|logo(?:[-_]\d+)?\.png)$/i;
const TRACE_NOISE_MEDIA_DIR_RE = /(?:^|[\\/])(?:node_modules|\.git|__pycache__)[\\/]/i;
const TRACE_READ_ONLY_TOOL_RE = /^(?:read_file|view_file|read|grep(?:_search)?|glob|search(?:_web)?|find.*|list_dir|ls|mcp_agy-fast_.*)$/i;

function detectImageExtFromMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "";
  for (const ext of [".png", ".jpg", ".webp", ".gif"]) {
    if (hasValidImageMagic(buf, ext)) return ext;
  }
  return "";
}

function isMediaOutputExt(ext = "") {
  return TRACE_MEDIA_EXT_RE.test(`x${String(ext || "").toLowerCase()}`);
}

function extractInlineImageForOffload(part) {
  if (!part || typeof part !== "object") return null;
  const rawUrl = (typeof part.url === "string" && part.url)
    || (typeof part.image_url === "string" && part.image_url)
    || (typeof part.image_url?.url === "string" && part.image_url.url)
    || (typeof part.data === "string" && /^data:image\//i.test(part.data) ? part.data : "");
  if (rawUrl) {
    const match = rawUrl.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) return null;
    const ext = INLINE_IMAGE_EXT_BY_SUBTYPE[match[1].toLowerCase()];
    if (!ext) return null;
    return { ext, base64: match[2], payloadLen: rawUrl.length };
  }
  if (part.source?.type === "base64" && typeof part.source.data === "string") {
    const media = String(part.source.media_type || "").match(/^image\/(png|jpe?g|webp|gif)$/i);
    const ext = media ? INLINE_IMAGE_EXT_BY_SUBTYPE[media[1].toLowerCase()] : "";
    if (!ext) return null;
    return { ext, base64: part.source.data, payloadLen: part.source.data.length };
  }
  if ((part.type === "image" || part.type === "input_image") && typeof part.data === "string" && part.data.length >= 64) {
    const mimeRaw = String(part.mimeType || part.mime_type || "");
    const media = mimeRaw.match(/^image\/(png|jpe?g|webp|gif)$/i);
    const ext = media ? INLINE_IMAGE_EXT_BY_SUBTYPE[media[1].toLowerCase()] : "";
    return { ext, base64: part.data, payloadLen: part.data.length };
  }
  return null;
}

function extractEmbeddedJsonPartsForOffload(part) {
  if (!part || part.type !== "text" || typeof part.text !== "string") return null;
  const raw = part.text.trim();
  if (raw.length < 64 || !raw.includes('"image"') || !(raw.startsWith("{") || raw.startsWith("["))) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed?.content)
    ? parsed.content
    : (Array.isArray(parsed) ? parsed : (parsed?.type === "image" ? [parsed] : []));
  if (!list.length) return null;
  const hasImage = list.some((entry) => entry && typeof entry === "object" && extractInlineImageForOffload(entry));
  if (!hasImage) return null;
  return list;
}

/**
 * Persist large inline data:image/* attachments under a per-thread preview cache
 * and replace them with localImage refs so initial /api/thread reads stay tiny and lazy-load thumbnails.
 */
export async function offloadOversizedThreadInlineImages(thread, {
  cacheDir = "",
  threadKey = "",
  minDataUrlChars = DEFAULT_INLINE_IMAGE_OFFLOAD_MIN_CHARS,
  maxSingleDataUrlChars = DEFAULT_THREAD_SINGLE_IMAGE_CHARS,
} = {}) {
  if (!thread || typeof thread !== "object" || !cacheDir || !Array.isArray(thread.turns) || !thread.turns.length) {
    return thread;
  }
  const scopeHash = createHash("sha256")
    .update(String(threadKey || thread.id || "thread"))
    .digest("hex")
    .slice(0, 16);
  const threadDir = resolve(cacheDir, "inline", scopeHash);
  let dirReady = false;

  const persistBase64Image = async (base64, hintExt = "") => {
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length || bytes.length > MAX_PREVIEW_IMAGE_BYTES) return "";
    const ext = hintExt || detectImageExtFromMagic(bytes.subarray(0, 12));
    if (!ext || !hasValidImageMagic(bytes.subarray(0, 12), ext)) return "";
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
    const filePath = resolve(threadDir, `inline-${digest}${ext}`);
    const exists = await stat(filePath).then((st) => st.isFile()).catch(() => false);
    if (!exists) {
      if (!dirReady) {
        await mkdir(threadDir, { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      await writeFile(filePath, bytes, { mode: 0o600 });
    }
    return filePath;
  };

  const offloadPartArray = async (parts, { isToolResult = false } = {}) => {
    if (!Array.isArray(parts) || !parts.length) return { changed: false, parts };
    let changed = false;
    const nextParts = [];
    const effectiveMinChars = isToolResult ? Math.min(minDataUrlChars, TOOL_INLINE_IMAGE_OFFLOAD_MIN_CHARS) : minDataUrlChars;
    for (let idx = 0; idx < parts.length; idx += 1) {
      const part = parts[idx];
      if (isToolResult) {
        const embeddedList = extractEmbeddedJsonPartsForOffload(part);
        if (embeddedList) {
          let replacedAny = false;
          for (const sub of embeddedList) {
            const subCand = extractInlineImageForOffload(sub);
            if (subCand && subCand.payloadLen >= effectiveMinChars && subCand.payloadLen <= maxSingleDataUrlChars) {
              const filePath = await persistBase64Image(subCand.base64, subCand.ext);
              if (filePath) {
                nextParts.push({
                  type: "localImage",
                  path: filePath,
                  name: String(sub?.name || "").trim() || "页面截图",
                });
                replacedAny = true;
                continue;
              }
            }
            if (sub?.type === "text" && typeof sub.text === "string" && sub.text.trim()) {
              nextParts.push({ type: "text", text: sub.text });
            }
          }
          if (replacedAny) {
            changed = true;
            continue;
          }
        }
      }
      const candidate = extractInlineImageForOffload(part);
      if (!candidate || candidate.payloadLen < effectiveMinChars || candidate.payloadLen > maxSingleDataUrlChars) {
        nextParts.push(part);
        continue;
      }
      const filePath = await persistBase64Image(candidate.base64, candidate.ext);
      if (!filePath) {
        nextParts.push(part);
        continue;
      }
      nextParts.push({
        type: "localImage",
        path: filePath,
        name: String(part?.name || "").trim() || (isToolResult ? "页面截图" : "图片"),
      });
      changed = true;
    }
    return { changed, parts: changed ? nextParts : parts };
  };

  let turnsChanged = false;
  const nextTurns = [...thread.turns];
  for (let tIdx = 0; tIdx < nextTurns.length; tIdx += 1) {
    const turn = nextTurns[tIdx];
    if (!turn || !Array.isArray(turn.items) || !turn.items.length) continue;
    let itemsChanged = false;
    const nextItems = [...turn.items];
    for (let iIdx = 0; iIdx < nextItems.length; iIdx += 1) {
      const item = nextItems[iIdx];
      if (!item || typeof item !== "object") continue;
      let nextItem = null;
      if (item.type === "imageGeneration" || item.type === "ImageGeneration") {
        let savedPath = String(item.savedPath || item.saved_path || "").trim();
        const savedExists = savedPath
          ? await stat(savedPath).then((st) => st.isFile() && st.size > 0).catch(() => false)
          : false;
        if (!savedExists && typeof item.result === "string" && item.result.length >= 64 && item.result.length <= maxSingleDataUrlChars * 2) {
          const base64Body = item.result.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, "");
          const offloaded = await persistBase64Image(base64Body, "");
          if (offloaded) savedPath = offloaded;
        }
        if (savedPath || typeof item.result === "string") {
          const { result: _dropResult, ...rest } = item;
          nextItem = {
            ...rest,
            type: "imageGeneration",
            ...(savedPath ? { savedPath } : {}),
          };
        }
      }
      if (Array.isArray(item.content)) {
        const res = await offloadPartArray(item.content, { isToolResult: false });
        if (res.changed) {
          nextItem = { ...(nextItem || item), content: res.parts };
        }
      }
      if (item.result && typeof item.result === "object" && Array.isArray(item.result.content)) {
        const res = await offloadPartArray(item.result.content, { isToolResult: true });
        if (res.changed) {
          nextItem = { ...(nextItem || item), result: { ...item.result, content: res.parts } };
        }
      }
      if (nextItem) {
        nextItems[iIdx] = nextItem;
        itemsChanged = true;
      }
    }
    if (itemsChanged) {
      nextTurns[tIdx] = { ...turn, items: nextItems };
      turnsChanged = true;
    }
  }
  return turnsChanged ? { ...thread, turns: nextTurns } : thread;
}

function classifyTraceMediaKind(filePath = "") {
  const clean = String(filePath || "").split(/[?#]/)[0].trim();
  if (TRACE_VIDEO_EXT_RE.test(clean)) return "video";
  if (TRACE_IMAGE_EXT_RE.test(clean)) return "image";
  return "";
}

function isLikelyNoiseTraceMedia(absPath = "", { explicit = false } = {}) {
  if (!absPath) return true;
  if (TRACE_NOISE_MEDIA_DIR_RE.test(absPath)) return true;
  if (!explicit) {
    const base = basename(absPath);
    if (TRACE_NOISE_MEDIA_NAME_RE.test(base)) return true;
  }
  return false;
}

function collectTraceMediaCandidates(item, { cwd = "" } = {}) {
  if (!item || typeof item !== "object") return [];
  const type = String(item.type || "");
  if (type === "userMessage" || type === "agentMessage" || type === "processSummary") return [];

  const candidates = [];
  const seen = new Set();
  const pushRef = (rawRef, { caption = "", explicit = false } = {}) => {
    const str = String(rawRef || "").trim();
    if (!str || str.includes("\0")) return;
    if (/^(?:https?:|data:|mailto:|tel:|javascript:)/i.test(str)) return;
    const { cleanPath } = splitFilePathAndAnchor(str);
    if (!cleanPath) return;
    const kind = classifyTraceMediaKind(cleanPath);
    if (!kind) return;
    const abs = isAbsolute(cleanPath) ? resolve(cleanPath) : (cwd ? resolve(cwd, cleanPath) : "");
    if (!abs) return;
    if (isLikelyNoiseTraceMedia(abs, { explicit })) return;
    if (isBlockedPreviewFile(abs, { allowCodexGenerated: true })) return;
    const key = abs.replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      kind,
      path: abs,
      name: basename(abs),
      ...(caption ? { caption: String(caption).trim().slice(0, 60) } : {}),
    });
  };

  const pushFromText = (rawText, { caption = "" } = {}) => {
    const s = String(rawText || "");
    if (!s || !/\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|m4v|webm|mov|mkv|avi)\b/i.test(s)) return;
    for (const ref of extractFileRefsFromMarkdownText(s)) {
      pushRef(ref, { caption, explicit: false });
    }
  };

  const pushFromPartArray = (parts, { caption = "" } = {}) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "localImage" || part.type === "image" || part.type === "video") {
        const p = part.path || part.uri || "";
        const partLabel = part.name && part.name !== "页面截图" && part.name !== "图片" ? part.name : "";
        if (p) pushRef(p, { caption: caption || partLabel || part.name || "", explicit: true });
      } else if (part.type === "text" && typeof part.text === "string") {
        pushFromText(part.text, { caption });
      }
    }
  };

  // Pre-attached structured media (e.g., Antigravity step.media)
  if (Array.isArray(item.media)) {
    for (const entry of item.media) {
      if (entry?.path) pushRef(entry.path, { caption: entry.caption || "", explicit: true });
    }
  }

  if (type === "imageGeneration" || type === "ImageGeneration") {
    const savedPath = item.savedPath || item.saved_path || "";
    if (savedPath) pushRef(savedPath, { caption: "生成图片", explicit: true });
    return candidates.slice(0, 8);
  }

  if (type === "imageView" || type === "ImageView") {
    const viewPath = item.path || item.file_path || item.filePath || "";
    if (viewPath) pushRef(viewPath, { caption: "画面预览", explicit: true });
    return candidates.slice(0, 8);
  }

  if (type === "reasoning") {
    if (Array.isArray(item.summary)) {
      for (const s of item.summary) pushFromText(s);
    } else if (typeof item.summary === "string") {
      pushFromText(item.summary);
    }
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (typeof part === "string") pushFromText(part);
        else if (part && typeof part === "object") {
          if (part.path) pushRef(part.path, { caption: part.name || "", explicit: true });
          if (typeof part.text === "string") pushFromText(part.text);
        }
      }
    } else if (typeof item.content === "string") {
      pushFromText(item.content);
    }
    if (typeof item.text === "string") pushFromText(item.text);
    return candidates.slice(0, 8);
  }

  if (type === "fileChange" || type === "patch") {
    if (item.path) pushRef(item.path, { explicit: true });
    if (item.filePath) pushRef(item.filePath, { explicit: true });
    if (Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch?.path) pushRef(ch.path, { explicit: true });
        if (ch?.filePath) pushRef(ch.filePath, { explicit: true });
      }
    } else if (item.changes && typeof item.changes === "object") {
      for (const p of Object.keys(item.changes)) pushRef(p, { explicit: true });
    }
    return candidates.slice(0, 8);
  }

  if (type === "commandExecution") {
    pushFromText(item.aggregatedOutput || item.output || "");
    pushFromText(item.command || "");
    return candidates.slice(0, 8);
  }

  if (type === "mcpToolCall" || type === "toolCall" || type === "toolUse") {
    const toolName = String(item.tool || item.name || item.toolName || "").trim();
    const args = item.arguments && typeof item.arguments === "object" ? item.arguments : null;
    const titleHint = typeof args?.title === "string" ? args.title.trim() : "";
    if (Array.isArray(item.result?.content)) {
      const isReadOnly = TRACE_READ_ONLY_TOOL_RE.test(toolName);
      if (isReadOnly) {
        // Only trust structured image/video parts for read-only tools, never prose inside read source files.
        for (const part of item.result.content) {
          if (part && (part.type === "localImage" || part.type === "image" || part.type === "video") && part.path) {
            pushRef(part.path, { caption: part.name || titleHint, explicit: true });
          }
        }
      } else {
        pushFromPartArray(item.result.content, { caption: titleHint });
      }
    } else if (!TRACE_READ_ONLY_TOOL_RE.test(toolName)) {
      if (typeof item.result === "string") pushFromText(item.result, { caption: titleHint });
      else if (typeof item.result?.output === "string") pushFromText(item.result.output, { caption: titleHint });
    }
    if (!TRACE_READ_ONLY_TOOL_RE.test(toolName) && args) {
      for (const k of ["Path", "path", "TargetFile", "AbsolutePath", "File", "file_path", "outputPath", "output_path", "savePath", "savedPath"]) {
        if (typeof args[k] === "string") pushRef(args[k], { caption: titleHint, explicit: true });
      }
    }
    return candidates.slice(0, 8);
  }

  return candidates.slice(0, 8);
}

/**
 * Extract verified existing image/video outputs produced inside thinking / tool trace items
 * so compact mobile payloads and Claude-style trace timelines can sync them reliably.
 */
export async function annotateThreadTraceMedia(thread, { cwd = "" } = {}) {
  if (!thread || typeof thread !== "object" || !Array.isArray(thread.turns) || !thread.turns.length) {
    return thread;
  }
  const effectiveCwd = String(cwd || thread.cwd || "").trim();
  const statCache = new Map();
  const checkFileExists = async (absPath) => {
    const key = absPath.replace(/\\/g, "/").toLowerCase();
    if (statCache.has(key)) return statCache.get(key);
    const ok = await stat(absPath)
      .then((st) => st.isFile() && st.size > 0 && st.size <= MAX_PREVIEW_OUTPUT_FILE_BYTES)
      .catch(() => false);
    statCache.set(key, ok);
    return ok;
  };

  let turnsChanged = false;
  const nextTurns = [...thread.turns];
  const startTurnIdx = Math.max(0, nextTurns.length - 20);
  for (let tIdx = startTurnIdx; tIdx < nextTurns.length; tIdx += 1) {
    const turn = nextTurns[tIdx];
    if (!turn || !Array.isArray(turn.items) || !turn.items.length) continue;
    let itemsChanged = false;
    const nextItems = [...turn.items];
    for (let iIdx = 0; iIdx < nextItems.length; iIdx += 1) {
      const item = nextItems[iIdx];
      const candidates = collectTraceMediaCandidates(item, { cwd: effectiveCwd });
      if (!candidates.length) continue;
      const verified = [];
      for (const cand of candidates) {
        if (await checkFileExists(cand.path)) {
          verified.push(cand);
        }
      }
      if (!verified.length) continue;
      nextItems[iIdx] = { ...item, media: verified };
      itemsChanged = true;
    }
    if (itemsChanged) {
      nextTurns[tIdx] = { ...turn, items: nextItems };
      turnsChanged = true;
    }
  }
  return turnsChanged ? { ...thread, turns: nextTurns } : thread;
}

export function capOversizedThreadInlineImages(thread, {
  maxSingleDataUrlChars = DEFAULT_THREAD_SINGLE_IMAGE_CHARS,
  maxTotalDataUrlChars = DEFAULT_THREAD_TOTAL_IMAGE_CHARS,
} = {}) {
  if (!thread || typeof thread !== "object" || !Array.isArray(thread.turns) || !thread.turns.length) {
    return thread;
  }
  let totalChars = 0;
  let turnsChanged = false;
  const nextTurns = [...thread.turns];

  const capPartArray = (parts) => {
    if (!Array.isArray(parts) || !parts.length) return { changed: false, parts };
    let changed = false;
    const nextParts = [...parts];
    for (let cIdx = nextParts.length - 1; cIdx >= 0; cIdx -= 1) {
      const payloadLen = inlinePartPayloadLength(nextParts[cIdx]);
      if (!payloadLen) continue;
      if (payloadLen > maxSingleDataUrlChars || totalChars + payloadLen > maxTotalDataUrlChars) {
        nextParts[cIdx] = { type: "image", path: "[图片] 历史大图（已省略原图防卡顿）" };
        changed = true;
      } else {
        totalChars += payloadLen;
      }
    }
    return { changed, parts: changed ? nextParts : parts };
  };

  for (let tIdx = nextTurns.length - 1; tIdx >= 0; tIdx -= 1) {
    const turn = nextTurns[tIdx];
    if (!turn || !Array.isArray(turn.items) || !turn.items.length) continue;
    let itemsChanged = false;
    const nextItems = [...turn.items];

    for (let iIdx = nextItems.length - 1; iIdx >= 0; iIdx -= 1) {
      const item = nextItems[iIdx];
      if (!item || typeof item !== "object") continue;

      let nextItem = null;
      if (item.result && typeof item.result === "object" && Array.isArray(item.result.content)) {
        const resCapped = capPartArray(item.result.content);
        if (resCapped.changed) {
          nextItem = { ...item, result: { ...item.result, content: resCapped.parts } };
        }
      }
      if (Array.isArray(item.content)) {
        const contentCapped = capPartArray(item.content);
        if (contentCapped.changed) {
          nextItem = { ...(nextItem || item), content: contentCapped.parts };
        }
      }

      if (nextItem) {
        nextItems[iIdx] = nextItem;
        itemsChanged = true;
      }
    }

    if (itemsChanged) {
      nextTurns[tIdx] = { ...turn, items: nextItems };
      turnsChanged = true;
    }
  }

  return turnsChanged ? { ...thread, turns: nextTurns } : thread;
}

const DEFAULT_THREAD_TOTAL_TOOL_TEXT_CHARS = 384 * 1024;
const DEFAULT_THREAD_OVERFLOW_TOOL_TEXT_CHARS = 240;

/**
 * Cap oversized tool-call payloads on initial/summary thread reads (detail !== "full")
 * so megabyte-scale MCP/command outputs or JSON-wrapped base64 images don't bloat /api/thread.
 */
export function capOversizedThreadToolOutputs(thread, {
  maxToolTextChars = DEFAULT_THREAD_TOOL_TEXT_CHARS,
  maxTotalToolTextChars = DEFAULT_THREAD_TOTAL_TOOL_TEXT_CHARS,
  overflowToolTextChars = DEFAULT_THREAD_OVERFLOW_TOOL_TEXT_CHARS,
} = {}) {
  if (!thread || typeof thread !== "object" || !Array.isArray(thread.turns) || !thread.turns.length) {
    return thread;
  }
  const perItemLimit = Math.max(1, Number(maxToolTextChars) || DEFAULT_THREAD_TOOL_TEXT_CHARS);
  let remainingTotal = Number.isFinite(maxTotalToolTextChars) && maxTotalToolTextChars > 0
    ? Number(maxTotalToolTextChars)
    : Infinity;
  const overflowLimit = Math.min(
    perItemLimit,
    Math.max(1, Number(overflowToolTextChars) || DEFAULT_THREAD_OVERFLOW_TOOL_TEXT_CHARS),
  );

  const capText = (str) => {
    let next = str.length > perItemLimit ? truncateToolTextForRead(str, perItemLimit) : str;
    if (remainingTotal < Infinity) {
      if (next.length <= remainingTotal) {
        remainingTotal -= next.length;
      } else {
        const allow = Math.max(overflowLimit, remainingTotal);
        remainingTotal = 0;
        if (next.length > allow) {
          next = truncateToolTextForRead(next, allow);
        }
      }
    }
    return next;
  };

  let turnsChanged = false;
  const nextTurns = [...thread.turns];
  // Walk newest-to-oldest so recent tool calls keep full previews when total budget runs out.
  for (let tIdx = nextTurns.length - 1; tIdx >= 0; tIdx -= 1) {
    const turn = nextTurns[tIdx];
    if (!turn || !Array.isArray(turn.items) || !turn.items.length) continue;
    let itemsChanged = false;
    const nextItems = [...turn.items];
    for (let iIdx = nextItems.length - 1; iIdx >= 0; iIdx -= 1) {
      const item = nextItems[iIdx];
      if (!item || typeof item !== "object") continue;
      if (item.type !== "mcpToolCall" && item.type !== "commandExecution" && item.type !== "fileChange") {
        continue;
      }
      let nextItem = null;
      const ensureItem = () => {
        if (!nextItem) nextItem = { ...item };
        return nextItem;
      };
      if (typeof item.aggregatedOutput === "string") {
        const capped = capText(item.aggregatedOutput);
        if (capped !== item.aggregatedOutput) ensureItem().aggregatedOutput = capped;
      }
      if (typeof item.output === "string") {
        const capped = capText(item.output);
        if (capped !== item.output) ensureItem().output = capped;
      }
      if (item.result && typeof item.result === "object") {
        let nextResult = null;
        const ensureResult = () => {
          if (!nextResult) nextResult = { ...item.result };
          return nextResult;
        };
        if (typeof item.result.output === "string") {
          const capped = capText(item.result.output);
          if (capped !== item.result.output) ensureResult().output = capped;
        }
        if (Array.isArray(item.result.content)) {
          let contentChanged = false;
          const nextContent = [...item.result.content];
          for (let cIdx = nextContent.length - 1; cIdx >= 0; cIdx -= 1) {
            const part = nextContent[cIdx];
            if (!part || typeof part !== "object") continue;
            let nextPart = null;
            if (typeof part.text === "string") {
              const capped = capText(part.text);
              if (capped !== part.text) nextPart = { ...part, text: capped };
            }
            if (typeof part.content === "string") {
              const capped = capText(part.content);
              if (capped !== part.content) nextPart = { ...(nextPart || part), content: capped };
            }
            if (nextPart) {
              nextContent[cIdx] = nextPart;
              contentChanged = true;
            }
          }
          if (contentChanged) {
            ensureResult().content = nextContent;
          }
        }
        if (nextResult) {
          ensureItem().result = nextResult;
        }
      }
      if (nextItem) {
        nextItems[iIdx] = nextItem;
        itemsChanged = true;
      }
    }
    if (itemsChanged) {
      nextTurns[tIdx] = { ...turn, items: nextItems };
      turnsChanged = true;
    }
  }
  return turnsChanged ? { ...thread, turns: nextTurns } : thread;
}

const PROCESS_READ_TOOL_RE = /^(read_file|view_file|read|list_dir|ls)$/i;
const PROCESS_SEARCH_TOOL_RE = /^(grep(?:_search)?|glob|search(?:_web)?|find.*|semble.*)$/i;
const PROCESS_EDIT_TOOL_RE = /^(edit_file|write_file|write_to_file|replace.*|multi_edit|multi_replace.*|patch)$/i;
const PROCESS_CMD_TOOL_RE = /^(run_command|exec_command|bash|manage_task)$/i;

function unwrapCompactToolText(value) {
  let text = String(value ?? "").trim();
  if (!text) return "";
  for (let i = 0; i < 2; i += 1) {
    if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed === "string") {
          text = parsed.trim();
          continue;
        }
      } catch {
        text = text.slice(1, -1).trim();
        continue;
      }
    }
    break;
  }
  return text.replace(/^File\s+/, "").replace(/^(?:\.\.?[/\\])+/, "").trim();
}

function formatCompactProcessPath(rawPath) {
  const cleaned = unwrapCompactToolText(rawPath).replace(/^file:\/\//i, "").trim();
  if (!cleaned) return "";
  const parts = cleaned.split(/[/\\]+/).filter((seg) => seg && seg !== "." && seg !== "..");
  if (!parts.length) return cleaned;
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0];
}

function shortProcessPathLabel(rawPath) {
  const cleaned = unwrapCompactToolText(rawPath).replace(/^file:\/\//i, "").trim();
  if (!cleaned) return "";
  const parts = cleaned.split(/[/\\]+/).filter((seg) => seg && seg !== "." && seg !== "..");
  return parts.length ? parts[parts.length - 1] : cleaned;
}

function mergeCompactProcessStatus(prevStatus, nextStatus) {
  if (nextStatus === "failed" || nextStatus === "declined" || prevStatus === "failed" || prevStatus === "declined") {
    return "failed";
  }
  if (nextStatus === "inProgress" || nextStatus === "running" || prevStatus === "inProgress" || prevStatus === "running") {
    return "inProgress";
  }
  return nextStatus || prevStatus || "completed";
}

function isRawEchoProcessAgent(item) {
  if (!item || item.type !== "agentMessage") return false;
  if (String(item.id || "").startsWith("agy-gen-")) return true;
  const rawText = String(item.text || "").trim();
  if (item.phase === "commentary" && /^(?:Created At:\s*\d{4}-\d{2}-\d{2}|Completed At:\s*\d{4}-\d{2}-\d{2}|Showing lines \d+-\d+ of \d+|Partial read \(lines|Command exited with code \d+|Made \d+ replacements? in |Wrote \d+ bytes to |Encountered error in (?:tool|step) execution:)/m.test(rawText)) {
    return true;
  }
  if (/^Created At:/i.test(rawText)) {
    const body = rawText.replace(/^(?:(?:Created At|Completed At):[^\n]*(?:\n|$))+/i, "").trim();
    if (/^(?:Encountered error in (?:tool|step) execution:|Showing lines \d+-\d+ of \d+)/i.test(body)) {
      return true;
    }
  }
  return false;
}

function findPrimaryAgentIndexes(items = []) {
  const primary = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const hasQuestions = Array.isArray(item?.questions) && item.questions.length > 0;
    const hasAgentContent = Boolean(String(item?.text || "").trim() || hasQuestions);
    if (
      item?.type === "agentMessage"
      && !isRawEchoProcessAgent(item)
      && (item.phase !== "commentary" || hasQuestions)
      && hasAgentContent
    ) {
      primary.add(i);
    }
  }
  if (primary.size === 0) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      const hasAgentContent = Boolean(
        String(item?.text || "").trim()
        || (Array.isArray(item?.questions) && item.questions.length > 0),
      );
      if (item?.type === "agentMessage" && !isRawEchoProcessAgent(item) && hasAgentContent) {
        primary.add(i);
        break;
      }
    }
  }
  return primary;
}

function isCompactableProcessItem(item, index, primaryAgentIndexes) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "userMessage" || item.type === "processSummary") return false;
  if (item.type === "agentMessage" && primaryAgentIndexes.has(index)) return false;
  if (item.type === "mcpToolCall" && item.tool === "ask_question") return false;
  return (
    item.type === "reasoning"
    || item.type === "commandExecution"
    || item.type === "fileChange"
    || item.type === "mcpToolCall"
    || (item.type === "agentMessage" && String(item.text || "").trim())
  );
}

function buildProcessSummaryItem(items = [], { turnId = "", groupIndex = 0, partialHead = false } = {}) {
  const editMap = new Map();
  const readNames = [];
  const readNameSet = new Set();
  let readCount = 0;
  let searchCount = 0;
  let commandCount = 0;
  let firstCommand = "";
  let failedCommandCount = 0;
  let otherToolCount = 0;
  let reasoningCount = 0;
  let noteCount = 0;

  const pushEdited = (rawPath, status) => {
    const compactPath = formatCompactProcessPath(rawPath) || "文件改动";
    const shortName = shortProcessPathLabel(rawPath) || "文件改动";
    const existing = editMap.get(compactPath);
    if (existing) {
      existing.count += 1;
      existing.status = mergeCompactProcessStatus(existing.status, status);
      if (rawPath && !existing.path) existing.path = rawPath;
    } else if (editMap.size < 30) {
      editMap.set(compactPath, {
        path: rawPath && rawPath !== "文件改动" ? rawPath : "",
        compactPath,
        shortName,
        count: 1,
        status: status || "completed",
      });
    }
  };

  const mediaList = [];
  const mediaSeen = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.media)) {
      for (const m of item.media) {
        const key = String(m?.path || "").replace(/\\/g, "/").toLowerCase();
        if (!key || mediaSeen.has(key) || mediaList.length >= 12) continue;
        mediaSeen.add(key);
        mediaList.push(m);
      }
    }
    if (item.type === "reasoning") {
      reasoningCount += 1;
    } else if (item.type === "agentMessage") {
      if (!isRawEchoProcessAgent(item) && String(item.text || "").trim()) {
        noteCount += 1;
      }
    } else if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) && item.changes.length ? item.changes : [{ path: "文件改动" }];
      for (const c of changes) {
        pushEdited(c?.path || "", item.status || "completed");
      }
    } else if (item.type === "commandExecution") {
      commandCount += 1;
      if (commandCount === 1) {
        firstCommand = unwrapCompactToolText(item.command || "").slice(0, 40);
      }
      if (item.status === "failed" || item.status === "declined" || item.error?.message) {
        failedCommandCount += 1;
      }
    } else if (item.type === "mcpToolCall") {
      const tool = String(item.tool || "");
      const args = item.arguments && typeof item.arguments === "object" ? item.arguments : {};
      const rawPath = args.Path || args.path || args.TargetFile || args.AbsolutePath || args.DirectoryPath || args.File || args.file_path || "";
      if (PROCESS_READ_TOOL_RE.test(tool)) {
        readCount += 1;
        const shortName = shortProcessPathLabel(rawPath);
        if (shortName && !readNameSet.has(shortName) && readNames.length < 4) {
          readNameSet.add(shortName);
          readNames.push(shortName);
        }
      } else if (PROCESS_SEARCH_TOOL_RE.test(tool)) {
        searchCount += 1;
      } else if (PROCESS_EDIT_TOOL_RE.test(tool)) {
        pushEdited(rawPath, item.status || "completed");
      } else if (PROCESS_CMD_TOOL_RE.test(tool)) {
        commandCount += 1;
        if (commandCount === 1) {
          firstCommand = unwrapCompactToolText(args.toolSummary || args.CommandLine || args.command || tool).slice(0, 40);
        }
        if (item.status === "failed" || item.status === "declined" || item.error?.message) {
          failedCommandCount += 1;
        }
      } else {
        otherToolCount += 1;
      }
    }
  }

  return {
    type: "processSummary",
    id: `proc-summary:${turnId || "turn"}:${groupIndex}`,
    turnId: String(turnId || ""),
    groupIndex,
    editedFiles: Array.from(editMap.values()),
    readNames,
    readCount,
    searchCount,
    commandCount,
    ...(commandCount === 1 && firstCommand ? { firstCommand } : {}),
    failedCommandCount,
    otherToolCount,
    reasoningCount,
    noteCount,
    totalItems: items.length,
    detailAvailable: true,
    ...(mediaList.length ? { media: mediaList } : {}),
    ...(partialHead ? { partialHead: true } : {}),
  };
}

/**
 * Collapse bulky tool-execution runs into compact processSummary placeholders for detail="compact"
 * initial/remote reads while preserving user messages, primary replies, and live tail activity.
 */
export function compactThreadProcessItems(thread, {
  minItemsToCompact = 6,
  minBytesToCompact = 4 * 1024,
  keepLiveTailItems = 8,
} = {}) {
  if (!thread || typeof thread !== "object" || !Array.isArray(thread.turns) || !thread.turns.length) {
    return thread;
  }
  let turnsChanged = false;
  const nextTurns = thread.turns.map((turn, tIdx) => {
    if (!turn || turn.quietHeartbeatGroup || !Array.isArray(turn.items) || !turn.items.length) {
      return turn;
    }
    const isRunningTurn = Boolean(
      turn.status === "inProgress"
      || turn.status === "running"
      || (tIdx === thread.turns.length - 1 && thread.live),
    );
    const primaryAgentIndexes = findPrimaryAgentIndexes(turn.items);
    const segments = [];
    let currentProcessRun = null;
    let lastProcessSegIdx = -1;

    for (let i = 0; i < turn.items.length; i += 1) {
      const item = turn.items[i];
      if (isCompactableProcessItem(item, i, primaryAgentIndexes)) {
        if (!currentProcessRun) {
          currentProcessRun = { isProcess: true, items: [] };
          lastProcessSegIdx = segments.length;
          segments.push(currentProcessRun);
        }
        currentProcessRun.items.push(item);
      } else {
        currentProcessRun = null;
        segments.push({ isProcess: false, item });
      }
    }

    if (lastProcessSegIdx < 0) return turn;

    let itemsChanged = false;
    const nextItems = [];
    let groupIndex = 0;

    for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
      const seg = segments[sIdx];
      if (!seg.isProcess) {
        nextItems.push(seg.item);
        continue;
      }
      const runItems = seg.items;
      const runBytes = JSON.stringify(runItems).length;
      if (!isRunningTurn || sIdx !== lastProcessSegIdx) {
        if (runItems.length <= minItemsToCompact && runBytes <= minBytesToCompact) {
          nextItems.push(...runItems);
        } else {
          nextItems.push(buildProcessSummaryItem(runItems, {
            turnId: turn.id,
            groupIndex,
            partialHead: false,
          }));
          itemsChanged = true;
        }
      } else if (runItems.length <= keepLiveTailItems + 2 && runBytes <= 24 * 1024) {
        nextItems.push(...runItems);
      } else {
        const splitAt = Math.max(1, runItems.length - keepLiveTailItems);
        const headItems = runItems.slice(0, splitAt);
        const tailItems = runItems.slice(splitAt);
        nextItems.push(
          buildProcessSummaryItem(headItems, {
            turnId: turn.id,
            groupIndex,
            partialHead: true,
          }),
          ...tailItems,
        );
        itemsChanged = true;
      }
      groupIndex += 1;
    }

    if (!itemsChanged) return turn;
    turnsChanged = true;
    return { ...turn, items: nextItems };
  });

  return turnsChanged ? { ...thread, turns: nextTurns } : thread;
}

function selectThreadList(sorted, limit, installedProviders) {
  const seen = new Set();
  const visible = sorted.filter((thread) => {
    if (seen.has(thread.id)) return false;
    seen.add(thread.id);
    return true;
  });
  if (visible.length <= limit || !installedProviders) return visible.slice(0, limit);
  const counts = new Map();
  for (const thread of visible) {
    if (installedProviders.has(thread.provider)) counts.set(thread.provider, 0);
  }
  if (counts.size < 2) return visible.slice(0, limit);

  const quota = Math.max(1, Math.min(12, Math.floor(limit / counts.size)));
  const chosen = new Set();
  for (const thread of visible) {
    const count = counts.get(thread.provider);
    if (count === undefined || count >= quota) continue;
    counts.set(thread.provider, count + 1);
    chosen.add(thread.id);
    if (chosen.size >= limit) break;
  }
  for (const thread of visible) {
    if (chosen.size >= limit) break;
    chosen.add(thread.id);
  }
  return visible.filter((thread) => chosen.has(thread.id));
}

const INFLIGHT_RECOVERY_MAX_AGE_MS = 30 * 60 * 1000;
const MAX_AUTO_RESUME_ATTEMPTS = 2;
const RESUME_AFTER_RESTART_PROMPT = [
  "[服务重启后自动断点恢复] 上一轮任务在执行过程中因控制台服务重启被意外中断，尚未完成。",
  "请先核对当前会话上下文与工作区状态，优先继续完成刚才中断的步骤；不要直接跳过去执行后续排队任务。",
].join("");

function turnHasFinalPrimaryReply(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    const isAsyncAsk = it?.delivery === "async" || (Array.isArray(it?.questions) && it.questions.length > 0);
    if (it?.type === "agentMessage" && !isAsyncAsk && it.phase !== "commentary" && String(it.text || "").trim()) {
      return true;
    }
  }
  return false;
}

export class ProviderHub {
  #providers = new Map();
  #metaStore;
  #goalController;
  #inflightStore;
  #queue;
  #pendingRequests = new Map();
  #activeTurns = new Map();
  #completedTurnIds = new Set();
  #threadLastErrors = new Map();
  #recoveringThreads = new Set();
  #startupRecoveryReady = true;
  #lastAssistantText = new Map();
  #goalContinuationTimers = new Set();
  #sseListeners = new Set();
  #rawEventListeners = new Set();
  #quotaService;
  #telemetry;
  #executionStats;
  #forkStore;
  #telemetryTimer = null;
  #telemetryTickInFlight = false;
  #lastTelemetrySig = "";
  #lastTelemetrySentAt = 0;
  #cachedRawProfiles = null;
  #cachedRawProfilesAt = 0;
  #threadTitleCache = new Map();
  #threadCwdCache = new Map();
  #lastTurnUserText = new Map();
  #nativeQueuedCache = new Map();
  #drainTimers = new Set();
  #enableQueueDrain = true;
  #env;
  #dataDir;
  #callLightweightProfileAi = null;
  #autoAliasInFlight = new Set();
  #cliMaintenance;
  #autoMaintainClis = false;
  #cliUpdateStartupTimer = null;
  #cliUpdateIntervalTimer = null;
  #searchIndex;
  #taskStore;
  #pendingThreadTaskBindings = new Map();
  #earlyCompletedTurns = new Map();
  #listThreadsInFlight = new Map();
  #followUpSummarizing = new Set();
  #followUpSeq = new Map();
  #followUpAbortControllers = new Map();
  #followUpSummaryPromises = new Map();
  #terminalService = null;
  #closed = false;

  constructor({
    env = process.env,
    dataDir = defaultDataDir(env),
    providers = null,
    metaStore = null,
    goalController = null,
    inflightStore = null,
    quotaService = null,
    telemetryService = null,
    cliMaintenance = null,
    autoMaintainClis = null,
    enableQueueDrain = true,
    enableSearchIndex = null,
    callLightweightProfileAi = null,
    taskStore = null,
    terminalService = null,
  } = {}) {
    this.#env = env;
    this.#dataDir = dataDir;
    this.#terminalService = terminalService || null;
    this.#callLightweightProfileAi = typeof callLightweightProfileAi === "function" ? callLightweightProfileAi : null;
    this.#enableQueueDrain = Boolean(enableQueueDrain);
    this.#startupRecoveryReady = !this.#enableQueueDrain;
    this.#metaStore = metaStore || createThreadMetaStore({ filePath: threadMetaPath(dataDir) });
    this.#goalController = goalController || createGoalController({ filePath: goalStatePath(dataDir) });
    this.#inflightStore = inflightStore || createInflightTurnStore({ filePath: inflightTurnsPath(dataDir) });
    this.#executionStats = new ExecutionStats({ filePath: resolve(dataDir, "execution-stats.json") });
    this.#forkStore = new ForkStore({ filePath: resolve(dataDir, "forked-threads.json") });
    this.#taskStore = taskStore || (dataDir ? new TaskStore({
      dataDir,
      onChange: (evt) => this.#broadcast("task_updated", evt),
    }) : null);

    const emitEvent = (evt) => this.#handleProviderEvent(evt);
    const emitServerRequest = (req) => this.#handleProviderServerRequest(req);

    const list = providers || [
      new CodexProvider({ env, dataDir, onEvent: emitEvent, onServerRequest: emitServerRequest }),
      new ClaudeProvider({ env, dataDir, onEvent: emitEvent, onServerRequest: emitServerRequest }),
      new AntigravityProvider({ env, onEvent: emitEvent, onServerRequest: emitServerRequest }),
      new GrokProvider({ env, dataDir, onEvent: emitEvent }),
      new QoderProvider({ env, dataDir, onEvent: emitEvent, onServerRequest: emitServerRequest }),
      new ZCodeProvider({ env, onEvent: emitEvent, onServerRequest: emitServerRequest }),
    ];
    this.#quotaService = quotaService || new QuotaService({
      env,
      codexQuotaReader: (profile, opts) => {
        const codex = this.#providers.get("codex");
        return typeof codex?.readRateLimits === "function"
          ? codex.readRateLimits(profile.id, opts)
          : null;
      },
      claudeQuotaReader: (profile, opts) => {
        const claude = this.#providers.get("claude");
        return typeof claude?.readRateLimits === "function"
          ? claude.readRateLimits(profile.id, opts)
          : null;
      },
    });
    this.#telemetry = telemetryService || new AgentTelemetryService({ env });
    this.#autoMaintainClis = typeof autoMaintainClis === "boolean"
      ? autoMaintainClis
      : (!Array.isArray(providers) && env.AGENT_CONTROL_AUTO_INSTALL_CLI !== "0");
    this.#cliMaintenance = cliMaintenance || new CliMaintenanceManager({
      env,
      onUpdated: async (provider, _executable, meta) => {
        if (meta?.upgraded) {
          const hasBusy = [...this.#activeTurns.keys()].some((tid) => tid.startsWith(`${provider}:`));
          if (!hasBusy) {
            const impl = this.#providers.get(provider);
            if (typeof impl?.recycleIdleClients === "function") {
              await impl.recycleIdleClients().catch(() => {});
            } else if (provider === "codex" || provider === "zcode" || provider === "qoder") {
              await impl?.close?.().catch(() => {});
            }
          }
        }
        await this.#broadcastProfilesUpdated().catch(() => {});
        const cliStatus = await this.getCliStatus().catch(() => null);
        if (cliStatus) {
          this.#broadcast("cli_status_updated", { cliStatus });
        }
      },
    });
    for (const provider of list) {
      if (Array.isArray(providers)) {
        provider.setCallbacks?.({ onEvent: emitEvent, onServerRequest: emitServerRequest });
      }
      this.#providers.set(provider.id, provider);
    }
    if (!Array.isArray(providers)) {
      this.#attachAutoAcpProviders();
    }

    this.#queue = createQueuedTurnQueue({
      filePath: enableQueueDrain ? queuedTurnsPath(dataDir) : "",
      autoStart: Boolean(enableQueueDrain),
      canDeliver: (entry) => this.#canDeliverQueuedTurn(entry),
      deliver: async (entry) => this.sendTurn({
        threadId: entry.threadId,
        text: entry.text,
        images: entry.images,
        model: entry.model,
        effort: entry.effort,
        permissionMode: entry.permissionMode,
        goalMode: entry.goalMode,
        writerConflictPolicy: "reject",
        isSystemResume: entry.source === "resume",
        resumeAttempts: entry.resumeAttempts || 0,
      }),
      isRetryable: (error) => (
        Number(error?.status) === 409
        || error?.code === "thread_busy"
        || error?.code === "writer_conflict"
        || error?.code === "codex_app_running"
        || /already has an active writer|\bactive writer\b|thread is busy/i.test(String(error?.message || ""))
      ),
      onEvent: (event) => {
        const tid = event.entry?.threadId || "";
        void (async () => {
          const queuedTurns = tid
            ? await this.listQueuedTurns(tid).catch(() => mergeQueuedTurnLists([], this.#queue.list(tid)))
            : [];
          this.#broadcast("queued_turn_event", {
            eventType: event.type,
            threadId: tid,
            entry: summarizeQueuedTurnEntry(event.entry),
            error: event.error || null,
            queuedTurns,
          });
        })();
      },
    });

    const searchEnabled = typeof enableSearchIndex === "boolean"
      ? enableSearchIndex
      : (Boolean(dataDir) && env.AGENT_CONTROL_DISABLE_SEARCH_INDEX !== "1");
    this.#searchIndex = new SearchIndexService({
      dataDir,
      metaStore: this.#metaStore,
      getProfileDescriptors: () => this.#collectSearchProfileDescriptors(),
      enabled: searchEnabled,
    });
  }

  async init() {
    const [, goalStates] = await Promise.all([
      this.#metaStore.load(),
      this.#goalController.load(),
      this.#inflightStore.load(),
      this.#executionStats.load(),
      this.#forkStore.load(),
      this.#queue.load(),
      ...this.providerList().map((p) => p.refreshProfiles?.().catch(() => {})),
    ]);
    this.#scheduleStartupRecovery(goalStates || {});
    if (this.#autoMaintainClis && !this.#closed) {
      this.#cliUpdateStartupTimer = setTimeout(() => {
        this.#cliUpdateStartupTimer = null;
        void this.#runScheduledCliUpdateCheck().catch(() => {});
      }, 25_000);
      this.#cliUpdateStartupTimer.unref?.();
      this.#cliUpdateIntervalTimer = setInterval(() => {
        void this.#runScheduledCliUpdateCheck().catch(() => {});
      }, 6 * 60 * 60 * 1000);
      this.#cliUpdateIntervalTimer.unref?.();
    }
  }

  async #runScheduledCliUpdateCheck() {
    if (this.#closed || !this.#autoMaintainClis || !this.#cliMaintenance) return;
    let rawProfiles = this.#cachedRawProfiles;
    if (!Array.isArray(rawProfiles)) {
      const groups = await this.#collectProfileGroups().catch(() => []);
      rawProfiles = groups.flatMap((g) => g.profiles);
    }
    const autoUpgrade = this.#metaStore.getSettings().autoUpdateCli !== false;
    await this.#cliMaintenance.ensureUpToDateClis(rawProfiles, {
      isIdle: () => this.#activeTurns.size === 0,
      autoUpgrade,
      forceCheck: false,
    });
  }

  #scheduleStartupRecovery(goalStates = {}) {
    if (!this.#enableQueueDrain || this.#closed) {
      this.#startupRecoveryReady = true;
      return;
    }
    const now = Date.now();
    const candidates = new Map();

    for (const item of this.#inflightStore.all()) {
      if (!item?.threadId) continue;
      const worker = isInternalAssistantThread({ cwd: item.cwd || this.#metaStore.get(item.threadId)?.cwd });
      if (worker || (now - (Number(item.startedAt) || 0)) > INFLIGHT_RECOVERY_MAX_AGE_MS || (Number(item.resumeAttempts) || 0) >= MAX_AUTO_RESUME_ATTEMPTS) {
        this.#inflightStore.clear(item.threadId);
        continue;
      }
      candidates.set(item.threadId, item);
    }

    for (const [tid, gs] of Object.entries(goalStates || {})) {
      if (!tid || !gs?.active || gs.backend === "native") continue;
      if ((now - (Number(gs.updatedAt || gs.startedAt) || 0)) > INFLIGHT_RECOVERY_MAX_AGE_MS) continue;
      if (!candidates.has(tid)) {
        candidates.set(tid, {
          threadId: tid,
          cwd: "",
          model: gs.model || "",
          effort: gs.effort || "",
          permissionMode: gs.permissionMode || "workspace",
          goalMode: true,
          resumeAttempts: 0,
          startedAt: gs.updatedAt || gs.startedAt || now,
        });
      }
    }

    if (!candidates.size) {
      this.#startupRecoveryReady = true;
      return;
    }

    for (const tid of candidates.keys()) {
      this.#recoveringThreads.add(tid);
    }
    this.#startupRecoveryReady = true;

    void (async () => {
      for (const [tid, cand] of candidates.entries()) {
        if (this.#closed) break;
        let shouldDrainThread = false;
        try {
          const parsed = parseCompositeThreadId(tid);
          const provider = this.getProvider(parsed.provider);
          const act = typeof provider.getActivity === "function"
            ? await provider.getActivity(parsed.profileId, parsed.rawId, { cursor: null }).catch(() => null)
            : null;
          if (this.#closed) break;
          const isAcpDiskGhost = parsed.provider === "antigravity"
            && String(act?.cursor || "").startsWith("noacp|");
          if (act?.live && !isAcpDiskGhost) {
            this.#activeTurns.set(tid, {
              turnId: act.turnId || "",
              startedAt: cand.startedAt || Date.now(),
              recoveredExternal: true,
            });
            continue;
          }

          const readRes = await provider.readThread(parsed.profileId, parsed.rawId, { detail: "auto", limit: 4 }).catch(() => null);
          if (this.#closed) break;
          const upstreamThread = readRes?.thread || null;
          if (upstreamThread?.live && !isAcpDiskGhost) {
            this.#activeTurns.set(tid, {
              turnId: "",
              startedAt: cand.startedAt || Date.now(),
              recoveredExternal: true,
            });
            continue;
          }
          const turns = Array.isArray(upstreamThread?.turns) ? upstreamThread.turns : [];
          const lastTurn = turns.length ? turns[turns.length - 1] : null;
          const goalState = this.#goalController.get(tid);
          const completedCleanly = Boolean(
            lastTurn
            && lastTurn.status === "completed"
            && turnHasFinalPrimaryReply(lastTurn)
            && !goalState?.active,
          );
          if (completedCleanly) {
            this.#inflightStore.clear(tid);
            shouldDrainThread = this.#queue.has(tid);
            continue;
          }

          const prefs = this.#metaStore.get(tid);
          const nextAttempts = (Number(cand.resumeAttempts) || 0) + 1;
          this.#inflightStore.clear(tid);
          this.#queue.enqueuePriority(tid, {
            text: RESUME_AFTER_RESTART_PROMPT,
            images: [],
            cwd: cand.cwd || upstreamThread?.cwd || "",
            model: cand.model || prefs?.model || upstreamThread?.model || "",
            effort: cand.effort || prefs?.reasoningEffort || "",
            permissionMode: normalizePermissionMode(cand.permissionMode || prefs?.permissionMode || "workspace"),
            goalMode: Boolean(cand.goalMode || goalState?.active),
            resumeAttempts: nextAttempts,
            source: "resume",
            sourceLabel: "断点优先恢复",
          });
          shouldDrainThread = true;
        } catch {
          this.#inflightStore.clear(tid);
          shouldDrainThread = this.#queue.has(tid);
        } finally {
          this.#recoveringThreads.delete(tid);
          if (shouldDrainThread && !this.#closed) {
            this.#scheduleDeferredQueueDrain(40, tid);
          }
        }
      }
    })();
  }

  #attachAutoAcpProviders() {
    const emitEvent = (evt) => this.#handleProviderEvent(evt);
    const emitServerRequest = (req) => this.#handleProviderServerRequest(req);
    const nonGenericIds = new Set(
      [...this.#providers.entries()]
        .filter(([, impl]) => !impl?.isGenericAcp)
        .map(([id]) => id),
    );
    const specs = discoverAutoAcpSpecs({
      env: this.#env,
      dataDir: this.#dataDir,
      existingProviderIds: nonGenericIds,
    });
    const added = [];
    for (const spec of specs) {
      registerDynamicProvider(spec.id, { label: spec.label, short: spec.short });
      const existing = this.#providers.get(spec.id);
      if (existing) {
        if (existing.isGenericAcp) {
          existing.updateSpec?.(spec);
          this.#cliMaintenance?.registerSpec?.(spec);
        }
        continue;
      }
      const impl = new GenericAcpProvider({
        spec,
        env: this.#env,
        dataDir: this.#dataDir,
        onEvent: emitEvent,
        onServerRequest: emitServerRequest,
      });
      this.#providers.set(spec.id, impl);
      this.#cliMaintenance?.registerSpec?.(spec);
      added.push(spec.id);
    }
    return added;
  }

  async rescanAutoProviders() {
    const added = this.#attachAutoAcpProviders();
    await Promise.all(this.providerList().map((p) => p.refreshProfiles?.().catch(() => {})));
    const summary = await this.#broadcastProfilesUpdated();
    const cliStatus = await this.getCliStatus().catch(() => summary.cliStatus || {});
    this.#broadcast("cli_status_updated", { cliStatus });
    return { added, ...summary, cliStatus };
  }

  providerList() {
    return [...this.#providers.values()];
  }

  getProvider(providerId) {
    const provider = this.#providers.get(providerId);
    if (!provider) {
      throw Object.assign(new Error(`未知的智能体提供方：${providerId}`), { status: 400 });
    }
    return provider;
  }

  subscribe(listener) {
    this.#sseListeners.add(listener);
    this.#ensureTelemetryTimer();
    return () => {
      this.#sseListeners.delete(listener);
      if (this.#sseListeners.size === 0) {
        this.#stopTelemetryTimer();
      }
    };
  }

  subscribeRawEvents(listener) {
    if (typeof listener !== "function") return () => {};
    this.#rawEventListeners.add(listener);
    return () => {
      this.#rawEventListeners.delete(listener);
    };
  }

  #ensureTelemetryTimer() {
    if (this.#telemetryTimer || this.#sseListeners.size === 0) return;
    const timer = setInterval(() => {
      void this.#pollTelemetryTick();
    }, 2500);
    timer.unref?.();
    this.#telemetryTimer = timer;
  }

  #stopTelemetryTimer() {
    if (this.#telemetryTimer) {
      clearInterval(this.#telemetryTimer);
      this.#telemetryTimer = null;
    }
  }

  async #pollTelemetryTick() {
    if (this.#telemetryTickInFlight || this.#sseListeners.size === 0) return;
    this.#telemetryTickInFlight = true;
    try {
      const snapshot = await this.getTelemetry();
      const byP = snapshot?.byProvider || {};
      const activeSig = Array.isArray(snapshot?.activeThreads)
        ? snapshot.activeThreads.map((t) => `${t?.id || ""}:${t?.title || ""}:${t?.status || ""}`).join(",")
        : "";
      const providerIds = [...this.#providers.keys()];
      const sig = [
        ...providerIds.map((id) => {
          const item = byP[id] || {};
          return `${id}:${item.runningCount || 0}:${item.queuedCount || 0}:${item.tokensPerSec || 0}`;
        }),
        activeSig,
      ].join("|");
      const now = Date.now();
      const hasRunning = (snapshot?.totals?.runningCount || 0) > 0;
      const changed = sig !== this.#lastTelemetrySig;
      if (changed || (hasRunning && (now - this.#lastTelemetrySentAt) >= 30_000)) {
        this.#lastTelemetrySig = sig;
        this.#lastTelemetrySentAt = now;
        this.#broadcast("agent_telemetry", snapshot);
      }
    } catch {
      // Non-fatal telemetry sampling error.
    } finally {
      this.#telemetryTickInFlight = false;
    }
  }

  #broadcast(event, data) {
    const threadId = data?.threadId || data?.thread?.id || data?.request?.threadId;
    if ((threadId && this.#metaStore.get(threadId)?.internal) || isInternalAssistantThread(data?.thread || {})) return;
    const safePayload = sanitizeEventForSse(event, data);
    for (const listener of this.#sseListeners) {
      try {
        listener(event, safePayload);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  #handleProviderServerRequest(req) {
    const publicId = `${req.provider}:${req.profileId}:${req.id}`;
    const threadId = req.threadId || (req.rawThreadId ? formatCompositeThreadId(req.provider, req.profileId, req.rawThreadId) : "");
    const threadMeta = threadId ? (this.#metaStore.get(threadId) || null) : null;
    const savedPerm = threadMeta?.permissionMode || "";
    if (req.kind !== "userInput" && threadMeta?.internal && /[\\/]iq-bench-worker(?:[\\/]|$)/.test(String(threadMeta?.cwd || ""))) {
      try {
        const provider = this.getProvider(req.provider);
        Promise.resolve(provider.respondServerRequest(req.profileId, req, { decision: "decline" })).catch(() => {});
        return;
      } catch {
        // Provider unavailable; fall through to queuing pending request.
      }
    }
    if (req.kind !== "userInput" && isTurboPermissionMode(savedPerm)) {
      try {
        const provider = this.getProvider(req.provider);
        Promise.resolve(provider.respondServerRequest(req.profileId, req, { decision: "acceptForSession" })).catch(() => {});
        return;
      } catch {
        // Provider unavailable; fall through to queuing pending request.
      }
    }
    if (req.kind === "userInput" && req.isPromptFollowUp) {
      if (threadId && this.#metaStore?.isAskDismissed?.(threadId, [req.askKey, req.askSignature])) {
        return;
      }
      for (const [existingId, entry] of [...this.#pendingRequests.entries()]) {
        if (entry.threadId !== threadId) continue;
        if (entry.publicRequest?.kind !== "userInput" || !entry.publicRequest?.isPromptFollowUp) continue;
        if (existingId === publicId || (req.askSignature && entry.publicRequest?.askSignature === req.askSignature)) {
          return;
        }
        this.#pendingRequests.delete(existingId);
        this.#broadcast("server_request_resolved", { requestId: existingId, threadId });
      }
    }
    const record = {
      ...req,
      id: publicId,
      rawRequestId: req.id,
      threadId,
      createdAt: Math.floor(Date.now() / 1000),
    };
    this.#pendingRequests.set(publicId, {
      providerId: req.provider,
      profileId: req.profileId,
      threadId,
      rawRequest: req,
      publicRequest: record,
    });
    this.#broadcast("server_request", { request: record });
  }

  #scheduleDeferredQueueDrain(delayMs = 0, threadId = "") {
    if (this.#closed || !this.#enableQueueDrain) return;
    const timer = setTimeout(() => {
      this.#drainTimers.delete(timer);
      if (this.#closed || !this.#enableQueueDrain) return;
      if (threadId && (this.#activeTurns.has(threadId) || !this.#queue.has(threadId))) return;
      void this.#queue.drainOnce().catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.#drainTimers.add(timer);
  }

  #clearPendingRequestsForThread(threadId, { keepFollowUp = false } = {}) {
    for (const [reqId, entry] of [...this.#pendingRequests.entries()]) {
      if (entry.threadId !== threadId) continue;
      if (keepFollowUp && entry.publicRequest?.isPromptFollowUp) continue;
      this.#pendingRequests.delete(reqId);
      this.#broadcast("server_request_resolved", { requestId: reqId, threadId });
    }
  }

  #clearFollowUpUserInputRequestsForThread(threadId, { markResolved = false } = {}) {
    if (!threadId) return;
    for (const [reqId, entry] of [...this.#pendingRequests.entries()]) {
      if (entry.threadId !== threadId) continue;
      if (entry.publicRequest?.kind !== "userInput" || !entry.publicRequest?.isPromptFollowUp) continue;
      if (markResolved) {
        try {
          const provider = this.getProvider(entry.providerId);
          provider?.markFollowUpRequestResolved?.(entry.profileId, entry.rawRequest, { skipped: false });
        } catch {
          // Ignore provider lookup errors.
        }
      }
      this.#pendingRequests.delete(reqId);
      this.#broadcast("server_request_resolved", { requestId: reqId, threadId });
    }
  }

  async #cancelPendingRequestsForThread(threadId) {
    for (const [reqId, entry] of [...this.#pendingRequests.entries()]) {
      if (entry.threadId !== threadId) continue;
      try {
        const provider = this.getProvider(entry.providerId);
        const cancelInput = entry.publicRequest?.kind === "userInput"
          ? { answers: {} }
          : { decision: "decline" };
        await Promise.resolve(provider.respondServerRequest(entry.profileId, entry.rawRequest, cancelInput)).catch(() => null);
      } catch {
        // Ignore provider lookup or stale request errors.
      }
    }
    this.#clearPendingRequestsForThread(threadId);
  }

  #handleProviderEvent(evt) {
    if (evt?.type === "ask_question_cleared") {
      if (evt.threadId) this.#clearFollowUpUserInputRequestsForThread(evt.threadId);
      return;
    }

    if (evt?.type === "rate_limit_updated") {
      if (!this.#closed) {
        void this.#broadcastProfilesUpdated({ refreshQuotas: true }).catch(() => null);
      }
      return;
    }

    if (evt?.type === "profile_auth_updated") {
      const impl = this.#providers.get(evt.provider);
      void (async () => {
        await impl?.refreshProfiles?.().catch(() => {});
        if (evt.success && evt.profileId) {
          await this.probeProfiles({ provider: evt.provider, profileId: evt.profileId }).catch(() => {});
        } else {
          await this.#broadcastProfilesUpdated().catch(() => {});
        }
        this.#broadcast("profile_auth_updated", {
          provider: evt.provider,
          profileId: evt.profileId,
          success: Boolean(evt.success),
          error: evt.error || null,
        });
      })();
      return;
    }

    const threadId = evt.threadId || "";
    this.#executionStats.handle(evt, threadId ? (this.#metaStore.get(threadId) || {}) : {});
    for (const listener of this.#rawEventListeners) {
      try {
        listener(evt);
      } catch {}
    }

    if (evt.type === "codex_notification") {
      const { method, params } = evt;
      if (method === "serverRequest/resolved") {
        const requestId = `${evt.provider}:${evt.profileId}:${params?.requestId}`;
        if (this.#pendingRequests.delete(requestId)) {
          this.#broadcast("server_request_resolved", { requestId, threadId });
        }
      } else if (threadId && method === "turn/started") {
        const startedTurnId = params?.turn?.id || "";
        if (!startedTurnId || !this.#completedTurnIds.has(startedTurnId)) {
          this.#activeTurns.set(threadId, { turnId: startedTurnId, startedAt: Date.now() });
        }
        this.#threadLastErrors.delete(threadId);
        this.#lastAssistantText.delete(threadId);
      } else if (threadId && (method === "item/agentMessage/delta" || method === "codex/event/agent_message_content_delta")) {
        const delta = String(params?.delta || params?.msg?.delta || "");
        if (delta) {
          this.#lastAssistantText.set(threadId, `${this.#lastAssistantText.get(threadId) || ""}${delta}`);
          this.#telemetry?.recordStreamDelta("codex", threadId, delta);
        }
      } else if (threadId && (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta" || method === "codex/event/agent_reasoning_delta")) {
        const delta = String(params?.delta || params?.msg?.delta || "");
        if (delta) {
          this.#telemetry?.recordStreamDelta("codex", threadId, delta);
        }
      } else if (threadId && method === "item/completed" && params?.item?.type === "agentMessage" && params.item.text) {
        const cleanItemText = stripCodexAgentInternalTags(params.item.text, { allowIncomplete: false });
        if (cleanItemText !== params.item.text) {
          evt = {
            ...evt,
            params: {
              ...params,
              item: {
                ...params.item,
                text: cleanItemText,
              },
            },
          };
        }
        this.#lastAssistantText.set(threadId, cleanItemText);
      } else if (threadId && method === "turn/goal/updated" && params?.goalState) {
        void this.#goalController.syncExternal(threadId, { ...params.goalState, backend: "native" });
        this.#broadcast("goal_state", { threadId, goalState: params.goalState });
      } else if (method === "error" && evt.provider === "codex" && evt.profileId && isCodexOfficialClientError(params?.error)) {
        void this.#markCodexOfficialClientRestricted(evt.profileId, params.error);
      } else if (threadId && method === "turn/completed") {
        this.#recordCompletedTurnId(params?.turn?.id || "");
        this.#activeTurns.delete(threadId);
        this.#inflightStore.clear(threadId);
        const rawError = params?.turn?.error || null;
        const recoverableErr = isRecoverableToolExecutionError(rawError);
        const turnStatus = recoverableErr && (params?.turn?.status === "failed")
          ? "completed"
          : (params?.turn?.status || "completed");
        this.#clearPendingRequestsForThread(threadId);
        const fatalError = recoverableErr ? null : rawError;
        const lastMsg = extractLastAgentMessageFromCodexParams(params)
          || stripCodexAgentInternalTags(this.#lastAssistantText.get(threadId) || "", { allowIncomplete: false });
        if (evt.provider && evt.profileId) {
          if (turnStatus === "failed") {
            void this.#recordProfileFailure(evt.provider, evt.profileId, fatalError || "Codex 执行失败");
          } else if (turnStatus === "completed") {
            void this.#recordProfileSuccess(evt.provider, evt.profileId);
          }
        }
        if (turnStatus === "failed") {
          const errMsg = String(fatalError?.shortError || fatalError?.message || fatalError || "执行失败").trim();
          this.#threadLastErrors.set(threadId, { message: errMsg, at: Math.floor(Date.now() / 1000) });
        } else if (turnStatus === "completed" || turnStatus === "interrupted") {
          this.#threadLastErrors.delete(threadId);
        }
        void this.#onTurnCompleted(threadId, {
          turnId: params?.turn?.id || "",
          status: turnStatus,
          lastAgentMessage: lastMsg,
          interrupted: turnStatus === "interrupted",
          error: fatalError,
        });
        if (recoverableErr) {
          evt = {
            ...evt,
            params: {
              ...params,
              turn: {
                ...(params?.turn || {}),
                status: turnStatus,
                error: null,
              },
            },
          };
        }
      }
      this.#broadcast("provider_event", evt);
      return;
    }

    if (evt.type === "turn_started" && threadId) {
      const startedTurnId = evt.turn?.id || "";
      if (!startedTurnId || !this.#completedTurnIds.has(startedTurnId)) {
        this.#activeTurns.set(threadId, { turnId: startedTurnId, startedAt: Date.now() });
      }
      this.#threadLastErrors.delete(threadId);
      this.#lastAssistantText.delete(threadId);
    } else if (evt.type === "stream_delta" && evt.delta && threadId) {
      if (evt.kind === "text") {
        this.#lastAssistantText.set(threadId, `${this.#lastAssistantText.get(threadId) || ""}${evt.delta}`);
      }
      if (evt.kind === "text" || evt.kind === "reasoning" || evt.kind === "toolInput") {
        this.#telemetry?.recordStreamDelta(evt.provider || "", threadId, evt.delta);
      }
    } else if (evt.type === "item_completed" && evt.item?.type === "agentMessage" && evt.item.text && threadId) {
      this.#lastAssistantText.set(threadId, evt.item.text);
    } else if (evt.type === "turn_completed" && threadId) {
      this.#recordCompletedTurnId(evt.turnId || "");
      this.#activeTurns.delete(threadId);
      this.#inflightStore.clear(threadId);
      this.#clearPendingRequestsForThread(threadId);
      const rawError = evt.error || null;
      const recoverableErr = isRecoverableToolExecutionError(rawError);
      const normalizedStatus = recoverableErr && evt.status === "failed"
        ? "completed"
        : (evt.status || "completed");
      const fatalError = recoverableErr ? null : rawError;
      const lastMsg = evt.lastAgentMessage || this.#lastAssistantText.get(threadId) || "";
      if (evt.provider && evt.profileId) {
        if (normalizedStatus === "failed") {
          void this.#recordProfileFailure(evt.provider, evt.profileId, fatalError || "执行失败");
        } else if (normalizedStatus === "completed") {
          void this.#recordProfileSuccess(evt.provider, evt.profileId);
        }
      }
      if (normalizedStatus === "failed") {
        const errMsg = String(fatalError?.shortError || fatalError?.message || fatalError || "执行失败").trim();
        this.#threadLastErrors.set(threadId, { message: errMsg, at: Math.floor(Date.now() / 1000) });
      } else if (normalizedStatus === "completed" || normalizedStatus === "interrupted") {
        this.#threadLastErrors.delete(threadId);
      }
      void this.#onTurnCompleted(threadId, {
        turnId: evt.turnId || "",
        status: normalizedStatus,
        lastAgentMessage: lastMsg,
        interrupted: normalizedStatus === "interrupted",
        error: fatalError,
      });
      if (recoverableErr) {
        evt = {
          ...evt,
          status: normalizedStatus,
          error: null,
        };
      }
    } else if (evt.type === "thread_updated" && threadId && evt.title) {
      const cleanTitle = stripPromptNoise(evt.title);
      const isPlaceholderTitle = /^(?:新会话|new chat|new session|untitled|未命名会话)$/i.test(cleanTitle);
      if (cleanTitle && !isPlaceholderTitle) {
        const meta = this.#metaStore.get(threadId);
        const effState = resolveEffectiveTitleMeta(meta).state;
        const prevCached = this.#threadTitleCache.get(threadId) || "";
        const hasSettledCachedTitle = Boolean(
          prevCached && !/^(?:新会话|new chat|new session|untitled|未命名会话)$/i.test(prevCached),
        );
        if (!meta?.customName && effState === "none" && !hasSettledCachedTitle) {
          this.#setCachedThreadTitle(threadId, cleanTitle);
          this.#broadcast("thread_renamed", { threadId, name: cleanTitle, auto: false });
        }
      }
    }

    this.#broadcast("provider_event", evt);
  }

  #recordCompletedTurnId(turnId = "") {
    const cleanId = String(turnId || "").trim();
    if (!cleanId) return;
    if (this.#completedTurnIds.size > 500) {
      const oldest = this.#completedTurnIds.values().next().value;
      if (oldest !== undefined) this.#completedTurnIds.delete(oldest);
    }
    this.#completedTurnIds.add(cleanId);
  }

  async #logTurnCompletedToTask(taskId, threadId, summary) {
    if (!this.#taskStore || !taskId || !threadId) return;
    const threadMeta = this.#metaStore.get(threadId);
    if (threadMeta?.internal) return;
    const plainMsg = String(summary?.lastAgentMessage || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    const statusNote = summary?.interrupted
      ? "执行已中断"
      : (summary?.error ? `执行出错：${String(summary.error).slice(0, 80)}` : (plainMsg ? `完成一轮：${plainMsg}` : "完成一轮执行"));
    const threadTitle = threadMeta?.customName || this.#threadTitleCache.get(threadId) || threadId;
    await this.#taskStore.appendLog(taskId, {
      kind: "turn_completed",
      actor: "hub",
      threadId,
      text: `[${threadTitle}] ${statusNote}`,
    }).catch(() => {});
  }

  async #onTurnCompleted(threadId, summary) {
    this.#lastTurnUserText.delete(threadId);
    this.#searchIndex?.markThreadDirty(threadId);
    const pendingBinding = this.#pendingThreadTaskBindings.get(threadId);
    if (pendingBinding) {
      await pendingBinding.promise.catch(() => null);
    }
    const threadMeta = this.#metaStore.get(threadId);
    const resolvedTaskId = pendingBinding?.taskId
      || threadMeta?.taskId
      || (this.#taskStore && !threadMeta?.internal ? (await this.#taskStore.findByThreadId(threadId).catch(() => null))?.id || "" : "");
    if (this.#taskStore && resolvedTaskId && !threadMeta?.internal) {
      this.#earlyCompletedTurns.delete(threadId);
      await this.#logTurnCompletedToTask(resolvedTaskId, threadId, summary);
    } else if (this.#taskStore && !threadMeta?.internal) {
      this.#earlyCompletedTurns.set(threadId, { summary, at: Date.now() });
      if (this.#earlyCompletedTurns.size > 32) {
        const oldestKey = this.#earlyCompletedTurns.keys().next().value;
        if (oldestKey) this.#earlyCompletedTurns.delete(oldestKey);
      }
    }
    const evalResult = await this.#goalController.evaluateAfterTurn(threadId, {
      lastAgentMessage: summary.lastAgentMessage,
      interrupted: summary.interrupted,
      error: summary.error,
    });
    if (evalResult.action !== "none") {
      this.#broadcast("goal_state", { threadId, goalState: evalResult.state });
    }
    if (evalResult.action === "continue" && evalResult.prompt) {
      const timer = setTimeout(() => {
        this.#goalContinuationTimers.delete(timer);
        if (this.#activeTurns.has(threadId)) return;
        const currentGoal = this.#goalController.get(threadId);
        if (!currentGoal?.enabled || !currentGoal?.active) return;
        void this.sendTurn({
          threadId,
          text: evalResult.prompt,
          model: currentGoal.model || "",
          effort: currentGoal.effort || "",
          permissionMode: currentGoal.permissionMode || this.#metaStore.get(threadId)?.permissionMode || "",
        }).catch(async (err) => {
          const stopped = await this.#goalController.disarm(threadId, {
            status: "stopped",
            stopReason: err?.message || "continuation_failed",
          });
          this.#broadcast("goal_state", { threadId, goalState: stopped });
        });
      }, 250);
      timer.unref?.();
      this.#goalContinuationTimers.add(timer);
      return;
    }

    if (this.#queue.has(threadId)) {
      await this.#queue.drainOnce();
    }
  }

  allPendingRequests() {
    return [...this.#pendingRequests.values()].map((item) => item.publicRequest);
  }

  pendingRequestsForThread(threadId) {
    return this.allPendingRequests().filter((item) => item.threadId === threadId);
  }

  async respondToRequest(requestId, input = {}) {
    const key = String(requestId || "").trim();
    const entry = this.#pendingRequests.get(key)
      || [...this.#pendingRequests.values()].find((item) => String(item.rawRequest?.id) === key);
    if (!entry) {
      throw Object.assign(new Error("该审批或输入请求已处理或已过期"), { status: 404 });
    }
    const provider = this.getProvider(entry.providerId);
    const result = await provider.respondServerRequest(entry.profileId, entry.rawRequest, input);
    const decision = String(input?.decision || "");
    if (
      entry.threadId
      && entry.publicRequest?.kind === "userInput"
      && entry.publicRequest?.isPromptFollowUp
      && (decision === "decline" || decision === "cancel" || result?.skipped)
    ) {
      await this.#metaStore?.recordDismissedAsk?.(entry.threadId, [
        entry.rawRequest?.askKey,
        entry.rawRequest?.askSignature,
      ]).catch(() => {});
    }
    if (result?.followUpText && entry.threadId && result?.preferSteer) {
      let delivery = {};
      try {
        const parsed = parseCompositeThreadId(entry.threadId);
        const isExecRunning = parsed.provider === "codex"
          && this.#codexExecutionMode(parsed.profileId) === "exec"
          && this.#activeTurns.has(entry.threadId);
        if (isExecRunning) {
          await this.queueTurn({
            threadId: entry.threadId,
            text: result.followUpText,
            preferNative: true,
          });
          delivery = { queued: true };
        } else {
          try {
            const sent = await this.sendTurn({
              threadId: entry.threadId,
              text: result.followUpText,
              steer: true,
              allowInterruptOnSteerFallback: false,
            });
            delivery = {
              steered: Boolean(sent?.steered),
              turn: sent?.turn || null,
            };
          } catch (sendErr) {
            if (
              Number(sendErr?.status) === 409
              && (sendErr?.code === "thread_busy" || sendErr?.code === "writer_conflict")
            ) {
              await this.queueTurn({
                threadId: entry.threadId,
                text: result.followUpText,
                preferNative: true,
              });
              delivery = { queued: true };
            } else {
              throw sendErr;
            }
          }
        }
      } catch (err) {
        try {
          provider?.unmarkFollowUpRequestResolved?.(entry.profileId, entry.rawRequest);
        } catch {
          // Ignore unmark errors.
        }
        throw err;
      }
      if (this.#pendingRequests.delete(entry.publicRequest.id)) {
        this.#broadcast("server_request_resolved", {
          requestId: entry.publicRequest.id,
          threadId: entry.threadId,
        });
      }
      return { ...result, ...delivery };
    }
    this.#pendingRequests.delete(entry.publicRequest.id);
    this.#broadcast("server_request_resolved", {
      requestId: entry.publicRequest.id,
      threadId: entry.threadId,
    });
    if (result?.followUpText && entry.threadId) {
      void this.sendTurn({
        threadId: entry.threadId,
        text: result.followUpText,
      }).catch(() => {});
    }
    return result;
  }

  async #broadcastProfilesUpdated({ refreshQuotas = false } = {}) {
    const payload = await this.listProvidersAndProfiles({ refreshQuotas });
    this.#broadcast("profiles_updated", payload);
    return payload;
  }

  async #recordProfileSuccess(provider, profileId, { latencyMs = null, broadcast = true } = {}) {
    if (this.#closed || !provider || !profileId) return;
    const key = formatProfileKey(provider, profileId);
    const prev = this.#metaStore.getProfileMeta(key);
    const patch = {
      status: "healthy",
      reasonCode: "",
      shortReason: "",
      detail: "",
      cooldownUntil: 0,
      checkedAt: Math.floor(Date.now() / 1000),
      ...(latencyMs !== null && latencyMs !== undefined ? { latencyMs } : {}),
    };
    await this.#metaStore.setProfileMeta(key, patch);
    if (broadcast && prev?.status !== "healthy") {
      await this.#broadcastProfilesUpdated().catch(() => null);
    }
  }

  #codexExecutionMode(profileId = "default") {
    const meta = this.#metaStore.getProfileMeta(formatProfileKey("codex", profileId));
    return meta?.codexExecMode ? "exec" : "app-server";
  }

  async #markCodexOfficialClientRestricted(profileId, error) {
    if (this.#closed || !profileId) return;
    const key = formatProfileKey("codex", profileId);
    const prev = this.#metaStore.getProfileMeta(key);
    if (prev?.codexExecSuggested && prev?.reasonCode === "official_client_only") return;
    const classified = classifyProfileError(error);
    await this.#metaStore.setProfileMeta(key, {
      ...classified,
      reasonCode: "official_client_only",
      shortReason: "仅限官方CLI",
      codexExecSuggested: true,
      latencyMs: null,
      checkedAt: Math.floor(Date.now() / 1000),
    });
    await this.#broadcastProfilesUpdated().catch(() => null);
  }

  async #recordProfileFailure(provider, profileId, error, { broadcast = true } = {}) {
    if (this.#closed || !provider || !profileId || isIgnorableTurnError(error) || isTurnTimeoutError(error)) return;
    const key = formatProfileKey(provider, profileId);
    const prev = this.#metaStore.getProfileMeta(key);
    const classified = classifyProfileError(error);
    const patch = {
      ...classified,
      ...(provider === "codex" && classified.reasonCode === "official_client_only"
        ? { codexExecSuggested: true }
        : {}),
      latencyMs: null,
      checkedAt: Math.floor(Date.now() / 1000),
    };
    await this.#metaStore.setProfileMeta(key, patch);
    if (
      broadcast
      && (
        prev?.status !== classified.status
        || prev?.reasonCode !== classified.reasonCode
        || (patch.codexExecSuggested && !prev?.codexExecSuggested)
      )
    ) {
      await this.#broadcastProfilesUpdated().catch(() => null);
    }
  }

  async #collectProfileGroups() {
    const profileGroups = await Promise.all(
      this.providerList().map(async (provider) => {
        const rawProfiles = await provider.listProfiles().catch(() => []);
        const enriched = rawProfiles.map((p) => {
          const key = formatProfileKey(provider.id, p.id);
          const rawMeta = this.#metaStore.getProfileMeta(key);
          const health = normalizeProfileHealth(rawMeta, { installed: Boolean(p.installed) });
          const emailPrefix = p.account?.email ? String(p.account.email).split("@")[0] : "";
          const identityLabel = health.alias || emailPrefix || p.endpointLabel || p.account?.label || "";
          return {
            ...p,
            key,
            providerLabel: getProviderLabel(provider.id) || provider.label,
            health,
            identityLabel,
          };
        });
        const installedForSig = enriched.filter((p) => p && p.installed !== false && !p.health?.disabled);
        const currentSig = installedForSig.length >= 2 ? computeMultiProfileSignature(installedForSig) : "";
        const forFallback = enriched.map((item) => (
          currentSig && isAutoAliasUpgradeCandidate(item, currentSig)
            ? { ...item, health: { ...item.health, alias: "" } }
            : item
        ));
        const fallbackAliases = suggestFallbackDistinctAliases(forFallback);
        const withEffectiveAlias = enriched.map((item) => {
          const fallbackAlias = fallbackAliases[item.key];
          if (!fallbackAlias) return item;
          const needsUpgrade = currentSig ? isAutoAliasUpgradeCandidate(item, currentSig) : !item.health?.alias;
          if (!needsUpgrade) return item;
          return {
            ...item,
            health: { ...item.health, alias: fallbackAlias },
            identityLabel: fallbackAlias,
          };
        });
        const sortedProfiles = sortProfilesByHealth(withEffectiveAlias);
        const availableCount = sortedProfiles.filter(
          (p) => p.installed && !p.health?.disabled && p.health?.status !== "unavailable",
        ).length;
        return {
          provider: {
            id: provider.id,
            label: getProviderLabel(provider.id) || provider.label,
            short: provider.short || getProviderLabel(provider.id) || provider.label,
            installed: sortedProfiles.some((p) => p.installed),
            profileCount: sortedProfiles.length,
            availableCount,
            protocol: provider.isGenericAcp ? "acp" : "native",
            autoDiscovered: Boolean(provider.spec?.autoDiscovered),
            customConfigured: Boolean(provider.spec?.customConfigured),
            manualHint: provider.spec?.manualHint || "",
          },
          profiles: sortedProfiles,
          _rawEnriched: enriched,
        };
      }),
    );
    const allRawProfiles = profileGroups.flatMap((g) => g._rawEnriched || g.profiles);
    for (const g of profileGroups) {
      if (g._rawEnriched) {
        this.#maybeScheduleAutoAlias(g.provider.id, g._rawEnriched, allRawProfiles);
        delete g._rawEnriched;
      }
    }
    this.#cachedRawProfiles = profileGroups.flatMap((g) => g.profiles);
    this.#cachedRawProfilesAt = Date.now();
    return profileGroups;
  }

  #maybeScheduleAutoAlias(providerId, rawProfiles = [], allRawProfiles = []) {
    if (this.#closed) return;
    const installed = rawProfiles.filter((p) => p && p.installed !== false && !p.health?.disabled);
    if (installed.length < 2) return;
    const sig = computeMultiProfileSignature(installed);
    if (!sig) return;
    const pendingUnnamed = installed.filter((p) => isAutoAliasUpgradeCandidate(p, sig));
    if (!pendingUnnamed.length) return;
    const lockKey = `${providerId}:${sig}`;
    if (this.#autoAliasInFlight.has(lockKey)) return;

    this.#autoAliasInFlight.add(lockKey);
    void (async () => {
      try {
        const res = await resolveAutoProfileAliases({
          providerId,
          profiles: installed,
          allProfiles: allRawProfiles,
          env: this.#env,
          callLightweightAi: this.#callLightweightProfileAi,
        });
        const aliases = res?.aliases || {};
        let updatedAny = false;
        for (const p of pendingUnnamed) {
          const key = p.key || `${providerId}:${p.id}`;
          const latestMeta = this.#metaStore.getProfileMeta(key);
          const latestAlias = String(latestMeta?.alias || "").trim();
          const latestSource = String(latestMeta?.autoAliasSource || "").trim();
          const isAutoManaged = !latestAlias
            || (["ai", "fallback", "checked"].includes(latestSource) && latestMeta?.autoAliasSignature !== sig);
          if (!isAutoManaged) continue;
          const nextAlias = aliases[key];
          if (nextAlias) {
            await this.#metaStore.setProfileMeta(key, {
              alias: nextAlias,
              autoAliasSignature: sig,
              autoAliasSource: res.source || "fallback",
            });
            updatedAny = true;
          } else if (res.source === "ai") {
            await this.#metaStore.setProfileMeta(key, {
              autoAliasSignature: sig,
              autoAliasSource: "checked",
            });
          }
        }
        if (updatedAny && !this.#closed) {
          await this.#broadcastProfilesUpdated().catch(() => null);
        }
      } catch {
        // Ignore auto-alias background failures silently; deterministic fallback stays active.
      } finally {
        this.#autoAliasInFlight.delete(lockKey);
      }
    })();
  }

  async listProvidersAndProfiles({ refreshQuotas = false } = {}) {
    const profileGroups = await this.#collectProfileGroups();
    const providers = profileGroups.map((g) => g.provider);
    const rawProfiles = profileGroups.flatMap((g) => g.profiles);
    const quotaResult = this.#quotaService
      ? await this.#quotaService.collectAll(rawProfiles, { refresh: refreshQuotas }).catch(() => null)
      : null;
    const quotaByKey = quotaResult?.byKey || {};
    const profiles = rawProfiles.map((p) => {
      const key = p.key || `${p.provider}:${p.id}`;
      return {
        ...p,
        quota: quotaByKey[key] || null,
      };
    });
    const isUsable = (p) => Boolean(p?.installed && !p.health?.disabled && p.health?.status !== "unavailable");
    const defaultProfile = profiles.find((p) => isUsable(p) && p.provider === "antigravity" && p.id === "desktop")
      || profiles.find((p) => isUsable(p) && p.provider === "antigravity")
      || profiles.find((p) => isUsable(p))
      || profiles.find((p) => p.installed && p.provider === "antigravity" && p.id === "desktop")
      || profiles.find((p) => p.installed && p.provider === "antigravity")
      || profiles.find((p) => p.installed)
      || profiles[0]
      || null;
    if (this.#autoMaintainClis && this.#cliMaintenance) {
      this.#cliMaintenance.ensureMissingClis(profiles);
    }
    const cliStatus = this.#cliMaintenance ? this.#cliMaintenance.inspect(profiles) : {};
    return {
      providers,
      profiles,
      cliStatus,
      defaultProvider: defaultProfile?.provider || "codex",
      defaultProfileId: defaultProfile?.id || "default",
      quotasUpdatedAt: quotaResult?.updatedAt || null,
    };
  }

  async getCliStatus() {
    let rawProfiles = this.#cachedRawProfiles;
    if (!Array.isArray(rawProfiles)) {
      const groups = await this.#collectProfileGroups().catch(() => []);
      rawProfiles = groups.flatMap((g) => g.profiles);
    }
    return this.#cliMaintenance ? this.#cliMaintenance.inspect(rawProfiles) : {};
  }

  async repairCli(provider, { force = true } = {}) {
    if (!this.#cliMaintenance) throw new Error("CLI maintenance unavailable");
    return this.#cliMaintenance.installCli(provider, { force });
  }

  async checkCliUpdates({ force = false } = {}) {
    if (!this.#cliMaintenance) throw new Error("CLI maintenance unavailable");
    let rawProfiles = this.#cachedRawProfiles;
    if (!Array.isArray(rawProfiles)) {
      const groups = await this.#collectProfileGroups().catch(() => []);
      rawProfiles = groups.flatMap((g) => g.profiles);
    }
    return this.#cliMaintenance.checkUpdates(rawProfiles, { force });
  }

  async upgradeCli(provider, { force = true } = {}) {
    if (!this.#cliMaintenance) throw new Error("CLI maintenance unavailable");
    return this.#cliMaintenance.upgradeCli(provider, { force });
  }

  getExecutionStats(options = {}) {
    return this.#executionStats.snapshot(options);
  }

  async getTelemetry() {
    let rawProfiles = this.#cachedRawProfiles;
    if (!Array.isArray(rawProfiles) || (Date.now() - this.#cachedRawProfilesAt) >= 20_000) {
      await this.#collectProfileGroups().catch(() => []);
      rawProfiles = this.#cachedRawProfiles || [];
    }

    const activeTurnsByProvider = {};
    for (const threadId of this.#activeTurns.keys()) {
      try {
        const parsed = parseCompositeThreadId(threadId);
        if (!activeTurnsByProvider[parsed.provider]) {
          activeTurnsByProvider[parsed.provider] = [];
        }
        const metaTitle = this.#metaStore.get(threadId)?.customName || this.#threadTitleCache.get(threadId) || "";
        activeTurnsByProvider[parsed.provider].push({
          id: threadId,
          rawId: parsed.rawId,
          title: metaTitle,
        });
      } catch {
        // Ignore non-composite IDs.
      }
    }

    const queuedByProvider = {};
    const queuedByProfile = {};
    const seenQueuedThreadIds = new Set();
    for (const item of this.#queue.all()) {
      if (!item?.threadId) continue;
      seenQueuedThreadIds.add(item.threadId);
      try {
        const parsed = parseCompositeThreadId(item.threadId);
        const pKey = `${parsed.provider}:${parsed.profileId}`;
        queuedByProvider[parsed.provider] = (queuedByProvider[parsed.provider] || 0) + 1;
        queuedByProfile[pKey] = (queuedByProfile[pKey] || 0) + 1;
      } catch {}
    }
    for (const [threadId, nativeCount] of this.#nativeQueuedCache.entries()) {
      if (!(nativeCount > 0)) continue;
      try {
        const parsed = parseCompositeThreadId(threadId);
        const pKey = `${parsed.provider}:${parsed.profileId}`;
        queuedByProvider[parsed.provider] = (queuedByProvider[parsed.provider] || 0) + nativeCount;
        queuedByProfile[pKey] = (queuedByProfile[pKey] || 0) + nativeCount;
      } catch {}
    }

    return this.#telemetry.collectSnapshot({
      profiles: rawProfiles,
      activeTurnsByProvider,
      queuedByProvider,
      queuedByProfile,
    });
  }

  async listQuotas({ refresh = false } = {}) {
    const summary = await this.listProvidersAndProfiles({ refreshQuotas: refresh });
    if (refresh) {
      this.#broadcast("profiles_updated", summary);
    }
    const quotas = summary.profiles.map((p) => p.quota).filter(Boolean);
    const byKey = {};
    for (const q of quotas) {
      byKey[`${q.provider}:${q.profileId}`] = q;
    }
    return {
      updatedAt: summary.quotasUpdatedAt || Math.floor(Date.now() / 1000),
      quotas,
      byKey,
    };
  }

  async probeProfiles({ provider = "", profileId = "" } = {}) {
    await Promise.all(this.providerList().map((p) => p.refreshProfiles?.().catch(() => {})));
    const { profiles } = await this.listProvidersAndProfiles();
    const targets = profiles.filter((p) => {
      if (provider && p.provider !== provider) return false;
      if (profileId && p.id !== profileId) return false;
      return true;
    });
    if (!targets.length) {
      throw Object.assign(new Error("未找到匹配的智能体实例配置"), { status: 404 });
    }

    const results = await Promise.all(targets.map(async (target) => {
      const impl = this.getProvider(target.provider);
      if (!target.installed) {
        await this.#recordProfileFailure(target.provider, target.id, "未安装", { broadcast: false });
        return { provider: target.provider, profileId: target.id, key: target.key, ok: false, error: "未安装" };
      }
      try {
        const probeRes = await (impl.probeProfile
          ? impl.probeProfile(target.id)
          : impl.listModels(target.id).then((items) => ({ ok: true, latencyMs: null, modelCount: items?.length || 0 })));
        await this.#recordProfileSuccess(target.provider, target.id, {
          latencyMs: probeRes?.latencyMs ?? null,
          broadcast: false,
        });
        return {
          provider: target.provider,
          profileId: target.id,
          key: target.key,
          ok: true,
          latencyMs: probeRes?.latencyMs ?? null,
        };
      } catch (error) {
        await this.#recordProfileFailure(target.provider, target.id, error, { broadcast: false });
        return {
          provider: target.provider,
          profileId: target.id,
          key: target.key,
          ok: false,
          error: error?.message || "测通失败",
        };
      }
    }));

    const payload = await this.#broadcastProfilesUpdated();
    return { ok: true, results, ...payload };
  }

  async updateProfileMeta({ provider = "", profileId = "", disabled, alias, codexExecMode, codexExecSuggested } = {}) {
    const cleanProvider = String(provider || "").trim();
    const cleanProfileId = String(profileId || "").trim();
    if (!cleanProvider || !cleanProfileId) {
      throw Object.assign(new Error("provider 与 profileId 不能为空"), { status: 400 });
    }
    this.getProvider(cleanProvider);
    const key = formatProfileKey(cleanProvider, cleanProfileId);
    const patch = {};
    if (disabled !== undefined) patch.disabled = Boolean(disabled);
    if (alias !== undefined) {
      patch.alias = String(alias || "");
      patch.autoAliasSource = "manual";
    }
    if (codexExecMode !== undefined) {
      patch.codexExecMode = Boolean(codexExecMode);
      if (patch.codexExecMode) {
        const prev = this.#metaStore.getProfileMeta(key);
        if (prev?.reasonCode === "official_client_only" && prev?.status === "unavailable") {
          patch.status = "unknown";
          patch.reasonCode = "";
          patch.shortReason = "";
          patch.detail = "";
          patch.cooldownUntil = 0;
        }
      }
    }
    if (codexExecSuggested !== undefined) {
      patch.codexExecSuggested = Boolean(codexExecSuggested);
    }
    await this.#metaStore.setProfileMeta(key, patch);
    if (cleanProvider === "codex" && patch.codexExecMode) {
      const prefix = `codex:${cleanProfileId}:`;
      const hasActiveTurn = [...this.#activeTurns.keys()].some((id) => String(id).startsWith(prefix));
      if (!hasActiveTurn) {
        await this.getProvider("codex")?.closeProfile?.(cleanProfileId).catch(() => {});
      }
    }
    const payload = await this.#broadcastProfilesUpdated();
    return { ok: true, key, ...payload };
  }

  async createProfile({ provider = "", name = "", customHome = "" } = {}) {
    const cleanProvider = String(provider || "").trim().toLowerCase();
    const impl = this.getProvider(cleanProvider);
    const currentProfiles = await impl.listProfiles().catch(() => []);
    const existingHomes = currentProfiles.map((item) => item?.home || item?.cliConfigDir).filter(Boolean);
    const existingIds = currentProfiles.map((item) => item?.id).filter(Boolean);
    const created = await createManagedProfile({
      dataDir: this.#dataDir,
      provider: cleanProvider,
      name,
      customHome,
      existingHomes,
      existingIds,
    });
    await impl.refreshProfiles?.().catch(() => {});
    const key = formatProfileKey(cleanProvider, created.id);
    await this.#metaStore.setProfileMeta(key, {
      alias: created.name,
      autoAliasSource: "manual",
    });
    const payload = await this.#broadcastProfilesUpdated();
    return { ok: true, created, key, ...payload };
  }

  async deleteProfile({ provider = "", profileId = "" } = {}) {
    const cleanProvider = String(provider || "").trim().toLowerCase();
    const cleanProfileId = String(profileId || "").trim();
    if (!cleanProvider || !cleanProfileId) {
      throw Object.assign(new Error("provider 与 profileId 不能为空"), { status: 400 });
    }
    const impl = this.getProvider(cleanProvider);
    const prefix = `${cleanProvider}:${cleanProfileId}:`;
    for (const activeId of this.#activeTurns.keys()) {
      if (String(activeId).startsWith(prefix)) {
        throw Object.assign(new Error("该实例仍有正在运行的任务，请先停止后再移除"), {
          status: 409,
          code: "profile_busy",
        });
      }
    }
    const deleted = await deleteManagedProfile({
      dataDir: this.#dataDir,
      provider: cleanProvider,
      profileId: cleanProfileId,
    });
    await impl.closeProfile?.(cleanProfileId).catch(() => {});
    await impl.refreshProfiles?.().catch(() => {});
    const payload = await this.#broadcastProfilesUpdated();
    return { ok: true, deletedId: cleanProfileId, deleted, ...payload };
  }

  setTerminalService(terminalService) {
    this.#terminalService = terminalService || null;
  }

  async listProfileAuthInbox({ provider = "", profileId = "" } = {}) {
    const impl = this.getProvider(provider);
    if (typeof impl.listProfileAuthInbox !== "function") {
      throw Object.assign(new Error("当前智能体不支持凭证收集箱"), { status: 400 });
    }
    await impl.refreshProfiles?.();
    return impl.listProfileAuthInbox(profileId || "default");
  }

  async startProfileLogin({
    provider = "",
    profileId = "",
    mode = "",
    subMode = "",
    apiKey = "",
    baseUrl = "",
    model = "",
    authJson = "",
    archiveId = "",
    openOnHost = true,
  } = {}) {
    const cleanProvider = String(provider || "").trim().toLowerCase();
    const cleanProfileId = String(profileId || "").trim() || "default";
    const impl = this.getProvider(cleanProvider);
    await impl.refreshProfiles?.().catch(() => {});
    if (typeof impl.startProfileLogin !== "function") {
      throw Object.assign(new Error("当前智能体不支持托管登录引导"), { status: 400 });
    }
    const createLoginTerminal = this.#terminalService
      ? (opts = {}) => this.#terminalService.createSession({ ...opts, kind: "login" })
      : null;
    if (
      (cleanProvider === "codex" && (mode === "token" || mode === "restore-token" || mode === "apikey"))
      || (cleanProvider === "claude" && (mode === "apikey" || mode === "clear-apikey"))
    ) {
      const prefix = `${cleanProvider}:${cleanProfileId}:`;
      if ([...this.#activeTurns.keys()].some((id) => String(id).startsWith(prefix))) {
        throw Object.assign(new Error("该实例仍有任务运行，请等待完成或停止后再修改登录配置"), { status: 409, code: "profile_busy" });
      }
    }
    const result = await impl.startProfileLogin(cleanProfileId, {
      ...(mode ? { mode: String(mode).trim() } : {}),
      ...(subMode ? { subMode: String(subMode).trim() } : {}),
      ...(apiKey ? { apiKey: String(apiKey) } : {}),
      ...(baseUrl ? { baseUrl: String(baseUrl) } : {}),
      ...(model ? { model: String(model) } : {}),
      ...(authJson ? { authJson: String(authJson) } : {}),
      ...(archiveId ? { archiveId: String(archiveId) } : {}),
      openOnHost: openOnHost !== false,
      createLoginTerminal,
    });
    if (
      (cleanProvider === "codex" && (mode === "token" || mode === "restore-token" || mode === "refresh" || mode === "apikey"))
      || (cleanProvider === "claude" && (mode === "apikey" || mode === "clear-apikey"))
    ) {
      return { ...result, ...await this.#broadcastProfilesUpdated() };
    }
    return result;
  }

  async listModels({ provider = "", profileId = "", refresh = false } = {}) {
    if (provider) {
      const p = this.getProvider(provider);
      const { profiles } = await this.listProvidersAndProfiles();
      const scoped = profiles.filter((item) => item.provider === provider);
      const targetProfile = profileId || scoped.find((item) => !item.health?.disabled)?.id || scoped[0]?.id || "default";
      try {
        const models = await p.listModels(targetProfile, { refresh });
        return { data: models, provider, profileId: targetProfile };
      } catch (error) {
        void this.#recordProfileFailure(provider, targetProfile, error);
        throw error;
      }
    }

    const { profiles } = await this.listProvidersAndProfiles();
    const settled = await Promise.allSettled(
      this.providerList().map(async (p) => {
        const firstProfile = profiles.find((item) => item.provider === p.id && !item.health?.disabled)
          || profiles.find((item) => item.provider === p.id);
        if (!firstProfile?.installed && !firstProfile) return [];
        const items = await p.listModels(firstProfile?.id || "default", { refresh });
        return items;
      }),
    );
    const data = [];
    const byProvider = {};
    this.providerList().forEach((p, idx) => {
      const res = settled[idx];
      const list = res.status === "fulfilled" ? res.value : [];
      byProvider[p.id] = list;
      data.push(...list);
    });
    return { data, byProvider };
  }

  async #readNativeQueuedTurns(threadId) {
    try {
      const parsed = parseCompositeThreadId(threadId);
      const provider = this.getProvider(parsed.provider);
      if (typeof provider.listNativeQueuedTurns !== "function") return [];
      const items = await provider.listNativeQueuedTurns(parsed.profileId, parsed.rawId);
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  async #canDeliverQueuedTurn(entry) {
    if (!entry?.threadId) return false;
    if (!this.#startupRecoveryReady || this.#recoveringThreads.has(entry.threadId)) return false;
    if (this.#activeTurns.has(entry.threadId)) return false;
    try {
      const parsed = parseCompositeThreadId(entry.threadId);
      const provider = this.getProvider(parsed.provider);
      if (typeof provider.getActivity === "function") {
        const act = await provider.getActivity(parsed.profileId, parsed.rawId, { cursor: null }).catch(() => null);
        if (act?.live) return false;
        if (Array.isArray(act?.nativeQueuedTurns) && act.nativeQueuedTurns.length > 0) return false;
      }
    } catch {
      // Allow deliver attempt to fail fast or retry if provider lookup fails.
    }
    return true;
  }

  #setCachedThreadTitle(threadId, title) {
    if (!threadId || !title) return;
    if (this.#threadTitleCache.has(threadId)) {
      this.#threadTitleCache.delete(threadId);
    } else if (this.#threadTitleCache.size > 400) {
      const firstKey = this.#threadTitleCache.keys().next().value;
      if (firstKey !== undefined) this.#threadTitleCache.delete(firstKey);
    }
    this.#threadTitleCache.set(threadId, title);
  }

  #setCachedThreadContext(threadId, { cwd = "", rolloutPath = "" } = {}) {
    if (!threadId || (!cwd && !rolloutPath)) return;
    if (this.#threadCwdCache.has(threadId)) {
      this.#threadCwdCache.delete(threadId);
    } else if (this.#threadCwdCache.size > 1000) {
      const firstKey = this.#threadCwdCache.keys().next().value;
      if (firstKey !== undefined) this.#threadCwdCache.delete(firstKey);
    }
    this.#threadCwdCache.set(threadId, {
      cwd: String(cwd || "").trim(),
      rolloutPath: String(rolloutPath || "").trim(),
    });
  }

  #enrichThread(thread) {
    const applied = this.#metaStore.applyToThread(thread);
    this.#setCachedThreadContext(applied?.id, {
      cwd: applied?.cwd || "",
      rolloutPath: applied?.rolloutPath || applied?.path || "",
    });
    if (applied?.id && applied?.title) {
      this.#setCachedThreadTitle(applied.id, applied.title);
    }
    const titleResolved = applied;
    const goalState = this.#goalController.get(titleResolved.id) || titleResolved.goalState || null;
    const nativeQueuedCount = Number(titleResolved.nativeQueuedCount) || 0;
    if (titleResolved?.id) {
      if (nativeQueuedCount > 0) {
        this.#nativeQueuedCache.set(titleResolved.id, nativeQueuedCount);
      } else {
        this.#nativeQueuedCache.delete(titleResolved.id);
      }
    }
    const controlQueuedCount = this.#queue.list(titleResolved.id).length;
    const queuedCount = nativeQueuedCount + controlQueuedCount;
    const pendingReqs = this.pendingRequestsForThread(titleResolved.id);
    const pendingCount = pendingReqs.length;
    const blockingPendingCount = pendingReqs.filter((r) => r?.isBlocking !== false).length;
    const isLive = Boolean(titleResolved.live || this.#activeTurns.has(titleResolved.id));
    let lastTurnStatus = "";
    let lastError = "";
    let lastErrorAt = 0;
    if (isLive) {
      if (titleResolved.id) this.#threadLastErrors.delete(titleResolved.id);
    } else {
      const providerErrMsg = String(titleResolved.lastError || "").trim();
      const providerFailed = titleResolved.lastTurnStatus === "failed" || Boolean(providerErrMsg);
      const lastTurn = Array.isArray(titleResolved.turns) && titleResolved.turns.length
        ? titleResolved.turns[titleResolved.turns.length - 1]
        : null;
      const historyClearedError = Boolean(lastTurn && lastTurn.status !== "failed");
      if (providerFailed) {
        lastTurnStatus = "failed";
        lastError = providerErrMsg || "执行失败";
        lastErrorAt = Number(titleResolved.lastErrorAt) || Number(titleResolved.updatedAt) || 0;
      } else if (historyClearedError) {
        if (titleResolved.id) this.#threadLastErrors.delete(titleResolved.id);
      } else if (titleResolved.id && this.#threadLastErrors.has(titleResolved.id)) {
        const memErr = this.#threadLastErrors.get(titleResolved.id);
        const threadUpdated = Number(titleResolved.updatedAt) || 0;
        if (threadUpdated > 0 && memErr.at > 0 && threadUpdated > memErr.at + 5) {
          this.#threadLastErrors.delete(titleResolved.id);
        } else {
          lastTurnStatus = "failed";
          lastError = memErr.message || "执行失败";
          lastErrorAt = memErr.at || 0;
        }
      }
    }
    return {
      ...titleResolved,
      live: isLive,
      lastTurnStatus,
      lastError,
      lastErrorAt,
      goalState,
      queuedCount,
      pendingCount,
      blockingPendingCount,
      ...(this.#followUpSummarizing.has(titleResolved.id) ? { followUpSummarizing: true } : {}),
    };
  }

  async listThreads({
    provider = "",
    profileId = "",
    archived = "0",
    limit = 300,
  } = {}) {
    const effectiveLimit = Math.max(1, Number(limit) || 300);
    const scopeKey = `${provider}|${profileId}|${archived}`;
    const existing = this.#listThreadsInFlight.get(scopeKey);
    if (existing && existing.limit >= effectiveLimit) {
      const res = await existing.promise;
      const { threads, installedProviders, ...rest } = res;
      return { ...rest, threads: selectThreadList(threads, effectiveLimit, installedProviders) };
    }

    const runPromise = (async () => {
      const { profiles } = await this.listProvidersAndProfiles();
      const targetProfiles = profiles.filter((p) => {
        if (provider && p.provider !== provider) return false;
        if (profileId && p.id !== profileId) return false;
        return Boolean(p.installed || provider);
      });

      const warnings = [];
      const settled = await Promise.allSettled(
        targetProfiles.map(async (profile) => {
          const impl = this.getProvider(profile.provider);
          return impl.listThreads(profile.id, {
            limit: effectiveLimit,
            includeArchived: archived === "1" || archived === "all" || this.#metaStore.hasUnarchivedOverrides(),
          });
        }),
      );

      const allThreads = [];
      for (const forkEntry of this.#forkStore.listPending()) {
        if (provider && forkEntry.provider !== provider) continue;
        if (profileId && forkEntry.profileId !== profileId) continue;
        allThreads.push(this.#enrichThread(forkEntry));
      }
      settled.forEach((result, idx) => {
        const prof = targetProfiles[idx];
        if (result.status === "fulfilled") {
          for (const t of result.value || []) {
            allThreads.push(this.#enrichThread(t));
          }
        } else {
          warnings.push({
            provider: prof.provider,
            profileId: prof.id,
            message: result.reason?.message || "读取会话列表失败",
          });
        }
      });

      const filtered = allThreads.filter((t) => {
        if (isInternalAssistantThread(t)) return false;
        if (archived === "all") return true;
        if (archived === "1") return Boolean(t.archived);
        return !t.archived;
      });

      filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return {
        threads: filtered,
        installedProviders: provider ? null : new Set(targetProfiles.filter((p) => p.installed).map((p) => p.provider)),
        projectsMeta: this.#metaStore.listProjects(),
        warnings,
      };
    })();

    const entry = { limit: effectiveLimit, promise: runPromise };
    if (!existing || effectiveLimit > existing.limit) {
      this.#listThreadsInFlight.set(scopeKey, entry);
    }
    try {
      const res = await runPromise;
      const { threads, installedProviders, ...rest } = res;
      return { ...rest, threads: selectThreadList(threads, effectiveLimit, installedProviders) };
    } finally {
      if (this.#listThreadsInFlight.get(scopeKey) === entry) {
        this.#listThreadsInFlight.delete(scopeKey);
      }
    }
  }

  async #collectSearchProfileDescriptors() {
    const descriptors = [];
    for (const provider of this.providerList()) {
      const profiles = await provider.listProfiles?.().catch(() => []) || [];
      if (provider.id === "claude") {
        const desktopMetas = new Map();
        for (const p of profiles) {
          if (p?.isDesktopInstance) {
            const meta = await readClaudeDesktopSessionsMeta(p).catch(() => ({ claimedIds: new Set() }));
            desktopMetas.set(p.id, meta.claimedIds || new Set());
          }
        }
        for (const p of profiles) {
          const histDir = p.historyDir || p.home || "";
          const excludedIds = new Set();
          let claimedIds = null;
          if (p?.isDesktopInstance) {
            claimedIds = [...(desktopMetas.get(p.id) || [])];
          } else {
            const resolvedHist = histDir ? resolve(histDir) : "";
            for (const sibling of profiles) {
              if (sibling.id === p.id || !sibling.isDesktopInstance) continue;
              const sibHist = sibling.historyDir || sibling.home || "";
              if (sibHist && resolve(sibHist) === resolvedHist) {
                for (const cid of desktopMetas.get(sibling.id) || []) {
                  excludedIds.add(cid);
                }
              }
            }
          }
          descriptors.push({
            provider: "claude",
            profileId: p.id,
            profileLabel: p.label || PROVIDER_LABELS.claude,
            home: p.home || "",
            historyDir: p.historyDir || p.home || "",
            cliConfigDir: p.cliConfigDir || p.home || "",
            ...(claimedIds ? { claimedIds } : {}),
            ...(excludedIds.size > 0 ? { excludedIds: [...excludedIds] } : {}),
          });
        }
        continue;
      }

      for (const p of profiles) {
        descriptors.push({
          provider: provider.id,
          profileId: p.id,
          profileLabel: p.label || getProviderLabel(provider.id) || provider.label,
          home: p.home || p.grokHome || "",
          profileType: p.profileType || p.id,
          ...(provider.id === "qoder" ? { dataDir: this.#dataDir } : {}),
          ...(provider.isGenericAcp ? { dataDir: this.#dataDir, threadsFile: provider.threadsFile } : {}),
        });
      }
    }
    return descriptors;
  }

  startSearchIndex() {
    this.#searchIndex?.start();
  }

  async syncSearchIndexNow() {
    return this.#searchIndex ? this.#searchIndex.syncNow() : { ready: false, indexing: false };
  }

  getSearchIndexStatus() {
    return this.#searchIndex ? this.#searchIndex.getStatus() : { ready: false, indexing: false };
  }

  async searchThreads({
    query = "",
    provider = "",
    profileId = "",
    archived = "0",
    cwd = "",
    limit = 60,
  } = {}) {
    await this.#metaStore.load().catch(() => {});
    const projectsMeta = this.#metaStore.listProjects();
    const res = this.#searchIndex
      ? await this.#searchIndex.searchAsync({ query, provider, profileId, archived, cwd, limit, projectsMeta })
      : { query: String(query || ""), terms: splitSearchTerms(query), hits: [], indexStatus: { ready: false, indexing: false } };

    const seenIds = new Set();
    const threads = [];
    for (const hit of res.hits || []) {
      const base = hit.thread;
      if (!base?.id || seenIds.has(base.id)) continue;
      if (isInternalSubagentThread(base) || isInternalVoiceCallThread(base)) continue;
      seenIds.add(base.id);
      const enriched = this.#enrichThread(base);
      if (isInternalAssistantThread(enriched)) continue;
      if (archived === "0" && enriched.archived) continue;
      if (archived === "1" && !enriched.archived) continue;
      threads.push({
        ...enriched,
        searchMatch: hit.searchMatch,
      });
    }

    const terms = res.terms || [];
    const normFilterCwd = cwd ? (normalizeProjectCwd(cwd) || cwd) : "";
    if (terms.length > 0) {
      const lowerTerms = terms.map((t) => t.toLowerCase());
      for (const forkEntry of this.#forkStore.listPending()) {
        if (!forkEntry?.id || seenIds.has(forkEntry.id)) continue;
        if (provider && provider !== "all" && forkEntry.provider !== provider) continue;
        if (profileId && profileId !== "all" && forkEntry.profileId !== profileId) continue;
        const enriched = this.#enrichThread(forkEntry);
        if (isInternalAssistantThread(enriched)) continue;
        if (archived === "0" && enriched.archived) continue;
        if (archived === "1" && !enriched.archived) continue;
        const normCwd = normalizeProjectCwd(enriched.cwd) || enriched.cwd;
        if (normFilterCwd && normCwd !== normFilterCwd) continue;
        const alias = String(projectsMeta?.[normCwd]?.alias || "").trim();
        const hay = [
          enriched.title,
          enriched.preview,
          enriched.cwd,
          alias,
          enriched.provider,
          enriched.profileLabel,
        ].join(" ").toLowerCase();
        if (lowerTerms.every((t) => hay.includes(t))) {
          seenIds.add(enriched.id);
          threads.unshift({
            ...enriched,
            searchMatch: {
              matchSource: "meta",
              matchRole: "",
              matchSnippet: "",
              matchCount: 1,
            },
          });
        }
      }
    }

    return {
      query: res.query,
      terms,
      threads: threads.slice(0, Math.max(1, Number(limit) || 60)),
      indexStatus: res.indexStatus,
    };
  }

  listProjectsMeta() {
    return this.#metaStore.listProjects();
  }

  async updateProjectMeta(cwd, patch = {}) {
    const meta = await this.#metaStore.setProjectMeta(cwd, patch);
    const projectsMeta = this.#metaStore.listProjects();
    this.#broadcast("project_meta_updated", { cwd, meta, projectsMeta });
    return { ok: true, cwd, meta, projectsMeta };
  }

  async #listExplicitThreadFilePaths(compositeId, threadCwd = "", readResult = null) {
    const result = readResult || await this.readThread(compositeId, { detail: "auto", limit: 30 }).catch(() => null);
    const turns = Array.isArray(result?.thread?.turns) ? result.thread.turns : [];
    const cwd = threadCwd || result?.thread?.cwd || "";
    const resolvedSet = new Set();
    const addCandidateRef = (raw) => {
      const str = String(raw || "").trim();
      if (!str) return;
      const { cleanPath } = splitFilePathAndAnchor(str);
      if (!cleanPath || cleanPath.includes("\0")) return;
      const abs = isAbsolute(cleanPath) ? resolve(cleanPath) : (cwd ? resolve(cwd, cleanPath) : "");
      if (abs) resolvedSet.add(abs);
    };

    for (const turn of turns) {
      for (const item of Array.isArray(turn?.items) ? turn.items : []) {
        if (!item || typeof item !== "object") continue;
        if (Array.isArray(item.media)) {
          for (const m of item.media) {
            if (m?.path) addCandidateRef(m.path);
          }
        }
        if (item.type === "userMessage" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part?.path) addCandidateRef(part.path);
            if (part?.type === "text" && part.text) {
              for (const ref of extractFileRefsFromMarkdownText(part.text)) addCandidateRef(ref);
            }
          }
        } else if (item.type === "agentMessage" && item.text) {
          for (const ref of extractFileRefsFromMarkdownText(item.text)) addCandidateRef(ref);
        } else if (item.type === "imageGeneration" || item.type === "ImageGeneration") {
          if (item.savedPath || item.saved_path) addCandidateRef(item.savedPath || item.saved_path);
        } else if (item.type === "imageView" || item.type === "ImageView") {
          if (item.path || item.file_path || item.filePath) addCandidateRef(item.path || item.file_path || item.filePath);
        } else if (item.type === "reasoning") {
          const texts = [
            ...(Array.isArray(item.summary) ? item.summary : (typeof item.summary === "string" ? [item.summary] : [])),
            ...(Array.isArray(item.content) ? item.content.map((p) => (typeof p === "string" ? p : (p?.text || ""))) : (typeof item.content === "string" ? [item.content] : [])),
            typeof item.text === "string" ? item.text : "",
          ];
          for (const t of texts) {
            for (const ref of extractFileRefsFromMarkdownText(t)) addCandidateRef(ref);
          }
        } else if (item.type === "commandExecution") {
          for (const ref of extractFileRefsFromMarkdownText(item.aggregatedOutput || item.output || "")) addCandidateRef(ref);
          for (const ref of extractFileRefsFromMarkdownText(item.command || "")) addCandidateRef(ref);
        } else if (item.type === "fileChange" && item.changes) {
          if (Array.isArray(item.changes)) {
            for (const ch of item.changes) {
              if (ch?.path) addCandidateRef(ch.path);
            }
          } else if (typeof item.changes === "object") {
            for (const key of Object.keys(item.changes)) addCandidateRef(key);
          }
        } else if (item.type === "mcpToolCall") {
          if (item.arguments && typeof item.arguments === "object") {
            const a = item.arguments;
            for (const k of ["Path", "path", "TargetFile", "AbsolutePath", "File", "file_path", "outputPath", "output_path", "savePath", "savedPath"]) {
              if (a[k]) addCandidateRef(a[k]);
            }
          }
          if (Array.isArray(item.result?.content)) {
            for (const part of item.result.content) {
              if (part?.path) addCandidateRef(part.path);
              if (part?.type === "text" && part.text) {
                for (const ref of extractFileRefsFromMarkdownText(part.text)) addCandidateRef(ref);
              }
            }
          }
        }
      }
    }
    return resolvedSet;
  }

  async #resolveScopedThreadFile(compositeId, rawPath, {
    imagesOnly = false,
    maxBytes = MAX_PREVIEW_OUTPUT_FILE_BYTES,
    allowEmpty = true,
    allowDirectory = false,
  } = {}) {
    const cleanId = String(compositeId || "").trim();
    const rawStr = String(rawPath || "").trim();
    if (!cleanId || !rawStr || rawStr.includes("\0")) {
      throw Object.assign(new Error("缺少有效的会话或文件路径"), { status: 400 });
    }
    let parsed;
    try {
      parsed = parseCompositeThreadId(cleanId);
    } catch {
      throw Object.assign(new Error("无效的会话 ID"), { status: 400 });
    }

    const { cleanPath: decodedInput, startLine, endLine } = splitFilePathAndAnchor(rawStr);
    if (!decodedInput || decodedInput.includes("\0")) {
      throw Object.assign(new Error("文件路径无效"), { status: 400 });
    }

    const ext = extname(decodedInput).toLowerCase();
    const allowCodexGenerated = Boolean(imagesOnly || isMediaOutputExt(ext));
    const mimeType = imagesOnly ? ALLOWED_PREVIEW_IMAGE_MIMES[ext] : "";
    if (imagesOnly && !mimeType) {
      throw Object.assign(new Error("仅支持预览 png、jpg、jpeg、webp 或 gif 本地图片"), { status: 403 });
    }
    if (isBlockedPreviewFile(decodedInput, { allowCodexGenerated })) {
      throw Object.assign(new Error("禁止访问受保护或敏感文件"), { status: 403 });
    }

    let cachedCtx = this.#threadCwdCache.get(cleanId) || null;
    if (!cachedCtx?.cwd) {
      const impl = this.getProvider(parsed.provider);
      if (typeof impl.resolveThreadContext === "function") {
        const ctx = await impl.resolveThreadContext(parsed.profileId, parsed.rawId).catch(() => null);
        if (ctx?.cwd) {
          cachedCtx = ctx;
          this.#setCachedThreadContext(cleanId, ctx);
        }
      }
    }

    let readResult = null;
    if (!cachedCtx?.cwd && !isAbsolute(decodedInput)) {
      readResult = await this.readThread(cleanId, { detail: "auto", limit: 12 }).catch(() => null);
      cachedCtx = this.#threadCwdCache.get(cleanId) || (readResult?.thread?.cwd ? { cwd: readResult.thread.cwd } : null);
    }

    const homeDir = resolveUserHome();
    const isAbsInput = isAbsolute(decodedInput);
    const threadCwd = String(cachedCtx?.cwd || "").trim();
    const cwdAllowedBase = Boolean(threadCwd && threadCwd !== "/" && !isUserHomePath(threadCwd, homeDir));

    let targetPath = isAbsInput
      ? resolve(decodedInput)
      : (threadCwd ? resolve(threadCwd, decodedInput) : "");

    // If agent cited only a bare filename (e.g. `提交计划.md` or `scene-01-分镜.png`), boundedly locate inside workspace.
    if (
      !isAbsInput
      && cwdAllowedBase
      && targetPath
      && !decodedInput.includes("/")
      && !decodedInput.includes("\\")
      && decodedInput !== "."
      && decodedInput !== ".."
    ) {
      const directStat = await stat(targetPath).catch(() => null);
      if (!directStat?.isFile() && !(allowDirectory && directStat?.isDirectory())) {
        const matched = await findWorkspaceFileByBasename(threadCwd, decodedInput);
        if (matched) targetPath = matched;
      }
    }

    if (!targetPath || isBlockedPreviewFile(targetPath, { allowCodexGenerated })) {
      throw Object.assign(new Error("禁止访问该文件路径"), { status: 403 });
    }

    const tmpDir = resolve(os.tmpdir());
    const realTmpDir = await realpath(tmpDir).catch(() => tmpDir);
    const agyBrainDir = homeDir ? resolve(homeDir, ".gemini", "antigravity", "brain") : "";
    const realAgyBrainDir = agyBrainDir ? await realpath(agyBrainDir).catch(() => agyBrainDir) : "";
    const codexGenDir = homeDir ? resolve(homeDir, ".codex", "generated_images") : "";
    const realCodexGenDir = codexGenDir ? await realpath(codexGenDir).catch(() => codexGenDir) : "";
    const codexVizDir = homeDir ? resolve(homeDir, ".codex", "visualizations") : "";
    const realCodexVizDir = codexVizDir ? await realpath(codexVizDir).catch(() => codexVizDir) : "";
    const dshAttachmentsDir = homeDir ? resolve(homeDir, ".dsh", "attachments") : "";
    const realDshAttachmentsDir = dshAttachmentsDir ? await realpath(dshAttachmentsDir).catch(() => dshAttachmentsDir) : "";
    const uploadsDir = resolve(this.#dataDir, "uploads");
    const realUploadsDir = await realpath(uploadsDir).catch(() => uploadsDir);
    const wechatInboxDir = resolve(this.#dataDir, "wechat-inbox");
    const realWechatInboxDir = await realpath(wechatInboxDir).catch(() => wechatInboxDir);
    const inlineScopeHash = createHash("sha256").update(cleanId).digest("hex").slice(0, 16);
    const inlinePreviewDir = resolve(this.#dataDir, "image-previews", "inline", inlineScopeHash);
    const realInlinePreviewDir = await realpath(inlinePreviewDir).catch(() => inlinePreviewDir);

    const inWorkspaceLogical = cwdAllowedBase && isSubpathOrEqual(threadCwd, targetPath);
    const isCodexTempClip = imagesOnly && /^codex-clipboard-/i.test(basename(targetPath));
    const inTempLogical = isAbsInput
      && isCodexTempClip
      && (isSubpathOrEqual(tmpDir, targetPath) || isSubpathOrEqual(realTmpDir, targetPath));
    const inAgyBrainLogical = Boolean(isAbsInput && agyBrainDir && (
      isSubpathOrEqual(agyBrainDir, targetPath) || isSubpathOrEqual(realAgyBrainDir, targetPath)
    ));
    const inCodexGeneratedLogical = Boolean(
      allowCodexGenerated
      && parsed.provider === "codex"
      && isAbsInput
      && (
        (codexGenDir && (isSubpathOrEqual(codexGenDir, targetPath) || isSubpathOrEqual(realCodexGenDir, targetPath)))
        || (codexVizDir && (isSubpathOrEqual(codexVizDir, targetPath) || isSubpathOrEqual(realCodexVizDir, targetPath)))
      ),
    );
    const inDshAttachmentsLogical = Boolean(isAbsInput && dshAttachmentsDir && (
      isSubpathOrEqual(dshAttachmentsDir, targetPath) || isSubpathOrEqual(realDshAttachmentsDir, targetPath)
    ));
    const inUploadsLogical = Boolean(isAbsInput && (
      isSubpathOrEqual(uploadsDir, targetPath)
      || isSubpathOrEqual(realUploadsDir, targetPath)
      || isSubpathOrEqual(wechatInboxDir, targetPath)
      || isSubpathOrEqual(realWechatInboxDir, targetPath)
    ));
    const inInlinePreviewLogical = Boolean(
      imagesOnly
      && isAbsInput
      && (isSubpathOrEqual(inlinePreviewDir, targetPath) || isSubpathOrEqual(realInlinePreviewDir, targetPath)),
    );

    let explicitlyAttached = false;
    let explicitBaseDir = "";
    if (!isAbsInput && !inWorkspaceLogical) {
      throw Object.assign(new Error(imagesOnly ? "禁止通过相对路径越界访问工作区外图片" : "禁止通过相对路径越界访问工作区外文件"), { status: 403 });
    }
    const normExplicitKey = (p) => (process.platform === "win32" ? String(p || "").replace(/\\/g, "/").toLowerCase() : String(p || ""));
    if (!inWorkspaceLogical && !inTempLogical && !inAgyBrainLogical && !inCodexGeneratedLogical && !inDshAttachmentsLogical && !inUploadsLogical && !inInlinePreviewLogical) {
      const explicitSet = await this.#listExplicitThreadFilePaths(cleanId, threadCwd, readResult);
      const targetKey = normExplicitKey(targetPath);
      explicitlyAttached = explicitSet.has(targetPath)
        || Array.from(explicitSet).some((cand) => normExplicitKey(cand) === targetKey);
      if (!explicitlyAttached) {
        for (const cand of explicitSet) {
          if (!cand || cand === "/" || isUserHomePath(cand, homeDir) || isBlockedPreviewFile(cand)) continue;
          if (!isSubpathOrEqual(cand, targetPath)) continue;
          const candStat = await stat(cand).catch(() => null);
          if (candStat?.isDirectory()) {
            explicitlyAttached = true;
            explicitBaseDir = cand;
            break;
          }
        }
      }
      if (!explicitlyAttached) {
        throw Object.assign(new Error(imagesOnly ? "仅允许预览当前工作区或会话附件中的图片" : "仅允许预览当前工作区或本会话产出的文件"), { status: 403 });
      }
    }

    const info = await stat(targetPath).catch(() => null);
    const isDirectory = Boolean(info?.isDirectory());
    if (!info || (!info.isFile() && !(allowDirectory && !imagesOnly && isDirectory))) {
      if (imagesOnly && parsed.provider === "codex") {
        const recovered = await recoverCodexImagePreview({
          rolloutPath: cachedCtx?.rolloutPath,
          targetPath,
          cwd: threadCwd,
          cacheDir: resolve(this.#dataDir, "image-previews"),
          maxBytes,
        }).catch(() => null);
        if (recovered) return recovered;
      }
      if (!imagesOnly && isDirectory && !allowDirectory) {
        throw Object.assign(new Error("目标是文件夹，不支持直接下载"), { status: 400 });
      }
      throw Object.assign(new Error(imagesOnly ? "图片文件不存在" : "文件不存在"), { status: 404 });
    }
    if (isDirectory && (targetPath === "/" || isUserHomePath(targetPath, homeDir))) {
      throw Object.assign(new Error("禁止访问该目录路径"), { status: 403 });
    }
    if (!isDirectory && ((!allowEmpty && info.size <= 0) || info.size > maxBytes)) {
      throw Object.assign(new Error("文件大小超出预览限制"), { status: 403 });
    }

    const realTarget = await realpath(targetPath).catch(() => targetPath);
    if (isBlockedPreviewFile(realTarget, { allowCodexGenerated })) {
      throw Object.assign(new Error("禁止访问受保护或敏感文件"), { status: 403 });
    }
    if (isDirectory && (realTarget === "/" || isUserHomePath(realTarget, homeDir))) {
      throw Object.assign(new Error("禁止访问该目录路径"), { status: 403 });
    }

    if (explicitBaseDir) {
      const realExplicitBase = await realpath(explicitBaseDir).catch(() => explicitBaseDir);
      if (!isSubpathOrEqual(realExplicitBase, realTarget)) {
        throw Object.assign(new Error("禁止访问目录外符号链接文件"), { status: 403 });
      }
    } else if (inWorkspaceLogical && !inTempLogical && !inAgyBrainLogical && !inCodexGeneratedLogical && !explicitlyAttached) {
      const realCwd = await realpath(threadCwd).catch(() => threadCwd);
      if (!isSubpathOrEqual(realCwd, realTarget)) {
        const explicitSet = await this.#listExplicitThreadFilePaths(cleanId, threadCwd, readResult);
        if (!explicitSet.has(targetPath) && !explicitSet.has(realTarget)) {
          throw Object.assign(new Error("禁止通过越界符号链接访问工作区外文件"), { status: 403 });
        }
      }
    } else if ((inTempLogical || inAgyBrainLogical || inCodexGeneratedLogical || inDshAttachmentsLogical || inUploadsLogical || inInlinePreviewLogical) && !inWorkspaceLogical && !explicitlyAttached) {
      const inRealTemp = isSubpathOrEqual(realTmpDir, realTarget);
      const inRealAgy = Boolean(realAgyBrainDir && isSubpathOrEqual(realAgyBrainDir, realTarget));
      const inRealCodexGen = Boolean(
        (realCodexGenDir && isSubpathOrEqual(realCodexGenDir, realTarget))
        || (realCodexVizDir && isSubpathOrEqual(realCodexVizDir, realTarget)),
      );
      const inRealDsh = Boolean(realDshAttachmentsDir && isSubpathOrEqual(realDshAttachmentsDir, realTarget));
      const inRealUploads = isSubpathOrEqual(realUploadsDir, realTarget) || isSubpathOrEqual(realWechatInboxDir, realTarget);
      const inRealInlinePreview = isSubpathOrEqual(realInlinePreviewDir, realTarget);
      if (!inRealTemp && !inRealAgy && !inRealCodexGen && !inRealDsh && !inRealUploads && !inRealInlinePreview) {
        throw Object.assign(new Error("禁止访问目录外符号链接文件"), { status: 403 });
      }
    }

    if (imagesOnly) {
      const fh = await open(realTarget, "r");
      try {
        const header = Buffer.allocUnsafe(12);
        const { bytesRead } = await fh.read(header, 0, 12, 0);
        if (!hasValidImageMagic(header.subarray(0, bytesRead), ext)) {
          throw Object.assign(new Error("文件内容不是有效的图片格式"), { status: 403 });
        }
      } finally {
        await fh.close().catch(() => {});
      }
    }

    const displayPath = cwdAllowedBase && inWorkspaceLogical
      ? (relative(threadCwd, targetPath) || basename(targetPath))
      : targetPath;

    return {
      filePath: realTarget,
      name: basename(realTarget),
      displayPath,
      mimeType,
      size: isDirectory ? 0 : info.size,
      mtimeMs: info.mtimeMs,
      startLine,
      endLine,
      isDirectory,
    };
  }

  async resolveThreadImageFile(compositeId, rawPath) {
    return this.#resolveScopedThreadFile(compositeId, rawPath, {
      imagesOnly: true,
      maxBytes: MAX_PREVIEW_IMAGE_BYTES,
      allowEmpty: false,
    });
  }

  async resolveThreadOutputFile(compositeId, rawPath, { allowDirectory = false } = {}) {
    const cleanRef = String(rawPath || "").trim();
    const { cleanPath } = splitFilePathAndAnchor(cleanRef);
    const ext = extname(cleanPath).toLowerCase();
    const isRaster = Boolean(ALLOWED_PREVIEW_IMAGE_MIMES[ext]);
    return this.#resolveScopedThreadFile(compositeId, rawPath, {
      imagesOnly: isRaster,
      maxBytes: isRaster ? MAX_PREVIEW_IMAGE_BYTES : MAX_PREVIEW_OUTPUT_FILE_BYTES,
      allowEmpty: !isRaster,
      allowDirectory: Boolean(allowDirectory) && !isRaster,
    });
  }

  async resolveThreadRevealTarget(compositeId, rawPath) {
    return this.#resolveScopedThreadFile(compositeId, rawPath, {
      imagesOnly: false,
      maxBytes: Number.MAX_SAFE_INTEGER,
      allowEmpty: true,
      allowDirectory: true,
    });
  }

  /**
   * Persist pasted or dropped non-image files into `<dataDir>/uploads/<batch>` so agents
   * and the file preview endpoint can reference them by absolute local path.
   */
  async saveUploadedFiles({ threadId = "", files = [] } = {}) {
    if (this.#closed) {
      throw Object.assign(new Error("会话中心已关闭"), { status: 409 });
    }
    const list = Array.isArray(files) ? files : [];
    if (!list.length) {
      throw Object.assign(new Error("未收到任何文件"), { status: 400 });
    }
    const MAX_FILES = 10;
    const MAX_SINGLE_BYTES = 40 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
    if (list.length > MAX_FILES) {
      throw Object.assign(new Error(`单次最多上传 ${MAX_FILES} 个文件`), { status: 400 });
    }

    const decodedItems = [];
    let totalBytes = 0;
    for (const item of list) {
      const safeName = sanitizeUploadedFilename(item?.name);
      if (typeof item?.dataBase64 !== "string") {
        throw Object.assign(new Error(`文件 ${safeName} 缺少内容数据`), { status: 400 });
      }
      const rawBase64 = item.dataBase64.trim();
      const buf = rawBase64 ? Buffer.from(rawBase64, "base64") : Buffer.alloc(0);
      if (buf.length > MAX_SINGLE_BYTES) {
        throw Object.assign(new Error(`文件 ${safeName} 超过 40 MB 上限`), { status: 413 });
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw Object.assign(new Error("单次上传文件总大小超过 60 MB 上限"), { status: 413 });
      }
      decodedItems.push({
        name: safeName,
        mimeType: String(item?.type || "").trim() || "application/octet-stream",
        buffer: buf,
      });
    }

    const uploadsRoot = resolve(this.#dataDir, "uploads");
    const batchId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const batchDir = resolve(uploadsRoot, batchId);
    await mkdir(batchDir, { recursive: true });

    const usedNames = new Set();
    const savedFiles = [];
    for (const entry of decodedItems) {
      let candidateName = entry.name;
      if (usedNames.has(candidateName.toLowerCase())) {
        const ext = extname(candidateName);
        const stem = ext ? candidateName.slice(0, -ext.length) : candidateName;
        let idx = 1;
        while (usedNames.has(`${stem}-${idx}${ext}`.toLowerCase())) idx += 1;
        candidateName = `${stem}-${idx}${ext}`;
      }
      usedNames.add(candidateName.toLowerCase());
      const targetPath = resolve(batchDir, candidateName);
      if (!isSubpathOrEqual(batchDir, targetPath)) {
        throw Object.assign(new Error("非法文件名"), { status: 400 });
      }
      await writeFile(targetPath, entry.buffer);
      savedFiles.push({
        name: candidateName,
        path: targetPath,
        size: entry.buffer.length,
        mimeType: entry.mimeType,
      });
    }

    await pruneUploadsDir(uploadsRoot, { keepBatchName: batchId }).catch(() => {});

    return {
      ok: true,
      threadId: String(threadId || "").trim(),
      files: savedFiles,
    };
  }

  async #prepareThreadForRead(compositeId, enriched, { detail = "auto" } = {}) {
    if (detail === "full") return enriched;
    let thread = this.#dataDir
      ? await offloadOversizedThreadInlineImages(enriched, {
        cacheDir: resolve(this.#dataDir, "image-previews"),
        threadKey: compositeId,
      })
      : enriched;
    thread = await annotateThreadTraceMedia(thread, { cwd: thread?.cwd || "" });
    thread = capOversizedThreadToolOutputs(capOversizedThreadInlineImages(thread));
    if (detail === "compact") {
      thread = compactThreadProcessItems(thread);
    }
    return thread;
  }

  async readThread(compositeId, { cursor = null, detail = "auto", limit = 20, passive = false } = {}) {
    const forkDraft = this.#forkStore.get(compositeId);
    if (forkDraft?.materializedThreadId) {
      return this.readThread(forkDraft.materializedThreadId, { cursor, detail, limit, passive });
    }
    if (forkDraft && !forkDraft.materializedThreadId) {
      const prefixTurns = await this.#forkStore.getPrefixTurns(forkDraft.id);
      const enriched = this.#enrichThread({
        ...forkDraft,
        turns: prefixTurns,
      }, { fromReadThread: true });
      const thread = await this.#prepareThreadForRead(compositeId, enriched, { detail });
      return {
        thread,
        hasMoreTurns: false,
        totalTurns: thread.turns.length,
        activityCursor: "fork:0",
        pendingRequests: [],
        queuedTurns: [],
        goalState: thread.goalState,
      };
    }
    const parsed = parseCompositeThreadId(compositeId);
    const provider = this.getProvider(parsed.provider);
    const result = await provider.readThread(parsed.profileId, parsed.rawId, { cursor, detail, limit, passive });
    const forkParent = this.#forkStore.getByMaterialized(compositeId);
    let rawTurns = Array.isArray(result.thread?.turns) ? result.thread.turns : [];
    if (forkParent) {
      const cleanedRealTurns = rawTurns.map((turn, idx) => {
        if (idx !== 0 || !Array.isArray(turn?.items)) return turn;
        return {
          ...turn,
          items: turn.items.map((item) => {
            if (item?.type !== "userMessage" || !Array.isArray(item.content)) return item;
            return {
              ...item,
              content: item.content.map((part) => (
                part?.type === "text" && typeof part.text === "string"
                  ? { ...part, text: stripForkContextPrefix(part.text) }
                  : part
              )),
            };
          }),
        };
      });
      // 继承历史只属于最早一页，不能在尾部刷新或每次翻页时重复返回。
      rawTurns = result.nextCursor
        ? cleanedRealTurns
        : [...(await this.#forkStore.getPrefixTurns(forkParent.id)), ...cleanedRealTurns];
    }
    const nativeQueuedTurns = Array.isArray(result.nativeQueuedTurns)
      ? result.nativeQueuedTurns
      : await this.#readNativeQueuedTurns(compositeId);
    const enriched = this.#enrichThread({
      ...result.thread,
      ...(forkParent ? { turns: rawTurns } : {}),
      nativeQueuedCount: nativeQueuedTurns.length,
    }, { fromReadThread: true });
    const thread = await this.#prepareThreadForRead(compositeId, enriched, { detail });
    const controlQueued = this.#queue.list(compositeId);
    const queuedTurns = mergeQueuedTurnLists(nativeQueuedTurns, controlQueued);
    const cqSig = controlQueued.map((item) => item.id).join(",");
    const baseCursor = String(result.activityCursor || "");
    const activityCursor = cqSig ? `${baseCursor}|cq:${cqSig}` : baseCursor;
    return {
      ...result,
      thread,
      activityCursor,
      pendingRequests: this.pendingRequestsForThread(compositeId),
      queuedTurns,
      goalState: thread.goalState,
    };
  }

  async readThreadTurnDetail(compositeId, turnId) {
    const cleanId = String(compositeId || "").trim();
    const cleanTurnId = String(turnId || "").trim();
    if (!cleanId || !cleanTurnId) {
      throw Object.assign(new Error("缺少有效的会话或轮次 ID"), { status: 400 });
    }
    const forkDraft = this.#forkStore.get(cleanId);
    if (forkDraft?.materializedThreadId) {
      return this.readThreadTurnDetail(forkDraft.materializedThreadId, cleanTurnId);
    }
    if (forkDraft && !forkDraft.materializedThreadId) {
      const matched = (await this.#forkStore.getPrefixTurns(forkDraft.id)).find((t) => t?.id === cleanTurnId);
      if (!matched) {
        throw Object.assign(new Error("未找到该轮次的执行明细"), { status: 404, code: "turn_not_found" });
      }
      const enriched = this.#enrichThread({ ...forkDraft, turns: [matched] }, { fromReadThread: true });
      const prepared = await this.#prepareThreadForRead(cleanId, enriched, { detail: "auto" });
      return {
        ok: true,
        threadId: cleanId,
        turnId: cleanTurnId,
        turn: prepared.turns[0],
      };
    }

    const parsed = parseCompositeThreadId(cleanId);
    const provider = this.getProvider(parsed.provider);
    const forkParent = this.#forkStore.getByMaterialized(cleanId);
    let cursor = null;
    let matchedTurn = null;
    let matchedThreadMeta = null;

    for (let page = 0; page < 8; page += 1) {
      const res = await provider.readThread(parsed.profileId, parsed.rawId, {
        cursor,
        detail: "auto",
        limit: 25,
      });
      const turns = Array.isArray(res?.thread?.turns) ? res.thread.turns : [];
      const foundIdx = turns.findIndex((t) => t?.id === cleanTurnId);
      if (foundIdx >= 0) {
        let foundTurn = turns[foundIdx];
        if (forkParent && !res.nextCursor && foundIdx === 0 && Array.isArray(foundTurn?.items)) {
          foundTurn = {
            ...foundTurn,
            items: foundTurn.items.map((item) => {
              if (item?.type !== "userMessage" || !Array.isArray(item.content)) return item;
              return {
                ...item,
                content: item.content.map((part) => (
                  part?.type === "text" && typeof part.text === "string"
                    ? { ...part, text: stripForkContextPrefix(part.text) }
                    : part
                )),
              };
            }),
          };
        }
        matchedTurn = foundTurn;
        matchedThreadMeta = res.thread;
        break;
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }

    if (!matchedTurn && forkParent) {
      const prefixMatch = (await this.#forkStore.getPrefixTurns(forkParent.id)).find((t) => t?.id === cleanTurnId);
      if (prefixMatch) {
        matchedTurn = prefixMatch;
        matchedThreadMeta = forkParent;
      }
    }

    if (!matchedTurn) {
      throw Object.assign(new Error("未找到该轮次的执行明细"), { status: 404, code: "turn_not_found" });
    }

    const enriched = this.#enrichThread({
      ...(matchedThreadMeta || { id: cleanId }),
      turns: [matchedTurn],
    }, { fromReadThread: true });
    const prepared = await this.#prepareThreadForRead(cleanId, enriched, { detail: "auto" });
    return {
      ok: true,
      threadId: cleanId,
      turnId: cleanTurnId,
      turn: prepared.turns[0],
    };
  }

  async getActivity(compositeId, { cursor = null } = {}) {
    const forkDraft = this.#forkStore.get(compositeId);
    if (forkDraft?.materializedThreadId) {
      return this.getActivity(forkDraft.materializedThreadId, { cursor });
    }
    if (forkDraft && !forkDraft.materializedThreadId) {
      return {
        live: false,
        cursor: "fork:0",
        changed: Boolean(cursor && cursor !== "fork:0"),
        queuedTurns: [],
        queuedCount: 0,
      };
    }
    const parsed = parseCompositeThreadId(compositeId);
    const provider = this.getProvider(parsed.provider);
    const rawCursorIn = typeof cursor === "string" ? cursor.replace(/\|cq:.*$/, "") : cursor;
    const act = await provider.getActivity(parsed.profileId, parsed.rawId, { cursor: rawCursorIn });
    const nativeQueuedTurns = Array.isArray(act?.nativeQueuedTurns)
      ? act.nativeQueuedTurns
      : await this.#readNativeQueuedTurns(compositeId);
    const controlQueued = this.#queue.list(compositeId);
    const queuedTurns = mergeQueuedTurnLists(nativeQueuedTurns, controlQueued);
    const cqSig = controlQueued.map((item) => item.id).join(",");
    const baseCursor = String(act?.cursor || "");
    const combinedCursor = cqSig ? `${baseCursor}|cq:${cqSig}` : baseCursor;
    const changed = Boolean(act?.changed || (cursor && cursor !== combinedCursor));
    const trackedActive = this.#activeTurns.get(compositeId);
    if (!act?.live && trackedActive) {
      const staleTracked = Boolean(trackedActive.recoveredExternal)
        || (Date.now() - (Number(trackedActive.startedAt) || 0) > 60_000 && !baseCursor.startsWith("acp:preparing"));
      if (staleTracked) {
        this.#activeTurns.delete(compositeId);
        this.#inflightStore.clear(compositeId);
      }
    }
    if (!act?.live && controlQueued.length > 0 && !this.#activeTurns.has(compositeId)) {
      this.#scheduleDeferredQueueDrain(0, compositeId);
    }
    return {
      ...act,
      cursor: combinedCursor,
      changed,
      queuedTurns,
      queuedCount: queuedTurns.length,
    };
  }

  async #autoApprovePendingPermissions(threadId) {
    let count = 0;
    for (const [reqId, entry] of [...this.#pendingRequests.entries()]) {
      if (entry.threadId !== threadId) continue;
      const kind = entry.publicRequest?.kind || "";
      if (kind === "userInput") continue;
      try {
        await this.respondToRequest(reqId, { decision: "acceptForSession" });
        count += 1;
      } catch {
        // Ignore stale or already-resolved request.
      }
    }
    return count;
  }

  async updateThreadPrefs(compositeId, {
    model = "",
    effort = "",
    permissionMode = "",
  } = {}) {
    const parsed = parseCompositeThreadId(compositeId);
    const provider = this.getProvider(parsed.provider);
    const cleanPerm = permissionMode ? normalizePermissionMode(permissionMode) : "";
    const prefs = await this.#metaStore.setThreadPrefs(compositeId, {
      ...(model ? { model } : {}),
      ...(typeof effort === "string" ? { reasoningEffort: effort } : {}),
      ...(cleanPerm ? { permissionMode: cleanPerm } : {}),
    });
    if (cleanPerm) {
      await provider.setPermissionMode?.(parsed.profileId, parsed.rawId, cleanPerm).catch(() => null);
    }
    let autoApprovedCount = 0;
    if (cleanPerm && isTurboPermissionMode(cleanPerm)) {
      autoApprovedCount = await this.#autoApprovePendingPermissions(compositeId);
    }
    this.#broadcast("thread_prefs_updated", {
      threadId: compositeId,
      prefs,
      autoApprovedCount,
    });
    return {
      ok: true,
      threadId: compositeId,
      prefs,
      autoApprovedCount,
    };
  }

  get taskStore() {
    return this.#taskStore;
  }

  // One-line shared-memory pointer for new sessions in a known project (explicit topic wins over cwd match); skipped for slash commands or when disabled/empty.
  async #memoryPointer({ cwd, text, topic }) {
    const cleanCwd = String(cwd || "").trim();
    if ((!cleanCwd && !topic) || /^\//.test(String(text || "").trim())) return "";
    if (this.#metaStore.getSettings().sharedMemoryEnabled === false) return "";
    try {
      let root = await resolveVaultPath({ env: this.#env, dataDir: this.#dataDir });
      if (!root) {
        const candidate = defaultVaultPath(this.#dataDir);
        if (!candidate || !existsSync(candidate)) return "";
        root = candidate;
      }
      const vault = new MemoryVault(root);
      const scope = await vault.resolveTopic({ topic, cwd: cleanCwd });
      if (!scope) return "";
      return formatMemoryBriefForPrompt(await vault.pointer({ scope }));
    } catch {
      return "";
    }
  }

  async #buildTaskPromptLine(task, { currentCwd = "", excludeThreadId = "", parentTask = null } = {}) {
    if (!task?.id || !this.#taskStore) return "";
    const parent = parentTask || (task.parentId ? await this.#taskStore.get(task.parentId).catch(() => null) : null);
    const normCurrent = normalizeProjectCwd(currentCwd || task.cwd || "");
    const siblingIds = new Set([...(task.threadIds || []), ...(parent?.threadIds || [])]);
    const liveSameCwdTitles = [];
    for (const sid of siblingIds) {
      if (!sid || sid === excludeThreadId) continue;
      if (!this.#activeTurns.has(sid)) continue;
      const sibCwd = normalizeProjectCwd(this.#threadCwdCache.get(sid)?.cwd || this.#metaStore.get(sid)?.cwd || "");
      if (normCurrent && sibCwd && normCurrent === sibCwd) {
        const sibTitle = this.#metaStore.get(sid)?.customName || this.#threadTitleCache.get(sid) || sid;
        liveSameCwdTitles.push(sibTitle);
      }
    }
    const parts = [`[任务 ${task.id}「${task.title}」`];
    if (parent?.title) parts.push(`父任务：${parent.title}`);
    if (liveSameCwdTitles.length) {
      parts.push(`注意：兄弟会话「${liveSameCwdTitles.slice(0, 2).join("、")}」正在同目录运行，请避免修改冲突文件`);
    }
    parts.push(`查进度：remodeck task show ${task.id}｜记进展：remodeck task log ${task.id} "一句进展"]`);
    return parts.join("｜");
  }

  async #prepareTaskForNewThread({
    taskId = "",
    parentTaskId = "",
    sourceThreadId = "",
    taskTitle = "",
    taskMode = "",
    cwd = "",
    topic = "",
    text = "",
  } = {}) {
    if (!this.#taskStore) return null;
    const cleanMode = String(taskMode || "").trim();
    const cleanTaskId = String(taskId || "").trim();
    const cleanParentId = String(parentTaskId || "").trim();
    const cleanSourceId = String(sourceThreadId || "").trim();
    if (!cleanTaskId && !cleanParentId && cleanMode !== "same" && cleanMode !== "child") return null;

    const createdIds = [];
    const createdMetaLinks = [];
    const ensureSourceTask = async () => {
      if (!cleanSourceId) return null;
      const byMeta = this.#metaStore.get(cleanSourceId)?.taskId;
      let existing = (byMeta ? await this.#taskStore.get(byMeta) : null) || await this.#taskStore.findByThreadId(cleanSourceId);
      if (!existing) {
        const srcMeta = this.#metaStore.get(cleanSourceId);
        const srcTitle = String(
          (cleanMode === "same" ? taskTitle : "")
          || srcMeta?.customName
          || this.#threadTitleCache.get(cleanSourceId)
          || text
          || "协作任务",
        ).replace(/\s+/g, " ").trim().slice(0, 48) || "协作任务";
        const srcCwd = srcMeta?.cwd || this.#threadCwdCache.get(cleanSourceId)?.cwd || cwd || "";
        existing = await this.#taskStore.create({
          title: srcTitle,
          topicId: topic || srcMeta?.topicId || "",
          cwd: srcCwd,
          threadIds: [cleanSourceId],
          actor: "system",
        });
        await this.setThreadTask(cleanSourceId, existing.id);
        // A reused (deduplicated) task predates this request: never roll it back.
        if (!existing.reused) {
          createdIds.push(existing.id);
          createdMetaLinks.push(cleanSourceId);
        }
      }
      return existing;
    };

    if (cleanMode === "child" || cleanParentId) {
      let parent = cleanParentId ? await this.#taskStore.get(cleanParentId) : await ensureSourceTask();
      if (!parent) {
        throw Object.assign(new Error("父任务不存在"), { status: 404 });
      }
      const childTitle = String(taskTitle || text || "子任务").replace(/\s+/g, " ").trim().slice(0, 48) || "子任务";
      const child = await this.#taskStore.create({
        title: childTitle,
        parentId: parent.id,
        topicId: topic || parent.topicId || "",
        cwd: cwd || parent.cwd || "",
        actor: "system",
      });
      if (!child.reused) createdIds.push(child.id);
      return { task: child, parent, createdIds, createdMetaLinks };
    }

    let target = cleanTaskId ? await this.#taskStore.get(cleanTaskId) : await ensureSourceTask();
    if (cleanTaskId && !target) {
      throw Object.assign(new Error("目标任务不存在"), { status: 404 });
    }
    if (!target) {
      const title = String(taskTitle || text || "协作任务").replace(/\s+/g, " ").trim().slice(0, 48) || "协作任务";
      target = await this.#taskStore.create({
        title,
        topicId: topic || "",
        cwd: cwd || "",
        actor: "system",
      });
      if (!target.reused) createdIds.push(target.id);
    }
    if (cleanSourceId && !target.threadIds.includes(cleanSourceId)) {
      target = await this.#taskStore.bindThread(target.id, cleanSourceId, { actor: "system" });
      await this.setThreadTask(cleanSourceId, target.id);
      createdMetaLinks.push(cleanSourceId);
    }
    const parent = target.parentId ? await this.#taskStore.get(target.parentId) : null;
    return { task: target, parent, createdIds, createdMetaLinks };
  }

  async startThread({
    provider = "codex",
    profileId = "default",
    cwd = "",
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    runMode = "normal",
    goalMode = false,
    memoryBrief = true,
    memoryTopic = "",
    internal = false,
    taskId = "",
    parentTaskId = "",
    sourceThreadId = "",
    taskTitle = "",
    taskMode = "",
  } = {}) {
    const impl = this.getProvider(provider);
    const cleanPerm = normalizePermissionMode(permissionMode);
    const useGoal = Boolean(goalMode || runMode === "goal" || /^\/goal(?:\s|$)/i.test(String(text || "").trim()));
    const isSlash = /^\//.test(String(text || "").trim());

    let preparedTask = null;
    if (!internal) {
      preparedTask = await this.#prepareTaskForNewThread({
        taskId,
        parentTaskId,
        sourceThreadId,
        taskTitle,
        taskMode,
        cwd,
        topic: memoryTopic,
        text,
      });
    }

    let res;
    try {
      const brief = memoryBrief ? await this.#memoryPointer({ cwd, text, topic: memoryTopic }) : "";
      const taskLine = (preparedTask?.task && !isSlash)
        ? await this.#buildTaskPromptLine(preparedTask.task, {
            currentCwd: cwd,
            excludeThreadId: sourceThreadId,
            parentTask: preparedTask.parent,
          })
        : "";
      const injectedLines = [brief, taskLine].filter(Boolean);
      res = await impl.startThread({
        profileId,
        cwd,
        // Internal workers are created idle, labelled, and only then sent a
        // turn. Even a synchronous completion cannot escape the SSE filter.
        text: internal ? "" : injectedLines.length ? `${text}\n\n---\n${injectedLines.join("\n")}` : text,
        images: internal ? [] : images,
        model,
        effort,
        permissionMode: cleanPerm,
        ...(provider === "codex" ? { executionMode: this.#codexExecutionMode(profileId) } : {}),
        ...(provider === "antigravity" ? { autoRetryAuth401: this.#agyAutoRetryAuth401Enabled() } : {}),
      });
    } catch (error) {
      if (preparedTask?.createdIds?.length && this.#taskStore) {
        for (const tid of preparedTask.createdIds.slice().reverse()) {
          await this.#taskStore.update(tid, { status: "dropped", actor: "system" }).catch(() => {});
        }
        for (const sid of preparedTask.createdMetaLinks || []) {
          await this.setThreadTask(sid, "").catch(() => {});
        }
      }
      void this.#recordProfileFailure(provider, profileId, error);
      throw error;
    }
    const cleanText = String(text || "").trim();
    if (cleanText) {
      this.#lastTurnUserText.set(res.thread.id, cleanText);
    }
    const explicitCwd = String(cwd || "").trim() ? (res.thread.cwd || cwd) : "";
    let boundTask = preparedTask?.task || null;
    if (boundTask && this.#taskStore) {
      const bindPromise = this.#taskStore.bindThread(boundTask.id, res.thread.id, { actor: "system" });
      this.#pendingThreadTaskBindings.set(res.thread.id, { taskId: boundTask.id, promise: bindPromise });
      try {
        boundTask = await bindPromise;
      } finally {
        this.#pendingThreadTaskBindings.delete(res.thread.id);
      }
    }
    await this.#metaStore.setThreadPrefs(res.thread.id, {
      ...(internal ? { internal: true } : {}),
      ...(explicitCwd ? { cwd: explicitCwd } : {}),
      ...(model || res.thread.model ? { model: model || res.thread.model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      permissionMode: cleanPerm,
    });
    if (boundTask) {
      await this.setThreadTask(res.thread.id, boundTask.id);
      const early = this.#earlyCompletedTurns.get(res.thread.id);
      if (early) {
        this.#earlyCompletedTurns.delete(res.thread.id);
        if (Date.now() - early.at < 10_000) {
          await this.#logTurnCompletedToTask(boundTask.id, res.thread.id, early.summary);
        }
      }
    }
    if (internal && (cleanText || images.length)) {
      const sent = await this.sendTurn({ threadId: res.thread.id, cwd, text: cleanText, images, model, effort, permissionMode: cleanPerm });
      return { ...sent, thread: this.#enrichThread({ ...res.thread, ...sent.thread }) };
    }
    this.#executionStats.context(res.thread.id, res.turn?.id || "", {
      model: model || res.thread.model || "", effort: effort || res.thread.reasoningEffort || "",
      internal: internal || isInternalVoiceCallThread({ cwd: explicitCwd || res.thread.cwd || cwd, preview: cleanText }), goalMode: useGoal,
    });
    const appliedStart = this.#metaStore.applyToThread({
      ...res.thread,
      ...(boundTask ? { taskId: boundTask.id } : {}),
      firstUserText: res.thread.firstUserText || cleanText,
      lastUserText: res.thread.lastUserText || cleanText,
    });
    const thread = this.#enrichThread(appliedStart);
    if (useGoal) {
      const goalState = await this.#armGoal(thread.id, {
        provider,
        profileId,
        rawId: thread.rawId,
        model,
        effort,
        permissionMode: cleanPerm,
        goalPrompt: text,
      });
      thread.goalState = goalState;
    }
    if (res.turn?.id || cleanText || (Array.isArray(images) && images.length > 0)) {
      this.#inflightStore.markStarted(thread.id, {
        cwd: res.thread.cwd || cwd || "",
        model: model || res.thread.model || "",
        effort,
        permissionMode: cleanPerm,
        goalMode: useGoal,
      });
    }
    return {
      thread,
      turn: res.turn,
      goalState: thread.goalState,
      ...(boundTask ? { task: boundTask } : {}),
    };
  }

  async #armGoal(compositeId, { provider, profileId, rawId, model, effort, permissionMode, goalPrompt } = {}) {
    if (provider === "codex") {
      const codex = this.getProvider("codex");
      const native = await codex.setNativeGoal?.(profileId, rawId, true, { goalPrompt }).catch(() => ({ supported: false }));
      if (native?.supported && native.goalState) {
        return this.#goalController.syncExternal(compositeId, { ...native.goalState, backend: "native" });
      }
    }
    return this.#goalController.arm(compositeId, {
      backend: "orchestrator",
      model,
      effort,
      permissionMode,
      goalPrompt,
    });
  }

  async setGoalMode(compositeId, {
    enabled = true,
    maxTurns,
    model = "",
    effort = "",
    permissionMode = "",
  } = {}) {
    const parsed = parseCompositeThreadId(compositeId);
    let goalState;
    if (enabled) {
      const effectivePerm = permissionMode || this.#metaStore.get(compositeId)?.permissionMode || "workspace";
      goalState = await this.#armGoal(compositeId, {
        provider: parsed.provider,
        profileId: parsed.profileId,
        rawId: parsed.rawId,
        model,
        effort,
        permissionMode: effectivePerm,
      });
    } else {
      if (parsed.provider === "codex") {
        const codex = this.getProvider("codex");
        await codex.setNativeGoal?.(parsed.profileId, parsed.rawId, false).catch(() => null);
      }
      goalState = await this.#goalController.disarm(compositeId, { status: "stopped", stopReason: "manual" });
    }
    this.#broadcast("goal_state", { threadId: compositeId, goalState });
    return { threadId: compositeId, goalState };
  }

  async forkThread({
    threadId,
    upToTurnIndex = null,
    upToTurnId = "",
    targetProvider = "",
    targetProfileId = "",
    model = "",
    effort = "",
  } = {}) {
    const cleanThreadId = String(threadId || "").trim();
    if (!cleanThreadId) {
      throw Object.assign(new Error("缺少要分叉的会话 ID"), { status: 400 });
    }
    const read = await this.readThread(cleanThreadId, { detail: "full", limit: 300 });
    const origThread = read?.thread;
    if (!origThread) {
      throw Object.assign(new Error("找不到要分叉的会话"), { status: 404 });
    }
    const turns = Array.isArray(origThread.turns) ? origThread.turns : [];
    let cutIndex = turns.length - 1;
    if (upToTurnId) {
      const idx = turns.findIndex((t) => String(t?.id || "") === String(upToTurnId));
      if (idx >= 0) cutIndex = idx;
    } else if (Number.isInteger(upToTurnIndex) && upToTurnIndex >= 0 && upToTurnIndex < turns.length) {
      cutIndex = upToTurnIndex;
    }
    const keptTurns = cutIndex >= 0 ? turns.slice(0, cutIndex + 1) : [];
    const isTruncated = cutIndex >= 0 && cutIndex < turns.length - 1;
    const lastTurnId = String(keptTurns[keptTurns.length - 1]?.id || "");
    const origMeta = this.#metaStore.get(cleanThreadId);
    const origEff = resolveEffectiveTitleMeta(origMeta);
    const rawBaseName = origEff.base || origThread.name || origThread.title || "新会话";
    const baseName = stripForkAndContinueWrappers(rawBaseName) || "新会话";
    const isGoodInherited = Boolean(
      origEff.state === "user"
      || origEff.source === "domain"
      || isCanonicalDomainTitle(baseName)
      || validateAgentBaseTitle(baseName).ok,
    );
    const inheritedSource = origEff.state === "user"
      ? "user"
      : (origEff.source === "domain" ? "domain" : "fork");
    const parsed = parseCompositeThreadId(cleanThreadId);
    const providerId = targetProvider || parsed.provider;
    const provider = this.getProvider(providerId);
    const profileId = targetProvider ? targetProfileId : parsed.profileId;
    let profileLabel = origThread.profileLabel || "";
    if (targetProvider) {
      const profiles = await provider.listProfiles();
      const profile = profiles.find((item) => item.id === profileId);
      if (!profile || !profile.installed || this.#metaStore.getProfileMeta(formatProfileKey(providerId, profileId))?.disabled) {
        throw Object.assign(new Error("请选择已安装且启用的目标 Agent 实例"), { status: 400 });
      }
      profileLabel = profile.label || "";
    }
    const forkName = `${baseName} (${targetProvider ? `${PROVIDER_LABELS[providerId]} 接续` : "分叉"})`;

    if (
      parsed.provider === "codex"
      && !targetProvider
      && !this.#forkStore.get(cleanThreadId)
      && typeof provider.forkThread === "function"
      && (!isTruncated || lastTurnId)
    ) {
      try {
        const nativeRes = await provider.forkThread({
          profileId: parsed.profileId,
          rawId: parsed.rawId,
          lastTurnId: isTruncated ? lastTurnId : "",
          cwd: origThread.cwd || "",
          model: origThread.model || "",
          permissionMode: origThread.permissionMode || "workspace",
        });
        if (nativeRes?.thread?.id) {
          await this.#metaStore.setForkInheritedName(nativeRes.thread.id, forkName, {
            inheritedBase: baseName,
            suffixes: origEff.suffixes,
            lock: isGoodInherited,
            source: inheritedSource,
          });
          await this.#metaStore.setThreadPrefs(nativeRes.thread.id, {
            ...(origThread.cwd ? { cwd: origThread.cwd } : {}),
            ...(origThread.model ? { model: origThread.model } : {}),
            ...(origThread.reasoningEffort ? { reasoningEffort: origThread.reasoningEffort } : {}),
            permissionMode: origThread.permissionMode || "workspace",
          });
          const enriched = this.#enrichThread({ ...nativeRes.thread, name: forkName, title: forkName });
          this.#broadcast("thread_list_changed", { action: "fork", threadId: enriched.id });
          return { ok: true, thread: enriched, native: true };
        }
      } catch {
        // Fall back to soft fork store if native fork fails.
      }
    }

    const forkEntry = await this.#forkStore.create({
      provider: providerId,
      profileId,
      profileLabel,
      cwd: origThread.cwd || "",
      name: forkName,
      model: targetProvider ? model : origThread.model || "",
      reasoningEffort: targetProvider ? effort : origThread.reasoningEffort || "",
      permissionMode: origThread.permissionMode || "workspace",
      forkedFrom: {
        threadId: cleanThreadId,
        turnIndex: cutIndex,
        turnId: lastTurnId,
      },
      turns: keptTurns,
    });
    await this.#metaStore.setForkInheritedName(forkEntry.id, forkName, {
      inheritedBase: baseName,
      suffixes: origEff.suffixes,
      lock: isGoodInherited,
      source: inheritedSource,
    });
    await this.#metaStore.setThreadPrefs(forkEntry.id, {
      ...(origThread.cwd ? { cwd: origThread.cwd } : {}),
      ...(forkEntry.model ? { model: forkEntry.model } : {}),
      ...(forkEntry.reasoningEffort ? { reasoningEffort: forkEntry.reasoningEffort } : {}),
      permissionMode: forkEntry.permissionMode || "workspace",
    });
    const enriched = this.#enrichThread(forkEntry);
    this.#broadcast("thread_list_changed", { action: "fork", threadId: enriched.id });
    return { ok: true, thread: enriched, native: false };
  }

  async sendTurn({
    threadId,
    cwd = "",
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "",
    steer = false,
    expectedTurnId = "",
    runMode = "normal",
    goalMode = false,
    writerConflictPolicy = "reject",
    allowInterruptOnSteerFallback = true,
    isSystemResume = false,
    resumeAttempts = 0,
  } = {}) {
    if (this.#closed) {
      throw Object.assign(new Error("会话中心已关闭"), { status: 409 });
    }
    const forkDraft = this.#forkStore.get(threadId);
    if (forkDraft?.materializedThreadId) {
      const redirected = await this.sendTurn({
        threadId: forkDraft.materializedThreadId,
        cwd,
        text,
        images,
        model,
        effort,
        permissionMode,
        steer,
        expectedTurnId,
        runMode,
        goalMode,
        writerConflictPolicy,
        allowInterruptOnSteerFallback,
        isSystemResume,
        resumeAttempts,
      });
      return {
        ...redirected,
        forkedFromId: threadId,
        redirectedThreadId: forkDraft.materializedThreadId,
      };
    }
    if (forkDraft && !forkDraft.materializedThreadId) {
      const promptWithContext = buildForkContextPrompt(await this.#forkStore.getPrefixTurns(forkDraft.id), text);
      const started = await this.startThread({
        provider: forkDraft.provider,
        profileId: forkDraft.profileId,
        cwd: cwd || forkDraft.cwd || "",
        text: promptWithContext,
        images,
        model: model || forkDraft.model || "",
        effort: effort || forkDraft.reasoningEffort || "",
        permissionMode: permissionMode || forkDraft.permissionMode || "workspace",
        runMode,
        goalMode,
      });
      if (started?.thread?.id) {
        const draftMeta = this.#metaStore.get(threadId);
        const draftEff = resolveEffectiveTitleMeta(draftMeta);
        const displayName = draftMeta?.customName || forkDraft.name;
        if (displayName) {
          const cleanBase = draftEff.base || stripForkAndContinueWrappers(displayName) || displayName;
          await this.#metaStore.setForkInheritedName(started.thread.id, displayName, {
            inheritedBase: cleanBase,
            suffixes: draftEff.suffixes,
            lock: draftEff.state === "locked" || draftEff.state === "user",
            source: draftEff.source || "fork",
          });
          started.thread.name = displayName;
          started.thread.title = displayName;
        }
        await this.#forkStore.markMaterialized(threadId, started.thread.id);
        this.#broadcast("thread_list_changed", { action: "fork_materialized", threadId: started.thread.id, fromId: threadId });
      }
      return {
        ...started,
        forkedFromId: threadId,
        redirectedThreadId: started?.thread?.id || "",
      };
    }
    const parsed = parseCompositeThreadId(threadId);
    const provider = this.getProvider(parsed.provider);
    const savedPrefs = this.#metaStore.get(threadId);
    const effectivePermInput = permissionMode || savedPrefs?.permissionMode || "workspace";
    const cleanPerm = normalizePermissionMode(effectivePermInput);
    const effectiveModel = model || savedPrefs?.model || "";
    const effectiveEffort = effort || savedPrefs?.reasoningEffort || "";
    const useGoal = Boolean(goalMode || runMode === "goal" || /^\/goal(?:\s|$)/i.test(String(text || "").trim()));

    const cleanText = String(text || "").trim();
    const cachedCtx = this.#threadCwdCache.get(threadId);
    const effectiveCwd = String(cwd || "").trim() || savedPrefs?.cwd || cachedCtx?.cwd || "";
    await this.#metaStore.setThreadPrefs(threadId, {
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      permissionMode: cleanPerm,
    });
    if (!isSystemResume && cleanText) {
      await this.#metaStore.recordUserTurnForTitle(threadId);
    }
    if (isTurboPermissionMode(cleanPerm)) {
      await this.#autoApprovePendingPermissions(threadId);
    }

    if (useGoal) {
      await this.#armGoal(threadId, {
        provider: parsed.provider,
        profileId: parsed.profileId,
        rawId: parsed.rawId,
        model: effectiveModel,
        effort: effectiveEffort,
        permissionMode: cleanPerm,
        goalPrompt: text,
      });
    }

    const hadPrevUserText = this.#lastTurnUserText.has(threadId);
    const prevUserText = this.#lastTurnUserText.get(threadId);
    if (!isSystemResume && cleanText) {
      this.#lastTurnUserText.set(threadId, cleanText);
    }
    let res;
    if (this.#closed) {
      throw Object.assign(new Error("会话中心已关闭"), { status: 409 });
    }
    this.#threadLastErrors.delete(threadId);
    if (parsed.provider === "codex") {
      for (const [reqId, entry] of [...this.#pendingRequests.entries()]) {
        if (entry.threadId !== threadId) continue;
        const pub = entry.publicRequest;
        if (pub?.kind !== "userInput" || pub?.isPromptFollowUp) continue;
        try {
          await Promise.resolve(provider.respondServerRequest(entry.profileId, entry.rawRequest, { decision: "decline" })).catch(() => null);
        } catch {
          // Ignore stale client or already-resolved request errors.
        }
        if (this.#pendingRequests.delete(reqId)) {
          this.#broadcast("server_request_resolved", { requestId: reqId, threadId });
        }
      }
    }
    try {
      res = await provider.sendTurn({
        profileId: parsed.profileId,
        rawId: parsed.rawId,
        cwd: effectiveCwd,
        text,
        images,
        model: effectiveModel,
        effort: effectiveEffort,
        permissionMode: cleanPerm,
        steer,
        expectedTurnId,
        writerConflictPolicy,
        ...(parsed.provider === "codex" ? { executionMode: this.#codexExecutionMode(parsed.profileId), allowInterruptOnSteerFallback } : {}),
        ...(parsed.provider === "antigravity" ? {
          autoCompact: this.#agyAutoCompactOptions(),
          autoRetryAuth401: this.#agyAutoRetryAuth401Enabled(),
        } : {}),
      });
    } catch (error) {
      if (!isSystemResume && cleanText) {
        if (hadPrevUserText) this.#lastTurnUserText.set(threadId, prevUserText);
        else this.#lastTurnUserText.delete(threadId);
      }
      void this.#recordProfileFailure(parsed.provider, parsed.profileId, error);
      throw error;
    }
    this.#clearFollowUpUserInputRequestsForThread(threadId, { markResolved: true });
    if (!res.steered) this.#executionStats.context(threadId, res.turn?.id || "", {
      model: effectiveModel || res.thread?.model || "", effort: effectiveEffort || res.thread?.reasoningEffort || "",
      internal: Boolean(savedPrefs?.internal) || isInternalVoiceCallThread({ cwd: res.thread?.cwd || effectiveCwd, preview: cleanText }),
      goalMode: useGoal || this.#goalController.get(threadId)?.active,
    });
    if (res.turn?.id && !this.#completedTurnIds.has(res.turn.id)) {
      this.#activeTurns.set(threadId, { turnId: res.turn.id, startedAt: Date.now() });
    }
    this.#inflightStore.markStarted(threadId, {
      cwd: res.thread?.cwd || effectiveCwd,
      model: effectiveModel,
      effort: effectiveEffort,
      permissionMode: cleanPerm,
      goalMode: Boolean(useGoal || this.#goalController.get(threadId)?.active),
      resumeAttempts,
    });
    if (isSystemResume) {
      return {
        ...res,
        thread: res.thread ? this.#enrichThread(this.#metaStore.applyToThread(res.thread)) : null,
        goalState: this.#goalController.get(threadId),
      };
    }
    return {
      ...res,
      thread: res.thread ? this.#enrichThread(res.thread) : null,
      goalState: this.#goalController.get(threadId),
    };
  }

  async queueTurn({
    threadId,
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    goalMode = false,
    preferNative = false,
  } = {}) {
    const parsed = parseCompositeThreadId(threadId);
    if (preferNative && parsed.provider === "codex" && !(images && images.length)) {
      const codex = this.getProvider("codex");
      const native = await codex.queueNative({
        profileId: parsed.profileId,
        rawId: parsed.rawId,
        text,
      }).catch(() => ({ supported: false }));
      if (native?.supported) {
        return { ...native, threadId, native: true, items: await this.listQueuedTurns(threadId) };
      }
    }
    const entry = this.#queue.enqueue(threadId, {
      text: String(text || ""),
      images: Array.isArray(images) ? images : [],
      model,
      effort,
      permissionMode: normalizePermissionMode(permissionMode),
      goalMode: Boolean(goalMode),
    });
    if (!this.#activeTurns.has(threadId)) {
      this.#scheduleDeferredQueueDrain(50, threadId);
    }
    return {
      ok: true,
      threadId,
      entry: summarizeQueuedTurnEntry({
        ...entry,
        source: "control",
        sourceLabel: "控制端队列",
        canCancel: true,
      }),
      items: await this.listQueuedTurns(threadId),
    };
  }

  async listQueuedTurns(threadId) {
    parseCompositeThreadId(threadId);
    const [nativeItems, controlItems] = await Promise.all([
      this.#readNativeQueuedTurns(threadId),
      Promise.resolve(this.#queue.list(threadId)),
    ]);
    return mergeQueuedTurnLists(nativeItems, controlItems);
  }

  allQueuedTurns() {
    return this.#queue.all().map(summarizeQueuedTurnEntry);
  }

  async cancelQueuedTurn(threadId, entryId) {
    parseCompositeThreadId(threadId);
    const ok = this.#queue.cancel(threadId, entryId);
    return { ok, threadId, items: await this.listQueuedTurns(threadId) };
  }

  async getQueuedTurnEntry(threadId, entryId) {
    parseCompositeThreadId(threadId);
    const cleanId = String(entryId || "").trim();
    if (!cleanId) {
      throw Object.assign(new Error("缺少排队消息 ID"), { status: 400, code: "missing_queue_id" });
    }
    const entry = this.#queue.get(threadId, cleanId);
    if (!entry) {
      throw Object.assign(new Error("该排队消息已发送或不存在"), { status: 404, code: "queued_turn_not_found" });
    }
    const images = Array.isArray(entry.images)
      ? entry.images
          .filter(Boolean)
          .map((img, idx) => (typeof img === "string"
            ? { name: `image-${idx + 1}.jpg`, dataUrl: img }
            : {
                name: String(img.name || `image-${idx + 1}.jpg`),
                dataUrl: String(img.dataUrl || img.url || ""),
              }))
          .filter((img) => Boolean(img.dataUrl))
      : [];
    return {
      ok: true,
      threadId,
      entry: {
        ...entry,
        images,
      },
    };
  }

  async updateQueuedTurn(threadId, entryId, {
    text,
    images,
    model,
    effort,
    permissionMode,
    goalMode,
  } = {}) {
    parseCompositeThreadId(threadId);
    const cleanId = String(entryId || "").trim();
    if (!cleanId) {
      throw Object.assign(new Error("缺少排队消息 ID"), { status: 400, code: "missing_queue_id" });
    }
    const nextText = text !== undefined ? String(text || "") : undefined;
    const nextImages = images !== undefined
      ? (Array.isArray(images) ? images : []).filter((img) => Boolean(img && (typeof img === "string" || img.dataUrl || img.url)))
      : undefined;
    const existing = this.#queue.get(threadId, cleanId);
    if (!existing) {
      throw Object.assign(new Error("该排队消息已发送或不存在"), { status: 404, code: "queued_turn_not_found" });
    }
    const resolvedText = nextText !== undefined ? nextText : String(existing.text || "");
    const resolvedImages = nextImages !== undefined ? nextImages : (Array.isArray(existing.images) ? existing.images : []);
    if (!resolvedText.trim() && !resolvedImages.length) {
      throw Object.assign(new Error("排队消息内容与图片不能同时为空"), { status: 400, code: "empty_queued_turn" });
    }
    const updated = this.#queue.update(threadId, cleanId, {
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(nextImages !== undefined ? { images: nextImages } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(permissionMode !== undefined ? { permissionMode: normalizePermissionMode(permissionMode) } : {}),
      ...(goalMode !== undefined ? { goalMode: Boolean(goalMode) } : {}),
    });
    if (!updated) {
      throw Object.assign(new Error("该排队消息已进入发送中或不存在"), { status: 409, code: "queued_turn_locked" });
    }
    return {
      ok: true,
      threadId,
      entry: summarizeQueuedTurnEntry({
        ...updated,
        source: updated.source || "control",
        sourceLabel: updated.sourceLabel || (updated.source === "resume" ? "断点优先恢复" : "控制端队列"),
        canCancel: true,
      }),
      items: await this.listQueuedTurns(threadId),
    };
  }

  async steerQueuedTurn(threadId, entryId, { expectedTurnId = "" } = {}) {
    parseCompositeThreadId(threadId);
    const cleanId = String(entryId || "").trim();
    if (!cleanId) {
      throw Object.assign(new Error("缺少排队消息 ID"), { status: 400, code: "missing_queue_id" });
    }
    const entry = this.#queue.beginSteer(threadId, cleanId);
    if (!entry) {
      throw Object.assign(new Error("该排队消息已发送或不存在"), { status: 404, code: "queued_turn_not_found" });
    }
    let turnResult;
    try {
      turnResult = await this.sendTurn({
        threadId,
        text: String(entry.text || ""),
        images: Array.isArray(entry.images) ? entry.images : [],
        model: entry.model || "",
        effort: entry.effort || "",
        permissionMode: entry.permissionMode || "workspace",
        steer: true,
        expectedTurnId: expectedTurnId || this.#activeTurns.get(threadId)?.turnId || "",
        goalMode: Boolean(entry.goalMode),
        writerConflictPolicy: "reject",
      });
    } catch (error) {
      this.#queue.abortSteer(cleanId);
      throw error;
    }
    this.#queue.completeSteer(threadId, cleanId, turnResult);
    return {
      ok: true,
      threadId,
      steered: true,
      result: turnResult,
      entry: summarizeQueuedTurnEntry({
        ...entry,
        source: "control",
        sourceLabel: "控制端队列",
        canCancel: true,
      }),
      items: await this.listQueuedTurns(threadId),
    };
  }

  async interrupt({ threadId, turnId = "" } = {}) {
    const parsed = parseCompositeThreadId(threadId);
    const provider = this.getProvider(parsed.provider);
    if (this.#goalController.get(threadId)?.active) {
      const stopped = await this.#goalController.disarm(threadId, { status: "stopped", stopReason: "interrupted" });
      this.#broadcast("goal_state", { threadId, goalState: stopped });
    }
    await this.#cancelPendingRequestsForThread(threadId).catch(() => {});
    const result = await provider.interrupt({ profileId: parsed.profileId, rawId: parsed.rawId, turnId });
    this.#inflightStore.clear(threadId);
    if (this.#activeTurns.has(threadId)) {
      this.#activeTurns.delete(threadId);
    }
    if (this.#queue.has(threadId)) {
      this.#scheduleDeferredQueueDrain(80, threadId);
    }
    return result;
  }

  async resolveCompositeThreadId({ rawId = "", provider = "", cwd = "" } = {}) {
    const cleanRaw = String(rawId || "").trim();
    if (!cleanRaw) {
      throw Object.assign(new Error("threadId 或 rawId 不能为空"), { status: 400 });
    }
    if (cleanRaw.includes(":")) {
      parseCompositeThreadId(cleanRaw);
      return cleanRaw;
    }
    const cleanProvider = String(provider || "").trim().toLowerCase();
    const cleanCwd = String(cwd || "").trim();
    const { threads = [] } = await this.listThreads({
      ...(cleanProvider ? { provider: cleanProvider } : {}),
      archived: "all",
      limit: 500,
    });
    const matches = threads.filter((th) => th.rawId === cleanRaw);
    if (matches.length === 1) {
      return matches[0].id;
    }
    if (matches.length > 1 && cleanCwd) {
      const cwdMatch = matches.find((th) => th.cwd === cleanCwd);
      if (cwdMatch) return cwdMatch.id;
    }
    if (matches.length > 1) {
      return matches[0].id;
    }
    throw Object.assign(new Error(`未找到匹配的会话: ${cleanRaw}`), { status: 404 });
  }

  async renameThread(compositeId, name, { source = "user", action = "set", suffix = "", lock = false } = {}) {
    const parsed = parseCompositeThreadId(compositeId);
    const result = await this.#metaStore.applyThreadTitleMutation(compositeId, {
      source,
      action,
      name,
      suffix,
      lock,
    });
    if (result.skipped) {
      return {
        ok: true,
        threadId: compositeId,
        skipped: true,
        locked: Boolean(result.locked),
        reason: result.reason,
        name: result.name,
        titleState: result.titleState,
        base: result.base,
        suffixes: result.suffixes,
      };
    }
    this.#setCachedThreadTitle(compositeId, result.name);
    this.#searchIndex?.updateThreadMeta(compositeId, { title: result.name });
    await this.#forkStore.rename(compositeId, result.name);
    const provider = this.getProvider(parsed.provider);
    if (!this.#forkStore.get(compositeId)) {
      await provider.renameThread?.(parsed.profileId, parsed.rawId, result.name).catch(() => {});
    }
    this.#broadcast("thread_renamed", {
      threadId: compositeId,
      name: result.name,
      auto: source !== "user",
      titleState: result.titleState,
    });
    return {
      ok: true,
      threadId: compositeId,
      skipped: false,
      locked: result.titleState === "locked" || result.titleState === "user",
      name: result.name,
      titleState: result.titleState,
      base: result.titleMeta?.base || result.name,
      suffixes: result.titleMeta?.suffixes || [],
    };
  }

  async pinThread(compositeId, pinned = true) {
    parseCompositeThreadId(compositeId);
    const meta = await this.#metaStore.setPinned(compositeId, pinned);
    const prefs = { pinned: Boolean(meta.pinned) };
    this.#broadcast("thread_prefs_updated", { threadId: compositeId, prefs });
    return { ok: true, threadId: compositeId, ...prefs };
  }

  waitForFollowUpSummary(compositeId) {
    return this.#followUpSummaryPromises.get(compositeId) || Promise.resolve();
  }

  async setFollowUp(compositeId, { followUp = true, note, autoSummarize = false, summarizeImpl = null } = {}) {
    parseCompositeThreadId(compositeId);
    const seq = (this.#followUpSeq.get(compositeId) || 0) + 1;
    this.#followUpSeq.set(compositeId, seq);
    const prevController = this.#followUpAbortControllers.get(compositeId);
    if (prevController) {
      prevController.abort();
      this.#followUpAbortControllers.delete(compositeId);
    }

    const nextFollowUp = Boolean(followUp);
    const hasExplicitNote = note !== undefined;
    const shouldSummarize = Boolean(nextFollowUp && autoSummarize && !hasExplicitNote && typeof summarizeImpl === "function");
    const meta = await this.#metaStore.setFollowUp(compositeId, {
      followUp: nextFollowUp,
      ...(hasExplicitNote ? { note } : {}),
    });
    if (this.#closed || this.#followUpSeq.get(compositeId) !== seq) {
      return {
        ok: true,
        threadId: compositeId,
        followUp: Boolean(meta.followUp),
        followUpNote: meta.followUp ? (meta.followUpNote || "") : "",
        followUpUpdatedAt: meta.followUp ? (meta.followUpUpdatedAt || 0) : 0,
        followUpSummarizing: false,
      };
    }

    if (shouldSummarize) {
      const controller = new AbortController();
      this.#followUpSummarizing.add(compositeId);
      this.#followUpAbortControllers.set(compositeId, controller);
      this.#broadcast("thread_prefs_updated", {
        threadId: compositeId,
        prefs: {
          followUp: true,
          followUpNote: meta.followUpNote || "",
          followUpUpdatedAt: meta.followUpUpdatedAt || 0,
          followUpSummarizing: true,
        },
      });

      const job = (async () => {
        let broadcastedFinish = false;
        try {
          const readRes = await this.readThread(compositeId, { limit: 4, detail: "auto", passive: true }).catch(() => null);
          if (this.#closed || controller.signal.aborted || this.#followUpSeq.get(compositeId) !== seq) {
            return;
          }
          let rawSummary = "";
          try {
            rawSummary = await summarizeImpl({
              threadId: compositeId,
              thread: readRes?.thread || null,
              signal: controller.signal,
            });
          } catch {
            rawSummary = "";
          }
          if (this.#closed || controller.signal.aborted || this.#followUpSeq.get(compositeId) !== seq) {
            return;
          }
          const latestMeta = this.#metaStore.get(compositeId);
          if (!latestMeta?.followUp) {
            return;
          }
          const cleanNote = cleanFollowUpNote(rawSummary);
          const finalMeta = cleanNote
            ? await this.#metaStore.setFollowUp(compositeId, {
                followUp: true,
                note: cleanNote,
                preserveUpdatedAt: true,
              })
            : latestMeta;
          if (this.#closed || controller.signal.aborted || this.#followUpSeq.get(compositeId) !== seq) {
            return;
          }
          this.#followUpSummarizing.delete(compositeId);
          if (this.#followUpAbortControllers.get(compositeId) === controller) {
            this.#followUpAbortControllers.delete(compositeId);
          }
          broadcastedFinish = true;
          this.#broadcast("thread_prefs_updated", {
            threadId: compositeId,
            prefs: {
              followUp: Boolean(finalMeta.followUp),
              followUpNote: finalMeta.followUp ? (finalMeta.followUpNote || "") : "",
              followUpUpdatedAt: finalMeta.followUp ? (finalMeta.followUpUpdatedAt || 0) : 0,
              followUpSummarizing: false,
            },
          });
        } finally {
          if (this.#followUpSummaryPromises.get(compositeId) === job) {
            this.#followUpSummaryPromises.delete(compositeId);
          }
          if (this.#followUpAbortControllers.get(compositeId) === controller) {
            this.#followUpAbortControllers.delete(compositeId);
          }
          if (this.#followUpSeq.get(compositeId) === seq && this.#followUpSummarizing.delete(compositeId)) {
            if (!broadcastedFinish && !this.#closed) {
              const latestMeta = this.#metaStore.get(compositeId);
              this.#broadcast("thread_prefs_updated", {
                threadId: compositeId,
                prefs: {
                  followUp: Boolean(latestMeta?.followUp),
                  followUpNote: latestMeta?.followUp ? (latestMeta.followUpNote || "") : "",
                  followUpUpdatedAt: latestMeta?.followUp ? (latestMeta.followUpUpdatedAt || 0) : 0,
                  followUpSummarizing: false,
                },
              });
            }
          }
        }
      })();
      this.#followUpSummaryPromises.set(compositeId, job);

      return {
        ok: true,
        threadId: compositeId,
        followUp: true,
        followUpNote: meta.followUpNote || "",
        followUpUpdatedAt: meta.followUpUpdatedAt || 0,
        followUpSummarizing: true,
      };
    }

    this.#followUpSummarizing.delete(compositeId);
    const prefs = {
      followUp: Boolean(meta.followUp),
      followUpNote: meta.followUp ? (meta.followUpNote || "") : "",
      followUpUpdatedAt: meta.followUp ? (meta.followUpUpdatedAt || 0) : 0,
      followUpSummarizing: false,
    };
    this.#broadcast("thread_prefs_updated", { threadId: compositeId, prefs });
    return { ok: true, threadId: compositeId, ...prefs };
  }

  getSettings() {
    return this.#metaStore.getSettings();
  }

  #agyAutoCompactOptions() {
    const settings = this.#metaStore.getSettings?.() || {};
    return {
      enabled: settings.agyAutoCompact !== false,
      thresholdTokens: settings.agyAutoCompactTokens,
    };
  }

  #agyAutoRetryAuth401Enabled() {
    const settings = this.#metaStore.getSettings?.() || {};
    return settings.agyAutoRetryAuth401 !== false;
  }

  async setSettings(patch = {}) {
    const settings = await this.#metaStore.setSettings(patch);
    this.#broadcast("settings_updated", { settings });
    return settings;
  }

  listThreadsMeta() {
    return this.#metaStore.listThreads();
  }

  getCachedThreadTitle(threadId = "") {
    return this.#threadTitleCache.get(String(threadId || "")) || "";
  }

  async setThreadTask(compositeId, taskId = "") {
    if (!compositeId) return null;
    const meta = await this.#metaStore.setThreadTask(compositeId, taskId);
    this.#broadcast("thread_prefs_updated", {
      threadId: compositeId,
      prefs: {
        taskId: meta?.taskId || "",
      },
    });
    return {
      ok: true,
      threadId: compositeId,
      taskId: meta?.taskId || "",
    };
  }

  async updateThreadTopic(compositeId, topicId = "", stageTag = "") {
    parseCompositeThreadId(compositeId);
    const meta = await this.#metaStore.setThreadTopic(compositeId, topicId, stageTag);
    this.#broadcast("thread_prefs_updated", {
      threadId: compositeId,
      prefs: {
        topicId: meta?.topicId || "",
        stageTag: meta?.stageTag || "",
      },
    });
    return {
      ok: true,
      threadId: compositeId,
      topicId: meta?.topicId || "",
      stageTag: meta?.stageTag || "",
    };
  }

  async archiveThreads(compositeIds = [], archived = true) {
    const rawList = Array.isArray(compositeIds) ? compositeIds : [compositeIds];
    const seen = new Set();
    const parsedItems = [];
    for (const raw of rawList) {
      const id = String(raw || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      parsedItems.push({ id, parsed: parseCompositeThreadId(id) });
    }
    if (!parsedItems.length) {
      throw Object.assign(new Error("至少需要选择一个会话"), { status: 400 });
    }
    const nextArchived = Boolean(archived);
    const cleanIds = parsedItems.map((item) => item.id);
    const isSingleUnarchive = !nextArchived && parsedItems.length === 1;
    if (isSingleUnarchive) {
      const { id, parsed } = parsedItems[0];
      if (!this.#forkStore.get(id)) {
        const provider = this.getProvider(parsed.provider);
        await provider.unarchiveThread?.(parsed.profileId, parsed.rawId);
      }
    }
    await this.#metaStore.setArchivedMany(cleanIds, nextArchived);
    for (const id of cleanIds) {
      await this.#forkStore.archive(id, nextArchived);
      this.#searchIndex?.updateThreadMeta(id, { archived: nextArchived });
    }

    const syncNative = async () => {
      const concurrency = 6;
      for (let i = 0; i < parsedItems.length; i += concurrency) {
        const slice = parsedItems.slice(i, i + concurrency);
        await Promise.allSettled(slice.map(async ({ id, parsed }) => {
          if (this.#forkStore.get(id)) return;
          const provider = this.getProvider(parsed.provider);
          if (nextArchived) {
            await provider.archiveThread?.(parsed.profileId, parsed.rawId);
          } else {
            await provider.unarchiveThread?.(parsed.profileId, parsed.rawId);
          }
        }));
      }
    };
    if (!isSingleUnarchive) {
      if (parsedItems.length <= 6) {
        await syncNative();
      } else {
        void syncNative();
      }
    }

    if (cleanIds.length === 1) {
      this.#broadcast("thread_archived", { threadId: cleanIds[0], archived: nextArchived });
    }
    this.#broadcast("threads_archived", {
      threadIds: cleanIds,
      count: cleanIds.length,
      archived: nextArchived,
    });
    return {
      ok: true,
      count: cleanIds.length,
      threadIds: cleanIds,
      archived: nextArchived,
    };
  }

  async archiveThread(compositeId, archived = true) {
    const res = await this.archiveThreads([compositeId], archived);
    return { ok: true, threadId: compositeId, archived: res.archived };
  }

  async close() {
    this.#closed = true;
    for (const controller of this.#followUpAbortControllers.values()) {
      controller.abort();
    }
    this.#followUpAbortControllers.clear();
    this.#followUpSummarizing.clear();
    this.#lastTurnUserText.clear();
    this.#stopTelemetryTimer();
    if (this.#cliUpdateStartupTimer) {
      clearTimeout(this.#cliUpdateStartupTimer);
      this.#cliUpdateStartupTimer = null;
    }
    if (this.#cliUpdateIntervalTimer) {
      clearInterval(this.#cliUpdateIntervalTimer);
      this.#cliUpdateIntervalTimer = null;
    }
    this.#queue.close();
    for (const timer of this.#goalContinuationTimers) {
      clearTimeout(timer);
    }
    this.#goalContinuationTimers.clear();
    for (const timer of this.#drainTimers) {
      clearTimeout(timer);
    }
    this.#drainTimers.clear();
    await Promise.all([
      this.#queue.flush(),
      this.#inflightStore.flush(),
      this.#metaStore.flush(),
      this.#goalController.flush(),
      this.#searchIndex?.close().catch(() => {}),
      ...this.providerList().map((p) => p.close?.().catch(() => {})),
    ]);
    await this.#executionStats.flush();
  }
}

export { GOAL_COMPLETE_MARKER };
