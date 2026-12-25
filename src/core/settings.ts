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
]);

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
  };
}

export function loadSettings(
  pluginOptions?: Record<string, unknown>,
  filePath: string = getSettingsPath(),
): HistoryFtsSettings {
  let fileRaw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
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

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
  return { settings: next, requiresRebuild };
}
