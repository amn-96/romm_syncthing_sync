"""Issues about one tracked file, or a local name RomM can't be matched to."""
from loguru import logger

from ...library.library_tree import screenshot_of
from ..conflict_resolution import LayoutUnavailable
from ..two_way_sync import TwoWaySync
from .base import Finding, IssueKind, Reads, Refused, degraded, option, push_only, push_only_deleting
from .models import Ambiguous, GameRef, HeldSave, OpenFile


def tracked_file(engine: TwoWaySync, row: dict, synced_at: dict) -> dict:
    """A `library` row as the `OpenFile` shape."""
    return {
        "kind": row["kind"], "file_name": row["file_name"], "emulator": row["emulator"], "core": row["emulator"] or None,
        "status": row["status"], "note": row["note"], "last_synced": synced_at.get(IssueKind.row_key(row)),
        "screenshot": row["kind"] == "state" and bool(row["local_path"]) and screenshot_of(row["local_path"]).exists(),
        "add_local": row["status"] == "blocked" and {
            layout: reason for layout, (_, reason) in
            engine.add_local_options(row["kind"], row["local_platform"], row["file_name"], row["emulator"]).items()},
        "local": row["local_path"] and {"modified_at": row["local_mtime"], "device": row["local_device"] or "Syncthing",
                                        "size_bytes": row["local_size"], "hash": row["local_hash"]},
        "romm": row["romm_file_id"] and {"id": row["romm_file_id"], "modified_at": row["romm_updated_at"], "device": "RomM",
                                         "size_bytes": row["romm_size"], "hash": row["romm_hash"], "snapshot_id": row["romm_snapshot_id"]},
        # what each side held at the last sync, so the UI can mark which side changed since (mtimes can't be trusted)
        "baseline": row["status"] == "conflict" and (b := engine.store.baseline(*IssueKind.row_key(row))) and
                    {"local_hash": b["local_hash"], "romm_hash": b["romm_hash"]}}


class FileIssue(IssueKind):
    """Found among the tracked files by their status, which is the kind's name."""

    details = OpenFile

    def find(self, reads: Reads) -> list[Finding]:
        return [Finding(self.row_key(row), reads.games[row["rom_id"]], OpenFile(**tracked_file(self.engine, row, reads.synced_at)),
                        lambda row=row: (row["local_path"], row["local_hash"], row["romm_hash"]), row)
                for row in reads.rows if row["status"] == self.name]

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        return self.conflicts.unrecorded_change([found.source])


def standalone_save(conflicts, found: Finding) -> str | None:
    return conflicts.standalone_save(found.source["local_path"])


class SidesDiffer(FileIssue):
    def what(self, found: Finding, name: str, target: str | None) -> str:
        return f"resolve {found.source['file_name']}"

    @option(degraded)
    def keep_local(self, found: Finding, target: None) -> None:
        """Back up RomM's copy, then upload the sync-folder file over it."""
        self.conflicts.resolve(found.source, "local")

    @option(push_only, degraded, standalone_save)
    def keep_romm(self, found: Finding, target: None) -> None:
        """Back up the sync-folder file, then overwrite it with RomM's copy, which Syncthing sends to every device."""
        self.conflicts.resolve(found.source, "romm")


class Conflict(SidesDiffer):
    """A save or state changed in the sync folder and in RomM since the last sync. In push-only mode any change in RomM is listed
    here, even when the sync-folder file did not change.

    To choose, compare `details.local` with `details.romm`: `hash`, `size_bytes`, `device` and `modified_at`. A side whose hash
    differs from `details.baseline` changed since the last sync. The newer time is only a hint, because device clocks drift and
    some Android devices report stale times. Ask where the user last played; GET /api/games/{rom_id}/history shows what happened
    before."""
    name = "conflict"


class Differs(SidesDiffer):
    """The sync folder and RomM hold different content and there is no sync history to say which is right, as on a new install.
    It is a one-time pick, after which the file syncs normally.

    To choose, compare `details.local` with `details.romm`: `size_bytes`, `device` and `modified_at`. The newer time is only a hint,
    because device clocks drift. Many can appear at once after a first sync or a history reset: still settle them one by one,
    unless the user picks one side for all."""
    name = "differs"


def taken(layout: str):
    def path_taken(conflicts, found: Finding) -> str | None:
        return found.details.add_local.get(layout)
    return path_taken


class Blocked(FileIssue):
    """A file that exists in RomM and was not downloaded; `details.note` says why: there is no folder for its core, or a different
    save already sits at its path (`details.local`, often an older RomM client upload the sync-folder copy has moved past).

    Add it to the sync folder to keep it, or delete it from RomM when the sync-folder copy supersedes it. Compare `details.local`
    and `details.romm` by `size_bytes`, `hash` and `modified_at`. Where both adds are offered, prefer the folder the game's other
    files are in."""
    name = "blocked"

    def offers(self, found: Finding, name: str) -> bool:
        return name != "add_local_core" or "core" in found.details.add_local

    def what(self, found: Finding, name: str, target: str | None) -> str:
        file_name = found.source["file_name"]
        return f"delete {file_name} from RomM" if name == "delete_romm" else f"add {file_name} to the sync folder"

    def _add(self, found: Finding, layout: str) -> None:
        try:
            self.conflicts.add_to_local(found.source, layout)
        except LayoutUnavailable as error:
            logger.warning(f"Not added {found.source['file_name']}: {error}")
            raise Refused(f"Couldn't add {found.source['file_name']} to the sync folder: {error}")

    @option(push_only, degraded, taken("content"))
    def add_local_content(self, found: Finding, target: None) -> None:
        """Download RomM's file into the platform folder. Nothing is overwritten."""
        self._add(found, "content")

    @option(push_only, degraded, taken("core"))
    def add_local_core(self, found: Finding, target: None) -> None:
        """Download RomM's file into the emulator's core folder, creating it if needed. Nothing is overwritten."""
        self._add(found, "core")

    @option(push_only_deleting("RomM files"), degraded)
    def delete_romm(self, found: Finding, target: None) -> None:
        """Back up RomM's file, then delete it from RomM. The sync folder is untouched."""
        self.conflicts.delete_from_romm(found.source)


class AmbiguousName(IssueKind):
    """A local game's name matches several RomM games (`details.roms`), so nothing of it is synced. There is no option here: remove
    or rename the extra game in RomM, then run a full sync (POST /api/actions/rebuild-library)."""
    name = "ambiguous"
    manual_only = True
    details = Ambiguous

    def find(self, reads: Reads) -> list[Finding]:
        return [Finding((entry["local_platform"], entry["name"]),
                        GameRef(rom_id=None, name=entry["name"], platform_slug=entry["platform_slug"], folder=entry["local_platform"]),
                        Ambiguous(**entry), lambda entry=entry: entry["roms"])
                for entry in self.store.kv_get("ambiguous") or []]


class UnreadSave(IssueKind):
    """A standalone emulator's save or memory card that was not synced; `details.reason` says why. There is no option here: fix
    what the reason names, and it syncs on a later pass."""
    name = "held_save"
    manual_only = True
    details = HeldSave

    def find(self, reads: Reads) -> list[Finding]:
        return [Finding((entry["emulator"], entry["folder"], entry["name"]),
                        reads.games.get(entry["rom_id"]) or GameRef(rom_id=None, name=entry["name"], platform_slug=None, folder=entry["folder"]),
                        HeldSave(**entry), lambda entry=entry: (entry["folder"], entry["reason"]))
                for entry in self.store.kv_get("held_saves") or []]
