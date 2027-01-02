"""Merge platform folders that feed one RomM platform, moving the Syncthing shares on them out of the way first."""
import shutil
from pathlib import Path
from typing import Callable

import requests
from loguru import logger

from ..syncthing import share_move
from ..config import Config
from .conflict_resolution import ConflictResolution
from ..library.layout_migration import plan_consolidation
from ..library.library_classes import LibraryScanner, RetroGameServer
from ..library.library_structure import shared_platforms
from ..library.library_tree import sorted_cores
from ..shared.request_errors import describe_request_error
from ..library.store import Store
from ..syncthing.setup import SyncthingSetup
from ..shared.text import plural


class Refused(RuntimeError):
    """The merge can't go ahead as asked."""


class NotShared(LookupError):
    """The folder to keep doesn't share the platform with another."""


class Consolidation:
    def __init__(self, cfg: Config, store: Store, conflicts: ConflictResolution,
                 locate_sync_roots: Callable, device_key: Callable[[str, str, str], str]):
        self.cfg, self.store, self.conflicts = cfg, store, conflicts
        self.locate_sync_roots, self.device_key = locate_sync_roots, device_key

    def _syncthing_check(self, keep: str, others: list[str]) -> tuple[str | None, list[str], bool, dict | None]:
        """(why the consolidation is refused, warnings, whether the check covered every root, the shares to move). A share at or
        inside a folder being emptied has to move with its files, or moving them would delete them from its devices."""
        roots = self.cfg.sync_roots
        rename = f"If a device keeps ROMs in {' or '.join(others)}, rename that folder to {keep}."
        if not (self.cfg.SYNCTHING_URL and self.cfg.SYNCTHING_API_KEY):
            return None, ["Syncthing isn't set up here. Check that no share uses these folders.", rename], False, None
        try:
            setup = SyncthingSetup(self.cfg.SYNCTHING_URL, self.cfg.SYNCTHING_API_KEY)
            snap = setup.snapshot()
            _, st_roots = self.locate_sync_roots(setup, list(SyncthingSetup.guess_roots(snap, roots).values()))
        except requests.RequestException as error:
            return None, [f"{describe_request_error(error, 'Syncthing', self.cfg.SYNCTHING_URL)} Check its shares yourself.", rename], False, None
        kept_cores = {kind: sorted_cores(root / keep) for kind, root in roots.items() if root}
        moves = share_move.planned_moves(snap, st_roots, others, keep, kept_cores)
        moved, taken = {m["id"] for m in moves}, {m["new_path"] for m in moves}
        if held := [f["label"] or f["id"] for f in snap["folders"] if f["id"] not in moved and f["path"].rstrip("/") in taken]:
            return f"{', '.join(held)} already shares /{keep}. Remove one of the shares first.", [], True, None
        whole = [share for share, _ in SyncthingSetup.shares_touching(snap, st_roots, others)[1]]
        warnings = [f"Devices on {', '.join(f['label'] or f['id'] for f in whole)} also get this move."] if whole else []
        if missing := [kind for kind, root in roots.items() if root and kind not in st_roots]:
            warnings.append(f"Couldn't check Syncthing shares for {' and '.join(missing)}s.")
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        shares = {"setup": setup, "moves": moves, "names": {d: names.get(d, d[:7]) for m in moves for d in m["devices"]}} if moves else None
        tree = sorted({names.get(d["deviceID"], d["deviceID"][:7]) for f in whole for d in f["devices"] if d["deviceID"] != snap["my_id"]})
        if tree:
            warnings.append(f"If {', '.join(tree)} keep ROMs in {' or '.join(others)}, rename that folder to {keep}. Otherwise those games start with no save.")
        return None, warnings, not missing, shares

    def _device_setups(self, shares: dict, devices: dict) -> tuple[dict, dict]:
        """(Syncthing clients by owner, the access used), after checking each device answers, so nothing is removed otherwise."""
        setups, access = {share_move.SERVER: shares["setup"]}, {}
        for device, name in shares["names"].items():
            given = devices.get(device)
            url = given.url if given else ""
            key = self.device_key(device, url, given.api_key) if given else ""
            if not (url and key):
                raise Refused(f"Enter {name}'s Syncthing URL and API key.")
            setups[device] = SyncthingSetup(url, key)
            try:
                if setups[device].my_id() != device:
                    raise Refused(f"That Syncthing isn't {name}.")
            except requests.RequestException as error:
                raise Refused(describe_request_error(error, name, url))
            access[device] = {"url": url, "api_key": key}
        return setups, access

    def restore_shares(self) -> None:
        """Add back the shares an interrupted or failed move left removed."""
        if not (pending := self.store.kv_get("share_move")):
            return
        setups = {share_move.SERVER: SyncthingSetup(self.cfg.SYNCTHING_URL, self.cfg.SYNCTHING_API_KEY),
                  **{device: SyncthingSetup(a["url"], a["api_key"]) for device, a in pending["access"].items()}}
        if failed := share_move.add_back(setups, pending["entries"]):
            self.store.kv_set("share_move", {**pending, "entries": failed})
            logger.error(f"Couldn't add back {plural(len(failed), 'Syncthing share')}. romm_sync tries again when it restarts.")
        else:
            self.store.kv_delete("share_move")

    def move_files(self, merges: list, emptied: list[Path], keep: str, shares: dict | None, devices: dict) -> None:
        """Consolidate the files, taking the shares on the emptied folders off first and adding them back on `keep`."""
        if not shares:
            return self.conflicts.consolidate(merges, emptied)
        setups, access = self._device_setups(shares, devices)
        entries = share_move.capture(setups, shares["moves"])
        self.store.kv_set("share_move", {"entries": entries, "access": access})
        try:
            share_move.remove(setups, entries)
            for marker in (folder / name for folder in emptied for name in (".stfolder", ".stignore")):
                shutil.rmtree(marker) if marker.is_dir() else marker.unlink(missing_ok=True)
            self.conflicts.consolidate(merges, emptied)
            new_paths = {m["id"]: m["new_path"] for m in shares["moves"]}
            for entry in entries:
                if entry["owner"] == share_move.SERVER:
                    entry["config"]["path"] = new_paths[entry["config"]["id"]]
            self.store.kv_set("share_move", {"entries": entries, "access": access})
        finally:
            self.restore_shares()

    def plan(self, slug: str, keep: str) -> tuple[list, list[Path], str | None, list[str], dict | None]:
        """(merges, folders being emptied, why it is refused, warnings, shares to move) for merging the folders that feed `slug` into `keep`."""
        roots = self.cfg.sync_roots
        platform_map = RetroGameServer._load_platform_mapping()
        group = shared_platforms(roots, platform_map, self.store.folder_platforms()).get(slug, [])
        if keep not in group:
            raise NotShared(f"/{keep} doesn't share RomM's {slug} platform with another folder.")
        if slug in group and keep != slug:
            raise Refused(f"Consolidate into /{slug}.")
        unique_roots = list(dict.fromkeys(roots.values()))
        others = [name for name in group if name != keep]
        emptied = [root / name for root in unique_roots for name in others]
        involved = [folder for folder in [*emptied, *(root / keep for root in unique_roots)] if folder.exists()]
        if any(folder.is_symlink() or any(p.is_symlink() for p in folder.rglob("*")) for folder in involved):
            return [], emptied, "Symlinks found. Move these files by hand.", [], None
        if LibraryScanner.find_syncthing_conflicts(involved):
            return [], emptied, "Resolve Syncthing conflicts first.", [], None
        searched = RetroGameServer([], platform_map).romm_platforms(keep)
        if stranded := sorted({(row["local_platform"], row["platform_slug"]) for row in self.store.library()
                               if row["local_path"] and row["local_platform"] in others and row["platform_slug"] not in searched}):
            games = " and ".join(sorted({f"/{folder}'s games" for folder, _ in stranded}))
            return [], emptied, f"Keeping /{keep} would stop {games} syncing. Keep the other folder.", [], None
        blocked, warnings, confirmed, shares = self._syncthing_check(keep, others)
        # Syncthing puts a .stfolder marker at the root of every share
        if not confirmed and (marked := [f"{f.parent.name}/{f.name}" for f in emptied if (f / ".stfolder").exists()]):
            blocked = f"{', '.join(marked)} looks like a Syncthing share. Remove it and its .stfolder first."
        return plan_consolidation(unique_roots, keep, others), emptied, blocked, warnings, shares
