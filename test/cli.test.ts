import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "../bin/cli.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import { clearSettingsCache } from "../src/core/settings.ts";

describe("CLI autonomous commands and purge boundaries", () => {
  let tmpDir: string;
  let dataDir: string;
  let sourceDbPath: string;
  let indexDbPath: string;
  let settingsPath: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-fts-cli-test-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    sourceDbPath = path.join(tmpDir, "opencode.db");
    indexDbPath = path.join(tmpDir, "history-fts.db");
    settingsPath = path.join(tmpDir, "history-fts.json");

    const db = new Database(sourceDbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.run("INSERT INTO session_v2 VALUES ('s1', 'p1', 'CLI Test', 'D:\\cli', 1000, 2000)");
    db.run(
      "INSERT INTO session_message VALUES ('m1', 's1', 'user', 1, 1500, 1500, ?)",
      [JSON.stringify({ text: "CliUniqueMarker999" })],
    );
    db.close();

    savedEnv = {
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      OPENCODE_DB_PATH: process.env.OPENCODE_DB_PATH,
      OPENCODE_HISTORY_FTS_DB: process.env.OPENCODE_HISTORY_FTS_DB,
      OPENCODE_HISTORY_FTS_CONFIG: process.env.OPENCODE_HISTORY_FTS_CONFIG,
    };
    process.env.XDG_DATA_HOME = dataDir;
    process.env.OPENCODE_DB_PATH = sourceDbPath;
    process.env.OPENCODE_HISTORY_FTS_DB = indexDbPath;
    process.env.OPENCODE_HISTORY_FTS_CONFIG = settingsPath;
    clearSettingsCache();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearSettingsCache();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      // ignore Windows temp cleanup timing
    }
  });

  test("purge removes only plugin-managed staging/corrupt artifacts and preserves user files", () => {
    const store = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    store.updateSettings({ autoSync: false });
    store.rebuild();
    store.close();

    const unrelated = [
      ".staging-notes.txt",
      ".corrupt-report.md",
      ".corrupt-archive-copy.db",
      ".txt",
      ".backup",
      "-notes.txt",
      ".corrupt-1",
      ".corrupt-2026-12",
      ".corrupt-20261226",
      ".staging-1-2-notes.db",
      ".staging-2026-12-manual.db",
      ".staging-2026-12-31.db",
    ];
    const managed = [
      ".staging-654321-1725500000000-123abc.db",
      ".staging-654321-1725500000000-123abc.db-wal",
      ".corrupt-1725500000000-654321",
      ".corrupt-1725500000000-654321-wal",
    ];
    for (const suffix of [...unrelated, ...managed]) {
      fs.writeFileSync(`${indexDbPath}${suffix}`, `data ${suffix}`);
    }

    expect(runCli(["purge"])).toBe(0);
    expect(fs.existsSync(indexDbPath)).toBe(false);
    expect(fs.existsSync(settingsPath)).toBe(false);
    for (const suffix of managed) expect(fs.existsSync(`${indexDbPath}${suffix}`)).toBe(false);
    for (const suffix of unrelated) expect(fs.existsSync(`${indexDbPath}${suffix}`)).toBe(true);
  });

  test("purge refuses while another process holds the build lock", () => {
    const store = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    store.rebuild();
    store.close();

    const holder = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath });
    expect(holder.tryAcquireExternalLock()).toBe(true);
    try {
      expect(runCli(["purge"])).toBe(1);
      expect(fs.existsSync(indexDbPath)).toBe(true);
    } finally {
      holder.releaseExternalLock();
      holder.close();
    }
  });

  test("in-process runCli returns proper exit codes and guides install/uninstall to OpenCode", () => {
    expect(runCli(["--help"])).toBe(0);
    expect(runCli(["--version"])).toBe(0);
    expect(runCli(["install"])).toBe(1);
    expect(runCli(["uninstall"])).toBe(1);
    expect(runCli(["purge", "--bogus"])).toBe(1);
    expect(runCli(["unknown-cmd"])).toBe(1);
    expect(runCli(["status", "--extra"])).toBe(1);
    expect(runCli(["reindex", "--bad"])).toBe(1);
    expect(runCli(["search"])).toBe(1);
    expect(runCli(["search", "--limit", "999", "foo"])).toBe(1);
    expect(runCli(["search", "--role", "bot", "foo"])).toBe(1);
    expect(runCli(["search", "--date", "2026-02-31", "foo"])).toBe(1);
    expect(runCli(["search", "--regex", "(a+)+$", "foo"])).toBe(1);
    expect(runCli(["config", "badpair"])).toBe(1);
    expect(runCli(["config", "unknownKey=true"])).toBe(1);
    expect(runCli(["config", "defaultScope=invalid"])).toBe(1);
    expect(runCli(["config", "autoSync=yes"])).toBe(1);
    expect(runCli(["config", "defaultLimit=3.5"])).toBe(1);

    expect(runCli(["config", "defaultLimit=45"])).toBe(0);
    expect(runCli(["config"])).toBe(0);
    expect(runCli(["reindex"])).toBe(0);
    expect(runCli(["reindex", "--incremental"])).toBe(0);
    expect(runCli(["status"])).toBe(0);
    expect(runCli(["search", "CliUniqueMarker999"])).toBe(0);
    expect(runCli(["purge"])).toBe(0);
  });
});
