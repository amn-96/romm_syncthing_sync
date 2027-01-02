# Configuration Guide

Detailed setup and reference for RomM-Syncthing-Sync. For how sync decisions and edge cases are handled, see [docs/SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md).

## Contents
- [Files](#files)
- [RomM configuration](#romm-configuration)
- [Sync folder layouts](#sync-folder-layouts)
  - [Single sync folder](#single-sync-folder)
  - [Separate save and state parents](#separate-save-and-state-parents-recommended)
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
Download `docker-compose.yml` and `.env.example`, rename the latter to `.env` and set `env_file: .env` in the compose file.

All variables are configured in `.env`; the compose file should not need other edits.

Permissions: the user romm_sync runs as (`root` unless you set `user:` on the service) needs to match Syncthing's, to avoid sync issues with files placed by hand. Running Syncthing in Docker too is recommended, as it makes permissions easier to manage.

This works best with saves and states sorted by platform and a single RomM user. To experiment safely, mount the sync folders read-only (`:ro`) or set `PUSH_ONLY=true`.

## RomM configuration

RomM 5.x is required; 5.5 or later is recommended.

| Variable | Default | Effect |
|---|---|---|
| `ROMM_URL` | required | RomM's address. A reverse proxy address is preferable to a raw LAN IP. |
| `ROMM_AUTH_TYPE` | `http` (`api` in `.env.example`) | `api` or `http`. `api` is recommended: it works with RomM locked behind OIDC only. |
| `ROMM_API_TOKEN` | | Required for `api` auth. |
| `ROMM_USERNAME`, `ROMM_PASSWORD` | | Required for `http` auth. |
| `ROMM_API_LIMIT` | `500` | ROMs per request. Lower it if RomM rejects large pages. Capped at 1000. |
| `ROMM_PUBLIC_URL` | `ROMM_URL` | Address your browser uses for "Open RomM". Set it if `ROMM_URL` is an internal Docker address. |

### API token
In RomM: profile image (top right) → "Client API Tokens" → Create. romm_sync never writes to your ROM library, collections or users. It deletes saves and states only through actions you take in the web UI, and backs them up first.

| Scope | Used for |
|---|---|
| `me.read` | Your username and avatar in the web UI |
| `roms.read` | Reading the ROM library and cover art |
| `assets.read`, `assets.write` | Listing, downloading, uploading, and deleting saves and states |
| `devices.read`, `devices.write` | Registering your devices in RomM, so uploads are credited to them |

The screenshot shows an older token; its extra scopes are not needed.

![Limited API Token Permissions](docs/api_token_permissions.png)

## Sync folder layouts
Set either `ALL_SYNC_FOLDER` **or** both `SAVE_SYNC_FOLDER` and `STATE_SYNC_FOLDER`; anything else fails at startup. The compose file mounts them at `/syncdata/...`; do not change those targets.

For the matching RetroArch settings, see [Supported Folder Structures](README.md#supported-folder-structures) in the README.

### Single sync folder
Similar to Knulli's default: saves and states sorted by content directory under one parent.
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
Set only `ALL_SYNC_FOLDER`. States are not filed by core, so one may not load on a device running a different emulator.

### Separate save and state parents (recommended)
For CFWs like muOS and MinUI/NextUI, which keep saves and states in different places. On Android, set different save and state locations with "Sort by Content Directory".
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
Set `SAVE_SYNC_FOLDER` (`.srm` etc.) and `STATE_SYNC_FOLDER` (`.state` etc.).

### Sorting by core and content directory
Sorting by core **in addition to** content directory puts a core folder inside the platform folder. It works in either layout and can be mixed with files not sorted by core.
```
{SYNC_FOLDER}/
└── Game Boy Advance/
    ├── Another Game.srm            (flat)
    └── mGBA/
        ├── Game Name.srm
        ├── Game Name.state
        └── Game Name.state.png
```

Recommended: sort **states** by core and keep **saves** flat. States only load in the core that wrote them, and the folder name is sent to RomM as their emulator. Saves work across cores; sorted by core, each folder only reaches devices running that core.

### Standalone Emulators
`STANDALONE_EMU_SYNC_FOLDER` (optional): platform folders for emulators with their own save layout. Mount it at `/external_emu`. It is only read, and saves are pushed to RomM. See [Standalone emulator support](docs/STANDALONE_EMULATOR_SUPPORT.md).

## Sync mode

`SYNC_MODE`:
- `watch` (default): full sync at startup, then syncs files as they change.
- `periodic` (**deprecated**, untested, to be removed): full sync every `SYNC_INTERVAL_SECONDS`. Slow on large libraries.

## Optional variables

### Sync

| Variable | Default | Effect |
|---|---|---|
| `WATCHDOG_DELAY_SECONDS` | `60` (`30` in `.env.example`) | `watch` mode. Quiet time after a file change before syncing; each new change restarts it. |
| `SYNC_INTERVAL_SECONDS` | `1800` | `periodic` mode. Time between full syncs. |
| `FULL_INITIAL_SYNC` | `true` | Full sync at startup, once saves have been unchanged for 10 s. `force` also applies `FORCE_PUSH_SYNC` to it. |
| `FORCE_PUSH_SYNC` | `false` | **Risky.** Pushes changed files even if RomM's copy is newer. |
| `PULL_INTERVAL_SECONDS` | `1800` | `watch` mode. How often RomM is checked for changes made there. |
| `FULL_PULL_INTERVAL_HOURS` | `24` | `watch` mode. Full pull even if RomM looks unchanged, e.g. to restore deleted local files. `0` = never. |
| `PUSH_ONLY` | `false` | Never write to the sync folders. On automatically if one is mounted `:ro`. |

### Snapshots

| Variable | Default | Effect |
|---|---|---|
| `ROMM_SNAPSHOTS` | off (`true` in `.env.example`) | Recommended. Pushes each game's save and core-folder states as versioned [snapshots](docs/SYNC_STRATEGY.md#8-snapshots). Needs RomM 5.5 (older syncs file by file) and the `assets.write` and `devices.write` scopes. Unset stays on for installs that already have snapshots. |
| `ROMM_SYNC_CHANNEL_NAME` | `RomM-Syncthing-Sync` | RomM channel snapshots go to; an existing one with this label is reused. |

**Snapshots are one-way.** After the first sync with them on, setting `false` stops the app at startup, because per-file sync would overwrite your files with RomM's out-of-date copies.

### Data and web UI

| Variable | Default | Effect |
|---|---|---|
| `DATA_DIR` | `./romm_sync_data` | Host folder for the history database and backups. |
| `LOG_DB_RETENTION_DAYS` | `90` | Days of sync history kept. Each file's newest record is always kept. |
| `WEBUI_PORT` | `8080` | Web UI port. |
| `WEBUI_USERNAME`, `WEBUI_PASSWORD`, `WEBUI_API_KEY` | empty | Login for the UI and API. Set all three or none; see [Web UI](#web-ui). |

### Syncthing, logging and mapping

| Variable | Default | Effect |
|---|---|---|
| `SYNCTHING_URL`, `SYNCTHING_API_KEY` | empty | Shows which device last changed a file and [credits uploads to it](docs/SYNC_STRATEGY.md#devices-in-romm). |
| `SYNCTHING_SYNC_FOLDER_GROUP` | `RomM-Syncthing-Sync` | Syncthing (2.1+) folder group for shares the setup wizard creates. Empty = none. |
| `PLATFORM_MAP_FILE` | | Your own [platform mapping](#platform-mapping) additions. |
| `LOG_LEVEL` | `INFO` | `TRACE`, `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`. |
| `TZ` | UTC | Timezone for log timestamps. |

## Platform mapping
The included [`platform_mapping.yaml`](platform_mapping.yaml) is built into the image and maps your platform directories (i.e snes, nds,...) to the platform "slug" that RomM expects. The app forces a match by game platform, similar to how RomM's uploads work, so a mapping is required if the platform folder names in your library are different from RomM's. By default, this list attempts to cover for some common systems and alternative slugs used in MinUI/NextUI and Knulli, but it is NOT exhaustive so keep an eye on the logs if you're not seeing some games show up.

To add your own, write a file with only the additional entries, set `PLATFORM_MAP_FILE` to it and uncomment its mount in `docker-compose.yml`:

```yaml
snes:
  - Super Famicom Hacks
```

See https://docs.romm.app/latest/Platforms-and-Players/Supported-Platforms/ for RomM's supported platforms.

### Extra core folders
Core folders (`gba/mGBA`, `psx/SwanStation`) are recognised from a built-in list of libretro cores; others are skipped and logged. To sync one, add it to your mapping file under `cores:`, as folder name on disk → core ID sent to RomM:

```yaml
cores:
  "My Snes9x Fork": snes9x
  "Some New Core": some_new_core
```

These only add to the built-in list. RomM's web player needs an EmulatorJS core ID to load states; any other ID still syncs.

A tip that really helped me is that RomM allows you to map your *local* directory names to *their supported platform names* ("slugs") to make library management easier. [See the docs here.](https://docs.romm.app/latest/Getting-Started/Configuration-File/?h=platform+name#custom-folder-names)

## Web UI

Open `http://<host>:8080` (`WEBUI_PORT`) to see sync status and resolve anything under "Needs you". See [WEBUI.md](docs/WEBUI.md).

- **Two-way (default):** changes made in RomM are pulled into the sync folders.
- **Push-only** (`:ro` mounts or `PUSH_ONLY=true`): nothing is written to the sync folders, so RomM-side changes show as conflicts.
- **Login:** without it, anyone who can reach the port has full access. Basic auth is plaintext, so use HTTPS outside your LAN. Scripts can send `WEBUI_API_KEY` as a bearer token; generate one with `openssl rand -hex 32`.

## History database
Sync history is kept in a SQLite database in `/data`. Keep that volume: without it, change tracking resets. See [docs/SYNC_DB.md](docs/SYNC_DB.md).

## Possible incompatibilities
- Core folder names are matched against a built-in list of libretro cores: the ones RomM's in-browser player (EmulatorJS) supports, plus common others such as SwanStation, DuckStation, Mesen and Beetle PSX. A folder that isn't on it (like `User`) is skipped with a warning; see [Extra core folders](#extra-core-folders).
- If the same game has a save or state in more than one place (say flat and in a core folder, or under two different cores), only the most recently modified copy is synced to RomM.
- melonDS (standalone) states (`.ml1`, `.ml2`, ...) are supported alongside RetroArch's `.state` files for sync purposes, but may not work in RomM's browser emulation since that is made for libretro.
- The game files (ROM, with one M) on your device are assumed to be *already* the same files as the ROMs in your RomM library. Set up your RomM library before trying to run this app.

## Known issues
- Conflicts are found with the local history database: content hashes, with RomM's `updated_at` only for history recorded before states were hashed.
- A game with more than one save file (`.srm` and `.sav` from emulators that save in different formats, NDS `.dsv` and `.sav`, companion files like `.rtc`) syncs file by file and never moves to RomM snapshots. A game already on snapshots that gains a second save keeps its snapshot for the save it held, and Needs you asks which save to keep. See [SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md#8-snapshots) section 8.
- Unix only. romm_sync and Syncthing are expected to run on Linux or another Unix (in Docker or not). The Syncthing setup finds the sync folders by walking Syncthing's directory listing from `/`, so a Syncthing on Windows (`C:\` paths) is not searched; enter its folder paths by hand on the Connect step.
