"""Issues found in the sync folders: Syncthing's conflict copies, files in two folders, folder layout and leftover history."""
from datetime import datetime
from pathlib import Path

from loguru import logger

from ...library.library_classes import LibraryScanner, RetroGameServer
from ...library.library_structure import library_structure
from ...shared.cores import core_of
from ..two_way_sync import file_md5, iso
from .base import Finding, IssueKind, Reads, degraded, game_stem, listed, option, push_only
from .models import Duplicate, GameRef, LibraryNote, Orphan, SyncthingConflict

WEB_ONLY = "Finish in the web UI"


class SyncthingCopy(IssueKind):
    """Two devices changed the same file and Syncthing kept the other version as a `.sync-conflict` copy. The copy is never synced
    to RomM on its own.

    To choose, compare `details` (the copy) with `details.original` (the current file): `hash`, `size_bytes` and `last_synced`
    (holds the content last synced with RomM). `details.identical` means there is nothing to choose between. `conflict_at` is when
    Syncthing made the copy. Don't rank them by `modified_at`: a device can report a stale one for a file it just wrote."""
    name = "syncthing_conflict"
    details = SyncthingConflict
    walks = True

    def find(self, reads: Reads) -> list[Finding]:
        """Each conflict copy with what can be trusted about it: when Syncthing made it (from its name), size and md5, and whether
        it or the current file holds the content last synced with RomM."""
        device_names = self.engine.resolver.device_names if self.engine.resolver else {}
        rows = {row["local_path"]: row for row in reads.library if row["local_path"]}
        games = reads.games
        position = {rom_id: index for index, rom_id in enumerate(games)}
        tracked = sorted(reads.rows, key=lambda row: position[row["rom_id"]])  # of two games with a name, the later one takes it
        by_file = {row["file_name"]: games[row["rom_id"]] for row in tracked if row["local_path"]}
        by_stem = {game_stem(row["file_name"]): games[row["rom_id"]] for row in tracked}
        ambiguous = {(entry["local_platform"], entry["name"]): entry["platform_slug"] for entry in self.store.kv_get("ambiguous") or []}

        def synced_hash(original: Path) -> str | None:
            row = rows.get(str(original))
            baseline = row and self.store.baseline(*self.row_key(row))
            return baseline["local_hash"] if baseline else None

        def side(path: Path, synced: str | None) -> dict:
            md5 = file_md5(path)
            return {"path": str(path), "modified_at": iso(path.stat().st_mtime), "size_bytes": path.stat().st_size, "hash": md5,
                    "last_synced": md5 == synced}

        found = []
        for conflict, original, device in LibraryScanner.find_syncthing_conflicts(self.cfg.sync_dirs):
            if not listed(original.name):
                continue
            synced = synced_hash(original)
            stamp = LibraryScanner.SYNC_CONFLICT_PATTERN.match(conflict.name)["stamp"]
            copy = side(conflict, synced)
            current = side(original, synced)
            details = SyncthingConflict(
                **copy, identical=copy["hash"] == current["hash"], file_name=original.name, rom_id=(rows.get(str(original)) or {}).get("rom_id"),
                device=device_names.get(device, device), conflict_at=datetime.strptime(stamp, "%Y%m%d-%H%M%S").isoformat(), original=current)
            stem, folder = game_stem(original.name), conflict.parent.name
            game = by_file.get(original.name) or by_stem.get(stem) or GameRef(rom_id=None, name=stem, platform_slug=ambiguous.get((folder, stem)),
                                                                              folder=folder)
            compared = (copy["path"], copy["hash"], current["path"], current["hash"])
            found.append(Finding((copy["path"],), game, details, lambda compared=compared: compared, original))
        return found

    def what(self, found: Finding, name: str, target: str | None) -> str:
        return f"resolve {Path(found.details.path).name}"

    def _keep(self, found: Finding, keep: str) -> None:
        self.conflicts.resolve_syncthing_conflict(Path(found.details.path), found.source, keep)

    @option(push_only, degraded)
    def keep_original(self, found: Finding, target: None) -> None:
        """Keep the current file; the conflict copy moves to the backup folder."""
        self._keep(found, "original")

    @option(push_only, degraded)
    def keep_conflict(self, found: Finding, target: None) -> None:
        """Back up the current file, then replace it with the conflict copy."""
        self._keep(found, "conflict")


class DuplicateFile(IssueKind):
    """One file name in two folders. With `details.cross` false it is in a platform folder and in one of its core folders, and only
    the newest copy syncs. With `cross` true two folders of one RomM platform hold different content, and the game is not syncing
    until one is kept.

    To choose, compare `details.copies`: `folder`, `size_bytes` and `modified_at` (a hint only, devices can report stale times).
    There is one `keep_copy` action per copy; its `target` is that copy's `path`."""
    name = "duplicate"
    details = Duplicate
    walks = True

    def find(self, reads: Reads) -> list[Finding]:
        rom_ids = {row["local_path"]: row["rom_id"] for row in reads.library if row["local_path"]}
        nested = [d | {"rom_id": next((rom_ids[p] for p in d["paths"] if p in rom_ids), None), "cross": False}
                  for d in LibraryScanner.find_flat_core_duplicates(self.cfg.sync_dirs)]
        twins = [d | {"paths": paths, "cross": True} for d in self.store.kv_get("held_twins") or []
                 if len(paths := [p for p in d["paths"] if Path(p).is_file()]) > 1 and len({file_md5(Path(p)) for p in paths}) > 1]

        def folder(path: str, cross: bool) -> str:
            parent = Path(path).parent
            return next((parent.relative_to(root).parts[0] for root in self.cfg.sync_dirs if cross and parent.is_relative_to(root)), parent.name)

        found = []
        for duplicate in (d for d in nested + twins if listed(d["file_name"])):
            paths = duplicate["paths"]
            details = Duplicate(**duplicate, copies=[{"path": p, "folder": folder(p, duplicate["cross"]), "modified_at": iso(Path(p).stat().st_mtime),
                                                      "size_bytes": Path(p).stat().st_size} for p in paths])
            key = ((duplicate["rom_id"], duplicate["file_name"], core_of(Path(paths[0]), folder(paths[0], True))) if duplicate["cross"]
                   else (str(min(map(Path, paths), key=lambda path: len(path.parts)).parent), duplicate["file_name"]))
            game = reads.games.get(duplicate["rom_id"]) or GameRef(rom_id=None, name=game_stem(duplicate["file_name"]), platform_slug=None,
                                                             folder=duplicate["platform"])
            compared = [(p, file_md5(Path(p))) for p in paths]
            found.append(Finding(key, game, details, lambda compared=compared: compared))
        return found

    def targets(self, found: Finding, name: str) -> list[str]:
        return found.details.paths

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        return self.conflicts.change_before_deleting(found.details.paths)

    def what(self, found: Finding, name: str, target: str) -> str:
        return f"resolve {Path(target).name}"

    def needs_sync(self, found: Finding) -> bool:
        return found.details.cross  # the game was held; nothing else syncs the kept copy until its files change

    @option(push_only, degraded)
    def keep_copy(self, found: Finding, target: str) -> None:
        """Keep the copy at `target`; the others are backed up and deleted, in the sync folder and in RomM."""
        self.conflicts.resolve_library_duplicate(Path(target), [Path(p) for p in found.details.paths if p != target])


class LibraryLayout(IssueKind):
    """The sync folders differ from the layout that device setup expects; `details.note` says how. Nothing is lost by leaving it,
    but the files it names may not sync, or not reach every device.

    Moving and merging files takes several previewed steps in the web UI. A note about folders that feed one RomM platform can be
    dismissed."""
    name = "library_structure"
    details = LibraryNote
    counts = False
    walks = True

    def find(self, reads: Reads) -> list[Finding]:
        dismissed = self.store.kv_get("dismissed_warnings") or []
        notes = library_structure(self.cfg.sync_roots, RetroGameServer._load_platform_mapping(), self.store.folder_platforms())
        return [Finding((note["kind"], note["platform"], note.get("folders")),
                        GameRef(rom_id=None, name=note["platform"], platform_slug=None, folder=note["platform"] or None),
                        LibraryNote(**note), lambda note=note: note)
                for note in notes if note.get("id") not in dismissed]

    def offers(self, found: Finding, name: str) -> bool:
        return bool({"fix": found.details.fix, "consolidate": found.details.folders, "dismiss": found.details.id}[name])

    @option(push_only, degraded, web_only=WEB_ONLY,
            routes=("/api/library-structure/preview", "/api/library-structure/fix", "/api/library-structure/delete"))
    def fix(self, found: Finding, target: None) -> None:
        """Move the platform folder's files into one layout, after a preview."""

    @option(push_only, degraded, web_only=WEB_ONLY,
            routes=("/api/library-structure/consolidate/preview", "/api/library-structure/consolidate"))
    def consolidate(self, found: Finding, target: None) -> None:
        """Merge the folders that feed one RomM platform into one of them, after a preview."""

    @option()
    def dismiss(self, found: Finding, target: None) -> None:
        """Hide the note until UI messages are reset."""
        self.dismiss_warning(found.details.id)

    def dismiss_warning(self, warning: str) -> None:
        self.store.kv_set("dismissed_warnings", [*(self.store.kv_get("dismissed_warnings") or []), warning])


class OrphanedHistory(IssueKind):
    """A file with sync history whose game left RomM: the ROM was removed, or re-added under a new ID. Only history is left, and no
    file is affected."""
    name = "orphan"
    details = Orphan
    counts = False

    def find(self, reads: Reads) -> list[Finding]:
        dismissed = {tuple(key) for key in self.store.kv_get("dismissed_orphans") or []}
        return [Finding(self.row_key(entry), GameRef(rom_id=None, name=game_stem(entry["file_name"]), platform_slug=None, folder=None),
                        Orphan(**entry), lambda entry=entry: self.row_key(entry))
                for entry in self.store.kv_get("orphans") or [] if listed(entry["file_name"]) and self.row_key(entry) not in dismissed]

    @option()
    def dismiss(self, found: Finding, target: None) -> None:
        """Clear it from the list. No file changes."""
        self.store.kv_set("dismissed_orphans", [*(self.store.kv_get("dismissed_orphans") or []), list(found.key)])
        logger.info(f"Cleared {found.details.file_name} from the no-longer-in-RomM list")
