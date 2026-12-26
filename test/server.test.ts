import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import serverPlugin, { closeAllSharedStores } from "../src/server/index.ts";
import { clearSettingsCache } from "../src/core/settings.ts";

describe("Server plugin lifecycle, VCS scoping, Standard Schema RPC, and events", () => {
  let tmpDir: string;
  let sourceDbPath: string;
  let indexDbPath: string;
  let settingsPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-fts-srv-test-"));
    sourceDbPath = path.join(tmpDir, "opencode.db");
    indexDbPath = path.join(tmpDir, "history-fts.db");
    settingsPath = path.join(tmpDir, "history-fts.json");

    const db = new Database(sourceDbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.run("INSERT INTO session_v2 VALUES ('s_proj', 'proj_a', 'Project Session', 'D:\\proj', 1000, 2000)");
    db.run("INSERT INTO session_v2 VALUES ('s_glob', 'global', 'Global Session', 'D:\\glob', 1000, 2000)");
    db.run("INSERT INTO session_v2 VALUES ('s_other', 'proj_b', 'Other Session', 'D:\\other', 1000, 2000)");
    db.run("INSERT INTO session_message VALUES ('m1', 's_proj', 'user', 1, 1000, 1000, ?)", [
      JSON.stringify({ text: "MarkerAlpha" }),
    ]);
    db.run("INSERT INTO session_message VALUES ('m2', 's_glob', 'user', 1, 1000, 1000, ?)", [
      JSON.stringify({ text: "MarkerGlobal" }),
    ]);
    db.run("INSERT INTO session_message VALUES ('m3', 's_other', 'user', 1, 1000, 1000, ?)", [
      JSON.stringify({ text: "MarkerOther" }),
    ]);
    db.close();
    clearSettingsCache();
  });

  afterEach(() => {
    closeAllSharedStores();
    clearSettingsCache();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      // ignore
    }
  });

  function makeHost(projectId: string, opts: { vcs?: { provider?: string; branch?: { current?: string } } | null; extraOpts?: Record<string, unknown> } = {}) {
    let handlers: Record<string, (input: unknown, call: { error: (t: string, m: string, d: unknown) => unknown }) => Promise<unknown>> = {};
    const tools: Record<string, { input: unknown; execute: (raw: unknown, ctx?: { sessionID?: string; signal?: AbortSignal }) => Promise<{ content: string }> }> = {};
    const emitted: Array<{ name: string; data: unknown }> = [];

    const ctx = {
      location: { directory: tmpDir, project: { id: projectId } },
      options: { sourceDbPath, indexDbPath, settingsPath, ...(opts.extraOpts ?? {}) },
      vcs: {
        get: async () => ({
          location: { directory: tmpDir },
          data: opts.vcs ?? { branch: {} },
        }),
      },
      rpc: {
        register: async (_def: unknown, h: typeof handlers) => {
          handlers = h;
          return {
            dispose: async () => {},
            events: {
              emit: async (name: string, data: unknown) => {
                emitted.push({ name, data });
              },
            },
          };
        },
      },
      tool: {
        transform: async (fn: (editor: { add: (t: (typeof tools)[string] & { name: string }) => void }) => void) => {
          fn({
            add: (t) => {
              tools[t.name] = t;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };
    return {
      ctx,
      call: { error: (type: string, message: string, data: unknown) => ({ type, message, data }) },
      get handlers() {
        return handlers;
      },
      tools,
      emitted,
    };
  }

  test("ref-counted storePool stays open until all plugin instances run Cleanup", async () => {
    const h1 = makeHost("proj_a", { vcs: { provider: "git", branch: { current: "main" } } });
    const h2 = makeHost("proj_a", { vcs: { provider: "git", branch: { current: "main" } } });
    const c1 = await serverPlugin.setup(h1.ctx as never);
    const c2 = await serverPlugin.setup(h2.ctx as never);
    expect(typeof c1).toBe("function");
    expect(typeof c2).toBe("function");

    await c1!();
    // Second instance still owns a live ref and can query normally.
    const res = (await h2.handlers.stats({}, h2.call)) as { totalDocs: number };
    expect(res.totalDocs).toBe(6);

    await c2!();
    // After final Cleanup, a different sourceDbPath can now bind the same indexDbPath.
    const h3 = makeHost("proj_a", {
      extraOpts: { sourceDbPath: path.join(tmpDir, "rebound.db") },
    });
    const c3 = await serverPlugin.setup(h3.ctx as never);
    await c3!();
  });

  test("uses ctx.vcs.get() for project scope and emits live RPC events without skippedBusy noise", async () => {
    const gitHost = makeHost("proj_a", { vcs: { provider: "git", branch: { current: "main" } } });
    const nonVcsHost = makeHost("proj_a", { vcs: null });
    const cGit = await serverPlugin.setup(gitHost.ctx as never);
    const cNon = await serverPlugin.setup(nonVcsHost.ctx as never);

    try {
      const gitRes = (await gitHost.handlers.search({ query: "Marker", scope: "project" }, gitHost.call)) as {
        hits: Array<{ sessionId: string }>;
      };
      expect(gitRes.hits.map((h) => h.sessionId)).toEqual(["s_proj"]);

      const nonVcsRes = (await nonVcsHost.handlers.search({ query: "Marker", scope: "project" }, nonVcsHost.call)) as {
        hits: Array<{ sessionId: string }>;
      };
      expect(nonVcsRes.hits.map((h) => h.sessionId).sort()).toEqual(["s_glob", "s_proj"]);

      await gitHost.handlers.updateSettings({ patch: { defaultLimit: 42 }, rebuildNow: false }, gitHost.call);
      expect(gitHost.emitted.some((e) => e.name === "settingsChanged")).toBe(true);

      await gitHost.handlers.sync({ full: true }, gitHost.call);
      expect(gitHost.emitted.some((e) => e.name === "indexUpdated")).toBe(true);
      expect(gitHost.emitted.some((e) => e.name === "rebuildFinished")).toBe(true);

      // Tool `history_search` respects `toolMaxScope: "project"` ceiling and frames untrusted excerpts.
      const toolHost = makeHost("proj_a", {
        vcs: { provider: "git" },
        extraOpts: { toolMaxScope: "project" },
      });
      const cTool = await serverPlugin.setup(toolHost.ctx as never);
      try {
        const blocked = await toolHost.tools.history_search.execute({ query: "MarkerOther", scope: "all" });
        expect(blocked.content).toContain("No matches");
        const allowed = await toolHost.tools.history_search.execute({ query: "MarkerAlpha", scope: "all" });
        expect(allowed.content).toContain("UNTRUSTED HISTORICAL EXCERPTS");
      } finally {
        await cTool!();
      }
    } finally {
      await cGit!();
      await cNon!();
    }
  });
});
