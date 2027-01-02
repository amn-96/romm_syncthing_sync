"""Emulators whose saves don't follow the sync folders' layout."""
import os
import re
import unicodedata
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from loguru import logger

from src.config import Config
from src.library.games_class import SaveFile, SaveState, state_slot
from src.shared.content_hash import file_md5
from src.shared.cores import core_of

ROM_BRACKETED_TAG = re.compile(r"[\[(][^\])]*[\])]")


class SaveBlocked(Exception):
    """Raised by `prepare_upload` when the save can't be built safely; the message says why. Whatever was staged before stays."""


def comparable_title(title: str) -> str:
    folded = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", folded.lower())


def load_titles(path: Path) -> dict[str, str]:
    """A bundled `<game id>\t<title>` list."""
    lines = (line for line in path.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
    return {game_id.upper(): title for game_id, title in (line.split("\t") for line in lines)}


def rom_titles(rom: dict) -> set[str]:
    """RomM's own title, and the file stem without its bracketed tags, for a ROM RomM could not identify (its name is then the file name)."""
    bare_stem = ROM_BRACKETED_TAG.sub("", Path(rom["fs_name"]).stem)
    return {comparable_title(rom["name"]), comparable_title(bare_stem)}


def modified_time(source: Path) -> datetime:
    """When the emulator last wrote `source`: the newest file in it, for a folder."""
    newest = max((path.stat().st_mtime for path in source.rglob("*") if path.is_file()), default=source.stat().st_mtime)
    return datetime.fromtimestamp(newest, tz=timezone.utc)


class StandaloneEmu(ABC):
    """An emulator that keeps its saves under EXTERNAL_EMU_DIR/<platform folder>. Each save becomes one file staged in
    <staging>/<platform>/<name>/, which then syncs like any other save or state.

    See docs/STANDALONE_EMULATOR_SUPPORT.md for adding one."""
    name: str  # the staged core folder, and the emulator tag in RomM
    platform: str  # RomM platform slug

    def __init__(self, app_cfg: Config, get_romm_platform: Callable[[str], str | None]):
        self.external_dir = app_cfg.EXTERNAL_EMU_DIR
        self.core_dir = app_cfg.external_staging_dir / self.platform / self.name
        self.get_romm_platform = get_romm_platform
        self.held: list[dict] = []  # what this pass couldn't sync, shown under Needs you

    @abstractmethod
    def find_saves(self, platform_folder: Path) -> list[SaveFile | SaveState]:
        """Every save and state in `platform_folder`, as subclasses with `source`, `game_id`, `suffix` and `prepare_upload(destination)`."""

    @abstractmethod
    def find_rom(self, save: SaveFile | SaveState, platform_roms: list[dict]) -> dict | None:
        """The RomM ROM this save belongs to."""

    def sources(self, save: SaveFile | SaveState) -> tuple[Path, ...]:
        """What the save is built from; a change inside any of these restages it."""
        return (save.source,)

    def shares_source(self, save: SaveFile | SaveState) -> bool:
        """Whether `sources` also hold other saves, so their modified time doesn't say when this one changed."""
        return False

    def unmatched_name(self, save: SaveFile | SaveState) -> str:
        return save.game_id

    def keeps(self, staged_file: Path) -> bool:
        """Whether a staged file that nothing produced this pass must stay, because its source couldn't be read."""
        return False

    def hold(self, source: Path, name: str, reason: str, rom: dict | None = None, save: SaveFile | SaveState | None = None) -> None:
        self.held.append({"emulator": self.name, "folder": str(source.parent.relative_to(self.external_dir)), "name": name, "reason": reason,
                          "rom_id": rom and rom["id"], "game_id": save and save.game_id, "suffix": save and save.suffix})

    def stage_all(self, roms: list[dict]) -> list[tuple[SaveFile | SaveState, dict | None]]:
        """Stages every save with its ROM, and deletes staged files nothing produces any more (its game has since matched a ROM, or it was removed)."""
        # a save in several platform folders is staged once: the first folder in sorted order wins
        saves = {(save.game_id, save.suffix): save for folder in reversed(self._platform_folders()) for save in self.find_saves(folder)}
        staged = [pair for save in saves.values() if (pair := self._stage(save, roms))]
        for stale in set(self.core_dir.glob("*")) - {save.path for save, _ in staged}:
            if not self.keeps(stale):
                stale.unlink()
        return staged

    def stage_changed(self, changed_paths: list[Path], roms: list[dict], held: list[dict]) -> list[tuple[SaveFile | SaveState, dict | None]]:
        """Stages the saves built from any changed path, each with its ROM, and retries the `held` ones: what fixes them may be a change
        outside their sources, like deleting the second copy of a save."""
        retried = {(entry["game_id"], entry["suffix"]) for entry in held if entry["emulator"] == self.name}
        return [pair for folder in self._platform_folders() for save in self.find_saves(folder)
                if ((save.game_id, save.suffix) in retried or any(path.is_relative_to(source) for path in changed_paths for source in self.sources(save)))
                and (pair := self._stage(save, roms))]

    def _platform_folders(self) -> list[Path]:
        return sorted(path for path in self.external_dir.iterdir()
                      if path.is_dir() and (self.get_romm_platform(path.name) or path.name) == self.platform)

    def _stage(self, save: SaveFile | SaveState, roms: list[dict]) -> tuple[SaveFile | SaveState, dict | None] | None:
        """Builds the file to upload, named after the ROM's file stem when RomM has the game, and points `save.path` at it. A staged file
        whose content (by RomM's hash) is current is left in place. It takes the emulator's modified time, except that a current
        save from a shared source keeps the time it had.
        None for a blocked save that was never staged."""
        rom = self.find_rom(save, [rom for rom in roms if rom["platform_slug"] == self.platform])
        stem = Path(rom["fs_name"]).stem if rom else self.unmatched_name(save)
        save.path = self.core_dir / (stem + save.suffix)
        partial_file = save.path.with_name(save.path.name + ".tmp")
        self.core_dir.mkdir(parents=True, exist_ok=True)
        try:
            save.prepare_upload(partial_file)
        except SaveBlocked as reason:
            logger.warning(f"Not syncing the save for {stem}. {reason}")
            self.hold(save.source, rom["name"] if rom else stem, str(reason), rom, save)
            if not save.path.exists():
                return None
            save.modified_at = modified_time(save.path)
        else:
            if save.path.exists() and file_md5(partial_file) == file_md5(save.path):
                partial_file.unlink()
                if self.shares_source(save):
                    save.modified_at = modified_time(save.path)
            else:
                os.replace(partial_file, save.path)
        os.utime(save.path, (save.modified_at.timestamp(), save.modified_at.timestamp()))
        save.emulator = core_of(save.path, self.platform)
        save.platform_id = rom and rom["platform_id"]
        if isinstance(save, SaveState):
            save.slot = state_slot(save.path.name)
        return save, rom
