"""Routes that change files: conflict resolution, held downloads, Syncthing conflict copies, and manual sync runs.

Every change runs under SYNC_LOCK so it never races a sync."""
from pathlib import Path

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger

from ..conflict_resolution import LayoutUnavailable
from ..store import KEY
from ..sync_orchestrator import SYNC_LOCK
from ..layout_migration import conflicted, plan_migration
from ..syncthing_setup import subdirs
from .schemas import (AddLocalRequest, FileKey, LayoutDeleteRequest, LayoutFixRequest, LibraryDuplicateRequest, Message, Ok, ResolveRequest, SaveChoiceRequest, SnapshotConflictRequest,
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
        """Keep one copy of a file found in both the platform folder and a core folder; the others are backed up and removed."""
        paths = next((d["paths"] for d in ctx.library_duplicates() if body.keep in d["paths"]), None)
        if paths is None:
            raise HTTPException(404, "That duplicate is already resolved.")
        require_writable()
        with SYNC_LOCK:
            try:
                conflicts.resolve_library_duplicate(Path(body.keep), [Path(p) for p in paths if p != body.keep])
            except OSError as error:
                logger.error(f"Could not resolve {body.keep}: {error}")
                raise HTTPException(500, f"Couldn't resolve {Path(body.keep).name}: {engine.failure_text(error)}")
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

    @router.post("/orphans/dismiss")
    def dismiss_orphans() -> Message:
        """Clear the "no longer in RomM" list. Files orphaned later still show up."""
        orphans = ctx.orphans()
        store.kv_set("dismissed_orphans", (store.kv_get("dismissed_orphans") or []) + [[o[c] for c in KEY] for o in orphans])
        logger.info(f"Cleared {plural(len(orphans), 'file')} from the no-longer-in-RomM list")
        return Message(message=f"Cleared {plural(len(orphans), 'file')}.")

    @router.post("/warnings/{warning}/dismiss", responses=errors(404))
    def dismiss_warning(warning: str) -> Ok:
        """Hide a warning card in Needs You. The server info keeps a quiet note."""
        if warning not in DISMISSIBLE_WARNINGS:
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

    return router
