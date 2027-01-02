# Web UI walkthrough

The web UI (`http://<host>:8080`, set by `WEBUI_PORT`) is where romm_sync shows you what it did and asks about what it will not decide on its own. This page walks through it from the top of the page down. For why a file lands in a given state, see [Sync strategy](SYNC_STRATEGY.md); for setup, see the [Configuration guide](../CONFIGURATION_GUIDE.md#web-ui).

Set `WEBUI_USERNAME`, `WEBUI_PASSWORD` and `WEBUI_API_KEY` to require a login (HTTP Basic auth, so the browser shows its own prompt; the key is for scripts). Set all three or none: romm_sync refuses to start with only some. With none set the UI and API are open to anyone who can reach the port, and the page shows an "unauthenticated" warning card (dismissable). Basic auth is plaintext without TLS, so put it behind HTTPS if it leaves your LAN.

## 1. The overview

<table>
  <tr>
    <th>Dark</th>
    <th>Light</th>
  </tr>
  <tr>
    <td width="50%"><img src="webgui-images/webgui_overview-dark.png" alt="Overview, dark theme" /></td>
    <td width="50%"><img src="webgui-images/webgui_overview-light.png" alt="Overview, light theme" /></td>
  </tr>
</table>

The toggle in the top right switches between the two themes.

- **Hero card.** The number of open issues, the time of the last sync, whether it had errors, and the sync mode. When there is nothing to resolve it says so instead.
- **Needs you.** One card per game with something open, sorted by the number of conflicts and then by the number of issues. The badge on the right is the total for that game. The chips list what kind of issues it has:
  - *conflict*: changed locally and in RomM since the last sync.
  - *difference*: both sides exist, the content differs, and there is no sync history to say which one is right.
  - *not downloaded*: a file that only exists in RomM and cannot be placed locally.
  - *snapshot conflict*: RomM's Syncthing snapshot history for the game has a snapshot this sync folder didn't make. **Keep sync folder** pushes the sync folder's files on top of it; **Keep RomM's** writes its files into the sync folder, backing up what they replace, and offers to also delete sync-folder saves and states RomM's snapshot lacks (moved to the backup folder).
  - *several save files*: a game that syncs as RomM snapshots has more than one save file, usually from emulators that save in different formats (`.srm` and `.sav`). The snapshot keeps the save it already held and the others sync file by file. **Keep this save** keeps one: the others go to the backup folder, and their file-by-file copies in RomM are backed up and deleted, since the next pull would download them again. **Keep all** leaves them syncing as they are, until the set of save files changes. If romm_sync has no record of which save the snapshot holds, the game doesn't sync until one is kept.
  - *Syncthing copy*: a `.sync-conflict` copy left by Syncthing.
  - *Not synced: N RomM matches*: the local game name matches several RomM games.
  - *Not synced*: a standalone emulator's save or memory card couldn't be read safely; the card says why and what to do. It clears once fixed.
- **Last Synced.** Under "Sync Overview": the games whose files moved most recently, newest first, as one row of small cards (cover, how long ago, number of saves and states, and a check or an exclamation mark if the game has an open issue). Only real transfers count, so a sync that found nothing to do adds nothing. Click a card to open the game. A phone shows up to three, a wide screen as many as fit.
- **Stats bar.** Library totals (games tracked, saves, states, platforms). It sticks to the top of the window when you scroll past it and becomes the action bar (see below).
- **Top right.** The theme toggle, **Tools** (open RomM, the Syncthing Share Wizard, pull changes from RomM, prune backups) and the maintenance menu: rebuild the library (a full sync), re-baseline the sync DB (forget the history and re-learn it from the files on disk; differing files then need your decision) and reset UI messages (show dismissed warnings and notices again). In push-only mode the menu notes that nothing is written to the sync folders and the actions that write are disabled. Rebuild starts at once, without waiting for Syncthing to finish, so a rebuild during Syncthing activity can leave corrupted saves in RomM. Your sync folders are safe; rebuild again once Syncthing is idle to fix RomM.

### The action bar

Scroll past the hero and the stats bar turns into an action bar that stays with you: the issue count, the time of the last sync, the library stats, Tools and the maintenance menu. You no longer have to scroll back up to reach them.

On a phone the bar sits at the bottom of the screen, within thumb reach. It drops the library stats, and Tools and the maintenance menu open as bottom sheets.

<table>
  <tr>
    <th>Top of the page</th>
    <th>Scrolled: the action bar</th>
  </tr>
  <tr>
    <td width="50%"><img src="webgui-images/webgui_mobile-hero.png" alt="Mobile, top of the page with the stats bar" /></td>
    <td width="50%"><img src="webgui-images/webgui_mobile-actionbar.png" alt="Mobile, action bar at the bottom of the screen" /></td>
  </tr>
</table>

<table>
  <tr>
    <th>Last Synced row</th>
    <th>A game's card</th>
  </tr>
  <tr>
    <td width="50%"><img src="webgui-images/webgui_mobile-lastsynced.png" alt="Mobile, the Last Synced row above the sync overview" /></td>
    <td width="50%"><img src="webgui-images/webgui_mobile-gamecard.png" alt="Mobile, a game's card with each file's sync status and history" /></td>
  </tr>
</table>

Click a card to open that game's issues. Click a file in the overview below to see its history.

## 2. Sync overview

Under "Needs you" every game is listed once, grouped by platform unless you pick otherwise, with both sides of the sync in one row: how many of its files the sync folders hold, how many RomM holds, how long ago it last synced, and its status (**In Sync**, **Conflict**, or **One Side** when a file exists on only one side). A platform with an open issue is marked in red.

Click a platform to open its games, and a game to open its files. Each file shows the Syncthing copy beside the RomM copy, with the device that last changed it (read from Syncthing when `SYNCTHING_URL` and `SYNCTHING_API_KEY` are set, otherwise `Syncthing`), how long ago, and the folder it sits in. A file with an open issue is shaded red; click it to resolve it. Click a game's name to see its history.

The arrow at the top left of the list opens or closes everything at once. A down arrow means everything is open; a right arrow means something is closed. Your open and closed choices are kept when the page refreshes.

![Sync overview](webgui-images/webgui_sync-overview.png)

### Search and filters

The search box finds games by name, files by file name, and platforms by any name they go by: RomM's name and slug, the folder name in the sync folders, and every folder name `platform_mapping.yaml` lists for the platform. So `gba`, `mame` or `ps1` find their platforms with whatever mapping you use. Several words narrow the list (`ps1 final`). Press `/` to jump to the box and Escape to clear it. Matching platforms open, and a game opens when a file name matched.

The **filter** icon, beside the search box, opens the **All / Conflicts / One Side** status switch and the platform chips. The Platforms button shows or hides the chips. While a filter is on, the icon turns purple and shows how many are set.

### Group and sort

**Group** lists games by **Platform** (the default), by **Status** (Conflicts, One Side, In Sync), or as one list with **None**. Outside platform groups each game shows its platform beside its name. **Sort** orders games by **Name** or by when they last **Synced**, and the arrow button flips the order. Clicking the **Synced** column heading sorts by it too: newest first, then oldest first.

![Searching for mame finds the Arcade platform through its folder mapping](webgui-images/webgui_sync-overview-search.png)

## 3. Resolving things

After an upgrade, a dismissable notice at the top of "Needs you" can introduce a new feature that needs a setting, such as `ROMM_SNAPSHOTS` while it is unset, or a RomM change that affects your library, such as RomM 5.5's arcade platforms when a sync folder is named `mame`, `fbneo`, `fba` or `cps1`-`cps3`. Dismissed, it does not return.

Click a card in "Needs you" to open that game's issues. Each file is shown side by side, the Syncthing copy and the RomM copy, with its modified time, size and the first characters of its md5. Pick **Keep Syncthing copy** or **Keep RomM copy**. The copy you did not keep is saved to the backup folder first, and the file then syncs normally. A button that can't be used now is greyed out, and says why on hover or tap. There are two cases, which differ in what the app knows.

### Changed on both sides (conflict)

![Conflict](webgui-images/webgui_conflict.png)

The app has synced this file before, and since then it changed in the sync folder and in RomM. Each side whose content differs from what was synced last time is marked **Changed since last sync**, judged by md5, not by modified time, which a device can report wrong (see [Sync strategy](SYNC_STRATEGY.md#android-stale-modified-time-bug)). The dates shown are the files' own, so they can mislead; the file is held until you choose.

### Differs, no sync history

![Differences](webgui-images/webgui_romm-differences-overview.png)

The app has never seen these two files agree, for example on a first run against a library that was already in RomM, so it cannot tell which side is right and will not guess. This is a one-time pick: after you choose, the file syncs normally. If the two sides turn out to have identical content, nothing is shown and the file is just recorded as in sync.

### RomM files not downloaded

![RomM file not downloaded](webgui-images/webgui_heldrommdownload-overview.png)

A save or state that exists only in RomM (for example from the web player) is downloaded automatically when its destination is free. When it cannot be placed, it is listed as not downloaded, with the reason, here *No mgba core folder in gba*: the file has an emulator, but there is no core folder for it. The other reason is that the path is taken by a different file. **Add to Local** opens a dialog:

- **Content Dir Only** puts the file in the platform folder.
- **Content Dir + Core** puts it in the emulator's core folder, creating the folder if needed (offered only for files that have an emulator).
- **Cancel** does nothing.

A choice is disabled when its destination already exists; nothing is ever overwritten.

**Delete from RomM** is for a RomM file that was not downloaded and that the sync-folder copy has moved past, for example a save a RomM client (Grout) uploaded before you kept playing on another device. It removes only RomM's copy, after saving it to the backup folder.

A file RomM holds under a different name but with the same bytes as a sync-folder file (a RomM client uploading what Syncthing already synced) is never listed as not downloaded: it is logged as a RomM client copy and the sync-folder copy is kept.

### Syncthing conflict copies

![Syncthing conflicts](webgui-images/webgui_syncthingconflict-overview.png)

When Syncthing finds a file changed on two devices, it keeps the loser as `*.sync-conflict-*`. These are listed under the game, with the current file on top and the copies below, most recently made first. The device name comes from the ID in the copy's file name, and the date and time beside it are from that name too, which is when Syncthing created the copy. Each line shows size and md5, and **Last synced** marks the side holding the content romm_sync last synced with RomM, and **Identical to current file** marks a copy with the same content as the current file, so there is nothing to choose between. The files' own modified times are not shown or used: a device can report a stale one for a file it just overwrote (see [Sync strategy](SYNC_STRATEGY.md#android-stale-modified-time-bug)). Syncthing's copies are never synced to RomM.

- **Use this copy** replaces the current file with that copy. The current file is backed up.
- **Discard** removes that copy. It is backed up.
- **Keep current copy** keeps the current file and discards every copy listed for it.

![Confirming Keep current copy](webgui-images/webgui_syncthingconflict-resolve.png)

Keep current copy asks for confirmation first and says how many files will be removed, and whether any of them holds the last synced content. Everything removed is written to `DATA_DIR/backups`, outside the sync folders, so Syncthing does not spread it.

## 4. Push-only mode

When the sync folders are mounted read-only (or `PUSH_ONLY=true`), the app never writes to them.

![Push-only overview](webgui-images/webgui_pushonly-overview.png)

The page says so in two places: a **Push-only** chip in the top right and the line "Push-only: nothing is written to the sync folders" in the hero card. The Needs-you cards and the overview work as usual, but anything that would write to a sync folder is disabled.

![Differences in push-only mode](webgui-images/webgui_pushonly-differences.png)

In a modal, **Keep RomM copy** is greyed out because it would overwrite the sync-folder file. **Keep Syncthing copy** still works, since it only uploads. Add to Local and the Syncthing conflict actions are disabled the same way, each with its reason. In push-only a RomM-side change to a file you did not touch also shows as a conflict, because the app cannot pull it: keep the Syncthing copy to overwrite RomM, or copy RomM's file into the sync folder yourself and re-baseline.

![Actions menu in push-only mode](webgui-images/webgui_pushonly-menu.png)

The **Tools** button (grid icon, top right) opens RomM in a new tab, starts the [Syncthing Share Wizard](SYNCTHING_SETUP.md), pulls changes from RomM on demand, and prunes backups. In push-only mode "Pull changes from RomM" is disabled.

The maintenance menu (the cog beside it) starts with a read-only **Server info** block: the RomM user the app is connected as (avatar, name and role) beside its heading, this app's version, the RomM version (checked every 30 minutes and each time the menu opens; a red ⚠ on the menu button means RomM did not answer) and a collapsible **Sync Configuration** list of the settings that shape the sync. Then come the server totals and the maintenance actions. When ghcr.io has a newer version, a ⚠ line linking its release notes leads the maintenance section, and a popup points at the menu button for a few seconds after the page loads. In push-only mode a note explains why nothing is written. See [Sync strategy](SYNC_STRATEGY.md#push-only-and-force-push) for how push-only decides what to upload.

## 5. Also on the page

- **Unmatched games.** Below the overview and above the application log, a collapsed list of local games that match no RomM game, with a hint to check the platform mapping and the ROM's file name. It is informational: nothing is held or changed.
- **Application log.** The most recent log lines, collapsed by default, in the same colors as the terminal.
- **Library Structure.** Notes under "Needs you" about folder layout, in a section you can fold. Two folders that feed one RomM platform get a dismissible note with a **Consolidate** button, which previews the merge and states that the newest copy wins before you confirm ([details](SYNC_STRATEGY.md#two-folders-for-one-platform)).
- **Game history.** Click any file row to see every push, pull, match and resolution for that game, including failed transfers. **Replace RomM's copies**, at the bottom of that view, backs up and deletes RomM's saves and states for the game, then uploads the sync folder's under their cores. Files only in RomM are not re-uploaded. Disabled for games on snapshots.
- **Notes under "Needs you".** Games whose history is orphaned (the ROM was removed or re-added in RomM) and files that exist both in a platform folder and a core folder (only the newest copy is synced; **Keep this copy** backs up and deletes the others, along with their RomM copies).

Every action that writes shares one lock with the sync loop, so a click waits for a running sync to finish.

## 6. Status API

For scripts and agents, the API answers the same questions as the page in small JSON responses, and settles the same issues. An agent that knows only the address can find its way: `/llms.txt` explains the API and how to choose for each kind of issue, `GET /api` lists every route, every response carries a `Link` header to `/openapi.json`, and a 404 on an unknown path names all three. Field descriptions are at `http://<host>:8080/docs`.

Every endpoint needs the login when one is set. Scripts and agents can instead send `WEBUI_API_KEY` as `Authorization: Bearer <key>` or `X-API-Key: <key>`. A request with neither gets `401` with `{"detail": "Login required."}`. A browser POST started by another site (`Sec-Fetch-Site: cross-site`) gets `403`, login or not; scripts don't send that header.

File status and Syncthing conflict copies are separate: a game can be `synced` and still have `.sync-conflict` copies.

| Endpoint | Returns |
|---|---|
| `GET /llms.txt` | How to use the API, with each kind of issue and its options |
| `GET /api` | Every route with a one-line summary |
| `GET /api/status` | App version, sync mode, `push_only`, `degraded`, the last sync (times, files checked, errors), file counts per status, Syncthing conflict count, open `issues` per kind, unmatched and ambiguous game counts, and `links` to the route listing each non-zero count |
| `GET /api/issues` | Everything waiting for a decision, and the ways to settle it. Filters: `kind`, `file_name` and the game filters below |
| `POST /api/issues/resolve` | Takes one action's `body` |
| `POST /api/issues/resolve-many` | Takes a list of bodies |
| `GET /api/games` | Every tracked game as `{rom_id, name, platform, status, files, syncthing_conflicts}`, where `status` is the most serious of `conflict`, `differs`, `blocked`, `synced`. Filters: `status`, `syncthing_conflicts=true` and the game filters below |
| `GET /api/games/{rom_id}` | One game: every file with its status, note, and the sync-folder and RomM copies (time, device, size, md5, RomM file ID), its Syncthing conflict copies, the ROM's SHA-1, and `replace` (Replace RomM's copies) |
| `GET /api/syncthing-conflicts` | Every Syncthing conflict copy, with its `rom_id` (null for an untracked file) and the current file it conflicts with |
| `GET /api/games/{rom_id}/history` | That game's sync events, newest first |
| `GET /api/romm-status` | RomM's version and whether it is older than 5.5, or the error reaching it |
| `GET /api/update-status` | The newest published version on ghcr.io, whether it is newer than this one, and its release notes. Checked at most every 6 hours; empty when ghcr.io could not be reached, which logs a warning |

`rom_id` is RomM's ID for the ROM. The game filters are `rom_id`, `platform` (RomM slug), `q` (part of the name) and RomM's ROM identifiers such as `sha1_hash` or `igdb_id`; `/llms.txt` lists them all. Identifiers are filled in by the first full sync after an upgrade. An unknown filter gets a `422`.

### Issues

```json
{
  "id": "conflict:1a2b3c4d5e6f",
  "kind": "conflict",
  "version": "0f9e8d7c6b5a",
  "counts": true,
  "game": {"rom_id": 1, "name": "Foo", "platform_slug": "gba", "folder": "gba", "ids": {"sha1_hash": "..."}},
  "details": {"file_name": "Foo.srm", "local": {"...": "..."}, "romm": {"...": "..."}},
  "actions": [
    {"option": "keep_local", "target": null, "unavailable": null, "web_only": null,
     "body": {"id": "conflict:1a2b3c4d5e6f", "version": "0f9e8d7c6b5a", "option": "keep_local"}}
  ]
}
```

`details` depends on the kind (see `/openapi.json`). `counts` marks what adds up to the page's "Needs you" number. `target` says which file, where one option repeats per file.

### Resolving

POST an action's `body` unchanged to `/api/issues/resolve`, or several to `/api/issues/resolve-many`, which checks all of them before applying any. The reply is `{"message": ...}`.

- `unavailable` says why the action would be refused now. One with `web_only` set is a fix with several steps, finished on the page.
- `404`: the issue is gone, so it may already be resolved.
- `409`: it changed since it was listed, or the option is refused. If a file changed after the last sync, nothing is done and a sync runs, so listing again shows it.
- `500`: RomM or the disk failed.

### Removed routes

| Removed | Use: `kind` and `option` |
|---|---|
| `POST /api/conflicts/resolve` | `conflict` or `differs`: `keep_local`, `keep_romm` |
| `POST /api/snapshot-conflicts/resolve` | `snapshot_conflict`: `keep_local`, `keep_romm`, `keep_romm_delete_extra` |
| `POST /api/save-choices/resolve` | `save_choice`: `keep_save`, `keep_all` |
| `POST /api/blocked/add-local` | `blocked`: `add_local_content`, `add_local_core` |
| `POST /api/blocked/delete-romm` | `blocked`: `delete_romm` |
| `POST /api/games/{rom_id}/replace-romm` | `replace`, from `GET /api/games/{rom_id}` |
| `POST /api/syncthing-conflicts/resolve` | `syncthing_conflict`: `keep_original`, `keep_conflict` |
| `POST /api/syncthing-conflicts/keep-current` | `keep_original` bodies to `resolve-many` |
| `POST /api/library-duplicates/resolve` | `duplicate`: `keep_copy` |
| `POST /api/orphans/dismiss` | `orphan`: `dismiss` bodies to `resolve-many` |
| `POST /api/warnings/{id}/dismiss` for a library note | `library_structure`: `dismiss` |

`GET /api/state`, which feeds the page, lists issues in `issues`; its per-category arrays are gone.
