# Changelog

All notable changes to `opencode-history-fts` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed
- **Delta sync accuracy**: Incremental sync now reconciles deleted sessions, deleted/edited/emptied messages and parts, same-millisecond updates, part-kind changes, and renamed titles/directories/projects using a `PRAGMA data_version` idle fast-path.
- **Source DB replacement & resilience**: Detects swapped source databases via file stat + earliest-session anchor and preserves the last usable live index when the source DB is missing or a rebuild fails.
- **Atomic off-thread rebuilds**: `rebuildAsync()` builds into a staging SQLite DB inside a dedicated Bun Worker thread (eliminating main-thread event-loop stalls) and atomically publishes via rename/WAL swap; cross-process lock contention rejects explicitly instead of returning a false success.
- **Search & scope correctness**: Enforces explicit `scope: "session"` with no active session (0 hits), preserves `role`/`caseSensitive`/filters across multi-term and `filePath` queries, fixes Unicode code-point length, regex literal extraction, exact `totalMatched`, Windows path unescaping, DST date bounds, snippet clamping, and V1 legacy message roles.
- **TUI, GUI & CLI**: Awaits settings before registering TUI keymap layer, dynamically withdraws GUI shortcut binding on toggle, clears stale GUI results on filter/route/input changes, stops GUI stats error retry loop, supports JSONC in CLI config editing, preserves existing plugin options on reinstall, and validates CLI flags strictly.

## [1.0.0] - 2026-12-25

### Added
- SQLite FTS5 (`tokenize='trigram'`) incremental full-text search index stored outside `opencode.db` (`history-fts.db`, read-only source access).
- Full schema compatibility across OpenCode branches: V2.6+ `session_part` (`text`, `tool`, `reasoning`, `patch`), V2.0–V2.5 inline `session_message.data.content`, and V1 `session`/`message`/`part` tables.
- Server plugin (`@opencode/plugin`): `history_search` and `history_settings` agent tools plus typed `history-fts` RPC contract.
- TUI plugin (`@opencode/plugin/tui`): `/history` interactive search dialog with live trigram search and session jumping, plus `/history-settings` interactive configuration menu.
- Desktop GUI plugin (Psychoscript contract `1.20`): Settings page with switches, selectors, live index metrics, and rebuild action; dedicated History Search side panel & `/history` palette command with one-click tab jump.
- CLI (`opencode-history-fts`): `install`, `uninstall`, `status`, `reindex`, `search`, `config`.
