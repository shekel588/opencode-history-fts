import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "../bin/cli.ts";
import { fileGuardSupported, setFileGuardEnabledForTests } from "../src/cli/atomic-file.ts";
import {
  buildConfigWithPlugins,
  commitConfigWithCas,
  installPluginConfig,
  parseConfigObject,
  stripJsonc,
  uninstallPluginConfig,
  withConfigLock,
} from "../src/cli/config-edit.ts";
import { HistoryFtsStore } from "../src/core/index-db.ts";
import { clearSettingsCache } from "../src/core/settings.ts";

describe("CLI config editor, CAS lock, dual-file migration, and purge boundaries", () => {
  let tmpDir: string;
  let cfgDir: string;
  let dataDir: string;
  let sourceDbPath: string;
  let indexDbPath: string;
  let settingsPath: string;
  let savedEnv: Record<string, string | undefined>;
  const cliPath = path.resolve(import.meta.dir, "..", "bin", "cli.ts");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-fts-cli-test-"));
    cfgDir = path.join(tmpDir, "cfg", "opencode");
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(cfgDir, { recursive: true });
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
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      OPENCODE_DB_PATH: process.env.OPENCODE_DB_PATH,
      OPENCODE_HISTORY_FTS_DB: process.env.OPENCODE_HISTORY_FTS_DB,
      OPENCODE_HISTORY_FTS_CONFIG: process.env.OPENCODE_HISTORY_FTS_CONFIG,
    };
    process.env.XDG_CONFIG_HOME = path.dirname(cfgDir);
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

  test("JSONC editing preserves top/inline/nested comments, handles \\uXXXX keys, and enforces strict .json", () => {
    const jsoncPath = path.join(cfgDir, "opencode.jsonc");
    const raw = [
      "// top comment",
      "{",
      '  "model": "demo/kept", // inline comment',
      '  "plug\\u0069ns": [',
      '    "other-plugin", // keep me',
      "    {",
      '      "pack\\u0061ge": "opencode-history-fts@1.0.4",',
      '      "options": {',
      "        // nested option comment",
      '        "defaultLimit": 42,',
      "      },",
      "    },",
      "  ],",
      "}",
      "",
    ].join("\n");
    const cfg = parseConfigObject(raw);
    const nextPlugins = [
      "other-plugin",
      { package: "opencode-history-fts@1.0.5", options: { defaultLimit: 42 } },
    ];
    const updated = buildConfigWithPlugins(jsoncPath, raw, cfg, nextPlugins, {
      removeIndices: new Set(),
      replaceAt: new Map([[1, nextPlugins[1]]]),
    });

    expect(updated).toContain("// top comment");
    expect(updated).toContain("// inline comment");
    expect(updated).toContain("// keep me");
    expect(updated).toContain("// nested option comment");
    expect(updated).toContain("opencode-history-fts@1.0.5");
    const parsed = JSON.parse(stripJsonc(updated)) as { model: string; plugins: unknown[] };
    expect(parsed.model).toBe("demo/kept");
    expect(parsed.plugins).toEqual(nextPlugins);

    // Strict .json removes trailing comma on uninstall and stays valid JSON.parse
    const jsonPath = path.join(cfgDir, "opencode.json");
    const jsonRaw = '{\n  "plugins": ["keep", "opencode-history-fts@1.0.4"]\n}\n';
    const jsonCfg = parseConfigObject(jsonRaw);
    const jsonOut = buildConfigWithPlugins(jsonPath, jsonRaw, jsonCfg, ["keep"], {
      removeIndices: new Set([1]),
    });
    expect(() => JSON.parse(jsonOut)).not.toThrow();
    expect(JSON.parse(jsonOut).plugins).toEqual(["keep"]);

    // Malformed config throws without writing
    expect(() => parseConfigObject("{not json")).toThrow();
    expect(() => parseConfigObject("[]")).toThrow(/object/i);
  });

  const installInput = (primary: string, all: string[]) => ({
    globalConfigPath: primary,
    allConfigPaths: all,
    spec: "opencode-history-fts@1.0.5",
    explicitSpec: "opencode-history-fts@1.0.5",
    defaultSpec: "opencode-history-fts",
    pkgName: "opencode-history-fts",
    keepLegacy: false,
    announceBackup: false,
  });
  const ourPlan = (cfgPath: string) => (_existed: boolean, raw: string, cfg: Record<string, unknown>) => {
    const list = Array.isArray(cfg.plugins) ? [...cfg.plugins] : [];
    const replaceAt = new Map<number, unknown>();
    const next = list.map((e, idx) => {
      if (e === "opencode-history-fts@1.0.3") {
        replaceAt.set(idx, "opencode-history-fts@1.0.5");
        return "opencode-history-fts@1.0.5";
      }
      return e;
    });
    return {
      changed: true as const,
      serialized: buildConfigWithPlugins(cfgPath, raw, cfg, next, { removeIndices: new Set(), replaceAt }),
      meta: null,
    };
  };
  const leftovers = () =>
    fs.readdirSync(cfgDir).filter((n) => /\.(tmp|snap|prev)$/.test(n) || n.endsWith(".lock"));

  test("commit creates brand-new files and leaves no temporary files", () => {
    const newPath = path.join(cfgDir, "fresh.json");
    const created = commitConfigWithCas(newPath, () => ({
      changed: true,
      serialized: JSON.stringify({ model: "m", plugins: ["opencode-history-fts@1.0.5"] }, null, 2),
      meta: null,
    }));
    expect(created.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(newPath, "utf8")).plugins).toEqual(["opencode-history-fts@1.0.5"]);
    expect(leftovers()).toEqual([]);
  });

  test.if(fileGuardSupported())(
    "Windows guard: external saves during the commit fail explicitly instead of being overwritten, then succeed",
    () => {
      const cfgPath = path.join(cfgDir, "opencode.json");
      const draft = path.join(cfgDir, "editor.draft");
      fs.writeFileSync(cfgPath, JSON.stringify({ model: "demo/original", plugins: ["keep", "opencode-history-fts@1.0.3"] }));
      const edit = { model: "demo/editor", plugins: ["keep", "opencode-history-fts@1.0.3", "added-by-editor"] };
      fs.writeFileSync(draft, JSON.stringify(edit));

      const origWrite = fs.writeFileSync;
      const attempts: string[] = [];
      let everMissing = false;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: unknown, opts?: unknown) => {
        const res = (origWrite as (...a: unknown[]) => unknown)(p, data, opts);
        // Our temp file is written while the guard is held: an editor's save must fail right now.
        if (typeof p === "string" && p.endsWith(".tmp") && p.startsWith(cfgPath)) {
          if (!fs.existsSync(cfgPath)) everMissing = true;
          for (const [label, fn] of [
            ["rename-over", () => fs.renameSync(draft, cfgPath)],
            ["write-in-place", () => origWrite(cfgPath, "{}")],
          ] as const) {
            try {
              fn();
              attempts.push(`${label}:succeeded`);
            } catch (err) {
              attempts.push(`${label}:${(err as { code?: string }).code}`);
            }
          }
          expect(fs.readFileSync(cfgPath, "utf8")).toContain("demo/original");
        }
        return res;
      }) as typeof fs.writeFileSync;
      try {
        commitConfigWithCas(cfgPath, ourPlan(cfgPath));
      } finally {
        fs.writeFileSync = origWrite;
      }
      expect(everMissing).toBe(false);
      expect(attempts.length).toBe(2);
      expect(attempts.every((a) => !a.endsWith(":succeeded"))).toBe(true);
      const ours = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      expect(ours.plugins).toEqual(["keep", "opencode-history-fts@1.0.5"]);
      // The editor retries after the guard is released and its save lands intact.
      fs.renameSync(draft, cfgPath);
      expect(JSON.parse(fs.readFileSync(cfgPath, "utf8"))).toEqual(edit);
      expect(leftovers()).toEqual([]);
    },
  );

  test("an edit saved after validation but before the guarded read is planned on, not lost", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ model: "demo/original", plugins: ["keep", "opencode-history-fts@1.0.3"] }));
    const origRead = fs.readFileSync;
    let injected = false;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const v = (origRead as (...a: unknown[]) => unknown)(p, o);
      if (!injected && typeof p === "string" && path.resolve(p) === path.resolve(cfgPath)) {
        injected = true;
        fs.writeFileSync(cfgPath, JSON.stringify({ model: "demo/first", plugins: ["keep", "opencode-history-fts@1.0.3", "new-a"] }));
      }
      return v;
    }) as typeof fs.readFileSync;
    try {
      installPluginConfig(installInput(cfgPath, [path.join(cfgDir, "opencode.jsonc"), cfgPath]));
    } finally {
      fs.readFileSync = origRead;
    }
    expect(injected).toBe(true);
    const final = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(final.model).toBe("demo/first");
    expect(final.plugins).toContain("keep");
    expect(final.plugins).toContain("new-a");
    expect(final.plugins.filter((p: string) => p === "opencode-history-fts@1.0.5").length).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test("fallback without guard re-plans when the file changes between snapshot and replacement", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ model: "demo/original", plugins: ["keep", "opencode-history-fts@1.0.3"] }));
    setFileGuardEnabledForTests(false);
    const origRead = fs.readFileSync;
    let reads = 0;
    let injected = false;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: unknown) => {
      const isCfg = typeof p === "string" && path.resolve(p) === path.resolve(cfgPath);
      if (isCfg) reads++;
      // Second read = live check right before the replacement: an editor saved just now.
      if (isCfg && reads === 2 && !injected) {
        injected = true;
        fs.writeFileSync(cfgPath, JSON.stringify({ model: "demo/first", plugins: ["keep", "opencode-history-fts@1.0.3", "new-a"] }));
      }
      return (origRead as (...a: unknown[]) => unknown)(p, o);
    }) as typeof fs.readFileSync;
    try {
      commitConfigWithCas(cfgPath, ourPlan(cfgPath));
    } finally {
      fs.readFileSync = origRead;
      setFileGuardEnabledForTests(null);
    }
    expect(injected).toBe(true);
    const final = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(final.model).toBe("demo/first");
    expect(final.plugins).toEqual(["keep", "opencode-history-fts@1.0.5", "new-a"]);
    expect(leftovers()).toEqual([]);
  });

  test("dual JSON/JSONC install: one consistent snapshot decides options (primary wins, removal respected, migration otherwise)", () => {
    const jsonPath = path.join(cfgDir, "opencode.json");
    const jsoncPath = path.join(cfgDir, "opencode.jsonc");
    const entry = (limit: number) => ({ package: "opencode-history-fts@1.0.4", options: { defaultLimit: limit } });
    const read = (p: string) => JSON.parse(stripJsonc(fs.readFileSync(p, "utf8")));
    const ours = (list: unknown[]) =>
      list.filter((e) => String((e as { package?: string }).package ?? e).startsWith("opencode-history-fts"));

    // Migration: options only in the secondary file move to the primary.
    fs.writeFileSync(jsonPath, JSON.stringify({ plugins: ["keep-json", entry(47)] }));
    fs.writeFileSync(jsoncPath, JSON.stringify({ model: "fixture/demo" }));
    installPluginConfig(installInput(jsoncPath, [jsoncPath, jsonPath]));
    expect(read(jsonPath).plugins).toEqual(["keep-json"]);
    expect(ours(read(jsoncPath).plugins)).toEqual([{ package: "opencode-history-fts@1.0.5", options: { defaultLimit: 47 } }]);

    // Removal: user dropped options in the secondary (plain string) — nothing is resurrected.
    fs.writeFileSync(jsonPath, JSON.stringify({ plugins: ["keep-json", "opencode-history-fts@1.0.4"] }));
    fs.writeFileSync(jsoncPath, JSON.stringify({ model: "fixture/demo" }));
    installPluginConfig(installInput(jsoncPath, [jsoncPath, jsonPath]));
    expect(ours(read(jsoncPath).plugins)).toEqual(["opencode-history-fts@1.0.5"]);

    // Both files carry options: explicit options in the primary win.
    fs.writeFileSync(jsonPath, JSON.stringify({ plugins: ["keep-json", entry(72)] }));
    fs.writeFileSync(jsoncPath, JSON.stringify({ model: "test/last", plugins: ["latest-primary", entry(96)] }));
    installPluginConfig(installInput(jsoncPath, [jsoncPath, jsonPath]));
    const jc = read(jsoncPath);
    expect(jc.model).toBe("test/last");
    expect(jc.plugins).toEqual(["latest-primary", { package: "opencode-history-fts@1.0.5", options: { defaultLimit: 96 } }]);
    expect(read(jsonPath).plugins).toEqual(["keep-json"]);

    // Uninstall cleans up and keeps unrelated plugins.
    const uRes = uninstallPluginConfig({
      globalConfigPath: jsoncPath,
      allConfigPaths: [jsoncPath, jsonPath],
      defaultSpec: "opencode-history-fts",
      pkgName: "opencode-history-fts",
    });
    expect(uRes.modifiedPaths).toEqual([jsoncPath]);
    expect(read(jsoncPath).plugins).toEqual(["latest-primary"]);
  });

  test("dual JSON/JSONC install reconciles secondary edits made mid-transaction across retry", () => {
    const jsonPath = path.join(cfgDir, "opencode.json");
    const jsoncPath = path.join(cfgDir, "opencode.jsonc");
    const read = (p: string) => JSON.parse(stripJsonc(fs.readFileSync(p, "utf8")));
    const ours = (list: unknown[]) =>
      list.filter((e) => String((e as { package?: string }).package ?? e).startsWith("opencode-history-fts"));

    for (const mode of ["updated-options", "removed-options"] as const) {
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({
          plugins: ["keep-json", { package: "opencode-history-fts@1.0.4", options: { defaultLimit: 47, includeTools: false } }],
        }),
      );
      fs.writeFileSync(jsoncPath, JSON.stringify({ model: "fixture/demo" }));
      const origWrite = fs.writeFileSync;
      let injected = false;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: unknown, opts?: unknown) => {
        const res = (origWrite as (...a: unknown[]) => unknown)(p, data, opts);
        if (!injected && typeof p === "string" && p.includes("opencode.jsonc.bak-before-history-fts-")) {
          injected = true;
          const nextEntry =
            mode === "updated-options"
              ? { package: "opencode-history-fts@1.0.4", options: { defaultLimit: 72, includeTools: true } }
              : "opencode-history-fts@1.0.4";
          const draft = `${jsonPath}.draft`;
          origWrite(draft, JSON.stringify({ plugins: ["keep-json", "added", nextEntry] }));
          fs.renameSync(draft, jsonPath);
        }
        return res;
      }) as typeof fs.writeFileSync;
      try {
        installPluginConfig(installInput(jsoncPath, [jsoncPath, jsonPath]));
      } finally {
        fs.writeFileSync = origWrite;
      }
      expect(injected).toBe(true);
      expect(read(jsonPath).plugins).toEqual(["keep-json", "added"]);
      if (mode === "updated-options") {
        expect(ours(read(jsoncPath).plugins)).toEqual([
          { package: "opencode-history-fts@1.0.5", options: { defaultLimit: 72, includeTools: true } },
        ]);
      } else {
        expect(ours(read(jsoncPath).plugins)).toEqual(["opencode-history-fts@1.0.5"]);
      }
      expect(leftovers()).toEqual([]);
      for (const f of fs.readdirSync(cfgDir)) {
        if (f.includes(".bak-before-history-fts-")) fs.unlinkSync(path.join(cfgDir, f));
      }
    }
  });

  test("a read error on the secondary file fails the install explicitly and changes nothing", () => {
    const jsonPath = path.join(cfgDir, "opencode.json");
    const jsoncPath = path.join(cfgDir, "opencode.jsonc");
    const jsonRaw = JSON.stringify({ plugins: ["keep-json", { package: "opencode-history-fts@1.0.4", options: { defaultLimit: 47 } }] });
    const jsoncRaw = JSON.stringify({ model: "fixture/demo" });
    fs.writeFileSync(jsonPath, jsonRaw);
    fs.writeFileSync(jsoncPath, jsoncRaw);
    const origRead = fs.readFileSync;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (typeof p === "string" && path.resolve(p) === path.resolve(jsonPath)) {
        throw Object.assign(new Error("simulated persistent sharing violation"), { code: "EBUSY" });
      }
      return (origRead as (...a: unknown[]) => unknown)(p, o);
    }) as typeof fs.readFileSync;
    let error = "";
    try {
      installPluginConfig(installInput(jsoncPath, [jsoncPath, jsonPath]));
    } catch (err) {
      error = (err as Error).message;
    } finally {
      fs.readFileSync = origRead;
    }
    expect(error).toMatch(/Failed to read .*opencode\.json/);
    expect(fs.readFileSync(jsonPath, "utf8")).toBe(jsonRaw);
    expect(fs.readFileSync(jsoncPath, "utf8")).toBe(jsoncRaw);
    expect(leftovers()).toEqual([]);
  });

  test("interrupted writes are recovered before cleanup: missing config restored, unique leftovers preserved", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    const deadPid = 999999999;
    const stamp = Date.now() - 1000;
    const original = { model: "qa/newest", instructions: ["second.md"], plugins: ["keep", "added-in-editor", "opencode-history-fts@1.0.3"] };
    // Like an interrupted 1.0.5 installer: live file moved to `.prev`, candidate left in `.tmp`.
    fs.writeFileSync(`${cfgPath}.${deadPid}.${stamp}.abc123.prev`, JSON.stringify(original));
    fs.writeFileSync(`${cfgPath}.${deadPid}.${stamp}.abc123.tmp`, JSON.stringify({ plugins: ["opencode-history-fts@1.0.5"] }));
    // A unique orphan snapshot (content found nowhere else).
    fs.writeFileSync(`${cfgPath}.${deadPid}.${stamp - 5}.def456.snap`, JSON.stringify({ model: "only-here", plugins: [] }));

    const res = installPluginConfig(installInput(cfgPath, [path.join(cfgDir, "opencode.jsonc"), cfgPath]));
    expect(res.notes.some((n) => n.startsWith("Restored"))).toBe(true);
    const live = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(live.model).toBe("qa/newest");
    expect(live.instructions).toEqual(["second.md"]);
    expect(live.plugins).toEqual(["keep", "added-in-editor", "opencode-history-fts@1.0.5"]);
    const recovered = fs.readdirSync(cfgDir).filter((n) => n.includes(".recovered-history-fts-"));
    const recoveredModels = recovered.map((n) => JSON.parse(fs.readFileSync(path.join(cfgDir, n), "utf8")).model);
    expect(recoveredModels).toContain("only-here");
    expect(leftovers()).toEqual([]);
  });

  test("a failed backup write aborts before the live file or any snapshot is touched", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    const before = JSON.stringify({ model: "demo/first", plugins: ["keep", "opencode-history-fts@1.0.3"] });
    fs.writeFileSync(cfgPath, before);
    const origWrite = fs.writeFileSync;
    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: unknown, opts?: unknown) => {
      if (typeof p === "string" && p.includes(".bak-before-history-fts-")) {
        throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
      }
      return (origWrite as (...a: unknown[]) => unknown)(p, data, opts);
    }) as typeof fs.writeFileSync;
    try {
      expect(() => commitConfigWithCas(cfgPath, ourPlan(cfgPath))).toThrow(/disk full/);
    } finally {
      fs.writeFileSync = origWrite;
    }
    expect(fs.readFileSync(cfgPath, "utf8")).toBe(before);
    expect(leftovers()).toEqual([]);
  });

  test("backup rotation keeps five generated backups and never touches hand-written look-alikes", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ model: "before", plugins: ["other", "opencode-history-fts@1.0.4"] }));
    const notes = `${cfgPath}.bak-before-history-fts-notes.md`;
    const dated = `${cfgPath}.bak-before-history-fts-2026-12-23`;
    for (const p of [notes, dated]) {
      fs.writeFileSync(p, "handwritten");
      fs.utimesSync(p, new Date("2023-01-01"), new Date("2023-01-01"));
    }
    for (let i = 0; i < 7; i++) {
      expect(runCli(["install", "--no-index", "--spec", `opencode-history-fts@1.0.5-r${i}`])).toBe(0);
    }
    const files = fs.readdirSync(cfgDir);
    expect(fs.existsSync(notes)).toBe(true);
    expect(fs.existsSync(dated)).toBe(true);
    expect(files.filter((n) => /^opencode\.json\.bak-before-history-fts-\d{13}$/.test(n)).length).toBe(5);
  });

  test("config lock honours its deadline on persistent creation failures and on a live owner", () => {
    const lockDir = path.join(tmpDir, "lockdir");
    const lockFile = path.join(lockDir, ".history-fts-config.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    const origOpen = fs.openSync;
    fs.openSync = ((p: fs.PathLike, ...args: unknown[]) => {
      if (String(p) === lockFile) throw Object.assign(new Error("read-only folder"), { code: "EACCES" });
      return (origOpen as (...a: unknown[]) => number)(p, ...args);
    }) as typeof fs.openSync;
    let entered = false;
    const t0 = performance.now();
    try {
      expect(() => withConfigLock(lockDir, () => (entered = true), { waitMs: 40 })).toThrow(/EACCES/);
    } finally {
      fs.openSync = origOpen;
    }
    expect(performance.now() - t0).toBeLessThan(160);
    expect(entered).toBe(false);
    expect(fs.existsSync(lockFile)).toBe(false);

    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: "other", startedAt: Date.now() }));
    const t1 = performance.now();
    expect(() => withConfigLock(lockDir, () => (entered = true), { waitMs: 40 })).toThrow(/concurrent/);
    expect(performance.now() - t1).toBeLessThan(160);
    expect(entered).toBe(false);
    expect(fs.existsSync(lockFile)).toBe(true);
  });


  test("parallel CLI install/uninstall/mixed invocations never lose unrelated fields or leave temp files", async () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: path.dirname(cfgDir),
      XDG_DATA_HOME: dataDir,
      OPENCODE_DB_PATH: sourceDbPath,
      OPENCODE_HISTORY_FTS_DB: indexDbPath,
      OPENCODE_HISTORY_FTS_CONFIG: settingsPath,
    };

    for (const mode of ["install", "uninstall", "mixed"] as const) {
      const initial = {
        model: "qa/retained",
        plugins: ["extra", "opencode-history-fts@1.0.3"],
        instructions: ["team-notes.md"],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(initial));
      const cmds = Array.from({ length: 5 }, (_, i) =>
        mode === "install" || (mode === "mixed" && i % 2 === 0)
          ? [process.execPath, cliPath, "install", "--no-index", "--spec", "opencode-history-fts@1.0.5"]
          : [process.execPath, cliPath, "uninstall"],
      );
      const procs = cmds.map((cmd) =>
        Bun.spawn(cmd, { cwd: tmpDir, env, stdout: "pipe", stderr: "pipe", windowsHide: true }),
      );
      const results = await Promise.all(
        procs.map(async (p) => ({
          code: await p.exited,
          stderr: (await new Response(p.stderr).text()).trim(),
        })),
      );
      const failed = results.filter((r) => r.code !== 0);
      if (failed.length > 0) console.error(`[${mode}] failing commands:`, JSON.stringify(failed));
      expect(failed).toEqual([]);

      const finalCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
        model: string;
        plugins: string[];
        instructions: string[];
      };
      expect(finalCfg.model).toBe("qa/retained");
      expect(finalCfg.instructions).toEqual(["team-notes.md"]);
      expect(finalCfg.plugins).toContain("extra");
      const ours = finalCfg.plugins.filter((p) => p.startsWith("opencode-history-fts"));
      if (mode === "install") expect(ours).toEqual(["opencode-history-fts@1.0.5"]);
      else if (mode === "uninstall") expect(ours).toEqual([]);
      else expect(ours.length).toBeLessThanOrEqual(1);

      const leftovers = fs
        .readdirSync(cfgDir)
        .filter((n) => n.endsWith(".tmp") || n.endsWith(".prev") || n.endsWith(".snap"));
      expect(leftovers).toEqual([]);
    }
  });

  test("uninstall --purge removes only plugin-managed staging/corrupt artifacts and preserves user files", () => {
    const cfgPath = path.join(cfgDir, "opencode.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ plugins: ["keep", "opencode-history-fts@1.0.5"] }));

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

    expect(runCli(["uninstall", "--purge"])).toBe(0);
    expect(fs.existsSync(indexDbPath)).toBe(false);
    expect(fs.existsSync(settingsPath)).toBe(false);
    for (const suffix of managed) {
      expect(fs.existsSync(`${indexDbPath}${suffix}`)).toBe(false);
    }
    for (const suffix of unrelated) {
      expect(fs.existsSync(`${indexDbPath}${suffix}`)).toBe(true);
    }
    expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins).toEqual(["keep"]);
  });

  test("in-process runCli returns proper exit codes without calling process.exit()", () => {
    expect(runCli(["--help"])).toBe(0);
    expect(runCli(["--version"])).toBe(0);
    expect(runCli(["unknown-cmd"])).toBe(1);
    expect(runCli(["install", "--bogus"])).toBe(1);
    expect(runCli(["install", "--spec"])).toBe(1);
    expect(runCli(["uninstall", "--bogus"])).toBe(1);
    expect(runCli(["status", "--extra"])).toBe(1);
    expect(runCli(["reindex", "--bad"])).toBe(1);
    expect(runCli(["search"])).toBe(1);
    expect(runCli(["search", "--limit", "999", "foo"])).toBe(1);
    expect(runCli(["config", "badpair"])).toBe(1);
    expect(runCli(["config", "unknownKey=true"])).toBe(1);

    expect(runCli(["config", "defaultLimit=45"])).toBe(0);
    expect(runCli(["config"])).toBe(0);
    expect(runCli(["reindex"])).toBe(0);
    expect(runCli(["status"])).toBe(0);
    expect(runCli(["search", "CliUniqueMarker999"])).toBe(0);
    expect(runCli(["install", "--no-index", "--spec", "opencode-history-fts@1.0.5"])).toBe(0);
    expect(runCli(["uninstall"])).toBe(0);
  });
});
