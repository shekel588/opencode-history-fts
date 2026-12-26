import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import {
  isCorruptSqliteError,
  quarantineCorruptDbFiles,
  verifyStagingDbReadable,
  type StagingExpectation,
} from "./artifacts.ts";
import {
  extractFromSessionMessage,
  extractFromSessionPart,
  parseJsonObject,
  truncatePart,
  type ExtractedDoc,
  type SessionMeta,
} from "./extract.ts";
import {
  computeSourceIdentity,
  detectSourceSchemaFromDb,
  DOCS_UPSERT_SQL,
  ensureSessionSyncSchema,
  INDEX_FORMAT_VERSION,
  INDEX_SCHEMA_VERSION,
  SESSION_SYNC_UPSERT_SQL,
  setMeta,
  settingsFingerprint,
  TABLES_DDL,
  TRIGGERS_DDL,
} from "./schema.ts";
import { ensureSecureDir, secureChmod } from "./settings.ts";
import {
  collectV2TableSignatures,
  computeV1Signature,
  loadAllV2Sessions,
  pagedByRowid,
  sessionMetaSig,
} from "./signatures.ts";
import type { HistoryFtsSettings, IndexSyncResult } from "./types.ts";

// Re-exports keep imports from `./staging.ts` working cleanly across workers, tools, and tests.
export {
  isCorruptSqliteError,
  isManagedCorruptFileName,
  isManagedStagingFileName,
  quarantineCorruptDbFiles,
  verifyStagingDbReadable,
  type StagingExpectation,
} from "./artifacts.ts";
export {
  computeSourceIdentity,
  detectSourceSchemaFromDb,
  DOCS_UPSERT_IF_CHANGED_SQL,
  DOCS_UPSERT_SQL,
  ensureSessionSyncSchema,
  getMeta,
  hasCurrentSessionSyncSchema,
  INDEX_FORMAT_VERSION,
  INDEX_SCHEMA_VERSION,
  SESSION_SYNC_UPSERT_SQL,
  setMeta,
  settingsFingerprint,
  TABLES_DDL,
  TRIGGERS_DDL,
  type SourceSchema,
} from "./schema.ts";
export {
  collectV2TableSignatures,
  computeV1Signature,
  loadAllV2Sessions,
  pagedByRowid,
  sessionMetaSig,
} from "./signatures.ts";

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

      const upsert = track(idx.prepare(DOCS_UPSERT_SQL));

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

      if (schema === "v2-parts" || schema === "v2-inline") {
        const sessions = loadAllV2Sessions(src);
        idx.exec("BEGIN;");
        for (const meta of sessions.values()) {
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
        const msgPages = pagedByRowid<{
          rowid: number;
          id: string;
          session_id: string;
          type: string;
          time_created: number;
          data: string;
        }>(
          src,
          track,
          "SELECT rowid, id, session_id, type, time_created, data FROM session_message",
          "type IN ('user', 'assistant', 'shell', 'synthetic')",
          BATCH,
        );
        for (const rows of msgPages) {
          idx.exec("BEGIN;");
          for (const r of rows) {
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
          const partPages = pagedByRowid<{
            rowid: number;
            message_id: string;
            session_id: string;
            ordinal: number;
            type: string;
            time_created: number;
            data: string;
          }>(
            src,
            track,
            "SELECT rowid, message_id, session_id, ordinal, type, time_created, data FROM session_part",
            null,
            BATCH,
          );
          for (const rows of partPages) {
            idx.exec("BEGIN;");
            for (const r of rows) {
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
      } else if (schema === "v1-legacy") {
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
          const msgStmt = track(src.prepare("SELECT id, data FROM message"));
          for (const m of msgStmt.iterate() as Iterable<{ id: string; data: string }>) {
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
        idx.exec("COMMIT;");
        if (pTables.length > 0) {
          const BATCH = 2000;
          let partOrdinal = 0;
          const v1Pages = pagedByRowid<{
            rowid: number;
            id: string;
            message_id: string;
            session_id: string;
            time_created: number;
            data: string;
          }>(
            src,
            track,
            "SELECT rowid, id, message_id, session_id, time_created, data FROM part",
            null,
            BATCH,
          );
          for (const parts of v1Pages) {
            idx.exec("BEGIN;");
            for (const p of parts) {
              if (p.rowid > maxPartRowId) maxPartRowId = p.rowid;
              const curOrdinal = partOrdinal++;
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
                  ordinal: curOrdinal,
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
            idx.exec("COMMIT;");
            partCount += parts.length;
          }
        }
        msgCount = msgRoles.size;
        sessionsScanned = sessions.size;
        sessionCount = sessions.size;
        for (const s of sessions.values()) {
          if (s.timeUpdated > maxSessionUpdated) maxSessionUpdated = s.timeUpdated;
        }
      }

      let maxMsgUpdated = 0;
      let maxPartUpdated = 0;
      let v1Sig = "";
      if (schema === "v2-parts" || schema === "v2-inline") {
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
      } else if (schema === "v1-legacy") {
        v1Sig = computeV1Signature(src);
      }

      endSrcTx();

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
 * Strictly isolates staging errors from live-index corruption: `indexDbPath` is ONLY quarantined
 * if opening/verifying `indexDbPath` ITSELF fails with a SQLite corruption error.
 */
export function publishStagingViaWal(
  stagingDbPath: string,
  indexDbPath: string,
  expected?: StagingExpectation,
): void {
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
    verifyStagingDbReadable(stagingDbPath, expected);

    let live: Database;
    try {
      live = openAndVerifyLive();
    } catch (err) {
      if (!isCorruptSqliteError(err)) throw err;
      quarantineCorruptDbFiles(indexDbPath);
      live = openAndVerifyLive();
    }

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
          if (expected) {
            const copied = (live.query("SELECT COUNT(*) AS c FROM docs").get() as { c: number }).c;
            if (copied !== expected.totalDocs) {
              throw new Error(
                `Published ${copied} documents, but the build reported ${expected.totalDocs}; live index kept.`,
              );
            }
          }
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
