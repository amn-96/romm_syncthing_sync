import json
from datetime import datetime
import os
from pathlib import Path
import math
import re
import threading
from typing import Callable, List, Dict, TYPE_CHECKING
import requests
from requests.auth import HTTPBasicAuth
from loguru import logger

API_TIMEOUT = (10, 30)  # connect, read
TRANSFER_TIMEOUT = (10, 120)  # connect, read: uploads and downloads of save files
MAX_PAGE_SIZE = 1000  # RomM 5.5 answers 422 to a larger page
# What RomM's own lookups (/api/roms/by-hash, /api/roms/by-metadata-provider) find a ROM by, and its file name
ROM_IDS = {"fs_name": str, "crc_hash": str, "md5_hash": str, "sha1_hash": str, "ra_hash": str, "igdb_id": int, "moby_id": int, "ss_id": int,
           "ra_id": int, "launchbox_id": int, "hasheous_id": int, "tgdb_id": int, "flashpoint_id": str, "hltb_id": int, "steam_id": int, "gog_id": int}
CHANNELS_PER_REQUEST = 40  # a channel ID is 36 characters, and URLs past ~8 KB are refused

if TYPE_CHECKING:
    from src.library.games_class import SaveFile, SaveState
    from src.syncthing.devices import SyncthingResolver


def romm_is_outdated(version: str) -> bool:
    """Older than 5.5. A build without a version number isn't judged."""
    number = re.match(r"(\d+)\.(\d+)", version)
    return bool(number) and (int(number[1]), int(number[2])) < (5, 5)


def romm_stamp(updated_at: datetime) -> str:
    # upload responses carry microseconds but later GETs return whole seconds, so compare at second precision
    return updated_at.replace(microsecond=0).isoformat()


class RommSaves:
    """Handle save file operations for ROMM API (upload/download/manage saves)."""

    def __init__(self, romm_user: 'RommUser'):
        """Initialize with a RommUser instance for API access."""
        self.romm_user = romm_user

    def get(self,
            rom_id: int | None = None,
            platform_id: int | None = None) -> List[Dict]:
        """GET the user's saves. Without arguments RomM returns all of them in one call."""
        url = f"{self.romm_user.url}/api/saves/"
        params = {key: value for key, value in {"rom_id": rom_id, "platform_id": platform_id}.items() if value is not None}
        response = requests.get(url, params=params, timeout=API_TIMEOUT, **self.romm_user._auth_kwargs())
        logger.debug(f"GET {url} - {response.status_code}")
        response.raise_for_status()
        return self.romm_user.without_own_channels(response.json())

    def add(self,
            obj: 'SaveFile',
            rom_id: int,
            emulator: str | None = None):
        """Upload a new save file to ROMM. Pulls the relevant info from the SaveFile object."""
        local_filepath: Path = obj.path

        if not local_filepath.exists():
            logger.error(f"Save file not found: {local_filepath}")
            return {"error": f"Save file not found: {local_filepath}"}

        with open(local_filepath, 'rb') as f:
            files = {'saveFile': (local_filepath.name, f)}
            # overwrite: RomM would 409 a device it hasn't seen sync this save, and the baseline already decided the push
            params = {"rom_id": rom_id, "emulator": emulator, "device_id": self.romm_user.device_id(local_filepath), "overwrite": True}

            url = f"{self.romm_user.url}/api/saves/"
            response = requests.post(
                url,
                params=params,
                files=files,
                timeout=TRANSFER_TIMEOUT,
                **self.romm_user._auth_kwargs()
            )
            logger.debug(f"POST {url} - {response.status_code}")
            response.raise_for_status()
            return self.romm_user.mark_own("saves", response.json())

    def update(self,
               obj: 'SaveFile',
               rom_id: int,
               id: int) -> Dict:
        """Update an existing save file in ROMM.

        Args:
            local_filepath: LOCAL LIBRARY PATH to the save file
            id: ROMM Save ID (obtained from get() method). this is ".id" attr for the romm save's instance.

        Returns:
            Parsed JSON response from ROMM API
        """
        local_filepath = obj.path

        if not local_filepath.exists():
            logger.error(f"Save file not found: {local_filepath}")
            return {"error": f"Save file not found: {local_filepath}"}

        with open(local_filepath, 'rb') as f:
            files = {'saveFile': (local_filepath.name, f)}

            url = f"{self.romm_user.url}/api/saves/{id}"
            response = requests.put(
                url,
                params={"device_id": self.romm_user.device_id(local_filepath)},
                files=files,
                timeout=TRANSFER_TIMEOUT,
                **self.romm_user._auth_kwargs()
            )
            logger.debug(f"PUT {url} - {response.status_code}")
            response.raise_for_status()
            return self.romm_user.mark_own("saves", response.json())


class RommStates:
    """Handle state file operations for ROMM API (upload/download/manage states)."""

    def __init__(self, romm_user: 'RommUser'):
        """Initialize with a RommUser instance for API access."""
        self.romm_user = romm_user

    def get(self,
            rom_id: int | None = None,
            platform_id: int | None = None) -> List[Dict]:
        """GET the user's states. Without arguments RomM returns all of them in one call."""
        url = f"{self.romm_user.url}/api/states/"
        params = {key: value for key, value in {"rom_id": rom_id, "platform_id": platform_id}.items() if value is not None}
        response = requests.get(url, params=params, timeout=API_TIMEOUT, **self.romm_user._auth_kwargs())
        logger.debug(f"GET {url} - {response.status_code}")
        response.raise_for_status()
        return self.romm_user.without_own_channels(response.json())

    def add(self,
            obj: 'SaveState',
            rom_id: int,
            emulator: str | None = None) -> Dict:
        """Upload a new state file to ROMM.

        Args:
            local_filepath: Path to the state file to upload
            rom_id: ROMM ROM ID

        Returns:
            Parsed JSON response from ROMM API
        """
        local_filepath = obj.path
        screenshot = obj.screenshot

        with open(local_filepath, 'rb') as state_f:
            files = {'stateFile': (local_filepath.name, state_f)}

            if screenshot:
                screenshot_f = open(screenshot, 'rb')
                files['screenshotFile'] = (screenshot.name, screenshot_f)
            else:
                screenshot_f = None

            try:
                url = f"{self.romm_user.url}/api/states/"
                response = requests.post(
                    url,
                    params={"rom_id": rom_id, 'emulator': emulator, "device_id": self.romm_user.device_id(local_filepath)},
                    files=files,
                    timeout=TRANSFER_TIMEOUT,
                    **self.romm_user._auth_kwargs()
                )
                logger.debug(f"POST {url} - {response.status_code}")
                response.raise_for_status()
                return self.romm_user.mark_own("states", response.json())
            finally:
                if screenshot_f:
                    screenshot_f.close()

    def update(self,
               obj: 'SaveState',
               rom_id: int,
               id: int,
               emulator: str | None = None) -> Dict:
        """Update an existing state file in ROMM.

        Args:
            obj: SaveState object containing path and screenshot
            rom_id: ROMM ROM ID
            id: ROMM State ID (obtained from get() method)
            emulator: Optional emulator name

        Returns:
            Parsed JSON response from ROMM API
        """
        local_filepath = obj.path
        screenshot = obj.screenshot

        with open(local_filepath, 'rb') as state_f:
            files = {'stateFile': (local_filepath.name, state_f)}

            if screenshot:
                screenshot_f = open(screenshot, 'rb')
                files['screenshotFile'] = (screenshot.name, screenshot_f)
            else:
                screenshot_f = None

            try:
                url = f"{self.romm_user.url}/api/states/{id}"
                response = requests.put(
                    url,
                    params={"device_id": self.romm_user.device_id(local_filepath)},
                    files=files,
                    timeout=TRANSFER_TIMEOUT,
                    **self.romm_user._auth_kwargs()
                )
                logger.debug(f"PUT {url} - {response.status_code}")
                response.raise_for_status()
                return self.romm_user.mark_own("states", response.json())
            finally:
                if screenshot_f:
                    screenshot_f.close()


class RommUser:
    """API settings and authentication credentials for a ROMM user.

    The lazy-loaded saves and states properties are used as default factories for SaveState/SaveFile dataclass instantiation for nice Save and State file api request syntax.
    """
    def __init__(self,
                 romm_url: str = os.getenv("ROMM_URL", ""),
                 romm_username: str = os.getenv("ROMM_USERNAME", ""),
                 romm_password: str = os.getenv("ROMM_PASSWORD", ""),
                 api_limit: int = int(os.getenv("ROMM_API_LIMIT", "500")),
                 auth_type: str = os.getenv("ROMM_AUTH_TYPE", "http"),
                 romm_api_token: str = os.getenv("ROMM_API_TOKEN", "")):

        self.url = romm_url
        self.user = romm_username
        self.password = romm_password
        self.api_limit = min(api_limit, MAX_PAGE_SIZE)
        self.auth_type = auth_type
        self.api_token = romm_api_token
        self._saves = None
        self._states = None
        self.resolver: "SyncthingResolver | None" = None
        self._device_ids: dict[str, str] = {}  # hostname -> RomM device id
        self._warned_outdated = False
        # What this app itself wrote to RomM, so a poll can tell its own changes from another device's
        self._own_lock = threading.Lock()
        self._own_updates: dict[tuple[str, int], str] = {}  # (kind, id) -> updated_at RomM stamped on our upload
        self._own_deletes: set[tuple[str, int]] = set()
        self.own_channels: set[str] = set()  # snapshot channels only this app writes to; their rows are not the legacy sync's business

    def _auth_kwargs(self) -> dict:
        if self.auth_type == "api":
            return {"headers": {"Authorization": f"Bearer {self.api_token}"}}
        return {"auth": HTTPBasicAuth(self.user, self.password)}

    @property
    def saves(self) -> RommSaves:
        """Lazy-loaded RommSaves instance for handling save file operations."""
        if self._saves is None:
            self._saves = RommSaves(self)
        return self._saves

    @property
    def states(self) -> RommStates:
        """Lazy-loaded RommSaves instance for handling save file operations."""
        if self._states is None:
            self._states = RommStates(self)
        return self._states

    def mark_own(self, kind: str, body):
        """Remember an upload response so fingerprint_changes() doesn't count our own write as another device's. Returns body."""
        if isinstance(body, dict) and isinstance(body.get("id"), int) and body.get("updated_at"):
            with self._own_lock:
                self._own_updates[(kind, body["id"])] = romm_stamp(datetime.fromisoformat(body["updated_at"]))
        return body

    def without_own_channels(self, rows: list[dict]) -> list[dict]:
        """Saves or states minus the timestamped rows our own snapshots leave in RomM, which would pair with nothing local."""
        return [row for row in rows if row.get("channel_id") not in self.own_channels]

    def fingerprint(self) -> dict[tuple[str, int], str]:
        """{("saves"|"states", id): updated_at} for everything the user has in RomM. Two list requests, no disk access."""
        return {(kind, row["id"]): romm_stamp(datetime.fromisoformat(row["updated_at"])) for kind, rows in (("saves", self.saves.get()), ("states", self.states.get()))
                for row in rows}

    def fingerprint_changes(self, before: dict, after: dict) -> set[tuple[str, int]]:
        """Saves/states added, changed or removed between two fingerprints, other than what this app wrote itself."""
        with self._own_lock:
            own_updates, own_deletes = dict(self._own_updates), set(self._own_deletes)
        changed = {key for key, stamp in after.items() if before.get(key) != stamp and own_updates.get(key) != stamp}
        removed = {key for key in before if key not in after and key not in own_deletes}
        return changed | removed

    def get_platforms(self) -> list[dict]:
        response = requests.get(f"{self.url}/api/platforms", timeout=30, **self._auth_kwargs())
        response.raise_for_status()
        return response.json()

    def get_me(self) -> dict:
        response = requests.get(f"{self.url}/api/users/me", timeout=10, **self._auth_kwargs())
        response.raise_for_status()
        return response.json()

    def get_rom(self, rom_id: int) -> dict:
        response = requests.get(f"{self.url}/api/roms/{rom_id}", timeout=30, **self._auth_kwargs())
        response.raise_for_status()
        return response.json()

    def get_snapshot(self, snapshot_id: int) -> dict:
        response = requests.get(f"{self.url}/api/snapshots/{snapshot_id}", timeout=30, **self._auth_kwargs())
        logger.debug(f"GET {response.url} - {response.status_code}")
        response.raise_for_status()
        return response.json()

    def list_channels(self, key: dict) -> list[dict]:
        """The user's channels on one ROM file (`{"rom_file_id": id}`) or physical game (`{"rom_id": id}`), each with its current snapshot."""
        response = requests.get(f"{self.url}/api/channels", params=key, timeout=30, **self._auth_kwargs())
        logger.debug(f"GET {response.url} - {response.status_code}")
        response.raise_for_status()
        return response.json()

    def get_channels(self, channel_ids: list[str]) -> list[dict]:
        """RomM's copy of each of these channels that still exists, with its current snapshot. Asked for in pages to keep the URL short.
        RomM answers 404 for the whole request when any one ID is unknown, so such a page is asked for again one ID at a time."""
        def ask(ids: list[str]) -> list[dict] | None:
            response = requests.get(f"{self.url}/api/channels", params={"channel_id": ids}, timeout=30, **self._auth_kwargs())
            logger.debug(f"GET {response.url[:120]} - {response.status_code}")
            if response.status_code == 404:
                return None
            response.raise_for_status()
            return response.json()

        channels = []
        for start in range(0, len(channel_ids), CHANNELS_PER_REQUEST):
            page = channel_ids[start:start + CHANNELS_PER_REQUEST]
            found = ask(page)
            channels += found if found is not None else [channel for channel_id in page if len(page) > 1 for channel in ask([channel_id]) or []]
        return channels

    def hold_snapshot(self, snapshot_id: int, device_id: str | None) -> None:
        """Record the snapshot as the one the device holds, as a download it applied. RomM shows it as "held by", and a push that leaves out
        expected_current_id is built on it; ours always names it, so this is only what RomM displays."""
        if device_id is None:
            return
        response = requests.get(f"{self.url}/api/snapshots/{snapshot_id}", params={"hold": "true", "device_id": device_id}, timeout=30, **self._auth_kwargs())
        logger.debug(f"GET {response.url} - {response.status_code}")
        response.raise_for_status()

    def get_version(self) -> str:
        response = requests.get(f"{self.url}/api/heartbeat", timeout=10, **self._auth_kwargs())
        response.raise_for_status()
        version = response.json()["SYSTEM"]["VERSION"]
        if romm_is_outdated(version) and not self._warned_outdated:
            self._warned_outdated = True
            logger.warning(f"RomM {version} is older than 5.5. RomM 5.5 or later is recommended.")
        return version

    def download_content(self, kind: str, file_id: int) -> bytes:
        """File bytes of a RomM save or state. kind is "saves" or "states"."""
        response = requests.get(f"{self.url}/api/{kind}/{file_id}/content", timeout=TRANSFER_TIMEOUT, **self._auth_kwargs())
        logger.debug(f"GET {response.url} - {response.status_code}")
        response.raise_for_status()
        return response.content

    def delete_content(self, kind: str, file_id: int) -> None:
        """Delete one RomM save or state. kind is "saves" or "states"."""
        response = requests.post(f"{self.url}/api/{kind}/delete", json={kind: [file_id]}, timeout=API_TIMEOUT, **self._auth_kwargs())
        logger.debug(f"POST {response.url} (id {file_id}) - {response.status_code}")
        response.raise_for_status()
        with self._own_lock:
            self._own_deletes.add((kind, file_id))

    def device_id(self, path: Path | None) -> str | None:
        """RomM device of the Syncthing device that last changed the file, or romm_sync's own when that can't be told.
        RomM matches a repeat registration on hostname plus platform. None if RomM refuses to register it."""
        hostname, name = (path and self.resolver and self.resolver.modifier(path)) or ("romm_sync", "romm_sync")
        if hostname not in self._device_ids:
            response = requests.post(f"{self.url}/api/devices", json={"name": name, "client": "romm_sync", "hostname": hostname,
                                     "platform": "syncthing", "allow_existing": True}, timeout=API_TIMEOUT, **self._auth_kwargs())
            try:
                response.raise_for_status()
            except requests.HTTPError as error:  # no device API, or a token without devices.write: upload without a device
                logger.warning(f"Could not register {name} as a RomM device: {error}")
                return None
            self._device_ids[hostname] = response.json()["device_id"]
        return self._device_ids[hostname]

    def supports_snapshots(self) -> bool:
        """RomM 5.5 and later list their snapshot settings under SAVE_SYNC in the heartbeat."""
        response = requests.get(f"{self.url}/api/heartbeat", timeout=10, **self._auth_kwargs())
        response.raise_for_status()
        return "SAVE_SYNC" in response.json()

    def push_snapshot(self, manifest: dict, parts: dict[str, tuple[str, bytes]], device_id: str | None) -> requests.Response:
        """POST a snapshot manifest with the content `parts` ({part key: (file name, bytes)}) RomM lacks. The caller reads the status."""
        response = requests.post(f"{self.url}/api/snapshots", params={"device_id": device_id}, timeout=120,
                                 files={"manifest": (None, json.dumps(manifest)), **parts}, **self._auth_kwargs())
        logger.debug(f"POST {response.url} ({len(parts)} part(s)) - {response.status_code}")
        return response

    def _validate_library_response(self, response) -> dict:
        """Validate and parse ROMM API library response."""
        try:
            data = response.json()
        except ValueError as e:
            logger.critical(f"Failed to decode JSON response: {e}")
            raise RuntimeError(f"Invalid JSON from ROMM API: {e}")

        if "items" not in data:
            logger.critical(f"Malformed API response: missing 'items' key. Got keys: {list(data.keys())}")
            raise RuntimeError("ROMM API response missing 'items' key")

        if not isinstance(data["items"], list):
            logger.critical(f"Malformed API response: 'items' is not a list, got {type(data['items'])}")
            raise RuntimeError("ROMM API response 'items' is not a list")

        return data

    # RomM adds gallery extras and per-provider metadata to a /api/roms page unless told not to; this app reads neither
    LIBRARY_EXTRAS_OFF = {"with_char_index": "false", "with_rom_id_index": "false", "with_provider_metadata": "false"}
    LIBRARY_EXTRAS_ON = {"with_files": "true"}  # RomM 5.5 lists a ROM's files only when asked; a snapshot channel is keyed to one
    LIBRARY_TIMEOUT = (10, 180)  # connect, read: a big page can take RomM a while

    def get_full_library(self, on_page: Callable[[int], None] | None = None, platform_ids: list[int] | None = None,
                         trim: Callable[[dict], dict] | None = None) -> dict:
        """Gets the list of ROM's in the ROMM.app database, with arg support for pagination.
        `on_page` is called after each page with the total page count.
        `platform_ids` limits the read to those platforms. If RomM turns out to ignore the filter, everything is read and
        filtered here instead; `trim` must therefore keep platform_id. `trim` shrinks each item as its page arrives, so full records are never held in memory."""
        items = self._read_library(on_page, platform_ids, trim)
        if platform_ids:  # no-op when RomM honored the filter; a safety net when it did not (`trim` must keep platform_id)
            items = [item for item in items if item.get("platform_id") in platform_ids]
        return {"items": items}

    def _read_library(self, on_page, platform_ids, trim) -> list[dict]:
        all_items = []
        offset = 0  # start offset at 0.
        # Page size can be controlled with the ROMM_API_LIMIT docker env variable
        limit = self.api_limit

        while True:
            params = {"limit": limit, "offset": offset, **self.LIBRARY_EXTRAS_OFF, **self.LIBRARY_EXTRAS_ON}
            if platform_ids:
                params["platform_ids"] = list(platform_ids)

            url = f"{self.url}/api/roms/"
            response = requests.get(
                url,
                params=params,
                timeout=self.LIBRARY_TIMEOUT,
                **self._auth_kwargs()
            )
            logger.debug(f"GET {url} - {response.status_code} (offset: {offset}, limit: {limit})")

            if response.status_code == 400:
                logger.critical(f"Bad request (400): {response.text}")
                raise RuntimeError("ROMM API returned 400 - Bad request")
            elif response.status_code == 404:
                logger.critical(f"Not found (404): {response.text}")
                raise RuntimeError("ROMM API returned 404 - Not found")
            elif response.status_code == 422:
                logger.critical(f"Unprocessable entity (422): {response.text}")
                raise RuntimeError("ROMM API returned 422 - Invalid data")

            response.raise_for_status()  # Raise for any other HTTP errors
            data = self._validate_library_response(response)

            if not data.get("items"):
                logger.debug("No more items to fetch")
                break

            items = data["items"]
            if platform_ids and offset == 0 and any(item.get("platform_id") not in platform_ids for item in items):
                # RomM ignores the filter: stop here and read the whole library instead of filtering page by page
                return self._read_library(on_page, None, trim)
            all_items.extend(map(trim, items) if trim else items)
            logger.debug(f"Fetched {len(items)} items (total so far: {len(all_items)})")
            if on_page:
                on_page(math.ceil(data["total"] / limit))

            if len(items) < limit:
                logger.debug("Reached end of records")
                break

            offset += limit

        logger.debug(f"Total items retrieved: {len(all_items)}")
        return all_items
