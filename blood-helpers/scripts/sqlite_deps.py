"""Link SQLite's public C API and bind the archive to the header's source ID."""
import os
from pathlib import Path
import re

from lab import ROOT, RUST, WINDOWS, require
from libraries import locked_version, stage_files, unique_file


def archive_and_header(prefix=None):
    lib = "sqlite3.lib" if WINDOWS else "libsqlite3.a"
    prefix = prefix or os.environ.get("SQLITE_PREFIX")
    header = Path(prefix) / "include/sqlite3.h" if prefix else None
    if not header or not header.is_file():
        # The source ID below ties the header of the locked crate to the archive.
        version = locked_version("libsqlite3-sys")
        registry = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
        header = unique_file(registry.glob(f"*/libsqlite3-sys-{version}/sqlite3/sqlite3.h"), "locked SQLite header")
    archive = Path(prefix) / "lib" / lib if prefix else unique_file((RUST / "build").glob(f"libsqlite3-sys*/**/out/{lib}"), "SQLite archive")
    require(header.is_file() and archive.is_file(), "missing SQLite header or static library")
    compact = " ".join(header.read_text(encoding="utf-8").split())
    require('#define SQLITE_VERSION "3.55.0"' in compact, "use the qualified SQLite 3.55.0 C library")
    source = re.search(r'#define SQLITE_SOURCE_ID "([^"]+)"', compact)
    require(source and source[1].encode() in archive.read_bytes(), "SQLite archive and header have different source IDs")
    return {"include/sqlite3.h": header, "lib/" + lib: archive}


def zlib_sources():
    """The C sources of the locked libz-sys crate, which git-helper links as well."""
    version = locked_version("libz-sys")
    registry = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
    header = unique_file(registry.glob(f"*/libz-sys-{version}/src/zlib/zlib.h"), "locked zlib sources")
    return {"zlib/" + p.name: p for p in header.parent.iterdir() if p.suffix in (".c", ".h") and not p.name.startswith("gz")} | {
        "zlib/gzguts.h": header.parent / "gzguts.h"}


def prepare(prefix=None, workspace=ROOT):
    sqlite = archive_and_header(prefix)
    if not prefix:
        # The executor is linked against glibc, so it never takes a portable archive.
        stage_files("execd", sqlite, workspace)
    if (workspace / "hostdb-writer/package.blood").is_file():
        stage_files("hostdb-writer", {**sqlite, **zlib_sources()}, workspace)
