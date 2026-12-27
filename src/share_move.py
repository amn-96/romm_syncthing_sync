"""Move Syncthing shares off folders that are being consolidated: remove them on the server and the devices, move the files,
then add each share back under its own id. A removed folder takes its index with it, so the move never reads as deletions."""
import re
from pathlib import PurePosixPath

import requests

from .cores import normalize_core
from .syncthing_setup import SyncthingSetup

SERVER = "server"


def planned_moves(snap: dict, st_roots: dict[str, str], others: list[str], keep: str, kept_cores: dict[str, list[str]]) -> list[dict]:
    """{id, label, path, new_path, devices} for each server share at or inside one of the `others` platform folders.
    `kept_cores` ({kind: core folders of `keep`}) keeps a core share on `keep`'s spelling of that core."""
    moves = []
    for folder in SyncthingSetup.shares_touching(snap, st_roots, others)[0]:
        path = PurePosixPath(re.sub(r"^~", snap["home"], folder["path"]))
        kind, root = next((kind, root) for kind, root in st_roots.items()
                          if any(path.is_relative_to(PurePosixPath(root, other)) for other in others))
        rest = list(path.relative_to(root).parts[1:])
        if rest:
            rest[0] = next((c for c in kept_cores.get(kind, []) if normalize_core(c) == normalize_core(rest[0])), rest[0])
        moves.append({"id": folder["id"], "label": folder["label"] or folder["id"], "path": str(path),
                      "new_path": str(PurePosixPath(root, keep, *rest)),
                      "devices": [d["deviceID"] for d in folder["devices"] if d["deviceID"] != snap["my_id"]]})
    return moves


def capture(setups: dict[str, SyncthingSetup], moves: list[dict]) -> list[dict]:
    """What it takes to add each share back: {owner, config, ignores}, the server's first."""
    entries = []
    for move in moves:
        for owner in (SERVER, *move["devices"]):
            setup = setups[owner]
            config = next((f for f in setup._call("GET", "/rest/config/folders") if f["id"] == move["id"]), None)
            if config:  # a device may not have accepted the share
                ignores = setup._call("GET", "/rest/db/ignores", params={"folder": move["id"]}).get("ignore") or []
                entries.append({"owner": owner, "config": config, "ignores": ignores})
    return entries


def remove(setups: dict[str, SyncthingSetup], entries: list[dict]) -> None:
    for entry in reversed(entries):  # devices before the server
        setups[entry["owner"]]._call("DELETE", f"/rest/config/folders/{entry['config']['id']}")


def add_back(setups: dict[str, SyncthingSetup], entries: list[dict]) -> list[dict]:
    """Add each share that is missing. Returns the entries that couldn't be added."""
    failed = []
    for entry in entries:
        config, setup = entry["config"], setups.get(entry["owner"])
        try:
            if any(f["id"] == config["id"] for f in setup._call("GET", "/rest/config/folders")):
                continue
            setup._call("POST", "/rest/config/folders", json={**config, "paused": True})
            if entry["ignores"]:
                setup._call("POST", "/rest/db/ignores", params={"folder": config["id"]}, json={"ignore": entry["ignores"]})
            setup._call("PATCH", f"/rest/config/folders/{config['id']}", json={"paused": config["paused"]})
        except requests.RequestException:
            failed.append(entry)
    return failed
