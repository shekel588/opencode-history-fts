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
import { ensureSecureDir, loadSettings, saveSettings, secureChmod } from "./settings.ts";
import {
  buildStagingIndex,
  collectV2TableSignatures,
  computeSourceIdentity,
  computeV1Signature,
  detectSourceSchemaFromDb,
  DOCS_UPSERT_IF_CHANGED_SQL,
  getMeta,
  hasCurrentSessionSyncSchema,
  INDEX_FORMAT_VERSION,
  INDEX_SCHEMA_VERSION,
  isCorruptSqliteError,
  isManagedStagingFileName,
  loadAllV2Sessions,
  publishStagingViaWal,
  quarantineCorruptDbFiles,
  SESSION_SYNC_UPSERT_SQL,
  sessionMetaSig,
  setMeta,
  settingsFingerprint,
  TABLES_DDL,
  TRIGGERS_DDL,
  verifyStagingDbReadable,
  type SourceSchema,
  type StagingExpectation,
} from "./staging.ts";
import {
  RPC_PROTOCOL_VERSION,
  type HistoryFtsSettings,
  type IndexStats,
  type IndexSyncResult,
} from "./types.ts";

export { INDEX_FORMAT_VERSION, INDEX_SCHEMA_VERSION, type SourceSchema };

export interface EngineOptions {
  sourceDbPath?: string;
  indexDbPath?: string;
  settingsPath?: string;
  pluginOptions?: Record<string, unknown>;
  lockTtlMs?: number;
  workerTimeoutMs?: number;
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

const DEFAULT_LOCK_TTL_MS = 15 * 60 * 1000;
const DEFAULT_WORKER_TIMEOUT_MS = 300_000;

export class HistoryFtsStore {
  readonly sourceDbPath: string;
  readonly indexDbPath: string;
  readonly settingsPath?: string;
  readonly pluginOptions?: Record<string, unknown>;
  private readonly lockTtlMs: number;
  private readonly workerTimeoutMs: number;

  private indexDb: Database | null = null;
  private sourceDb: Database | null = null;
  private sourceStatSig: string | null = null;
  private lastSyncedDataVersion: number | null = null;
  private inFlightRebuild: Promise<IndexSyncResult> | null = null;
  private inFlightRebuildFp: string | null = null;
  private lockToken: string | null = null;
  private recoveringCorrupt = false;
  private pendingCorruptRecovery = false;
  /** Document count the staging file being published must contain (set around `tryAtomicRename`). */
  private publishExpectation: StagingExpectation | null = null;
  private cleanedOrphans = false;

  constructor(options: EngineOptions = {}) {
    this.sourceDbPath = options.sourceDbPath ?? getSourceDbPath();
    this.indexDbPath = options.indexDbPath ?? getIndexDbPath();
    this.settingsPath = options.settingsPath;
    this.pluginOptions = options.pluginOptions;
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
    this.workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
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

  private cleanupOrphanStagingFiles(): void {
    try {
      const dir = path.dirname(this.indexDbPath);
      if (!fs.existsSync(dir)) return;
      const base = path.basename(this.indexDbPath);
      const prefix = `${base}.staging-`;
      for (const entry of fs.readdirSync(dir)) {
        if (!isManagedStagingFileName(base, entry)) continue;
        const m = entry.slice(prefix.length).match(/^(\d+)-(\d{13})-/);
        if (!m) continue;
        const ownerPid = Number(m[1]);
        const createdAt = Number(m[2]);
        const dead = ownerPid !== process.pid && !isPidAlive(ownerPid);
        const expiredOther = ownerPid !== process.pid && Date.now() - createdAt > this.lockTtlMs;
        if (dead || expiredOther) {
          try {
            fs.unlinkSync(path.join(dir, entry));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  private openAndVerifyIndexDbFile(): Database {
    const db = new Database(this.indexDbPath);
    secureChmod(this.indexDbPath, 0o600);
    try {
      db.exec(INIT_DDL);
      db.query("SELECT value FROM meta LIMIT 1").get();
      db.query("SELECT COUNT(*) AS c FROM docs").get();
      return db;
    } catch (err) {
      try {
        db.close(false);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  openIndexDb(options: { allowSyncRebuild?: boolean } = {}): Database {
    const allowSyncRebuild = options.allowSyncRebuild ?? true;
    if (this.indexDb) return this.indexDb;
    ensureSecureDir(path.dirname(this.indexDbPath));
    if (!this.cleanedOrphans) {
      this.cleanedOrphans = true;
      this.cleanupOrphanStagingFiles();
    }
    try {
      const db = this.openAndVerifyIndexDbFile();
      this.indexDb = db;
      return db;
    } catch (err) {
      if (!isCorruptSqliteError(err)) throw err;
      quarantineCorruptDbFiles(this.indexDbPath);
      const fresh = this.openAndVerifyIndexDbFile();
      this.indexDb = fresh;
      if (!allowSyncRebuild) {
        this.pendingCorruptRecovery = true;
      } else if (!this.recoveringCorrupt && !this.lockToken) {
        this.recoveringCorrupt = true;
        try {
          const src = this.openSourceDb();
          if (src && this.detectSourceSchema(src) !== "missing") {
            this.rebuild();
            this.pendingCorruptRecovery = false;
          }
        } catch {
          // If busy or source unavailable, keep initialized empty DB so next sync rebuilds cleanly.
        } finally {
          this.recoveringCorrupt = false;
        }
      }
      if (!this.indexDb) {
        this.indexDb = this.openAndVerifyIndexDbFile();
      }
      return this.indexDb;
    }
  }

  /**
   * True when the live index was never fully built (fresh file after quarantine, interrupted first
   * build, or a new install). Persisted on disk via `meta.last_synced_at`, so it survives restarts.
   */
  private needsInitialBuild(idx: Database): boolean {
    try {
      return Number(getMeta(idx, "last_synced_at") ?? "0") <= 0;
    } catch {
      return true;
    }
  }

  /**
   * Ensure the live index is usable without blocking the main thread on recovery.
   * If the index was quarantined or never built and the source is available, an off-thread Worker
   * rebuild is started or awaited. Failures (including another process holding the build lock) are
   * propagated to every waiting caller as explicit errors instead of serving an empty index.
   */
  async ensureIndexReadyAsync(): Promise<Database> {
    const idx = this.openIndexDb({ allowSyncRebuild: false });
    if (!this.pendingCorruptRecovery && !this.needsInitialBuild(idx)) return idx;
    const src = this.openSourceDb();
    const schema = this.detectSourceSchema(src);
    if (!src || schema === "missing") {
      // Nothing to build from: serve the (possibly empty) index; it is rebuilt once the source returns.
      this.pendingCorruptRecovery = false;
      return idx;
    }
    try {
      if (this.inFlightRebuild) {
        await this.inFlightRebuild;
      } else {
        await this.rebuildAsync();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/busy|already in progress/i.test(msg)) {
        const busy = new Error(
          "History index is being rebuilt by another process; results are not available yet. Retry shortly.",
        ) as Error & { code?: string };
        busy.code = "INDEX_REBUILD_BUSY";
        throw busy;
      }
      throw err;
    }
    return this.openIndexDb({ allowSyncRebuild: false });
  }

  /** Synchronous counterpart of `ensureIndexReadyAsync` for the CLI (may block while rebuilding). */
  ensureIndexReady(): Database {
    const idx = this.openIndexDb();
    if (!this.pendingCorruptRecovery && !this.needsInitialBuild(idx)) return idx;
    const src = this.openSourceDb();
    if (!src || this.detectSourceSchema(src) === "missing") {
      this.pendingCorruptRecovery = false;
      return idx;
    }
    this.rebuild();
    return this.openIndexDb();
  }

  /**
   * Verify whether `indexDbPath` itself is actually corrupt (as opposed to an error thrown while
   * reading `opencode.db`). Prevents quarantining a healthy index when the source DB has a bad page.
   */
  private isIndexFileCorrupt(): boolean {
    if (!fs.existsSync(this.indexDbPath)) return false;
    let probe: Database | null = null;
    try {
      probe = new Database(this.indexDbPath, { readonly: true });
      const qc = probe.query("PRAGMA quick_check(1)").get() as { quick_check?: string } | null;
      if (qc?.quick_check !== "ok") return true;
      probe.query("SELECT value FROM meta LIMIT 1").get();
      probe.query("SELECT COUNT(*) AS c FROM docs").get();
      return false;
    } catch (err) {
      return isCorruptSqliteError(err);
    } finally {
      try {
        probe?.close(true);
      } catch {
        try {
          probe?.close(false);
        } catch {
          // ignore
        }
      }
    }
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

  private lockPath(): string {
    return `${this.indexDbPath}.lock`;
  }

  /**
   * Cross-process lockfile with `{ pid, token, startedAt }`, PID liveness + TTL protection
   * against Windows PID reuse, and atomic `renameSync` before `unlink` to prevent TOCTOU races.
   */
  private acquireLock(): boolean {
    const lp = this.lockPath();
    ensureSecureDir(path.dirname(lp));
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        const fd = fs.openSync(lp, "wx", 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }));
        fs.closeSync(fd);
        secureChmod(lp, 0o600);
        this.lockToken = token;
        return true;
      } catch {
        // Inspect existing lock: clear ONLY if owner PID is dead, lock TTL expired, or file is stale corrupt (>2s).
        try {
          const rawFull = fs.readFileSync(lp, "utf8");
          const raw = rawFull.trim();
          const st = fs.statSync(lp);
          const now = Date.now();
          let isStale = false;

          if (!raw) {
            if (now - st.mtimeMs < 2000) return false;
            isStale = true;
          } else {
            let ownerPid = NaN;
            let startedAt = 0;
            let parseFailed = false;
            if (raw.startsWith("{")) {
              try {
                const parsed = JSON.parse(raw) as { pid?: number; startedAt?: number };
                ownerPid = Number(parsed.pid);
                startedAt = Number(parsed.startedAt ?? 0);
              } catch {
                parseFailed = true;
              }
            } else {
              ownerPid = Number(raw.split(/\r?\n/)[0]);
              if (!Number.isFinite(ownerPid)) parseFailed = true;
            }

            if (parseFailed) {
              if (now - st.mtimeMs < 2000) return false;
              isStale = true;
            } else if (Number.isFinite(ownerPid) && !isPidAlive(ownerPid)) {
              isStale = true;
            } else {
              const lastActive = Math.max(st.mtimeMs, Number.isFinite(startedAt) ? startedAt : 0);
              if (lastActive > 0 && now - lastActive > this.lockTtlMs) {
                isStale = true;
              }
            }
          }

          if (isStale) {
            const claimPath = `${lp}.stale-${token}`;
            try {
              fs.renameSync(lp, claimPath);
              // Guard against a narrow race where another contender replaced `lp` right before our rename.
              let verifiedSame = true;
              try {
                verifiedSame = fs.readFileSync(claimPath, "utf8") === rawFull;
              } catch {
                verifiedSame = true;
              }
              if (!verifiedSame && !fs.existsSync(lp)) {
                try {
                  fs.renameSync(claimPath, lp);
                } catch {
                  // ignore
                }
                return false;
              }
              try {
                fs.unlinkSync(claimPath);
              } catch {
                // ignore
              }
              continue;
            } catch {
              if (!fs.existsSync(lp)) continue;
            }
          }
        } catch {
          if (!fs.existsSync(lp)) continue;
        }
        return false;
      }
    }
    return false;
  }

  private touchLock(): void {
    const myToken = this.lockToken;
    if (!myToken) return;
    const lp = this.lockPath();
    try {
      const raw = fs.readFileSync(lp, "utf8").trim();
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token && parsed.token !== myToken) return;
      }
      const now = new Date();
      fs.utimesSync(lp, now, now);
    } catch {
      // ignore
    }
  }

  private releaseLock(): void {
    const myToken = this.lockToken;
    this.lockToken = null;
    if (!myToken) return;
    const lp = this.lockPath();
    try {
      const raw = fs.readFileSync(lp, "utf8").trim();
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token && parsed.token !== myToken) {
          return;
        }
      }
      const retiring = `${lp}.rel-${myToken}`;
      try {
        fs.renameSync(lp, retiring);
        fs.unlinkSync(retiring);
      } catch {
        fs.unlinkSync(lp);
      }
    } catch {
      // ignore
    }
  }

  /** Public lock helpers so CLI `--purge` coordinates cleanly with live builds without stealing locks. */
  tryAcquireExternalLock(): boolean {
    return this.acquireLock();
  }

  releaseExternalLock(): void {
    this.releaseLock();
  }

  private stagingPath(): string {
    return `${this.indexDbPath}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`;
  }

  /**
   * Non-blocking WAL checkpoint (`busy_timeout = 0`), close our local handle, and try direct OS
   * atomic rename (< 1 ms). NEVER waits on an active reader transaction and NEVER deletes `-wal`
   * or `-shm` before `renameSync` succeeds; if a reader holds a WAL snapshot, `-wal` is large, or
   * `renameSync` hits Windows `EBUSY`/`EPERM`/`EACCES`, returns `false` immediately so
   * `publishStagingViaWal` updates the intact live WAL database off-thread in the Worker.
   */
  private tryAtomicRename(stagingDbPath: string): boolean {
    verifyStagingDbReadable(stagingDbPath, this.publishExpectation ?? undefined);
    const walPath = `${this.indexDbPath}-wal`;
    const walBytes = fileSize(walPath);

    // If a large WAL already exists, skip main-thread checkpoint I/O entirely and publish in Worker.
    if (walBytes > 4 * 1024 * 1024) {
      this.closeIndexDb();
      return false;
    }

    if (this.indexDb) {
      let checkpointClean = true;
      try {
        // Critical: busy_timeout=0 ensures an active reader transaction NEVER stalls the main event loop!
        this.indexDb.exec("PRAGMA busy_timeout = 0;");
        const cp = this.indexDb
          .query("PRAGMA wal_checkpoint(TRUNCATE)")
          .get() as { busy?: number; log?: number; checkpointed?: number } | null;
        if (cp && (cp.busy !== 0 || (cp.log ?? 0) !== (cp.checkpointed ?? 0))) {
          checkpointClean = false;
        }
      } catch {
        checkpointClean = false;
      } finally {
        try {
          this.indexDb.exec("PRAGMA busy_timeout = 15000;");
        } catch {
          // ignore
        }
      }
      if (!checkpointClean) {
        this.closeIndexDb();
        return false;
      }
    }

    this.closeIndexDb();
    if (fileSize(walPath) > 0) {
      return false;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(stagingDbPath, this.indexDbPath);
        secureChmod(this.indexDbPath, 0o600);
        for (const suffix of ["-wal", "-shm"]) {
          try {
            fs.unlinkSync(`${this.indexDbPath}${suffix}`);
          } catch {
            // ignore
          }
        }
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
  private publishStaging(stagingDbPath: string, expected: StagingExpectation): void {
    this.publishExpectation = expected;
    try {
      if (this.tryAtomicRename(stagingDbPath)) return;
    } finally {
      this.publishExpectation = null;
    }
    publishStagingViaWal(stagingDbPath, this.indexDbPath, expected);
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
    this.cleanupOrphanStagingFiles();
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
      this.publishStaging(staging, { totalDocs: res.totalDocs });
      this.lastSyncedDataVersion = null;
      this.pendingCorruptRecovery = false;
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
      this.cleanupOrphanStagingFiles();
      if (!this.acquireLock()) {
        throw new Error("Index rebuild already in progress (busy).");
      }
      const staging = this.stagingPath();
      const workerUrl = new URL("./rebuild-worker.ts", import.meta.url).href;
      let worker: Worker | null = null;
      let reqId = 0;
      const heartbeat = setInterval(() => this.touchLock(), 30_000);
      heartbeat.unref?.();

      try {
        worker = new Worker(workerUrl);
        const activeWorker = worker;
        const timeoutMs = this.workerTimeoutMs;
        const callWorker = (
          msg:
            | Omit<Extract<RebuildWorkerRequest, { action: "build" }>, "id">
            | Omit<Extract<RebuildWorkerRequest, { action: "publish-wal" }>, "id">,
        ): Promise<RebuildWorkerResponse> =>
          new Promise((resolve, reject) => {
            const id = ++reqId;
            let settled = false;
            const finish = (fn: () => void) => {
              if (settled) return;
              settled = true;
              cleanup();
              fn();
            };
            const timer = setTimeout(() => {
              finish(() => reject(new Error(`Worker rebuild timed out after ${timeoutMs} ms.`)));
            }, timeoutMs);
            timer.unref?.();
            const onMessage = (event: MessageEvent<RebuildWorkerResponse>) => {
              if (!event.data || event.data.id !== id) return;
              finish(() => {
                if (event.data.ok) resolve(event.data);
                else reject(new Error(event.data.error));
              });
            };
            const onError = (err: ErrorEvent | Error) => {
              finish(() =>
                reject(err instanceof Error ? err : new Error(String(err.message || "Worker error"))),
              );
            };
            const onMessageError = () => {
              finish(() => reject(new Error("Worker message deserialization failed (messageerror).")));
            };
            const onClose = () => {
              finish(() => reject(new Error("Worker exited unexpectedly before completing rebuild.")));
            };
            const cleanup = () => {
              clearTimeout(timer);
              activeWorker.removeEventListener("message", onMessage as EventListener);
              activeWorker.removeEventListener("error", onError as EventListener);
              activeWorker.removeEventListener("messageerror", onMessageError as EventListener);
              activeWorker.removeEventListener("close", onClose as EventListener);
            };
            activeWorker.addEventListener("message", onMessage as EventListener);
            activeWorker.addEventListener("error", onError as EventListener);
            activeWorker.addEventListener("messageerror", onMessageError as EventListener);
            activeWorker.addEventListener("close", onClose as EventListener);
            activeWorker.postMessage({ ...msg, id } as RebuildWorkerRequest);
          });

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
        const expected: StagingExpectation = { totalDocs: result.totalDocs };
        this.publishExpectation = expected;
        let renamed: boolean;
        try {
          renamed = this.tryAtomicRename(staging);
        } finally {
          this.publishExpectation = null;
        }
        if (!renamed) {
          await callWorker({
            action: "publish-wal",
            stagingDbPath: staging,
            indexDbPath: this.indexDbPath,
            expected,
          });
        }
        this.lastSyncedDataVersion = null;
        this.pendingCorruptRecovery = false;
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
        clearInterval(heartbeat);
        try {
          worker?.terminate();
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
    const storedFp = getMeta(idx, "fingerprint");
    const storedSchemaVer = getMeta(idx, "schema_version");
    const storedSchema = getMeta(idx, "source_schema");
    const storedIdentity = getMeta(idx, "source_identity");
    const lastSyncedAt = Number(getMeta(idx, "last_synced_at") ?? "0");
    const currentIdentity = computeSourceIdentity(src, this.sourceDbPath, schema);
    const hasSyncSchema = hasCurrentSessionSyncSchema(idx);

    return (
      !hasSyncSchema ||
      lastSyncedAt === 0 ||
      storedSchemaVer !== String(INDEX_SCHEMA_VERSION) ||
      storedFp !== settingsFingerprint(settings) ||
      storedSchema !== schema ||
      storedIdentity !== currentIdentity
    );
  }

  /** Non-blocking incremental sync (offloads full rebuild & corrupt recovery to Worker). */
  async syncIncrementalAsync(): Promise<IndexSyncResult> {
    const t0 = performance.now();
    // Pass allowSyncRebuild: false so a corrupt index is quarantined in <1ms and rebuilt
    // asynchronously in the Worker instead of blocking the main thread for seconds!
    const idx = this.openIndexDb({ allowSyncRebuild: false });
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

    if (!this.acquireLock()) {
      const totalDocs = (idx.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
      return {
        mode: "incremental",
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: Math.round(performance.now() - t0),
        totalDocs,
        skippedBusy: true,
      };
    }
    try {
      return this.syncIncrementalUnlocked(src, idx, settings, schema, t0);
    } catch (err) {
      if (!isCorruptSqliteError(err) || !this.isIndexFileCorrupt()) throw err;
      this.releaseLock();
      this.closeIndexDb();
      quarantineCorruptDbFiles(this.indexDbPath);
      this.pendingCorruptRecovery = true;
    } finally {
      this.releaseLock();
    }
    return this.rebuildAsync();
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
    const storedSig = getMeta(idx, "v1_sig");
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
   * Incremental delta sync using probabilistic 128-bit-style Wyhash content signatures
   * (`count` + 64-bit sum + 64-bit xor) across inserts, edits (with or without timestamp touch,
   * including identical timestamps and emptying text), renames, part-kind changes, and deletions.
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
        skippedBusy: true,
      };
    }
    try {
      return this.syncIncrementalUnlocked(src, idx, settings, schema, t0);
    } catch (err) {
      // Only quarantine and rebuild if the live index file ITSELF is corrupt — never when
      // a SQLITE_CORRUPT error originated from reading a damaged page in `opencode.db`!
      if (!isCorruptSqliteError(err) || !this.isIndexFileCorrupt()) throw err;
      this.releaseLock();
      this.closeIndexDb();
      quarantineCorruptDbFiles(this.indexDbPath);
      return this.rebuild();
    } finally {
      this.releaseLock();
    }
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

    // Pin a single consistent WAL read snapshot on `src` across metadata, per-session content signatures,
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

    let lastLockTouch = Date.now();
    const maybeTouchLock = () => {
      const now = Date.now();
      if (now - lastLockTouch >= 30_000) {
        this.touchLock();
        lastLockTouch = now;
      }
    };

    try {
      const sessions = loadAllV2Sessions(src);
      const curSessionCount = sessions.size;
      let curMaxSessionUpdated = 0;
      for (const s of sessions.values()) {
        if (s.timeUpdated > curMaxSessionUpdated) curMaxSessionUpdated = s.timeUpdated;
      }

      // Stream fast probabilistic Wyhash content signatures per session (no GROUP BY sort).
      const msgSigs = collectV2TableSignatures(src, "session_message");
      maybeTouchLock();
      const partSigs =
        schema === "v2-parts"
          ? collectV2TableSignatures(src, "session_part")
          : new Map<string, string>();
      maybeTouchLock();

      // Load previous per-session sync signatures from `session_sync`.
      const prevSyncRows = idx
        .query("SELECT session_id, meta_sig, msg_sig, part_sig FROM session_sync")
        .all() as Array<{
        session_id: string;
        meta_sig: string;
        msg_sig: string;
        part_sig: string;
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

      // Diff every live session against its stored content signature (meta + messages + parts).
      // Catches equal-length/same-timestamp edits, deletes, swaps, moves, renames, and excluded parts cleanly.
      for (const meta of sessions.values()) {
        const prev = prevSync.get(meta.id);
        const mSig = msgSigs.get(meta.id) ?? "0:0:0";
        const pSig = partSigs.get(meta.id) ?? "0:0:0";
        const metaSig = sessionMetaSig(meta);

        if (
          !prev ||
          prev.meta_sig !== metaSig ||
          prev.msg_sig !== mSig ||
          prev.part_sig !== pSig
        ) {
          dirtySessionIds.add(meta.id);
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

      // Pre-extract all dirty sessions from the pinned `src` snapshot and compute the union of surviving keys
      // so moving a message between two dirty sessions never deletes the moved doc regardless of iteration order.
      const dirtyExtracted = new Map<string, { meta: SessionMeta; docs: ExtractedDoc[] }>();
      const allDirtyFreshKeys = new Set<string>();
      for (const sid of dirtySessionIds) {
        maybeTouchLock();
        const meta = sessions.get(sid);
        if (!meta) continue;
        const freshDocs = this.extractAllDocsForSession(src, meta, settings, schema);
        dirtyExtracted.set(sid, { meta, docs: freshDocs });
        for (const d of freshDocs) allDirtyFreshKeys.add(d.docKey);
      }

      // Release `opencode.db` WAL read snapshot immediately before opening write tx on `history-fts.db`
      // so OpenCode WAL checkpointing is never held open during index writes.
      endSrcTx();
      const dvAfter = this.readDataVersion(src);

      const upsertStmt = idx.prepare(DOCS_UPSERT_IF_CHANGED_SQL);
      const deleteSessionStmt = idx.prepare("DELETE FROM docs WHERE session_id = ?");
      const deleteSessionSyncStmt = idx.prepare("DELETE FROM session_sync WHERE session_id = ?");
      const upsertSessionSyncStmt = idx.prepare(SESSION_SYNC_UPSERT_SQL);
      const deleteDocKeyStmt = idx.prepare("DELETE FROM docs WHERE doc_key = ?");
      const existingKeysStmt = idx.prepare("SELECT doc_key FROM docs WHERE session_id = ?");

      let docsUpserted = 0;
      let docsDeleted = 0;

      idx.exec("BEGIN IMMEDIATE;");
      try {
        // 1. Prune completely deleted sessions (keep any doc_key that moved into a live dirty session).
        for (const sid of deletedSessionIds) {
          const existingRows = existingKeysStmt.all(sid) as Array<{ doc_key: string }>;
          let hasMoved = false;
          for (const ex of existingRows) {
            if (allDirtyFreshKeys.has(ex.doc_key)) {
              hasMoved = true;
              break;
            }
          }
          if (!hasMoved) {
            docsDeleted += deleteSessionStmt.run(sid).changes;
          } else {
            for (const ex of existingRows) {
              if (!allDirtyFreshKeys.has(ex.doc_key)) {
                docsDeleted += deleteDocKeyStmt.run(ex.doc_key).changes;
              }
            }
          }
          deleteSessionSyncStmt.run(sid);
        }

        // 2. Delete vanished doc_keys from dirty sessions BEFORE upserting (skips keys moved to another dirty session).
        for (const sid of dirtyExtracted.keys()) {
          const existingRows = existingKeysStmt.all(sid) as Array<{ doc_key: string }>;
          for (const ex of existingRows) {
            if (!allDirtyFreshKeys.has(ex.doc_key)) {
              docsDeleted += deleteDocKeyStmt.run(ex.doc_key).changes;
            }
          }
        }

        // 3. Upsert all fresh docs (including updating `session_id` on moved docs) and update `session_sync`.
        for (const [sid, { meta, docs: freshDocs }] of dirtyExtracted) {
          maybeTouchLock();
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
          upsertSessionSyncStmt.run(
            sid,
            sessionMetaSig(meta),
            msgSigs.get(sid) ?? "0:0:0",
            partSigs.get(sid) ?? "0:0:0",
          );
        }

        setMeta(idx, "last_session_updated", String(curMaxSessionUpdated));
        setMeta(idx, "last_session_count", String(curSessionCount));
        setMeta(idx, "last_synced_at", String(Date.now()));
        idx.exec("COMMIT;");
      } catch (err) {
        try {
          idx.exec("ROLLBACK;");
        } catch {
          // preserve original error
        }
        throw err;
      } finally {
        upsertStmt.finalize();
        deleteSessionStmt.finalize();
        deleteSessionSyncStmt.finalize();
        upsertSessionSyncStmt.finalize();
        deleteDocKeyStmt.finalize();
        existingKeysStmt.finalize();
      }

      // Only mark `dvBefore` as synced if NO concurrent write committed to `opencode.db` during source read!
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

  private collectStats(idx: Database): IndexStats {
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

    const storedVer = Number(getMeta(idx, "schema_version"));
    const schemaVersion =
      Number.isFinite(storedVer) && storedVer > 0 ? storedVer : INDEX_SCHEMA_VERSION;

    return {
      protocolVersion: RPC_PROTOCOL_VERSION,
      sourceDbPath: this.sourceDbPath,
      sourceDbExists: fs.existsSync(this.sourceDbPath),
      sourceDbBytes: dbTotalSize(this.sourceDbPath),
      indexDbPath: this.indexDbPath,
      indexDbBytes: dbTotalSize(this.indexDbPath),
      schemaVersion,
      sourceSchema: schema,
      totalDocs,
      totalSessions,
      byPartType,
      lastSyncedAt: Number(getMeta(idx, "last_synced_at") ?? "0"),
      settings,
    };
  }

  getStats(): IndexStats {
    return this.collectStats(this.openIndexDb());
  }

  async getStatsAsync(): Promise<IndexStats> {
    const idx = await this.ensureIndexReadyAsync();
    return this.collectStats(idx);
  }
}
