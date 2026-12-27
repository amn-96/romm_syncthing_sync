"""Shared state of the web app, and the read views it builds from the DB the sync loop fills."""
import os
import re
import time
import uuid
from datetime import datetime
from functools import cached_property
from pathlib import Path

import requests
from loguru import logger

from ..conflict_resolution import ConflictResolution
from ..library_classes import LibraryScanner, RetroGameServer
from ..request_errors import describe_request_error
from ..store import KEY
from ..snapshots import Plan, snapshot_extras
from ..sync_orchestrator import SyncOrchestrator
from ..syncthing_setup import SyncthingSetup, library_structure, place_anchors, subdirs
from ..two_way_sync import file_md5, iso

SYNC_VERSION = (Path(__file__).parent.parent.parent / "VERSION").read_text().strip()
FILESYSTEM_TTL_SECONDS = 5
PUSH_ONLY = "Push-only mode is on, so the sync folders can't be changed."
IMAGE = "amn-96/romm_syncthing_sync"  # ghcr.io image, and the GitHub repo its releases are on
RELEASE_TAG = re.compile(r"\d+\.\d+\.\d+")
SPLIT_ARCADE_FOLDERS = {"mame", "fbneo", "fba", "cps1", "cps2", "cps3"}  # RomM 5.5 changed which platform these names mean
# Notices of new features, shown atop Needs You (share-wizard-3.0.0: as a coachmark on Tools) until dismissed, with when each applies. Their text is in app.js.
FEATURE_NOTICES = {"snapshots-2.7.0": lambda cfg: not cfg.ROMM_SNAPSHOTS_SET, "external-emu-3.1.0": lambda cfg: not cfg.EXTERNAL_EMU_DIR,
                   "arcade-platforms-3.2.0": lambda cfg: any(name.lower() in SPLIT_ARCADE_FOLDERS for root in cfg.sync_dirs for name in subdirs(root)),
                   "share-wizard-3.0.0": lambda cfg: True}
DISMISSIBLE_WARNINGS = {"unauthenticated", "periodic_deprecated"}  # a warning not listed here stays until its cause is fixed


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def latest_image_version() -> str:
    """The newest X.Y.Z tag of the published image. Its X.Y and latest tags only alias one of these."""
    token = requests.get("https://ghcr.io/token", params={"scope": f"repository:{IMAGE}:pull"}, timeout=10).json()["token"]
    tags = requests.get(f"https://ghcr.io/v2/{IMAGE}/tags/list", params={"n": 1000}, headers={"Authorization": f"Bearer {token}"},
                        timeout=10).json()["tags"]
    return max(filter(RELEASE_TAG.fullmatch, tags), key=version_key)


def screenshot_of(state_path: str) -> Path:
    """RetroArch writes a state's screenshot beside it as `<state>.png`."""
    return Path(f"{state_path}.png")


def listed(file_name: str) -> bool:
    """A `.png` is a state's screenshot and travels with the state, so the UI never lists one on its own."""
    return not file_name.lower().endswith(".png")


def stored_key(url: str, api_key: str, owner_url: str, owner_key: str) -> str:
    """The key typed in, else the stored one, but only for the URL it belongs to so a request can't aim it elsewhere."""
    return api_key or (owner_key if url.rstrip("/") == owner_url.rstrip("/") else "")


class WebContext:
    def __init__(self, engine, conflicts: ConflictResolution):
        self.engine, self.conflicts = engine, conflicts
        self.cfg, self.store, self.user = engine.cfg, engine.store, engine.user
        self.orchestrator = SyncOrchestrator(local_library=None, romm_server=None, engine=engine)
        self.filesystem_cache: dict = {}
        self.romm_snapshots: dict[int, dict] = {}
        if self.store.kv_get("auth_warning_dismissed"):  # before warnings shared one list
            self.store.kv_set("dismissed_warnings", [*(self.store.kv_get("dismissed_warnings") or []), "unauthenticated"])
            self.store.kv_delete("auth_warning_dismissed")

    @cached_property
    def romm_user(self) -> dict:
        me = self.user.get_me()
        return {key: me[key] for key in ("username", "role", "avatar_path")}

    @staticmethod
    def platform_map() -> dict:
        """RomM slug -> local folder names: the bundled mapping plus the user's file."""
        return RetroGameServer._load_platform_mapping()

    def device_key(self, device: str, url: str, api_key: str) -> str:
        """Saved keys never go back to the browser."""
        saved = (self.store.kv_get("device_credentials") or {}).get(device, {})
        return stored_key(url, api_key, saved.get("url", ""), saved.get("api_key", ""))

    def locate_sync_roots(self, setup: SyncthingSetup, starts: list[str]) -> tuple[dict[str, str], dict[str, str]]:
        """(anchor names, {kind: the sync root as Syncthing sees it}), searching from `starts` first. Push-only places no anchors."""
        anchor_id = self.store.kv_get("anchor_id") or uuid.uuid4().hex[:12]
        self.store.kv_set("anchor_id", anchor_id)
        anchors = place_anchors({kind: self.cfg.sync_dir_for(kind) for kind in ("save", "state")}, anchor_id) if self.engine.writable else {}
        env_paths = [os.getenv(f"{kind.upper()}_SYNC_FOLDER", "") for kind in anchors]
        return anchors, setup.locate_roots(anchors, [*starts, *env_paths]) if anchors else {}

    def sync_configuration(self) -> dict:
        """Environment settings that shape the sync, as shown in the web UI's read-only server info."""
        cfg = self.cfg
        timing = ({"SYNC_INTERVAL_SECONDS": cfg.SYNC_INTERVAL_SECONDS} if cfg.SYNC_MODE == "periodic"
                  else {"WATCHDOG_DELAY_SECONDS": cfg.WATCHDOG_DELAY_SECONDS, "PULL_INTERVAL_SECONDS": cfg.PULL_INTERVAL_SECONDS,
                                                           "FULL_PULL_INTERVAL_HOURS": cfg.FULL_PULL_INTERVAL_HOURS})
        return {"SYNC_MODE": cfg.SYNC_MODE, **timing, "FULL_INITIAL_SYNC": cfg.FULL_INITIAL_SYNC, "FORCE_PUSH_SYNC": cfg.FORCE_PUSH_SYNC,
                "PUSH_ONLY": not self.engine.writable, "LOG_LEVEL": cfg.LOG_LEVEL, "LOG_DB_RETENTION_DAYS": cfg.LOG_DB_RETENTION_DAYS}

    def feature_notices(self) -> list[str]:
        dismissed = self.store.kv_get("dismissed_notices") or []
        return [notice for notice, applies in FEATURE_NOTICES.items() if applies(self.cfg) and notice not in dismissed]

    def games(self) -> list[dict]:
        """Every tracked game with its files, in the `Game` schema's shape."""
        games: dict[int, dict] = {}
        synced_at = self.store.last_synced()
        rom_sha1 = self.store.kv_get("rom_sha1") or {}
        syncthing_conflicts = self.filesystem_state()["syncthing_conflicts"]
        for row in filter(lambda row: listed(row["file_name"]), self.store.library()):
            game = games.setdefault(row["rom_id"], {"rom_id": row["rom_id"], "name": row["game_name"], "platform_slug": row["platform_slug"],
                                                    "platform_name": row["platform_name"], "fs_folder": row["local_platform"],
                                                    "cover": row["cover_path"], "sha1": rom_sha1.get(str(row["rom_id"])), "files": [],
                                                    "syncthing_conflicts": [c for c in syncthing_conflicts if c["rom_id"] == row["rom_id"]]})
            game["files"].append({
                "kind": row["kind"], "file_name": row["file_name"], "emulator": row["emulator"], "core": row["emulator"] or None,
                "status": row["status"], "note": row["note"], "last_synced": synced_at.get(tuple(row[c] for c in KEY)),
                "screenshot": row["kind"] == "state" and bool(row["local_path"]) and screenshot_of(row["local_path"]).exists(),
                "add_local": row["status"] == "blocked" and {
                    layout: reason for layout, (_, reason) in
                    self.engine.add_local_options(row["kind"], row["local_platform"], row["file_name"], row["emulator"]).items()},
                "local": row["local_path"] and {"modified_at": row["local_mtime"], "device": row["local_device"] or "Syncthing",
                                                "size_bytes": row["local_size"], "hash": row["local_hash"]},
                "romm": row["romm_file_id"] and {"id": row["romm_file_id"], "modified_at": row["romm_updated_at"], "device": "RomM",
                                                 "size_bytes": row["romm_size"], "hash": row["romm_hash"], "snapshot_id": row["romm_snapshot_id"]},
                # what each side held at the last sync, so the UI can mark which side changed since (mtimes can't be trusted)
                "baseline": row["status"] == "conflict" and (b := self.store.baseline(*(row[c] for c in KEY))) and
                            {"local_hash": b["local_hash"], "romm_hash": b["romm_hash"]}})
        return list(games.values())

    def last_sync(self, games: list[dict]) -> dict | None:
        run = self.store.last_run()
        if run is None:
            return None
        game_names = {game["rom_id"]: game["name"] for game in games}
        events = self.store.events_since(run["started_at"])

        def files(action: str) -> list[dict]:
            return [{"file_name": e["file_name"], "game": game_names.get(e["rom_id"])} for e in events if e["action"] == action and listed(e["file_name"])]

        return {"started_at": run["started_at"], "finished_at": run["finished_at"], "trigger": run["trigger"], "checked": run["checked"],
                "errors": run["errors"], "pushed": files("push"), "pulled": files("pull")}

    def syncthing_conflicts(self) -> list[dict]:
        """Each conflict copy with what can be trusted about it: when Syncthing made it (from its name), size and md5, and whether
        it or the current file holds the content last synced with RomM. File mtimes are left out of the ordering, because a device
        can report a stale one for a file it just overwrote."""
        device_names = self.engine.resolver.device_names if self.engine.resolver else {}
        rows = {row["local_path"]: row for row in self.store.library() if row["local_path"]}

        def synced_hash(original: Path) -> str | None:
            row = rows.get(str(original))
            baseline = row and self.store.baseline(*(row[c] for c in KEY))
            return baseline["local_hash"] if baseline else None

        def side(path: Path, synced: str | None) -> dict:
            md5 = file_md5(path)
            return {"path": str(path), "modified_at": iso(path.stat().st_mtime), "size_bytes": path.stat().st_size, "hash": md5,
                    "last_synced": md5 == synced}

        conflicts = []
        for conflict, original, device in LibraryScanner.find_syncthing_conflicts(self.cfg.sync_dirs):
            if not listed(original.name):
                continue
            synced = synced_hash(original)
            stamp = LibraryScanner.SYNC_CONFLICT_PATTERN.match(conflict.name)["stamp"]
            copy = side(conflict, synced)
            current = side(original, synced)
            conflicts.append({**copy, "identical": copy["hash"] == current["hash"], "file_name": original.name, "rom_id": (rows.get(str(original)) or {}).get("rom_id"),
                              "device": device_names.get(device, device), "conflict_at": datetime.strptime(stamp, "%Y%m%d-%H%M%S").isoformat(),
                              "original": current})
        return conflicts

    def library_duplicates(self) -> list[dict]:
        """Files in both a platform folder and one of its core folders, and files that differ between two folders of one platform
        (`cross`), with each copy and the game they belong to."""
        rom_ids = {row["local_path"]: row["rom_id"] for row in self.store.library() if row["local_path"]}
        nested = [d | {"rom_id": next((rom_ids[p] for p in d["paths"] if p in rom_ids), None), "cross": False}
                  for d in LibraryScanner.find_flat_core_duplicates(self.cfg.sync_dirs)]
        twins = [d | {"paths": paths, "cross": True} for d in self.store.kv_get("held_twins") or []
                 if len(paths := [p for p in d["paths"] if Path(p).is_file()]) > 1 and len({file_md5(Path(p)) for p in paths}) > 1]

        def folder(path: str, cross: bool) -> str:
            parent = Path(path).parent
            return next((parent.relative_to(root).parts[0] for root in self.cfg.sync_dirs if cross and parent.is_relative_to(root)), parent.name)

        return [d | {"copies": [{"path": p, "folder": folder(p, d["cross"]), "modified_at": iso(Path(p).stat().st_mtime),
                                 "size_bytes": Path(p).stat().st_size} for p in d["paths"]]} for d in nested + twins if listed(d["file_name"])]

    def snapshot_conflicts(self) -> list[dict]:
        """Each game whose snapshot channel moved in RomM, with what the sync folder and RomM's current snapshot hold."""
        snapshots = self.engine.snapshots
        conflicts = []
        for rom_id, (game, conflict_id) in snapshots.conflicts().items():
            saves, states = snapshots.local_files(game)
            romm = self.romm_snapshot(conflict_id)
            extra = [path.name for path in snapshot_extras(Plan(saves[0] if saves else None, states), romm["held"])] if romm else []
            conflicts.append({"rom_id": rom_id, "sync_folder": {"saves": len(saves), "states": sum(map(len, states.values()))},
                              "romm": romm and {k: v for k, v in romm.items() if k != "held"}, "extra": extra})
        return conflicts

    def romm_snapshot(self, snapshot_id: int) -> dict | None:
        """What RomM's snapshot holds, or None while RomM can't be reached. A snapshot never changes, so one read is kept."""
        if snapshot_id not in self.romm_snapshots:
            try:
                snapshot = self.user.get_snapshot(snapshot_id)
            except requests.RequestException as error:
                logger.debug(f"Could not read snapshot {snapshot_id}: {describe_request_error(error, 'RomM', self.user.url)}")
                return None
            self.romm_snapshots[snapshot_id] = {"created_at": snapshot["created_at"], "saves": int(snapshot["save"] is not None),
                                                "states": sum(map(len, snapshot["states"].values())),
                                                "held": {"save": snapshot["save"] is not None, "states": {core: list(slots) for core, slots in snapshot["states"].items()}}}
        return self.romm_snapshots[snapshot_id]

    def orphans(self) -> list[dict]:
        """Files whose game left RomM, minus those the user cleared."""
        dismissed = {tuple(key) for key in self.store.kv_get("dismissed_orphans") or []}
        return [o for o in self.store.kv_get("orphans") or [] if listed(o["file_name"]) and tuple(o[c] for c in KEY) not in dismissed]

    def syncthing_originals(self) -> dict[str, Path]:
        """Conflict copy path -> the file it conflicts with."""
        return {str(conflict): original for conflict, original, _ in LibraryScanner.find_syncthing_conflicts(self.cfg.sync_dirs)}

    def filesystem_state(self) -> dict:
        """Syncthing conflicts, duplicates and backups need directory walks and stats; every POST action clears this."""
        cache = self.filesystem_cache
        if not cache or time.monotonic() - cache["at"] > FILESYSTEM_TTL_SECONDS:
            backups = self.conflicts.backups()
            roots = {kind: self.cfg.sync_dir_for(kind) for kind in ("save", "state")}
            cache.update(at=time.monotonic(), syncthing_conflicts=self.syncthing_conflicts(),
                         duplicates=self.library_duplicates(), snapshot_conflicts=self.snapshot_conflicts(),
                         library_structure=library_structure(roots, self.platform_map(), self.store.folder_platforms()),
                         backups={"count": len(backups), "size_bytes": sum(path.stat().st_size for path in backups),
                                  "retention_days": self.cfg.LOG_DB_RETENTION_DAYS})
        return cache
