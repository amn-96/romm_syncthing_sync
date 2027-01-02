"""Shapes of the issues, and of each kind's details. Dump details with exclude_unset: clients get exactly the keys detection set."""
from typing import Literal

from pydantic import BaseModel, Field, SerializeAsAny

# most serious first: a game's status is the worst of its files'
FILE_STATUSES = ("conflict", "differs", "blocked", "synced")
FileStatus = Literal[FILE_STATUSES]
Kind = Literal["save", "state"]


# region tracked files
class Copy(BaseModel):
    modified_at: str | None
    device: str = Field(description="Syncthing device that last changed the file, or RomM")
    size_bytes: int | None
    hash: str | None = Field(description="md5 of the file's bytes")


class RommCopy(Copy):
    id: int = Field(description="RomM save or state ID")
    snapshot_id: int | None = Field(description="The RomM snapshot that holds this copy; null for a save or state synced on its own")


class TrackedFile(BaseModel):
    kind: Kind
    file_name: str
    emulator: str
    core: str | None
    status: FileStatus
    note: str | None = Field(description="Why the file was not downloaded")
    last_synced: str | None
    screenshot: bool = Field(description="A state with a screenshot at /api/games/{rom_id}/screenshot")
    add_local: dict[str, str | None] | bool = Field(description="For a RomM file not downloaded: layout -> reason it is unavailable (null when free)")
    local: Copy | None = Field(description="The sync-folder copy")
    romm: RommCopy | None = Field(description="RomM's copy")


class Baseline(BaseModel):
    local_hash: str | None
    romm_hash: str | None


class OpenFile(TrackedFile):
    baseline: Baseline | bool | None = Field(description="For a conflict, what each side held at the last sync, which shows which side changed since")
# endregion


class SyncthingOriginal(BaseModel):
    path: str
    modified_at: str = Field(description="File mtime as the device reported it; can be stale, so not a measure of which copy is newer")
    size_bytes: int
    hash: str = Field(description="md5 of the file")
    last_synced: bool = Field(description="Holds the content last synced with RomM")


class SyncthingConflict(BaseModel):
    path: str = Field(description="Full path of the .sync-conflict copy")
    file_name: str = Field(description="Name of the file it conflicts with")
    rom_id: int | None = Field(description="Game the original belongs to, null for a file the sync does not track")
    device: str | None = Field(description="Syncthing device whose version became the conflict copy")
    conflict_at: str = Field(description="When Syncthing made the conflict copy, from its file name")
    modified_at: str = Field(description="File mtime as the device reported it; can be stale")
    size_bytes: int
    hash: str = Field(description="md5 of the copy")
    last_synced: bool = Field(description="Holds the content last synced with RomM")
    identical: bool = Field(description="Same content as the current file, so there is nothing to choose between")
    original: SyncthingOriginal = Field(description="The current file at the original path")


class SnapshotCounts(BaseModel):
    saves: int
    states: int


class RommSnapshot(SnapshotCounts):
    created_at: str


class SnapshotConflictDetails(BaseModel):
    rom_id: int
    sync_folder: SnapshotCounts
    romm: RommSnapshot | None = Field(description="RomM's current snapshot; null while RomM can't be reached")
    extra: list[str] = Field(description="Sync-folder files RomM's snapshot lacks")


class DuplicateCopy(BaseModel):
    path: str
    folder: str
    modified_at: str
    size_bytes: int


class Duplicate(BaseModel):
    file_name: str
    platform: str
    rom_id: int | None
    cross: bool = Field(description="The copies are in two folders of one platform and differ, so the game is not syncing; "
                                    "otherwise in a platform folder and its core folder")
    folders: list[str] = []
    paths: list[str]
    copies: list[DuplicateCopy]


class SaveOption(BaseModel):
    file_name: str
    path: str
    last_synced: str | None
    size_bytes: int | None
    device: str | None


class SaveChoice(BaseModel):
    rom_id: int
    platform_id: int
    snapshot_save: str | None = Field(description="The save the snapshot holds; null when unknown, and then the game is not syncing")
    saves: list[SaveOption]


class RomCandidate(BaseModel):
    id: int = Field(description="RomM ROM ID")
    fs_name: str
    name: str | None


class Ambiguous(BaseModel):
    local_platform: str = Field(description="Platform folder in the sync folder")
    name: str
    platform_slug: str
    platform_name: str | None
    cover: str | None
    roms: list[RomCandidate] = Field(description="The RomM games the local name matches")


class HeldSave(BaseModel):
    emulator: str
    folder: str
    name: str
    reason: str
    rom_id: int | None
    game_id: str | None
    suffix: str | None


class LibraryNote(BaseModel):
    kind: Kind | Literal[""] = Field(description='"" for the whole library')
    platform: str
    note: str
    folders: list[str] = Field([], description="Platform folders that feed one RomM platform")
    slug: str = ""
    id: str = ""
    fix: bool = Field(False, description="The web UI can move the files")
    cores: list[str] = []


class Orphan(BaseModel):
    rom_id: int
    kind: Kind
    file_name: str
    emulator: str
    last_ts: str


class Replaceable(BaseModel):
    rom_id: int
    local_files: int = Field(description="Saves and states in the sync folder, which are uploaded")
    romm_files: int = Field(description="Tracked saves and states in RomM, which are deleted")


class GameRef(BaseModel):
    rom_id: int | None = Field(description="RomM ROM ID; null when no tracked game owns the issue")
    name: str
    platform_slug: str | None
    folder: str | None = Field(description="Platform folder in the sync folder; for an issue no tracked game owns, the folder its file is in")
    ids: dict[str, str | int] = Field({}, description="The ROM's identifiers in RomM; each is also a filter")


class ResolveBody(BaseModel):
    id: str = Field(description="The issue's id")
    version: str = Field(description="The issue's version, so a change since it was listed is refused")
    option: str
    target: str | None = Field(None, description="Which file, where one option repeats per file", exclude_if=lambda target: target is None)


class Action(BaseModel):
    option: str
    target: str | None = Field(description="Which file, where one option repeats per file")
    unavailable: str | None = Field(description="Why this would be refused now; null when it can be taken")
    web_only: str | None = Field(description="Set for a fix with several steps, which only the web UI can do")
    body: ResolveBody = Field(description="POST to /api/issues/resolve to take this action")


class Issue(BaseModel):
    id: str
    kind: str
    version: str = Field(description="Changes when what there is to compare changes")
    counts: bool = Field(description="In the Needs You number")
    game: GameRef
    details: SerializeAsAny[BaseModel]
    actions: list[Action] = Field(description="The ways to settle it; empty when it has to be fixed outside the app")
