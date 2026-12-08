import { normalizeWorkspacePath } from "./platform.mjs";

export const SIGNAL_TYPES = ["alert", "harvest", "ruin"];
const DAY = 86_400_000;
export function isInternalAssistantThread(thread = {}) {
  return Boolean(thread.internal || /(?:^|\/)(?:overview-worker|iq-bench-worker)(?:\/|$)/i.test(String(thread.cwd || "").replace(/\\/g, "/"))
    || /^\[MISSION_OVERVIEW_WORKER\]/i.test(thread.title || "") || /^\[MISSION_OVERVIEW_WORKER\]/i.test(thread.preview || ""));
}
export const shortText = (value, size) => Array.from(String(value || "").replace(/\s+/g, " ").trim()).slice(0, size).join("");
export function timestamp(value) {
  if (!value) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : (Date.parse(value) || 0);
}
export const isoTime = (value) => timestamp(value) ? new Date(timestamp(value)).toISOString() : undefined;

// Strip the markdown syntax that leaks into one-line card text.
export function plainText(value) {
  return String(value || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/\s+/g, " ").trim();
}

const ASKING_RE = /[?？]\s*$|请选择|要不要|是否需要|请确认|which (?:one|option)|would you/i;
const TAIL_TEXT_LIMIT = 200;
const DELIVERY_RE = /已完成|已修复|已生成|已导出|已交付|已实现|已上线|已发布|产出|交付物|完成了|\b(?:implemented|delivered|exported|fixed|completed)\b/i;

// Pick the sentence that carries the point (delivery claim / closing question)
// instead of the message's opening pleasantries.
function sentences(text) {
  const parts = String(text || "").split(/\n+/).map(plainText).filter(Boolean)
    .flatMap((line) => line.split(/(?<=[。！？!?；;])\s*/)).map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    // "已上线并验证通过：" introduces the next line; keep them together.
    if (out.length && /[:：]$/.test(out.at(-1))) out[out.length - 1] += part;
    else out.push(part);
  }
  return out.filter((x) => x.length >= 4);
}
const sentenceWith = (text, re) => sentences(text).find((x) => re.test(x)) || "";
const lastAsking = (text) => sentences(text).reverse().find((x) => ASKING_RE.test(x) || /[?？]$/.test(x)) || "";

function harvestTextEvidence(raw) {
  const text = String(raw || "").trim();
  if (!text || /[?？]\s*$|请选择|要不要|是否需要|请确认|等你确认|等待确认|尚未|未(?:全部)?通过|未完成|未验收|未验证|暂缓|失败|报错|\b(?:failed|not completed|not passed|not verified)\b/i.test(text)) return null;
  const delivery = DELIVERY_RE.test(text);
  const review = /验收(?:已)?(?:通过|完成)|已验收|验证.*(?:通过|成功)|测试.*(?:通过|成功)|检查.*通过|全部通过|\b(?:tests? passed|verified|validation passed|reviewed)\b/i.test(text);
  return delivery && review ? shortText(sentenceWith(text, DELIVERY_RE) || plainText(text), 160) : null;
}

// List previews often contain the first user request. Only transcript messages
// establish who spoke last; tool output and reasoning never count as delivery.
// The full message is classified once here and only a short excerpt is kept,
// so overview payloads stay small.
const isChatItem = (item) => ["agentMessage", "userMessage"].includes(item?.type) || ["assistant", "user"].includes(item?.role);
const itemRole = (item) => item.type === "agentMessage" ? "assistant" : item.type === "userMessage" ? "user" : item.role;
const itemText = (item) => String(item.text || (Array.isArray(item.content)
  ? item.content.filter((p) => p.type === "text" || p.type === "input_text" || p.type === "output_text").map((p) => p.text || "").join("\n") : item.content) || "");

// What the harvest judge reads: the request that opened the last turn and the
// final reply, both as plain text and bounded so prompts stay small.
export function judgeInputOf(thread = {}) {
  const items = (thread.turns?.at(-1)?.items || []).filter(isChatItem);
  const reply = [...items].reverse().find((item) => itemRole(item) === "assistant");
  if (!reply) return null;
  const ask = items.find((item) => itemRole(item) === "user");
  const clip = (text, size) => { const chars = Array.from(plainText(text)); return chars.length > size ? `${chars.slice(0, size / 2).join("")}…${chars.slice(-size / 2).join("")}` : chars.join(""); };
  return { title: shortText(thread.title, 80), ask: ask ? clip(itemText(ask), 600) : "", reply: clip(itemText(reply), 2400) };
}

export function threadTail(thread = {}) {
  const turn = thread.turns?.at(-1);
  if (!turn) return thread.assistantTail || null;
  const message = [...(turn.items || [])].reverse().find(isChatItem);
  if (!message) return null;
  const role = itemRole(message);
  const text = itemText(message);
  return { role, text: shortText(plainText(text), TAIL_TEXT_LIMIT), status: turn.status || "", error: Boolean(turn.error),
    asking: ASKING_RE.test(text.trim()), question: ASKING_RE.test(text.trim()) ? shortText(lastAsking(text), 80) : "",
    evidence: harvestTextEvidence(text) };
}

export function isAskingTail(tail) {
  return Boolean(tail && (typeof tail.asking === "boolean" ? tail.asking : ASKING_RE.test(String(tail.text || "").trim())));
}

export function harvestEvidenceForThread(thread = {}) {
  const tail = threadTail(thread);
  if (thread.internal || thread.live || thread.pendingCount > 0 || thread.queuedCount > 0 || thread.lastError || thread.lastTurnStatus === "failed"
    || !tail || tail.role !== "assistant" || tail.error || tail.status !== "completed") return null;
  return tail.evidence !== undefined ? tail.evidence : harvestTextEvidence(tail.text);
}

export function threadSource(thread, topicId) {
  return { kind: "thread", label: shortText(`工位·${thread.title || "未命名"}`, 60), threadId: thread.id, topicId,
    ...(isoTime(thread.updatedAt) ? { at: isoTime(thread.updatedAt) } : {}) };
}

function titleKey(title) {
  return String(title || "").toLowerCase().replace(/(?:\s*[（(]?(?:续|继续|分支|fork|continue)[）)]?\s*\d*)+$/g, "").replace(/[\p{P}\p{Z}\s]/gu, "");
}
function similar(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4) return false;
  const grams = (s) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const x = grams(a), y = grams(b);
  return [...x].filter((g) => y.has(g)).length / new Set([...x, ...y]).size >= 0.7;
}

// Card ids carry the signal type, but handling is about the subject (a thread or
// a task card): a thread that flips from harvest to ruin must stay handled.
export function cardSubject(id = "") {
  return String(id).replace(/^(alert|harvest|ruin):/, "");
}

// Failed scheduled runs: the task never produced a session, so the card is
// about the task itself and offers a retry.
export function automationFailureCard(task, topicId = "") {
  const at = timestamp(task.lastTriggeredAtMs);
  return { id: `alert:auto:${task.taskKey}`, topicId, type: "alert", title: shortText(task.name || "定时任务", 24),
    line: shortText(`定时唤起失败：${plainText(task.lastError) || "未知原因"}`, 40), since: isoTime(at || Date.now()),
    origin: "automation", originLabel: `定时任务·${shortText(task.name, 20)}`, taskKey: task.taskKey,
    sources: [{ kind: "automation", label: shortText(`定时任务·${task.name || task.taskKey}`, 60), taskKey: task.taskKey, ...(topicId ? { topicId } : {}) }],
    actions: ["retry", "snooze", "dismiss"] };
}

export function isCardHandled(card, cardState = {}, now = Date.now()) {
  const state = cardState[cardSubject(card.id)] || cardState[card.id];
  if (!state) return false;
  if (state.type === "snooze") return timestamp(state.until) > now;
  if (state.type === "dismiss") return true;
  // Park / done / harvest hide the card until the subject moves again.
  if (["park", "done", "harvest"].includes(state.type)) return timestamp(card.since) <= timestamp(state.at);
  return false;
}

const TICKET_STALE_MS = 3 * DAY;
const HARVEST_WINDOW_MS = 7 * DAY;
const ticketFields = (ticket) => ({ ticketId: ticket.id, title: shortText(ticket.title, 24), goal: ticket.goal || "", criteria: ticket.criteria || [] });

// `tickets` are the open 工单 whose sessions live in this topic;
// `automationByThread` maps a thread id to the scheduled task that started it.
export function computeTopicSignals(topic, { now = Date.now(), cardState = {}, idleWip = [], tickets = [], automationByThread = new Map(), extraCards = [] } = {}) {
  const groups = [];
  const seen = new Set();
  const threads = [...(topic.activeThreads || []), ...(topic.archivedThreads || [])]
    .filter((t) => t?.id && !t.internal && !t.isSlice && !t.archived)
    .sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt));
  for (const t of threads) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const cwd = normalizeWorkspacePath(t.cwd || ""), key = titleKey(t.title);
    const group = groups.find((g) => cwd && g.cwd === cwd && similar(g.key, key));
    if (group) group.threads.push(t);
    else groups.push({ cwd, key, threads: [t] });
  }
  const candidates = [];
  for (const group of groups) {
    // The latest workstation describes the current state of a merged task.
    const t = group.threads[0], tail = threadTail(t), at = timestamp(t.updatedAt);
    const ticket = tickets.find((tk) => group.threads.some((th) => tk.threadIds.includes(th.id)));
    const harvestEvidence = harvestEvidenceForThread(t);
    let type, line;
    if (t.pendingCount > 0 || ["awaiting_approval", "awaiting_user", "waiting_user", "waiting_for_user", "pending", "needs_confirmation"].includes(t.livePhase)) {
      type = "alert"; line = "工位待审批或待用户确认";
    } else if (harvestEvidence && (ticket || (at && now - at <= HARVEST_WINDOW_MS))) {
      type = "harvest"; line = harvestEvidence;
    } else if (!t.live && at && now - at >= 3 * DAY && tail?.role === "assistant"
      && isAskingTail(tail)) {
      type = "ruin"; line = tail.question || lastAsking(tail.text) || plainText(tail.text);
    }
    if (!type || !at) continue;
    const automation = group.threads.map((th) => automationByThread.get(th.id)).find(Boolean);
    candidates.push({ id: `${type}:${t.id}`, topicId: topic.id, type, title: shortText(t.title, 24), line: shortText(line, 40),
      since: isoTime(at), threadId: t.id, relatedCount: group.threads.length,
      sources: group.threads.map((th) => threadSource(th, topic.id)),
      actions: type === "harvest" ? ["harvest", "continue", "snooze"] : ["continue", "snooze", "park"],
      ...(ticket ? ticketFields(ticket) : {}), ...(automation ? { origin: "automation", originLabel: `定时任务·${shortText(automation, 20)}` } : {}) });
  }
  // A pinned 工单 with no signal of its own still must not go quiet: if none
  // of its sessions moved for 3 days and nothing was accepted, it resurfaces.
  const allThreads = [...(topic.activeThreads || []), ...(topic.archivedThreads || [])].filter((t) => t?.id);
  for (const ticket of tickets) {
    if (candidates.some((c) => c.ticketId === ticket.id)) continue;
    const linked = allThreads.filter((t) => ticket.threadIds.includes(t.id)).sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt));
    if (linked.some((t) => t.live || t.pendingCount > 0 || t.queuedCount > 0)) continue;
    const at = Math.max(timestamp(ticket.updatedAt), ...linked.map((t) => timestamp(t.updatedAt)));
    if (!at || now - at < TICKET_STALE_MS) continue;
    const latest = linked[0];
    const missing = latest?.assistantTail?.missing;
    candidates.push({ id: `ruin:ticket:${ticket.id}`, topicId: topic.id, type: "ruin",
      line: shortText(`停了 ${Math.floor((now - at) / DAY)} 天${missing ? `，还差：${missing}` : `：${ticket.goal || "未写目标"}`}`, 40),
      since: isoTime(at), ...(latest ? { threadId: latest.id } : {}), relatedCount: linked.length,
      sources: [{ kind: "ticket", label: shortText(`工单·${ticket.title}`, 60), ticketId: ticket.id, topicId: topic.id }, ...linked.map((th) => threadSource(th, topic.id))],
      actions: latest ? ["continue", "snooze", "done"] : ["snooze", "done"], ...ticketFields(ticket) });
  }
  for (const wip of idleWip) {
    const at = timestamp(wip.updated);
    if (!at || now - at < 7 * DAY || wip.status !== "active" || wip.topicId !== topic.id) continue;
    candidates.push({ id: `ruin:${topic.id}:wip:${wip.rel}`, topicId: topic.id, type: "ruin", title: shortText(wip.title, 24),
      line: shortText(wip.state || "active 任务卡已至少 7 天未更新", 40), since: isoTime(at),
      sources: [{ kind: "wip", label: `任务卡·${shortText(wip.title, 30)}`, topicId: topic.id, path: wip.rel, at: isoTime(at) }],
      actions: ["snooze", "park", "done"] });
  }
  candidates.push(...extraCards);
  const counts = { alert: 0, harvest: 0, ruin: 0 };
  const cards = candidates.sort((a, b) => SIGNAL_TYPES.indexOf(a.type) - SIGNAL_TYPES.indexOf(b.type)
    || (a.type === "harvest" ? timestamp(b.since) - timestamp(a.since) : timestamp(a.since) - timestamp(b.since)))
    .filter((card) => {
      if (isCardHandled(card, cardState, now)) return false;
      if (counts[card.type] >= 3) return false;
      counts[card.type]++;
      return true;
    });
  const ruins = cards.filter((c) => c.type === "ruin");
  return { top: SIGNAL_TYPES.find((type) => counts[type]) || null, counts,
    ruinDays: ruins.length ? Math.floor(Math.max(...ruins.map((c) => now - timestamp(c.since))) / DAY) : null, cards };
}
