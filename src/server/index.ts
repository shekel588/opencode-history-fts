import fs from "node:fs";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import { formatSearchMarkdown, formatStatsText } from "../core/format.ts";
import { HistoryFtsStore } from "../core/index-db.ts";
import { getIndexDbPath, getSourceDbPath } from "../core/paths.ts";
import { searchHistoryAsync } from "../core/search.ts";
import type { HistoryFtsSettings, PartKind, SearchParams, SearchScope } from "../core/types.ts";
import { HistoryFtsRpc, RPC_ID } from "../rpc/contract.ts";

/** Process-wide store pool keyed by (sourceDb, indexDb) so multi-project setups reuse one handle. */
const storePool = new Map<string, HistoryFtsStore>();
const warmedKeys = new Set<string>();

function getSharedStore(pluginOptions?: Record<string, unknown>): HistoryFtsStore {
  const sourceDbPath =
    typeof pluginOptions?.sourceDbPath === "string" && pluginOptions.sourceDbPath
      ? pluginOptions.sourceDbPath
      : getSourceDbPath();
  const indexDbPath =
    typeof pluginOptions?.indexDbPath === "string" && pluginOptions.indexDbPath
      ? pluginOptions.indexDbPath
      : getIndexDbPath();
  const key = `${sourceDbPath}::${indexDbPath}`;
  let store = storePool.get(key);
  if (!store) {
    store = new HistoryFtsStore({ sourceDbPath, indexDbPath, pluginOptions });
    storePool.set(key, store);
  }
  return store;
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
     * Resolve effective scope, projectIds, and sessionId once consistently across RPC and agent tool.
     * - Explicit `sessionId` or `scope === "session"` restricts strictly to that session (no conflicting projectIds).
     * - If `defaultScope === "session"` and caller did not override `scope`/`searchAllProjects`, uses `contextSessionId`.
     * - Explicit `searchAllProjects === true` searches everywhere; `false` restricts to current project.
     */
    const resolveScope = (
      input: { scope?: SearchScope; searchAllProjects?: boolean; sessionId?: string },
      contextSessionId?: string,
    ): { scope: SearchScope; projectIds: string[] | null; sessionId?: string } => {
      const settings = store.getSettings();
      const projectList = inGit ? [locationProjectId] : [locationProjectId, "global"];

      if (input.sessionId) {
        return { scope: "session", projectIds: null, sessionId: input.sessionId };
      }
      if (input.scope === "session") {
        return { scope: "session", projectIds: null, sessionId: contextSessionId };
      }
      if (input.scope === "all" || input.searchAllProjects === true) {
        return { scope: "all", projectIds: null };
      }
      if (input.scope === "project" || input.searchAllProjects === false) {
        return { scope: "project", projectIds: projectList };
      }

      // Inherit configured defaultScope
      if (settings.defaultScope === "session") {
        return { scope: "session", projectIds: null, sessionId: contextSessionId };
      }
      if (settings.defaultScope === "project" || !settings.searchAllProjectsByDefault) {
        return { scope: "project", projectIds: projectList };
      }
      return { scope: "all", projectIds: null };
    };

    // Warm up the index once per server process in the background worker without blocking startup.
    const warmKey = `${store.sourceDbPath}::${store.indexDbPath}`;
    if (!warmedKeys.has(warmKey)) {
      warmedKeys.add(warmKey);
      setTimeout(() => {
        if (store.getSettings().autoSync) {
          void store.syncIncrementalAsync().catch(() => {});
        }
      }, 250);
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
          return store.getStats() as never;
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
              description: "Substring or regex pattern to find anywhere in conversation text.",
            },
            terms: {
              type: "array",
              items: { type: "string" },
              description:
                "One or more terms; 2+ terms perform multi-term AND across a session (1 term searches as a single query).",
            },
            filePath: {
              type: "string",
              description: "Trace which sessions read, edited, or referenced a file path.",
            },
            scope: {
              type: "string",
              enum: ["all", "project", "session"],
              description: "Search scope override: 'all', 'project', or 'session'.",
            },
            sessionId: {
              type: "string",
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
          const resolved = resolveScope(args, toolCtx?.sessionID);
          const res = await searchHistoryAsync(store, {
            ...args,
            terms: cleanTerms.length > 0 ? cleanTerms : undefined,
            scope: resolved.scope,
            projectIds: resolved.projectIds,
            sessionId: resolved.sessionId,
          });
          return { content: formatSearchMarkdown(res) };
        },
      });

      editor.add({
        name: "history_settings",
        description:
          "Inspect or update History Search (FTS5) settings and index status, or rebuild/sync the FTS5 index.",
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
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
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
            return {
              content: `Incremental sync (${r.mode}): ${r.docsUpserted} updated, ${r.docsDeleted} deleted, ${r.totalDocs.toLocaleString()} total docs in ${r.elapsedMs} ms.`,
            };
          }
          if (action === "update") {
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
          return { content: formatStatsText(store.getStats()) };
        },
      });
    });
  },
});
