export type PartKind = "title" | "text" | "tool" | "reasoning" | "patch";
export type RoleKind = "user" | "assistant" | "title";

export interface HistoryFtsSettings {
  /** Index assistant reasoning / thinking blocks (can add noise). */
  includeReasoning: boolean;
  /** Index tool calls, arguments, outputs, errors, and file paths. */
  includeTools: boolean;
  /** Search across all projects/directories when searchAllProjects is not specified. */
  searchAllProjectsByDefault: boolean;
  /** Default max hits returned per search. */
  defaultLimit: number;
  /** Maximum characters shown in each matched excerpt snippet. */
  snippetChars: number;
  /** Maximum characters indexed per single message/tool part (prevents multi-MB dumps from bloating FTS). */
  maxPartChars: number;
  /** Incrementally sync new/updated messages from opencode.db before searching. */
  autoSync: boolean;
  /** Bind native search shortcuts (Ctrl+Shift+F in Desktop, <leader>l in TUI) to FTS5 search. */
  replaceNativeShortcut: boolean;
  /** Show a native search bar button in OpenCode Desktop's sidebar.header slot. */
  showSidebarSearch: boolean;
}

export const DEFAULT_SETTINGS: HistoryFtsSettings = {
  includeReasoning: false,
  includeTools: true,
  searchAllProjectsByDefault: true,
  defaultLimit: 30,
  snippetChars: 160,
  maxPartChars: 32768,
  autoSync: true,
  replaceNativeShortcut: true,
  showSidebarSearch: true,
};

export interface SearchParams {
  query?: string;
  terms?: string[];
  filePath?: string;
  searchAllProjects?: boolean;
  projectIds?: string[] | null;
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
  elapsedMs: number;
  totalDocs: number;
}
