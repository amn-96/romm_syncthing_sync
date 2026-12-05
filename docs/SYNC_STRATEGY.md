# Sync Strategy

This doc details how romm_syncthing_sync matches save data between sources and identifies conflicts. My guiding principle when designing the sync process was 'automate it if it's safe, give you the choice if it isn't'. Conflict detection is conservative and may need action more frequently, but in return there's less risk of losing data. I may re-evaluate this as I use my own work more and more, but so far I have been happy with the balance as it is.

Detailed setup is in the [configuration guide](../CONFIGURATION_GUIDE.md), the UI is in the [web UI walkthrough](WEBUI.md), and the history tables are in [SYNC_DB.md](SYNC_DB.md).

Terms:
- **Local**: a file in the sync folder, the one Syncthing shares between your devices.
- **RomM**: the copy of that file stored in RomM.
- **Two-way**: the default mode. Files are pushed to RomM and pulled back.
- **Push-only**: `PUSH_ONLY=true`, or any sync folder is not writable (for example mounted `:ro`). Files are only pushed. See [Push-only and force push](#push-only-and-force-push).

## 1. Baseline

The baseline is the last content of a file that both sides were known to agree on. It is set when:

- a local file is pushed to RomM, or a RomM file is pulled into the sync folder;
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

### How RomM helps decide

For saves RomM holds in a slot, RomM's `/api/sync/negotiate` is also used to cross-check the baseline. A save is a **Conflict** when:

- RomM reports a conflict;
- the local file changed and RomM says the save should be downloaded;
- RomM's copy changed and RomM says the save should be uploaded.

If the request fails (RomM older than 5.x), a warning is logged and the baseline decides alone. States are not covered by negotiate and rely on the baseline alone (section 6).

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
| `push` | Local file uploaded to RomM | yes |
| `pull` | RomM file written to the sync folder | yes |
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

**Add to Local** downloads it flat into the platform folder (**Content Dir Only**) or into a core folder (**Content Dir + Core**, created if needed). A choice is disabled when its destination exists. **Delete from RomM** removes the file from RomM after backing it up, and is the only deletion romm_sync ever makes in RomM. It needs a token with `assets.write`. Use it for a copy the sync folder has moved past.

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

**Which RomM row a file pairs with:**

| File | Pairs with |
|---|---|
| Save in a core folder (`GBA/mGBA/Game.srm`) | The RomM save with the same file name and emulator (`mgba`) |
| Flat save (`GBA/Game.srm`) | The RomM save with the same file name and any emulator, preferring none |
| State, anywhere | The RomM state with the same file name. Pushing from a core folder sets the state's emulator to that core |

States are tracked by file name, so `Game.state` and `Game.state1` are separate. If the same file name exists in several folders of a platform (flat and core, or two cores), only the newest copy is synced; flat-plus-core duplicates are flagged in the UI.

**Core folders.** A subfolder of a platform folder is a core folder if its name resolves to a core id: a core known to RomM's web player (EmulatorJS), a built-in RetroArch folder name such as `Beetle PCE Fast` (aliases are in `src/cores.py`), or one you add under `cores:` in `platform_mapping.yaml`. Case and punctuation are ignored (`mGBA` is `mgba`). The folder name becomes the save's emulator in RomM. Other subfolders are skipped with a warning, and dot-folders (`.stversions`, `.stfolder`) silently.

Recommended: saves flat per platform, states in core folders (states only load in the core that wrote them). A RomM save that arrives with an emulator and no matching core folder waits under Needs you, where **Add to Local** puts it flat or in a core folder.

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
| Startup | On start (`FULL_INITIAL_SYNC`: `true` default, `false`, or `force`) | Pull pass, then push pass, over all games |
| Watch (`SYNC_MODE=watch`, default) | After files in a sync folder stop changing for `WATCHDOG_DELAY_SECONDS` (default 60) | Syncs only the affected games |
| Scheduled pull | Watch mode, two-way, every `PULL_INTERVAL_SECONDS` (default 1800) | Pull only. Catches RomM-side changes, which no file event can see. Skipped if RomM is unchanged, except every `FULL_PULL_INTERVAL_HOURS` (default 24) |
| Periodic (`SYNC_MODE=periodic`) | Every `SYNC_INTERVAL_SECONDS` (default 1800) | A full sync |
| Web UI | Rebuild library, Pull | Full sync, pull pass |

A full sync pulls first so RomM-only files join the library before the push pass. One sync or UI action runs at a time; the rest wait. Syncthing's temp and conflict files, hidden files and files outside a platform or core folder are ignored. When romm_sync writes a file itself, the resulting file event is ignored, so a pull does not trigger a push.

## Push-only and force push

**Push-only** never writes, creates, renames or deletes anything in a sync folder: no pulls, no RomM-only downloads, no Keep RomM copy, Add to Local, or Syncthing copy actions. It still uploads to RomM. It also keeps the old modified-time rule: a different file is **pushed if the local mtime is newer than RomM's `updated_at`**, with no prompt and no backup. So saves made in RomM's web player can be overwritten by a local file with a newer date, and the Android bug above applies in full. Keep local copy still works.

**`FORCE_PUSH_SYNC=true`** (and `FULL_INITIAL_SYNC=force` for startup only) uploads every matched local file and overwrites RomM, including would-be conflicts. RomM's overwritten copy is not backed up. Leave it off unless the sync folders should be authoritative.

## Why did my file ...?

| Symptom | Likely cause |
|---|---|
| Not pushed, game not listed | Platform folder not mapped, or the file name does not equal the ROM's file name. Look for "Could not match" in the log |
| Not pushed, shows Conflict or Differs | Changed on both sides, or first time seen with differing content (section 2) |
| Not pushed, status looks fine (two-way) | The new content never reached the server: the device's Syncthing missed it (same size, stale date). Reboot the device or rescan its folder |
| Not pushed, status looks fine (push-only) | Local date is not newer than RomM's. Touch the file or use Keep local copy |
| Overwritten by an older-looking local file | Push-only, or force push |
| Pulled and replaced my local file | Only RomM changed; the local file matched the baseline |
| RomM save with a timestamp not downloaded | It is an echo of a file you already have (section 5). Check the game's history for `romm_echo` |
| RomM save not downloaded | No core folder for its emulator, or the path is taken by a different file (section 3) |
| RomM save never appears locally | The above, a not-synced ambiguous name, or push-only |
| History vanished after a RomM re-scan | RomM assigned a new ROM id; the old rows are orphaned history |
| First sync after upgrade is slow | States are hashed by downloading them once (section 6) |
| Deleted a file and it came back | Deletions are not synced; a missing file is pulled or re-pushed from the other side |

The web UI has no login and can overwrite saves. Keep it on your LAN or behind an authenticating proxy.
