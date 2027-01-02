"""Configuration management using environment variables."""
import os
import sys
import logging
from collections import deque
from pathlib import Path
from typing import Optional
from loguru import logger
from .library.romm_api_func import RommUser
from dotenv import load_dotenv

load_dotenv()


# File filtering constants
METADATA_FILE_FILTERS = [
    "sync-conflict",
    "syncthing",
    ".stfolder",
    ".stversions",
    ".stignore",
    ".DS_Store",
    "._",
    "~",
]

# Files that sometimes land next to saves (thumbnails, notes, backups) but are never saves. Archives (zip, 7z) are not listed: some systems save as one.
IGNORED_EXTENSIONS = {".txt", ".log", ".md", ".nfo", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".bak", ".tmp", ".opts"}


class Config:
    """Application configuration from environment variables with sensible defaults.

    All values are read from environment variables at container startup.
    Bind mount paths are hardcoded since they're defined in docker-compose.
    """

    def __init__(self,
                 romm_credentials: RommUser = RommUser(),
                 save_sync_dir: Path | None = Path("/syncdata/saves") if os.getenv("SAVE_SYNC_FOLDER") else None,   # docker bind mount
                 state_sync_dir: Path | None = Path("/syncdata/states") if os.getenv("STATE_SYNC_FOLDER") else None,  # docker bind mount
                 all_sync_dir: Path | None = Path("/syncdata") if os.getenv("ALL_SYNC_FOLDER") else None,  # docker bind mount
                 external_emu_dir: Path | None = Path("/external_emu") if os.getenv("STANDALONE_EMU_SYNC_FOLDER") else None,  # docker bind mount
                 watchdog_delay_seconds: int = int(os.getenv("WATCHDOG_DELAY_SECONDS", "60")),
                 sync_mode: str = os.getenv("SYNC_MODE", "watch"),
                 full_initial_sync: str = os.getenv("FULL_INITIAL_SYNC", "true").lower(),
                 force_push_sync: bool = os.getenv("FORCE_PUSH_SYNC", "false").lower() == "true",
                 sync_interval_seconds: int = int(os.getenv("SYNC_INTERVAL_SECONDS", "1800")),
                 pull_interval_seconds: int = int(os.getenv("PULL_INTERVAL_SECONDS", "1800")),
                 full_pull_interval_hours: float = float(os.getenv("FULL_PULL_INTERVAL_HOURS", "24")),
                 log_db_retention_days: int = int(os.getenv("LOG_DB_RETENTION_DAYS", "90")),
                 platform_map: Path | None = Path("/config/platform_mapping.yaml") if os.getenv("PLATFORM_MAP_FILE") else None,
                 log_level: str = os.getenv("LOG_LEVEL", "INFO"),
                 push_only: bool = os.getenv("PUSH_ONLY", "false").lower() == "true",
                 snapshots: bool | None = os.getenv("ROMM_SNAPSHOTS").lower() == "true" if os.getenv("ROMM_SNAPSHOTS") else None,
                 channel_name: str = os.getenv("ROMM_SYNC_CHANNEL_NAME") or "RomM-Syncthing-Sync",
                 data_dir: Path = Path(os.getenv("DATA_DIR", "/data")),
                 webui_port: int = int(os.getenv("WEBUI_PORT", "8080")),
                 webui_username: str = os.getenv("WEBUI_USERNAME", ""),
                 webui_password: str = os.getenv("WEBUI_PASSWORD", ""),
                 webui_api_key: str = os.getenv("WEBUI_API_KEY", ""),
                 romm_public_url: str = os.getenv("ROMM_PUBLIC_URL") or os.getenv("ROMM_URL", ""),
                 syncthing_url: str = os.getenv("SYNCTHING_URL", ""),
                 syncthing_api_key: str = os.getenv("SYNCTHING_API_KEY", ""),
                 syncthing_folder_group: str = os.getenv("SYNCTHING_SYNC_FOLDER_GROUP", "RomM-Syncthing-Sync")):
        """Initialize config from environment variables."""

        # ROMM API Configuration
        self.ROMM_CREDENTIALS: RommUser = romm_credentials

        # Sync Configuration
        self.SAVE_SYNC_DIR: Path | None = save_sync_dir
        self.STATE_SYNC_DIR: Path | None = state_sync_dir
        self.ALL_SYNC_DIR: Path | None = all_sync_dir
        self.EXTERNAL_EMU_DIR: Path | None = external_emu_dir  # emulators with their own save layout; staged into DATA_DIR, never a sync folder
        self.SYNC_MODE: str = sync_mode
        self.FULL_INITIAL_SYNC: str = full_initial_sync  # "true", "false", or "force" for initial only
        self.FORCE_PUSH_SYNC: bool = force_push_sync  # for normal sync functionality
        self.SYNC_INTERVAL_SECONDS: int = sync_interval_seconds
        self.WATCHDOG_DELAY_SECONDS: int = watchdog_delay_seconds
        self.PULL_INTERVAL_SECONDS: int = pull_interval_seconds  # (watch mode) how often RomM is checked for changes
        self.FULL_PULL_INTERVAL_HOURS: float = full_pull_interval_hours  # (watch mode) a full pull pass even if RomM looks unchanged; 0 = never
        self.LOG_DB_RETENTION_DAYS: int = log_db_retention_days
        self.PLATFORM_MAP_PATH: Path | None = platform_map
        self.PUSH_ONLY: bool = push_only  # also forced on by validate() when a sync folder is read-only
        self.PUSH_ONLY_BECAUSE: str | None = "PUSH_ONLY=true is set" if push_only else None
        # sync saves and states as snapshots in a RomM channel of their own (RomM 5.5+). None (unset) is settled by SnapshotSync from the database
        self.ROMM_SNAPSHOTS: bool | None = snapshots
        self.ROMM_SNAPSHOTS_SET: bool = snapshots is not None  # SnapshotSync overwrites ROMM_SNAPSHOTS; the web UI's notice needs what the user set
        self.ROMM_SYNC_CHANNEL_NAME: str = channel_name  # label of those channels in RomM

        # Web UI, local database and Syncthing
        self.DATA_DIR: Path = data_dir
        self.WEBUI_PORT: int = webui_port
        self.WEBUI_USERNAME: str = webui_username
        self.WEBUI_PASSWORD: str = webui_password
        self.WEBUI_API_KEY: str = webui_api_key  # bearer token for scripts; validate() requires all three web UI auth values or none
        self.ROMM_PUBLIC_URL: str = romm_public_url.rstrip("/")
        self.SYNCTHING_URL: str = syncthing_url.rstrip("/")
        self.SYNCTHING_API_KEY: str = syncthing_api_key
        self.SYNCTHING_SYNC_FOLDER_GROUP: str = syncthing_folder_group  # Syncthing folder group for shares the setup wizard makes

        # Logging Configuration
        self.LOG_LEVEL: str = log_level

        # Initialize logging with the specified level
        LoggingConfig.setup(log_level=self.LOG_LEVEL)

    def _validate_input_directories(self):
        """Validate that local library directories are configured correctly and exist within the container."""
        
        dir_errors = []
        # Validate sync directory configuration pattern
        # Valid patterns: (SAVE_SYNC_DIR + STATE_SYNC_DIR) XOR ALL_SYNC_DIR
        has_specific_dirs = self.SAVE_SYNC_DIR is not None and self.STATE_SYNC_DIR is not None
        has_all_dir = self.ALL_SYNC_DIR is not None

        if not (has_specific_dirs ^ has_all_dir):
            # edge case where none of them are present
            if self.SAVE_SYNC_DIR is None and self.STATE_SYNC_DIR is None and self.ALL_SYNC_DIR is None:
                dir_errors.append("No sync directories configured. Check your .env configuration.")
            else:
                dir_errors.append("Must specify either (SAVE_SYNC_DIR & STATE_SYNC_DIR) or ALL_SYNC_DIR, not both or neither.")
        
        if self.SAVE_SYNC_DIR and not self.SAVE_SYNC_DIR.exists():
            dir_errors.append(f"SAVE_SYNC_DIR does not exist: {self.SAVE_SYNC_DIR}")
        if self.STATE_SYNC_DIR and not self.STATE_SYNC_DIR.exists():
            dir_errors.append(f"STATE_SYNC_DIR does not exist: {self.STATE_SYNC_DIR}")
        if self.ALL_SYNC_DIR and not self.ALL_SYNC_DIR.exists():
            dir_errors.append(f"ALL_SYNC_DIR does not exist: {self.ALL_SYNC_DIR}")
        if self.EXTERNAL_EMU_DIR and not self.EXTERNAL_EMU_DIR.exists():
            dir_errors.append(f"EXTERNAL_EMU_DIR does not exist: {self.EXTERNAL_EMU_DIR}")
        
        return dir_errors

    @property
    def sync_dirs(self) -> list[Path]:
        return [d for d in (self.SAVE_SYNC_DIR, self.STATE_SYNC_DIR, self.ALL_SYNC_DIR) if d]

    @property
    def external_staging_dir(self) -> Path | None:
        return self.DATA_DIR / "external_emu" if self.EXTERNAL_EMU_DIR else None

    @property
    def watched_dirs(self) -> list[Path]:
        """Folders others write saves into. Not the staging dir: our own zips must not trigger syncs."""
        return [*self.sync_dirs, *filter(None, [self.EXTERNAL_EMU_DIR])]

    @property
    def scan_dirs(self) -> list[Path]:
        """Folders holding saves and states, staged external-emulator saves included."""
        return [*self.sync_dirs, *filter(None, [self.external_staging_dir])]

    @property
    def webui_open(self) -> bool:
        """No login is configured, so the web UI and API answer anyone who can reach the port."""
        return not (self.WEBUI_USERNAME or self.WEBUI_PASSWORD)

    def sync_dir_for(self, kind: str) -> Path:
        """Root sync directory that holds `kind` files ("save" or "state"). Files live in <root>/<platform>/."""
        return self.ALL_SYNC_DIR or (self.SAVE_SYNC_DIR if kind == "save" else self.STATE_SYNC_DIR)

    @property
    def sync_roots(self) -> dict[str, Path]:
        return {kind: self.sync_dir_for(kind) for kind in ("save", "state")}

    def validate(self):
        """Validate required configuration values.

        Raises:
            ValueError: If required configuration is missing or invalid.
        """
        errors = []

        if not self.ROMM_CREDENTIALS.url:
            errors.append("ROMM Host URL is required!")
        if self.ROMM_CREDENTIALS.auth_type == "api" and not self.ROMM_CREDENTIALS.api_token:
            errors.append("ROMM_API_TOKEN is required for api auth!")
        if self.ROMM_CREDENTIALS.auth_type == "http" and not self.ROMM_CREDENTIALS.user:
            errors.append("ROMM_USERNAME is required for http auth!")
        if self.ROMM_CREDENTIALS.auth_type == "http" and not self.ROMM_CREDENTIALS.password:
            errors.append("ROMM_PASSWORD is required for http auth!")

        webui_auth = (self.WEBUI_USERNAME, self.WEBUI_PASSWORD, self.WEBUI_API_KEY)
        if any(webui_auth) and not all(webui_auth):
            errors.append("Set all of WEBUI_USERNAME, WEBUI_PASSWORD and WEBUI_API_KEY, or none for an open web UI!")

        errors += self._validate_input_directories()

        if self.LOG_DB_RETENTION_DAYS <= 0:
            errors.append(f"LOG_DB_RETENTION_DAYS must be a positive number of days, got {self.LOG_DB_RETENTION_DAYS}.")

        if self.SYNC_MODE == "periodic":
            logger.warning("SYNC_MODE=periodic is deprecated and will be removed in a future release. Use SYNC_MODE=watch (the default).")

        read_only_dirs = [d for d in self.sync_dirs if d.exists() and not os.access(d, os.W_OK)]
        if read_only_dirs:
            logger.warning(f"Sync folder(s) not writable: {', '.join(map(str, read_only_dirs))}. Running push-only.")
            self.PUSH_ONLY = True
            self.PUSH_ONLY_BECAUSE = f"a sync folder is read-only ({', '.join(d.name for d in read_only_dirs)})"

        # Validate the user's platform mapping file (optional)
        if (self.PLATFORM_MAP_PATH is not None) and (not self.PLATFORM_MAP_PATH.exists()):
            logger.warning(f"Platform mapping file not found: {self.PLATFORM_MAP_PATH}. Using the bundled mapping only.")
            self.PLATFORM_MAP_PATH = None  # the user file is optional
        
        if errors:
            raise ValueError(f"Configuration errors: {', '.join(errors)}")

        return True


# Global config singleton
_config: Optional[Config] = None


def get_config() -> Config:
    """Get the global Config instance. The first call to initialize the config is in main.py.

    Auto-initializes from environment variables on first call if not already set.
    This allows internal functions to get the config without needing to pass it around.
    """
    global _config
    if _config is None:
        _config = Config()
        _config.validate()
    return _config


class LoggingConfig:
    """Centralized logging configuration using loguru."""

    _initialized = False
    LOG_BUFFER: deque[str] = deque(maxlen=2000)

    @classmethod
    def _get_filter_func(cls, log_level: str):
        """Conditional configuration for watchdog and requests because
        their matching levels are too verbose for INFO and DEBUG.
        Using the custom TRACE level to allow the option to see them.

        Returns a filter function that implements per-library level control.
        """
        def filter_func(record):
            # For intercepted stdlib logs, check the 'name' in extra dict
            # For native loguru logs, use record["name"]
            module = record.get("extra", {}).get("stdlib_name", record["name"])

            if log_level == "TRACE":
                # TRACE: Set watchdog/inotify to INFO (their debug is too verbose for our trace)
                # and requests/urllib to INFO (they log requests at INFO)
                if module.startswith("watchdog"):
                    return record["level"].no >= 20  # INFO and above
                if module.startswith(("requests", "urllib3")):
                    return record["level"].no >= 20  # INFO and above
            elif log_level == "DEBUG":
                # DEBUG: Set watchdog/inotify to INFO and requests to WARNING
                if module.startswith("watchdog"):
                    return record["level"].no >= 20  # INFO and above
                if module.startswith(("requests", "urllib3")):
                    return record["level"].no >= 30  # WARNING and above
            elif log_level == "INFO":
                # INFO: Set requests/urllib to WARNING
                if module.startswith(("requests", "urllib3")):
                    return record["level"].no >= 30  # WARNING and above
            # For all other levels (WARNING, ERROR, CRITICAL) or modules, use global level
            return True

        return filter_func

    @classmethod
    def setup(cls, log_level: str | None = None):
        """Configure loguru logging and return logger instance.
        """

        if log_level is None:
            log_level = os.getenv("LOG_LEVEL", "INFO").upper()
        else:
            log_level = log_level.upper()

        # Skip if already initialized with the same level
        if cls._initialized and hasattr(cls, '_current_level') and cls._current_level == log_level:
            return logger

        # Allow reconfiguration if level changed
        cls._current_level = log_level

        # Remove default handler
        logger.remove()

        # Custom format function with module-colored timestamps
        def format_record(record):
            module = record.get("extra", {}).get("stdlib_name", record["name"])
            level_name = record["level"].name

            # Color code timestamp based on module
            if module.startswith("watchdog"):
                timestamp_colored = "<light-blue>{time:YYYY-MM-DD HH:mm:ss}</light-blue>"
            elif module.startswith(("requests", "urllib3", "src.library.romm_api_func")):
                timestamp_colored = "<magenta>{time:YYYY-MM-DD HH:mm:ss}</magenta>"
            elif module.startswith("src.sync.sync_orchestrator"):
                timestamp_colored = "<light-red>{time:YYYY-MM-DD HH:mm:ss}</light-red>"
            elif module.startswith(("src.library.library_classes", "src.library.games_class")):
                timestamp_colored = "<light-magenta>{time:YYYY-MM-DD HH:mm:ss}</light-magenta>"
            else:
                # App code - use default terminal color
                timestamp_colored = "{time:YYYY-MM-DD HH:mm:ss}"

            # chose colors that should be equally visible in light and dark mode
            level_colors = {
                "TRACE": "dim",
                "DEBUG": "blue",
                "INFO": "",  # Default text color so it automatically adapts to light and dark mode
                "SUCCESS": "green",
                "WARNING": "yellow",
                "ERROR": "red",  
                "CRITICAL": "red"
            }
            level_color = level_colors.get(level_name, "")

            # Apply bold to CRITICAL separately
            if level_name == "CRITICAL":
                if level_color:
                    level_formatted = f"<bold><{level_color}>{{level: <8}}</{level_color}></bold>"
                else:
                    level_formatted = "<bold>{level: <8}</bold>"
            else:
                if level_color:
                    level_formatted = f"<{level_color}>{{level: <8}}</{level_color}>"
                else:
                    level_formatted = "{level: <8}"

            # Build format string. The timestamps are colored by module.
            return (
                f"{timestamp_colored} | "
                f"{level_formatted} | "
                "{message}\n{exception}"
            )

        # Add custom handler with our format and filter
        logger.add(
            sys.stderr,
            format=format_record,
            level=log_level if log_level != "TRACE" else 5,
            filter=cls._get_filter_func(log_level),
            colorize=True,
            diagnose=False,  # diagnose prints local variables, which would put credentials in the log
        )
        logger.add(
            cls.LOG_BUFFER.append,
            format=format_record,
            level=log_level if log_level != "TRACE" else 5,
            filter=cls._get_filter_func(log_level),
            colorize=True,  # the web UI turns the ANSI codes into the same colors
            diagnose=False,
        )

        # Intercept stdlib logging (for watchdog, requests, urllib3)
        # This redirects all stdlib logging to loguru
        class InterceptHandler(logging.Handler):
            def emit(self, record):
                # Get corresponding Loguru level if it exists
                try:
                    level = logger.level(record.levelname).name
                except ValueError:
                    level = record.levelno

                # Find caller from where the logged message originated
                frame, depth = logging.currentframe(), 2
                while frame and frame.f_code.co_filename == logging.__file__:
                    frame = frame.f_back
                    depth += 1

                # Pass the stdlib logger name in extra so the filter can use it
                logger.bind(stdlib_name=record.name).opt(depth=depth, exception=record.exc_info).log(level, record.getMessage())

        # Set up interception for stdlib logging
        logging.basicConfig(handlers=[InterceptHandler()], level=0)
        # Also set handlers on root logger to be safe
        logging.root.handlers = [InterceptHandler()]
        logging.root.setLevel(0)

        cls._initialized = True

        return logger
