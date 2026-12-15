"""The raw dump format of trace-raw.md v1.14 (reads 1.0 to 1.13): record layouts, null values, file
access."""

from __future__ import annotations

import gzip
import json
import re
from pathlib import Path

import numpy as np
import zstandard

RAW_VERSION = (1, 14)

# Record layouts of trace-raw.md Section 4, as [name, type] in file order.
LAYOUTS: dict[str, list[list[str]]] = {
    "tasks": [
        ["gid", "u32"], ["nu", "u16"], ["src_nu", "u16"], ["pe", "u16"],
        ["opcode", "u16"], ["version", "u32"], ["label", "u64"],
        ["dst_base", "u64"], ["dst_len", "u64"], ["call", "u64"],
        ["invoke", "u64"], ["ready", "u64"], ["issue", "u64"],
        ["complete", "u64"], ["retire", "u64"], ["queued", "u64"],
        ["sent", "u64"],
    ],
    "chunks": [
        ["gid", "u32"], ["index", "u32"], ["start", "u64"], ["end", "u64"],
        ["culprit", "u16"], ["queue_culprit", "u16"], ["pad", "u32"],
    ],
    "deps": [
        ["consumer", "u32"], ["producer", "u32"], ["resolved", "u64"],
        ["index", "u16"], ["state", "u8"], ["flags", "u8"], ["pad", "u32"],
    ],
    "charges": [
        ["start", "u64"], ["amount", "u64"], ["span", "u32"], ["cycles", "u32"],
        ["gid", "u32"], ["resource", "u16"], ["dir", "u8"], ["msg", "u8"],
    ],
    "programs": [
        ["nu", "u16"], ["pad", "u16"], ["name", "u32"], ["spawn", "u32"],
        ["pad2", "u32"], ["start", "u64"], ["end", "u64"],
    ],
    "marks": [["time", "u64"], ["name", "u32"], ["nu", "u16"], ["pad", "u16"]],
    "entries": [
        ["start", "u64"], ["end", "u64"], ["base", "u64"], ["len", "u64"], ["gid", "u32"],
        ["version", "u32"], ["nu", "u16"], ["peer", "u16"], ["table", "u8"], ["flags", "u8"],
        ["pad", "u16"],
    ],
    # raw 1.13: the run-time values of the source map (all three optional)
    "descs": [["gid", "u32"], ["opcode", "u16"], ["args_bytes", "u16"], ["area", "u8[48]"]],
    "blocks": [
        ["gid", "u32"], ["kind", "u8"], ["pad", "u8"], ["bytes", "u16"], ["kernel", "u16"],
        ["pad2", "u16"], ["data", "u8[96]"],
    ],
    "waits": [
        ["start", "u64"], ["end", "u64"], ["base", "u64"], ["version", "u32"],
        ["producer", "u32"], ["pc", "u32"], ["call_path", "u32"], ["nu", "u16"], ["pad", "u16"],
        ["pad2", "u32"],
    ],
    # raw 1.14: the whole argument struct of each started program (records of variable length)
    "spawn_args": [["gid", "u32"], ["bytes", "u32"], ["data", "u8[bytes]"]],
}

# Version 1.7 names two charge fields after their new meaning (trace-raw 4.4): the u32 at
# offset 20 is `usage` (slots x 65536, was lane-cycles `cycles`) and the u8 at offset 31 is
# `sub` (a message kind or a rate class, was `msg`). The layout is otherwise unchanged.
CHARGES_17 = [
    ["start", "u64"], ["amount", "u64"], ["span", "u32"], ["usage", "u32"],
    ["gid", "u32"], ["resource", "u16"], ["dir", "u8"], ["sub", "u8"],
]
USAGE_ONE = 65536   # usage of one slot (raw 1.7)

# Record files that a dump of an earlier version does not list (read as absent).
OPTIONAL_RECORDS = {"entries"}
# Record files new in raw 1.13 and 1.14, by the version that brings them: not recorded before
# it; from it written (empty when there are no records) unless the filters drop them.
NEW_RECORDS = {"descs": (1, 13), "blocks": (1, 13), "waits": (1, 13), "spawn_args": (1, 14)}
# blocks.kind (raw 1.13)
BLOCK_MUON, BLOCK_SPAWN_ARGS = 0, 1

# The Neutrino tables of entries.bin (trace-raw 4.7), by code; the manifest's capacity keys.
ENTRY_TABLES = ["pending", "versions", "inbound_refs", "inbound_invokes", "outbound_deps",
                "outbound_invokes"]

RECORD_FILES = tuple(LAYOUTS)

_NUMPY_TYPES = {"u8": "<u1", "u16": "<u2", "u32": "<u4", "u64": "<u8"}

# The message kinds of r2-sim's first real dump (the manifest gives them; the converter
# reads them from there).
MESSAGE_KINDS = [
    "Await", "AwaitAck", "Resolve", "Start", "Return", "Invoke", "VersionReset", "InvokeAck",
    "RetryAck", "Reject", "PCrdGrant",
]

DIR_READ, DIR_WRITE, DIR_WORK = 0, 1, 2

# summary.json `ended` (raw 1.14)
ENDED = ("finished", "fatal", "panic")

# A byte array whose length is an earlier field of the record (raw 1.14): u8[NAME]
_VARIABLE = re.compile(r"u8\[([A-Za-z_]\w*)\]$")
VARIABLE_ALIGN = 8                         # a variable record is zero-padded to a multiple


def field_type(kind: str) -> str | tuple[str, tuple[int]]:
    """The numpy type of a layout field type: `u8`, `u16`, `u32`, `u64`, or a byte array
    `u8[N]` (raw 1.13). Another type (also `u8[NAME]`): KeyError or ValueError."""
    if kind.startswith("u8[") and kind.endswith("]"):
        return (_NUMPY_TYPES["u8"], (int(kind[3:-1]),))
    return _NUMPY_TYPES[kind]


def variable_field(layout: list[list[str]]) -> tuple[str, str] | None:
    """(the byte array, its length field) of a layout whose last field is `u8[NAME]` (raw
    1.14), else None. NAME must be an earlier unsigned field: else ValueError."""
    if not layout:
        return None
    match = _VARIABLE.match(layout[-1][1])
    if match is None:
        return None
    length = match.group(1)
    if not any(name == length and kind in _NUMPY_TYPES for name, kind in layout[:-1]):
        raise ValueError(f"u8[{length}] needs an earlier unsigned field {length}")
    return layout[-1][0], length


def record_dtype(layout: list[list[str]]) -> np.dtype:
    """The packed little-endian numpy dtype of a record layout. A layout of variable length
    (variable_field): the fields before the byte array, then `offset` (u64), the start of
    the array in the file's bytes (read_variable)."""
    if variable_field(layout) is None:
        return np.dtype([(name, field_type(kind)) for name, kind in layout])
    return np.dtype([(name, field_type(kind)) for name, kind in layout[:-1]]
                    + [("offset", "<u8")])


def head_dtype(layout: list[list[str]]) -> np.dtype:
    """The packed dtype of the fields before the byte array of a variable layout."""
    return np.dtype([(name, field_type(kind)) for name, kind in layout[:-1]])


def padded(size: int) -> int:
    """`size` rounded up to a multiple of VARIABLE_ALIGN."""
    return -(-size // VARIABLE_ALIGN) * VARIABLE_ALIGN


def read_variable(data: bytes, layout: list[list[str]]) -> tuple[np.ndarray, int, int]:
    """The records of a file of variable length (record_dtype: `offset` points into `data`),
    the bytes of a partial last record (dropped), and the count of records whose padding is
    not zero."""
    _, length = variable_field(layout)
    head = head_dtype(layout)
    at = head.fields[length][1]
    size = head.fields[length][0].itemsize
    starts: list[int] = []
    bad_padding = 0
    pos, n = 0, len(data)
    while pos + head.itemsize <= n:
        end = pos + head.itemsize + int.from_bytes(data[pos + at:pos + at + size], "little")
        if pos + padded(end - pos) > n:
            break
        starts.append(pos)
        if data[end:pos + padded(end - pos)].strip(b"\0"):
            bad_padding += 1
        pos += padded(end - pos)
    out = np.zeros(len(starts), dtype=record_dtype(layout))
    if starts:
        index = np.asarray(starts, dtype=np.int64)[:, None] + np.arange(head.itemsize)
        heads = np.frombuffer(data, dtype=np.uint8)[index].reshape(-1).view(head)
        for name in head.names:
            out[name] = heads[name]
        out["offset"] = np.asarray(starts, dtype=np.uint64) + head.itemsize
    return out, n - pos, bad_padding


def variable_bytes(heads: np.ndarray, arrays: list[bytes], layout: list[list[str]]) -> bytes:
    """The file content of records of variable length: per record its fields before the byte
    array (`heads`, with the fields of head_dtype), the array, and zero padding."""
    head = head_dtype(layout)
    rows = np.zeros(len(heads), dtype=head)
    for name in head.names:
        rows[name] = heads[name]
    data = rows.tobytes()
    parts = []
    for i, array in enumerate(arrays):
        record = data[i * head.itemsize:(i + 1) * head.itemsize] + array
        parts.append(record + bytes(padded(len(record)) - len(record)))
    return b"".join(parts)


def null_of(dtype: np.dtype) -> int:
    """The null value of an unsigned field type: all bits one."""
    return int(np.iinfo(dtype).max)


# A record file: plain, zstd (r2sim --trace-zstd), or gzip (a dump compressed after the run).
RECORD_SUFFIXES = (".bin", ".bin.zst", ".bin.gz")


def file_forms(raw_dir: Path, name: str) -> list[Path]:
    """The files of record file `name` that exist, in RECORD_SUFFIXES order."""
    return [p for p in (raw_dir / f"{name}{s}" for s in RECORD_SUFFIXES) if p.exists()]


def file_path(raw_dir: Path, name: str) -> Path | None:
    """The path of record file `name` (plain, .zst or .gz; the first form that exists), or
    None if absent."""
    forms = file_forms(raw_dir, name)
    return forms[0] if forms else None


def record_bytes(raw_dir: Path, name: str) -> tuple[bytes | None, str | None]:
    """The content of record file `name` (None if absent), and a warning. A file in more than
    one form: all forms are read; with equal contents the first form's (plain, then .zst,
    then .gz) and a warning; with different contents a ValueError (which one holds the run
    is not known)."""
    forms = file_forms(raw_dir, name)
    if not forms:
        return None, None
    data = read_bytes(forms[0])
    if len(forms) == 1:
        return data, None
    names = ", ".join(p.name for p in forms)
    if any(read_bytes(p) != data for p in forms[1:]):
        raise ValueError(f"{raw_dir}: {name} is there in more than one form ({names}) with "
                         "different contents; keep one of them")
    return data, (f"{raw_dir}: {name} is there in more than one form ({names}) with equal "
                  f"content; reading {forms[0].name}")


def read_bytes(path: Path) -> bytes:
    """The content of a record file; a .zst file is one zstd stream, a .gz file gzip (read
    through its members); both are decompressed in memory, not on disk."""
    if path.suffix == ".gz":
        with gzip.open(path, "rb") as f:
            return f.read()
    data = path.read_bytes()
    if path.suffix != ".zst":
        return data
    reader = zstandard.ZstdDecompressor().stream_reader(data, read_across_frames=True)
    with reader:
        return reader.read()


def write_records(raw_dir: Path, name: str, records: np.ndarray | bytes,
                  compress: bool) -> Path:
    """Writes a record array (or the bytes of variable records) as `name.bin` (or
    `name.bin.zst`)."""
    data = records if isinstance(records, bytes) else records.tobytes()
    if compress:
        path = raw_dir / f"{name}.bin.zst"
        path.write_bytes(zstandard.ZstdCompressor(level=3).compress(data))
    else:
        path = raw_dir / f"{name}.bin"
        path.write_bytes(data)
    return path


def load_json(path: Path) -> dict | None:
    """A JSON file, or None if absent."""
    if not path.exists():
        return None
    return json.loads(path.read_text())
