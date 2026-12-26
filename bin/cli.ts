#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatSearchMarkdown, formatStatsText } from "../src/core/format.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import {
  getAllGlobalOpencodeConfigPaths,
  getGlobalOpencodeConfigPath,
  getIndexDbPath,
  getSettingsPath,
} from "../src/core/paths.ts";
import { parseDateRange, searchHistory, validateSafeRegex } from "../src/core/search.ts";
import {
  atomicWriteFile,
  ensureSecureDir,
  secureChmod,
  stripBom,
  VALID_SETTING_KEYS,
} from "../src/core/settings.ts";
import type { HistoryFtsSettings } from "../src/core/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(stripBom(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"))) as {
  name: string;
  version: string;
};

const MAX_CONFIG_BACKUPS = 5;

function printHelp(): void {
  console.log(`${PKG.name} v${PKG.version} — Instant FTS5 trigram history search for OpenCode

USAGE:
  opencode-history-fts <command> [options]

COMMANDS:
  install [--spec <pkg|file://>] [--keep-legacy] [--no-index]
      Add plugin to global opencode.json / opencode.jsonc, remove legacy opencode-history-search-v2
      (unless --keep-legacy), preserve existing plugin options, and build the initial FTS5 index.
  uninstall [--spec <pkg|file://>] [--purge]
      Remove this plugin from global opencode.json / opencode.jsonc (index and settings files remain
      on disk unless --purge is passed).
  status
      Show source DB schema, FTS5 index metrics (including WAL), and active settings.
  reindex [--incremental]
      Atomically rebuild the sidecar FTS5 index (or run incremental delta sync).
  search <query> [--role user|assistant] [--regex] [--case] [--date <spec>] [--limit <n>] [--reasoning]
      Run an instant FTS5 search from the terminal.
  config [key=value ...]
      Print or update settings (${[...VALID_SETTING_KEYS].join(", ")}).
  --version, -v
      Print version.
`);
}

/**
 * Shared JSONC lexical helpers: skip whitespace + `//` + `/* ... *\/` comments, and scan a JSON
 * string literal while decoding standard JSON `\uXXXX` / escape sequences via `JSON.parse`.
 */
function skipJsoncTrivia(raw: string, pos: number, limit = raw.length): number {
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

function readJsonStringToken(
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
function stripJsonc(input: string): string {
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

function isStrictJsonText(raw: string): boolean {
  const clean = stripBom(raw);
  if (!clean.trim()) return true;
  try {
    JSON.parse(clean);
    return true;
  } catch {
    return false;
  }
}

function parseConfigObject(raw: string): Record<string, unknown> {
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

function stableJson(val: unknown): string {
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

function findRootClosingBrace(raw: string): { closeIdx: number; lastTokenIdx: number; lastToken: string } | null {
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
function buildConfigWithPlugins(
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
    throw new Error(`Refused to write ${configPath}: post-edit JSON validation failed; original file untouched.`);
  }
  return output;
}

function rotateBackups(configPath: string): void {
  const dir = path.dirname(configPath);
  const basePrefix = `${path.basename(configPath)}.bak-before-history-fts-`;
  try {
    const existing = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(basePrefix))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name)));

    while (existing.length > MAX_CONFIG_BACKUPS) {
      const oldest = existing.shift();
      if (oldest) {
        try {
          fs.unlinkSync(oldest.full);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore backup rotation errors
  }
}

function writeRotatedBackup(configPath: string): string {
  const dir = path.dirname(configPath);
  ensureSecureDir(dir);
  let stamp = Date.now();
  let backup = `${configPath}.bak-before-history-fts-${stamp}`;
  while (fs.existsSync(backup)) {
    stamp++;
    backup = `${configPath}.bak-before-history-fts-${stamp}`;
  }
  fs.copyFileSync(configPath, backup);
  secureChmod(backup, 0o600);
  rotateBackups(configPath);
  return backup;
}

function writeBackupFromContent(configPath: string, content: string): string {
  const dir = path.dirname(configPath);
  ensureSecureDir(dir);
  let stamp = Date.now();
  let backup = `${configPath}.bak-before-history-fts-${stamp}`;
  while (fs.existsSync(backup)) {
    stamp++;
    backup = `${configPath}.bak-before-history-fts-${stamp}`;
  }
  const writeOpts: fs.WriteFileOptions =
    process.platform === "win32" ? { encoding: "utf8" } : { encoding: "utf8", mode: 0o600 };
  fs.writeFileSync(backup, content, writeOpts);
  secureChmod(backup, 0o600);
  rotateBackups(configPath);
  return backup;
}

function defaultInstallSpec(): string {
  const norm = PKG_ROOT.replace(/\\/g, "/");
  if (!norm.includes("/node_modules/")) {
    return pathToFileURL(PKG_ROOT).href;
  }
  return PKG.name;
}

function normalizeSpec(spec: string): string {
  return spec.trim().replace(/\/+$/, "").toLowerCase();
}

function entrySpec(entry: unknown): string {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object" && typeof (entry as { package?: unknown }).package === "string") {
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

function matchesTargets(entry: unknown, targets: string[]): boolean {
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

export function isCustomLocalMatch(entry: unknown): boolean {
  const raw = entrySpec(entry);
  const dir = parseSafeLocalFileUrl(raw);
  if (!dir) return false;
  try {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      const p = JSON.parse(stripBom(fs.readFileSync(pkgFile, "utf8"))) as { name?: string };
      return p.name === PKG.name;
    }
  } catch {
    // ignore
  }
  return false;
}

function installedSpecMarkerPath(): string {
  return path.join(path.dirname(getGlobalOpencodeConfigPath()), ".history-fts-spec");
}

function readInstalledSpecMarker(): string | null {
  try {
    const s = stripBom(fs.readFileSync(installedSpecMarkerPath(), "utf8")).trim();
    return s || null;
  } catch {
    return null;
  }
}

function writeInstalledSpecMarker(spec: string | null): void {
  const p = installedSpecMarkerPath();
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

/**
 * Perform a lossless Compare-And-Swap (CAS) edit on a single OpenCode config file (`opencode.json` or `opencode.jsonc`).
 * Uses a 2-step `renameSync(configPath, prevSnap)` + `linkSync(tmp, configPath)` commit and verifies that
 * `readFileSync(prevSnap) === raw1`. Even if an external editor modifies `configPath` in the microsecond
 * between pre-check and swap, its exact bytes are preserved in `prevSnap`, backed up, and merged cleanly!
 */
function commitConfigWithCas<TMeta>(
  configPath: string,
  planFn: (
    existed: boolean,
    raw: string,
    config: Record<string, unknown>,
  ) => { changed: false; meta: TMeta } | { changed: true; serialized: string; meta: TMeta },
  options: { announceBackup?: boolean } = {},
): { changed: boolean; meta: TMeta } {
  const dir = path.dirname(configPath);
  ensureSecureDir(dir);
  const writeOpts: fs.WriteFileOptions =
    process.platform === "win32" ? { encoding: "utf8" } : { encoding: "utf8", mode: 0o600 };

  const renameWithRetry = (src: string, dst: string): { ok: boolean; code?: string } => {
    for (let r = 0; r < 6; r++) {
      try {
        fs.renameSync(src, dst);
        return { ok: true };
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
          const until = Date.now() + 10 * (r + 1);
          while (Date.now() < until) {
            // brief wait for Windows handle release
          }
          continue;
        }
        return { ok: false, code };
      }
    }
    return { ok: false, code: "EBUSY" };
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    const existed = fs.existsSync(configPath);
    const raw1 = existed ? fs.readFileSync(configPath, "utf8") : "";
    let config: Record<string, unknown> = {};
    if (existed) {
      config = parseConfigObject(raw1);
    }

    const plan = planFn(existed, raw1, config);
    if (!plan.changed) {
      return { changed: false, meta: plan.meta };
    }
    if (existed && plan.serialized === raw1) {
      return { changed: false, meta: plan.meta };
    }

    const uniq = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const tmp = `${configPath}.${uniq}.tmp`;
    const prevSnap = `${configPath}.${uniq}.prev`;
    let backupPath: string | null = null;

    try {
      // Write candidate to temp file first, then take backup.
      fs.writeFileSync(tmp, plan.serialized, writeOpts);
      secureChmod(tmp, 0o600);

      if (existed && raw1) {
        backupPath = writeRotatedBackup(configPath);
      }

      // Fast-path CAS check after backup & temp write.
      const nowExists = fs.existsSync(configPath);
      const raw2 = nowExists ? fs.readFileSync(configPath, "utf8") : "";
      if (nowExists !== existed || raw2 !== raw1) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
        continue;
      }

      if (!existed) {
        // Brand-new file: hard-link fails with EEXIST if another process just created it.
        try {
          fs.linkSync(tmp, configPath);
          try {
            fs.unlinkSync(tmp);
          } catch {
            // ignore
          }
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code === "EEXIST") {
            try {
              fs.unlinkSync(tmp);
            } catch {
              // ignore
            }
            continue;
          }
          const ren = renameWithRetry(tmp, configPath);
          if (!ren.ok) continue;
        }
        secureChmod(configPath, 0o600);
        return { changed: true, meta: plan.meta };
      }

      // Existing file: move exact live file aside to `prevSnap`, then exclusively link `tmp` into `configPath`.
      const movedOld = renameWithRetry(configPath, prevSnap);
      if (!movedOld.ok) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
        continue;
      }

      let linked = false;
      let racedCreate = false;
      try {
        fs.linkSync(tmp, configPath);
        linked = true;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "EEXIST") {
          // External writer created a brand-new `configPath` during the microsecond after `movedOld`!
          racedCreate = true;
        } else {
          // Filesystem without hard links: fall back to renameSync.
          const ren = renameWithRetry(tmp, configPath);
          linked = ren.ok;
        }
      }

      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }

      if (racedCreate) {
        // Preserve `prevSnap` if it wasn't our `raw1`, then retry merging onto the new `configPath`.
        try {
          const snapText = fs.readFileSync(prevSnap, "utf8");
          if (snapText !== raw1) writeBackupFromContent(configPath, snapText);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(prevSnap);
        } catch {
          // ignore
        }
        continue;
      }

      if (!linked) {
        // Restore original file untouched and retry.
        renameWithRetry(prevSnap, configPath);
        continue;
      }

      // CRITICAL LOSSLESS VERIFICATION: inspect the exact file we moved aside into `prevSnap`!
      const actuallyReplaced = fs.readFileSync(prevSnap, "utf8");
      try {
        fs.unlinkSync(prevSnap);
      } catch {
        // ignore
      }

      if (actuallyReplaced === raw1) {
        // 100% mathematically proven: we replaced `raw1` and zero external edits were overwritten.
        secureChmod(configPath, 0o600);
        if (backupPath && options.announceBackup) {
          console.log(`Backup written: ${backupPath}`);
        }
        return { changed: true, meta: plan.meta };
      }

      // An external edit sneaked in during the microsecond before `movedOld` — we still have its exact
      // bytes in `actuallyReplaced`! Back it up, restore it as the merge base, and re-run our CAS loop
      // so the external edit is preserved AND our plugin change is cleanly applied on top of it!
      writeBackupFromContent(configPath, actuallyReplaced);
      try {
        const liveNow = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
        if (liveNow === plan.serialized) {
          // No third writer touched `configPath` since our link; merge directly onto `actuallyReplaced`.
          const mergedCfg = parseConfigObject(actuallyReplaced);
          const mergedPlan = planFn(true, actuallyReplaced, mergedCfg);
          const mergedContent = mergedPlan.changed ? mergedPlan.serialized : actuallyReplaced;
          const tmp2 = `${configPath}.${process.pid}.${Date.now()}.merge.tmp`;
          try {
            fs.writeFileSync(tmp2, mergedContent, writeOpts);
            secureChmod(tmp2, 0o600);
            const ren2 = renameWithRetry(tmp2, configPath);
            if (ren2.ok) {
              secureChmod(configPath, 0o600);
              if (backupPath && options.announceBackup) {
                console.log(`Backup written: ${backupPath}`);
              }
              return { changed: mergedPlan.changed, meta: mergedPlan.meta };
            }
          } finally {
            try {
              fs.unlinkSync(tmp2);
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // Fall through to retry loop
      }
      continue;
    } catch (err) {
      for (const cleanupPath of [tmp, prevSnap]) {
        try {
          if (fs.existsSync(cleanupPath)) fs.unlinkSync(cleanupPath);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  throw new Error(
    `Refused to overwrite ${configPath} due to concurrent external modifications (conflict); please re-run command.`,
  );
}

function findMatchingOptions(
  list: unknown[],
  explicitSpec: string | undefined,
  specIsNpmPkg: boolean,
  isOurs: (e: unknown) => boolean,
): { options: Record<string, unknown>; index: number } | null {
  for (let idx = 0; idx < list.length; idx++) {
    const e = list[idx];
    if (!e || typeof e !== "object" || !("options" in e)) continue;
    const sameTarget = !explicitSpec
      ? isOurs(e)
      : matchesTargets(e, [explicitSpec]) || (specIsNpmPkg && matchesTargets(e, [PKG.name]));
    if (sameTarget) {
      const opts = (e as { options?: unknown }).options;
      if (opts && typeof opts === "object" && !Array.isArray(opts)) {
        return { options: opts as Record<string, unknown>, index: idx };
      }
    }
  }
  return null;
}

function cmdInstall(args: string[]): void {
  let keepLegacy = false;
  let noIndex = false;
  let explicitSpec: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--keep-legacy") {
      keepLegacy = true;
    } else if (a === "--no-index") {
      noIndex = true;
    } else if (a === "--spec") {
      const val = args[++i]?.trim();
      if (!val || val.startsWith("-")) {
        console.error(`Invalid or missing value for --spec: "${val ?? ""}".`);
        process.exit(1);
      }
      explicitSpec = val;
    } else {
      console.error(`Unknown option for install: "${a}".`);
      process.exit(1);
    }
  }

  const spec = explicitSpec ?? defaultInstallSpec();

  // Fail fast if an existing config file is already syntactically broken BEFORE running a long index build.
  const precheckPath = getGlobalOpencodeConfigPath();
  if (fs.existsSync(precheckPath)) {
    try {
      parseConfigObject(fs.readFileSync(precheckPath, "utf8"));
    } catch (err) {
      console.error(
        `Failed to parse ${precheckPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }

  // Build index BEFORE editing opencode.json / opencode.jsonc so OpenCode's file watcher sees a ready index.
  if (!noIndex) {
    const store = new HistoryFtsStore();
    try {
      const res = store.rebuild();
      console.log(
        `Built FTS5 index: ${res.totalDocs.toLocaleString()} docs across ${res.sessionsScanned} sessions in ${res.elapsedMs} ms.`,
      );
    } finally {
      store.close();
    }
  }

  const prevMarker = readInstalledSpecMarker();
  const ourTargets = [PKG.name, "history-fts", defaultInstallSpec(), spec];
  if (prevMarker) ourTargets.push(prevMarker);
  const isOurs = (e: unknown) => matchesTargets(e, ourTargets) || isCustomLocalMatch(e);
  const isLegacy = (e: unknown) => matchesTargets(e, ["opencode-history-search-v2"]);
  const specIsNpmPkg =
    !spec.toLowerCase().startsWith("file:") &&
    (normalizeSpec(spec) === normalizeSpec(PKG.name) ||
      normalizeSpec(spec).startsWith(`${normalizeSpec(PKG.name)}@`));

  // Inspect secondary global config file BEFORE committing primary so plugin `options` defined
  // only in `opencode.json` are carried over into `opencode.jsonc` instead of being lost!
  const appliedPath = getGlobalOpencodeConfigPath();
  let secondaryFallbackOptions: Record<string, unknown> | undefined;
  for (const candidatePath of getAllGlobalOpencodeConfigPaths()) {
    if (candidatePath === appliedPath || !fs.existsSync(candidatePath)) continue;
    try {
      const secCfg = parseConfigObject(fs.readFileSync(candidatePath, "utf8"));
      if (!Array.isArray(secCfg.plugins)) continue;
      const found = findMatchingOptions(secCfg.plugins, explicitSpec, specIsNpmPkg, isOurs);
      if (found) {
        secondaryFallbackOptions = found.options;
        break;
      }
    } catch {
      // ignore unreadable secondary file
    }
  }

  let removedLegacy = false;
  try {
    const primaryRes = commitConfigWithCas<{ removedLegacy: boolean }>(
      appliedPath,
      (_existed, currentRaw, config) => {
        const list = Array.isArray(config.plugins) ? [...config.plugins] : [];
        const primaryOpts = findMatchingOptions(list, explicitSpec, specIsNpmPkg, isOurs);
        // Primary explicit options win; otherwise migrate options from secondary file (e.g. opencode.json -> opencode.jsonc).
        const preservedOptions = primaryOpts?.options ?? secondaryFallbackOptions;
        const optionsSourceIdx = primaryOpts?.index ?? -1;

        const nextEntry = preservedOptions ? { package: spec, options: preservedOptions } : spec;
        const keepOurIdx = optionsSourceIdx >= 0 ? optionsSourceIdx : list.findIndex((e) => isOurs(e));

        let localRemovedLegacy = false;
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
            localRemovedLegacy = true;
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

        const serialized = buildConfigWithPlugins(appliedPath, currentRaw, config, filtered, {
          removeIndices,
          replaceAt,
          append,
        });
        return { changed: true, serialized, meta: { removedLegacy: localRemovedLegacy } };
      },
      { announceBackup: true },
    );
    removedLegacy = primaryRes.meta.removedLegacy;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // Prune stale duplicate plugin entries from the inactive global config file using the SAME CAS protection.
  for (const candidatePath of getAllGlobalOpencodeConfigPaths()) {
    if (candidatePath === appliedPath || !fs.existsSync(candidatePath)) continue;
    try {
      const secRes = commitConfigWithCas<{ removedLegacy: boolean }>(
        candidatePath,
        (_existed, secRaw, secCfg) => {
          if (!Array.isArray(secCfg.plugins)) {
            return { changed: false, meta: { removedLegacy: false } };
          }
          const secRemove = new Set<number>();
          const secNext: unknown[] = [];
          let secRemovedLegacy = false;
          for (let idx = 0; idx < secCfg.plugins.length; idx++) {
            const e = secCfg.plugins[idx];
            if (isOurs(e)) {
              secRemove.add(idx);
            } else if (!keepLegacy && isLegacy(e)) {
              secRemove.add(idx);
              secRemovedLegacy = true;
            } else {
              secNext.push(e);
            }
          }
          if (secRemove.size === 0) {
            return { changed: false, meta: { removedLegacy: false } };
          }
          const serialized = buildConfigWithPlugins(candidatePath, secRaw, secCfg, secNext, {
            removeIndices: secRemove,
          });
          return { changed: true, serialized, meta: { removedLegacy: secRemovedLegacy } };
        },
      );
      if (secRes.meta.removedLegacy) removedLegacy = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/concurrent|conflict/i.test(msg)) {
        console.error(msg);
        process.exit(1);
      }
      // Leave secondary file untouched if unreadable/unmanaged.
    }
  }

  writeInstalledSpecMarker(explicitSpec ?? null);
  console.log(`Installed "${spec}" into ${appliedPath}`);
  if (removedLegacy) {
    console.log("Removed legacy opencode-history-search-v2 entry.");
  }
}

function purgePluginDataFiles(): { ok: boolean; busy: boolean; remaining: string[] } {
  const indexDb = getIndexDbPath();
  const settingsFile = getSettingsPath();
  const store = new HistoryFtsStore({ indexDbPath: indexDb, settingsPath: settingsFile });

  // Coordinate via the EXACT SAME PID+token lock as rebuild/sync — NEVER unlink another process's active lock!
  if (!store.tryAcquireExternalLock()) {
    store.close();
    console.error(
      "Error: cannot purge index files while an index rebuild/sync is in progress (busy). Wait for indexing to finish or close OpenCode, then re-run `uninstall --purge`.",
    );
    return { ok: false, busy: true, remaining: [indexDb, `${indexDb}.lock`] };
  }

  const remaining: string[] = [];
  try {
    const targets = [indexDb, `${indexDb}-wal`, `${indexDb}-shm`, settingsFile];
    try {
      const dir = path.dirname(indexDb);
      const base = path.basename(indexDb);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          if (entry.startsWith(`${base}.staging-`) || entry.startsWith(`${base}.corrupt-`)) {
            targets.push(path.join(dir, entry));
          }
        }
      }
    } catch {
      // ignore
    }

    for (const target of targets) {
      if (!fs.existsSync(target)) continue;
      try {
        fs.unlinkSync(target);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== "ENOENT") {
          remaining.push(target);
        }
      }
    }
  } finally {
    store.releaseExternalLock();
    store.close();
  }

  if (remaining.length > 0) {
    console.error(
      `Error: could not remove ${remaining.length} file(s) (open in a running OpenCode instance): ${remaining.join(", ")}`,
    );
    return { ok: false, busy: false, remaining };
  }
  return { ok: true, busy: false, remaining: [] };
}

function cmdUninstall(args: string[]): void {
  let explicitSpec: string | undefined;
  let purge = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--spec") {
      const val = args[++i]?.trim();
      if (!val || val.startsWith("-")) {
        console.error(`Invalid or missing value for --spec: "${val ?? ""}".`);
        process.exit(1);
      }
      explicitSpec = val;
    } else if (a === "--purge") {
      purge = true;
    } else {
      console.error(`Unknown option for uninstall: "${a}".`);
      process.exit(1);
    }
  }

  const existingPaths = getAllGlobalOpencodeConfigPaths().filter((p) => fs.existsSync(p));
  if (existingPaths.length === 0) {
    writeInstalledSpecMarker(null);
    if (purge) {
      const pRes = purgePluginDataFiles();
      if (!pRes.ok) process.exit(1);
      console.log(`Config not found: ${getGlobalOpencodeConfigPath()} (purged index and settings files).`);
      return;
    }
    console.log(`Config not found: ${getGlobalOpencodeConfigPath()}`);
    return;
  }

  const prevMarker = readInstalledSpecMarker();
  const targets = [PKG.name, "history-fts", defaultInstallSpec()];
  if (explicitSpec) targets.push(explicitSpec);
  if (prevMarker) targets.push(prevMarker);

  // Validate all existing config files upfront so malformed JSON never partially mutates disk state.
  for (const configPath of existingPaths) {
    try {
      parseConfigObject(fs.readFileSync(configPath, "utf8"));
    } catch (err) {
      console.error(
        `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }

  const modifiedPaths: string[] = [];
  for (const configPath of existingPaths) {
    try {
      const res = commitConfigWithCas<{ removed: number }>(
        configPath,
        (_existed, originalRaw, config) => {
          const list = Array.isArray(config.plugins) ? config.plugins : [];
          const removeIndices = new Set<number>();
          const next: unknown[] = [];
          for (let idx = 0; idx < list.length; idx++) {
            const e = list[idx];
            if (matchesTargets(e, targets) || isCustomLocalMatch(e)) {
              removeIndices.add(idx);
              continue;
            }
            next.push(e);
          }
          if (removeIndices.size === 0) {
            return { changed: false, meta: { removed: 0 } };
          }
          const serialized = buildConfigWithPlugins(configPath, originalRaw, config, next, {
            removeIndices,
          });
          return { changed: true, serialized, meta: { removed: removeIndices.size } };
        },
      );
      if (res.changed) modifiedPaths.push(configPath);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  writeInstalledSpecMarker(null);
  if (purge) {
    const pRes = purgePluginDataFiles();
    if (!pRes.ok) process.exit(1);
    if (modifiedPaths.length === 0) {
      console.log("Plugin was not present in global config (purged index and settings files).");
    } else {
      console.log(
        `Removed ${PKG.name} from ${modifiedPaths.join(", ")} and purged index/settings files.`,
      );
    }
    return;
  }

  if (modifiedPaths.length === 0) {
    console.log("Plugin was not present in global config.");
    return;
  }
  console.log(
    `Removed ${PKG.name} from ${modifiedPaths[0]} (index and settings files kept on disk).`,
  );
}

function cmdSearch(args: string[]): void {
  const queryParts: string[] = [];
  let role: "user" | "assistant" | undefined;
  let regex = false;
  let caseSensitive = false;
  let date: string | undefined;
  let limit: number | undefined;
  let includeReasoning: boolean | undefined;

  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === "--") {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a === "--role") {
      const r = args[++i];
      if (r !== "user" && r !== "assistant") {
        console.error(`Invalid --role "${r ?? ""}". Expected "user" or "assistant".`);
        process.exit(1);
      }
      role = r;
    } else if (!endOfOpts && a === "--regex") {
      regex = true;
    } else if (!endOfOpts && a === "--case") {
      caseSensitive = true;
    } else if (!endOfOpts && a === "--reasoning") {
      includeReasoning = true;
    } else if (!endOfOpts && a === "--date") {
      const d = args[++i];
      if (!d || parseDateRange(d) === null) {
        console.error(
          `Invalid --date "${d ?? ""}". Expected 'today', 'yesterday', 'last N days/weeks/months', 'YYYY-MM-DD', 'YYYY-MM', or 'YYYY-MM-DD to YYYY-MM-DD'.`,
        );
        process.exit(1);
      }
      date = d;
    } else if (!endOfOpts && a === "--limit") {
      const rawLim = args[++i];
      const n = Number(rawLim);
      if (!rawLim || !Number.isInteger(n) || n < 1 || n > 200) {
        console.error(`Invalid --limit "${rawLim ?? ""}". Expected integer 1..200.`);
        process.exit(1);
      }
      limit = n;
    } else if (!endOfOpts && a.startsWith("-")) {
      console.error(`Unknown option for search: "${a}". Use "--" before queries starting with "-".`);
      process.exit(1);
    } else {
      queryParts.push(a);
    }
  }

  const query = queryParts.join(" ").trim();
  if (!query) {
    console.error("Usage: opencode-history-fts search <query> [options]");
    process.exit(1);
  }

  if (regex) {
    try {
      validateSafeRegex(query, caseSensitive ? "" : "i");
    } catch (err) {
      console.error(`Invalid --regex "${query}": ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  const store = new HistoryFtsStore();
  try {
    const res = searchHistory(store, {
      query,
      role,
      regex,
      caseSensitive,
      date,
      limit,
      includeReasoning,
    });
    console.log(formatSearchMarkdown(res));
  } catch (err) {
    console.error(`Search error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    store.close();
  }
}

function cmdConfig(args: string[]): void {
  const store = new HistoryFtsStore();
  try {
    if (args.length === 0) {
      console.log(JSON.stringify(store.getSettings(), null, 2));
      return;
    }
    const patch: Partial<Record<keyof HistoryFtsSettings, unknown>> = {};
    for (const pair of args) {
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        console.error(`Invalid setting "${pair}" (expected key=value)`);
        process.exit(1);
      }
      const key = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if (!VALID_SETTING_KEYS.has(key)) {
        console.error(
          `Unknown setting "${key}". Valid keys: ${[...VALID_SETTING_KEYS].join(", ")}`,
        );
        process.exit(1);
      }
      if (key === "defaultScope") {
        if (val !== "all" && val !== "project" && val !== "session") {
          console.error(`Invalid defaultScope "${val}". Expected all | project | session.`);
          process.exit(1);
        }
        patch.defaultScope = val;
      } else if (
        key === "includeReasoning" ||
        key === "includeTools" ||
        key === "searchAllProjectsByDefault" ||
        key === "autoSync" ||
        key === "replaceNativeShortcut" ||
        key === "showSidebarSearch" ||
        key === "allowAgentSettingsWrite"
      ) {
        if (val !== "true" && val !== "false") {
          console.error(`Invalid boolean for ${key}: "${val}". Expected true or false.`);
          process.exit(1);
        }
        patch[key] = val === "true";
      } else {
        const n = Number(val);
        if (!Number.isFinite(n) || !Number.isInteger(n)) {
          console.error(`Invalid integer for ${key}: "${val}".`);
          process.exit(1);
        }
        patch[key as keyof HistoryFtsSettings] = n;
      }
    }
    const { settings, requiresRebuild } = store.updateSettings(patch as Partial<HistoryFtsSettings>);
    console.log("Updated settings:", JSON.stringify(settings, null, 2));
    if (requiresRebuild) {
      const r = store.rebuild();
      console.log(`Rebuilt FTS5 index: ${r.totalDocs.toLocaleString()} docs in ${r.elapsedMs} ms.`);
    }
  } catch (err) {
    console.error(`Config error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    store.close();
  }
}

function runCliMain(): void {
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
  } else if (cmd === "--version" || cmd === "-v") {
    console.log(PKG.version);
  } else if (cmd === "install") {
    cmdInstall(rest);
  } else if (cmd === "uninstall") {
    cmdUninstall(rest);
  } else if (cmd === "status") {
    if (rest.length > 0) {
      console.error(`Unknown option for status: "${rest[0]}".`);
      process.exit(1);
    }
    const store = new HistoryFtsStore();
    try {
      console.log(formatStatsText(store.getStats()));
    } finally {
      store.close();
    }
  } else if (cmd === "reindex") {
    let incremental = false;
    for (const a of rest) {
      if (a === "--incremental") {
        incremental = true;
      } else {
        console.error(`Unknown option for reindex: "${a}". Expected "--incremental" or no flags.`);
        process.exit(1);
      }
    }
    const store = new HistoryFtsStore();
    try {
      const res = incremental ? store.syncIncremental() : store.rebuild();
      if (res.skippedBusy) {
        throw new Error("Index rebuild already in progress (busy).");
      }
      console.log(
        `Index ${res.mode}: ${res.totalDocs.toLocaleString()} docs (${res.docsUpserted} upserted, ${res.docsDeleted} deleted, ${res.sessionsScanned} sessions) in ${res.elapsedMs} ms.`,
      );
    } catch (err) {
      console.error(`Reindex error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    } finally {
      store.close();
    }
  } else if (cmd === "search") {
    cmdSearch(rest);
  } else if (cmd === "config") {
    cmdConfig(rest);
  } else {
    console.error(`Unknown command: ${cmd}`);
    printHelp();
    process.exit(1);
  }
}

if (import.meta.main) {
  runCliMain();
}
