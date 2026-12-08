"""The traces that r2t-serve lists: processed traces and raw dumps (r2sim --trace-raw), found
under the given directories, and the conversion of a raw dump on first open into a cache.

* A processed trace is a directory with manifest.json and views.sql; a raw dump has
  manifest.json and tasks.bin (or tasks.bin.zst, tasks.bin.gz) and no views.sql. A scan descends into up to
  `depth` levels of directories below a given directory (so it finds A/B/C/trace at depth 3),
  not into hidden directories, node_modules, the cache, symbolic links, or the inside of a
  trace or a dump. It stats files only.
* An entry is named by its path relative to the given directory (many dumps are called
  "trace"); a given directory that is itself a trace or a dump is named by its last component.
* A raw dump is converted into its own directory of the cache (CACHE/HASH-PARENT-NAME:
  trace.r2t, convert.log, lock, failed), never into the dump's directory. The converter runs
  in a subprocess with this interpreter, into a temporary directory that is renamed when it
  is done; one conversion at a time per dump (a lock file, also across servers) and at most
  MAX_CONVERSIONS at once.
* The last write of a raw dump is the newest mtime of its record files (.bin, .bin.zst,
  .bin.gz), manifest.json and summary.json (one scandir of the dump, stat only); of a
  processed trace, its manifest.json.
* The status of a raw dump: "running" (no summary.json, and a write in the last RUNNING_S
  seconds: a run in progress, not converted), "converting" (seconds elapsed), "ready",
  "stale" (the conversion is older than the dump's last write, or of an older format),
  "failed" (the converter's last LOG_LINES lines), or "raw" (not converted). A dump without
  summary.json and without recent writes (a run that stopped) has "incomplete": true and
  converts like the others (the converter reads partial dumps).
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from r2t.raw import RECORD_SUFFIXES

DEFAULT_DEPTH = 3
MAX_CONVERSIONS = 2
LOG_LINES = 20
RUNNING_S = 120                            # a dump without summary.json written since: running
CACHE_NAME = "r2t-serve-cache"
SKIP_DIRS = {"node_modules"}
OUTPUT = "trace.r2t"


@dataclass(frozen=True)
class Found:
    """A listed entry: its name, its directory, and whether it is a raw dump."""

    name: str
    path: Path
    raw: bool


def kind_of(path: Path) -> str | None:
    """"trace" for a processed trace, "raw" for a raw dump, else None."""
    if not os.path.isfile(path / "manifest.json"):
        return None
    if os.path.isfile(path / "views.sql"):
        return "trace"
    if any(os.path.isfile(path / f"tasks{s}") for s in RECORD_SUFFIXES):
        return "raw"
    return None


def scan(roots: tuple[Path, ...], depth: int, cache: Path | None) -> list[Found]:
    """The traces and dumps under the given directories, named by their relative paths; a
    name that two given directories both have gets the given directory's name added."""
    skip = str(cache) if cache is not None else None
    listed: list[tuple[Found, Path]] = []

    def walk(folder: Path, root: Path, level: int) -> None:
        try:
            entries = sorted(os.scandir(folder), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if entry.name.startswith(".") or entry.name in SKIP_DIRS or entry.path == skip:
                continue
            if not entry.is_dir():
                continue
            path = Path(entry.path)
            kind = kind_of(path)
            if kind is not None:
                listed.append((Found(path.relative_to(root).as_posix(), path, kind == "raw"), root))
            elif level < depth and not entry.is_symlink():
                walk(path, root, level + 1)

    for root in roots:
        kind = kind_of(root)
        if kind is not None:
            listed.append((Found(root.name, root, kind == "raw"), root))
        else:
            walk(root, root, 0)
    counts: dict[str, int] = {}
    for f, _ in listed:
        counts[f.name] = counts.get(f.name, 0) + 1
    out: list[Found] = []
    names: set[str] = set()
    for f, root in listed:
        name = f.name if counts[f.name] == 1 else f"{f.name} ({root.name})"
        while name in names:
            name = f"{name}~"
        names.add(name)
        out.append(Found(name, f.path, f.raw))
    return out


def last_write(path: Path, raw: bool) -> float:
    """The newest mtime of a raw dump's record files, manifest.json and summary.json; of a
    processed trace, its manifest.json."""
    if not raw:
        return os.path.getmtime(path / "manifest.json")
    newest = 0.0
    with os.scandir(path) as entries:
        for e in entries:
            if e.name in ("manifest.json", "summary.json") or e.name.endswith(RECORD_SUFFIXES):
                newest = max(newest, e.stat().st_mtime)
    return newest


def format_version() -> tuple[int, ...]:
    """The format version that the converter writes (imported when first needed)."""
    from r2t.convert import FORMAT_VERSION
    return tuple(FORMAT_VERSION)


class Conversions:
    """The conversions of raw dumps into the cache, and their status."""

    def __init__(self, cache: Path, max_jobs: int = MAX_CONVERSIONS):
        self.cache = cache
        self.slots = threading.Semaphore(max_jobs)
        self.lock = threading.Lock()
        self.jobs: dict[Path, float] = {}       # dumps converting (or waiting) here: start time
        self.versions: dict[Path, tuple[float, tuple[int, ...]]] = {}

    def folder(self, dump: Path) -> Path:
        """The cache directory of a dump: a short hash of its resolved path, then its last
        two components."""
        resolved = dump.resolve()
        digest = hashlib.sha1(str(resolved).encode()).hexdigest()[:10]
        return self.cache / f"{digest}-{resolved.parent.name}-{resolved.name}"

    def output(self, dump: Path) -> Path | None:
        """The converted trace of a dump, if there is one (ready or stale)."""
        out = self.folder(dump) / OUTPUT
        return out if os.path.isfile(out / "manifest.json") else None

    def status(self, dump: Path) -> dict:
        """The status of a dump (see the module text), as an index entry's fields."""
        dump = dump.resolve()
        changed = last_write(dump, raw=True)
        incomplete = not os.path.isfile(dump / "summary.json")
        if incomplete and time.time() - changed < RUNNING_S:
            return {"status": "running"}
        st = self.progress(dump, changed)
        return {**st, "incomplete": True} if incomplete else st

    def progress(self, dump: Path, changed: float) -> dict:
        """The status of a dump that is not running."""
        with self.lock:
            started = self.jobs.get(dump)
        if started is not None:
            return {"status": "converting", "seconds": round(time.time() - started, 1)}
        folder = self.folder(dump)
        other = self.held_elsewhere(folder)
        if other is not None:
            return {"status": "converting", "seconds": round(time.time() - other, 1)}
        out = self.output(dump)
        if out is not None:
            fresh = os.path.getmtime(out / "manifest.json") >= changed
            return {"status": "ready" if fresh and self.version(out) >= format_version() else "stale"}
        failed = folder / "failed"
        if failed.is_file() and failed.stat().st_mtime >= changed:
            return {"status": "failed", "log": self.log_tail(folder)}
        return {"status": "raw"}

    def version(self, out: Path) -> tuple[int, ...]:
        """The format version of a converted trace (its manifest, read again only when it
        changes)."""
        mtime = os.path.getmtime(out / "manifest.json")
        hit = self.versions.get(out)
        if hit is None or hit[0] != mtime:
            try:
                version = tuple(json.loads((out / "manifest.json").read_text()).get("version", ()))
            except (OSError, ValueError):
                version = ()
            hit = (mtime, version)
            self.versions[out] = hit
        return hit[1]

    @staticmethod
    def log_tail(folder: Path) -> list[str]:
        try:
            return (folder / "convert.log").read_text(errors="replace").splitlines()[-LOG_LINES:]
        except OSError:
            return []

    @staticmethod
    def held_elsewhere(folder: Path) -> float | None:
        """The start time of a conversion of this dump by another process (its lock held),
        else None."""
        lock = folder / "lock"
        if not lock.is_file():
            return None
        with lock.open("a") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return lock.stat().st_mtime
            fcntl.flock(f, fcntl.LOCK_UN)
        return None

    def start(self, dump: Path) -> dict:
        """Starts the conversion of a dump unless it converts already, is ready, or the dump
        is still being written; returns the status."""
        dump = dump.resolve()
        st = self.status(dump)
        if st["status"] in ("running", "converting", "ready"):
            return st
        with self.lock:
            if dump in self.jobs:
                return {"status": "converting", "seconds": round(time.time() - self.jobs[dump], 1)}
            self.jobs[dump] = time.time()
        threading.Thread(target=self.run, args=(dump,), daemon=True).start()
        return self.status(dump)

    def run(self, dump: Path) -> None:
        """One conversion: waits for a slot and for the dump's lock, converts into a
        temporary directory, then renames it to trace.r2t (or marks the dump failed)."""
        folder = self.folder(dump)
        try:
            with self.slots:
                folder.mkdir(parents=True, exist_ok=True)
                with (folder / "lock").open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    os.utime(folder / "lock")
                    try:
                        self.convert(dump, folder)
                    finally:
                        fcntl.flock(lock, fcntl.LOCK_UN)
        finally:
            with self.lock:
                self.jobs.pop(dump, None)

    def convert(self, dump: Path, folder: Path) -> None:
        # Another server may have converted it while this one waited for the lock.
        out = self.output(dump)
        changed = last_write(dump, raw=True)
        if out is not None and os.path.getmtime(out / "manifest.json") >= changed and self.version(out) >= format_version():
            return
        for old in folder.glob("tmp-*"):
            shutil.rmtree(old, ignore_errors=True)
        tmp = folder / f"tmp-{os.getpid()}-{int(time.time() * 1000)}"
        with (folder / "convert.log").open("w") as log:
            log.write(f"r2t-convert {dump}\n")
            log.flush()
            code = subprocess.run([sys.executable, "-m", "r2t.convert", "--quiet", str(dump), str(tmp)],
                                  stdout=log, stderr=subprocess.STDOUT, check=False).returncode
            log.write(f"exit {code}\n")
        # exit 1: some checks failed, the trace is written; 2 or more: no trace
        if code in (0, 1) and (tmp / "manifest.json").is_file():
            final = folder / OUTPUT
            if final.exists():
                old = folder / f"old-{int(time.time() * 1000)}"
                final.rename(old)
                shutil.rmtree(old, ignore_errors=True)
            tmp.rename(final)
            (folder / "failed").unlink(missing_ok=True)
        else:
            shutil.rmtree(tmp, ignore_errors=True)
            (folder / "failed").write_text(f"exit {code}\n")
