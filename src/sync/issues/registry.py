"""Every issue in one list, and the one way to settle them."""
import hashlib
import json
import time
from collections.abc import Callable
from contextlib import contextmanager

import requests
from loguru import logger

from ...shared.text import plural
from ..conflict_resolution import ConflictResolution
from ..sync_orchestrator import SYNC_LOCK
from .base import Changed, Failed, Finding, Gone, IssueKind, Reads, Refused, Unsynced
from .files import AmbiguousName, Blocked, Conflict, Differs, UnreadSave
from .folders import DuplicateFile, LibraryLayout, OrphanedHistory, SyncthingCopy
from .games import MovedChannel, ReplaceRommCopies, SeveralSaves
from .models import Action, Issue, ResolveBody

CACHE_SECONDS = 5
KINDS: tuple[type[IssueKind], ...] = (Conflict, Differs, Blocked, SyncthingCopy, MovedChannel, DuplicateFile, SeveralSaves, AmbiguousName,
                                      UnreadSave, LibraryLayout, OrphanedHistory, ReplaceRommCopies)


def digest(value: object) -> str:
    return hashlib.sha1(json.dumps(value).encode()).hexdigest()[:12]


def issue_id(kind: str, key: tuple) -> str:
    return f"{kind}:{digest(key)}"


class IssueRegistry:
    def __init__(self, conflicts: ConflictResolution, full_sync: Callable):
        self.conflicts, self.full_sync = conflicts, full_sync
        self.kinds = {kind.name: kind(conflicts) for kind in KINDS}
        self.cache: dict[str, tuple[float, object]] = {}

    def cached(self, name: str, compute: Callable):
        """`compute()`, reused for CACHE_SECONDS. Anything that changes files clears the cache."""
        entry = self.cache.get(name)
        if entry is None or time.monotonic() - entry[0] > CACHE_SECONDS:
            entry = self.cache[name] = (time.monotonic(), compute())
        return entry[1]

    def reads(self) -> Reads:
        return Reads(self.conflicts.sync.store)

    def findings(self, kind: str, reads: Reads | None = None) -> list[Finding]:
        found, reads = self.kinds[kind], reads or self.reads()
        return self.cached(kind, lambda: found.find(reads)) if found.walks else found.find(reads)

    def issues(self, kind: str | None = None, rom_id: int | None = None, reads: Reads | None = None) -> list[Issue]:
        """The general list, or one kind's issues, for one game when `rom_id` is given. The replace kind has to be asked for."""
        reads = reads or self.reads()
        names = [kind] if kind else [name for name, listed in self.kinds.items() if listed.listed]
        return [self._issue(self.kinds[name], found, reads) for name in names for found in self.findings(name, reads)
                if rom_id is None or found.game.rom_id == rom_id]

    def counts(self, reads: Reads) -> dict[str, int]:
        """How many issues of each kind are open, leaving out kinds with none."""
        return {name: count for name, kind in self.kinds.items() if kind.listed and (count := len(self.findings(name, reads)))}

    def _actions(self, kind: IssueKind, found: Finding, identifier: str, version: str) -> list[Action]:
        actions = []
        for name, declared in kind.options.items():
            if not kind.offers(found, name):
                continue
            refusal = next(filter(None, (refuse(self.conflicts, found) for refuse in declared.refusals)), None)
            actions += [Action(option=name, target=target, unavailable=refusal or declared.web_only, web_only=declared.web_only,
                               body=ResolveBody(id=identifier, version=version, option=name, target=target))
                        for target in kind.targets(found, name)]
        return actions

    def _issue(self, kind: IssueKind, found: Finding, reads: Reads) -> Issue:
        identifier, version = issue_id(kind.name, found.key), digest(found.compared())
        game = found.game.model_copy(update={"ids": reads.rom_ids.get(str(found.game.rom_id), {})})
        return Issue(id=identifier, kind=kind.name, version=version, counts=kind.counts, game=game, details=found.details,
                     actions=self._actions(kind, found, identifier, version))

    def _checked(self, resolution: ResolveBody, seen: dict[str, dict[str, Finding]], reads: Reads) -> tuple[IssueKind, Finding, ResolveBody]:
        name = resolution.id.partition(":")[0]
        if name not in self.kinds:
            raise Gone
        kind = self.kinds[name]
        if name not in seen:
            seen[name] = {issue_id(name, found.key): found for found in kind.find(reads)}
        if not (found := seen[name].get(resolution.id)):
            raise Gone
        version = digest(found.compared())
        offered = [action for action in self._actions(kind, found, resolution.id, version) if action.option == resolution.option]
        if not offered:
            raise Refused(f"{resolution.option} isn't an option for this issue.")
        if not (action := next((a for a in offered if a.target == resolution.target), None)):
            raise Changed("That file isn't part of this issue now. Look at it again before choosing.")
        if resolution.version != version:
            raise Changed("This issue changed since it was listed. Look at it again before choosing.")
        if action.unavailable:
            raise Refused(action.unavailable)
        with self._failing(kind, found, resolution):
            if change := kind.unrecorded_change(found, resolution.option):
                raise Unsynced(f"{change} Nothing was done. Look at it again before choosing.")
        return kind, found, resolution

    @contextmanager
    def _failing(self, kind: IssueKind, found: Finding, resolution: ResolveBody):
        """Log a RomM or disk error and raise it as Failed."""
        try:
            yield
        except (OSError, RuntimeError, requests.RequestException) as error:
            what = kind.what(found, resolution.option, resolution.target)
            reason = self.conflicts.sync.failure_text(error)
            logger.error(f"Could not {what}{f' (ROM {found.game.rom_id})' if kind.logs_rom_id else ''}: {reason}")
            raise Failed(f"Couldn't {what}: {reason}")

    def _apply(self, kind: IssueKind, found: Finding, resolution: ResolveBody):
        with self._failing(kind, found, resolution):
            return getattr(kind, resolution.option)(found, resolution.target)

    def resolve(self, resolution: ResolveBody):
        """Settle one issue. Returns what the option returns."""
        return self.resolve_many([resolution])[0]

    def resolve_many(self, resolutions: list[ResolveBody]) -> list:
        """Check every one before applying any, then apply in order, stopping at the first that fails. Raises Gone, Changed,
        Refused or Failed."""
        # two choices for one duplicate, each keeping a different copy, would remove every copy
        if len({resolution.id for resolution in resolutions}) < len(resolutions):
            raise Refused("The list names one issue more than once. Nothing was changed.")
        replies, needs_sync = [], False
        try:
            with SYNC_LOCK:
                seen, reads = {}, self.reads()
                checked = [self._checked(resolution, seen, reads) for resolution in resolutions]
                for kind, found, resolution in checked:
                    try:
                        replies.append(self._apply(kind, found, resolution))
                    except (Refused, Failed) as error:
                        if len(checked) == 1:
                            raise
                        raise type(error)(f"Settled {len(replies)} of {plural(len(checked), 'issue')}, then stopped at {resolution.id}. "
                                          f"{error}") from error
                    needs_sync |= kind.needs_sync(found)
        except Unsynced:
            needs_sync = True  # so that listing again shows what is there now
            raise
        finally:
            if needs_sync:
                self.full_sync()  # takes SYNC_LOCK itself, which is not reentrant
        return replies
