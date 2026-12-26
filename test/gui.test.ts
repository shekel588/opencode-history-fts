import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { DEFAULT_SETTINGS } from "../src/core/types.ts";

const GUI_ENTRY = path.resolve(import.meta.dir, "..", "gui", "init.js");

function createGuiHarness() {
  const mkSignal = () => {
    const handlers: Array<(...args: unknown[]) => void> = [];
    let version = 0;
    return {
      Version: () => version,
      Fire: (...args: unknown[]) => {
        version++;
        for (const h of [...handlers]) h(...args);
      },
      Connect: (fn: (...args: unknown[]) => void) => {
        handlers.push(fn);
        return { Disconnect: () => {} };
      },
    };
  };

  const commands: Array<{ id: string; bind?: string; withdrawn?: boolean }> = [];
  const serverEvents = new Map<string, ReturnType<typeof mkSignal>>();
  const toasts: Array<{ kind: string; msg: string }> = [];
  let prefsState = { replaceNativeShortcut: true };
  let liveStats = {
    protocolVersion: 1,
    sourceDbPath: "src.db",
    sourceDbExists: true,
    sourceDbBytes: 1024,
    indexDbPath: "idx.db",
    indexDbBytes: 2048,
    schemaVersion: 3,
    sourceSchema: "v2-parts",
    totalDocs: 10,
    totalSessions: 2,
    byPartType: { text: 10 },
    lastSyncedAt: 1700000000000,
    settings: { ...DEFAULT_SETTINGS },
  };
  let rpcCalls = 0;
  let routedSession: { id: string; directory: string; serverId: string } | null = {
    id: "s1",
    directory: "D:\\proj",
    serverId: "local",
  };
  const editorChanged = mkSignal();
  const editorSubmitted = mkSignal();
  const editorKey = mkSignal();
  let editorText = "";

  const services: Record<string, unknown> = {
    Server: {
      IsLive: () => true,
      Connected: mkSignal(),
      OnEvent: (prefix: string) => {
        let sig = serverEvents.get(prefix);
        if (!sig) {
          sig = mkSignal();
          serverEvents.set(prefix, sig);
        }
        return sig;
      },
      RpcAsync: async (_rpcId: string, method: string, input: Record<string, unknown>) => {
        rpcCalls++;
        if (method === "stats") return { ok: true, json: { output: liveStats } };
        if (method === "search") {
          return {
            ok: true,
            json: { output: { hits: [], totalMatched: 0, elapsedMs: 1, indexedDocs: liveStats.totalDocs, mode: "trigram", query: input.query } },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    },
    Sessions: {
      Routed: () => routedSession,
      RoutedChanged: mkSignal(),
    },
    Composer: { Active: () => false, Directory: () => "" },
    Servers: { Current: () => "local" },
    Tabs: { Open: () => {} },
    Layout: { OpenSettings: () => {}, OpenPanel: () => {} },
    Dialog: { IsOpen: () => false, Open: () => {}, Close: () => {} },
    Toast: {
      Success: (msg: string) => toasts.push({ kind: "success", msg }),
      Error: (msg: string) => toasts.push({ kind: "error", msg }),
      Warning: (msg: string) => toasts.push({ kind: "warning", msg }),
    },
    I18n: { Locale: () => ({ tag: "en" }) },
    Store: {
      Value: () => ({
        Get: () => prefsState,
        Set: (next: typeof prefsState) => {
          prefsState = next;
        },
      }),
    },
  };

  let initFn: ((ctx: unknown) => void) | null = null;
  let capturedSettingsRender: (() => unknown) | null = null;
  const mod = { exports: {} as unknown };
  const fakeRequire = (name: string) => {
    if (name === "@opencode/plugin") {
      return {
        defineWindow: (fn: (ctx: unknown) => void) => {
          initFn = fn;
          return fn;
        },
      };
    }
    if (name === "@opencode/ui") {
      return new Proxy(
        {},
        {
          get: (_target, prop) => (...args: unknown[]) => ({ kind: String(prop), args }),
        },
      );
    }
    throw new Error(`Unexpected require: ${name}`);
  };

  const sandbox = vm.createContext({
    require: fakeRequire,
    module: mod,
    exports: mod.exports,
    console,
    Date,
    String,
    Number,
    Object,
    Array,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(fs.readFileSync(GUI_ENTRY, "utf8"), sandbox, { filename: GUI_ENTRY });

  const ctx = {
    options: {},
    GetService: (name: string) => services[name],
    CreateSignal: mkSignal,
    CreateEditor: () => ({
      Version: () => 1,
      Text: () => editorText,
      SetText: (t: string) => {
        editorText = t;
      },
      Focus: () => {},
      Changed: editorChanged,
      Submitted: editorSubmitted,
      KeyPressed: editorKey,
    }),
    AddCommand: (cmd: { id: string; bind?: string }) => {
      const rec = { ...cmd, withdrawn: false };
      commands.push(rec);
      return {
        Withdraw: () => {
          rec.withdrawn = true;
        },
      };
    },
    AddDialog: () => {},
    AddSlot: () => {},
    AddPanel: () => {},
    AddSettingsPage: (page: { render: (v: { Memo: (_k: string, _v: string, fn: () => unknown) => unknown }) => unknown }) => {
      capturedSettingsRender = () => page.render({ Memo: (_k, _v, fn) => fn() });
    },
  };
  initFn!(ctx);

  return {
    commands,
    toasts,
    emitEvent: (ev: { type: string; data: unknown; serverId: string }) => {
      serverEvents.get("rpc.history-fts.")?.Fire(ev);
    },
    get prefs() {
      return prefsState;
    },
    get rpcCalls() {
      return rpcCalls;
    },
    renderSettings: () => capturedSettingsRender?.(),
    setLiveStats: (next: typeof liveStats) => {
      liveStats = next;
    },
    setRoutedServer: (serverId: string) => {
      routedSession = { id: "s2", directory: "D:\\proj", serverId };
      (services.Sessions as { RoutedChanged: ReturnType<typeof mkSignal> }).RoutedChanged.Fire(routedSession);
    },
  };
}

describe("GUI plugin (gui/init.js) RPC event synchronization", () => {
  test("settingsChanged event updates shortcut binding, ignores other servers, and indexUpdated refreshes stats", async () => {
    const h = createGuiHarness();
    await Bun.sleep(20);

    const activeSearchCmds = () => h.commands.filter((c) => c.id === "search" && !c.withdrawn);
    expect(activeSearchCmds().at(-1)?.bind).toBe("mod+shift+f");

    // Event from a DIFFERENT server must be ignored.
    h.emitEvent({
      type: "rpc.history-fts.settingsChanged",
      serverId: "remote-other",
      data: { settings: { ...DEFAULT_SETTINGS, replaceNativeShortcut: false }, requiresRebuild: false },
    });
    expect(activeSearchCmds().at(-1)?.bind).toBe("mod+shift+f");
    expect(h.prefs.replaceNativeShortcut).toBe(true);

    // Event from the active server withdraws the bound command and re-registers without `mod+shift+f`.
    h.emitEvent({
      type: "rpc.history-fts.settingsChanged",
      serverId: "local",
      data: { settings: { ...DEFAULT_SETTINGS, replaceNativeShortcut: false }, requiresRebuild: false },
    });
    expect(activeSearchCmds().at(-1)?.bind).toBeUndefined();
    expect(h.prefs.replaceNativeShortcut).toBe(false);

    // `indexUpdated` triggers a live stats refresh with updated doc count.
    const beforeCalls = h.rpcCalls;
    h.setLiveStats({
      protocolVersion: 1,
      sourceDbPath: "src.db",
      sourceDbExists: true,
      sourceDbBytes: 1024,
      indexDbPath: "idx.db",
      indexDbBytes: 4096,
      schemaVersion: 3,
      sourceSchema: "v2-parts",
      totalDocs: 99,
      totalSessions: 4,
      byPartType: { text: 99 },
      lastSyncedAt: 1700000050000,
      settings: { ...DEFAULT_SETTINGS, replaceNativeShortcut: false },
    });
    h.emitEvent({
      type: "rpc.history-fts.indexUpdated",
      serverId: "local",
      data: { mode: "incremental", totalDocs: 99, docsUpserted: 5, docsDeleted: 0, sessionsScanned: 1, elapsedMs: 3, lastSyncedAt: 1700000050000 },
    });
    await Bun.sleep(20);
    expect(h.rpcCalls).toBeGreaterThan(beforeCalls);
    expect(JSON.stringify(h.renderSettings())).toContain("99 docs");
  });
});
