"""Routes that change files: conflict resolution, held downloads, Syncthing conflict copies, and manual sync runs.

Every change runs under SYNC_LOCK so it never races a sync."""
import shutil
from pathlib import Path, PurePosixPath

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger

from ..conflict_resolution import LayoutUnavailable
from ..library_classes import LibraryScanner, RetroGameServer
from ..request_errors import describe_request_error
from ..store import KEY
from ..sync_orchestrator import SYNC_LOCK
from ..layout_migration import conflicted, plan_consolidation, plan_migration
from .. import share_move
from ..syncthing_setup import SyncthingSetup, shared_platforms, sorted_cores, subdirs
from .schemas import (AddLocalRequest, ConsolidateRequest, FileKey, LayoutDeleteRequest, LayoutFixRequest, LibraryDuplicateRequest, Message, Ok, ResolveRequest, SaveChoiceRequest, SnapshotConflictRequest,
                      SyncthingKeepCurrentRequest, SyncthingResolveRequest, errors)
from ..text import plural
from .views import DISMISSIBLE_WARNINGS, FEATURE_NOTICES, PUSH_ONLY, WebContext


def action_router(ctx: WebContext) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["actions"])
    store, engine, conflicts = ctx.store, ctx.engine, ctx.conflicts

    def held_row(body: FileKey) -> dict:
        row = store.library_row(body.rom_id, body.kind, body.file_name, body.emulator)
        if row is None or row["status"] != "blocked":
            raise HTTPException(404, "That file isn't held for a decision.")
        return row

    def syncthing_original(path: str, originals: dict[str, Path]) -> Path:
        if path not in originals:
            raise HTTPException(404, f"No Syncthing conflict copy named {Path(path).name}. It may already be resolved.")
        return originals[path]

    def require_writable(reason: str = PUSH_ONLY) -> None:
        if not engine.writable:
            raise HTTPException(409, reason)
        if engine.degraded:
            raise HTTPException(409, engine.degraded)

    @router.post("/conflicts/resolve", responses=errors(404, 409, 500))
    def resolve(body: ResolveRequest) -> Ok:
        """Keep one side of a conflict or difference. The other side's copy is backed up first."""
        row = store.library_row(body.rom_id, body.kind, body.file_name, body.emulator)
        if row is None or row["status"] not in ("conflict", "differs"):
            raise HTTPException(404, f"{body.file_name} has no open conflict.")
        if body.keep == "romm":
            require_writable()
        with SYNC_LOCK:
            try:
                conflicts.resolve(row, body.keep)
            except (OSError, RuntimeError, requests.RequestException) as error:
                logger.error(f"Could not resolve {body.file_name}: {error}")
                raise HTTPException(500, f"Couldn't resolve {body.file_name}: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/snapshot-conflicts/resolve", responses=errors(404, 409, 500))
    def resolve_snapshot_conflict(body: SnapshotConflictRequest) -> Ok:
        """Settle a game whose snapshot channel moved in RomM. Keeping RomM's overwrites sync-folder files, after backing them up."""
        if body.rom_id not in engine.snapshots.conflicts():
            raise HTTPException(404, "That game has no snapshot conflict.")
        if body.keep == "romm":
            require_writable()
        with SYNC_LOCK:
            try:
                conflicts.resolve_snapshot_conflict(body.rom_id, body.keep, body.delete_extra)
            except (OSError, RuntimeError, requests.RequestException) as error:
                logger.error(f"Could not resolve the snapshot conflict of ROM {body.rom_id}: {engine.failure_text(error)}")
                raise HTTPException(500, f"Couldn't resolve the snapshot conflict: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/save-choices/resolve", responses=errors(404, 409, 500))
    def resolve_save_choice(body: SaveChoiceRequest) -> Ok:
        """Settle a game that syncs as snapshots and has more than one save file: keep one, or keep them all as they sync."""
        choice = next((c for c in conflicts.save_choices() if c["rom_id"] == body.rom_id), None)
        if choice is None or (body.keep is not None and body.keep not in {s["path"] for s in choice["saves"]}):
            raise HTTPException(404, "That game has no such save to keep.")
        if body.keep is not None:
            require_writable("Push-only mode is on, so the other saves' copies in RomM can't be deleted.")
        with SYNC_LOCK:
            try:
                conflicts.resolve_save_choice(choice, body.keep)
            except (OSError, RuntimeError, requests.RequestException) as error:
                logger.error(f"Could not settle the saves of ROM {body.rom_id}: {engine.failure_text(error)}")
                raise HTTPException(500, f"Couldn't settle the saves: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/blocked/add-local", responses=errors(404, 409, 500))
    def add_local(body: AddLocalRequest) -> Ok:
        """Download a held RomM file into the platform or core folder. Never overwrites."""
        row = held_row(body)
        require_writable()
        with SYNC_LOCK:
            try:
                conflicts.add_to_local(row, body.layout)
            except LayoutUnavailable as error:
                logger.warning(f"Not added {body.file_name}: {error}")
                raise HTTPException(409, f"Couldn't add {body.file_name} to the sync folder: {error}")
            except (OSError, RuntimeError, requests.RequestException) as error:
                logger.error(f"Could not add {body.file_name} to the sync folder: {error}")
                raise HTTPException(500, f"Couldn't add {body.file_name} to the sync folder: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/blocked/delete-romm", responses=errors(404, 409, 500))
    def delete_romm(body: FileKey) -> Ok:
        """Delete a held RomM file the sync-folder copy supersedes. RomM's bytes are backed up first."""
        row = held_row(body)
        require_writable("Push-only mode is on, so RomM files can't be deleted.")
        with SYNC_LOCK:
            try:
                conflicts.delete_from_romm(row)
            except (OSError, requests.RequestException) as error:
                logger.error(f"Could not delete {body.file_name} from RomM: {error}")
                raise HTTPException(500, f"Couldn't delete {body.file_name} from RomM: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/games/{rom_id}/replace-romm", responses=errors(404, 409, 500))
    def replace_romm(rom_id: int) -> Message:
        """Replace every save and state RomM holds for a game with the sync folder's. RomM's copies are backed up first."""
        if not any(row["rom_id"] == rom_id and row["local_path"] for row in store.library()):
            raise HTTPException(404, "The sync folder holds nothing for that game.")
        require_writable("Push-only mode is on, so RomM files can't be deleted.")
        if store.channel(rom_id):
            raise HTTPException(409, "This game syncs as RomM snapshots, so its copies can't be replaced.")
        with SYNC_LOCK:
            try:
                deleted, uploaded = conflicts.replace_romm_copies(rom_id)
            except (OSError, RuntimeError, requests.RequestException) as error:
                logger.error(f"Could not replace RomM's copies of ROM {rom_id}: {engine.failure_text(error)}")
                raise HTTPException(500, f"Couldn't replace RomM's copies: {engine.failure_text(error)}")
        return Message(message=f"Replaced {plural(deleted, 'RomM file')} with {uploaded} from the sync folder.")

    @router.post("/syncthing-conflicts/resolve", responses=errors(404, 409, 500))
    def resolve_syncthing_conflict(body: SyncthingResolveRequest) -> Ok:
        """Keep the original or the conflict copy; the other moves to the backup folder."""
        original = syncthing_original(body.path, ctx.syncthing_originals())
        require_writable()
        with SYNC_LOCK:
            try:
                conflicts.resolve_syncthing_conflict(Path(body.path), original, body.keep)
            except OSError as error:
                logger.error(f"Could not resolve {body.path}: {error}")
                raise HTTPException(500, f"Couldn't resolve {Path(body.path).name}: {engine.failure_text(error)}")
        return Ok(ok=True)

    @router.post("/syncthing-conflicts/keep-current", responses=errors(404, 409, 500))
    def keep_current_files(body: SyncthingKeepCurrentRequest) -> Message:
        """Keep the current file for each conflict copy listed; the copies move to the backup folder."""
        originals = ctx.syncthing_originals()
        pairs = [(path, syncthing_original(path, originals)) for path in body.paths]
        require_writable()
        with SYNC_LOCK:
            for path, original in pairs:
                try:
                    conflicts.resolve_syncthing_conflict(Path(path), original, "original")
                except OSError as error:
                    logger.error(f"Could not resolve {path}: {error}")
                    raise HTTPException(500, f"Couldn't resolve {Path(path).name}: {engine.failure_text(error)}")
        return Message(message=f"Backed up and removed {plural(len(body.paths), 'sync-conflict file')}.")

    @router.post("/library-duplicates/resolve", responses=errors(404, 409, 500))
    def resolve_library_duplicate(body: LibraryDuplicateRequest) -> Ok:
        """Keep one copy of a file found in two places (platform and core folder, or two folders of one platform); the others are backed up and removed."""
        duplicate = next((d for d in ctx.library_duplicates() if body.keep in d["paths"]), None)
        if duplicate is None:
            raise HTTPException(404, "That duplicate is already resolved.")
        require_writable()
        with SYNC_LOCK:
            try:
                conflicts.resolve_library_duplicate(Path(body.keep), [Path(p) for p in duplicate["paths"] if p != body.keep])
            except (OSError, requests.RequestException) as error:
                logger.error(f"Could not resolve {body.keep}: {error}")
                raise HTTPException(500, f"Couldn't resolve {Path(body.keep).name}: {engine.failure_text(error)}")
        if duplicate["cross"]:  # the game was held; nothing else syncs the kept copy until its files change
            ctx.orchestrator.full_sync()
        return Ok(ok=True)

    def platform_dir(body: LayoutFixRequest) -> Path:
        root = ctx.cfg.sync_dir_for(body.kind)
        if body.platform not in subdirs(root):
            raise HTTPException(404, f"There's no {body.platform} folder in the {body.kind}s folder.")
        return root / body.platform

    def planned_moves(body: LayoutFixRequest, folder: Path) -> list:
        try:
            return plan_migration(body.kind, folder, body.layout, body.core_folder)
        except ValueError as error:
            raise HTTPException(400, str(error))

    @router.post("/library-structure/preview", responses=errors(400, 404))
    def preview_layout_fix(body: LayoutFixRequest) -> dict:
        """What a library structure fix would move, and what it would leave, with why, plus the platform folder's contents. Changes nothing."""
        folder = platform_dir(body)
        moves = [{"source": str(m.source.relative_to(folder)), "target": str(m.target.relative_to(folder)) if m.target else None,
                  "why": m.why} for m in planned_moves(body, folder)]
        contents = sorted(((p.relative_to(folder), p.is_dir()) for p in folder.rglob("*")), key=lambda entry: entry[0].as_posix().lower())
        return {"moves": moves, "contents": [path.as_posix() + "/" * is_dir for path, is_dir in contents
                                             if not any(part.startswith(".") for part in path.parts)]}

    @router.post("/library-structure/delete", responses=errors(400, 404, 409, 500))
    def delete_layout_file(body: LayoutDeleteRequest) -> Message:
        """Delete one file a library structure preview lists, from the sync folder and RomM. Both copies are backed up first."""
        folder = platform_dir(body)
        require_writable()
        with SYNC_LOCK:
            path = next((m.source for m in planned_moves(body, folder) if str(m.source.relative_to(folder)) == body.source), None)
            if path is None:
                raise HTTPException(404, f"{body.source} isn't part of this fix. It may already be gone.")
            if path.name in conflicted(path.parent):
                raise HTTPException(409, "It has a Syncthing conflict copy. Resolve that under Needs You first.")
            try:
                conflicts.delete_file(path)
            except (OSError, requests.RequestException) as error:
                logger.error(f"Could not delete {path}: {error}")
                raise HTTPException(500, f"Couldn't delete {path.name}: {engine.failure_text(error)}")
        return Message(message=f"Backed up and deleted {body.source}.")

    @router.post("/library-structure/fix", responses=errors(400, 404, 409, 500))
    def fix_layout(body: LayoutFixRequest) -> dict:
        """Move a platform's files to the chosen layout, keeping their sync history; saves moved into a core folder are re-filed in RomM."""
        folder = platform_dir(body)
        require_writable()
        with SYNC_LOCK:
            try:
                moved, stayed = conflicts.migrate_layout(body.kind, folder.name, body.layout, body.core_folder)
            except ValueError as error:
                raise HTTPException(400, str(error))
            except OSError as error:
                logger.error(f"Library structure fix for {body.platform} stopped: {error}")
                raise HTTPException(500, f"The move stopped partway: {engine.failure_text(error)} Some files may already have moved.")
        return {"message": f"Moved {plural(len(moved), 'file')}" + (f" and left {len(stayed)} in place." if stayed else "."), "moved": moved, "stayed": stayed}

    def syncthing_check(keep: str, others: list[str]) -> tuple[str | None, list[str], bool, dict | None]:
        """(why the consolidation is refused, warnings, whether the check covered every root, the shares to move). A share at or
        inside a folder being emptied has to move with its files, or moving them would delete them from its devices."""
        roots = {kind: ctx.cfg.sync_dir_for(kind) for kind in ("save", "state")}
        rename = f"If a device keeps ROMs in {' or '.join(others)}, rename that folder to {keep}."
        if not (ctx.cfg.SYNCTHING_URL and ctx.cfg.SYNCTHING_API_KEY):
            return None, ["Syncthing isn't set up here. Check that no share uses these folders.", rename], False, None
        try:
            setup = SyncthingSetup(ctx.cfg.SYNCTHING_URL, ctx.cfg.SYNCTHING_API_KEY)
            snap = setup.snapshot()
            _, st_roots = ctx.locate_sync_roots(setup, list(SyncthingSetup.info(snap, roots)["root_guess"].values()))
        except requests.RequestException as error:
            return None, [f"{describe_request_error(error, 'Syncthing', ctx.cfg.SYNCTHING_URL)} Check its shares yourself.", rename], False, None
        kept_cores = {kind: sorted_cores(root / keep) for kind, root in roots.items() if root}
        moves = share_move.planned_moves(snap, st_roots, others, keep, kept_cores)
        moved, taken = {m["id"] for m in moves}, {m["new_path"] for m in moves}
        if held := [f["label"] or f["id"] for f in snap["folders"] if f["id"] not in moved and f["path"].rstrip("/") in taken]:
            return f"{', '.join(held)} already shares /{keep}. Remove one of the shares first.", [], True, None
        whole = SyncthingSetup.shares_touching(snap, st_roots, others)[1]
        warnings = [f"Devices on {', '.join(f['label'] or f['id'] for f in whole)} also get this move."] if whole else []
        if missing := [kind for kind, root in roots.items() if root and kind not in st_roots]:
            warnings.append(f"Couldn't check Syncthing shares for {' and '.join(missing)}s.")
        names = {d["deviceID"]: d["name"] for d in snap["devices"]}
        shares = {"setup": setup, "moves": moves, "names": {d: names.get(d, d[:7]) for m in moves for d in m["devices"]}} if moves else None
        tree = sorted({names.get(d["deviceID"], d["deviceID"][:7]) for f in whole for d in f["devices"] if d["deviceID"] != snap["my_id"]})
        if tree:
            warnings.append(f"If {', '.join(tree)} keep ROMs in {' or '.join(others)}, rename that folder to {keep}. Otherwise those games start with no save.")
        return None, warnings, not missing, shares

    def device_setups(shares: dict, devices: dict) -> tuple[dict, dict]:
        """(Syncthing clients by owner, the access used), after checking each device answers, so nothing is removed otherwise."""
        setups, access = {share_move.SERVER: shares["setup"]}, {}
        for device, name in shares["names"].items():
            given = devices.get(device)
            url = given.url if given else ""
            key = ctx.device_key(device, url, given.api_key) if given else ""
            if not (url and key):
                raise HTTPException(409, f"Enter {name}'s Syncthing URL and API key.")
            setups[device] = SyncthingSetup(url, key)
            try:
                if setups[device]._call("GET", "/rest/system/status")["myID"] != device:
                    raise HTTPException(409, f"That Syncthing isn't {name}.")
            except requests.RequestException as error:
                raise HTTPException(409, describe_request_error(error, name, url))
            access[device] = {"url": url, "api_key": key}
        return setups, access

    def restore_shares() -> None:
        """Add back the shares an interrupted or failed move left removed."""
        if not (pending := ctx.store.kv_get("share_move")):
            return
        setups = {share_move.SERVER: SyncthingSetup(ctx.cfg.SYNCTHING_URL, ctx.cfg.SYNCTHING_API_KEY),
                  **{device: SyncthingSetup(a["url"], a["api_key"]) for device, a in pending["access"].items()}}
        if failed := share_move.add_back(setups, pending["entries"]):
            ctx.store.kv_set("share_move", {**pending, "entries": failed})
            logger.error(f"Couldn't add back {plural(len(failed), 'Syncthing share')}. romm_sync tries again when it restarts.")
        else:
            ctx.store.kv_delete("share_move")

    def move_files(merges: list, emptied: list[Path], keep: str, shares: dict | None, devices: dict) -> None:
        """Consolidate the files, taking the shares on the emptied folders off first and adding them back on `keep`."""
        if not shares:
            return conflicts.consolidate(merges, emptied)
        setups, access = device_setups(shares, devices)
        entries = share_move.capture(setups, shares["moves"])
        ctx.store.kv_set("share_move", {"entries": entries, "access": access})
        try:
            share_move.remove(setups, entries)
            for marker in (folder / name for folder in emptied for name in (".stfolder", ".stignore")):
                shutil.rmtree(marker) if marker.is_dir() else marker.unlink(missing_ok=True)
            conflicts.consolidate(merges, emptied)
            new_paths = {m["id"]: m["new_path"] for m in shares["moves"]}
            for entry in entries:
                if entry["owner"] == share_move.SERVER:
                    entry["config"]["path"] = new_paths[entry["config"]["id"]]
            ctx.store.kv_set("share_move", {"entries": entries, "access": access})
        finally:
            restore_shares()

    def consolidation(body: ConsolidateRequest) -> tuple[list, list[Path], str | None, list[str], dict | None]:
        """(merges, folders being emptied, why it is refused, warnings, shares to move) for merging the folders that feed `body.slug` into `body.keep`."""
        keep = body.keep
        roots = {kind: ctx.cfg.sync_dir_for(kind) for kind in ("save", "state")}
        platform_map = ctx.platform_map()
        group = shared_platforms(roots, platform_map, store.folder_platforms()).get(body.slug, [])
        if keep not in group:
            raise HTTPException(404, f"/{keep} doesn't share RomM's {body.slug} platform with another folder.")
        if body.slug in group and keep != body.slug:
            raise HTTPException(409, f"Consolidate into /{body.slug}.")
        unique_roots = list(dict.fromkeys(roots.values()))
        others = [name for name in group if name != keep]
        emptied = [root / name for root in unique_roots for name in others]
        involved = [folder for folder in [*emptied, *(root / keep for root in unique_roots)] if folder.exists()]
        if any(folder.is_symlink() or any(p.is_symlink() for p in folder.rglob("*")) for folder in involved):
            return [], emptied, "Symlinks found. Move these files by hand.", [], None
        if LibraryScanner.find_syncthing_conflicts(involved):
            return [], emptied, "Resolve Syncthing conflicts first.", [], None
        searched = RetroGameServer([], platform_map).romm_platforms(keep)
        if stranded := sorted({(row["local_platform"], row["platform_slug"]) for row in store.library()
                               if row["local_path"] and row["local_platform"] in others and row["platform_slug"] not in searched}):
            games = " and ".join(sorted({f"/{folder}'s games" for folder, _ in stranded}))
            return [], emptied, f"Keeping /{keep} would stop {games} syncing. Keep the other folder.", [], None
        blocked, warnings, confirmed, shares = syncthing_check(keep, others)
        # Syncthing puts a .stfolder marker at the root of every share
        if not confirmed and (marked := [f"{f.parent.name}/{f.name}" for f in emptied if (f / ".stfolder").exists()]):
            blocked = f"{', '.join(marked)} looks like a Syncthing share. Remove it and its .stfolder first."
        return plan_consolidation(unique_roots, keep, others), emptied, blocked, warnings, shares

    def shown_shares(shares: dict | None) -> dict:
        saved = ctx.store.kv_get("device_credentials") or {}
        return {"shares": [{"label": m["label"], "from": PurePosixPath(m["path"]).name, "to": PurePosixPath(m["new_path"]).name,
                            "devices": [shares["names"][d] for d in m["devices"]]} for m in shares["moves"]] if shares else [],
                "devices": [{"id": d, "name": name, "url": saved.get(d, {}).get("url", ""), "saved_key": d in saved}
                            for d, name in shares["names"].items()] if shares else []}

    @router.post("/library-structure/consolidate/preview", responses=errors(404, 409))
    def preview_consolidation(body: ConsolidateRequest) -> dict:
        """What merging the folders that feed one RomM platform into `keep` would do: each file's `action` is "move", "replace" (the file
        at `target` is backed up and replaced) or "discard" (`target` is kept; `source` is backed up and removed). `blocked` says why
        it is refused. Moves no file."""
        require_writable()
        merges, emptied, blocked, warnings, shares = consolidation(body)
        roots = {ctx.cfg.sync_dir_for(kind): f"{kind}s/" for kind in ("save", "state")} if not ctx.cfg.ALL_SYNC_DIR else {ctx.cfg.ALL_SYNC_DIR: ""}

        def shown(path: Path) -> str:
            return next(label + path.relative_to(root).as_posix() for root, label in roots.items() if path.is_relative_to(root))

        return {"files": [] if blocked else [{"source": shown(m.source), "target": shown(m.target), "action": m.action} for m in merges],
                "blocked": blocked, "warnings": warnings, **shown_shares(shares),
                "backup_days": ctx.cfg.LOG_DB_RETENTION_DAYS}

    @router.post("/library-structure/consolidate", responses=errors(404, 409, 500))
    def consolidate(body: ConsolidateRequest) -> Message:
        """Merge the folders that feed one RomM platform into `keep`, newest modification time winning, then run a full sync.
        Confirm the preview with the user first."""
        require_writable()
        with SYNC_LOCK:
            merges, emptied, blocked, _, shares = consolidation(body)
            if blocked:
                raise HTTPException(409, blocked)
            try:
                move_files(merges, emptied, body.keep, shares, body.devices)
            except requests.RequestException as error:
                raise HTTPException(500, f"{describe_request_error(error, 'Syncthing', ctx.cfg.SYNCTHING_URL)} Check the Syncthing shares.")
            except OSError as error:
                logger.error(f"Consolidating into {body.keep} stopped: {error}")
                raise HTTPException(500, f"The move stopped partway: {engine.failure_text(error)} Some files may already have moved.")
        synced = ctx.orchestrator.full_sync().success
        return Message(message=f"Consolidated into /{body.keep}." + ("" if synced else " The sync afterwards had errors; see the log.")
                       + (" Some shares weren't added back; restart romm_sync." if ctx.store.kv_get("share_move") else ""))

    @router.post("/orphans/dismiss")
    def dismiss_orphans() -> Message:
        """Clear the "no longer in RomM" list. Files orphaned later still show up."""
        orphans = ctx.orphans()
        store.kv_set("dismissed_orphans", (store.kv_get("dismissed_orphans") or []) + [[o[c] for c in KEY] for o in orphans])
        logger.info(f"Cleared {plural(len(orphans), 'file')} from the no-longer-in-RomM list")
        return Message(message=f"Cleared {plural(len(orphans), 'file')}.")

    @router.post("/warnings/{warning}/dismiss", responses=errors(404))
    def dismiss_warning(warning: str) -> Ok:
        """Hide a warning card in Needs You, or a library_structure note by its `id`."""
        if warning not in DISMISSIBLE_WARNINGS | {note.get("id") for note in ctx.filesystem_state()["library_structure"]}:
            raise HTTPException(404, f"No dismissible warning {warning!r}.")
        store.kv_set("dismissed_warnings", [*(store.kv_get("dismissed_warnings") or []), warning])
        return Ok(ok=True)

    @router.post("/actions/reset-ui-messages")
    def reset_ui_messages() -> Message:
        """Show every dismissed warning, feature notice and no-longer-in-RomM file again."""
        store.kv_delete("dismissed_warnings", "dismissed_notices", "dismissed_orphans")
        return Message(message="Dismissed messages will show again.")

    @router.post("/actions/reset-history")
    def reset_history() -> Message:
        """Clear the sync history and re-learn it from the files on disk at the next sync. Files that differ from RomM's copy are listed in Needs You."""
        with SYNC_LOCK:
            tracked = store.tracked_files()
            store.reset_history()
        logger.info(f"Sync history reset: forgot baselines for {plural(tracked, 'file')}")
        return Message(message=f"Sync history reset. The next sync re-learns {plural(tracked, 'file')}'s baselines from what's on disk.")

    @router.post("/feature-notices/{notice}/dismiss", responses=errors(404))
    def dismiss_feature_notice(notice: str) -> Ok:
        """Hide a new-feature notice in Needs You for good."""
        if notice not in FEATURE_NOTICES:
            raise HTTPException(404, f"No feature notice {notice!r}.")
        store.kv_set("dismissed_notices", [*(store.kv_get("dismissed_notices") or []), notice])
        return Ok(ok=True)

    @router.post("/actions/prune-backups")
    def prune_backups() -> Message:
        """Delete backups older than LOG_DB_RETENTION_DAYS."""
        with SYNC_LOCK:
            return Message(message=f"Pruned {plural(conflicts.prune_backups(), 'backup')}.")

    @router.post("/actions/rebuild-library", responses=errors(500))
    def rebuild_library() -> Message:
        """Run a full sync now. Progress is at /api/actions/rebuild-library/progress."""
        sync_result = ctx.orchestrator.full_sync()
        if not sync_result.success:
            raise HTTPException(500, f"Rebuild failed: {sync_result.error_message}" if sync_result.error_message else f"Rebuild failed for {plural(len(sync_result.games_failed), 'game')}.")
        return Message(message="Library rebuilt.")

    @router.post("/actions/pull", responses=errors(409, 500))
    def pull() -> Message:
        """Pull RomM's changes into the sync folders now, without pushing."""
        require_writable()
        sync_result = ctx.orchestrator.pull_from_romm()
        if not sync_result.success:
            raise HTTPException(500, f"Pull failed: {sync_result.error_message}" if sync_result.error_message else f"Pull failed for {plural(len(sync_result.games_failed), 'game')}.")
        return Message(message="Pulled changes from RomM.")

    restore_shares()
    return router
