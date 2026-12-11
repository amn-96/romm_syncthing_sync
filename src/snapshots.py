"""Snapshot sync: each game gets a RomM channel that only this app writes to, and a sync pass that changed the game pushes one snapshot
of its save and of every core's state slots. RomM keeps the versioned history. See docs/SYNC_STRATEGY.md, "Snapshots"."""
import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import datetime
from functools import cached_property
from pathlib import Path
from typing import TYPE_CHECKING

import requests
from loguru import logger

from .config import Config
from .content_hash import file_md5, is_archive
from .cores import core_of
from .games_class import Game, SaveFile, SaveState, paired_romm, state_slot
from .library_classes import LibraryScanner

if TYPE_CHECKING:
    from .two_way_sync import TwoWaySync

CHANNEL_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "romm_sync/snapshot-channels")
LOADER_EXTENSIONS = {"m3u", "cue", "toc"}


def slot_key(state_name: str) -> str:
    """A state's slot as a snapshot bank names it."""
    slot = state_slot(state_name)
    return "auto" if slot < 0 else str(slot)


def channel_file(files: list[dict]) -> dict | None:
    """The ROM file a channel belongs to, picked like RomM does: the first loader (.m3u, .cue, .toc) by name, else the first game file."""
    game_files = sorted((file for file in files if file["category"] in (None, "game") and not file["missing_from_fs"]),
                        key=lambda file: file["file_name"].lower())
    loaders = [file for file in game_files if file["file_name"].rsplit(".", 1)[-1].lower() in LOADER_EXTENSIONS]
    return next(iter(loaders or game_files), None)


@dataclass
class Plan:
    """What a game's snapshot would hold: its one save file and, per core folder, its state files by slot."""
    save: Path | None
    states: dict[str, dict[str, Path]]

    @cached_property
    def slots(self) -> dict[Path, tuple[str, str]]:
        """Each state file's (core, slot)."""
        return {path: (core, slot) for core, slots in self.states.items() for slot, path in slots.items()}

    @cached_property
    def paths(self) -> set[Path]:
        """Every file the snapshot covers; any other file of the game syncs on its own."""
        return set(self.slots) | ({self.save} if self.save else set())

    @cached_property
    def save_entry(self) -> dict | None:
        if self.save is None:
            return None
        return {"hash": file_md5(self.save), "shape": "MULTI" if is_archive(self.save) else "SINGLE", "format": "native"}

    @cached_property
    def bank(self) -> dict[str, dict[str, str]]:
        return {core: {slot: file_md5(path) for slot, path in slots.items()} for core, slots in self.states.items()}

    @cached_property
    def digest(self) -> str:
        """RomM's digest of the snapshot this plan makes."""
        canonical = json.dumps({"save": self.save_entry, "states": self.bank}, sort_keys=True, separators=(",", ":"))
        return "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()

    def parts(self) -> dict[str, Path]:
        """Upload part key -> file, for the save, every state and each state's screenshot."""
        parts = {"save": self.save} if self.save else {}
        for core, slots in self.states.items():
            for slot, path in slots.items():
                parts[f"state:{core}:{slot}"] = path
                if (screenshot := Path(f"{path}.png")).exists():
                    parts[f"state:{core}:{slot}:screenshot"] = screenshot
        return parts

    def upload_parts(self, keys: list[str]) -> dict[str, tuple[str, bytes]]:
        return {key: (path.name, path.read_bytes()) for key, path in self.parts().items() if key.removesuffix(":screenshot") in keys}


EMPTY_DIGEST = Plan(None, {}).digest


class SnapshotBlocked(RuntimeError):
    """A game that syncs as snapshots can't have one this run, and must not fall back to per-file sync: that would compare its files
    with the per-file copies its snapshots superseded in RomM, and pull those over newer files."""


def snapshot_extras(plan: Plan, snapshot: dict) -> list[Path]:
    """The plan's save and state files that `snapshot` has no counterpart for."""
    extras = [plan.save] if plan.save and not snapshot["save"] else []
    return extras + [path for core, slots in plan.states.items() for slot, path in slots.items() if slot not in snapshot["states"].get(core, {})]


class SnapshotSync:
    def __init__(self, engine: "TwoWaySync", cfg: Config):
        self.engine, self.store, self.user, self.cfg = engine, engine.store, engine.user, cfg
        self.enabled: bool | None = None  # decided once per run
        self.user_id: int | None = None
        self.fetched: dict[int, dict] = {}  # snapshot id -> snapshot; RomM never changes a stored snapshot
        self.warned: set[int] = set()  # games blocked this run, so each is logged once
        channels = self.store.channel_ids()
        self.user.own_channels.update(channels)
        if channels and cfg.ROMM_SNAPSHOTS is False:
            raise RuntimeError(f"ROMM_SNAPSHOTS=false, but {len(channels)} games already sync as RomM snapshots. Turning snapshots off would pull "
                               "the out-of-date per-file copies still in RomM over your sync folders. Set ROMM_SNAPSHOTS=true. "
                               "See docs/SYNC_STRATEGY.md, section 8.")
        if cfg.ROMM_SNAPSHOTS is None:  # unset: off for a new install, on for one the old default (on) already moved over
            cfg.ROMM_SNAPSHOTS = bool(channels)
            if channels:
                logger.info(f"ROMM_SNAPSHOTS is unset, but {len(channels)} games already sync as RomM snapshots, so snapshots stay on. "
                            "Set ROMM_SNAPSHOTS=true to say so.")

    def begin_run(self) -> None:
        self.enabled = None
        self.warned.clear()

    def local_files(self, game: Game) -> tuple[list[Path], dict[str, dict[str, Path]]]:
        """The game's saves and its states by core and slot, read from the sync folders with the library scan's filters.
        Unlike Game.local_state_files this keeps a state of the same name in several core folders."""
        saves, states = [], {}
        for sync_dir in self.cfg.sync_dirs:
            platform_dir = sync_dir / game.platform
            if not platform_dir.is_dir():
                continue
            files = LibraryScanner._build_games_dict(LibraryScanner._collect_games(platform_dir), game.platform).get(game.name)
            if files is None:
                continue
            saves += files["saves"]
            for state in files["states"]:
                # a state in no core folder can't go in a core's bank, and a RomM client's timestamped copy is no slot
                if (core := core_of(state, game.platform)) and not LibraryScanner.WEBPLAYER_STAMP.search(state.stem):
                    states.setdefault(core, {})[slot_key(state.name)] = state
        return saves, states

    def plan(self, game: Game) -> Plan | None:
        """The game's snapshot, or None when it syncs per file: snapshots are off, RomM has none, or a game without a channel has more
        than one save. A game with a channel and several saves keeps the save its snapshot holds; the others sync per file.
        Raises SnapshotBlocked for a game with a channel that can't have a snapshot."""
        if self.enabled is None:
            self.enable()
        stored = self.store.channel(game.romm_id)
        if not self.enabled:
            if stored:
                raise SnapshotBlocked(f"{game.name} syncs as RomM snapshots, and this RomM has no snapshot support.")
            return None
        saves, states = self.local_files(game)
        if len(saves) > 1:
            if not stored:
                logger.debug(f"No snapshot for {game.name}: it has {len(saves)} save files.")
                return None
            if held := next((path for path in saves if path.name == stored["save_name"]), None):
                return Plan(held, states)
            message = (f"{game.name} syncs as RomM snapshots and has {len(saves)} save files, with no record of which one its snapshot holds. "
                       "Not syncing it until you keep one in the web UI.")
            if game.romm_id not in self.warned:
                self.warned.add(game.romm_id)
                logger.warning(message)
            raise SnapshotBlocked(message)
        if stored and saves and stored["save_name"] != saves[0].name:
            self.store.set_channel_save(game.romm_id, saves[0].name)
        return Plan(saves[0] if saves else None, states)

    def enable(self) -> None:
        """Decide, once per run, whether snapshots are on: wanted, and supported by this RomM."""
        self.enabled = self.cfg.ROMM_SNAPSHOTS and self.user.supports_snapshots()
        if self.enabled:
            self.apply_channel_name()
        elif self.cfg.ROMM_SNAPSHOTS and (channels := self.store.channel_ids()):
            logger.warning(f"This RomM has no snapshot support, but {len(channels)} games sync as RomM snapshots. Not syncing those games until it does.")
        elif self.cfg.ROMM_SNAPSHOTS:
            logger.debug("This RomM has no snapshot support (it is older than 5.5). Syncing saves and states one by one.")

    def apply_channel_name(self) -> None:
        """Rename our channels in RomM after ROMM_SYNC_CHANNEL_NAME changed. A channel deleted in RomM is skipped (the next push recreates it
        under the new name); any other failure leaves the old name recorded, so the next run tries again."""
        name = self.cfg.ROMM_SYNC_CHANNEL_NAME
        if self.store.kv_get("channel_name") == name:
            return
        failed = [channel_id for channel_id in self.store.channel_ids()
                  if (status := self.user.rename_channel(channel_id, name).status_code) >= 400 and status != 404]
        if failed:
            logger.warning(f"Could not rename {len(failed)} RomM snapshot channel(s) to {name!r}; trying again next sync.")
            return
        self.store.kv_set("channel_name", name)
        logger.info(f"RomM snapshot channels are named {name!r}.")

    def current(self, rom_id: int) -> dict | None:
        """The latest snapshot this app stored for the game, or None before its first push."""
        stored = self.store.channel(rom_id)
        if not stored or not stored["snapshot_id"]:
            return None
        if stored["snapshot_id"] not in self.fetched:
            self.fetched[stored["snapshot_id"]] = self.user.get_snapshot(stored["snapshot_id"])
        return self.fetched[stored["snapshot_id"]]

    def use_as_romm_side(self, game: Game) -> None:
        """Make the current snapshot RomM's copy of every file it covers, in place of the per-file rows it superseded, so verdicts, pulls
        and the web UI compare the sync folder with what RomM holds for it. Before a game's first snapshot the per-file rows stay."""
        try:
            plan = self.plan(game)
        except SnapshotBlocked:
            game.romm_save_files, game.romm_state_files = [], []  # so no out-of-date per-file copy counts as RomM's side, even in the web UI
            raise
        if plan is None or (snapshot := self.current(game.romm_id)) is None:
            return
        created_at = datetime.fromisoformat(snapshot["created_at"])

        def cover(romms: list, local: SaveFile | SaveState, entry: dict | None, **fields) -> None:
            superseded = paired_romm(local, romms)
            romms[:] = [romm for romm in romms if romm is not superseded]
            if entry:
                romms.append(type(local)(path=Path(local.path.name), platform_id=local.platform_id, emulator=local.emulator, modified_at=created_at,
                                         id=entry["id"], content_hash=entry["content_hash"], size=entry["file_size_bytes"], snapshot_id=snapshot["id"], **fields))

        for save in game.local_save_files:
            if save.path == plan.save:
                cover(game.romm_save_files, save, snapshot["save"])
        for state in game.local_state_files.values():
            if state.path in plan.slots:
                core, slot = plan.slots[state.path]
                cover(game.romm_state_files, state, snapshot["states"].get(core, {}).get(slot), slot=state.slot)

    def channel_key(self, game: Game) -> tuple[dict, str]:
        """How the push names the game, and the channel's id. The id covers the user (ids are unique server-wide) and the file's SHA-1,
        which RomM keys the channel to: a replaced ROM file starts a new channel."""
        if self.user_id is None:
            self.user_id = self.user.get_me()["id"]
        rom_file = channel_file(game.romm_files)
        if rom_file is None:
            return {"rom_id": game.romm_id}, str(uuid.uuid5(CHANNEL_NAMESPACE, f"{self.user_id}:rom:{game.romm_id}"))
        return {"rom_file_id": rom_file["id"]}, str(uuid.uuid5(CHANNEL_NAMESPACE, f"{self.user_id}:{rom_file['id']}:{rom_file['sha1_hash']}"))

    def send(self, manifest: dict, plan: Plan) -> requests.Response:
        """Push without any file first; RomM lists the hashes it lacks, and only those travel."""
        # RomM takes one device per snapshot: credit whoever changed the newest file
        device_id = self.user.device_id(max(plan.paths, key=lambda path: path.stat().st_mtime, default=None))
        response = self.user.push_snapshot(manifest, {}, device_id)
        if response.status_code == 400 and "missing" in response.json():
            response = self.user.push_snapshot(manifest, plan.upload_parts(response.json()["missing"]), device_id)
        return response

    def sync(self, game: Game, plan: Plan) -> bool:
        """Push the snapshot if the game changed since the last one. True if RomM stored a new snapshot."""
        stored = self.store.channel(game.romm_id)
        key, channel_id = self.channel_key(game)
        if stored and stored["channel_id"] != channel_id:
            self.start_over(game, stored)
            stored = None
        if stored and stored["conflict_id"]:
            logger.debug(f"No snapshot for {game.name}: its channel moved in RomM (snapshot {stored['conflict_id']}) and needs you.")
            return False
        if plan.digest == (stored["digest"] if stored else EMPTY_DIGEST):
            return False

        self.user.own_channels.add(channel_id)
        dropped_cores = stored["cores"] if stored else []
        manifest = {"label": self.cfg.ROMM_SYNC_CHANNEL_NAME, "channel_id": channel_id, **key, "save": plan.save_entry,
                    "states": {core: {} for core in dropped_cores} | plan.bank}
        response = self.send(manifest | {"expected_current_id": stored["snapshot_id"] if stored else None}, plan)
        if response.status_code == 409 and "current" in response.json() and response.json()["current"] is None:
            logger.debug(f"The channel of {game.name} was deleted in RomM; pushing to it afresh.")
            response = self.send(manifest | {"expected_current_id": None}, plan)

        detail = response.json().get("detail") if response.status_code == 422 else None
        if isinstance(detail, dict) and detail.keys() & {"rom_file_id", "rom_id"}:
            self.start_over(game, stored)
            return False
        current = response.json().get("current") if response.status_code == 409 else None
        if current and current["digest"] != plan.digest:
            row = stored or {"snapshot_id": None, "digest": None, "cores": []}
            self.store.save_channel(game.romm_id, key.get("rom_file_id"), channel_id, row["snapshot_id"], row["digest"], row["cores"],
                                    conflict_id=current["id"], save_name=plan.save and plan.save.name)
            logger.warning(f"{game.name}: its snapshot channel in RomM moved (snapshot {current['id']}) and no longer matches this sync folder. "
                           "No more snapshots until this is settled.")
            return False
        if current:  # RomM already holds exactly what we would push
            snapshot, created = current, False
        else:
            response.raise_for_status()
            snapshot, created = response.json(), response.status_code == 201
        # our own digest, not the response's: RomM can call a gb/gbc save unchanged when only its clock bytes differ
        self.store.save_channel(game.romm_id, key.get("rom_file_id"), channel_id, snapshot["id"], plan.digest, sorted(snapshot["states"]),
                                save_name=plan.save and plan.save.name)
        self.fetched[snapshot["id"]] = snapshot
        self.engine.record_snapshot(game, plan, snapshot, "push")
        if created:
            logger.debug(f"Pushed snapshot {snapshot['id']} of {game.name}: {'a save, ' if plan.save else ''}{sum(map(len, plan.states.values()))} state(s)")
        return created

    def conflicts(self) -> dict[int, tuple[Game, int]]:
        """Games whose channel moved in RomM, by RomM id, with the id of RomM's current snapshot. Without a file of its own in the library
        a game has no name to read its folders by, so it is not listed."""
        local_paths = {row["rom_id"]: row for row in self.store.library() if row["local_path"]}
        games = {}
        for rom_id, conflict_id in self.store.snapshot_conflicts().items():
            if row := local_paths.get(rom_id):
                path = Path(row["local_path"])
                games[rom_id] = (Game(name=LibraryScanner._parse_game_file(path)[0], path=path.parent, platform=row["local_platform"],
                                      romm_id=rom_id, romm_platform_id=row["platform_id"]), conflict_id)
        return games

    def keep_sync_folder(self, game: Game, plan: Plan) -> None:
        """Push the sync folder's snapshot on top of RomM's current one."""
        stored = self.store.channel(game.romm_id)
        self.store.save_channel(**stored | {"snapshot_id": stored["conflict_id"], "digest": None, "conflict_id": None})
        try:
            self.sync(game, plan)
        except Exception:
            self.store.save_channel(**stored)
            raise
        if (row := self.store.channel(game.romm_id)) is None or row["conflict_id"]:
            raise RuntimeError("RomM's snapshot history moved again. Try once more.")

    def start_over(self, game: Game, stored: dict | None) -> None:
        """The channel's ROM file changed (a patched or replaced ROM), so a new channel takes over and this history stays behind in RomM."""
        if stored:
            self.store.retire_channel(game.romm_id)
        logger.info(f"The ROM file of {game.name} changed, so its snapshot history starts over in a new channel.")
