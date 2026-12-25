## General

romm_sync syncs game saves and states between Syncthing folders and RomM. It is maintained against RomM's latest releases (snapshots and channels need 5.5+; older servers use the per-file save/state API). Deploy is CI on push to `main` (`.forgejo/workflows/cicd.yml`).

**Structure.** Keep the two halves apart:

- *Sync functions* move bytes and decide what happens to them: `src/two_way_sync.py` (per-file verdict and transfers), `src/snapshots.py` (snapshot channels), `src/conflict_resolution.py` (settling what needed a person), `src/romm_api_func.py` (RomM HTTP).
- *Library bookkeeping* knows what exists and which RomM game it belongs to: `src/library_classes.py` and `src/games_class.py` (scan, match, `Game`), and `src/store.py` (history DB, `library` rows). `src/sync_orchestrator.py` sequences them: read RomM, build both libraries, sync, record the run.

Library code does not move files or pick a verdict; sync code does not scan folders or match names itself. Keep it that way. The web UI (`src/webui/`) only reads the store and calls into the sync functions.

**Principle: conservative but reasonable.** Automate the happy path (one side changed: push or pull; identical: record a match). When anything is ambiguous (both changed, no history, a name matching several games, a channel RomM moved) change nothing and flag it under "Needs you". Never newer-wins. A pass that could not read RomM must leave the stored rows alone rather than record an empty RomM side.

Docs: `docs/SYNC_STRATEGY.md` (behaviour), `docs/SYNC_DB.md` (tables), `CONFIGURATION_GUIDE.md` (settings).

## Sync Summary

**History DB (`DATA_DIR/romm_sync.db`, `src/store.py`).** `sync_events` is the engine's memory, not a log you can skip.

- A file's key is `(rom_id, kind, file_name, emulator)`. `kind` is `save` or `state`; `emulator` is the core folder, `''` for the platform folder. Per-file sync and snapshot sync share these keys.
- Its **baseline** is the newest `sync_events` row with `action` in `push, pull, match, resolve_local, resolve_romm` and `success = 1` (`Store.baseline`). `conflict` rows and failed transfers (`success = 0`) are never baselines. Pruning keeps each file's newest baseline.
- **Every path that moves content between a sync folder and RomM must write a baseline event** with `local_hash`, `romm_hash`, `romm_id` and `romm_updated_at` for what each side holds afterwards. Skip it and the next verdict compares against a stale baseline: false conflicts, or old content pulled over a newer file. Snapshot pushes and takes write one row per file, with the snapshot entry's id, hash and `created_at` as the RomM columns.
- `romm_hash` is what RomM reports holding, not what was sent (RomM can keep a gb/gbc save whose clock bytes alone changed). `romm_updated_at` compares at whole seconds. RomM hashes saves but not states, so a state's `romm_hash` is the md5 recorded for the same `romm_updated_at`.
- For a game with a snapshot, exactly one RomM record counts as RomM's side: the snapshot (`SnapshotSync.use_as_romm_side`). The per-file rows it superseded are dropped before any verdict, pull or library row.
- `library`: one row per tracked file, rewritten from the sync passes (`Store.snapshot`; a partial pass replaces only the games it read). The web UI lists it. Verdicts take their baseline from `sync_events`; `library` is only a fallback for a state's recorded RomM hash.
- `channels`: one row per snapshot game (`channel_id`, last `snapshot_id` pushed or taken, `digest`, `conflict_id` when RomM's channel moved, `save_name`). `kv` holds `unmatched`, `ambiguous`, orphans and settings flags. `sync_runs` has one row per pass.

**Conflicts.** Per file, `TwoWaySync.verdict` compares the local md5, RomM's hash and the baseline: local changed pushes, RomM changed pulls, both changed is a `conflict`, no baseline and different content is `differs`. Per snapshot game, RomM's channel moving off the stored `snapshot_id` is a conflict (RomM doesn't enforce one writer; romm_sync checks before every push and never leaves a branch). Syncthing `*.sync-conflict-*` copies are listed separately. Detail: `docs/SYNC_STRATEGY.md` sections 2, 3 and 8.

**Game matching.** The platform folder maps to a RomM platform through `platform_mapping.yaml`; the game is the file name minus extension, web-player timestamp and ROM extension, and must equal a RomM `fs_name`. No match is `unmatched`, several are `ambiguous`; neither syncs. A core folder sets the file's `emulator`. Detail: `docs/SYNC_STRATEGY.md` section 4.

## Testing

Run `pytest test -m "not live"` offline (a bare `pytest` also collects `worktrees/`). Tests drive the real `SyncOrchestrator`, `TwoWaySync` and a real SQLite `Store` in `tmp_path` against a fake RomM, so assert on files, RomM calls and DB rows.

- `test/conftest.py`: `sync_env` (sync folders), `fake_romm` and `romm` (fake RomM HTTP, per-file API), `snapshot_romm` (fake 5.5 snapshots and channels, `romm.channels`, `move_channel`), `engine`, `conflicts`, helpers such as `write_save` and `open_conflict`. `retry_sleeps` replaces fetch-retry waits. Reuse these before writing a new fake.
- Snapshot tests are in `test/test_snapshots.py`, Peanuts Native in `test/test_external_emu_sync.py`, the web UI API in `test/test_webui_api.py`.
- **A new transfer path needs a second-pass test that asserts nothing moves** (see the `the snapshot as RomM's side` region in `test/test_snapshots.py`), and a baseline assertion.
- Fakes can drift from RomM. When touching RomM API calls, run the live tests too.

**Live tests** (`-m live`, `test/test_live_romm.py`, `test/test_live_snapshots.py`) hit the throwaway RomM `testadmin` account, so creating channels, saves and snapshots is fine. They read `.env.test` in the repo root (gitignored with `.env.test*`; never the real `.env`) or the same variables from the environment:

```
ROMM_URL=...  ROMM_AUTH_TYPE=api  ROMM_API_TOKEN=...
SYNCTHING_URL=...  SYNCTHING_API_KEY=...   # optional, for the Syncthing test
```

Without credentials they skip. CI writes `.env.test` from the `ROMM_TEST_URL` and `ROMM_TEST_API_TOKEN` secrets and runs both suites. Tests clean up their own channels and saves, but a run killed mid-test leaves rows behind that make the next run fail (a flat `.state2` already in RomM means nothing new is pushed); delete them from the test account. Tests must not patch the global `time.sleep`: the live round-trip tests rely on it. This host's DNS to the RomM test instance sometimes flakes; rerun once it resolves.

Manual test instance: @docs/private/TESTING_SETUP.md
