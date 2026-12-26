# Changelog

All notable changes to `opencode-history-fts` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.3] - 2026-12-26

### Fixed
- **CLI JSON/JSONC safety (P1)**: Replaced overlapping whitespace-expanding removals in `writeConfigWithPlugins` with strictly non-overlapping token/comma edits, in-place `"package"` string replacement (preserving comments inside `options`), backup creation on `uninstall`, and a hard post-parse validation gate that refuses to overwrite `opencode.json`/`opencode.jsonc` if parsed output diverges. Also rejects unknown flags on `status`.
- **Exact content-hash delta sync (P1)**: Replaced count/length aggregates in `session_sync` (4 columns: `session_id`, `meta_sig`, `msg_sig`, `part_sig`) and V1 `computeV1Signature` with streaming 128-bit Wyhash (`Bun.hash`) content signatures — catches equal-length, same-timestamp in-place edits, concurrent edits + renames, and V1 project/directory/title changes with zero blind spots.
- **Cross-session message move (P2)**: Updated `ON CONFLICT(doc_key)` to also update `session_id` and split vanished-key deletions from upserts across all dirty sessions so moving a message between sessions preserves the document regardless of iteration order.
- **Worker constructor lock safety (P2)**: Moved `new Worker(workerUrl)` inside `try/finally` in `rebuildAsync()` so synchronous launch errors always release `.lock`.
- **GUI route & scope coherence (P2)**: Guarded `loadStats()` against stale route/server replies (`statsSeq` + `routeKey`), preserved user-selected scope across unrelated setting toggles, invalidated results on any scope change, cleared stale `state.project` when routes close, and cancelled pending debounce in `runSearch` so prefilled commands fire once.
- **Regex octal & multi-digit backreferences (P2)**: Consumed all digits after `\` in `extractGuaranteedLiteral` so `\141bc`, `\122...`, and `\10` never produce false literal anchors.

## [1.0.2] - 2026-12-26

### Fixed
- **Windows two-process non-blocking publish**: Moved the WAL snapshot swap fallback (used when another process holds `history-fts.db` open on Windows) into `rebuild-worker.ts` with temporary trigger drop + bulk FTS5 rebuild, reducing main-thread event-loop pauses under two-process 201 MiB load from ~27–29 s to ~12 ms and including full publish time in `elapsedMs`.
- **Exact per-session delta sync (`session_sync`, schema v3)**: Replaces global row/timestamp watermarks with per-session `(meta_sig, count, max_rowid, sum_rowid, sum_upd, sum_bytes)` via header-only `octet_length(data)` queries — accurately catches edits below global watermark, simultaneous delete+insert across sessions, deletions leaving excluded parts (`reasoning`), and prevents excluded parts from forcing full-history rescans.
- **WAL snapshot & concurrent-write safety**: Pins `src` to a `BEGIN; ... COMMIT;` read snapshot during sync and only caches `PRAGMA data_version` when `dvAfter === dvBefore`, eliminating missed concurrent inserts.
- **V1 legacy part edits**: `v1IsUnchanged` now compares full per-table signature (`session`, `message`, `part` counts, rowids, `time_updated`, `octet_length`), catching in-place edits to existing V1 parts.
- **Rebuild coherence & schema guard**: `buildStagingIndex` rejects sources whose schema disappears mid-build instead of publishing an empty index; parallel `rebuildAsync()` waits and runs a fresh build when settings fingerprint changed mid-flight.
- **Search, GUI & CLI**: Intersects `filePath` with caller `partTypes`; fixes regex literal anchor for `\k<name>` named backreferences and `{00,1}` leading-zero quantifiers; invalidates GUI results and in-flight RPCs on any input edit or server/directory/session route change; removes unsafe substring matching in CLI `uninstall`, preserves plugin `options` across version upgrades, rejects unknown/malformed CLI flags, and preserves JSONC top/inline comments.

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
