"""Read-only routes: the web UI's page state, and the status API for scripts and agents."""
import hashlib
import json
import time
from typing import Annotated

import requests
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import FileResponse, Response
from loguru import logger

from ..config import LoggingConfig
from ..shared.request_errors import describe_request_error
from ..library.romm_api_func import romm_is_outdated
from ..sync.sync_orchestrator import SYNC_PROGRESS
from ..library.library_tree import screenshot_of, subdirs
from ..sync.issues.models import FILE_STATUSES, SyncthingConflict
from .schemas import AnyIssue, GameDetail, GamesQuery, GameSummary, IssuesQuery, HistoryEvent, LastSync, Progress, RommStatus, StatusSummary, UpdateStatus, errors
from ..sync.issues import listed
from .views import IMAGE, SYNC_VERSION, WebContext, latest_image_version, version_key

RECENT_GAMES = 24  # the UI shows as many as fit, up to this
UPDATE_CHECK_SECONDS = 6 * 3600


def read_router(ctx: WebContext) -> APIRouter:
    router = APIRouter(prefix="/api")
    cfg, store, engine = ctx.cfg, ctx.store, ctx.engine
    # The flag stays until onboarding, because the first sync can fill empty folders from RomM. Files with a history that reappear (a mount restored) clear it.
    def library_state() -> tuple[bool, int]:
        """(onboarding is due, files the history remembers while the folders are empty)."""
        tracked = store.tracked_files()
        if not any(subdirs(d) for d in cfg.sync_dirs):
            store.kv_set("library_empty", True)
            return True, tracked
        if tracked and store.kv_get("library_empty"):
            store.kv_set("library_empty", False)
        return bool(store.kv_get("library_empty")), 0
    started_empty = library_state()[0]  # a library that was already empty at startup is seen through fresh mounts; one that emptied while running may be a stale mount, which only a restart fixes
    update_check: dict = {}  # the last check: when, and the version found (None if it failed)

    @router.get("/state", tags=["web UI"], response_class=Response,
                responses={200: {"content": {"application/json": {}}, "description": "Everything the page shows, in one payload"},
                           304: {"description": "Unchanged since the ETag sent in If-None-Match"}})
    def state(request: Request) -> Response:
        """The web UI's whole page in one response, with an ETag. For scripts, /api/status and /api/games are smaller."""
        reads = ctx.issues.reads()
        games = ctx.games(reads)
        issues = ctx.listed_issues(reads=reads)
        unmatched = [game | {"files": files} for game in store.kv_get("unmatched") or [] if (files := [f for f in game["files"] if listed(f)])]
        library_empty, remembered_files = library_state()
        library_vanished = bool(remembered_files) and not started_empty
        body = json.dumps(jsonable_encoder({
            "push_only": not engine.writable, "push_only_because": cfg.PUSH_ONLY_BECAUSE, "degraded": engine.degraded, "syncthing_env_credentials": bool(cfg.SYNCTHING_URL and cfg.SYNCTHING_API_KEY),
            "library_empty": library_empty, "remembered_files": remembered_files, "library_vanished": library_vanished, "sync_mode": cfg.SYNC_MODE, "unauthenticated": cfg.webui_open, "dismissed_warnings": store.kv_get("dismissed_warnings") or [], "feature_notices": ctx.feature_notices(), "romm_url": cfg.ROMM_PUBLIC_URL, "user": ctx.romm_user, "platform_map": ctx.platform_map(),
            "server_info": {"sync_version": SYNC_VERSION, "config": ctx.sync_configuration()},
            "issues": issues, "last_sync": ctx.last_sync(games), "recent": store.recent_moves(RECENT_GAMES), "games": games,
            "unmatched": unmatched, "backups": ctx.backups(),
            "romm_library": store.kv_get("romm_library") or {"roms": 0, "size_bytes": 0}}), separators=(",", ":")).encode()
        etag = f'"{hashlib.sha1(body).hexdigest()}"'
        headers = {"ETag": etag, "Cache-Control": "no-cache"}
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return Response(body, media_type="application/json", headers=headers)

    @router.get("/status", tags=["status"])
    def status() -> StatusSummary:
        """Sync health at a glance: what ran last and how many files sit in each status. RomM's own health is /api/romm-status."""
        reads = ctx.issues.reads()
        tracked = ctx.games(reads)
        issues = ctx.issues.counts(reads)
        files = [f for game in tracked for f in game["files"]]
        run = store.last_run()
        counts = {s: sum(f["status"] == s for f in files) for s in FILE_STATUSES}
        syncthing_conflicts = len(ctx.found("syncthing_conflict"))
        links = {f"files.{s}": f"/api/games?status={s}" for s, n in counts.items() if n and s != "synced"}
        if syncthing_conflicts:
            links["syncthing_conflicts"] = "/api/syncthing-conflicts"
        if issues:
            links["issues"] = "/api/issues"
        return StatusSummary(sync_version=SYNC_VERSION, sync_mode=cfg.SYNC_MODE, push_only=not engine.writable, degraded=engine.degraded,
                             last_sync=run and LastSync(**{k: run[k] for k in LastSync.model_fields}), games=len(tracked),
                             files=counts, syncthing_conflicts=syncthing_conflicts, issues=issues,
                             unmatched_games=len(store.kv_get("unmatched") or []), ambiguous_games=len(store.kv_get("ambiguous") or []),
                             links=links)

    @router.get("/issues", tags=["status"], response_model_exclude_unset=True)
    def issues(query: Annotated[IssuesQuery, Query()]) -> list[AnyIssue]:
        """Everything that needs a decision, with the ways to settle it. /llms.txt says how to choose for each kind."""
        def names(details: dict) -> list[str]:
            return [details.get("file_name"), *(save["file_name"] for save in details.get("saves", []))]

        return [issue for issue in ctx.listed_issues(query.kind, query.rom_id)
                if (query.file_name is None or query.file_name in names(issue["details"]))
                and query.matches(**{column: issue["game"][column] for column in ("rom_id", "name", "platform_slug", "ids")})]

    @router.get("/games", tags=["status"])
    def games(query: Annotated[GamesQuery, Query()]) -> list[GameSummary]:
        """Tracked games, filtered by file status, Syncthing conflict copies, or what identifies the ROM in RomM."""
        reads = ctx.issues.reads()
        summaries = []
        for game in ctx.games(reads):
            counts = {s: n for s in FILE_STATUSES if (n := sum(f["status"] == s for f in game["files"]))}
            if (query.status and query.status not in counts) or (query.syncthing_conflicts and not game["syncthing_conflicts"]) \
                    or not query.matches(game["rom_id"], game["name"], game["platform_slug"], reads.rom_ids.get(str(game["rom_id"]), {})):
                continue
            summaries.append(GameSummary(rom_id=game["rom_id"], name=game["name"], platform=game["platform_slug"],
                                         status=next(iter(counts)), files=counts,
                                         syncthing_conflicts=len(game["syncthing_conflicts"])))
        return summaries

    @router.get("/games/{rom_id}", tags=["status"], responses=errors(404), response_model_exclude_unset=True)
    def game(rom_id: int) -> GameDetail:
        """One game with every file: status, note, and the sync-folder (`local`) and RomM (`romm`) copies."""
        reads = ctx.issues.reads()
        if found := next((g for g in ctx.games(reads) if g["rom_id"] == rom_id), None):
            return found | {"replace": next(iter(ctx.listed_issues("replace", rom_id, reads)), None)}
        raise HTTPException(404, f"No tracked game with RomM ID {rom_id}.")

    @router.get("/games/{rom_id}/history", tags=["status"])
    def history(rom_id: int) -> list[HistoryEvent]:
        """The game's sync events, newest first. Empty for an unknown game."""
        return store.history(rom_id)

    @router.get("/games/{rom_id}/screenshot", tags=["status"], response_class=FileResponse,
                responses={200: {"content": {"image/png": {}}}, **errors(404)})
    def screenshot(rom_id: int, file_name: str, emulator: str = "") -> FileResponse:
        """The screenshot RetroArch saved beside a state."""
        row = store.library_row(rom_id, "state", file_name, emulator)
        if row is None or not row["local_path"] or not screenshot_of(row["local_path"]).exists():
            raise HTTPException(404, "That state has no screenshot.")
        return FileResponse(screenshot_of(row["local_path"]))

    @router.get("/syncthing-conflicts", tags=["status"])
    def syncthing_conflicts() -> list[SyncthingConflict]:
        """Every Syncthing conflict copy in the sync folders, including files of untracked games."""
        return ctx.found("syncthing_conflict")

    @router.get("/romm-status", tags=["status"], response_model_exclude_none=True)
    def romm_status() -> RommStatus:
        """A live RomM heartbeat, kept out of /api/state so an unreachable RomM cannot break the page."""
        try:
            version = ctx.user.get_version()
            return RommStatus(version=version, outdated=romm_is_outdated(version) or None)
        except requests.RequestException as error:
            return RommStatus(error=describe_request_error(error, "RomM", ctx.user.url))
        except KeyError:
            return RommStatus(error="RomM replied in an unexpected format.")

    @router.get("/update-status", tags=["status"], response_model_exclude_none=True)
    def update_status() -> UpdateStatus:
        """The newest published image on ghcr.io, checked at most every few hours, failed checks included. A failed check reports nothing."""
        if time.monotonic() - update_check.get("at", -UPDATE_CHECK_SECONDS) >= UPDATE_CHECK_SECONDS:
            update_check.update(at=time.monotonic(), latest=None)
            try:
                update_check["latest"] = latest_image_version()
            except (requests.RequestException, KeyError, ValueError) as error:
                logger.warning(f"Could not check ghcr.io for a newer version: {error!r}")
        if not (latest := update_check["latest"]):
            return UpdateStatus()
        return UpdateStatus(latest=latest, newer=version_key(latest) > version_key(SYNC_VERSION),
                            release_url=f"https://github.com/{IMAGE}/releases/tag/v{latest}")

    @router.get("/logs", tags=["status"])
    def logs() -> list[str]:
        """Recent log lines, oldest first."""
        return list(LoggingConfig.LOG_BUFFER)

    @router.get("/actions/rebuild-library/progress", tags=["actions"])
    def rebuild_progress() -> Progress:
        """The phase of a running rebuild or pull and how far through it."""
        return Progress(phase=SYNC_PROGRESS.phase, done=SYNC_PROGRESS.done, total=SYNC_PROGRESS.total)

    return router
