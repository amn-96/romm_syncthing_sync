"""Settling conflicts: resolve a conflicted `library` row, resolve a Syncthing conflict file, and the backups of the losing copies."""
import hashlib
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from loguru import logger

from ..shared.cores import RETROARCH_FOLDERS, core_of, normalize_core
from ..library.games_class import Game, SaveFile, SaveState
from ..library.layout_migration import Merge, plan_migration
from ..library.library_tree import screenshot_of
from ..library.library_classes import LibraryScanner
from ..library.romm_api_func import romm_stamp
from ..shared.request_errors import describe_rejection
from .snapshots import Plan, snapshot_extras
from ..library.store import KEY
from .two_way_sync import TwoWaySync, file_md5, iso, local_copy, romm_fields


STANDALONE_ONLY_PUSHES = ("This save comes from a standalone emulator and only pushes to RomM, so RomM's copy can't be written back. "
                          "Keep the sync folder's.")


class LayoutUnavailable(Exception):
    """The chosen place for a held RomM file does not exist as an option or is already taken."""


class ConflictResolution:
    def __init__(self, sync: TwoWaySync):
        self.sync = sync
        self.backup_dir = sync.cfg.DATA_DIR / "backups"

    def _backup(self, rom_id: int, file_name: str, content: bytes) -> Path:
        """The md5 prefix keeps same-second backups apart, and identical content already backed up is not written again."""
        content_md5 = hashlib.md5(content).hexdigest()[:8]
        existing = next(self.backup_dir.glob(f"*_{rom_id}_{content_md5}_{file_name}"), None) if self.backup_dir.exists() else None
        if existing:
            return existing
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        backup_path = self.backup_dir / f"{datetime.now(timezone.utc):%Y%m%d-%H%M%S}_{rom_id}_{content_md5}_{file_name}"
        backup_path.write_bytes(content)
        return backup_path

    def backups(self) -> list[Path]:
        return sorted(self.backup_dir.iterdir()) if self.backup_dir.exists() else []

    def prune_backups(self, retention_days: int | None = None) -> int:
        """Without `retention_days` every backup goes. Age comes from the UTC timestamp at the start of each backup's name."""
        cutoff = f"{datetime.now(timezone.utc) - timedelta(days=retention_days):%Y%m%d-%H%M%S}" if retention_days is not None else "~"
        expired = [path for path in self.backups() if path.name[:15] < cutoff]
        for path in expired:
            path.unlink()
        if expired:
            logger.info(f"Pruned {len(expired)} backup(s)" + (f" older than {retention_days} days" if retention_days is not None else ""))
        return len(expired)

    def _local_file(self, row: dict) -> SaveFile | SaveState:
        path = Path(row["local_path"])
        return local_copy(row["kind"], path, row["platform_id"], row["emulator"] or None,
                                datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc))

    def standalone_save(self, local_path: str) -> str | None:
        """Why RomM's copy can't be written over this file, or None."""
        staging = self.sync.cfg.external_staging_dir
        return STANDALONE_ONLY_PUSHES if staging and Path(local_path).is_relative_to(staging) else None

    def standalone_game(self, rom_id: int) -> str | None:
        """Why RomM's snapshot can't be written into this game's files, or None."""
        return STANDALONE_ONLY_PUSHES if rom_id in self.sync.snapshots.external_rom_ids() else None

    def changed_in_romm(self, rows: list[dict]) -> list[tuple[dict, str | None]]:
        """Those of these `library` rows whose RomM file is not the one recorded, each with its time in RomM now, or None when it is gone."""
        in_romm = [row for row in rows if row["romm_file_id"] and not row["romm_snapshot_id"]]  # a snapshot's files never change
        stamps = {(kind, romm["id"]): romm_stamp(datetime.fromisoformat(romm["updated_at"]))
                  for kind, rom_id, platform_id in {(row["kind"], row["rom_id"], row["platform_id"]) for row in in_romm}
                  for romm in getattr(self.sync.user, f"{kind}s").get(rom_id, platform_id)}
        return [(row, now) for row in in_romm
                if (now := stamps.get((row["kind"], row["romm_file_id"]))) != romm_stamp(datetime.fromisoformat(row["romm_updated_at"]))]

    def unrecorded_change(self, rows: list[dict]) -> str | None:
        """Which of these `library` rows' files is not what the last sync recorded, on disk or in RomM, or None."""
        for row in rows:
            if row["local_path"] and not (Path(row["local_path"]).is_file() and file_md5(Path(row["local_path"])) == row["local_hash"]):
                return f"{row['file_name']} changed in the sync folder since the last sync."
        return next((f"{row['file_name']} changed in RomM since the last sync." for row, _ in self.changed_in_romm(rows)), None)

    def change_before_deleting(self, paths: list[str]) -> str | None:
        """Which RomM file that deleting these files would remove has changed since it was recorded, or None. Syncs skip a held game and
        so never update its rows; the change is recorded here, so it stops the user once and not for good."""
        changed = self.changed_in_romm(self.copies_of(paths))
        for row, now in changed:
            if now:
                self.sync.store.update_library_row(row | {"romm_updated_at": now, "romm_hash": None})
            elif row["local_path"]:
                self.sync.store.update_library_row(row | {"romm_file_id": None, "romm_updated_at": None, "romm_hash": None, "romm_size": None})
            else:
                self.sync.store.delete_library_row(row)
        return f"{changed[0][0]['file_name']} changed in RomM since the last sync." if changed else None

    def copies_of(self, paths: list[str]) -> list[dict]:
        """The `library` rows deleting these files can touch: their own, and RomM files of their name that are paired with none."""
        names = {Path(path).name for path in paths}
        return [row for row in self.sync.store.library() if row["local_path"] in paths or (not row["local_path"] and row["file_name"] in names)]

    def newer_snapshot(self, rom_id: int) -> str | None:
        """Says so when RomM's channel moved on from the snapshot in conflict, which it then records as the one to choose against."""
        stored = self.sync.store.channel(rom_id)
        current = next((channel["current_snapshot_id"] for channel in self.sync.user.get_channels([stored["channel_id"]])), None)
        if current in (None, stored["conflict_id"]):
            return None
        self.sync.store.save_channel(**stored | {"conflict_id": current})
        return "RomM has a newer snapshot of this game."

    def resolve(self, row: dict, keep: str) -> None:
        """Settle a `library` row in conflict: "local" uploads the sync-folder copy to RomM, "romm" overwrites the sync-folder copy.
        The losing copy is saved in the backup folder first."""
        rom_id, kind, file_name, emulator = row["rom_id"], row["kind"], row["file_name"], row["emulator"]
        if keep == "romm" and (reason := self.standalone_save(row["local_path"])):
            raise RuntimeError(reason)
        local = self._local_file(row)
        with self.sync.logging_failure(f"resolve_{keep}", rom_id=rom_id, kind=kind, file_name=file_name, emulator=emulator):
            if keep == "local":
                backup_path = self._backup(rom_id, f"romm_{file_name}", self.sync.user.download_content(f"{kind}s", row["romm_file_id"]))
                response = getattr(self.sync.user, f"{kind}s").update(obj=local, rom_id=rom_id, id=row["romm_file_id"])
                if "id" not in response:
                    raise RuntimeError(describe_rejection(response))
                event = {"local_hash": file_md5(local.path), "local_mtime": local.modified_at.isoformat(), **romm_fields(response, file_md5(local.path))}
                row |= {"romm_hash": event["romm_hash"], "romm_updated_at": event["romm_updated_at"], "romm_size": local.path.stat().st_size}
            else:
                romm_updated_at = datetime.fromisoformat(row["romm_updated_at"])
                content = self.sync.user.download_content(f"{kind}s", row["romm_file_id"])
                backup_path = self._backup(rom_id, file_name, local.path.read_bytes())
                self.sync.overwrite(local.path, content, romm_updated_at)
                event = {"local_hash": hashlib.md5(content).hexdigest(), "local_mtime": romm_updated_at.isoformat(), "romm_id": row["romm_file_id"],
                         "romm_hash": row["romm_hash"], "romm_updated_at": row["romm_updated_at"]}
                row |= {"local_hash": event["local_hash"], "local_mtime": event["local_mtime"], "local_size": len(content)}
        self.sync.store.add_event(f"resolve_{keep}", rom_id=rom_id, kind=kind, file_name=file_name, emulator=emulator,
                             device="Web UI", backup_path=str(backup_path), **event)
        self.sync.store.update_library_row(row | {"status": "synced"})
        logger.info(f"Resolved {file_name}: kept the {keep} copy (backup: {backup_path.name})")

    def resolve_snapshot_conflict(self, rom_id: int, keep: str, delete_extra: bool = False) -> None:
        """Settle a game whose snapshot channel moved in RomM: "local" pushes the sync folder's snapshot on top of RomM's, "romm" writes
        RomM's snapshot into the sync folder. Files it replaces, and with `delete_extra` the saves and states RomM's snapshot lacks,
        go to the backup folder first."""
        snapshots = self.sync.snapshots
        if keep == "romm" and (reason := self.standalone_game(rom_id)):
            raise RuntimeError(reason)
        game, conflict_id = snapshots.conflicts()[rom_id]
        game.romm_files = self.sync.user.get_rom(rom_id)["files"]
        snapshots.begin_run()
        if (plan := snapshots.plan(game)) is None:
            raise RuntimeError("Snapshots are off.")
        if keep == "local":
            snapshots.keep_sync_folder(game, plan)
        else:
            self._write_snapshot(game, plan, self.sync.user.get_snapshot(conflict_id), delete_extra)
        logger.info(f"Resolved the snapshot conflict of {game.name}: kept the {'sync folder' if keep == 'local' else 'RomM'} copy")

    def settle_moved_channels(self) -> set[int]:
        """Find the channels something else wrote to in RomM. A game whose sync folder is unchanged since our last snapshot takes RomM's
        (what per-file sync does with a RomM-only change); one that changed on both sides is left as a snapshot conflict for the user.
        A standalone emulator's game is only ever flagged: its staged save is push-only. Returns the games whose sync folder was written."""
        snapshots, store, settled = self.sync.snapshots, self.sync.store, set()
        try:
            moved = snapshots.moved_channels()
        except requests.RequestException as error:
            logger.warning(f"Could not check RomM for moved snapshot channels: {error}")
            return settled
        for rom_id, current_id in moved.items():
            stored = store.channel(rom_id)
            store.save_channel(**stored | {"conflict_id": current_id})
            logger.warning(f"The snapshot channel of ROM {rom_id} moved in RomM (snapshot {current_id}) without a push from this app.")
            try:
                snapshots.begin_run()
                game, _ = snapshots.conflicts()[rom_id]
                if rom_id not in snapshots.external_rom_ids() and self.sync.writable and (plan := snapshots.plan(game)) and plan.digest == stored["digest"]:
                    self.resolve_snapshot_conflict(rom_id, "romm", delete_extra=False)
                    settled.add(rom_id)
            except Exception as error:  # left as a conflict: the web UI offers both sides
                logger.warning(f"Not taking RomM's snapshot for ROM {rom_id} on its own: {error}")
        return settled

    def _write_snapshot(self, game: Game, plan: Plan, snapshot: dict, delete_extra: bool) -> None:
        """Write the snapshot's save and states over the game's files, then record the channel as at RomM's snapshot."""
        cfg, user = self.sync.cfg, self.sync.user
        targets = []  # (path, "saves" | "states", RomM id)
        if save := snapshot["save"]:
            targets.append((plan.save or cfg.sync_dir_for("save") / game.platform / f"{game.name}{Path(save['file_name']).suffix}", "saves", save["id"]))
        state_dir = cfg.sync_dir_for("state") / game.platform
        for core, slots in snapshot["states"].items():
            folder = self.sync.core_folder(state_dir, core) or state_dir / RETROARCH_FOLDERS.get(core, core)
            for slot, state in slots.items():
                extension = {"auto": ".state.auto", "0": ".state"}.get(slot, f".state{slot}")
                targets.append((plan.states.get(core, {}).get(slot) or folder / f"{game.name}{extension}", "states", state["id"]))
        contents = [(path, user.download_content(kind, file_id)) for path, kind, file_id in targets]
        if delete_extra:
            for path in snapshot_extras(plan, snapshot):
                logger.debug(f"Moved {path.name}, which RomM's snapshot lacks, to {self._backup(game.romm_id, path.name, path.read_bytes()).name}")
                path.unlink()
        created_at = datetime.fromisoformat(snapshot["created_at"])
        for path, content in contents:
            if path.exists():
                if path.read_bytes() == content:
                    continue
                logger.debug(f"Backed up {path.name} to {self._backup(game.romm_id, path.name, path.read_bytes()).name}")
            path.parent.mkdir(parents=True, exist_ok=True)
            self.sync.overwrite(path, content, created_at)
            logger.debug(f"Wrote {path.name} from snapshot {snapshot['id']}")
        stored, plan = self.sync.store.channel(game.romm_id), self.sync.snapshots.plan(game)
        self.sync.store.save_channel(**stored | {"snapshot_id": snapshot["id"], "digest": plan.digest, "cores": sorted(snapshot["states"]),
                                                 "conflict_id": None, "save_name": plan.save and plan.save.name})
        self.sync.record_snapshot(game, plan, snapshot, "pull")
        try:  # only tells RomM which snapshot this device holds, for its "held by" display
            user.hold_snapshot(snapshot["id"], user.device_id(None))
        except requests.RequestException as error:
            logger.debug(f"Could not tell RomM this device holds snapshot {snapshot['id']}: {error}")

    def save_choices(self) -> list[dict]:
        """Games syncing as snapshots that have more than one save file in the sync folder, minus those kept as they are.
        `snapshot_save` is the one the snapshot holds (the others sync per file), or None when that is not known and the game is not syncing."""
        store, saves = self.sync.store, {}
        synced_at = store.last_synced()
        for row in store.library():
            if row["kind"] == "save" and row["local_path"] and row["status"] != "blocked":
                saves.setdefault(row["rom_id"], []).append(row)
        kept = store.kv_get("kept_saves") or {}
        choices = []
        for rom_id, rows in saves.items():
            names = sorted(row["file_name"] for row in rows)
            if len(rows) > 1 and (stored := store.channel(rom_id)) and kept.get(str(rom_id)) != names:
                choices.append({"rom_id": rom_id, "platform_id": rows[0]["platform_id"], "snapshot_save": stored["save_name"] if stored["save_name"] in names else None,
                                "saves": [{"file_name": row["file_name"], "path": row["local_path"], "last_synced": synced_at.get(tuple(row[c] for c in KEY)),
                                           "size_bytes": row["local_size"], "device": row["local_device"]} for row in rows]})
        return choices

    def resolve_save_choice(self, choice: dict, keep: str | None) -> None:
        """Keep the save at path `keep`: the others move to the backup folder, and their per-file copies in RomM, which the next pull
        would download again, are backed up and deleted. With None, keep every save syncing as it does: the snapshot's in the snapshot,
        the others per file. Only once the snapshot's save is known."""
        store, rom_id = self.sync.store, choice["rom_id"]
        if keep is None:
            if choice["snapshot_save"] is None:
                raise RuntimeError("There is no record of which save the snapshot holds, so one has to be kept.")
            store.kv_set("kept_saves", (store.kv_get("kept_saves") or {}) | {str(rom_id): sorted(s["file_name"] for s in choice["saves"])})
            logger.info(f"Keeping all {len(choice['saves'])} saves of ROM {rom_id}; {choice['snapshot_save']} stays in its snapshot")
            return
        kept = next(s for s in choice["saves"] if s["path"] == keep)
        dropped_names = {s["file_name"] for s in choice["saves"]} - {kept["file_name"]}
        for romm in self.sync.user.saves.get(rom_id, choice["platform_id"]):
            if romm["file_name"] in dropped_names:
                self.delete_from_romm({"rom_id": rom_id, "kind": "save", "file_name": romm["file_name"], "emulator": romm["emulator"] or "",
                                       "romm_file_id": romm["id"], "romm_hash": romm.get("content_hash"), "romm_updated_at": romm["updated_at"]})
        rows = {row["local_path"]: row for row in store.library() if row["rom_id"] == rom_id}
        for save in (s for s in choice["saves"] if s is not kept):
            path = Path(save["path"])
            logger.info(f"Moved {path.name} to {self._backup(rom_id, path.name, path.read_bytes()).name}")
            path.unlink()
            if save["path"] in rows:  # the web UI lists save choices from library rows
                store.delete_library_row(rows[save["path"]])
        store.set_channel_save(rom_id, Path(keep).name)

    def add_to_local(self, row: dict, layout: str) -> None:
        """Write a held ("blocked") RomM file to the sync folder in `layout` ("content" or "core"), never over an existing path."""
        rom_id, kind, file_name, emulator = row["rom_id"], row["kind"], row["file_name"], row["emulator"]
        path, reason = self.sync.add_local_options(kind, row["local_platform"], file_name, emulator).get(layout, (None, "The RomM file has no emulator"))
        if reason:
            raise LayoutUnavailable(reason)
        game = Game(name=row["game_name"], path=path.parent, platform=row["local_platform"], romm_id=rom_id, romm_platform_id=row["platform_id"])
        getattr(game, f"set_romm_{kind}s")(getattr(self.sync.user, f"{kind}s").get(rom_id, row["platform_id"]))
        romm = next(f for f in getattr(game, f"romm_{kind}_files") if f.path.name == file_name and (f.emulator or "") == emulator)
        local = local_copy(kind, path, row["platform_id"], romm.emulator if layout == "core" else None, romm.modified_at)
        self.sync.pull(rom_id, kind, local, romm)
        stat = path.stat()
        self.sync.store.update_library_row(row | {"status": "synced", "note": None, "local_path": str(path), "local_hash": file_md5(path),
                                                  "local_mtime": iso(stat.st_mtime), "local_size": stat.st_size})
        logger.info(f"Added {file_name} to the sync folder as {path.relative_to(self.sync.cfg.sync_dir_for(kind))}")

    def delete_from_romm(self, row: dict) -> None:
        """Delete a held RomM file that the sync-folder copy supersedes. Its bytes go to the backup folder first."""
        kind, file_name = row["kind"], row["file_name"]
        backup_path = self._backup(row["rom_id"], file_name, self.sync.user.download_content(f"{kind}s", row["romm_file_id"]))
        self.sync.user.delete_content(f"{kind}s", row["romm_file_id"])
        self.sync.store.add_event("delete_romm", rom_id=row["rom_id"], kind=kind, file_name=file_name, emulator=row["emulator"],
                                  romm_id=row["romm_file_id"], romm_hash=row["romm_hash"], romm_updated_at=row["romm_updated_at"],
                                  device="Web UI", backup_path=str(backup_path))
        self.sync.store.delete_library_row(row)
        logger.info(f"Deleted {file_name} from RomM (backup: {backup_path.name})")

    def migrate_layout(self, kind: str, platform: str, layout: str, core_folder: str) -> tuple[list[str], list[str]]:
        """Apply a library structure fix (layout_migration.plan_migration). Each file is backed up before it moves. A moved file keeps its sync history: its events move to
        the new emulator key and gain a "migrate" event. A save moved into a core folder is re-filed in RomM under that core, since
        a core-folder save only pairs with a RomM row of its emulator; the old row is backed up and deleted.
        Returns what moved and what stayed, with why."""
        platform_dir = self.sync.cfg.sync_dir_for(kind) / platform
        rows = {row["local_path"]: row for row in self.sync.store.library() if row["local_path"]}
        moved, stayed = [], []
        for move in plan_migration(kind, platform_dir, layout, core_folder):
            name = move.source.relative_to(platform_dir)
            row = rows.get(str(move.source))
            emulator = "" if not move.target or move.target.parent == platform_dir else normalize_core(move.target.parent.name)
            if not move.target:
                why = move.why
            elif row and row["status"] in ("conflict", "differs"):
                why = "It has an open issue under Needs You."
            elif row and self.sync.store.has_history(row["rom_id"], kind, row["file_name"], emulator):
                why = f"{move.target.relative_to(platform_dir)} already has sync history from an earlier file."
            elif kind == "save" and emulator and row and row["romm_file_id"]:  # re-filing replaces RomM's copy
                why = "It changed in RomM since the last sync." if self.changed_in_romm([row]) else ""
            else:
                why = ""
            if why:
                stayed.append(f"{name}: {why}")
                continue
            self._backup(row["rom_id"] if row else 0, move.source.name, move.source.read_bytes())
            move.target.parent.mkdir(exist_ok=True)
            os.replace(move.source, move.target)
            if kind == "state" and screenshot_of(move.source).exists() and not screenshot_of(move.target).exists():
                os.replace(screenshot_of(move.source), screenshot_of(move.target))
            moved.append(f"{name} → {move.target.relative_to(platform_dir)}")
            if not row:
                continue
            self.sync.store.rekey(row, emulator)
            key = {"rom_id": row["rom_id"], "kind": kind, "file_name": row["file_name"], "emulator": emulator}
            self.sync.store.add_event("migrate", **key, local_hash=row["local_hash"], local_mtime=row["local_mtime"], device="Web UI")
            self.sync.store.delete_library_row(row)
            if kind == "save" and emulator and row["romm_file_id"]:
                try:
                    self._refile(row, move.target, emulator)
                except (OSError, RuntimeError, requests.RequestException) as error:
                    logger.error(f"Moved {move.target.name}, but could not re-file it in RomM under {emulator}: {error}")
                    stayed.append(f"{name}: moved, but not re-filed in RomM under {emulator}. {self.sync.failure_text(error)}")
            self.sync.store.update_library_row(row | {**key, "local_path": str(move.target)})
        logger.info(f"Library structure fix for {kind}s in {platform}: moved {len(moved)}, left {len(stayed)}")
        return moved, stayed

    def _refile(self, row: dict, path: Path, emulator: str) -> None:
        """Upload a save under `emulator` unless RomM already has it there, then back up and delete the row it paired with before."""
        romm_saves = self.sync.user.saves.get(rom_id=row["rom_id"])
        paired = next(s for s in romm_saves if s["id"] == row["romm_file_id"])
        if (paired.get("emulator") or "") == emulator:
            return
        if not any(s["file_name"] == row["file_name"] and (s.get("emulator") or "") == emulator for s in romm_saves):
            local = local_copy("save", path, row["platform_id"], emulator, datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc))
            self._upload(row["rom_id"], "save", local)
        self.delete_from_romm(row | {"emulator": emulator})

    def _upload(self, rom_id: int, kind: str, local: SaveFile | SaveState) -> dict:
        """Add a sync-folder file to RomM, log the push and return RomM's row. Raises when RomM rejects it."""
        replies = []

        def upload() -> dict:
            response = getattr(self.sync.user, f"{kind}s").add(obj=local, rom_id=rom_id, emulator=local.emulator)
            if "id" not in response:
                raise RuntimeError(describe_rejection(response))
            replies.append(response)
            return response
        self.sync.push(rom_id, kind, local, upload)
        return replies[0]

    def replace_romm_copies(self, rom_id: int) -> tuple[int, int]:
        """Back up and delete every save and state RomM holds for a game, then upload the sync folder's, each under its core folder's
        emulator. Not for games on snapshots, whose history holds those files. Returns how many were deleted and uploaded."""
        rows = [row for row in self.sync.store.library()
                if row["rom_id"] == rom_id and row["local_path"] and row["status"] != "blocked" and Path(row["local_path"]).exists()]
        if not rows:
            raise RuntimeError("The sync folder holds no saves or states for this game.")
        deleted = 0
        for kind in ("save", "state"):
            for romm in getattr(self.sync.user, f"{kind}s").get(rom_id, rows[0]["platform_id"]):
                self.delete_from_romm({"rom_id": rom_id, "kind": kind, "file_name": romm["file_name"], "emulator": romm["emulator"] or "",
                                       "romm_file_id": romm["id"], "romm_hash": romm.get("content_hash"), "romm_updated_at": romm["updated_at"]})
                deleted += 1
        for row in rows:
            local = self._local_file(row)
            response = self._upload(rom_id, row["kind"], local)
            fields = romm_fields(response, file_md5(local.path))
            self.sync.store.update_library_row(row | {"romm_file_id": fields["romm_id"], "romm_hash": fields["romm_hash"],
                                                      "romm_updated_at": fields["romm_updated_at"], "romm_size": local.path.stat().st_size,
                                                      "romm_snapshot_id": None, "status": "synced", "note": None})
        logger.info(f"Replaced RomM's copies of ROM {rom_id}: deleted {deleted}, uploaded {len(rows)}")
        return deleted, len(rows)

    def consolidate(self, merges: list[Merge], emptied: list[Path]) -> None:
        """Apply layout_migration.plan_consolidation, then remove the folders in `emptied` that hold nothing any more.
        History is keyed by file name and core, not by platform folder, so moved files keep their baselines."""
        rom_ids = {row["local_path"]: row["rom_id"] for row in self.sync.store.library() if row["local_path"]}
        for merge in merges:
            if merge.action != "move":
                loser = merge.target if merge.action == "replace" else merge.source
                backup_path = self._backup(rom_ids.get(str(loser), 0), loser.name, loser.read_bytes())
                logger.info(f"Backed up {loser} to {backup_path.name}")
            if merge.action == "discard":
                merge.source.unlink()
            else:
                merge.target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(merge.source, merge.target)
                logger.info(f"Moved {merge.source} to {merge.target}")
        for folder in filter(Path.is_dir, emptied):
            for directory in [*sorted((d for d in folder.rglob("*") if d.is_dir()), reverse=True), folder]:
                if not any(directory.iterdir()):
                    directory.rmdir()

    def resolve_library_duplicate(self, keep: Path, others: list[Path]) -> None:
        """Keep one copy of a file that sits in both the platform folder and a core folder; the others are deleted (delete_file)."""
        if not keep.is_file():
            raise RuntimeError("The copy to keep is gone, so the others were left alone.")
        for path in others:
            self.delete_file(path)
        logger.info(f"Kept {keep} over {len(others)} duplicate(s) in other folders")

    def delete_file(self, path: Path) -> None:
        """Delete a sync-folder file and a state's screenshot, backing both up. Its RomM copy goes too, or the next sync would bring
        the file back, unless another local file is paired with that copy. A file whose name matches no ROM has no paired copy: RomM's
        is then the one with its name and core that no local file holds."""
        rows = self.sync.store.library()
        row = next((r for r in rows if r["local_path"] == str(path)), None)
        if row:
            shared = any(r["local_path"] != str(path) and (r["kind"], r["romm_file_id"]) == (row["kind"], row["romm_file_id"]) for r in rows)
            if row["romm_file_id"] and not shared:
                self.delete_from_romm(row)
            else:
                self.sync.store.delete_library_row(row)
        else:
            platform = next(path.relative_to(root).parts[0] for root in self.sync.cfg.sync_dirs if path.is_relative_to(root))
            key = (platform, path.name, core_of(path, platform) or "")
            for unpaired in rows:
                if (not unpaired["local_path"] and unpaired["romm_file_id"]
                        and (unpaired["local_platform"], unpaired["file_name"], unpaired["emulator"]) == key):
                    self.delete_from_romm(unpaired)
        for doomed in (path, screenshot_of(path)):
            if doomed.exists():
                backup_path = self._backup(row["rom_id"] if row else 0, doomed.name, doomed.read_bytes())
                doomed.unlink()
                logger.info(f"Deleted {doomed} (backup: {backup_path.name})")

    def resolve_syncthing_conflict(self, conflict_path: Path, original_path: Path, keep: str) -> None:
        """keep "original" or "conflict" copy; the other one moves to the backup folder. A state's screenshot copy follows the same choice."""
        if screenshot := LibraryScanner.screenshot_conflict(conflict_path, original_path):
            self.resolve_syncthing_conflict(screenshot, screenshot_of(original_path), keep)
        if keep == "original":
            backup_path = self._backup(0, conflict_path.name, conflict_path.read_bytes())
            conflict_path.unlink()
        else:
            if original_path.exists():  # only a screenshot can be missing: the local state may never have had one
                backup_path = self._backup(0, original_path.name, original_path.read_bytes())
            else:
                backup_path = None
            os.replace(conflict_path, original_path)
        backup_note = f"backup: {backup_path.name}" if backup_path else "nothing to back up"
        logger.info(f"Resolved Syncthing conflict {conflict_path.name}: kept the {keep} copy of {original_path.name} ({backup_note})")
