"""Routes that change files: conflict resolution, held downloads, Syncthing conflict copies, and manual sync runs.

Every change runs under SYNC_LOCK so it never races a sync."""
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

import requests
from fastapi import APIRouter, HTTPException
from loguru import logger

from ..sync.issues import PUSH_ONLY_FOLDERS, Failed, Gone, Refused, ResolveBody, degraded
from ..shared.request_errors import describe_request_error
from ..sync.sync_orchestrator import SYNC_LOCK
from ..library.layout_migration import conflicted, plan_migration
from ..sync.consolidation import Consolidation, NotShared
from ..sync.consolidation import Refused as NotConsolidated
from ..library.library_tree import subdirs
from .schemas import ConsolidateRequest, LayoutDeleteRequest, LayoutFixRequest, Message, Ok, errors
from ..shared.text import plural
from .views import DISMISSIBLE_WARNINGS, FEATURE_NOTICES, WebContext


def action_router(ctx: WebContext) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["actions"])
    store, engine, conflicts, registry = ctx.store, ctx.engine, ctx.conflicts, ctx.issues
    consolidation = Consolidation(ctx.cfg, store, conflicts, ctx.locate_sync_roots, ctx.device_key)

    @contextmanager
    def translating():
        """The registry's refusals and failures as HTTP errors."""
        try:
            yield
        except Gone:
            raise HTTPException(404, "That issue is gone. It may already be resolved.")
        except Refused as error:
            raise HTTPException(409, str(error))
        except Failed as error:
            raise HTTPException(500, str(error))

    def require_writable() -> None:
        if reason := degraded(conflicts) if engine.writable else PUSH_ONLY_FOLDERS:
            raise HTTPException(409, reason)

    @router.post("/issues/resolve", responses=errors(404, 409, 500))
    def resolve_issue(body: ResolveBody) -> Message:
        """Settle one issue from /api/issues: POST the chosen action's `body`."""
        with translating():
            return Message(message=registry.resolve(body) or "Resolved.")

    @router.post("/issues/resolve-many", responses=errors(404, 409, 500))
    def resolve_issues(body: list[ResolveBody]) -> Message:
        """Settle several issues, one action each. All are checked before any is applied."""
        with translating():
            registry.resolve_many(body)
        return Message(message=f"Resolved {plural(len(body), 'issue')}.")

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
                if not (change := conflicts.change_before_deleting([str(path)])):
                    conflicts.delete_file(path)
            except (OSError, requests.RequestException) as error:
                logger.error(f"Could not delete {path.name}: {engine.failure_text(error)}")
                raise HTTPException(500, f"Couldn't delete {path.name}: {engine.failure_text(error)}")
        if change:
            ctx.orchestrator.full_sync()
            raise HTTPException(409, f"{change} Nothing was deleted. Look at it again first.")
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

    def planned(body: ConsolidateRequest) -> tuple[list, list[Path], str | None, list[str], dict | None]:
        try:
            return consolidation.plan(body.slug, body.keep)
        except NotShared as error:
            raise HTTPException(404, str(error))
        except NotConsolidated as error:
            raise HTTPException(409, str(error))

    def shown_shares(shares: dict | None) -> dict:
        saved = ctx.saved_devices()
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
        merges, emptied, blocked, warnings, shares = planned(body)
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
            merges, emptied, blocked, _, shares = planned(body)
            if blocked:
                raise HTTPException(409, blocked)
            try:
                consolidation.move_files(merges, emptied, body.keep, shares, body.devices)
            except NotConsolidated as error:
                raise HTTPException(409, str(error))
            except requests.RequestException as error:
                raise HTTPException(500, f"{describe_request_error(error, 'Syncthing', ctx.cfg.SYNCTHING_URL)} Check the Syncthing shares.")
            except OSError as error:
                logger.error(f"Consolidating into {body.keep} stopped: {error}")
                raise HTTPException(500, f"The move stopped partway: {engine.failure_text(error)} Some files may already have moved.")
        synced = ctx.orchestrator.full_sync().success
        return Message(message=f"Consolidated into /{body.keep}." + ("" if synced else " The sync afterwards had errors; see the log.")
                       + (" Some shares weren't added back; restart romm_sync." if ctx.store.kv_get("share_move") else ""))

    @router.post("/warnings/{warning}/dismiss", responses=errors(404))
    def dismiss_warning(warning: str) -> Ok:
        """Hide a config warning card in Needs You."""
        if warning not in DISMISSIBLE_WARNINGS:
            raise HTTPException(404, f"No dismissible warning {warning!r}.")
        registry.kinds["library_structure"].dismiss_warning(warning)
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

    consolidation.restore_shares()
    return router
