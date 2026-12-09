"""Library structure fixes: move a platform's files between the platform folder and its core folders.

Saves go either way: "content" (every save loose in the platform folder) or "core" (loose saves into one core folder).
States only go "core": each loose state into the folder of the core whose header it carries, or the picked core when
its header is not one we know. A move never overwrites; a file whose target is taken stays put."""
from dataclasses import dataclass
from pathlib import Path

from .cores import normalize_core
from .library_classes import LibraryScanner
from .state_cores import fits, state_core
from .syncthing_setup import sorted_cores, sync_files

LAYOUTS = {"save": ("content", "core"), "state": ("core",)}


@dataclass
class Move:
    source: Path
    target: Path | None  # None: stays, see why
    why: str  # the detected core, or why the file stays; empty when it goes to the picked folder


def screenshot(state: Path) -> Path:
    return Path(f"{state}.png")


def conflicted(folder: Path) -> set[str]:
    """Names in the folder that have a Syncthing conflict copy waiting next to them."""
    matches = (LibraryScanner.SYNC_CONFLICT_PATTERN.match(e.name) for e in folder.iterdir())
    return {f"{m['base']}{m['ext'] or ''}" for m in matches if m}


def plan_migration(kind: str, platform_dir: Path, layout: str, core_folder: str = "") -> list[Move]:
    """Every file the fix would move, and every file it leaves, with why. `core_folder` is an existing core folder's name."""
    cores = sorted_cores(platform_dir)
    if layout not in LAYOUTS[kind] or (layout == "core" and core_folder not in cores):
        raise ValueError(f"Can't move {platform_dir.name} {kind}s to {layout} with core folder {core_folder}.")
    if layout == "content":
        candidates = [(f, platform_dir, "") for c in cores for f in sync_files(platform_dir / c)]
    elif kind == "save":
        candidates = [(f, platform_dir / core_folder, "") for f in sync_files(platform_dir)]
    else:
        candidates = []
        for f in sync_files(platform_dir):
            if f.suffix.lower() == ".png" and f.with_suffix("").exists():  # a state's screenshot moves with its state
                continue
            detected = state_core(f)
            if detected is None:
                candidates.append((f, platform_dir / core_folder, ""))
            elif folder := next((c for c in cores if fits(detected, normalize_core(c))), None):
                candidates.append((f, platform_dir / folder, f"Detected: {detected}"))
            else:
                candidates.append((f, None, f"It's a {detected} state, and there's no core folder for {detected}."))
    pending = {f for c in {source.parent for source, _, _ in candidates} for f in conflicted(c)}
    moves, taken = [], set()
    for source, folder, why in candidates:
        target = folder / source.name if folder else None
        if source.name in pending:
            target, why = None, "It has a Syncthing conflict copy. Resolve that under Needs You first."
        elif target and (target.exists() or target in taken):
            target, why = None, f"{target.relative_to(platform_dir)} already exists."
        taken.add(target)
        moves.append(Move(source, target, why))
    return moves
