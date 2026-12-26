export type PartKind = "title" | "text" | "tool" | "reasoning" | "patch";
export type RoleKind = "user" | "assistant" | "title";
export type SearchScope = "all" | "project" | "session";

export const RPC_PROTOCOL_VERSION = 1;

export interface HistoryFtsSettings {
  /** Index assistant reasoning / thinking blocks (can add noise). */
  includeReasoning: boolean;
  /** Index tool calls, arguments, outputs, errors, and file paths. */
  includeTools: boolean;
  /** Default search scope: "all" (every session), "project" (current workspace), or "session" (active session). */
  defaultScope: SearchScope;
  /** Search across all projects/directories when searchAllProjects is not specified (mirrors defaultScope === "all"). */
  searchAllProjectsByDefault: boolean;
  /** Default max hits returned per search. */
  defaultLimit: number;
  /** Maximum characters shown in each matched excerpt snippet. */
  snippetChars: number;
  /** Maximum characters indexed per single message/tool part (prevents multi-MB dumps from bloating FTS). */
  maxPartChars: number;
  /** Incrementally sync new/updated messages from opencode.db before searching. */
  autoSync: boolean;
  /** Intercept built-in search shortcuts (<leader>f / ctrl+x f, super+f, <leader>l in TUI; mod+shift+f in Desktop). */
  replaceNativeShortcut: boolean;
  /** Show an optional search bar button in OpenCode Desktop's sidebar.header slot (off by default to avoid duplicating native UI). */
  showSidebarSearch: boolean;
  /** Allow LLM agent tool `history_settings` to mutate persistent settings (disabled by default to block prompt injection). */
  allowAgentSettingsWrite: boolean;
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
  terms?: string[];
  filePath?: string;
  scope?: SearchScope;
  searchAllProjects?: boolean;
  projectIds?: string[] | null;
  sessionId?: string;
  role?: "user" | "assistant";
  partTypes?: PartKind[];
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
  mode: "trigram" | "substring" | "regex" | "multiterm" | "filetrace";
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
  sourceSchema: "v2-parts" | "v2-inline" | "v1-legacy" | "missing";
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
