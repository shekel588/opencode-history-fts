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

    // 2. Move message between sessions (earlier <- later) must not lose the moved doc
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
});
