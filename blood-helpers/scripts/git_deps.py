"""Stage just libgit2's C headers and static archive, with no Rust code or DLL lookup."""
from pathlib import Path
import os
import shutil
import tempfile

from lab import ROOT, RUST, WINDOWS, digest, require


def prepare():
    # A standalone libgit2 installation can be passed explicitly. When
    # comparing against the workspace, use its matching vendored libgit2 2.0.
    prefix = os.environ.get("LIBGIT2_PREFIX")
    if prefix:
        sources = [Path(prefix) / "include"]
    else:
        sources = [p.parent for p in (RUST / "build").glob("libgit2-sys*/**/include/git2.h")]
    libname = "git2.lib" if WINDOWS else "libgit2.a"
    candidates = []
    for inc in sources:
        version = inc / "git2/version.h"
        if not version.is_file() or "LIBGIT2_VERSION_MAJOR 2" not in " ".join(version.read_text().split()):
            continue
        for lib in (inc.parent / "build", inc.parent / "lib"):
            if (lib / libname).is_file():
                candidates.append((inc, lib / libname))
    require(candidates, "libgit2 2.0 missing. Set LIBGIT2_PREFIX or build the locked Rust Git reference first")
    inc, git = max(candidates, key=lambda pair: pair[1].stat().st_mtime_ns)
    libraries = [git]
    if WINDOWS:
        zlibs = [git.parent / "z.lib"] if prefix else list((RUST / "build").glob("libz-sys*/**/z.lib"))
        require(zlibs, "static z.lib missing")
        libraries.append(max(zlibs, key=lambda p: p.stat().st_mtime_ns))
    target = ROOT / "git-helper/vendor"
    require(not target.is_symlink(), "invalid libgit2 staging directory")
    if target.exists():
        require((target / ".staged").is_file(), "refusing to overwrite an unmanaged vendor directory")
        if all((target / "lib" / f.name).is_file() and digest(target / "lib" / f.name) == digest(f)
               for f in libraries):
            return
        shutil.rmtree(target)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".git2-") as work:
        staging = Path(work) / "vendor"
        shutil.copytree(inc, staging / "include")
        (staging / "lib").mkdir()
        for lib in libraries:
            shutil.copyfile(lib, staging / "lib" / lib.name)
        (staging / ".staged").touch()
        staging.rename(target)


if __name__ == "__main__":
    prepare()
