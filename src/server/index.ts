import path from "node:path";
import { Plugin } from "@opencode/plugin";
import { formatSearchMarkdown, formatStatsText } from "../core/format.ts";
import { HistoryFtsStore } from "../core/index-db.ts";
import { getIndexDbPath, getSettingsPath, getSourceDbPath } from "../core/paths.ts";
import { searchHistoryAsync } from "../core/search.ts";
import { effectiveDefaultScope } from "../core/settings.ts";
import type {
  HistoryFtsSettings,
  IndexSyncResult,
  SearchParams,
  SearchScope,
} from "../core/types.ts";
import {
  AgentSettingsInputSchema,
  HistoryFtsRpc,
  RPC_ID,
  SearchInputSchema,
} from "../rpc/contract.ts";

interface StorePoolEntry {
  store: HistoryFtsStore;
  normSource: string;
  normSettings: string;
  refs: number;
  warmTimer: ReturnType<typeof setTimeout> | null;
}

/** Process-wide ref-counted store pool keyed by canonical `indexDbPath`. */
const storePool = new Map<string, StorePoolEntry>();
const warmedKeys = new Set<string>();

function normDbPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function acquireSharedStore(pluginOptions?: Record<string, unknown>): {
  indexKey: string;
  entry: StorePoolEntry;
} {
  const sourceDbPath =
    typeof pluginOptions?.sourceDbPath === "string" && pluginOptions.sourceDbPath
      ? path.resolve(pluginOptions.sourceDbPath)
      : getSourceDbPath();
  const indexDbPath =
    typeof pluginOptions?.indexDbPath === "string" && pluginOptions.indexDbPath
      ? path.resolve(pluginOptions.indexDbPath)
      : getIndexDbPath();
  const settingsPath =
    typeof pluginOptions?.settingsPath === "string" && pluginOptions.settingsPath
      ? path.resolve(pluginOptions.settingsPath)
      : undefined;

  const indexKey = normDbPath(indexDbPath);
  const normSource = normDbPath(sourceDbPath);
  const normSettings = normDbPath(settingsPath ?? getSettingsPath());
  const existing = storePool.get(indexKey);
  if (existing) {
    if (existing.normSource !== normSource) {
      throw new Error(
        `Conflicting sourceDbPath for shared indexDbPath "${indexDbPath}": already bound to "${existing.store.sourceDbPath}", refused "${sourceDbPath}".`,
      );
    }
    if (existing.normSettings !== normSettings) {
      throw new Error(
        `Conflicting settingsPath for shared indexDbPath "${indexDbPath}": already bound to "${existing.store.settingsPath ?? getSettingsPath()}", refused "${settingsPath ?? getSettingsPath()}".`,
      );
    }
    existing.refs++;
    return { indexKey, entry: existing };
  }

  const store = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath, pluginOptions });
  const entry: StorePoolEntry = {
    store,
    normSource,
    normSettings,
    refs: 1,
    warmTimer: null,
  };
  storePool.set(indexKey, entry);
  return { indexKey, entry };
}

function releaseSharedStore(indexKey: string): void {
  const entry = storePool.get(indexKey);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;

  if (entry.warmTimer) {
    clearTimeout(entry.warmTimer);
    entry.warmTimer = null;
  }
  const warmKey = `${normDbPath(entry.store.sourceDbPath)}::${indexKey}`;
  warmedKeys.delete(warmKey);
  storePool.delete(indexKey);
  try {
    entry.store.close();
  } catch {
    // ignore
  }
}

/** Close and release all pooled `HistoryFtsStore` handles and pending warmup timers. */
export function closeAllSharedStores(): void {
  for (const entry of storePool.values()) {
    if (entry.warmTimer) {
      clearTimeout(entry.warmTimer);
      entry.warmTimer = null;
    }
    try {
      entry.store.close();
    } catch {
      // ignore
    }
  }
  storePool.clear();
  warmedKeys.clear();
}

const SCOPE_RANK: Record<SearchScope, number> = {
  session: 0,
  project: 1,
  all: 2,
};

function capScope(requested: SearchScope, ceiling: SearchScope): SearchScope {
  return SCOPE_RANK[requested] <= SCOPE_RANK[ceiling] ? requested : ceiling;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default Plugin.define({
  id: RPC_ID,

  async setup(ctx) {
    const pluginOptions = (ctx.options ?? {}) as Record<string, unknown>;
    const { indexKey, entry } = acquireSharedStore(pluginOptions);
    const store = entry.store;
    let disposed = false;

    const locationProjectId = ctx.location.project.id;
    let projectList: string[];
    if (locationProjectId === "global") {
      projectList = ["global"];
    } else if (typeof ctx.vcs?.get === "function") {
      const vcsInfo = await ctx.vcs.get().catch(() => null);
      const v = vcsInfo?.data;
      const hasVcs = Boolean(v?.provider || v?.branch?.current || v?.branch?.default);
      projectList = hasVcs ? [locationProjectId] : [locationProjectId, "global"];
    } else {
      projectList = [locationProjectId];
    }

    /**
     * Resolve effective scope, projectIds, and sessionId consistently across RPC and agent tool.
     * - Explicit `sessionId` or `scope === "session"` restricts strictly to that session.
     * - For the LLM agent tool (`forAgent = true`), scope cannot escalate above `settings.defaultScope`
     *   (or optional `pluginOptions.toolMaxScope`).
     */
    const resolveScope = (
      input: { scope?: SearchScope; searchAllProjects?: boolean; sessionId?: string },
      contextSessionId?: string,
      forAgent = false,
    ): { scope: SearchScope; projectIds: string[] | null; sessionId?: string } => {
      const settings = store.getSettings();
      const configuredDefault = effectiveDefaultScope(settings);
      const optMax = pluginOptions.toolMaxScope;
      const agentCeiling: SearchScope =
        optMax === "session" || optMax === "project" || optMax === "all"
          ? capScope(configuredDefault, optMax)
          : configuredDefault;

      let effective: SearchScope;
      let explicitSessionId: string | undefined;

      if (input.sessionId) {
        effective = "session";
        explicitSessionId = input.sessionId;
      } else if (input.scope === "session") {
        effective = "session";
      } else if (input.scope === "all" || input.searchAllProjects === true) {
        effective = "all";
      } else if (input.scope === "project" || input.searchAllProjects === false) {
        effective = "project";
      } else {
        effective = configuredDefault;
      }

      if (forAgent) {
        effective = capScope(effective, agentCeiling);
        if (effective === "session" && agentCeiling === "session" && contextSessionId) {
          explicitSessionId = contextSessionId;
        }
      }

      if (effective === "session") {
        return {
          scope: "session",
          projectIds: null,
          sessionId: explicitSessionId ?? contextSessionId,
        };
      }
      if (effective === "project") {
        return { scope: "project", projectIds: projectList };
      }
      return { scope: "all", projectIds: null };
    };

    const rpcReg = await ctx.rpc.register(HistoryFtsRpc, {
      search: async (input, call) => {
        try {
          const resolved = resolveScope(input);
          const params: SearchParams = {
            ...input,
            scope: resolved.scope,
            projectIds: resolved.projectIds,
            ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
          };
          return await searchHistoryAsync(store, params);
        } catch (err) {
          const msg = errMsg(err);
          return call.error("failed", msg, { message: msg });
        }
      },
      stats: async (_input, call) => {
        try {
          return await store.getStatsAsync();
        } catch (err) {
          const msg = errMsg(err);
          return call.error("failed", msg, { message: msg });
        }
      },
      getSettings: async (_input, call) => {
        try {
          return { settings: store.getSettings() };
        } catch (err) {
          const msg = errMsg(err);
          return call.error("failed", msg, { message: msg });
        }
      },
      updateSettings: async (input, call) => {
        try {
          const { settings, requiresRebuild } = store.updateSettings(input.patch);
          await emitSettingsChanged(settings, requiresRebuild);
          const sync =
            input.rebuildNow && requiresRebuild
              ? await store.rebuildAsync()
              : input.rebuildNow
                ? await store.syncIncrementalAsync()
                : undefined;
          if (sync) {
            await emitIndexResult(sync);
            return { settings, requiresRebuild, sync };
          }
          return { settings, requiresRebuild };
        } catch (err) {
          const msg = errMsg(err);
          return call.error("failed", msg, { message: msg });
        }
      },
      sync: async (input, call) => {
        try {
          const result = input.full
            ? await store.rebuildAsync()
            : await store.syncIncrementalAsync();
          await emitIndexResult(result);
          return result;
        } catch (err) {
          const msg = errMsg(err);
          return call.error("failed", msg, { message: msg });
        }
      },
    });

    const emitSafe = async (...args: Parameters<typeof rpcReg.events.emit>): Promise<void> => {
      if (disposed || typeof rpcReg?.events?.emit !== "function") return;
      try {
        await rpcReg.events.emit(...args);
      } catch {
        // Event emission is best-effort; never fail an RPC or tool call due to a subscriber/transport hiccup.
      }
    };

    const emitSettingsChanged = (settings: HistoryFtsSettings, requiresRebuild: boolean) =>
      emitSafe("settingsChanged", { settings, requiresRebuild });

    const emitIndexResult = async (result: IndexSyncResult) => {
      if (result.skippedBusy) return;
      const lastSyncedAt = Date.now();
      await emitSafe("indexUpdated", {
        mode: result.mode,
        totalDocs: result.totalDocs,
        docsUpserted: result.docsUpserted,
        docsDeleted: result.docsDeleted,
        sessionsScanned: result.sessionsScanned,
        elapsedMs: result.elapsedMs,
        lastSyncedAt,
      });
      if (result.mode === "full") {
        await emitSafe("rebuildFinished", {
          totalDocs: result.totalDocs,
          sessionsScanned: result.sessionsScanned,
          elapsedMs: result.elapsedMs,
          lastSyncedAt,
        });
      }
    };

    // Warm up the index once per pooled store in the background worker without blocking startup.
    const warmKey = `${normDbPath(store.sourceDbPath)}::${indexKey}`;
    if (!warmedKeys.has(warmKey)) {
      warmedKeys.add(warmKey);
      entry.warmTimer = setTimeout(() => {
        entry.warmTimer = null;
        if (disposed || !storePool.has(indexKey)) return;
        if (!store.getSettings().autoSync) return;
        void store
          .syncIncrementalAsync()
          .then((res) => {
            if (!disposed && !res.skippedBusy && (res.docsUpserted > 0 || res.docsDeleted > 0 || res.mode === "full")) {
              void emitIndexResult(res);
            }
          })
          .catch(() => {});
      }, 250);
      entry.warmTimer.unref?.();
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "history_search",
        description:
          "Instant SQLite FTS5 trigram search across OpenCode conversation histories (titles, user prompts, assistant replies, tool calls/outputs, and optionally reasoning). Finds substrings (including Cyrillic and mid-word fragments) across V2.6+ session_part, legacy inline messages, and V1.",
        input: SearchInputSchema,
        options: { codemode: true },
        execute: async (args, toolCtx) => {
          if (toolCtx?.signal?.aborted) {
            return { content: "Search cancelled." };
          }
          try {
            const cleanTerms = Array.isArray(args.terms)
              ? args.terms.map((t) => t.trim()).filter(Boolean)
              : [];
            if (!args.query?.trim() && !args.filePath?.trim() && cleanTerms.length === 0) {
              return { content: "Error: provide 'query', 'terms', or 'filePath'." };
            }
            const resolved = resolveScope(args, toolCtx?.sessionID, true);
            const res = await searchHistoryAsync(store, {
              ...args,
              ...(cleanTerms.length > 0 ? { terms: cleanTerms } : {}),
              scope: resolved.scope,
              projectIds: resolved.projectIds,
              ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
            });
            return { content: formatSearchMarkdown(res, { forAgent: true }) };
          } catch (err) {
            return { content: `Error: ${errMsg(err)}` };
          }
        },
      });

      editor.add({
        name: "history_settings",
        description:
          "Inspect History Search (FTS5) settings and index status, or sync/rebuild the FTS5 index.",
        input: AgentSettingsInputSchema,
        options: { codemode: true },
        execute: async (args, toolCtx) => {
          if (toolCtx?.signal?.aborted) {
            return { content: "Operation cancelled." };
          }
          try {
            const action = args.action ?? "stats";
            if (action === "rebuild") {
              const r = await store.rebuildAsync();
              await emitIndexResult(r);
              return {
                content: `Rebuilt FTS5 index: ${r.totalDocs.toLocaleString()} docs across ${r.sessionsScanned} sessions in ${r.elapsedMs} ms.`,
              };
            }
            if (action === "sync") {
              const r = await store.syncIncrementalAsync();
              await emitIndexResult(r);
              if (r.skippedBusy) {
                return {
                  content: `Incremental sync skipped (another index operation is currently in progress); serving ${r.totalDocs.toLocaleString()} indexed docs.`,
                };
              }
              return {
                content: `Incremental sync (${r.mode}): ${r.docsUpserted} updated, ${r.docsDeleted} deleted, ${r.totalDocs.toLocaleString()} total docs in ${r.elapsedMs} ms.`,
              };
            }
            if (action === "update") {
              if (!store.getSettings().allowAgentSettingsWrite) {
                return {
                  content:
                    "Error: agent settings modification is disabled by policy (allowAgentSettingsWrite=false). Change settings via OpenCode Settings UI, TUI /history-settings, or 'opencode-history-fts config'.",
                };
              }
              const { action: _a, ...patch } = args;
              const { settings, requiresRebuild } = store.updateSettings(patch);
              await emitSettingsChanged(settings, requiresRebuild);
              const rebuilt = requiresRebuild ? await store.rebuildAsync() : null;
              if (rebuilt) await emitIndexResult(rebuilt);
              return {
                content: [
                  `Updated settings: ${JSON.stringify(settings)}`,
                  rebuilt
                    ? `Index rebuilt automatically: ${rebuilt.totalDocs.toLocaleString()} docs in ${rebuilt.elapsedMs} ms.`
                    : "No full rebuild needed.",
                ].join("\n"),
              };
            }
            return { content: formatStatsText(await store.getStatsAsync()) };
          } catch (err) {
            return { content: `Error: ${errMsg(err)}` };
          }
        },
      });
    });

    return () => {
      disposed = true;
      releaseSharedStore(indexKey);
    };
  },
});
