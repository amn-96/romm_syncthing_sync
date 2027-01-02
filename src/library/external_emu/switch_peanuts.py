"""Peanuts Native (Android Switch recomp) keeps a game's saves in folders named by its 16-hex title ID: `<id>` and `<id>_device`."""
import re
import shutil
import tempfile
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

import sigil

from src.library.games_class import SaveFile
from .standalone_emu import StandaloneEmu, comparable_title, load_titles, modified_time, rom_titles

SAVE_FOLDER = re.compile(r"^([0-9A-Fa-f]{16})(_device)?$")
ROM_TITLE_ID_TAG = re.compile(r"\[([0-9A-Fa-f]{16})\]")
ROM_UPDATE_MARKER = re.compile(r"\[v[1-9]\d*\]|\b(update|dlc|upd)\b", re.IGNORECASE)
# Switch title IDs of a game, its updates and its DLC share the top 52 bits
BASE_ID_MASK = ~0xFFF
TITLES_TSV = Path(__file__).parent / "data" / "switch_peanuts_titles.tsv"


@dataclass(slots=True)
class PeanutsSave(SaveFile):
    """A game's save folders, uploaded as one zip in Sigil's layout."""
    game_id: str = ""  # the 16-hex title ID
    suffix: str = ".zip"
    folders: tuple[Path, ...] = ()

    def prepare_upload(self, destination: Path) -> None:
        game = sigil.result_from_id("switch", self.game_id)
        # Sigil only reads Peanuts saves from under `saves/`
        with tempfile.TemporaryDirectory() as app_dir:
            for folder in self.folders:
                shutil.copytree(folder, Path(app_dir) / "saves" / (game.save_id + (SAVE_FOLDER.match(folder.name)[2] or "")))
            sigil.collect_to(destination, game, "peanuts", destination.name, app_dir)


class PeanutsNative(StandaloneEmu):
    name = "PeanutsNative"
    platform = "switch"

    @cached_property
    def titles(self) -> dict[str, str]:
        return load_titles(TITLES_TSV)

    def find_saves(self, platform_folder: Path) -> list[PeanutsSave]:
        games: dict[str, list[Path]] = {}
        for path in sorted(platform_folder.iterdir()):
            match = SAVE_FOLDER.match(path.name)
            if match and any(file.is_file() for file in path.rglob("*")):
                games.setdefault(match[1], []).append(path)
        return [PeanutsSave(folders[0], None, max(map(modified_time, folders)), game_id=game_id, folders=tuple(folders))
                for game_id, folders in games.items()]

    def sources(self, save: PeanutsSave) -> tuple[Path, ...]:
        return save.folders

    def find_rom(self, save: PeanutsSave, platform_roms: list[dict]) -> dict | None:
        """The base game whenever RomM has one. Candidates are ROMs tagged with the same base ID or named like the game, ranked:
        exact-base tag, then an untagged dump that doesn't look like an update, then updates and DLC; the lowest id breaks ties."""
        base_id = int(save.game_id, 16) & BASE_ID_MASK
        title = comparable_title(self.titles.get(save.game_id.upper(), ""))
        ranked = []
        for rom in platform_roms:
            tagged_ids = [int(tag, 16) for tag in ROM_TITLE_ID_TAG.findall(rom["fs_name"])]
            named = bool(title) and title in rom_titles(rom)
            if base_id in tagged_ids:
                ranked.append((0, rom["id"], rom))
            elif named and not tagged_ids and not ROM_UPDATE_MARKER.search(rom["fs_name"]):
                ranked.append((1, rom["id"], rom))
            elif named or any(tagged_id & BASE_ID_MASK == base_id for tagged_id in tagged_ids):
                ranked.append((2, rom["id"], rom))
        return min(ranked, key=lambda candidate: candidate[:2])[2] if ranked else None

    def unmatched_name(self, save: PeanutsSave) -> str:
        return f"{self.titles.get(save.game_id.upper(), save.game_id)} [{save.game_id}]"
