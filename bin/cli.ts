#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatSearchMarkdown, formatStatsText } from "../src/core/format.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import { getGlobalOpencodeConfigPath } from "../src/core/paths.ts";
import { parseDateRange, searchHistory } from "../src/core/search.ts";
import { VALID_SETTING_KEYS } from "../src/core/settings.ts";
import type { HistoryFtsSettings } from "../src/core/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")) as {
  name: string;
  version: string;
};

function printHelp(): void {
  console.log(`${PKG.name} v${PKG.version} — Instant FTS5 trigram history search for OpenCode

USAGE:
  opencode-history-fts <command> [options]

COMMANDS:
  install [--spec <pkg|file://>] [--keep-legacy] [--no-index]
      Add plugin to global opencode.json / opencode.jsonc, remove legacy opencode-history-search-v2
      (unless --keep-legacy), preserve existing plugin options, and build the initial FTS5 index.
  uninstall [--spec <pkg|file://>]
      Remove this plugin from global opencode.json / opencode.jsonc (index and settings files remain on disk).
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
 * Strip single-line (`//`), block (`/* ... *\/`), and trailing commas from JSONC text
 * while respecting string literals. Also tracks whether comments were present.
 */
function stripJsonc(text: string): string {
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
  const skipWsAndComments = () => {
    while (i < closeBracket) {
      if (/\s/.test(raw[i])) {
        i++;
      } else if (raw[i] === "/" && raw[i + 1] === "/") {
        i += 2;
        while (i < closeBracket && raw[i] !== "\n") i++;
      } else if (raw[i] === "/" && raw[i + 1] === "*") {
        i += 2;
        while (i < closeBracket && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
        i += 2;
      } else {
        break;
      }
    }
  };
  const readString = () => {
    i++;
    while (i < closeBracket) {
      if (raw[i] === "\\") i += 2;
      else if (raw[i] === '"') {
        i++;
        return;
      } else i++;
    }
  };

  while (i < closeBracket) {
    skipWsAndComments();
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
        readString();
        end = i;
      } else if (raw[i] === "/" && raw[i + 1] === "/") {
        i += 2;
        while (i < closeBracket && raw[i] !== "\n") i++;
      } else if (raw[i] === "/" && raw[i + 1] === "*") {
        i += 2;
        while (i < closeBracket && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
        i += 2;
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
 * span of the top-level `"package"` value so upgrading the package spec preserves every comment inside `"options"`.
 */
function findPackageValueSpanInObject(objRaw: string): { start: number; end: number } | null {
  let i = 0;
  let depth = 0;
  const skipWsAndComments = () => {
    while (i < objRaw.length) {
      if (/\s/.test(objRaw[i])) {
        i++;
      } else if (objRaw[i] === "/" && objRaw[i + 1] === "/") {
        i += 2;
        while (i < objRaw.length && objRaw[i] !== "\n") i++;
      } else if (objRaw[i] === "/" && objRaw[i + 1] === "*") {
        i += 2;
        while (i < objRaw.length && !(objRaw[i] === "*" && objRaw[i + 1] === "/")) i++;
        i += 2;
      } else {
        break;
      }
    }
  };
  const readString = (): { value: string; start: number; end: number } => {
    const start = i;
    let val = "";
    i++;
    while (i < objRaw.length) {
      if (objRaw[i] === "\\") {
        val += objRaw[i] + (objRaw[i + 1] ?? "");
        i += 2;
      } else if (objRaw[i] === '"') {
        i++;
        return { value: val, start, end: i };
      } else {
        val += objRaw[i++];
      }
    }
    return { value: val, start, end: i };
  };

  while (i < objRaw.length) {
    skipWsAndComments();
    if (i >= objRaw.length) break;
    const ch = objRaw[i];
    if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
    } else if (ch === '"') {
      const key = readString();
      if (depth === 1 && key.value === "package") {
        skipWsAndComments();
        if (objRaw[i] === ":") {
          i++;
          skipWsAndComments();
          if (objRaw[i] === '"') {
            const v = readString();
            return { start: v.start, end: v.end };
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
  isJsonc: boolean,
  originalConfig: Record<string, unknown>,
  expectedPlugins: unknown[],
): boolean {
  try {
    const parsed = (isJsonc ? JSON.parse(stripJsonc(output)) : JSON.parse(output)) as Record<string, unknown>;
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
  const readString = () => {
    i++;
    while (i < raw.length) {
      if (raw[i] === "\\") i += 2;
      else if (raw[i] === '"') {
        i++;
        return;
      } else i++;
    }
  };
  while (i < raw.length) {
    if (/\s/.test(raw[i])) {
      i++;
    } else if (raw[i] === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
    } else if (raw[i] === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
    } else if (raw[i] === '"') {
      readString();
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

/**
 * Edit only the changed elements inside `"plugins": [...]` (or insert `"plugins"` before the root `}`)
 * using strictly non-overlapping coordinate edits so top-level, inline, and nested comments stay intact.
 * Re-parses and verifies the entire document before replacing `configPath` on disk.
 */
function writeConfigWithPlugins(
  configPath: string,
  originalRaw: string,
  originalConfig: Record<string, unknown>,
  nextPlugins: unknown[],
  editPlan?: { removeIndices: Set<number>; replaceAt?: Map<number, unknown>; append?: unknown[] },
): void {
  const isJsonc = configPath.toLowerCase().endsWith(".jsonc");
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

    // Identify the last kept element (if any) so we know whether a dangling trailing comma must be removed
    // or a comma must be inserted before appended elements.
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
        // Delete ONLY the exact element value token and (separately) its own comma token.
        // Never touch surrounding comments or neighboring tokens, guaranteeing zero range overlaps!
        ops.push({ start: sp.start - base, end: sp.end - base, text: "" });
        if (sp.commaPos >= 0) {
          ops.push({ start: sp.commaPos - base, end: sp.commaPos + 1 - base, text: "" });
        }
      } else if (editPlan.replaceAt?.has(idx)) {
        const replacementVal = editPlan.replaceAt.get(idx);
        const origText = originalRaw.slice(sp.start, sp.end);
        let replacedInPlace = false;
        // When upgrading `{ "package": old, "options": { /* comments */ ... } }`, replace ONLY the `"package"` string!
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
              const parsedCand = JSON.parse(stripJsonc(candidate));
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

    // Handle the comma right after `lastKeptIdx`:
    // - If we are NOT appending and `lastKeptIdx` has a comma whose following elements were all removed, remove that comma in strict JSON.
    // - If we ARE appending and `lastKeptIdx` has NO comma, insert `,` immediately at `lastKept.end` (BEFORE any trailing `//` comment!).
    if (lastKeptIdx >= 0) {
      const lastKept = elemSpans[lastKeptIdx];
      if (!willAppend && !isJsonc && lastKept.commaPos >= 0) {
        ops.push({ start: lastKept.commaPos - base, end: lastKept.commaPos + 1 - base, text: "" });
      } else if (willAppend && lastKept.commaPos < 0) {
        ops.push({ start: lastKept.end - base, end: lastKept.end - base, text: "," });
      }
    }

    // Apply all non-overlapping ops from right to left.
    ops.sort((a, b) => (b.start !== a.start ? b.start - a.start : b.end - a.end));
    let arrText = originalRaw.slice(span.start, span.end);
    for (const op of ops) {
      arrText = `${arrText.slice(0, op.start)}${op.text}${arrText.slice(op.end)}`;
    }

    // Append new entries right before the closing `]`.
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

    // Tidy empty array `[   ]` -> `[]` (only if no comments exist inside).
    const inner = arrText.slice(1, -1);
    if (inner.trim() === "") {
      arrText = "[]";
    }

    const candidate = `${originalRaw.slice(0, span.start)}${arrText}${originalRaw.slice(span.end)}`;
    if (verifySerializedConfig(candidate, isJsonc, originalConfig, nextPlugins)) {
      output = candidate;
    }
  }

  // Fallback 1: replace only the `"plugins": [...]` span cleanly (preserves outer comments).
  if (!output && span) {
    const candidate = `${originalRaw.slice(0, span.start)}${formattedArray}${originalRaw.slice(span.end)}`;
    if (verifySerializedConfig(candidate, isJsonc, originalConfig, nextPlugins)) {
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
      if (verifySerializedConfig(candidate, isJsonc, originalConfig, nextPlugins)) {
        output = candidate;
      }
    }
  }

  // Fallback 3: full JSON serialization from parsed object.
  if (!output) {
    const merged: Record<string, unknown> = { ...originalConfig, plugins: nextPlugins };
    const candidate = `${JSON.stringify(merged, null, 2)}\n`;
    if (verifySerializedConfig(candidate, isJsonc, originalConfig, nextPlugins)) {
      output = candidate;
    }
  }

  if (!output) {
    throw new Error(`Refused to write ${configPath}: post-edit JSON validation failed; original file untouched.`);
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, output, "utf8");
  fs.renameSync(tmp, configPath);
}

function findPluginsArraySpan(raw: string): { start: number; end: number } | null {
  let i = 0;
  let depth = 0;
  const skipWsAndComments = () => {
    while (i < raw.length) {
      if (/\s/.test(raw[i])) {
        i++;
      } else if (raw[i] === "/" && raw[i + 1] === "/") {
        i += 2;
        while (i < raw.length && raw[i] !== "\n") i++;
      } else if (raw[i] === "/" && raw[i + 1] === "*") {
        i += 2;
        while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
        i += 2;
      } else {
        break;
      }
    }
  };
  const readString = (): string => {
    let s = "";
    i++; // skip opening quote
    while (i < raw.length) {
      if (raw[i] === "\\") {
        s += raw[i] + (raw[i + 1] ?? "");
        i += 2;
      } else if (raw[i] === '"') {
        i++;
        return s;
      } else {
        s += raw[i++];
      }
    }
    return s;
  };

  while (i < raw.length) {
    skipWsAndComments();
    if (i >= raw.length) break;
    const ch = raw[i];
    if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
    } else if (ch === '"') {
      const str = readString();
      if (depth === 1 && str === "plugins") {
        skipWsAndComments();
        if (raw[i] === ":") {
          i++;
          skipWsAndComments();
          if (raw[i] === "[") {
            const start = i;
            let arrDepth = 0;
            while (i < raw.length) {
              skipWsAndComments();
              if (raw[i] === '"') {
                readString();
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

function matchesTargets(entry: unknown, targets: string[]): boolean {
  const raw = entrySpec(entry);
  if (!raw) return false;
  const norm = normalizeSpec(raw);
  const isFile = norm.startsWith("file:");
  return targets.some((t) => {
    const nt = normalizeSpec(t);
    if (isFile) {
      // For local file: specs, match exact normalized URL only (never arbitrary substring/suffix!).
      return norm === nt;
    }
    return norm === nt || norm.startsWith(`${nt}@`);
  });
}

function isCustomLocalMatch(entry: unknown): boolean {
  const raw = entrySpec(entry);
  if (!raw.startsWith("file:")) return false;
  try {
    const dir = fileURLToPath(raw);
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      const p = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { name?: string };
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
    const s = fs.readFileSync(installedSpecMarkerPath(), "utf8").trim();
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
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${spec}\n`, "utf8");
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

  const configPath = getGlobalOpencodeConfigPath();
  let originalRaw = "";
  let config: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    originalRaw = fs.readFileSync(configPath, "utf8");
    try {
      const parsed = JSON.parse(stripJsonc(originalRaw));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("root must be a JSON object");
      }
      config = parsed as Record<string, unknown>;
    } catch (err) {
      console.error(
        `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }

  const list = Array.isArray(config.plugins) ? [...config.plugins] : [];
  const prevMarker = readInstalledSpecMarker();
  const ourTargets = [PKG.name, "history-fts", defaultInstallSpec(), spec];
  if (prevMarker) ourTargets.push(prevMarker);
  const isOurs = (e: unknown) => matchesTargets(e, ourTargets) || isCustomLocalMatch(e);
  const isLegacy = (e: unknown) => matchesTargets(e, ["opencode-history-search-v2"]);

  // Preserve existing `{ package, options }` across reinstalls and npm version upgrades of our plugin.
  // When switching to a distinct custom `file:` `--spec`, only preserve options if that exact spec already had them.
  let preservedOptions: Record<string, unknown> | undefined;
  const specIsNpmPkg =
    !spec.toLowerCase().startsWith("file:") &&
    (normalizeSpec(spec) === normalizeSpec(PKG.name) ||
      normalizeSpec(spec).startsWith(`${normalizeSpec(PKG.name)}@`));
  for (const e of list) {
    if (!e || typeof e !== "object" || !("options" in e)) continue;
    const sameTarget = !explicitSpec
      ? isOurs(e)
      : matchesTargets(e, [explicitSpec]) || (specIsNpmPkg && matchesTargets(e, [PKG.name]));
    if (sameTarget) {
      const opts = (e as { options?: unknown }).options;
      if (opts && typeof opts === "object" && !Array.isArray(opts)) {
        preservedOptions = opts as Record<string, unknown>;
        break;
      }
    }
  }

  const nextEntry = preservedOptions ? { package: spec, options: preservedOptions } : spec;

  let removedLegacy = false;
  const filtered: unknown[] = [];
  const removeIndices = new Set<number>();
  const replaceAt = new Map<number, unknown>();
  let replacedExisting = false;

  for (let idx = 0; idx < list.length; idx++) {
    const e = list[idx];
    if (isOurs(e)) {
      if (!replacedExisting) {
        replacedExisting = true;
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
  if (!replacedExisting) {
    filtered.push(nextEntry);
    append.push(nextEntry);
  }

  // Build index BEFORE editing opencode.json so OpenCode's file watcher sees a ready index.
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

  if (originalRaw) {
    const backup = `${configPath}.bak-before-history-fts-${Date.now()}`;
    fs.copyFileSync(configPath, backup);
    console.log(`Backup written: ${backup}`);
  }
  try {
    writeConfigWithPlugins(configPath, originalRaw, config, filtered, { removeIndices, replaceAt, append });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  writeInstalledSpecMarker(explicitSpec ?? null);
  console.log(`Installed "${spec}" into ${configPath}`);
  if (removedLegacy) {
    console.log("Removed legacy opencode-history-search-v2 entry.");
  }
}

function cmdUninstall(args: string[]): void {
  let explicitSpec: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--spec") {
      const val = args[++i]?.trim();
      if (!val || val.startsWith("-")) {
        console.error(`Invalid or missing value for --spec: "${val ?? ""}".`);
        process.exit(1);
      }
      explicitSpec = val;
    } else {
      console.error(`Unknown option for uninstall: "${a}".`);
      process.exit(1);
    }
  }
  const configPath = getGlobalOpencodeConfigPath();
  if (!fs.existsSync(configPath)) {
    console.log(`Config not found: ${configPath}`);
    return;
  }
  const originalRaw = fs.readFileSync(configPath, "utf8");
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(stripJsonc(originalRaw)) as Record<string, unknown>;
  } catch (err) {
    console.error(
      `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  const list = Array.isArray(config.plugins) ? config.plugins : [];
  const prevMarker = readInstalledSpecMarker();
  const targets = [PKG.name, "history-fts", defaultInstallSpec()];
  if (explicitSpec) targets.push(explicitSpec);
  if (prevMarker) targets.push(prevMarker);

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
    writeInstalledSpecMarker(null);
    console.log("Plugin was not present in global config.");
    return;
  }
  const backup = `${configPath}.bak-before-history-fts-${Date.now()}`;
  fs.copyFileSync(configPath, backup);
  try {
    writeConfigWithPlugins(configPath, originalRaw, config, next, { removeIndices });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  writeInstalledSpecMarker(null);
  console.log(`Removed ${PKG.name} from ${configPath} (index and settings files kept on disk).`);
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
      new RegExp(query, caseSensitive ? "" : "i");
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
        key === "showSidebarSearch"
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
