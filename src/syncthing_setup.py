"""Plan and apply Syncthing shares on the central (server-side) Syncthing so a handheld gets its saves and states.

The server holds two wide "import" folders, the saves root and the states root, laid out as RetroArch writes them with
"sort saves by content directory" and "sort states by content directory + core": `<root>/<platform>/[<core>/]<files>`.
Each device profile says which slice of those roots it can take as an "export" share:

- tree:          the whole root (RetroArch frontends that keep the same layout, e.g. Android RetroArch, ES-DE)
- content:       one share per platform folder, `<root>/<platform>`
- content_core:  one share per platform+core folder, `<root>/<platform>/<core>` (MinUI/NextUI keep one flat folder per emulator)

Recommended layout: saves per platform (flat), states per platform and core. A platform folder that holds nothing yet
follows the layout picked in the wizard; anything else follows what is already on the server.
Firmware that files saves in its own folders (MinUI/NextUI, muOS Pickles) gets the cores picked per platform on that device:
flat saves (any save directly in `<root>/<platform>`) are shared once per picked core. Saves sorted by core are strict: each
server core folder goes to the same core, and a picked core without one gets only the folder the wizard names as its source.
States are always strict: one core folder per picked core, created if missing (named as RetroArch names it); a platform with
only loose states reaches no per-core firmware. A kind set to None is not synced on that firmware. When saves and states share
one folder, only whole-root (tree) profiles apply.

Shares are made on the central instance; a device whose own Syncthing URL and API key are given also gets them accepted.
Syncthing sees the sync folders under its own bind mounts, so its roots are asked for separately from this app's mount points."""
import os
import re
import shutil
from collections import defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

import requests

from .config import IGNORED_EXTENSIONS
from .cores import MINUI_PAKS, MINUI_TAGS, RETROARCH_FOLDERS, normalize_core
from .library_classes import LibraryScanner, RetroGameServer
from .syncthing import vote_root
from .text import plural

KINDS = ("save", "state")
PROFILES = {
    "retroarch_tree": {"short": "RetroArch 1:1", "label": "1:1 mapping between Syncthing and this device",
                       "save": "tree", "state": "tree", "base": {"save": None, "state": None}},
    # /run/muos/storage is whichever SD card muOS keeps its data on. Pickles states only load in Pickles, so none are synced.
    "muos": {"short": "muOS Pickles", "label": "Saves per platform into Pickles core folders, no states",
             "save": "content", "state": None,
             "base": {"save": "/run/muos/storage", "state": None},
             "ignore": ["*.sum", "*.bk[0-9]*", "*.tmp", "*.state*", "*.png", "*.sync-conflict-*", "*~[0-9]*", ".DS_Store"]},
    "muos_retroarch": {"short": "muOS RetroArch 1:1", "label": "1:1 mapping into muOS RetroArch's save and state folders",
                       "save": "tree", "state": "tree",
                       "base": {"save": "/run/muos/storage/save/file", "state": "/run/muos/storage/save/state"}},
    "minui": {"short": "MinUI / NextUI", "label": "Exports to match Minarch (saves and states per core)",
              "save": "content", "state": "content_core",
              "base": {"save": "/mnt/SDCARD/Saves", "state": "/mnt/SDCARD/.userdata/shared"}},
}
RECOMMENDED_LAYOUT = {"save": "platform", "state": "core"}
SERVER_ONLY = "server-only"  # an assignment with no device: its shares are created on the central Syncthing for devices added later; extras are "server-only:2", ...


def is_server_only(device: str) -> bool:
    return device.split(":")[0] == SERVER_ONLY
# Cores muOS ships per platform (the non-"extra" ones in its core.json, default first), as Pickles names the save folder.
# Keys are platform map names.
PICKLES_CORES = {
    "gb": ("gambatte", "gearboy", "mgba", "sameboy"),
    "gbc": ("gambatte", "gearboy", "mgba", "sameboy"),
    "gba": ("mgba", "gpsp"),
    "nes": ("fceumm", "fceunext", "nestopia", "quicknes"),
    "fds": ("fceumm", "nestopia"),
    "snes": ("snes9x", "chimerasnes", "pocketsnes", "snes9x2002", "snes9x2005_plus"),
    "genesis": ("genesis_plus_gx", "genesis_plus_gx_expanded", "genesis_plus_gx_wide", "picodrive"),
    "segacd": ("genesis_plus_gx", "genesis_plus_gx_wide", "picodrive"),
    "sega32": ("picodrive",),
    "gamegear": ("picodrive", "gearsystem", "genesis_plus_gx", "smsplus"),
    "sms": ("smsplus", "gearsystem", "genesis_plus_gx", "picodrive"),
    "tg16": ("mednafen_pce_fast", "mednafen_pce"),
    "turbografx-cd": ("mednafen_pce_fast", "mednafen_pce"),
    "supergrafx": ("mednafen_supergrafx", "mednafen_pce", "geargrafx"),
    "psx": ("pcsx_rearmed", "duckstation", "swanstation"),
    "n64": ("mupen64plus_next",),
    "sg1000": ("genesis_plus_gx", "bluemsx", "gearsystem"),
    "pokemon-mini": ("pokemini",),
    "virtualboy": ("mednafen_vb", "vb"),
    "neo-geo-pocket": ("mednafen_ngp", "race"),
    "neo-geo-pocket-color": ("mednafen_ngp", "race"),
    "neogeoaes": ("fbneo", "fbalpha2012_neogeo"),
    "wonderswan": ("mednafen_wswan",),
    "wonderswan-color": ("mednafen_wswan",),
    "lynx": ("handy", "mednafen_lynx"),
    "atari2600": ("stella2014", "stella"),
    "atari7800": ("prosystem",),
    "colecovision": ("gearcoleco", "bluemsx"),
    "msx": ("bluemsx", "fmsx"),
    "pico": ("picante8", "fake08"),
}

MINUI_SECOND_PAK = {"GBA": "MGBA"}  # both always ship, so a flat platform feeds both


# ES-DE's default ROM folders (github.com/retrogamecorps/ES-DE-Directories), offered when RomM has no platforms to start from.
# Its bios and emulators folders are not platforms.
ESDE_FOLDERS = tuple("""
    3do adam amiga amiga1200 amiga600 amigacd32 amstradcpc androidapps androidgames apple2 apple2gs arcade arcadia archimedes
    arduboy astrocde atari2600 atari5200 atari7800 atari800 atarijaguar atarijaguarcd atarilynx atarist atarixe atomiswave
    bbcmicro c64 cdimono1 cdtv chailove channelf coco colecovision consolearcade cps cps1 cps2 cps3 crvision daphne doom dos
    dragon32 dreamcast easyrpg electron epic famicom fba fbneo fds flash fm7 fmtowns gamate gameandwatch gamecom gamegear gb gba
    gbc gc genesis gmaster gx4000 intellivision j2me laserdisc lcdgames lowresnx lutro macintosh mame mark3 mastersystem megacd
    megacdjp megadrive megadrivejp megaduck mess model2 model3 moto msx msx1 msx2 msxturbor multivision n3ds n64 n64dd naomi
    naomi2 naomigd nds neogeo neogeocd neogeocdjp nes ngage ngp ngpc odyssey2 openbor oric palm pc pc88 pc98 pcarcade pcengine
    pcenginecd pcfx pico8 plus4 pokemini ports ps2 ps3 ps4 psp psvita psx pv1000 quake samcoupe satellaview saturn saturnjp
    scummvm scv sega32x sega32xjp sega32xna segacd sfc sg-1000 sgb snes snesna spectravideo steam stv sufami supergrafx
    supervision supracan switch symbian tanodragon tg-cd tg16 ti99 tic80 to8 triforce type-x uzebox vectrex vic20 videopac
    vircon32 virtualboy vpinball vsmile wasm4 wii wiiu windows windows3x windows9x wonderswan wonderswancolor x1 x68000 xbox
    xbox360 zmachine zx81 zxspectrum
""".split())
FOLDER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$")


# Syncthing may run elsewhere (another container, the host) and see the sync roots under other paths. Each root holds a
# hidden anchor folder named for this install, and the setup finds the roots by walking Syncthing's own directory
# listing (/rest/system/browse, which lists folders only) until it meets the anchors.
ANCHOR = ".romm-sync-"
ANCHOR_README = """This folder marks a romm_sync sync root. The Syncthing setup in romm_sync's web UI looks for it to learn
where Syncthing sees this folder. It is safe to leave here; deleting it only means the setup asks for the path.
"""
SKIP_DIRS = {"proc", "sys", "dev", "run", "usr", "lib", "lib32", "lib64", "libx32", "bin", "sbin", "etc", "boot", "snap", "lost+found"}
SEARCH_DEPTH = 6
SEARCH_BUDGET = 1500  # browse calls; each lists one folder


def lan_host(connection: dict) -> str:
    """The host a device connects from, when it is connected directly (a relayed address is the relay's)."""
    if not connection.get("connected") or "relay" in connection.get("type", ""):
        return ""
    return connection["address"].rsplit(":", 1)[0].strip("[]")


def place_anchors(local_roots: dict[str, Path | None], anchor_id: str) -> dict[str, str]:
    """Make sure each root holds its anchor folder; anchors of an earlier install id are replaced. Returns {kind: anchor name}."""
    names = {}
    for kind, root in local_roots.items():
        if not root:
            continue
        name = f"{ANCHOR}{anchor_id}-{kind}"
        for old in root.glob(f"{ANCHOR}*-{kind}"):
            if old.name != name:
                shutil.rmtree(old)
        (root / name).mkdir(exist_ok=True)
        (root / name / "README").write_text(ANCHOR_README)
        names[kind] = name
    return names


def init_library(roots: list[Path], platforms: list[str]) -> list[str]:
    """Create the platform folders under each sync root. Returns the folders that did not exist yet."""
    created = []
    for root in dict.fromkeys(roots):
        for platform in platforms:
            path = root / platform
            if not path.exists():
                path.mkdir(parents=True)
                created.append(str(path))
    return created


# staggered: only for folders that have no versioning; existing versioning is never changed
VERSIONING = {"type": "staggered", "params": {"maxAge": "2592000", "cleanInterval": "3600"}, "cleanupIntervalS": 3600}  # server, 30 days
DEVICE_VERSIONING = {**VERSIONING, "params": {"maxAge": "1209600", "cleanInterval": "3600"}}  # handheld, 14 days


def versioned(folder: dict, fallback: dict = VERSIONING) -> dict:
    """The folder's versioning if it has one, otherwise the fallback."""
    return folder["versioning"] if folder.get("versioning", {}).get("type") not in (None, "", "none") else fallback


def platform_names(platform: str, platform_map: dict) -> list[str]:
    """The platform map entry (slug and aliases) a folder belongs to, or just the folder name."""
    entries = ([slug, *(aliases or [])] for slug, aliases in platform_map.items())
    return next((names for names in entries if platform.lower() in {n.lower() for n in names}), [platform])


def minui_tag(platform: str, core_id: str | None, platform_map: dict) -> str | None:
    """MinUI/NextUI pak tag for a platform folder (and core), from the platform map's aliases and cores.MINUI_TAGS.

    A core with its own pak (mGBA ships as MGBA) uses that tag; otherwise the platform's alias that is a MinUI tag (snes -> SFC)."""
    if core_id and core_id.upper() in MINUI_TAGS:
        return core_id.upper()
    return next((n.upper() for n in platform_names(platform, platform_map) if n.upper() in MINUI_TAGS), None)


def pickles_cores(platform: str, platform_map: dict) -> tuple[str, ...]:
    """Cores muOS can save this platform with, its default first. Empty when unknown."""
    return next((PICKLES_CORES[n.lower()] for n in platform_names(platform, platform_map) if n.lower() in PICKLES_CORES), ())


def offered_cores(profile: str, platform: str, platform_map: dict) -> list[str]:
    """Cores the firmware keeps this platform's files per, its default first. Empty for whole-root firmware or an unknown platform."""
    if profile == "minui":
        tag = minui_tag(platform, None, platform_map)
        paks = [tag, *([MINUI_SECOND_PAK[tag]] if tag in MINUI_SECOND_PAK else [])]
        return list(dict.fromkeys(MINUI_PAKS[pak][0] for pak in paks if pak in MINUI_PAKS))
    return list(pickles_cores(platform, platform_map)) if profile == "muos" else []


def default_cores(profile: str, platform: str, local_roots: dict[str, Path | None], platform_map: dict) -> list[str]:
    """Cores picked when the wizard sends none, over every kind the firmware syncs and the library has: the cores the server already has folders
    for; saves sorted by core take only those (strict), anything else every MinUI pak (they all ship) or muOS's default."""
    offered, picked = offered_cores(profile, platform, platform_map), set()
    for k in [k for k in KINDS if PROFILES[profile][k] and local_roots.get(k)]:
        root = local_roots[k]
        matched = [c for c in offered if c in {normalize_core(f) for f in sorted_cores(root / platform)}]
        strict = k == "save" and core_folders(root / platform)
        picked |= set(matched or ([] if strict else offered if profile == "minui" else offered[:1]))
    return [c for c in offered if c in picked]


def sync_files(folder: Path) -> list[Path]:
    """Files directly in a folder that can be saves or states (and their screenshots). Syncthing conflict copies are not:
    they are settled under Needs You."""
    return sorted(e for e in folder.iterdir() if e.is_file() and not e.name.startswith(".") and e.suffix.lower() not in IGNORED_EXTENSIONS
                  and not LibraryScanner.SYNC_CONFLICT_PATTERN.match(e.name)) if folder.is_dir() else []


def sorted_cores(platform_dir: Path) -> list[str]:
    """Subfolders named for a known core."""
    return sorted(e.name for e in platform_dir.iterdir() if e.is_dir() and normalize_core(e.name)) if platform_dir.is_dir() else []


def core_folders(platform_dir: Path) -> list[str]:
    """Core folders of a platform whose saves are sorted by core: none when any save sits directly in the platform folder."""
    return [] if sync_files(platform_dir) else sorted_cores(platform_dir)


SINGLE_FOLDER_NOTE = "Saves and states share one folder, so only 1:1 sync works and states can't be matched to a core."


def library_layout(local_roots: dict[str, Path | None], known: set[str] | None = None) -> dict[str, str]:
    """How each root keeps its platforms: "platform", "core", "mixed", or "" while no platform holds anything."""
    layouts = {}
    for kind, root in local_roots.items():
        seen = set()
        for platform in subdirs(root, known) if root else []:
            loose, cores = sync_files(root / platform), sorted_cores(root / platform)
            if loose:
                seen.add("platform")
            if cores and (kind == "state" or not loose):
                seen.add("core")
        layouts[kind] = seen.pop() if len(seen) == 1 else "mixed" if seen else ""
    return layouts


def holds_files(platform_dir: Path) -> bool:
    return bool(sync_files(platform_dir) or any(sync_files(platform_dir / core) for core in sorted_cores(platform_dir)))


def shared_platforms(local_roots: dict[str, Path | None], platform_map: dict, matched: dict[str, set[str]]) -> dict[str, list[str]]:
    """RomM slug -> the platform folders that all feed it, for every slug fed by more than one. A folder feeds the platforms in
    `matched` (those its games are matched to), or without any, the one the platform map gives it. A folder name is one folder
    across the saves and states roots; folders without saves or states don't count."""
    server = RetroGameServer([], platform_map)
    folders = {p for root in local_roots.values() if root for p in subdirs(root) if holds_files(root / p)}
    by_slug = defaultdict(list)
    for folder in sorted(folders):
        for slug in sorted(matched.get(folder) or [server.romm_platforms(folder)[0].lower()]):
            by_slug[slug].append(folder)
    return {slug: names for slug, names in by_slug.items() if len(names) > 1}


def library_structure(local_roots: dict[str, Path | None], platform_map: dict | None = None,
                      matched: dict[str, set[str]] | None = None) -> list[dict]:
    """Where the sync folders differ from the layout device setup expects: {kind, platform, note}, kind and platform empty for the whole library.
    A note about folders that feed one RomM platform also has that `slug`, the `folders` and the `id` that dismisses it."""
    groups = {tuple(folders): slug for slug, folders in shared_platforms(local_roots, platform_map or {}, matched or {}).items()}
    notes = [{"kind": "", "platform": "", "folders": list(folders), "slug": slug, "id": f"folders:{'+'.join(folders)}",
              "note": f"{' and '.join(f'/{f}' for f in folders)} both sync to {slug}."
                      + (f" romm_sync uses /{slug}." if slug in folders else "")}
             for folders, slug in groups.items()]
    if local_roots["save"] == local_roots["state"]:
        return [{"kind": "", "platform": "", "note": SINGLE_FOLDER_NOTE}, *notes]
    for kind, root in local_roots.items():
        for platform in subdirs(root) if root else []:
            loose, cores = sync_files(root / platform), sorted_cores(root / platform)
            fix = {"fix": bool(loose and cores), "cores": cores}
            if kind == "save" and loose and any(sync_files(root / platform / c) for c in cores):
                note = "Saves are filed both loose and in core folders. Only the loose ones sync."
            elif kind == "state" and loose and cores:
                note = "Some states aren't filed by core. Only the ones in core folders are sent to per-core devices."
            elif kind == "state" and loose:
                note = "States aren't filed by core, so devices that need per-core folders can't receive them."
            else:
                continue
            notes.append({"kind": kind, "platform": platform, "note": note, **fix})
    return notes


def share_entries(profile: str, platform: str, folders: list[str], picks: list[str], by_core: bool, platform_map: dict,
                  kind: str = "save", sources: dict[str, str] | None = None) -> tuple[list[tuple], list[tuple[str, str]]]:
    """(parts, slot, core) for each share a MinUI/NextUI or muOS Pickles device needs for a platform, and what it skips as
    (folder, reason). `folders`: the platform's core folders on the server; `by_core`: the platform keeps this kind per core,
    else one flat folder is shared once per picked core.
    A picked core with no folder: saves sorted by core get only the core folder `sources[core]` names (shared again, so the
    device sees the same saves), else none; otherwise (states, or nothing on the server yet) the folder is created, named as RetroArch names it."""
    offered = offered_cores(profile, platform, platform_map)
    if not offered:  # no core names known for this firmware: one flat share, and sorted folders have nowhere to go
        return ([], [(f, "no matching core on this firmware") for f in folders]) if by_core else ([((platform,), 0, "")], [])
    picks = [c for c in picks if c in offered]
    if not by_core:
        return [((platform,), slot, core) for slot, core in enumerate(picks or offered[:1])], []
    have, sources = {normalize_core(f): f for f in folders}, sources or {}
    wanted, skipped = [], []
    for core in sorted(picks, key=lambda c: c not in have):  # a folder's own core takes its first share
        if core in have:
            wanted.append(((platform, have[core]), core))
        elif kind == "save" and folders:
            if sources.get(core) in folders:
                wanted.append(((platform, sources[core]), core))
        elif core in RETROARCH_FOLDERS:
            wanted.append(((platform, RETROARCH_FOLDERS[core]), core))
        else:
            skipped.append((core, "no RetroArch folder name known for this core"))
    slots: dict[tuple, int] = {}
    entries = []
    for parts, core in wanted:
        entries.append((parts, slots.setdefault(parts, 0), core))
        slots[parts] += 1
    used = {parts[1] for parts, _ in wanted}
    return entries, skipped + [(f, "no matching core on this firmware") for f in folders if normalize_core(f) not in offered and f not in used]


def target(scope: str, kind: str, parts: tuple[str, ...], core: str = "", profile: str = "",
           platform_map: dict | None = None) -> tuple[str, bool]:
    """Folder on the device, relative to the device's base folder for this kind, and whether the name could be derived.

    MinUI/NextUI: saves in Saves/<TAG>, states in .userdata/shared/<TAG>-<core> (minarch's core.saves_dir / states_dir).
    muOS: saves in pickles/sram/<core>/<platform>: the core the share feeds, else muOS's default for the platform.
    DS runs in standalone DraStic, which keeps its own folder."""
    if scope == "tree":
        return "./", True
    if profile == "muos":
        if "nds" in [n.lower() for n in platform_names(parts[0], platform_map or {})]:
            return "save/drastic/backup/", True
        cores = pickles_cores(parts[0], platform_map or {})
        save_core = core or (normalize_core(parts[1]) if len(parts) > 1 else next(iter(cores), "?"))
        return f"pickles/sram/{save_core}/{parts[0]}/", bool(core or cores)
    if profile == "minui":
        platform, core = parts[0], core or (parts[1] if len(parts) > 1 else "")
        core_id = normalize_core(core) if core else None
        tag = minui_tag(platform, core_id, platform_map or {})
        if kind == "save":
            return (f"{tag}/", True) if tag else (f"{platform}/", False)
        return (f"{tag}-{core_id}/", True) if tag and core_id else (f"{tag or platform}-?/", False)
    return "/".join(parts) + "/", True


def subdirs(path: Path, known: set[str] | None = None) -> list[str]:
    """Visible subfolders; with `known`, only those whose lowercased name is a known platform."""
    names = sorted(d.name for d in path.iterdir() if d.is_dir() and not d.name.startswith(".")) if path.is_dir() else []
    return [n for n in names if known is None or n.lower() in known]


def storage_path(path: str) -> str:
    """One spelling per muOS folder: a share added by hand under a card's mount is the same folder as under /run/muos/storage."""
    return re.sub(r"^/mnt/(mmc|sdcard)/MUOS/", "/run/muos/storage/", path.rstrip("/"))


def folder_id(kind: str, parts: tuple[str, ...]) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", "-".join(parts).lower()).strip("-")
    return f"rs-{kind}-{slug or 'all'}"[:64]


def folder_label(kind: str, parts: tuple[str, ...]) -> str:
    name = "_".join(re.sub(r"[^A-Za-z0-9]+", "", p).upper() for p in parts)
    return f"{name}_{kind.upper()}S" if name else f"{kind.upper()}S_ALL"


@dataclass
class Unit:
    """One share the plan wants: a path under a root, and the devices that should have it."""
    kind: str
    parts: tuple[str, ...]  # () for the whole root, (platform,) or (platform, core)
    path: str
    devices: list[str]
    action: str = "create"  # create | share | ok
    folder_id: str = ""
    label: str = ""
    add_devices: list[str] = field(default_factory=list)
    slot: int = 0  # >0: an extra share of the same path, for a device's second, third... core folder
    core: str = ""  # core folder this share feeds, for per-core devices
    create: bool = False  # the server folder does not exist yet; apply makes it
    note: str = ""  # why the share looks unusual, when it is intended
    targets: dict[str, str] = field(default_factory=dict)  # device id -> folder on the device, relative to its base
    unconfirmed: list[str] = field(default_factory=list)  # device ids whose folder name is a guess


def one_per_device_folder(units, snap: dict, st_roots: dict[str, str], platform_map: dict) -> None:
    """Two platform folders that would land in one folder on a device (genesis and megadrive both go to MD) would mix there, so
    the device gets one: the one it already takes a share of, else the one named for the platform."""
    by_target = defaultdict(list)
    for unit in units:
        for device, folder in unit.targets.items():
            by_target[device, unit.kind, folder].append(unit)
    for (device, _, _), rivals in by_target.items():
        if len({u.parts[:1] for u in rivals}) < 2:
            continue
        shared = [PurePosixPath(f["path"]) for f in snap["folders"] if device in {d["deviceID"] for d in f["devices"]}]
        taken = {path.relative_to(root).parts[0] for root in st_roots.values() if root
                 for path in shared if path.is_relative_to(root) and path != PurePosixPath(root)}
        kept = min((u.parts[0] for u in rivals), key=lambda p: (p not in taken, p != platform_names(p, platform_map)[0], p))
        for unit in rivals:
            if unit.parts[0] != kept:
                unit.devices.remove(device)
                del unit.targets[device]
            else:
                unit.note = f"Only /{kept} is shared: both folders use this one on the device."


def ungrouped(folder: dict, group: str) -> bool:
    """Whether `folder` should be put in `group`: no group is wanted when it is empty, and Syncthing before 2.1 has no folder groups
    and sends no `group` key, so only an empty one can be set."""
    return bool(group) and folder.get("group") == ""


class SyncthingSetup:
    def __init__(self, url: str, api_key: str, timeout: int = 10):
        if not url or not api_key:
            raise ValueError("Enter both a Syncthing URL and an API key.")
        self.url, self.headers, self.timeout = url.rstrip("/"), {"X-API-Key": api_key}, timeout

    def _call(self, method: str, endpoint: str, **kwargs):
        response = requests.request(method, f"{self.url}{endpoint}", headers=self.headers, timeout=self.timeout, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else None

    def locate_roots(self, anchors: dict[str, str], starts: list[str]) -> dict[str, str]:
        """{kind: the folder holding that kind's anchor, as Syncthing sees it}. Searches breadth-first from `starts`, then from /."""
        kinds = {name: kind for kind, name in anchors.items()}
        found, seen, calls = {}, set(), 0
        queue = deque([(start.rstrip("/") or "/", 0) for start in starts if start] + [("/", 0)])
        while queue and len(found) < len(anchors) and calls < SEARCH_BUDGET:
            folder, depth = queue.popleft()
            if folder in seen:
                continue
            seen.add(folder)
            calls += 1
            for child in self._call("GET", "/rest/system/browse", params={"current": f"{folder.rstrip('/')}/"}) or []:
                name = PurePosixPath(child.rstrip("/")).name
                if name in kinds:
                    found.setdefault(kinds[name], folder)
                elif depth < SEARCH_DEPTH and name not in SKIP_DIRS and not name.startswith("."):
                    queue.append((child.rstrip("/"), depth + 1))
        return found

    def snapshot(self) -> dict:
        status = self._call("GET", "/rest/system/status")
        return {"my_id": status["myID"], "home": status.get("tilde", "~"), "devices": self._call("GET", "/rest/config/devices"), "folders": self._call("GET", "/rest/config/folders"),
                "connections": self._call("GET", "/rest/system/connections")["connections"]}

    @staticmethod
    def info(snap: dict, local_roots: dict[str, Path | None], known: set[str] | None = None, platform_map: dict | None = None) -> dict:
        """Devices with the shares they already have, platform and core folders, a guess at Syncthing's own roots, and the
        save cores to choose from, per profile and platform."""
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        folders = [{"id": f["id"], "label": f["label"], "path": f["path"],
                    "devices": [names.get(d["deviceID"], d["deviceID"][:7]) for d in f["devices"] if d["deviceID"] != snap["my_id"]]}
                   for f in snap["folders"]]
        paths = [PurePosixPath(f["path"]) for f in snap["folders"]]
        platforms, guesses = {}, {}
        for kind, root in local_roots.items():
            plats = subdirs(root, known) if root else []
            platforms[kind] = {p: subdirs(root / p) for p in plats}
            # the compose file's host path is usually Syncthing's path too; otherwise vote on folders named like our platforms
            host = os.getenv(f"{kind.upper()}_SYNC_FOLDER", "").rstrip("/")
            ranked = vote_root(paths, set(plats))
            fallback = next((str(r) for r in ranked if str(r) not in guesses.values() and any(p.parent == r for p in paths if p.name in plats)), "")
            guesses[kind] = host if host and any(p.is_relative_to(host) for p in paths) else fallback
        devices = [{"id": d["deviceID"], "name": d["name"], "shares": [f["label"] for f in folders if d["name"] in f["devices"]],
                    "lan_host": lan_host(snap["connections"].get(d["deviceID"], {}))}
                   for d in snap["devices"] if d["deviceID"] != snap["my_id"]]
        single = local_roots["save"] == local_roots["state"]
        return {"my_id": snap["my_id"], "devices": devices, "folders": folders, "platforms": platforms, "root_guess": guesses,
                "single_folder": SINGLE_FOLDER_NOTE if single else "", "profiles": {k: v for k, v in PROFILES.items() if not single or v["save"] == "tree"},
                "layout": library_layout(local_roots, known),
                "cores": {profile: {p: {"offered": offered, "default": default_cores(profile, p, local_roots, platform_map or {}),
                                        "sources": {f: normalize_core(f) for f in core_folders(local_roots["save"] / p)} if local_roots["save"] else {}}
                                    for p in sorted({*platforms["save"], *platforms["state"]})
                                    if (offered := offered_cores(profile, p, platform_map or {}))} for profile in ("muos", "minui")}}

    @staticmethod
    def guess(snap: dict, st_roots: dict[str, str], device_id: str) -> dict:
        """Platforms a device already has shares for. Used to prefill a partial setup."""
        platforms = set()
        for root in st_roots.values():
            if not root:
                continue
            platforms |= {PurePosixPath(f["path"]).relative_to(root).parts[0] for f in snap["folders"]
                          if device_id in {d["deviceID"] for d in f["devices"]} and PurePosixPath(f["path"]).is_relative_to(root)
                          and PurePosixPath(f["path"]) != PurePosixPath(root)}
        return {"platforms": sorted(platforms)}

    @staticmethod
    def plan(snap: dict, local_roots: dict[str, Path | None], st_roots: dict[str, str],
             assignments: list[dict], known: set[str] | None = None, platform_map: dict | None = None,
             layout: dict[str, str] | None = None) -> tuple[list[Unit], list[dict]]:
        """What would change on the central Syncthing, deduped across devices: one share per path, with every device that wants it.

        assignments: [{"device": id, "profile": key, "platforms": [..] or None for all, "cores": {platform: [cores]},
        "sources": {platform: {core: server core folder that feeds it}}}], a platform without cores taking default_cores. `layout` ({kind: "platform" | "core"}) is how platform folders that hold nothing yet are kept.
        Pure: reads only the snapshot and the local tree.
        Also returns the device's existing shares under the roots that the plan does not account for (off-layout or deselected)."""
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        wanted: dict[tuple[str, int], Unit] = {}
        no_core: list[dict] = []
        single = local_roots.get("save") == local_roots.get("state")
        layout = layout or RECOMMENDED_LAYOUT
        for a in assignments:
            profile = PROFILES.get(a.get("profile"))
            if not profile:
                continue
            device = a["device"]
            for kind in KINDS:
                scope, root, st_root = profile[kind], local_roots.get(kind), st_roots.get(kind, "").rstrip("/")
                if not (scope and st_root) or (single and scope != "tree"):
                    continue
                chosen = a.get("platforms")
                plats = [p for p in subdirs(root, known) if chosen is None or p in chosen] if root else []
                entries = [((), 0, "")] if scope == "tree" else []  # (parts, slot, core)
                device_name = ("Server" + (f" (Set {device.split(':')[1]})" if ':' in device else "")) if is_server_only(device) else names.get(device, device[:7])
                for p in plats if scope != "tree" else []:
                    loose, cores_here = bool(sync_files(root / p)), sorted_cores(root / p)
                    empty = not loose and not cores_here
                    folders = cores_here if scope == "content_core" else core_folders(root / p)
                    if scope == "content_core" and not cores_here and (loose or layout.get(kind) == "platform"):
                        no_core.append({"device": device, "device_name": device_name, "label": p, "path": str(PurePosixPath(st_root, p)),
                                        "reason": "states not sorted by core"})
                        continue
                    known_cores = bool(offered_cores(a["profile"], p, platform_map or {}))
                    by_core = scope == "content_core" or bool(folders) or (empty and layout.get(kind) == "core" and known_cores)
                    picks = a.get("cores", {}).get(p) or default_cores(a["profile"], p, local_roots, platform_map or {})
                    shares, skipped = share_entries(a["profile"], p, folders, picks, by_core, platform_map or {}, kind, a.get("sources", {}).get(p))
                    entries += shares
                    if not shares and not skipped:
                        skipped = [("", "no matching core on this firmware")]
                    no_core += [{"device": device, "device_name": device_name, "label": f"{p}/{folder}".rstrip("/"),
                                 "path": str(PurePosixPath(st_root, p, folder)), "reason": reason} for folder, reason in skipped]
                for parts, slot, core in entries:
                    path = str(PurePosixPath(st_root, *parts))
                    unit = wanted.setdefault((path, slot), Unit(kind, parts, path, [], slot=slot, core=core,
                                                                create=len(parts) > 1 and not root.joinpath(*parts).is_dir()))
                    if device not in unit.devices:
                        unit.devices.append(device)
                    unit.targets[device], confirmed = target(scope, kind, parts, core, a["profile"], platform_map)
                    if not confirmed and device not in unit.unconfirmed:
                        unit.unconfirmed.append(device)
        one_per_device_folder(wanted.values(), snap, st_roots, platform_map or {})
        units = sorted((u for u in wanted.values() if u.devices), key=lambda u: (KINDS.index(u.kind), u.path, u.slot))
        folders_at: dict[str, list[dict]] = {}
        for f in snap["folders"]:
            folders_at.setdefault(str(PurePosixPath(f["path"])), []).append(f)
        used: set[str] = set()
        existing_ids = {f["id"] for f in snap["folders"]}
        for unit in units:
            # reuse the existing folder at this path that already reaches most of these devices
            free = [f for f in folders_at.get(unit.path, []) if f["id"] not in used]
            existing = max(free, key=lambda f: len({d["deviceID"] for d in f["devices"]} & set(unit.devices)), default=None)
            if existing:
                used.add(existing["id"])
                have = {d["deviceID"] for d in existing["devices"]}
                unit.folder_id, unit.label = existing["id"], existing["label"]
                unit.add_devices = [d for d in unit.devices if d not in have and not is_server_only(d)]
                unit.action = "share" if unit.add_devices else "ok"
            else:
                # an extra share of the same folder is named for the core it feeds (GBA_MGBA_SAVES), not numbered
                parts = (*unit.parts, unit.core) if unit.slot else unit.parts
                unit.folder_id, unit.label, unit.add_devices = folder_id(unit.kind, parts), folder_label(unit.kind, parts), list(unit.devices)
                while unit.folder_id in existing_ids:  # taken by a share of another path; creating over it would move that share
                    unit.folder_id += "-2"
            if not unit.slot and len(unit.parts) > 1 and normalize_core(unit.parts[1]) != unit.core:
                unit.note = f"Saves from {unit.parts[1]}, shared into a core folder it doesn't have."
        planned = {u.folder_id for u in units}
        local_plats = {kind: set(subdirs(root, known)) if root else set() for kind, root in local_roots.items()}
        unmatched = []
        for a in assignments:
            for folder in snap["folders"]:
                path = str(PurePosixPath(folder["path"]))
                if a["device"] not in {d["deviceID"] for d in folder["devices"]} or folder["id"] in planned:
                    continue
                for kind, root in st_roots.items():
                    if root and PurePosixPath(path).is_relative_to(root.rstrip("/")):
                        rel = PurePosixPath(path).relative_to(root.rstrip("/"))
                        off = not rel.parts or rel.parts[0] not in local_plats.get(kind, set())
                        unmatched.append({"device": a["device"], "device_name": names.get(a["device"], a["device"][:7]), "label": folder["label"],
                                          "path": path, "reason": "outside the RetroArch layout" if off and rel.parts else
                                          "whole root, but this firmware takes slices" if not rel.parts else "not in this plan"})
                        break
        return units, unmatched + no_core

    @staticmethod
    def conflicts(snap: dict, units: list[Unit], profiles: dict[str, str]) -> list[dict]:
        """Existing shares a device would keep that sit above or below one of its planned shares, so it would get the same files twice.
        On a muOS Pickles device a share above its planned ones is RetroArch's 1:1 share, which lands in RetroArch's own folders.

        The fix is to take the device off that share. Removing a device from a Syncthing folder deletes no files."""
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        found: dict[tuple[str, str], dict] = {}
        for folder in snap["folders"]:
            path = PurePosixPath(folder["path"])
            for device in {d["deviceID"] for d in folder["devices"]}:
                mine = [u for u in units if device in u.devices]
                if any(u.folder_id == folder["id"] for u in mine):
                    continue
                beside = profiles.get(device) == "muos"
                hits = [u.label for u in mine if PurePosixPath(u.path) != path
                        and ((PurePosixPath(u.path).is_relative_to(path) and not beside) or path.is_relative_to(u.path))]
                if hits:
                    found[(device, folder["id"])] = {"device": device, "device_name": names.get(device, device[:7]), "folder_id": folder["id"],
                                                     "label": folder["label"], "path": folder["path"], "overlaps": hits}
        return list(found.values())

    @staticmethod
    def shares_touching(snap: dict, st_roots: dict[str, str], platforms: list[str]) -> tuple[list[dict], list[dict]]:
        """(shares rooted at or inside one of these platform folders, shares that hold a whole sync root)."""
        paths = [(f, PurePosixPath(re.sub(r"^~", snap["home"], f["path"]))) for f in snap["folders"]]
        emptied = [PurePosixPath(root, platform) for root in st_roots.values() for platform in platforms]
        return ([f for f, path in paths if any(path.is_relative_to(folder) for folder in emptied)],
                [f for f, path in paths if any(PurePosixPath(root).is_relative_to(path) for root in st_roots.values())])

    def add_ignores(self, folder_id: str, patterns: list[str]) -> bool:
        """Add the `patterns` a folder lacks, keeping the ones it has. Returns whether any were added."""
        current = (self._call("GET", "/rest/db/ignores", params={"folder": folder_id}) or {}).get("ignore") or []
        missing = [pattern for pattern in patterns if pattern not in current]
        if missing:
            self._call("POST", "/rest/db/ignores", params={"folder": folder_id}, json={"ignore": current + missing})
        return bool(missing)

    def accept(self, units: list[Unit], server_id: str, device_id: str, profile: dict, name: str,
               server_paths: dict[str, str], versioning: bool, group: str) -> tuple[list[str], list[str]]:
        """On the device's own Syncthing: add each planned share under its folder id at the planned path, which is what accepting
        it by hand does. Syncthing pairs it with the server's offer whenever the two connect, so this can run before the offer arrives.
        A share the device already has, by id or by path, is left alone; `server_paths` (folder id -> server path) explains what holds a path.
        A new share gets the profile's ignore patterns before it first syncs. A share already there that lacks some of them gets them
        added, and is un-paused if it is paused (the state a failed earlier run leaves); a paused share with all its ignores is left paused.
        With `versioning`, every planned share on the device, new or already there, gets DEVICE_VERSIONING unless it has versioning.
        A share whose kind has no folder in the profile is left for the user. Returns what was accepted, and what was skipped and why."""
        snap = self.snapshot()
        if snap["my_id"] != device_id:
            return [], [f"Wrong device: that Syncthing is {snap['my_id'][:7]}, not {name}. Nothing was accepted there."]
        have_ids, have_paths = {f["id"]: f for f in snap["folders"]}, {storage_path(f["path"]): f for f in snap["folders"]}
        bases, ignore = profile["base"], profile.get("ignore")
        defaults, done, skipped = None, [], []
        for unit in units:
            if device_id not in unit.devices:
                continue
            if unit.folder_id in have_ids:
                planned = bases.get(unit.kind) and device_id not in unit.unconfirmed and str(PurePosixPath(bases[unit.kind], unit.targets[device_id]))
                if planned and storage_path(have_ids[unit.folder_id]["path"]) != planned:
                    skipped.append(f"{name}: {unit.label} is already shared at {have_ids[unit.folder_id]['path']}, not at the planned {planned}. "
                                   f"Move it on the device or remove it so the server can manage it.")
                if versioning and versioned(have_ids[unit.folder_id], DEVICE_VERSIONING) is DEVICE_VERSIONING:
                    self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json={"versioning": DEVICE_VERSIONING})
                    done.append(f"Turned on file versioning for {unit.label} on {name}.")
                if ungrouped(have_ids[unit.folder_id], group):
                    self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json={"group": group})
                    done.append(f"Added {unit.label} to folder group {group} on {name}.")
                if ignore and self.add_ignores(unit.folder_id, ignore):
                    if have_ids[unit.folder_id].get("paused"):
                        self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json={"paused": False})
                    done.append(f"Restored ignore patterns on {unit.label} on {name}.")
                continue
            if not bases.get(unit.kind):  # RetroArch 1:1 with no folder given: apply tells the user to accept it on the device
                continue
            if device_id in unit.unconfirmed:
                skipped.append(f"{name}: skipped {unit.label}. Its folder name on this device is unknown.")
                continue
            path = str(PurePosixPath(bases[unit.kind], unit.targets[device_id]))
            if path in have_paths:  # planned paths are already in storage_path spelling
                held = have_paths[path]
                if held["id"] in server_paths:
                    where, sides = f"syncs with {server_paths[held['id']]} on the server", "on both sides"
                else:
                    where, sides = "isn't shared from this server", "on the device"
                skipped.append(f"{name}: {path} is already shared as {held['label']}, which {where}. "
                               f"Remove {held['label']} {sides} so the server can manage it.")
                continue
            defaults = defaults or self._call("GET", "/rest/config/defaults/folder")
            devices = [{"deviceID": d} for d in dict.fromkeys([snap["my_id"], server_id])]
            self._call("POST", "/rest/config/folders", json={**defaults, "id": unit.folder_id, "label": unit.label, "path": path,
                                                             "type": "sendreceive", "devices": devices, "paused": bool(ignore), "group": group,
                                                             **({"versioning": versioned(defaults, DEVICE_VERSIONING)} if versioning else {})})
            if ignore:
                self.add_ignores(unit.folder_id, ignore)
                self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json={"paused": False})
            have_paths[path] = {"id": unit.folder_id, "label": unit.label}
            done.append(f"Accepted {unit.label} at {path} on {name}.")
        return done, skipped

    def remove(self, removals: list[dict]) -> list[str]:
        """Take devices off folders. The folder and its files stay; the device just stops syncing it."""
        done = []
        for r in removals:
            current = self._call("GET", f"/rest/config/folders/{r['folder_id']}")
            devices = [d for d in current["devices"] if d["deviceID"] != r["device"]]
            self._call("PATCH", f"/rest/config/folders/{r['folder_id']}", json={"devices": devices})
            done.append(f"Removed {r['device_name']} from {r['label']}.")
        return done

    def apply(self, units: list[Unit], my_id: str, local_roots: dict[str, Path | None], group: str) -> list[str]:
        """Create missing folders and add devices to existing ones, and turn on versioning where a planned folder has none.
        Every planned folder goes in folder `group` unless it already has one.
        A server folder marked `create` is made just before its share, and removed again if Syncthing refuses the share.
        Never removes a device or a share."""
        done = []
        defaults = None
        for unit in units:
            if unit.action == "create":
                defaults = defaults or self._call("GET", "/rest/config/defaults/folder")
                devices = [{"deviceID": d} for d in dict.fromkeys([my_id, *unit.devices]) if not is_server_only(d)]
                folder = {**defaults, "id": unit.folder_id, "label": unit.label, "path": unit.path, "type": "sendreceive", "devices": devices,
                          "versioning": versioned(defaults), "group": group}
                local = local_roots[unit.kind].joinpath(*unit.parts) if unit.create else None
                if local:
                    local.mkdir(parents=True, exist_ok=True)
                try:
                    self._call("POST", "/rest/config/folders", json=folder)
                except requests.RequestException:
                    if local and not any(local.iterdir()):
                        local.rmdir()
                    raise
                if not unit.parts:  # a whole-root share would otherwise hand the anchor folders to devices
                    self.add_ignores(unit.folder_id, [f"/{ANCHOR}*"])
                done.append(f"Created {unit.label} ({unit.path}).")
                continue
            current = self._call("GET", f"/rest/config/folders/{unit.folder_id}")
            change = {}
            if unit.action == "share":
                change["devices"] = current["devices"] + [{"deviceID": d} for d in unit.add_devices]
                done.append(f"Shared {unit.label} with {plural(len(unit.add_devices), 'more device')}.")
            if versioned(current) is VERSIONING:
                change["versioning"] = VERSIONING
                done.append(f"Turned on file versioning for {unit.label}.")
            if ungrouped(current, group):
                change["group"] = group
                done.append(f"Added {unit.label} to folder group {group}.")
            if change:
                self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json=change)
            if not unit.parts and self.add_ignores(unit.folder_id, [f"/{ANCHOR}*"]):
                done.append(f"Hid the anchor folders from devices on {unit.label}.")
        return done
