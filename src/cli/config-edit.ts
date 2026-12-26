import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive, withFileLock } from "../core/file-lock.ts";
import { atomicWriteFile, ensureSecureDir, secureChmod, stripBom } from "../core/settings.ts";
import {
  acquireFileGuard,
  exchangeFiles,
  fileGuardSupported,
  moveNoReplace,
  type FileGuard,
} from "./atomic-file.ts";

export const MAX_CONFIG_BACKUPS = 5;
const DEFAULT_CONFIG_LOCK_TTL_MS = 60_000;
const DEFAULT_CONFIG_LOCK_WAIT_MS = 5_000;

/**
 * Shared JSONC lexical helpers: skip whitespace + `//` + `/* ... *\/` comments, and scan a JSON
 * string literal while decoding standard JSON `\uXXXX` / escape sequences via `JSON.parse`.
 */
export function skipJsoncTrivia(raw: string, pos: number, limit = raw.length): number {
  let i = pos;
  while (i < limit) {
    const ch = raw[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || /\s/.test(ch)) {
      i++;
    } else if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < limit && raw[i] !== "\n") i++;
    } else if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < limit && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i = Math.min(limit, i + 2);
    } else {
      break;
    }
  }
  return i;
}

export function readJsonStringToken(
  raw: string,
  pos: number,
  limit = raw.length,
): { value: string; start: number; end: number; nextPos: number; closed: boolean } {
  const start = pos;
  let i = pos + 1; // skip opening `"`
  while (i < limit) {
    if (raw[i] === "\\") {
      i += 2;
    } else if (raw[i] === '"') {
      i++;
      const literal = raw.slice(start, i);
      let decoded = literal.slice(1, -1);
      try {
        const parsed: unknown = JSON.parse(literal);
        if (typeof parsed === "string") decoded = parsed;
      } catch {
        // Keep raw inner slice if malformed; full parser gate validates document separately.
      }
      return { value: decoded, start, end: i, nextPos: i, closed: true };
    } else {
      i++;
    }
  }
  return { value: raw.slice(start + 1, limit), start, end: limit, nextPos: limit, closed: false };
}

/**
 * Strip UTF-8 BOM, single-line (`//`), block (`/* ... *\/`), and trailing commas from JSONC text
 * while respecting string literals.
 */
export function stripJsonc(input: string): string {
  const text = stripBom(input);
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let clean = "";
  inStr = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += ch;
  }
  return clean;
}

export function isStrictJsonText(raw: string): boolean {
  const clean = stripBom(raw);
  if (!clean.trim()) return true;
  try {
    JSON.parse(clean);
    return true;
  } catch {
    return false;
  }
}

export function parseConfigObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripJsonc(raw));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("root must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function formatPluginValue(val: unknown, indent: string): string {
  const raw = JSON.stringify(val, null, 2);
  if (!raw.includes("\n")) return raw;
  return raw
    .split("\n")
    .map((line, i) => (i === 0 ? line : `${indent}${line}`))
    .join("\n");
}

function parseArrayElementSpans(
  raw: string,
  openBracket: number,
  closeBracket: number,
): Array<{ start: number; end: number; commaPos: number }> {
  const spans: Array<{ start: number; end: number; commaPos: number }> = [];
  let i = openBracket + 1;

  while (i < closeBracket) {
    i = skipJsoncTrivia(raw, i, closeBracket);
    if (i >= closeBracket) break;
    if (raw[i] === ",") {
      i++;
      continue;
    }
    const start = i;
    let depth = 0;
    let end = i;
    while (i < closeBracket) {
      if (raw[i] === '"') {
        i = readJsonStringToken(raw, i, closeBracket).nextPos;
        end = i;
      } else if (raw[i] === "/" && (raw[i + 1] === "/" || raw[i + 1] === "*")) {
        i = skipJsoncTrivia(raw, i, closeBracket);
      } else if (raw[i] === "{" || raw[i] === "[") {
        depth++;
        i++;
        end = i;
      } else if (raw[i] === "}" || raw[i] === "]") {
        depth--;
        i++;
        end = i;
      } else if (raw[i] === "," && depth === 0) {
        break;
      } else if (!/\s/.test(raw[i])) {
        i++;
        end = i;
      } else {
        i++;
      }
    }
    let commaPos = -1;
    if (i < closeBracket && raw[i] === ",") {
      commaPos = i;
      i++;
    }
    spans.push({ start, end, commaPos });
  }
  return spans;
}

/**
 * Inside a raw JSONC object `{ "package": "...", "options": { ... } }`, find the exact string literal
 * span of the top-level `"package"` value (even when key uses `\uXXXX` escapes like `"pack\u0061ge"`)
 * so upgrading the package spec preserves every comment inside `"options"`.
 */
function findPackageValueSpanInObject(objRaw: string): { start: number; end: number } | null {
  let i = 0;
  let depth = 0;

  while (i < objRaw.length) {
    i = skipJsoncTrivia(objRaw, i);
    if (i >= objRaw.length) break;
    const ch = objRaw[i];
    if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
    } else if (ch === '"') {
      const key = readJsonStringToken(objRaw, i);
      i = key.nextPos;
      if (depth === 1 && key.value === "package") {
        i = skipJsoncTrivia(objRaw, i);
        if (objRaw[i] === ":") {
          i = skipJsoncTrivia(objRaw, i + 1);
          if (objRaw[i] === '"') {
            const v = readJsonStringToken(objRaw, i);
            if (v.closed) return { start: v.start, end: v.end };
          }
        }
      }
    } else {
      i++;
    }
  }
  return null;
}

export function stableJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => stableJson(v)).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function verifySerializedConfig(
  output: string,
  allowJsoncSyntax: boolean,
  originalConfig: Record<string, unknown>,
  expectedPlugins: unknown[],
): boolean {
  try {
    const cleanOut = stripBom(output);
    const parsed = (
      allowJsoncSyntax ? JSON.parse(stripJsonc(cleanOut)) : JSON.parse(cleanOut)
    ) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (!Array.isArray(parsed.plugins)) return false;
    if (stableJson(parsed.plugins) !== stableJson(expectedPlugins)) return false;
    const origRest: Record<string, unknown> = { ...originalConfig };
    const nextRest: Record<string, unknown> = { ...parsed };
    delete origRest.plugins;
    delete nextRest.plugins;
    return stableJson(origRest) === stableJson(nextRest);
  } catch {
    return false;
  }
}

function findRootClosingBrace(
  raw: string,
): { closeIdx: number; lastTokenIdx: number; lastToken: string } | null {
  let i = 0;
  let depth = 0;
  let lastTokenIdx = -1;
  let lastToken = "";
  while (i < raw.length) {
    if (/\s/.test(raw[i]) || (raw[i] === "/" && (raw[i + 1] === "/" || raw[i + 1] === "*"))) {
      const next = skipJsoncTrivia(raw, i);
      if (next > i) {
        i = next;
        continue;
      }
    }
    if (raw[i] === '"') {
      i = readJsonStringToken(raw, i).nextPos;
      lastTokenIdx = i - 1;
      lastToken = '"';
    } else if (raw[i] === "{") {
      depth++;
      lastTokenIdx = i;
      lastToken = "{";
      i++;
    } else if (raw[i] === "}") {
      if (depth === 1) return { closeIdx: i, lastTokenIdx, lastToken };
      depth--;
      lastTokenIdx = i;
      lastToken = "}";
      i++;
    } else {
      lastTokenIdx = i;
      lastToken = raw[i];
      i++;
    }
  }
  return null;
}

function findPluginsArraySpan(raw: string): { start: number; end: number } | null {
  let i = 0;
  let depth = 0;

  while (i < raw.length) {
    i = skipJsoncTrivia(raw, i);
    if (i >= raw.length) break;
    const ch = raw[i];
    if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
    } else if (ch === '"') {
      const tok = readJsonStringToken(raw, i);
      i = tok.nextPos;
      if (depth === 1 && tok.value === "plugins") {
        i = skipJsoncTrivia(raw, i);
        if (raw[i] === ":") {
          i = skipJsoncTrivia(raw, i + 1);
          if (raw[i] === "[") {
            const start = i;
            let arrDepth = 0;
            while (i < raw.length) {
              i = skipJsoncTrivia(raw, i);
              if (i >= raw.length) break;
              if (raw[i] === '"') {
                i = readJsonStringToken(raw, i).nextPos;
              } else if (raw[i] === "[") {
                arrDepth++;
                i++;
              } else if (raw[i] === "]") {
                arrDepth--;
                i++;
                if (arrDepth === 0) return { start, end: i };
              } else {
                i++;
              }
            }
          }
        }
      }
    } else {
      i++;
    }
  }
  return null;
}

/**
 * Edit only the changed elements inside `"plugins": [...]` (or insert `"plugins"` before the root `}`)
 * using strictly non-overlapping coordinate edits so top-level, inline, and nested comments stay intact.
 * Returns the verified serialized string ready for atomic replacement.
 */
export function buildConfigWithPlugins(
  configPath: string,
  rawWithOptionalBom: string,
  originalConfig: Record<string, unknown>,
  nextPlugins: unknown[],
  editPlan?: { removeIndices: Set<number>; replaceAt?: Map<number, unknown>; append?: unknown[] },
): string {
  const originalRaw = stripBom(rawWithOptionalBom);
  const isJsoncExt = configPath.toLowerCase().endsWith(".jsonc");
  // If a `.json` file already contained comments/trailing commas that OpenCode accepts, preserve them too.
  const allowJsoncSyntax = isJsoncExt || !isStrictJsonText(originalRaw);
  const formattedArray = JSON.stringify(nextPlugins, null, 2)
    .split("\n")
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join("\n");

  const span = findPluginsArraySpan(originalRaw);
  let output: string | null = null;

  if (span && editPlan) {
    const elemSpans = parseArrayElementSpans(originalRaw, span.start, span.end - 1);
    const base = span.start;
    const ops: Array<{ start: number; end: number; text: string }> = [];

    let lastKeptIdx = -1;
    for (let idx = elemSpans.length - 1; idx >= 0; idx--) {
      if (!editPlan.removeIndices.has(idx)) {
        lastKeptIdx = idx;
        break;
      }
    }
    const willAppend = !!(editPlan.append && editPlan.append.length > 0);

    for (let idx = 0; idx < elemSpans.length; idx++) {
      const sp = elemSpans[idx];
      if (editPlan.removeIndices.has(idx)) {
        ops.push({ start: sp.start - base, end: sp.end - base, text: "" });
        if (sp.commaPos >= 0) {
          ops.push({ start: sp.commaPos - base, end: sp.commaPos + 1 - base, text: "" });
        }
      } else if (editPlan.replaceAt?.has(idx)) {
        const replacementVal = editPlan.replaceAt.get(idx);
        const origText = originalRaw.slice(sp.start, sp.end);
        let replacedInPlace = false;
        if (
          origText.trimStart().startsWith("{") &&
          replacementVal &&
          typeof replacementVal === "object" &&
          !Array.isArray(replacementVal) &&
          typeof (replacementVal as { package?: unknown }).package === "string"
        ) {
          const pkgSpan = findPackageValueSpanInObject(origText);
          if (pkgSpan) {
            const candidate = `${origText.slice(0, pkgSpan.start)}${JSON.stringify((replacementVal as { package: string }).package)}${origText.slice(pkgSpan.end)}`;
            try {
              const parsedCand: unknown = JSON.parse(stripJsonc(candidate));
              if (stableJson(parsedCand) === stableJson(replacementVal)) {
                ops.push({
                  start: sp.start + pkgSpan.start - base,
                  end: sp.start + pkgSpan.end - base,
                  text: JSON.stringify((replacementVal as { package: string }).package),
                });
                replacedInPlace = true;
              }
            } catch {
              // fall back to full element formatting
            }
          }
        }
        if (!replacedInPlace) {
          ops.push({
            start: sp.start - base,
            end: sp.end - base,
            text: formatPluginValue(replacementVal, "  "),
          });
        }
      }
    }

    if (lastKeptIdx >= 0) {
      const lastKept = elemSpans[lastKeptIdx];
      if (!willAppend && !isJsoncExt && lastKept.commaPos >= 0) {
        ops.push({ start: lastKept.commaPos - base, end: lastKept.commaPos + 1 - base, text: "" });
      } else if (willAppend && lastKept.commaPos < 0) {
        ops.push({ start: lastKept.end - base, end: lastKept.end - base, text: "," });
      }
    }

    ops.sort((a, b) => (b.start !== a.start ? b.start - a.start : b.end - a.end));
    let arrText = originalRaw.slice(span.start, span.end);
    for (const op of ops) {
      arrText = `${arrText.slice(0, op.start)}${op.text}${arrText.slice(op.end)}`;
    }

    if (willAppend && editPlan.append) {
      const closePos = arrText.lastIndexOf("]");
      const beforeClose = arrText.slice(0, closePos);
      const isMultiline = beforeClose.includes("\n");
      const serialized = editPlan.append
        .map((item) => (isMultiline ? `  ${formatPluginValue(item, "  ")}` : formatPluginValue(item, "  ")))
        .join(isMultiline ? ",\n" : ", ");
      if (isMultiline) {
        const sep = beforeClose.endsWith("\n") ? "" : "\n";
        arrText = `${beforeClose}${sep}${serialized}\n]`;
      } else {
        const sep = lastKeptIdx >= 0 && !beforeClose.endsWith(" ") ? " " : "";
        arrText = `${beforeClose}${sep}${serialized}]`;
      }
    }

    const inner = arrText.slice(1, -1);
    if (inner.trim() === "") {
      arrText = "[]";
    }

    const candidate = `${originalRaw.slice(0, span.start)}${arrText}${originalRaw.slice(span.end)}`;
    if (verifySerializedConfig(candidate, allowJsoncSyntax, originalConfig, nextPlugins)) {
      output = candidate;
    }
  }

  // Fallback 1: replace only the `"plugins": [...]` span cleanly (preserves outer comments).
  if (!output && span) {
    const candidate = `${originalRaw.slice(0, span.start)}${formattedArray}${originalRaw.slice(span.end)}`;
    if (verifySerializedConfig(candidate, allowJsoncSyntax, originalConfig, nextPlugins)) {
      output = candidate;
    }
  }

  // Fallback 2: insert `"plugins"` before root `}` when no `"plugins"` key existed (preserves top comments).
  if (!output && !span && originalRaw.trim()) {
    const rootInfo = findRootClosingBrace(originalRaw);
    if (rootInfo) {
      const needsComma = rootInfo.lastToken !== "{" && rootInfo.lastToken !== ",";
      const insertAt = needsComma ? rootInfo.lastTokenIdx + 1 : rootInfo.closeIdx;
      const candidate = needsComma
        ? `${originalRaw.slice(0, insertAt)},${originalRaw.slice(insertAt, rootInfo.closeIdx)}  "plugins": ${formattedArray}\n${originalRaw.slice(rootInfo.closeIdx)}`
        : `${originalRaw.slice(0, rootInfo.closeIdx)}${originalRaw.slice(0, rootInfo.closeIdx).endsWith("\n") ? "" : "\n"}  "plugins": ${formattedArray}\n${originalRaw.slice(rootInfo.closeIdx)}`;
      if (verifySerializedConfig(candidate, allowJsoncSyntax, originalConfig, nextPlugins)) {
        output = candidate;
      }
    }
  }

  // Fallback 3: full JSON serialization from parsed object.
  if (!output) {
    const merged: Record<string, unknown> = { ...originalConfig, plugins: nextPlugins };
    const candidate = `${JSON.stringify(merged, null, 2)}\n`;
    if (verifySerializedConfig(candidate, allowJsoncSyntax, originalConfig, nextPlugins)) {
      output = candidate;
    }
  }

  if (!output) {
    throw new Error(
      `Refused to write ${configPath}: post-edit JSON validation failed; original file untouched.`,
    );
  }
  return output;
}

export function normalizeSpec(spec: string): string {
  return spec.trim().replace(/\/+$/, "").toLowerCase();
}

export function entrySpec(entry: unknown): string {
  if (typeof entry === "string") return entry.trim();
  if (
    entry &&
    typeof entry === "object" &&
    typeof (entry as { package?: unknown }).package === "string"
  ) {
    return (entry as { package: string }).package.trim();
  }
  return "";
}

/**
 * Strictly parse and validate a local `file:` URL, rejecting remote hosts (`file://attacker/...`)
 * and Windows UNC paths (`\\server\share`) so config inspection can NEVER trigger outbound SMB / Net-NTLMv2 traffic.
 */
export function parseSafeLocalFileUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^file:/i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "file:") return null;
    if (u.hostname !== "" && u.hostname.toLowerCase() !== "localhost") return null;
    const fsPath = fileURLToPath(u);
    if (fsPath.startsWith("\\\\") || fsPath.startsWith("//")) return null;
    return path.resolve(fsPath);
  } catch {
    return null;
  }
}

function canonicalizeLocalFileSpec(raw: string): string | null {
  const localPath = parseSafeLocalFileUrl(raw);
  if (!localPath) return null;
  let resolved = localPath;
  try {
    if (fs.existsSync(localPath)) {
      resolved = fs.realpathSync.native(localPath);
    }
  } catch {
    resolved = localPath;
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function matchesTargets(entry: unknown, targets: string[]): boolean {
  const raw = entrySpec(entry);
  if (!raw) return false;
  const norm = normalizeSpec(raw);
  const isFile = norm.startsWith("file:");
  const canonEntry = isFile ? canonicalizeLocalFileSpec(raw) : null;
  return targets.some((t) => {
    const nt = normalizeSpec(t);
    if (isFile) {
      if (!nt.startsWith("file:")) return false;
      const canonTarget = canonicalizeLocalFileSpec(t);
      if (canonEntry && canonTarget) return canonEntry === canonTarget;
      // Reject invalid/UNC file: URLs; never fall back to substring matching.
      if (!canonEntry || !canonTarget) return false;
      return norm === nt;
    }
    return norm === nt || norm.startsWith(`${nt}@`);
  });
}

export function isCustomLocalMatch(entry: unknown, pkgName: string): boolean {
  const raw = entrySpec(entry);
  const dir = parseSafeLocalFileUrl(raw);
  if (!dir) return false;
  try {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      const p = JSON.parse(stripBom(fs.readFileSync(pkgFile, "utf8"))) as { name?: string };
      return p.name === pkgName;
    }
  } catch {
    // ignore
  }
  return false;
}

export function findMatchingOptions(
  list: unknown[],
  explicitSpec: string | undefined,
  specIsNpmPkg: boolean,
  pkgName: string,
  isOurs: (e: unknown) => boolean,
): { options: Record<string, unknown>; index: number } | null {
  for (let idx = 0; idx < list.length; idx++) {
    const e = list[idx];
    if (!e || typeof e !== "object" || !("options" in e)) continue;
    const sameTarget = !explicitSpec
      ? isOurs(e)
      : matchesTargets(e, [explicitSpec]) || (specIsNpmPkg && matchesTargets(e, [pkgName]));
    if (sameTarget) {
      const opts = (e as { options?: unknown }).options;
      if (opts && typeof opts === "object" && !Array.isArray(opts)) {
        return { options: opts as Record<string, unknown>, index: idx };
      }
    }
  }
  return null;
}

export function installedSpecMarkerPath(globalConfigPath: string): string {
  return path.join(path.dirname(globalConfigPath), ".history-fts-spec");
}

export function readInstalledSpecMarker(globalConfigPath: string): string | null {
  try {
    const s = stripBom(fs.readFileSync(installedSpecMarkerPath(globalConfigPath), "utf8")).trim();
    return s || null;
  } catch {
    return null;
  }
}

export function writeInstalledSpecMarker(globalConfigPath: string, spec: string | null): void {
  const p = installedSpecMarkerPath(globalConfigPath);
  if (!spec) {
    try {
      fs.unlinkSync(p);
    } catch {
      // ignore
    }
    return;
  }
  atomicWriteFile(p, `${spec}\n`);
}

// ---------------------------------------------------------------------------------------------
// Backups (strictly named, rotated) and recovered copies (never rotated)
// ---------------------------------------------------------------------------------------------

const BACKUP_INFIX = ".bak-before-history-fts-";
const RECOVERED_INFIX = ".recovered-history-fts-";

/** True only for backup names produced by this tool: `<config>.bak-before-history-fts-<13-digit ms>`. */
export function isManagedBackupName(configBaseName: string, entryName: string): boolean {
  const prefix = `${configBaseName}${BACKUP_INFIX}`;
  return entryName.startsWith(prefix) && /^\d{13}$/.test(entryName.slice(prefix.length));
}

function listManagedBackups(configPath: string): Array<{ full: string; stamp: number }> {
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const prefix = `${base}${BACKUP_INFIX}`;
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => isManagedBackupName(base, name))
      .map((name) => ({ full: path.join(dir, name), stamp: Number(name.slice(prefix.length)) }))
      .sort((a, b) => a.stamp - b.stamp);
  } catch {
    return [];
  }
}

function rotateBackups(configPath: string): void {
  const existing = listManagedBackups(configPath);
  while (existing.length > MAX_CONFIG_BACKUPS) {
    const oldest = existing.shift();
    if (!oldest) break;
    try {
      fs.unlinkSync(oldest.full);
    } catch {
      // ignore
    }
  }
}

function writeExclusiveStamped(configPath: string, infix: string, content: string): string {
  ensureSecureDir(path.dirname(configPath));
  const last = listManagedBackups(configPath).at(-1)?.stamp ?? 0;
  let stamp = Math.max(Date.now(), last + 1);
  const writeOpts: fs.WriteFileOptions =
    process.platform === "win32"
      ? { encoding: "utf8", flag: "wx" }
      : { encoding: "utf8", flag: "wx", mode: 0o600 };
  for (let attempt = 0; ; attempt++) {
    const target = `${configPath}${infix}${stamp}`;
    try {
      fs.writeFileSync(target, content, writeOpts);
      secureChmod(target, 0o600);
      return target;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === "EEXIST" && attempt < 1000) {
        stamp++;
        continue;
      }
      throw err;
    }
  }
}

/** Write an exact copy of `content` as a new rotated backup next to `configPath`. */
export function writeBackupFromContent(configPath: string, content: string): string {
  const backup = writeExclusiveStamped(configPath, BACKUP_INFIX, content);
  rotateBackups(configPath);
  return backup;
}

/** Preserve unique content found after an interrupted write. These files are never deleted automatically. */
function writeRecoveredCopy(configPath: string, content: string): string {
  return writeExclusiveStamped(configPath, RECOVERED_INFIX, content);
}

// ---------------------------------------------------------------------------------------------
// Reading with transient-error retries
// ---------------------------------------------------------------------------------------------

const TRANSIENT_READ_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE"]);

/**
 * Read a config file as UTF-8. Returns `null` if it does not exist. Transient sharing errors are
 * retried briefly; persistent failures throw `Failed to read <path>` (never confused with syntax errors).
 */
export function readConfigText(filePath: string, waitMs = 750): string | null {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? "";
      if (code === "ENOENT") return null;
      if (TRANSIENT_READ_CODES.has(code) && Date.now() < deadline) {
        Bun.sleepSync(5 + Math.floor(Math.random() * 15));
        continue;
      }
      const wrapped = new Error(
        `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      ) as Error & { code?: string };
      wrapped.code = code || undefined;
      throw wrapped;
    }
  }
}

/** Read and parse every existing config file, failing with an explicit read or parse error. */
export function validateConfigFiles(paths: readonly string[]): void {
  for (const p of paths) {
    const raw = readConfigText(p);
    if (raw === null) continue;
    try {
      parseConfigObject(raw);
    } catch (err) {
      throw new Error(`Failed to parse ${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Locking
// ---------------------------------------------------------------------------------------------

/**
 * Cross-process lockfile serializing `install` and `uninstall` across the entire OpenCode global
 * config directory (`opencode.json` + `opencode.jsonc` + marker). External editors do not take this
 * lock; they are handled by the guarded replacement in `runConfigTransaction`.
 */
export function withConfigLock<T>(
  configDir: string,
  fn: () => T,
  options: { waitMs?: number; ttlMs?: number } = {},
): T {
  return withFileLock(path.join(configDir, ".history-fts-config.lock"), fn, {
    waitMs: options.waitMs ?? DEFAULT_CONFIG_LOCK_WAIT_MS,
    ttlMs: options.ttlMs ?? DEFAULT_CONFIG_LOCK_TTL_MS,
    label: "the OpenCode config lock",
  });
}

// ---------------------------------------------------------------------------------------------
// Recovery of interrupted writes (this version and earlier releases)
// ---------------------------------------------------------------------------------------------

function safeUnlink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueSibling(configPath: string, kind: "tmp" | "snap"): string {
  return `${configPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.${kind}`;
}

/**
 * Inspect leftovers of an interrupted write next to `configPath` (`.snap` from this version,
 * `.prev`/`.tmp`/`.merge.tmp` from 1.0.5) whose owner process is gone:
 * 1. If the config itself is missing, restore the newest previous-live snapshot.
 * 2. Every remaining leftover whose bytes are not already present in the live file or a backup is
 *    preserved as `<config>.recovered-history-fts-<ms>` BEFORE the leftover is removed.
 * Returns human-readable notes for the CLI.
 */
export function recoverInterruptedWrites(configPath: string): string[] {
  const notes: string[] = [];
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const re = new RegExp(
    `^${escapeRegExp(base)}\\.(\\d{1,10})\\.(\\d{13})(?:\\.[a-z0-9]{1,12})?\\.(tmp|snap|prev|merge\\.tmp)$`,
  );
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return notes;
  }
  const orphans = entries
    .map((name) => ({ name, m: name.match(re) }))
    .filter((x): x is { name: string; m: RegExpMatchArray } => !!x.m)
    .map(({ name, m }) => ({
      full: path.join(dir, name),
      name,
      pid: Number(m[1]),
      stamp: Number(m[2]),
      kind: m[3],
    }))
    .filter((o) => o.pid === process.pid || !isPidAlive(o.pid))
    .sort((a, b) => b.stamp - a.stamp);
  if (orphans.length === 0) return notes;

  if (!fs.existsSync(configPath)) {
    const candidate = orphans.find((o) => o.kind === "snap" || o.kind === "prev");
    if (candidate) {
      try {
        if (moveNoReplace(candidate.full, configPath)) {
          notes.push(`Restored ${configPath} from interrupted write ${candidate.name}.`);
          orphans.splice(orphans.indexOf(candidate), 1);
        }
      } catch (err) {
        notes.push(
          `Could not restore ${configPath} from ${candidate.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const known = new Set<string>();
  try {
    const live = readConfigText(configPath);
    if (live !== null) known.add(live);
  } catch {
    // ignore
  }
  for (const b of listManagedBackups(configPath)) {
    try {
      known.add(fs.readFileSync(b.full, "utf8"));
    } catch {
      // ignore
    }
  }
  for (const entry of entries) {
    if (!entry.startsWith(`${base}${RECOVERED_INFIX}`)) continue;
    try {
      known.add(fs.readFileSync(path.join(dir, entry), "utf8"));
    } catch {
      // ignore
    }
  }

  for (const o of orphans) {
    let content: string;
    try {
      content = fs.readFileSync(o.full, "utf8");
    } catch {
      continue; // unreadable now: leave it in place
    }
    if (!known.has(content)) {
      try {
        const kept = writeRecoveredCopy(configPath, content);
        known.add(content);
        notes.push(`Preserved unsaved content from ${o.name} as ${path.basename(kept)}.`);
      } catch (err) {
        notes.push(
          `Left ${o.name} in place (could not preserve it: ${err instanceof Error ? err.message : String(err)}).`,
        );
        continue;
      }
    }
    safeUnlink(o.full);
  }
  return notes;
}

// ---------------------------------------------------------------------------------------------
// Guarded multi-file transaction
// ---------------------------------------------------------------------------------------------

export interface ConfigSnapshot {
  path: string;
  existed: boolean;
  raw: string;
  config: Record<string, unknown>;
}

export interface TransactionPlan<TMeta> {
  /** New serialized content per path. Paths not present are left untouched. */
  outputs: Map<string, string>;
  meta: TMeta;
}

interface StagedWrite {
  path: string;
  snapshot: ConfigSnapshot;
  output: string;
  tmp: string;
  backup: string | null;
  skipBackup: boolean;
}

const WRITE_OPTS: fs.WriteFileOptions =
  process.platform === "win32" ? { encoding: "utf8" } : { encoding: "utf8", mode: 0o600 };

type CommitOutcome = "ok" | "retry";

function commitGuarded(st: StagedWrite, guard: FileGuard): CommitOutcome {
  const snap = uniqueSibling(st.path, "snap");
  guard.moveAside(snap);
  let moved: boolean;
  try {
    moved = moveNoReplace(st.tmp, st.path);
  } catch (err) {
    try {
      if (!fs.existsSync(st.path)) guard.moveAside(st.path);
    } catch {
      // recovery on next run restores `snap`
    }
    throw err;
  }
  guard.close();
  if (!moved) {
    // Another process created the file in the instant the name was free: keep its version live.
    // Our base content is preserved in the backup (or was empty / our own intermediate output).
    if (st.backup || st.skipBackup || st.snapshot.raw === "") safeUnlink(snap);
    return "retry";
  }
  safeUnlink(snap);
  secureChmod(st.path, 0o600);
  return "ok";
}

function renameReplace(src: string, dst: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 5) {
        Bun.sleepSync(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function commitUnguarded(st: StagedWrite): CommitOutcome {
  if (exchangeFiles(st.tmp, st.path)) {
    const replaced = fs.readFileSync(st.tmp, "utf8");
    if (replaced === st.snapshot.raw) {
      safeUnlink(st.tmp);
      secureChmod(st.path, 0o600);
      return "ok";
    }
    // An external save landed right before the swap: preserve it, put it back live, re-plan.
    writeRecoveredCopy(st.path, replaced);
    if (exchangeFiles(st.tmp, st.path)) {
      const back = fs.readFileSync(st.tmp, "utf8");
      if (back !== st.output) writeRecoveredCopy(st.path, back);
    }
    safeUnlink(st.tmp);
    return "retry";
  }

  // Fallback without atomic exchange: hard-link snapshot + verify + rename (narrow window remains).
  const snap = uniqueSibling(st.path, "snap");
  let hasSnap = false;
  try {
    fs.linkSync(st.path, snap);
    hasSnap = true;
  } catch {
    hasSnap = false;
  }
  try {
    const live = readConfigText(st.path);
    if (live !== st.snapshot.raw) return "retry";
    renameReplace(st.tmp, st.path);
    if (hasSnap) {
      const replaced = fs.readFileSync(snap, "utf8");
      if (replaced !== st.snapshot.raw) {
        // An in-place edit hit the old inode just before the rename: preserve it and restore it live.
        writeRecoveredCopy(st.path, replaced);
        renameReplace(snap, st.path);
        hasSnap = false;
        return "retry";
      }
    }
    secureChmod(st.path, 0o600);
    return "ok";
  } finally {
    if (hasSnap) safeUnlink(snap);
  }
}

/**
 * Read all `paths` as one consistent snapshot, compute new contents with `plan`, back up the exact
 * bytes being replaced, and commit in the given order.
 *
 * On Windows the primary file is held by an exclusive guard from the initial read until its
 * replacement is in place, and each secondary file is guarded right before it is written (after
 * checking that its live bytes match the snapshot). Any concurrent edit to a secondary file causes
 * the whole plan to be recomputed against the fresh state while remembering our own intermediate
 * writes (`selfWritten`) so they never shadow user-authored options or trigger duplicate backups.
 * Elsewhere an atomic exchange detects late saves; they are restored live and the plan is retried.
 */
export function runConfigTransaction<TMeta>(
  paths: readonly string[],
  plan: (snapshots: Map<string, ConfigSnapshot>) => TransactionPlan<TMeta>,
  options: { announceBackupFor?: string } = {},
): { meta: TMeta; changed: string[] } {
  const everChanged: string[] = [];
  const selfWritten = new Map<string, { writtenRaw: string; baseSnapshot: ConfigSnapshot }>();
  const announcedBackup = new Set<string>();
  for (let attempt = 0; attempt < 8; attempt++) {
    const guarded = fileGuardSupported();
    const guards = new Map<string, FileGuard>();
    const temps: string[] = [];
    try {
      const snapshots = new Map<string, ConfigSnapshot>();
      for (let i = 0; i < paths.length; i++) {
        const p = paths[i]!;
        ensureSecureDir(path.dirname(p));
        let existed = false;
        let raw = "";
        if (guarded && i === 0) {
          const guard = acquireFileGuard(p);
          if (guard) {
            guards.set(p, guard);
            existed = true;
            raw = guard.raw;
          }
        } else {
          const text = readConfigText(p);
          if (text !== null) {
            existed = true;
            raw = text;
          }
        }
        let config: Record<string, unknown> = {};
        if (existed) {
          try {
            config = parseConfigObject(raw);
          } catch (err) {
            throw new Error(`Failed to parse ${p}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        snapshots.set(p, { path: p, existed, raw, config });
      }

      const planSnapshots = new Map<string, ConfigSnapshot>();
      for (const p of paths) {
        const live = snapshots.get(p)!;
        const prev = selfWritten.get(p);
        if (prev && live.existed && live.raw === prev.writtenRaw) {
          planSnapshots.set(p, prev.baseSnapshot);
        } else {
          planSnapshots.set(p, live);
        }
      }

      const { outputs, meta } = plan(planSnapshots);
      const changing: Array<{ path: string; live: ConfigSnapshot; output: string }> = [];
      for (const p of paths) {
        const output = outputs.get(p);
        const live = snapshots.get(p)!;
        if (output === undefined || (live.existed && output === live.raw)) continue;
        changing.push({ path: p, live, output });
      }

      let retry = false;
      const committedThisAttempt = new Set<string>();
      for (const item of changing) {
        const { path: p, live, output } = item;
        if (p !== paths[0]) {
          if (guarded) {
            const g = acquireFileGuard(p);
            if (g) guards.set(p, g);
            if ((g === null) !== !live.existed || (g !== null && g.raw !== live.raw)) {
              retry = true;
              break;
            }
          } else {
            const current = readConfigText(p);
            if ((current === null) !== !live.existed || (current !== null && current !== live.raw)) {
              retry = true;
              break;
            }
          }
        }

        const tmp = uniqueSibling(p, "tmp");
        fs.writeFileSync(tmp, output, WRITE_OPTS);
        temps.push(tmp);
        secureChmod(tmp, 0o600);
        const prev = selfWritten.get(p);
        const skipBackup = Boolean(prev && live.existed && live.raw === prev.writtenRaw);
        const backup = !skipBackup && live.existed && live.raw ? writeBackupFromContent(p, live.raw) : null;
        const st: StagedWrite = { path: p, snapshot: live, output, tmp, backup, skipBackup };

        let outcome: CommitOutcome;
        if (!live.existed) {
          outcome = moveNoReplace(st.tmp, st.path) ? "ok" : "retry";
          if (outcome === "ok") secureChmod(st.path, 0o600);
        } else {
          const guard = guards.get(p);
          outcome = guard ? commitGuarded(st, guard) : commitUnguarded(st);
          if (guard) guards.delete(p);
        }
        if (outcome === "retry") {
          retry = true;
          break;
        }
        const effectiveBase = prev && live.existed && live.raw === prev.writtenRaw ? prev.baseSnapshot : live;
        selfWritten.set(p, { writtenRaw: output, baseSnapshot: effectiveBase });
        committedThisAttempt.add(p);
        if (!everChanged.includes(p)) everChanged.push(p);
        if (backup && options.announceBackupFor === p && !announcedBackup.has(p)) {
          announcedBackup.add(p);
          console.log(`Backup written: ${backup}`);
        }
      }

      if (!retry && paths.length > 1 && (committedThisAttempt.size > 0 || everChanged.length > 0)) {
        for (const p of paths) {
          if (committedThisAttempt.has(p) || guards.has(p)) continue;
          const live = snapshots.get(p)!;
          const current = readConfigText(p);
          if ((current === null) !== !live.existed || (current !== null && current !== live.raw)) {
            retry = true;
            break;
          }
        }
      }

      if (!retry) return { meta, changed: everChanged };
    } finally {
      for (const g of guards.values()) g.close();
      for (const t of temps) safeUnlink(t);
    }
  }
  throw new Error(
    `Refused to overwrite ${paths.join(", ")} due to concurrent external modifications (conflict); your edits are preserved, please re-run the command.`,
  );
}

/**
 * Single-file convenience wrapper over `runConfigTransaction` (kept for callers and tests).
 */
export function commitConfigWithCas<TMeta>(
  configPath: string,
  planFn: (
    existed: boolean,
    raw: string,
    config: Record<string, unknown>,
  ) => { changed: false; meta: TMeta } | { changed: true; serialized: string; meta: TMeta },
  options: { announceBackup?: boolean } = {},
): { changed: boolean; meta: TMeta } {
  const res = runConfigTransaction(
    [configPath],
    (snapshots) => {
      const s = snapshots.get(configPath)!;
      const plan = planFn(s.existed, s.raw, s.config);
      const outputs = new Map<string, string>();
      if (plan.changed) outputs.set(configPath, plan.serialized);
      return { outputs, meta: plan.meta };
    },
    { announceBackupFor: options.announceBackup ? configPath : undefined },
  );
  return { changed: res.changed.length > 0, meta: res.meta };
}

// ---------------------------------------------------------------------------------------------
// install / uninstall
// ---------------------------------------------------------------------------------------------

export interface InstallConfigInput {
  globalConfigPath: string;
  allConfigPaths: string[];
  spec: string;
  explicitSpec?: string;
  defaultSpec: string;
  pkgName: string;
  keepLegacy: boolean;
  announceBackup?: boolean;
}

export interface InstallConfigResult {
  appliedPath: string;
  removedLegacy: boolean;
  notes: string[];
}

/**
 * Serialized install across `opencode.jsonc` / `opencode.json`. Both files are read as one consistent
 * snapshot: explicit options in the active (primary) file win; otherwise options of our entry in the
 * other file are migrated; an entry without options stays without options. Duplicates of our entry
 * in the other file are removed in the same transaction.
 */
export function installPluginConfig(input: InstallConfigInput): InstallConfigResult {
  const {
    globalConfigPath: appliedPath,
    allConfigPaths,
    spec,
    explicitSpec,
    defaultSpec,
    pkgName,
    keepLegacy,
    announceBackup = true,
  } = input;

  return withConfigLock(path.dirname(appliedPath), () => {
    const notes: string[] = [];
    for (const p of allConfigPaths) notes.push(...recoverInterruptedWrites(p));
    validateConfigFiles(allConfigPaths);

    const prevMarker = readInstalledSpecMarker(appliedPath);
    const ourTargets = [pkgName, "history-fts", defaultSpec, spec];
    if (prevMarker) ourTargets.push(prevMarker);
    const isOurs = (e: unknown) => matchesTargets(e, ourTargets) || isCustomLocalMatch(e, pkgName);
    const isLegacy = (e: unknown) => matchesTargets(e, ["opencode-history-search-v2"]);
    const specIsNpmPkg =
      !spec.toLowerCase().startsWith("file:") &&
      (normalizeSpec(spec) === normalizeSpec(pkgName) ||
        normalizeSpec(spec).startsWith(`${normalizeSpec(pkgName)}@`));
    const others = allConfigPaths.filter((p) => p !== appliedPath);

    const res = runConfigTransaction<{ removedLegacy: boolean }>(
      [appliedPath, ...others],
      (snapshots) => {
        const outputs = new Map<string, string>();
        let removedLegacy = false;
        const primary = snapshots.get(appliedPath)!;
        const list = Array.isArray(primary.config.plugins) ? [...primary.config.plugins] : [];
        const primaryOpts = findMatchingOptions(list, explicitSpec, specIsNpmPkg, pkgName, isOurs);
        let migratedOptions: Record<string, unknown> | undefined;
        if (!primaryOpts) {
          for (const p of others) {
            const s = snapshots.get(p)!;
            if (!s.existed || !Array.isArray(s.config.plugins)) continue;
            const found = findMatchingOptions(s.config.plugins, explicitSpec, specIsNpmPkg, pkgName, isOurs);
            if (found) {
              migratedOptions = found.options;
              break;
            }
          }
        }
        const preservedOptions = primaryOpts?.options ?? migratedOptions;
        const nextEntry = preservedOptions ? { package: spec, options: preservedOptions } : spec;
        const keepOurIdx = primaryOpts?.index ?? list.findIndex((e) => isOurs(e));

        const filtered: unknown[] = [];
        const removeIndices = new Set<number>();
        const replaceAt = new Map<number, unknown>();
        for (let idx = 0; idx < list.length; idx++) {
          const e = list[idx];
          if (isOurs(e)) {
            if (idx === keepOurIdx) {
              replaceAt.set(idx, nextEntry);
              filtered.push(nextEntry);
            } else {
              removeIndices.add(idx);
            }
            continue;
          }
          if (!keepLegacy && isLegacy(e)) {
            removedLegacy = true;
            removeIndices.add(idx);
            continue;
          }
          filtered.push(e);
        }
        const append: unknown[] = [];
        if (keepOurIdx < 0) {
          filtered.push(nextEntry);
          append.push(nextEntry);
        }
        outputs.set(
          appliedPath,
          buildConfigWithPlugins(appliedPath, primary.raw, primary.config, filtered, {
            removeIndices,
            replaceAt,
            append,
          }),
        );

        for (const p of others) {
          const s = snapshots.get(p)!;
          if (!s.existed || !Array.isArray(s.config.plugins)) continue;
          const secRemove = new Set<number>();
          const secNext: unknown[] = [];
          for (let idx = 0; idx < s.config.plugins.length; idx++) {
            const e = s.config.plugins[idx];
            if (isOurs(e)) {
              secRemove.add(idx);
            } else if (!keepLegacy && isLegacy(e)) {
              secRemove.add(idx);
              removedLegacy = true;
            } else {
              secNext.push(e);
            }
          }
          if (secRemove.size === 0) continue;
          outputs.set(
            p,
            buildConfigWithPlugins(p, s.raw, s.config, secNext, { removeIndices: secRemove }),
          );
        }
        return { outputs, meta: { removedLegacy } };
      },
      { announceBackupFor: announceBackup ? appliedPath : undefined },
    );

    writeInstalledSpecMarker(appliedPath, explicitSpec ?? null);
    return { appliedPath, removedLegacy: res.meta.removedLegacy, notes };
  });
}

export interface UninstallConfigInput {
  globalConfigPath: string;
  allConfigPaths: string[];
  explicitSpec?: string;
  defaultSpec: string;
  pkgName: string;
}

export interface UninstallConfigResult {
  existingPaths: string[];
  modifiedPaths: string[];
  notes: string[];
}

export function uninstallPluginConfig(input: UninstallConfigInput): UninstallConfigResult {
  const { globalConfigPath, allConfigPaths, explicitSpec, defaultSpec, pkgName } = input;

  return withConfigLock(path.dirname(globalConfigPath), () => {
    const notes: string[] = [];
    for (const p of allConfigPaths) notes.push(...recoverInterruptedWrites(p));
    const existingPaths = allConfigPaths.filter((p) => fs.existsSync(p));
    if (existingPaths.length === 0) {
      writeInstalledSpecMarker(globalConfigPath, null);
      return { existingPaths: [], modifiedPaths: [], notes };
    }
    // Validate all existing config files upfront so malformed JSON never partially mutates disk state.
    validateConfigFiles(existingPaths);

    const prevMarker = readInstalledSpecMarker(globalConfigPath);
    const targets = [pkgName, "history-fts", defaultSpec];
    if (explicitSpec) targets.push(explicitSpec);
    if (prevMarker) targets.push(prevMarker);

    const res = runConfigTransaction<null>(existingPaths, (snapshots) => {
      const outputs = new Map<string, string>();
      for (const p of existingPaths) {
        const s = snapshots.get(p)!;
        if (!s.existed) continue;
        const list = Array.isArray(s.config.plugins) ? s.config.plugins : [];
        const removeIndices = new Set<number>();
        const next: unknown[] = [];
        for (let idx = 0; idx < list.length; idx++) {
          const e = list[idx];
          if (matchesTargets(e, targets) || isCustomLocalMatch(e, pkgName)) {
            removeIndices.add(idx);
            continue;
          }
          next.push(e);
        }
        if (removeIndices.size === 0) continue;
        outputs.set(p, buildConfigWithPlugins(p, s.raw, s.config, next, { removeIndices }));
      }
      return { outputs, meta: null };
    });

    writeInstalledSpecMarker(globalConfigPath, null);
    return { existingPaths, modifiedPaths: res.changed, notes };
  });
}
