# Changelog

All notable changes to `opencode-history-fts` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-25

### Added
- SQLite FTS5 (`tokenize='trigram'`) incremental full-text search index stored outside `opencode.db` (`history-fts.db`, read-only source access).
- Full schema compatibility across OpenCode branches: V2.6+ `session_part` (`text`, `tool`, `reasoning`, `patch`), V2.0–V2.5 inline `session_message.data.content`, and V1 `session`/`message`/`part` tables.
- Server plugin (`@opencode/plugin`): `history_search` and `history_settings` agent tools plus typed `history-fts` RPC contract.
- TUI plugin (`@opencode/plugin/tui`): `/history` interactive search dialog with live trigram search and session jumping, plus `/history-settings` interactive configuration menu.
- Desktop GUI plugin (Psychoscript contract `1.20`): Settings page with switches, selectors, live index metrics, and rebuild action; dedicated History Search side panel & `/history` palette command with one-click tab jump.
- CLI (`opencode-history-fts`): `install`, `uninstall`, `status`, `reindex`, `search`, `config`.
