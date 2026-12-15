"""Reading a raw dump directory (trace-raw.md Section 2) into numpy record arrays."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from r2t import raw


class FormatError(Exception):
    """The dump does not follow trace-raw.md."""


@dataclass
class RawDump:
    manifest: dict
    summary: dict | None
    strings: list[str]
    records: dict[str, np.ndarray]
    dropped_bytes: dict[str, int] = field(default_factory=dict)
    absent: list[str] = field(default_factory=list)
    # a record file in more than one form with equal contents (raw.record_bytes)
    warnings: list[str] = field(default_factory=list)
    # records of variable length (raw 1.14): the file's bytes (records' `offset` points into
    # them), and the count of records whose padding is not zero
    blobs: dict[str, bytes] = field(default_factory=dict)
    bad_padding: dict[str, int] = field(default_factory=dict)

    @property
    def partial(self) -> bool:
        return bool(self.manifest.get("filters", {}).get("partial"))

    @property
    def complete(self) -> bool:
        return self.summary is not None

    @property
    def keeps_programs(self) -> bool:
        """The dump keeps program records: not when filters.types is a list without
        "programs", nor when it does not write programs.bin (filters.records)."""
        types = (self.manifest.get("filters") or {}).get("types")
        if isinstance(types, list) and "programs" not in types:
            return False
        return "programs" not in self.absent

    def recorded(self, name: str) -> bool:
        """The dump records `name` (raw.NEW_RECORDS: a dump of their version or later whose
        filters keep the type)."""
        return name not in self.absent

    def array(self, name: str, i: int) -> bytes:
        """The byte array of record `i` of a file of variable length."""
        layout = self.manifest["records"][name]
        _, length = raw.variable_field(layout)
        rec = self.records[name][i]
        start = int(rec["offset"])
        return self.blobs[name][start:start + int(rec[length])]

    @property
    def ended(self) -> str | None:
        """summary.json `ended` (raw 1.14), or None (also before 1.14)."""
        if tuple(self.manifest.get("version", (1, 0))) < (1, 14):
            return None
        return (self.summary or {}).get("ended")


def load(raw_dir: Path) -> RawDump:
    """Reads every file of a dump. A partial last record is dropped (rule 7)."""
    manifest = raw.load_json(raw_dir / "manifest.json")
    if manifest is None:
        raise FormatError(f"{raw_dir}: no manifest.json")
    if manifest.get("format") != "r2raw":
        raise FormatError(f"{raw_dir}: format is {manifest.get('format')!r}, not r2raw")
    major = manifest.get("version", [None])[0]
    if major != raw.RAW_VERSION[0]:
        raise FormatError(f"{raw_dir}: raw version {manifest.get('version')} not supported")
    add_capacity(manifest)
    bridges_to_links(manifest)
    strings_path = raw_dir / "strings.txt"
    strings = strings_path.read_text().split("\n") if strings_path.exists() else []
    if strings and strings[-1] == "":
        strings.pop()
    summary = raw.load_json(raw_dir / "summary.json")
    dump = RawDump(manifest, summary, strings, {})
    version = tuple(manifest.get("version", (1, 0)))
    for name in raw.RECORD_FILES:
        layout = manifest.get("records", {}).get(name)
        # descs, blocks, waits (1.13), spawn_args (1.14): not recorded before their version, nor
        # when the filters drop them; else like the other files (a layout, and the file,
        # empty when there are no records)
        since = raw.NEW_RECORDS.get(name)
        if since is not None and (version < since or not kept(manifest, name)):
            dump.absent.append(name)
            dump.records[name] = np.zeros(0, dtype=raw.record_dtype(raw.LAYOUTS[name]))
            continue
        if layout is None and name in raw.OPTIONAL_RECORDS:
            dump.absent.append(name)
            dump.records[name] = np.zeros(0, dtype=raw.record_dtype(raw.LAYOUTS[name]))
            continue
        if layout is None:
            raise FormatError(f"manifest.records has no layout for {name}")
        check_layout(name, layout)
        dtype = raw.record_dtype(layout)
        try:
            data, warning = raw.record_bytes(raw_dir, name)
        except ValueError as e:
            raise FormatError(str(e)) from None
        if warning:
            dump.warnings.append(warning)
        if data is None:
            # A file that the dump does not write (filters.records, trace-raw 1.1) may be
            # absent; a written one must be there (an empty file is an empty table).
            written = (manifest.get("filters") or {}).get("records")
            if written is None or name in written:
                raise FormatError(f"{raw_dir}: the manifest lists the {name} records, but there is "
                                  f"no {name}.bin (or {name}.bin.zst, {name}.bin.gz)")
            dump.absent.append(name)
            dump.records[name] = np.zeros(0, dtype=dtype)
            continue
        if raw.variable_field(layout) is not None:
            records, dropped, bad = raw.read_variable(data, layout)
            dump.records[name], dump.blobs[name] = records, data
            if dropped:
                dump.dropped_bytes[name] = dropped
            if bad:
                dump.bad_padding[name] = bad
            continue
        whole = len(data) // dtype.itemsize * dtype.itemsize
        if whole != len(data):
            dump.dropped_bytes[name] = len(data) - whole
        # A view of the file's bytes, without the copy that slicing would make.
        dump.records[name] = np.frombuffer(data, dtype=dtype, count=whole // dtype.itemsize)
    return dump


def kept(manifest: dict, name: str) -> bool:
    """The filters keep record type `name`: filters.types and filters.records (lists, or
    null for all) both allow it."""
    filters = manifest.get("filters") or {}
    return all(not isinstance(filters.get(k), list) or name in filters[k]
               for k in ("types", "records"))


def ratio(value) -> float | None:
    """A `[num, den]` rational (or a number) as a float; None stays None."""
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        return value[0] / value[1]
    return float(value)


def add_capacity(manifest: dict) -> None:
    """Every resource gets `capacity` (slots per core cycle, float or None) and `clock`
    (float): raw 1.7 gives them as rationals; up to 1.6 `capacity` = `lanes`, and a 1.0
    dump has one lane per resource with a rate (trace-raw header)."""
    for r in manifest.get("resources", []):
        if "capacity" in r:
            r["capacity"] = ratio(r["capacity"])
        else:
            lanes = r.get("lanes", None if r.get("rate") is None else 1)
            r["capacity"] = None if lanes is None else float(lanes)
        r["clock"] = ratio(r.get("clock")) or 1.0
        r.setdefault("beat_bytes", None)
        r.setdefault("rates", None)


def bridges_to_links(manifest: dict) -> None:
    """A 1.0 or 1.1 dump's `bridges` as 1.2 `links` (trace-raw 3.1.1, trace-format 4.1):
    from = side a (the child side), to = side b, ab = up. The bridge resources' roles and
    the end attachments' component type become those of a link."""
    if "links" in manifest or "bridges" not in manifest:
        return
    atts, res, buses = manifest["attachments"], manifest["resources"], manifest["buses"]
    mem_of = {mem["path"]: mem["id"] for mem in manifest.get("memories", [])}
    links = []
    for br in manifest.pop("bridges"):
        a, b = atts[br["a"]], atts[br["b"]]
        rate = res[br["ab"]]["rate"] if br["ab"] is not None else None
        links.append({
            "id": br["id"], "path": br["path"], "node": buses[a["bus"]]["node"],
            "control": buses[a["bus"]]["control"], "from_bus": a["bus"], "to_bus": b["bus"],
            "from_attachment": br["a"], "to_attachment": br["b"], "ab": br["ab"], "ba": br["ba"],
            "bw_bytes": None if rate is None else rate[0] / rate[1],
            "beat_bytes": res[br["ab"]].get("beat_bytes") if br["ab"] is not None else None,
            "latency": br["latency"],
            "cache": mem_of.get(br["path"]) if br["type"] == "cache" else None,
        })
    manifest["links"] = links
    for r in res:
        if r["role"]["type"] == "bridge":
            r["role"] = {"type": "link", "link": r["role"]["bridge"], "dir": r["role"]["dir"]}
    for a in atts:
        if a["component_type"] == "bridge":
            a["component_type"] = "link"


def check_layout(name: str, layout: list[list[str]]) -> None:
    """The manifest layout must start with the Section 4 fields (the charges: of 1.6 or of
    1.7); later fields are allowed, and a later version may give a pad field a name and a
    meaning (raw 1.10: programs `pad2` is `image`). A byte array is `u8[N]`, or (raw 1.14)
    `u8[NAME]` as the last field."""
    expected = raw.LAYOUTS[name]
    try:
        variable = raw.variable_field(layout)
        fixed = layout[:-1] if variable else layout
        head = [[f[0], raw.field_type(f[1])] for f in fixed[: len(expected)]]
        if variable:
            head.append([layout[-1][0], layout[-1][1]])
    except (KeyError, ValueError):
        raise FormatError(f"layout of {name} has an unknown field type: {layout}") from None
    want = [[f[0], f[1] if raw.variable_field(expected) and f is expected[-1]
             else raw.field_type(f[1])] for f in expected]
    same = len(head) == len(want) and all(
        h == e or (e[0].startswith("pad") and h[1] == e[1]) for h, e in zip(head, want))
    if not same and not (name == "charges" and [list(f) for f in layout[:8]] == raw.CHARGES_17):
        raise FormatError(f"layout of {name} does not match trace-raw "
                          f"v{raw.RAW_VERSION[0]}.{raw.RAW_VERSION[1]}: {layout}")


def nullable(records: np.ndarray, name: str) -> tuple[np.ndarray, np.ndarray]:
    """(values, null mask) of a field; null is the maximum value of the type."""
    values = records[name]
    return values, values == raw.null_of(values.dtype)


def save_json(path: Path, obj: dict) -> None:
    path.write_text(json.dumps(obj, indent=1))
