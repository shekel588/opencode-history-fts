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

## Architecture & Limits

- **Read-only source access**: `opencode.db` is never modified.
- **Atomic sidecar FTS5 database**: `~/.local/share/opencode/history-fts.db` (`FTS5 tokenize='trigram'`, WAL mode, external-content triggers). Full rebuilds run off the main JS event loop in a dedicated Bun Worker into a staging file and swap atomically into place — the live index stays queryable throughout and is preserved on errors or missing source DBs.
- **Incremental delta sync**: `PRAGMA data_version` O(1) idle fast-path plus per-session streaming 128-bit Wyhash content signatures (probabilistic hashes with negligible collision risk in practice) and full session reconciliation for deleted sessions, deleted/edited/emptied messages & parts, and renamed titles/directories. Source DB replacement is detected via file identity (`dev:ino:birthtimeMs`) and earliest session anchor.
- **Part truncation bounds**: each indexed part is capped at `maxPartChars` (default `8192` UTF-16 chars). Inside tool parts, tool input is capped at `min(maxPartChars, 4096)`, tool output at `min(maxPartChars, 2048)` (or `maxPartChars` when `maxPartChars >= 32768`), and tool error text at `1024`.
- **Shared settings & uninstall**: `~/.config/opencode/history-fts.json` is shared across Server, TUI, GUI, and CLI. Running `uninstall` removes the plugin entry from `opencode.json` / `opencode.jsonc` while preserving `history-fts.db` and `history-fts.json` on disk. Passing `uninstall --purge` removes only `history-fts.db` (`-wal`/`-shm`), `history-fts.json`, and plugin-generated `.staging-*` / `.corrupt-*` artifacts; unrelated files are left untouched.
- **Runtime requirement**: Requires the **Bun** runtime (`bun:sqlite`, `Bun.hash`, `Bun.sleepSync`, and `Worker`).
- **Upgrading from `<= 1.0.2`**: Close running `<= 1.0.2` OpenCode clients during upgrade so older open handles do not attempt incremental writes against the v1.0.3+ 4-column `session_sync` table. Version `1.0.4+` automatically rebuilds `1.0.2` and interrupted `1.0.3` indexes on next sync.

## Development

```bash
bun install
bun run check   # TypeScript check (server + TUI + GUI Psychoscript) + unit tests
```
