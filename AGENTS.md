# romm_sync: notes for coding agents

Two-way sync between Syncthing folders of emulator saves/states and RomM. User-facing behaviour: `docs/SYNC_STRATEGY.md`. History DB schema: `docs/SYNC_DB.md`.

## The history DB is the sync engine's memory

Every file decision is a three-way compare in `TwoWaySync.verdict` (`src/two_way_sync.py`): the local md5, RomM's hash, and the file's **baseline**, its newest successful `push`/`pull`/`match`/`resolve_*` row in `sync_events` (`Store.baseline`). Local changed → push, RomM changed → pull, both → conflict, no baseline → differs.

So `sync_events` is not a log you can skip writing. Rules for any change:

- **Every path that moves content between a sync folder and RomM must write a baseline event** with what each side holds afterwards (`local_hash`, `romm_hash`, `romm_id`, `romm_updated_at`). Skip it and the next verdict runs against a stale baseline: false conflicts, or a pull of old content over a newer file.
- **Baselines are keyed by `(rom_id, kind, file_name, emulator)`, shared by every path.** Per-file sync and snapshot sync (`src/snapshots.py`) write the same keys, so for a given file exactly one RomM record may count as "RomM's side". For a game with a snapshot that is the snapshot (`SnapshotSync.use_as_romm_side`), and the per-file rows it superseded are dropped before any verdict, pull or library row.
- **`romm_hash` is what RomM reports holding, not what was sent.** RomM can keep a gb/gbc save whose clock bytes alone changed.
- A new transfer path needs a test that runs a second sync pass and asserts nothing moves (see the `the snapshot as RomM's side` region in `test/test_snapshots.py`).

## Working here

- Tests: `pytest -m "not live"` offline. `-m live` hits the RomM test user in `.env.test`; run it when touching RomM API calls.
- Deploy is CI on push to `main` (`.forgejo/workflows/cicd.yml`).
- Manual test instance: @docs/private/TESTING_SETUP.md
