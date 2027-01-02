"""Shared state of the web app, and the read views it builds from the DB the sync loop fills."""
import os
import re
import uuid
from functools import cached_property
from pathlib import Path

import requests

from ..sync.conflict_resolution import ConflictResolution
from ..library.library_classes import RetroGameServer
from ..sync.issues import IssueRegistry, Reads, listed, tracked_file
from ..sync.sync_orchestrator import SyncOrchestrator
from ..library.library_tree import subdirs
from ..syncthing.setup import SyncthingSetup, place_anchors

SYNC_VERSION = (Path(__file__).parent.parent.parent / "VERSION").read_text().strip()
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


def stored_key(url: str, api_key: str, owner_url: str, owner_key: str) -> str:
    """The key typed in, else the stored one, but only for the URL it belongs to so a request can't aim it elsewhere."""
    return api_key or (owner_key if url.rstrip("/") == owner_url.rstrip("/") else "")


class WebContext:
    def __init__(self, engine, conflicts: ConflictResolution):
        self.engine, self.conflicts = engine, conflicts
        self.cfg, self.store, self.user = engine.cfg, engine.store, engine.user
        self.orchestrator = SyncOrchestrator(local_library=None, romm_server=None, engine=engine)
        self.issues = IssueRegistry(conflicts, self.orchestrator.full_sync)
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

    def saved_devices(self) -> dict[str, dict]:
        """Device ID -> the {url, api_key} saved for it. Saved keys never go back to the browser."""
        return self.store.kv_get("device_credentials") or {}

    def device_key(self, device: str, url: str, api_key: str) -> str:
        saved = self.saved_devices().get(device, {})
        return stored_key(url, api_key, saved.get("url", ""), saved.get("api_key", ""))

    def locate_sync_roots(self, setup: SyncthingSetup, starts: list[str]) -> tuple[dict[str, str], dict[str, str]]:
        """(anchor names, {kind: the sync root as Syncthing sees it}), searching from `starts` first. Push-only places no anchors."""
        anchor_id = self.store.kv_get("anchor_id") or uuid.uuid4().hex[:12]
        self.store.kv_set("anchor_id", anchor_id)
        anchors = place_anchors(self.cfg.sync_roots, anchor_id) if self.engine.writable else {}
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

    def games(self, reads: Reads | None = None) -> list[dict]:
        """Every tracked game with its files, in the `Game` schema's shape."""
        games: dict[int, dict] = {}
        reads = reads or self.issues.reads()
        syncthing_conflicts = self.found("syncthing_conflict", reads)
        for row in reads.rows:
            game = games.setdefault(row["rom_id"], {"rom_id": row["rom_id"], "name": row["game_name"], "platform_slug": row["platform_slug"],
                                                    "platform_name": row["platform_name"], "fs_folder": row["local_platform"],
                                                    "cover": row["cover_path"], "sha1": reads.rom_ids.get(str(row["rom_id"]), {}).get("sha1_hash"), "files": [],
                                                    "syncthing_conflicts": [c for c in syncthing_conflicts if c["rom_id"] == row["rom_id"]]})
            game["files"].append(tracked_file(self.engine, row, reads.synced_at))
        return list(games.values())

    def found(self, kind: str, reads: Reads | None = None) -> list[dict]:
        """The details of one kind of issue."""
        return [finding.details.model_dump(exclude_unset=True) for finding in self.issues.findings(kind, reads)]

    def listed_issues(self, kind: str | None = None, rom_id: int | None = None, reads: Reads | None = None) -> list[dict]:
        """Issues as the API and the page get them, details holding just what detection set."""
        return [issue.model_dump(exclude_unset=True) for issue in self.issues.issues(kind, rom_id, reads)]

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

    def backups(self) -> dict:
        """Takes a directory walk, so it is on the issue registry's cache, which every POST action clears."""
        def counted() -> dict:
            files = self.conflicts.backups()
            return {"count": len(files), "size_bytes": sum(path.stat().st_size for path in files), "retention_days": self.cfg.LOG_DB_RETENTION_DAYS}

        return self.issues.cached("backups", counted)
