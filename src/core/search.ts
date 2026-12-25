import type { HistoryFtsStore } from "./index-db.ts";
import type {
  PartKind,
  RoleKind,
  SearchHit,
  SearchParams,
  SearchResponse,
} from "./types.ts";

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

/** Parse natural date expressions into [startMs, endMs] inclusive bounds. */
export function parseDateRange(spec?: string): { start: number; end: number } | null {
  if (!spec?.trim()) return null;
  const s = spec.trim().toLowerCase();
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const endOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();

  if (s === "today") return { start: startOfDay(now), end: endOfDay(now) };
  if (s === "yesterday") {
    const y = new Date(now.getTime() - 86_400_000);
    return { start: startOfDay(y), end: endOfDay(y) };
  }

  const rel = s.match(/^last\s+(\d+)\s+(day|days|week|weeks|month|months)$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2];
    const d = new Date(now);
    if (unit.startsWith("day")) d.setDate(d.getDate() - n);
    else if (unit.startsWith("week")) d.setDate(d.getDate() - n * 7);
    else if (unit.startsWith("month")) d.setMonth(d.getMonth() - n);
    return { start: startOfDay(d), end: endOfDay(now) };
  }

  const range = s.match(/^(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})$/);
  if (range) {
    const a = new Date(`${range[1]}T00:00:00`);
    const b = new Date(`${range[2]}T23:59:59.999`);
    if (!Number.isNaN(a.getTime()) && !Number.isNaN(b.getTime())) {
      return { start: a.getTime(), end: b.getTime() };
    }
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      return { start: d.getTime(), end: d.getTime() + 86_400_000 - 1 };
    }
  }

  if (/^\d{4}-\d{2}$/.test(s)) {
    const [yr, mo] = s.split("-").map(Number);
    const start = new Date(yr, mo - 1, 1).getTime();
    const end = new Date(yr, mo, 0, 23, 59, 59, 999).getTime();
    return { start, end };
  }

  return null;
}

/** Escape a literal substring for SQLite FTS5 trigram MATCH. */
export function toFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** Extract longest plain literal anchor (>= 3 chars) from a regex to accelerate FTS pre-filtering. */
function extractRegexLiteralAnchor(pattern: string): string | null {
  // Don't pre-filter top-level alternations like `foo|bar`.
  if (/(^|[^\\])\|/.test(pattern)) return null;
  const cleaned = pattern
    .replace(/\\./g, "\u0000")
    .replace(/\[[^\]]*\]/g, "\u0000")
    .replace(/[()^$.*+?{}]/g, "\u0000");
  let best = "";
  for (const seg of cleaned.split("\u0000")) {
    if (seg.length > best.length) best = seg;
  }
  return best.length >= 3 ? best : null;
}

/** Build a centered single-line snippet around the first occurrence of `needle` (or regex). */
export function buildSnippet(
  content: string,
  needle: string | RegExp,
  maxChars: number,
  caseSensitive = false,
): { snippet: string; matchedTerm: string } {
  let idx = -1;
  let matchedTerm = typeof needle === "string" ? needle : "";

  if (typeof needle === "string") {
    idx = caseSensitive
      ? content.indexOf(needle)
      : content.toLowerCase().indexOf(needle.toLowerCase());
    if (idx >= 0) matchedTerm = content.slice(idx, idx + needle.length);
  } else {
    const m = needle.exec(content);
    if (m) {
      idx = m.index;
      matchedTerm = m[0];
    }
  }

  const half = Math.max(20, Math.floor((maxChars - matchedTerm.length) / 2));
  const start = idx >= 0 ? Math.max(0, idx - half) : 0;
  const end =
    idx >= 0 ? Math.min(content.length, idx + matchedTerm.length + half) : Math.min(content.length, maxChars);

  const raw = content.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  return { snippet: `${prefix}${raw}${suffix}`, matchedTerm };
}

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

export function searchHistory(
  store: HistoryFtsStore,
  params: SearchParams,
): SearchResponse {
  const settings = store.getSettings();
  let syncMs = 0;
  if (settings.autoSync) {
    const sync = store.syncIncremental();
    syncMs = sync.elapsedMs;
  }

  const t0 = performance.now();
  const db = store.openIndexDb();
  const limit = Math.max(1, Math.min(200, params.limit ?? settings.defaultLimit));
  const snippetChars = settings.snippetChars;
  const indexedDocs = (db.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;

  // Respect includeReasoning setting unless explicitly overridden in query params.
  const effectiveParams: SearchParams = {
    ...params,
    includeReasoning: params.includeReasoning ?? settings.includeReasoning,
  };

  // Mode 1: File trace
  if (effectiveParams.filePath?.trim()) {
    const needle = effectiveParams.filePath.trim();
    const traceParams: SearchParams = {
      ...effectiveParams,
      role: undefined,
      partTypes: ["tool", "patch"],
    };
    const { hits, total } = runSubstringQuery(db, needle, traceParams, limit, snippetChars, false);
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

  // Mode 2: Multi-term AND across a session (terms can appear in different messages of the same session)
  if (effectiveParams.terms && effectiveParams.terms.length >= 2) {
    const cleanTerms = effectiveParams.terms.map((t) => t.trim()).filter(Boolean);
    if (cleanTerms.length >= 2) {
      return runMultiTermQuery(db, cleanTerms, effectiveParams, limit, snippetChars, syncMs, indexedDocs, t0);
    }
    if (cleanTerms.length === 1) {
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

  // Mode 3: Regex
  if (effectiveParams.regex) {
    return runRegexQuery(db, query, effectiveParams, limit, snippetChars, syncMs, indexedDocs, t0);
  }

  // Mode 4: Instant FTS5 Trigram (>= 3 chars) or Substring fallback (1-2 chars)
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

function runSubstringQuery(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  query: string,
  params: SearchParams,
  limit: number,
  snippetChars: number,
  caseSensitive: boolean,
): { hits: SearchHit[]; total: number; usedTrigram: boolean } {
  const { clauses, binds } = buildFilterClauses(params, "d");
  const useTrigram = query.length >= 3;

  if (useTrigram) {
    const phrase = toFtsPhrase(query);
    const whereExtra = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
    const fetchCap = caseSensitive ? Math.min(2000, limit * 8) : limit;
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
      .all(phrase, ...binds, fetchCap) as DocRow[];

    const filtered = caseSensitive ? rows.filter((r) => r.content.includes(query)) : rows;
    const totalRow = !caseSensitive
      ? (db
          .query(
            `SELECT COUNT(*) AS c
             FROM docs_fts f
             JOIN docs d ON d.id = f.rowid
             WHERE docs_fts MATCH ? ${whereExtra}`,
          )
          .get(phrase, ...binds) as { c: number })
      : { c: filtered.length };

    const hits: SearchHit[] = filtered.slice(0, limit).map((r) => {
      const { snippet, matchedTerm } = buildSnippet(r.content, query, snippetChars, caseSensitive);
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
    });
    return { hits, total: totalRow.c, usedTrigram: true };
  }

  // Short query (1–2 chars): direct SQL scan ordered by recency with JS verification for Unicode case folding.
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
  for (const r of stmt.iterate(...binds) as Iterable<DocRow>) {
    const matched = caseSensitive
      ? r.content.includes(query)
      : r.content.toLowerCase().includes(lowerQ);
    if (!matched) continue;
    const { snippet, matchedTerm } = buildSnippet(r.content, query, snippetChars, caseSensitive);
    hits.push({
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
    });
    if (hits.length >= limit) break;
  }
  return { hits, total: hits.length, usedTrigram: false };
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
  const re = new RegExp(pattern, params.caseSensitive ? "" : "i");
  const { clauses, binds } = buildFilterClauses(params, "d");
  const anchor = extractRegexLiteralAnchor(pattern);

  let rows: Iterable<DocRow>;
  if (anchor) {
    const whereExtra = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
    rows = db
      .prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs_fts f
         JOIN docs d ON d.id = f.rowid
         WHERE docs_fts MATCH ? ${whereExtra}
         ORDER BY d.ts DESC`,
      )
      .iterate(toFtsPhrase(anchor), ...binds) as Iterable<DocRow>;
  } else {
    const whereExtra = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    rows = db
      .prepare(
        `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
                d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
         FROM docs d
         ${whereExtra}
         ORDER BY d.ts DESC`,
      )
      .iterate(...binds) as Iterable<DocRow>;
  }

  const hits: SearchHit[] = [];
  for (const r of rows) {
    if (!re.test(r.content)) continue;
    const { snippet, matchedTerm } = buildSnippet(r.content, re, snippetChars, !!params.caseSensitive);
    hits.push({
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
    });
    if (hits.length >= limit) break;
  }

  return {
    hits,
    totalMatched: hits.length,
    elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
    syncMs,
    indexedDocs,
    mode: "regex",
    query: pattern,
  };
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
  const { clauses, binds } = buildFilterClauses(params, "d");
  const whereAnd = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
  const whereOnly = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  // Intersect matching session_ids for every term via FTS5 trigram.
  let candidateSessions: Set<string> | null = null;
  for (const term of terms) {
    let found: Set<string>;
    if (term.length >= 3) {
      const rows = db
        .query(
          `SELECT DISTINCT d.session_id
           FROM docs_fts f
           JOIN docs d ON d.id = f.rowid
           WHERE docs_fts MATCH ? ${whereAnd}`,
        )
        .all(toFtsPhrase(term), ...binds) as Array<{ session_id: string }>;
      found = new Set(rows.map((r) => r.session_id));
    } else {
      const lower = term.toLowerCase();
      found = new Set<string>();
      const stmt = db.prepare(
        `SELECT d.session_id, d.content FROM docs d ${whereOnly}`,
      );
      for (const r of stmt.iterate(...binds) as Iterable<{ session_id: string; content: string }>) {
        if (r.content.toLowerCase().includes(lower)) found.add(r.session_id);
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

  // Pick newest representative snippet per matching session.
  const sids = [...candidateSessions];
  const ph = sids.map(() => "?").join(", ");
  const sessionRows = db
    .query(
      `SELECT d.session_id, d.project_id, d.directory, d.session_title,
              MAX(d.ts) AS latest_ts
       FROM docs d
       WHERE d.session_id IN (${ph}) ${whereAnd}
       GROUP BY d.session_id
       ORDER BY latest_ts DESC
       LIMIT ?`,
    )
    .all(...sids, ...binds, limit) as Array<{
    session_id: string;
    project_id: string;
    directory: string;
    session_title: string;
    latest_ts: number;
  }>;

  const hits: SearchHit[] = [];
  const firstTerm = terms[0];
  for (const s of sessionRows) {
    const sample =
      firstTerm.length >= 3
        ? (db
            .query(
              `SELECT d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
               FROM docs_fts f
               JOIN docs d ON d.id = f.rowid
               WHERE d.session_id = ? AND docs_fts MATCH ?
               ORDER BY d.ts DESC
               LIMIT 1`,
            )
            .get(s.session_id, toFtsPhrase(firstTerm)) as Omit<
            DocRow,
            "id" | "session_id" | "project_id" | "directory" | "session_title"
          > | null)
        : null;

    const snippets: string[] = [];
    for (const term of terms) {
      const row =
        term.length >= 3
          ? (db
              .query(
                `SELECT d.content
                 FROM docs_fts f
                 JOIN docs d ON d.id = f.rowid
                 WHERE d.session_id = ? AND docs_fts MATCH ?
                 ORDER BY d.ts DESC
                 LIMIT 1`,
              )
              .get(s.session_id, toFtsPhrase(term)) as { content: string } | null)
          : null;
      if (row) {
        const { snippet } = buildSnippet(row.content, term, Math.floor(snippetChars / Math.min(terms.length, 3)));
        snippets.push(`[${term}] ${snippet}`);
      }
    }

    hits.push({
      sessionId: s.session_id,
      sessionTitle: s.session_title,
      projectId: s.project_id,
      directory: s.directory,
      messageId: sample?.message_id ?? "",
      role: sample?.role ?? "assistant",
      partType: sample?.part_type ?? "text",
      toolName: sample?.tool_name ?? "",
      timestamp: sample?.ts ?? s.latest_ts,
      snippet: snippets.join(" | ") || s.session_title,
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
