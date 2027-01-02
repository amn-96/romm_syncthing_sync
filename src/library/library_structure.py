"""Where the sync folders differ from the layout the app and device setup expect, as shown under Needs You."""
from collections import defaultdict
from pathlib import Path

from .library_classes import RetroGameServer
from .library_tree import SINGLE_FOLDER_NOTE, holds_files, sorted_cores, subdirs, sync_files


def shared_platforms(local_roots: dict[str, Path | None], platform_map: dict, matched: dict[str, set[str]]) -> dict[str, list[str]]:
    """RomM slug -> the platform folders that all feed it, for every slug fed by more than one. A folder feeds the platforms in
    `matched` (those its games are matched to), or without any, the one the platform map gives it. A folder name is one folder
    across the saves and states roots; folders without saves or states don't count."""
    server = RetroGameServer([], platform_map)
    folders = {p for root in local_roots.values() if root for p in subdirs(root) if holds_files(root / p)}
    by_slug = defaultdict(list)
    for folder in sorted(folders):
        for slug in sorted(matched.get(folder) or [server.romm_platforms(folder)[0].lower()]):
            by_slug[slug].append(folder)
    return {slug: names for slug, names in by_slug.items() if len(names) > 1}


def library_structure(local_roots: dict[str, Path | None], platform_map: dict | None = None,
                      matched: dict[str, set[str]] | None = None) -> list[dict]:
    """Where the sync folders differ from the layout device setup expects: {kind, platform, note}, kind and platform empty for the whole library.
    A note about folders that feed one RomM platform also has that `slug`, the `folders` and the `id` that dismisses it."""
    groups = {tuple(folders): slug for slug, folders in shared_platforms(local_roots, platform_map or {}, matched or {}).items()}
    notes = [{"kind": "", "platform": "", "folders": list(folders), "slug": slug, "id": f"folders:{'+'.join(folders)}",
              "note": f"{' and '.join(f'/{f}' for f in folders)} both sync to {slug}."
                      + (f" romm_sync uses /{slug}." if slug in folders else "")}
             for folders, slug in groups.items()]
    if local_roots["save"] == local_roots["state"]:
        return [{"kind": "", "platform": "", "note": SINGLE_FOLDER_NOTE}, *notes]
    for kind, root in local_roots.items():
        for platform in subdirs(root) if root else []:
            loose, cores = sync_files(root / platform), sorted_cores(root / platform)
            fix = {"fix": bool(loose and cores), "cores": cores}
            if kind == "save" and loose and any(sync_files(root / platform / c) for c in cores):
                note = "Saves are filed both loose and in core folders. Only the loose ones sync."
            elif kind == "state" and loose and cores:
                note = "Some states aren't filed by core. Only the ones in core folders are sent to per-core devices."
            elif kind == "state" and loose:
                note = "States aren't filed by core, so devices that need per-core folders can't receive them."
            else:
                continue
            notes.append({"kind": kind, "platform": platform, "note": note, **fix})
    return notes
