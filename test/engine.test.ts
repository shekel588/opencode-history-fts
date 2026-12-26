import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import { searchHistory } from "../src/core/search.ts";

function seedFixtureDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      directory TEXT,
      time_created INTEGER,
      time_updated INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      call_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
  `);

  const now = Date.now();
  // Session 1: Modern OpenCode V2.6+ (empty inline content, parts in session_part)
  db.run(
    "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)",
    ["ses_v26", "proj_a", "Настройка API IdentityIQ", "D:\\dev\\idiq", now - 5000, now - 1000],
  );
  db.run(
    "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_u1",
      "ses_v26",
      "user",
      1,
      now - 4000,
      now - 4000,
      JSON.stringify({ text: "Сделай план полного свипа купонов для CreditScoreIQ" }),
    ],
  );
  db.run(
    "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_a1",
      "ses_v26",
      "assistant",
      2,
      now - 3000,
      now - 2000,
      JSON.stringify({ content: [] }),
    ],
  );
  db.run(
    "INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_a1",
      "ses_v26",
      0,
      "reasoning",
      null,
      now - 3000,
      now - 3000,
      JSON.stringify({ type: "reasoning", text: "Секретная внутренняя мысль reasoningTokenXYZ" }),
    ],
  );
  db.run(
    "INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_a1",
      "ses_v26",
      1,
      "text",
      null,
      now - 2500,
      now - 2500,
      JSON.stringify({ type: "text", text: "Готов план: проверяем эндпоинт enroll/coupon435" }),
    ],
  );
  db.run(
    "INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_a1",
      "ses_v26",
      2,
      "tool",
      "call_1",
      now - 2000,
      now - 2000,
      JSON.stringify({
        type: "tool",
        name: "shell",
        state: {
          title: "Run coupon checker",
          input: { command: "bun run scripts/check-coupons.ts" },
          content: [{ type: "text", text: "Found valid offer 4354022W/PLANCS4D" }],
        },
      }),
    ],
  );

  // Session 2: Legacy V2.0-2.5 (inline assistant content, no session_part rows)
  db.run(
    "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)",
    ["ses_legacy", "proj_b", "Legacy Inline Session", "D:\\dev\\other", now - 20000, now - 10000],
  );
  db.run(
    "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      "msg_leg1",
      "ses_legacy",
      "assistant",
      1,
      now - 15000,
      now - 15000,
      JSON.stringify({
        content: [
          { type: "text", text: "Миграция базы завершена успешно: legacyMarker999" },
        ],
      }),
    ],
  );

  return db;
}

describe("HistoryFtsStore & searchHistory", () => {
  let tmpDir: string;
  let sourceDbPath: string;
  let indexDbPath: string;
  let settingsPath: string;
  let srcDb: Database;
  let store: HistoryFtsStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-fts-test-"));
    sourceDbPath = path.join(tmpDir, "opencode.db");
    indexDbPath = path.join(tmpDir, "history-fts.db");
    settingsPath = path.join(tmpDir, "history-fts.json");
    srcDb = seedFixtureDb(sourceDbPath);
    store = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
  });

  afterEach(() => {
    store.close();
    srcDb.close(false);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      // Windows WAL handle release timing in temp dir
    }
  });

  test("indexes BOTH V2.6 session_part and legacy inline content, matches Cyrillic mid-word substrings", () => {
    const res = store.rebuild();
    expect(res.sessionsScanned).toBe(2);
    expect(res.totalDocs).toBeGreaterThanOrEqual(4);

    // Mid-word Cyrillic case-insensitive match inside V2.6 session_part text
    const hit1 = searchHistory(store, { query: "ндпоинт" });
    expect(hit1.mode).toBe("trigram");
    expect(hit1.hits.length).toBe(1);
    expect(hit1.hits[0].sessionId).toBe("ses_v26");
    expect(hit1.hits[0].partType).toBe("text");

    // Legacy V2.0-2.5 inline assistant content
    const hitLegacy = searchHistory(store, { query: "legacyMarker999" });
    expect(hitLegacy.hits.length).toBe(1);
    expect(hitLegacy.hits[0].sessionId).toBe("ses_legacy");

    // Tool output inside structured [{type:'text', text:...}] array indexed by default
    const hitTool = searchHistory(store, { query: "PLANCS4D" });
    expect(hitTool.hits.length).toBe(1);
    expect(hitTool.hits[0].partType).toBe("tool");
    expect(hitTool.hits[0].toolName).toBe("shell");

    // Reasoning excluded by default
    expect(searchHistory(store, { query: "reasoningTokenXYZ" }).hits.length).toBe(0);
  });

  test("toggling includeReasoning triggers rebuild and makes reasoning searchable", () => {
    store.rebuild();
    const { requiresRebuild } = store.updateSettings({ includeReasoning: true });
    expect(requiresRebuild).toBe(true);

    // autoSync detects fingerprint change and rebuilds automatically
    const hit = searchHistory(store, { query: "reasoningTokenXYZ" });
    expect(hit.hits.length).toBe(1);
    expect(hit.hits[0].partType).toBe("reasoning");
  });

  test("supports multi-term AND across different messages in the same session", () => {
    store.updateSettings({ includeTools: true });
    store.rebuild();
    const res = searchHistory(store, { terms: ["CreditScoreIQ", "PLANCS4D"] });
    expect(res.mode).toBe("multiterm");
    expect(res.hits.length).toBe(1);
    expect(res.hits[0].sessionId).toBe("ses_v26");
  });

  test("supports filePath tracing, regex, and 1-2 char fallback", () => {
    store.updateSettings({ includeTools: true });
    store.rebuild();
    const trace = searchHistory(store, { filePath: "check-coupons.ts" });
    expect(trace.mode).toBe("filetrace");
    expect(trace.hits.length).toBe(1);

    const rx = searchHistory(store, { query: "coupon\\d{3}", regex: true });
    expect(rx.mode).toBe("regex");
    expect(rx.hits.length).toBe(1);

    const short = searchHistory(store, { query: "4D" });
    expect(short.mode).toBe("substring");
    expect(short.hits.length).toBeGreaterThanOrEqual(1);
  });

  test("incremental sync picks up newly inserted and in-place updated rows without full rebuild", () => {
    store.rebuild();
    const ts = Date.now() + 5000;
    srcDb.run(
      "UPDATE session_v2 SET time_updated = ? WHERE id = ?",
      [ts, "ses_v26"],
    );
    srcDb.run(
      "INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        "msg_a1",
        "ses_v26",
        3,
        "text",
        null,
        ts,
        ts,
        JSON.stringify({ type: "text", text: "Новый live-апдейт incrementalToken777" }),
      ],
    );

    const sync = store.syncIncremental();
    expect(sync.mode).toBe("incremental");
    expect(sync.docsUpserted).toBeGreaterThanOrEqual(1);

    const hit = searchHistory(store, { query: "incrementalToken777" });
    expect(hit.hits.length).toBe(1);
  });

  test("P1-1: incremental sync removes deleted sessions, deleted messages, emptied parts, and propagates renames", () => {
    store.rebuild();
    expect(searchHistory(store, { query: "legacyMarker999" }).hits.length).toBe(1);
    expect(searchHistory(store, { query: "IdentityIQ" }).hits.length).toBe(1);

    // Delete ses_legacy entirely, rename ses_v26, and empty msg_a1 part 1
    srcDb.run("DELETE FROM session_message WHERE session_id = ?", ["ses_legacy"]);
    srcDb.run("DELETE FROM session_v2 WHERE id = ?", ["ses_legacy"]);
    srcDb.run("UPDATE session_v2 SET title = ? WHERE id = ?", ["RenamedSessionTitleX", "ses_v26"]);
    srcDb.run(
      "UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = 1",
      [JSON.stringify({ type: "text", text: "" }), "msg_a1"],
    );

    const sync = store.syncIncremental();
    expect(sync.mode).toBe("incremental");
    expect(sync.docsDeleted).toBeGreaterThanOrEqual(2);

    // Deleted session & emptied part must be gone; renamed title must be searchable
    expect(searchHistory(store, { query: "legacyMarker999" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "IdentityIQ" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "RenamedSessionTitleX" }).hits.length).toBe(1);
  });

  test("P1-2: replacing source DB triggers clean rebuild; missing source DB preserves last usable index", () => {
    store.rebuild();
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);

    // Point a store at a brand-new source DB (same schema & rowids) sharing the same indexDbPath
    const sourceDbPath2 = path.join(tmpDir, "opencode-alt.db");
    const replacement = new Database(sourceDbPath2);
    replacement.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    const now = Date.now();
    replacement.run("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)", ["ses_new", "proj_z", "Fresh DB", "D:\\fresh", now, now]);
    replacement.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", [
      "msg_new",
      "ses_new",
      "user",
      1,
      now,
      now,
      JSON.stringify({ text: "BrandNewSourceToken555" }),
    ]);

    store.close();
    const store2 = new HistoryFtsStore({ sourceDbPath: sourceDbPath2, indexDbPath, settingsPath });
    try {
      const sync = store2.syncIncremental();
      expect(sync.mode).toBe("full");
      expect(searchHistory(store2, { query: "coupon435" }).hits.length).toBe(0);
      expect(searchHistory(store2, { query: "BrandNewSourceToken555" }).hits.length).toBe(1);
    } finally {
      store2.close();
      replacement.close(false);
    }

    // Missing source DB: index must remain searchable, syncIncremental keeps live docs, explicit rebuild throws
    const missingStore = new HistoryFtsStore({
      sourceDbPath: path.join(tmpDir, "does-not-exist.db"),
      indexDbPath,
      settingsPath,
    });
    try {
      const missingSync = missingStore.syncIncremental();
      expect(missingSync.docsDeleted).toBe(0);
      expect(missingSync.totalDocs).toBeGreaterThanOrEqual(2);
      expect(() => missingStore.rebuild()).toThrow();
      expect(searchHistory(missingStore, { query: "BrandNewSourceToken555" }).hits.length).toBe(1);
    } finally {
      missingStore.close();
    }
  });

  test("P1-3 & P1-5: rebuildAsync is atomic, preserves index on failure, rejects cross-process busy lock, and does not block event loop", async () => {
    store.rebuild();
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);

    // Measure timer jitter during async worker rebuild with a SECOND open reader handle (Windows WAL publish path)
    const reader = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    expect(searchHistory(reader, { query: "coupon435" }).hits.length).toBe(1);

    let maxLagMs = 0;
    let lastTick = performance.now();
    const beat = () => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - lastTick);
      lastTick = now;
    };
    const timer = setInterval(beat, 10);

    const rebuildPromise = store.rebuildAsync();
    const liveDuringRebuild = searchHistory(reader, { query: "coupon435" });
    const res = await rebuildPromise;
    beat();
    clearInterval(timer);
    reader.close();

    expect(liveDuringRebuild.hits.length).toBe(1);
    expect(res.mode).toBe("full");
    expect(maxLagMs).toBeLessThan(500);

    // Busy lock with alive PID must reject instead of returning fake 0-ms success
    const lockPath = `${indexDbPath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    await expect(store.rebuildAsync()).rejects.toThrow(/already in progress/i);
    fs.rmSync(lockPath, { force: true });

    // Failing rebuild against missing source DB must keep prior live index intact
    const brokenStore = new HistoryFtsStore({
      sourceDbPath: path.join(tmpDir, "missing-source.db"),
      indexDbPath,
      settingsPath,
    });
    try {
      await expect(brokenStore.rebuildAsync()).rejects.toThrow();
      expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);
    } finally {
      brokenStore.close();
    }
  });

  test("P1-4: explicit session scope without sessionId returns 0 hits; multi-term enforces role and case sensitivity", () => {
    store.rebuild();

    // Explicit scope="session" without sessionId must never leak other sessions
    const noSession = searchHistory(store, { query: "coupon435", scope: "session" });
    expect(noSession.hits.length).toBe(0);
    expect(noSession.totalMatched).toBe(0);

    // Multi-term with role="user" must not match assistant-only token PLANCS4D
    const roleFiltered = searchHistory(store, {
      terms: ["CreditScoreIQ", "PLANCS4D"],
      role: "user",
    });
    expect(roleFiltered.hits.length).toBe(0);

    // Multi-term caseSensitive must reject wrong case
    const caseFail = searchHistory(store, {
      terms: ["CreditScoreIQ", "plancs4d"],
      caseSensitive: true,
    });
    expect(caseFail.hits.length).toBe(0);
  });

  test("v1.0.2 regressions: below-watermark edits, delete+add same count, excluded parts, filePath partTypes & regex escapes", () => {
    store.rebuild();

    // 1. Edit older session below max watermark without touching session_v2.time_updated
    srcDb.run(
      "UPDATE session_message SET data = ?, time_updated = time_updated + 1 WHERE id = 'msg_leg1'",
      [JSON.stringify({ content: [{ type: "text", text: "UpdatedBelowWatermark888 abcabc color" }] })],
    );
    const s1 = store.syncIncremental();
    expect(s1.mode).toBe("incremental");
    expect(s1.sessionsScanned).toBe(1);
    expect(searchHistory(store, { query: "legacyMarker999" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "UpdatedBelowWatermark888" }).hits.length).toBe(1);

    // 2. Delete visible part in ses_v26 leaving excluded reasoning part (raw count drops even when docs match)
    srcDb.run("DELETE FROM session_part WHERE message_id = 'msg_a1' AND ordinal = 1");
    const s2 = store.syncIncremental();
    expect(s2.mode).toBe("incremental");
    expect(s2.sessionsScanned).toBe(1);
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(0);

    // 3. Simultaneous delete in ses_v26 + insert in ses_legacy (global msg count unchanged)
    const now = Date.now() + 10000;
    srcDb.run("DELETE FROM session_message WHERE id = 'msg_u1'");
    srcDb.run(
      "INSERT INTO session_message VALUES ('msg_leg2', 'ses_legacy', 'user', 2, ?, ?, ?)",
      [now, now, JSON.stringify({ text: "CompensatingInsert999" })],
    );
    const s3 = store.syncIncremental();
    expect(s3.mode).toBe("incremental");
    expect(s3.sessionsScanned).toBe(2);
    expect(searchHistory(store, { query: "CreditScoreIQ" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "CompensatingInsert999" }).hits.length).toBe(1);

    // 4. filePath respects caller partTypes intersection
    expect(searchHistory(store, { filePath: "check-coupons.ts", partTypes: ["tool"] }).hits.length).toBe(1);
    expect(searchHistory(store, { filePath: "check-coupons.ts", partTypes: ["patch"] }).hits.length).toBe(0);
    expect(searchHistory(store, { filePath: "check-coupons.ts", partTypes: ["text"] }).hits.length).toBe(0);

    // 5. Regex named backreference \k<name> and leading-zero optional quantifier {00,1}
    expect(searchHistory(store, { query: "(?<w>abc)\\k<w>", regex: true }).hits.length).toBe(1);
    expect(searchHistory(store, { query: "colou{00,1}r", regex: true }).hits.length).toBe(1);
  });

  test("v1.0.3 regressions: equal-length same-timestamp edits, message move both directions, Worker ctor throw & octal/backref regex", async () => {
    store.rebuild();

    // 1. Equal-length, same-timestamp in-place edit on older session + concurrent rename on other session
    srcDb.exec(`
      BEGIN;
      UPDATE session_message SET data = replace(data, 'legacyMarker999', 'legacyMarker777') WHERE id = 'msg_leg1';
      UPDATE session_v2 SET title = 'ConcurrentRenameX' WHERE id = 'ses_v26';
      COMMIT;
    `);
    const s1 = store.syncIncremental();
    expect(s1.mode).toBe("incremental");
    expect(s1.sessionsScanned).toBe(2);
    expect(searchHistory(store, { query: "legacyMarker999" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "legacyMarker777" }).hits.length).toBe(1);
    expect(searchHistory(store, { query: "ConcurrentRenameX" }).hits.length).toBe(1);

    // 2. Move message between sessions in BOTH directions (later -> earlier, then earlier -> later)
    const ts = Date.now() + 20000;
    srcDb.exec(`
      BEGIN;
      UPDATE session_message SET session_id = 'ses_v26', seq = 9, time_updated = ${ts} WHERE id = 'msg_leg1';
      UPDATE session_v2 SET time_updated = ${ts};
      COMMIT;
    `);
    const s2 = store.syncIncremental();
    expect(s2.mode).toBe("incremental");
    const movedHit = searchHistory(store, { query: "legacyMarker777" });
    expect(movedHit.hits.length).toBe(1);
    expect(movedHit.hits[0].sessionId).toBe("ses_v26");

    const tsBack = ts + 1000;
    srcDb.exec(`
      BEGIN;
      UPDATE session_message SET session_id = 'ses_legacy', seq = 1, time_updated = ${tsBack} WHERE id = 'msg_leg1';
      UPDATE session_v2 SET time_updated = ${tsBack};
      COMMIT;
    `);
    const sBack = store.syncIncremental();
    expect(sBack.mode).toBe("incremental");
    const movedBackHit = searchHistory(store, { query: "legacyMarker777" });
    expect(movedBackHit.hits.length).toBe(1);
    expect(movedBackHit.hits[0].sessionId).toBe("ses_legacy");

    // 3. Regex octal escape (\154 = 'l') and multi-digit backreference (\10)
    expect(searchHistory(store, { query: "\\154egacyMarker777", regex: true }).hits.length).toBe(1);
    expect(
      searchHistory(store, { query: "(l)(e)(g)(a)(c)(y)(M)(a)(r)(k)er777", regex: true }).hits.length,
    ).toBe(1);
    expect(
      searchHistory(store, { query: "()(l)(e)(g)(a)(c)(y)(M)(a)(r)\\10?ker777", regex: true }).hits.length,
    ).toBe(1);

    // 4. Synchronous Worker constructor throw must still release lock so subsequent rebuild succeeds
    const RealWorker = globalThis.Worker;
    globalThis.Worker = class {
      constructor() {
        throw new Error("simulated ctor failure");
      }
    } as unknown as typeof Worker;
    try {
      await expect(store.rebuildAsync()).rejects.toThrow(/simulated ctor failure/);
    } finally {
      globalThis.Worker = RealWorker;
    }
    expect(fs.existsSync(`${indexDbPath}.lock`)).toBe(false);
    const recovered = await store.rebuildAsync();
    expect(recovered.mode).toBe("full");
  });

  test("v1.0.4 P1: interrupted v1.0.2 -> v1.0.4 migration under busy lock or Worker failure preserves session_sync and purges deleted sessions on retry", async () => {
    store.rebuild();
    // Simulate a v1.0.2 index on disk (12-column session_sync + v3|... fingerprint)
    const idx = store.openIndexDb();
    idx.exec(`
      DROP TABLE session_sync;
      CREATE TABLE session_sync (
        session_id TEXT PRIMARY KEY,
        meta_sig TEXT NOT NULL,
        msg_count INTEGER NOT NULL DEFAULT 0,
        msg_max_rowid INTEGER NOT NULL DEFAULT 0,
        msg_sum_rowid INTEGER NOT NULL DEFAULT 0,
        msg_sum_upd INTEGER NOT NULL DEFAULT 0,
        msg_sum_bytes INTEGER NOT NULL DEFAULT 0,
        part_count INTEGER NOT NULL DEFAULT 0,
        part_max_rowid INTEGER NOT NULL DEFAULT 0,
        part_sum_rowid INTEGER NOT NULL DEFAULT 0,
        part_sum_upd INTEGER NOT NULL DEFAULT 0,
        part_sum_bytes INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO session_sync(session_id, meta_sig) VALUES ('ses_v26', 'old1'), ('ses_legacy', 'old2');
      UPDATE meta SET value = 'v3|r:0|t:1|m:8192' WHERE key = 'fingerprint';
    `);
    store.closeIndexDb();

    // Delete ses_legacy in source DB while a foreign lock blocks the first migration attempt
    srcDb.exec("BEGIN; DELETE FROM session_message WHERE session_id = 'ses_legacy'; DELETE FROM session_v2 WHERE id = 'ses_legacy'; COMMIT;");

    const lockPath = `${indexDbPath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "foreign-owner", startedAt: Date.now() }));
    await expect(store.syncIncrementalAsync()).rejects.toThrow(/busy/i);

    // 12-column session_sync and both session IDs MUST remain intact while lock was busy!
    const colsWhileBusy = store
      .openIndexDb()
      .query("PRAGMA table_info(session_sync)")
      .all() as Array<{ name: string }>;
    const rowsWhileBusy = store
      .openIndexDb()
      .query("SELECT session_id FROM session_sync ORDER BY session_id")
      .all() as Array<{ session_id: string }>;
    expect(colsWhileBusy.length).toBe(12);
    expect(rowsWhileBusy.map((r) => r.session_id)).toEqual(["ses_legacy", "ses_v26"]);

    // Release foreign lock and retry: full migration runs and deleted session disappears
    fs.unlinkSync(lockPath);
    const migrated = await store.syncIncrementalAsync();
    expect(migrated.mode).toBe("full");
    expect(searchHistory(store, { query: "legacyMarker999" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);
  });

  test("v1.0.4 P1/P2: time_created-only and message_id/parent-id edits, corrupt index self-healing, WAL-safe publish, and lock token/TTL safety", async () => {
    store.rebuild();

    // 1. Changing ONLY time_created (keeping time_updated unchanged) updates hit timestamp & calendar filter
    const dec14 = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const dec16 = new Date(2026, 11, 16, 12, 0, 0).getTime();
    const dec20 = new Date(2026, 11, 20, 12, 0, 0).getTime();
    srcDb.run("UPDATE session_message SET time_created = ?, time_updated = ? WHERE id = 'msg_u1'", [dec14, dec20]);
    store.syncIncremental();
    expect(searchHistory(store, { query: "CreditScoreIQ", date: "2026-12-14" }).hits.length).toBe(1);

    srcDb.run("UPDATE session_message SET time_created = ? WHERE id = 'msg_u1'", [dec16]);
    store.syncIncremental();
    expect(searchHistory(store, { query: "CreditScoreIQ", date: "2026-12-14" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "CreditScoreIQ", date: "2026-12-16" }).hits.length).toBe(1);

    // 2. Changing session_message.id without changing time_updated or data length updates messageId
    srcDb.run("UPDATE session_message SET id = 'msg_u1_renamed' WHERE id = 'msg_u1'");
    store.syncIncremental();
    expect(searchHistory(store, { query: "CreditScoreIQ" }).hits[0].messageId).toBe("msg_u1_renamed");

    // 3. Corrupt index file on disk is quarantined to .corrupt-* and automatically rebuilt
    store.close();
    fs.writeFileSync(indexDbPath, "NOT A VALID SQLITE FILE CORRUPT HEADER 0000");
    const healedStore = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath, lockTtlMs: 50 });
    try {
      const stats = healedStore.getStats();
      expect(stats.totalDocs).toBeGreaterThanOrEqual(4);
      expect(searchHistory(healedStore, { query: "CreditScoreIQ" }).hits.length).toBe(1);
      const corruptBackups = fs.readdirSync(tmpDir).filter((n) => n.includes(".corrupt-"));
      expect(corruptBackups.length).toBeGreaterThanOrEqual(1);

      // 4. WAL-safe publish with open pinned reader transaction proves snapshot transition without stalling
      const pinnedReader = new Database(indexDbPath, { readonly: true });
      try {
        pinnedReader.exec("BEGIN;");
        const beforeRow = pinnedReader
          .query("SELECT content FROM docs WHERE message_id = 'msg_leg1'")
          .get() as { content: string };
        expect(beforeRow.content).toContain("legacyMarker999");

        srcDb.run(
          "UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'msg_leg1'",
          [JSON.stringify({ content: [{ type: "text", text: "UpdatedAfterWalSwap777" }] }), Date.now() + 5000],
        );
        const t0 = performance.now();
        const reb = await healedStore.rebuildAsync();
        const wall = performance.now() - t0;
        expect(reb.mode).toBe("full");
        expect(wall).toBeLessThan(2000);
        // Pinned reader still sees old snapshot until COMMIT, then sees UpdatedAfterWalSwap777
        const duringRow = pinnedReader
          .query("SELECT content FROM docs WHERE message_id = 'msg_leg1'")
          .get() as { content: string };
        expect(duringRow.content).toContain("legacyMarker999");
        pinnedReader.exec("COMMIT;");
        const afterRow = pinnedReader
          .query("SELECT content FROM docs WHERE message_id = 'msg_leg1'")
          .get() as { content: string };
        expect(afterRow.content).toContain("UpdatedAfterWalSwap777");
      } finally {
        try {
          pinnedReader.close();
        } catch {
          // ignore
        }
      }

      // 5. Foreign lock token is never deleted by another store's releaseLock(), and expired TTL lock is reclaimed
      const lp = `${indexDbPath}.lock`;
      fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, token: "other-token", startedAt: Date.now() }));
      (healedStore as unknown as { lockToken: string | null }).lockToken = "my-token";
      (healedStore as unknown as { releaseLock(): void }).releaseLock();
      expect(fs.existsSync(lp)).toBe(true);

      // Age lock past 50ms TTL so healedStore reclaims it via atomic rename
      const oldDate = new Date(Date.now() - 5000);
      fs.utimesSync(lp, oldDate, oldDate);
      fs.writeFileSync(
        lp,
        JSON.stringify({ pid: process.pid, token: "expired-token", startedAt: Date.now() - 5000 }),
      );
      fs.utimesSync(lp, oldDate, oldDate);
      const afterExpiry = healedStore.rebuild();
      expect(afterExpiry.mode).toBe("full");
      expect(fs.existsSync(lp)).toBe(false);
    } finally {
      healedStore.close();
    }
  });

  test("v1.0.4 P0/P1: ReDoS guard, non-quantifier brace regex, >500-session multi-term chunking, and Windows UNC rejection", async () => {
    const { extractGuaranteedLiteral, validateSafeRegex } = await import("../src/core/search.ts");
    const { isCustomLocalMatch, parseSafeLocalFileUrl } = await import("../bin/cli.ts");

    // 1. ReDoS patterns & overlong regexes are rejected immediately
    expect(() => validateSafeRegex("(a+)+$", "i")).toThrow(/backtracking|nested/i);
    expect(() => validateSafeRegex("([a-z]+)*$", "i")).toThrow(/backtracking|nested/i);
    expect(() => validateSafeRegex("(a|aa)+$", "i")).toThrow(/backtracking|alternation/i);
    expect(() => validateSafeRegex("a".repeat(300), "i")).toThrow(/maximum/i);

    // 2. Non-quantifier `{abc|ok}` does NOT skip top-level `|`
    expect(extractGuaranteedLiteral("incorrectprefix{abc|ok}tail")).toBeNull();
    srcDb.run(
      "INSERT INTO session_message VALUES ('msg_brace', 'ses_v26', 'user', 99, ?, ?, ?)",
      [Date.now(), Date.now(), JSON.stringify({ text: "matched ok}tail here" })],
    );
    store.rebuild();
    expect(
      searchHistory(store, { query: "incorrectprefix{abc|ok}tail", regex: true }).hits.length,
    ).toBe(1);

    // 3. Multi-term query chunks IN (...) cleanly across >500 matching sessions
    const insS = srcDb.prepare("INSERT INTO session_v2 VALUES (?, 'proj_bulk', ?, 'D:\\bulk', 1000, 2000)");
    const insM = srcDb.prepare("INSERT INTO session_message VALUES (?, ?, 'user', 1, 1500, 1500, ?)");
    const bulkPayload = JSON.stringify({ text: "ChunkAlphaToken ChunkBetaToken" });
    srcDb.transaction(() => {
      for (let i = 0; i < 620; i++) {
        insS.run(`s_bulk_${i}`, `Bulk ${i}`);
        insM.run(`m_bulk_${i}`, `s_bulk_${i}`, bulkPayload);
      }
    })();
    insS.finalize();
    insM.finalize();
    store.rebuild();
    const multi = searchHistory(store, { terms: ["ChunkAlphaToken", "ChunkBetaToken"], limit: 25 });
    expect(multi.totalMatched).toBe(620);
    expect(multi.hits.length).toBe(25);

    // 4. Windows UNC / remote host `file:` URLs are strictly rejected without filesystem/SMB access
    expect(parseSafeLocalFileUrl("file://attacker.example.com/share/plugin")).toBeNull();
    expect(parseSafeLocalFileUrl("https://attacker.example.com/plugin")).toBeNull();
    expect(isCustomLocalMatch("file://attacker.example.com/share/plugin")).toBe(false);
    expect(parseSafeLocalFileUrl("file:///D:/local/path")).not.toBeNull();
  });

  test("v1.0.4 P0/P2: agent tool scope ceiling, untrusted framing, allowAgentSettingsWrite policy, backup rotation, and uninstall --purge", async () => {
    store.rebuild();
    const { closeAllSharedStores, default: serverPlugin } = await import("../src/server/index.ts");

    let rpcHandlers: Record<string, (input: unknown, call: { error: (t: string, m: string) => unknown }) => Promise<unknown>> = {};
    const tools: Record<string, { execute: (raw: unknown, ctx?: { sessionID?: string }) => Promise<{ content: string }> }> = {};

    try {
      await serverPlugin.setup({
        location: { directory: tmpDir, project: { id: "proj_a" } },
        options: { sourceDbPath, indexDbPath, settingsPath },
        rpc: {
          register: (_def: unknown, handlers: typeof rpcHandlers) => {
            rpcHandlers = handlers;
          },
        },
        tool: {
          transform: (fn: (editor: { add: (t: { name: string; execute: (typeof tools)[string]["execute"] }) => void }) => void) =>
            fn({
              add: (t) => {
                tools[t.name] = t;
              },
            }),
        },
      } as never);

      const call = { error: (type: string, message: string) => ({ type, message }) };

      // 1. Agent `history_settings(action="update")` is blocked by default (`allowAgentSettingsWrite: false`)
      const deniedUpdate = await tools.history_settings.execute({
        action: "update",
        defaultScope: "all",
      });
      expect(deniedUpdate.content).toContain("allowAgentSettingsWrite=false");

      // 2. When user restricts `defaultScope` to `"project"`, agent tool cannot escalate to `"all"` (`ses_legacy` in `proj_b`)
      await rpcHandlers.updateSettings({ patch: { defaultScope: "project" }, rebuildNow: false }, call);
      const cappedSearch = await tools.history_search.execute(
        { query: "legacyMarker999", scope: "all", searchAllProjects: true },
        { sessionID: "ses_v26" },
      );
      expect(cappedSearch.content).toContain("No matches");

      // In-project hit succeeds and includes untrusted-data framing
      const inProjSearch = await tools.history_search.execute(
        { query: "CreditScoreIQ", scope: "all" },
        { sessionID: "ses_v26" },
      );
      expect(inProjSearch.content).toContain("UNTRUSTED HISTORICAL EXCERPTS");
      expect(inProjSearch.content).toContain("ses_v26");

      // 3. Conflicting sourceDbPath on the same pooled indexDbPath is rejected
      await expect(
        serverPlugin.setup({
          location: { directory: tmpDir, project: { id: "proj_a" } },
          options: {
            sourceDbPath: path.join(tmpDir, "conflicting-other-opencode.db"),
            indexDbPath,
            settingsPath,
          },
          rpc: { register: () => {} },
          tool: { transform: () => {} },
        } as never),
      ).rejects.toThrow(/Conflicting sourceDbPath/i);
    } finally {
      closeAllSharedStores();
    }

    // 4. CLI backup rotation caps `.bak-before-history-fts-*` at <= 5 files, and `uninstall --purge` deletes index & settings
    store.close();
    const cfgDir = path.join(tmpDir, "cfg", "opencode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgFile = path.join(cfgDir, "opencode.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ model: "demo", plugins: ["keep"] }, null, 2));
    const cliPath = path.resolve(import.meta.dir, "..", "bin", "cli.ts");
    const cliEnv = {
      ...process.env,
      XDG_CONFIG_HOME: path.dirname(cfgDir),
      XDG_DATA_HOME: path.join(tmpDir, "data"),
      OPENCODE_DB_PATH: sourceDbPath,
      OPENCODE_HISTORY_FTS_DB: indexDbPath,
      OPENCODE_HISTORY_FTS_CONFIG: settingsPath,
    };

    for (let i = 0; i < 7; i++) {
      const r = Bun.spawnSync(
        [process.execPath, cliPath, "install", "--no-index", "--spec", `opencode-history-fts@1.0.${i}`],
        { cwd: tmpDir, env: cliEnv, stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      expect(r.exitCode).toBe(0);
      await Bun.sleep(5);
    }
    const backups = fs.readdirSync(cfgDir).filter((n) => n.includes(".bak-before-history-fts-"));
    expect(backups.length).toBeLessThanOrEqual(5);

    expect(fs.existsSync(indexDbPath)).toBe(true);
    expect(fs.existsSync(settingsPath)).toBe(true);
    const purged = Bun.spawnSync([process.execPath, cliPath, "uninstall", "--purge"], {
      cwd: tmpDir,
      env: cliEnv,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    expect(purged.exitCode).toBe(0);
    expect(fs.existsSync(indexDbPath)).toBe(false);
    expect(fs.existsSync(settingsPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(cfgFile, "utf8")).plugins).toEqual(["keep"]);
  });

  test("v1.0.5 P1/P2: bad staging files and simulated source-read corruption never quarantine a healthy index, recovered handle closes cleanly, and dual JSON+JSONC preserves options", async () => {
    const { publishStagingViaWal } = await import("../src/core/staging.ts");

    store.updateSettings({ autoSync: false });
    store.rebuild();
    store.close();

    // 1. Corrupt staging DB must throw WITHOUT quarantining the healthy live index
    const badStaging = path.join(tmpDir, "bad-staging.db");
    fs.writeFileSync(badStaging, "not a sqlite database at all".repeat(50));
    expect(() => publishStagingViaWal(badStaging, indexDbPath)).toThrow();
    expect(fs.readdirSync(tmpDir).filter((n) => n.includes(".corrupt-")).length).toBe(0);
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);

    // 1b. A SQLITE_CORRUPT error raised while reading the source (simulated) never quarantines the healthy live index
    const realSyncUnlocked = (
      store as unknown as { syncIncrementalUnlocked: (...a: unknown[]) => unknown }
    ).syncIncrementalUnlocked;
    (
      store as unknown as { syncIncrementalUnlocked: (...a: unknown[]) => unknown }
    ).syncIncrementalUnlocked = () => {
      const err = new Error("database disk image is malformed") as Error & { code?: string };
      err.code = "SQLITE_CORRUPT";
      throw err;
    };
    try {
      expect(() => store.syncIncremental()).toThrow(/malformed/i);
    } finally {
      (
        store as unknown as { syncIncrementalUnlocked: (...a: unknown[]) => unknown }
      ).syncIncrementalUnlocked = realSyncUnlocked;
    }
    expect(fs.readdirSync(tmpDir).filter((n) => n.includes(".corrupt-")).length).toBe(0);
    expect(searchHistory(store, { query: "coupon435" }).hits.length).toBe(1);

    // 2. Corrupt live index recovered via openIndexDb reuses cached handle and closes cleanly on store.close()
    store.close();
    fs.writeFileSync(indexDbPath, "broken live index bytes ".repeat(80));
    const h1 = store.openIndexDb();
    const h2 = store.openIndexDb();
    expect(h1).toBe(h2);
    store.close();
    let stillOpen = false;
    try {
      stillOpen = !!h1.query("SELECT 1").get();
    } catch {
      stillOpen = false;
    }
    expect(stillOpen).toBe(false);

    // 3. Dual opencode.json (with plugin options) + opencode.jsonc (no plugin options) migrates options into jsonc
    const cfgDir = path.join(tmpDir, "dual-cfg", "opencode");
    fs.mkdirSync(cfgDir, { recursive: true });
    const jsonPath = path.join(cfgDir, "opencode.json");
    const jsoncPath = path.join(cfgDir, "opencode.jsonc");
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        plugins: ["keep-json", { package: "opencode-history-fts@1.0.3", options: { defaultLimit: 47, includeTools: false } }],
      }),
    );
    fs.writeFileSync(jsoncPath, '// keep header\n{"model":"fixture/demo"}\n');
    const cliPath = path.resolve(import.meta.dir, "..", "bin", "cli.ts");
    const dualRes = Bun.spawnSync(
      [process.execPath, cliPath, "install", "--no-index", "--spec", "opencode-history-fts@1.0.5"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.dirname(cfgDir),
          XDG_DATA_HOME: path.join(tmpDir, "data"),
          OPENCODE_DB_PATH: sourceDbPath,
          OPENCODE_HISTORY_FTS_DB: indexDbPath,
          OPENCODE_HISTORY_FTS_CONFIG: settingsPath,
        },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );
    expect(dualRes.exitCode).toBe(0);
    const afterJson = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as { plugins: unknown[] };
    const afterJsonc = Bun.JSONC.parse(fs.readFileSync(jsoncPath, "utf8")) as {
      model: string;
      plugins: Array<{ package?: string; options?: { defaultLimit?: number; includeTools?: boolean } }>;
    };
    expect(afterJson.plugins).toEqual(["keep-json"]);
    expect(afterJsonc.model).toBe("fixture/demo");
    expect(afterJsonc.plugins).toEqual([
      { package: "opencode-history-fts@1.0.5", options: { defaultLimit: 47, includeTools: false } },
    ]);
  });

  test("settings: cache follows external replacements, ignores transient read errors, and keys on option values", async () => {
    const { clearSettingsCache, loadSettings, saveSettings } = await import("../src/core/settings.ts");
    clearSettingsCache();
    saveSettings({ defaultLimit: 33 }, undefined, settingsPath);

    // Repeated loads of an unchanged file are served from cache (no extra reads).
    const origRead = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (typeof p === "string" && path.resolve(p) === path.resolve(settingsPath)) reads++;
      return (origRead as (...a: unknown[]) => unknown)(p, o);
    }) as typeof fs.readFileSync;
    try {
      expect(loadSettings(undefined, settingsPath).defaultLimit).toBe(33);
      const afterFirst = reads;
      expect(loadSettings(undefined, settingsPath).defaultLimit).toBe(33);
      expect(reads).toBe(afterFirst);
    } finally {
      fs.readFileSync = origRead;
    }

    // A genuine external atomic replacement (different process-style write) is picked up.
    fs.writeFileSync(`${settingsPath}.ext`, JSON.stringify({ defaultLimit: 65 }));
    fs.renameSync(`${settingsPath}.ext`, settingsPath);
    expect(loadSettings(undefined, settingsPath).defaultLimit).toBe(65);

    // A transient read error is retried and never cached as defaults.
    clearSettingsCache();
    let failedOnce = false;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (!failedOnce && typeof p === "string" && path.resolve(p) === path.resolve(settingsPath)) {
        failedOnce = true;
        throw Object.assign(new Error("simulated busy read"), { code: "EBUSY" });
      }
      return (origRead as (...a: unknown[]) => unknown)(p, o);
    }) as typeof fs.readFileSync;
    try {
      expect(loadSettings(undefined, settingsPath).defaultLimit).toBe(65);
    } finally {
      fs.readFileSync = origRead;
    }
    expect(failedOnce).toBe(true);

    // Options object mutated in place is not served from a stale identity-keyed cache.
    const opts: Record<string, unknown> = { defaultLimit: 39 };
    const isolated = path.join(tmpDir, "isolated-settings.json");
    const first = loadSettings(opts, isolated);
    first.defaultLimit = 8;
    expect(loadSettings(opts, isolated).defaultLimit).toBe(39);
    opts.defaultLimit = 64;
    expect(loadSettings(opts, isolated).defaultLimit).toBe(64);
  });

  test("settings: a save racing with another writer never resurrects stale values", async () => {
    const { clearSettingsCache, loadSettings, saveSettings } = await import("../src/core/settings.ts");
    clearSettingsCache();
    fs.writeFileSync(settingsPath, JSON.stringify({ defaultLimit: 43 }));

    // Another process replaces the file right after our own atomic rename.
    const origRename = fs.renameSync;
    let raced = false;
    fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
      origRename(a, b);
      if (!raced && path.resolve(String(b)) === path.resolve(settingsPath)) {
        raced = true;
        fs.writeFileSync(`${settingsPath}.other`, JSON.stringify({ defaultLimit: 78 }));
        origRename(`${settingsPath}.other`, settingsPath);
      }
    }) as typeof fs.renameSync;
    try {
      saveSettings({ defaultLimit: 39 }, undefined, settingsPath);
    } finally {
      fs.renameSync = origRename;
    }
    expect(raced).toBe(true);
    expect([loadSettings(undefined, settingsPath).defaultLimit, loadSettings(undefined, settingsPath).defaultLimit]).toEqual([78, 78]);
    const saved = saveSettings({ snippetChars: 123 }, undefined, settingsPath).settings;
    expect(saved.defaultLimit).toBe(78);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).defaultLimit).toBe(78);

    // An unreadable or invalid settings file is never overwritten with defaults.
    fs.writeFileSync(settingsPath, "{ not json");
    expect(() => saveSettings({ snippetChars: 200 }, undefined, settingsPath)).toThrow(/not a valid JSON/);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe("{ not json");
    expect(fs.existsSync(`${settingsPath}.lock`)).toBe(false);
  });

  test("server: one effective default scope helper and storePool rejects a conflicting settingsPath", async () => {
    const { effectiveDefaultScope } = await import("../src/core/settings.ts");
    const { closeAllSharedStores, default: serverPlugin } = await import("../src/server/index.ts");
    expect(effectiveDefaultScope({ defaultScope: "all", searchAllProjectsByDefault: true })).toBe("all");
    expect(effectiveDefaultScope({ defaultScope: "all", searchAllProjectsByDefault: false })).toBe("project");
    expect(effectiveDefaultScope({ defaultScope: "project", searchAllProjectsByDefault: true })).toBe("project");
    expect(effectiveDefaultScope({ defaultScope: "session", searchAllProjectsByDefault: false })).toBe("session");

    try {
      await serverPlugin.setup({
        location: { directory: tmpDir, project: { id: "proj_a" } },
        options: { sourceDbPath, indexDbPath, settingsPath },
        rpc: { register: () => {} },
        tool: { transform: () => {} },
      } as never);
      await expect(
        serverPlugin.setup({
          location: { directory: tmpDir, project: { id: "proj_a" } },
          options: { sourceDbPath, indexDbPath, settingsPath: path.join(tmpDir, "other-settings.json") },
          rpc: { register: () => {} },
          tool: { transform: () => {} },
        } as never),
      ).rejects.toThrow(/Conflicting settingsPath/i);
    } finally {
      closeAllSharedStores();
    }
  });

  test("publication: inconsistent or foreign staging files are rejected in both direct-rename and WAL paths", async () => {
    store.updateSettings({ autoSync: false });
    store.rebuild();
    store.close();
    srcDb.run("UPDATE session_message SET data = ? WHERE id = 'msg_u1'", [
      JSON.stringify({ text: "FreshStageMarker42" }),
    ]);

    const faults: Array<[string, (db: Database) => void, RegExp]> = [
      ["empty-fts", (db) => db.exec("INSERT INTO docs_fts(docs_fts) VALUES('delete-all')"), /full-text index covers/],
      ["missing-row", (db) => db.exec("DELETE FROM docs WHERE message_id = 'msg_u1'"), /documents, but the build reported/],
      ["wrong-version", (db) => db.exec("UPDATE meta SET value = '999' WHERE key = 'schema_version'"), /schema_version 999/],
      ["bad-header", () => {}, /invalid SQLite header/],
    ];
    for (const held of [false, true]) {
      for (const [name, mutate, expectedError] of faults) {
        const peer = held ? new Database(indexDbPath, { readonly: true }) : null;
        const s = store as unknown as { tryAtomicRename: (p: string) => boolean };
        const real = s.tryAtomicRename.bind(store);
        s.tryAtomicRename = (p: string) => {
          if (name === "bad-header") {
            fs.writeFileSync(p, "corrupt stage payload ".repeat(64));
          } else {
            const db = new Database(p);
            try {
              mutate(db);
            } finally {
              db.close();
            }
          }
          return real(p);
        };
        try {
          await expect(store.rebuildAsync()).rejects.toThrow(expectedError);
        } finally {
          s.tryAtomicRename = real;
          peer?.close();
        }
        expect(fs.existsSync(`${indexDbPath}.lock`)).toBe(false);
        expect(searchHistory(store, { query: "CreditScoreIQ" }).hits.length).toBe(1);
        expect(searchHistory(store, { query: "FreshStageMarker42" }).hits.length).toBe(0);
      }
    }
    // Control: an untouched stage is published.
    await store.rebuildAsync();
    expect(searchHistory(store, { query: "FreshStageMarker42" }).hits.length).toBe(1);
  });

  test("quarantine: SQLITE_CANTOPEN is not corruption and a failed move keeps the original bytes", async () => {
    const { isCorruptSqliteError, quarantineCorruptDbFiles } = await import("../src/core/staging.ts");
    expect(isCorruptSqliteError(Object.assign(new Error("unable to open"), { code: "SQLITE_CANTOPEN" }))).toBe(false);
    expect(isCorruptSqliteError(Object.assign(new Error("malformed"), { code: "SQLITE_CORRUPT" }))).toBe(true);

    const badFile = path.join(tmpDir, "keep-bad.db");
    const badBytes = Buffer.from("ORIGINAL BAD INDEX BYTES 1234567890".repeat(20));
    fs.writeFileSync(badFile, badBytes);
    const origRename = fs.renameSync;
    fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
      if (String(a) === badFile && String(b).includes(".corrupt-")) {
        throw Object.assign(new Error("simulated move error"), { code: "EIO" });
      }
      return origRename(a, b);
    }) as typeof fs.renameSync;
    try {
      expect(() => quarantineCorruptDbFiles(badFile)).toThrow(/Failed to quarantine/i);
    } finally {
      fs.renameSync = origRename;
    }
    expect(fs.readFileSync(badFile).equals(badBytes)).toBe(true);
  });

  test("recovery: corrupt index is rebuilt off-thread; a busy build lock yields an explicit error that persists across restarts until recovered", async () => {
    const { searchHistoryAsync } = await import("../src/core/search.ts");
    store.updateSettings({ autoSync: false });
    store.rebuild();
    store.close();

    // Normal async recovery for stats and search.
    fs.writeFileSync(indexDbPath, "corrupt for statsAsync ".repeat(30));
    expect((await store.getStatsAsync()).totalDocs).toBeGreaterThanOrEqual(4);
    store.close();
    fs.writeFileSync(indexDbPath, "corrupt for searchAsync ".repeat(30));
    expect((await searchHistoryAsync(store, { query: "coupon435" })).totalMatched).toBe(1);

    // Another owner holds the build lock: stats and search report an explicit error, never an empty success.
    store.close();
    fs.writeFileSync(indexDbPath, "corrupt while busy ".repeat(30));
    const holder = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    expect(holder.tryAcquireExternalLock()).toBe(true);
    try {
      await expect(store.getStatsAsync()).rejects.toThrow(/rebuilt by another process/);
      await expect(searchHistoryAsync(store, { query: "coupon435" })).rejects.toThrow(/rebuilt by another process/);
    } finally {
      holder.releaseExternalLock();
      holder.close();
    }
    // A brand-new process (no in-memory state) still recognizes the never-built index and recovers it.
    store.close();
    const restarted = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    try {
      expect((await searchHistoryAsync(restarted, { query: "coupon435" })).totalMatched).toBe(1);
    } finally {
      restarted.close();
    }

    // A Worker launch failure is propagated to every concurrent waiter.
    store.close();
    fs.writeFileSync(indexDbPath, "corrupt with worker failure ".repeat(30));
    const RealWorker = globalThis.Worker;
    globalThis.Worker = class {
      constructor() {
        throw new Error("simulated worker launch failure");
      }
    } as unknown as typeof Worker;
    let results: Array<PromiseSettledResult<unknown>>;
    try {
      results = await Promise.allSettled([store.getStatsAsync(), searchHistoryAsync(store, { query: "coupon435" })]);
    } finally {
      globalThis.Worker = RealWorker;
    }
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect((await searchHistoryAsync(store, { query: "coupon435" })).totalMatched).toBe(1);
  });

  test("rebuild: V1 and V2 rows with zero or negative rowids are indexed, including multi-batch V1 tables", () => {
    // V2: messages with non-positive rowids.
    srcDb.run(
      "INSERT INTO session_message(rowid, id, session_id, type, seq, time_created, time_updated, data) VALUES (-5, 'msg_neg', 'ses_v26', 'user', 50, 1, 1, ?)",
      [JSON.stringify({ text: "NegativeRowidV2Marker" })],
    );
    srcDb.run(
      "INSERT INTO session_message(rowid, id, session_id, type, seq, time_created, time_updated, data) VALUES (0, 'msg_zero', 'ses_v26', 'user', 51, 1, 1, ?)",
      [JSON.stringify({ text: "ZeroRowidV2Marker" })],
    );
    store.rebuild();
    expect(searchHistory(store, { query: "NegativeRowidV2Marker" }).hits.length).toBe(1);
    expect(searchHistory(store, { query: "ZeroRowidV2Marker" }).hits.length).toBe(1);

    // V1: non-positive rowids plus more than one 2000-row batch.
    const v1Src = path.join(tmpDir, "v1-legacy.db");
    const v1Idx = path.join(tmpDir, "v1-index.db");
    const v1Db = new Database(v1Src);
    v1Db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      INSERT INTO session VALUES ('v1_s1', 'p_v1', 'Legacy V1', 'D:\\v1', 1000, 2000);
      INSERT INTO message VALUES ('v1_m1', 'v1_s1', 1000, 2000, '{"role":"user"}');
    `);
    const insPart = v1Db.prepare("INSERT INTO part(rowid, id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, 'v1_m1', 'v1_s1', ?, ?, ?)");
    v1Db.transaction(() => {
      insPart.run(-1, "p_neg", 1, 1, JSON.stringify({ type: "text", text: "V1NegativeRowidMarker" }));
      insPart.run(0, "p_zero", 1, 1, JSON.stringify({ type: "text", text: "V1ZeroRowidMarker" }));
      for (let i = 1; i <= 2050; i++) {
        insPart.run(i, `p_${i}`, 1000 + i, 1000 + i, JSON.stringify({ type: "text", text: i === 2040 ? "V1BatchTailToken888" : `row ${i}` }));
      }
    })();
    insPart.finalize();
    v1Db.close();

    const v1Store = new HistoryFtsStore({ sourceDbPath: v1Src, indexDbPath: v1Idx, settingsPath });
    try {
      const v1Res = v1Store.rebuild();
      expect(v1Res.totalDocs).toBe(2053);
      for (const q of ["V1NegativeRowidMarker", "V1ZeroRowidMarker", "V1BatchTailToken888"]) {
        expect(searchHistory(v1Store, { query: q }).hits.length).toBe(1);
      }
    } finally {
      v1Store.close();
    }
  });

  test("cleanup: index open and purge only touch names produced by the generators", async () => {
    const { isManagedCorruptFileName, isManagedStagingFileName } = await import("../src/core/staging.ts");
    const base = "history-fts.db";
    for (const name of [
      "history-fts.db.staging-1-2-notes.db",
      "history-fts.db.staging-2026-12-manual.db",
      "history-fts.db.staging-2026-12-31.db",
      "history-fts.db.staging-notes.txt",
    ]) {
      expect(isManagedStagingFileName(base, name)).toBe(false);
    }
    expect(isManagedStagingFileName(base, "history-fts.db.staging-654321-1725500000000-123abc.db")).toBe(true);
    expect(isManagedStagingFileName(base, "history-fts.db.staging-654321-1725500000000-123abc.db-wal")).toBe(true);
    for (const name of [
      "history-fts.db.corrupt-1",
      "history-fts.db.corrupt-2026-12",
      "history-fts.db.corrupt-20261226",
      "history-fts.db.corrupt-report.md",
    ]) {
      expect(isManagedCorruptFileName(base, name)).toBe(false);
    }
    expect(isManagedCorruptFileName(base, "history-fts.db.corrupt-1725500000000-654321")).toBe(true);
    expect(isManagedCorruptFileName(base, "history-fts.db.corrupt-1725500000000-654321-wal")).toBe(true);

    // Opening the index removes only an abandoned generated staging file.
    const manual = `${indexDbPath}.staging-1-2-notes.db`;
    const generated = `${indexDbPath}.staging-999999999-1725500000000-abc123.db`;
    fs.writeFileSync(manual, "user notes");
    fs.writeFileSync(generated, "abandoned stage");
    store.close();
    const fresh = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    try {
      fresh.openIndexDb();
    } finally {
      fresh.close();
    }
    expect(fs.existsSync(manual)).toBe(true);
    expect(fs.existsSync(generated)).toBe(false);
  });
});
