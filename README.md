# opencode-history-fts

Instant **SQLite FTS5 trigram** full-text search across all OpenCode conversations — compatible with OpenCode V2.6+ (`session_part`), V2.0–V2.5 (inline `session_message`), and V1 legacy databases.

Finds **any substring** (mid-word, Cyrillic/Unicode, URLs, JSON keys, error codes, tool outputs) in milliseconds across hundreds of megabytes of chat history.

## Surfaces Included

- **Server (`@opencode/plugin`)**: `history_search` & `history_settings` agent tools + typed `history-fts` RPC contract.
- **TUI (`@opencode/plugin/tui`)**: `/history [query]` interactive search dialog with 1-click session jumping, optional `<leader>l` shortcut interception, and `/history-settings` interactive settings & index maintenance menu.
- **Desktop GUI (Psychoscript `contract = "1.20"`)**:
  - **Native Quick Search Modal (`Ctrl+Shift+F`)**: `ctx.AddDialog` modal with `↑`/`↓`/`Enter`/`Esc` keyboard navigation, live debounced trigram search, scope/role/regex filters, and 1-click tab jump.
  - **Sidebar Header Search Bar**: `sidebar.header` slot for instant mouse access (toggleable in Settings).
  - **Settings › History Search (FTS5)**: switches, selectors, live FTS5 metrics, Sync Now & Rebuild Index.
  - **History Search Side Panel** & `/history`, `/history-settings` palette/slash commands.
- **CLI (`opencode-history-fts`)**: `install`, `uninstall`, `status`, `reindex`, `search`, `config`.

## Install from Command Line

```bash
# Option A: via built-in CLI installer (from local checkout or global npm install)
bun run ./bin/cli.ts install

# Option B: via OpenCode CLI (once published to npm or git)
opencode plugin add opencode-history-fts
# or local path / git:
opencode plugin add file:///D:/dev/opencode-history-fts
```

## CLI Usage

```bash
opencode-history-fts status
opencode-history-fts reindex
opencode-history-fts search "подстрока" --limit 20
opencode-history-fts config includeReasoning=true defaultLimit=50
```

## Architecture

- **Read-only source access**: `opencode.db` is never modified.
- **Sidecar FTS5 database**: `~/.local/share/opencode/history-fts.db` (`FTS5 tokenize='trigram'`, WAL mode, external-content triggers).
- **Incremental delta sync**: tracks `session_v2.time_updated`, `session_message.rowid`, and `session_part.rowid` — idle sync runs in < 2 ms and captures both new and in-place updated parts.
- **Shared settings**: `~/.config/opencode/history-fts.json` synchronized across Server, TUI, GUI, and CLI.

## Development

```bash
bun install
bun run check   # TypeScript check (server + TUI + GUI Psychoscript) + unit tests
```
