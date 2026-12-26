import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "./file-lock.ts";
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

export function effectiveDefaultScope(
  settings: Pick<HistoryFtsSettings, "defaultScope" | "searchAllProjectsByDefault">,
): SearchScope {
  if (settings.defaultScope === "session") return "session";
  if (settings.defaultScope === "project" || !settings.searchAllProjectsByDefault) return "project";
  return "all";
}

interface SettingsCacheEntry {
  /** File identity/version the cached content was read from (`null` = file absent). */
  statSig: string | null;
  fileRaw: Record<string, unknown>;
  /** Normalized settings memoized per plugin-options *value* (not object identity). */
  normalized: Map<string, HistoryFtsSettings>;
}

const settingsCache = new Map<string, SettingsCacheEntry>();
const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE"]);

function settingsStatSig(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT") return null;
    return `err:${String(code ?? "unknown")}`;
  }
}

function stableKey(val: unknown): string {
  if (val === undefined) return "undefined";
  if (val === null || typeof val !== "object") return JSON.stringify(val) ?? "undefined";
  if (Array.isArray(val)) return `[${val.map(stableKey).join(",")}]`;
  const obj = val as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableKey(obj[k])}`)
    .join(",")}}`;
}

function parseSettingsObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stripBom(text));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return null;
}

type SettingsRead =
  | { kind: "ok"; sig: string | null; text: string | null }
  | { kind: "error"; code: string; message: string };

/**
 * Read the settings file together with a stat signature that provably belongs to the bytes read
 * (stat before and after the read must agree). Transient sharing errors are retried briefly.
 */
function readSettingsFile(filePath: string, waitMs = 300): SettingsRead {
  const deadline = Date.now() + waitMs;
  let lastCode = "";
  let lastMessage = "";
  for (;;) {
    const before = settingsStatSig(filePath);
    if (before === null) return { kind: "ok", sig: null, text: null };
    if (!before.startsWith("err:")) {
      try {
        const text = fs.readFileSync(filePath, "utf8");
        const after = settingsStatSig(filePath);
        if (after === before) return { kind: "ok", sig: before, text };
        lastCode = "CHANGED";
        lastMessage = "file changed while reading";
      } catch (err) {
        const code = (err as { code?: string } | null)?.code ?? "EIO";
        if (code === "ENOENT") continue;
        lastCode = code;
        lastMessage = err instanceof Error ? err.message : String(err);
        if (!TRANSIENT_CODES.has(code)) return { kind: "error", code, message: lastMessage };
      }
    } else {
      lastCode = before.slice(4);
      lastMessage = `stat failed (${lastCode})`;
    }
    if (Date.now() >= deadline) return { kind: "error", code: lastCode, message: lastMessage };
    Bun.sleepSync(5);
  }
}

export function clearSettingsCache(): void {
  settingsCache.clear();
}

function normalizeFromCache(
  entry: SettingsCacheEntry,
  pluginOptions: Record<string, unknown> | undefined,
): HistoryFtsSettings {
  const key = stableKey(pluginOptions);
  let normalized = entry.normalized.get(key);
  if (!normalized) {
    normalized = normalizeSettings(entry.fileRaw, normalizeSettings(pluginOptions, DEFAULT_SETTINGS));
    entry.normalized.set(key, normalized);
  }
  return { ...normalized };
}

/**
 * Load effective settings (file values over plugin options over defaults). Results are cached per
 * file version; a transient read failure never replaces cached values with defaults and is never
 * cached itself.
 */
export function loadSettings(
  pluginOptions?: Record<string, unknown>,
  filePath: string = getSettingsPath(),
): HistoryFtsSettings {
  const resolved = path.resolve(filePath);
  const sig = settingsStatSig(resolved);
  const cached = settingsCache.get(resolved);
  if (cached && sig !== null && !sig.startsWith("err:") && cached.statSig === sig) {
    return normalizeFromCache(cached, pluginOptions);
  }
  if (cached && sig === null && cached.statSig === null) {
    return normalizeFromCache(cached, pluginOptions);
  }

  const read = readSettingsFile(resolved);
  if (read.kind === "error") {
    if (cached) return normalizeFromCache(cached, pluginOptions);
    // Not cached: serve defaults + plugin options for this call only.
    return normalizeSettings({}, normalizeSettings(pluginOptions, DEFAULT_SETTINGS));
  }
  const entry: SettingsCacheEntry = {
    statSig: read.sig,
    fileRaw: read.text === null ? {} : (parseSettingsObject(read.text) ?? {}),
    normalized: new Map(),
  };
  settingsCache.set(resolved, entry);
  return normalizeFromCache(entry, pluginOptions);
}

/**
 * Apply `patch` to the CURRENT on-disk settings under a cross-process lock and write atomically.
 * Never writes defaults over a file that could not be read or parsed.
 */
export function saveSettings(
  patch: Partial<HistoryFtsSettings>,
  pluginOptions?: Record<string, unknown>,
  filePath: string = getSettingsPath(),
): { settings: HistoryFtsSettings; requiresRebuild: boolean } {
  const resolved = path.resolve(filePath);
  return withFileLock(
    `${resolved}.lock`,
    () => {
      const read = readSettingsFile(resolved, 1500);
      if (read.kind === "error") {
        throw new Error(
          `Cannot update settings: ${resolved} could not be read (${read.code}: ${read.message}). Nothing was written.`,
        );
      }
      let fileRaw: Record<string, unknown> = {};
      if (read.text !== null && read.text.trim()) {
        const parsed = parseSettingsObject(read.text);
        if (!parsed) {
          throw new Error(
            `Cannot update settings: ${resolved} is not a valid JSON object. Fix or delete the file, then retry. Nothing was written.`,
          );
        }
        fileRaw = parsed;
      }
      const prev = normalizeSettings(fileRaw, normalizeSettings(pluginOptions, DEFAULT_SETTINGS));
      // Apply ONLY the caller's patch on top of `prev` so legacy `searchAllProjectsByDefault`
      // isn't shadowed by `prev.defaultScope`.
      const next = normalizeSettings(patch, prev);
      const requiresRebuild =
        prev.includeReasoning !== next.includeReasoning ||
        prev.includeTools !== next.includeTools ||
        prev.maxPartChars !== next.maxPartChars;

      atomicWriteFile(resolved, `${JSON.stringify(next, null, 2)}\n`);
      // Invalidate instead of repopulating: another process may replace the file right after our rename.
      settingsCache.delete(resolved);
      return { settings: next, requiresRebuild };
    },
    { waitMs: 3000, ttlMs: 30_000, label: "the settings lock" },
  );
}
