import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolve OpenCode's data directory across Windows, macOS, and Linux (honouring XDG_DATA_HOME). */
export function getDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(xdg, "opencode");
  return path.join(os.homedir(), ".local", "share", "opencode");
}

/** Resolve OpenCode's config directory (honouring XDG_CONFIG_HOME). */
export function getConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "opencode");
  return path.join(os.homedir(), ".config", "opencode");
}

/** Path to OpenCode's own SQLite session database (always opened read-only). */
export function getSourceDbPath(): string {
  const override = process.env.OPENCODE_DB_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(getDataDir(), "opencode.db");
}

/** Path to our sidecar FTS5 trigram index database. */
export function getIndexDbPath(): string {
  const override = process.env.OPENCODE_HISTORY_FTS_DB?.trim();
  if (override) return path.resolve(override);
  return path.join(getDataDir(), "history-fts.db");
}

/** Path to the shared JSON settings file read/written by Server, TUI, GUI, and CLI. */
export function getSettingsPath(): string {
  const override = process.env.OPENCODE_HISTORY_FTS_CONFIG?.trim();
  if (override) return path.resolve(override);
  return path.join(getConfigDir(), "history-fts.json");
}

/** Locate global OpenCode config file (`opencode.jsonc` or `opencode.json`). */
export function getGlobalOpencodeConfigPath(): string {
  const dir = getConfigDir();
  const jsonc = path.join(dir, "opencode.jsonc");
  if (fs.existsSync(jsonc)) return jsonc;
  return path.join(dir, "opencode.json");
}

/** Return both candidate global OpenCode config paths in precedence order (`opencode.jsonc`, `opencode.json`). */
export function getAllGlobalOpencodeConfigPaths(): [string, string] {
  const dir = getConfigDir();
  return [path.join(dir, "opencode.jsonc"), path.join(dir, "opencode.json")];
}
