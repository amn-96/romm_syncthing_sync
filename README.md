# RomM-Syncthing-Sync

[![Release](https://img.shields.io/github/v/release/amn-96/romm_syncthing_sync)](https://github.com/amn-96/romm_syncthing_sync/releases)
[![License: MIT](https://img.shields.io/github/license/amn-96/romm_syncthing_sync)](https://github.com/amn-96/romm_syncthing_sync/blob/public/LICENSE)
[![Docker image](https://img.shields.io/badge/ghcr.io-romm__syncthing__sync-blue?logo=docker&logoColor=white)](https://github.com/amn-96/romm_syncthing_sync/pkgs/container/romm_syncthing_sync)
[![RomM Feature Support: 5.5.x](https://img.shields.io/badge/RomM_Feature_Support-5.5.x-orange)](https://romm.app/)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/amn96)

![icon](docs/romm_sync-icon.png)

A utility for syncing emulator save files across your gaming devices and backing them up to [RomM](https://romm.app/).

[v3 Update](docs/v3_release.md): the Syncthing Share Wizard sets up your device shares for you. See [Syncthing setup](docs/SYNCTHING_SETUP.md) to get started.

[v2 Update](docs/v2_migration.md) 11/11/2026: pulls from RomM and a WebUI for sync management!

# Overview

I've found that RomM is a nice way to have a "source of truth" for my game library but between the many different frontends available on Android and the ever-evolving open-source toolset, I wanted self-hosted curation of my gaming content that could work across Syncthing, frontends, Linux devices, and any PC running RomM for in-browser emulation.

If you have multiple handhelds and devices of various form factors whose saves are kept in sync with Syncthing and want a way to have those in RomM so you can switch back and forth at will, **romm_sync** might help!

This all started when I set up Syncthing between my devices with RetroArch-based OSes (Android, muOS, Knulli, ...) and MinArch-based OSes (MinUI, NextUI). None of the folders lined up, which forced me into a tedious Syncthing folder setup. Doable, yes, but annoying. I had my RomM instance sitting right there and an opportunity to practice my Python for work, so here we are.

## What you'll need
- A server or NAS of some kind that hosts a central file sync. I use and recommend Syncthing. **New to Syncthing? The built-in [Share Wizard](docs/SYNCTHING_SETUP.md) creates the shares for your devices.**
- A self-hosted instance of RomM that is accessible by the machine on which this app is deployed. **RomM 5.x is required** (device sync and `/content` downloads need it).
- Docker to deploy the app.

## What this does
1. Gaming devices sync save files to a central location via Syncthing.
2. `romm_sync` detects new and modified saves and states in this "local library".
3. Matches your library with the content on your RomM instance.
4. Pushes new/changed files to RomM and, unless the sync folders are mounted read-only, pulls RomM-side changes (for example web player saves) back into the sync folders. Files changed on both sides are held for you to resolve in the Web UI.

How sync decisions and edge cases are handled: [docs/SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md).

```
Gaming Devices (RetroArch, etc.)
         ↓ (Syncthing)
    Central Sync Folder
         ↕ (romm_sync watches)
    RomM Database (via API)
    + (Optional and Separate) Backup Location
```

# Quickstart
Download `docker-compose.yml`, `.env.example`, and `platform_mapping.yaml` to a directory of your choice. Rename `.env.example` to `.env` and set `env_file: .env` in the compose file (it works as written too). The compose file pulls the latest image and should not need other edits; everything is configured in `.env`.

## Supported Folder Structures
I wrote this mainly for my uses, so it's probably not taking every possible folder structure into account.

### RetroArch
It supports two specific settings in RetroArch's `Saving` menu.

**Recommended: saves by content directory, states by content directory and core.** In RetroArch, turn on "Sort Save Files into Folders by Content Directory", and both "Sort Save States into Folders by Content Directory" and "by Core Name". Saves (`.srm`) work in any core of a platform, so one flat folder per platform serves every device, including firmware that keeps saves per core (MinUI, NextUI, muOS Pickles). States only load in the core that wrote them, so they need the core folder.

Keep saves and states in separate parent folders (`SAVE_SYNC_FOLDER` and `STATE_SYNC_FOLDER`).

Other layouts still sync with RomM: saves sorted by core, flat states, or a mix, and a single library can have some files flat and some in core folders. Files in a core subfolder within a platform directory ("content directory") are sent to RomM with that core listed as their emulator.

Saves and states can also share one parent folder (`ALL_SYNC_FOLDER`). Either way, files are sorted by platform folder first, with an optional core folder inside:
```
{SYNC_FOLDER}/
├── Nintendo 64/
│   ├── Game Name.srm
│   ├── Game Name.state
│   └── Game Name.state.png
└── Game Boy Advance/
    ├── Another Game.srm            (flat)
    └── mGBA/                       (sorted by core)
        ├── Game Name.srm
        ├── Game Name.state
        └── Game Name.state.png
```
See the [Configuration Guide](CONFIGURATION_GUIDE.md#sync-folder-layouts) for the single vs separate parent layouts and [possible incompatibilities](CONFIGURATION_GUIDE.md#possible-incompatibilities).

### Standalone Emulators
Beginning with v3.1.0, RomM-Syncthing-Sync will sync save data from standalone emulators into RomM as well. Since each of these emulators use non-standard directory structures, this feature requires a special third folder to be bind mounted into the container (`- ${STANDALONE_EMU_SYNC_FOLDER}:/external_emu`). Within that folder, the same platform matching rules via `platform_mapping.yaml` will apply, and the app has special logic for all supported standalone emulators. 

Currently supported: 
- Switch via [Peanuts Native](https://github.com/igawa6/peanuts-native). 

More of these are coming as I get around to them.

### Assumptions 

The implicit assumption is that the game files (ROMs, with one M) on your device are *already* the same files as the ROMs in your RomM library (this can be a bit more flexible with standalone emulators but YMMV). Set up your RomM library before trying to run this app. If your platform folder names differ from RomM's, see [Platform mapping](CONFIGURATION_GUIDE.md#platform-mapping).

## Default configuration
By default the app runs in `watch` mode: a full sync at startup, then incremental syncs 60 seconds after file activity stops, plus a check of RomM for changes made on its side every 30 minutes. The Web UI is on port 8080 and the history database lives in `DATA_DIR`.

A minimal `.env`:
```
ROMM_URL=http://RomM-app:8000
ROMM_AUTH_TYPE=api
ROMM_API_TOKEN=your-token
ROMM_SNAPSHOTS=true  # this default to false so a migration is not forced. Will start defaulting to true in 3.2.0.

# Either these two...
SAVE_SYNC_FOLDER=/path/to/saves
STATE_SYNC_FOLDER=/path/to/states
# ...or just ALL_SYNC_FOLDER=/path/to/saves-and-states -- this is supported instead of both folders for sync but not recommended for best results with the automatic syncthing configurator
# Optional: saves from standalone emulators (Switch via Peanuts Native). Also uncomment its mount in docker-compose.yml.
# STANDALONE_EMU_SYNC_FOLDER=/path/to/standalone_emu

PLATFORM_MAP_FILE=./platform_mapping.yaml
DATA_DIR=./romm_sync_data

# Central Syncthing: Required for the Syncthing Share Wizard and recommended either way.
# If connected, the web UI can track which device changed each save on each sync event.
SYNCTHING_URL=http://syncthing:8384
SYNCTHING_API_KEY=your-syncthing-api-key

# Web UI login (recommended)
WEBUI_USERNAME=admin
WEBUI_PASSWORD=a-strong-password
WEBUI_API_KEY=output-of-openssl-rand-hex-32
```

Generate the API key with `openssl rand -hex 32`. It lets scripts and agents call the API without the password. Set all three or none: romm_sync refuses to start with only some of them.
See the [Configuration Guide](CONFIGURATION_GUIDE.md) for [RomM authentication](CONFIGURATION_GUIDE.md#romm-configuration), [sync modes](CONFIGURATION_GUIDE.md#sync-mode), and [all optional variables](CONFIGURATION_GUIDE.md#optional-variables).

## Spin it up!
Run the following from a terminal.
```bash
cd {YOUR_DIRECTORY_OF_CHOICE}
docker compose up -d
```

That should be it. Now it should just work™, and you should soon see all your saves and states in RomM!

## Web UI
Open `http://<host>:8080`. It shows the last sync, files that changed on both sides ("Needs you"), both libraries, and a per-game history.

<table>
  <tr>
    <th>Dark</th>
    <th>Light</th>
  </tr>
  <tr>
    <td width="50%"><img src="docs/webgui-images/webgui_overview-dark.png" alt="Web UI overview, dark theme" /></td>
    <td width="50%"><img src="docs/webgui-images/webgui_overview-light.png" alt="Web UI overview, light theme" /></td>
  </tr>
</table>

Below "Needs you", a "Last Synced" row shows the games whose files moved most recently. Under it, the sync overview lists every game once, grouped by platform or status, with both sides in one row and the device that last changed each file. A search box finds games, files and platforms (by any name in your platform mapping, so `gba` or `mame` work). Files with an open issue are highlighted.

![Sync overview: every game grouped by platform, both sides in one row](docs/webgui-images/webgui_sync-overview.png)

### Conflict Resolution Features
Files that differ between the two sides, downloads RomM can't deliver, and Syncthing's own `.sync-conflict` copies can all be settled from the same page.

<table>
  <tr>
    <th>Differences</th>
    <th>RomM files not downloaded</th>
    <th>Syncthing conflict copies</th>
  </tr>
  <tr>
    <td width="33%"><img src="docs/webgui-images/webgui_romm-differences-overview.png" alt="Files that differ from RomM's copy" /></td>
    <td width="33%"><img src="docs/webgui-images/webgui_heldrommdownload-overview.png" alt="A RomM file not downloaded" /></td>
    <td width="33%"><img src="docs/webgui-images/webgui_syncthingconflict-overview.png" alt="Syncthing conflict copies" /></td>
  </tr>
</table>

The full walkthrough, including resolving differences and RomM files that were not downloaded, is in [docs/WEBUI.md](docs/WEBUI.md). See [Web UI](CONFIGURATION_GUIDE.md#web-ui) for push-only vs two-way mode, conflict resolution, and the [history database](CONFIGURATION_GUIDE.md#history-database).

### Security Notice
This dashboard supports HTTP Basic Auth and an API key (see the [Configuration Guide](CONFIGURATION_GUIDE.md#optional-variables)) as simple security. I do not expose any of my ports and I don't plan to set up extra security to account for it, nor have I done additional security hardening beyond the basics (see [WEBUI.md](docs/WEBUI.md)). **Please keep this on your LAN only unless you know what you're doing and have your own auth middleware.** I would recommend using a reverse proxy with HTTPS regardless.

### Warning
With a two-way sync, this application now has the potential to *delete your saves*. Backups are always taken, placed in `/data/backup`, and no destructive operation is ever performed without user intervention, but please make your own backups and use Syncthing file versioning as cheap insurance. I am not responsible for anything you accidentally delete.

### Not affiliated with RomM
romm_sync is an unofficial, independent companion for [RomM](https://romm.app). It is not affiliated with, endorsed by, or part of the RomM project. The RomM logo shown in the web UI's Tools menu links to your own RomM instance and is used unmodified under the [RomM brand guidelines](https://docs.romm.app/5.4.0/about/brand-guidelines/) to show that this tool integrates with RomM.

Third-party data and credits: see [NOTICE](NOTICE).

## This is *still* not a full RomM client
It syncs saves between your Syncthing library and RomM, and the [Share Wizard](docs/SYNCTHING_SETUP.md) can set up Syncthing shares for your devices, whether you're starting fresh or already have a setup. It doesn't launch games or manage ROMs; use RomM or clients like Grout and Argosy for that.

## Known Issues
See [Known issues](CONFIGURATION_GUIDE.md#known-issues).

## Roadmap/Idea Dump Zone

### General
- Improve conflict detection to try to automate more choices where it makes sense to be opinionated.
- Clearer docs on save formats, to help avoid annoyances caused by wrong settings in external emulators that may write duplicate save files in a different file format back to RA directories (e.g. pokedaisy, GBA DS).
- (maybe) Batocera support for the Syncthing configuration wizard (going from an organized directory to Batocera/Knulli's single lumped folder)
- UI management of games that didn't get a match: overrides, ignore lists, etc.

### RomM Integration
- Option to use Sigil's metadata to help auto-identify ROMs (?)
- Multiple user support: I've been toying with this and have a way using YAML files and nested folder structures. I'm going to explore whether it makes sense to pursue a unified UI approach, i.e. user logins maintained by this app that then link to RomM.

### Standalone Emulators and Platform Support
#### Solved, not released
- **Asterwake/Banana Native Switch 2** Similar to Peanuts Native. I tested this with DK Bananza and OoT, syncing Asterwake (Android) with DKB Recomp and Longshot (Windows) and RomM. Takes some careful file export settings in Asterwake to make it work with Windows recomps too, but it's very doable and already works with RomM, the same as Peanuts Native.
- **ARMSX2** A working method to extract game saves out of memory cards and upload them to RomM. Not tested yet (hence not released). Bringing those back into ARMSX2 is still needed for recovery.

#### Not solved
- **3DS** Azahar/RF. Faces a similar problem to Eden, in that saves are embedded in obscure directories on NAND paths. Might be able to make it work. States already work. Plan to look at Thread3d too.
- **Dolphin** Standalone is probably not going to happen unless the Dolphin team fixes its scoped storage limitation. I will formally add support for its libretro core.
- **PC** Droid Deck with its native Syncthing support should be possible. GameNative probably not, unless you do manual exports. Not tested yet, because these typically use Steam Cloud saves anyway.
