import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import {
  extractFromSessionMessage,
  extractFromSessionPart,
  parseJsonObject,
  truncatePart,
  type ExtractedDoc,
  type SessionMeta,
} from "./extract.ts";
import { ensureSecureDir, secureChmod } from "./settings.ts";
import type { HistoryFtsSettings, IndexSyncResult } from "./types.ts";

/** Physical SQLite table layout version stored in `meta.schema_version` (`docs`, `session_sync`, `docs_fts`). */
export const INDEX_SCHEMA_VERSION = 3;
/** Content-signature & sync format generation embedded in `meta.fingerprint` (`v4|...`) to invalidate pre-1.0.4 indexes. */
export const INDEX_FORMAT_VERSION = 4;

export function isCorruptSqliteError(err: unknown): boolean {
  const msg = err instanceof Error ? `${(err as { code?: string }).code ?? ""} ${err.message}` : String(err);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_CANTOPEN|database disk image is malformed|file is not a database|malformed database schema|vtable constructor failed: docs_fts/i.test(
    msg,
  );
}

export function quarantineCorruptDbFiles(dbPath: string): string {
  const stamp = `${Date.now()}-${process.pid}`;
  const backupBase = `${dbPath}.corrupt-${stamp}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = `${dbPath}${suffix}`;
    if (!fs.existsSync(src)) continue;
    try {
      fs.renameSync(src, `${backupBase}${suffix}`);
    } catch {
      try {
        fs.unlinkSync(src);
      } catch {
        // ignore
      }
    }
  }
  return backupBase;
}

export type SourceSchema = "v2-parts" | "v2-inline" | "v1-legacy" | "missing";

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

export function settingsFingerprint(s: HistoryFtsSettings): string {
  return `v${INDEX_FORMAT_VERSION}|r:${s.includeReasoning ? 1 : 0}|t:${s.includeTools ? 1 : 0}|m:${s.maxPartChars}`;
}

function tableColumnSet(db: Database, table: string): Set<string> {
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

export const SESSION_SYNC_UPSERT_SQL = `
INSERT INTO session_sync(session_id, meta_sig, msg_sig, part_sig)
VALUES (?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  meta_sig = excluded.meta_sig,
  msg_sig = excluded.msg_sig,
  part_sig = excluded.part_sig
`;

export function sessionMetaSig(s: SessionMeta): string {
  return `${s.projectId}\0${s.directory}\0${s.title}\0${s.timeCreated}\0${s.timeUpdated}`;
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

const MASK64 = 0xffffffffffffffffn;
const MIX_ROWID = 0x9e3779b97f4a7c15n;
const MIX_ORD = 0xbf58476d1ce4e5b9n;
const MIX_UPD = 0x94d049bb133111ebn;
const MIX_CRT = 0xd6e8feb86659fd93n;
const MIX_KEY = 0xa0761d6478bd642fn;

/**
 * Stream a V2 source table once (no GROUP BY sort) and compute a 128-bit Wyhash content signature
 * per session covering rowid, primary/parent ID (`id` / `message_id`), ordinal, type, BOTH `time_created`
 * and `time_updated`, and every single byte of `data`.
 * Catches equal-length/same-timestamp edits, date-only edits, ID/parent reassignments, deletes, moves,
 * and part-kind changes with zero blind spots.
 */
export function collectV2TableSignatures(
  src: Database,
  table: "session_message" | "session_part",
): Map<string, string> {
  const acc = new Map<string, { count: number; sum: bigint; xor: bigint }>();
  const sql =
    table === "session_message"
      ? `SELECT session_id, rowid, id AS k, type, COALESCE(time_created, 0) AS c, COALESCE(time_updated, 0) AS u, CAST(data AS BLOB) AS b FROM session_message`
      : `SELECT session_id, rowid, message_id AS k, ordinal, type, COALESCE(time_created, 0) AS c, COALESCE(time_updated, 0) AS u, CAST(data AS BLOB) AS b FROM session_part`;
  const stmt = src.prepare(sql);
  try {
    for (const r of stmt.iterate() as Iterable<{
      session_id: string;
      rowid: number;
      k: string | null;
      ordinal?: number;
      type: string | null;
      c: number;
      u: number;
      b: Uint8Array | null;
    }>) {
      const dataHash = r.b ? BigInt(Bun.hash(r.b)) : 0n;
      const typeHash = r.type ? BigInt(Bun.hash(r.type)) : 0n;
      const keyHash = r.k ? ((BigInt(Bun.hash(r.k)) * MIX_KEY) & MASK64) : 0n;
      const rowHash =
        (dataHash ^
          keyHash ^
          ((BigInt(r.rowid) * MIX_ROWID) & MASK64) ^
          ((BigInt(r.ordinal ?? 0) * MIX_ORD) & MASK64) ^
          ((BigInt(r.c) * MIX_CRT) & MASK64) ^
          ((BigInt(r.u) * MIX_UPD) & MASK64) ^
          typeHash) &
        MASK64;
      const cur = acc.get(r.session_id);
      if (cur) {
        cur.count++;
        cur.sum = (cur.sum + rowHash) & MASK64;
        cur.xor = cur.xor ^ rowHash;
      } else {
        acc.set(r.session_id, { count: 1, sum: rowHash, xor: rowHash });
      }
    }
  } finally {
    stmt.finalize();
  }
  const out = new Map<string, string>();
  for (const [sid, v] of acc) {
    out.set(sid, `${v.count}:${v.sum.toString(16)}:${v.xor.toString(16)}`);
  }
  return out;
}

function tableHasColumn(db: Database, table: string, col: string): boolean {
  try {
    const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === col);
  } catch {
    return false;
  }
}

/**
 * Full content signature for V1 legacy databases (`session`, `message`, `part`),
 * catching equal-length text/title edits and project/directory changes even when timestamps don't move.
 */
export function computeV1Signature(src: Database): string {
  const hashTable = (table: string, cols: string[]): string => {
    const exists =
      src
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .all(table).length > 0;
    if (!exists) return "absent";
    const selectCols = cols.map((c) => {
      if (c === "rowid") return "rowid";
      if (!tableHasColumn(src, table, c)) return `NULL AS ${c}`;
      return c === "data" ? `CAST(${c} AS BLOB) AS ${c}` : c;
    });
    const stmt = src.prepare(`SELECT ${selectCols.join(", ")} FROM ${table}`);
    let count = 0;
    let sum = 0n;
    let xor = 0n;
    try {
      for (const r of stmt.iterate() as Iterable<Record<string, unknown>>) {
        count++;
        let h = (BigInt(Number(r.rowid ?? 0)) * MIX_ROWID) & MASK64;
        for (let i = 1; i < cols.length; i++) {
          const val = r[cols[i]];
          if (val == null) continue;
          const partHash =
            val instanceof Uint8Array
              ? BigInt(Bun.hash(val))
              : BigInt(Bun.hash(String(val)));
          h = (h ^ ((partHash + BigInt(i) * MIX_ORD) & MASK64)) & MASK64;
        }
        sum = (sum + h) & MASK64;
        xor = xor ^ h;
      }
    } finally {
      stmt.finalize();
    }
    return `${count}:${sum.toString(16)}:${xor.toString(16)}`;
  };
  return [
    hashTable("session", ["rowid", "id", "project_id", "title", "directory", "time_created", "time_updated"]),
    hashTable("message", ["rowid", "id", "session_id", "time_created", "time_updated", "data"]),
    hashTable("part", ["rowid", "id", "message_id", "session_id", "time_created", "time_updated", "data"]),
  ].join("|");
}

function setMeta(db: Database, key: string, value: string): void {
  db.run(
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

/**
 * Build a complete, fresh, self-contained FTS5 trigram database at `stagingDbPath`.
 * Runs either synchronously (CLI / tests) or inside `rebuild-worker.ts` (Server async).
 * Never touches the live index database!
 */
export function buildStagingIndex(input: {
  sourceDbPath: string;
  stagingDbPath: string;
  settings: HistoryFtsSettings;
}): IndexSyncResult {
  const t0 = performance.now();
  const { sourceDbPath, stagingDbPath, settings } = input;

  ensureSecureDir(path.dirname(stagingDbPath));
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${stagingDbPath}${suffix}`);
    } catch {
      // ignore
    }
  }

  const idx = new Database(stagingDbPath);
  secureChmod(stagingDbPath, 0o600);
  let src: Database | null = null;
  const stmtsToFinalize: Array<{ finalize(): void }> = [];
  const track = <T extends { finalize(): void }>(stmt: T): T => {
    stmtsToFinalize.push(stmt);
    return stmt;
  };
  const closeAll = () => {
    for (const stmt of stmtsToFinalize) {
      try {
        stmt.finalize();
      } catch {
        // ignore
      }
    }
    stmtsToFinalize.length = 0;
    try {
      src?.close(true);
    } catch {
      try {
        src?.close(false);
      } catch {
        // ignore
      }
    }
    src = null;
    try {
      idx.close(true);
    } catch {
      try {
        idx.close(false);
      } catch {
        // ignore
      }
    }
  };

  try {
    idx.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = MEMORY;
      ${TABLES_DDL}
    `);

    if (fs.existsSync(sourceDbPath)) {
      src = new Database(sourceDbPath, { readonly: true });
      src.exec("PRAGMA busy_timeout = 3000;");
    }

    if (!src) {
      throw new Error(`Source database not found at ${sourceDbPath}; existing index preserved.`);
    }

    // Pin a single consistent WAL read snapshot across schema detection, data extraction, and watermarks.
    src.exec("BEGIN;");
    let srcInTx = true;
    const endSrcTx = () => {
      if (!srcInTx || !src) return;
      srcInTx = false;
      try {
        src.exec("COMMIT;");
      } catch {
        // ignore
      }
    };

    try {
      const schema = detectSourceSchemaFromDb(src);
      if (schema === "missing") {
        throw new Error(
          `Source database schema unavailable or unrecognized at ${sourceDbPath}; existing index preserved.`,
        );
      }
      const identity = computeSourceIdentity(src, sourceDbPath, schema);

    setMeta(idx, "schema_version", String(INDEX_SCHEMA_VERSION));
    setMeta(idx, "format_version", String(INDEX_FORMAT_VERSION));
    setMeta(idx, "fingerprint", settingsFingerprint(settings));
    setMeta(idx, "source_schema", schema);
    setMeta(idx, "source_identity", identity);

    const upsert = track(idx.prepare(`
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
    `));

    let jsonRowsTotal = 0;
    let jsonRowsInvalid = 0;
    const trackJsonValidity = (raw: string | null | undefined) => {
      if (typeof raw !== "string" || !raw.trim()) return;
      jsonRowsTotal++;
      if (!parseJsonObject(raw)) jsonRowsInvalid++;
    };

    const putDoc = (doc: ExtractedDoc): number =>
      upsert.run(
        doc.docKey,
        doc.sessionId,
        doc.projectId,
        doc.directory,
        doc.sessionTitle,
        doc.messageId,
        doc.role,
        doc.partType,
        doc.toolName,
        doc.ts,
        doc.content,
      ).changes;

    let sessionsScanned = 0;
    let docsUpserted = 0;
    let maxSessionUpdated = 0;
    let sessionCount = 0;
    let maxMsgRowId = 0;
    let msgCount = 0;
    let maxPartRowId = 0;
    let partCount = 0;

    if (src && (schema === "v2-parts" || schema === "v2-inline")) {
      const sRows = src
        .query("SELECT id, project_id, title, directory, time_created, time_updated FROM session_v2")
        .all() as Array<{
        id: string;
        project_id: string | null;
        title: string | null;
        directory: string | null;
        time_created: number | null;
        time_updated: number | null;
      }>;

      const sessions = new Map<string, SessionMeta>();
      idx.exec("BEGIN;");
      for (const r of sRows) {
        const meta: SessionMeta = {
          id: r.id,
          projectId: r.project_id ?? "global",
          title: r.title ?? "",
          directory: r.directory ?? "",
          timeCreated: r.time_created ?? 0,
          timeUpdated: r.time_updated ?? r.time_created ?? 0,
        };
        sessions.set(meta.id, meta);
        if (meta.timeUpdated > maxSessionUpdated) maxSessionUpdated = meta.timeUpdated;
        if (meta.title.trim()) {
          docsUpserted += putDoc({
            docKey: `title:${meta.id}`,
            sessionId: meta.id,
            projectId: meta.projectId,
            directory: meta.directory,
            sessionTitle: meta.title,
            messageId: "",
            role: "title",
            partType: "title",
            toolName: "",
            ts: meta.timeUpdated || meta.timeCreated,
            content: truncatePart(meta.title, settings.maxPartChars),
          });
        }
      }
      idx.exec("COMMIT;");
      sessionsScanned = sessions.size;
      sessionCount = sessions.size;

      // Capture exact per-session content signatures on the same snapshot so incremental sync never misses any edit or deletion.
      const msgSigs = collectV2TableSignatures(src, "session_message");
      const partSigs =
        schema === "v2-parts"
          ? collectV2TableSignatures(src, "session_part")
          : new Map<string, string>();
      const putSync = track(idx.prepare(SESSION_SYNC_UPSERT_SQL));
      idx.exec("BEGIN;");
      for (const meta of sessions.values()) {
        putSync.run(
          meta.id,
          sessionMetaSig(meta),
          msgSigs.get(meta.id) ?? "0:0:0",
          partSigs.get(meta.id) ?? "0:0:0",
        );
      }
      idx.exec("COMMIT;");

      const BATCH = 2000;
      let cursor = 0;
      const msgQuery = track(src.prepare(
        `SELECT rowid, id, session_id, type, time_created, data
         FROM session_message
         WHERE rowid > ? AND type IN ('user', 'assistant', 'shell', 'synthetic')
         ORDER BY rowid ASC
         LIMIT ?`,
      ));
      while (true) {
        const rows = msgQuery.all(cursor, BATCH) as Array<{
          rowid: number;
          id: string;
          session_id: string;
          type: string;
          time_created: number;
          data: string;
        }>;
        if (rows.length === 0) break;
        idx.exec("BEGIN;");
        for (const r of rows) {
          cursor = r.rowid;
          if (r.rowid > maxMsgRowId) maxMsgRowId = r.rowid;
          const session = sessions.get(r.session_id);
          if (!session) continue;
          trackJsonValidity(r.data);
          for (const d of extractFromSessionMessage(r, session, settings)) {
            docsUpserted += putDoc(d);
          }
        }
        idx.exec("COMMIT;");
      }

      const msgAgg = src
        .query("SELECT COALESCE(MAX(rowid), 0) AS m, COUNT(*) AS c FROM session_message")
        .get() as { m: number; c: number };
      maxMsgRowId = Math.max(maxMsgRowId, msgAgg.m);
      msgCount = msgAgg.c;

      if (schema === "v2-parts") {
        let partCursor = 0;
        const partQuery = track(src.prepare(
          `SELECT rowid, message_id, session_id, ordinal, type, time_created, data
           FROM session_part
           WHERE rowid > ?
           ORDER BY rowid ASC
           LIMIT ?`,
        ));
        while (true) {
          const rows = partQuery.all(partCursor, BATCH) as Array<{
            rowid: number;
            message_id: string;
            session_id: string;
            ordinal: number;
            type: string;
            time_created: number;
            data: string;
          }>;
          if (rows.length === 0) break;
          idx.exec("BEGIN;");
          for (const r of rows) {
            partCursor = r.rowid;
            if (r.rowid > maxPartRowId) maxPartRowId = r.rowid;
            const session = sessions.get(r.session_id);
            if (!session) continue;
            trackJsonValidity(r.data);
            const doc = extractFromSessionPart(r, session, settings);
            if (doc) docsUpserted += putDoc(doc);
          }
          idx.exec("COMMIT;");
        }
        const partAgg = src
          .query("SELECT COALESCE(MAX(rowid), 0) AS m, COUNT(*) AS c FROM session_part")
          .get() as { m: number; c: number };
        maxPartRowId = Math.max(maxPartRowId, partAgg.m);
        partCount = partAgg.c;
      }
    } else if (src && schema === "v1-legacy") {
      const sRows = src
        .query("SELECT id, project_id, title, directory, time_created, time_updated FROM session")
        .all() as Array<{
        id: string;
        project_id: string | null;
        title: string | null;
        directory: string | null;
        time_created: number | null;
        time_updated: number | null;
      }>;
      const sessions = new Map<string, SessionMeta>();
      idx.exec("BEGIN;");
      for (const r of sRows) {
        const meta: SessionMeta = {
          id: r.id,
          projectId: r.project_id ?? "global",
          title: r.title ?? "",
          directory: r.directory ?? "",
          timeCreated: r.time_created ?? 0,
          timeUpdated: r.time_updated ?? r.time_created ?? 0,
        };
        sessions.set(meta.id, meta);
        if (meta.title.trim()) {
          docsUpserted += putDoc({
            docKey: `title:${meta.id}`,
            sessionId: meta.id,
            projectId: meta.projectId,
            directory: meta.directory,
            sessionTitle: meta.title,
            messageId: "",
            role: "title",
            partType: "title",
            toolName: "",
            ts: meta.timeUpdated,
            content: truncatePart(meta.title, settings.maxPartChars),
          });
        }
      }
      const pTables = src
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'part'")
        .all();
      const msgRoles = new Map<string, "user" | "assistant">();
      try {
        const mRows = src
          .query("SELECT id, data FROM message")
          .all() as Array<{ id: string; data: string }>;
        for (const m of mRows) {
          try {
            const parsed = JSON.parse(m.data) as { role?: unknown } | null;
            if (parsed && parsed.role === "user") msgRoles.set(m.id, "user");
            else if (parsed && parsed.role === "assistant") msgRoles.set(m.id, "assistant");
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
      if (pTables.length > 0) {
        const parts = src
          .query("SELECT rowid, id, message_id, session_id, time_created, data FROM part ORDER BY rowid ASC")
          .all() as Array<{
          rowid: number;
          id: string;
          message_id: string;
          session_id: string;
          time_created: number;
          data: string;
        }>;
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          if (p.rowid > maxPartRowId) maxPartRowId = p.rowid;
          const session = sessions.get(p.session_id);
          if (!session) continue;
          let type = "text";
          try {
            const parsed = JSON.parse(p.data) as { type?: string } | null;
            if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
              type = parsed.type;
            }
          } catch {
            continue;
          }
          const role = msgRoles.get(p.message_id) ?? "assistant";
          const doc = extractFromSessionPart(
            {
              message_id: p.message_id,
              session_id: p.session_id,
              ordinal: i,
              type,
              time_created: p.time_created,
              data: p.data,
            },
            session,
            settings,
            role,
          );
          if (doc) docsUpserted += putDoc(doc);
        }
        partCount = parts.length;
      }
      msgCount = msgRoles.size;
      idx.exec("COMMIT;");
      sessionsScanned = sessions.size;
      sessionCount = sessions.size;
      for (const s of sessions.values()) {
        if (s.timeUpdated > maxSessionUpdated) maxSessionUpdated = s.timeUpdated;
      }
    }

    // Track max time_updated on messages and parts too so incremental catches edits without session_v2 touch.
    let maxMsgUpdated = 0;
    let maxPartUpdated = 0;
    let v1Sig = "";
    if (src && (schema === "v2-parts" || schema === "v2-inline")) {
      try {
        maxMsgUpdated = (
          src
            .query("SELECT COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS m FROM session_message")
            .get() as { m: number }
        ).m;
      } catch {
        maxMsgUpdated = 0;
      }
      if (schema === "v2-parts") {
        try {
          maxPartUpdated = (
            src
              .query("SELECT COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS m FROM session_part")
              .get() as { m: number }
          ).m;
        } catch {
          maxPartUpdated = 0;
        }
      }
    } else if (src && schema === "v1-legacy") {
      v1Sig = computeV1Signature(src);
    }

    endSrcTx();

    // Build compact FTS5 trigram index in one bulk pass and restore incremental triggers.
    idx.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild');");
    idx.exec(TRIGGERS_DDL);

    idx.exec("BEGIN;");
    setMeta(idx, "last_session_updated", String(maxSessionUpdated));
    setMeta(idx, "last_session_count", String(sessionCount));
    setMeta(idx, "last_msg_rowid", String(maxMsgRowId));
    setMeta(idx, "last_msg_count", String(msgCount));
    setMeta(idx, "last_msg_updated", String(maxMsgUpdated));
    setMeta(idx, "last_part_rowid", String(maxPartRowId));
    setMeta(idx, "last_part_count", String(partCount));
    setMeta(idx, "last_part_updated", String(maxPartUpdated));
    if (v1Sig) setMeta(idx, "v1_sig", v1Sig);
    if (jsonRowsTotal >= 10 && jsonRowsInvalid > jsonRowsTotal * 0.5) {
      setMeta(idx, "parse_warning", `${jsonRowsInvalid}/${jsonRowsTotal} rows had invalid JSON data`);
    }
    setMeta(idx, "last_synced_at", String(Date.now()));
    idx.exec("COMMIT;");

    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;

    // Ensure staging file is clean, single-file, and fully flushed before atomic swap.
    idx.exec("PRAGMA journal_mode = DELETE;");

    return {
      mode: "full",
      sessionsScanned,
      docsUpserted,
      docsDeleted: 0,
      elapsedMs: Math.round(performance.now() - t0),
      totalDocs,
    };
    } finally {
      endSrcTx();
    }
  } catch (err) {
    closeAll();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.unlinkSync(`${stagingDbPath}${suffix}`);
      } catch {
        // ignore
      }
    }
    throw err;
  } finally {
    closeAll();
  }
}

/**
 * Validate that a staging DB file exists, is a readable SQLite database, and contains the
 * expected tables (`docs`, `session_sync`, `meta`) BEFORE touching or quarantining `indexDbPath`.
 */
function verifyStagingDbReadable(stagingDbPath: string): void {
  if (!fs.existsSync(stagingDbPath)) {
    const err = new Error(`Staging database not found: ${stagingDbPath}`) as Error & { code?: string };
    err.code = "SQLITE_CANTOPEN";
    throw err;
  }
  let stg: Database | null = null;
  try {
    stg = new Database(stagingDbPath, { readonly: true });
    stg.query("SELECT COUNT(*) AS c FROM docs").get();
    stg.query("SELECT COUNT(*) AS c FROM session_sync").get();
    stg.query("SELECT COUNT(*) AS c FROM meta").get();
  } finally {
    try {
      stg?.close(true);
    } catch {
      try {
        stg?.close(false);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Atomic WAL snapshot swap from a completed staging DB onto an existing live DB file
 * when OS file rename cannot replace an open Windows handle held by another reader.
 * Drops FTS triggers for bulk copy + single FTS5 rebuild inside one BEGIN IMMEDIATE ... COMMIT
 * transaction so concurrent WAL readers only ever see old or new complete snapshots.
 *
 * Strictly isolates staging errors from live-index corruption: `indexDbPath` is ONLY quarantined
 * if opening/verifying `indexDbPath` ITSELF fails with a SQLite corruption error — NEVER when
 * `stagingDbPath` is missing, unreadable, or incomplete!
 */
export function publishStagingViaWal(stagingDbPath: string, indexDbPath: string): void {
  ensureSecureDir(path.dirname(indexDbPath));

  const openAndVerifyLive = (): Database => {
    const live = new Database(indexDbPath);
    secureChmod(indexDbPath, 0o600);
    try {
      live.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 10000;
        PRAGMA temp_store = MEMORY;
        ${TABLES_DDL}
        ${TRIGGERS_DDL}
      `);
      live.query("SELECT value FROM meta LIMIT 1").get();
      live.query("SELECT COUNT(*) AS c FROM docs").get();
      return live;
    } catch (err) {
      try {
        live.close(false);
      } catch {
        // ignore
      }
      throw err;
    }
  };

  try {
    // Step 1: Verify staging DB BEFORE touching or potentially quarantining the live index!
    verifyStagingDbReadable(stagingDbPath);

    // Step 2: Open and verify ONLY the live index; quarantine ONLY if the live index itself is corrupt.
    let live: Database;
    try {
      live = openAndVerifyLive();
    } catch (err) {
      if (!isCorruptSqliteError(err)) throw err;
      quarantineCorruptDbFiles(indexDbPath);
      live = openAndVerifyLive();
    }

    // Step 3: Both staging and live are verified healthy — perform atomic WAL swap.
    try {
      live.run("ATTACH DATABASE ? AS stg", [stagingDbPath]);
      try {
        live.exec("BEGIN IMMEDIATE;");
        try {
          live.exec(`
            DROP TRIGGER IF EXISTS docs_ai;
            DROP TRIGGER IF EXISTS docs_ad;
            DROP TRIGGER IF EXISTS docs_au;
          `);
          live.exec("DELETE FROM docs;");
          live.exec(`
            INSERT INTO docs(
              id, doc_key, session_id, project_id, directory, session_title,
              message_id, role, part_type, tool_name, ts, content
            )
            SELECT
              id, doc_key, session_id, project_id, directory, session_title,
              message_id, role, part_type, tool_name, ts, content
            FROM stg.docs;
          `);
          live.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild');");
          live.exec(TRIGGERS_DDL);
          ensureSessionSyncSchema(live);
          live.exec("DELETE FROM session_sync;");
          live.exec(`
            INSERT INTO session_sync(session_id, meta_sig, msg_sig, part_sig)
            SELECT session_id, meta_sig, msg_sig, part_sig FROM stg.session_sync;
          `);
          live.exec("DELETE FROM meta;");
          live.exec("INSERT INTO meta(key, value) SELECT key, value FROM stg.meta;");
          live.exec("COMMIT;");
        } catch (err) {
          try {
            live.exec("ROLLBACK;");
          } catch {
            // preserve original error
          }
          throw err;
        }
      } finally {
        try {
          live.exec("DETACH DATABASE stg;");
        } catch {
          // ignore
        }
      }
    } finally {
      try {
        live.close(true);
      } catch {
        try {
          live.close(false);
        } catch {
          // ignore
        }
      }
    }
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.unlinkSync(`${stagingDbPath}${suffix}`);
      } catch {
        // ignore
      }
    }
  }
}
