"""RomM's content_hash of a save or state file."""
import hashlib
import io
import os
import struct
import zipfile
from pathlib import Path

import zstandard

ZIP_ZSTD = 93  # how PCSX2 packs save states; zipfile only reads it from Python 3.14
_md5_cache: dict[tuple[Path, int, int, int], str] = {}


def is_archive(path: Path) -> bool:
    """RomM treats a file as a zip archive only when its entries start at byte 0: a state that carries an archive after its own data is not one."""
    if not zipfile.is_zipfile(path):
        return False
    with zipfile.ZipFile(path) as archive:
        return min((info.header_offset for info in archive.infolist()), default=archive.start_dir) == 0


def _member_md5(archive: zipfile.ZipFile, member: zipfile.ZipInfo) -> str:
    if member.compress_type != ZIP_ZSTD:
        with archive.open(member) as content:
            return hashlib.file_digest(content, "md5").hexdigest()
    # the data follows the local header, whose name and extra field lengths sit at byte 26
    archive.fp.seek(member.header_offset + 26)
    archive.fp.seek(sum(struct.unpack("<HH", archive.fp.read(4))), os.SEEK_CUR)
    with zstandard.ZstdDecompressor().stream_reader(io.BytesIO(archive.fp.read(member.compress_size))) as content:
        return hashlib.file_digest(content, "md5").hexdigest()


def archive_md5(path: Path) -> str:
    """md5 over the "name:md5" lines of an archive's sorted non-directory members."""
    with zipfile.ZipFile(path) as archive:
        lines = [f"{name}:{_member_md5(archive, archive.getinfo(name))}" for name in sorted(archive.namelist()) if not name.endswith("/")]
    return hashlib.md5("\n".join(lines).encode()).hexdigest()


def file_md5(path: Path) -> str:
    """md5 of the bytes, or archive_md5 for a zip archive: the algorithm RomM uses for a save's or state's content_hash."""
    stat = path.stat()
    # ctime too: a device can deliver new content under an old mtime and the same size (see SYNC_STRATEGY.md, Android stale-modified-time bug), but any write
    # on this disk moves ctime, and nothing can set it back
    cache_key = (path, stat.st_mtime_ns, stat.st_size, stat.st_ctime_ns)
    if cache_key not in _md5_cache:
        if is_archive(path):
            _md5_cache[cache_key] = archive_md5(path)
        else:
            with open(path, "rb") as f:
                _md5_cache[cache_key] = hashlib.file_digest(f, "md5").hexdigest()
    return _md5_cache[cache_key]
