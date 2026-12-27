# Syncthing setup

## Overview

The Syncthing Share Wizard is a web UI wizard that sets up save and state syncing for your handhelds. It:

- Reads your library. An empty one is filled from RomM, or created as empty platform folders using ES-DE's names.
- Splits out per-platform and per-core folders into the shares each supported firmware needs.
- Creates those shares on your central Syncthing and adds every device you select, laid out for its firmware.
- Optionally, with a device's Syncthing URL and API key, accepts the shares on the device and turns on file versioning. Without them you accept the shares by hand.

It never deletes files or touches RetroArch's configs. Open it from the Tools button (the grid icon in the top bar): **Syncthing Share Wizard**.

## Prerequisites

- **Central Syncthing URL and API key** (Syncthing GUI, Actions, Settings). Blank fields use `SYNCTHING_URL` and `SYNCTHING_API_KEY`.
- **Permissions:** romm_sync and Syncthing must be able to write each other's files. See [Files](../CONFIGURATION_GUIDE.md#files).
- **Devices paired** with the central Syncthing. With none paired, the wizard still creates the shares for devices you add later.
- **A supported folder layout.** Recommended: [separate save and state folders](../CONFIGURATION_GUIDE.md#separate-save-and-state-parents-recommended), with [saves per platform and states per platform and core](../CONFIGURATION_GUIDE.md#sorting-by-core-and-content-directory). With one shared folder (`ALL_SYNC_FOLDER`) only the 1:1 profiles are offered.

## Using the wizard

### New library

For an empty library. The wizard creates the platform folders, fills them from RomM, then shares them with your devices.

In RetroArch, turn on "Sort Save Files into Folders by Content Directory", and both "Sort Save States into Folders by Content Directory" and "by Core Name". The layout you pick in the wizard has to match these settings. It applies only to platform folders that hold nothing yet; the rest follow what is already on the server. Anything but the recommendation shows "Custom layout" with **Use recommended**.

**1. Empty Library card.** When the app starts with no platform folders under either root, Needs You shows this card. It stays until you finish the wizard. **Get started** opens it.

![Empty Library card](syncthing-setup-shots/01-empty-library.png)

**2. Library.** Pick the platforms to create. **From RomM** lists platforms that have ROMs. Those RomM holds saves or states for are ticked and show file counts, or all are ticked when RomM holds none. **ES-DE folders** offers ES-DE's default folder names and is the starting tab when RomM has no platforms or can't be reached. Shift-click selects a range.

![Library step](syncthing-setup-shots/02-library.png)

**3. Layout.** Choose saves by platform or by platform + core, and the same for states. With RomM files picked, the step previews where each file lands and the button reads **Fill N files from RomM**. Otherwise it reads **Create N folders**.

![Layout step with the RomM fill preview](syncthing-setup-shots/03-layout.png)

Either button creates a folder per platform under both roots. A fill also downloads the saves and states into your layout. It is an ordinary pull and never uploads. **Set up Syncthing →** continues. The folders and files stay if you exit, and none of this touches Syncthing.

![Your library is ready](syncthing-setup-shots/04-layout-ready.png)

**4. Connect.** Enter the central Syncthing's URL and API key, or leave them blank for the configured ones. **Syncthing Folder Paths** shows each root as this app and Syncthing see it. Check it after connecting (Back from Devices returns here).

![Connect step with Syncthing Folder Paths open](syncthing-setup-shots/05-connect.png)

**5. Devices.** Tick each handheld and pick its firmware: RetroArch 1:1, muOS Pickles, muOS RetroArch 1:1, or MinUI / NextUI. Optionally add the device's Syncthing URL (prefilled from the address it connects from, when direct) and API key. **Test connection** checks that the device is reachable, the key works and it is the device you picked. The save icon remembers the URL and key. **File Versioning** is on by default and only applies with a URL and key.

![Devices step](syncthing-setup-shots/06-devices.png)

**6. Platforms.** For each device that takes slices, tick the platforms to share. All start ticked, and at least one is needed. Per-core firmware shows a core menu on each ticked platform (the Brick's `gba` menu below). The **Save Syncing** and **State Syncing** cards say what the device gets for your layout. Devices that take whole folders (the 1:1 profiles) skip this step.

![Platforms step with a core menu open](syncthing-setup-shots/07-platforms.png)

**7. Conflicts.** Existing shares that would give a device the same files twice. A new library usually has none. See [Edge cases](#edge-cases).

**8. Apply.** The plan per device: each server folder and where it maps on the device. Nothing changes until you press **Apply to Syncthing** and confirm. If everything went through the wizard closes. If a device couldn't take its shares it stays open and lists why.

![Apply step](syncthing-setup-shots/08-apply.png)

| Marker | Meaning |
|---|---|
| New (dot) | The share doesn't exist on the central Syncthing yet; Apply creates it |
| Device Added (dot) | The share exists; this device will be added to it |
| Unchanged (dot) | Nothing to do |
| Will Create | The server folder doesn't exist yet; Apply makes it |
| Unconfirmed | The folder name on the device is a guess |
| Why is this shared twice? | A second share of the same server folder, for a device that keeps one folder per core |

### Existing library

For a library that already has platform folders. Open the wizard from **Tools**, **Syncthing Share Wizard**. It starts at Connect, with no Library or Layout steps. Platforms shows the layout it detected (a root with no files yet asks you), and Needs You lists differences under **Library Structure**. These are notes; everything still syncs with RomM.

1. **Connect.** As above.
2. **Devices.** Tick the devices to set up (each shows its share count) and pick its firmware. The firmware decides where each share lands on the device ([how](#on-device-paths)). The roots come from Connect ([how](#finding-your-folders)). With a device URL and API key the wizard accepts the shares on the device. Without them you do. **RetroArch 1:1** has no fixed folder, so it also asks for RetroArch's saves and states folders on the device (Settings, Directory). With those and the URL and key, the wizard accepts the shares there. Leave a folder blank to accept that share on the device yourself. Unticked devices are left alone.
3. **Platforms.** Each device starts with the platforms it already has shares for, marked with a green dot. The **Shared** filter lists them.
4. **Conflicts.** Overlapping shares, each with a tick box. Ticked rows take that device off the old share when you apply. The share and its files stay.

   ![Conflicts step](syncthing-setup-shots/09-conflicts.png)

5. **Apply.** Only what is missing is added. The list can also show **Removed** and **Kept** (your conflict choices) and **Skipped** (the device's existing shares the plan doesn't cover, with the reason).

   ![Apply step with a removal and a skipped share](syncthing-setup-shots/10-apply-existing.png)

   For RetroArch 1:1 with no folder entered, the folder header reads "RetroArch saves folder" with no path. Apply still creates the share on the central Syncthing with the device added, then stays open and lists each share left for you: accept it on the device and choose RetroArch's folder.

## How it works

### Finding your folders

Syncthing may see your sync folders under other paths (another container or machine). On Connect the app places a hidden anchor folder in each root (`.romm-sync-<id>-save` and `-state`, each with a README) and browses Syncthing's folder listing until it finds them. The folder holding an anchor is that root as Syncthing sees it. The search starts from paths you entered, `SAVE_SYNC_FOLDER` / `STATE_SYNC_FOLDER` and its own guess, then from `/`, and gives up after a limited search. A new install ID replaces older anchors.

Each root ends up with one status under **Syncthing Folder Paths**:

| Status | Meaning | What you do |
|---|---|---|
| Found | The anchor turned up at that path | Nothing |
| Not confirmed | A path you entered or the wizard guessed, but no anchor is there | Check it. The wizard stops once; press Connect again with the same paths to go on anyway |
| Not found | Nothing entered, nothing found | Enter each path as Syncthing sees it and connect again |

In push-only mode the app can't write the anchor, so a root can reach Not confirmed at best. Check the paths yourself.

Whole-root shares ignore `/.romm-sync-*`, so devices never receive the anchors. They are safe to leave; deleting one only means the wizard asks for the path again. Shares already on your Syncthing are matched by path and reused, never duplicated.

### On-device paths

Your saves and states roots hold everything, laid out as `<root>/<platform>/[<core>/]<files>`. A device that keeps the RetroArch layout gets a whole root. Other firmware gets narrower shares carved out of it, one per platform or per platform and core. These overlap the whole-root shares on the server on purpose. Platforms are the folders your platform map or RomM library knows, empty ones included.

| Firmware | Saves | States |
|---|---|---|
| RetroArch 1:1 | Whole saves folder, at the folder you enter (or pick on the device) | Whole states folder, at the folder you enter (or pick on the device) |
| muOS RetroArch 1:1 | `/run/muos/storage/save/file` | `/run/muos/storage/save/state` |
| muOS Pickles | `/run/muos/storage/pickles/sram/<core>/<platform>/`, one share per picked core | Not synced |
| MinUI / NextUI | `/mnt/SDCARD/Saves/<TAG>/` | `/mnt/SDCARD/.userdata/shared/<TAG>-<core>/` |

`/run/muos/storage` is whichever SD card muOS keeps its data on. `<platform>` on muOS is the server's folder name. `<TAG>` is the system's pak tag (`GBA`, `SFC`, `PS`), following MinArch's own folders.

#### Cores, saves and states

**Core menu.** Per-core firmware (muOS Pickles, MinUI / NextUI) shows the cores it keeps each ticked platform's files per, default first. Tick any number; at least one stays ticked. Untouched, the picks are the cores whose folders the server already has, else every MinUI pak core (they all ship) or muOS's default. One set of ticks covers saves and states. A platform with no cores shows "Platform folder only" and is shared as one folder.

**Saves**
- *Flat* (saves directly in `<root>/<platform>/`): that folder is shared once per picked core, into each core's folder on the device. GBA on NextUI gets a second share of the same server path for the MGBA pak.
- *Sorted by core* (only core folders, no save directly in the platform folder): each server core folder goes only to the device folder of the same core. Core folders the firmware has no core for are skipped. To use one core's saves in another core, tick the second core and choose **Saves from**. That folder is shared again; nothing is copied.
- *New platform with saves by platform + core*: each ticked core gets an empty `<platform>/<core>/` on the server, named as RetroArch names it (`mGBA`, `gpSP`, `PCSX-ReARMed`).
- A platform with both save files and core folders counts as flat.

**States are always per core.** Each picked core gets `<platform>/<core>/`, created empty on the server if missing, and shared to `<TAG>-<core>` on MinUI/NextUI. A core is never fed from another core's folder. Loose states beside core folders stay off the device. A platform with only loose states, or kept by platform, is skipped.

#### Firmware notes

**Unconfirmed names.** When no device folder name can be worked out (a platform with no MinUI tag, or a muOS platform with no known core, 3DO for example), the name is a guess and tagged **Unconfirmed**. The share is made on the central Syncthing but not accepted on the device.

**Nintendo DS on muOS** runs in standalone DraStic, so its saves go to `/run/muos/storage/save/drastic/backup`.

**muOS Pickles** lists every core muOS ships for the platform. Pickles only creates a core's folder once a game is played with it, so the wizard can't find it on the device: pick the cores you play with. To drop a core later, remove that share on the device and apply again. If the device's core folder already holds a save (an empty memory card from a test launch, say), Syncthing treats it and the server's copy as two versions and the newer one wins. Move it out first.

**muOS RetroArch 1:1** is for muOS devices that play through RetroArch, which needs the same sort settings as the library. Pickles and RetroArch states don't load in each other, so pick one profile per device.

**RetroArch 1:1** (Android, Knulli) has no fixed folder, since the wizard can't know where RetroArch keeps its saves and states on the device. Enter RetroArch's saves and states folders on the Devices step and, with the device's URL and key, Apply accepts the shares there. The folder must match RetroArch's directory settings and sort options; a wrong path syncs into a folder RetroArch never reads. Leave it blank and Apply lists the share for you to accept on the device.

### Genesis and Mega Drive

`genesis/`, `megadrive/`, `md/` and `megadrivejp/` all sync to RomM's `genesis` platform. Files that exist only in RomM download into `genesis/`, unless it is empty or missing and another of these holds files.

With both `genesis/` and `megadrive/`:

- 1:1 profiles and muOS Pickles get both folders, under the same names.
- MinUI / NextUI gets one, as `MD`: the folder the device already shares, else `genesis/`.
- A file that differs between the two pauses that game until you keep one copy under **Needs You**.

**Consolidate** (Needs You, Library Structure) merges them into `genesis/`; the newest file wins and the other is backed up.

- `megadrive/` shares are re-pointed to `genesis/`. This needs each device's URL and API key, with the device online. The folder on the device doesn't change.
- On 1:1 devices the files move to `genesis/`, so rename a `megadrive` ROM folder to `genesis` or those games start with no save.

### What it can and can't do

**It can**
- Create shares on the central Syncthing for each slice a device needs, add devices to shares that exist at the same path, and create the empty server folder a plan calls for.
- Accept shares on a device when you give its own Syncthing URL and API key (for RetroArch 1:1, also its folders).
- Turn on staggered versioning where a share has none: 30 days on the central Syncthing, and 14 days on the device when **File Versioning** is ticked. Existing versioning is never changed.
- Put its shares in the Syncthing folder group named by `SYNCTHING_SYNC_FOLDER_GROUP` (default `RomM-Syncthing-Sync`; empty for none). Shares already in a group keep it. Folder groups need Syncthing 2.1+ and are ignored by older versions.
- Start a new muOS Pickles share on the device with ignore patterns for Pickles' sidecar files (`*.sum`, `*.bk*`, `*.state*`, `*.png`, and similar). A share is created paused and un-paused once the patterns are in. A share you accepted by hand gets the missing patterns on the next Apply; your own patterns are kept.
- With no devices paired, create the shares for devices you add later ("Server only").

**It can't**
- Delete files or remove a share. Its only removal is taking a device off an overlapping share, and only if that row is ticked in Conflicts.
- Change RetroArch's settings on any device.
- Offer anything but the 1:1 profiles when saves and states share one folder.
- Undo central changes when a device fails. Device problems are shown in the wizard and logged as warnings.

**Credentials.** A stored API key is only used with the URL it belongs to. Leave the URL blank or type the configured one to use the stored central key. Any other URL needs its key typed in, so a request can't aim a stored key at another host. A device's saved URL and key work the same way. Saved keys are never sent back to the browser.

**Untested.** muOS on a single SD card, and creating a share on a muOS device. The muOS paths are confirmed only on a CubeXX with two cards.

## Edge cases

Each entry is a situation and what the wizard does about it.

- **Overlapping shares.** A device keeps an old share that contains, or sits inside, one of its new shares, so it would get the same files twice. Conflicts lists "Remove *device* from *share*", ticked by default. Removal deletes no files and leaves the share in place. Unticked rows are kept and shown as **Kept**. A muOS Pickles device with a RetroArch whole-root share beside its Pickles shares is not flagged, since that share lands in RetroArch's own folders.
- **Existing shares outside the plan.** Never touched. The Apply screen lists them as **Skipped** with a reason:

  | Reason | Meaning |
  |---|---|
  | Off-Layout (Library) | Under a root but not in a platform folder the library knows, like `STATES/gba-mgba` |
  | Platform Not Picked | For a platform you didn't tick |
  | Whole Folder | A whole-root share on firmware that takes slices |
  | No Matching Core | A server core folder this firmware has no core for |
  | Flat States | States not sorted by core, so per-core firmware can't take them |
  | Unknown Core Folder | A picked core with no known RetroArch folder name (a few Pickles cores), so no server folder can be created |
- **A path already shared on the device under another folder.** The share isn't accepted there, and the message names the folder in the way. If it syncs with this server, remove it on both sides so the server can manage the path. If not, remove it on the device. A muOS path under an SD card's own mount counts as the same folder.
- **A platform with both loose files and core folders.** It counts as flat, and Needs You lists it under Library Structure with a **Fix** button. Fix previews every file and moves nothing until you confirm. Moved saves keep their sync history, and a save moved into a core folder is re-filed in RomM under that core. Each loose state goes to the folder of the core that wrote it, read from the state's header. A file whose target name is taken stays where it is.
- **A handheld that can't be reached.** The server and the other devices still get everything. The device's problem is listed, for example "Connection error: Odin unreachable at http://odin:8384. Its shares weren't accepted." or "403 Forbidden: Brick rejected the API key. Its shares weren't accepted." Run Apply again once it is fixed.
- **Syncthing refuses a share during Apply.** The wizard stops with the error and "Some changes may already be applied." An empty server folder it just created for that share is removed again. Earlier changes stay.
- **Running Apply again.** Safe. Shares already in place are left unchanged, on the server and the device. Run it again after a device accepts a share, a core folder appears, or you remove a clashing share.
- **A step failed after the share was created.** Run Apply again. A muOS share left paused with no ignore patterns (the device went to sleep mid-setup) gets its missing patterns and is un-paused. A whole-root share missing its `/.romm-sync-*` ignore gets it. A share you paused yourself that already has every pattern stays paused.
- **Closing the wizard.** Close, Escape or a click outside asks "Are you sure you want to exit?" and, if confirmed, resets every pick. Opened from Tools, closing on the first step skips the question. Folders the Library step already created stay, and Back can't go past that point.
- **The fill finds a file already there.** An existing file with the same name but different contents is left alone and shows up in Needs You. A RomM file whose bytes are already in the folder under another name (a web player or Grout upload) is not downloaded again.
- **Push-only mode.** The wizard can't create folders, so the Layout step fails and an Apply that needs a new server folder is refused. Root paths can't be verified either (see above).
- **RomM unreachable.** The Library step starts on the ES-DE folders tab, with no file counts.
