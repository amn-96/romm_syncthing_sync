"""Issues about a whole game: its RomM snapshot channel, its several save files, and replacing what RomM holds."""
from pathlib import Path

import requests
from loguru import logger

from ...shared.request_errors import describe_request_error
from ...shared.text import plural
from ..snapshots import Plan, snapshot_extras
from ..two_way_sync import file_md5
from .base import Finding, IssueKind, Reads, degraded, option, push_only, push_only_deleting
from .models import Replaceable, SaveChoice, SnapshotConflictDetails


def standalone_game(conflicts, found: Finding) -> str | None:
    return conflicts.standalone_game(found.details.rom_id)


class MovedChannel(IssueKind):
    """Something other than romm_sync wrote to the game's RomM snapshot channel, and the sync folder changed too (or push-only mode
    is on). Snapshots of the game are stopped until one side is kept, which settles its save and states together.

    To choose, compare `details.sync_folder` with `details.romm` (how many saves and states each holds, and when RomM's snapshot was
    made). `details.extra` lists sync-folder files RomM's snapshot lacks: name them to the user before removing them.
    `details.romm` is null while RomM can't be reached."""
    name = "snapshot_conflict"
    details = SnapshotConflictDetails
    walks = True
    logs_rom_id = True

    def __init__(self, conflicts):
        super().__init__(conflicts)
        self.romm_snapshots: dict[int, dict] = {}

    def find(self, reads: Reads) -> list[Finding]:
        snapshots, found = self.engine.snapshots, []
        for rom_id, (game, conflict_id) in snapshots.conflicts().items():
            saves, states = snapshots.local_files(game)
            romm = self.romm_snapshot(conflict_id)
            extra = [path.name for path in snapshot_extras(Plan(saves[0] if saves else None, states), romm["held"])] if romm else []
            details = SnapshotConflictDetails(rom_id=rom_id, sync_folder={"saves": len(saves), "states": sum(map(len, states.values()))},
                                              romm=romm and {k: v for k, v in romm.items() if k != "held"}, extra=extra)
            compared = (conflict_id, [(str(path), file_md5(path)) for path in [*saves, *(p for slots in states.values() for p in slots.values())]])
            found.append(Finding((rom_id,), reads.games[rom_id], details, lambda compared=compared: compared))
        return found

    def romm_snapshot(self, snapshot_id: int) -> dict | None:
        """What RomM's snapshot holds, or None while RomM can't be reached. A snapshot never changes, so one read is kept."""
        if snapshot_id not in self.romm_snapshots:
            user = self.engine.user
            try:
                snapshot = user.get_snapshot(snapshot_id)
            except requests.RequestException as error:
                logger.debug(f"Could not read snapshot {snapshot_id}: {describe_request_error(error, 'RomM', user.url)}")
                return None
            self.romm_snapshots[snapshot_id] = {"created_at": snapshot["created_at"], "saves": int(snapshot["save"] is not None),
                                                "states": sum(map(len, snapshot["states"].values())),
                                                "held": {"save": snapshot["save"] is not None, "states": {core: list(slots) for core, slots in snapshot["states"].items()}}}
        return self.romm_snapshots[snapshot_id]

    def offers(self, found: Finding, name: str) -> bool:
        # offered while RomM's side is unknown: applying reads it again
        return name != "keep_romm_delete_extra" or found.details.romm is None or bool(found.details.extra)

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        return self.conflicts.newer_snapshot(found.details.rom_id)

    def what(self, found: Finding, name: str, target: str | None) -> str:
        return "resolve the snapshot conflict"

    @option(degraded)
    def keep_local(self, found: Finding, target: None) -> None:
        """Push the sync folder's files on top of RomM's snapshot, which stays in the channel's history."""
        self.conflicts.resolve_snapshot_conflict(found.details.rom_id, "local")

    @option(push_only, degraded, standalone_game)
    def keep_romm(self, found: Finding, target: None) -> None:
        """Write RomM's snapshot into the sync folder, backing up the files it replaces. Files it lacks stay."""
        self.conflicts.resolve_snapshot_conflict(found.details.rom_id, "romm")

    @option(push_only, degraded, standalone_game)
    def keep_romm_delete_extra(self, found: Finding, target: None) -> None:
        """Like keep_romm, and also move the files RomM's snapshot lacks to the backup folder."""
        self.conflicts.resolve_snapshot_conflict(found.details.rom_id, "romm", delete_extra=True)


class SeveralSaves(IssueKind):
    """A game that syncs as RomM snapshots has more than one save file, often from emulators using different formats. The snapshot
    holds one (`details.snapshot_save`) and the others sync on their own, so emulators reading different files don't share progress.
    When `details.snapshot_save` is null the game is not syncing at all, and one save has to be kept.

    To choose, compare `details.saves`: `file_name`, `device`, `size_bytes` and `last_synced`. `keep_all` is the safe choice when
    the saves belong to different emulators."""
    name = "save_choice"
    details = SaveChoice
    logs_rom_id = True

    def find(self, reads: Reads) -> list[Finding]:
        return [Finding((choice["rom_id"],), reads.games[choice["rom_id"]], SaveChoice(**choice),
                        lambda choice=choice: (choice["snapshot_save"], [(s["path"], Path(s["path"]).is_file() and file_md5(Path(s["path"])))
                                                                         for s in choice["saves"]]),
                        choice)
                for choice in self.conflicts.save_choices()]

    def offers(self, found: Finding, name: str) -> bool:
        return name != "keep_all" or found.details.snapshot_save is not None

    def targets(self, found: Finding, name: str) -> list[str | None]:
        return [save.path for save in found.details.saves] if name == "keep_save" else [None]

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        # keep_all touches no file
        return self.conflicts.change_before_deleting([save.path for save in found.details.saves]) if option == "keep_save" else None

    def what(self, found: Finding, name: str, target: str | None) -> str:
        return "settle the saves"

    @option(push_only_deleting("the other saves' copies in RomM"), degraded)
    def keep_save(self, found: Finding, target: str) -> None:
        """Keep the save at `target`; the others are backed up and removed, in the sync folder and in RomM."""
        self.conflicts.resolve_save_choice(found.source, target)

    @option()
    def keep_all(self, found: Finding, target: None) -> None:
        """Keep every save syncing as it does now; no file changes, and it isn't asked again unless the save files change."""
        self.conflicts.resolve_save_choice(found.source, None)


def snapshot_game(conflicts, found: Finding) -> str | None:
    return "This game syncs as RomM snapshots, so its copies can't be replaced." if conflicts.sync.store.channel(found.details.rom_id) else None


class ReplaceRommCopies(IssueKind):
    """Not a problem waiting for a decision: a way to make RomM hold exactly what the sync folder does for one game, when RomM
    has piled up copies. Files that exist only in RomM are lost from RomM (they are backed up), so tell the user how many files
    each side has: `details.romm_files` and `details.local_files`."""
    name = "replace"
    details = Replaceable
    counts = False
    listed = False
    logs_rom_id = True

    def find(self, reads: Reads) -> list[Finding]:
        rows = {}
        for row in reads.rows:
            rows.setdefault(row["rom_id"], []).append(row)
        return [Finding((rom_id,), reads.games[rom_id],
                        Replaceable(rom_id=rom_id, local_files=sum(bool(r["local_path"]) and r["status"] != "blocked" for r in game_rows),
                                    romm_files=sum(bool(r["romm_file_id"]) for r in game_rows)),
                        lambda game_rows=game_rows: sorted((r["file_name"], r["emulator"], r["local_hash"] or "", r["romm_hash"] or "") for r in game_rows), game_rows)
                for rom_id, game_rows in rows.items() if any(r["local_path"] for r in game_rows)]

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        return self.conflicts.unrecorded_change(found.source)

    def what(self, found: Finding, name: str, target: str | None) -> str:
        return "replace RomM's copies"

    @option(push_only_deleting("RomM files"), degraded, snapshot_game)
    def replace(self, found: Finding, target: None) -> str:
        """Back up and delete every save and state RomM holds for the game, then upload the sync folder's."""
        deleted, uploaded = self.conflicts.replace_romm_copies(found.details.rom_id)
        return f"Replaced {plural(deleted, 'RomM file')} with {uploaded} from the sync folder."
