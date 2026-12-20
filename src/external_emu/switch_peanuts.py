"""Peanuts Native (Android Switch recomp) keeps one save dir per game, named by its 16-hex title ID."""
import os
import re
import time
import unicodedata
import zipfile
from pathlib import Path
from typing import Callable

from src.content_hash import file_md5

TITLE_ID = re.compile(r"^[0-9A-Fa-f]{16}$")
ROM_TITLE_TAG = re.compile(r"\[([0-9A-Fa-f]{16})\]")
QUIET_SECONDS = 30
TITLES_TSV = Path(__file__).parent / "data" / "switch_peanuts_titles.tsv"
# Switch title IDs of a game, its updates and its DLC share the top 52 bits
BASE_ID_MASK = ~0xFFF


def game_dirs(source_dir: Path) -> list[Path]:
    return sorted(path for path in source_dir.iterdir() if path.is_dir() and TITLE_ID.match(path.name))


def zip_game(game_dir: Path, dest_zip: Path) -> None:
    """Leaves dest_zip untouched when its content (by RomM's hash) is already current."""
    temp_zip = dest_zip.with_name(dest_zip.name + ".tmp")
    with zipfile.ZipFile(temp_zip, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(game_dir.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(game_dir).as_posix())
    if dest_zip.exists() and file_md5(temp_zip) == file_md5(dest_zip):
        temp_zip.unlink()
    else:
        os.replace(temp_zip, dest_zip)


def is_settled(game_dir: Path, now: float | None = None, quiet_seconds: float = QUIET_SECONDS) -> bool:
    """False while the app may be mid-write: some file changed within the quiet window."""
    now = time.time() if now is None else now
    return all(now - path.stat().st_mtime > quiet_seconds for path in game_dir.rglob("*") if path.is_file())


def load_titles(path: Path = TITLES_TSV) -> dict[str, str]:
    lines = (line for line in path.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
    return {title_id.upper(): name for title_id, name in (line.split("\t") for line in lines)}


def _normalize(name: str) -> str:
    folded = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", folded.lower())


def _names_of(rom: dict) -> set[str]:
    """RomM's own title, and the file stem without its bracketed tags, for a ROM RomM could not identify (its name is then the file name)."""
    bare_stem = re.sub(r"[\[(][^\])]*[\])]", "", Path(rom["fs_name"]).stem)
    return {_normalize(rom["name"]), _normalize(bare_stem)}


def _is_update(rom: dict) -> bool:
    return bool(re.search(r"\[v[1-9]\d*\]|\b(update|dlc|upd)\b", rom["fs_name"], re.IGNORECASE))


def match_rom(title_id: str, titles: dict[str, str], roms: list[dict]) -> dict | None:
    """The RomM switch ROM for a title ID, the base game whenever RomM has one. Candidates are ROMs tagged with the same base ID or
    named like the game, ranked: exact-base tag, then an untagged dump that doesn't look like an update, then updates and DLC;
    the lowest id breaks ties."""
    base_id = int(title_id, 16) & BASE_ID_MASK
    name = _normalize(titles.get(title_id.upper(), ""))
    tiers = {}
    for rom in (rom for rom in roms if rom["platform_slug"] == "switch"):
        tags = [int(tag, 16) for tag in ROM_TITLE_TAG.findall(rom["fs_name"])]
        named = bool(name) and name in _names_of(rom)
        if base_id in tags:
            tiers[rom["id"]] = 0
        elif named and not tags and not _is_update(rom):
            tiers[rom["id"]] = 1
        elif named or any(tag & BASE_ID_MASK == base_id for tag in tags):
            tiers[rom["id"]] = 2
    best = min(tiers, key=lambda rom_id: (tiers[rom_id], rom_id), default=None)
    return next((rom for rom in roms if rom["id"] == best), None)


def rom_zip_name(rom: dict) -> str:
    return Path(rom["fs_name"]).stem + ".zip"


EMULATOR = "PeanutsNative"


def staged_name(game_dir: Path, roms: list[dict], titles: dict[str, str]) -> str:
    """The ROM's file stem when RomM has the game, else `<name> [<title id>]`, which stays in the unmatched list."""
    rom = match_rom(game_dir.name, titles, roms)
    return rom_zip_name(rom) if rom else f"{titles.get(game_dir.name.upper(), game_dir.name)} [{game_dir.name}].zip"


def stage_game(game_dir: Path, staging_dir: Path, roms: list[dict], titles: dict[str, str]) -> Path | None:
    """Zips a settled game dir into `staging_dir`/switch/PeanutsNative as an ordinary save of the Switch platform folder."""
    if not is_settled(game_dir):
        return None
    core_dir = staging_dir / "switch" / EMULATOR
    core_dir.mkdir(parents=True, exist_ok=True)
    staged_zip = core_dir / staged_name(game_dir, roms, titles)
    zip_game(game_dir, staged_zip)
    return staged_zip


def is_switch_folder(name: str, get_romm_platform: Callable[[str], str | None]) -> bool:
    return (get_romm_platform(name) or name) == "switch"


def stage(external_dir: Path, staging_dir: Path, roms: list[dict], titles: dict[str, str], get_romm_platform: Callable[[str], str | None]) -> list[Path]:
    """Stages every settled game under the external dir's switch platform folders and deletes staged zips no game dir names any more
    (a game that has since matched a ROM, or been removed)."""
    switch_folders = sorted(path for path in external_dir.iterdir() if path.is_dir() and is_switch_folder(path.name, get_romm_platform))
    # a title ID in several switch folders is staged once: the first folder in sorted order wins
    games = list({game.name: game for folder in reversed(switch_folders) for game in game_dirs(folder)}.values())
    expected = {staged_name(game_dir, roms, titles) for game_dir in games}
    for stale in (path for path in (staging_dir / "switch" / EMULATOR).glob("*.zip") if path.name not in expected):
        stale.unlink()
    return [path for game_dir in games if (path := stage_game(game_dir, staging_dir, roms, titles))]
