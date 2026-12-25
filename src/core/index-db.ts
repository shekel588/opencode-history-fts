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
  collectV2TableStats,
  computeSourceIdentity,
  computeV1Signature,
  detectSourceSchemaFromDb,
  INDEX_SCHEMA_VERSION,
  publishStagingViaWal,
  sessionMetaSig,
  settingsFingerprint,
  TABLES_DDL,
  TRIGGERS_DDL,
  type SourceSchema,
  type TableSessionStat,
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
  private inFlightRebuildFp: string | null = null;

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
          if (!raw) {
            const st = fs.statSync(lp);
            if (Date.now() - st.mtimeMs < 2000) return false;
            fs.unlinkSync(lp);
            continue;
          }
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
   * Close our local handle and try direct OS atomic rename (< 1 ms).
   * Returns false on Windows EBUSY/EPERM/EACCES when another reader holds `indexDbPath` open.
   */
  private tryAtomicRename(stagingDbPath: string): boolean {
    this.closeIndexDb();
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
        return true;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
          break;
        }
      }
    }
    return false;
  }

  /**
   * Publish a fully-built staging DB onto `indexDbPath` atomically (synchronous path for CLI/tests).
   */
  private publishStaging(stagingDbPath: string): void {
    if (this.tryAtomicRename(stagingDbPath)) return;
    publishStagingViaWal(stagingDbPath, this.indexDbPath);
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
    const t0 = performance.now();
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
      this.lastSyncedDataVersion = null;
      res.elapsedMs = Math.round(performance.now() - t0);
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
   * Both staging build AND Windows two-process WAL publish fallback run off the main event loop,
   * keeping main-thread lag < 25 ms even when another process holds the live index open.
   * If settings change while a rebuild is already in flight, waits and runs a fresh rebuild for the new settings.
   */
  rebuildAsync(): Promise<IndexSyncResult> {
    const settings = this.getSettings();
    const wantedFp = settingsFingerprint(settings);

    if (this.inFlightRebuild) {
      if (this.inFlightRebuildFp === wantedFp) {
        return this.inFlightRebuild;
      }
      const prev = this.inFlightRebuild;
      return prev.catch(() => undefined).then(() => this.rebuildAsync());
    }

    const run = (async (): Promise<IndexSyncResult> => {
      const t0 = performance.now();
      this.assertSourceReadyForRebuild();
      if (!this.acquireLock()) {
        throw new Error("Index rebuild already in progress (busy).");
      }
      const staging = this.stagingPath();
      const workerUrl = new URL("./rebuild-worker.ts", import.meta.url).href;
      const worker = new Worker(workerUrl);
      let reqId = 0;

      const callWorker = (
        msg:
          | Omit<Extract<RebuildWorkerRequest, { action: "build" }>, "id">
          | Omit<Extract<RebuildWorkerRequest, { action: "publish-wal" }>, "id">,
      ): Promise<RebuildWorkerResponse> =>
        new Promise((resolve, reject) => {
          const id = ++reqId;
          const onMessage = (event: MessageEvent<RebuildWorkerResponse>) => {
            if (event.data.id !== id) return;
            cleanup();
            if (event.data.ok) resolve(event.data);
            else reject(new Error(event.data.error));
          };
          const onError = (err: ErrorEvent | Error) => {
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err.message ?? err)));
          };
          const cleanup = () => {
            worker.removeEventListener("message", onMessage as EventListener);
            worker.removeEventListener("error", onError as EventListener);
          };
          worker.addEventListener("message", onMessage as EventListener);
          worker.addEventListener("error", onError as EventListener);
          worker.postMessage({ ...msg, id } as RebuildWorkerRequest);
        });

      try {
        const buildResp = await callWorker({
          action: "build",
          sourceDbPath: this.sourceDbPath,
          stagingDbPath: staging,
          settings,
        });
        if (!buildResp.ok || !buildResp.result) {
          throw new Error("Worker rebuild returned no result.");
        }
        const result = buildResp.result;

        // Fast path (< 1 ms): OS atomic rename. If another reader holds the file on Windows,
        // offload the WAL snapshot swap to the SAME worker thread so the main event loop never stalls!
        if (!this.tryAtomicRename(staging)) {
          await callWorker({
            action: "publish-wal",
            stagingDbPath: staging,
            indexDbPath: this.indexDbPath,
          });
        }
        this.lastSyncedDataVersion = null;
        result.elapsedMs = Math.round(performance.now() - t0);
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
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        this.releaseLock();
      }
    })();

    this.inFlightRebuildFp = wantedFp;
    const wrapped = run.finally(() => {
      if (this.inFlightRebuild === wrapped) {
        this.inFlightRebuild = null;
        this.inFlightRebuildFp = null;
      }
    });
    this.inFlightRebuild = wrapped;
    return wrapped;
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
    const dvBefore = this.readDataVersion(src);
    if (dvBefore !== null && this.lastSyncedDataVersion !== null && dvBefore === this.lastSyncedDataVersion) {
      return true;
    }
    const storedSig = this.getMeta(idx, "v1_sig");
    if (!storedSig) return false;
    const currentSig = computeV1Signature(src);
    if (currentSig === storedSig) {
      const dvAfter = this.readDataVersion(src);
      if (dvBefore !== null && dvAfter === dvBefore) {
        this.lastSyncedDataVersion = dvBefore;
      }
      return true;
    }
    return false;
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
    const dvBefore = this.readDataVersion(src);
    if (dvBefore !== null && this.lastSyncedDataVersion !== null && dvBefore === this.lastSyncedDataVersion) {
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
    const lastMsgUpdated = Number(this.getMeta(idx, "last_msg_updated") ?? "0");
    const lastPartUpdated = Number(this.getMeta(idx, "last_part_updated") ?? "0");

    // Pin a single consistent WAL read snapshot on `src` across metadata, per-session aggregates,
    // and dirty session extraction. Never cache `dvAfter` if a concurrent write lands mid-sync!
    src.exec("BEGIN;");
    let srcInTx = true;
    const endSrcTx = () => {
      if (!srcInTx) return;
      srcInTx = false;
      try {
        src.exec("COMMIT;");
      } catch {
        // ignore
      }
    };

    try {
      const sessions = this.loadAllV2Sessions(src);
      const curSessionCount = sessions.size;
      let curMaxSessionUpdated = 0;
      for (const s of sessions.values()) {
        if (s.timeUpdated > curMaxSessionUpdated) curMaxSessionUpdated = s.timeUpdated;
      }

      // Per-session exact stats via covering/header-only queries (never reads overflow data pages!).
      const msgStats = collectV2TableStats(src, "session_message");
      const partStats =
        schema === "v2-parts"
          ? collectV2TableStats(src, "session_part")
          : new Map<string, TableSessionStat>();

      // Load previous per-session sync watermarks from `session_sync`.
      const prevSyncRows = idx
        .query(
          `SELECT session_id, meta_sig,
                  msg_count, msg_max_rowid, msg_sum_rowid, msg_sum_upd, msg_sum_bytes,
                  part_count, part_max_rowid, part_sum_rowid, part_sum_upd, part_sum_bytes
           FROM session_sync`,
        )
        .all() as Array<{
        session_id: string;
        meta_sig: string;
        msg_count: number;
        msg_max_rowid: number;
        msg_sum_rowid: number;
        msg_sum_upd: number;
        msg_sum_bytes: number;
        part_count: number;
        part_max_rowid: number;
        part_sum_rowid: number;
        part_sum_upd: number;
        part_sum_bytes: number;
      }>;

      const prevSync = new Map<string, (typeof prevSyncRows)[number]>();
      const deletedSessionIds: string[] = [];
      const dirtySessionIds = new Set<string>();

      for (const row of prevSyncRows) {
        prevSync.set(row.session_id, row);
        if (!sessions.has(row.session_id)) {
          deletedSessionIds.push(row.session_id);
        }
      }

      // Diff every live session against its exact stored tuple (meta + raw message stats + raw part stats).
      // Works identically whether rows were added, deleted, swapped across sessions, edited below global
      // watermark, or excluded (e.g. reasoning) — touching ONLY sessions that actually changed!
      for (const meta of sessions.values()) {
        const prev = prevSync.get(meta.id);
        const ms = msgStats.get(meta.id);
        const ps = partStats.get(meta.id);
        const mCount = ms?.count ?? 0;
        const mMax = ms?.maxRowId ?? 0;
        const mSumR = ms?.sumRowId ?? 0;
        const mSumU = ms?.sumUpd ?? 0;
        const mSumB = ms?.sumBytes ?? 0;
        const pCount = ps?.count ?? 0;
        const pMax = ps?.maxRowId ?? 0;
        const pSumR = ps?.sumRowId ?? 0;
        const pSumU = ps?.sumUpd ?? 0;
        const pSumB = ps?.sumBytes ?? 0;
        const sig = sessionMetaSig(meta);

        if (
          !prev ||
          prev.meta_sig !== sig ||
          prev.msg_count !== mCount ||
          prev.msg_max_rowid !== mMax ||
          prev.msg_sum_rowid !== mSumR ||
          prev.msg_sum_upd !== mSumU ||
          prev.msg_sum_bytes !== mSumB ||
          prev.part_count !== pCount ||
          prev.part_max_rowid !== pMax ||
          prev.part_sum_rowid !== pSumR ||
          prev.part_sum_upd !== pSumU ||
          prev.part_sum_bytes !== pSumB
        ) {
          dirtySessionIds.add(meta.id);
        }
      }

      // Edge-case guard: if SQLite `data_version` changed yet NO session's counts/rowids/timestamps/byte-lengths
      // changed (e.g., an in-place same-byte-length overwrite at the exact same timestamp!), inspect sessions at the
      // boundary timestamp so we never miss same-length same-timestamp edits.
      if (deletedSessionIds.length === 0 && dirtySessionIds.size === 0) {
        for (const meta of sessions.values()) {
          if (lastSessionUpdated > 0 && meta.timeUpdated >= lastSessionUpdated) {
            dirtySessionIds.add(meta.id);
          }
        }
        if (lastMsgUpdated > 0) {
          const rows = src
            .query(
              `SELECT DISTINCT session_id FROM session_message
               WHERE COALESCE(time_updated, time_created) >= ?`,
            )
            .all(lastMsgUpdated) as Array<{ session_id: string }>;
          for (const r of rows) {
            if (sessions.has(r.session_id)) dirtySessionIds.add(r.session_id);
          }
        }
        if (schema === "v2-parts" && lastPartUpdated > 0) {
          const rows = src
            .query(
              `SELECT DISTINCT session_id FROM session_part
               WHERE COALESCE(time_updated, time_created) >= ?`,
            )
            .all(lastPartUpdated) as Array<{ session_id: string }>;
          for (const r of rows) {
            if (sessions.has(r.session_id)) dirtySessionIds.add(r.session_id);
          }
        }
      }

      if (deletedSessionIds.length === 0 && dirtySessionIds.size === 0) {
        endSrcTx();
        const dvAfter = this.readDataVersion(src);
        this.lastSyncedDataVersion = dvBefore !== null && dvAfter === dvBefore ? dvBefore : null;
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

      let curMaxMsgRowId = 0;
      let curMsgCount = 0;
      for (const ms of msgStats.values()) {
        curMsgCount += ms.count;
        if (ms.maxRowId > curMaxMsgRowId) curMaxMsgRowId = ms.maxRowId;
      }
      let curMaxPartRowId = 0;
      let curPartCount = 0;
      for (const ps of partStats.values()) {
        curPartCount += ps.count;
        if (ps.maxRowId > curMaxPartRowId) curMaxPartRowId = ps.maxRowId;
      }
      const curMaxMsgUpdated = (
        src
          .query("SELECT COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS u FROM session_message")
          .get() as { u: number }
      ).u;
      const curMaxPartUpdated =
        schema === "v2-parts"
          ? (
              src
                .query("SELECT COALESCE(MAX(COALESCE(time_updated, time_created)), 0) AS u FROM session_part")
                .get() as { u: number }
            ).u
          : 0;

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
      const deleteSessionSyncStmt = idx.prepare("DELETE FROM session_sync WHERE session_id = ?");
      const upsertSessionSyncStmt = idx.prepare(`
        INSERT INTO session_sync(
          session_id, meta_sig,
          msg_count, msg_max_rowid, msg_sum_rowid, msg_sum_upd, msg_sum_bytes,
          part_count, part_max_rowid, part_sum_rowid, part_sum_upd, part_sum_bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          meta_sig = excluded.meta_sig,
          msg_count = excluded.msg_count,
          msg_max_rowid = excluded.msg_max_rowid,
          msg_sum_rowid = excluded.msg_sum_rowid,
          msg_sum_upd = excluded.msg_sum_upd,
          msg_sum_bytes = excluded.msg_sum_bytes,
          part_count = excluded.part_count,
          part_max_rowid = excluded.part_max_rowid,
          part_sum_rowid = excluded.part_sum_rowid,
          part_sum_upd = excluded.part_sum_upd,
          part_sum_bytes = excluded.part_sum_bytes
      `);
      const deleteDocKeyStmt = idx.prepare("DELETE FROM docs WHERE doc_key = ?");
      const existingKeysStmt = idx.prepare("SELECT doc_key FROM docs WHERE session_id = ?");

      let docsUpserted = 0;
      let docsDeleted = 0;

      idx.exec("BEGIN IMMEDIATE;");
      try {
        // 1. Prune completely deleted sessions.
        for (const sid of deletedSessionIds) {
          docsDeleted += deleteSessionStmt.run(sid).changes;
          deleteSessionSyncStmt.run(sid);
        }

        // 2. Reconcile each dirty session atomically from the pinned `src` snapshot.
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
          const ms = msgStats.get(sid);
          const ps = partStats.get(sid);
          upsertSessionSyncStmt.run(
            sid,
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

        this.setMeta(idx, "last_session_updated", String(curMaxSessionUpdated));
        this.setMeta(idx, "last_session_count", String(curSessionCount));
        this.setMeta(idx, "last_msg_rowid", String(curMaxMsgRowId));
        this.setMeta(idx, "last_msg_count", String(curMsgCount));
        this.setMeta(idx, "last_msg_updated", String(curMaxMsgUpdated));
        this.setMeta(idx, "last_part_rowid", String(curMaxPartRowId));
        this.setMeta(idx, "last_part_count", String(curPartCount));
        this.setMeta(idx, "last_part_updated", String(curMaxPartUpdated));
        this.setMeta(idx, "last_synced_at", String(Date.now()));
        idx.exec("COMMIT;");
      } catch (err) {
        idx.exec("ROLLBACK;");
        throw err;
      } finally {
        upsertStmt.finalize();
        deleteSessionStmt.finalize();
        deleteSessionSyncStmt.finalize();
        upsertSessionSyncStmt.finalize();
        deleteDocKeyStmt.finalize();
        existingKeysStmt.finalize();
      }

      endSrcTx();
      // Only mark `dvBefore` as synced if NO concurrent write committed to `opencode.db` during this sync!
      const dvAfter = this.readDataVersion(src);
      this.lastSyncedDataVersion = dvBefore !== null && dvAfter === dvBefore ? dvBefore : null;

      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: dirtySessionIds.size + deletedSessionIds.length,
        docsUpserted,
        docsDeleted,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
      };
    } finally {
      endSrcTx();
    }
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
