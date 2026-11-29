"""Syncthing auto-setup (prototype): read the central Syncthing, preview the shares a device profile needs, then create them.

Credentials come with each request and are never stored; blank fields fall back to SYNCTHING_URL / SYNCTHING_API_KEY."""
import os
from dataclasses import asdict
from pathlib import Path

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger
from pydantic import BaseModel

import yaml

from ..library_classes import RetroGameServer
from ..syncthing_setup import PROFILES, SyncthingSetup
from .schemas import errors
from .views import WebContext

DEFAULT_MAP = Path(__file__).parent.parent.parent / "platform_mapping.yaml"


class Credentials(BaseModel):
    url: str = ""
    api_key: str = ""


class Assignment(BaseModel):
    device: str
    profile: str
    platforms: list[str] | None = None  # None: every platform folder


class PlanRequest(Credentials):
    save_root: str = ""  # Syncthing's own path to the saves root
    state_root: str = ""
    assignments: list[Assignment] = []
    remove: list[str] = []  # "<device>/<folder id>" conflicts to resolve by taking the device off the folder

    @property
    def roots(self) -> dict[str, str]:
        return {"save": self.save_root, "state": self.state_root}


def setup_router(ctx: WebContext) -> APIRouter:
    router = APIRouter(prefix="/api/syncthing-setup", tags=["syncthing setup"])
    cfg = ctx.cfg
    local_roots = {kind: cfg.sync_dir_for(kind) for kind in ("save", "state")}

    def platform_map() -> dict:
        return RetroGameServer._load_platform_mapping() or yaml.safe_load(DEFAULT_MAP.read_text()) or {}

    def known_platforms() -> set[str]:
        """Folder names that are real platforms: every alias in the platform map plus folders the library already matched to RomM.
        Keeps off-layout folders (gba-mgba, Overlays-main) out of the picker."""
        mapping = platform_map()
        aliases = {slug.lower() for slug in mapping} | {a.lower() for names in mapping.values() for a in names or []}
        return aliases | {row["local_platform"].lower() for row in ctx.store.library() if row["local_platform"]}

    def connect(body: Credentials) -> tuple[SyncthingSetup, dict]:
        try:
            setup = SyncthingSetup(body.url or cfg.SYNCTHING_URL, body.api_key or cfg.SYNCTHING_API_KEY)
            return setup, setup.snapshot()
        except ValueError as error:
            raise HTTPException(400, str(error))
        except requests.RequestException as error:
            raise HTTPException(502, f"Syncthing unreachable: {error}")

    def planned(body: PlanRequest):
        setup, snap = connect(body)
        units, unmatched = SyncthingSetup.plan(snap, local_roots, body.roots, [a.model_dump() for a in body.assignments], known_platforms(), platform_map())
        conflicts = SyncthingSetup.conflicts(snap, units)
        clash = {(c["device"], c["folder_id"]) for c in conflicts}
        ids = {f["label"]: f["id"] for f in snap["folders"]}
        unmatched = [m for m in unmatched if (m["device"], ids.get(m["label"])) not in clash]
        return setup, snap, units, unmatched, conflicts

    @router.post("/info", responses=errors(400, 502))
    def info(body: Credentials) -> dict:
        """Devices, existing folders, local platform/core folders and a guess at Syncthing's roots."""
        _, snap = connect(body)
        info = SyncthingSetup.info(snap, local_roots, known_platforms())
        for device in info["devices"]:
            device["current"] = SyncthingSetup.guess(snap, info["root_guess"], device["id"])
        return info | {"env_credentials": bool(cfg.SYNCTHING_URL and cfg.SYNCTHING_API_KEY),
                                                         "local_roots": {k: str(v) if v else None for k, v in local_roots.items()}}

    @router.post("/plan", responses=errors(400, 502))
    def plan(body: PlanRequest) -> dict:
        """Dry run: the folders that would be created or shared, and existing shares the plan leaves alone. Changes nothing."""
        _, snap, units, unmatched, conflicts = planned(body)
        roots = [r.rstrip("/") for r in body.roots.values() if r]
        base = os.path.commonpath(roots) if roots else ""
        return {"units": [asdict(u) for u in units], "unmatched": unmatched, "conflicts": conflicts, "server_base": base,
                "server_dirs": {k: os.path.relpath(v, base) if v and base else v for k, v in body.roots.items()},
                "root_shares": {kind: next((f["label"] for f in snap["folders"] if root and f["path"].rstrip("/") == root.rstrip("/")), None)
                                for kind, root in body.roots.items()},
                "device_bases": {a.device: PROFILES[a.profile]["base"] for a in body.assignments if a.profile in PROFILES}}

    @router.post("/apply", responses=errors(400, 502))
    def apply(body: PlanRequest) -> dict:
        """Create the planned folders and share them with the chosen devices on the central Syncthing."""
        if not body.assignments:
            raise HTTPException(400, "Pick at least one device")
        setup, snap, units, _, conflicts = planned(body)
        removals = [c for c in conflicts if f"{c['device']}/{c['folder_id']}" in body.remove]  # only real conflicts can be removed
        try:
            done = setup.apply(units, snap["my_id"]) + setup.remove(removals)
        except requests.RequestException as error:
            raise HTTPException(502, f"Syncthing refused a change: {error}")
        logger.info(f"Syncthing setup applied: {done}")
        return {"message": f"{len(done)} change(s) sent to Syncthing", "done": done}

    return router
