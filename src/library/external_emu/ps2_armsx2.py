"""ARMSX2 (Android PCSX2 fork). Its data dir holds `memcards/*.ps2`, each a card shared by many games, and one file per game and slot
in `sstates/`. Sigil does all the card reading; each game uploads as a card holding only its saves."""
import re
import shutil
from dataclasses import dataclass, field
from functools import cached_property
from itertools import combinations
from pathlib import Path

import sigil
from loguru import logger

from src.config import METADATA_FILE_FILTERS
from src.library.games_class import SaveFile, SaveState
from .standalone_emu import SaveBlocked, StandaloneEmu, comparable_title, load_titles, modified_time, rom_titles

# `.backup` files and the older `.autosave.N` rotation don't match. `.resume` is the state written on closing a game.
STATE_FILE = re.compile(r"^([A-Z]{4}-\d{5}) \([0-9A-F]{8}\)\.(\d\d|autosave|resume)\.p2s$")
AUTO_SUFFIX = ".state.auto"
TITLES_TSV = Path(__file__).parent / "data" / "ps2_titles.tsv"


def _collect(destination: Path | None, serial: str, first_card: Path, second_card: Path) -> sigil.SigilSyncResult:
    """`serial`'s saves on the two cards as one card at `destination`, or only hashed when None. Pass one card twice to read it alone:
    an unnamed second slot reads Mcd002.ps2."""
    return sigil.collect_to(destination, sigil.result_from_id("ps2", serial), "pcsx2_standalone", "Game.iso", first_card.parent.parent,
                            options={"Slot1_Filename": first_card.name, "Slot2_Filename": second_card.name})


def _is_damaged(card: Path) -> bool:
    """For a card Sigil can't list: it collects nothing from a never formatted one, and refuses a damaged or unreadable one."""
    try:
        _collect(None, "SLUS-00000", card, card)
    except sigil.SigilError:
        return True
    return False


@dataclass(slots=True)
class Armsx2Save(SaveFile):
    """A game's saves from every card that holds some, uploaded as one card."""
    game_id: str = ""  # the serial, e.g. SLUS-21269
    suffix: str = ".ps2"
    cards: dict[Path, set[str]] = field(default_factory=dict)  # card -> names of the game's saves on it

    def prepare_upload(self, destination: Path) -> None:
        cards = list(self.cards)
        listed = " and ".join(card.name for card in cards)
        if len(cards) > 2:
            raise SaveBlocked(f"The save is on more than two memory cards ({', '.join(card.name for card in cards)}). Keep it on one or two.")
        try:
            # of two saves with one name Sigil takes the first card's without saying so
            for first, second in combinations(cards, 2):
                if self.cards[first] & self.cards[second] and \
                        _collect(None, self.game_id, first, first).identity_hash != _collect(None, self.game_id, second, second).identity_hash:
                    raise SaveBlocked(f"The save differs between {listed}. Delete the outdated one in ARMSX2.")
            _collect(destination, self.game_id, cards[0], cards[-1])
        except sigil.SigilError as error:
            raise SaveBlocked(f"The save couldn't be read from {listed} ({error}). Repair or replace the card in ARMSX2.") from error


@dataclass(slots=True)
class Armsx2State(SaveState):
    game_id: str = ""
    suffix: str = ""

    def prepare_upload(self, destination: Path) -> None:
        shutil.copyfile(self.source, destination)


class Armsx2(StandaloneEmu):
    name = "ARMSX2"
    platform = "ps2"

    def __init__(self, *args):
        super().__init__(*args)
        self.serials: set[str] = set()  # every serial found, so two sharing a title are never matched by it
        self.damaged_card = False

    @cached_property
    def titles(self) -> dict[str, str]:
        return load_titles(TITLES_TSV)

    def find_saves(self, platform_folder: Path) -> list[Armsx2Save | Armsx2State]:
        saves = [*self._card_saves(platform_folder / "memcards"), *self._states(platform_folder / "sstates")]
        self.serials |= {save.game_id for save in saves}
        return saves

    def _card_saves(self, memcards: Path) -> list[Armsx2Save]:
        games: dict[str, dict[Path, set[str]]] = {}
        for card in sorted(memcards.glob("*")):
            if card.suffix.lower() != ".ps2" or any(marker in card.name for marker in METADATA_FILE_FILTERS):
                continue
            if card.is_dir():
                logger.warning(f"Skipping '{card}': folder memory cards aren't synced.")
                continue
            try:
                listing = sigil.list_card(card)
            except sigil.SigilError as error:
                if _is_damaged(card):
                    self.damaged_card = True
                    logger.warning(f"Skipping '{card}': the memory card is damaged ({error}).")
                    self.hold(card, card.name, "This memory card is damaged, so its saves aren't synced. Replace it in ARMSX2.")
                continue
            # a corrupt save still names its game, so collecting that game refuses instead of leaving the save out
            for entry in (*listing.entries, *listing.corrupt_entries):
                if entry.owner_id:  # system saves have none
                    games.setdefault(entry.owner_id, {}).setdefault(card, set()).add(entry.name)
        return [Armsx2Save(next(iter(cards)), None, max(map(modified_time, cards)), game_id=serial, cards=cards) for serial, cards in games.items()]

    def _states(self, sstates: Path) -> list[Armsx2State]:
        newest: dict[tuple[str, str], Path] = {}  # (serial, suffix): autosave and resume, or two builds of a game, share one
        for path in sorted(sstates.glob("*.p2s"), key=modified_time):
            if match := STATE_FILE.match(path.name):
                serial, slot = match.groups()
                newest[serial, f".state{int(slot)}" if slot.isdigit() else AUTO_SUFFIX] = path
        return [Armsx2State(path, None, None, modified_time(path), game_id=serial, suffix=suffix) for (serial, suffix), path in newest.items()]

    def sources(self, save: Armsx2Save | Armsx2State) -> tuple[Path, ...]:
        return tuple(save.cards) if isinstance(save, Armsx2Save) else (save.source,)

    def shares_source(self, save: Armsx2Save | Armsx2State) -> bool:
        return isinstance(save, Armsx2Save)

    def keeps(self, staged_file: Path) -> bool:
        return self.damaged_card and staged_file.suffix == ".ps2"

    def find_rom(self, save: Armsx2Save | Armsx2State, platform_roms: list[dict]) -> dict | None:
        """The one ROM with the save's serial as its title ID, else the one ROM without a title ID that is named like the game."""
        matches = [rom for rom in platform_roms if rom.get("title_id") == save.game_id]
        title = comparable_title(self.titles.get(save.game_id, ""))
        if not matches and title and sum(comparable_title(self.titles.get(serial, "")) == title for serial in self.serials) == 1:
            matches = [rom for rom in platform_roms if not rom.get("title_id") and title in rom_titles(rom)]
        return matches[0] if len(matches) == 1 else None

    def unmatched_name(self, save: Armsx2Save | Armsx2State) -> str:
        title = self.titles.get(save.game_id, save.game_id).replace("/", "-")  # ".hack//Infection"
        return f"{title} [{save.game_id}]"
