# Changelog

All notable changes to `opencode-history-fts` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.5] - 2026-12-26

### Fixed
- **P1 · Non-blocking WAL checkpoint during publish**: `tryAtomicRename` now runs `PRAGMA wal_checkpoint(TRUNCATE)` with `busy_timeout = 0` (skipping large WALs > 4 MB directly to off-thread Worker WAL publish), eliminating 1.5–16.3 s main-thread stalls when another reader holds an active WAL snapshot.
- **P1 · Strict corruption isolation (no false quarantine)**: `publishStagingViaWal` validates `stagingDbPath` before touching `indexDbPath` and only quarantines `indexDbPath` if opening/verifying the live index itself fails; `syncIncremental` checks `isIndexFileCorrupt()` before quarantining so damaged pages in `opencode.db` never quarantine a healthy live index.
- **P1 · CLI CAS config commits & dual JSON/JSONC option migration**: Unified `commitConfigWithCas` re-reads `opencode.json` / `opencode.jsonc` after backup and temp write (immediately before `renameSync`) across both `install` (primary + secondary) and `uninstall`, retrying cleanly to merge concurrent user edits instead of clobbering them; `install` carries plugin `options` from `opencode.json` into `opencode.jsonc` when primary has no explicit options.
- **P2 · Async corrupt recovery & handle ownership**: `syncIncrementalAsync` opens with `allowSyncRebuild: false` so corrupt index recovery runs off-thread via `rebuildAsync` (reporting `mode: "full"` and full `elapsedMs`), and `openIndexDb` always caches the recovered `this.indexDb` handle so `store.close()` releases it cleanly.
- **P2 · Coordinated `uninstall --purge`**: Uses `HistoryFtsStore`'s PID+token lock (never deletes an active build's `.lock`) and exits non-zero without claiming success if the index is busy or any file remains locked on disk.
- **P2 · GUI busy sync & cross-server settings guards**: `triggerSync` surfaces `skippedBusy` with a warning/info toast instead of success, and `applySetting`/`triggerSync` guard state updates and toasts with `actionSeq` + `serverKey` so late replies from a previous server never overwrite the active server's settings UI.

## [1.0.4] - 2026-12-26

> **Upgrade Note (`<= 1.0.2` / `1.0.3` → `1.0.4`):** Close any running `<= 1.0.2` OpenCode instances before or immediately after upgrading so older handles do not attempt incremental writes against the 4-column `session_sync` table. Version `1.0.4` bumps the sync fingerprint format (`v4|...`), automatically rebuilding both `1.0.2` indexes and any `1.0.3` index affected by an interrupted migration.

### Fixed
- **Non-destructive migration check & v4 format recovery (P1)**: Replaced destructive `ensureSessionSyncSchema(idx)` in `needsFullRebuild` with a pure read-only `hasCurrentSessionSyncSchema(idx)` check and bumped `INDEX_FORMAT_VERSION = 4` (`v4|...` fingerprint). Busy locks or Worker launch errors during migration never drop `session_sync`, and already-stale `1.0.3` indexes self-heal via full rebuild on next sync.
- **WAL-safe atomic publish & self-healing index recovery (P0/P1)**: `tryAtomicRename` now checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`), falls back cleanly to `publishStagingViaWal` whenever `-wal` is non-empty or Windows holds an open handle, and never deletes `-wal`/`-shm` before `renameSync` succeeds. Corrupt `history-fts.db` files (`SQLITE_CORRUPT`/`NOTADB`/`CANTOPEN`) are automatically quarantined to `.corrupt-<ts>` and rebuilt.
- **ReDoS protection & regex quantifier soundness (P0/P3)**: Added `validateSafeRegex` (256-char pattern cap, quantifier bound check, nested-quantifier & overlapping-alternation backtracking detector, and 2 000 ms execution time budget), guarded GUI regex live-typing debounce, and fixed `extractGuaranteedLiteral` so non-quantifier `{...}` literals containing `|` (e.g. `prefix{abc|ok}tail`) are never skipped past top-level alternation.
- **Agent tool scope ceiling, prompt-injection framing & settings write guard (P0)**: Capped `history_search` tool scope so agent calls cannot escalate above configured `defaultScope` / `toolMaxScope`, wrapped agent excerpts with untrusted-data framing and control/newline sanitization, and added `allowAgentSettingsWrite: false` (default) policy blocking LLM mutations via `history_settings(action="update")`.
- **Complete V2 delta signatures & WAL checkpoint friendliness (P1/P2)**: Included `session_message.id`, `session_part.message_id`, and `time_created` alongside `time_updated` in `collectV2TableSignatures` and `sessionMetaSig`, and released the `opencode.db` read snapshot (`endSrcTx()`) immediately before writing to `history-fts.db`.
- **Lockfile TOCTOU/token hardening, Worker timeouts & SQLite chunking (P1/P2)**: Upgraded `.lock` to `{ pid, token, startedAt }` with atomic `renameSync` stale-claim, token verification on `releaseLock`, 15-min TTL + heartbeat, orphan `.staging-*` cleanup, Worker timeout/`messageerror`/`close` handling, `skippedBusy` reporting, allocation-free `unicodeLen`, and 500-ID `IN (...)` chunking in `runMultiTermQuery`.
- **Concurrent-safe CLI installer, UNC protection, GUI multi-server stats & TUI compact paths (P1/P2/P3)**: Re-reads `opencode.json`/`opencode.jsonc` *after* index build with optimistic concurrency verification, unifies JSONC `\uXXXX` string decoding (`"plugin\u0073"`, `"pack\u0061ge"`), prefers `{ package, options }` entries during deduplication to preserve inner comments regardless of order, blocks Windows UNC `file://host/share` Net-NTLMv2 leaks, adds atomic writes + 5-file backup rotation + `uninstall --purge`, reloads GUI stats across server switches without stalling, and shortens TUI result directory labels to the leaf folder so titles and snippets remain distinguishable.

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
