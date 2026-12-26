#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  installPluginConfig,
  isCustomLocalMatch as isCustomLocalMatchForPkg,
  parseSafeLocalFileUrl,
  uninstallPluginConfig,
  validateConfigFiles,
} from "../src/cli/config-edit.ts";
import { formatSearchMarkdown, formatStatsText } from "../src/core/format.ts";
import { isAbandonedLock } from "../src/core/file-lock.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import {
  getAllGlobalOpencodeConfigPaths,
  getGlobalOpencodeConfigPath,
  getIndexDbPath,
  getSettingsPath,
} from "../src/core/paths.ts";
import { parseDateRange, searchHistory, validateSafeRegex } from "../src/core/search.ts";
import { stripBom, VALID_SETTING_KEYS } from "../src/core/settings.ts";
import {
  isManagedCorruptFileName,
  isManagedStagingFileName,
} from "../src/core/staging.ts";
import type { HistoryFtsSettings } from "../src/core/types.ts";

export { parseSafeLocalFileUrl };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(stripBom(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"))) as {
  name: string;
  version: string;
};

export function isCustomLocalMatch(entry: unknown): boolean {
  return isCustomLocalMatchForPkg(entry, PKG.name);
}

function defaultInstallSpec(): string {
  const norm = PKG_ROOT.replace(/\\/g, "/");
  if (!norm.includes("/node_modules/")) {
    return pathToFileURL(PKG_ROOT).href;
  }
  return PKG.name;
}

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
      on disk unless --purge is passed). --purge removes only history-fts.db (-wal/-shm),
      history-fts.json, and plugin-generated .staging-* / .corrupt-* artifacts; unrelated files are kept.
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

function cmdInstall(args: string[]): number {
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
        return 1;
      }
      explicitSpec = val;
    } else {
      console.error(`Unknown option for install: "${a}".`);
      return 1;
    }
  }

  const spec = explicitSpec ?? defaultInstallSpec();

  // Fail fast if an existing config file is unreadable or syntactically broken BEFORE running a long
  // index build. Read errors (e.g. a file briefly locked by an editor) are reported as such, not as syntax errors.
  try {
    validateConfigFiles(getAllGlobalOpencodeConfigPaths());
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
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

  try {
    const { appliedPath, removedLegacy, notes } = installPluginConfig({
      globalConfigPath: getGlobalOpencodeConfigPath(),
      allConfigPaths: [...getAllGlobalOpencodeConfigPaths()],
      spec,
      explicitSpec,
      defaultSpec: defaultInstallSpec(),
      pkgName: PKG.name,
      keepLegacy,
      announceBackup: true,
    });
    for (const note of notes) console.error(note);
    console.log(`Installed "${spec}" into ${appliedPath}`);
    if (removedLegacy) {
      console.log("Removed legacy opencode-history-search-v2 entry.");
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export function purgePluginDataFiles(): { ok: boolean; busy: boolean; remaining: string[] } {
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
    if (isAbandonedLock(`${settingsFile}.lock`)) targets.push(`${settingsFile}.lock`);
    try {
      const dir = path.dirname(indexDb);
      const base = path.basename(indexDb);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          if (isManagedStagingFileName(base, entry) || isManagedCorruptFileName(base, entry)) {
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

function cmdUninstall(args: string[]): number {
  let explicitSpec: string | undefined;
  let purge = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--spec") {
      const val = args[++i]?.trim();
      if (!val || val.startsWith("-")) {
        console.error(`Invalid or missing value for --spec: "${val ?? ""}".`);
        return 1;
      }
      explicitSpec = val;
    } else if (a === "--purge") {
      purge = true;
    } else {
      console.error(`Unknown option for uninstall: "${a}".`);
      return 1;
    }
  }

  let existingPaths: string[];
  let modifiedPaths: string[];
  try {
    const res = uninstallPluginConfig({
      globalConfigPath: getGlobalOpencodeConfigPath(),
      allConfigPaths: [...getAllGlobalOpencodeConfigPaths()],
      explicitSpec,
      defaultSpec: defaultInstallSpec(),
      pkgName: PKG.name,
    });
    existingPaths = res.existingPaths;
    modifiedPaths = res.modifiedPaths;
    for (const note of res.notes) console.error(note);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (existingPaths.length === 0) {
    if (purge) {
      const pRes = purgePluginDataFiles();
      if (!pRes.ok) return 1;
      console.log(
        `Config not found: ${getGlobalOpencodeConfigPath()} (purged index and settings files).`,
      );
      return 0;
    }
    console.log(`Config not found: ${getGlobalOpencodeConfigPath()}`);
    return 0;
  }

  if (purge) {
    const pRes = purgePluginDataFiles();
    if (!pRes.ok) return 1;
    if (modifiedPaths.length === 0) {
      console.log("Plugin was not present in global config (purged index and settings files).");
    } else {
      console.log(
        `Removed ${PKG.name} from ${modifiedPaths.join(", ")} and purged index/settings files.`,
      );
    }
    return 0;
  }

  if (modifiedPaths.length === 0) {
    console.log("Plugin was not present in global config.");
    return 0;
  }
  console.log(
    `Removed ${PKG.name} from ${modifiedPaths[0]} (index and settings files kept on disk).`,
  );
  return 0;
}

function cmdSearch(args: string[]): number {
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
        return 1;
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
        return 1;
      }
      date = d;
    } else if (!endOfOpts && a === "--limit") {
      const rawLim = args[++i];
      const n = Number(rawLim);
      if (!rawLim || !Number.isInteger(n) || n < 1 || n > 200) {
        console.error(`Invalid --limit "${rawLim ?? ""}". Expected integer 1..200.`);
        return 1;
      }
      limit = n;
    } else if (!endOfOpts && a.startsWith("-")) {
      console.error(`Unknown option for search: "${a}". Use "--" before queries starting with "-".`);
      return 1;
    } else {
      queryParts.push(a);
    }
  }

  const query = queryParts.join(" ").trim();
  if (!query) {
    console.error("Usage: opencode-history-fts search <query> [options]");
    return 1;
  }

  if (regex) {
    try {
      validateSafeRegex(query, caseSensitive ? "" : "i");
    } catch (err) {
      console.error(`Invalid --regex "${query}": ${err instanceof Error ? err.message : String(err)}`);
      return 1;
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
    return 0;
  } catch (err) {
    console.error(`Search error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    store.close();
  }
}

function cmdConfig(args: string[]): number {
  const store = new HistoryFtsStore();
  try {
    if (args.length === 0) {
      console.log(JSON.stringify(store.getSettings(), null, 2));
      return 0;
    }
    const patch: Partial<Record<keyof HistoryFtsSettings, unknown>> = {};
    for (const pair of args) {
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        console.error(`Invalid setting "${pair}" (expected key=value)`);
        return 1;
      }
      const key = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if (!VALID_SETTING_KEYS.has(key)) {
        console.error(
          `Unknown setting "${key}". Valid keys: ${[...VALID_SETTING_KEYS].join(", ")}`,
        );
        return 1;
      }
      if (key === "defaultScope") {
        if (val !== "all" && val !== "project" && val !== "session") {
          console.error(`Invalid defaultScope "${val}". Expected all | project | session.`);
          return 1;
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
          return 1;
        }
        patch[key] = val === "true";
      } else {
        const n = Number(val);
        if (!Number.isFinite(n) || !Number.isInteger(n)) {
          console.error(`Invalid integer for ${key}: "${val}".`);
          return 1;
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
    return 0;
  } catch (err) {
    console.error(`Config error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    store.close();
  }
}

export function runCli(argv: string[]): number {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log(PKG.version);
    return 0;
  }
  if (cmd === "install") {
    return cmdInstall(rest);
  }
  if (cmd === "uninstall") {
    return cmdUninstall(rest);
  }
  if (cmd === "status") {
    if (rest.length > 0) {
      console.error(`Unknown option for status: "${rest[0]}".`);
      return 1;
    }
    const store = new HistoryFtsStore();
    try {
      console.log(formatStatsText(store.getStats()));
      return 0;
    } finally {
      store.close();
    }
  }
  if (cmd === "reindex") {
    let incremental = false;
    for (const a of rest) {
      if (a === "--incremental") {
        incremental = true;
      } else {
        console.error(`Unknown option for reindex: "${a}". Expected "--incremental" or no flags.`);
        return 1;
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
      return 0;
    } catch (err) {
      console.error(`Reindex error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      store.close();
    }
  }
  if (cmd === "search") {
    return cmdSearch(rest);
  }
  if (cmd === "config") {
    return cmdConfig(rest);
  }
  console.error(`Unknown command: ${cmd}`);
  printHelp();
  return 1;
}

if (import.meta.main) {
  const code = runCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
