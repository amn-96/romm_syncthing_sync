"""What is in the sync folders: platform folders, core folders and the files in them."""
import re
from pathlib import Path

from ..config import IGNORED_EXTENSIONS
from ..shared.cores import normalize_core

SYNC_CONFLICT_PATTERN = re.compile(r"^(?P<base>.+)\.sync-conflict-(?P<stamp>\d{8}-\d{6})(?:-(?P<device>[A-Z0-9]{7}))?(?P<ext>\..*)?$")
SINGLE_FOLDER_NOTE = "Saves and states share one folder, so only 1:1 sync works and states can't be matched to a core."


def screenshot_of(state: Path | str) -> Path:
    """RetroArch writes a state's screenshot beside it as `<state>.png`."""
    return Path(f"{state}.png")


def subdirs(path: Path, known: set[str] | None = None) -> list[str]:
    """Visible subfolders; with `known`, only those whose lowercased name is a known platform."""
    names = sorted(d.name for d in path.iterdir() if d.is_dir() and not d.name.startswith(".")) if path.is_dir() else []
    return [n for n in names if known is None or n.lower() in known]


def sync_files(folder: Path) -> list[Path]:
    """Files directly in a folder that can be saves or states (and their screenshots). Syncthing conflict copies are not:
    they are settled under Needs You."""
    return sorted(e for e in folder.iterdir() if e.is_file() and not e.name.startswith(".") and e.suffix.lower() not in IGNORED_EXTENSIONS
                  and not SYNC_CONFLICT_PATTERN.match(e.name)) if folder.is_dir() else []


def sorted_cores(platform_dir: Path) -> list[str]:
    """Subfolders named for a known core."""
    return sorted(e.name for e in platform_dir.iterdir() if e.is_dir() and normalize_core(e.name)) if platform_dir.is_dir() else []


def core_folders(platform_dir: Path) -> list[str]:
    """Core folders of a platform whose saves are sorted by core: none when any save sits directly in the platform folder."""
    return [] if sync_files(platform_dir) else sorted_cores(platform_dir)


def holds_files(platform_dir: Path) -> bool:
    return bool(sync_files(platform_dir) or any(sync_files(platform_dir / core) for core in sorted_cores(platform_dir)))
