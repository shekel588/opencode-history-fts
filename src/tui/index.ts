import { Plugin } from "@opencode/plugin/tui";
import { formatBytes, formatHitTag, formatTimestamp } from "../core/format.ts";
import type {
  HistoryFtsSettings,
  IndexStats,
  IndexSyncResult,
  SearchHit,
  SearchResponse,
} from "../core/types.ts";
import { HistoryFtsRpc } from "../rpc/contract.ts";

type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

function errText(err: unknown): string {
  const e = err as { data?: { message?: string }; message?: string } | null;
  return e?.data?.message ?? e?.message ?? String(err);
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export default Plugin.define({
  id: "history-fts.tui",

  setup(context: TuiContext) {
    const rpc = () => context.client.rpc(HistoryFtsRpc);
    const at = () => ({ location: context.location });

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
        const res = (await rpc().getSettings({}, at())) as { settings: HistoryFtsSettings };
        return res.settings;
      } catch (err) {
        await context.ui.dialog.alert({
          title: "History Search Unavailable",
          message: errText(err),
        });
        return null;
      }
    }

    async function openSearch(initialQuery = "", overrideAllProjects?: boolean): Promise<void> {
      const settings = await getSettingsSafe();
      if (!settings) return;

      let allProjects = overrideAllProjects ?? settings.searchAllProjectsByDefault;
      let query = initialQuery.trim();

      if (!query) {
        const entered = await context.ui.dialog.prompt({
          title: `History Search (FTS5) · ${allProjects ? "All Projects" : "Current Project"}`,
          description:
            "Instant substring search across titles, user prompts, assistant replies, and tools.",
          placeholder: "Type any word, fragment, Cyrillic text, URL, or error...",
        });
        if (!entered || !entered.trim()) return;
        query = entered.trim();
      }

      let res: SearchResponse;
      try {
        res = (await rpc().search(
          {
            query,
            searchAllProjects: allProjects,
            limit: settings.defaultLimit,
          },
          at(),
        )) as SearchResponse;
      } catch (err) {
        await context.ui.dialog.alert({
          title: "Search Error",
          message: errText(err),
        });
        return;
      }

      if (res.hits.length === 0) {
        const nextAction = await context.ui.dialog.select<string>({
          title: `No matches for "${query}" (${res.elapsedMs} ms · ${res.indexedDocs.toLocaleString()} docs)`,
          options: [
            { title: "New search", value: "again", description: "Try another substring" },
            {
              title: allProjects ? "Switch to current project only" : "Search across ALL projects",
              value: "toggle-scope",
              description: "Re-run with opposite scope",
            },
            {
              title: "Rebuild FTS5 index",
              value: "rebuild",
              description: "Re-index opencode.db from scratch",
            },
            { title: "Open History Search Settings", value: "settings" },
          ],
        });
        if (nextAction === "again") return openSearch("", allProjects);
        if (nextAction === "toggle-scope") return openSearch(query, !allProjects);
        if (nextAction === "rebuild") {
          await runSync(true);
          return openSearch(query, allProjects);
        }
        if (nextAction === "settings") return openSettings();
        return;
      }

      const byIndex = new Map<string, SearchHit>();
      const options = res.hits.map((hit, i) => {
        const key = String(i);
        byIndex.set(key, hit);
        const title = hit.sessionTitle ? clip(hit.sessionTitle, 64) : "(untitled session)";
        return {
          title: `${title}  ·  ${formatTimestamp(hit.timestamp)}`,
          value: key,
          description: clip(hit.snippet, 120),
          footer: `${formatHitTag(hit)}${hit.directory ? ` · ${clip(hit.directory, 42)}` : ""}`,
        };
      });

      const scopeLabel = allProjects ? "All Projects" : "Current Project";
      const chosen = await context.ui.dialog.select<string>({
        title: `History: "${clip(query, 32)}" — ${res.totalMatched} matches in ${res.elapsedMs} ms (${scopeLabel})`,
        placeholder: "Filter shown results, or press Ctrl+F for new query",
        options,
        actions: [
          {
            bind: "ctrl+f",
            title: "New query",
            selection: "none",
            onTrigger: () => {
              context.ui.dialog.clear();
              void openSearch("", allProjects);
            },
          },
          {
            bind: "ctrl+a",
            title: allProjects ? "Current project" : "All projects",
            selection: "none",
            onTrigger: () => {
              context.ui.dialog.clear();
              void openSearch(query, !allProjects);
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
        const res = (await rpc().sync({ full }, at())) as IndexSyncResult;
        toast(
          `${full ? "Rebuilt" : "Synced"}: ${res.totalDocs.toLocaleString()} docs (${res.docsUpserted} updated) in ${res.elapsedMs} ms`,
          "success",
        );
      } catch (err) {
        await context.ui.dialog.alert({ title: "Index Sync Failed", message: errText(err) });
      }
    }

    async function openSettings(): Promise<void> {
      let stats: IndexStats;
      try {
        stats = (await rpc().stats({}, at())) as IndexStats;
      } catch (err) {
        await context.ui.dialog.alert({
          title: "History Settings Unavailable",
          message: errText(err),
        });
        return;
      }

      const s = stats.settings;
      const onOff = (b: boolean) => (b ? "ON" : "OFF");
      const partsSummary = Object.entries(stats.byPartType)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}: ${v.toLocaleString()}`)
        .join(" · ");

      type Action =
        | "toggle-tools"
        | "toggle-reasoning"
        | "toggle-all-projects"
        | "toggle-autosync"
        | "toggle-shortcut"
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
            title: `Intercept native search shortcut (<leader>l): [${onOff(s.replaceNativeShortcut)}]`,
            value: "toggle-shortcut",
            description: "When ON, <leader>l opens FTS5 full-text search instead of title-only list.",
            category: "Search Defaults",
          },
          {
            title: `Search all projects by default: [${onOff(s.searchAllProjectsByDefault)}]`,
            value: "toggle-all-projects",
            description: "When ON, searches every workspace unless restricted.",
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
            description: "Requires index rebuild when toggled.",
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
            description: "Keeps index up to date automatically (<2 ms idle).",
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
            title: "Open History Search (/history)",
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

      const patch: Partial<HistoryFtsSettings> = {};
      if (choice === "toggle-tools") patch.includeTools = !s.includeTools;
      else if (choice === "toggle-reasoning") patch.includeReasoning = !s.includeReasoning;
      else if (choice === "toggle-all-projects")
        patch.searchAllProjectsByDefault = !s.searchAllProjectsByDefault;
      else if (choice === "toggle-autosync") patch.autoSync = !s.autoSync;
      else if (choice === "toggle-shortcut") patch.replaceNativeShortcut = !s.replaceNativeShortcut;
      else if (choice === "cycle-limit") patch.defaultLimit = cycle([15, 30, 50, 100], s.defaultLimit);
      else if (choice === "cycle-snippet")
        patch.snippetChars = cycle([100, 160, 240, 320], s.snippetChars);
      else if (choice === "cycle-maxpart")
        patch.maxPartChars = cycle([8192, 32768, 65536, 131072], s.maxPartChars);

      try {
        const res = (await rpc().updateSettings({ patch, rebuildNow: true }, at())) as {
          settings: HistoryFtsSettings;
          requiresRebuild: boolean;
          sync?: IndexSyncResult;
        };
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

    let cachedReplaceShortcut = true;
    void getSettingsSafe().then((s) => {
      if (s) cachedReplaceShortcut = s.replaceNativeShortcut;
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        {
          id: "history-fts.search",
          title: "History Search (FTS5)",
          description: "Instant substring search across all past OpenCode conversations",
          group: "History",
          bind: cachedReplaceShortcut ? "<leader>l" : false,
          palette: true,
          slash: { name: "history", aliases: ["hist", "hsearch"], arguments: true },
          run: (input?: string) => void openSearch(input ?? ""),
        },
        {
          id: "history-fts.settings",
          title: "History Search Settings",
          description: "Configure FTS5 indexing scope, limits, and rebuild index",
          group: "History",
          palette: true,
          slash: { name: "history-settings", aliases: ["hsettings"] },
          run: () => void openSettings(),
        },
      ],
    }));
  },
});
