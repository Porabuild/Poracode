"""Link SQLite's public C API and bind the archive to the header's source ID."""
import os
from pathlib import Path
import re

from lab import RUST, WINDOWS, require
from libraries import locked_version, stage_files, unique_file


def prepare():
    lib = "sqlite3.lib" if WINDOWS else "libsqlite3.a"
    prefix = os.environ.get("SQLITE_PREFIX")
    if prefix:
        header = Path(prefix) / "include/sqlite3.h"
        archive = Path(prefix) / "lib" / lib
    else:
        version = locked_version("libsqlite3-sys")
        registry = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
        header = unique_file(registry.glob(f"*/libsqlite3-sys-{version}/sqlite3/sqlite3.h"), "locked SQLite header")
        archive = unique_file((RUST / "build").glob(f"libsqlite3-sys*/**/out/{lib}"), "SQLite archive")
    require(header.is_file() and archive.is_file(), "missing SQLite header or static library")
    compact = " ".join(header.read_text(encoding="utf-8").split())
    require('#define SQLITE_VERSION "3.55.0"' in compact, "use the qualified SQLite 3.55.0 C library")
    source = re.search(r'#define SQLITE_SOURCE_ID "([^"]+)"', compact)
    require(source and source[1].encode() in archive.read_bytes(), "SQLite archive and header have different source IDs")
    stage_files("execd", {"include/sqlite3.h": header, "lib/" + lib: archive})
