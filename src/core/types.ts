export type PartKind = "title" | "text" | "tool" | "reasoning" | "patch";
export type RoleKind = "user" | "assistant" | "title";
export type SearchScope = "all" | "project" | "session";
export type SourceSchemaKind = "v2-parts" | "v2-inline" | "v1-legacy" | "missing";
export type SearchMode = "trigram" | "substring" | "regex" | "multiterm" | "filetrace";

export const RPC_PROTOCOL_VERSION = 1;

export interface HistoryFtsSettings {
  /** Index assistant reasoning / thinking blocks (can add noise). */
  readonly includeReasoning: boolean;
  /** Index tool calls, arguments, outputs, errors, and file paths. */
  readonly includeTools: boolean;
  /** Default search scope: "all" (every session), "project" (current workspace), or "session" (active session). */
  readonly defaultScope: SearchScope;
  /** Search across all projects/directories when searchAllProjects is not specified (mirrors defaultScope === "all"). */
  readonly searchAllProjectsByDefault: boolean;
  /** Default max hits returned per search. */
  readonly defaultLimit: number;
  /** Maximum characters shown in each matched excerpt snippet. */
  readonly snippetChars: number;
  /** Maximum characters indexed per single message/tool part (prevents multi-MB dumps from bloating FTS). */
  readonly maxPartChars: number;
  /** Incrementally sync new/updated messages from opencode.db before searching. */
  readonly autoSync: boolean;
  /** Intercept built-in search shortcuts (<leader>f / ctrl+x f, super+f, <leader>l in TUI; mod+shift+f in Desktop). */
  readonly replaceNativeShortcut: boolean;
  /** Show an optional search bar button in OpenCode Desktop's sidebar.header slot (off by default to avoid duplicating native UI). */
  readonly showSidebarSearch: boolean;
  /** Allow LLM agent tool `history_settings` to mutate persistent settings (disabled by default to block prompt injection). */
  readonly allowAgentSettingsWrite: boolean;
}

export const DEFAULT_SETTINGS: HistoryFtsSettings = {
  includeReasoning: false,
  includeTools: true,
  defaultScope: "all",
  searchAllProjectsByDefault: true,
  defaultLimit: 30,
  snippetChars: 160,
  maxPartChars: 8192,
  autoSync: true,
  replaceNativeShortcut: true,
  showSidebarSearch: false,
  allowAgentSettingsWrite: false,
};

export interface SearchParams {
  query?: string;
  terms?: readonly string[];
  filePath?: string;
  scope?: SearchScope;
  searchAllProjects?: boolean;
  projectIds?: readonly string[] | null;
  sessionId?: string;
  role?: "user" | "assistant";
  partTypes?: readonly PartKind[];
  regex?: boolean;
  caseSensitive?: boolean;
  date?: string;
  limit?: number;
  includeReasoning?: boolean;
}

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  projectId: string;
  directory: string;
  messageId: string;
  role: RoleKind;
  partType: PartKind;
  toolName: string;
  timestamp: number;
  snippet: string;
  matchedTerm: string;
  score: number;
}

export interface SearchResponse {
  hits: SearchHit[];
  totalMatched: number;
  elapsedMs: number;
  syncMs: number;
  indexedDocs: number;
  mode: SearchMode;
  query: string;
}

export interface IndexStats {
  protocolVersion: number;
  sourceDbPath: string;
  sourceDbExists: boolean;
  sourceDbBytes: number;
  indexDbPath: string;
  indexDbBytes: number;
  schemaVersion: number;
  sourceSchema: SourceSchemaKind;
  totalDocs: number;
  totalSessions: number;
  byPartType: Record<string, number>;
  lastSyncedAt: number;
  settings: HistoryFtsSettings;
}

export interface IndexSyncResult {
  mode: "incremental" | "full";
  sessionsScanned: number;
  docsUpserted: number;
  docsDeleted: number;
  elapsedMs: number;
  totalDocs: number;
  skippedBusy?: boolean;
}

export interface SettingsChangedEvent {
  readonly settings: HistoryFtsSettings;
  readonly requiresRebuild: boolean;
}

export interface IndexUpdatedEvent {
  readonly mode: "incremental" | "full";
  readonly totalDocs: number;
  readonly docsUpserted: number;
  readonly docsDeleted: number;
  readonly sessionsScanned: number;
  readonly elapsedMs: number;
  readonly lastSyncedAt: number;
}

export interface RebuildFinishedEvent {
  readonly totalDocs: number;
  readonly sessionsScanned: number;
  readonly elapsedMs: number;
  readonly lastSyncedAt: number;
}
