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

/** Count Unicode code points without array allocation (SQLite FTS5 trigram operates on code points). */
export function unicodeLen(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const low = s.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export const MAX_REGEX_PATTERN_LENGTH = 256;
export const MAX_QUERY_LENGTH = 1024;
export const MAX_DATE_LENGTH = 128;
export const MAX_SESSION_ID_LENGTH = 128;
export const MAX_TERMS_COUNT = 10;
export const MAX_TERM_LENGTH = 512;
const REGEX_TIME_BUDGET_MS = 2000;
const SQLITE_IN_CHUNK_SIZE = 500;

/**
 * Parse quantifier starting at `pos` (`*`, `+`, `?`, `{m}`, `{m,}`, `{m,n}` + optional lazy `?`).
 * Returns `null` if `pattern[pos]` is NOT a valid regex quantifier.
 */
function readQuantifier(
  pattern: string,
  pos: number,
): { len: number; repeats: boolean; maxBound: number } | null {
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { len: 1 + lazy, repeats: true, maxBound: Infinity };
  }
  if (ch === "?") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { len: 1 + lazy, repeats: false, maxBound: 1 };
  }
  if (ch === "{") {
    const m = pattern.slice(pos).match(/^\{(\d+)(?:,(\d*))?\}(\?)?/);
    if (!m) return null;
    const min = Number(m[1]);
    const hasComma = m[0].includes(",");
    const max = !hasComma ? min : m[2] === "" || m[2] === undefined ? Infinity : Number(m[2]);
    return { len: m[0].length, repeats: max > 1, maxBound: max };
  }
  return null;
}

/**
 * Compile and validate a user regex pattern, rejecting overly long patterns, huge bounded repetitions,
 * and catastrophic backtracking constructs (nested repeating quantifiers `(a+)+`, `([a-z]+)*` and
 * repeating overlapping/ambiguous alternations `(a|aa)+`, `(.|a)+`, `(a|)+`).
 */
export function validateSafeRegex(pattern: string, flags: string): RegExp {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new Error(
      `Invalid regex: pattern length (${pattern.length}) exceeds maximum of ${MAX_REGEX_PATTERN_LENGTH} characters.`,
    );
  }
  const caseInsensitive = flags.includes("i");

  interface GroupFrame {
    hasInnerRepeat: boolean;
    branchCount: number;
    branchStarts: Set<string>;
    hasAmbiguousBranch: boolean;
    curBranchTokens: number;
    curBranchFirst: string | null;
  }

  const stack: GroupFrame[] = [];
  const makeFrame = (): GroupFrame => ({
    hasInnerRepeat: false,
    branchCount: 1,
    branchStarts: new Set<string>(),
    hasAmbiguousBranch: false,
    curBranchTokens: 0,
    curBranchFirst: null,
  });

  const sealBranch = (f: GroupFrame) => {
    if (f.curBranchTokens === 0 || f.curBranchFirst === null || f.curBranchFirst === "*") {
      f.hasAmbiguousBranch = true;
    } else if (f.branchStarts.has(f.curBranchFirst)) {
      f.hasAmbiguousBranch = true;
    } else {
      f.branchStarts.add(f.curBranchFirst);
    }
  };

  const recordToken = (firstKind: string) => {
    const top = stack[stack.length - 1];
    if (!top) return;
    if (top.curBranchTokens === 0) {
      top.curBranchFirst = firstKind;
    }
    top.curBranchTokens++;
  };

  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (inClass) {
      if (ch === "\\") {
        i++;
      } else if (ch === "]") {
        inClass = false;
        const q = readQuantifier(pattern, i + 1);
        if (q) {
          if (Number.isFinite(q.maxBound) && q.maxBound > 100) {
            throw new Error(`Unsafe regex quantifier bound (${q.maxBound} > 100).`);
          }
          if (q.repeats && stack.length > 0) {
            stack[stack.length - 1].hasInnerRepeat = true;
          }
          i += q.len;
        }
      }
      continue;
    }

    if (ch === "\\") {
      const next = pattern[i + 1] ?? "";
      let adv = 1;
      let tokenKey = "*";
      if ("dDsSwWpPbB".includes(next)) {
        tokenKey = "*";
        if ((next === "p" || next === "P") && pattern[i + 2] === "{") {
          const close = pattern.indexOf("}", i + 3);
          if (close >= 0) adv = close - i;
        }
      } else if (next === "x" && /^[0-9a-fA-F]{2}/.test(pattern.slice(i + 2, i + 4))) {
        const lit = String.fromCharCode(parseInt(pattern.slice(i + 2, i + 4), 16));
        tokenKey = caseInsensitive ? lit.toLowerCase() : lit;
        adv = 3;
      } else if (next === "u") {
        if (pattern[i + 2] === "{") {
          const close = pattern.indexOf("}", i + 3);
          if (close >= 0) adv = close - i;
        } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 2, i + 6))) {
          const lit = String.fromCharCode(parseInt(pattern.slice(i + 2, i + 6), 16));
          tokenKey = caseInsensitive ? lit.toLowerCase() : lit;
          adv = 5;
        }
      } else if (next === "k" && pattern[i + 2] === "<") {
        const close = pattern.indexOf(">", i + 3);
        if (close >= 0) adv = close - i;
      } else if (next >= "0" && next <= "9") {
        while (i + adv + 1 < pattern.length && pattern[i + adv + 1] >= "0" && pattern[i + adv + 1] <= "9") {
          adv++;
        }
      } else if (next) {
        tokenKey = caseInsensitive ? next.toLowerCase() : next;
      }

      if (next !== "b" && next !== "B") {
        recordToken(tokenKey);
      }
      i += adv;
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        if (Number.isFinite(q.maxBound) && q.maxBound > 100) {
          throw new Error(`Unsafe regex quantifier bound (${q.maxBound} > 100).`);
        }
        if (q.repeats && stack.length > 0) {
          stack[stack.length - 1].hasInnerRepeat = true;
        }
        i += q.len;
      }
      continue;
    }

    if (ch === "[") {
      inClass = true;
      recordToken("*");
      continue;
    }

    if (ch === "(") {
      recordToken("*");
      stack.push(makeFrame());
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] === ":" || pattern[i + 2] === "=" || pattern[i + 2] === "!") {
          i += 2;
        } else if (pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) {
          i += 3;
        } else if (pattern[i + 2] === "<") {
          const close = pattern.indexOf(">", i + 3);
          if (close >= 0) i = close;
        }
      }
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) {
        sealBranch(top);
        top.branchCount++;
        top.curBranchTokens = 0;
        top.curBranchFirst = null;
      }
      continue;
    }

    if (ch === ")") {
      const closed = stack.pop();
      if (closed) {
        sealBranch(closed);
        const q = readQuantifier(pattern, i + 1);
        if (q) {
          if (Number.isFinite(q.maxBound) && q.maxBound > 100) {
            throw new Error(`Unsafe regex quantifier bound (${q.maxBound} > 100).`);
          }
          if (q.repeats) {
            if (closed.hasInnerRepeat) {
              throw new Error(
                "Unsafe regex rejected: nested repeating quantifiers can cause catastrophic backtracking.",
              );
            }
            if (closed.branchCount >= 2 && closed.hasAmbiguousBranch) {
              throw new Error(
                "Unsafe regex rejected: quantified overlapping alternation can cause catastrophic backtracking.",
              );
            }
            if (stack.length > 0) {
              stack[stack.length - 1].hasInnerRepeat = true;
            }
          }
          i += q.len;
        } else if (closed.hasInnerRepeat && stack.length > 0) {
          stack[stack.length - 1].hasInnerRepeat = true;
        }
      }
      continue;
    }

    if (ch === "^" || ch === "$") {
      continue;
    }

    const qDirect = readQuantifier(pattern, i);
    if (qDirect) {
      if (Number.isFinite(qDirect.maxBound) && qDirect.maxBound > 100) {
        throw new Error(`Unsafe regex quantifier bound (${qDirect.maxBound} > 100).`);
      }
      if (qDirect.repeats && stack.length > 0) {
        stack[stack.length - 1].hasInnerRepeat = true;
      }
      i += qDirect.len - 1;
      continue;
    }

    recordToken(ch === "." ? "*" : caseInsensitive ? ch.toLowerCase() : ch);
    const qAfter = readQuantifier(pattern, i + 1);
    if (qAfter) {
      if (Number.isFinite(qAfter.maxBound) && qAfter.maxBound > 100) {
        throw new Error(`Unsafe regex quantifier bound (${qAfter.maxBound} > 100).`);
      }
      if (qAfter.repeats && stack.length > 0) {
        stack[stack.length - 1].hasInnerRepeat = true;
      }
      i += qAfter.len;
    }
  }

  return new RegExp(pattern, flags);
}

function parseCalendarDate(ymd: string): { year: number; month: number; day: number } | null {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

function dayBounds(year: number, month: number, day: number): { start: number; end: number } {
  const start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
  // Use next calendar day 00:00:00.000 - 1 so 23h/25h DST transition days are exact!
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime() - 1;
  return { start, end };
}

/**
 * Parse natural date expressions into exact local calendar [startMs, endMs] bounds.
 * Returns `null` on empty, malformed, or impossible calendar dates (e.g. "2026-02-31", "2026-13", "nonsense").
 */
export function parseDateRange(spec?: string): { start: number; end: number } | null {
  if (spec === undefined || spec === null || !spec.trim()) return null;
  const s = spec.trim().toLowerCase();
  const now = new Date();

  if (s === "today") {
    return dayBounds(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }
  if (s === "yesterday") {
    return dayBounds(now.getFullYear(), now.getMonth() + 1, now.getDate() - 1);
  }

  const rel = s.match(/^last\s+(\d+)\s+(day|days|week|weeks|month|months)$/);
  if (rel) {
    const n = Number(rel[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    const unit = rel[2];
    const startD = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    if (unit.startsWith("day")) startD.setDate(startD.getDate() - n);
    else if (unit.startsWith("week")) startD.setDate(startD.getDate() - n * 7);
    else if (unit.startsWith("month")) startD.setMonth(startD.getMonth() - n);
    const end = dayBounds(now.getFullYear(), now.getMonth() + 1, now.getDate()).end;
    return { start: startD.getTime(), end };
  }

  const range = s.match(/^(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})$/);
  if (range) {
    const a = parseCalendarDate(range[1]);
    const b = parseCalendarDate(range[2]);
    if (!a || !b) return null;
    const start = dayBounds(a.year, a.month, a.day).start;
    const end = dayBounds(b.year, b.month, b.day).end;
    if (start > end) return null;
    return { start, end };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const cal = parseCalendarDate(s);
    if (!cal) return null;
    return dayBounds(cal.year, cal.month, cal.day);
  }

  const ym = s.match(/^(\d{4})-(\d{2})$/);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (month < 1 || month > 12) return null;
    const start = new Date(year, month - 1, 1, 0, 0, 0, 0).getTime();
    const end = new Date(year, month, 1, 0, 0, 0, 0).getTime() - 1;
    return { start, end };
  }

  return null;
}

/** Escape a literal substring for SQLite FTS5 trigram MATCH. */
export function toFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Soundness-preserving extraction of a guaranteed literal substring (>= 3 Unicode code points)
 * from a regular expression to accelerate FTS5 trigram pre-filtering.
 *
 * Never extracts characters inside groups/character classes, never extracts characters
 * followed by optional quantifiers (`?`, `*`, `{0,...}`), and bails on top-level `|` alternation.
 */
export function extractGuaranteedLiteral(pattern: string): string | null {
  let depth = 0;
  let inClass = false;
  const segments: string[] = [];
  let cur = "";

  const flush = () => {
    if (cur) {
      segments.push(cur);
      cur = "";
    }
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (inClass) {
      if (ch === "\\") {
        i++;
      } else if (ch === "]") {
        inClass = false;
      }
      continue;
    }

    if (ch === "\\") {
      flush();
      const next = pattern[i + 1] ?? "";
      // Skip multi-char escapes (\uXXXX, \u{...}, \xXX, \p{...}, \P{...}, \k<...>)
      if (next === "x") {
        i += 3;
      } else if (next === "u") {
        if (pattern[i + 2] === "{") {
          const close = pattern.indexOf("}", i + 3);
          i = close >= 0 ? close : pattern.length;
        } else {
          i += 5;
        }
      } else if ((next === "p" || next === "P") && pattern[i + 2] === "{") {
        const close = pattern.indexOf("}", i + 3);
        i = close >= 0 ? close : pattern.length;
      } else if (next === "k" && pattern[i + 2] === "<") {
        const close = pattern.indexOf(">", i + 3);
        i = close >= 0 ? close : pattern.length;
      } else if (next === "c") {
        i += 2;
      } else if (next >= "0" && next <= "9") {
        // Consume octal escapes (\141, \012) and multi-digit backreferences (\10, \12) completely
        // so trailing digits are never misread as guaranteed literal characters.
        i += 1;
        while (i + 1 < pattern.length && pattern[i + 1] >= "0" && pattern[i + 1] <= "9") {
          i++;
        }
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "[") {
      flush();
      inClass = true;
      continue;
    }

    if (ch === "(") {
      flush();
      depth++;
      continue;
    }

    if (ch === ")") {
      flush();
      if (depth > 0) depth--;
      continue;
    }

    if (depth > 0) continue;

    // Top-level alternation means no single branch is guaranteed.
    if (ch === "|") return null;

    if (ch === "^" || ch === "$" || ch === "." || ch === "*" || ch === "+" || ch === "?") {
      flush();
      continue;
    }

    if (ch === "{") {
      flush();
      // Only skip `{...}` when it is a syntactically valid `{m}`, `{m,}`, or `{m,n}` quantifier!
      // Otherwise JS RegExp treats `{` literally and inner `|` / metacharacters remain active at top level.
      const qm = pattern.slice(i).match(/^\{\d+(?:,\d*)?\}/);
      if (qm) {
        i += qm[0].length - 1;
      }
      continue;
    }

    if (ch === "}") {
      flush();
      continue;
    }

    // Check if THIS literal character (or surrogate pair) is followed by an optional quantifier (?, *, {0}, {0,n})
    const cp = pattern.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const nextIdx = i + charLen;
    const after = pattern[nextIdx];
    const isOptional =
      after === "?" ||
      after === "*" ||
      (after === "{" && /^\{0+(?:,\d*)?\}/.test(pattern.slice(nextIdx)));

    if (isOptional) {
      flush();
      i += charLen - 1;
      continue;
    }

    cur += pattern.slice(i, i + charLen);
    i += charLen - 1;
  }
  flush();

  let best = "";
  let bestLen = 0;
  for (const seg of segments) {
    const ulen = unicodeLen(seg);
    if (ulen > bestLen) {
      best = seg;
      bestLen = ulen;
    }
  }
  return bestLen >= 3 ? best : null;
}

/** Clamp text cleanly so its length never exceeds `maxChars` (including any ellipsis). */
export function clampSnippet(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  if (maxChars === 1) return "…";
  return `${clean.slice(0, maxChars - 1)}…`;
}

/** Build a centered single-line snippet strictly <= `maxChars` around the first occurrence of `needle`. */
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

  if (maxChars <= 0) return { snippet: "", matchedTerm };

  // Reserve room for up to 2 ellipsis characters so final length never exceeds `maxChars`.
  const innerBudget = Math.max(1, maxChars - 2);
  let start = 0;
  let end = Math.min(content.length, innerBudget);

  if (idx >= 0) {
    const matchWindow = Math.min(matchedTerm.length, innerBudget);
    const half = Math.max(0, Math.floor((innerBudget - matchWindow) / 2));
    start = Math.max(0, idx - half);
    end = Math.min(content.length, start + innerBudget);
    if (end - start < innerBudget) {
      start = Math.max(0, end - innerBudget);
    }
  }

  const raw = content.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  let snippet = `${prefix}${raw}${suffix}`;
  if (snippet.length > maxChars) {
    snippet = clampSnippet(snippet, maxChars);
  }
  return { snippet, matchedTerm };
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

function executeQueryOnIndex(
  store: HistoryFtsStore,
  params: SearchParams,
  syncMs: number,
): SearchResponse {
  const t0 = performance.now();
  const settings = store.getSettings();
  const db = store.openIndexDb();
  const limit = Math.max(1, Math.min(200, params.limit ?? settings.defaultLimit));
  const snippetChars = settings.snippetChars;
  const indexedDocs = (db.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;

  // Validate input bounds against resource exhaustion.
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

  // Validate non-empty date filter explicitly.
  if (params.date?.trim() && parseDateRange(params.date) === null) {
    throw new Error(`Invalid date filter "${params.date}".`);
  }

  // Explicit session scope with no active session ID MUST return 0 hits (never leak other sessions).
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

  // Mode 1: File trace (respects explicit role, caseSensitive, and intersects explicit partTypes!)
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
    const traceParams: SearchParams = {
      ...effectiveParams,
      partTypes: effectiveFileParts,
    };
    const { hits, total } = runSubstringQuery(
      db,
      needle,
      traceParams,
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

  // Mode 2: Multi-term AND (clean first so 1-element `terms: ["foo"]` routes to single-term search!)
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

  // Mode 3: Regex
  if (effectiveParams.regex) {
    return runRegexQuery(db, query, effectiveParams, limit, snippetChars, syncMs, indexedDocs, t0);
  }

  // Mode 4: Instant FTS5 Trigram (>= 3 Unicode code points) or Substring fallback (1-2 code points)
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
  return executeQueryOnIndex(store, params, syncMs);
}

export async function searchHistoryAsync(
  store: HistoryFtsStore,
  params: SearchParams,
): Promise<SearchResponse> {
  const settings = store.getSettings();
  let syncMs = 0;
  if (settings.autoSync) {
    const sync = await store.syncIncrementalAsync();
    syncMs = sync.elapsedMs;
  }
  return executeQueryOnIndex(store, params, syncMs);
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

    // Case-sensitive trigram: stream ALL trigram candidates in ts DESC order so `limit=1` never misses
    // a match hiding behind case-mismatched rows, and count exact `total`.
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
        if (hits.length < limit) {
          hits.push(rowToHit(r, query, snippetChars, true));
        }
      }
    } finally {
      stmt.finalize();
    }
    return { hits, total, usedTrigram: true };
  }

  // Short query (1–2 Unicode code points): stream filtered rows, count exact total, collect first `limit`.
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
      if (hits.length < limit) {
        hits.push(rowToHit(r, query, snippetChars, caseSensitive));
      }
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
      if (hits.length < limit) {
        hits.push(rowToHit(r, re, snippetChars, !!params.caseSensitive));
      }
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

function findMatchingDocInSession(
  db: ReturnType<HistoryFtsStore["openIndexDb"]>,
  sessionId: string,
  term: string,
  whereAnd: string,
  binds: Array<string | number>,
  caseSensitive: boolean,
): DocRow | null {
  if (unicodeLen(term) >= 3) {
    const stmt = db.prepare(
      `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
              d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
       FROM docs_fts f
       JOIN docs d ON d.id = f.rowid
       WHERE d.session_id = ? AND docs_fts MATCH ? ${whereAnd}
       ORDER BY d.ts DESC`,
    );
    try {
      for (const r of stmt.iterate(sessionId, toFtsPhrase(term), ...binds) as Iterable<DocRow>) {
        if (!caseSensitive || r.content.includes(term)) return r;
      }
      return null;
    } finally {
      stmt.finalize();
    }
  }

  const lower = term.toLowerCase();
  const stmt = db.prepare(
    `SELECT d.id, d.session_id, d.project_id, d.directory, d.session_title,
            d.message_id, d.role, d.part_type, d.tool_name, d.ts, d.content
     FROM docs d
     WHERE d.session_id = ? ${whereAnd}
     ORDER BY d.ts DESC`,
  );
  try {
    for (const r of stmt.iterate(sessionId, ...binds) as Iterable<DocRow>) {
      const ok = caseSensitive ? r.content.includes(term) : r.content.toLowerCase().includes(lower);
      if (ok) return r;
    }
    return null;
  } finally {
    stmt.finalize();
  }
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

  // Intersect matching session_ids for every term using identical filters and case sensitivity.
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
  let sessionRows: SessionSummaryRow[];
  if (sids.length <= SQLITE_IN_CHUNK_SIZE) {
    const ph = sids.map(() => "?").join(", ");
    sessionRows = db
      .query(
        `SELECT d.session_id, d.project_id, d.directory, d.session_title,
                MAX(d.ts) AS latest_ts
         FROM docs d
         WHERE d.session_id IN (${ph}) ${whereAnd}
         GROUP BY d.session_id
         ORDER BY latest_ts DESC
         LIMIT ?`,
      )
      .all(...sids, ...binds, limit) as SessionSummaryRow[];
  } else {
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
    merged.sort((a, b) => b.latest_ts - a.latest_ts);
    sessionRows = merged.slice(0, limit);
  }

  const hits: SearchHit[] = [];
  const perTermBudget = Math.max(20, Math.floor(snippetChars / Math.min(terms.length, 3)));

  for (const s of sessionRows) {
    let representative: DocRow | null = null;
    const snippets: string[] = [];

    for (const term of terms) {
      const matchedDoc = findMatchingDocInSession(
        db,
        s.session_id,
        term,
        whereAnd,
        binds,
        caseSensitive,
      );
      if (matchedDoc) {
        if (!representative) representative = matchedDoc;
        const { snippet } = buildSnippet(matchedDoc.content, term, perTermBudget, caseSensitive);
        snippets.push(`[${term}] ${snippet}`);
      }
    }

    const combinedSnippet = clampSnippet(
      snippets.join(" | ") || s.session_title,
      snippetChars,
    );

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
      snippet: combinedSnippet,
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
