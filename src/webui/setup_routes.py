"""Syncthing auto-setup (prototype): read the central Syncthing, preview the shares a device profile needs, then create them.

Credentials come with each request and are never stored; blank fields fall back to SYNCTHING_URL / SYNCTHING_API_KEY."""
import os
from dataclasses import asdict

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger
from pydantic import BaseModel


from ..syncthing_setup import ESDE_FOLDERS, FOLDER_NAME, PROFILES, RECOMMENDED_LAYOUT, SyncthingSetup, init_library
from .schemas import errors
from .views import WebContext


class Credentials(BaseModel):
    url: str = ""
    api_key: str = ""


class Assignment(BaseModel):
    device: str
    profile: str
    platforms: list[str] | None = None  # None: every platform folder
    cores: dict[str, list[str]] = {}  # platform folder -> cores to share it per on this device; missing ones take default_cores
    sources: dict[str, dict[str, str]] = {}  # platform folder -> {picked core: server core folder whose saves feed it, "" for none}
    url: str = ""  # the device's own Syncthing; with api_key, apply also accepts the shares there
    api_key: str = ""
    versioning: bool = True  # with url and api_key: keep DEVICE_VERSIONING on every planned share on the device


class DeviceCheckRequest(Credentials):
    device: str


def device_error(error: requests.RequestException, url: str, doing: str) -> str:
    """Why a device's own Syncthing could not be used, in words for the wizard."""
    if isinstance(error, requests.HTTPError) and error.response.status_code in (401, 403):
        return "its Syncthing rejected the API key"
    if isinstance(error, (requests.ConnectionError, requests.Timeout)):
        return f"could not reach its Syncthing at {url}"
    return f"could not {doing} ({error})"


class InitLibraryRequest(BaseModel):
    platforms: list[str]


class PlanRequest(Credentials):
    save_root: str = ""  # Syncthing's own path to the saves root
    state_root: str = ""
    assignments: list[Assignment] = []
    remove: list[str] = []  # "<device>/<folder id>" conflicts to resolve by taking the device off the folder
    layout: dict[str, str] = RECOMMENDED_LAYOUT  # how platform folders that hold nothing yet are kept: "platform" or "core"

    @property
    def roots(self) -> dict[str, str]:
        return {"save": self.save_root, "state": self.state_root}


def setup_router(ctx: WebContext) -> APIRouter:
    router = APIRouter(prefix="/api/syncthing-setup", tags=["syncthing setup"])
    cfg = ctx.cfg
    local_roots = {kind: cfg.sync_dir_for(kind) for kind in ("save", "state")}

    def known_platforms() -> set[str]:
        """Folder names that are real platforms: every alias in the platform map plus folders the library already matched to RomM.
        Keeps off-layout folders (gba-mgba, Overlays-main) out of the picker."""
        mapping = ctx.platform_map()
        aliases = {slug.lower() for slug in mapping} | {a.lower() for names in mapping.values() for a in names or []}
        onboarded = {p.lower() for p in ctx.store.kv_get("onboarded_platforms") or []}
        return aliases | onboarded | {row["local_platform"].lower() for row in ctx.store.library() if row["local_platform"]}

    def connect(body: Credentials) -> tuple[SyncthingSetup, dict]:
        try:
            setup = SyncthingSetup(body.url or cfg.SYNCTHING_URL, body.api_key or cfg.SYNCTHING_API_KEY)
            return setup, setup.snapshot()
        except ValueError as error:
            raise HTTPException(400, str(error))
        except requests.RequestException as error:
            logger.warning(f"Syncthing setup: Syncthing unreachable: {error}")
            raise HTTPException(502, f"Syncthing unreachable: {error}")

    def planned(body: PlanRequest):
        setup, snap = connect(body)
        units, unmatched = SyncthingSetup.plan(snap, local_roots, body.roots, [a.model_dump() for a in body.assignments], known_platforms(),
                                               ctx.platform_map(), body.layout)
        conflicts = SyncthingSetup.conflicts(snap, units)
        clash = {(c["device"], c["folder_id"]) for c in conflicts}
        ids = {f["label"]: f["id"] for f in snap["folders"]}
        unmatched = [m for m in unmatched if (m["device"], ids.get(m["label"])) not in clash]
        return setup, snap, units, unmatched, conflicts

    @router.get("/platforms")
    def platforms() -> dict:
        """Platform folders to start an empty library with: RomM's platforms that have ROMs (empty if RomM is unreachable),
        and ES-DE's default folder names."""
        try:
            romm = sorted(({"folder": p["slug"], "name": p["display_name"]} for p in ctx.user.get_platforms() if p["rom_count"]),
                          key=lambda p: p["name"].lower())
        except (requests.RequestException, KeyError) as error:
            logger.warning(f"Could not list RomM platforms: {error}")
            romm = []
        return {"romm": romm, "esde": [{"folder": f, "name": f} for f in ESDE_FOLDERS]}

    @router.post("/init-library", responses=errors(400, 409))
    def init(body: InitLibraryRequest) -> dict:
        """Create the chosen platform folders under the saves and states roots, so the Syncthing setup has folders to share."""
        if not ctx.engine.writable:
            raise HTTPException(409, "Push-only mode never writes to the sync folders")
        if not body.platforms or not all(FOLDER_NAME.match(p) for p in body.platforms):
            raise HTTPException(400, "Pick at least one platform; folder names are letters, digits and . _ + -")
        created = init_library([root for root in local_roots.values() if root], body.platforms)
        ctx.store.kv_set("onboarded_platforms", sorted({*(ctx.store.kv_get("onboarded_platforms") or []), *body.platforms}))
        logger.info(f"Library initialized with {len(created)} folder(s)")
        return {"message": f"Created {len(created)} folder(s)", "created": created}

    @router.post("/info", responses=errors(400, 502))
    def info(body: Credentials) -> dict:
        """Devices, existing folders, local platform/core folders and a guess at Syncthing's roots."""
        _, snap = connect(body)
        info = SyncthingSetup.info(snap, local_roots, known_platforms(), ctx.platform_map())
        for device in info["devices"]:
            device["current"] = SyncthingSetup.guess(snap, info["root_guess"], device["id"])
        return info | {"env_credentials": bool(cfg.SYNCTHING_URL and cfg.SYNCTHING_API_KEY),
                                                         "local_roots": {k: str(v) if v else None for k, v in local_roots.items()}}

    @router.post("/device-check", responses=errors(400))
    def device_check(body: DeviceCheckRequest) -> dict:
        """Test a device's own Syncthing URL and API key: an authenticated status call, and that it is the device picked."""
        try:
            my_id = SyncthingSetup(body.url, body.api_key)._call("GET", "/rest/system/status")["myID"]
        except ValueError as error:
            raise HTTPException(400, str(error))
        except requests.RequestException as error:
            message = device_error(error, body.url, "reach its Syncthing")
        else:
            if my_id == body.device:
                logger.info(f"Syncthing setup: device {body.device[:7]} test connected")
                return {"ok": True, "message": "connected"}
            message = f"connected, but that Syncthing is device {my_id[:7]}, not this one"
        logger.warning(f"Syncthing setup: device {body.device[:7]} test failed: {message}")
        return {"ok": False, "message": message}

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

    @router.post("/apply", responses=errors(400, 409, 502))
    def apply(body: PlanRequest) -> dict:
        """Create the planned folders and share them with the chosen devices on the central Syncthing.
        Devices sent with their own Syncthing url and api_key also get the shares accepted at the planned paths."""
        if not body.assignments:
            raise HTTPException(400, "Pick at least one device")
        setup, snap, units, _, conflicts = planned(body)
        if any(u.create for u in units) and not ctx.engine.writable:
            raise HTTPException(409, "Push-only mode never writes to the sync folders")
        removals = [c for c in conflicts if f"{c['device']}/{c['folder_id']}" in body.remove]  # only real conflicts can be removed
        try:
            done = setup.apply(units, snap["my_id"], local_roots) + setup.remove(removals)
        except requests.RequestException as error:
            logger.warning(f"Syncthing setup: Syncthing refused a change: {error}")
            raise HTTPException(502, f"Syncthing refused a change: {error}")
        names, problems = {d["deviceID"]: d["name"] for d in snap["devices"]}, []
        for a in body.assignments:
            if not (a.url and a.api_key and a.profile in PROFILES):
                continue
            name = names.get(a.device, a.device[:7])
            try:  # one unreachable handheld must not hide what the server and the other devices got
                accepted, skipped = SyncthingSetup(a.url, a.api_key).accept(units, snap["my_id"], a.device, PROFILES[a.profile], name,
                                                                                  {f["id"]: f["path"] for f in snap["folders"]}, a.versioning)
                done, problems = done + accepted, problems + skipped
            except requests.RequestException as error:
                problems.append(f"{name}: {device_error(error, a.url, 'accept the shares there')}")
        logger.info(f"Syncthing setup applied: {done}")
        for problem in problems:
            logger.warning(f"Syncthing setup: {problem}")
        return {"message": f"{len(done)} change(s) sent to Syncthing", "done": done, "problems": problems}

    return router
