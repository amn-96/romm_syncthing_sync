"""Syncthing auto-setup (prototype): read the central Syncthing, preview the shares a device profile needs, then create them.

Credentials come with each request and are never stored; blank fields fall back to SYNCTHING_URL / SYNCTHING_API_KEY."""
import os
import uuid
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger
from pydantic import BaseModel


from ..cores import RETROARCH_FOLDERS
from ..request_errors import describe_request_error
from ..two_way_sync import local_name
from ..syncthing_setup import ESDE_FOLDERS, FOLDER_NAME, PROFILES, RECOMMENDED_LAYOUT, SyncthingSetup, init_library, is_server_only, place_anchors
from .schemas import errors
from ..text import plural
from .views import PUSH_ONLY, WebContext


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
    folders: dict[str, str] = {}  # kind -> the device's own folder, for a firmware with none of its own (RetroArch 1:1)

    def device_profile(self) -> dict:
        """The firmware's profile, with the folders the user gave where it has none."""
        profile = PROFILES[self.profile]
        return {**profile, "base": {kind: base or self.folders.get(kind, "").strip() or None for kind, base in profile["base"].items()}}


class InfoRequest(Credentials):
    save_root: str = ""  # Syncthing's own path to the saves root, when the user entered one
    state_root: str = ""


class DeviceCheckRequest(Credentials):
    device: str
    name: str = ""  # the device's name in the wizard, for messages


class InitLibraryRequest(BaseModel):
    platforms: list[str]
    layout: dict[str, str] | None = None  # with RomM platforms: fill the new folders from RomM in this layout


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

    def stored_key(url: str, api_key: str, owner_url: str, owner_key: str) -> str:
        """The key typed in, else the stored one, but only for the URL it belongs to so a request can't aim it elsewhere."""
        return api_key or (owner_key if url.rstrip("/") == owner_url.rstrip("/") else "")

    def device_key(device: str, url: str, api_key: str) -> str:
        """Saved keys never go back to the browser."""
        saved = (ctx.store.kv_get("device_credentials") or {}).get(device, {})
        return stored_key(url, api_key, saved.get("url", ""), saved.get("api_key", ""))

    def connect(body: Credentials) -> tuple[SyncthingSetup, dict]:
        try:
            url = body.url or cfg.SYNCTHING_URL
            setup = SyncthingSetup(url, stored_key(url, body.api_key, cfg.SYNCTHING_URL, cfg.SYNCTHING_API_KEY))
            return setup, setup.snapshot()
        except ValueError as error:
            raise HTTPException(400, str(error))
        except requests.RequestException as error:
            message = describe_request_error(error, "Syncthing", body.url or cfg.SYNCTHING_URL)
            logger.warning(f"Syncthing setup: {message}")
            raise HTTPException(502, message)

    def planned(body: PlanRequest):
        setup, snap = connect(body)
        units, unmatched = SyncthingSetup.plan(snap, local_roots, body.roots, [a.model_dump() for a in body.assignments], known_platforms(),
                                               ctx.platform_map(), body.layout)
        conflicts = SyncthingSetup.conflicts(snap, units, {a.device: a.profile for a in body.assignments})
        clash = {(c["device"], c["folder_id"]) for c in conflicts}
        ids = {f["label"]: f["id"] for f in snap["folders"]}
        unmatched = [m for m in unmatched if (m["device"], ids.get(m["label"])) not in clash]
        return setup, snap, units, unmatched, conflicts

    @router.get("/platforms")
    def platforms() -> dict:
        """Platform folders to start an empty library with: RomM's platforms that have ROMs (empty if RomM is unreachable),
        each with the saves and states RomM would fill it with, and ES-DE's default folder names."""
        try:
            platforms = [p for p in ctx.user.get_platforms() if p["rom_count"]]
            files = {p["fs_slug"]: [] for p in platforms}
            for kind in ("save", "state"):
                for row in getattr(ctx.user, f"{kind}s").get():  # file_path: users/<user>/<kind>s/<platform fs_slug>/<rom id>[/<emulator>]
                    emulator = row["emulator"]
                    path_parts = row["file_path"].split("/")
                    if len(path_parts) < 4:
                        continue
                    files.get(path_parts[3], []).append({
                        "kind": kind, "name": local_name(SimpleNamespace(emulator=emulator, path=Path(row["file_name"]))),
                        "core": emulator and RETROARCH_FOLDERS.get(emulator, emulator), "rom_id": row["rom_id"]})
            ids = [p["id"] for p in platforms if files[p["fs_slug"]]]
            roms = {rom["id"]: rom for rom in ctx.user.get_full_library(platform_ids=ids, trim=lambda r: {
                "id": r["id"], "platform_id": r["platform_id"], "name": r["name"], "cover": r.get("path_cover_small")})["items"]} if ids else {}
            for file in (f for platform_files in files.values() for f in platform_files):
                rom = roms.get(file["rom_id"], {})
                file |= {"game": rom.get("name") or f"ROM {file['rom_id']}", "cover": rom.get("cover")}
            romm = sorted(({"folder": p["slug"], "name": p["display_name"], "files": files[p["fs_slug"]]} for p in platforms),
                          key=lambda p: p["name"].lower())
        except (requests.RequestException, KeyError) as error:
            logger.warning(f"Could not list RomM platforms: {error}")
            romm = []
        return {"romm": romm, "esde": [{"folder": f, "name": f} for f in ESDE_FOLDERS],
                "roots": {kind: bool(root) for kind, root in local_roots.items()}}

    @router.post("/init-library", responses=errors(400, 409, 500))
    def init(body: InitLibraryRequest) -> dict:
        """Create the chosen platform folders under the saves and states roots, so the Syncthing setup has folders to share."""
        if not ctx.engine.writable:
            raise HTTPException(409, PUSH_ONLY)
        if not body.platforms:
            raise HTTPException(400, "Pick at least one platform.")
        if not all(FOLDER_NAME.match(p) for p in body.platforms):
            raise HTTPException(400, "Folder names can only use letters, digits and . _ + -.")
        emptied = bool(ctx.store.kv_get("library_empty") and ctx.store.tracked_files())
        try:
            created = init_library([root for root in local_roots.values() if root], body.platforms)
        except OSError as error:
            logger.error(f"Could not create the library folders: {error}")
            raise HTTPException(500, f"Couldn't create the folders: {ctx.engine.failure_text(error)} If the sync folders were deleted and recreated on the host, "
                                     "restart the container so it attaches the new folders.")
        if emptied:  # its baselines describe files that are gone
            ctx.store.reset_history()
            logger.info("Sync history reset: onboarding an emptied library")
        ctx.store.kv_set("library_empty", False)
        ctx.store.kv_set("onboarded_platforms", sorted({*(ctx.store.kv_get("onboarded_platforms") or []), *body.platforms}))
        logger.info(f"Library initialized with {plural(len(created), 'folder')}")
        filled = 0
        if body.layout:
            filled = len(ctx.orchestrator.pull_from_romm(body.layout).games_synced)
        return {"message": f"Created {plural(len(created), 'folder')}" + (f" and filled {plural(filled, 'game')} from RomM." if filled else "."),
                "created": created, "games_filled": filled}

    @router.post("/info", responses=errors(400, 502))
    def info(body: InfoRequest) -> dict:
        """Devices, existing folders, local platform/core folders, and where Syncthing sees the roots: found by their anchor
        folders, else the paths entered or guessed. root_status per kind: "found", "missing" (not found, nothing entered)
        or "unverified" (entered or guessed, not confirmed: no anchor found, or push-only cannot write one)."""
        setup, snap = connect(body)
        info = SyncthingSetup.info(snap, local_roots, known_platforms(), ctx.platform_map())
        entered = {"save": body.save_root, "state": body.state_root}
        anchor_id = ctx.store.kv_get("anchor_id") or uuid.uuid4().hex[:12]
        ctx.store.kv_set("anchor_id", anchor_id)
        anchors = place_anchors(local_roots, anchor_id) if ctx.engine.writable else {}
        located = setup.locate_roots(anchors, [*entered.values(), *(os.getenv(f"{k.upper()}_SYNC_FOLDER", "") for k in anchors),
                                               *info["root_guess"].values()]) if anchors else {}
        roots, status = {}, {}
        for kind, root in local_roots.items():
            if root:
                roots[kind] = located.get(kind) or entered[kind] or info["root_guess"][kind]
                status[kind] = "found" if kind in located else "unverified" if roots[kind] else "missing"
        logger.info(f"Syncthing setup: roots {roots} ({status})")
        info |= {"root_guess": roots, "root_status": status, "anchors": anchors}
        saved = ctx.store.kv_get("device_credentials") or {}
        for device in info["devices"]:
            device["current"] = SyncthingSetup.guess(snap, info["root_guess"], device["id"])
            device["saved_url"] = saved.get(device["id"], {}).get("url", "")
            device["saved_key"] = device["id"] in saved
        return info | {"env_credentials": bool(cfg.SYNCTHING_URL and cfg.SYNCTHING_API_KEY),
                                                         "local_roots": {k: str(v) if v else None for k, v in local_roots.items()}}

    @router.post("/device-check", responses=errors(400))
    def device_check(body: DeviceCheckRequest) -> dict:
        """Test a device's own Syncthing URL and API key: an authenticated status call, and that it is the device picked."""
        try:
            my_id = SyncthingSetup(body.url, device_key(body.device, body.url, body.api_key))._call("GET", "/rest/system/status")["myID"]
        except ValueError as error:
            raise HTTPException(400, str(error))
        except requests.RequestException as error:
            message = describe_request_error(error, body.name or body.device[:7], body.url)
        else:
            name = body.name or body.device[:7]
            if my_id == body.device:
                logger.info(f"Syncthing setup: device {body.device[:7]} test connected")
                return {"ok": True, "message": f"Connected to {name}."}
            message = f"Wrong device: that Syncthing is {my_id[:7]}, not {name}."
        logger.warning(f"Syncthing setup: device {body.device[:7]} test failed: {message}")
        return {"ok": False, "message": message}

    @router.post("/device-credentials")
    def device_credentials(body: DeviceCheckRequest) -> dict:
        """Remember a device's Syncthing URL and API key for later setups, or forget them when the key is blank."""
        saved = ctx.store.kv_get("device_credentials") or {}
        if body.api_key:
            saved[body.device] = {"url": body.url, "api_key": body.api_key}
        else:
            saved.pop(body.device, None)
        ctx.store.kv_set("device_credentials", saved)
        return {"saved": body.device in saved}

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
                "device_bases": {a.device: a.device_profile()["base"] for a in body.assignments if a.profile in PROFILES}}

    @router.post("/apply", responses=errors(400, 409, 502))
    def apply(body: PlanRequest) -> dict:
        """Create the planned folders and share them with the chosen devices on the central Syncthing.
        Devices sent with their own Syncthing url and api_key also get the shares accepted at the planned paths."""
        if not body.assignments:
            raise HTTPException(400, "Pick at least one device.")
        setup, snap, units, _, conflicts = planned(body)
        if any(u.create for u in units) and not ctx.engine.writable:
            raise HTTPException(409, PUSH_ONLY)
        removals = [c for c in conflicts if f"{c['device']}/{c['folder_id']}" in body.remove]  # only real conflicts can be removed
        try:
            done = setup.apply(units, snap["my_id"], local_roots, cfg.SYNCTHING_SYNC_FOLDER_GROUP) + setup.remove(removals)
        except requests.RequestException as error:
            message = f"{describe_request_error(error, 'Syncthing', body.url or cfg.SYNCTHING_URL)} Some changes may already be applied."
            logger.warning(f"Syncthing setup: {message}")
            raise HTTPException(502, message)
        logger.info(f"Syncthing setup applied on the server. {plural(len(done), 'change')} made.")
        for change in done:
            logger.debug(change)
        names, problems, notes = {d["deviceID"]: d["name"] for d in snap["devices"]}, [], []
        for a in body.assignments:
            a.api_key = device_key(a.device, a.url, a.api_key)
            if a.profile not in PROFILES:
                continue
            name, profile = names.get(a.device, a.device[:7]), a.device_profile()
            notes += [f"Accept {u.label} on {name} as RetroArch's {u.kind}s folder."
                      for u in units if a.device in u.devices and not profile["base"].get(u.kind) and not is_server_only(a.device)]
            if not (a.url and a.api_key):
                continue
            device = f"{name} ({profile['short']})"
            try:  # one unreachable handheld must not hide what the server and the other devices got
                accepted, skipped = SyncthingSetup(a.url, a.api_key).accept(units, snap["my_id"], a.device, profile, name,
                                                                                  {f["id"]: f["path"] for f in snap["folders"]}, a.versioning,
                                                                                  cfg.SYNCTHING_SYNC_FOLDER_GROUP)
            except requests.RequestException as error:
                accepted, skipped = [], [f"{describe_request_error(error, name, a.url)} Its shares weren't accepted."]
            logger.info(f"{device} accepted all Syncthing shares." if not skipped else
                        f"{device} didn't accept all Syncthing shares: {plural(len(skipped), 'problem')}.")
            for change in accepted:
                logger.debug(change)
            for problem in skipped:
                logger.warning(problem)
            done, problems = done + accepted, problems + skipped
        return {"message": f"Sent {plural(len(done), 'change')} to Syncthing.", "done": done, "problems": problems, "notes": notes}

    return router
