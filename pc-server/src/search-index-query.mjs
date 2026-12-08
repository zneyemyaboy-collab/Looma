import { isInternalAssistantThread } from "./assistant-signals.mjs";
import { extractMatchSnippet } from "./search-extractors.mjs";
import { normalizeProjectCwd } from "./thread-meta-store.mjs";

export function escapeLikePattern(term) {
  return `%${String(term || "").replace(/[\\%_]/g, "\\$&")}%`;
}

export function canUseTrigramFts(term) {
  const raw = String(term || "");
  if (!raw || raw.includes("\0")) return false;
  return Array.from(raw).length >= 3;
}

export function quoteFtsPhrase(term) {
  return `"${String(term || "").replace(/"/g, "\"\"")}"`;
}

export function hasMessageFtsTable(db) {
  if (!db) return false;
  try {
    const row = db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'indexed_messages_fts' LIMIT 1",
    ).get();
    return Boolean(row?.ok);
  } catch {
    return false;
  }
}

export function buildAliasMatchedCwdsByTerm(terms, projectsMeta = {}) {
  const entries = Object.entries(projectsMeta || {});
  return terms.map((term) => {
    const lower = term.toLowerCase();
    const cwds = [];
    for (const [cwd, meta] of entries) {
      const alias = String(meta?.alias || "").trim().toLowerCase();
      if (alias && alias.includes(lower)) {
        cwds.push(cwd);
      }
    }
    return cwds;
  });
}

function buildMetaTermCondition(term, aliasCwds = []) {
  const pat = escapeLikePattern(term);
  const parts = [
    "t.title LIKE ? ESCAPE '\\'",
    "t.preview LIKE ? ESCAPE '\\'",
    "t.cwd LIKE ? ESCAPE '\\'",
  ];
  const params = [pat, pat, pat];
  if (aliasCwds.length > 0) {
    const placeholders = aliasCwds.map(() => "?").join(", ");
    parts.push(`t.cwd IN (${placeholders})`);
    params.push(...aliasCwds);
  }
  return {
    sql: `(${parts.join(" OR ")})`,
    params,
  };
}

function buildBodyTermCondition(term, { alias = "m", useFts = false } = {}) {
  const bodyCol = alias ? `${alias}.body` : "body";
  const idCol = alias ? `${alias}.id` : "id";
  const likePat = escapeLikePattern(term);
  if (useFts && canUseTrigramFts(term)) {
    return {
      sql: `(${idCol} IN (SELECT rowid FROM indexed_messages_fts WHERE indexed_messages_fts MATCH ?) AND ${bodyCol} LIKE ? ESCAPE '\\')`,
      params: [quoteFtsPhrase(term), likePat],
    };
  }
  return {
    sql: `${bodyCol} LIKE ? ESCAPE '\\'`,
    params: [likePat],
  };
}

function applyLightweightThreadMeta(base, meta) {
  if (!meta) return base;
  const customName = meta.customName || "";
  return {
    ...base,
    name: customName || base.title || "",
    title: customName || base.title || "",
    customName,
    archived: meta.archived !== undefined && meta.archived !== null ? Boolean(meta.archived) : base.archived,
    ...(meta.internal ? { internal: true } : {}),
    ...(meta.cwd ? { cwd: meta.cwd } : {}),
  };
}

function evaluateMetaMatchFlags(row, terms, aliasCwdsByTerm, applyThreadMeta, metaThreadsMap) {
  const base = {
    id: row.thread_id,
    provider: row.provider,
    profileId: row.profile_id,
    profileLabel: row.profile_label,
    rawId: row.raw_id,
    title: row.title,
    preview: row.preview,
    cwd: row.cwd,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    archived: Boolean(row.archived),
  };
  const applied = typeof applyThreadMeta === "function"
    ? applyThreadMeta(base)
    : applyLightweightThreadMeta(base, metaThreadsMap?.[row.thread_id]);

  const hay = [
    applied.title || "",
    applied.preview || "",
    applied.cwd || "",
    applied.provider || "",
    applied.profileLabel || "",
  ].join(" ").toLowerCase();

  let allMatched = terms.length > 0;
  let anyMatched = false;
  for (let i = 0; i < terms.length; i += 1) {
    const lower = terms[i].toLowerCase();
    const aliasHit = aliasCwdsByTerm[i]?.includes(applied.cwd);
    if (hay.includes(lower) || aliasHit) {
      anyMatched = true;
    } else {
      allMatched = false;
    }
  }
  return { applied, allMatched, anyMatched };
}

function runQueryPass(db, {
  terms,
  provider = "",
  profileId = "",
  archived = "0",
  cwd = "",
  limit = 60,
  projectsMeta = {},
  metaThreadsMap = {},
  hasUnarchivedOverrides = false,
  applyThreadMeta = null,
  useFts = false,
}) {
  const scopeParts = [];
  const scopeParams = [];
  if (provider && provider !== "all") {
    scopeParts.push("t.provider = ?");
    scopeParams.push(provider);
  }
  if (profileId && profileId !== "all") {
    scopeParts.push("t.profile_id = ?");
    scopeParams.push(profileId);
  }
  if (cwd) {
    const normCwd = normalizeProjectCwd(cwd) || cwd;
    if (normCwd !== cwd) {
      scopeParts.push("(t.cwd = ? OR t.cwd = ?)");
      scopeParams.push(normCwd, cwd);
    } else {
      scopeParts.push("t.cwd = ?");
      scopeParams.push(normCwd);
    }
  }

  const memArchivedIds = [];
  const memCustomTitleMatchedIds = [];
  const lowerTerms = terms.map((t) => t.toLowerCase());
  for (const [tid, metaItem] of Object.entries(metaThreadsMap || {})) {
    if (!tid || !metaItem || typeof metaItem !== "object") continue;
    if (metaItem.archived === true) memArchivedIds.push(tid);
    const customLower = String(metaItem.customName || "").trim().toLowerCase();
    if (customLower && lowerTerms.some((t) => customLower.includes(t))) {
      memCustomTitleMatchedIds.push(tid);
    }
  }

  if (archived === "0" && !hasUnarchivedOverrides) {
    scopeParts.push("t.archived = 0");
  } else if (archived === "1") {
    if (memArchivedIds.length > 0 && memArchivedIds.length <= 200) {
      scopeParts.push(`(t.archived = 1 OR t.thread_id IN (${memArchivedIds.map(() => "?").join(", ")}))`);
      scopeParams.push(...memArchivedIds);
    } else if (memArchivedIds.length === 0) {
      scopeParts.push("t.archived = 1");
    }
  }
  const scopeSql = scopeParts.length ? scopeParts.join(" AND ") : "1=1";
  const aliasCwdsByTerm = buildAliasMatchedCwdsByTerm(terms, projectsMeta);

  const byThread = new Map();
  const ensureEntry = (row, fromCustomMeta = false) => {
    let entry = byThread.get(row.thread_id);
    if (!entry) {
      entry = {
        row,
        singleMsgMatched: false,
        hasContentMatch: false,
        fromCustomMeta: Boolean(fromCustomMeta),
        bestMsgRole: "",
        bestMsgBody: "",
        matchCount: 0,
      };
      byThread.set(row.thread_id, entry);
    }
    return entry;
  };

  // 1) Fast pass: single message contains ALL terms (ordered newest first).
  const msgBuilt = terms.map((term) => buildBodyTermCondition(term, { alias: "m", useFts }));
  const msgConds = msgBuilt.map((b) => b.sql).join(" AND ");
  const msgParams = [...scopeParams, ...msgBuilt.flatMap((b) => b.params), Math.max(limit * 10, 600)];
  const msgRows = db.prepare(`
    SELECT m.thread_id, m.role, m.body, m.updated_at AS msg_updated_at,
           t.provider, t.profile_id, t.profile_label, t.raw_id,
           t.title, t.preview, t.cwd, t.created_at, t.updated_at, t.archived
    FROM indexed_messages m
    JOIN indexed_threads t ON t.thread_id = m.thread_id
    WHERE ${scopeSql} AND ${msgConds}
    ORDER BY m.updated_at DESC, m.id DESC
    LIMIT ?
  `).all(...msgParams);

  for (const row of msgRows) {
    const entry = ensureEntry(row);
    entry.singleMsgMatched = true;
    entry.hasContentMatch = true;
    entry.matchCount += 1;
    if (!entry.bestMsgBody) {
      entry.bestMsgRole = row.role;
      entry.bestMsgBody = row.body;
    }
  }

  // 2) Metadata matches & cross-message/cross-field AND matches on indexed_threads.
  const metaOrContentParts = [];
  const metaOrContentParams = [];
  if (terms.length === 1) {
    const metaCond = buildMetaTermCondition(terms[0], aliasCwdsByTerm[0]);
    metaOrContentParts.push(metaCond.sql);
    metaOrContentParams.push(...metaCond.params);
  } else {
    for (let i = 0; i < terms.length; i += 1) {
      const metaCond = buildMetaTermCondition(terms[i], aliasCwdsByTerm[i]);
      const msgSingle = buildBodyTermCondition(terms[i], { alias: "m", useFts });
      metaOrContentParts.push(
        `(${metaCond.sql} OR EXISTS (SELECT 1 FROM indexed_messages m WHERE m.thread_id = t.thread_id AND ${msgSingle.sql}))`,
      );
      metaOrContentParams.push(...metaCond.params, ...msgSingle.params);
    }
  }

  const threadRows = db.prepare(`
    SELECT t.thread_id, t.provider, t.profile_id, t.profile_label, t.raw_id,
           t.title, t.preview, t.cwd, t.created_at, t.updated_at, t.archived
    FROM indexed_threads t
    WHERE ${scopeSql} AND ${metaOrContentParts.join(" AND ")}
    ORDER BY t.updated_at DESC
    LIMIT ?
  `).all(...scopeParams, ...metaOrContentParams, Math.max(limit * 4, 240));

  // If a single-term query hit the message row cap across few threads, catch remaining threads via EXISTS.
  if (terms.length === 1 && msgRows.length >= Math.max(limit * 10, 600) && byThread.size < limit) {
    const extraCond = buildBodyTermCondition(terms[0], { alias: "m", useFts });
    const extraRows = db.prepare(`
      SELECT t.thread_id, t.provider, t.profile_id, t.profile_label, t.raw_id,
             t.title, t.preview, t.cwd, t.created_at, t.updated_at, t.archived
      FROM indexed_threads t
      WHERE ${scopeSql}
        AND EXISTS (SELECT 1 FROM indexed_messages m WHERE m.thread_id = t.thread_id AND ${extraCond.sql})
      ORDER BY t.updated_at DESC
      LIMIT ?
    `).all(...scopeParams, ...extraCond.params, Math.max(limit * 2, 120));
    for (const row of extraRows) {
      if (!byThread.has(row.thread_id)) {
        const entry = ensureEntry(row);
        entry.singleMsgMatched = true;
        entry.hasContentMatch = true;
        entry.matchCount = 1;
      }
    }
  }

  for (const row of threadRows) {
    ensureEntry(row);
  }

  if (memCustomTitleMatchedIds.length > 0) {
    for (let i = 0; i < memCustomTitleMatchedIds.length; i += 200) {
      const chunk = memCustomTitleMatchedIds.slice(i, i + 200);
      const placeholders = chunk.map(() => "?").join(", ");
      const customRows = db.prepare(`
        SELECT t.thread_id, t.provider, t.profile_id, t.profile_label, t.raw_id,
               t.title, t.preview, t.cwd, t.created_at, t.updated_at, t.archived
        FROM indexed_threads t
        WHERE ${scopeSql} AND t.thread_id IN (${placeholders})
      `).all(...scopeParams, ...chunk);
      for (const row of customRows) {
        ensureEntry(row, true);
      }
    }
  }

  // Fetch a snippet message for cross-message/cross-field hits that weren't in Step 1.
  const anyBuilt = terms.map((t) => buildBodyTermCondition(t, { alias: "", useFts }));
  const anyTermCond = anyBuilt.map((b) => b.sql).join(" OR ");
  const anyTermParams = anyBuilt.flatMap((b) => b.params);
  const findSnippetStmt = db.prepare(`
    SELECT role, body
    FROM indexed_messages
    WHERE thread_id = ? AND (${anyTermCond})
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `);
  const hasMsgLikeStmt = db.prepare(`
    SELECT 1 AS ok
    FROM indexed_messages
    WHERE thread_id = ? AND body LIKE ? ESCAPE '\\'
    LIMIT 1
  `);
  const hasMsgFtsStmt = useFts
    ? db.prepare(`
      SELECT 1 AS ok
      FROM indexed_messages
      WHERE thread_id = ?
        AND id IN (SELECT rowid FROM indexed_messages_fts WHERE indexed_messages_fts MATCH ?)
        AND body LIKE ? ESCAPE '\\'
      LIMIT 1
    `)
    : null;

  const ranked = [];
  for (const entry of byThread.values()) {
    const { applied, allMatched, anyMatched } = evaluateMetaMatchFlags(
      entry.row,
      terms,
      aliasCwdsByTerm,
      applyThreadMeta,
      metaThreadsMap,
    );
    if (isInternalAssistantThread(applied)) continue;
    if (archived === "0" && applied.archived) continue;
    if (archived === "1" && !applied.archived) continue;

    if (entry.fromCustomMeta && !allMatched) {
      const metaHay = [
        applied.title || "",
        applied.preview || "",
        applied.cwd || "",
        applied.provider || "",
        applied.profileLabel || "",
      ].join(" ").toLowerCase();
      let allTermsSatisfied = true;
      for (let i = 0; i < terms.length; i += 1) {
        const inMeta = metaHay.includes(lowerTerms[i]) || Boolean(aliasCwdsByTerm[i]?.includes(applied.cwd));
        if (inMeta) continue;
        const inMsg = (hasMsgFtsStmt && canUseTrigramFts(terms[i]))
          ? Boolean(hasMsgFtsStmt.get(entry.row.thread_id, quoteFtsPhrase(terms[i]), escapeLikePattern(terms[i])))
          : Boolean(hasMsgLikeStmt.get(entry.row.thread_id, escapeLikePattern(terms[i])));
        if (!inMsg) {
          allTermsSatisfied = false;
          break;
        }
      }
      if (!allTermsSatisfied) continue;
    }

    if (!entry.bestMsgBody) {
      const hitMsg = findSnippetStmt.get(entry.row.thread_id, ...anyTermParams);
      if (hitMsg?.body) {
        entry.hasContentMatch = true;
        entry.bestMsgRole = hitMsg.role;
        entry.bestMsgBody = hitMsg.body;
        entry.matchCount = Math.max(1, entry.matchCount);
      }
    }

    if (!entry.hasContentMatch && !allMatched) {
      continue;
    }

    const rank = entry.singleMsgMatched
      ? (anyMatched ? 4 : 3)
      : (allMatched ? 2 : 1);
    const matchSource = entry.hasContentMatch
      ? (anyMatched ? "both" : "content")
      : "meta";
    const matchSnippet = entry.bestMsgBody
      ? extractMatchSnippet(entry.bestMsgBody, terms)
      : "";

    ranked.push({
      thread: applied,
      rank,
      updatedAt: Number(applied.updatedAt) || 0,
      searchMatch: {
        matchSource,
        matchRole: entry.bestMsgRole || "",
        matchSnippet,
        matchCount: entry.matchCount || (matchSource === "meta" ? 1 : 0),
      },
    });
  }

  ranked.sort((a, b) => (b.rank - a.rank) || (b.updatedAt - a.updatedAt));
  return ranked.slice(0, Math.max(1, Number(limit) || 60));
}

export function executeSearchQuery(db, options = {}) {
  const ftsEnabled = options.useFts === null || options.useFts === undefined
    ? hasMessageFtsTable(db)
    : Boolean(options.useFts);
  if (!ftsEnabled) {
    return runQueryPass(db, { ...options, useFts: false });
  }
  try {
    return runQueryPass(db, { ...options, useFts: true });
  } catch {
    return runQueryPass(db, { ...options, useFts: false });
  }
}
