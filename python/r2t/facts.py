"""Fact tables other than charges and bins (trace-format.md Section 4.2). Vectorized."""

from __future__ import annotations

import numpy as np
import pyarrow as pa

from r2t.rawdump import nullable

TASK_TIMES = ("call", "invoke", "ready", "issue", "complete", "retire", "queued", "sent")


NUMPY_OF = {pa.int8(): np.int8, pa.int32(): np.int32, pa.int64(): np.int64,
            pa.uint32(): np.uint32, pa.uint64(): np.uint64}


def masked(values: np.ndarray, mask: np.ndarray, kind: pa.DataType) -> pa.Array:
    """A pyarrow array of `values` cast to `kind`, NULL where `mask`."""
    return pa.array(values.astype(NUMPY_OF[kind]), mask=mask, type=kind)


def present(gids: np.ndarray, refs: np.ndarray) -> np.ndarray:
    """For each ref, whether it is a gid in the sorted array `gids`."""
    if len(gids) == 0:
        return np.zeros(len(refs), dtype=bool)
    pos = np.minimum(np.searchsorted(gids, refs), len(gids) - 1)
    return gids[pos] == refs


def per_task_counts(gids: np.ndarray, refs: np.ndarray) -> np.ndarray:
    """Number of refs per task (gids sorted)."""
    ok = present(gids, refs)
    pos = np.searchsorted(gids, refs[ok])
    return np.bincount(pos, minlength=len(gids)).astype(np.int32)


def label_columns(label: np.ndarray, null: np.ndarray, schema: dict) -> dict[str, pa.Array]:
    """One column per label field; a field with an enum becomes a dictionary string."""
    cols: dict[str, pa.Array] = {}
    for f in schema.get("fields", []):
        mask = (1 << f["bits"]) - 1
        v = (label >> np.uint64(f["shift"])) & np.uint64(mask)
        if "enum" in f:
            names = list(f["enum"]) + ["other"]
            idx = np.minimum(v, len(names) - 1).astype(np.int32)
            cols[f["name"]] = pa.DictionaryArray.from_arrays(
                pa.array(idx, mask=null), pa.array(names))
        else:
            kind = pa.int32() if f["bits"] <= 31 else pa.int64()
            cols[f["name"]] = masked(v, null, kind)
    return cols


def tasks_table(rec: np.ndarray, label_schema: dict, lane_of_node: np.ndarray,
                lane_of_pe: np.ndarray, chunk_gids: np.ndarray,
                dep_consumers: np.ndarray) -> tuple[pa.Table, np.ndarray]:
    """The tasks table sorted by gid; also returns the sorted gids."""
    rec = rec[np.argsort(rec["gid"], kind="stable")]
    gids = rec["gid"].astype(np.int64)
    pe, pe_null = nullable(rec, "pe")
    lane = np.where(pe_null, lane_of_node[rec["nu"]],
                    lane_of_pe[np.where(pe_null, 0, pe)]).astype(np.int32)
    label, label_null = nullable(rec, "label")
    version, version_null = nullable(rec, "version")
    cols: dict[str, pa.Array] = {
        "gid": pa.array(gids.astype(np.int32)),
        "nu": pa.array(rec["nu"].astype(np.int32)),
        "src_nu": pa.array(rec["src_nu"].astype(np.int32)),
        "pe": masked(pe, pe_null, pa.int32()),
        "lane": pa.array(lane),
        "opcode": pa.array(rec["opcode"].astype(np.int32)),
        "label": masked(label, label_null, pa.uint64()),
    }
    cols.update(label_columns(label, label_null, label_schema))
    # processed 1.14: uint32 (raw ABI 4: epoch << 24 | count; an epoch of 128 or more sets bit 31)
    cols["version"] = masked(version, version_null, pa.uint32())
    cols["untracked"] = pa.array(untracked(rec))
    cols["dst_base"] = pa.array(rec["dst_base"], type=pa.uint64())
    cols["dst_len"] = pa.array(rec["dst_len"], type=pa.uint64())
    cols["dst_mask"] = pa.array(dst_mask(rec), type=pa.uint32())
    pc, pc_null = optional_field(rec, "pc")
    cols["pc"] = masked(pc, pc_null, pa.int32())
    path, path_null = optional_field(rec, "call_path")
    cols["call_path"] = masked(path, path_null, pa.int32())
    for name in TASK_TIMES:
        values, null = nullable(rec, name)
        cols[name] = masked(values, null, pa.int64())
    cols["n_chunks"] = pa.array(per_task_counts(gids, chunk_gids))
    cols["n_deps"] = pa.array(per_task_counts(gids, dep_consumers))
    return pa.table(cols), gids


def untracked(rec: np.ndarray) -> np.ndarray:
    """Bit 0 of the task flags (raw 1.8); false for a task layout without `flags`."""
    if "flags" not in rec.dtype.names:
        return np.zeros(len(rec), bool)
    return (rec["flags"] & 1).astype(bool)


def dst_mask(rec: np.ndarray) -> np.ndarray:
    """The destination mask in granules (raw 1.9); all ones for a layout without it."""
    if "dst_mask" not in rec.dtype.names:
        return np.full(len(rec), 0xFFFFFFFF, np.uint32)
    return rec["dst_mask"].astype(np.uint32)


def optional_field(rec: np.ndarray, name: str) -> tuple[np.ndarray, np.ndarray]:
    """(values, null mask) of a field that older layouts lack (all null there)."""
    if name not in rec.dtype.names:
        return np.zeros(len(rec), np.int64), np.ones(len(rec), bool)
    return nullable(rec, name)


def task_programs(tasks: np.ndarray, programs: np.ndarray) -> pa.Array:
    """The program that made each task (raw 1.10), in gid order: the program with
    nu = src_nu and start <= call <= end (end null: the end of the run); NULL if none. A
    Neutrino runs one program at a time. Program ids are the rows of programs_table."""
    tasks = tasks[np.argsort(tasks["gid"], kind="stable")]
    return programs_at(tasks["src_nu"], tasks["call"], programs)


def programs_at(nus: np.ndarray, times: np.ndarray, programs: np.ndarray) -> pa.Array:
    """Per (nu, time): the program of that Neutrino with start <= time <= end (end null:
    the end of the run), as a row of programs_table; NULL if none."""
    programs = programs[np.lexsort((programs["start"], programs["nu"]))]
    end, end_null = nullable(programs, "end")
    end = np.where(end_null, np.iinfo(np.int64).max, end.astype(np.int64))
    nu = programs["nu"].astype(np.int64)
    src = nus.astype(np.int64)
    at = times.astype(np.int64)
    # The last program of the node that started at or before the time (one sorted key: nu
    # above bit 40, cycles below).
    pos = np.searchsorted(nu * (1 << 40) + programs["start"].astype(np.int64),
                          src * (1 << 40) + at, side="right") - 1
    found = pos >= 0
    pos = np.where(found, pos, 0)
    # end inclusive: with zero instruction costs a program's last invokes and its return are
    # in the same cycle (a node's next start comes at least one cycle after)
    if len(programs):
        found &= (nu[pos] == src) & (at <= end[pos])
    return masked(pos, ~found, pa.int32())


def byte_column(area: np.ndarray, length: np.ndarray) -> pa.Array:
    """A binary column: per row the first `length` bytes (at most the area's width) of a
    fixed byte array field."""
    n = np.minimum(length.astype(np.int64), area.shape[1])
    keep = np.arange(area.shape[1])[None, :] < n[:, None]
    offsets = np.concatenate([[0], np.cumsum(n)]).astype(np.int32)
    data = np.ascontiguousarray(area[keep])
    return pa.Array.from_buffers(pa.binary(), len(n),
                                 [None, pa.py_buffer(offsets), pa.py_buffer(data)])


def descs_table(rec: np.ndarray) -> pa.Table:
    """The argument areas of the RV tasks' descriptors (raw 1.13), sorted by gid. `args`:
    the area as the program wrote it, args_bytes long (at most the 48 bytes recorded)."""
    rec = rec[np.argsort(rec["gid"], kind="stable")]
    return pa.table({
        "gid": pa.array(rec["gid"].astype(np.int32)),
        "opcode": pa.array(rec["opcode"].astype(np.int32)),
        "args_bytes": pa.array(rec["args_bytes"].astype(np.int32)),
        "args": byte_column(rec["area"], rec["args_bytes"]),
    })


def blocks_table(rec: np.ndarray) -> pa.Table:
    """Argument blocks (raw 1.13), sorted by (gid, kind): a Muon task's block (kind 0) and a
    started program's argument struct (kind 1). `data`: `bytes` long (at most 96 recorded)."""
    rec = rec[np.lexsort((rec["kind"], rec["gid"]))]
    kernel, kernel_null = nullable(rec, "kernel")
    return pa.table({
        "gid": pa.array(rec["gid"].astype(np.int32)),
        "kind": pa.array(rec["kind"].astype(np.int8)),
        "bytes": pa.array(rec["bytes"].astype(np.int32)),
        "kernel": masked(kernel, kernel_null, pa.int32()),
        "data": byte_column(rec["data"], rec["bytes"]),
    })


def spawn_args_table(rec: np.ndarray, blob: bytes | None) -> pa.Table:
    """The whole argument structs of the started programs (raw 1.14), sorted by gid. `data`:
    `bytes` long, from the file's bytes at each record's `offset`."""
    rec = rec[np.argsort(rec["gid"], kind="stable")]
    n = rec["bytes"].astype(np.int64)
    ends = np.cumsum(n)
    offsets = np.concatenate([[0], ends])
    shift = rec["offset"].astype(np.int64) - offsets[:-1]
    index = np.repeat(shift, n) + np.arange(int(offsets[-1]))
    data = np.frombuffer(blob or b"", dtype=np.uint8)[index]
    kind = pa.binary() if offsets[-1] < 2**31 else pa.large_binary()
    width = np.int32 if kind == pa.binary() else np.int64
    column = pa.Array.from_buffers(kind, len(n), [None, pa.py_buffer(offsets.astype(width)),
                                                  pa.py_buffer(np.ascontiguousarray(data))])
    return pa.table({
        "gid": pa.array(rec["gid"].astype(np.int32)),
        "bytes": pa.array(n),
        "data": column,
    })


def waits_table(rec: np.ndarray, programs: np.ndarray) -> pa.Table:
    """The nu.waits of the RV programs (raw 1.13), sorted by (nu, start); `program` as
    tasks.program, by the wait's start."""
    rec = rec[np.lexsort((rec["start"], rec["nu"]))]
    end, end_null = nullable(rec, "end")
    version, version_null = nullable(rec, "version")
    producer, producer_null = nullable(rec, "producer")
    pc, pc_null = nullable(rec, "pc")
    path, path_null = nullable(rec, "call_path")
    return pa.table({
        "nu": pa.array(rec["nu"].astype(np.int32)),
        "start": pa.array(rec["start"].astype(np.int64)),
        "end": masked(end, end_null, pa.int64()),
        "base": pa.array(rec["base"], type=pa.uint64()),
        "version": masked(version, version_null, pa.uint32()),
        "producer": masked(producer, producer_null, pa.int32()),
        "pc": masked(pc, pc_null, pa.int32()),
        "call_path": masked(path, path_null, pa.int32()),
        "program": programs_at(rec["nu"], rec["start"], programs),
    })


def chunks_table(rec: np.ndarray) -> pa.Table:
    rec = rec[np.lexsort((rec["index"], rec["gid"]))]
    cul, cul_null = nullable(rec, "culprit")
    q, q_null = nullable(rec, "queue_culprit")
    return pa.table({
        "gid": pa.array(rec["gid"].astype(np.int32)),
        "idx": pa.array(rec["index"].astype(np.int32)),
        "start": pa.array(rec["start"].astype(np.int64)),
        "end": pa.array(rec["end"].astype(np.int64)),
        "culprit": masked(cul, cul_null, pa.int32()),
        "queue_culprit": masked(q, q_null, pa.int32()),
    })


def deps_table(rec: np.ndarray) -> pa.Table:
    rec = rec[np.lexsort((rec["index"], rec["consumer"]))]
    producer, producer_null = nullable(rec, "producer")
    resolved, resolved_null = nullable(rec, "resolved")
    return pa.table({
        "consumer": pa.array(rec["consumer"].astype(np.int32)),
        "idx": pa.array(rec["index"].astype(np.int32)),
        "producer": masked(producer, producer_null, pa.int32()),
        "state": pa.array(rec["state"].astype(np.int8)),
        "remote": pa.array((rec["flags"] & 1).astype(bool)),
        "versioned": pa.array((rec["flags"] & 2).astype(bool)),
        "resolved": masked(resolved, resolved_null, pa.int64()),
    })


def entries_table(rec: np.ndarray) -> pa.Table:
    """The Neutrino table entries (trace-raw 4.7), sorted by (nu, table, start)."""
    rec = rec[np.lexsort((rec["start"], rec["table"], rec["nu"]))]
    end, end_null = nullable(rec, "end")
    gid, gid_null = nullable(rec, "gid")
    version, version_null = nullable(rec, "version")
    peer, peer_null = nullable(rec, "peer")
    return pa.table({
        "nu": pa.array(rec["nu"].astype(np.int32)),
        "table": pa.array(rec["table"].astype(np.int8)),
        "start": pa.array(rec["start"].astype(np.int64)),
        "end": masked(end, end_null, pa.int64()),
        "base": pa.array(rec["base"], type=pa.uint64()),
        "len": pa.array(rec["len"], type=pa.uint64()),
        "version": masked(version, version_null, pa.uint32()),   # processed 1.14: uint32
        "gid": masked(gid, gid_null, pa.int32()),
        "peer": masked(peer, peer_null, pa.int32()),
        "flags": pa.array(rec["flags"].astype(np.int8)),
    })


def string_column(ids: np.ndarray, strings: list[str]) -> pa.Array:
    """Strings by id; an id outside strings.txt becomes NULL."""
    table = np.array(strings + [""], dtype=object)
    bad = ids >= len(strings)
    return pa.array(table[np.where(bad, len(strings), ids)], mask=bad, type=pa.string())


def programs_table(rec: np.ndarray, strings: list[str]) -> pa.Table:
    rec = rec[np.lexsort((rec["start"], rec["nu"]))]
    spawn, spawn_null = nullable(rec, "spawn")
    end, end_null = nullable(rec, "end")
    image, image_null = optional_field(rec, "image")
    return pa.table({
        "id": pa.array(np.arange(len(rec), dtype=np.int32)),
        "nu": pa.array(rec["nu"].astype(np.int32)),
        "name": string_column(rec["name"], strings),
        "spawn": masked(spawn, spawn_null, pa.int32()),
        "start": pa.array(rec["start"].astype(np.int64)),
        "end": masked(end, end_null, pa.int64()),
        "image": masked(image, image_null, pa.int32()),
    })


def marks_table(rec: np.ndarray, strings: list[str]) -> pa.Table:
    rec = rec[np.argsort(rec["time"], kind="stable")]
    nu, nu_null = nullable(rec, "nu")
    return pa.table({
        "time": pa.array(rec["time"].astype(np.int64)),
        "name": string_column(rec["name"], strings),
        "nu": masked(nu, nu_null, pa.int32()),
    })


PHASE_SCHEMA = pa.schema([
    ("stage", pa.string()), ("name", pa.string()), ("layer", pa.int32()),
    ("start", pa.int64()), ("end", pa.int64()), ("estimate", pa.int64()),
    ("roofline", pa.int64()), ("bound_by", pa.string()),
])


def phases_table(summary: dict | None) -> pa.Table:
    phases = sorted((summary or {}).get("phases") or [], key=lambda p: p["start"])
    return pa.table({f.name: pa.array([p.get(f.name) for p in phases], type=f.type)
                     for f in PHASE_SCHEMA}, schema=PHASE_SCHEMA)
