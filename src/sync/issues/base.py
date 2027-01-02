"""What a kind of issue is made of: how it is found, the options that settle it, and why an option is refused."""
import re
from collections.abc import Callable
from dataclasses import dataclass
from functools import cached_property

from pydantic import BaseModel

from ...library.store import KEY, Store
from ..conflict_resolution import ConflictResolution
from .models import GameRef

PUSH_ONLY_REASON = "Push-only mode is on, so RomM copies are never written to disk."
PUSH_ONLY_FOLDERS = "Push-only mode is on, so the sync folders can't be changed."


class Gone(Exception):
    """The issue, or the file an option was to act on, is no longer there."""


class Refused(Exception):
    """The option can't be taken now; the text says why."""


class Changed(Refused):
    """What the user compared is not what is there now."""


class Unsynced(Changed):
    """A file changed after the last sync, so the list doesn't show it until the next one."""


class Failed(Exception):
    """RomM or the disk failed while an option was applied."""


def listed(file_name: str) -> bool:
    """A `.png` is a state's screenshot and travels with the state, so the UI never lists one on its own."""
    return not file_name.lower().endswith(".png")


def game_stem(name: str) -> str:
    """The name without save and state extensions, so "X.state.auto" and "X.srm" belong to the same game "X"."""
    return re.sub(r"(\.(srm|sav|sa\d|state\d*|auto|png|rtc|eep|fla|sra|mpk|dsv|bak))+$", "", name, flags=re.IGNORECASE)


class Reads:
    """What detection reads from the store, each read once however many kinds ask. One is made per request."""
    def __init__(self, store: Store):
        self.store = store

    @cached_property
    def library(self) -> list[dict]:
        return self.store.library()

    @cached_property
    def rows(self) -> list[dict]:
        return [row for row in self.library if listed(row["file_name"])]

    @cached_property
    def games(self) -> dict[int, GameRef]:
        games = {}
        for row in self.rows:
            games.setdefault(row["rom_id"], GameRef(rom_id=row["rom_id"], name=row["game_name"], platform_slug=row["platform_slug"],
                                                    folder=row["local_platform"]))
        return games

    @cached_property
    def synced_at(self) -> dict[tuple, str]:
        return self.store.last_synced()

    @cached_property
    def rom_ids(self) -> dict[str, dict]:
        return self.store.kv_get("rom_ids") or {}


@dataclass
class Finding:
    """One issue as detection saw it. `key` identifies it across passes; `compared` returns what the user weighs, so a change
    of it makes a new version. `source` is the record the options act on."""
    key: tuple
    game: GameRef
    details: BaseModel
    compared: Callable[[], object]
    source: object = None


@dataclass
class Option:
    refusals: tuple[Callable, ...]
    web_only: str | None
    routes: tuple[str, ...]
    doc: str


def option(*refusals: Callable, web_only: str | None = None, routes: tuple[str, ...] = ()):
    """Declare a method as a way to settle its kind. `refusals` are (conflicts, finding) -> reason or None, first reason wins."""
    def declare(method: Callable) -> Callable:
        if not method.__doc__:
            raise TypeError(f"{method.__qualname__} needs a docstring: it is what /llms.txt and /openapi.json say the option does")
        method.option = Option(refusals, web_only, routes, method.__doc__)
        return method
    return declare


# region refusals
def push_only(conflicts: ConflictResolution, found: Finding | None = None) -> str | None:
    return None if conflicts.sync.writable else PUSH_ONLY_REASON


def push_only_deleting(what: str) -> Callable:
    def push_only_keeps(conflicts: ConflictResolution, found: Finding) -> str | None:
        return None if conflicts.sync.writable else f"Push-only mode is on, so {what} can't be deleted."
    return push_only_keeps


def degraded(conflicts: ConflictResolution, found: Finding | None = None) -> str | None:
    return conflicts.sync.degraded
# endregion


class IssueKind:
    name: str
    details: type[BaseModel]
    counts = True  # in the Needs You number
    listed = True  # in the general list; otherwise asked for by game
    manual_only = False  # has no option: the user fixes it outside the app
    walks = False  # detection reads the sync folders, so listing reuses it for a few seconds
    logs_rom_id = False
    options: dict[str, Option]

    def __init_subclass__(cls):
        cls.options = {name: member.option for base in reversed(cls.__mro__) for name, member in vars(base).items() if hasattr(member, "option")}

    def __init__(self, conflicts: ConflictResolution):
        self.conflicts, self.engine, self.store, self.cfg = conflicts, conflicts.sync, conflicts.sync.store, conflicts.sync.cfg

    def find(self, reads: Reads) -> list[Finding]:
        raise NotImplementedError

    def offers(self, found: Finding, name: str) -> bool:
        """False for an option that does not apply to this issue."""
        return True

    def targets(self, found: Finding, name: str) -> list[str | None]:
        return [None]

    def what(self, found: Finding, name: str, target: str | None) -> str:
        """What could not be done, to finish "Couldn't ..."."""
        return f"{name.replace('_', ' ')} {self.name.replace('_', ' ')}"

    def unrecorded_change(self, found: Finding, option: str) -> str | None:
        """What changed on disk or in RomM that `compared` can't show, because it reads what the last sync recorded."""
        return None

    def needs_sync(self, found: Finding) -> bool:
        return False

    @staticmethod
    def row_key(row: dict) -> tuple:
        return tuple(row[column] for column in KEY)
