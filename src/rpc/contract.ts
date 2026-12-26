import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const RPC_ID = "history-fts";

export const PartKindSchema = Schema.Literals(["title", "text", "tool", "reasoning", "patch"]);
export const RoleKindSchema = Schema.Literals(["user", "assistant", "title"]);
export const SearchScopeSchema = Schema.Literals(["all", "project", "session"]);
export const SourceSchemaKindSchema = Schema.Literals([
  "v2-parts",
  "v2-inline",
  "v1-legacy",
  "missing",
]);
export const SearchModeSchema = Schema.Literals([
  "trigram",
  "substring",
  "regex",
  "multiterm",
  "filetrace",
]);

const SettingsFields = {
  includeReasoning: Schema.Boolean.annotate({
    description: "Index assistant reasoning / thinking blocks.",
  }),
  includeTools: Schema.Boolean.annotate({
    description: "Index tool calls, arguments, outputs, errors, and file paths.",
  }),
  defaultScope: SearchScopeSchema.annotate({
    description: "Default search scope: 'all', 'project', or 'session'.",
  }),
  searchAllProjectsByDefault: Schema.Boolean.annotate({
    description: "Mirror flag for defaultScope === 'all'.",
  }),
  defaultLimit: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 200 })).annotate({
    description: "Default maximum matches returned per search (5..200).",
  }),
  snippetChars: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 600 })).annotate({
    description: "Maximum characters shown in each matched excerpt snippet (60..600).",
  }),
  maxPartChars: Schema.Int.check(Schema.isBetween({ minimum: 2048, maximum: 262144 })).annotate({
    description: "Maximum characters indexed per single message/tool part (2048..262144).",
  }),
  autoSync: Schema.Boolean.annotate({
    description: "Incrementally sync opencode.db before searching.",
  }),
  replaceNativeShortcut: Schema.Boolean.annotate({
    description: "Intercept built-in search shortcuts in TUI and Desktop.",
  }),
  showSidebarSearch: Schema.Boolean.annotate({
    description: "Show an optional search bar button in Desktop sidebar.header.",
  }),
  allowAgentSettingsWrite: Schema.Boolean.annotate({
    description: "Allow LLM agent tool `history_settings` to mutate persistent settings.",
  }),
};

export const SettingsPatchFields = {
  includeReasoning: Schema.optionalKey(SettingsFields.includeReasoning),
  includeTools: Schema.optionalKey(SettingsFields.includeTools),
  defaultScope: Schema.optionalKey(SettingsFields.defaultScope),
  searchAllProjectsByDefault: Schema.optionalKey(SettingsFields.searchAllProjectsByDefault),
  defaultLimit: Schema.optionalKey(SettingsFields.defaultLimit),
  snippetChars: Schema.optionalKey(SettingsFields.snippetChars),
  maxPartChars: Schema.optionalKey(SettingsFields.maxPartChars),
  autoSync: Schema.optionalKey(SettingsFields.autoSync),
  replaceNativeShortcut: Schema.optionalKey(SettingsFields.replaceNativeShortcut),
  showSidebarSearch: Schema.optionalKey(SettingsFields.showSidebarSearch),
  allowAgentSettingsWrite: Schema.optionalKey(SettingsFields.allowAgentSettingsWrite),
};

export const HistoryFtsSettingsSchema = Schema.Struct(SettingsFields);
export const SettingsPatchSchema = Schema.Struct(SettingsPatchFields);

/** Shared search input schema used as a single source of truth for RPC and the `history_search` agent tool. */
export const SearchInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    query: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(1024)).annotate({
        description: "Substring or regex pattern to find anywhere in conversation text.",
      }),
    ),
    terms: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(512)))
        .check(Schema.isMaxLength(10))
        .annotate({
          description:
            "One or more terms; 2+ terms perform multi-term AND across a session (1 term searches as a single query).",
        }),
    ),
    filePath: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(1024)).annotate({
        description: "Trace which sessions read, edited, or referenced a file path.",
      }),
    ),
    scope: Schema.optionalKey(
      SearchScopeSchema.annotate({
        description: "Search scope override: 'all', 'project', or 'session'.",
      }),
    ),
    searchAllProjects: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          "Search across all projects on this machine (defaults to configured defaultScope).",
      }),
    ),
    sessionId: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(128)).annotate({
        description: "Restrict search strictly to a specific session ID.",
      }),
    ),
    role: Schema.optionalKey(
      Schema.Literals(["user", "assistant"]).annotate({
        description: "Filter by message role.",
      }),
    ),
    partTypes: Schema.optionalKey(
      Schema.Array(PartKindSchema)
        .check(Schema.isMaxLength(10))
        .annotate({
          description: "Optional filter for specific part kinds.",
        }),
    ),
    regex: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Treat query as a regular expression.",
      }),
    ),
    caseSensitive: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Case-sensitive substring or regex matching.",
      }),
    ),
    date: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(128)).annotate({
        description:
          "Date filter: 'today', 'yesterday', 'last N days/weeks/months', 'YYYY-MM-DD', 'YYYY-MM', or 'YYYY-MM-DD to YYYY-MM-DD'.",
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
        description: "Maximum matches to return (defaults to configured defaultLimit).",
      }),
    ),
    includeReasoning: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Override whether indexed reasoning parts are included in results.",
      }),
    ),
  }),
);

/** Input schema for the `history_settings` agent tool (reuses `SettingsPatchFields`). */
export const AgentSettingsInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    action: Schema.optionalKey(
      Schema.Literals(["stats", "update", "sync", "rebuild"]).annotate({
        description: "Operation to perform (default: stats).",
      }),
    ),
    ...SettingsPatchFields,
  }),
);

export const SearchHitSchema = Schema.Struct({
  sessionId: Schema.String,
  sessionTitle: Schema.String,
  projectId: Schema.String,
  directory: Schema.String,
  messageId: Schema.String,
  role: RoleKindSchema,
  partType: PartKindSchema,
  toolName: Schema.String,
  timestamp: Schema.Finite,
  snippet: Schema.String,
  matchedTerm: Schema.String,
  score: Schema.Finite,
});

export const SearchResponseSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    hits: Schema.Array(SearchHitSchema),
    totalMatched: Schema.Int,
    elapsedMs: Schema.Finite,
    syncMs: Schema.Finite,
    indexedDocs: Schema.Int,
    mode: SearchModeSchema,
    query: Schema.String,
  }),
);

export const IndexStatsSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    protocolVersion: Schema.Int,
    sourceDbPath: Schema.String,
    sourceDbExists: Schema.Boolean,
    sourceDbBytes: Schema.Finite,
    indexDbPath: Schema.String,
    indexDbBytes: Schema.Finite,
    schemaVersion: Schema.Int,
    sourceSchema: SourceSchemaKindSchema,
    totalDocs: Schema.Int,
    totalSessions: Schema.Int,
    byPartType: Schema.Record(Schema.String, Schema.Int),
    lastSyncedAt: Schema.Finite,
    settings: HistoryFtsSettingsSchema,
  }),
);

export const IndexSyncResultStruct = Schema.Struct({
  mode: Schema.Literals(["incremental", "full"]),
  sessionsScanned: Schema.Int,
  docsUpserted: Schema.Int,
  docsDeleted: Schema.Int,
  elapsedMs: Schema.Finite,
  totalDocs: Schema.Int,
  skippedBusy: Schema.optionalKey(Schema.Boolean),
});

export const IndexSyncResultSchema = Schema.toStandardSchemaV1(IndexSyncResultStruct);

export const EmptyInputSchema = Schema.toStandardSchemaV1(Schema.Struct({}));

export const GetSettingsOutputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    settings: HistoryFtsSettingsSchema,
  }),
);

export const UpdateSettingsInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    patch: SettingsPatchSchema,
    rebuildNow: Schema.optionalKey(Schema.Boolean),
  }),
);

export const UpdateSettingsOutputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    settings: HistoryFtsSettingsSchema,
    requiresRebuild: Schema.Boolean,
    sync: Schema.optionalKey(IndexSyncResultStruct),
  }),
);

export const SyncInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    full: Schema.optionalKey(Schema.Boolean),
  }),
);

export const FailedErrorSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    message: Schema.String,
  }),
);

export const SettingsChangedEventSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    settings: HistoryFtsSettingsSchema,
    requiresRebuild: Schema.Boolean,
  }),
);

export const IndexUpdatedEventSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    mode: Schema.Literals(["incremental", "full"]),
    totalDocs: Schema.Int,
    docsUpserted: Schema.Int,
    docsDeleted: Schema.Int,
    sessionsScanned: Schema.Int,
    elapsedMs: Schema.Finite,
    lastSyncedAt: Schema.Finite,
  }),
);

export const RebuildFinishedEventSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    totalDocs: Schema.Int,
    sessionsScanned: Schema.Int,
    elapsedMs: Schema.Finite,
    lastSyncedAt: Schema.Finite,
  }),
);

export const HistoryFtsRpc = Rpc.define({
  id: RPC_ID,
  methods: {
    search: {
      input: SearchInputSchema,
      output: SearchResponseSchema,
      errors: { failed: FailedErrorSchema },
    },
    stats: {
      input: EmptyInputSchema,
      output: IndexStatsSchema,
      errors: { failed: FailedErrorSchema },
    },
    getSettings: {
      input: EmptyInputSchema,
      output: GetSettingsOutputSchema,
      errors: { failed: FailedErrorSchema },
    },
    updateSettings: {
      input: UpdateSettingsInputSchema,
      output: UpdateSettingsOutputSchema,
      errors: { failed: FailedErrorSchema },
    },
    sync: {
      input: SyncInputSchema,
      output: IndexSyncResultSchema,
      errors: { failed: FailedErrorSchema },
    },
  },
  events: {
    settingsChanged: { schema: SettingsChangedEventSchema },
    indexUpdated: { schema: IndexUpdatedEventSchema },
    rebuildFinished: { schema: RebuildFinishedEventSchema },
  },
});
