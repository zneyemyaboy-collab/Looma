// Deterministic task placement: every task lands on one
// factory (domain) → project (topic) → main task → subtask chain.
//
// Project rule, evaluated in a fixed order so the same work always resolves
// to the same project:
//   1. manual   — the user pinned the task to a project (topicLocked).
//   2. cwd      — longest primaryCwd/cwdPrefixes match of the task cwd.
//   3. recorded — exact topicId match or unique alias (name / folder / keyword).
//   4. thread   — the first bound session that maps to a project
//                 (its manual/AI topic, then its cwd).
//   5. subtask  — a consistent non-empty project resolved from child tasks.
//   6. keyword  — unambiguous title/goal keyword match when no specific cwd exists.
//   7. fallback — no project: a cwd becomes its own "workspace" project,
//                 everything else lands in the shared misc bucket.
// Subtasks never classify on their own: they inherit their main task's
// placement, so a chain is never split across projects.

import os from "node:os";
import { normalizeWorkspacePath } from "./platform.mjs";

export const WORKSPACE_FACTORY = Object.freeze({ id: "__workspace", name: "独立工作区" });
export const MISC_FACTORY = Object.freeze({ id: "__misc", name: "零散事务" });
export const MISC_PROJECT = Object.freeze({ id: "__misc", name: "未指定项目" });

const FALLBACK_FACTORY_ORDER = Object.freeze({ [WORKSPACE_FACTORY.id]: 9000, [MISC_FACTORY.id]: 9999 });

const LEADING_FILLER = /^(?:请你|请|帮我|帮忙|麻烦你?|继续|接着|再|顺便|please|pls|plz)+/u;

const RESERVED_TOPIC_TAGS = new Set([
  "me",
  "misc",
  "default",
  "general",
  "other",
  "inbox",
  "未指定项目",
  "零散事务",
]);

const GENERIC_DERIVED_ASCII = new Set([
  "test", "demo", "app", "web", "tool", "tools", "cli", "api", "mcp", "dev", "ops",
  "agent", "plugin", "plugins", "project", "projects", "studio", "server", "client",
  "service", "helper", "manager", "runner", "admin", "panel", "system", "control",
  "cost", "radar", "video", "toolbox", "page", "card", "hook", "browser", "skill",
  "memory", "support", "stock", "research", "vault", "cluster", "launcher",
  "translator", "media", "desktop", "mobile", "cloud", "local", "remote", "daily",
  "check", "audit", "report", "guide", "story", "novel", "life", "data", "code",
  "core", "base", "main", "docs", "note", "notes", "hub", "lab", "bot", "pro",
  "user", "file", "files", "list", "sync", "auth", "chat", "form", "view", "mode",
  "plan", "step", "task", "type", "word", "link", "auto", "pack", "free", "open",
  "save", "load", "read", "edit", "mock", "clone", "batch", "wave", "tier",
  "issue", "issues", "release", "build", "deploy", "config", "cache", "index",
  "store", "shop", "home", "fix", "update", "feature", "weekly", "month",
  "codex", "claude", "gemini", "antigravity", "openai", "anthropic", "python",
  "node", "swift", "rust", "flutter", "android", "ios", "macos", "windows",
  "linux", "docker", "github", "chrome", "safari", "edge", "sqlite", "mysql",
  "redis", "nginx", "markdown", "script", "scripts", "board", "workspace",
]);

const PHRASE_ASCII_STOPWORDS = new Set([
  ...GENERIC_DERIVED_ASCII,
  "with", "from", "that", "this", "into", "only", "part", "full", "next", "high",
  "fast", "new", "old", "v1", "v2", "v3", "http", "https", "json", "html", "yaml",
  "todo", "done", "open", "work", "misc", "task", "tasks",
]);

const PHRASE_ZH_STOPWORDS = new Set([
  "任务", "子任务", "问题", "修复", "排查", "验收", "发布", "定时", "定时发布", "更新",
  "同步", "核验", "核对", "检查", "处理", "制作", "生成", "优化", "重构", "补齐",
  "调整", "规划", "审计", "方案", "脚本", "测试", "版本", "手机", "本地", "线上",
  "每日", "今日", "晚间", "上午", "下午", "兼容", "改造", "功能", "页面", "接口",
  "数据", "文档", "报告", "巡检", "汇总", "复刻", "英文", "英文版", "横版", "竖版",
  "双版", "双规格", "北美", "海外", "复现", "排查修复", "更新发布", "真机验收",
  "逐帧验收", "审片", "封面", "元数据", "台账", "回填", "结果", "默认", "新增",
  "变更", "配置", "构建", "打包", "交付", "上线", "提交", "申请", "记录", "读取",
  "保存", "合并", "拆分", "清理", "整理", "分析", "评估", "对比", "确认", "完成",
  "执行", "运行", "启动", "关闭", "失败", "异常", "边界", "最小", "回归", "模拟",
  "真机", "宿主", "连接", "安装", "覆盖", "测试包", "新版", "旧版", "全片", "成片",
  "原片", "母版", "样板", "克隆", "转译", "保留", "原音", "节拍", "音轨", "字幕",
  "合集", "装配", "补数", "刷新", "告警", "去重", "提速", "耗时", "插件", "两款",
  "两条", "三张", "双端", "例行", "日常", "近期", "当前", "已有", "现有", "全部",
  "所有", "其他", "其它", "指定", "相关", "只读", "全量", "项目", "方向", "进行中",
]);
const PHRASE_ZH_STOPWORDS_SORTED = [...PHRASE_ZH_STOPWORDS].sort((a, b) => b.length - a.length);

const ASCII_KW_RE = /^[a-z0-9][a-z0-9._ -]*$/;
const EDGE_ZH_PARTICLE_RE = /^[的了与和及在按对将把被为于从向给]|[的了与和及在按对将把被为于从]$/u;
const LEADING_QTY_NOISE_RE = /^(?:一条|两条|三条|一张|两张|三张|一款|两款|几个|十个|全部|所有|今日|每日|每天|本周|上周|昨天|今天|晚间|上午|下午|早上|晚上|其他|其它|已有|现有|当前|最新|指定|相关|本地|线上|双端|全量|只读)+/u;

function normPath(value) {
  return normalizeWorkspacePath(String(value || "").trim());
}

function pathUnder(target, prefix) {
  const cleanTarget = normPath(target);
  const cleanPrefix = normPath(prefix);
  if (!cleanTarget || !cleanPrefix) return false;
  if (cleanTarget === cleanPrefix) return true;
  const sep = cleanPrefix.includes("\\") ? "\\" : "/";
  return cleanTarget.startsWith(cleanPrefix.endsWith(sep) ? cleanPrefix : `${cleanPrefix}${sep}`);
}

function basenameOf(path) {
  const parts = normPath(path).split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) || "";
}

function normalizeAliasToken(value = "") {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function normalizeMatchText(value = "") {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function isReservedTag(token = "") {
  return !token || RESERVED_TOPIC_TAGS.has(token) || token.startsWith("area:");
}

function escapeRegExp(value = "") {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textContainsKeyword(normText, rawKeyword) {
  const kw = normalizeMatchText(rawKeyword);
  if (!normText || !kw || isReservedTag(kw)) return false;
  if (ASCII_KW_RE.test(kw)) {
    if (kw.length < 2) return false;
    const pattern = escapeRegExp(kw).replace(/\s+/g, "\\s+");
    return new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "i").test(normText);
  }
  if (Array.from(kw).length < 2) return false;
  if (normText.includes(kw)) return true;
  return normText.replace(/\s+/g, "").includes(kw.replace(/\s+/g, ""));
}

function collectUniqueDerivedAscii(topics = []) {
  const tokenOwners = new Map();
  const addOwner = (token, topicId) => {
    if (!token || token.length < 4 || /^\d+$/.test(token) || GENERIC_DERIVED_ASCII.has(token)) return;
    if (!tokenOwners.has(token)) tokenOwners.set(token, new Set());
    tokenOwners.get(token).add(topicId);
  };
  for (const topic of Array.isArray(topics) ? topics : []) {
    if (!topic?.id) continue;
    const slugSources = [
      topic.id,
      ...(topic.cwdPrefixes || []).map((p) => (!isLooseTaskCwd(p) ? basenameOf(p) : "")),
      !isLooseTaskCwd(topic.primaryCwd) ? basenameOf(topic.primaryCwd) : "",
    ];
    for (const src of slugSources) {
      const clean = normalizeAliasToken(src);
      if (clean && ASCII_KW_RE.test(clean)) addOwner(clean, topic.id);
    }
    const nameSources = [topic.name, topic.names?.zh, topic.names?.en];
    for (const src of nameSources) {
      const clean = normalizeAliasToken(src);
      if (!clean) continue;
      if (ASCII_KW_RE.test(clean)) addOwner(clean, topic.id);
      for (const part of clean.match(/[a-z0-9]+/g) || []) {
        addOwner(part, topic.id);
      }
    }
  }
  const perTopic = new Map();
  for (const [token, owners] of tokenOwners.entries()) {
    if (owners.size !== 1) continue;
    const [ownerId] = owners;
    if (!perTopic.has(ownerId)) perTopic.set(ownerId, []);
    perTopic.get(ownerId).push(token);
  }
  return perTopic;
}

/**
 * Title key used to recognise "the same piece of work" across repeated
 * requests: width/case folded, leading politeness/filler words removed,
 * whitespace and punctuation dropped. Exact key equality only — no fuzzy
 * similarity — so the merge decision is reproducible.
 */
export function normalizeTaskTitleKey(title = "") {
  let text = String(title || "").normalize("NFKC").toLowerCase();
  text = text.replace(/[\s\p{P}\p{S}]+/gu, "");
  text = text.replace(LEADING_FILLER, "");
  return Array.from(text).slice(0, 48).join("");
}

/** cwd that never identifies a project on its own: filesystem root, home, temp dirs. */
export function isLooseTaskCwd(cwd = "", { homeDir = os.homedir(), tmpDir = os.tmpdir() } = {}) {
  const clean = normPath(cwd);
  if (!clean || clean === "/" || /^[a-z]:\\?$/i.test(clean)) return true;
  if (homeDir && clean === normPath(homeDir)) return true;
  if (tmpDir && pathUnder(clean, tmpDir)) return true;
  const slash = clean.replace(/\\/g, "/");
  if (/^\/(?:Users|home)\/[^/]+$/i.test(slash) || /^[a-z]:\/Users\/[^/]+$/i.test(slash)) return true;
  if (/^\/(?:private\/)?tmp(?:\/|$)/i.test(slash) || /^\/var\/tmp(?:\/|$)/i.test(slash)) return true;
  if (/^\/(?:private\/)?var\/folders\//i.test(slash)) return true;
  return false;
}

/** Longest-prefix project match; ties go to the earlier topic, then the smaller id. */
export function matchTopicByCwd(cwd = "", topics = []) {
  const clean = normPath(cwd);
  if (!clean) return null;
  let best = null;
  (Array.isArray(topics) ? topics : []).forEach((topic, index) => {
    if (!topic?.id) return;
    for (const prefix of [topic.primaryCwd, ...(topic.cwdPrefixes || [])]) {
      const cleanPrefix = normPath(prefix);
      if (!cleanPrefix || isLooseTaskCwd(cleanPrefix) || !pathUnder(clean, cleanPrefix)) continue;
      const length = cleanPrefix.length;
      if (
        !best
        || length > best.length
        || (length === best.length && (index < best.index || (index === best.index && String(topic.id) < String(best.topic.id))))
      ) {
        best = { topic, length, index };
      }
    }
  });
  return best?.topic || null;
}

/**
 * Resolve a non-canonical topic label (project name, localized name,
 * configured folder basename, or exact keyword) to a unique topic.
 */
export function matchTopicByAlias(rawTopicId = "", topics = []) {
  const token = normalizeAliasToken(rawTopicId);
  if (isReservedTag(token)) return null;
  const list = (Array.isArray(topics) ? topics : []).filter((t) => t?.id);
  const pickUnique = (matcher) => {
    const hits = list.filter(matcher);
    return hits.length === 1 ? hits[0] : (hits.length > 1 ? false : null);
  };

  const tiers = [
    (t) => normalizeAliasToken(t.id) === token,
    (t) => [t.name, t.names?.zh, t.names?.en, ...(Array.isArray(t.aliases) ? t.aliases : [])]
      .some((v) => normalizeAliasToken(v) === token),
    (t) => (Array.isArray(t.cwdPrefixes) ? t.cwdPrefixes : [])
      .some((p) => !isLooseTaskCwd(p) && normalizeAliasToken(basenameOf(p)) === token),
    (t) => Boolean(t.primaryCwd) && !isLooseTaskCwd(t.primaryCwd) && normalizeAliasToken(basenameOf(t.primaryCwd)) === token,
    (t) => (Array.isArray(t.keywords) ? t.keywords : [])
      .some((kw) => normalizeAliasToken(kw) === token),
  ];

  for (const matcher of tiers) {
    const res = pickUnique(matcher);
    if (res === false) return null;
    if (res) return res;
  }
  return null;
}

/**
 * Score title and goal against each topic's keywords and unique names.
 * Cross-project / multi-topic tasks remain unplaced rather than guessed.
 */
export function matchTopicByKeywords({ title = "", goal = "" } = {}, topics = []) {
  const titleText = normalizeMatchText(title);
  const goalText = normalizeMatchText(goal);
  if (!titleText && !goalText) return null;

  const list = (Array.isArray(topics) ? topics : []).filter((t) => t?.id);
  if (!list.length) return null;
  const derivedByTopic = collectUniqueDerivedAscii(list);

  const hits = [];
  for (const topic of list) {
    const rawKeywords = [
      ...(Array.isArray(topic.keywords) ? topic.keywords : []),
      topic.name,
      topic.names?.zh,
      topic.names?.en,
      ...(Array.isArray(topic.aliases) ? topic.aliases : []),
      ...(String(topic.id).length >= 3 && !/^\d+$/.test(topic.id) ? [topic.id] : []),
      ...(derivedByTopic.get(topic.id) || []),
    ];
    const uniqueKws = [...new Set(rawKeywords.map((k) => normalizeMatchText(k)).filter((k) => k && !isReservedTag(k)))];

    let titleScore = 0;
    let goalScore = 0;
    let titleHits = 0;
    let goalHits = 0;
    for (const kw of uniqueKws) {
      const kwLen = Math.min(Array.from(kw).length, 24);
      if (titleText && textContainsKeyword(titleText, kw)) {
        titleHits += 1;
        titleScore = Math.max(titleScore, 100 + kwLen * 4);
      } else if (goalText && textContainsKeyword(goalText, kw)) {
        goalHits += 1;
        goalScore = Math.max(goalScore, 55 + kwLen * 2);
      }
    }
    if (!titleHits && !goalHits) continue;
    const hitCount = titleHits + goalHits;
    const base = titleScore > 0
      ? titleScore + (goalHits > 0 ? Math.round(goalScore * 0.35) : 0)
      : goalScore;
    const score = base + Math.min(45, Math.max(0, hitCount - 1) * 15);
    if (score >= 60) {
      hits.push({ topic, score, titleScore });
    }
  }

  if (!hits.length) return null;
  hits.sort((a, b) => (b.score - a.score) || (b.titleScore - a.titleScore) || String(a.topic.id).localeCompare(String(b.topic.id)));
  if (hits.length === 1) return hits[0].topic;

  const [top, second] = hits;
  const titleBeatsGoal = top.titleScore > 0 && second.titleScore === 0 && top.score >= second.score * 1.5;
  const clearLead = top.score >= second.score * 1.8 && (top.score - second.score) >= 80;
  return (titleBeatsGoal || clearLead) ? top.topic : null;
}

function resolveHardTopic({ topicId = "", topicLocked = false, cwd = "", threadHints = [] } = {}, list = [], byId = null) {
  const map = byId || new Map(list.filter((t) => t?.id).map((t) => [t.id, t]));
  const cleanTopicId = String(topicId || "").trim();
  if (topicLocked && map.has(cleanTopicId)) return { topicId: cleanTopicId, source: "manual" };
  const byCwd = matchTopicByCwd(cwd, list);
  if (byCwd) return { topicId: byCwd.id, source: "cwd" };
  if (map.has(cleanTopicId)) return { topicId: cleanTopicId, source: "recorded" };
  const byAlias = matchTopicByAlias(cleanTopicId, list);
  if (byAlias) return { topicId: byAlias.id, source: "alias" };
  for (const hint of Array.isArray(threadHints) ? threadHints : []) {
    const hintTopic = String(hint?.topicId || "").trim();
    if (map.has(hintTopic)) return { topicId: hintTopic, source: "thread" };
    const hintAlias = matchTopicByAlias(hintTopic, list);
    if (hintAlias) return { topicId: hintAlias.id, source: "thread" };
    const hintCwd = matchTopicByCwd(hint?.cwd || "", list);
    if (hintCwd) return { topicId: hintCwd.id, source: "thread" };
  }
  return { topicId: "", source: "" };
}

/**
 * Resolve the project of a main task. `threadHints` are the bound sessions
 * in binding order: `{ topicId, cwd }` each.
 */
export function resolveTaskTopic({ topicId = "", topicLocked = false, cwd = "", threadHints = [], title = "", goal = "" } = {}, topics = []) {
  const list = Array.isArray(topics) ? topics : [];
  const hard = resolveHardTopic({ topicId, topicLocked, cwd, threadHints }, list);
  if (hard.topicId) return hard;
  if (!cwd || isLooseTaskCwd(cwd)) {
    const byKw = matchTopicByKeywords({ title, goal }, list);
    if (byKw) return { topicId: byKw.id, source: "keyword" };
  }
  return { topicId: "", source: "" };
}

/** Stable identity of the project bucket a main task belongs to. */
export function taskProjectKey({ topicId = "", cwd = "" } = {}) {
  const cleanTopic = String(topicId || "").trim();
  if (cleanTopic) return `topic:${cleanTopic}`;
  const cleanCwd = normPath(cwd);
  if (cleanCwd && !isLooseTaskCwd(cleanCwd)) return `cwd:${cleanCwd}`;
  return `misc:${MISC_PROJECT.id}`;
}

function catalogFrom(domains = []) {
  const factories = new Map();
  const topics = [];
  const topicFactory = new Map();
  (Array.isArray(domains) ? domains : []).forEach((domain, domainIndex) => {
    if (!domain?.id) return;
    factories.set(domain.id, {
      id: domain.id,
      name: domain.shortName || domain.name || domain.id,
      order: Number.isFinite(Number(domain.order)) ? Number(domain.order) : domainIndex + 1,
    });
    (domain.topics || []).forEach((topic, topicIndex) => {
      if (!topic?.id) return;
      topics.push(topic);
      topicFactory.set(topic.id, { domainId: domain.id, order: Number.isFinite(Number(topic.order)) ? Number(topic.order) : topicIndex + 1 });
    });
  });
  const byId = new Map(topics.map((t) => [t.id, t]));
  return { factories, topics, topicFactory, byId };
}

function placementForProject({ topicId = "", cwd = "", source = "" }, catalog) {
  const topic = topicId ? catalog.topics.find((t) => t.id === topicId) : null;
  if (topic) {
    const link = catalog.topicFactory.get(topic.id);
    const factory = catalog.factories.get(link?.domainId) || { id: link?.domainId || "", name: link?.domainId || "未分组", order: 8000 };
    return {
      factoryId: factory.id,
      factoryName: factory.name,
      factoryOrder: factory.order,
      projectId: topic.id,
      projectKey: taskProjectKey({ topicId: topic.id }),
      projectName: topic.name || topic.id,
      projectOrder: link?.order ?? 0,
      projectCwd: normPath(topic.primaryCwd || ""),
      source,
    };
  }
  const cleanCwd = normPath(cwd);
  if (cleanCwd && !isLooseTaskCwd(cleanCwd)) {
    return {
      factoryId: WORKSPACE_FACTORY.id,
      factoryName: WORKSPACE_FACTORY.name,
      factoryOrder: FALLBACK_FACTORY_ORDER[WORKSPACE_FACTORY.id],
      projectId: "",
      projectKey: taskProjectKey({ cwd: cleanCwd }),
      projectName: basenameOf(cleanCwd) || cleanCwd,
      projectOrder: 0,
      projectCwd: cleanCwd,
      source: "fallback",
    };
  }
  return {
    factoryId: MISC_FACTORY.id,
    factoryName: MISC_FACTORY.name,
    factoryOrder: FALLBACK_FACTORY_ORDER[MISC_FACTORY.id],
    projectId: "",
    projectKey: taskProjectKey({}),
    projectName: MISC_PROJECT.name,
    projectOrder: 0,
    projectCwd: "",
    source: "fallback",
  };
}

/**
 * Attach `placement` to every task. Main tasks are resolved with the project
 * rule (including consistent subtask feedback and keyword fallback);
 * subtasks copy the placement of their main task (cycle-safe).
 * `threadHintsFor(task)` returns the `{ topicId, cwd }` hints of its sessions.
 */
export function annotateTaskPlacements(tasks = [], { domains = [], threadHintsFor = null } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t?.id) : [];
  const catalog = catalogFrom(domains);
  const byId = new Map(list.map((t) => [t.id, t]));
  const rootOf = (task) => {
    const seen = new Set([task.id]);
    let cur = task;
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      cur = byId.get(cur.parentId);
    }
    return cur;
  };
  const hintsFor = (task) => (typeof threadHintsFor === "function" ? (threadHintsFor(task) || []) : []);
  const descendantsByRoot = new Map();
  for (const task of list) {
    const root = rootOf(task);
    if (root.id === task.id) continue;
    if (!descendantsByRoot.has(root.id)) descendantsByRoot.set(root.id, []);
    descendantsByRoot.get(root.id).push(task);
  }

  const rootPlacement = new Map();
  const placeRoot = (root) => {
    if (rootPlacement.has(root.id)) return rootPlacement.get(root.id);
    const hints = hintsFor(root);
    let resolved = resolveHardTopic({
      topicId: root.topicId,
      topicLocked: Boolean(root.topicLocked),
      cwd: root.cwd,
      threadHints: hints,
    }, catalog.topics, catalog.byId);

    if (!resolved.topicId) {
      const subTopics = new Set();
      for (const child of descendantsByRoot.get(root.id) || []) {
        const childRes = resolveHardTopic({
          topicId: child.topicId,
          topicLocked: Boolean(child.topicLocked),
          cwd: child.cwd,
          threadHints: hintsFor(child),
        }, catalog.topics, catalog.byId);
        if (childRes.topicId) subTopics.add(childRes.topicId);
      }
      if (subTopics.size === 1) {
        resolved = { topicId: [...subTopics][0], source: "subtask" };
      }
    }

    const fallbackCwd = root.cwd || hints.map((h) => h?.cwd).find((c) => c && !isLooseTaskCwd(c)) || "";
    if (!resolved.topicId && (!fallbackCwd || isLooseTaskCwd(fallbackCwd))) {
      const byKw = matchTopicByKeywords({ title: root.title, goal: root.goal }, catalog.topics);
      if (byKw) resolved = { topicId: byKw.id, source: "keyword" };
    }

    const placement = placementForProject({ topicId: resolved.topicId, cwd: fallbackCwd, source: resolved.source }, catalog);
    rootPlacement.set(root.id, placement);
    return placement;
  };
  return list.map((task) => {
    const root = rootOf(task);
    const placement = placeRoot(root);
    return {
      ...task,
      placement: { ...placement, mainTaskId: root.id, inherited: root.id !== task.id },
    };
  });
}

function inferSuggestedDomainId({ name = "", keywords = [], primaryCwd = "", sampleTitles = [] }, domains = []) {
  const domainIds = new Set((Array.isArray(domains) ? domains : []).map((d) => d?.id).filter(Boolean));
  const hay = [name, primaryCwd, ...(keywords || []), ...(sampleTitles || [])].join(" ").toLowerCase();
  if (domainIds.has("global-pub") && /(seo|publish|social|marketing|youtube|tiktok|growth|推广|发行|出海|运营|引流|视频号|小红书|抖音|公众号)/i.test(hay)) {
    return "global-pub";
  }
  if (domainIds.has("drama-studio") && /(video|story|novel|script|media|design|content|drama|comic|manga|movie|audio|music|视频|小说|创作|漫剧|短剧|分镜|动画|角色卡|场景卡)/i.test(hay)) {
    return "drama-studio";
  }
  if (domainIds.has("bounty-guild") && /(ops|support|bug|issue|infra|deploy|health|life|finance|stock|client|运维|排查|巡检|体检|医疗|炒股|投研|客户|专项)/i.test(hay)) {
    return "bounty-guild";
  }
  if (domainIds.has("indie-lab")) return "indie-lab";
  return (Array.isArray(domains) && domains[0]?.id) || "indie-lab";
}

function stripTitleDateAndNoise(title = "") {
  let text = String(title || "").normalize("NFKC").replace(/[《》「」『』【】[\]()（）]/g, " ").replace(/\s+/g, " ").trim();
  let prev = "";
  while (text !== prev) {
    prev = text;
    text = text
      .replace(/^(?:\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?|\d{1,2}[-/]\d{1,2}|\d{1,2}月\d{1,2}日?|\d{1,2}:\d{2})\s*/u, "")
      .replace(/^(?:batch\s*\d+|wave\s*\d+|tier\s*[\d+]+|plan\s*[a-z]|ep\s*\d+|\d{4})\s+/iu, "")
      .replace(LEADING_FILLER, "")
      .replace(/^[\s\-—–|｜:：/]+/, "")
      .trim();
  }
  return text;
}

function isPureNoisePhrase(norm = "") {
  if (!norm) return true;
  if (/^[\d\s\-_./:+]+$/.test(norm)) return true;
  if (isReservedTag(norm) || PHRASE_ZH_STOPWORDS.has(norm) || PHRASE_ASCII_STOPWORDS.has(norm)) return true;
  if (ASCII_KW_RE.test(norm)) {
    const words = norm.split(/\s+/).filter(Boolean);
    return norm.length < 4 || words.every((w) => PHRASE_ASCII_STOPWORDS.has(w) || /^\d+$/.test(w));
  }
  return Array.from(norm).length < 2;
}

function extractTitlePhraseCandidates(title = "") {
  const cleaned = stripTitleDateAndNoise(title);
  if (!cleaned) return [];
  const candidates = new Map();
  const add = (rawDisplay, kind) => {
    const display = String(rawDisplay || "").replace(/\s+/g, " ").trim();
    const norm = normalizeAliasToken(display);
    if (!norm || isPureNoisePhrase(norm)) return;
    const prev = candidates.get(norm);
    const rank = { prefix: 3, word: 2, ngram: 1 };
    if (!prev || rank[kind] > rank[prev.kind]) {
      candidates.set(norm, { norm, display, kind });
    }
  };

  const sepIdx = cleaned.search(/[｜|：:—–]/);
  if (sepIdx > 0) {
    const left = cleaned
      .slice(0, sepIdx)
      .replace(/\s*(?:\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?|\d{1,2}[-/]\d{1,2}|\d{1,2}月\d{1,2}日?|\d{1,2}:\d{2})$/u, "")
      .trim();
    const len = Array.from(left).length;
    if (len >= 2 && len <= 24) add(left, "prefix");
  }

  for (const m of cleaned.matchAll(/[a-z][a-z0-9]*(?:\s+[a-z][a-z0-9]*)*/gi)) {
    const words = m[0].split(/\s+/).filter(Boolean);
    for (const winLen of [2, 3]) {
      for (let i = 0; i <= words.length - winLen; i += 1) {
        const slice = words.slice(i, i + winLen).join(" ");
        if (slice.length >= 5) add(slice, "word");
      }
    }
  }
  for (const m of cleaned.matchAll(/[a-z][a-z0-9_-]{3,}/gi)) {
    add(m[0], "word");
  }

  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    let segText = m[0];
    for (const sw of PHRASE_ZH_STOPWORDS_SORTED) {
      if (segText.includes(sw)) segText = segText.split(sw).join(" ");
    }
    for (const seg of segText.split(/\s+/).filter(Boolean)) {
      const chars = Array.from(seg);
      const maxLen = Math.min(6, chars.length);
      for (let len = 2; len <= maxLen; len += 1) {
        for (let i = 0; i <= chars.length - len; i += 1) {
          const sub = chars.slice(i, i + len).join("");
          if (EDGE_ZH_PARTICLE_RE.test(sub)) continue;
          const stripped = sub.replace(LEADING_QTY_NOISE_RE, "");
          if (Array.from(stripped).length < 2) continue;
          add(stripped, "ngram");
        }
      }
    }
  }

  return [...candidates.values()];
}

function mostFrequentDisplay(entry) {
  let best = "";
  let bestCount = -1;
  for (const [label, count] of entry.displayCounts.entries()) {
    if (count > bestCount || (count === bestCount && label.length < best.length)) {
      best = label;
      bestCount = count;
    }
  }
  return best || entry.norm;
}

/**
 * Cluster unplaced (__misc / __workspace) root tasks by directory, custom tag,
 * or recurring title topic phrases so repeated work can be promoted to projects.
 */
export function suggestProjectsFromTasks(placedTasks = [], { dismissedKeys = [], minCount = 3, domains = [] } = {}) {
  const list = Array.isArray(placedTasks) ? placedTasks.filter((t) => t?.id) : [];
  if (!list.length) return [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const threshold = Math.max(2, Number(minCount) || 3);
  const dismissed = new Set((Array.isArray(dismissedKeys) ? dismissedKeys : []).map((k) => String(k || "").trim()).filter(Boolean));

  const candidateRoots = list.filter((t) => {
    const isRoot = !t.parentId || !byId.has(t.parentId);
    if (!isRoot || t.status === "dropped") return false;
    const fid = t.placement?.factoryId || MISC_FACTORY.id;
    return fid === MISC_FACTORY.id || fid === WORKSPACE_FACTORY.id;
  });
  if (!candidateRoots.length) return [];

  const remaining = new Set(candidateRoots.map((r) => r.id));
  const byRootId = new Map(candidateRoots.map((r) => [r.id, r]));
  const suggestions = [];

  const buildSuggestion = ({ key, kind, name, keywords = [], primaryCwd = "", rootList = [] }) => {
    const sorted = [...rootList].sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
    const sampleTitles = sorted.slice(0, 3).map((r) => r.title);
    const cleanKeywords = [...new Set(keywords.map((k) => normalizeAliasToken(k)).filter(Boolean))];
    return {
      key,
      kind,
      name,
      keywords: cleanKeywords,
      primaryCwd,
      suggestedDomainId: inferSuggestedDomainId({ name, keywords: cleanKeywords, primaryCwd, sampleTitles }, domains),
      taskIds: rootList.map((r) => r.id),
      openCount: rootList.filter((r) => r.status === "open").length,
      totalCount: rootList.length,
      sampleTitles,
    };
  };

  // 1. Independent workspace directories with repeated roots.
  const byCwd = new Map();
  for (const r of candidateRoots) {
    if (r.placement?.factoryId !== WORKSPACE_FACTORY.id) continue;
    const cwd = r.placement?.projectCwd || "";
    if (!cwd) continue;
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push(r);
  }
  for (const [cwd, group] of [...byCwd.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (suggestions.length >= 6) break;
    if (group.length < threshold) continue;
    const key = `cwd:${cwd}`;
    if (dismissed.has(key)) continue;
    const name = basenameOf(cwd) || cwd;
    suggestions.push(buildSuggestion({ key, kind: "cwd", name, keywords: [name], primaryCwd: cwd, rootList: group }));
    for (const r of group) remaining.delete(r.id);
  }

  // 2. Repeated custom non-reserved topicId tags.
  const byTag = new Map();
  for (const id of remaining) {
    const r = byRootId.get(id);
    const normTag = normalizeAliasToken(r?.topicId || "");
    if (isReservedTag(normTag)) continue;
    if (!byTag.has(normTag)) byTag.set(normTag, []);
    byTag.get(normTag).push(r);
  }
  for (const [normTag, group] of [...byTag.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (suggestions.length >= 6) break;
    if (group.length < threshold) continue;
    const key = `tag:${normTag}`;
    if (dismissed.has(key)) continue;
    const rawCounts = new Map();
    for (const r of group) {
      const raw = String(r.topicId || "").trim();
      rawCounts.set(raw, (rawCounts.get(raw) || 0) + 1);
    }
    const name = mostFrequentDisplay({ norm: normTag, displayCounts: rawCounts });
    suggestions.push(buildSuggestion({ key, kind: "tag", name, keywords: [normTag], rootList: group }));
    for (const r of group) remaining.delete(r.id);
  }

  // 3. Recurring title topic phrases on remaining __misc roots.
  const phraseMap = new Map();
  for (const id of remaining) {
    const r = byRootId.get(id);
    if (r?.placement?.factoryId === WORKSPACE_FACTORY.id) continue;
    for (const cand of extractTitlePhraseCandidates(r.title)) {
      if (!phraseMap.has(cand.norm)) {
        phraseMap.set(cand.norm, {
          norm: cand.norm,
          taskIds: new Set(),
          displayCounts: new Map(),
          isPrefix: false,
          isWord: false,
        });
      }
      const entry = phraseMap.get(cand.norm);
      entry.taskIds.add(id);
      entry.displayCounts.set(cand.display, (entry.displayCounts.get(cand.display) || 0) + 1);
      if (cand.kind === "prefix") entry.isPrefix = true;
      if (cand.kind === "word") entry.isWord = true;
    }
  }

  const rawCandidates = [...phraseMap.values()].filter((c) => c.taskIds.size >= threshold && !dismissed.has(`phrase:${c.norm}`));
  const candidateScore = (entry, count) => (
    count * 12
    + (entry.isPrefix ? 18 : entry.isWord ? 10 : 0)
    + Math.min(Array.from(entry.norm).length, 10) * 3
  );

  // Prune shorter substrings when a more specific superstring covers >= 75% of the same tasks.
  const pruned = rawCandidates.filter((a) => !rawCandidates.some((b) => (
    b.norm !== a.norm
    && b.norm.includes(a.norm)
    && b.taskIds.size >= a.taskIds.size * 0.75
    && candidateScore(b, b.taskIds.size) >= candidateScore(a, a.taskIds.size)
  )));

  while (suggestions.length < 6) {
    let best = null;
    let bestIds = [];
    let bestScore = -1;
    for (const cand of pruned) {
      const activeIds = [...cand.taskIds].filter((id) => remaining.has(id));
      if (activeIds.length < threshold) continue;
      const score = candidateScore(cand, activeIds.length);
      if (
        score > bestScore
        || (score === bestScore && (activeIds.length > bestIds.length || cand.norm.length > (best?.norm.length || 0)))
      ) {
        best = cand;
        bestIds = activeIds;
        bestScore = score;
      }
    }
    if (!best) break;
    const name = mostFrequentDisplay(best);
    suggestions.push(buildSuggestion({
      key: `phrase:${best.norm}`,
      kind: "phrase",
      name,
      keywords: [best.norm],
      rootList: bestIds.map((id) => byRootId.get(id)),
    }));
    for (const id of bestIds) remaining.delete(id);
  }

  return suggestions;
}

/** Project choices for the manual override picker, grouped by factory order. */
export function listPlacementProjects(domains = []) {
  const catalog = catalogFrom(domains);
  return catalog.topics
    .map((topic) => placementForProject({ topicId: topic.id, source: "manual" }, catalog))
    .sort((a, b) => (a.factoryOrder - b.factoryOrder) || (a.projectOrder - b.projectOrder) || a.projectName.localeCompare(b.projectName))
    .map((p) => ({ id: p.projectId, name: p.projectName, factoryId: p.factoryId, factoryName: p.factoryName }));
}
