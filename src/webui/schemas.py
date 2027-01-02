"""Request and response models: they validate input and are what /docs shows."""
from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, create_model

from ..library.romm_api_func import ROM_IDS
from ..sync.issues import KINDS, IssueKind
from ..sync.issues.models import FILE_STATUSES, Action, FileStatus, Issue, Kind, SyncthingConflict, TrackedFile

LISTED_KINDS = tuple(kind.name for kind in KINDS if kind.listed)
COUNTED_KINDS = tuple(kind.name for kind in KINDS if kind.counts)


def kind_issue(kind: type[IssueKind]) -> type[Issue]:
    """One kind's issue, so /openapi.json says what its details hold and which options it has."""
    if kind.options:
        action = create_model(f"{kind.__name__}Action", __base__=Action, option=(Literal[tuple(kind.options)], ...))
        actions = (list[action], Field(description=" ".join(f"{name}: {' '.join(option.doc.split())}" for name, option in kind.options.items())))
    else:
        actions = (list[Action], Field(max_length=0, description="No option: it has to be fixed outside the app"))
    return create_model(f"{kind.__name__}Issue", __base__=Issue, __doc__=kind.__doc__, kind=(Literal[kind.name], ...),
                        details=(kind.details, ...), actions=actions)


ISSUE_MODELS = {kind.name: kind_issue(kind) for kind in KINDS}
AnyIssue = Annotated[Union[tuple(ISSUE_MODELS[name] for name in LISTED_KINDS)], Field(discriminator="kind")]


# region requests
ROM_ID_MEANING = "The ROM's identifier in RomM, under RomM's name; a hash is of the ROM file, not of a save"


class GameFilter(create_model("RomIds", **{name: (kind | None, Field(None, description=ROM_ID_MEANING)) for name, kind in ROM_IDS.items()})):
    """Which games to list; every filter given has to match. An unknown filter is refused, because ignoring it would list everything."""
    model_config = ConfigDict(extra="forbid")

    rom_id: int | None = Field(None, description="RomM ROM ID; use it whenever you know it")
    platform: str | None = Field(None, description="RomM platform slug")
    q: str | None = Field(None, description="Part of the game's name")

    def matches(self, rom_id: int | None, name: str, platform_slug: str | None, ids: dict) -> bool:
        wanted = {column: value for column in ROM_IDS if (value := getattr(self, column)) is not None}
        return (self.rom_id in (None, rom_id) and self.platform in (None, platform_slug) and (self.q or "").lower() in name.lower()
                and all(ids.get(column) is not None and str(ids[column]).lower() == str(value).lower() for column, value in wanted.items()))


class GamesQuery(GameFilter):
    status: FileStatus | None = Field(None, description=f"Games with at least one file in this status: {', '.join(FILE_STATUSES)}")
    syncthing_conflicts: bool = Field(False, description="Only games with Syncthing conflict copies")


class IssuesQuery(GameFilter):
    kind: Literal[LISTED_KINDS] | None = Field(None, description="One kind of issue")
    file_name: str | None = Field(None, description="Exact name of a file the issue is about")


class LayoutFixRequest(BaseModel):
    kind: Kind
    platform: str = Field(description="Platform folder name under the saves or states root")
    layout: Literal["content", "core"] = Field(description="content: every file loose in the platform folder; core: loose files into core folders")
    core_folder: str = Field("", description="Existing core folder for loose saves, or for states whose core can't be read from the file")


class LayoutDeleteRequest(LayoutFixRequest):
    source: str = Field(description="File to delete, as /api/library-structure/preview lists it in moves[].source")


class DeviceAccess(BaseModel):
    url: str = Field("", description="The device's own Syncthing")
    api_key: str = Field("", description="Blank: the key saved for this device and URL")


class ConsolidateRequest(BaseModel):
    slug: str = Field(description="`details.slug` of a library_structure issue")
    keep: str = Field(description="Platform folder to keep, one of that note's folders; the others are merged into it")
    devices: dict[str, DeviceAccess] = Field({}, description="Device id -> access, for every device on a share the merge has to move")
# endregion


# region responses
class Game(BaseModel):
    rom_id: int
    name: str
    platform_slug: str
    platform_name: str
    fs_folder: str = Field(description="Platform folder in the sync folder")
    cover: str | None
    sha1: str | None = Field(description="SHA-1 of the ROM file in RomM")
    files: list[TrackedFile]
    syncthing_conflicts: list[SyncthingConflict] = Field(description="Syncthing conflict copies of this game's files, separate from file status")


class GameDetail(Game):
    replace: ISSUE_MODELS["replace"] | None = Field(description="The on-demand `replace` action; null when the sync folder holds nothing")


class GameSummary(BaseModel):
    rom_id: int
    name: str
    platform: str = Field(description="RomM platform slug")
    status: FileStatus = Field(description="The most serious status among the game's files")
    files: dict[str, int] = Field(description="File count per status, statuses with no files left out")
    syncthing_conflicts: int = Field(description="Syncthing conflict copies of this game's files; `status` does not include them")


class LastSync(BaseModel):
    started_at: str
    finished_at: str | None
    trigger: str | None
    checked: int | None
    errors: int | None


class StatusSummary(BaseModel):
    sync_version: str
    sync_mode: str
    push_only: bool
    degraded: str | None = Field(description="Why syncing is halted, if it is")
    last_sync: LastSync | None
    games: int = Field(description="Tracked games")
    files: dict[str, int] = Field(description="File count per status")
    syncthing_conflicts: int
    issues: dict[str, int] = Field(description=f"Open issues per kind, kinds with none left out. The page's Needs You number adds up "
                                               f"{', '.join(COUNTED_KINDS)}; the other kinds are notes")
    unmatched_games: int = Field(description="Local games with no RomM match")
    ambiguous_games: int = Field(description="Local games matching more than one RomM ROM")
    links: dict[str, str] = Field(description="For each non-zero count above, the route that lists those items")


class Route(BaseModel):
    method: str
    path: str
    summary: str


class HistoryEvent(BaseModel):
    id: int
    ts: str
    rom_id: int
    kind: Kind
    file_name: str
    emulator: str
    action: str = Field(description="push, pull, match, conflict, resolve_local, resolve_romm, romm_echo, delete_romm, ...")
    local_hash: str | None
    local_mtime: str | None
    romm_id: int | None
    romm_hash: str | None
    romm_updated_at: str | None
    device: str | None
    backup_path: str | None
    success: int
    error: str | None


class RommStatus(BaseModel):
    version: str | None = None
    outdated: bool | None = Field(None, description="`version` is older than RomM 5.5")
    error: str | None = Field(None, description="Why RomM could not be reached")


class UpdateStatus(BaseModel):
    latest: str | None = Field(None, description="Newest published image version; absent when ghcr.io could not be reached")
    newer: bool = Field(False, description="`latest` is newer than the running version")
    release_url: str | None = None


class Progress(BaseModel):
    phase: str
    done: int
    total: int


class Ok(BaseModel):
    ok: bool


class Message(BaseModel):
    message: str


class ErrorDetail(BaseModel):
    detail: str
# endregion


ERROR_MEANINGS = {400: "Missing Syncthing credentials or devices", 502: "Syncthing unreachable or refused the change", 404: "No such file, game or conflict", 409: "Push-only mode, or the destination is taken",
                  500: "RomM or the disk failed; the detail says which"}


def errors(*codes: int) -> dict:
    """OpenAPI `responses` for a route's error codes; FastAPI documents 422 (invalid input) on its own."""
    return {code: {"model": ErrorDetail, "description": ERROR_MEANINGS[code]} for code in codes}
