"""Classes for ROMM library and Local Library (saves/states).
In general, these are one step abstracted over Game, so they operate on groups of Game at once."""
from pathlib import Path
from typing import Iterable, List, Dict, Optional
from collections import defaultdict
from loguru import logger
import glob
import re
from datetime import datetime
import yaml

# program imports
from .games_class import Game, SaveFile, SaveState
from ..shared.content_hash import file_md5
from ..shared.cores import MINUI_TAGS, add_user_cores, core_of, normalize_core, warn_unknown_folder
from .romm_api_func import ROM_IDS, RommUser
from ..config import IGNORED_EXTENSIONS, METADATA_FILE_FILTERS, get_config
from .library_tree import SYNC_CONFLICT_PATTERN

BUNDLED_PLATFORM_MAP = Path(__file__).parent.parent.parent / "platform_mapping.yaml"


class RetroGameServer:
    def __init__(self, library, platform_map):
        self.library: List[dict] = library
        self.PLATFORM_MAP: dict = platform_map

    @classmethod
    def _load_platform_mapping(cls) -> dict:
        """The bundled mapping, with the user's file (if any) merged over it by folder name.

        Both are `romm_platform_slug: [local_folder_name, ...]`. A user entry naming a folder after its own slug is
        ignored: that always matches, and old copies of the bundled file must not undo later remappings."""
        mapping = cls._read_platform_mapping(BUNDLED_PLATFORM_MAP)
        user_path = get_config().PLATFORM_MAP_PATH
        if user_path is None:
            return mapping
        additions = {slug: [name for name in names if name.lower() != slug.lower()]
                     for slug, names in cls._read_platform_mapping(user_path).items()}
        remapped = {name.lower() for names in additions.values() for name in names}
        mapping = {slug: [name for name in names if name.lower() not in remapped] for slug, names in mapping.items()}
        for slug, names in additions.items():
            mapping[slug] = mapping.get(slug, []) + names
        return mapping

    @classmethod
    def log_user_platform_mapping(cls) -> None:
        """Logs each folder the user's mapping file assigns differently from the bundled one."""
        def slug_by_folder(mapping: dict) -> dict:
            return {name.lower(): slug for slug, names in mapping.items() for name in names}

        bundled = slug_by_folder(cls._read_platform_mapping(BUNDLED_PLATFORM_MAP))
        for folder, slug in slug_by_folder(cls._load_platform_mapping()).items():
            if bundled.get(folder) != slug:
                logger.debug(f"User platform mapping applied: '{folder}' -> {slug} (bundled: {bundled.get(folder, 'not listed')})")

    @staticmethod
    def _read_platform_mapping(path: Path) -> dict:
        """One mapping file, or an empty dictionary if it can't be used."""
        try:
            logger.debug(f"Attempting to load {str(path)}")
            with open(path, 'r') as f:
                mapping = yaml.safe_load(f)

            if mapping is None:
                # safe fallback if the file is empty
                raise ValueError("Platform mapping file is empty.")

            if not isinstance(mapping, dict):
                # safe fallback if invalid yaml
                raise ValueError(f"Platform mapping must be a dictionary, got {type(mapping).__name__}.")

            user_cores = mapping.pop("cores", None) or {}
            if isinstance(user_cores, dict) and all(isinstance(v, str) for v in [*user_cores, *user_cores.values()]):
                add_user_cores(user_cores)
            else:
                logger.error("'cores' must map core folder names to core IDs (\"Folder Name\": core_id); ignoring it.")

            # Validate structure: each value should be a list of strings (safe fallbacks again)
            for romm_slug, local_names in mapping.items():
                if not isinstance(local_names, list):
                    raise ValueError(f"Platform '{romm_slug}' must map to a list of strings, got {type(local_names).__name__}.")

                if not all(isinstance(name, str) for name in local_names):
                    raise ValueError(f"Platform '{romm_slug}' contains non-string values.")

            return mapping

        except yaml.YAMLError as e:
            logger.error(f"Failed to parse platform mapping YAML: {e}. Ignoring it.")
            return {}
        except IOError as e:
            logger.error(f"Failed to read platform mapping file: {e}. Ignoring it.")
            return {}
        except ValueError as e:
            logger.error(f"{e} Ignoring it.")
            return {}
        except Exception as e:
            logger.error(f"Unexpected error while trying to read platform mapping file: {e}. Ignoring it.")
            return {}

    def get_romm_platform(self, local_platform_name: str) -> str | None:
        """Get the ROMM platform slug for a local platform folder name.

        Args:
            local_platform_name: The local folder name (e.g., "gba", "snes")

        Returns:
            The ROMM platform slug if found, None otherwise.
            Match is case-insensitive.
        """
        local_platform_lower = local_platform_name.lower()
        for romm_slug, local_names in self.PLATFORM_MAP.items():
            if any(name.lower() == local_platform_lower for name in local_names):
                return romm_slug
        
        return None

    def romm_platforms(self, local_platform_name: str) -> list[str]:
        """RomM slugs to search for a local folder's games, in order: the mapped one, then the folder's own name.
        RomM 5.5 gave names such as fbneo and mame, mapped here to arcade, platforms of their own."""
        mapped = self.get_romm_platform(local_platform_name)
        return list(dict.fromkeys(slug for slug in (mapped, local_platform_name, local_platform_name.lower()) if slug))

    @classmethod
    def build_romm_library(cls,
                           romm_user: RommUser, on_page=None, local_platforms: Iterable[str] | None = None,
                           unmatched_level: str = "DEBUG"):
        """Factory method to instantiate a RetroGameServerClass with romm library info.
        `local_platforms` (platform folder names) limits the read to the RomM platforms those folders map to."""
        # define the keys of the json response we want early
        library_columns = ROM_IDS | {
            'id': int,
            'name': str,
            'platform_slug': str,
            'platform_id': int,
            'title_id': str,
            'fs_size_bytes': int,
            'platform_display_name': str,
            'path_cover_small': str
        }
        file_columns = ("id", "file_name", "category", "sha1_hash", "missing_from_fs")  # a ROM's file keys its snapshot channel

        def trim(item: dict) -> dict:
            """Strip all fields except essential ones, so full records are never held in memory."""
            return {k: v for k, v in item.items() if k in library_columns} | {
                "files": [{column: file.get(column) for column in file_columns} for file in item.get("files", [])]}

        server = cls(library=[], platform_map=cls._load_platform_mapping())
        platform_ids = server._platform_ids(romm_user, local_platforms, unmatched_level) if local_platforms else None
        roms = romm_user.get_full_library(on_page, platform_ids=platform_ids, trim=trim)['items']
        server.library = [rom for rom in roms if not rom["fs_name"].startswith("._")]  # macOS metadata files RomM scanned as games
        return server

    def _platform_ids(self, romm_user: RommUser, local_platforms: Iterable[str], unmatched_level: str) -> list[int] | None:
        """RomM platform ids for the local platform folders, or None to read the whole library (platform list unavailable,
        or no folder maps to a RomM platform)."""
        try:
            slug_to_id = {p['slug']: p['id'] for p in romm_user.get_platforms()}
        except Exception as e:
            logger.warning(f"Could not list RomM platforms ({e}); reading the whole library.")
            return None
        ids = set()
        for folder in local_platforms:
            if found := [slug for slug in self.romm_platforms(folder) if slug in slug_to_id]:
                ids.update(slug_to_id[slug] for slug in found)
            else:
                logger.log(unmatched_level, f"Platform folder '{folder}' does not match any RomM platform.")
        return sorted(ids) or None

    def count(self):
        return len(self.library)

    def size_gb(self):
        return round(sum(g['fs_size_bytes'] for g in self.library) / 1e9, 2)

    def __repr__(self):
        platform_count = len({g['platform_slug'] for g in self.library})
        return (f"RetroGameServer(games={self.count()}, "
                f"size_gb={self.size_gb()}, "
                f"platforms={platform_count})")

    def summary(self, verbose=True):
        print(f"Games: {self.count()}, Library Size: {self.size_gb()} GB")
        platforms = defaultdict(list)
        for g in self.library:
            platforms[g['platform_slug']].append(g['name'])
        
        for idx, (platform_slug, games) in enumerate(platforms.items()):
            print(f"┌─ {platform_slug}: {len(games)} game(s)")
            if verbose:
                for game in games:
                    print(f"│  - {game}")
                if idx < len(platforms) - 1:
                    print("│")
                    print("├" + "─" * 40)
                    print("│")


class LocalLibrary:
    """Catalog of games from local sync folder, matched to RetroGameServer library."""

    def __init__(self, scan_folders: List[Path]):
        self.scan_folders: List[Path] = scan_folders
        self.games: Dict[tuple[str, str], Game] = {}  # keyed by (platform folder name, game name)
        self.held: list[dict] = []  # files that hold their game back, see hold_twins
        self.held_saves: list[dict] = []  # standalone emulator saves that couldn't be built, see StandaloneEmu.hold

    def hold_twins(self) -> None:
        """Hold each game with a file that sits in two platform folders with different contents. Both copies pair with one
        RomM file, so syncing them would alternate RomM between the two."""
        self.held = []
        by_rom = defaultdict(list)
        for game in self.games.values():
            game.held = False
            if game.is_matched:
                by_rom[game.romm_id].append(game)
        for rom_id, twins in by_rom.items():
            if len(twins) < 2:
                continue
            copies = defaultdict(dict)  # (file name, core) -> {platform folder: path}
            for game in twins:
                self._rescan_local_saves_and_states(game)
                for local in [*game.local_save_files, *game.local_state_files.values()]:
                    copies[local.path.name, core_of(local.path, game.platform)][game.platform] = local.path
            differing = [(name, paths) for (name, _), paths in copies.items() if len({file_md5(p) for p in paths.values()}) > 1]
            for name, paths in differing:
                logger.warning(f"Not syncing {twins[0].name}: {name} differs between /{' and /'.join(sorted(paths))}. Keep one in the web UI.")
                self.held.append({"platform": twins[0].romm_platform, "file_name": name, "rom_id": rom_id, "paths": sorted(map(str, paths.values()))})
            for game in twins:
                game.held = bool(differing)

    def _rescan_local_saves_and_states(self, game: Game) -> None:
        """Rescans and refreshes the existing list of save and state files for a particular game."""
        
        logger.debug(f"Refreshing saves and states for {game.name}")

        # Clear existing saves and states
        game.local_save_files = []
        game.local_state_files = {}

        for sync_dir in self.scan_folders:
            try:
                platform_dir = sync_dir / game.platform

                files = LibraryScanner._collect_games(platform_dir)
                games_dict = LibraryScanner._build_games_dict(files, game.platform)

                if game.name in games_dict:
                    file_info = games_dict[game.name]
                    LibraryScanner._load_local_saves_and_states(g=game, file_info=file_info)
                    logger.debug(f"Success! Found {len(game.local_save_files)} save(s), {len(game.local_state_files)} state(s).")
            
            except FileNotFoundError as fe:
                logger.debug(f"Not found in {sync_dir}: {fe}")
            except Exception as e:
                logger.exception(f"Could not rescan {game.name} in {sync_dir}: {e}")

    def build_local_library(self):
        """Scan local (syncthing or otherwise) folder and build local game catalog. Public class method.
        Aggregates all save files and state files for each game into a single Game object that is then matched to a romm server-side entry. 
        Game name is derived from base filename. Assumes that ROM's in ROMM are the same as that of the savefiles in the local library.
        """

        # Iterate through platform directories within each sync_folder
        for sync_dir in self.scan_folders:
            for platform_dir in sync_dir.iterdir():
                if not platform_dir.is_dir() or platform_dir.name.startswith("."):  # Syncthing's .stversions, .stfolder
                    continue

                platform_name = platform_dir.name

                # Discover and filter all game files in this platform directory
                files = LibraryScanner._collect_games(platform_dir)

                # Build games dictionary from files
                games_dict = LibraryScanner._build_games_dict(files=files, platform_name=platform_name)

                # Create Game objects for all games in this platform
                logger.debug("Building 'Game' objects for local library...")
                for game_name, file_info in games_dict.items():
                    logger.debug(f"Processing game: {game_name} ({len(file_info['saves'])} saves, {len(file_info['states'])} states)")
                    if (platform_name, game_name) in self.games:
                        existing_game = self.games[(platform_name, game_name)]
                        LibraryScanner._load_local_saves_and_states(g=existing_game, file_info=file_info)
                    else:
                        new_game = Game(name=game_name, path=file_info['path'], platform=file_info['platform'])  
                        LibraryScanner._load_local_saves_and_states(g=new_game, file_info=file_info)
                        self.games[(platform_name, game_name)] = new_game

                    logger.debug(f"  Added {game_name} to library")

    def add_emulator_save(self, save: SaveFile | SaveState, rom: dict | None, unmatched_level: str = "DEBUG") -> Game:
        """Put a staged emulator save on the game of its ROM, which the emulator picked, so no name matching. A game whose name
        matches several ROMs stays held."""
        platform_dir = save.path.parent.parent
        name = LibraryScanner._parse_game_file(save.path)[0]
        game = self.games.setdefault((platform_dir.name, name), Game(name=name, path=platform_dir, platform=platform_dir.name))
        if rom and not game.ambiguous_roms:
            game.set_romm_data(rom)
        elif not rom:
            logger.log(unmatched_level, f"Could not match {name} with platform '{game.platform}' to ROMM server.")
        game.add_save(save)
        return game

    # region Utility Functions
    def platform_folders(self) -> set[str]:
        """Names of every platform folder in the sync folders, including ones with no games yet."""
        return {d.name for sync_dir in self.scan_folders if sync_dir.is_dir() for d in sync_dir.iterdir()
                if d.is_dir() and not d.name.startswith(".") and not any(f in d.name for f in METADATA_FILE_FILTERS)}

    def get_game(self, platform: str, game_name: str) -> Optional[Game]:
        """Get a game from the library by platform folder name and game name."""
        return self.games.get((platform, game_name))

    def get_unmatched_games(self) -> List[Game]:
        """Return list of local games that couldn't be matched to ROMM."""
        return [game for game in self.games.values() if not game.is_matched]

    def get_matched_games(self) -> List[Game]:
        """Return list of local games successfully matched to ROMM."""
        return [game for game in self.games.values() if game.is_matched]

    def summary(self) -> None:
        """Print summary statistics of the catalog."""
        total = len(self.games)
        matched = sum(1 for g in self.games.values() if g.is_matched)
        with_saves = sum(1 for g in self.games.values() if g.local_save_files)

        logger.debug(f"Total games in sync folder: {total}")
        if total > 0:
            logger.debug(f"Matched to ROMM: {matched} ({matched/total*100:.1f}%)")
            logger.debug(f"With local saves: {with_saves}")
            logger.debug(f"Unmatched: {total - matched}.")
        else:
            logger.warning(f"No saves or states were found in {", ".join([str(sf) for sf in self.scan_folders])}.")
    # endregion

    # region File Watcher / Sync Functions
    def _add_new_game_from_watchdog_event(self,
                                          event_file_path: Path,
                                          romm_library: RetroGameServer) -> Game | None:
        """Detect and add a new game based on a watchdog event file path.

        Expects the directory structure: sync_folder/platform_name/game_name.ext
        Follows the same initialization pattern as build_from_scratch for a single game.
        """
        try:
            # Extract platform and game name from path
            # Expected structure: sync_folder/platform_name/game_name.ext
            platform_dir = LibraryScanner._platform_dir(event_file_path)
            platform_name = platform_dir.name
            game_name = LibraryScanner._parse_game_file(event_file_path)[0]

            # Scan platform directory and collect files for this game
            files = LibraryScanner._collect_games(platform_dir)
            games_dict = LibraryScanner._build_games_dict(files, platform_name)

            # Create the Game object
            file_info = games_dict[game_name]
            new_game = Game(name=game_name, path=file_info['path'], platform=file_info['platform'])

            # Match to ROMM
            LibraryScanner.match_to_romm([new_game], romm_library)

            # Load local saves and states
            LibraryScanner._load_local_saves_and_states(g=new_game, file_info=file_info)

            # Add to games dict
            self.games[(platform_name, game_name)] = new_game
            logger.info(f"[WATCHDOGSYNC] Added new game to library: {game_name}")

            return new_game

        except Exception as e:
            logger.exception(f"[WATCHDOGSYNC] Error adding new game from file change event: {e}")
            return None

    def update_from_watchdog_events(self,
                                    event_paths: List[Path],
                                    romm_library: RetroGameServer) -> List[Game]:
        """
        Identifies which games have had file changes and ensures they're in the
        library (adding new games if needed). The affected games are then rescanned to pick up
        any new save/state files before being returned for sync operations.

        Args:
            event_paths: List of file paths from watchdog events (event.src_path)
            romm_library: RetroGameServer instance for matching new games to ROMM

        Returns:
            List of affected Game objects (deduplicated) ready for sync operations
        """
        # Only platform/ and platform/<core>/ hold saves, matching what build_local_library scans
        scanned_paths = [p for p in event_paths if LibraryScanner._platform_dir(p).parent in self.scan_folders]
        for skipped_path in set(event_paths) - set(scanned_paths):
            logger.debug(f"[WATCHDOGSYNC] Ignoring file outside platform and core folders: {skipped_path}")
        game_changed_files = LibraryScanner._parse_watchdog_events(event_paths=scanned_paths)

        affected_games_dict = {}  # (platform, game_name) -> Game object

        for (platform_name, game_name), changed_files in game_changed_files.items():
            # Find or create the game
            matching_Game = self.get_game(platform_name, game_name)
            gone = not any(path.exists() for path in changed_files)
            if not matching_Game:
                if gone:
                    continue
                logger.info(f"[WATCHDOGSYNC] New game detected: {game_name}")
                # Use one of the changed files to add a game. It will be named the same as the ROM by save file/state convention
                matching_Game = self._add_new_game_from_watchdog_event(next(iter(changed_files)), romm_library)
                if matching_Game is None:
                    logger.warning(f"[WATCHDOGSYNC] Failed to add new game: {game_name}")
                    continue
            else:
                logger.info(f"[WATCHDOGSYNC] {game_name} has {len(changed_files)} files to be synced.")

            # Rescan the game's directory to pick up any new/updated save files.
            self._rescan_local_saves_and_states(matching_Game)
            if gone and not (matching_Game.local_save_files or matching_Game.local_state_files):
                # moved or deleted: syncing it would push an empty snapshot over the game's channel
                del self.games[(platform_name, game_name)]
                continue
            affected_games_dict[(platform_name, game_name)] = matching_Game

        self.hold_twins()
        return list(affected_games_dict.values())
    # endregion


class LibraryScanner:
    """Utility class for library scanning functions to interface between LocalLibrary, RetroGameServer, and SyncOrchestrator"""

    # region LocalLibrary helpers
    @staticmethod
    def _collect_games(platform_dir: Path) -> List[Path]:
        """Discover and filter all game files in a platform directory.

        Iterates through files in the platform directory and in its core subfolders (e.g. gba/mGBA), and returns a list
        of valid game files, excluding metadata files and directories defined in METADATA_FILE_FILTERS.
        Other subfolders are skipped with a warning; Syncthing's dot-folders are skipped silently.
        """
        files = []
        subfolders = [d for d in platform_dir.iterdir() if d.is_dir() and not d.name.startswith(".")]
        core_dirs = [d for d in subfolders if normalize_core(d.name)]
        for unknown in set(subfolders) - set(core_dirs):
            warn_unknown_folder(unknown)

        for scan_dir in [platform_dir, *core_dirs]:
            for file_path in scan_dir.iterdir():
                if not file_path.is_file():
                    continue
                # Skip various metadata files and directories
                if any(filter_str in file_path.name for filter_str in METADATA_FILE_FILTERS):
                    continue
                if file_path.suffix.lower() in IGNORED_EXTENSIONS:
                    continue
                # a .png only belongs to the library as a state's screenshot; any other image would be pushed as a save
                if file_path.suffix.lower() == ".png" and not LibraryScanner.STATE_SCREEN.match(file_path.name):
                    continue
                files.append(file_path)

        return files

    STATE_SCREEN = re.compile(r'^(.+?)\.(?:state(?:\d+|\.auto)?|ml\d+)\.png$')

    # ROM extensions some cores keep in save names ("Game.gba.sav", "Game.z64.eep"); "Game.gba" must group with "Game.srm"
    ROM_EXTENSIONS = {"gba", "gb", "gbc", "nes", "fds", "sfc", "smc", "n64", "z64", "v64", "nds", "md", "gen", "smd", "sms", "gg",
                      "32x", "pce", "a26", "a78", "lnx", "ngp", "ngc", "ws", "wsc", "vb", "bin", "iso", "cue", "chd", "pbp", "zip", "7z"}
    # EmulatorJS (RomM web player) names saves "Game [2025-08-08 00-06-19-138].srm"
    WEBPLAYER_STAMP = re.compile(r" \[\d{4}-\d{2}-\d{2}[ _]\d{2}-\d{2}-\d{2}(?:-\d{3})?\]$")

    # Tokens a core inserts between game name and save extension: Dreamcast VMU "Game.A1.bin" (port letter + slot), DOSBox Pure "Game.pure.zip"
    CORE_SAVE_TOKEN = re.compile(r"\.(?:[A-D]\d|pure)$", re.IGNORECASE)

    @staticmethod
    def _game_key(stem: str) -> str:
        """Game name for grouping and RomM matching: no web-player timestamp, core save token or ROM extension."""
        stem = LibraryScanner.CORE_SAVE_TOKEN.sub("", LibraryScanner.WEBPLAYER_STAMP.sub("", stem))
        rom_name, dot, extension = stem.rpartition(".")
        return rom_name if dot and rom_name and extension.lower() in LibraryScanner.ROM_EXTENSIONS else stem

    @staticmethod
    def _parse_game_file(file_path: Path) -> tuple[str, str]:
        """Game name and file type ('save', 'state' or 'state_screen') of a save/state file.

        Patterns: game.state, game.state0, game.state.auto, game.ml1 (melonDS), their `.png` screenshots,
        and anything else is a save (.srm, .sav, ...).
        """
        # RomM names a state it got through a sync snapshot "game.state [timestamp].auto"
        filename = LibraryScanner.WEBPLAYER_STAMP.sub("", file_path.stem) + file_path.suffix
        if state_screen_match := LibraryScanner.STATE_SCREEN.match(filename):
            return LibraryScanner._game_key(state_screen_match.group(1)), 'state_screen'
        if state_match := re.match(r'^(.+?)\.(?:state(?:\d+|\.auto)?|ml\d+)$', filename):
            return LibraryScanner._game_key(state_match.group(1)), 'state'
        return LibraryScanner._game_key(file_path.stem), 'save'

    @staticmethod
    def _add_game_dict_entry(file_path: Path, platform_name: str, games_dict: dict) -> dict:
        """Process a file and return updated games_dict with its categorized content.

        Extracts game name and file type from filename, then adds the file to the
        appropriate category (save, state, or state_screen) in games_dict.

        The dict has one key per unique file "stem". Retroarch emulator cores should name files with similar patterns:
            - "game(stem)".srm
            - "game(stem).state"
            - "game(stem).
        Specials: 
            - melonDS uses .ml{n}.
            - regular DS is .dsv or .sav. (all "saves" are captured under the else block)

        Args:
            file_path: Path object for the file to process
            platform_name: Name of the platform directory
            games_dict: Dictionary to update with file information

        Returns:
            Updated games_dict with file categorized and added
        """
        game_name, file_type = LibraryScanner._parse_game_file(file_path)

        # Initialize game entry if not seen before
        if game_name not in games_dict:
            games_dict[game_name] = {
                'path': file_path,
                'platform': platform_name,
                'saves': [],
                'states': [],
                'screens': []
            }

        # Categorize file
        if file_type == 'save':
            games_dict[game_name]['saves'].append(file_path)
        elif file_type == 'state':
            games_dict[game_name]['states'].append(file_path)
        elif file_type == 'state_screen':
            games_dict[game_name]['screens'].append(file_path)

        return games_dict

    @staticmethod
    def _load_local_saves_and_states(g: Game, file_info: dict):
        """Loads and populates local save and state files from file_info dict into a Game object."""

        g.add_local_saves(game_dict_entry=file_info)

        g.add_local_states(game_dict_entry=file_info)

    @staticmethod
    def _build_games_dict(files: List[Path], platform_name: str) -> dict:
        """Build a fresh games_dict, a dictionary containing the required data for each game:
        {game_name:
            {'platform': str,
            'saves': [],
            'states': [],
            'screens': []
            }
        }
        This is a factory function that checks all the files given to it.
        """
        games_dict = {}
        for file_path in files:
            games_dict = LibraryScanner._add_game_dict_entry(file_path, platform_name, games_dict)

        return games_dict
    # endregion

    SYNC_CONFLICT_PATTERN = SYNC_CONFLICT_PATTERN
    SCREENSHOT_PAIR_SECONDS = 60

    @staticmethod
    def find_syncthing_conflicts(sync_dirs: List[Path]) -> List[tuple[Path, Path, str | None]]:
        """(conflict copy, original path, short ID of the device that made the copy) for every Syncthing conflict file."""
        conflicts = []
        for sync_dir in sync_dirs:
            for conflict_path in sync_dir.rglob("*.sync-conflict-*"):
                match = LibraryScanner.SYNC_CONFLICT_PATTERN.match(conflict_path.name)
                if not (conflict_path.is_file() and match):
                    continue
                original_path = conflict_path.with_name(match["base"] + (match["ext"] or ""))
                if original_path.is_file():
                    conflicts.append((conflict_path, original_path, match["device"]))
        return conflicts

    @staticmethod
    def screenshot_conflict(conflict_path: Path, original_path: Path) -> Path | None:
        """The conflict copy of a state's `<state>.png` that Syncthing made in the same pull: same device, nearest timestamp within a minute."""
        def stamp(match: re.Match) -> datetime:
            return datetime.strptime(match["stamp"], "%Y%m%d-%H%M%S")

        state = LibraryScanner.SYNC_CONFLICT_PATTERN.match(conflict_path.name)
        copies = [(path, abs(stamp(match) - stamp(state)).total_seconds())
                  for path in original_path.parent.glob(f"{glob.escape(original_path.name)}.sync-conflict-*.png")
                  if (match := LibraryScanner.SYNC_CONFLICT_PATTERN.match(path.name)) and match["device"] == state["device"]]
        return min((c for c in copies if c[1] <= LibraryScanner.SCREENSHOT_PAIR_SECONDS), key=lambda c: c[1], default=(None,))[0]

    @staticmethod
    def find_flat_core_duplicates(sync_dirs: List[Path]) -> List[dict]:
        """Files that exist both directly in a platform folder and in a core folder of it."""
        duplicates = []
        for sync_dir in sync_dirs:
            for platform_dir in sorted(d for d in sync_dir.iterdir() if d.is_dir() and not d.name.startswith(".")):
                paths_by_name = defaultdict(list)
                for file_path in LibraryScanner._collect_games(platform_dir):
                    paths_by_name[file_path.name].append(file_path)
                duplicates += [{"platform": platform_dir.name, "file_name": name, "folders": sorted(p.parent.name for p in paths),
                                "paths": [str(p) for p in sorted(paths, key=lambda p: p.parent.name)]}
                               for name, paths in sorted(paths_by_name.items())
                               if platform_dir in {p.parent for p in paths} and len(paths) > 1]
        return duplicates

    # RomM - LocalLibrary interface
    @staticmethod
    def match_to_romm(games: List[Game],
                      romm_library: RetroGameServer,
                      unmatched_level: str = "DEBUG") -> None:
        """Match local games to RetroGameServer library entries. Allows passing an arbitrary list of games for incremental state updates.
        Uses platform information to narrow search space for efficiency.
        Currently performs exact name matching within platform. Future enhancement: fuzzy matching.
        """
        for game in games:
            # Narrow search to platform if available
            if game.platform:

                # Logic here checks for a column match to *fs_name*, not "name" from romm's api output.
                # This is because ROMM strips regions and rewrites the filename for a cleaned up name, while Retroarch save files and states use the filename directly.
                # For example: retroarch save srm: "Castlevania - Symphony of the Night (USA).srm", romm['name']: "Castlevania: Symphony of the Night"
                # romm_library.library columns: 'fs_name' (full romm filename including region and extension i.e. "Metal Slug X (USA).chd")
                #   I went with this way because it'd be reliable and broad enough, but there are other objects I could use.
                slugs = romm_library.romm_platforms(game.platform)
                logger.debug(f"{game.name} -- Platform {game.platform} searches RomM platforms {slugs} in order.")
                for slug in slugs:
                    matching_game_entry = [g for g in romm_library.library if g['platform_slug'] == slug
                                           and game.name in (g['fs_name'], Path(g['fs_name']).stem)]  # fs_name lacks an extension for multi-file games
                    if matching_game_entry:
                        break

                game.ambiguous_roms = []
                if len(matching_game_entry) > 1:
                    # e.g. "Foo.zip" and "Foo.nes": picking either one could pair the local files with the other ROM's saves on a later run
                    logger.warning(f"Not syncing {game.name} ({game.platform}): it matches {len(matching_game_entry)} RomM games "
                                   f"({', '.join(g['fs_name'] for g in matching_game_entry)}). Remove the duplicate in RomM.")
                    game.ambiguous_roms = matching_game_entry
                    game.is_matched = False
                elif matching_game_entry:
                    game.set_romm_data(matching_game_entry[0])
                else:
                    # Game not found in ROMM library
                    logger.log(unmatched_level, f"Could not match {game.name} with platform '{game.platform}' to ROMM server.")
                    game.is_matched = False

            else:
                logger.warning(f"Failed to match {game.name}. Games must be organized by platform/content directory. Check your local library structure.")

    # Helpers for watchdog sync
    @staticmethod
    def _parse_watchdog_events(event_paths: List[Path]) -> dict:
        """Parse a list of watchdog events and map them to existing games."""
        game_changed_files = {}  # (platform, game_name) -> set of Path objects

        # Pre-filter captured events for the relevant file changes.
        # If we don't do this, every chunk that syncthing pushes will get processed. The sync is robust enough to reject these, but it clutters the logs.
        for event_path in event_paths:
            game_key = LibraryScanner._detect_game_from_watchdog_event(event_path)
            game_changed_files.setdefault(game_key, set()).add(event_path)

        return game_changed_files

    @staticmethod
    def _platform_dir(file_path: Path) -> Path:
        """Platform directory of a save/state file, which is its grandparent when it sits in a core subfolder."""
        return file_path.parent.parent if normalize_core(file_path.parent.name) else file_path.parent

    @staticmethod
    def _detect_game_from_watchdog_event(event_path: Path) -> tuple[str, str]:
        """Extract (platform, game name) from watchdog event path.

        Note: Metadata files are already filtered by FileChangeHandler, so this receives only valid game files.
        """
        event = event_path.name
        logger.debug(f"[WATCHDOGSYNC] Found modified savedata: {event}.")
        return LibraryScanner._platform_dir(event_path).name, LibraryScanner._parse_game_file(event_path)[0]


def local_name(romm: SaveFile | SaveState) -> str:
    """Name a RomM file gets in the sync folder: MinArch can't read the timestamp Grout (MinUI) adds."""
    if romm.emulator in MINUI_TAGS:
        return LibraryScanner.WEBPLAYER_STAMP.sub("", romm.path.stem) + romm.path.suffix
    return romm.path.name
