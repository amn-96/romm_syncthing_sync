"""Which core wrote a RetroArch save state, read from the core's own header inside the file.

A state may be RZIP-compressed (v1 zlib, v2 zstd chunks) and wrapped in RetroArch's RASTATE container, whose MEM chunk
holds the core's data. Forks of one emulator share its format, so this names the emulator family's core id; `fits` matches it to a core folder."""
import struct
import zlib
from pathlib import Path

import zstandard

# (prefix of the core's data, core id as cores.normalize_core spells it)
PREFIXES = ((b"GENPLUS-GX", "genesis_plus_gx"), (b"STv4 PCSX", "pcsx_rearmed"), (b"#!s9xsnp", "snes9x"), (b"FCS\xff", "fceumm"),
            (b"M64+SAVE", "mupen64plus_next"), (b"SaveStart", "ppsspp"), (b"DUCC", "swanstation"), (b"MDFNSVST", "mednafen"))
# markers found near the start instead
MARKERS = ((b"info-magic", "gpsp"), (b"bgatrb", "gambatte"))
MGBA_VERSIONS = range(0x01000000, 0x01000100)  # mGBA's state starts with its version word, 0x01000000 + n
HEAD_BYTES = 64


def decompressed(raw: bytes) -> bytes:
    """The first chunk of an RZIP file (enough for the header), or the bytes unchanged."""
    if not raw.startswith(b"#RZIPv"):
        return raw
    size = struct.unpack_from("<I", raw, 20)[0]
    chunk = raw[24:24 + size]
    if raw[6] == 1:
        return zlib.decompress(chunk)
    return zstandard.ZstdDecompressor().decompressobj().decompress(chunk)


def core_data(raw: bytes) -> bytes:
    """The core's own bytes: the MEM chunk of a RASTATE container, or the whole state."""
    if not raw.startswith(b"RASTATE"):
        return raw
    pos = 8
    while pos + 8 <= len(raw):
        chunk_id, size = raw[pos:pos + 4], struct.unpack_from("<I", raw, pos + 4)[0]
        if chunk_id == b"MEM ":
            return raw[pos + 8:pos + 8 + size]
        pos += 8 + (size + 7) // 8 * 8
    return b""


def state_core(path: Path) -> str | None:
    """Core id of the emulator that wrote the state, or None when its header is not one we know."""
    try:
        head = core_data(decompressed(path.read_bytes()))[:HEAD_BYTES]
    except (OSError, zlib.error, zstandard.ZstdError, struct.error):
        return None
    if found := next((core for prefix, core in PREFIXES if head.startswith(prefix)), None):
        return found
    if found := next((core for marker, core in MARKERS if marker in head), None):
        return found
    return "mgba" if len(head) >= 4 and struct.unpack_from("<I", head)[0] in MGBA_VERSIONS else None


def fits(detected: str, core: str) -> bool:
    """Whether a core folder's core can load a state of the detected family (mednafen -> mednafen_pce_fast, genesis_plus_gx -> its wide build)."""
    return core == detected or core.startswith(f"{detected}_")
