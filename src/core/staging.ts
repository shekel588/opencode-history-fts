import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import {
  extractFromSessionMessage,
  extractFromSessionPart,
  truncatePart,
  type ExtractedDoc,
  type SessionMeta,
} from "./extract.ts";
import type { HistoryFtsSettings, IndexSyncResult } from "./types.ts";

export const INDEX_SCHEMA_VERSION = 3;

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
  msg_count INTEGER NOT NULL,
  msg_max_rowid INTEGER NOT NULL,
  msg_sum_rowid INTEGER NOT NULL,
  msg_sum_upd INTEGER NOT NULL,
  msg_sum_bytes INTEGER NOT NULL,
  part_count INTEGER NOT NULL,
  part_max_rowid INTEGER NOT NULL,
  part_sum_rowid INTEGER NOT NULL,
  part_sum_upd INTEGER NOT NULL,
  part_sum_bytes INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  content,
  content='docs',
  content_rowid='id',
  tokenize='trigram'
);
`;

export function settingsFingerprint(s: HistoryFtsSettings): string {
  return `v${INDEX_SCHEMA_VERSION}|r:${s.includeReasoning ? 1 : 0}|t:${s.includeTools ? 1 : 0}|m:${s.maxPartChars}`;
}

export function detectSourceSchemaFromDb(src: Database | null): SourceSchema {
  if (!src) return "missing";
  const rows = src
    .query("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const names = new Set(rows.map((r) => r.name));
  if (names.has("session_v2") && names.has("session_message")) {
    return names.has("session_part") ? "v2-parts" : "v2-inline";
  }
  if (names.has("session") && names.has("message")) {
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

export interface TableSessionStat {
  count: number;
  maxRowId: number;
  sumRowId: number;
  sumUpd: number;
  sumBytes: number;
}

export interface SessionSyncRow {
  sessionId: string;
  metaSig: string;
  msgCount: number;
  msgMaxRowId: number;
  msgSumRowId: number;
  msgSumUpd: number;
  msgSumBytes: number;
  partCount: number;
  partMaxRowId: number;
  partSumRowId: number;
  partSumUpd: number;
  partSumBytes: number;
}

export function sessionMetaSig(s: SessionMeta): string {
  return `${s.projectId}\0${s.directory}\0${s.title}\0${s.timeUpdated}`;
}

export function collectV2TableStats(
  src: Database,
  table: "session_message" | "session_part",
): Map<string, TableSessionStat> {
  const map = new Map<string, TableSessionStat>();
  const rows = src
    .query(
      `SELECT session_id,
              COUNT(*) AS c,
              COALESCE(MAX(rowid), 0) AS m,
              COALESCE(SUM(rowid), 0) AS s,
              COALESCE(SUM(COALESCE(time_updated, time_created, 0)), 0) AS u,
              COALESCE(SUM(COALESCE(octet_length(data), 0)), 0) AS b
       FROM ${table}
       GROUP BY session_id`,
    )
    .all() as Array<{
    session_id: string;
    c: number;
    m: number;
    s: number;
    u: number;
    b: number;
  }>;
  for (const r of rows) {
    map.set(r.session_id, {
      count: r.c,
      maxRowId: r.m,
      sumRowId: r.s,
      sumUpd: r.u,
      sumBytes: r.b,
    });
  }
  return map;
}

function tableHasColumn(db: Database, table: string, col: string): boolean {
  try {
    const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === col);
  } catch {
    return false;
  }
}

export function computeV1Signature(src: Database): string {
  const sigFor = (table: string, textCol: string): string => {
    const exists =
      src
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .all(table).length > 0;
    if (!exists) return "absent";
    const updExpr = tableHasColumn(src, table, "time_updated")
      ? "COALESCE(time_updated, time_created, 0)"
      : tableHasColumn(src, table, "time_created")
        ? "COALESCE(time_created, 0)"
        : "0";
    const lenExpr = tableHasColumn(src, table, textCol)
      ? `COALESCE(octet_length(${textCol}), 0)`
      : "0";
    const r = src
      .query(
        `SELECT COUNT(*) AS c,
                COALESCE(MAX(rowid), 0) AS m,
                COALESCE(SUM(rowid), 0) AS s,
                COALESCE(SUM(${updExpr}), 0) AS u,
                COALESCE(SUM(${lenExpr}), 0) AS b
         FROM ${table}`,
      )
      .get() as { c: number; m: number; s: number; u: number; b: number };
    return `${r.c}:${r.m}:${r.s}:${r.u}:${r.b}`;
  };
  return [
    sigFor("session", "title"),
    sigFor("message", "data"),
    sigFor("part", "data"),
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

  fs.mkdirSync(path.dirname(stagingDbPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${stagingDbPath}${suffix}`);
    } catch {
      // ignore
    }
  }

  const idx = new Database(stagingDbPath);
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
    setMeta(idx, "fingerprint", settingsFingerprint(settings));
    setMeta(idx, "source_schema", schema);
    setMeta(idx, "source_identity", identity);

    const upsert = track(idx.prepare(`
      INSERT INTO docs(
        doc_key, session_id, project_id, directory, session_title,
        message_id, role, part_type, tool_name, ts, content
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_key) DO UPDATE SET
        session_title = excluded.session_title,
        directory = excluded.directory,
        ts = excluded.ts,
        content = excluded.content
    `));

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

      // Capture exact per-session message/part stats on the same snapshot so incremental sync never misses edits or deletions.
      const msgStats = collectV2TableStats(src, "session_message");
      const partStats = schema === "v2-parts" ? collectV2TableStats(src, "session_part") : new Map<string, TableSessionStat>();
      const putSync = track(idx.prepare(`
        INSERT INTO session_sync(
          session_id, meta_sig,
          msg_count, msg_max_rowid, msg_sum_rowid, msg_sum_upd, msg_sum_bytes,
          part_count, part_max_rowid, part_sum_rowid, part_sum_upd, part_sum_bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `));
      idx.exec("BEGIN;");
      for (const meta of sessions.values()) {
        const ms = msgStats.get(meta.id);
        const ps = partStats.get(meta.id);
        putSync.run(
          meta.id,
          sessionMetaSig(meta),
          ms?.count ?? 0,
          ms?.maxRowId ?? 0,
          ms?.sumRowId ?? 0,
          ms?.sumUpd ?? 0,
          ms?.sumBytes ?? 0,
          ps?.count ?? 0,
          ps?.maxRowId ?? 0,
          ps?.sumRowId ?? 0,
          ps?.sumUpd ?? 0,
          ps?.sumBytes ?? 0,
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
 * Atomic WAL snapshot swap from a completed staging DB onto an existing live DB file
 * when OS file rename cannot replace an open Windows handle held by another reader.
 * Drops FTS triggers for bulk copy + single FTS5 rebuild inside one BEGIN IMMEDIATE ... COMMIT
 * transaction so concurrent WAL readers only ever see old or new complete snapshots.
 */
export function publishStagingViaWal(stagingDbPath: string, indexDbPath: string): void {
  fs.mkdirSync(path.dirname(indexDbPath), { recursive: true });
  const live = new Database(indexDbPath);
  try {
    live.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 10000;
      PRAGMA temp_store = MEMORY;
      ${TABLES_DDL}
      ${TRIGGERS_DDL}
    `);
    const escapedPath = stagingDbPath.replace(/'/g, "''");
    live.exec(`ATTACH DATABASE '${escapedPath}' AS stg;`);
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
        live.exec("DELETE FROM session_sync;");
        live.exec(`
          INSERT INTO session_sync(
            session_id, meta_sig,
            msg_count, msg_max_rowid, msg_sum_rowid, msg_sum_upd, msg_sum_bytes,
            part_count, part_max_rowid, part_sum_rowid, part_sum_upd, part_sum_bytes
          )
          SELECT
            session_id, meta_sig,
            msg_count, msg_max_rowid, msg_sum_rowid, msg_sum_upd, msg_sum_bytes,
            part_count, part_max_rowid, part_sum_rowid, part_sum_upd, part_sum_bytes
          FROM stg.session_sync;
        `);
        live.exec("DELETE FROM meta;");
        live.exec("INSERT INTO meta(key, value) SELECT key, value FROM stg.meta;");
        live.exec("COMMIT;");
      } catch (err) {
        live.exec("ROLLBACK;");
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
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.unlinkSync(`${stagingDbPath}${suffix}`);
      } catch {
        // ignore
      }
    }
  }
}
