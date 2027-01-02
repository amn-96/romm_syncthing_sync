# Plugin Mechanics

Emulators with their own save layout sync from `STANDALONE_EMU_SYNC_FOLDER` (see the [configuration guide](../CONFIGURATION_GUIDE.md#standalone-emulators)). Each one is a plugin that turns its saves into files the ordinary sync understands.

| Folder | Holds | Syncthing |
|---|---|---|
| `SAVE_SYNC_FOLDER`, `STATE_SYNC_FOLDER` | saves and states | shared with your devices |
| `STANDALONE_EMU_SYNC_FOLDER` | emulators' own folders, only read | shared with your devices |
| `DATA_DIR/external_emu/<platform>/<emulator>/` | one staged file per save or state | server only |

## How it plugs in

1. A full sync or pull fetches the RomM library, then scans and matches the sync folders.
2. Each plugin stages its saves, picks each one's ROM and adds it to that game. Staged files nothing produces any more are removed.
3. From there they are compared and uploaded like any other save or state.

When files change (watch mode), only the saves built from them are restaged before they sync.

## Adding an emulator

Subclass `StandaloneEmu` in `src/library/external_emu/` and set `name` (staging folder and emulator tag in RomM) and `platform` (RomM platform slug). Folders are matched to the platform through [platform mapping](../CONFIGURATION_GUIDE.md#platform-mapping).

| Method | Does |
|---|---|
| `find_saves(platform_folder)` | Returns every save and state. The search is the plugin's own, at any depth |
| `find_rom(save, platform_roms)` | Picks the RomM ROM it belongs to |
| `unmatched_name(save)` | Optional: the name shown when no ROM matches |

`find_saves` returns subclasses of `SaveFile` or `SaveState`, each with:

- `source`: the file or folder the emulator wrote. A change inside it restages it; several saves can share one
- `game_id`: however the emulator identifies the game
- `suffix`: follows the ROM's name, e.g. `.zip` or `.state1`
- `prepare_upload(destination)`: writes the one file to upload

Override `sources(save)` when a save is built from more than one file or folder, and `shares_source(save)` when those also hold other saves.

When a save can't be built safely, raise `SaveBlocked` from `prepare_upload`: it shows under Needs you, and whatever was staged before stays. `hold()` lists anything else that couldn't be synced. Override `keeps(staged_file)` to spare staged files whose source couldn't be read.

Then add the class to `EMULATORS`, add its `name` to `src/shared/cores.py`, and add a section below.

Every file under `STANDALONE_EMU_SYNC_FOLDER` is watched, so have Syncthing ignore logs, caches and other files that aren't saves.

# Supported Standalone Emulators

## Peanuts Native (Nintendo Switch)

Platform folders in `STANDALONE_EMU_SYNC_FOLDER` are matched through the `switch` entry in [platform mapping](../CONFIGURATION_GUIDE.md#platform-mapping). Each game's title ID is matched to a Switch ROM in RomM by the `[title ID]` tag in the ROM's file name, otherwise by game name from a bundled title list sourced from Peanuts Native, preferring the base game over updates and DLC.

A game's account save (`<title ID>/`) and device save (`<title ID>_device/`) upload as one zip, packed by [Sigil](https://github.com/rommapp/argosy-sigil) so other Sigil-based clients can read it.

Saves only go from Peanuts Native to RomM; nothing is ever written to the emulator's folder. RomM can't edit these saves itself. If you replace one in RomM by hand, it never reaches the emulator:

- **Snapshots on:** an upload to the game's snapshot channel is flagged in Needs you.
- **Snapshots off:** a later sync overwrites it with the emulator's save, without a flag.

If a game also has an ordinary save in a sync folder, the web UI may not show the Peanuts save after that other save changes, until the next full sync or pull. Both files still sync.

### Setup

To set up Peanuts Native, the easiest way is to go to the global app settings ("X" by default) and hit "Add Folder" -> "Saves" and specify a folder of your choice. Peanuts Native will then ask you to approve provisioning the folder and will copy over all the save data from games that don't have a game-specific saves folder automatically. RomM-Syncthing-Sync only supports Peanuts Native's standard sorting scheme. Outside of that, reliable save uploads and tracking are not guaranteed.

## ARMSX2 (PlayStation 2)

> **Restoring is untested.** Saves are backed up to RomM, but importing one of its per-game cards back into ARMSX2 hasn't been tried. Keep your own copies of your memory cards.

### Setup

1. Set `STANDALONE_EMU_SYNC_FOLDER` in `.env`, uncomment its mount in `docker-compose.yml`, and run `docker compose up -d`.
2. ARMSX2 lets you choose its app data folder. Put it at `ps2/` inside the folder your device syncs to `STANDALONE_EMU_SYNC_FOLDER`. Any other setup works if the folder's contents end up directly in `STANDALONE_EMU_SYNC_FOLDER/ps2/`.
3. On the device, have Syncthing ignore what isn't needed (below).

The folder can also be named `armsx2` or `playstation2`. To use another name, add it under `ps2` in [platform mapping](../CONFIGURATION_GUIDE.md#platform-mapping). These are read:

| Path | Holds |
|---|---|
| `memcards/*.ps2` | memory cards, under any name. Folder memory cards are skipped |
| `sstates/*.p2s` | save states |

At least ignore these, which are often large. The patterns are for a Syncthing share of the whole standalone folder; drop `/ps2` if the share is the `ps2` folder itself.

```
/ps2/bios
/ps2/cache
/ps2/resources
/ps2/textures
```

Better, sync only the two folders that are read. Other files, such as logs, also set off syncs when they change.

```
!/ps2/memcards
!/ps2/sstates
/ps2/*
```

### What syncs

- **Saves.** Each game uploads as one `.ps2` card holding only its saves, packed by [Sigil](https://github.com/rommapp/argosy-sigil). Its time changes only when the game's own saves do.
- **States.** Slot N uploads as `.stateN`. The newer of the autosave and resume states uploads as `.state.auto`. Older autosaves (`.autosave.2.p2s`) and `.backup` files are left out. With snapshots on (`ROMM_SNAPSHOTS=true`), each emulator keeps its own state slots; a game that syncs file by file has one state per name in RomM, so a same-named state from another emulator competes and the newest is uploaded.
- **Matching.** A game matches the ROM whose title ID in RomM is its serial, otherwise the one ROM without a title ID that is named like it, by a title list bundled from PCSX2. Anything ambiguous is left unmatched.
- **Not synced, and listed under Needs you:** a save on more than two cards, a save that differs between two cards, and a damaged card.

Saves only go from ARMSX2 to RomM; nothing is ever written to the emulator's folder. Replacing one in RomM by hand behaves as for Peanuts Native.
