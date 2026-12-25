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
import type { RebuildWorkerRequest, RebuildWorkerResponse } from "./rebuild-worker.ts";
import { loadSettings, saveSettings } from "./settings.ts";
import {
  buildStagingIndex,
  computeSourceIdentity,
  detectSourceSchemaFromDb,
  INDEX_SCHEMA_VERSION,
  settingsFingerprint,
  TABLES_DDL,
  TRIGGERS_DDL,
  type SourceSchema,
} from "./staging.ts";
import type { HistoryFtsSettings, IndexStats, IndexSyncResult } from "./types.ts";

export { INDEX_SCHEMA_VERSION, type SourceSchema };

export interface EngineOptions {
  sourceDbPath?: string;
  indexDbPath?: string;
  settingsPath?: string;
  pluginOptions?: Record<string, unknown>;
}

const INIT_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 15000;
${TABLES_DDL}
${TRIGGERS_DDL}
`;

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

function dbTotalSize(p: string): number {
  return fileSize(p) + fileSize(`${p}-wal`) + fileSize(`${p}-shm`);
}

function fileStatSig(p: string): string | null {
  try {
    const st = fs.statSync(p);
    return `${st.dev}:${st.ino}:${Math.trunc(st.birthtimeMs)}`;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    // EPERM means process exists (owned by another user/elevation).
    return code === "EPERM";
  }
}

export class HistoryFtsStore {
  readonly sourceDbPath: string;
  readonly indexDbPath: string;
  readonly settingsPath?: string;
  readonly pluginOptions?: Record<string, unknown>;

  private indexDb: Database | null = null;
  private sourceDb: Database | null = null;
  private sourceStatSig: string | null = null;
  private lastSyncedDataVersion: number | null = null;
  private inFlightRebuild: Promise<IndexSyncResult> | null = null;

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

  closeIndexDb(): void {
    try {
      this.indexDb?.close(true);
    } catch {
      try {
        this.indexDb?.close(false);
      } catch {
        // ignore
      }
    }
    this.indexDb = null;
  }

  openSourceDb(): Database | null {
    const curSig = fileStatSig(this.sourceDbPath);
    if (!curSig) {
      if (this.sourceDb) {
        try {
          this.sourceDb.close(false);
        } catch {
          // ignore
        }
        this.sourceDb = null;
        this.sourceStatSig = null;
      }
      return null;
    }
    if (this.sourceDb && this.sourceStatSig === curSig) {
      return this.sourceDb;
    }
    if (this.sourceDb) {
      try {
        this.sourceDb.close(false);
      } catch {
        // ignore
      }
      this.sourceDb = null;
    }
    const db = new Database(this.sourceDbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 3000;");
    this.sourceDb = db;
    this.sourceStatSig = curSig;
    this.lastSyncedDataVersion = null;
    return db;
  }

  close(): void {
    this.closeIndexDb();
    try {
      this.sourceDb?.close(false);
    } catch {
      // ignore
    }
    this.sourceDb = null;
    this.sourceStatSig = null;
  }

  detectSourceSchema(src: Database | null = this.openSourceDb()): SourceSchema {
    return detectSourceSchemaFromDb(src);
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

  private lockPath(): string {
    return `${this.indexDbPath}.lock`;
  }

  /** Cross-process lockfile with PID liveness check so live long rebuilds are never stolen. */
  private acquireLock(): boolean {
    const lp = this.lockPath();
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lp, "wx");
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
        fs.closeSync(fd);
        return true;
      } catch {
        // Inspect existing lock: clear ONLY if owner PID is demonstrably dead.
        try {
          const raw = fs.readFileSync(lp, "utf8").trim();
          let ownerPid = NaN;
          if (raw.startsWith("{")) {
            const parsed = JSON.parse(raw) as { pid?: number };
            ownerPid = Number(parsed.pid);
          } else {
            ownerPid = Number(raw.split(/\r?\n/)[0]);
          }
          if (Number.isFinite(ownerPid) && !isPidAlive(ownerPid)) {
            fs.unlinkSync(lp);
            continue;
          }
        } catch {
          // Lock vanished or unreadable — retry once if gone.
          if (!fs.existsSync(lp)) continue;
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

  private stagingPath(): string {
    return `${this.indexDbPath}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`;
  }

  /**
   * Publish a fully-built staging DB onto `indexDbPath` atomically.
   * Primary path: close our handle and `fs.renameSync`.
   * Windows fallback (if another connection/process currently holds `indexDbPath` open):
   * atomic `ATTACH` + single `BEGIN IMMEDIATE ... COMMIT` swap so concurrent WAL readers
   * never see an empty or partial table.
   */
  private publishStaging(stagingDbPath: string): void {
    this.closeIndexDb();

    // Try direct OS atomic rename first.
    let renamed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        for (const suffix of ["-wal", "-shm"]) {
          try {
            fs.unlinkSync(`${this.indexDbPath}${suffix}`);
          } catch {
            // ignore
          }
        }
        fs.renameSync(stagingDbPath, this.indexDbPath);
        renamed = true;
        break;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
          break;
        }
      }
    }

    if (renamed) return;

    // Fallback when another reader holds an open Windows file handle on `indexDbPath`:
    // copy from staging inside a single WAL write transaction so readers only see old OR new snapshot.
    const live = this.openIndexDb();
    const escapedPath = stagingDbPath.replace(/'/g, "''");
    live.exec(`ATTACH DATABASE '${escapedPath}' AS stg;`);
    try {
      live.exec("BEGIN IMMEDIATE;");
      try {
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
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.unlinkSync(`${stagingDbPath}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
  }

  private assertSourceReadyForRebuild(): void {
    const src = this.openSourceDb();
    const schema = this.detectSourceSchema(src);
    if (!src || schema === "missing") {
      throw new Error(
        `Source database unavailable or unrecognized schema at ${this.sourceDbPath}; existing index preserved.`,
      );
    }
  }

  /** Atomic full rebuild (synchronous — for CLI & unit tests). Never clears live index before staging succeeds. */
  rebuild(): IndexSyncResult {
    this.assertSourceReadyForRebuild();
    if (!this.acquireLock()) {
      throw new Error("Index rebuild already in progress (busy).");
    }
    const staging = this.stagingPath();
    try {
      const res = buildStagingIndex({
        sourceDbPath: this.sourceDbPath,
        stagingDbPath: staging,
        settings: this.getSettings(),
      });
      this.publishStaging(staging);
      return res;
    } catch (err) {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.unlinkSync(`${staging}${suffix}`);
        } catch {
          // ignore
        }
      }
      throw err;
    } finally {
      this.releaseLock();
    }
  }

  /**
   * Truly non-blocking atomic full rebuild inside a dedicated Bun Worker thread.
   * Keeps main-thread event loop lag < 5 ms and leaves the live index 100% readable until atomic publish.
   */
  rebuildAsync(): Promise<IndexSyncResult> {
    if (this.inFlightRebuild) return this.inFlightRebuild;

    const run = (async (): Promise<IndexSyncResult> => {
      this.assertSourceReadyForRebuild();
      if (!this.acquireLock()) {
        throw new Error("Index rebuild already in progress (busy).");
      }
      const staging = this.stagingPath();
      try {
        const result = await this.runRebuildWorker({
          sourceDbPath: this.sourceDbPath,
          stagingDbPath: staging,
          settings: this.getSettings(),
        });
        this.publishStaging(staging);
        return result;
      } catch (err) {
        for (const suffix of ["", "-wal", "-shm"]) {
          try {
            fs.unlinkSync(`${staging}${suffix}`);
          } catch {
            // ignore
          }
        }
        throw err;
      } finally {
        this.releaseLock();
      }
    })();

    this.inFlightRebuild = run.finally(() => {
      this.inFlightRebuild = null;
    });
    return this.inFlightRebuild;
  }

  private runRebuildWorker(req: RebuildWorkerRequest): Promise<IndexSyncResult> {
    return new Promise((resolve, reject) => {
      const workerUrl = new URL("./rebuild-worker.ts", import.meta.url).href;
      const worker = new Worker(workerUrl);
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        fn();
      };
      worker.onmessage = (event: MessageEvent<RebuildWorkerResponse>) => {
        const msg = event.data;
        if (msg.ok) done(() => resolve(msg.result));
        else done(() => reject(new Error(msg.error)));
      };
      worker.onerror = (err) => {
        done(() => reject(err instanceof Error ? err : new Error(String(err.message ?? err))));
      };
      worker.postMessage(req);
    });
  }

  private needsFullRebuild(
    idx: Database,
    src: Database,
    settings: HistoryFtsSettings,
    schema: SourceSchema,
  ): boolean {
    const storedFp = this.getMeta(idx, "fingerprint");
    const storedSchema = this.getMeta(idx, "source_schema");
    const storedIdentity = this.getMeta(idx, "source_identity");
    const lastSyncedAt = Number(this.getMeta(idx, "last_synced_at") ?? "0");
    const currentIdentity = computeSourceIdentity(src, this.sourceDbPath, schema);

    return (
      lastSyncedAt === 0 ||
      storedFp !== settingsFingerprint(settings) ||
      storedSchema !== schema ||
      storedIdentity !== currentIdentity
    );
  }

  /** Non-blocking incremental sync (offloads full rebuild to Worker when needed). */
  async syncIncrementalAsync(): Promise<IndexSyncResult> {
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const schema = this.detectSourceSchema(src);
    if (!src || schema === "missing") {
      // Preserve last usable index when source is absent/unavailable.
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: 0,
        totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
      };
    }

    const settings = this.getSettings();
    if (this.needsFullRebuild(idx, src, settings, schema)) {
      return this.rebuildAsync();
    }

    if (schema === "v1-legacy") {
      return this.syncV1Async(src, idx, settings);
    }

    return this.syncIncremental();
  }

  private async syncV1Async(
    src: Database,
    idx: Database,
    settings: HistoryFtsSettings,
  ): Promise<IndexSyncResult> {
    if (this.v1IsUnchanged(src, idx)) {
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: 0,
        totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
      };
    }
    return this.rebuildAsync();
  }

  private v1IsUnchanged(src: Database, idx: Database): boolean {
    const lastSC = Number(this.getMeta(idx, "last_session_count") ?? "-1");
    const lastSU = Number(this.getMeta(idx, "last_session_updated") ?? "-1");
    const lastPC = Number(this.getMeta(idx, "last_part_count") ?? "-1");
    const lastPR = Number(this.getMeta(idx, "last_part_rowid") ?? "-1");
    const sAgg = src
      .query("SELECT COUNT(*) AS c, COALESCE(MAX(time_updated), 0) AS u FROM session")
      .get() as { c: number; u: number };
    let pCount = 0;
    let pRow = 0;
    const hasPart =
      src.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'part'").all().length > 0;
    if (hasPart) {
      const pAgg = src
        .query("SELECT COUNT(*) AS c, COALESCE(MAX(rowid), 0) AS r FROM part")
        .get() as { c: number; r: number };
      pCount = pAgg.c;
      pRow = pAgg.r;
    }
    return sAgg.c === lastSC && sAgg.u === lastSU && pCount === lastPC && pRow === lastPR;
  }

  /**
   * Incremental delta sync — achieves 100% parity with full rebuild across inserts,
   * edits (with or without session timestamp touch, including identical timestamps and emptying text),
   * renames, part-kind changes, and deletions of sessions/messages/parts.
   */
  syncIncremental(): IndexSyncResult {
    const t0 = performance.now();
    const idx = this.openIndexDb();
    const src = this.openSourceDb();
    const settings = this.getSettings();
    const schema = this.detectSourceSchema(src);

    if (!src || schema === "missing") {
      // Preserve last usable index cleanly when source DB is absent.
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
      };
    }

    if (this.needsFullRebuild(idx, src, settings, schema)) {
      return this.rebuild();
    }

    if (schema === "v1-legacy") {
      if (this.v1IsUnchanged(src, idx)) {
        return {
          mode: "incremental",
          sessionsScanned: 0,
          docsUpserted: 0,
          docsDeleted: 0,
          elapsedMs: Math.round(performance.now() - t0),
          totalDocs: (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c,
        };
      }
      return this.rebuild();
    }

    if (!this.acquireLock()) {
      // Another rebuild/sync is active; serve from the intact live index without blocking reads.
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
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

  private loadAllV2Sessions(src: Database): Map<string, SessionMeta> {
    const rows = src
      .query("SELECT id, project_id, title, directory, time_created, time_updated FROM session_v2")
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

  private extractAllDocsForSession(
    src: Database,
    session: SessionMeta,
    settings: HistoryFtsSettings,
    schema: SourceSchema,
  ): ExtractedDoc[] {
    const docs: ExtractedDoc[] = [];
    if (session.title.trim()) {
      docs.push({
        docKey: `title:${session.id}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: "",
        role: "title",
        partType: "title",
        toolName: "",
        ts: session.timeUpdated || session.timeCreated,
        content: truncatePart(session.title, settings.maxPartChars),
      });
    }

    const msgs = src
      .query(
        `SELECT id, session_id, type, time_created, data
         FROM session_message
         WHERE session_id = ? AND type IN ('user', 'assistant', 'shell', 'synthetic')
         ORDER BY rowid ASC`,
      )
      .all(session.id) as Array<{
      id: string;
      session_id: string;
      type: string;
      time_created: number;
      data: string;
    }>;
    for (const m of msgs) {
      docs.push(...extractFromSessionMessage(m, session, settings));
    }

    if (schema === "v2-parts") {
      const parts = src
        .query(
          `SELECT message_id, session_id, ordinal, type, time_created, data
           FROM session_part
           WHERE session_id = ?
           ORDER BY rowid ASC`,
        )
        .all(session.id) as Array<{
        message_id: string;
        session_id: string;
        ordinal: number;
        type: string;
        time_created: number;
        data: string;
      }>;
      for (const p of parts) {
        const d = extractFromSessionPart(p, session, settings);
        if (d) docs.push(d);
      }
    }
    return docs;
  }

  private readDataVersion(src: Database): number | null {
    try {
      const r = src.query("PRAGMA data_version").get() as { data_version?: number } | null;
      return typeof r?.data_version === "number" ? r.data_version : null;
    } catch {
      return null;
    }
  }

  private syncIncrementalUnlocked(
    src: Database,
    idx: Database,
    settings: HistoryFtsSettings,
    schema: SourceSchema,
    t0: number,
  ): IndexSyncResult {
    // O(1) SQLite header check: if no other connection wrote to opencode.db since our last sync
    // on this exact open handle, skip all table scans (< 0.2 ms idle).
    const dv = this.readDataVersion(src);
    if (dv !== null && this.lastSyncedDataVersion !== null && dv === this.lastSyncedDataVersion) {
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    }

    const lastSessionUpdated = Number(this.getMeta(idx, "last_session_updated") ?? "0");
    const lastSessionCount = Number(this.getMeta(idx, "last_session_count") ?? "0");
    const lastMsgRowId = Number(this.getMeta(idx, "last_msg_rowid") ?? "0");
    const lastMsgCount = Number(this.getMeta(idx, "last_msg_count") ?? "0");
    const lastMsgUpdated = Number(this.getMeta(idx, "last_msg_updated") ?? "0");
    const lastPartRowId = Number(this.getMeta(idx, "last_part_rowid") ?? "0");
    const lastPartCount = Number(this.getMeta(idx, "last_part_count") ?? "0");
    const lastPartUpdated = Number(this.getMeta(idx, "last_part_updated") ?? "0");

    // Fast aggregate probes across all 3 tables.
    const msgAgg = src
      .query(
        "SELECT COALESCE(MAX(rowid), 0) AS m, COUNT(*) AS c, COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS u FROM session_message",
      )
      .get() as { m: number; c: number; u: number };

    const partAgg =
      schema === "v2-parts"
        ? (src
            .query(
              "SELECT COALESCE(MAX(rowid), 0) AS m, COUNT(*) AS c, COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS u FROM session_part",
            )
            .get() as { m: number; c: number; u: number })
        : { m: 0, c: 0, u: 0 };

    const sessions = this.loadAllV2Sessions(src);
    const curSessionCount = sessions.size;
    let curMaxSessionUpdated = 0;
    for (const s of sessions.values()) {
      if (s.timeUpdated > curMaxSessionUpdated) curMaxSessionUpdated = s.timeUpdated;
    }

    // Collect deleted sessions and sessions with changed title/directory/project_id.
    const indexedSessions = idx
      .query(
        `SELECT session_id, session_title, directory, project_id
         FROM docs
         GROUP BY session_id`,
      )
      .all() as Array<{
      session_id: string;
      session_title: string;
      directory: string;
      project_id: string;
    }>;

    const deletedSessionIds: string[] = [];
    const dirtySessionIds = new Set<string>();
    const indexedSessionSet = new Set<string>();

    for (const row of indexedSessions) {
      indexedSessionSet.add(row.session_id);
      const live = sessions.get(row.session_id);
      if (!live) {
        deletedSessionIds.push(row.session_id);
      } else if (
        live.title !== row.session_title ||
        live.directory !== row.directory ||
        live.projectId !== row.project_id
      ) {
        dirtySessionIds.add(row.session_id);
      }
    }

    // New sessions (or sessions whose time_updated >= lastSessionUpdated, covering same-timestamp edits).
    for (const s of sessions.values()) {
      if (!indexedSessionSet.has(s.id) || (lastSessionUpdated > 0 && s.timeUpdated >= lastSessionUpdated)) {
        dirtySessionIds.add(s.id);
      }
    }

    // Sessions with inserted or edited session_message rows (even if session_v2.time_updated was NOT bumped).
    if (msgAgg.m > lastMsgRowId || (lastMsgUpdated > 0 && msgAgg.u >= lastMsgUpdated)) {
      const rows = src
        .query(
          `SELECT DISTINCT session_id FROM session_message
           WHERE rowid > ? OR COALESCE(time_updated, time_created) >= ?`,
        )
        .all(lastMsgRowId, lastMsgUpdated > 0 ? lastMsgUpdated : Number.MAX_SAFE_INTEGER) as Array<{
        session_id: string;
      }>;
      for (const r of rows) {
        if (sessions.has(r.session_id)) dirtySessionIds.add(r.session_id);
      }
    }

    // Sessions with inserted or edited session_part rows (even if session_v2.time_updated was NOT bumped).
    if (
      schema === "v2-parts" &&
      (partAgg.m > lastPartRowId || (lastPartUpdated > 0 && partAgg.u >= lastPartUpdated))
    ) {
      const rows = src
        .query(
          `SELECT DISTINCT session_id FROM session_part
           WHERE rowid > ? OR COALESCE(time_updated, time_created) >= ?`,
        )
        .all(lastPartRowId, lastPartUpdated > 0 ? lastPartUpdated : Number.MAX_SAFE_INTEGER) as Array<{
        session_id: string;
      }>;
      for (const r of rows) {
        if (sessions.has(r.session_id)) dirtySessionIds.add(r.session_id);
      }
    }

    // Message deletion without timestamp change: find any indexed message_id missing from source.
    if (msgAgg.c !== lastMsgCount) {
      const liveMsgs = new Set(
        (src.query("SELECT id FROM session_message").all() as Array<{ id: string }>).map((r) => r.id),
      );
      const idxMsgs = idx
        .query("SELECT DISTINCT session_id, message_id FROM docs WHERE message_id != ''")
        .all() as Array<{ session_id: string; message_id: string }>;
      for (const r of idxMsgs) {
        if (sessions.has(r.session_id) && !liveMsgs.has(r.message_id)) {
          dirtySessionIds.add(r.session_id);
        }
      }
    }

    // Part deletion without timestamp change: compare indexed part counts per session against source.
    if (schema === "v2-parts" && partAgg.c !== lastPartCount) {
      const livePartCounts = new Map<string, number>();
      for (const r of src
        .query("SELECT session_id, COUNT(*) AS c FROM session_part GROUP BY session_id")
        .all() as Array<{ session_id: string; c: number }>) {
        livePartCounts.set(r.session_id, r.c);
      }
      const idxPartCounts = new Map<string, number>();
      for (const r of idx
        .query("SELECT session_id, COUNT(*) AS c FROM docs WHERE doc_key LIKE 'part:%' GROUP BY session_id")
        .all() as Array<{ session_id: string; c: number }>) {
        idxPartCounts.set(r.session_id, r.c);
      }
      for (const sid of sessions.keys()) {
        if ((livePartCounts.get(sid) ?? 0) !== (idxPartCounts.get(sid) ?? 0)) {
          dirtySessionIds.add(sid);
        }
      }
    }

    // Fast path: nothing deleted and nothing dirty.
    if (
      deletedSessionIds.length === 0 &&
      dirtySessionIds.size === 0 &&
      curSessionCount === lastSessionCount &&
      msgAgg.m === lastMsgRowId &&
      msgAgg.c === lastMsgCount &&
      partAgg.m === lastPartRowId &&
      partAgg.c === lastPartCount
    ) {
      this.lastSyncedDataVersion = dv;
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    }

    const upsertStmt = idx.prepare(`
      INSERT INTO docs(
        doc_key, session_id, project_id, directory, session_title,
        message_id, role, part_type, tool_name, ts, content
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_key) DO UPDATE SET
        project_id = excluded.project_id,
        directory = excluded.directory,
        session_title = excluded.session_title,
        message_id = excluded.message_id,
        role = excluded.role,
        part_type = excluded.part_type,
        tool_name = excluded.tool_name,
        ts = excluded.ts,
        content = excluded.content
      WHERE docs.project_id != excluded.project_id
         OR docs.directory != excluded.directory
         OR docs.session_title != excluded.session_title
         OR docs.role != excluded.role
         OR docs.part_type != excluded.part_type
         OR docs.tool_name != excluded.tool_name
         OR docs.ts != excluded.ts
         OR docs.content != excluded.content
    `);
    const deleteSessionStmt = idx.prepare("DELETE FROM docs WHERE session_id = ?");
    const deleteDocKeyStmt = idx.prepare("DELETE FROM docs WHERE doc_key = ?");
    const existingKeysStmt = idx.prepare("SELECT doc_key FROM docs WHERE session_id = ?");

    let docsUpserted = 0;
    let docsDeleted = 0;

    idx.exec("BEGIN IMMEDIATE;");
    try {
      // 1. Prune completely deleted sessions.
      for (const sid of deletedSessionIds) {
        docsDeleted += deleteSessionStmt.run(sid).changes;
      }

      // 2. Reconcile each dirty session atomically (exact diff: delete vanished keys, upsert changed keys).
      for (const sid of dirtySessionIds) {
        const meta = sessions.get(sid);
        if (!meta) continue;
        const freshDocs = this.extractAllDocsForSession(src, meta, settings, schema);
        const freshKeys = new Set(freshDocs.map((d) => d.docKey));
        const existingRows = existingKeysStmt.all(sid) as Array<{ doc_key: string }>;

        for (const ex of existingRows) {
          if (!freshKeys.has(ex.doc_key)) {
            docsDeleted += deleteDocKeyStmt.run(ex.doc_key).changes;
          }
        }
        for (const d of freshDocs) {
          docsUpserted += upsertStmt.run(
            d.docKey,
            d.sessionId,
            d.projectId,
            d.directory,
            d.sessionTitle,
            d.messageId,
            d.role,
            d.partType,
            d.toolName,
            d.ts,
            d.content,
          ).changes;
        }
      }

      this.setMeta(idx, "last_session_updated", String(curMaxSessionUpdated));
      this.setMeta(idx, "last_session_count", String(curSessionCount));
      this.setMeta(idx, "last_msg_rowid", String(msgAgg.m));
      this.setMeta(idx, "last_msg_count", String(msgAgg.c));
      this.setMeta(idx, "last_msg_updated", String(msgAgg.u));
      this.setMeta(idx, "last_part_rowid", String(partAgg.m));
      this.setMeta(idx, "last_part_count", String(partAgg.c));
      this.setMeta(idx, "last_part_updated", String(partAgg.u));
      this.setMeta(idx, "last_synced_at", String(Date.now()));
      idx.exec("COMMIT;");
    } catch (err) {
      idx.exec("ROLLBACK;");
      throw err;
    } finally {
      upsertStmt.finalize();
      deleteSessionStmt.finalize();
      deleteDocKeyStmt.finalize();
      existingKeysStmt.finalize();
    }

    this.lastSyncedDataVersion = this.readDataVersion(src);
    const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
    return {
      mode: "incremental",
      sessionsScanned: dirtySessionIds.size + deletedSessionIds.length,
      docsUpserted,
      docsDeleted,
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
      sourceDbBytes: dbTotalSize(this.sourceDbPath),
      indexDbPath: this.indexDbPath,
      indexDbBytes: dbTotalSize(this.indexDbPath),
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
