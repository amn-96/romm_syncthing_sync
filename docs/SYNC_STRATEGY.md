# Sync Strategy

This doc details how romm_syncthing_sync matches save data between sources and identifies conflicts. My guiding principle when designing the sync process was 'automate it if it's safe, give you the choice if it isn't'. Conflict detection is conservative and may need action more frequently, but in return there's less risk of losing data. I may re-evaluate this as I use my own work more and more, but so far I have been happy with the balance as it is.

Detailed setup is in the [configuration guide](../CONFIGURATION_GUIDE.md), the UI is in the [web UI walkthrough](WEBUI.md), and the history tables are in [SYNC_DB.md](SYNC_DB.md).

Terms:
- **Local**: a file in the sync folder, the one Syncthing shares between your devices.
- **RomM**: the copy of that file stored in RomM.
- **Two-way**: the default mode. Files are pushed to RomM and pulled back.
- **Push-only**: `PUSH_ONLY=true`, or any sync folder is not writable (for example mounted `:ro`). Files are only pushed. See [Push-only and force push](#push-only-and-force-push).

## Sync support

| Source | Layout in the sync folder | Pushes to RomM | Pulls from RomM | Snapshots |
|---|---|---|---|---|
| RetroArch and other frontends that follow the [recommended layout](../CONFIGURATION_GUIDE.md#sorting-by-core-and-content-directory) | saves flat per platform, states in per-core folders | yes | yes | yes |
| Peanuts Native (Switch), via `STANDALONE_EMU_SYNC_FOLDER` | save folders per title ID, zipped by Sigil into a staging folder | yes | **no** | yes |
| ARMSX2 (PS2), via `STANDALONE_EMU_SYNC_FOLDER` | shared memory cards, split per game by Sigil, and state files, copied into a staging folder | yes | **no** | yes |

Peanuts Native is push-only for now: RomM has no official save support or in-browser play for it, so nothing in RomM changes those saves, and romm_sync never writes to the emulator's folder. If something uploads to its snapshot channel in RomM, the game is flagged in Needs you like any other moved channel, but RomM's side is never taken; keep the sync folder's. See [standalone emulators](STANDALONE_EMULATOR_SUPPORT.md).

ARMSX2 is push-only too, and handles RomM-side changes the same way.

## 1. Baseline

The baseline is the last content of a file that both sides were known to agree on. It is set when:

- a local file is pushed to RomM (on its own or in a snapshot, section 8), or a RomM file is pulled into the sync folder;
- both sides are found byte-identical (a `match`);
- you resolve a conflict in the web UI by choosing a side.

Everything else is judged against it. A side is "changed" when its content (md5) differs from the baseline, so clock drift and odd file dates do not matter.

A file has no baseline on a new install, after the history is deleted, or when RomM re-creates a ROM with a new id. With no baseline nothing is assumed: identical files become a `match`, different files are listed under Needs you as **Differs, no sync history**. This is deliberately conservative: you may be asked about more files in exchange for a lower chance of overwriting a save you wanted.

## 2. Sync overview

Each run, every local file is paired with its RomM file (section 4) and both are compared with the baseline:

| Local changed | RomM changed | Result |
|---|---|---|
| no | no | Nothing to do |
| yes | no | **Push** to RomM |
| no | yes | **Pull** into the sync folder. The local file was unchanged, so no local change is overwritten |
| yes | yes | **Conflict**: left untouched until you pick a side |
| differs, no baseline | | **Differs, no sync history**: left untouched until you pick a side |
| identical on both sides | | Nothing to do; recorded as the new baseline |
| exists on one side only | | Local-only is pushed. RomM-only is pulled, with a few exceptions (section 5) |

Files that need a decision are left untouched (not pushed, not pulled) and listed under **Needs you** (section 3) until you resolve them.

In two-way mode, romm_sync automates what is safe and asks you about the rest:

- **A newer date is not assumed to be the right version.** When both sides changed, you decide, so a file you wanted is not overwritten just because the other copy is newer. Pushes have no modified-time check either: a changed file is uploaded even if its date is older than RomM's.
- **A RomM-only file is not downloaded over a different file.** If the path is taken, the file is not downloaded and you are asked.
- **Backups when you resolve.** A pull overwrites without a backup because the local file was unchanged. When you resolve something, the copy being replaced is saved to `DATA_DIR/backups` first. Force push is the exception (see [Push-only and force push](#push-only-and-force-push)).

### Devices in RomM

With `SYNCTHING_URL` set, each upload is credited to the Syncthing device that last changed the file, registered in RomM under its Syncthing name (platform `syncthing`, hostname = Syncthing device ID). A snapshot takes one device, so it goes to whoever changed its newest file. Without Syncthing, or when it can't tell who changed a file, the upload is credited to a device named `romm_sync`.

### How Syncthing conflicts are found

Separately from the above, Syncthing keeps the loser of an edit made on two devices as `Game.sync-conflict-<date>-<time>-<device id>.srm` ([Syncthing docs](https://docs.syncthing.net/users/syncing.html#conflicting-changes)). romm_sync finds these by file name and lists them next to the original. The copies are not uploaded on their own; one reaches RomM only if you choose it, after which it syncs like any other change. See [Syncthing conflict copy](#syncthing-conflict-copy).

### Android stale-modified-time bug

On some Android devices (seen on a Retroid Pocket Duo and an Odin 3), a save state that RetroArch overwrites in place keeps reporting its *previous* modified time to other apps until the device reboots. Content and size update normally. Screenshots and `.srm` files are written as new files and are not affected. The cause is probably Android's storage layer caching file attributes, but it is not confirmed.

Syncthing on the device only rescans a file when its modified time, size or permissions change ([docs](https://docs.syncthing.net/users/syncing.html#scanning)), so:

- a state whose size changed still syncs, with new content under the old date;
- a state whose size stays the same never leaves the device until a reboot or another change;
- Syncthing picks a conflict's loser by older modified time, so such a device can lose a conflict with its newest save.

romm_sync detects changes by content and pushes a changed file whatever its date. Its hash cache is keyed on modified time, size and ctime (when the server's own kernel last changed the file, which programs cannot set directly), so a file Syncthing delivers with an old date is still rehashed.

romm_sync cannot fix a change that never leaves the device. If you notice old states not updating and you're using Android devices, this may be why. A reboot should get Syncthing to do its job.

### Events

Each push, pull, match, resolution and failed transfer is recorded in the history DB and shown in a game's history in the web UI. Only some set a baseline.

| Event | Meaning | Sets baseline |
|---|---|---|
| `push` | Local file uploaded to RomM, on its own or in a snapshot | yes |
| `pull` | RomM file written to the sync folder, including by Keep RomM's on a snapshot conflict | yes |
| `match` | Both sides found identical with no baseline | yes |
| `resolve_local` / `resolve_romm` | You picked a side in the web UI | yes |
| `conflict` | A file newly became a conflict | no |
| `romm_echo` | A RomM-only file matched a local file byte for byte, so it was not downloaded (section 5) | no |
| `delete_romm` | You deleted a RomM-only file in the web UI (backed up first) | no |

Failed transfers are recorded as failed and never set a baseline.

## 3. Needs you

Everything romm_sync will not decide on its own is listed here, one card per game. Labels match the web UI.

| Label | Why it is listed | What you can do |
|---|---|---|
| **Conflict** | Changed locally and in RomM since the baseline | Keep local copy, or Keep RomM copy |
| **Differs, no sync history** | Both sides exist, content differs, no baseline | Keep local copy, or Keep RomM copy |
| **RomM files not downloaded** | A RomM-only file that cannot be placed | Add to Local, or Delete from RomM |
| **Syncthing conflict copy** | Syncthing kept two versions | Use this copy, Discard, or Keep current copy |
| **Not synced: N RomM matches** | The local game name matches several RomM games | Remove the duplicate in RomM |

Informational only: **Unmatched games** (no RomM game with that file name; check `platform_mapping.yaml` and the ROM's file name), **orphaned history** (the ROM was removed or re-added in RomM and got a new id), and **flat + core duplicate** (section 4).

### Conflict and Differs, no sync history

- **Keep local copy** backs up RomM's version, then uploads the local file.
- **Keep RomM copy** backs up the local file, then replaces it with RomM's. Not available in push-only.

Either choice becomes the new baseline. After an upgrade from a version with no history, many files may show as Differs once; there is no bulk action yet.

### RomM files not downloaded

A RomM-only file is listed here when it cannot be downloaded:

- `No <core> core folder in <platform>`: the file has an emulator but there is no matching core folder.
- `<path> already exists and is a different save`: the destination is taken by a different file. Often an older Grout upload whose cleaned-up name matches your current save.

**Add to Local** downloads it flat into the platform folder (**Content Dir Only**) or into a core folder (**Content Dir + Core**, created if needed). A choice is disabled when its destination exists. **Delete from RomM** removes the file from RomM after backing it up. romm_sync only deletes in RomM when you ask it to (here, or by deleting a file in a Library Structure fix) or when a fix re-files a save under its core. It needs a token with `assets.write`. Use it for a copy the sync folder has moved past.

### Syncthing conflict copy

Listed when the original file still exists, with the current file first and copies below, ordered by the time in the copy's name (when Syncthing made it). Each shows its size, md5, and whether it holds the content last synced with RomM. Modified times are not shown or used, because of the Android bug above.

- **Use this copy**: the current file is backed up, then replaced by the copy.
- **Discard**: the copy is backed up, then deleted.
- **Keep current copy**: discards every copy listed for the file.

These actions write no history event; the backup is the only record. The Syncthing integration is tested on one setup only, so check that what the UI shows makes sense before acting.

### Backups

Discarded copies go to `DATA_DIR/backups`, outside the sync folders so Syncthing does not spread them, named `{UTC YYYYMMDD-HHMMSS}_{rom_id}_{md5[:8]}_{file name}` (rom id `0` for Syncthing copies). Identical content is stored once. Backups older than `LOG_DB_RETENTION_DAYS` (default 90) are removed daily; "Prune backups" in the UI removes them all.

## 4. Matching

**Platform.** The platform folder name is looked up (case-insensitive) in `platform_mapping.yaml`, which maps a RomM platform slug to a list of folder names. An unmapped folder must equal the RomM slug. See [Platform mapping](../CONFIGURATION_GUIDE.md#platform-mapping).

**Game.** The file name without its extension, minus a web-player timestamp (`Game [2025-08-08 00-06-19-138].srm` is `Game`) and a ROM extension some cores keep (`Game.gba.sav` is `Game`). A game's saves, states (`.state`, `.state1`, `.state.auto`, melonDS `.ml1`) and `.state.png` screenshots with the same name belong together. The name must equal the RomM game's `fs_name`, with or without extension, case-sensitive. It is not the display name: "Castlevania: Symphony of the Night" is matched by its file name "Castlevania - Symphony of the Night (USA)".

| Outcome | What happens |
|---|---|
| No match | Warning in the log, game skipped (listed under Unmatched games) |
| One match | The game syncs |
| Several matches (for example `Foo.zip` and `Foo.nes`) | Not synced until the duplicate is removed in RomM; listed as **Not synced: N RomM matches** |

**Emulator on RomM rows.** RomM stores an optional emulator (core) on saves as well as states. This app sets it from the folder a file sits in: a core folder gives its core, a flat file gives none. With the recommended layout, saves are therefore pushed with no emulator. Other RomM clients set their own: Grout tags saves with the MinUI pak (`GBA`, `SFC`), and RomM's web player with its core.

**Which RomM row a file pairs with:**

| File | Pairs with |
|---|---|
| Save in a core folder (`GBA/mGBA/Game.srm`) | The RomM save with the same file name and emulator (`mgba`) |
| Flat save (`GBA/Game.srm`) | The RomM save with the same file name and any emulator, preferring none |
| State, anywhere | The RomM state with the same file name. Pushing from a core folder sets the state's emulator to that core |

States are tracked by file name, so `Game.state` and `Game.state1` are separate. If the same file name exists in several folders of a platform (flat and core, or two cores), only the newest copy is synced; flat-plus-core duplicates are flagged in the UI.

**Core folders.** A subfolder of a platform folder is a core folder if its name resolves to a core id: a core known to RomM's web player (EmulatorJS), a built-in RetroArch folder name such as `Beetle PCE Fast` (aliases are in `src/shared/cores.py`), or one you add under `cores:` in `platform_mapping.yaml`. Case and punctuation are ignored (`mGBA` is `mgba`). The folder name becomes the save's emulator in RomM. Other subfolders are skipped with a warning, and dot-folders (`.stversions`, `.stfolder`) silently.

Recommended: saves flat per platform, states in core folders (states only load in the core that wrote them). A RomM save that arrives with an emulator and no matching core folder waits under Needs you, where **Add to Local** puts it flat or in a core folder. The exception is the first fill of an empty library from the setup wizard: there every RomM file goes where the picked layout puts it, and core folders are created as needed. A file with no emulator always lands flat.

### Two folders for one platform

Two platform folders can feed the same RomM platform (`megadrive` and `genesis` both feed `genesis`). Their same-named files then pair with one RomM file and share one baseline, so only one folder should hold them. Needs You lists such folders under **Library Structure**. While a same-named file differs between them, its game is not synced; keep one copy under Needs You. A folder named for the RomM platform (`genesis`) takes priority: RomM-only files download there, and Consolidate merges only into it.

A folder feeds the RomM platforms its games are matched to; a folder with no matched games counts for the platform the mapping gives it (section 4). So `mame/` and `fbneo/` with games on separate RomM platforms are not listed, while the same folders over an unsorted `arcade` library are. A folder name counts once across the saves and states roots, and empty folders don't count. **Dismiss** hides a note for that set of folders until you reset UI messages; a different set of folders is listed again.

**Consolidate** moves everything in the other folders into the one you keep, in both roots, keeping relative paths; a core folder goes into the kept folder's folder for the same core, however it is spelled. It previews every file and does nothing until you confirm.

**This is the one exception to "never newer-wins".** Where a file exists in more than one of the folders, the copy with the newest modification time takes the path and every other copy goes to the backup folder first. A state's screenshot follows its state. Modification times can be wrong (the [Android stale-modified-time bug](#android-stale-modified-time-bug) makes a newer save look older), which is why the preview marks what gets replaced and the losing copies are kept for `LOG_DB_RETENTION_DAYS`.

History is keyed by file name and core, not by platform folder, so moved files keep their baselines and nothing is transferred for them. A full sync runs afterwards. Where the winning copy differs from the baseline it is pushed, or listed as a conflict if RomM changed too.

It is refused when:

- push-only mode is on;
- a folder involved holds a Syncthing conflict copy listed under Needs You, or a symbolic link;
- a game in a folder being emptied is matched to a RomM platform the kept folder doesn't search (the folder-name fallback in section 4, for example `fbneo/` games on RomM's `fbneo` platform when keeping `mame/`);
- a share has to move and a device on it has no working Syncthing URL and API key, or another share already sits on the kept folder;
- it can't ask Syncthing and a folder being emptied has a `.stfolder` marker.

**Syncthing.** A move inside a share is a delete plus a create to every device on it, so a share on an emptied folder moves with the files: romm_sync removes it on the server and on each device (it asks for each device's Syncthing URL and API key), moves the files, then adds it back under the same id on the kept folder. The device's own folder doesn't change. Removing a folder drops its index, so nothing reads as deleted; a device's older copy of a replaced file can come back as a conflict copy. A share covering a whole sync root (the wizard's 1:1 profiles) passes the move on to its devices, and the confirmation says so. RetroArch sorting by content directory looks for saves under the ROM folder's name, so a device whose ROM folder is still `megadrive` no longer sees them and will create `saves/megadrive/` again with new saves: rename that ROM folder to match the one you kept. A device that is offline during the move and has newer changes can bring the old path back as well; the folder is then flagged again. Without `SYNCTHING_URL` and `SYNCTHING_API_KEY`, or when the roots can't be found in Syncthing, romm_sync can't check the shares and the confirmation says so.

**By hand:** move the files into one folder in both roots, keeping core subfolders, delete the others, and point any share or device at the folder you kept.

## 5. Files that exist only in RomM

RomM clients (the web player, Grout, Argosy) upload their own copies of saves, each as a separate RomM file such as `Game [2026-11-14_23-06-16].srm`. These look RomM-only even when Syncthing already has the same save. For each one, in order:

1. **Echo.** If its bytes match any local save (or state) of the same game, whatever the name or folder, it is not downloaded. The sync-folder copy stays, and the UI notes "RomM client copy of a synced file, kept the Syncthing copy". Content decides, not name or time: RomM's `updated_at` is the upload time, so a date cannot tell an echo from a newer save. RomM's copy is left in RomM.
2. **Placement.** Otherwise it is downloaded to a path chosen by the emulator RomM has on it:
   - a **MinUI tag** (`GBA`, as Grout sets): flat into the platform folder with the timestamp stripped, because MinArch cannot read timestamped names;
   - a **core**: into that core's folder, timestamp kept. The core folder must already exist, or the file is not downloaded and is listed under Needs you;
   - **no emulator**: flat, name unchanged.
3. **Existing path.** Identical content: nothing happens. Different content: the existing file is not overwritten, and the RomM file is listed as `already exists and is a different save`.

RomM prunes each client's uploads per slot (about 10 timestamped copies per save and client; the server limit is `MAX_SAVES_PER_SLOT`), so a RomM copy waiting for your decision can disappear on its own. romm_sync uploads without a slot, so its own uploads keep one plain file name and are overwritten in place.

## 6. States

RomM gives states no content hash. To compare one, romm_sync uses a hash it recorded earlier for the same RomM `updated_at`, and otherwise downloads the state once to hash it. So the first sync after an upgrade, or on a fresh install against many RomM states, is slow; after that nothing is downloaded for unchanged states.

Pushing a state also uploads its `.state.png` screenshot if present. A change to the screenshot alone does not trigger a push, and pulled states get no screenshot, so RetroArch shows no thumbnail for them. A state's slot is read from its extension (`.state` is 0, `.state3` is 3, `.state.auto` is -1), but states are paired by file name, not slot.

## 7. When syncs run

| Trigger | When | What it does |
|---|---|---|
| Startup | On start, once saves have been unchanged for 10 s (`FULL_INITIAL_SYNC`: `true` default, `false`, or `force`) | Pull pass, then push pass, over all games |
| Watch (`SYNC_MODE=watch`, default) | After files in a sync folder stop changing for `WATCHDOG_DELAY_SECONDS` (default 60) | Syncs only the affected games |
| Scheduled pull | Watch mode, two-way, every `PULL_INTERVAL_SECONDS` (default 1800) | Pull only. Catches RomM-side changes, which no file event can see. Skipped if RomM is unchanged, except every `FULL_PULL_INTERVAL_HOURS` (default 24) |
| Periodic (`SYNC_MODE=periodic`, deprecated) | Every `SYNC_INTERVAL_SECONDS` (default 1800) | A full sync |
| Web UI | Rebuild library, Pull | Full sync, pull pass |

A full sync pulls first so RomM-only files join the library before the push pass. One sync or UI action runs at a time; the rest wait. Syncthing's temp and conflict files, hidden files and files outside a platform or core folder are ignored. When romm_sync writes a file itself, the resulting file event is ignored, so a pull does not trigger a push.

## 8. Snapshots

With `ROMM_SNAPSHOTS=true` and RomM 5.5 or later, romm_sync pushes each game's save and every core's state slots to RomM together, as one snapshot. Snapshots go to a RomM channel of their own, named by `ROMM_SYNC_CHANNEL_NAME` ("RomM-Syncthing-Sync" by default), that romm_sync alone writes to by design, so Grout's and the web player's saves don't mix in. RomM doesn't enforce that: any client of the same user can push to a channel if it names it, so romm_sync checks (see **Conflicts**).

Left unset, `ROMM_SNAPSHOTS` is off for a new install. An install whose games already have snapshot channels (builds of main turned snapshots on by default before any release did) keeps them on and says so in the log.

- **When.** Every sync pass that changed a game's save or states pushes a new snapshot.
- **Moving over.** There is no separate migration. The first sync with snapshots on gives every game that can have one a channel and a first snapshot of its current files, even games you haven't played since. Nothing in the sync folders changes. The per-file saves and states already in RomM stay there; romm_sync hides them and stops updating them, so in RomM they show the content of the last file-by-file push. In the web UI a stack icon (tooltip "RomM Snapshot") marks the files a snapshot holds.
- **History.** RomM keeps the last few per game (`SNAPSHOT_RETENTION` in RomM, 10 by default) and prunes the oldest. To browse or restore one, open the game in RomM and its channel. Syncthing, not RomM, moves files between devices.
- **RomM's side.** Once a game has a snapshot, its latest snapshot is RomM's copy of every file it covers: the web UI shows the snapshot's time and hash, the history logs each file a snapshot push changed as a `push`, and that sets its baseline. The per-file RomM rows the snapshot replaced are hidden and never pulled, since they stopped changing at the last file-by-file push.
- **Layout.** Snapshots cover the whole game only with the [recommended layout](CONFIGURATION_GUIDE.md#sorting-by-core-and-content-directory): saves flat per platform, states in per-core folders. States kept directly in a platform folder, copies a RomM client saved under a timestamped name (`Game [2025-08-08 00-06-20-864].state`), and every file of a game with more than one save file still sync file by file.
- **A second save file.** A game already on snapshots that gains another save file (often a second emulator saving `.sav` beside `.srm`) never goes back to file-by-file sync, which would pull the stale per-file copies. The snapshot keeps the save it held, the new one syncs file by file, and the game shows up in Needs you to keep one or both. If romm_sync has no record of which save the snapshot holds, the game doesn't sync until you keep one. If RomM stops reporting snapshot support (a downgrade below 5.5), games already on snapshots stop syncing, with a warning, for the same reason.
- **Conflicts.** romm_sync looks for channels something else wrote to on every scheduled pull and full sync, with one request for all of them, not only when it has a push to make. A game whose sync folder hasn't changed since its last snapshot takes RomM's (the files it replaces are backed up), the same as a RomM-only change in per-file sync. If the sync folder changed too, or in push-only mode, snapshots for that game stop and the game shows up in Needs you. Choose "Keep sync folder" to push the sync folder's files on top of RomM's, or "Keep RomM's" to write RomM's snapshot into the sync folder (the files it replaces are backed up; you can also delete local files RomM's snapshot doesn't have, which go to the backup folder too).
- **Finding the channel.** romm_sync pushes to the channel you already have for the game: the one it stored, else your own channel on that ROM file whose label is `ROMM_SYNC_CHANNEL_NAME` (any case). If several share the label, the one with the newest current snapshot wins, as in Argosy. Only when there is none does it create a channel, with an ID it derives from your user, the ROM file and its SHA-1. So giving the name of a channel Argosy or the web player already uses on a game shares that channel instead of making a second one. A found channel that already holds other content is a conflict (below), never overwritten. Grout syncs through RomM's older slot API, not channels, so it reaches a channel only through RomM's own slot mapping.
- **The name only picks a channel.** romm_sync never renames a channel. `ROMM_SYNC_CHANNEL_NAME` is the label a new channel is created with and the label it looks for when a game has no channel of ours yet. A game that already has one keeps using it, whatever the name is now, and a channel you rename in RomM is still used.
- **Before every push**, romm_sync reads the channel's current snapshot. If something else moved it, nothing is pushed and the game becomes a conflict (above). A push on top of an out-of-date current would make RomM keep it as a "branch" in the channel, which stays there until RomM's 30-day cleanup.
- **Turning snapshots off again** is not supported: with games already on snapshots, `ROMM_SNAPSHOTS=false` stops romm_sync at startup. Per-file sync would compare against the old per-file saves and states still in RomM. They are older than the last sync, so a file you haven't changed since would count as changed in RomM and **its old content would be pulled over the sync folder copy**, without a prompt.

## Push-only and force push

**Push-only** never writes, creates, renames or deletes anything in a sync folder: no pulls, no RomM-only downloads, no Keep RomM copy, Add to Local, or Syncthing copy actions. It still uploads to RomM, and decides by content like two-way mode (section 2): a file whose content changed locally is pushed, and an unchanged file is left alone whatever its date. Because it cannot pull, **any** change on the RomM side (a save from the web player, another device) holds that one file as a **Conflict**, even when the local copy did not change. Other files keep syncing, and snapshots keep pushing. Settle it with **Keep local copy**, which overwrites RomM (the old RomM copy is backed up first), or copy RomM's file into the sync folder yourself and re-baseline.

**`FORCE_PUSH_SYNC=true`** (and `FULL_INITIAL_SYNC=force` for startup only) uploads every matched local file and overwrites RomM, including would-be conflicts. RomM's overwritten copy is not backed up. Leave it off unless the sync folders should be authoritative.

## Why did my file ...?

| Symptom | Likely cause |
|---|---|
| Not pushed, game not listed | Platform folder not mapped, or the file name does not equal the ROM's file name. Look for "Could not match" in the log |
| Not pushed, shows Conflict or Differs | Changed on both sides, or first time seen with differing content (section 2) |
| Not pushed, status looks fine (two-way) | The new content never reached the server: the device's Syncthing missed it (same size, stale date). Reboot the device or rescan its folder |
| Overwritten by an older-looking local file | Force push, or Keep local copy |
| Pulled and replaced my local file | Only RomM changed; the local file matched the baseline |
| RomM save with a timestamp not downloaded | It is an echo of a file you already have (section 5). Check the game's history for `romm_echo` |
| RomM save not downloaded | No core folder for its emulator, or the path is taken by a different file (section 3) |
| RomM save never appears locally | The above, a not-synced ambiguous name, or push-only |
| History vanished after a RomM re-scan | RomM assigned a new ROM id; the old rows are orphaned history |
| First sync after upgrade is slow | States are hashed by downloading them once (section 6) |
| Deleted a file and it came back | Deletions are not synced; a missing file is pulled or re-pushed from the other side |

The web UI can overwrite saves. Set `WEBUI_USERNAME`, `WEBUI_PASSWORD` and `WEBUI_API_KEY` (see [WEBUI.md](WEBUI.md)) before exposing it beyond your LAN.
