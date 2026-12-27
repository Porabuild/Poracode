"""Stage just libgit2's C headers and static archive, with no Rust code or DLL lookup."""
from pathlib import Path
import os

from lab import ROOT, RUST, WINDOWS, require
from libraries import locked_version, stage_files, unique_file


def prepare(prefix=None, workspace=ROOT):
    # A standalone libgit2 installation can be passed explicitly. When
    # comparing against the workspace, use its matching vendored libgit2 2.0.
    prefix = prefix or os.environ.get("LIBGIT2_PREFIX")
    if prefix:
        sources = [Path(prefix) / "include"]
    else:
        sources = [p.parent for p in (RUST / "build").glob("libgit2-sys*/**/include/git2.h")]
    libname = "git2.lib" if WINDOWS else "libgit2.a"
    version_number = locked_version("libgit2-sys").split("+")[-1]
    candidates = []
    for inc in sources:
        version = inc / "git2/version.h"
        if not version.is_file() or f'#define LIBGIT2_VERSION "{version_number}"' not in " ".join(version.read_text().split()):
            continue
        for lib in (inc.parent / "build", inc.parent / "lib"):
            if (lib / libname).is_file():
                candidates.append((inc, lib / libname))
    require(candidates, "libgit2 2.0 missing. Set LIBGIT2_PREFIX or build the locked Rust Git reference first")
    git = unique_file((p for _, p in candidates), "libgit2 archive")
    inc = next(inc for inc, library in candidates if library == git)
    libraries = [git]
    if WINDOWS:
        zlibs = [git.parent / "z.lib"] if prefix else list((RUST / "build").glob("libz-sys*/**/z.lib"))
        libraries.append(unique_file(zlibs, "static z.lib"))
    files = {"include/git2.h": inc / "git2.h"}
    files.update({"include/" + p.relative_to(inc).as_posix(): p for p in (inc / "git2").rglob("*.h")})
    files.update({"lib/" + lib.name: lib for lib in libraries})
    stage_files("git-helper", files, workspace)


if __name__ == "__main__":
    prepare()
