import fs from "node:fs";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import { formatSearchMarkdown, formatStatsText } from "../core/format.ts";
import { HistoryFtsStore } from "../core/index-db.ts";
import { getIndexDbPath, getSettingsPath, getSourceDbPath } from "../core/paths.ts";
import { searchHistoryAsync } from "../core/search.ts";
import { effectiveDefaultScope } from "../core/settings.ts";
import type { HistoryFtsSettings, PartKind, SearchParams, SearchScope } from "../core/types.ts";
import { HistoryFtsRpc, RPC_ID } from "../rpc/contract.ts";

/** Process-wide store pool keyed by canonical `indexDbPath` so multi-project setups reuse one handle safely. */
const storePool = new Map<
  string,
  { store: HistoryFtsStore; normSource: string; normSettings: string }
>();
const warmedKeys = new Set<string>();
const warmTimers = new Set<ReturnType<typeof setTimeout>>();

function normDbPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getSharedStore(pluginOptions?: Record<string, unknown>): HistoryFtsStore {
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
    return existing.store;
  }

  const store = new HistoryFtsStore({ sourceDbPath, indexDbPath, settingsPath, pluginOptions });
  storePool.set(indexKey, { store, normSource, normSettings });
  return store;
}

/** Close and release all pooled `HistoryFtsStore` handles and pending warmup timers in the current process. */
export function closeAllSharedStores(): void {
  for (const timer of warmTimers) {
    clearTimeout(timer);
  }
  warmTimers.clear();
  for (const { store } of storePool.values()) {
    try {
      store.close();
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

function hasGitRoot(dir: string): boolean {
  let d = dir;
  for (let i = 0; i < 40; i++) {
    try {
      if (fs.existsSync(path.join(d, ".git"))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(d);
    if (parent === d) return false;
    d = parent;
  }
  return false;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default Plugin.define({
  id: RPC_ID,

  async setup(ctx) {
    const pluginOptions = (ctx.options ?? {}) as Record<string, unknown>;
    const store = getSharedStore(pluginOptions);
    const locationProjectId = ctx.location.project.id;
    const inGit = hasGitRoot(ctx.location.directory);

    /**
     * Resolve effective scope, projectIds, and sessionId consistently across RPC and agent tool.
     * - Explicit `sessionId` or `scope === "session"` restricts strictly to that session (no conflicting projectIds).
     * - For the LLM agent tool (`forAgent = true`), scope cannot escalate above `settings.defaultScope`
     *   (or optional `pluginOptions.toolMaxScope`) so prompt injection cannot widen a restricted project/session policy.
     */
    const resolveScope = (
      input: { scope?: SearchScope; searchAllProjects?: boolean; sessionId?: string },
      contextSessionId?: string,
      forAgent = false,
    ): { scope: SearchScope; projectIds: string[] | null; sessionId?: string } => {
      const settings = store.getSettings();
      const projectList = inGit ? [locationProjectId] : [locationProjectId, "global"];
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
          // When policy restricts the agent strictly to the active session, ignore arbitrary cross-session IDs.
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

    // Warm up the index once per server process in the background worker without blocking startup.
    const warmKey = `${normDbPath(store.sourceDbPath)}::${normDbPath(store.indexDbPath)}`;
    if (!warmedKeys.has(warmKey)) {
      warmedKeys.add(warmKey);
      const warmTimer = setTimeout(() => {
        warmTimers.delete(warmTimer);
        if (!storePool.has(normDbPath(store.indexDbPath))) return;
        if (store.getSettings().autoSync) {
          void store.syncIncrementalAsync().catch(() => {});
        }
      }, 250);
      warmTimers.add(warmTimer);
      warmTimer.unref?.();
    }

    await ctx.rpc.register(HistoryFtsRpc, {
      search: async (raw, call) => {
        try {
          const input = (raw ?? {}) as Omit<SearchParams, "projectIds">;
          const resolved = resolveScope(input);
          return (await searchHistoryAsync(store, {
            ...input,
            scope: resolved.scope,
            projectIds: resolved.projectIds,
            sessionId: resolved.sessionId,
          })) as never;
        } catch (err) {
          return call.error("failed", errMsg(err), { message: errMsg(err) });
        }
      },
      stats: async (_input, call) => {
        try {
          return (await store.getStatsAsync()) as never;
        } catch (err) {
          return call.error("failed", errMsg(err), { message: errMsg(err) });
        }
      },
      getSettings: async (_input, call) => {
        try {
          return { settings: store.getSettings() } as never;
        } catch (err) {
          return call.error("failed", errMsg(err), { message: errMsg(err) });
        }
      },
      updateSettings: async (raw, call) => {
        try {
          const input = raw as { patch: Partial<HistoryFtsSettings>; rebuildNow?: boolean };
          const { settings, requiresRebuild } = store.updateSettings(input.patch ?? {});
          const sync =
            input.rebuildNow && requiresRebuild
              ? await store.rebuildAsync()
              : input.rebuildNow
                ? await store.syncIncrementalAsync()
                : undefined;
          return { settings, requiresRebuild, sync } as never;
        } catch (err) {
          return call.error("failed", errMsg(err), { message: errMsg(err) });
        }
      },
      sync: async (raw, call) => {
        try {
          const input = (raw ?? {}) as { full?: boolean };
          const result = input.full ? await store.rebuildAsync() : await store.syncIncrementalAsync();
          return result as never;
        } catch (err) {
          return call.error("failed", errMsg(err), { message: errMsg(err) });
        }
      },
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "history_search",
        description:
          "Instant SQLite FTS5 trigram search across OpenCode conversation histories (titles, user prompts, assistant replies, tool calls/outputs, and optionally reasoning). Finds substrings (including Cyrillic and mid-word fragments) across V2.6+ session_part, legacy inline messages, and V1.",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              maxLength: 1024,
              description: "Substring or regex pattern to find anywhere in conversation text.",
            },
            terms: {
              type: "array",
              maxItems: 10,
              items: { type: "string", maxLength: 512 },
              description:
                "One or more terms; 2+ terms perform multi-term AND across a session (1 term searches as a single query).",
            },
            filePath: {
              type: "string",
              maxLength: 1024,
              description: "Trace which sessions read, edited, or referenced a file path.",
            },
            scope: {
              type: "string",
              enum: ["all", "project", "session"],
              description: "Search scope override: 'all', 'project', or 'session'.",
            },
            sessionId: {
              type: "string",
              maxLength: 128,
              description: "Restrict search strictly to a specific session ID.",
            },
            searchAllProjects: {
              type: "boolean",
              description:
                "Search across all projects on this machine (defaults to configured defaultScope).",
            },
            role: {
              type: "string",
              enum: ["user", "assistant"],
              description: "Filter by message role.",
            },
            partTypes: {
              type: "array",
              maxItems: 10,
              items: {
                type: "string",
                enum: ["title", "text", "tool", "reasoning", "patch"],
              },
              description: "Optional filter for specific part kinds.",
            },
            regex: {
              type: "boolean",
              description: "Treat query as a regular expression.",
            },
            caseSensitive: {
              type: "boolean",
              description: "Case-sensitive substring or regex matching.",
            },
            includeReasoning: {
              type: "boolean",
              description: "Override whether indexed reasoning parts are included in results.",
            },
            date: {
              type: "string",
              maxLength: 128,
              description:
                "Date filter: 'today', 'yesterday', 'last N days/weeks/months', 'YYYY-MM-DD', 'YYYY-MM', or 'YYYY-MM-DD to YYYY-MM-DD'.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Maximum matches to return (defaults to configured defaultLimit).",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, toolCtx) => {
          try {
            const args = (raw ?? {}) as {
              query?: string;
              terms?: string[];
              filePath?: string;
              scope?: SearchScope;
              sessionId?: string;
              searchAllProjects?: boolean;
              role?: "user" | "assistant";
              partTypes?: PartKind[];
              regex?: boolean;
              caseSensitive?: boolean;
              includeReasoning?: boolean;
              date?: string;
              limit?: number;
            };
            const cleanTerms = Array.isArray(args.terms)
              ? args.terms.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean)
              : [];
            if (!args.query?.trim() && !args.filePath?.trim() && cleanTerms.length === 0) {
              return { content: "Error: provide 'query', 'terms', or 'filePath'." };
            }
            const resolved = resolveScope(args, toolCtx?.sessionID, true);
            const res = await searchHistoryAsync(store, {
              ...args,
              terms: cleanTerms.length > 0 ? cleanTerms : undefined,
              scope: resolved.scope,
              projectIds: resolved.projectIds,
              sessionId: resolved.sessionId,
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
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["stats", "update", "sync", "rebuild"],
              description: "Operation to perform (default: stats).",
            },
            includeReasoning: { type: "boolean" },
            includeTools: { type: "boolean" },
            defaultScope: { type: "string", enum: ["all", "project", "session"] },
            searchAllProjectsByDefault: { type: "boolean" },
            defaultLimit: { type: "integer", minimum: 5, maximum: 200 },
            snippetChars: { type: "integer", minimum: 60, maximum: 600 },
            maxPartChars: { type: "integer", minimum: 2048, maximum: 262144 },
            autoSync: { type: "boolean" },
            replaceNativeShortcut: { type: "boolean" },
            showSidebarSearch: { type: "boolean" },
            allowAgentSettingsWrite: { type: "boolean" },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
          try {
            const args = (raw ?? {}) as Partial<HistoryFtsSettings> & {
              action?: "stats" | "update" | "sync" | "rebuild";
            };
            const action = args.action ?? "stats";
            if (action === "rebuild") {
              const r = await store.rebuildAsync();
              return {
                content: `Rebuilt FTS5 index: ${r.totalDocs.toLocaleString()} docs across ${r.sessionsScanned} sessions in ${r.elapsedMs} ms.`,
              };
            }
            if (action === "sync") {
              const r = await store.syncIncrementalAsync();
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
              const rebuilt = requiresRebuild ? await store.rebuildAsync() : null;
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
  },
});
