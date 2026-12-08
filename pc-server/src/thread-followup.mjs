import { plainText, shortText } from "./assistant-signals.mjs";

export const FOLLOW_UP_NOTE_MAX_CHARS = 80;
export const FOLLOW_UP_AUTO_SUMMARY_MAX_CHARS = 26;

const WAIT_OR_OPEN_SIGNAL_RE = /(?:等待|等.{1,10}(?:回复|确认|结果|反馈|上线|发布|审核|复测|同步|完成)|待.{1,10}(?:确认|排查|修复|验证|复测|处理|跟进|补充|上线|发布)|尚未|未完成|还没|后续|下一步|阻塞|卡在|请确认|请选择|是否需要|[?？]$)/;
const LEADING_FILLER_RE = /^(?:好的|明白|收到|目前|当前|现在|接下来|下一步|后续|另外|还需要|需要|请)\s*[，,：:]?\s*/;
const SUMMARY_PREFIX_RE = /^(?:待跟进|待后续处理|后续跟进|待处理|总结|摘要)\s*[：:·\-]+\s*/;

export function cleanFollowUpNote(value, maxChars = FOLLOW_UP_NOTE_MAX_CHARS) {
  const limit = Math.max(1, Number(maxChars) || FOLLOW_UP_NOTE_MAX_CHARS);
  const compact = String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  return Array.from(compact).slice(0, limit).join("").trim();
}

export function parseFollowUpSummary(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";

  let candidate = "";
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (typeof parsed?.summary === "string") {
        candidate = parsed.summary;
      }
    } catch {
      // Fall back to plain line extraction below.
    }
  }

  if (!candidate) {
    const withoutFences = text.replace(/```[a-z0-9_-]*\s*/gi, "").replace(/```/g, "");
    const lines = withoutFences
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    candidate = lines[0] || "";
  }

  candidate = candidate
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .replace(SUMMARY_PREFIX_RE, "")
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .replace(/[。！？!?；;，,.\s]+$/g, "")
    .trim();

  if (!candidate) return "";
  return cleanFollowUpNote(candidate, FOLLOW_UP_AUTO_SUMMARY_MAX_CHARS);
}

function extractChatItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text.trim()) return item.text;
  if (typeof item.content === "string" && item.content.trim()) return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .filter((block) => block && (!block.type || block.type === "text" || block.type === "input_text" || block.type === "output_text"))
      .map((block) => String(block.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function resolveChatItemRole(item) {
  if (!item || typeof item !== "object") return "";
  if (item.type === "userMessage" || item.role === "user") return "user";
  if (item.type === "agentMessage" || item.role === "assistant") return "assistant";
  return "";
}

export function buildFollowUpContextFromThread(thread = {}) {
  const title = shortText(thread?.title || thread?.name || "", 80);
  const lastError = shortText(plainText(thread?.lastError || ""), 200);
  const pendingCount = Number(thread?.pendingCount) || 0;
  const recentTurns = [];

  const turns = Array.isArray(thread?.turns) ? thread.turns.slice(-3) : [];
  for (const turn of turns) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const userParts = [];
    const assistantFinalParts = [];
    const assistantOtherParts = [];

    for (const item of items) {
      const role = resolveChatItemRole(item);
      if (!role) continue;
      const text = plainText(extractChatItemText(item));
      if (!text) continue;
      if (role === "user") {
        userParts.push(text);
      } else if (item?.phase === "commentary") {
        assistantOtherParts.push(text);
      } else {
        assistantFinalParts.push(text);
      }
    }

    if (userParts.length) {
      recentTurns.push({
        role: "user",
        text: shortText(userParts.join(" "), 320),
      });
    }
    const assistantParts = assistantFinalParts.length ? assistantFinalParts : assistantOtherParts;
    if (assistantParts.length) {
      recentTurns.push({
        role: "assistant",
        text: shortText(assistantParts.join(" "), 800),
      });
    }
  }

  if (!recentTurns.length && thread?.preview) {
    const previewText = shortText(plainText(thread.preview), 320);
    if (previewText) {
      recentTurns.push({ role: "user", text: previewText });
    }
  }

  return {
    title,
    recentTurns,
    lastError,
    pendingCount,
  };
}

export function extractHeuristicFollowUpNote({
  recentTurns = [],
  lastError = "",
  pendingCount = 0,
} = {}) {
  if (Number(pendingCount) > 0) {
    return "等待确认审批或回复提问";
  }

  const rawErr = String(lastError || "").trim();
  if (rawErr) {
    const errLines = rawErr
      .split(/\r?\n/)
      .map((line) => plainText(line))
      .filter((line) => line && !/^Agent execution terminated due to error\.?$/i.test(line));
    const firstErr = errLines[0] || plainText(rawErr);
    if (firstErr) {
      return cleanFollowUpNote(`报错待排查：${firstErr}`, 24);
    }
  }

  const turns = Array.isArray(recentTurns) ? recentTurns : [];
  const lastAssistant = [...turns].reverse().find((item) => item?.role === "assistant" && String(item.text || "").trim());
  const lastUser = [...turns].reverse().find((item) => item?.role === "user" && String(item.text || "").trim());
  const candidates = [lastAssistant?.text, lastUser?.text].filter(Boolean);

  for (const source of candidates) {
    const clauses = String(source)
      .split(/\r?\n+|(?<=[。！？!?；;])\s*/)
      .map((part) => plainText(part))
      .filter(Boolean);
    for (let i = clauses.length - 1; i >= 0; i -= 1) {
      const clause = clauses[i];
      if (!WAIT_OR_OPEN_SIGNAL_RE.test(clause)) continue;
      let cleaned = clause;
      for (let step = 0; step < 2; step += 1) {
        cleaned = cleaned.replace(LEADING_FILLER_RE, "").trim();
      }
      cleaned = cleaned.replace(/[。！？!?；;，,.\s]+$/g, "").trim();
      if (cleaned) {
        return cleanFollowUpNote(cleaned, 24);
      }
    }
  }

  return "";
}
