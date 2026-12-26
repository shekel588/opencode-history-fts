export const MAX_REGEX_PATTERN_LENGTH = 256;
export const MAX_QUERY_LENGTH = 1024;
export const MAX_DATE_LENGTH = 128;
export const MAX_SESSION_ID_LENGTH = 128;
export const MAX_TERMS_COUNT = 10;
export const MAX_TERM_LENGTH = 512;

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
    if (top.curBranchTokens === 0) top.curBranchFirst = firstKind;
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
          if (q.repeats && stack.length > 0) stack[stack.length - 1].hasInnerRepeat = true;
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

      if (next !== "b" && next !== "B") recordToken(tokenKey);
      i += adv;
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        if (Number.isFinite(q.maxBound) && q.maxBound > 100) {
          throw new Error(`Unsafe regex quantifier bound (${q.maxBound} > 100).`);
        }
        if (q.repeats && stack.length > 0) stack[stack.length - 1].hasInnerRepeat = true;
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
            if (stack.length > 0) stack[stack.length - 1].hasInnerRepeat = true;
          }
          i += q.len;
        } else if (closed.hasInnerRepeat && stack.length > 0) {
          stack[stack.length - 1].hasInnerRepeat = true;
        }
      }
      continue;
    }

    if (ch === "^" || ch === "$") continue;

    const qDirect = readQuantifier(pattern, i);
    if (qDirect) {
      if (Number.isFinite(qDirect.maxBound) && qDirect.maxBound > 100) {
        throw new Error(`Unsafe regex quantifier bound (${qDirect.maxBound} > 100).`);
      }
      if (qDirect.repeats && stack.length > 0) stack[stack.length - 1].hasInnerRepeat = true;
      i += qDirect.len - 1;
      continue;
    }

    recordToken(ch === "." ? "*" : caseInsensitive ? ch.toLowerCase() : ch);
    const qAfter = readQuantifier(pattern, i + 1);
    if (qAfter) {
      if (Number.isFinite(qAfter.maxBound) && qAfter.maxBound > 100) {
        throw new Error(`Unsafe regex quantifier bound (${qAfter.maxBound} > 100).`);
      }
      if (qAfter.repeats && stack.length > 0) stack[stack.length - 1].hasInnerRepeat = true;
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
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return { year, month, day };
}

function dayBounds(year: number, month: number, day: number): { start: number; end: number } {
  const start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime() - 1;
  return { start, end };
}

/**
 * Parse natural date expressions into exact local calendar [startMs, endMs] bounds.
 * Returns `null` on empty, malformed, or impossible calendar dates.
 */
export function parseDateRange(spec?: string): { start: number; end: number } | null {
  if (spec === undefined || spec === null || !spec.trim()) return null;
  const s = spec.trim().toLowerCase();
  const now = new Date();

  if (s === "today") return dayBounds(now.getFullYear(), now.getMonth() + 1, now.getDate());
  if (s === "yesterday") return dayBounds(now.getFullYear(), now.getMonth() + 1, now.getDate() - 1);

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
    return start > end ? null : { start, end };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const cal = parseCalendarDate(s);
    return cal ? dayBounds(cal.year, cal.month, cal.day) : null;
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
      if (ch === "\\") i++;
      else if (ch === "]") inClass = false;
      continue;
    }

    if (ch === "\\") {
      flush();
      const next = pattern[i + 1] ?? "";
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
        i += 1;
        while (i + 1 < pattern.length && pattern[i + 1] >= "0" && pattern[i + 1] <= "9") i++;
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
    if (ch === "|") return null;

    if (ch === "^" || ch === "$" || ch === "." || ch === "*" || ch === "+" || ch === "?") {
      flush();
      continue;
    }

    if (ch === "{") {
      flush();
      const qm = pattern.slice(i).match(/^\{\d+(?:,\d*)?\}/);
      if (qm) i += qm[0].length - 1;
      continue;
    }
    if (ch === "}") {
      flush();
      continue;
    }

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

  const innerBudget = Math.max(1, maxChars - 2);
  let start = 0;
  let end = Math.min(content.length, innerBudget);

  if (idx >= 0) {
    const matchWindow = Math.min(matchedTerm.length, innerBudget);
    const half = Math.max(0, Math.floor((innerBudget - matchWindow) / 2));
    start = Math.max(0, idx - half);
    end = Math.min(content.length, start + innerBudget);
    if (end - start < innerBudget) start = Math.max(0, end - innerBudget);
  }

  const raw = content.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  let snippet = `${prefix}${raw}${suffix}`;
  if (snippet.length > maxChars) snippet = clampSnippet(snippet, maxChars);
  return { snippet, matchedTerm };
}
