import { describe, expect, mock, test } from "bun:test";
import { DEFAULT_SETTINGS, type HistoryFtsSettings } from "../src/core/types.ts";

// `solid-js` is an optional host-provided peer dependency imported by `@opencode/plugin/tui`'s solid helper.
mock.module("@opencode/plugin/tui", () => ({
  Plugin: { define: <T,>(p: T) => p },
}));

const { default: tuiPlugin } = await import("../src/tui/index.ts");

describe("TUI plugin SDK integration, reactive keymap, and RPC event sync", () => {
  function makeTuiMock(initialSettings: HistoryFtsSettings = { ...DEFAULT_SETTINGS }) {
    let settings = { ...initialSettings };
    const eventListeners = new Map<string, Array<(ev: { data: unknown }) => void>>();
    let unsubscribed = 0;
    let layerFactory: (() => { commands: Array<{ id: string; bind?: false | string; run: (input?: string) => unknown }> }) | null = null;
    let navigated: unknown = null;
    let focusedTab: string | null = null;
    const toasts: Array<{ message: string; variant?: string }> = [];
    const memState = new Map<string, Record<string, unknown>>();
    let nextSelect: string | undefined;

    const rpcClient = {
      getSettings: async () => ({ settings }),
      stats: async () => ({
        protocolVersion: 1,
        sourceDbPath: "src.db",
        sourceDbExists: true,
        sourceDbBytes: 1024,
        indexDbPath: "idx.db",
        indexDbBytes: 2048,
        schemaVersion: 3,
        sourceSchema: "v2-parts" as const,
        totalDocs: 1,
        totalSessions: 1,
        byPartType: { text: 1 },
        lastSyncedAt: Date.now(),
        settings,
      }),
      search: async (input: { query?: string }) => ({
        hits: [
          {
            sessionId: "ses_target",
            sessionTitle: "Found Session",
            projectId: "proj_a",
            directory: "D:\\work\\repo",
            messageId: "m1",
            role: "user" as const,
            partType: "text" as const,
            toolName: "",
            timestamp: 1700000000000,
            snippet: `match ${input.query ?? ""}`,
            matchedTerm: input.query ?? "",
            score: 1,
          },
        ],
        totalMatched: 1,
        elapsedMs: 1.2,
        syncMs: 0.1,
        indexedDocs: 1,
        mode: "trigram" as const,
        query: input.query ?? "",
      }),
      updateSettings: async (input: { patch: Partial<HistoryFtsSettings> }) => {
        settings = { ...settings, ...input.patch };
        return { settings, requiresRebuild: false };
      },
      sync: async () => ({
        mode: "incremental" as const,
        sessionsScanned: 0,
        docsUpserted: 0,
        docsDeleted: 0,
        elapsedMs: 1,
        totalDocs: 1,
      }),
      events: {
        on: (name: string, handler: (ev: { data: unknown }) => void) => {
          const list = eventListeners.get(name) ?? [];
          list.push(handler);
          eventListeners.set(name, list);
          return () => {
            unsubscribed++;
            eventListeners.set(
              name,
              (eventListeners.get(name) ?? []).filter((h) => h !== handler),
            );
          };
        },
      },
    };

    const ctx = {
      options: {},
      location: { directory: "D:\\work\\repo" },
      client: { rpc: () => rpcClient },
      storage: {
        memory: <T extends Record<string, unknown>>(key: string, opts: { initial: T }) => {
          if (!memState.has(key)) memState.set(key, { ...opts.initial });
          const state = memState.get(key) as T;
          const update = (mut: (draft: T) => void) => {
            mut(state);
          };
          return [state, update] as const;
        },
      },
      keymap: {
        layer: (fn: typeof layerFactory) => {
          layerFactory = fn;
        },
      },
      ui: {
        router: {
          current: () => ({ type: "session", sessionID: "ses_cur" }),
          navigate: (dest: unknown) => {
            navigated = dest;
          },
        },
        tabs: {
          enabled: () => true,
          focus: (id: string) => {
            focusedTab = id;
            return true;
          },
        },
        toast: {
          show: (t: { message: string; variant?: string }) => {
            toasts.push(t);
          },
        },
        dialog: {
          alert: async () => {},
          prompt: async () => "needle",
          select: async () => {
            const val = nextSelect;
            nextSelect = undefined;
            return val;
          },
          clear: () => {},
        },
      },
    };

    return {
      ctx,
      emitSettingsChanged: (next: HistoryFtsSettings) => {
        settings = { ...next };
        for (const h of eventListeners.get("settingsChanged") ?? []) {
          h({ data: { settings: next, requiresRebuild: false } });
        }
      },
      getLayer: () => layerFactory!(),
      get unsubscribed() {
        return unsubscribed;
      },
      get focusedTab() {
        return focusedTab;
      },
      get navigated() {
        return navigated;
      },
      toasts,
      setNextSelect: (v: string | undefined) => {
        nextSelect = v;
      },
    };
  }

  test("settingsChanged RPC event updates keymap bindings live and Cleanup unsubscribes", async () => {
    const mock = makeTuiMock({ ...DEFAULT_SETTINGS, replaceNativeShortcut: true });
    const cleanup = await tuiPlugin.setup(mock.ctx as never);

    expect(mock.getLayer().commands.find((c) => c.id === "history-fts.find")?.bind).toBe("<leader>f,super+f");
    expect(mock.getLayer().commands.find((c) => c.id === "history-fts.sessions")?.bind).toBe("<leader>l");

    mock.emitSettingsChanged({ ...DEFAULT_SETTINGS, replaceNativeShortcut: false });
    expect(mock.getLayer().commands.find((c) => c.id === "history-fts.find")?.bind).toBe(false);
    expect(mock.getLayer().commands.find((c) => c.id === "history-fts.sessions")?.bind).toBe(false);

    mock.emitSettingsChanged({ ...DEFAULT_SETTINGS, replaceNativeShortcut: true });
    expect(mock.getLayer().commands.find((c) => c.id === "history-fts.sessions")?.bind).toBe("<leader>l");

    // Search command focuses matched session tab.
    mock.setNextSelect("0");
    const findCmd = mock.getLayer().commands.find((c) => c.id === "history-fts.find")!;
    findCmd.run("needle");
    await Bun.sleep(20);
    expect(mock.focusedTab).toBe("ses_target");
    expect(mock.navigated).toBeNull();
    expect(mock.toasts.some((t) => t.variant === "success")).toBe(true);

    // Cleanup removes event subscription.
    expect(mock.unsubscribed).toBe(0);
    await cleanup!();
    expect(mock.unsubscribed).toBe(1);
  });
});
