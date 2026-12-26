import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { HistoryFtsSettings, SourceSchemaKind } from "./types.ts";

/** Physical SQLite table layout version stored in `meta.schema_version` (`docs`, `session_sync`, `docs_fts`). */
export const INDEX_SCHEMA_VERSION = 3;
/** Content-signature & sync format generation embedded in `meta.fingerprint` (`v4|...`) to invalidate pre-1.0.4 indexes. */
export const INDEX_FORMAT_VERSION = 4;

export type SourceSchema = SourceSchemaKind;

/** Probe the active runtime's `Bun.hash` output so algorithm changes invalidate signatures cleanly once. */
const HASH_PROBE = Bun.hash("opencode-history-fts-sig-v1").toString(16);

export const TRIGGERS_DDL = `
CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
  INSERT INTO docs_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;

CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO docs_fts(rowid, content) VALUES (new.id, new.content);
END;
`;

export const TABLES_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_key TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  session_title TEXT NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  part_type TEXT NOT NULL,
  tool_name TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  content TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS docs_session_idx ON docs(session_id, ts DESC);
CREATE INDEX IF NOT EXISTS docs_ts_idx ON docs(ts DESC);
CREATE INDEX IF NOT EXISTS docs_project_ts_idx ON docs(project_id, ts DESC);
CREATE INDEX IF NOT EXISTS docs_part_type_idx ON docs(part_type, ts DESC);
CREATE INDEX IF NOT EXISTS docs_message_idx ON docs(message_id);

CREATE TABLE IF NOT EXISTS session_sync (
  session_id TEXT PRIMARY KEY,
  meta_sig TEXT NOT NULL,
  msg_sig TEXT NOT NULL,
  part_sig TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  content,
  content='docs',
  content_rowid='id',
  tokenize='trigram'
);
`;

export const DOCS_UPSERT_SQL = `
INSERT INTO docs(
  doc_key, session_id, project_id, directory, session_title,
  message_id, role, part_type, tool_name, ts, content
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(doc_key) DO UPDATE SET
  session_id = excluded.session_id,
  project_id = excluded.project_id,
  directory = excluded.directory,
  session_title = excluded.session_title,
  message_id = excluded.message_id,
  role = excluded.role,
  part_type = excluded.part_type,
  tool_name = excluded.tool_name,
  ts = excluded.ts,
  content = excluded.content
`;

export const DOCS_UPSERT_IF_CHANGED_SQL = `${DOCS_UPSERT_SQL}WHERE docs.session_id != excluded.session_id
   OR docs.project_id != excluded.project_id
   OR docs.directory != excluded.directory
   OR docs.session_title != excluded.session_title
   OR docs.message_id != excluded.message_id
   OR docs.role != excluded.role
   OR docs.part_type != excluded.part_type
   OR docs.tool_name != excluded.tool_name
   OR docs.ts != excluded.ts
   OR docs.content != excluded.content
`;

export const SESSION_SYNC_UPSERT_SQL = `
INSERT INTO session_sync(session_id, meta_sig, msg_sig, part_sig)
VALUES (?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  meta_sig = excluded.meta_sig,
  msg_sig = excluded.msg_sig,
  part_sig = excluded.part_sig
`;

export function settingsFingerprint(s: HistoryFtsSettings): string {
  return `v${INDEX_FORMAT_VERSION}|r:${s.includeReasoning ? 1 : 0}|t:${s.includeTools ? 1 : 0}|m:${s.maxPartChars}|h:${HASH_PROBE}`;
}

export function getMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  return row ? row.value : null;
}

export function setMeta(db: Database, key: string, value: string): void {
  db.run(
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

/**
 * Pure read-only check of `session_sync` structure — NEVER executes DDL, so failed or busy
 * migration attempts leave existing v1.0.2 sync watermarks intact on disk.
 */
export function hasCurrentSessionSyncSchema(db: Database): boolean {
  try {
    const cols = db.query("PRAGMA table_info(session_sync)").all() as Array<{ name: string }>;
    return (
      cols.length === 4 &&
      cols.some((c) => c.name === "session_id") &&
      cols.some((c) => c.name === "meta_sig") &&
      cols.some((c) => c.name === "msg_sig") &&
      cols.some((c) => c.name === "part_sig")
    );
  } catch {
    return false;
  }
}

export function ensureSessionSyncSchema(db: Database): boolean {
  if (hasCurrentSessionSyncSchema(db)) return true;
  db.exec(`
    DROP TABLE IF EXISTS session_sync;
    CREATE TABLE session_sync (
      session_id TEXT PRIMARY KEY,
      meta_sig TEXT NOT NULL,
      msg_sig TEXT NOT NULL,
      part_sig TEXT NOT NULL
    );
  `);
  return false;
}

export function tableColumnSet(db: Database, table: string): Set<string> {
  try {
    const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return new Set(cols.map((c) => c.name));
  } catch {
    return new Set();
  }
}

function hasAllCols(cols: Set<string>, required: readonly string[]): boolean {
  for (const r of required) {
    if (!cols.has(r)) return false;
  }
  return true;
}

export function detectSourceSchemaFromDb(src: Database | null): SourceSchema {
  if (!src) return "missing";
  let rows: Array<{ name: string }>;
  try {
    rows = src
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
  } catch {
    return "missing";
  }
  const names = new Set(rows.map((r) => r.name));
  if (names.has("session_v2") && names.has("session_message")) {
    const sCols = tableColumnSet(src, "session_v2");
    const mCols = tableColumnSet(src, "session_message");
    if (
      !hasAllCols(sCols, ["id", "title", "directory", "time_created", "time_updated"]) ||
      !hasAllCols(mCols, ["id", "session_id", "type", "time_created", "data"])
    ) {
      return "missing";
    }
    if (names.has("session_part")) {
      const pCols = tableColumnSet(src, "session_part");
      if (!hasAllCols(pCols, ["message_id", "session_id", "ordinal", "type", "time_created", "data"])) {
        return "missing";
      }
      return "v2-parts";
    }
    return "v2-inline";
  }
  if (names.has("session") && names.has("message")) {
    const sCols = tableColumnSet(src, "session");
    const mCols = tableColumnSet(src, "message");
    if (!hasAllCols(sCols, ["id"]) || !hasAllCols(mCols, ["id", "data"])) {
      return "missing";
    }
    return "v1-legacy";
  }
  return "missing";
}

/**
 * Stable identity for the source OpenCode database so switching/replacing
 * opencode.db is always detected even when row counts/rowids happen to be >= previous values.
 */
export function computeSourceIdentity(
  src: Database | null,
  sourceDbPath: string,
  schema: SourceSchema,
): string {
  const resolved = path.resolve(sourceDbPath).toLowerCase();
  if (!src || schema === "missing") return `missing:${resolved}`;

  let anchor = "empty";
  try {
    if (schema === "v2-parts" || schema === "v2-inline") {
      const first = src
        .query("SELECT id, time_created FROM session_v2 ORDER BY rowid ASC LIMIT 1")
        .get() as { id: string; time_created: number | null } | null;
      if (first) anchor = `${first.id}@${first.time_created ?? 0}`;
    } else if (schema === "v1-legacy") {
      const first = src
        .query("SELECT id, time_created FROM session ORDER BY rowid ASC LIMIT 1")
        .get() as { id: string; time_created: number | null } | null;
      if (first) anchor = `${first.id}@${first.time_created ?? 0}`;
    }
  } catch {
    anchor = "err";
  }

  let fileSig = "";
  try {
    const st = fs.statSync(sourceDbPath);
    fileSig = `${st.dev}:${st.ino}:${Math.trunc(st.birthtimeMs)}`;
  } catch {
    fileSig = "nostat";
  }

  return `${schema}|${resolved}|${fileSig}|${anchor}`;
}
