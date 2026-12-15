"""Serve traces over HTTP on the loopback interface: `r2t-serve PATH... [--port N]`.

The GUI opens a served trace by URL and reads its Parquet files by byte range, so a trace on
a remote machine needs no copy: forward the port over SSH and open the printed link.

* The server binds 127.0.0.1 only. There is no option for another address.
* Every path starts with a random token. Other users of the same machine can reach the
  loopback port, but not the files without the token. The token is kept in a file that
  only the user can read ($XDG_RUNTIME_DIR/r2t-serve/token), so the URLs stay the same
  across restarts until a reboot; --new-token makes a new one. `r2t-serve --url` prints the
  URL without serving.
* Cross-origin reads are allowed only from the origins in ALLOWED_ORIGINS and --allow-origin,
  so that another web page in the same browser cannot read a trace through the forward.

* The server lists processed traces and raw dumps (r2sim --trace-raw) found up to --depth
  levels below the given directories (servecache.py). It converts a raw dump on first open
  into --cache (a directory "r2t-serve-cache" next to the first given path by default), never
  into the dump's directory, and serves the conversion like a processed trace.

Endpoints, below /TOKEN/:
* `index.json`: {"traces": [{"name", "path", "kind", "modified", "files": {file: bytes}}]};
  kind "trace" or "raw"; modified: the last write (seconds since the epoch); a raw entry also
  has "status" (raw, running, converting with "seconds", ready, stale, failed with "log"),
  "incomplete": true without summary.json, and "files" when it has a conversion.
* `TRACE/FILE` and `TRACE/sources/FILE`: one file of a trace, with HEAD and
  `Range: bytes=a-b` (206). A raw entry without a conversion answers 409 with its status.
* `POST TRACE/convert`: starts the conversion of a raw entry (202 with its status; 409 for a
  run in progress).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import secrets
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote

from r2t.servecache import (CACHE_NAME, DEFAULT_DEPTH, Conversions, Found, kind_of, last_write,
                            scan)

HOST = "127.0.0.1"
DEFAULT_PORT = 8765
APP_URL = "https://ucb-bar.github.io/r2-vis/"
ALLOWED_ORIGINS = ("https://ucb-bar.github.io", "http://127.0.0.1:5173", "http://localhost:5173")
CHUNK = 1 << 20
SOURCES = "sources"                        # source maps inside a trace (format 1.10)
LINKS = 8                                  # print one link per trace up to this many
RANGE = re.compile(r"bytes=(\d*)-(\d*)$")
REUSE_S = 2.0                              # index.json reuses a scan this young


class Catalog:
    """The traces that the server shows: processed traces and raw dumps up to `depth` levels
    below the given directories, and the conversions of the raw dumps.

    A scan of the directories can take a large fraction of a second (thousands of
    directories), and the GUI sends tens of file requests per open. So the catalog keeps the
    last scan: index.json scans again (or uses a scan younger than REUSE_S), and a file
    request uses the kept entries. It scans again only for a name that it does not have (a
    trace added since the last scan), or for an entry whose directory is no longer a trace
    or a dump (removed since). The status fields of index.json are read on each request."""

    def __init__(self, roots: tuple[Path, ...], depth: int, conversions: Conversions):
        self.roots = roots
        self.depth = depth
        self.conversions = conversions
        self.lock = threading.Lock()
        self.found: dict[str, Found] = {}
        self.scanned = -math.inf            # time.monotonic() of the last scan

    def entries(self, max_age: float = 0.0) -> dict[str, Found]:
        """The entries of a scan at most `max_age` seconds old (a new scan if there is none).
        One scan at a time: a request that waits for another's scan uses it."""
        asked = time.monotonic()
        with self.lock:
            if self.scanned < asked - max_age:
                found = scan(self.roots, self.depth, self.conversions.cache)
                self.found = {f.name: f for f in found}
                self.scanned = time.monotonic()
            return self.found

    def entry(self, name: str) -> Found | None:
        """The entry of a name, if it is still a trace or a dump of the same kind."""
        f = self.entries(max_age=math.inf).get(name)
        if f is None or not still_there(f):
            f = self.entries().get(name)
        return f if f is not None and still_there(f) else None

    def index(self) -> dict:
        listed = []
        for name, f in self.entries(max_age=REUSE_S).items():
            try:
                listed.append(self.listing(name, f))
            except OSError:                     # removed since the scan that is reused
                continue
        return {"traces": listed}

    def listing(self, name: str, f: Found) -> dict:
        """The index entry of a trace or a dump (OSError if it is gone)."""
        entry: dict = {"name": name, "path": str(f.path), "kind": "raw" if f.raw else "trace",
                       "modified": last_write(f.path, f.raw)}
        if f.raw:
            entry.update(self.conversions.status(f.path))
            out = self.conversions.output(f.path)
            entry["files"] = files_of(out) if out is not None else {}
        else:
            entry["files"] = files_of(f.path)
        return entry

    def file(self, trace: str, name: str) -> Path | dict | None:
        """The file, if it is a regular file directly inside a listed trace (or a raw dump's
        conversion); a raw dump without a conversion gives its status; else None."""
        f = self.entry(trace)
        if f is None:
            return None
        root = self.conversions.output(f.path) if f.raw else f.path
        if root is None:
            return self.conversions.status(f.path)
        try:
            if name not in files_of(root):
                return None
        except OSError:                         # removed while we look
            return None
        return root / name

    def convert(self, trace: str) -> dict | None:
        """Starts the conversion of a raw entry; its status, or None for no such entry."""
        f = self.entry(trace)
        if f is None or not f.raw:
            return None
        return self.conversions.start(f.path)


def still_there(f: Found) -> bool:
    """Whether the directory of an entry is still a trace or a dump of the same kind."""
    return kind_of(f.path) == ("raw" if f.raw else "trace")


def files_of(trace: Path) -> dict[str, int]:
    """The files of a trace and of its sources/ folder (format 1.10), by path in the trace."""
    files = [p for p in sorted(trace.iterdir()) if p.is_file()]
    if (trace / SOURCES).is_dir():
        files += [p for p in sorted((trace / SOURCES).iterdir()) if p.is_file()]
    return {p.relative_to(trace).as_posix(): p.stat().st_size for p in files
            if not p.name.startswith(".")}


def byte_range(header: str | None, size: int) -> tuple[int, int] | None:
    """[lo, hi) of a single `bytes=` range, the whole file without a header; None if the
    range is malformed or unsatisfiable."""
    if header is None:
        return 0, size
    m = RANGE.match(header.strip())
    if m is None or (m.group(1) == "" and m.group(2) == ""):
        return None
    if m.group(1) == "":                       # suffix: the last n bytes
        return max(0, size - int(m.group(2))), size
    lo = int(m.group(1))
    hi = size if m.group(2) == "" else min(size, int(m.group(2)) + 1)
    return (lo, hi) if lo < hi else None


def make_handler(catalog: Catalog, token: str, origins: frozenset[str], verbose: bool):
    class Handler(BaseHTTPRequestHandler):
        server_version = "r2t-serve"
        protocol_version = "HTTP/1.1"          # keep-alive: many range reads per trace
        disable_nagle_algorithm = True         # else a reused connection waits ~40 ms per reply

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self.cors(preflight=True)
            self.end_headers()

        def do_HEAD(self) -> None:
            self.serve(body=False)

        def do_GET(self) -> None:
            self.serve(body=True)

        def serve(self, body: bool) -> None:
            parts = [unquote(p) for p in self.path.split("?", 1)[0].split("/")[1:]]
            if not parts or not secrets.compare_digest(parts[0], token):
                return self.fail(HTTPStatus.NOT_FOUND)
            rest = parts[1:]
            if rest in ([], [""], ["index.json"]):
                data = json.dumps(catalog.index()).encode()
                return self.send_bytes(data, "application/json", body)
            if len(rest) not in (2, 3):
                return self.fail(HTTPStatus.NOT_FOUND)
            path = catalog.file(rest[0], "/".join(rest[1:]))
            if path is None:
                return self.fail(HTTPStatus.NOT_FOUND)
            if isinstance(path, dict):          # a raw dump not converted yet
                return self.send_bytes(json.dumps(path).encode(), "application/json", body, HTTPStatus.CONFLICT)
            self.send_file(path, body)

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))   # keep the connection usable
            parts = [unquote(p) for p in self.path.split("?", 1)[0].split("/")[1:]]
            if len(parts) != 3 or not secrets.compare_digest(parts[0], token) or parts[2] != "convert":
                return self.fail(HTTPStatus.NOT_FOUND)
            st = catalog.convert(parts[1])
            if st is None:
                return self.fail(HTTPStatus.NOT_FOUND)
            code = HTTPStatus.CONFLICT if st["status"] == "running" else HTTPStatus.ACCEPTED
            self.send_bytes(json.dumps(st).encode(), "application/json", True, code)

        def send_bytes(self, data: bytes, kind: str, body: bool, status: HTTPStatus = HTTPStatus.OK) -> None:
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.cors()
            self.end_headers()
            if body:
                self.wfile.write(data)

        def send_file(self, path: Path, body: bool) -> None:
            try:
                f = path.open("rb")
            except OSError:                     # removed since the lookup
                return self.fail(HTTPStatus.NOT_FOUND)
            with f:
                self.send_open_file(f, path, body)

        def send_open_file(self, f, path: Path, body: bool) -> None:
            size = os.fstat(f.fileno()).st_size
            span = byte_range(self.headers.get("Range"), size)
            if span is None:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.cors()
                return self.end_headers()
            lo, hi = span
            partial = self.headers.get("Range") is not None
            self.send_response(HTTPStatus.PARTIAL_CONTENT if partial else HTTPStatus.OK)
            self.send_header("Content-Type", "application/json" if path.suffix == ".json"
                             else "application/octet-stream")
            self.send_header("Content-Length", str(hi - lo))
            self.send_header("Accept-Ranges", "bytes")
            if partial:
                self.send_header("Content-Range", f"bytes {lo}-{hi - 1}/{size}")
            self.send_header("Cache-Control", "no-store")
            self.cors()
            self.end_headers()
            if not body:
                return
            f.seek(lo)
            left = hi - lo
            while left > 0:
                chunk = f.read(min(CHUNK, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

        def cors(self, preflight: bool = False) -> None:
            origin = self.headers.get("Origin")
            if origin not in origins:
                return
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Expose-Headers",
                             "Content-Range, Content-Length, Accept-Ranges")
            if preflight:
                self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Range")
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Access-Control-Max-Age", "600")

        def fail(self, status: HTTPStatus) -> None:
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.cors()
            self.end_headers()

        def log_message(self, fmt: str, *args) -> None:
            if verbose:
                super().log_message(fmt, *args)

    return Handler


def token_file() -> Path | None:
    """The file that keeps the token, in the user's private runtime directory; None if the
    system has none (then every start makes a new token)."""
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    return Path(runtime) / "r2t-serve" / "token" if runtime and Path(runtime).is_dir() else None


def load_token(renew: bool) -> str:
    """The kept token, or a new one (kept for the next start)."""
    path = token_file()
    if path is not None and not renew and path.is_file():
        token = path.read_text().strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{16,}", token):
            return token
    token = secrets.token_urlsafe(18)
    if path is not None:
        path.parent.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(token + "\n")
    return token


def app_link(url: str) -> str:
    """The GUI opens the trace (or the list of traces) at `url`. The URL is in the fragment,
    so the token never reaches the server of the GUI."""
    return f"{APP_URL}#trace={quote(url, safe='')}"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Serve r2t traces on 127.0.0.1 for the r2-vis GUI")
    ap.add_argument("paths", type=Path, nargs="*",
                    help="a trace directory (RUN.r2t) or raw dump, or a directory to search for them")
    ap.add_argument("--depth", type=int, default=DEFAULT_DEPTH,
                    help=f"directory levels between a given directory and a trace (default {DEFAULT_DEPTH})")
    ap.add_argument("--cache", type=Path,
                    help=f"where raw dumps are converted (default: {CACHE_NAME} next to the first path)")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"default {DEFAULT_PORT}")
    ap.add_argument("--allow-origin", action="append", default=[],
                    help="another origin that may read the traces, e.g. http://127.0.0.1:4173")
    ap.add_argument("--verbose", action="store_true", help="log every request")
    ap.add_argument("--new-token", action="store_true",
                    help="make a new token (the old URLs stop working)")
    ap.add_argument("--url", action="store_true",
                    help="print the server URL and the GUI link for --port, and exit")
    args = ap.parse_args(argv)
    if args.url:
        base = f"http://{HOST}:{args.port}/{load_token(args.new_token)}/"
        print(base)
        print(app_link(base))
        return 0
    if not args.paths:
        ap.error("give at least one trace directory")
    missing = [p for p in args.paths if not p.is_dir()]
    if missing:
        print(f"error: not a directory: {', '.join(map(str, missing))}", file=sys.stderr)
        return 2
    roots = tuple(p.resolve() for p in args.paths)
    cache = (args.cache or roots[0].parent / CACHE_NAME).resolve()
    catalog = Catalog(roots, args.depth, Conversions(cache))
    if not catalog.entries():
        print("error: no trace (a directory with manifest.json and views.sql) or raw dump "
              "(manifest.json and tasks.bin) found", file=sys.stderr)
        return 2
    token = load_token(args.new_token)
    origins = frozenset(ALLOWED_ORIGINS + tuple(args.allow_origin))
    handler = make_handler(catalog, token, origins, args.verbose)
    try:
        server = ThreadingHTTPServer((HOST, args.port), handler)
    except OSError as e:
        print(f"error: cannot listen on {HOST}:{args.port}: {e.strerror}", file=sys.stderr)
        return 2
    base = f"http://{HOST}:{server.server_port}/{token}/"
    names = list(catalog.entries())
    print(f"serving {len(names)} trace(s) on {base}", flush=True)
    print(f"  raw dumps are converted into {cache}", flush=True)
    print(f"  all: {app_link(base)}", flush=True)
    for name in names if len(names) <= LINKS else []:
        print(f"  {name}: {app_link(base + quote(name, safe='') + '/')}", flush=True)
    print(f"remote machine: ssh -L {server.server_port}:{HOST}:{server.server_port} HOST, "
          "then open a link above", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
