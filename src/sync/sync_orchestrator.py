"""Orchestration for coordinating synchronization between local library and ROMM server.

Includes orchestration logic, sync state management, and file system event handling.
"""
from dataclasses import dataclass, field
from typing import List, Optional
from pathlib import Path
from loguru import logger
import requests
import threading
import time
from functools import wraps
from collections import Counter, defaultdict, namedtuple

from time import perf_counter as tpc

from ..library.games_class import Game
from ..shared.text import plural
from .conflict_resolution import ConflictResolution
from .two_way_sync import TwoWaySync
from .snapshots import SnapshotBlocked
from ..library.library_classes import LocalLibrary, RetroGameServer, LibraryScanner
from ..library.library_tree import holds_files
from ..config import get_config, METADATA_FILE_FILTERS
from ..library.external_emu import EMULATORS
from watchdog.events import FileSystemEventHandler
from watchdog.observers import Observer


ValidEvent = namedtuple("ValidEvent", ['path', 'type'])

PRUNE_INTERVAL_SECONDS = 24 * 3600
FETCH_RETRY_DELAYS_SECONDS = (5, 10)
INITIAL_SYNC_QUIET_SECONDS = 10
SYNC_LOCK = threading.Lock()  # held for every sync and every resolve action from the web UI


class SyncProgress:
    """The phase a running full sync or pull is in and how far through it, shown on the web UI's button. An item can take
    several steps: in the last phase each game is fetched and then pushed."""

    def __init__(self):
        self.clear()

    def begin(self, phase: str, total: int, steps_per_item: int = 1) -> None:
        self.phase, self.total, self.steps_per_item, self.steps = phase, total, steps_per_item, 0

    def clear(self) -> None:
        self.begin("", 0)

    @property
    def done(self) -> int:
        return self.steps // self.steps_per_item

    def advance(self) -> None:
        self.steps = min(self.steps + 1, self.total * self.steps_per_item)

    def romm_page(self, page_count: int) -> None:
        """The page count is only known once RomM answers the first page."""
        if self.phase != "Loading RomM":
            self.begin("Loading RomM", page_count)
        self.advance()


SYNC_PROGRESS = SyncProgress()


def synchronized(method):
    @wraps(method)
    def locked(*args, **kwargs):
        with SYNC_LOCK:
            return method(*args, **kwargs)
    return locked


def reports_progress(method):
    @wraps(method)
    def cleared_after(*args, **kwargs):
        try:
            return method(*args, **kwargs)
        finally:
            SYNC_PROGRESS.clear()
    return cleared_after


@dataclass
class SyncResult:
    """Result of a sync operation."""
    games_synced: List[Game] = field(default_factory=list)
    games_failed: List[tuple[Game, Exception]] = field(default_factory=list)
    unmatched_games: List[Game] = field(default_factory=list)
    success: bool = False
    error_message: Optional[str] = None


class SyncOrchestrator:
    """Orchestrates synchronization operations between local library and ROMM server.
    """

    def __init__(self, local_library: LocalLibrary, romm_server: RetroGameServer, engine: TwoWaySync | None = None):
        """Orchestrator needs to keep and update a single instance of LocalLibrary and RetroGameServer.
        Without an engine there is no history DB or two-way sync: files are only pushed to RomM.
        """
        self.lcl = local_library
        self.srv = romm_server
        self.engine = engine
        self.app_cfg = get_config()
        self.settled_rom_ids: set[int] = set()  # games whose sync folder took a snapshot RomM's channel moved to, for the pull pass to record

    @staticmethod
    def build_libraries(app_cfg, progress: SyncProgress | None = None, unmatched_level: str = "DEBUG"):
        """Build fresh local and romm libraries in one step. For iniitialization.
        Unmatched games log at `unmatched_level`: WARNING at startup or on a full sync, so incremental passes don't repeat them."""
        lcl = LocalLibrary(app_cfg.sync_dirs)
        emulators = EMULATORS if app_cfg.EXTERNAL_EMU_DIR else ()
        local_platforms = lcl.platform_folders() | {emulator.platform for emulator in emulators}
        srv = RetroGameServer.build_romm_library(app_cfg.ROMM_CREDENTIALS, on_page=progress and progress.romm_page,
                                                 local_platforms=local_platforms, unmatched_level=unmatched_level)
        lcl.build_local_library()
        LibraryScanner.match_to_romm(list(lcl.games.values()), srv, unmatched_level)
        lcl.hold_twins()
        # after hold_twins, whose rescan reads only the sync folders; an emulator save's core folder can't make a twin differ
        for emulator_class in emulators:
            emulator = emulator_class(app_cfg, srv.get_romm_platform)
            for save, rom in emulator.stage_all(srv.library):
                lcl.add_emulator_save(save, rom, unmatched_level)
            lcl.held_saves += emulator.held
        
        return srv, lcl

    def _stage_changed_saves(self, event_paths: List[Path]) -> tuple[List[Path], list]:
        """Splits off the events under the external emulator dir, staging the saves they changed. Returns the other events and the
        (save, rom) pairs."""
        external_dir = self.app_cfg.EXTERNAL_EMU_DIR
        external_events = [path for path in event_paths if external_dir and path.is_relative_to(external_dir)]
        staged = []
        if external_events:
            held = (self.engine and self.engine.store.kv_get("held_saves")) or []
            emulators = [emulator(self.app_cfg, self.srv.get_romm_platform) for emulator in EMULATORS]
            for emulator in emulators:
                staged += emulator.stage_changed(external_events, self.srv.library, held)
            self._record_held_saves([entry for emulator in emulators for entry in emulator.held])
        return [path for path in event_paths if path not in external_events], staged

    def _record_held_saves(self, held_saves: list[dict]) -> None:
        """Written when the saves are staged, not with the run: a pass can end with no game to sync, and one that touched no emulator
        folder must leave the list alone."""
        if self.engine:
            self.engine.store.kv_set("held_saves", held_saves)

    def _read_romm_files(self) -> tuple[dict[int, list[dict]], dict[int, list[dict]]]:
        """All of the user's saves and states by RomM game id, in two requests rather than two per game. A failed read is tried again
        after each of FETCH_RETRY_DELAYS_SECONDS; the last failure is raised."""
        user = self.app_cfg.ROMM_CREDENTIALS
        for delay in (*FETCH_RETRY_DELAYS_SECONDS, None):
            try:
                saves, states = user.saves.get(), user.states.get()
                break
            except requests.RequestException as e:
                if delay is None:
                    raise
                logger.warning(f"Could not read saves and states from RomM; trying again in {delay} s: {e}")
                time.sleep(delay)
        saves_by_rom, states_by_rom = defaultdict(list), defaultdict(list)
        for save in saves:
            saves_by_rom[save['rom_id']].append(save)
        for state in states:
            states_by_rom[state['rom_id']].append(state)
        return saves_by_rom, states_by_rom

    def _fetch_romm_data(self, games: List[Game], romm_files: tuple[dict, dict] | None = None) -> List[tuple[Game, Exception]]:
        """Set each game's RomM saves and states, from `romm_files` (see _read_romm_files) or else fetched per game. A failed game
        is tried again after each of FETCH_RETRY_DELAYS_SECONDS, so a RomM or network blip doesn't leave it unsynced until its files next change.

        Returns:
            The games whose fetch still failed, with the error. Their RomM lists are stale, so they must not be pushed.
        """
        for attempt, delay in enumerate((*FETCH_RETRY_DELAYS_SECONDS, None)):
            fetch_failed = []
            for game in games:
                if game.is_matched:
                    logger.debug(f"Fetching ROMM data for {game.name}")
                    try:
                        if romm_files:
                            saves_by_rom, states_by_rom = romm_files
                            game.set_romm_saves(saves_by_rom[game.romm_id])
                            game.set_romm_states(states_by_rom[game.romm_id])
                        else:
                            game.fetch_romm_saves()
                            game.fetch_romm_states()
                        if self.engine:
                            self.engine.snapshots.use_as_romm_side(game)
                    except SnapshotBlocked:  # logged by the snapshot plan; the push skips the game
                        pass
                    except Exception as e:
                        (logger.exception if delay is None else logger.error)(f"Failed to fetch ROMM data for {game.name}: {e}")
                        fetch_failed.append((game, e))
                if attempt == 0:
                    SYNC_PROGRESS.advance()
            if not fetch_failed or delay is None:
                return fetch_failed
            logger.warning(f"Could not fetch ROMM data for {len(fetch_failed)} game(s); trying again in {delay} s.")
            time.sleep(delay)
            games = [game for game, _ in fetch_failed]

    @staticmethod
    def _push_local_to_romm(games: List[Game], force: bool, engine: TwoWaySync | None = None,
                            fetch_failed: List[tuple[Game, Exception]] = ()) -> tuple[List[Game], List[tuple[Game, Exception]]]:
        """Push local saves and states to ROMM.

        Args:
            games: List of games to sync to ROMM
            fetch_failed: games whose RomM fetch failed; they are skipped and counted as failed

        Returns:
            Tuple of (successful_games, failed_games_with_errors)
        """
        successful = []
        failed = list(fetch_failed)
        skipped = {id(game) for game, _ in fetch_failed}
        snapshots_pushed = 0

        for game in games:
            SYNC_PROGRESS.advance()
            if game.is_matched and not game.held and id(game) not in skipped:
                logger.debug(f"Pushing local save data for {game.name} to ROMM.")
                try:
                    plan = engine.snapshots.plan(game) if engine else None
                    game.snapshot_paths = plan.paths if plan else set()
                    game.sync_local_saves_to_remote(force, engine)
                    game.sync_local_states_to_remote(force, engine)
                    if plan:
                        snapshots_pushed += engine.snapshots.sync(game, plan)
                    successful.append(game)
                except SnapshotBlocked:  # logged by the snapshot plan
                    continue
                except Exception as e:
                    logger.exception(f"Failed to sync {game.name} to ROMM: {e}")
                    failed.append((game, e))
        if snapshots_pushed:
            logger.info(f"Pushed {plural(snapshots_pushed, 'snapshot')} to RomM")
        return successful, failed

    def _halted(self) -> SyncResult | None:
        """A failed result in place of a sync while the engine is degraded: nothing is read, pushed, pulled or recorded."""
        if self.engine and (reason := self.engine.degraded):
            logger.warning(f"[DEGRADED] Sync skipped: {reason}")
            return SyncResult(error_message=reason)
        return None

    def _record_run(self, games: List[Game], failed: list, partial: bool, unmatched: List[Game] = (), fetch_failed: List[tuple[Game, Exception]] = ()) -> None:
        """Snapshot the library into the DB after a sync pass. Games pushed or pulled are re-fetched so the snapshot shows RomM's new state.
        Unmatched games add no rows; they're passed so the UI can list them and the games held for matching several RomM games.
        A game whose RomM fetch failed keeps its earlier rows: with its RomM side unread it would show as missing there, and a game held
        only by a snapshot is not re-recorded until its files change."""
        refetch_failed = self._fetch_romm_data([game for game in games if game.romm_id in self.engine.touched_rom_ids])
        unread = {id(game) for game, _ in [*fetch_failed, *refetch_failed]}
        read_games = [game for game in games if id(game) not in unread and not game.held]
        self.engine.store.snapshot(self.engine, [*read_games, *unmatched], self.srv.library, partial or len(read_games) < len(games))
        self.engine.store.kv_set("held_twins", self.lcl.held)
        self.engine.finish_run(checked=len(games), errors=len(failed))

    @staticmethod
    def _validate_games(games: List[Game]) -> tuple[List[Game], List[Game]]:
        """Separate matched and unmatched games.

        Args:
            games: List of games to validate

        Returns:
            Tuple of (matched_games, unmatched_games)
        """
        matched = [g for g in games if g.is_matched]
        unmatched = [g for g in games if not g.is_matched]
        return matched, unmatched

    def _managed_platforms(self) -> dict[str, str]:
        """Map RomM platform slug -> local folder name for every platform folder under the sync dirs."""
        folders = [platform_dir.name
                   for sync_dir in self.lcl.scan_folders
                   for platform_dir in sync_dir.iterdir()
                   if platform_dir.is_dir() and not any(f in platform_dir.name for f in METADATA_FILE_FILTERS)]
        # of two folders for one platform, pulls go to one that holds files
        # the folder named for the platform takes priority (genesis over megadrive)
        folders.sort(key=lambda name: (not any(holds_files(d / name) for d in self.lcl.scan_folders), name != self.srv.romm_platforms(name)[0]))
        managed = {}
        for folder in folders:
            managed.setdefault(self.srv.romm_platforms(folder)[0], folder)
        for folder in folders:  # fallback platforms only go to folders no mapping claims
            for slug in self.srv.romm_platforms(folder)[1:]:
                managed.setdefault(slug, folder)
        return managed

    def _new_local_game(self, romm_game: dict, local_platform: str) -> Game:
        """Register a RomM game that has no local files yet, so its saves and states can be downloaded."""
        name = Path(romm_game['fs_name']).stem
        game = self.lcl.games.get((local_platform, name))
        if game is None:
            game = Game(name=name, path=self.app_cfg.sync_dir_for("save") / local_platform, platform=local_platform)
            self.lcl.games[(local_platform, name)] = game
        game.set_romm_data(romm_game)
        return game

    def _pull_pass(self, romm_files: tuple[dict, dict], progress: SyncProgress | None = None,
                   layout: dict[str, str] | None = None) -> tuple[List[Game], List[tuple[Game, Exception]]]:
        """Bring RomM-side changes and RomM-only files into the sync folders, for the platforms that have a folder there."""
        managed = self._managed_platforms()
        saves_by_rom, states_by_rom = romm_files

        stems = Counter((g['platform_slug'], Path(g['fs_name']).stem) for g in self.srv.library)

        def shadowed(game: dict) -> bool:
            """On a fallback platform, while the folder's own platform has a game of that name."""
            first = self.srv.romm_platforms(managed[game['platform_slug']])[0]
            return game['platform_slug'] != first and (first, Path(game['fs_name']).stem) in stems

        # A name two RomM games share can't be paired safely with local files (see LibraryScanner.match_to_romm)
        romm_games = {g['id']: g for g in self.srv.library
                      if g['platform_slug'] in managed and stems[(g['platform_slug'], Path(g['fs_name']).stem)] == 1 and not shadowed(g)}
        local_games = {g.romm_id: g for g in self.lcl.games.values() if g.is_matched}
        games, failed = [], []
        for rom_id in (saves_by_rom.keys() | states_by_rom.keys() | self.settled_rom_ids) & romm_games.keys():
            game = local_games.get(rom_id) or self._new_local_game(romm_games[rom_id], managed[romm_games[rom_id]['platform_slug']])
            if game.held:
                continue
            game.set_romm_saves(saves_by_rom[rom_id])
            game.set_romm_states(states_by_rom[rom_id])
            try:
                self.engine.snapshots.use_as_romm_side(game)
            except SnapshotBlocked:  # logged by the snapshot plan
                continue
            except Exception as e:  # its per-file rows may be older than its snapshot, so pulling from them could undo a sync
                logger.exception(f"[PULL] Skipping {game.name}: could not read its snapshot from RomM: {e}")
                failed.append((game, e))
                continue
            games.append(game)

        if progress:
            progress.begin("Pulling", len(games))
        for game in games:
            try:
                game.pull_from_romm(self.engine, layout)
            except Exception as e:
                logger.exception(f"[PULL] Failed to pull {game.name}: {e}")
                failed.append((game, e))
            if progress:
                progress.advance()
        return games, failed

    @synchronized
    @reports_progress
    def pull_from_romm(self, layout: dict[str, str] | None = None) -> SyncResult:
        """Scheduled pull (watch mode): nothing else notices changes made on the RomM side. Never pushes.
        With `layout`, the onboarding fill: RomM files land in that layout, core folders created as needed."""
        if halted := self._halted():
            return halted
        logger.info("---------- Starting pull from ROMM ----------")
        result = SyncResult()
        try:
            self.settled_rom_ids = ConflictResolution(self.engine).settle_moved_channels()  # before the scan, which must see what it writes
            self.srv, self.lcl = self.build_libraries(self.app_cfg, SYNC_PROGRESS)
            self._record_held_saves(self.lcl.held_saves)
            self.engine.begin_run("onboarding_fill" if layout else "scheduled_pull")
            games, failed = self._pull_pass(self._read_romm_files(), SYNC_PROGRESS, layout)
            self._record_run(games, failed, partial=True)
            result.games_synced, result.games_failed, result.success = games, failed, not failed
        except Exception as e:
            result.error_message = self.engine.failure_text(e)
            logger.exception(f"[PULL] Failed! {e}")
        return result

    @synchronized
    @reports_progress
    def full_sync(self, force_sync: bool = False) -> SyncResult:
        """Perform a complete synchronization between local library and ROMM.
        This is the main sync operation that:
        1. Reads the user's ROMM saves and states in bulk, and again after the pull
        2. Pushes local saves/states to ROMM
        3. Caches the updated library state
        Returns:
            SyncResult with details of the operation
        """
        if halted := self._halted():
            return halted
        logger.info("---------- Starting full sync ----------")
        result = SyncResult()

        if self.engine:
            ConflictResolution(self.engine).settle_moved_channels()  # before the scan, which must see what it writes
        # Initialize a fresh state for the romm library and local library
        self.srv, self.lcl = self.build_libraries(self.app_cfg, SYNC_PROGRESS, unmatched_level="WARNING")
        self._record_held_saves(self.lcl.held_saves)
        if self.engine:
            self.engine.begin_run("full")

        try:
            romm_files = self._read_romm_files()
            pull_failed = []
            if self.engine and self.engine.writable:
                # first, so files that only exist in RomM join the library before the push
                pull_failed = self._pull_pass(romm_files, SYNC_PROGRESS)[1]
                # downloads take a while, and a push judged against the earlier lists would overwrite what changed in RomM meanwhile
                romm_files = self._read_romm_files()
            matched_games, unmatched_games = self._validate_games(
                list(self.lcl.games.values())
            )
            result.unmatched_games = unmatched_games

            if not matched_games:
                logger.debug("[FULLSYNC] No matched games found for syncing")
                if self.engine:
                    self._record_run([], pull_failed, partial=False, unmatched=unmatched_games)
                result.success = False
                result.games_synced, result.games_failed = [], []
                result.error_message = "No matched games found for syncing"
                return result

            # Step 1: Set each game's ROMM state
            SYNC_PROGRESS.begin("Syncing", len(matched_games), steps_per_item=2)
            logger.info(f"[FULLSYNC] Loading ROMM data for {len(matched_games)} games")
            fetch_failed = self._fetch_romm_data(matched_games, romm_files)

            # Step 2: Push local to ROMM
            logger.info(f"[FULLSYNC] Syncing local data to ROMM for {len(matched_games)} games")
            successful, failed = self._push_local_to_romm(matched_games, force=force_sync, engine=self.engine, fetch_failed=fetch_failed)
            failed = pull_failed + failed
            if self.engine:
                self._record_run(matched_games, failed, partial=False, unmatched=unmatched_games, fetch_failed=fetch_failed)

            result.games_synced = successful
            result.games_failed = failed

            result.success = len(failed) == 0
            
            if len(successful) == 0 and len(failed) == 0:
                logger.debug("[FULLSYNC] No changes detected - libraries already in sync")
            
            if not result.success:
                logger.warning(f"[FULLSYNC] Encountered errors: {result.error_message}")
            if result.games_failed:
                logger.warning(f"[FULLSYNC] {len(result.games_failed)} games failed to sync")
            if result.unmatched_games:
                logger.info(f"[FULLSYNC] {len(result.unmatched_games)} games could not be matched to ROMM")
                logger.debug(f"[FULLSYNC] Unmatched games: {', '.join([ug.name for ug in result.unmatched_games])}")

            logger.info("---------- Full sync completed ----------")

            return result

        except Exception as e:
            result.success = False
            result.error_message = self.engine.failure_text(e)
            logger.exception(f"[FULLSYNC] Failed! {e}")
            return result

    @synchronized
    def watchdog_sync(self, event_paths: List[Path], event_types: List[str]) -> SyncResult:
        """Perform an incremental sync of all file changes gathered by the watchdog.

        This sync operation:
        1. Extracts affected games from watchdog events
        2. Rescans those games for updated files
        3. Fetches their current ROMM state
        4. Pushes local changes to ROMM
        """
        if halted := self._halted():
            return halted
        logger.info("---------- Starting watchdog sync ----------")

        # First, refresh the romm library.
        logger.debug("[WATCHDOGSYNC] Updating state of Romm library.")
        # updates the romm server object with a fresh, rebuilt instance. This is needed so that newly added games are not missed.
        self.srv = RetroGameServer.build_romm_library(self.app_cfg.ROMM_CREDENTIALS)
        if self.engine:
            self.engine.begin_run("watch")

        result = SyncResult()
        # next, partial sync of only modified files. 
        # This saves a lot of time because building the local library requires api calls for every single game to fetch the saves and states.
        try:
            if not event_paths:
                logger.info("[WATCHDOGSYNC] No events to process")
                result.success = True
                return result

            logger.debug("[WATCHDOGSYNC] The following file events will be processed in this sync operation:")
            for p, t in zip(event_paths, event_types):
                logger.debug(f"[WATCHDOGSYNC] --- File: {p}, Type: {t}")
            
            event_paths, staged_saves = self._stage_changed_saves(event_paths)

            # Extract the games using the file paths recorded by watchdog
            logger.info(f"[WATCHDOGSYNC] Processing {len(event_paths)} file change events...")
            games_to_sync = self.lcl.update_from_watchdog_events(
                event_paths,
                self.srv
            )
            for save, rom in staged_saves:
                game = self.lcl.add_emulator_save(save, rom)
                if game.is_matched and all(game is not queued for queued in games_to_sync):
                    games_to_sync.append(game)

            if not games_to_sync:
                logger.info("[WATCHDOGSYNC] No games in ROMM library found matching local library. Will not sync.")
                result.success = True
                return result

            logger.info(f"[WATCHDOGSYNC] Syncing save data for {len(games_to_sync)} games...")

            # Fetch current ROMM state
            fetch_failed = self._fetch_romm_data(games_to_sync)

            # Step 3: Push local to ROMM
            successful, failed = self._push_local_to_romm(games_to_sync, force=self.app_cfg.FORCE_PUSH_SYNC, engine=self.engine, fetch_failed=fetch_failed)
            if self.engine:
                self._record_run(games_to_sync, failed, partial=True, fetch_failed=fetch_failed)

            result.games_synced = successful
            result.games_failed = failed

            result.success = len(failed) == 0
            
            logger.info("---------- Watchdog sync completed ----------")

            return result

        except Exception as e:
            result.success = False
            result.error_message = self.engine.failure_text(e)
            logger.exception(f"[WATCHDOGSYNC] Failed! {e}")
            return result


class WatchdogSyncManager:
    """Manages watchdog sync state and coordinates filesystem events with ROMM sync operations."""

    def __init__(self, srv: RetroGameServer, lcl: LocalLibrary, engine: TwoWaySync | None = None):
        """Initialize. Called in main to kick off the watchdog sync.
        """
        self.orchestrator = SyncOrchestrator(lcl, srv, engine)
        self.watchdog_delay_seconds = get_config().WATCHDOG_DELAY_SECONDS
        self.pending_events: List[ValidEvent] = []
        self.event_lock = threading.Lock()
        self.timer_thread = None
        self.timer_lock = threading.Lock()
        self.is_syncing = False  # Track if sync is currently in progress

    def schedule_sync(self):
        """Schedule sync to run after watchdog_delay_seconds of file system inactivity.

        If a sync is already in progress, events are queued for the next sync cycle.
        If a timer is already scheduled, it's cancelled and restarted if an event happens within WATCHDOG_DELAY_SECONDS debounce period.
        """
        with self.timer_lock:
            # Don't schedule if sync is already running; events will be processed next cycle
            if self.is_syncing:
                logger.debug("Sync already in progress; events queued for next cycle")
                return

            # Cancel any existing timer to restart the delay
            if self.timer_thread is not None and self.timer_thread.is_alive():
                self.timer_thread.cancel()

            self.timer_thread = threading.Timer(self.watchdog_delay_seconds, self.execute_sync)
            self.timer_thread.daemon = False
            self.timer_thread.start()

    def add_event(self, event_path: str, event_type: str):
        """Add a filesystem event to the pending queue."""
        with self.event_lock:
            self.pending_events.append(ValidEvent(path=event_path, type=event_type))

    def execute_sync(self):
        """Execute the sync operation for pending events."""
        try:
            t0 = tpc()
            with self.timer_lock:
                self.is_syncing = True

            with self.event_lock:
                if not self.pending_events:
                    logger.debug("No pending events to process")
                    return

                event_paths = [Path(p_e.path) for p_e in self.pending_events]
                event_types = [p_e.type for p_e in self.pending_events]
                self.pending_events.clear()

            # Use orchestrator to handle watchdog sync
            result = self.orchestrator.watchdog_sync(event_paths, event_types)

            if result.success:
                logger.info(f"Watchdog sync succeeded! {len(result.games_synced)} games synced in {round(tpc() - t0, 2)} s.")
            else:
                logger.error(f"Watchdog sync had errors: {result.error_message}")
                if result.games_failed:
                    logger.warning(f"{len(result.games_failed)} games failed to sync")

        except Exception as e:
            logger.exception(f"Failed to execute sync: {e}")
        finally:

            logger.info("---------- Continuing to watch for file changes ----------")
            with self.timer_lock:
                self.is_syncing = False
            if self.pending_events:  # arrived mid-sync, when schedule_sync declined to start a timer
                self.schedule_sync()

    def cancel_pending(self):
        """Cancel any pending timer."""
        with self.timer_lock:
            if self.timer_thread is not None and self.timer_thread.is_alive():
                self.timer_thread.cancel()


class PeriodicSyncManager:
    """Manages periodic sync, performing full syncs at regular intervals."""

    def __init__(self, srv: RetroGameServer, lcl: LocalLibrary, engine: TwoWaySync | None = None):
        self.orchestrator = SyncOrchestrator(lcl, srv, engine)
        self.sync_interval = get_config().SYNC_INTERVAL_SECONDS
        self.force_sync = get_config().FORCE_PUSH_SYNC
        self.stop_event = threading.Event()

    def run(self):
        """Run the periodic sync loop. Blocks until stop() is called."""
        try:
            # startup already ran the initial sync (or skipped it per FULL_INITIAL_SYNC), so wait first
            while not self.stop_event.wait(timeout=self.sync_interval):
                logger.info("Running periodic sync...")
                try:
                    t0 = tpc()
                    self.orchestrator.full_sync(force_sync=self.force_sync)
                    logger.info(f"Periodic sync completed in {round(tpc() - t0, 2)} s.")
                except Exception as e:
                    logger.exception(f"Sync failed: {e}")
        finally:
            logger.info("Exiting ('Periodic' sync mode)...")

    def stop(self):
        """Signal the sync loop to stop."""
        self.stop_event.set()


class PullManager:
    """Watch mode only: asks RomM for changes every PULL_INTERVAL_SECONDS on a background thread, since file events
    only cover the local side.

    Each tick first compares a cheap fingerprint of RomM's saves and states (two list requests) with the previous one,
    and only runs the pull pass, which rescans the sync folders and re-reads the RomM library, when something other than
    this app's own writes changed. A pull pass also runs every FULL_PULL_INTERVAL_HOURS as a safety net."""

    def __init__(self, orchestrator: SyncOrchestrator):
        self.orchestrator = orchestrator
        self.interval = get_config().PULL_INTERVAL_SECONDS
        self.full_pull_seconds = get_config().FULL_PULL_INTERVAL_HOURS * 3600
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self.run, name="romm-pull", daemon=True)
        self.baseline: dict | None = None  # RomM fingerprint from before the last pull pass
        self.last_pull = time.monotonic()

    def start(self):
        self.thread.start()
        logger.info(f"Checking RomM for changes every {self.interval} s.")

    def run(self):
        while not self.stop_event.wait(timeout=self.interval):
            self.check()

    def check(self) -> bool:
        """One tick: pull only if RomM changed, there is no baseline yet, or the safety-net interval passed. True if it pulled."""
        user = self.orchestrator.app_cfg.ROMM_CREDENTIALS
        try:
            current = user.fingerprint()
        except Exception as e:
            logger.warning(f"[PULL] Could not check RomM for changes ({e}); pulling anyway.")
            current = None
        safety_net_due = self.full_pull_seconds > 0 and time.monotonic() - self.last_pull >= self.full_pull_seconds
        changed = set() if current is None or self.baseline is None else user.fingerprint_changes(self.baseline, current)
        try:  # snapshot channels are left out of the fingerprint, so ask about them directly
            moved = self.orchestrator.engine.snapshots.moved_channels()
        except Exception as e:
            logger.warning(f"[PULL] Could not check RomM for moved snapshot channels ({e}).")
            moved = {}
        if current is not None and self.baseline is not None and not changed and not moved and not safety_net_due:
            logger.debug("[PULL] RomM unchanged since the last check; skipping.")
            self.baseline = current
            return False

        if changed or moved:
            logger.info(f"[PULL] {len(changed)} save/state change(s) and {len(moved)} moved snapshot channel(s) in RomM.")
        result = self.orchestrator.pull_from_romm()
        self.last_pull = time.monotonic()
        # The fingerprint predates the pull, so anything that changed meanwhile shows up on the next tick. A failed pull leaves
        # the baseline alone (or unset) so the next tick tries again.
        self.baseline = current if result.success else None
        return True

    def stop(self):
        self.stop_event.set()


def prune_periodically(engine: TwoWaySync, conflicts: ConflictResolution, retention_days: int) -> None:
    """Prune the history and the backups now and then every 24 h on a daemon thread."""
    def run():
        while True:
            engine.store.prune(retention_days)
            conflicts.prune_backups(retention_days)
            time.sleep(PRUNE_INTERVAL_SECONDS)

    threading.Thread(target=run, name="db-prune", daemon=True).start()


class FileChangeHandler(FileSystemEventHandler):
    """Handle filesystem events and trigger sync operations. Modified from watchdog library"""

    def __init__(self, sync_manager: WatchdogSyncManager):
        self.sync_manager = sync_manager

    def _handle_event(self, event):
        """Common handler for all filesystem events."""
        if event.is_directory:
            return
        # A rename counts under both names: Syncthing renames a temp file into place, and versioning moves the old copy out of the way
        for event_path in map(Path, filter(None, (event.src_path, event.dest_path))):
            # Filter out any metadata files
            if ".stversions" in event_path.parts or any(filter_str in event_path.name for filter_str in METADATA_FILE_FILTERS):
                logger.trace(f"Ignored file system event (METADATA): {event.event_type} - {event_path}")
                continue

            self.on_save_event(event, event_path)

    def on_save_event(self, event, event_path: Path):
        engine = self.sync_manager.orchestrator.engine
        if engine and engine.is_own_write(event_path):
            logger.trace(f"Ignored file system event (own write): {event.event_type} - {event_path}")
            return

        logger.trace(f"Filesystem Event: {event.event_type} - {event_path}")
        self.sync_manager.add_event(str(event_path), event.event_type)
        self.sync_manager.schedule_sync()

    def on_modified(self, event):
        self._handle_event(event)

    def on_created(self, event):
        self._handle_event(event)

    def on_deleted(self, event):
        self._handle_event(event)

    def on_moved(self, event):
        self._handle_event(event)


class QuietWatcher(FileChangeHandler):
    """Notes that something changed, without queueing a sync."""

    def __init__(self):
        self.changed = threading.Event()

    def on_save_event(self, event, event_path: Path):
        self.changed.set()


def initial_sync_watchdog(watch_dirs: List[Path]) -> None:
    """Blocks until no save in `watch_dirs` has changed for INITIAL_SYNC_QUIET_SECONDS, so the initial sync doesn't read half-written files."""
    watcher, observer = QuietWatcher(), Observer()
    for watch_dir in watch_dirs:
        observer.schedule(watcher, str(watch_dir), recursive=True)
    observer.start()
    logger.info(f"Waiting until saves have been unchanged for {INITIAL_SYNC_QUIET_SECONDS} s.")
    try:
        while watcher.changed.wait(INITIAL_SYNC_QUIET_SECONDS):
            watcher.changed.clear()
    finally:
        observer.stop()
        observer.join()
