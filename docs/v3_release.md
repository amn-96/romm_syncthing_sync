# What's new in v3

v3 brings the **Syncthing Share Wizard**: romm_sync can now set up Syncthing for you instead of expecting an existing setup. No migration needed. Pull the new image and restart.

## Syncthing Share Wizard

Open it from **Tools** (the grid icon in the top bar). It works out which Syncthing shares each of your handhelds needs and creates them on your central Syncthing. Give it a device's own Syncthing URL and API key and it accepts the shares on the device too. It never deletes files or changes RetroArch's settings.

Where it helps:

- **Starting from scratch.** With empty sync folders, Needs You offers **Get started**: pick your platforms (from RomM, or ES-DE's folder names) and a layout, and saves and states already in RomM are downloaded into them. This is an ordinary pull and never uploads. The same steps then share the library with your devices.
- **Adding a device.** Pick the device and its firmware and the wizard lines each platform folder up with where that firmware keeps its saves and states. You don't have to match folders by hand anymore.
- **Tidying an existing setup.** It reads the shares you already have, keeps what fits, and points out shares that would give a device the same files twice. You choose which overlaps to remove.

### Supported firmware

| Firmware | Saves | States |
|---|---|---|
| RetroArch 1:1 (Android, Knulli, desktop) | Whole saves folder | Whole states folder |
| muOS RetroArch 1:1 | Whole saves folder | Whole states folder |
| muOS Pickles | One share per platform and picked core | Not synced |
| MinUI / NextUI | One share per platform (per pak core) | One share per platform and core |

- **RetroArch 1:1** has no fixed folder on the device. Enter RetroArch's saves and states folders and the wizard accepts the shares there, or leave them blank and accept on the device yourself.
- **Per-core firmware** (muOS Pickles, MinUI / NextUI) gets a core menu on each platform. Saves can be fed from another core's folder ("Saves from") without copying anything. States always stay with the core that wrote them.
- Nintendo DS on muOS goes to DraStic's folder. Platforms with no known device folder are created on the server but marked **Unconfirmed** and not accepted on the device.
- One shared saves-and-states folder (`ALL_SYNC_FOLDER`) only gets the 1:1 profiles.

### What else it does

- Finds your sync folders as Syncthing sees them, even when Syncthing runs in another container or on another machine with different mounts. It places a hidden `.romm-sync-*` anchor in each root and searches for it. Whole-root shares ignore the anchors.
- Turns on staggered versioning where a share has none: 30 days on the server, 14 days on a device (on by default, can be turned off per device).
- Puts its shares in a Syncthing folder group (`SYNCTHING_SYNC_FOLDER_GROUP`, Syncthing 2.1+).
- Adds Pickles' ignore patterns when it creates a muOS Pickles share on the device.
- Tests each device's connection before applying. Device and central API keys can be saved; a saved key is only ever sent to the URL it was saved for, and never back to the browser.
- With no devices paired yet, creates the shares for devices you add later.
- Reports devices that couldn't take their shares and stays open, so you can fix them and apply again. Central changes stay in place.

### What it needs

- **Syncthing's URL and API key** (Syncthing GUI, Actions, Settings). Put them in `.env` as `SYNCTHING_URL` and `SYNCTHING_API_KEY` and the wizard connects on open and goes straight to Devices. Otherwise type them in on Connect. The same two keys also show which device last changed each file in the web UI.
- **romm_sync must reach Syncthing's API** over the network, and Syncthing must have access to the same sync folders (any mount path).
- **Writable sync folders** for the anchors. In push-only mode, check the folder paths on Connect yourself.
- **Devices already paired** with the central Syncthing.
- **Optional, per device:** its Syncthing URL and API key, reachable from romm_sync. Without them you accept the shares on the device by hand.
- **Keep devices awake and on Wi-Fi** until Apply finishes.
- Syncthing on Linux or another Unix. A Windows Syncthing isn't searched; enter its folder paths by hand.

**Not yet tested:** muOS on a single SD card, and creating shares on a muOS device (paths confirmed on a two-card CubeXX only).

The full walkthrough with screenshots is in [Syncthing setup](SYNCTHING_SETUP.md).

## Web UI

- **Tools menu.** Open RomM, the Share Wizard, "Pull changes from RomM" and "Prune backups" now live under Tools. The cog next to it keeps server info and maintenance.
- **Sync overview rework.** Group by platform, status or none; sort by name or last synced, either direction. A filter beside the search box narrows to conflicts, one-side-only files, or chosen platforms. Clearer column headers.
- **Library Structure notes** in Needs You point out folders that don't follow the recommended layout. They are notes only; everything still syncs.
- Tooltips can hold links and stay open while hovered.
- The setup wizard fits Safari's screen on iPhone.

## Sync changes

- **Push-only holds RomM-side changes.** In push-only mode, a file changed on RomM shows up in Needs You instead of being skipped quietly. Keep local copy resolves it. A file only touched, with the same content, is no longer pushed. The push-only chip says why push-only is on (`PUSH_ONLY=true` or a read-only sync folder).
- **Periodic sync is deprecated.** `SYNC_MODE=periodic` still works but logs a warning and shows a card in Needs You. Switch to `SYNC_MODE=watch` (the default).

## Bug fixes

- A game whose RomM saves/states couldn't be fetched is skipped and reported, instead of pushing against stale RomM data (which could overwrite a newer save in RomM).
- Every RomM request has a timeout, so a stalled RomM no longer hangs sync and the web UI.
- A rejected RomM key reads "401 Unauthorized: RomM rejected the API key." instead of a generic error.
- romm_sync recognises its own uploads in RomM, ending an extra pull pass after every push.
- Watch mode no longer crashes when the initial sync is skipped because the sync folders were empty. The empty-folders card now suggests restarting Syncthing too, since a stale bind mount keeps it on old folders.
- Hidden folders in the sync roots are no longer logged as unmatched platforms.

## Upgrading

Nothing to change. Optional:

- Add `SYNCTHING_URL` and `SYNCTHING_API_KEY` to `.env` if you haven't, so the wizard connects on its own.
- Delete `SYNCTHING_EXPERIMENTAL_CONFIGURATOR_FLAG` from `.env` if you tried the wizard before v3. It does nothing now.
- Move off `SYNC_MODE=periodic`.

## Known issue

Re-running the wizard doesn't repair a share setup that was cut off partway, for example by a device going to sleep during Apply. Fix planned for 3.0.1.
