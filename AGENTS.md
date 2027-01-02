# romm_sync: notes for coding agents

Syncs game saves and states between Syncthing folders and RomM. Behaviour: `docs/SYNC_STRATEGY.md`. History DB: `docs/SYNC_DB.md`. Settings: `CONFIGURATION_GUIDE.md`. Web UI and API: `docs/WEBUI.md`. Share wizard: `docs/SYNCTHING_SETUP.md`.

## Code map

All under `src/`, apart from `config.py` and the entry point `romm_sync.py`.

- `shared/`: small helpers with no knowledge of the rest.
- `library/`: the sync folders and RomM's side of them: scanning, matching, the RomM client and the history DB. A standalone emulator is a `StandaloneEmu` subclass in `library/external_emu/`.
- `syncthing/`: device names, share planning (`setup.py`) and moving shares.
- `sync/`: what happens to files: the engine, conflicts, snapshots, consolidation, the orchestrator.
- `sync/issues/`: each kind of "Needs you" issue, defined once. The page, `/api/issues` and `/llms.txt` all come from it.
- `webui/`, `webui_static/`: routes and pages (`setup.js` is the share wizard).

## Design rules

- **Conservative but reasonable.** Automate the happy path (one side changed: push or pull; identical: record a match). When anything is ambiguous (both changed, no history, a name matching several games, a channel RomM moved), change nothing and flag it under "Needs you". Never newer-wins; the one exception is folder consolidation, which the user confirms (`docs/SYNC_STRATEGY.md`).
- **A failed read changes nothing.** A pass that could not read RomM leaves the stored rows alone rather than record an empty RomM side.
- **Keep sync and bookkeeping apart.** Sync code moves files and decides what happens to them. Library code scans, matches and records. The web UI reads the store and calls into the sync code.
- **The history DB is the engine's memory.** Every path that moves content between a sync folder and RomM records a baseline of what each side holds afterwards.
- **One RomM record per file.** Exactly one counts as RomM's side; for a game with a snapshot, that is the snapshot.
- **A new transfer path needs a test** showing that a second pass moves nothing.
- **UI text is terse and actionable.** A notice says what changed, naming what is affected, and what to do, in one or two short sentences. Never cut a fact the reader needs to act; how-to goes in the docs. Don't reword existing copy unasked. Check every UI change in a phone-width screenshot.
- **Docs are concise.** Say what to do and what each setting affects. Edit only what changed; don't rewrite surrounding copy.

## Adding a resolution

1. **Server:** an `@option` method on the kind's class in `sync/issues/`, or a new `IssueKind` added to `KINDS`. The docstrings are the text agents read in `/llms.txt`. A kind with no option sets `manual_only`.
2. **Page:** its entry in `ISSUE_VIEWS` (`webui_static/issue_views.js`), with a button or a dialog choice for every option.
3. **Test:** a scenario per (kind, option) in `test/test_traceability.py`.

`test_traceability.py` fails on a missing view, button, scenario or docstring, and on a write route outside the registry (a route that settles nothing goes in `MAINTENANCE_ROUTES`). It needs Node 22.

## Testing

Test against a throwaway RomM server and account, never a real library.
