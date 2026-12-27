"""Link the pinned public SQLite C library without linking any Rust object."""
import os
from pathlib import Path
import shutil

from lab import ROOT, RUST, WINDOWS, require


def prepare():
    lib = "sqlite3.lib" if WINDOWS else "libsqlite3.a"
    prefix = os.environ.get("SQLITE_PREFIX")
    if prefix:
        header = Path(prefix) / "include/sqlite3.h"
        archive = Path(prefix) / "lib" / lib
    else:
        registry = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
        headers = sorted(registry.glob("*/libsqlite3-sys-0.41.0/sqlite3/sqlite3.h"))
        archives = sorted((RUST / "build").glob(f"libsqlite3-sys*/**/out/{lib}"))
        require(headers and archives, "build the reference executor or set SQLITE_PREFIX to SQLite 3.55.0")
        header, archive = headers[0], archives[0]
    require(header.is_file() and archive.is_file(), "missing SQLite header or static library")
    compact = " ".join(header.read_text(encoding="utf-8").split())
    require('#define SQLITE_VERSION "3.55.0"' in compact, "use the qualified SQLite 3.55.0 C library")
    stage = ROOT / "execd/vendor"
    for src, name in [(header, "include/sqlite3.h"), (archive, "lib/" + lib)]:
        out = stage / name
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, out)
