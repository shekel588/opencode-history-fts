# opencode-history-fts

Instant **SQLite FTS5 trigram** full-text search across all OpenCode conversations — compatible with OpenCode V2.6+ (`session_part`), V2.0–V2.5 (inline `session_message`), and V1 legacy databases.

Finds **any substring** (mid-word, Cyrillic/Unicode, URLs, JSON keys, error codes, tool outputs) in milliseconds across hundreds of megabytes of chat history.

## Surfaces Included

- **Server (`@opencode/plugin`)**: `history_search` & `history_settings` agent tools + typed `history-fts` RPC contract (Standard Schema via `effect`, shared across RPC and tools) with live RPC events (`settingsChanged`, `indexUpdated`, `rebuildFinished`).
- **TUI (`@opencode/plugin/tui`)**: `/find` (`/history`) interactive search dialog with 1-click session jumping, reactive `<leader>f` / `super+f` / `<leader>l` shortcut interception updated live via RPC events, and `/history-settings` menu.
- **Desktop GUI (Psychoscript `contract = "1.20"`)**:
  - **Native Quick Search Modal (`Ctrl+Shift+F`)**: `ctx.AddDialog` modal with `↑`/`↓`/`Enter`/`Esc` keyboard navigation, live debounced trigram search, scope/role/regex filters, and 1-click tab jump.
  - **Sidebar Header Search Bar**: `sidebar.header` slot (toggleable in Settings).
  - **Settings › History Search (FTS5)**: switches, selectors, live FTS5 metrics, Sync Now & Rebuild Index, kept live via `Server.OnEvent("rpc.history-fts.")`.
  - **History Search Side Panel** & `/history`, `/history-settings` palette/slash commands.
- **CLI (`opencode-history-fts`)**: autonomous `status`, `reindex`, `search`, `config`, and `purge` commands.

## Install & Uninstall (managed by OpenCode)

```bash
# Install published package:
opencode plugin add opencode-history-fts

# Uninstall plugin registration:
opencode plugin remove opencode-history-fts

# Optional: remove plugin-owned local index/settings files afterwards:
opencode-history-fts purge
```

For local development, add this directory path (or `file:///path/to/opencode-history-fts`) to `plugins` in `opencode.jsonc` — OpenCode handles registration, options (`ctx.options`), and hot reloads directly.

## CLI Usage

```bash
opencode-history-fts status
opencode-history-fts reindex [--incremental]
opencode-history-fts search "подстрока" --limit 20
opencode-history-fts config includeReasoning=true defaultLimit=50
opencode-history-fts purge
```

## Architecture & Limits

- **Read-only source access**: `opencode.db` is never modified.
- **Atomic sidecar FTS5 database**: `~/.local/share/opencode/history-fts.db` (`FTS5 tokenize='trigram'`, WAL mode, external-content triggers). Full rebuilds run off the main JS event loop in a dedicated Bun Worker into a staging file and swap atomically into place — the live index stays queryable throughout and is preserved on errors or missing source DBs.
- **Incremental delta sync**: `PRAGMA data_version` O(1) idle fast-path plus per-session streaming 128-bit Wyhash content signatures (probabilistic hashes with negligible collision risk in practice; fingerprint includes a runtime `Bun.hash` probe) and full session reconciliation for deleted sessions, deleted/edited/emptied messages & parts, and renamed titles/directories. Source DB replacement is detected via file identity (`dev:ino:birthtimeMs`) and earliest session anchor.
- **Part truncation bounds**: each indexed part is capped at `maxPartChars` (default `8192` UTF-16 chars). Inside tool parts, tool input is capped at `min(maxPartChars, 4096)`, tool output at `min(maxPartChars, 2048)` (or `maxPartChars` when `maxPartChars >= 32768`), and tool error text at `1024`.
- **Shared settings & purge**: `~/.config/opencode/history-fts.json` is shared across Server, TUI, GUI, and autonomous CLI (with `ctx.options` defaults). Running `opencode-history-fts purge` coordinates via the build lock and removes only `history-fts.db` (`-wal`/`-shm`), `history-fts.json`, abandoned settings locks, and plugin-generated `.staging-*` / `.corrupt-*` artifacts; unrelated files are left untouched.
- **SDK lifecycle & live sync**: Server and TUI plugins return SDK `Cleanup` callbacks from `setup()` (ref-counted shared store pool in Server), use `ctx.location.project` + `ctx.vcs.get()` for project scope detection, and broadcast `settingsChanged`, `indexUpdated`, and `rebuildFinished` RPC events to keep TUI and GUI synchronized without restarts.
- **Runtime requirement**: Requires the **Bun** runtime (`bun:sqlite`, `Bun.hash`, `Bun.sleepSync`, and `Worker`).
- **Peer dependency**: `effect` (`^4.0.0`, supplied by the OpenCode host runtime).

## Development

```bash
bun install
bun run check   # TypeScript check (server + TUI + GUI Psychoscript) + unit tests
```
