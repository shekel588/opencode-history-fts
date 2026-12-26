import type { HistoryFtsStore } from "./index-db.ts";
import {
  buildSnippet,
  clampSnippet,
  extractGuaranteedLiteral,
  MAX_DATE_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_SESSION_ID_LENGTH,
  MAX_TERM_LENGTH,
  MAX_TERMS_COUNT,
  parseDateRange,
  toFtsPhrase,
  unicodeLen,
  validateSafeRegex,
} from "./query-utils.ts";
import type {
  PartKind,
  RoleKind,
  SearchHit,
  SearchParams,
  SearchResponse,
} from "./types.ts";

export {
  extractGuaranteedLiteral,
  MAX_DATE_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_SESSION_ID_LENGTH,
  MAX_TERM_LENGTH,
  MAX_TERMS_COUNT,
  parseDateRange,
  unicodeLen,
  validateSafeRegex,
} from "./query-utils.ts";

interface DocRow {
  id: number;
  session_id: string;
  project_id: string;
  directory: string;
  session_title: string;
  message_id: string;
  role: RoleKind;
  part_type: PartKind;
  tool_name: string;
  ts: number;
  content: string;
}

const REGEX_TIME_BUDGET_MS = 2000;
const SQLITE_IN_CHUNK_SIZE = 500;

function buildFilterClauses(
  params: SearchParams,
  tableAlias: string,
): { clauses: string[]; binds: Array<string | number> } {
  const clauses: string[] = [];
  const binds: Array<string | number> = [];

  if (params.sessionId) {
    clauses.push(`${tableAlias}.session_id = ?`);
    binds.push(params.sessionId);
  }
  if (params.projectIds && params.projectIds.length > 0) {
    const placeholders = params.projectIds.map(() => "?").join(", ");
    clauses.push(`${tableAlias}.project_id IN (${placeholders})`);
    binds.push(...params.projectIds);
  }
  if (params.role) {
    clauses.push(`${tableAlias}.role = ?`);
    binds.push(params.role);
  }
  if (params.partTypes && params.partTypes.length > 0) {
    const placeholders = params.partTypes.map(() => "?").join(", ");
    clauses.push(`${tableAlias}.part_type IN (${placeholders})`);
    binds.push(...params.partTypes);
  } else if (params.includeReasoning === false) {
    clauses.push(`${tableAlias}.part_type != 'reasoning'`);
  }

  const range = parseDateRange(params.date);
  if (range) {
    clauses.push(`${tableAlias}.ts >= ? AND ${tableAlias}.ts <= ?`);
    binds.push(range.start, range.end);
  }

  return { clauses, binds };
}

function executeQueryOnIndex(
  store: HistoryFtsStore,
  params: SearchParams,
  syncMs: number,
  preopenedDb?: ReturnType<HistoryFtsStore["openIndexDb"]>,
): SearchResponse {
  const t0 = performance.now();
  const settings = store.getSettings();
  const db = preopenedDb ?? store.openIndexDb();
  const limit = Math.max(1, Math.min(200, params.limit ?? settings.defaultLimit));
  const snippetChars = settings.snippetChars;
  const indexedDocs = (db.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;

  if (params.query && params.query.length > MAX_QUERY_LENGTH) {
    throw new Error(`Query exceeds maximum length of ${MAX_QUERY_LENGTH} characters.`);
  }
  if (params.filePath && params.filePath.length > MAX_QUERY_LENGTH) {
    throw new Error(`filePath exceeds maximum length of ${MAX_QUERY_LENGTH} characters.`);
  }
  if (params.date && params.date.length > MAX_DATE_LENGTH) {
    throw new Error(`date filter exceeds maximum length of ${MAX_DATE_LENGTH} characters.`);
  }
  if (params.sessionId && params.sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw new Error(`sessionId exceeds maximum length of ${MAX_SESSION_ID_LENGTH} characters.`);
  }
  if (params.terms && params.terms.length > MAX_TERMS_COUNT) {
    throw new Error(`terms exceeds maximum of ${MAX_TERMS_COUNT} items.`);
  }
  if (params.terms?.some((t) => t.length > MAX_TERM_LENGTH)) {
    throw new Error(`Each term in terms must be at most ${MAX_TERM_LENGTH} characters.`);
  }
  if (params.date?.trim() && parseDateRange(params.date) === null) {
    throw new Error(`Invalid date filter "${params.date}".`);
  }

  if (params.scope === "session" && !params.sessionId) {
    return {
      hits: [],
      totalMatched: 0,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      syncMs,
      indexedDocs,
      mode: "trigram",
      query: (params.query ?? params.filePath ?? (params.terms ?? []).join(" AND ")).trim(),
    };
  }

  const dedupedPartTypes =
    params.partTypes && params.partTypes.length > 0 ? [...new Set(params.partTypes)] : undefined;

  const effectiveParams: SearchParams = {
    ...params,
    partTypes: dedupedPartTypes,
    includeReasoning: params.includeReasoning ?? settings.includeReasoning,
  };

  if (effectiveParams.filePath?.trim()) {
    const needle = effectiveParams.filePath.trim();
    const allowedFileParts: PartKind[] = ["tool", "patch"];
    const effectiveFileParts =
      effectiveParams.partTypes && effectiveParams.partTypes.length > 0
        ? effectiveParams.partTypes.filter((p) => allowedFileParts.includes(p))
        : allowedFileParts;
    if (effectiveFileParts.length === 0) {
      return {
        hits: [],
        totalMatched: 0,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        syncMs,
        indexedDocs,
        mode: "filetrace",
        query: needle,
      };
    }
    const { hits, total } = runSubstringQuery(
      db,
      needle,
      { ...effectiveParams, partTypes: effectiveFileParts },
      limit,
      snippetChars,
      !!effectiveParams.caseSensitive,
    );
    return {
      hits,
      totalMatched: total,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      syncMs,
      indexedDocs,
      mode: "filetrace",
      query: needle,
    };
  }

  if (effectiveParams.terms && effectiveParams.terms.length > 0) {
    const cleanTerms = effectiveParams.terms.map((t) => t.trim()).filter(Boolean);
    if (cleanTerms.length >= 2) {
      return runMultiTermQuery(
        db,
        cleanTerms,
        effectiveParams,
        limit,
        snippetChars,
        syncMs,
        indexedDocs,
        t0,
      );
    }
    if (cleanTerms.length === 1 && !effectiveParams.query?.trim()) {
      effectiveParams.query = cleanTerms[0];
    }
  }

  const query = (effectiveParams.query ?? "").trim();
  if (!query) {
    return {
      hits: [],
      totalMatched: 0,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      syncMs,
      indexedDocs,
      mode: "trigram",
      query: "",
    };
  }

  if (effectiveParams.regex) {
    return runRegexQuery(db, query, effectiveParams, limit, snippetChars, syncMs, indexedDocs, t0);
  }

  const { hits, total, usedTrigram } = runSubstringQuery(
    db,
    query,
    effectiveParams,
    limit,
    snippetChars,
    !!effectiveParams.caseSensitive,
  );
  return {
    hits,
    totalMatched: total,
    elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
    syncMs,
    indexedDocs,
    mode: usedTrigram ? "trigram" : "substring",
    query,
  };
}

export function searchHistory(store: HistoryFtsStore, params: SearchParams): SearchResponse {
  const settings = store.getSettings();
  let syncMs = 0;
  if (settings.autoSync) {
    syncMs = store.syncIncremental().elapsedMs;
  } else {
    store.ensureIndexReady();
  }
  return executeQueryOnIndex(store, params, syncMs);
}

export async function searchHistoryAsync(
  store: HistoryFtsStore,
  params: SearchParams,
): Promise<SearchResponse> {
  const settings = store.getSettings();
  let syncMs = 0;
  if (settings.autoSync) {
    syncMs = (await store.syncIncrementalAsync()).elapsedMs;
  } else {
    await store.ensureIndexReadyAsync();
  }
  const db = store.openIndexDb({ allowSyncRebuild: false });
  return executeQueryOnIndex(store, params, syncMs, db);
}

function rowToHit(
  r: DocRow,
  needle: string | RegExp,
  snippetChars: number,
  caseSensitive: boolean,
): SearchHit {
  const { snippet, matchedTerm } = buildSnippet(r.content, needle, snippetChars, caseSensitive);
  return {
    sessionId: r.session_id,
    sessionTitle: r.session_title,
    projectId: r.project_id,
    directory: r.directory,
    messageId: r.message_id,
    role: r.role,
    partType: r.part_type,
    toolName: r.tool_name,
    timestamp: r.ts,
    snippet,
    matchedTerm,
    score: 1,
  };
}

function runSubstringQuery(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  query: string,
  params: SearchParams,
  limit: number,
  snippetChars: number,
  caseSensitive: boolean,
): { hits: SearchHit[]; total: number; usedTrigram: boolean } {
  const { clauses, binds } = buildFilterClauses(params, "d");
  const useTrigram = unicodeLen(query) >= 3;

  if (useTrigram) {
    const phrase = toFtsPhrase(query);
    const whereExtra = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";

    if (!caseSensitive) {
      const rows = db
        .query(
          `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                  d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
           FROM docs_fts f
           JOIN docs d ON d.id = f.rowid
           WHERE docs_fts MATCH ? ${whereExtra}
           ORDER BY d.ts DESC
           LIMIT ?`,
        )
        .all(phrase, ...binds, limit) as DocRow[];

      const totalRow = db
        .query(
          `SELECT COUNT(*) AS c
           FROM docs_fts f
           JOIN docs d ON d.id = f.rowid
           WHERE docs_fts MATCH ? ${whereExtra}`,
        )
        .get(phrase, ...binds) as { c: number };

      return {
        hits: rows.map((r) => rowToHit(r, query, snippetChars, false)),
        total: totalRow.c,
        usedTrigram: true,
      };
    }

    const stmt = db.prepare(
      `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
              d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
       FROM docs_fts f
       JOIN docs d ON d.id = f.rowid
       WHERE docs_fts MATCH ? ${whereExtra}
       ORDER BY d.ts DESC`,
    );
    const hits: SearchHit[] = [];
    let total = 0;
    try {
      for (const r of stmt.iterate(phrase, ...binds) as Iterable<DocRow>) {
        if (!r.content.includes(query)) continue;
        total++;
        if (hits.length < limit) hits.push(rowToHit(r, query, snippetChars, true));
      }
    } finally {
      stmt.finalize();
    }
    return { hits, total, usedTrigram: true };
  }

  const whereExtra = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const lowerQ = query.toLowerCase();
  const stmt = db.prepare(
    `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
            d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
     FROM docs d
     ${whereExtra}
     ORDER BY d.ts DESC`,
  );
  const hits: SearchHit[] = [];
  let total = 0;
  try {
    for (const r of stmt.iterate(...binds) as Iterable<DocRow>) {
      const matched = caseSensitive
        ? r.content.includes(query)
        : r.content.toLowerCase().includes(lowerQ);
      if (!matched) continue;
      total++;
      if (hits.length < limit) hits.push(rowToHit(r, query, snippetChars, caseSensitive));
    }
  } finally {
    stmt.finalize();
  }
  return { hits, total, usedTrigram: false };
}

function runRegexQuery(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  pattern: string,
  params: SearchParams,
  limit: number,
  snippetChars: number,
  syncMs: number,
  indexedDocs: number,
  t0: number,
): SearchResponse {
  const re = validateSafeRegex(pattern, params.caseSensitive ? "" : "i");
  const { clauses, binds } = buildFilterClauses(params, "d");
  const anchor = extractGuaranteedLiteral(pattern);

  const stmt = anchor
    ? db.prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs_fts f
         JOIN docs d ON d.id = f.rowid
         WHERE docs_fts MATCH ? ${clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : ""}
         ORDER BY d.ts DESC`,
      )
    : db.prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs d
         ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
         ORDER BY d.ts DESC`,
      );

  const hits: SearchHit[] = [];
  let total = 0;
  let scanned = 0;
  const regexStart = performance.now();
  try {
    const rows = (
      anchor ? stmt.iterate(toFtsPhrase(anchor), ...binds) : stmt.iterate(...binds)
    ) as Iterable<DocRow>;
    for (const r of rows) {
      if ((++scanned & 63) === 0 && performance.now() - regexStart > REGEX_TIME_BUDGET_MS) {
        throw new Error(
          `Regex search exceeded ${REGEX_TIME_BUDGET_MS} ms time budget; refine the pattern or use substring search.`,
        );
      }
      if (!re.test(r.content)) continue;
      total++;
      if (hits.length < limit) hits.push(rowToHit(r, re, snippetChars, !!params.caseSensitive));
    }
  } finally {
    stmt.finalize();
  }

  return {
    hits,
    totalMatched: total,
    elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
    syncMs,
    indexedDocs,
    mode: "regex",
    query: pattern,
  };
}

/**
 * Batch-resolve the newest matching document per `(sessionId, term)` across all displayed sessions
 * in O(ftsTerms + 1) queries instead of `sessions × terms` sequential queries.
 */
function findMatchingDocsForSessions(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  sessionIds: string[],
  terms: string[],
  whereAnd: string,
  binds: Array<string | number>,
  caseSensitive: boolean,
): Map<string, Map<string, DocRow>> {
  const result = new Map<string, Map<string, DocRow>>();
  for (const sid of sessionIds) result.set(sid, new Map<string, DocRow>());

  const uniqueTerms = [...new Set(terms)];
  const ftsTerms = uniqueTerms.filter((t) => unicodeLen(t) >= 3);
  const shortTerms = uniqueTerms
    .filter((t) => unicodeLen(t) < 3)
    .map((term) => ({ term, lower: term.toLowerCase() }));

  for (const term of ftsTerms) {
    for (let offset = 0; offset < sessionIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const chunk = sessionIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const remaining = new Set(chunk);
      const ph = chunk.map(() => "?").join(", ");
      const stmt = db.prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs_fts f
         JOIN docs d ON d.id = f.rowid
         WHERE d.session_id IN (${ph}) AND docs_fts MATCH ? ${whereAnd}
         ORDER BY d.ts DESC`,
      );
      try {
        for (const r of stmt.iterate(...chunk, toFtsPhrase(term), ...binds) as Iterable<DocRow>) {
          if (!remaining.has(r.session_id)) continue;
          if (caseSensitive && !r.content.includes(term)) continue;
          result.get(r.session_id)!.set(term, r);
          remaining.delete(r.session_id);
          if (remaining.size === 0) break;
        }
      } finally {
        stmt.finalize();
      }
    }
  }

  if (shortTerms.length > 0) {
    for (let offset = 0; offset < sessionIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const chunk = sessionIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const needed = new Map<string, Set<number>>();
      for (const sid of chunk) needed.set(sid, new Set(shortTerms.map((_, i) => i)));
      const ph = chunk.map(() => "?").join(", ");
      const stmt = db.prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs d
         WHERE d.session_id IN (${ph}) ${whereAnd}
         ORDER BY d.ts DESC`,
      );
      try {
        for (const r of stmt.iterate(...chunk, ...binds) as Iterable<DocRow>) {
          const indices = needed.get(r.session_id);
          if (!indices) continue;
          let lowerContent: string | null = null;
          const byTerm = result.get(r.session_id)!;
          for (const idx of [...indices]) {
            const st = shortTerms[idx];
            const ok = caseSensitive
              ? r.content.includes(st.term)
              : (lowerContent ?? (lowerContent = r.content.toLowerCase())).includes(st.lower);
            if (ok) {
              byTerm.set(st.term, r);
              indices.delete(idx);
            }
          }
          if (indices.size === 0) {
            needed.delete(r.session_id);
            if (needed.size === 0) break;
          }
        }
      } finally {
        stmt.finalize();
      }
    }
  }

  return result;
}

function runMultiTermQuery(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  terms: string[],
  params: SearchParams,
  limit: number,
  snippetChars: number,
  syncMs: number,
  indexedDocs: number,
  t0: number,
): SearchResponse {
  const caseSensitive = !!params.caseSensitive;
  const { clauses, binds } = buildFilterClauses(params, "d");
  const whereAnd = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
  const whereOnly = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  let candidateSessions: Set<string> | null = null;
  for (const term of terms) {
    const found = new Set<string>();
    if (unicodeLen(term) >= 3) {
      if (!caseSensitive) {
        const rows = db
          .query(
            `SELECT DISTINCT d.session_id
             FROM docs_fts f
             JOIN docs d ON d.id = f.rowid
             WHERE docs_fts MATCH ? ${whereAnd}`,
          )
          .all(toFtsPhrase(term), ...binds) as Array<{ session_id: string }>;
        for (const r of rows) found.add(r.session_id);
      } else {
        const stmt = db.prepare(
          `SELECT d.session_id, d.content
           FROM docs_fts f
           JOIN docs d ON d.id = f.rowid
           WHERE docs_fts MATCH ? ${whereAnd}`,
        );
        try {
          for (const r of stmt.iterate(toFtsPhrase(term), ...binds) as Iterable<{
            session_id: string;
            content: string;
          }>) {
            if (r.content.includes(term)) found.add(r.session_id);
          }
        } finally {
          stmt.finalize();
        }
      }
    } else {
      const lower = term.toLowerCase();
      const stmt = db.prepare(`SELECT d.session_id, d.content FROM docs d ${whereOnly}`);
      try {
        for (const r of stmt.iterate(...binds) as Iterable<{ session_id: string; content: string }>) {
          const ok = caseSensitive
            ? r.content.includes(term)
            : r.content.toLowerCase().includes(lower);
          if (ok) found.add(r.session_id);
        }
      } finally {
        stmt.finalize();
      }
    }

    if (candidateSessions === null) {
      candidateSessions = found;
    } else {
      for (const sid of candidateSessions) {
        if (!found.has(sid)) candidateSessions.delete(sid);
      }
    }
    if (candidateSessions.size === 0) break;
  }

  if (!candidateSessions || candidateSessions.size === 0) {
    return {
      hits: [],
      totalMatched: 0,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      syncMs,
      indexedDocs,
      mode: "multiterm",
      query: terms.join(" AND "),
    };
  }

  type SessionSummaryRow = {
    session_id: string;
    project_id: string;
    directory: string;
    session_title: string;
    latest_ts: number;
  };
  const sids = [...candidateSessions];
  const merged: SessionSummaryRow[] = [];
  for (let offset = 0; offset < sids.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = sids.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const ph = chunk.map(() => "?").join(", ");
    const partRows = db
      .query(
        `SELECT d.session_id, d.project_id, d.directory, d.session_title,
                MAX(d.ts) AS latest_ts
         FROM docs d
         WHERE d.session_id IN (${ph}) ${whereAnd}
         GROUP BY d.session_id
         ORDER BY latest_ts DESC
         LIMIT ?`,
      )
      .all(...chunk, ...binds, limit) as SessionSummaryRow[];
    merged.push(...partRows);
  }
  if (sids.length > SQLITE_IN_CHUNK_SIZE) {
    merged.sort((a, b) => b.latest_ts - a.latest_ts);
  }
  const sessionRows = merged.slice(0, limit);
  const matchedBySession = findMatchingDocsForSessions(
    db,
    sessionRows.map((s) => s.session_id),
    terms,
    whereAnd,
    binds,
    caseSensitive,
  );

  const hits: SearchHit[] = [];
  const perTermBudget = Math.max(20, Math.floor(snippetChars / Math.min(terms.length, 3)));

  for (const s of sessionRows) {
    let representative: DocRow | null = null;
    const snippets: string[] = [];
    const byTerm = matchedBySession.get(s.session_id);

    for (const term of terms) {
      const matchedDoc = byTerm?.get(term) ?? null;
      if (matchedDoc) {
        if (!representative) representative = matchedDoc;
        const { snippet } = buildSnippet(matchedDoc.content, term, perTermBudget, caseSensitive);
        snippets.push(`[${term}] ${snippet}`);
      }
    }

    hits.push({
      sessionId: s.session_id,
      sessionTitle: s.session_title,
      projectId: s.project_id,
      directory: s.directory,
      messageId: representative?.message_id ?? "",
      role: representative?.role ?? (params.role ?? "assistant"),
      partType: representative?.part_type ?? "text",
      toolName: representative?.tool_name ?? "",
      timestamp: representative?.ts ?? s.latest_ts,
      snippet: clampSnippet(snippets.join(" | ") || s.session_title, snippetChars),
      matchedTerm: terms.join(" + "),
      score: terms.length,
    });
  }

  return {
    hits,
    totalMatched: candidateSessions.size,
    elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
    syncMs,
    indexedDocs,
    mode: "multiterm",
    query: terms.join(" AND "),
  };
}
