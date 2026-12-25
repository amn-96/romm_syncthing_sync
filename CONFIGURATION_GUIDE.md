# Configuration Guide

Detailed setup and reference for RomM-Syncthing-Sync. For how sync decisions and edge cases are handled, see [docs/SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md).

## Contents
- [Files](#files)
- [RomM configuration](#romm-configuration)
- [Sync folder layouts](#sync-folder-layouts)
  - [Single sync folder](#single-sync-folder)
  - [Separate save and state parents](#separate-save-and-state-parents)
  - [Sorting by core and content directory](#sorting-by-core-and-content-directory)
  - [Standalone Emulators](#standalone-emulators)
- [Sync mode](#sync-mode)
- [Optional variables](#optional-variables)
- [Platform mapping](#platform-mapping)
  - [Extra core folders](#extra-core-folders)
- [Web UI](#web-ui)
- [History database](#history-database)
- [Possible incompatibilities](#possible-incompatibilities)
- [Known issues](#known-issues)

## Files
Download `docker-compose.yml`, `.env.example`, and `platform_mapping.yaml` (if desired) to the directory of your choice. Typically, you would rename `.env.example` to `.env` and update the corresponding line in `docker-compose.yml` accordingly (`env_file: .env`).

`docker-compose.yml` is written such that you should not need to edit it at all. Instead, all variables are configured in `.env`. The compose file bind-mounts `${PLATFORM_MAP_FILE}`, so keep that variable set (or remove the line from the compose file if you don't use a mapping).

I didn't account for every possible use case; generally, this will work best if you have saves and states synced and sorted by platform with a single RomM user. To experiment safely, e.g. with multiple instances syncing save data for several RomM users at once, mount the sync folders read-only (`:ro`) or set `PUSH_ONLY=true`.

## RomM configuration

**`ROMM_URL`:** (required)
Your RomM instance's address. I generally recommend using a reverse proxy for this instead of a raw LAN IP address. 

RomM 5.x is required (device sync and `/content` downloads need it).

**`ROMM_AUTH_TYPE`:** (required)
Authentication type for RomM. Options are "http" or "api".

"api" is recommended so that publicly hosted RomM instances can be locked behind OIDC only. If the variable is unset the app falls back to "http"; `.env.example` sets it to "api".

**`ROMM_API_TOKEN`**: (recommended; required for api auth)

Your API token for RomM. This is required when `ROMM_AUTH_TYPE`=api.

You can get a token by clicking on your profile image in your RomM webUI (top right on the refreshed UI) --> "Client API Tokens" --> Create. `romm_sync` never writes to your ROM library, collections, or users. The only thing it deletes is a single save or state, when you press "Delete from RomM" on a RomM file that was not downloaded in the web UI, and it backs that file up first. Limit the token to what it needs:

| Scope | Used for |
|---|---|
| `me.read` | Your username and avatar in the web UI |
| `roms.read` | Reading the ROM library and cover art |
| `assets.read`, `assets.write` | Listing, downloading, uploading, and deleting saves and states |
| `devices.read`, `devices.write` | Registering your devices in RomM, so uploads are credited to them |

The screenshot below is an older token with extra scopes (`platforms.read`, `collections.read`, `me.write`, `roms.user.*`). They're harmless but not needed.

![Limited API Token Permissions](docs/api_token_permissions.png)

**`ROMM_USERNAME`**:
Your username in RomM. Required for http auth, not needed for API auth.

**`ROMM_PASSWORD`**:
Your password for RomM. Required for http auth, leave empty if using API auth.

**`ROMM_API_LIMIT`**: (optional)
Pagination limit for pulling the full list of ROM's down from RomM. Default is 500 items / request. Only the platforms that have a folder in your sync folders are read. If RomM rejects large pages, lower this (RomM's own default is 50). RomM 5.5+ rejects values above 1000.

**`ROMM_PUBLIC_URL`**: (optional)
Address your browser uses for the Web UI's "Open RomM" link. Defaults to `ROMM_URL`. If you are using a reverse proxy address, you do not need to set this. If your `ROMM_URL` is an internal docker network address, you *will* need to set this if you want the webui link to work.

## Sync folder layouts
This app allows you to use one of two different folder layouts. Set either `ALL_SYNC_FOLDER` **or** both `SAVE_SYNC_FOLDER` and `STATE_SYNC_FOLDER`; setting all three (or only one of save/state) fails validation at startup.

The compose file mounts the folders into the container at `/syncdata/...`. Do not change those targets.

For the RetroArch settings these layouts depend on, see [Supported Folder Structures](README.md#supported-folder-structures) in the README.

### Single sync folder
This is similar to Knulli's default. All saves and states are sorted by content directory but placed in the same parent folder, organized like:
```
{ALL_SYNC_FOLDER}/
├── Nintendo 64/
│   ├── Game Name.srm
│   ├── Game Name.state
│   └── Game Name.state.png
└── Game Boy Advance/
    ├── Another Game.srm
    └── Another Game.state
```
For this type of sync, use ONLY:

**ALL_SYNC_FOLDER**: the directory on your machine

Saves sync fine this way. States carry no record of the core that wrote them, so there is no guarantee a state loads on a device running a different emulator for that platform.

### Separate save and state parents (recommended)
This is the way I do it because CFW's like MuOS and MinUI/NextUI put their saves and states in completely different places, but still sort by content directory. On Android, you would set your save and state save locations to be different but retain the "Sort by Content Directory" (ONLY!) setting.
```
{SAVE_SYNC_FOLDER}/
├── Nintendo 64/
│   ├── Game Name.srm
└── Game Boy Advance/
    ├── Another Game.srm
{STATE_SYNC_FOLDER}/
├── Nintendo 64/
│   └── Mupen64Plus-Next/
│       ├── Game Name.state
│       └── Game Name.state.png
└── Game Boy Advance/
    └── mGBA/
        └── Another Game.state
```
For this, use:

**SAVE_SYNC_FOLDER**: local directory with save files (.srm)

**STATE_SYNC_FOLDER**: local directory with state files (.state etc.)

### Sorting by core and content directory
If you also sort your saves and/or states by core (**in addition to "by content directory"**), the core folder goes inside the content directory. This is supported in either layout and can be mixed with files not organized by core.
```
{SYNC_FOLDER}/
└── Game Boy Advance/
    ├── Another Game.srm            (flat)
    └── mGBA/
        ├── Game Name.srm
        ├── Game Name.state
        └── Game Name.state.png
```

Recommended: sort **states** by core, and keep **saves** flat in the platform folder. States only load in the core that wrote them, so the core folder keeps them apart and is sent to RomM as their emulator. Saves work across a platform's cores, so one flat folder can be shared into every device's layout. Saves sorted by core are supported too, but then each core folder only reaches devices running that same core.

(This was added in `1.6.0` to try and mitigate the quagmire of syncthing folder-fu needed for CFW's that are irritatingly opinionated on how they layout saves and states *cough* muos pickles *cough*.)

### Standalone Emulators

- `STANDALONE_EMU_SYNC_FOLDER`
    - Optional. Host folder of platform folders for emulators with their own save layout. Bind mount it at `/external_emu` (`- ${STANDALONE_EMU_SYNC_FOLDER}:/external_emu`). Platform folder names follow [Platform mapping](#platform-mapping). Saves are pushed to RomM and the folder is only read. See [Standalone emulator support](docs/STANDALONE_EMULATOR_SUPPORT.md).

## Sync mode

**`SYNC_MODE`** (default `watch`)
- "watch" (default): Runs a full sync when starting the container, then incremental afterward based on changes to files in the sync folders.
- "periodic" (**deprecated since v3.0**, to be removed in a future release; it logs a warning at startup): runs the full sync between your local library and RomM library every `SYNC_INTERVAL_SECONDS`.
   - Simpler but if you have a large library, syncs may take a while because it queries the RomM API for every single save and state you have.
   - I have about 40 different games synced with 1 save and a couple states each, running on the same machine as the instance, and a full sync with no changes takes ~20 seconds.

Use the incremental sync (`watch`). The periodic mode is no longer tested and will be removed in a future release.

## Optional variables
- `WATCHDOG_DELAY_SECONDS` (`watch` mode only)
    - the amount of time to wait for a period of no file system activity once a change is detected.
    - DEFAULT: 60s (`.env.example` sets 30s). With 60s, if you save a state at t=0s, syncthing grabs it and puts it on the server at t=5s, and then you save a state again at t=45s (which syncthing again pushes 5s later), the server will not attempt to sync until t=110s.
- `SYNC_INTERVAL_SECONDS` (`periodic` mode only)
    - sync interval for the full sync. A full sync can take a while, especially for larger libraries. Default = 1800s (30 minutes).
- `FULL_INITIAL_SYNC` (both)
    - Exposed in v1.1.0 and changed to default `True`. This enables a full initial sync to RomM on app startup. Previously, the incremental sync would only push files when it saw changes, which could lead to unexpectedly missing files.
    - Options: `True`, `False`, `Force`. Force is the same behavior as `FORCE_PUSH_SYNC`, but only does it on app startup.
- `FORCE_PUSH_SYNC` (both)
    - Push all changed save files and states to RomM regardless if RomM's state is newer. This is a little dangerous. Defaults to `False`.
- `PULL_INTERVAL_SECONDS` (`watch` mode only)
    - How often RomM is checked for changes made on its side (another device, the web player). Default = 1800s. In `periodic` mode this check runs at the start of each full sync. Skipped when the app is push-only (see [Web UI](#web-ui)). Each check first compares a cheap fingerprint of RomM's saves and states (two list requests) and only rescans the sync folders and re-reads the RomM library when something other than this app changed.
- `FULL_PULL_INTERVAL_HOURS` (`watch` mode only)
    - A full pull pass runs this many hours apart even if RomM looks unchanged, as a safety net (for example for files deleted locally). Default = 24. `0` = never.
- `LOG_DB_RETENTION_DAYS` (both)
    - How many days of sync history are kept (see [History database](#history-database)). Default = 90; must be a positive number. The newest sync record of every file is always kept, because change detection depends on it.
- `PLATFORM_MAP_FILE`
    - Path to the platform mapping file on the host (see [Platform mapping](#platform-mapping)). It is mounted at `/config/platform_mapping.yaml`.
- `DATA_DIR`
    - Host folder for the history database and conflict backups, mounted at `/data`. The compose file defaults it to `./romm_sync_data`.
- `WEBUI_PORT`
    - Port for the Web UI. Default = 8080.
- `WEBUI_USERNAME`, `WEBUI_PASSWORD`
    - Optional login for the Web UI and API (HTTP Basic auth, so browsers show their own login prompt). Set together with `WEBUI_API_KEY`, or leave all three empty for an open UI; the dashboard then shows a warning. romm_sync refuses to start with only some of them. Basic auth is plaintext without TLS, so put the UI behind HTTPS (a reverse proxy) if it leaves your LAN.
- `WEBUI_API_KEY`
    - Key for scripts and agents, sent as `Authorization: Bearer <key>` or `X-API-Key: <key>`. Recommended: generate one with `openssl rand -hex 32`. Required whenever `WEBUI_USERNAME` and `WEBUI_PASSWORD` are set.
- `PUSH_ONLY`
    - Default `false`. Forces push-only mode; also turned on automatically when a sync folder is mounted read-only. See [Web UI](#web-ui).
- `ROMM_SNAPSHOTS`
    - Recommended `true`. Push each game's save and core-folder states to RomM as versioned snapshots; older RomM (before 5.5) quietly syncs file by file instead. Unset means off, except for an install whose games already have snapshot channels, which stays on. See [Snapshots](docs/SYNC_STRATEGY.md#8-snapshots). Needs the `assets.write` and `devices.write` scopes.
    - One-way. The first sync with it on moves every eligible game to snapshots; after that `false` stops the app at startup, since per-file sync would pull the out-of-date copies still in RomM over your files. See [Snapshots](docs/SYNC_STRATEGY.md#8-snapshots).
- `ROMM_SYNC_CHANNEL_NAME`
    - Default `RomM-Syncthing-Sync`. Label of the RomM channel snapshots go to: a channel of yours on the game with this label is used (newest current snapshot if several), otherwise one is created. Existing channels are never renamed.
- `SYNCTHING_URL`, `SYNCTHING_API_KEY`
    - Optional. Show which device last changed a file in the Web UI (see [Web UI](#web-ui)), and credit uploads to that device in RomM (see [Devices in RomM](docs/SYNC_STRATEGY.md#devices-in-romm)).
- `SYNCTHING_SYNC_FOLDER_GROUP`
    - Default `RomM-Syncthing-Sync`. Folder group the setup wizard puts its shares in, on the server and on devices; folders already in a group keep it. A local label in Syncthing 2.1+, ignored by older versions. Empty means no group.
- `LOG_LEVEL`
    - `DEBUG`, `INFO` (default), `WARNING`, `ERROR`, `CRITICAL`. `DEBUG` is very verbose and includes all API calls and file operations. `TRACE` is also accepted.
- `TZ`
    - Timezone for log timestamps only. Default is UTC.

## Platform mapping
A .yaml file is included that you can edit to map your platform directories (i.e snes, nds,...) to the platform "slug" that RomM expects. The app forces a match by game platform, similar to how RomM's uploads work, so this mapping file is required if the platform folder names in your library are different from RomM's. By default, this list attempts to cover for some common systems and alternative slugs used in MinUI/NextUI and Knulli, but it is NOT exhaustive so keep an eye on the logs if you're not seeing some games show up.

See https://docs.romm.app/latest/Platforms-and-Players/Supported-Platforms/ for RomM's supported platforms.

The mapping is not required, but if it isn't provided (or the file is not found), the app can only match *exactly* to RomM's slug.

### Extra core folders
Core folders (`gba/mGBA`, `psx/SwanStation`) are recognised from a built-in list of libretro cores. A subfolder that isn't on it is skipped, and the log says `Skipping '<folder>': not a known RetroArch core folder`. To sync one anyway, add a `cores:` section to the same file, mapping the folder name exactly as it appears on disk to the core ID sent to RomM:

```yaml
cores:
  "My Snes9x Fork": snes9x
  "Some New Core": some_new_core
```

These add to the built-in list and can't remove from it. Use an EmulatorJS core ID if you want RomM's web player to load the states; any other ID still syncs. Files without a `cores:` section work as before.

A tip that really helped me is that RomM allows you to map your *local* directory names to *their supported platform names* ("slugs") to make library management easier. [See the docs here.](https://docs.romm.app/latest/Getting-Started/Configuration-File/?h=platform+name#custom-folder-names)

## Web UI

Open `http://<host>:8080` (`WEBUI_PORT`). It shows the last sync, files that changed on both sides ("Needs you"), both libraries, and a per-game history. Resolving a conflict uploads the sync-folder copy to RomM or overwrites the sync-folder copy with RomM's; the losing copy is saved in `DATA_DIR/backups` first. A screenshot tour is in [WEBUI.md](docs/WEBUI.md).

- **Push-only vs two-way.** Sync folders mounted `:ro` (or `PUSH_ONLY=true`) keep the app push-only: it pushes locally changed files to RomM, never writes to the sync folders, and "Keep RomM copy" is disabled. A file changed on the RomM side is held as a conflict, since the app cannot pull it; "Keep local copy" overwrites RomM, or copy RomM's file over yourself. Drop `:ro` to also pull RomM-side changes into the sync folders, and to download saves and states that exist only in RomM (for example from RomM's web player). A download never overwrites an existing file: if its path is taken by a different save, or the matching core folder doesn't exist, it is listed in "Needs you" instead.
- **History.** `DATA_DIR/romm_sync.db` (SQLite) records every push, pull and resolution. A conflict means the file changed locally and in RomM since the last recorded sync; a file that exists on both sides with no history is baselined silently when the contents match, and otherwise held in "Needs you" as "Differs, no sync history" for a one-time pick (push-only mode still uses modified time, as before).
- **Device names.** Set `SYNCTHING_URL` and `SYNCTHING_API_KEY` to show which device last changed a file (GET requests to Syncthing only). Syncthing `*.sync-conflict-*` files appear in "Needs you".
- **Login.** Set `WEBUI_USERNAME`, `WEBUI_PASSWORD` and `WEBUI_API_KEY` to protect the UI and API; see [Optional variables](#optional-variables).

## History database
The app keeps a SQLite database in `/data` (keep that volume, or history and change tracking reset when the container is recreated). It records every push, pull, conflict, resolution and failed transfer, which is what lets the app tell "changed here", "changed on RomM" and "changed on both" apart without trusting clocks. Old history is pruned after `LOG_DB_RETENTION_DAYS`. See [docs/SYNC_DB.md](docs/SYNC_DB.md) for the tables and details.

## Possible incompatibilities
- Core folder names are matched against a built-in list of libretro cores: the ones RomM's in-browser player (EmulatorJS) supports, plus common others such as SwanStation, DuckStation, Mesen and Beetle PSX. A folder that isn't on it (like `User`) is skipped with a warning; see [Extra core folders](#extra-core-folders).
- If the same game has a save or state in more than one place (say flat and in a core folder, or under two different cores), only the most recently modified copy is synced to RomM.
- melonDS (standalone) states (`.ml1`, `.ml2`, ...) are supported alongside RetroArch's `.state` files for sync purposes, but may not work in RomM's browser emulation since that is made for libretro.
- The game files (ROM, with one M) on your device are assumed to be *already* the same files as the ROMs in your RomM library. Set up your RomM library before trying to run this app.

## Known issues
- Conflicts are found with the local history database: content hashes, with RomM's `updated_at` only for history recorded before states were hashed.
- A game with more than one save file (`.srm` and `.sav` from emulators that save in different formats, NDS `.dsv` and `.sav`, companion files like `.rtc`) syncs file by file and never moves to RomM snapshots. A game already on snapshots that gains a second save keeps its snapshot for the save it held, and Needs you asks which save to keep. See [SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md#8-snapshots) section 8.
- Unix only. romm_sync and Syncthing are expected to run on Linux or another Unix (in Docker or not). The Syncthing setup finds the sync folders by walking Syncthing's directory listing from `/`, so a Syncthing on Windows (`C:\` paths) is not searched; enter its folder paths by hand on the Connect step.
