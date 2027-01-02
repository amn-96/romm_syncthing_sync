# Changelog

## [3.3.0] - 2027-01-02
- Adds support for the ARMSX2 standalone emulator.
- Packages standalone emulator saves with [Sigil](https://github.com/rommapp/argosy-sigil), RomM's own save library, so they match RomM's first-party integrations.
- Refactors the romm_sync API to consolidate code to one truth source and registry linking sync logic to conflict detection to resolution end to end as it should've been. **This is technically a breaking API change** if you used these agentically. It improves agentic/programmatic conflict management.

### Added
- **ARMSX2 (PS2)** memory card saves and save states back up to RomM, one card per game. Push-only. See [STANDALONE_EMULATOR_SUPPORT.md](docs/STANDALONE_EMULATOR_SUPPORT.md#armsx2-playstation-2).
- **Now uses Sigil's logic** to pack Standalone Emulator saves. Currently, this applies to Peanuts Native and ARMSX2 saves. Each Peanuts Native game uploads once more after upgrading.
- **One API for Needs You:** Full programmatic/agentic conflict resolution (enabled by the corrected API structure). `GET /api/issues` lists every issue with its choices, `POST /api/issues/resolve` settles one, and a generated `/llms.txt` guides agents. ROM identifier filters work after the first full sync. See [WEBUI.md](docs/WEBUI.md#6-status-api).

### Changed
- **Breaking (API):** `/api/issues` replaces the separate resolve routes and the matching `/api/state` lists, and `/api/games` rejects unknown filters. See [the replacements](docs/WEBUI.md#removed-routes).
  - I noticed on looking over all the new frontend APIs that the UI and the API were listing conflicts differently, and that the UI workflows for each conflict type were scattered and unlinked. This cleans things up and I added many more comprehensive tests that should come in handy.
- **Choices that can't be made are greyed out with the reason**, and a choice made on an out-of-date page is refused.
- **Full syncs** read RomM's saves and states in bulk and retry a failed read (faster full syncs).
- **RomM 5.5 or later is now recommended.** An older version is marked in the maintenance menu.

### Fixed
- **Watch mode** picks up files Syncthing delivers, including brand-new saves, and no longer skips Peanuts Native saves when `WATCHDOG_DELAY_SECONDS` is under 30.
- **The first sync** now waits until saves have been unchanged for 10 seconds, so half-written files aren't uploaded.
- **Peanuts Native** device saves (`<title ID>_device/`) are synced as per Sigil's logic (big s/o to the RomM team for testing many more edge cases than I could!), and "Keep RomM" is refused rather than undone by the next sync.
- **"Keep sync folder"** is refused while the sync folders are empty, instead of uploading an empty snapshot.

## [3.2.0] - 2026-12-26
Fixes arcade matching on RomM 5.5 and duplicates that kept coming back. No migration needed.

### Added
- **Replace RomM's copies** (game history) backs up RomM's saves and states and replaces them with the sync folder's. Not offered for games on snapshots.
- **Consolidate** merges two folders that feed one RomM platform (`megadrive` into `genesis`), Syncthing shares included. See [SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md#two-folders-for-one-platform).

### Changed
- **RomM 5.5 arcade platforms:** `mame`, `fbneo` and `fba` are now separate, and `cps1`-`cps3` fold into `arcade`. Games in those folders may change platform.
- **`platform_mapping.yaml` is built in.** Your file only needs your own additions; old full copies keep working.
- **Library fix popups** are rebuilt for phones, and Library Structure folds away.
- **Tablets** get the same background blur as desktop.

### Fixed
- **Removed duplicates and unmatched files** are now removed from RomM too, so they stay gone.
- Arcade folders match again on RomM 5.5, and `ROMM_API_LIMIT` is automatically capped to 1000, matching RomM 5.5.
- The overview names the right device and shows one sync time for files in sync.
- On phones, the page no longer scrolls behind the Maintenance menu, and it and Tools sit flush with the bottom bar.

### Docs
- Run romm_sync as the same user as Syncthing; the configuration guide explains why.

## [3.1.1] - 2026-12-24
RomM 5.5+ snapshot channels now cope with other devices writing to them, and the sync overview fits a phone screen. No migration needed.

### Fixed
- **Changes from other clients are picked up, and no branches are left in RomM.** Every scheduled pull and full sync checks for them, and so does every push: an unchanged sync folder takes RomM's snapshot (backing up what it replaces), otherwise the game goes to Needs You. Peanuts Native games are only flagged, since their saves are push-only.
- **The right channel is used and never renamed.** romm_sync keeps its stored channel, else takes yours labelled `ROMM_SYNC_CHANNEL_NAME` (newest snapshot wins), else creates one; a channel deleted in RomM or a stray file on the ROM no longer derails this.
- **Games held only by a snapshot no longer show `0/1` in the RomM column** after a failed fetch. Fetches are retried, and games still unread keep their earlier rows.
- **The sync overview fits a phone screen.** Each game's counts sit under its name, labelled once the game is open.

### Docs
- [SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md) has a sync support table and no longer says a channel has one writer. `/llms.txt` covers snapshot conflicts.

## [3.1.0] - 2026-12-19
No migration needed. Off unless `STANDALONE_EMU_SYNC_FOLDER` is set.

### Added
- **Switch saves from Peanuts Native** (push-only). Each game's save folder is zipped and pushed to RomM as a save tagged `PeanutsNative`, named after the game's ROM. RomM has no Switch emulator, so nothing is written back.
  - Set `STANDALONE_EMU_SYNC_FOLDER` to a folder of platform folders, like the sync folders. One named in the `switch` mapping (`switch`, `ns`, `peanuts_native`, ...) holds Peanuts' saves, one dir per title ID. Mounted at `/external_emu`.
  - A game is matched to its Switch ROM by the `[title ID]` tag in the ROM's file name, otherwise by game name from a bundled title list. It goes to the base game, not an update. Unmatched games show in Needs You.
  - A game still being written to is skipped until it settles. `.lock` and `.work` folders are ignored.
  - Title list: [Peanuts Native](https://github.com/igawa6/peanuts-native) (GPL-3.0-or-later), see [NOTICE](NOTICE). Update it with `scripts/refresh_switch_titles.py`.
  - A dismissable notice in Needs You explains the setup until `STANDALONE_EMU_SYNC_FOLDER` is set.

### Fixed
- Save names with a core's token before the extension now match their game: Dreamcast VMU slots (`Game.A1.bin`) and DOSBox Pure (`Game.pure.zip`). [Forgejo #98, Github #40]
- **Share Wizard repairs a half-finished setup on re-run.** A muOS share left paused without its ignore patterns gets them and is un-paused. A whole-root share missing the `/.romm-sync-*` ignore gets it, so anchor folders stop syncing to devices. Your own ignore patterns are kept, and a folder you paused with all patterns present stays paused. [Forgejo #96]

## [3.0.0] - 2026-12-12
No migration needed. Full notes: [docs/v3_release.md](docs/v3_release.md).

### Added
- **Syncthing Share Wizard** (Tools menu). Works out the Syncthing shares each handheld needs and creates them on the central Syncthing. With a device's own URL and API key, it accepts them on the device too.
  - Firmware: RetroArch 1:1, muOS RetroArch 1:1, muOS Pickles (saves only), MinUI / NextUI. Per-core firmware gets a core menu for each platform.
  - Empty library: **Get started** creates the platform folders and fills them from RomM. This is a pull only; nothing is uploaded.
  - Existing setups: keeps shares that fit, and lists overlapping shares for you to remove.
  - Finds the sync folders as Syncthing sees them, even across containers or machines, using hidden `.romm-sync-*` anchors.
  - Adds staggered versioning where a share has none: 30 days on the server, 14 on devices. Uses a folder group from `SYNCTHING_SYNC_FOLDER_GROUP`.
  - Needs `SYNCTHING_URL` and `SYNCTHING_API_KEY`, in `.env` (skips the Connect step) or typed in. Devices must already be paired. Never deletes files or changes RetroArch settings.
- **Tools menu** holding Open RomM, the Share Wizard, Pull changes from RomM and Prune backups.
- **Sync overview**: Group by (platform, status, none), Sort by (name, last synced), and a status/platform filter.
- **Library Structure** notes in Needs You for folders that don't follow the recommended layout.

### Changed
- Push-only mode holds files changed on RomM in Needs You instead of skipping them. A touched but unchanged file is no longer pushed.
- `SYNC_MODE=periodic` is deprecated; it shows a warning. Use `watch`.
- `SYNCTHING_EXPERIMENTAL_CONFIGURATOR_FLAG` is removed and can be deleted from `.env`.

### Fixed
- A failed RomM fetch no longer leads to a push against stale data, which could overwrite a newer save in RomM.
- RomM requests time out instead of hanging sync and the web UI.
- romm_sync recognises its own uploads, so pushes no longer trigger an extra pull pass.
- Watch mode no longer crashes after a start skipped because the sync folders were empty.

### Known issue
- Re-running the wizard doesn't repair a share setup cut off partway, for example by a device falling asleep. Planned for 3.0.1.

## [v2.7.1] - 2026-12-11
### Added
- Uploads are credited in RomM to the Syncthing device that last changed the file (needs `SYNCTHING_URL`). Without it, they go to a `romm_sync` device.
### Fixed
- RomM device registration is idempotent. Duplicates created earlier stay until you delete them.
- Conflicts are decided by the local history only; RomM's negotiate step is no longer used.
- The multiple-save picker shows last-synced times, not modified times. `.opts` files are no longer treated as saves.

## [v2.7.0] - 2026-12-09
### Added
- **RomM 5.5 snapshots**: each game syncs to its own channel (save plus every core's states), and RomM keeps the history. Set `ROMM_SNAPSHOTS=true`, plus `ROMM_SYNC_CHANNEL_NAME` and `SNAPSHOT_RETENTION`.
  - One-way: setting it back to false once games have channels stops the app from starting. Snapshots need the recommended layout; other games keep syncing file by file.
- **Web UI login** with `WEBUI_USERNAME`, `WEBUI_PASSWORD` and `WEBUI_API_KEY`. Set all three or none.
- Update alert, dismissable notices, and game artwork linking to RomM.
### Changed
- Uses RomM's state hashes, so fewer downloads just to compare. RomM 5.5 rejects `ROMM_PAGE_LIMIT` values above 1000.
### Fixed
- The health check no longer reports fresh installs as unhealthy.
- Failed RomM writes are recorded as failures, with RomM's reason.
- A brief Syncthing connection failure no longer aborts a sync. CSRF protection on POSTs.

## [v2.6.0] - 2026-12-05
### Changed
- One sync overview replaces the separate Syncthing and RomM dashboards: one row per game, with both sides, the last sync time and a status.
- Search (`/`) finds games, files and platforms, by any name in `platform_mapping.yaml`. Filters: All / Conflicts / One Side, plus platform chips.
- Recommended layout is now saves flat per platform and states per core.
- **Add to Local** names new core folders the way RetroArch does. Clearer logging.

## [v2.5.4] - 2026-12-02
### Changed
- Local changes are detected by content (md5 against the last sync), not modified time. Fixes Android devices that overwrite states but keep an old modified time.
- Syncthing conflict copies are ordered by the time in their name. Copies identical to the current file are labelled so, and every resolution is logged.
- RomM files that can't be downloaded show "Not downloaded" instead of "Held".

## [v2.5.2] - 2026-11-29
### Security
- Dependency floors raised to clear 36 pip-audit advisories (`watchdog` 4 → 7, plus `requests`, `fastapi`, `uvicorn` and others).
### Changed
- Quieter RomM polling: only the mapped platforms are read, and non-save files are ignored.

## [v2.5.1] - 2026-11-15
### Added
- Multi-arch Docker image (`linux/amd64` and `linux/arm64`).

## [v2.5.0] - 2026-11-15
### Added
- Read-only status API for scripts and agents: `/api/status`, `/api/games`, `/llms.txt`, plus a route listing at `/api`.
- Optional `cores:` section in `platform_mapping.yaml` for custom core folder names.
- **Delete from RomM** for held RomM copies (backed up first).
### Changed
- Core folders are matched against every libretro core name (fixes the Beetle cores, MAME 2003, Virtual Jaguar). Unknown folders log a warning instead of being skipped silently.
- Grout uploads (timestamped names) are recognised as copies of synced files.
- Docs list the minimum RomM API token scopes.

## [v2.4.1] - 2026-11-14
### Fixed
- Status icons in Last Synced are centred on desktop.

## [v2.4.0] - 2026-11-13
### Added
- Last Synced row, desktop header bar, status chips, sun/moon theme switch.

## [v2.3.1] - 2026-11-13
### Changed
- Mobile polish: locked background behind cards, 44px touch targets, safe-area padding. PWA / Home Screen icons.

## [v2.3.0] - 2026-11-13
### Changed
- The conflict view shows every file of a game, with unaffected files under "No Conflict". Syncthing conflict copies are grouped with their file.

## [v2.2.0] - 2026-11-13
### Added
- Per-file status cards, with the state screenshot, last sync time and status. New "8-bit Loop" app mark.
### Fixed
- State screenshots travel with their state and are never uploaded as saves. Platforms whose only icon in RomM is an `.ico` show it again.

## [v2.1.3] - 2026-11-12
### Fixed
- Mobile maintenance sheet: close button, no sideways scrolling, no scrolling behind the sheet.

## [v2.1.2] - 2026-11-12
### Added
- Server info panel (app and RomM versions, sync config), separate sync error counts, and a colored log.

## [v2.1.1] - 2026-11-11
- Docs: new screenshots only.

## [v2.1.0] - 2026-11-11
### Added
- Sticky action bar (bottom bar on mobile).
### Changed
- Much lighter web UI: gzip and ETag on `/api/state`, closed trees built only when opened, refreshes paused while the tab is hidden. About 8× fewer DOM nodes on a 1000-game library.
- Changes made by the sync or Syncthing can take up to 5 s to show.

## [v2.0.0] - 2026-11-11
### Added
- Pulls from RomM (two-way sync) and a web UI for sync management. Upgrade notes: [docs/v2_migration.md](docs/v2_migration.md).

## [v1.8.0] - 2026-11-09
### Fixed
- Watch mode: games first seen through a state file, names containing dots, and files outside platform folders.
- The same game name on two platforms stays two games. RomM matching is exact (`Tetris` ≠ `Tetris DX`).
- Changes made during a sync are no longer missed. The RomM library is fetched once at startup.
### Changed
- `SYNC_MODE` defaults to `watch`. Config validation follows `ROMM_AUTH_TYPE`.

## [v1.7.1] - 2026-11-09
### Fixed
- `tg16` maps to TurboGrafx-16.

## [v1.6.0] - 2026-11-09
### Fixed
- melonDS (`.mlN`) state slots parsed correctly.

## [v1.5.0] - 2026-11-09
### Added
- Supports RetroArch's sort-by-core folders; the core is sent to RomM as the emulator.

## [v1.4.1] - 2026-04-30
- Docs for API token auth.

## [v1.4.0] - 2026-04-30
### Added
- RomM API token (bearer) auth.

## [v1.3.0] - 2026-03-04
### Changed
- Dropped polars for plain dicts, halving memory use (about 100 MB to 50 MB).

## [v1.2.2] - 2026-03-02
- Docs.

## [v1.2.1] - 2026-02-26
### Fixed
- Docker image release workflow.

## [v1.2.0] - 2026-02-25
### Added
- Image published to ghcr.io.

## [v1.1.5] - 2026-02-16
### Fixed
- With multiple sync folders, one folder could overwrite another's game data, leaving files missing in RomM.

## [v1.1.0] - 2026-01-31
### Added
- State screenshots sync to RomM. New `FULL_INITIAL_SYNC` and `FORCE_PUSH_SYNC` options.
### Fixed
- polars error on RomM responses.
