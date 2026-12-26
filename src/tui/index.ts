import { Plugin } from "@opencode/plugin/tui";
import { formatBytes, formatHitTag, formatTimestamp } from "../core/format.ts";
import { effectiveDefaultScope, loadSettings } from "../core/settings.ts";
import type {
  HistoryFtsSettings,
  SearchHit,
  SearchScope,
} from "../core/types.ts";
import { HistoryFtsRpc } from "../rpc/contract.ts";

function errText(err: unknown): string {
  const e = err as { data?: { message?: string }; message?: string } | null;
  return e?.data?.message ?? e?.message ?? String(err);
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (max <= 0) return "";
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean;
}

/**
 * Format directory compactly using its final path segment (e.g. `work`, `opencode-history-fts`)
 * so OpenCode's fixed-width TUI select modal keeps session titles and matched snippets readable.
 */
function shortDirectory(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const leaf = parts.length > 0 ? parts[parts.length - 1] : trimmed;
  return clip(leaf, 16);
}

const SCOPES: readonly SearchScope[] = ["all", "project", "session"];

function scopeTitle(scope: SearchScope): string {
  if (scope === "all") return "All Sessions";
  if (scope === "project") return "Current Project";
  return "Current Session";
}

function nextScope(cur: SearchScope, hasSession: boolean): SearchScope {
  const allowed: readonly SearchScope[] = hasSession ? SCOPES : ["all", "project"];
  const idx = allowed.indexOf(cur);
  return allowed[(idx + 1) % allowed.length];
}

export default Plugin.define({
  id: "history-fts.tui",

  async setup(context: Plugin.Context) {
    const rpc = () => context.client.rpc(HistoryFtsRpc);
    const at = () => ({ location: context.location });

    const initialReplace = loadSettings(
      context.options as Record<string, unknown> | undefined,
    ).replaceNativeShortcut;
    const fallbackState = { replaceNativeShortcut: initialReplace };
    const [uiState, updateUiState] =
      typeof context.storage?.memory === "function"
        ? context.storage.memory("ui", { initial: { replaceNativeShortcut: initialReplace } })
        : [
            fallbackState,
            (mutation: (draft: { replaceNativeShortcut: boolean }) => void) => {
              mutation(fallbackState);
            },
          ];

    const setReplaceShortcut = (value: boolean): void => {
      if (uiState.replaceNativeShortcut === value) return;
      void updateUiState((draft) => {
        draft.replaceNativeShortcut = value;
      });
    };

    const activeSessionId = (): string | undefined => {
      const r = context.ui.router.current();
      return r.type === "session" ? r.sessionID : undefined;
    };

    const toast = (
      message: string,
      variant: "info" | "success" | "warning" | "error" = "info",
    ) =>
      context.ui.toast.show({
        title: "History Search",
        message,
        variant,
        duration: variant === "error" ? 6000 : 3000,
      });

    function jumpToSession(hit: SearchHit): void {
      if (context.ui.tabs.enabled()) {
        const focused = context.ui.tabs.focus(hit.sessionId);
        if (focused) return;
      }
      context.ui.router.navigate({ type: "session", sessionID: hit.sessionId });
    }

    async function getSettingsSafe(): Promise<HistoryFtsSettings | null> {
      try {
        const res = await rpc().getSettings({}, at());
        if (typeof res.settings?.replaceNativeShortcut === "boolean") {
          setReplaceShortcut(res.settings.replaceNativeShortcut);
        }
        return res.settings;
      } catch (err) {
        await context.ui.dialog.alert({
          title: "History Search Unavailable",
          message: errText(err),
        });
        return null;
      }
    }

    async function openSearch(initialQuery = "", overrideScope?: SearchScope): Promise<void> {
      const settings = await getSettingsSafe();
      if (!settings) return;

      const curSid = activeSessionId();
      const scope: SearchScope = overrideScope ?? effectiveDefaultScope(settings);
      let query = initialQuery.trim();

      if (!query) {
        const entered = await context.ui.dialog.prompt({
          title: `Search · ${scopeTitle(scope)} (FTS5)`,
          description:
            scope === "session" && !curSid
              ? "No active session is open. Open a session first or switch scope after searching."
              : "Instant substring search across titles, messages, and tool calls/outputs.",
          placeholder: "Any substring, Cyrillic, filename, URL, or error...",
        });
        if (!entered || !entered.trim()) return;
        query = entered.trim();
      }

      let res: Awaited<ReturnType<ReturnType<typeof rpc>["search"]>>;
      try {
        const sessionPart =
          scope === "session"
            ? curSid
              ? { sessionId: curSid }
              : { scope: "session" as const }
            : {};
        res = await rpc().search(
          {
            query,
            searchAllProjects: scope === "all",
            limit: settings.defaultLimit,
            ...sessionPart,
          },
          at(),
        );
      } catch (err) {
        await context.ui.dialog.alert({
          title: "Search Error",
          message: errText(err),
        });
        return;
      }

      const rotated = nextScope(scope, !!curSid);

      if (res.hits.length === 0) {
        const nextAction = await context.ui.dialog.select<string>({
          title: `No matches for "${query}" [${scopeTitle(scope)}] (${res.elapsedMs} ms · ${res.indexedDocs.toLocaleString()} docs)`,
          options: [
            { title: "New search", value: "again", description: "Try another substring" },
            {
              title: `Switch scope → ${scopeTitle(rotated)}`,
              value: "toggle-scope",
              description: "Re-run query in another scope",
            },
            {
              title: "Rebuild FTS5 index",
              value: "rebuild",
              description: "Re-index opencode.db from scratch",
            },
            { title: "Open History Search Settings", value: "settings" },
          ],
        });
        if (nextAction === "again") return openSearch("", scope);
        if (nextAction === "toggle-scope") return openSearch(query, rotated);
        if (nextAction === "rebuild") {
          await runSync(true);
          return openSearch(query, scope);
        }
        if (nextAction === "settings") return openSettings();
        return;
      }

      const byIndex = new Map<string, SearchHit>();
      const options = res.hits.map((hit, i) => {
        const key = String(i);
        byIndex.set(key, hit);
        const title = hit.sessionTitle ? clip(hit.sessionTitle, 26) : "(untitled session)";
        const fullStamp = formatTimestamp(hit.timestamp);
        const compactStamp = fullStamp === "unknown" ? "" : fullStamp.slice(5);
        const snippetText = clip(hit.snippet, 80);
        const description =
          snippetText && snippetText !== title
            ? `${snippetText}${compactStamp ? ` · ${compactStamp}` : ""}`
            : fullStamp;
        const dirLeaf = hit.directory ? shortDirectory(hit.directory) : "";
        return {
          title,
          value: key,
          description,
          footer: `${formatHitTag(hit)}${dirLeaf ? ` · ${dirLeaf}` : ""}`,
        };
      });

      const matchWord = res.totalMatched === 1 ? "match" : "matches";
      const chosen = await context.ui.dialog.select<string>({
        title: `Search: "${clip(query, 30)}" — ${res.totalMatched} ${matchWord} in ${res.elapsedMs} ms (${scopeTitle(scope)})`,
        placeholder: "Filter shown results · Ctrl+F new query · Ctrl+A switch scope",
        options,
        actions: [
          {
            bind: "ctrl+f",
            title: "New query",
            selection: "none",
            onTrigger: () => {
              context.ui.dialog.clear();
              void openSearch("", scope);
            },
          },
          {
            bind: "ctrl+a",
            title: `Scope → ${scopeTitle(rotated)}`,
            selection: "none",
            onTrigger: () => {
              context.ui.dialog.clear();
              void openSearch(query, rotated);
            },
          },
          {
            bind: "ctrl+s",
            title: "Settings",
            selection: "none",
            side: "right",
            onTrigger: () => {
              context.ui.dialog.clear();
              void openSettings();
            },
          },
        ],
      });

      if (chosen && byIndex.has(chosen)) {
        const hit = byIndex.get(chosen)!;
        jumpToSession(hit);
        toast(`Opened ${hit.sessionTitle || hit.sessionId}`, "success");
      }
    }

    async function runSync(full: boolean): Promise<void> {
      toast(full ? "Rebuilding FTS5 index..." : "Syncing new messages...", "info");
      try {
        const res = await rpc().sync({ full }, at());
        if (res.skippedBusy) {
          toast("Index sync skipped: another rebuild is currently in progress.", "warning");
          return;
        }
        toast(
          `${full ? "Rebuilt" : "Synced"}: ${res.totalDocs.toLocaleString()} docs (${res.docsUpserted} updated) in ${res.elapsedMs} ms`,
          "success",
        );
      } catch (err) {
        await context.ui.dialog.alert({ title: "Index Sync Failed", message: errText(err) });
      }
    }

    async function openSettings(): Promise<void> {
      let stats: Awaited<ReturnType<ReturnType<typeof rpc>["stats"]>>;
      try {
        stats = await rpc().stats({}, at());
      } catch (err) {
        await context.ui.dialog.alert({
          title: "History Settings Unavailable",
          message: errText(err),
        });
        return;
      }

      const s = stats.settings;
      if (typeof s?.replaceNativeShortcut === "boolean") {
        setReplaceShortcut(s.replaceNativeShortcut);
      }
      const onOff = (b: boolean) => (b ? "ON" : "OFF");
      const partsSummary = Object.entries(stats.byPartType)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}: ${v.toLocaleString()}`)
        .join(" · ");

      type Action =
        | "cycle-scope"
        | "toggle-shortcut"
        | "toggle-tools"
        | "toggle-reasoning"
        | "toggle-autosync"
        | "cycle-limit"
        | "cycle-snippet"
        | "cycle-maxpart"
        | "sync"
        | "rebuild"
        | "search"
        | "info";

      const choice = await context.ui.dialog.select<Action>({
        title: `History Search Settings · ${stats.totalDocs.toLocaleString()} docs (${formatBytes(stats.indexDbBytes)})`,
        options: [
          {
            title: `Default search scope: [${scopeTitle(effectiveDefaultScope(s))}]`,
            value: "cycle-scope",
            description: "Cycle between All Sessions / Current Project / Current Session.",
            category: "Search Defaults",
          },
          {
            title: `Replace native TUI search (<leader>f / ctrl+x f, super+f, <leader>l): [${onOff(s.replaceNativeShortcut)}]`,
            value: "toggle-shortcut",
            description: "When ON, native TUI find/session shortcuts open FTS5 search directly.",
            category: "Search Defaults",
          },
          {
            title: `Default result limit: [${s.defaultLimit}]`,
            value: "cycle-limit",
            description: "Cycle between 15 / 30 / 50 / 100 matches.",
            category: "Search Defaults",
          },
          {
            title: `Snippet length: [${s.snippetChars} chars]`,
            value: "cycle-snippet",
            description: "Cycle between 100 / 160 / 240 / 320 characters.",
            category: "Search Defaults",
          },
          {
            title: `Index tool calls & outputs: [${onOff(s.includeTools)}]`,
            value: "toggle-tools",
            description: "Includes commands, filenames, outputs, synthetic shell results (requires rebuild).",
            category: "Indexing Scope",
          },
          {
            title: `Index assistant reasoning blocks: [${onOff(s.includeReasoning)}]`,
            value: "toggle-reasoning",
            description: "Includes internal thinking blocks (requires rebuild).",
            category: "Indexing Scope",
          },
          {
            title: `Max indexed size per part: [${Math.round(s.maxPartChars / 1024)} KB]`,
            value: "cycle-maxpart",
            description: "Cycle between 8 KB / 32 KB / 64 KB / 128 KB (requires rebuild).",
            category: "Indexing Scope",
          },
          {
            title: `Auto incremental sync before search: [${onOff(s.autoSync)}]`,
            value: "toggle-autosync",
            description: "Keeps index up to date automatically.",
            category: "Indexing Scope",
          },
          {
            title: "Sync incremental changes now",
            value: "sync",
            description: `Last sync: ${stats.lastSyncedAt ? formatTimestamp(stats.lastSyncedAt) : "never"}`,
            category: "Maintenance",
          },
          {
            title: "Rebuild FTS5 index from scratch",
            value: "rebuild",
            description: `Source: ${formatBytes(stats.sourceDbBytes)} (${stats.sourceSchema})`,
            category: "Maintenance",
          },
          {
            title: "Open Search now",
            value: "search",
            category: "Maintenance",
          },
          {
            title: `Indexed: ${stats.totalSessions} sessions · ${stats.totalDocs.toLocaleString()} docs`,
            value: "info",
            description: partsSummary || "Index is empty",
            category: "Status",
          },
        ],
      });

      if (!choice) return;
      if (choice === "search") return openSearch();
      if (choice === "info") return openSettings();
      if (choice === "sync") {
        await runSync(false);
        return openSettings();
      }
      if (choice === "rebuild") {
        await runSync(true);
        return openSettings();
      }

      const cycle = <T,>(arr: readonly T[], cur: T): T => {
        const idx = arr.indexOf(cur);
        return arr[(idx + 1) % arr.length];
      };

      const patch: Partial<{ -readonly [K in keyof HistoryFtsSettings]: HistoryFtsSettings[K] }> = {};
      if (choice === "cycle-scope") {
        const next = cycle(SCOPES, effectiveDefaultScope(s));
        patch.defaultScope = next;
        patch.searchAllProjectsByDefault = next === "all";
      } else if (choice === "toggle-shortcut") {
        patch.replaceNativeShortcut = !s.replaceNativeShortcut;
      } else if (choice === "toggle-tools") patch.includeTools = !s.includeTools;
      else if (choice === "toggle-reasoning") patch.includeReasoning = !s.includeReasoning;
      else if (choice === "toggle-autosync") patch.autoSync = !s.autoSync;
      else if (choice === "cycle-limit") patch.defaultLimit = cycle([15, 30, 50, 100], s.defaultLimit);
      else if (choice === "cycle-snippet")
        patch.snippetChars = cycle([100, 160, 240, 320], s.snippetChars);
      else if (choice === "cycle-maxpart")
        patch.maxPartChars = cycle([8192, 32768, 65536, 131072], s.maxPartChars);

      try {
        const res = await rpc().updateSettings({ patch, rebuildNow: true }, at());
        if (typeof res.settings?.replaceNativeShortcut === "boolean") {
          setReplaceShortcut(res.settings.replaceNativeShortcut);
        }
        if (res.requiresRebuild && res.sync) {
          toast(
            `Saved & rebuilt index (${res.sync.totalDocs.toLocaleString()} docs in ${res.sync.elapsedMs} ms)`,
            "success",
          );
        } else {
          toast("Settings saved", "success");
        }
      } catch (err) {
        await context.ui.dialog.alert({ title: "Save Failed", message: errText(err) });
      }
      return openSettings();
    }

    try {
      const initial = await rpc().getSettings({}, at());
      if (typeof initial?.settings?.replaceNativeShortcut === "boolean") {
        setReplaceShortcut(initial.settings.replaceNativeShortcut);
      }
    } catch {
      // Server may not be ready yet; keep local settings default.
    }

    // Subscribe to live RPC events so changes from Desktop GUI or CLI-triggered RPCs update TUI bindings immediately.
    const rpcClient = rpc();
    const unsubSettings =
      typeof rpcClient.events?.on === "function"
        ? rpcClient.events.on("settingsChanged", (event) => {
            if (typeof event?.data?.settings?.replaceNativeShortcut === "boolean") {
              setReplaceShortcut(event.data.settings.replaceNativeShortcut);
            }
          })
        : undefined;

    // Reactive global keymap layer reads `uiState.replaceNativeShortcut` so shortcut toggles apply without restart.
    context.keymap.layer(() => ({
      mode: "global",
      priority: 1000,
      commands: [
        {
          id: "history-fts.find",
          title: "Find across sessions (FTS5)",
          description:
            "Replaces native <leader>f (ctrl+x f) / /find with instant FTS5 search across all sessions",
          group: "Session",
          bind: uiState.replaceNativeShortcut ? "<leader>f,super+f" : false,
          palette: true,
          slash: { name: "find", aliases: ["history", "hsearch"], arguments: true },
          run: (input?: string) => void openSearch(input ?? ""),
        },
        {
          id: "history-fts.sessions",
          title: "Search all sessions (FTS5)",
          description: "Replaces native <leader>l (ctrl+x l) with instant full-text session search",
          group: "Session",
          bind: uiState.replaceNativeShortcut ? "<leader>l" : false,
          run: () => void openSearch(""),
        },
        {
          id: "history-fts.settings",
          title: "History Search Settings",
          description: "Configure default scope, shortcut replacement, indexing scope, and rebuild index",
          group: "Session",
          palette: true,
          slash: { name: "history-settings", aliases: ["hsettings"] },
          run: () => void openSettings(),
        },
      ],
    }));

    return () => {
      unsubSettings?.();
    };
  },
});
