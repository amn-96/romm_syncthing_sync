"""Plan and apply Syncthing shares on the central (server-side) Syncthing so a handheld gets its saves and states.

The server holds two wide "import" folders, the saves root and the states root, laid out as RetroArch writes them with
"sort saves by content directory" and "sort states by content directory + core": `<root>/<platform>/[<core>/]<files>`.
Each device profile says which slice of those roots it can take as an "export" share:

- tree:          the whole root (RetroArch frontends that keep the same layout, e.g. Android RetroArch, ES-DE)
- content:       one share per platform folder, `<root>/<platform>`
- content_core:  one share per platform+core folder, `<root>/<platform>/<core>` (MinUI/NextUI keep one flat folder per emulator)

Only the central instance is touched. Accepting the share on the device, and pointing it at the right folder there, stays the user's job.
Syncthing sees the sync folders under its own bind mounts, so its roots are asked for separately from this app's mount points."""
import os
import re
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

import requests

from .cores import MINUI_TAGS, normalize_core
from .syncthing import vote_root

KINDS = ("save", "state")
PROFILES = {
    "retroarch_tree": {"short": "RetroArch 1:1", "label": "1:1 mapping between Syncthing and this device",
                       "save": "tree", "state": "tree", "base": {"save": None, "state": None}},
    "muos": {"short": "muOS (RetroArch)", "label": "Saves per platform, states whole folder",
             "save": "content", "state": "tree",
             "base": {"save": "/mnt/sdcard/MUOS/save/file", "state": "/mnt/sdcard/MUOS/save/state"}},
    "minui": {"short": "MinUI / NextUI", "label": "Exports to match Minarch (saves and states per core)",
              "save": "content_split_core", "state": "content_core",
              "base": {"save": "/mnt/SDCARD/Saves", "state": "/mnt/SDCARD/.userdata/shared"}},
}
# content_split_core: the server keeps one folder per platform, the device one per core. Every core folder needs its own share of the
# same server path ("double export"); devices share slots, so the server holds as many folders per path as one device has cores there.
SCOPES = ("tree", "content", "content_core", "content_split_core")
KIND_WORD = {"save": "save", "state": "state"}


def minui_tag(platform: str, core_id: str | None, platform_map: dict) -> str | None:
    """MinUI/NextUI pak tag for a platform folder (and core), from the platform map's aliases and cores.MINUI_TAGS.

    A core with its own pak (mGBA ships as MGBA) uses that tag; otherwise the platform's alias that is a MinUI tag (snes -> SFC)."""
    if core_id and core_id.upper() in MINUI_TAGS:
        return core_id.upper()
    names = next(([slug, *(aliases or [])] for slug, aliases in platform_map.items()
                  if platform.lower() in {a.lower() for a in [slug, *(aliases or [])]}), [platform])
    return next((n.upper() for n in names if n.upper() in MINUI_TAGS), None)


def target(scope: str, kind: str, parts: tuple[str, ...], core: str = "", profile: str = "",
           platform_map: dict | None = None) -> tuple[str, bool]:
    """Folder on the device, relative to the device's base folder for this kind, and whether the name could be derived.

    MinUI/NextUI: saves in Saves/<TAG>, states in .userdata/shared/<TAG>-<core> (minarch's core.saves_dir / states_dir)."""
    if scope == "tree":
        return "./", True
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
    warnings: list[str] = field(default_factory=list)
    slot: int = 0  # >0: an extra share of the same path, for a device's second, third... core folder
    core: str = ""  # core folder this share feeds, for per-core devices
    note: str = ""  # why the share looks unusual, when it is intended
    targets: dict[str, str] = field(default_factory=dict)  # device id -> folder on the device, relative to its base
    unconfirmed: list[str] = field(default_factory=list)  # device ids whose folder name is a guess


class SyncthingSetup:
    def __init__(self, url: str, api_key: str, timeout: int = 10):
        if not url or not api_key:
            raise ValueError("Syncthing URL and API key are both needed")
        self.url, self.headers, self.timeout = url.rstrip("/"), {"X-API-Key": api_key}, timeout

    def _call(self, method: str, endpoint: str, **kwargs):
        response = requests.request(method, f"{self.url}{endpoint}", headers=self.headers, timeout=self.timeout, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else None

    def snapshot(self) -> dict:
        my_id = self._call("GET", "/rest/system/status")["myID"]
        return {"my_id": my_id, "devices": self._call("GET", "/rest/config/devices"), "folders": self._call("GET", "/rest/config/folders")}

    @staticmethod
    def info(snap: dict, local_roots: dict[str, Path | None], known: set[str] | None = None) -> dict:
        """Devices with the shares they already have, platform and core folders, and a guess at Syncthing's own roots."""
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
        devices = [{"id": d["deviceID"], "name": d["name"], "shares": [f["label"] for f in folders if d["name"] in f["devices"]]}
                   for d in snap["devices"] if d["deviceID"] != snap["my_id"]]
        return {"my_id": snap["my_id"], "devices": devices, "folders": folders, "platforms": platforms, "root_guess": guesses,
                "profiles": PROFILES}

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
             assignments: list[dict], known: set[str] | None = None, platform_map: dict | None = None) -> tuple[list[Unit], list[dict]]:
        """What would change on the central Syncthing, deduped across devices: one share per path, with every device that wants it.

        assignments: [{"device": id, "profile": key, "platforms": [..] or None for all}]. Pure: reads only the snapshot and the local tree.
        Also returns the device's existing shares under the roots that the plan does not account for (off-layout or deselected)."""
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        wanted: dict[tuple[str, int], Unit] = {}
        state_root = local_roots.get("state")
        for a in assignments:
            profile = PROFILES.get(a.get("profile"))
            if not profile:
                continue
            device = a["device"]
            for kind in KINDS:
                scope, root, st_root = profile[kind], local_roots.get(kind), st_roots.get(kind, "").rstrip("/")
                if not st_root:
                    continue
                chosen = a.get("platforms")
                plats = [p for p in subdirs(root, known) if chosen is None or p in chosen] if root else []
                entries = []  # (parts, slot, core, warning)
                if scope == "tree":
                    entries = [((), 0, "", None)]
                for p in plats if scope != "tree" else []:
                    if scope == "content":
                        entries.append(((p,), 0, "", None))
                    elif scope == "content_core":
                        cores = subdirs(root / p)
                        entries += [((p, c), 0, c, None) for c in cores] or [((p,), 0, "", "no core folders found, shared per platform")]
                    else:  # content_split_core: cores come from the states tree, where RetroArch already sorts by core
                        cores = subdirs(state_root / p) if state_root else []
                        entries += [((p,), i, c, None) for i, c in enumerate(cores)] or [((p,), 0, "", "no core folders found under states, one share")]
                for parts, slot, core, warning in entries:
                    path = str(PurePosixPath(st_root, *parts))
                    unit = wanted.setdefault((path, slot), Unit(kind, parts, path, [], slot=slot, core=core))
                    if device not in unit.devices:
                        unit.devices.append(device)
                    unit.targets[device], confirmed = target(scope, kind, parts, core, a["profile"], platform_map)
                    if not confirmed and device not in unit.unconfirmed:
                        unit.unconfirmed.append(device)
                    if warning and warning not in unit.warnings:
                        unit.warnings.append(warning)
        units = sorted(wanted.values(), key=lambda u: (KINDS.index(u.kind), u.path, u.slot))
        folders_at: dict[str, list[dict]] = {}
        for f in snap["folders"]:
            folders_at.setdefault(str(PurePosixPath(f["path"])), []).append(f)
        used: set[str] = set()
        for unit in units:
            # reuse the existing folder at this path that already reaches most of these devices
            free = [f for f in folders_at.get(unit.path, []) if f["id"] not in used]
            existing = max(free, key=lambda f: len({d["deviceID"] for d in f["devices"]} & set(unit.devices)), default=None)
            if existing:
                used.add(existing["id"])
                have = {d["deviceID"] for d in existing["devices"]}
                unit.folder_id, unit.label = existing["id"], existing["label"]
                unit.add_devices = [d for d in unit.devices if d not in have]
                unit.action = "share" if unit.add_devices else "ok"
            else:
                # an extra share of the same folder is named for the core it feeds (GBA_MGBA_SAVES), not numbered
                parts = (*unit.parts, unit.core) if unit.slot else unit.parts
                unit.folder_id, unit.label, unit.add_devices = folder_id(unit.kind, parts), folder_label(unit.kind, parts), list(unit.devices)
            if unit.slot:
                unit.note = "Re-exported because MinUI forces sorting by core"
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
        return units, unmatched

    @staticmethod
    def conflicts(snap: dict, units: list[Unit]) -> list[dict]:
        """Existing shares a device would keep that sit above or below one of its planned shares, so it would get the same files twice.

        The fix is to take the device off that share. Removing a device from a Syncthing folder deletes no files."""
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        found: dict[tuple[str, str], dict] = {}
        for folder in snap["folders"]:
            path = PurePosixPath(folder["path"])
            for device in {d["deviceID"] for d in folder["devices"]}:
                mine = [u for u in units if device in u.devices]
                if any(u.folder_id == folder["id"] for u in mine):
                    continue
                hits = [u.label for u in mine if PurePosixPath(u.path) != path
                        and (PurePosixPath(u.path).is_relative_to(path) or path.is_relative_to(u.path))]
                if hits:
                    found[(device, folder["id"])] = {"device": device, "device_name": names.get(device, device[:7]), "folder_id": folder["id"],
                                                     "label": folder["label"], "path": folder["path"], "overlaps": hits}
        return list(found.values())

    def remove(self, removals: list[dict]) -> list[str]:
        """Take devices off folders. The folder and its files stay; the device just stops syncing it."""
        done = []
        for r in removals:
            current = self._call("GET", f"/rest/config/folders/{r['folder_id']}")
            devices = [d for d in current["devices"] if d["deviceID"] != r["device"]]
            self._call("PATCH", f"/rest/config/folders/{r['folder_id']}", json={"devices": devices})
            done.append(f"removed {r['device_name']} from {r['label']}")
        return done

    def apply(self, units: list[Unit], my_id: str) -> list[str]:
        """Create missing folders and add devices to existing ones. Never removes a device or a folder."""
        done = []
        defaults = None
        for unit in units:
            if unit.action == "create":
                defaults = defaults or self._call("GET", "/rest/config/defaults/folder")
                devices = [{"deviceID": d} for d in dict.fromkeys([my_id, *unit.devices])]
                folder = {**defaults, "id": unit.folder_id, "label": unit.label, "path": unit.path, "type": "sendreceive", "devices": devices}
                self._call("POST", "/rest/config/folders", json=folder)
                done.append(f"created {unit.label} ({unit.path})")
            elif unit.action == "share":
                current = self._call("GET", f"/rest/config/folders/{unit.folder_id}")
                devices = current["devices"] + [{"deviceID": d} for d in unit.add_devices]
                self._call("PATCH", f"/rest/config/folders/{unit.folder_id}", json={"devices": devices})
                done.append(f"shared {unit.label} with {len(unit.add_devices)} more device(s)")
        return done
