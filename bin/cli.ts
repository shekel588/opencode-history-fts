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

/**
 * Replace only the `"plugins": [...]` array span inside a JSONC file so top-level comments
 * and formatting outside `"plugins"` stay intact. Falls back to full JSON serialization if no `"plugins"` key exists.
 */
function writeConfigWithPlugins(configPath: string, originalRaw: string, nextPlugins: unknown[]): void {
  const formattedArray = JSON.stringify(nextPlugins, null, 2)
    .split("\n")
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join("\n");

  // Locate `"plugins"` key outside strings/comments and replace its `[...]` value in-place.
  const span = findPluginsArraySpan(originalRaw);
  let output: string;
  if (span) {
    output = `${originalRaw.slice(0, span.start)}${formattedArray}${originalRaw.slice(span.end)}`;
  } else {
    const parsed = originalRaw.trim()
      ? (JSON.parse(stripJsonc(originalRaw)) as Record<string, unknown>)
      : {};
    parsed.plugins = nextPlugins;
    output = `${JSON.stringify(parsed, null, 2)}\n`;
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
  return targets.some((t) => {
    const nt = normalizeSpec(t);
    return norm === nt || norm.startsWith(`${nt}@`) || norm.endsWith(`/${nt}`);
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
  const keepLegacy = args.includes("--keep-legacy");
  const noIndex = args.includes("--no-index");
  const specIdx = args.indexOf("--spec");
  const explicitSpec = specIdx >= 0 && args[specIdx + 1] ? args[specIdx + 1].trim() : undefined;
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

  // Preserve existing `{ package, options }` across reinstalls of our plugin (or same explicit spec).
  let preservedOptions: Record<string, unknown> | undefined;
  for (const e of list) {
    if (!e || typeof e !== "object" || !("options" in e)) continue;
    const sameTarget = explicitSpec ? matchesTargets(e, [explicitSpec]) : isOurs(e);
    if (sameTarget) {
      const opts = (e as { options?: unknown }).options;
      if (opts && typeof opts === "object" && !Array.isArray(opts)) {
        preservedOptions = opts as Record<string, unknown>;
        break;
      }
    }
  }

  let removedLegacy = false;
  const filtered: unknown[] = [];
  for (const e of list) {
    if (isOurs(e)) continue;
    if (!keepLegacy && isLegacy(e)) {
      removedLegacy = true;
      continue;
    }
    filtered.push(e);
  }

  const nextEntry = preservedOptions ? { package: spec, options: preservedOptions } : spec;
  filtered.push(nextEntry);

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
  writeConfigWithPlugins(configPath, originalRaw, filtered);
  writeInstalledSpecMarker(explicitSpec ?? null);
  console.log(`Installed "${spec}" into ${configPath}`);
  if (removedLegacy) {
    console.log("Removed legacy opencode-history-search-v2 entry.");
  }
}

function cmdUninstall(args: string[]): void {
  const specIdx = args.indexOf("--spec");
  const explicitSpec = specIdx >= 0 && args[specIdx + 1] ? args[specIdx + 1].trim() : undefined;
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

  const next = list.filter((e) => {
    if (matchesTargets(e, targets)) return false;
    if (isCustomLocalMatch(e)) return false;
    const raw = entrySpec(e);
    if (raw.startsWith("file:") && /opencode-history-fts|history-fts/i.test(raw)) return false;
    return true;
  });
  writeInstalledSpecMarker(null);
  if (next.length === list.length) {
    console.log("Plugin was not present in global config.");
    return;
  }
  writeConfigWithPlugins(configPath, originalRaw, next);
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

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--role") {
      const r = args[++i];
      if (r !== "user" && r !== "assistant") {
        console.error(`Invalid --role "${r ?? ""}". Expected "user" or "assistant".`);
        process.exit(1);
      }
      role = r;
    } else if (a === "--regex") {
      regex = true;
    } else if (a === "--case") {
      caseSensitive = true;
    } else if (a === "--reasoning") {
      includeReasoning = true;
    } else if (a === "--date") {
      const d = args[++i];
      if (!d || parseDateRange(d) === null) {
        console.error(
          `Invalid --date "${d ?? ""}". Expected 'today', 'yesterday', 'last N days/weeks/months', 'YYYY-MM-DD', 'YYYY-MM', or 'YYYY-MM-DD to YYYY-MM-DD'.`,
        );
        process.exit(1);
      }
      date = d;
    } else if (a === "--limit") {
      const rawLim = args[++i];
      const n = Number(rawLim);
      if (!rawLim || !Number.isInteger(n) || n < 1 || n > 200) {
        console.error(`Invalid --limit "${rawLim ?? ""}". Expected integer 1..200.`);
        process.exit(1);
      }
      limit = n;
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
  const store = new HistoryFtsStore();
  try {
    console.log(formatStatsText(store.getStats()));
  } finally {
    store.close();
  }
} else if (cmd === "reindex") {
  const store = new HistoryFtsStore();
  try {
    const res = rest.includes("--incremental") ? store.syncIncremental() : store.rebuild();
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
