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

    // Tools & reasoning excluded by default for compact fast conversation-text index
    expect(searchHistory(store, { query: "PLANCS4D" }).hits.length).toBe(0);
    expect(searchHistory(store, { query: "reasoningTokenXYZ" }).hits.length).toBe(0);

    // Enabling includeTools indexes structured [{type:'text', text:...}] tool outputs
    store.updateSettings({ includeTools: true });
    const hitTool = searchHistory(store, { query: "PLANCS4D" });
    expect(hitTool.hits.length).toBe(1);
    expect(hitTool.hits[0].partType).toBe("tool");
    expect(hitTool.hits[0].toolName).toBe("shell");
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
});
