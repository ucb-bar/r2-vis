"""The checks of trace-raw.md Section 8 (v1.13), plus a few format checks. Vectorized."""

from __future__ import annotations

import numpy as np

from r2t import raw
from r2t.facts import optional_field, present, programs_at, task_programs, untracked
from r2t.rawdump import RawDump, nullable
from r2t.timeline import Charges


def run(dump: RawDump, gids: np.ndarray, ch: Charges, stats: dict | None) -> list[str]:
    """Violations as messages. The gid and stats checks need a whole dump: they are
    skipped for a partial dump (filters) and for an incomplete one (no summary.json)."""
    m = dump.manifest
    slots = tuple(m.get("version", (1, 0))) >= (1, 7)
    errors: list[str] = []
    errors += check_unique_gids(gids)
    if not dump.partial and dump.complete:
        errors += check_gid_refs(dump, gids, ch)
    errors += check_ids(dump, ch)
    capacity = [r["capacity"] for r in m["resources"]]
    names = [r["name"] for r in m["resources"]]
    errors += (check_slot_capacity(ch, capacity, names) if slots
               else check_lane_capacity(ch, capacity, names))
    if stats is not None and not dump.partial and dump.complete:
        errors += check_stats(ch, m["resources"], stats, slots)
    errors += check_entries(dump, gids)
    errors += check_untracked(dump)
    if tuple(m.get("version", (1, 0))) >= (1, 9):
        errors += check_dst_granules(dump)
    # the image checks need the program records (a dump that does not keep them: skipped,
    # convert prints a note)
    if tuple(m.get("version", (1, 0))) >= (1, 10) and dump.keeps_programs:
        errors += check_images(dump)
    if tuple(m.get("version", (1, 0))) >= (1, 11):
        errors += check_call_paths(dump)
    if tuple(m.get("version", (1, 0))) >= (1, 12):
        errors += check_image_bases(dump)
    errors += check_descs(dump)
    errors += check_blocks(dump)
    errors += check_waits(dump)
    errors += check_spawn_args(dump)
    errors += check_summary(dump)
    errors += check_write_channels(m, slots)
    # a dump without summary.json lacks the records of its open programs: orphans() counts
    # their charges for convert's note
    if not dump.partial and dump.complete:
        errors += check_program_owners(ch)
    return errors


def check_untracked(dump: RawDump) -> list[str]:
    """Raw 1.8: an untracked task has version, queued and sent null, and no dependency
    names it as producer."""
    tasks = dump.records["tasks"]
    mask = untracked(tasks)
    if not mask.any():
        return []
    errors = []
    for name in ("version", "queued", "sent"):
        bad = mask & ~nullable(tasks, name)[1]
        if bad.any():
            errors.append(f"tasks: {int(bad.sum())} untracked tasks with a {name}, first gid "
                          f"{int(tasks['gid'][np.flatnonzero(bad)[0]])}")
    producer, producer_null = nullable(dump.records["deps"], "producer")
    named = np.isin(producer[~producer_null], tasks["gid"][mask])
    if named.any():
        errors.append(f"deps: {int(named.sum())} records name an untracked task as producer, "
                      f"first gid {int(producer[~producer_null][np.flatnonzero(named)[0]])}")
    return errors


def check_dst_granules(dump: RawDump) -> list[str]:
    """Raw 1.9: dst_base and dst_len are multiples of the granule, dst_len at least one."""
    granule = dump.manifest.get("run", {}).get("granule")
    if not granule:
        return ["manifest.run: no granule (raw 1.9 needs it for the destination ranges)"]
    tasks = dump.records["tasks"]
    bad = ((tasks["dst_base"] % granule != 0) | (tasks["dst_len"] % granule != 0)
           | (tasks["dst_len"] < granule))
    if not bad.any():
        return []
    i = int(np.flatnonzero(bad)[0])
    return [f"tasks: {int(bad.sum())} destination ranges not in whole granules of {granule} B "
            f"or empty, first gid {int(tasks['gid'][i])}: base {int(tasks['dst_base'][i]):#x}, "
            f"len {int(tasks['dst_len'][i])}"]


def check_images(dump: RawDump) -> list[str]:
    """Raw 1.10: a program's image exists and holds a record of the program's name; a task
    has a pc exactly when its program has an image, and the pc is inside that image (raw
    1.12: in [base, base + bytes), the image's IMEM offsets)."""
    images = dump.manifest.get("images") or []
    progs = dump.records["programs"]
    progs = progs[np.lexsort((progs["start"], progs["nu"]))]
    image, image_null = optional_field(progs, "image")
    errors = []
    names = [dump.strings[int(n)] if int(n) < len(dump.strings) else "?" for n in progs["name"]]
    for i in np.flatnonzero(~image_null):
        k = int(image[i])
        if k >= len(images):
            errors.append(f"programs: {names[i]} on node {int(progs['nu'][i])} names image {k} "
                          f"of {len(images)}")
        elif names[i] not in images[k].get("programs", []):
            errors.append(f"programs: {names[i]} on node {int(progs['nu'][i])} runs image {k}, "
                          f"which has no record named {names[i]}")
    tasks, has_image, k, base, size = task_images(dump)
    pc, pc_null = optional_field(tasks, "pc")
    # a dump without summary.json (the process died) lacks the records of the programs open
    # then: a task without a program record is not checked (convert notes them, orphans())
    bad = ~pc_null & ~has_image
    if not dump.complete:
        bad &= ~np.asarray(task_programs(tasks, dump.records["programs"]).is_null())
    if bad.any():
        errors.append(f"tasks: {int(bad.sum())} tasks with a pc whose program has no image, "
                      f"first gid {int(tasks['gid'][np.flatnonzero(bad)[0]])}")
    bad = pc_null & has_image
    if bad.any():
        errors.append(f"tasks: {int(bad.sum())} tasks of an RV program without a pc, first gid "
                      f"{int(tasks['gid'][np.flatnonzero(bad)[0]])}")
    at = pc.astype(np.int64)
    bad = ~pc_null & has_image & ((at < base) | (at >= base + size))
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"tasks: {int(bad.sum())} pcs outside their image, first gid "
                      f"{int(tasks['gid'][i])}: pc {int(pc[i]):#x}, image {int(k[i])} of "
                      f"{int(size[i])} B at {int(base[i]):#x}")
    return errors


def orphans(dump: RawDump, ch: Charges) -> tuple[int, int, int]:
    """In a dump without summary.json that keeps programs: the tasks with a pc, the waits and
    the charges whose program has no record (a process that died writes no record of its
    open programs; their checks are skipped). (0, 0, 0) for a whole dump; the charges are
    not counted in a partial dump (its filters drop programs)."""
    if dump.complete or not dump.keeps_programs:
        return 0, 0, 0
    n_charges = 0 if dump.partial else int(ch.program_unknown.sum())
    progs = dump.records["programs"]
    tasks = dump.records["tasks"]
    tasks = tasks[np.argsort(tasks["gid"], kind="stable")]
    pc_null = optional_field(tasks, "pc")[1]
    n_tasks = int((~pc_null & np.asarray(task_programs(tasks, progs).is_null())).sum())
    w = dump.records["waits"]
    n_waits = int(np.asarray(programs_at(w["nu"], w["start"], progs).is_null()).sum())
    return n_tasks, n_waits, n_charges


def check_image_bases(dump: RawDump) -> list[str]:
    """Raw 1.12: every image has a base, a non-negative IMEM offset."""
    images = dump.manifest.get("images") or []
    bad = [i for i, x in enumerate(images)
           if not isinstance(x.get("base"), int) or x["base"] < 0]
    if bad:
        return [f"manifest.images: {len(bad)} images without a base, first {bad[0]}"]
    return []


def task_images(dump: RawDump) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray,
                                         np.ndarray]:
    """The tasks in gid order, and per task: its program has an image, that image's index
    (len(images) when none), its base (raw 1.12; 0 before and when none) and its bytes (0
    when none)."""
    images = dump.manifest.get("images") or []
    progs = dump.records["programs"]
    progs = progs[np.lexsort((progs["start"], progs["nu"]))]
    image, image_null = optional_field(progs, "image")
    tasks = dump.records["tasks"]
    tasks = tasks[np.argsort(tasks["gid"], kind="stable")]
    owner = task_programs(tasks, dump.records["programs"])
    found = ~np.asarray(owner.is_null())
    row = np.asarray(owner.fill_null(0)).astype(np.int64)
    if not len(progs):
        zero = np.zeros(len(tasks), np.int64)
        return tasks, np.zeros(len(tasks), bool), np.full(len(tasks), len(images)), zero, zero
    has_image = found & ~image_null[row]
    k = np.where(has_image, np.minimum(image[row], len(images)), len(images))
    size = np.array([x["bytes"] for x in images] + [0], dtype=np.int64)
    base = np.array([x.get("base", 0) for x in images] + [0], dtype=np.int64)
    return tasks, has_image, k, base[k], size[k]


def check_call_paths(dump: RawDump) -> list[str]:
    """Raw 1.11: call_paths is a list of non-empty lists of offsets; a task with a
    call_path has a pc, its call_path is an index of call_paths, and every offset of that
    path is inside the image of the task's program (raw 1.12: in [base, base + bytes); only
    when the dump keeps program records)."""
    paths = dump.manifest.get("call_paths") or []
    errors = []
    bad_paths = [i for i, x in enumerate(paths) if not isinstance(x, list) or not x
                 or not all(isinstance(v, int) and v >= 0 for v in x)]
    if bad_paths:
        errors.append(f"manifest.call_paths: {len(bad_paths)} paths are not non-empty lists of "
                      f"offsets, first {bad_paths[0]}: {paths[bad_paths[0]]!r}")
    tasks, has_image, _, base, size = task_images(dump)
    path, path_null = optional_field(tasks, "call_path")
    pc_null = optional_field(tasks, "pc")[1]
    gid = tasks["gid"]
    bad = ~path_null & pc_null
    if bad.any():
        errors.append(f"tasks: {int(bad.sum())} tasks with a call_path and no pc, first gid "
                      f"{int(gid[np.flatnonzero(bad)[0]])}")
    bad = ~path_null & (path.astype(np.int64) >= len(paths))
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"tasks: {int(bad.sum())} call_paths are not an index of manifest."
                      f"call_paths ({len(paths)} paths), first gid {int(gid[i])}: {int(path[i])}")
    if not dump.keeps_programs:
        return errors
    # the smallest and largest offset of each path against the image of each task that
    # uses it
    ok = [isinstance(x, list) and x and i not in bad_paths for i, x in enumerate(paths)]
    widest = np.array([max(x) if o else -1 for x, o in zip(paths, ok)] + [-1], dtype=np.int64)
    lowest = np.array([min(x) if o else 0 for x, o in zip(paths, ok)] + [0], dtype=np.int64)
    used = ~path_null & (path.astype(np.int64) < len(paths))
    row = np.where(used, path, len(paths)).astype(np.int64)
    bad = used & has_image & ((lowest[row] < base) | (widest[row] >= base + size))
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"tasks: {int(bad.sum())} call paths with an offset outside the image of "
                      f"the task's program, first gid {int(gid[i])}: path {int(path[i])} "
                      f"{paths[int(path[i])]}, image of {int(size[i])} B at {int(base[i]):#x}")
    return errors


def area_sizes(dump: RawDump) -> dict[int, int]:
    """Per opcode code with desc_fields (raw 1.13): the size of its argument area, the end
    of its last field (0 for an opcode without fields, a join)."""
    fields = dump.manifest.get("desc_fields") or {}
    opcodes = dump.manifest.get("opcodes") or []
    return {k: max((f["offset"] + f["bytes"] for f in fields[name]), default=0)
            for k, name in enumerate(opcodes) if name in fields}


def area_field(area: np.ndarray, offset: int, nbytes: int) -> np.ndarray:
    """An unsigned little-endian field of the argument areas, as uint64."""
    out = np.zeros(len(area), np.uint64)
    for i in range(nbytes):
        out |= area[:, offset + i].astype(np.uint64) << np.uint64(8 * i)
    return out


def check_descs(dump: RawDump) -> list[str]:
    """Raw 1.13: one descs record per gid; its opcode is the task's (where the task has a
    record; gids without one: check_gid_refs); args_bytes at most the opcode's area size
    from desc_fields, which must name every opcode of the records."""
    if not dump.recorded("descs"):
        return []
    d = dump.records["descs"]
    errors = []
    gids = np.sort(d["gid"].astype(np.int64))
    dup = np.flatnonzero(np.diff(gids) == 0)
    if len(dup):
        errors.append(f"descs: {len(dup)} duplicate gids, first {int(gids[dup[0]])}")
    tasks = dump.records["tasks"]
    tasks = tasks[np.argsort(tasks["gid"], kind="stable")]
    tg = tasks["gid"].astype(np.int64)
    known = present(tg, d["gid"].astype(np.int64))
    row = np.minimum(np.searchsorted(tg, d["gid"].astype(np.int64)), max(len(tg) - 1, 0))
    bad = known & (tasks["opcode"][row] != d["opcode"]) if len(tg) else known
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"descs: {int(bad.sum())} records with another opcode than their task, "
                      f"first gid {int(d['gid'][i])}: {int(d['opcode'][i])}, task "
                      f"{int(tasks['opcode'][row[i]])}")
    sizes = area_sizes(dump)
    if len(d) and dump.manifest.get("desc_fields") is None:
        return errors + ["manifest: descs records without desc_fields"]
    codes = np.unique(d["opcode"])
    missing = [int(c) for c in codes if int(c) not in sizes]
    if missing:
        errors.append(f"manifest.desc_fields: no fields for opcodes {missing} of the descs "
                      "records")
    limit = np.array([sizes.get(k, 1 << 16) for k in range(int(codes.max(initial=0)) + 1)],
                     np.int64)
    bad = d["args_bytes"].astype(np.int64) > limit[d["opcode"]] if len(d) else np.zeros(0, bool)
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"descs: {int(bad.sum())} records with args_bytes above the opcode's "
                      f"area, first gid {int(d['gid'][i])}: {int(d['args_bytes'][i])} B, "
                      f"area {int(limit[d['opcode'][i]])} B")
    return errors


def check_blocks(dump: RawDump) -> list[str]:
    """Raw 1.13: kind is 0 or 1, one block per (gid, kind); a kind 1 block has no kernel;
    a kind 0 block's kernel equals the `kernel` field of its gid's descs record (when the
    dump records descs and has that record)."""
    if not dump.recorded("blocks"):
        return []
    b = dump.records["blocks"]
    errors = []
    bad = b["kind"] > raw.BLOCK_SPAWN_ARGS
    if bad.any():
        errors.append(f"blocks: {int(bad.sum())} records of an unknown kind, first gid "
                      f"{int(b['gid'][np.flatnonzero(bad)[0]])}: {int(b['kind'][bad][0])}")
    key = np.sort(b["gid"].astype(np.int64) * 2 + b["kind"].astype(np.int64))
    dup = np.flatnonzero(np.diff(key) == 0)
    if len(dup):
        errors.append(f"blocks: {len(dup)} duplicate (gid, kind), first gid "
                      f"{int(key[dup[0]] // 2)}")
    kernel, kernel_null = nullable(b, "kernel")
    bad = (b["kind"] == raw.BLOCK_SPAWN_ARGS) & ~kernel_null
    if bad.any():
        errors.append(f"blocks: {int(bad.sum())} kind 1 records with a kernel, first gid "
                      f"{int(b['gid'][np.flatnonzero(bad)[0]])}")
    if not dump.recorded("descs"):
        return errors
    d = dump.records["descs"]
    d = d[np.argsort(d["gid"], kind="stable")]
    muon = b[(b["kind"] == raw.BLOCK_MUON)]
    if not len(muon) or not len(d):
        return errors
    fields = dump.manifest.get("desc_fields") or {}
    opcodes = dump.manifest.get("opcodes") or []
    dg = d["gid"].astype(np.int64)
    has = present(dg, muon["gid"].astype(np.int64))
    row = np.minimum(np.searchsorted(dg, muon["gid"].astype(np.int64)), len(dg) - 1)
    want = np.full(len(muon), -1, np.int64)
    for code in np.unique(d["opcode"][row[has]]):
        name = opcodes[int(code)] if int(code) < len(opcodes) else None
        f = next((f for f in fields.get(name, []) if f.get("kind") == "kernel"), None)
        sel = has & (d["opcode"][row] == code)
        if f is None:
            errors.append(f"blocks: {int(sel.sum())} kind 0 records whose task's opcode {name} "
                          "has no kernel field in desc_fields")
            continue
        want[sel] = area_field(d["area"][row[sel]], f["offset"], f["bytes"]).astype(np.int64)
    bad = (want >= 0) & (muon["kernel"].astype(np.int64) != want)
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"blocks: {int(bad.sum())} kind 0 records whose kernel is not the "
                      f"descriptor's, first gid {int(muon['gid'][i])}: {int(muon['kernel'][i])}, "
                      f"descriptor {int(want[i])}")
    return errors


def check_waits(dump: RawDump) -> list[str]:
    """Raw 1.13: start <= end; when the dump keeps programs, a wait has a program (only
    checked in a whole dump: not partial, with summary.json) and its pc is in that program's
    image ([base, base + bytes)); a call_path is an index of call_paths."""
    if not dump.recorded("waits"):
        return []
    w = dump.records["waits"]
    errors = []
    end, end_null = nullable(w, "end")
    bad = ~end_null & (end < w["start"])
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"waits: {int(bad.sum())} waits that end before they start, first on "
                      f"node {int(w['nu'][i])} at {int(w['start'][i])}: end {int(end[i])}")
    path, path_null = nullable(w, "call_path")
    paths = dump.manifest.get("call_paths") or []
    bad = ~path_null & (path.astype(np.int64) >= len(paths))
    if bad.any():
        errors.append(f"waits: {int(bad.sum())} call_paths are not an index of manifest."
                      f"call_paths ({len(paths)} paths)")
    if not dump.keeps_programs or not len(w):
        return errors
    progs = dump.records["programs"]
    owner = programs_at(w["nu"], w["start"], progs)
    found = ~np.asarray(owner.is_null())
    if not dump.partial and dump.complete and (~found).any():
        i = int(np.flatnonzero(~found)[0])
        errors.append(f"waits: {int((~found).sum())} waits with no program on their node, "
                      f"first node {int(w['nu'][i])} at {int(w['start'][i])}")
    images = dump.manifest.get("images") or []
    progs = progs[np.lexsort((progs["start"], progs["nu"]))]
    image, image_null = optional_field(progs, "image")
    row = np.asarray(owner.fill_null(0)).astype(np.int64)
    if not len(progs):
        return errors
    has_image = found & ~image_null[row]
    k = np.where(has_image, np.minimum(image[row], len(images)), len(images))
    size = np.array([x["bytes"] for x in images] + [0], dtype=np.int64)[k]
    base = np.array([x.get("base", 0) for x in images] + [0], dtype=np.int64)[k]
    pc, pc_null = nullable(w, "pc")
    at = pc.astype(np.int64)
    bad = found & (pc_null | ~has_image | (at < base) | (at >= base + size))
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"waits: {int(bad.sum())} pcs not in the image of their program, first "
                      f"on node {int(w['nu'][i])} at {int(w['start'][i])}: pc "
                      f"{'null' if pc_null[i] else hex(int(pc[i]))}, image of {int(size[i])} B "
                      f"at {int(base[i]):#x}")
    return errors


def check_program_owners(ch: Charges) -> list[str]:
    """Every program owner (raw 1.6: 0x80000000 | spawn, or the root reference) names a
    program of programs.bin."""
    n = int(ch.program_unknown.sum())
    return [f"charges: {n} program owners name no program"] if n else []


def read_channel(m: dict, r: dict) -> int | None:
    """The read channel (or memory port) of a write resource (trace-raw 3.1.2)."""
    role = r["role"]
    kind = role["type"]
    if kind == "link":
        return m["links"][role["link"]][role["dir"]]
    if kind == "port":
        return m["attachments"][role["attachment"]][role["dir"]]
    if kind == "mem_port":
        return m["memories"][role["memory"]]["port"]
    if kind == "bus":
        return next((x["id"] for x in m["resources"]
                     if x["role"] == {"type": "bus", "bus": role["bus"]}), None)
    return None


def check_write_channels(m: dict, slots: bool) -> list[str]:
    """A write channel or write port (raw 1.4, 1.5) has a read channel, the same
    beat_bytes, and capacity = rate / beat_bytes (raw 1.7: rate is per core cycle, so the
    clock ratio is already in it; up to 1.6 lanes = ceil(rate / beat_bytes))."""
    errors = []
    res = m["resources"]
    for r in res:
        if not r["role"].get("write"):
            continue
        rd = read_channel(m, r)
        if rd is None:
            errors.append(f"{r['name']}: write resource without a read channel")
            continue
        if r.get("beat_bytes") != res[rd].get("beat_bytes"):
            errors.append(f"{r['name']}: beat_bytes {r.get('beat_bytes')}, its read channel "
                          f"{res[rd].get('beat_bytes')}")
        if r["rate"] is not None and r.get("beat_bytes"):
            if slots:
                want = r["rate"][0] / (r["rate"][1] * r["beat_bytes"])
                if r["capacity"] is None or abs(r["capacity"] - want) > 1e-9 * max(1.0, want):
                    errors.append(f"{r['name']}: capacity {r['capacity']}, "
                                  f"rate / beat_bytes gives {want}")
            else:
                lanes = -(-r["rate"][0] // (r["rate"][1] * r["beat_bytes"]))
                if r["capacity"] != lanes:
                    errors.append(f"{r['name']}: lanes {r['capacity']}, "
                                  f"rate / beat_bytes gives {lanes}")
    return errors


def check_unique_gids(gids: np.ndarray) -> list[str]:
    dup = np.flatnonzero(np.diff(gids) == 0)
    if len(dup):
        return [f"tasks: {len(dup)} duplicate gids, first {int(gids[dup[0]])}"]
    return []


SPAWN_ARGS_CHECKED = 65535                 # blocks.bytes (u16) equals spawn_args.bytes below


def check_spawn_args(dump: RawDump) -> list[str]:
    """Raw 1.14: no duplicate gid; the padding is zero; each gid that has a task record is a
    spawn; with a kind 1 block of the same gid, the block's `bytes` equals `bytes` (for a
    struct of less than 65,535 bytes) and its data is the first min(96, bytes) bytes."""
    if not dump.recorded("spawn_args"):
        return []
    a = dump.records["spawn_args"]
    errors = []
    gid = np.sort(a["gid"].astype(np.int64))
    dup = np.flatnonzero(np.diff(gid) == 0)
    if len(dup):
        errors.append(f"spawn_args: {len(dup)} duplicate gids, first {int(gid[dup[0]])}")
    bad = dump.bad_padding.get("spawn_args", 0)
    if bad:
        errors.append(f"spawn_args: {bad} records whose padding is not zero")
    t = dump.records["tasks"]
    opcodes = dump.manifest.get("opcodes") or []
    if len(a) and len(t) and "spawn" in opcodes:
        order = np.argsort(t["gid"], kind="stable")
        tg = t["gid"][order].astype(np.int64)
        ag = a["gid"].astype(np.int64)
        has = present(tg, ag)
        row = order[np.minimum(np.searchsorted(tg, ag), len(tg) - 1)]
        bad = has & (t["opcode"][row] != opcodes.index("spawn"))
        if bad.any():
            first = int(np.flatnonzero(bad)[0])
            errors.append(f"spawn_args: {int(bad.sum())} records whose task is not a spawn, "
                          f"first gid {int(ag[first])}: {opcodes[int(t['opcode'][row[first]])]}")
    if not dump.recorded("blocks"):
        return errors
    blocks = dump.records["blocks"]
    spawn = blocks[blocks["kind"] == raw.BLOCK_SPAWN_ARGS]
    by_gid = {int(g): i for i, g in enumerate(spawn["gid"])}
    sizes, prefixes = [], []
    for i, g in enumerate(a["gid"]):
        j = by_gid.get(int(g))
        if j is None:
            continue
        n = int(a["bytes"][i])
        if n < SPAWN_ARGS_CHECKED and int(spawn["bytes"][j]) != n:
            sizes.append(f"gid {int(g)}: {n} B, block {int(spawn['bytes'][j])} B")
        k = min(n, spawn["data"].shape[1])
        if dump.array("spawn_args", i)[:k] != spawn["data"][j][:k].tobytes():
            prefixes.append(f"gid {int(g)}")
    if sizes:
        errors.append(f"spawn_args: {len(sizes)} records whose bytes differ from the kind 1 "
                      f"block, first {sizes[0]}")
    if prefixes:
        errors.append(f"spawn_args: {len(prefixes)} records whose first bytes differ from the "
                      f"kind 1 block's data, first {prefixes[0]}")
    return errors


def check_summary(dump: RawDump) -> list[str]:
    """Raw 1.14: summary.json `ended` is one of raw.ENDED, and `fatal` is not null exactly
    when `ended` is "fatal"."""
    if dump.summary is None or tuple(dump.manifest.get("version", (1, 0))) < (1, 14):
        return []
    ended = dump.summary.get("ended")
    if ended not in raw.ENDED:
        return [f"summary: ended is {ended!r}, not one of {', '.join(raw.ENDED)}"]
    if (dump.summary.get("fatal") is not None) != (ended == "fatal"):
        return [f"summary: ended is {ended!r} and fatal is "
                f"{'null' if dump.summary.get('fatal') is None else 'not null'}"]
    return []


def gid_refs(dump: RawDump, ch: Charges) -> list[tuple[str, np.ndarray]]:
    """The non-null gid references of a dump, per field."""
    r = dump.records
    refs = []
    for label, rec, field in (("chunks.gid", r["chunks"], "gid"),
                              ("deps.consumer", r["deps"], "consumer"),
                              ("deps.producer", r["deps"], "producer"),
                              ("programs.spawn", r["programs"], "spawn"),
                              ("descs.gid", r["descs"], "gid"),
                              ("blocks.gid", r["blocks"], "gid"),
                              ("waits.producer", r["waits"], "producer"),
                              ("spawn_args.gid", r["spawn_args"], "gid")):
        values, null = nullable(rec, field)
        refs.append((label, values[~null].astype(np.int64)))
    refs.append(("charges.gid", ch.gid[~ch.gid_null].astype(np.int64)))
    return refs


def check_gid_refs(dump: RawDump, gids: np.ndarray, ch: Charges) -> list[str]:
    """Every gid in chunks, deps, charges, programs.spawn, descs, blocks, waits.producer and
    spawn_args has a task record."""
    errors = []
    for label, values in gid_refs(dump, ch):
        missing = ~present(gids, values)
        if missing.any():
            errors.append(f"{label}: {int(missing.sum())} gids without a task record, "
                          f"first {int(values[missing][0])}")
    return errors


def dangling(dump: RawDump, gids: np.ndarray, ch: Charges) -> dict[str, int]:
    """References to tasks that have no record (allowed in a partial dump)."""
    out = {}
    for label, values in gid_refs(dump, ch):
        n = int((~present(gids, values)).sum())
        if n:
            out[label] = n
    return out


def check_ids(dump: RawDump, ch: Charges) -> list[str]:
    """Resource ids exist; every link that the topology names has a resource; codes are
    in range."""
    m = dump.manifest
    n = len(m["resources"])
    errors = []
    for label, rec, field in (("chunks.culprit", dump.records["chunks"], "culprit"),
                              ("chunks.queue_culprit", dump.records["chunks"], "queue_culprit")):
        values, null = nullable(rec, field)
        if (values[~null] >= n).any():
            errors.append(f"{label}: unknown resource ids")
    names = []
    for a in m["attachments"]:
        names += [(f"attachment {a['id']} {d}", a[d]) for d in ("in", "out")]
    for link in m["links"]:
        names += [(f"link {link['path']} {d}", link[d]) for d in ("ab", "ba")]
    for mem in m["memories"]:
        names.append((f"memory {mem['path']} port", mem["port"]))
    for what, rid in names:
        if rid is not None and not 0 <= rid < n:
            errors.append(f"{what}: resource {rid} is not in resources")
    for table in ("nodes", "pes", "buses", "attachments", "links", "memories", "resources"):
        bad = [i for i, entry in enumerate(m[table]) if entry["id"] != i]
        if bad:
            errors.append(f"manifest.{table}: {len(bad)} entries whose id is not their index")
    if len(ch):
        if (ch.dir < 0).any() or (ch.dir > 2).any():
            errors.append("charges: dir outside 0..2")
        bad_msg = ~ch.msg_null & ((ch.msg < 0) | (ch.msg >= len(m["message_kinds"])))
        if bad_msg.any():
            errors.append(f"charges: {int(bad_msg.sum())} msg codes outside message_kinds")
        n_classes = np.array([len(r.get("rates") or []) for r in m["resources"]])
        bad_cls = ~ch.cls_null & ((ch.cls < 0) | (ch.cls >= n_classes[ch.resource]))
        if bad_cls.any():
            errors.append(f"charges: {int(bad_cls.sum())} rate classes outside the "
                          "resource's rates")
        opcodes = dump.records["tasks"]["opcode"]
        if len(opcodes) and opcodes.max() >= len(m["opcodes"]):
            errors.append("tasks: opcode outside opcodes")
    return errors


def check_slot_capacity(ch: Charges, capacity: list[float | None], names: list[str]) -> list[str]:
    """Raw 1.7: on a resource with a rate, at every cycle the usage of the active records,
    summed in 1/65536 slot, is at most floor(capacity x 65536). Zero-span records cover no
    cycle and are left out."""
    cap = np.array([0 if c is None else np.floor(c * raw.USAGE_ONE) for c in capacity],
                   dtype=np.int64)
    sel = (cap[ch.resource] > 0) & (ch.end > ch.start)
    if not sel.any():
        return []
    res, start, end = ch.resource[sel], ch.start[sel], ch.end[sel]
    held = np.rint(ch.usage[sel] * raw.USAGE_ONE).astype(np.int64)
    # Sweep per resource: +held at a start, -held at an end; ends first at one time.
    t = np.concatenate((start, end))
    r = np.concatenate((res, res))
    d = np.concatenate((held, -held))
    order = np.lexsort((d, t, r))
    t, r, d = t[order], r[order], d[order]
    level = np.cumsum(d)
    over = np.flatnonzero(level > cap[r])
    if not len(over):
        return []
    k = over[0]
    return [f"charges: slots held exceed the resource's capacity at {len(over)} events, first on "
            f"{names[r[k]]} at {int(t[k])}: {level[k] / raw.USAGE_ONE:.4f} of "
            f"{cap[r[k]] / raw.USAGE_ONE:.4f}"]


def check_lane_capacity(ch: Charges, lanes: list[float | None], names: list[str]) -> list[str]:
    """On a resource with a rate, the records of one charge (same start and span) hold a
    whole number of lanes, and at every cycle the lanes held by the active records,
    cycles / span summed, are at most the resource's lanes. Zero-cycle records cover no
    cycle and are left out."""
    cap = np.array([0 if n is None else n for n in lanes], dtype=np.int64)
    sel = (cap[ch.resource] > 0) & (ch.end > ch.start)
    res, start, end, cycles = ch.resource[sel], ch.start[sel], ch.end[sel], ch.cycles[sel]
    errors: list[str] = []
    if len(res) == 0:
        return errors
    order = np.lexsort((end, start, res))
    res, start, end = res[order], start[order], end[order]
    cycles = np.rint(cycles[order]).astype(np.int64)
    new = np.concatenate(([True], (res[1:] != res[:-1]) | (start[1:] != start[:-1])
                          | (end[1:] != end[:-1])))
    heads = np.flatnonzero(new)
    sums = np.add.reduceat(cycles, heads)
    span = (end[heads] - start[heads]).astype(np.int64)
    bad_sum = np.flatnonzero(sums % span != 0)
    if len(bad_sum):
        i = heads[bad_sum[0]]
        errors.append(f"charges: {len(bad_sum)} charges whose direction cycles are not a whole "
                      f"number of lanes x span, first on {names[res[i]]} at {int(start[i])}")
    # Sweep per resource: +held at a start, -held at an end; at one time the ends come
    # first (intervals are [start, end)). held is lanes x span / span, a whole number per
    # group of same-interval records, so the sweep runs on integers.
    hr, hs, he = res[heads], start[heads], end[heads]
    held = sums // span
    t = np.concatenate((hs, he))
    r = np.concatenate((hr, hr))
    d = np.concatenate((held, -held))
    order = np.lexsort((d, t, r))
    t, r, d = t[order], r[order], d[order]
    level = np.cumsum(d)
    # Each resource's events sum to 0, so the cumulative sum restarts at 0 per resource.
    over = np.flatnonzero(level > cap[r])
    if len(over):
        k = over[0]
        errors.append(f"charges: lanes held exceed the resource's lanes at {len(over)} events, "
                      f"first on {names[r[k]]} at {int(t[k])}: {int(level[k])} of {int(cap[r[k]])}")
    return errors


def check_stats(ch: Charges, resources: list[dict], stats: dict, slots: bool) -> list[str]:
    """The cycles per resource sum to busy_cycles of the --stats JSON; raw 1.7: the
    slot-cycles to busy_slot_cycles within the rounding of the usages, the sum of
    span / 65536."""
    busy = np.bincount(ch.resource, weights=ch.cycles, minlength=len(resources))
    slack = np.bincount(ch.resource, weights=(ch.end - ch.start) / raw.USAGE_ONE,
                        minlength=len(resources))
    by_name = {r["name"]: r["id"] for r in resources}
    errors = []
    for entry in stats.get("resources", []):
        rid = by_name.get(entry["name"])
        if rid is None:
            errors.append(f"stats: resource {entry['name']} is not in the manifest")
        elif slots:
            want = entry.get("busy_slot_cycles", entry.get("busy_cycles"))
            if abs(busy[rid] - want) > slack[rid] + 1e-6:
                errors.append(f"stats: {entry['name']} busy_slot_cycles {want}, charges sum to "
                              f"{busy[rid]:.3f} (rounding allows {slack[rid]:.3f})")
        elif int(round(busy[rid])) != entry["busy_cycles"]:
            errors.append(f"stats: {entry['name']} busy_cycles {entry['busy_cycles']}, "
                          f"charges sum to {int(round(busy[rid]))}")
    return errors


def check_entries(dump: RawDump, gids: np.ndarray) -> list[str]:
    """entries (trace-raw 4.7 and 8): end >= start; per Neutrino and table the occupancy
    never exceeds the capacity of the manifest; every gid has a task record (whole dumps);
    a pending record with an end has a gid; a VersionReset record of the invoke tables has
    no gid (raw 1.8: inbound_invokes holds them too); an inbound Invoke ends at the task's
    invoke; an outbound_invokes Invoke starts at the task's queued (the checks against task
    records: whole, complete dumps only)."""
    e = dump.records["entries"]
    if len(e) == 0:
        return []
    m = dump.manifest
    errors: list[str] = []
    start = e["start"].astype(np.int64)
    end, end_null = nullable(e, "end")
    end = end.astype(np.int64)
    table = e["table"].astype(np.int64)
    nu = e["nu"].astype(np.int64)
    gid, gid_null = nullable(e, "gid")
    names = raw.ENTRY_TABLES
    bad_table = table >= len(names)
    if bad_table.any():
        errors.append(f"entries: {int(bad_table.sum())} records with a table code above "
                      f"{len(names) - 1}")
        return errors
    back = ~end_null & (end < start)
    if back.any():
        i = int(np.flatnonzero(back)[0])
        errors.append(f"entries: {int(back.sum())} records end before they start, first "
                      f"{names[table[i]]} at node {nu[i]}: [{start[i]}, {end[i]})")
    # Occupancy: a sweep per (nu, table); at one cycle the frees come before the creations
    # (an entry is [start, end)); an open entry never leaves.
    key = nu * len(names) + table
    t = np.concatenate((start, end[~end_null]))
    k = np.concatenate((key, key[~end_null]))
    d = np.concatenate((np.ones(len(start), np.int64), -np.ones(int((~end_null).sum()), np.int64)))
    order = np.lexsort((d, t, k))
    t, k, d = t[order], k[order], d[order]
    level = np.cumsum(d)
    starts = np.flatnonzero(np.concatenate(([True], k[1:] != k[:-1])))
    base = np.repeat(np.concatenate(([0], level[starts[1:] - 1])),
                     np.diff(np.append(starts, len(k))))
    occ = level - base
    caps = np.full(int(key.max()) + 1, -1, np.int64)
    for n in m.get("nodes", []):
        for j, name in enumerate(names):
            cap = (n.get("neutrino") or {}).get(name)
            if cap is not None and n["id"] * len(names) + j < len(caps):
                caps[n["id"] * len(names) + j] = cap
    over = (caps[k] >= 0) & (occ > caps[k])
    if over.any():
        i = int(np.flatnonzero(over)[0])
        node, tab = divmod(int(k[i]), len(names))
        errors.append(f"entries: occupancy above the capacity at {int(over.sum())} events, first "
                      f"{names[tab]} of node {node} at {int(t[i])}: {int(occ[i])} of "
                      f"{int(caps[k[i]])}")
    pending_open_gid = (table == 0) & ~end_null & gid_null
    if pending_open_gid.any():
        errors.append(f"entries: {int(pending_open_gid.sum())} pending records with an end "
                      "and no gid")
    vreset_gid = ((table == 3) | (table == 5)) & ((e["flags"] & 1) == 1) & ~gid_null
    if vreset_gid.any():
        errors.append(f"entries: {int(vreset_gid.sum())} VersionReset records of the invoke "
                      "tables with a gid")
    # The checks against task records need a whole dump (as the gid checks above).
    if dump.partial or not dump.complete:
        return errors
    tasks = dump.records["tasks"]
    order = np.argsort(tasks["gid"], kind="stable")
    tg = tasks["gid"][order].astype(np.int64)
    known = present(tg, gid[~gid_null].astype(np.int64))
    if not known.all():
        errors.append(f"entries: {int((~known).sum())} gids without a task record")
    if len(tg) == 0:                    # no task records: nothing more to compare against
        return errors
    row = np.searchsorted(tg, gid.astype(np.int64))
    has = ~gid_null & (row < len(tg))
    has[has] &= tg[row[has]] == gid[has]
    invoke = tasks["invoke"][order].astype(np.int64)
    queued = tasks["queued"][order].astype(np.int64)
    ii = (table == 3) & has & ~end_null
    bad = ii & (end != invoke[np.minimum(row, len(tg) - 1)])
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"entries: {int(bad.sum())} inbound_invokes records whose end is not the "
                      f"task's invoke, first gid {int(gid[i])}: {int(end[i])} vs "
                      f"{int(invoke[row[i]])}")
    oi = (table == 5) & has & ((e["flags"] & 1) == 0)
    bad = oi & (start != queued[np.minimum(row, len(tg) - 1)])
    if bad.any():
        i = int(np.flatnonzero(bad)[0])
        errors.append(f"entries: {int(bad.sum())} outbound_invokes Invoke records whose start is "
                      f"not the task's queued, first gid {int(gid[i])}: {int(start[i])} vs "
                      f"{int(queued[row[i]])}")
    return errors
