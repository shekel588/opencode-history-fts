import fs from "node:fs";
import path from "node:path";
import { getSettingsPath } from "./paths.ts";
import { DEFAULT_SETTINGS, type HistoryFtsSettings, type SearchScope } from "./types.ts";

export const VALID_SETTING_KEYS: ReadonlySet<string> = new Set<keyof HistoryFtsSettings>([
  "includeReasoning",
  "includeTools",
  "defaultScope",
  "searchAllProjectsByDefault",
  "defaultLimit",
  "snippetChars",
  "maxPartChars",
  "autoSync",
  "replaceNativeShortcut",
  "showSidebarSearch",
  "allowAgentSettingsWrite",
]);

/** Strip leading UTF-8 BOM (`\uFEFF`) if present. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Apply POSIX file/directory permission mode cleanly (no-op on Windows). */
export function secureChmod(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore
  }
}

/** Create directory recursively with POSIX `0o700` permissions. */
export function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  secureChmod(dirPath, 0o700);
}

/**
 * Crash-safe atomic file replacement with random `.tmp` suffix, automatic `.tmp` cleanup on failure,
 * POSIX `0o600` permissions, and Windows `EBUSY`/`EPERM`/`EACCES` retry backoff.
 */
export function atomicWriteFile(filePath: string, content: string): void {
  ensureSecureDir(path.dirname(filePath));
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${filePath}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    secureChmod(tmp, 0o600);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        secureChmod(filePath, 0o600);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as { code?: string } | null)?.code;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
          throw err;
        }
        if (attempt < 3) {
          Bun.sleepSync(15 * (attempt + 1));
        }
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function asScope(val: unknown, fallback: SearchScope): SearchScope {
  if (val === "all" || val === "project" || val === "session") return val;
  return fallback;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function asBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return fallback;
}

export function normalizeSettings(
  raw: Partial<Record<keyof HistoryFtsSettings, unknown>> | null | undefined,
  base: HistoryFtsSettings = DEFAULT_SETTINGS,
): HistoryFtsSettings {
  const r = raw ?? {};
  let defaultScope: SearchScope;
  let searchAll: boolean;

  if (r.defaultScope !== undefined) {
    defaultScope = asScope(r.defaultScope, base.defaultScope);
    searchAll = defaultScope === "all";
  } else if (r.searchAllProjectsByDefault !== undefined) {
    searchAll = asBool(r.searchAllProjectsByDefault, base.searchAllProjectsByDefault);
    defaultScope = searchAll ? "all" : base.defaultScope === "session" ? "session" : "project";
  } else {
    defaultScope = base.defaultScope;
    searchAll = base.defaultScope === "all";
  }

  return {
    includeReasoning: asBool(r.includeReasoning, base.includeReasoning),
    includeTools: asBool(r.includeTools, base.includeTools),
    defaultScope,
    searchAllProjectsByDefault: searchAll,
    defaultLimit: clampInt(r.defaultLimit, base.defaultLimit, 5, 200),
    snippetChars: clampInt(r.snippetChars, base.snippetChars, 60, 600),
    maxPartChars: clampInt(r.maxPartChars, base.maxPartChars, 2048, 262144),
    autoSync: asBool(r.autoSync, base.autoSync),
    replaceNativeShortcut: asBool(r.replaceNativeShortcut, base.replaceNativeShortcut),
    showSidebarSearch: asBool(r.showSidebarSearch, base.showSidebarSearch),
    allowAgentSettingsWrite: asBool(r.allowAgentSettingsWrite, base.allowAgentSettingsWrite),
  };
}

export function loadSettings(
  pluginOptions?: Record<string, unknown>,
  filePath: string = getSettingsPath(),
): HistoryFtsSettings {
  let fileRaw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileRaw = parsed as Record<string, unknown>;
      }
    }
  } catch {
    // Corrupt/unreadable file falls back to defaults + plugin options.
  }
  const fromPlugin = normalizeSettings(pluginOptions, DEFAULT_SETTINGS);
  return normalizeSettings(fileRaw, fromPlugin);
}

export function saveSettings(
  patch: Partial<HistoryFtsSettings>,
  pluginOptions?: Record<string, unknown>,
  filePath: string = getSettingsPath(),
): { settings: HistoryFtsSettings; requiresRebuild: boolean } {
  const prev = loadSettings(pluginOptions, filePath);
  // Apply ONLY the caller's patch on top of `prev` so legacy `searchAllProjectsByDefault`
  // isn't shadowed by `prev.defaultScope`.
  const next = normalizeSettings(patch, prev);
  const requiresRebuild =
    prev.includeReasoning !== next.includeReasoning ||
    prev.includeTools !== next.includeTools ||
    prev.maxPartChars !== next.maxPartChars;

  atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return { settings: next, requiresRebuild };
}
