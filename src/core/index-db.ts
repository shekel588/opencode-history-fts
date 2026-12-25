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
import { getIndexDbPath, getSourceDbPath } from "./paths.ts";
import { loadSettings, saveSettings } from "./settings.ts";
import type { HistoryFtsSettings, IndexStats, IndexSyncResult } from "./types.ts";

export const INDEX_SCHEMA_VERSION = 1;

export type SourceSchema = "v2-parts" | "v2-inline" | "v1-legacy" | "missing";

export interface EngineOptions {
  sourceDbPath?: string;
  indexDbPath?: string;
  settingsPath?: string;
  pluginOptions?: Record<string, unknown>;
}

const TRIGGERS_DDL = `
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

const TABLES_DDL = `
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

CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  content,
  content='docs',
  content_rowid='id',
  tokenize='trigram'
);
`;

const INIT_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 15000;
${TABLES_DDL}
${TRIGGERS_DDL}
`;

function settingsFingerprint(s: HistoryFtsSettings): string {
  return `v${INDEX_SCHEMA_VERSION}|r:${s.includeReasoning ? 1 : 0}|t:${s.includeTools ? 1 : 0}|m:${s.maxPartChars}`;
}

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

export class HistoryFtsStore {
  readonly sourceDbPath: string;
  readonly indexDbPath: string;
  readonly settingsPath?: string;
  readonly pluginOptions?: Record<string, unknown>;

  private indexDb: Database | null = null;
  private sourceDb: Database | null = null;

  constructor(options: EngineOptions = {}) {
    this.sourceDbPath = options.sourceDbPath ?? getSourceDbPath();
    this.indexDbPath = options.indexDbPath ?? getIndexDbPath();
    this.settingsPath = options.settingsPath;
    this.pluginOptions = options.pluginOptions;
  }

  getSettings(): HistoryFtsSettings {
    return loadSettings(this.pluginOptions, this.settingsPath);
  }

  updateSettings(patch: Partial<HistoryFtsSettings>): {
    settings: HistoryFtsSettings;
    requiresRebuild: boolean;
  } {
    return saveSettings(patch, this.pluginOptions, this.settingsPath);
  }

  openIndexDb(): Database {
    if (this.indexDb) return this.indexDb;
    fs.mkdirSync(path.dirname(this.indexDbPath), { recursive: true });
    const db = new Database(this.indexDbPath);
    db.exec(INIT_DDL);
    this.indexDb = db;
    return db;
  }

  openSourceDb(): Database | null {
    if (!fs.existsSync(this.sourceDbPath)) return null;
    if (this.sourceDb) return this.sourceDb;
    const db = new Database(this.sourceDbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 3000;");
    this.sourceDb = db;
    return db;
  }

  close(): void {
    try {
      this.indexDb?.close(false);
    } catch {
      // ignore
    }
    try {
      this.sourceDb?.close(false);
    } catch {
      // ignore
    }
    this.indexDb = null;
    this.sourceDb = null;
  }

  detectSourceSchema(src: Database | null = this.openSourceDb()): SourceSchema {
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

  private getMeta(db: Database, key: string): string | null {
    const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  private setMeta(db: Database, key: string, value: string): void {
    db.run(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  }

  private loadAllV2Sessions(src: Database): Map<string, SessionMeta> {
    const rows = src
      .query(
        "SELECT id, project_id, title, directory, time_created, time_updated FROM session_v2",
      )
      .all() as Array<{
      id: string;
      project_id: string | null;
      title: string | null;
      directory: string | null;
      time_created: number | null;
      time_updated: number | null;
    }>;

    const map = new Map<string, SessionMeta>();
    for (const r of rows) {
      map.set(r.id, {
        id: r.id,
        projectId: r.project_id ?? "global",
        title: r.title ?? "",
        directory: r.directory ?? "",
        timeCreated: r.time_created ?? 0,
        timeUpdated: r.time_updated ?? r.time_created ?? 0,
      });
    }
    return map;
  }

  private makeUpsertStmt(db: Database) {
    return db.prepare(`
      INSERT INTO docs(
        doc_key, session_id, project_id, directory, session_title,
        message_id, role, part_type, tool_name, ts, content
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_key) DO UPDATE SET
        session_title = excluded.session_title,
        directory = excluded.directory,
        ts = excluded.ts,
        content = excluded.content
      WHERE docs.content != excluded.content
         OR docs.session_title != excluded.session_title
         OR docs.ts != excluded.ts
    `);
  }

  private runUpsert(
    stmt: ReturnType<HistoryFtsStore["makeUpsertStmt"]>,
    doc: ExtractedDoc,
  ): number {
    const res = stmt.run(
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
    );
    return res.changes;
  }

  private lockPath(): string {
    return `${this.indexDbPath}.lock`;
  }

  /** Cross-process lockfile guard so CLI and OpenCode server never collide on SQLITE_BUSY. */
  private acquireLock(): boolean {
    const lp = this.lockPath();
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lp, "wx");
        fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
        fs.closeSync(fd);
        return true;
      } catch {
        // Clear stale lock older than 120s.
        try {
          const stat = fs.statSync(lp);
          if (Date.now() - stat.mtimeMs > 120_000) {
            fs.unlinkSync(lp);
            continue;
          }
        } catch {
          continue;
        }
        return false;
      }
    }
    return false;
  }

  private releaseLock(): void {
    try {
      fs.unlinkSync(this.lockPath());
    } catch {
      // ignore
    }
  }

  /** Full clean rebuild of the sidecar FTS5 trigram index (synchronous, for CLI & tests). */
  rebuild(): IndexSyncResult {
    if (!this.acquireLock()) {
      const idx = this.openIndexDb();
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return { mode: "full", sessionsScanned: 0, docsUpserted: 0, elapsedMs: 0, totalDocs };
    }
    try {
      return this.rebuildUnlocked();
    } finally {
      this.releaseLock();
    }
  }

  /** Drop & recreate tables without triggers for fast bulk FTS5 rebuild with zero delete-tombstone WAL. */
  private resetForBulkLoad(idx: Database, settings: HistoryFtsSettings): void {
    idx.exec(`
      DROP TRIGGER IF EXISTS docs_ai;
      DROP TRIGGER IF EXISTS docs_ad;
      DROP TRIGGER IF EXISTS docs_au;
      DROP TABLE IF EXISTS docs_fts;
      DROP TABLE IF EXISTS docs;
      DROP TABLE IF EXISTS meta;
    `);
    idx.exec(TABLES_DDL);
    idx.exec("BEGIN IMMEDIATE;");
    try {
      this.setMeta(idx, "schema_version", String(INDEX_SCHEMA_VERSION));
      this.setMeta(idx, "fingerprint", settingsFingerprint(settings));
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    }
  }

  /** Finalize bulk load: build compact FTS5 trigram index in one pass, restore triggers, compact file. */
  private finalizeBulkFts(idx: Database): void {
    idx.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild');");
    idx.exec(TRIGGERS_DDL);
    try {
      idx.exec("VACUUM;");
      idx.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if another reader is attached
    }
  }

  /**
   * Non-blocking chunked full rebuild that yields to the event loop between small batches
   * so OpenCode Server HTTP/RPC requests remain 100% responsive during initial indexing.
   */
  async rebuildAsync(): Promise<IndexSyncResult> {
    if (!this.acquireLock()) {
      const idx = this.openIndexDb();
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return { mode: "full", sessionsScanned: 0, docsUpserted: 0, elapsedMs: 0, totalDocs };
    }
    const yieldLoop = () => new Promise<void>((r) => setTimeout(r, 0));
    try {
      const t0 = performance.now();
      const idx = this.openIndexDb();
      const src = this.openSourceDb();
      const settings = this.getSettings();
      const schema = this.detectSourceSchema(src);

      this.resetForBulkLoad(idx, settings);

      if (!src || schema === "missing") {
        this.finalizeBulkFts(idx);
        this.setMeta(idx, "last_synced_at", String(Date.now()));
        return {
          mode: "full",
          sessionsScanned: 0,
          docsUpserted: 0,
          elapsedMs: Math.round(performance.now() - t0),
          totalDocs: 0,
        };
      }
      if (schema === "v1-legacy") {
        const res = this.rebuildV1(src, idx, settings, t0);
        this.finalizeBulkFts(idx);
        return res;
      }

      const sessions = this.loadAllV2Sessions(src);
      const upsert = this.makeUpsertStmt(idx);
      let docsUpserted = 0;
      let maxSessionUpdated = 0;
      let maxMsgRowId = 0;
      let maxPartRowId = 0;

      idx.exec("BEGIN IMMEDIATE;");
      try {
        for (const s of sessions.values()) {
          if (s.timeUpdated > maxSessionUpdated) maxSessionUpdated = s.timeUpdated;
          if (!s.title.trim()) continue;
          docsUpserted += this.runUpsert(upsert, {
            docKey: `title:${s.id}`,
            sessionId: s.id,
            projectId: s.projectId,
            directory: s.directory,
            sessionTitle: s.title,
            messageId: "",
            role: "title",
            partType: "title",
            toolName: "",
            ts: s.timeUpdated || s.timeCreated,
            content: truncatePart(s.title, settings.maxPartChars),
          });
        }
        idx.exec("COMMIT;");
      } catch (err) {
        idx.exec("ROLLBACK;");
        throw err;
      }
      await yieldLoop();

      const BATCH = 1000;
      let cursor = 0;
      const msgQuery = src.prepare(
        `SELECT rowid, id, session_id, type, time_created, data
         FROM session_message
         WHERE rowid > ? AND type IN ('user', 'assistant', 'shell', 'synthetic')
         ORDER BY rowid ASC
         LIMIT ?`,
      );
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
        idx.exec("BEGIN IMMEDIATE;");
        try {
          for (const r of rows) {
            cursor = r.rowid;
            if (r.rowid > maxMsgRowId) maxMsgRowId = r.rowid;
            const session = sessions.get(r.session_id);
            if (!session) continue;
            for (const d of extractFromSessionMessage(r, session, settings)) {
              docsUpserted += this.runUpsert(upsert, d);
            }
          }
          idx.exec("COMMIT;");
        } catch (err) {
          idx.exec("ROLLBACK;");
          throw err;
        }
        await yieldLoop();
      }

      const trueMaxMsg = src
        .query("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_message")
        .get() as { m: number };
      maxMsgRowId = Math.max(maxMsgRowId, trueMaxMsg.m);

      if (schema === "v2-parts") {
        let partCursor = 0;
        const partQuery = src.prepare(
          `SELECT rowid, message_id, session_id, ordinal, type, time_created, data
           FROM session_part
           WHERE rowid > ?
           ORDER BY rowid ASC
           LIMIT ?`,
        );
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
          idx.exec("BEGIN IMMEDIATE;");
          try {
            for (const r of rows) {
              partCursor = r.rowid;
              if (r.rowid > maxPartRowId) maxPartRowId = r.rowid;
              const session = sessions.get(r.session_id);
              if (!session) continue;
              const doc = extractFromSessionPart(r, session, settings);
              if (doc) docsUpserted += this.runUpsert(upsert, doc);
            }
            idx.exec("COMMIT;");
          } catch (err) {
            idx.exec("ROLLBACK;");
            throw err;
          }
          await yieldLoop();
        }
      }

      await yieldLoop();
      this.finalizeBulkFts(idx);

      idx.exec("BEGIN IMMEDIATE;");
      try {
        this.setMeta(idx, "source_schema", schema);
        this.setMeta(idx, "last_session_updated", String(maxSessionUpdated));
        this.setMeta(idx, "last_msg_rowid", String(maxMsgRowId));
        this.setMeta(idx, "last_part_rowid", String(maxPartRowId));
        this.setMeta(idx, "last_synced_at", String(Date.now()));
        idx.exec("COMMIT;");
      } catch (err) {
        idx.exec("ROLLBACK;");
        throw err;
      }

      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "full",
        sessionsScanned: sessions.size,
        docsUpserted,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    } finally {
      this.releaseLock();
    }
  }

  private rebuildUnlocked(): IndexSyncResult {
    const t0 = performance.now();
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const settings = this.getSettings();
    const schema = this.detectSourceSchema(src);

    this.resetForBulkLoad(idx, settings);

    if (!src || schema === "missing") {
      this.finalizeBulkFts(idx);
      this.setMeta(idx, "last_synced_at", String(Date.now()));
      return {
        mode: "full",
        sessionsScanned: 0,
        docsUpserted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs: 0,
      };
    }

    if (schema === "v1-legacy") {
      const res = this.rebuildV1(src, idx, settings, t0);
      this.finalizeBulkFts(idx);
      return res;
    }

    const sessions = this.loadAllV2Sessions(src);
    const upsert = this.makeUpsertStmt(idx);
    let docsUpserted = 0;
    let maxSessionUpdated = 0;
    let maxMsgRowId = 0;
    let maxPartRowId = 0;

    // 1. Session titles
    idx.exec("BEGIN IMMEDIATE;");
    try {
      for (const s of sessions.values()) {
        if (s.timeUpdated > maxSessionUpdated) maxSessionUpdated = s.timeUpdated;
        if (!s.title.trim()) continue;
        docsUpserted += this.runUpsert(upsert, {
          docKey: `title:${s.id}`,
          sessionId: s.id,
          projectId: s.projectId,
          directory: s.directory,
          sessionTitle: s.title,
          messageId: "",
          role: "title",
          partType: "title",
          toolName: "",
          ts: s.timeUpdated || s.timeCreated,
          content: truncatePart(s.title, settings.maxPartChars),
        });
      }
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    }

    // 2. session_message (user + shell + legacy V2.0-2.5 inline assistant content)
    // Stream in rowid chunks to keep peak memory low on 800MB+ databases.
    const BATCH = 2000;
    let cursor = 0;
    const msgQuery = src.prepare(
      `SELECT rowid, id, session_id, type, time_created, data
       FROM session_message
       WHERE rowid > ? AND type IN ('user', 'assistant', 'shell', 'synthetic')
       ORDER BY rowid ASC
       LIMIT ?`,
    );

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

      idx.exec("BEGIN IMMEDIATE;");
      try {
        for (const r of rows) {
          cursor = r.rowid;
          if (r.rowid > maxMsgRowId) maxMsgRowId = r.rowid;
          const session = sessions.get(r.session_id);
          if (!session) continue;
          const docs = extractFromSessionMessage(r, session, settings);
          for (const d of docs) {
            docsUpserted += this.runUpsert(upsert, d);
          }
        }
        idx.exec("COMMIT;");
      } catch (err) {
        idx.exec("ROLLBACK;");
        throw err;
      }
    }

    // Capture true max rowid (including non-user/assistant message types so incremental skips them).
    const trueMaxMsg = src
      .query("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_message")
      .get() as { m: number };
    maxMsgRowId = Math.max(maxMsgRowId, trueMaxMsg.m);

    // 3. session_part (OpenCode V2.6+ assistant text, tool, reasoning, patch)
    if (schema === "v2-parts") {
      let partCursor = 0;
      const partQuery = src.prepare(
        `SELECT rowid, message_id, session_id, ordinal, type, time_created, data
         FROM session_part
         WHERE rowid > ?
         ORDER BY rowid ASC
         LIMIT ?`,
      );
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

        idx.exec("BEGIN IMMEDIATE;");
        try {
          for (const r of rows) {
            partCursor = r.rowid;
            if (r.rowid > maxPartRowId) maxPartRowId = r.rowid;
            const session = sessions.get(r.session_id);
            if (!session) continue;
            const doc = extractFromSessionPart(r, session, settings);
            if (doc) docsUpserted += this.runUpsert(upsert, doc);
          }
          idx.exec("COMMIT;");
        } catch (err) {
          idx.exec("ROLLBACK;");
          throw err;
        }
      }
    }

    this.finalizeBulkFts(idx);

    const now = Date.now();
    idx.exec("BEGIN IMMEDIATE;");
    try {
      this.setMeta(idx, "source_schema", schema);
      this.setMeta(idx, "last_session_updated", String(maxSessionUpdated));
      this.setMeta(idx, "last_msg_rowid", String(maxMsgRowId));
      this.setMeta(idx, "last_part_rowid", String(maxPartRowId));
      this.setMeta(idx, "last_synced_at", String(now));
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    }

    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
    return {
      mode: "full",
      sessionsScanned: sessions.size,
      docsUpserted,
      elapsedMs: Math.round(performance.now() - t0),
      totalDocs,
    };
  }

  private rebuildV1(
    src: Database,
    idx: Database,
    settings: HistoryFtsSettings,
    t0: number,
  ): IndexSyncResult {
    const upsert = this.makeUpsertStmt(idx);
    const sessions = new Map<string, SessionMeta>();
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

    let docsUpserted = 0;
    idx.exec("BEGIN IMMEDIATE;");
    try {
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
          docsUpserted += this.runUpsert(upsert, {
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
      if (pTables.length > 0) {
        const parts = src
          .query("SELECT id, message_id, session_id, time_created, data FROM part")
          .all() as Array<{
          id: string;
          message_id: string;
          session_id: string;
          time_created: number;
          data: string;
        }>;
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          const session = sessions.get(p.session_id);
          if (!session) continue;
          let type = "text";
          try {
            const parsed = JSON.parse(p.data) as { type?: string };
            if (typeof parsed.type === "string") type = parsed.type;
          } catch {
            continue;
          }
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
          );
          if (doc) docsUpserted += this.runUpsert(upsert, doc);
        }
      }
      this.setMeta(idx, "source_schema", "v1-legacy");
      this.setMeta(idx, "last_synced_at", String(Date.now()));
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    }
    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
    return {
      mode: "full",
      sessionsScanned: sessions.size,
      docsUpserted,
      elapsedMs: Math.round(performance.now() - t0),
      totalDocs,
    };
  }

  /** Non-blocking incremental sync (falls back to chunked rebuildAsync when needed). */
  async syncIncrementalAsync(): Promise<IndexSyncResult> {
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const settings = this.getSettings();
    const schema = this.detectSourceSchema(src);
    if (!src || schema === "missing") {
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        elapsedMs: 0,
        totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
      };
    }
    const storedFp = this.getMeta(idx, "fingerprint");
    const storedSchema = this.getMeta(idx, "source_schema");
    const lastSyncedAt = Number(this.getMeta(idx, "last_synced_at") ?? "0");
    if (storedFp !== settingsFingerprint(settings) || storedSchema !== schema || lastSyncedAt === 0) {
      return this.rebuildAsync();
    }
    return this.syncIncremental();
  }

  /**
   * Incremental delta sync — typically completes in < 2 ms when idle.
   * Falls back to full rebuild automatically if index is empty, schema changed,
   * or indexing settings (includeReasoning/includeTools/maxPartChars) changed.
   */
  syncIncremental(): IndexSyncResult {
    const t0 = performance.now();
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const settings = this.getSettings();
    const schema = this.detectSourceSchema(src);

    if (!src || schema === "missing") {
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
      };
    }

    const storedFp = this.getMeta(idx, "fingerprint");
    const storedSchema = this.getMeta(idx, "source_schema");
    const lastSyncedAt = Number(this.getMeta(idx, "last_synced_at") ?? "0");
    if (
      storedFp !== settingsFingerprint(settings) ||
      storedSchema !== schema ||
      lastSyncedAt === 0
    ) {
      return this.rebuild();
    }

    if (schema === "v1-legacy") {
      return this.rebuild();
    }

    if (!this.acquireLock()) {
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    }
    try {
      return this.syncIncrementalUnlocked(src, idx, settings, schema, t0);
    } finally {
      this.releaseLock();
    }
  }

  private syncIncrementalUnlocked(
    src: Database,
    idx: Database,
    settings: HistoryFtsSettings,
    schema: SourceSchema,
    t0: number,
  ): IndexSyncResult {

    const lastSessionUpdated = Number(this.getMeta(idx, "last_session_updated") ?? "0");
    const lastMsgRowId = Number(this.getMeta(idx, "last_msg_rowid") ?? "0");
    const lastPartRowId = Number(this.getMeta(idx, "last_part_rowid") ?? "0");

    // Fast O(1) watermark probe before doing any work.
    const curMaxMsg = (
      src.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_message").get() as { m: number }
    ).m;
    const curMaxPart =
      schema === "v2-parts"
        ? (
            src.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_part").get() as {
              m: number;
            }
          ).m
        : 0;
    const updatedSessions = src
      .query(
        `SELECT id, project_id, title, directory, time_created, time_updated
         FROM session_v2
         WHERE time_updated > ?`,
      )
      .all(lastSessionUpdated) as Array<{
      id: string;
      project_id: string | null;
      title: string | null;
      directory: string | null;
      time_created: number | null;
      time_updated: number | null;
    }>;

    // Source DB shrank/replaced? Rebuild cleanly (lock already held).
    if (curMaxMsg < lastMsgRowId || curMaxPart < lastPartRowId) {
      return this.rebuildUnlocked();
    }

    if (
      updatedSessions.length === 0 &&
      curMaxMsg === lastMsgRowId &&
      curMaxPart === lastPartRowId
    ) {
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    }

    const sessions = this.loadAllV2Sessions(src);
    const upsert = this.makeUpsertStmt(idx);
    let docsUpserted = 0;
    let newMaxSessionUpdated = lastSessionUpdated;

    idx.exec("BEGIN IMMEDIATE;");
    try {
      // 1. Updated session titles + in-place modified parts/messages in active sessions
      const partBySessionStmt =
        schema === "v2-parts"
          ? src.prepare(
              `SELECT rowid, message_id, session_id, ordinal, type, time_created, data
               FROM session_part
               WHERE session_id = ? AND time_updated >= ?`,
            )
          : null;
      const msgBySessionStmt = src.prepare(
        `SELECT rowid, id, session_id, type, time_created, data
         FROM session_message
         WHERE session_id = ? AND time_updated >= ? AND type IN ('user', 'assistant', 'shell', 'synthetic')`,
      );

      for (const r of updatedSessions) {
        const meta = sessions.get(r.id);
        if (!meta) continue;
        if (meta.timeUpdated > newMaxSessionUpdated) newMaxSessionUpdated = meta.timeUpdated;
        if (meta.title.trim()) {
          docsUpserted += this.runUpsert(upsert, {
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
        // Catch in-place updated messages/parts (e.g. tool moving running -> completed).
        const modMsgs = msgBySessionStmt.all(meta.id, lastSessionUpdated) as Array<{
          rowid: number;
          id: string;
          session_id: string;
          type: string;
          time_created: number;
          data: string;
        }>;
        for (const m of modMsgs) {
          for (const d of extractFromSessionMessage(m, meta, settings)) {
            docsUpserted += this.runUpsert(upsert, d);
          }
        }
        if (partBySessionStmt) {
          const modParts = partBySessionStmt.all(meta.id, lastSessionUpdated) as Array<{
            rowid: number;
            message_id: string;
            session_id: string;
            ordinal: number;
            type: string;
            time_created: number;
            data: string;
          }>;
          for (const p of modParts) {
            const doc = extractFromSessionPart(p, meta, settings);
            if (doc) docsUpserted += this.runUpsert(upsert, doc);
          }
        }
      }

      // 2. Newly inserted session_message rows
      if (curMaxMsg > lastMsgRowId) {
        const newMsgs = src
          .query(
            `SELECT rowid, id, session_id, type, time_created, data
             FROM session_message
             WHERE rowid > ? AND type IN ('user', 'assistant', 'shell', 'synthetic')
             ORDER BY rowid ASC`,
          )
          .all(lastMsgRowId) as Array<{
          rowid: number;
          id: string;
          session_id: string;
          type: string;
          time_created: number;
          data: string;
        }>;
        for (const m of newMsgs) {
          const meta = sessions.get(m.session_id);
          if (!meta) continue;
          for (const d of extractFromSessionMessage(m, meta, settings)) {
            docsUpserted += this.runUpsert(upsert, d);
          }
        }
      }

      // 3. Newly inserted session_part rows
      if (schema === "v2-parts" && curMaxPart > lastPartRowId) {
        const newParts = src
          .query(
            `SELECT rowid, message_id, session_id, ordinal, type, time_created, data
             FROM session_part
             WHERE rowid > ?
             ORDER BY rowid ASC`,
          )
          .all(lastPartRowId) as Array<{
          rowid: number;
          message_id: string;
          session_id: string;
          ordinal: number;
          type: string;
          time_created: number;
          data: string;
        }>;
        for (const p of newParts) {
          const meta = sessions.get(p.session_id);
          if (!meta) continue;
          const doc = extractFromSessionPart(p, meta, settings);
          if (doc) docsUpserted += this.runUpsert(upsert, doc);
        }
      }

      this.setMeta(idx, "last_session_updated", String(newMaxSessionUpdated));
      this.setMeta(idx, "last_msg_rowid", String(curMaxMsg));
      this.setMeta(idx, "last_part_rowid", String(curMaxPart));
      this.setMeta(idx, "last_synced_at", String(Date.now()));
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    }

    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
    return {
      mode: "incremental",
      sessionsScanned: updatedSessions.length,
      docsUpserted,
      elapsedMs: Math.round(performance.now() - t0),
      totalDocs,
    };
  }

  getStats(): IndexStats {
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const schema = this.detectSourceSchema(src);
    const settings = this.getSettings();
    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
    const totalSessions = (
      idx.query("SELECT COUNT(DISTINCT session_id) AS c FROM docs").get() as { c: number }
    ).c;
    const grouped = idx
      .query("SELECT part_type, COUNT(*) AS c FROM docs GROUP BY part_type")
      .all() as Array<{ part_type: string; c: number }>;
    const byPartType: Record<string, number> = {};
    for (const row of grouped) byPartType[row.part_type] = row.c;

    return {
      sourceDbPath: this.sourceDbPath,
      sourceDbExists: fs.existsSync(this.sourceDbPath),
      sourceDbBytes: fileSize(this.sourceDbPath),
      indexDbPath: this.indexDbPath,
      indexDbBytes: fileSize(this.indexDbPath),
      schemaVersion: INDEX_SCHEMA_VERSION,
      sourceSchema: schema,
      totalDocs,
      totalSessions,
      byPartType,
      lastSyncedAt: Number(this.getMeta(idx, "last_synced_at") ?? "0"),
      settings,
    };
  }
}
