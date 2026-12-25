#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatSearchMarkdown, formatStatsText } from "../src/core/format.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import { getGlobalOpencodeConfigPath } from "../src/core/paths.ts";
import { searchHistory } from "../src/core/search.ts";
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
      Add plugin to global opencode.json, disable legacy opencode-history-search-v2
      (unless --keep-legacy), and build the initial FTS5 index.
  uninstall
      Remove this plugin from global opencode.json.
  status
      Show source DB schema, FTS5 index metrics, and active settings.
  reindex [--incremental]
      Rebuild the sidecar FTS5 index from scratch (or run incremental delta sync).
  search <query> [--role user|assistant] [--regex] [--case] [--date <spec>] [--limit <n>] [--reasoning]
      Run an instant FTS5 search from the terminal.
  config [key=value ...]
      Print or update settings (includeReasoning, includeTools, searchAllProjectsByDefault,
      defaultLimit, snippetChars, maxPartChars, autoSync).
  --version, -v
      Print version.
`);
}

function defaultInstallSpec(): string {
  // If invoked from inside a local checkout (not node_modules), register as file:// package URL
  // so OpenCode loads ".", "./tui", "./rpc", and "./gui-experimental" directly.
  const norm = PKG_ROOT.replace(/\\/g, "/");
  if (!norm.includes("/node_modules/")) {
    return pathToFileURL(PKG_ROOT).href;
  }
  return PKG.name;
}

function entryMatches(entry: unknown, targetNames: string[]): boolean {
  const spec =
    typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && typeof (entry as { package?: unknown }).package === "string"
        ? (entry as { package: string }).package
        : "";
  if (!spec) return false;
  const lower = spec.toLowerCase();
  return targetNames.some((n) => lower === n || lower.startsWith(`${n}@`) || lower.endsWith(`/${n}`));
}

function cmdInstall(args: string[]): void {
  const keepLegacy = args.includes("--keep-legacy");
  const noIndex = args.includes("--no-index");
  const specIdx = args.indexOf("--spec");
  const spec = specIdx >= 0 && args[specIdx + 1] ? args[specIdx + 1] : defaultInstallSpec();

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

  const configPath = getGlobalOpencodeConfigPath();
  let config: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    const backup = `${configPath}.bak-before-history-fts-${Date.now()}`;
    fs.copyFileSync(configPath, backup);
    config = JSON.parse(raw) as Record<string, unknown>;
    console.log(`Backup written: ${backup}`);
  }

  const list = Array.isArray(config.plugins) ? [...config.plugins] : [];
  const filtered = list.filter((e) => {
    if (entryMatches(e, [PKG.name, "history-fts"])) return false;
    if (!keepLegacy && entryMatches(e, ["opencode-history-search-v2"])) return false;
    return true;
  });
  filtered.push(spec);
  config.plugins = filtered;

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  console.log(`Installed "${spec}" into ${configPath}`);
  if (!keepLegacy && filtered.length <= list.length) {
    console.log("Removed legacy opencode-history-search-v2 entry.");
  }
}

function cmdUninstall(): void {
  const configPath = getGlobalOpencodeConfigPath();
  if (!fs.existsSync(configPath)) {
    console.log(`Config not found: ${configPath}`);
    return;
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const list = Array.isArray(config.plugins) ? config.plugins : [];
  const next = list.filter((e) => !entryMatches(e, [PKG.name, "history-fts"]));
  if (next.length === list.length) {
    console.log("Plugin was not present in global config.");
    return;
  }
  config.plugins = next;
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  console.log(`Removed ${PKG.name} from ${configPath}`);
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
    if (a === "--role" && args[i + 1]) {
      const r = args[++i];
      if (r === "user" || r === "assistant") role = r;
    } else if (a === "--regex") regex = true;
    else if (a === "--case") caseSensitive = true;
    else if (a === "--reasoning") includeReasoning = true;
    else if (a === "--date" && args[i + 1]) date = args[++i];
    else if (a === "--limit" && args[i + 1]) limit = Number(args[++i]);
    else queryParts.push(a);
  }

  const query = queryParts.join(" ").trim();
  if (!query) {
    console.error("Usage: opencode-history-fts search <query> [options]");
    process.exit(1);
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
      const key = pair.slice(0, eq) as keyof HistoryFtsSettings;
      const val = pair.slice(eq + 1);
      patch[key] = val === "true" ? true : val === "false" ? false : Number.isNaN(Number(val)) ? val : Number(val);
    }
    const { settings, requiresRebuild } = store.updateSettings(patch as Partial<HistoryFtsSettings>);
    console.log("Updated settings:", JSON.stringify(settings, null, 2));
    if (requiresRebuild) {
      const r = store.rebuild();
      console.log(`Rebuilt FTS5 index: ${r.totalDocs.toLocaleString()} docs in ${r.elapsedMs} ms.`);
    }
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
  cmdUninstall();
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
      `Index ${res.mode}: ${res.totalDocs.toLocaleString()} docs (${res.docsUpserted} upserted, ${res.sessionsScanned} sessions) in ${res.elapsedMs} ms.`,
    );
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
