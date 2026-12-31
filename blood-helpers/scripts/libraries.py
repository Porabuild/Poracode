"""Select one qualified C input and replace only managed vendor snapshots."""
import os
from pathlib import Path
import shutil
import tempfile
import tomllib

from lab import NATIVE, ROOT, digest, require


def locked_version(crate):
    lock = tomllib.loads((NATIVE / "Cargo.lock").read_text(encoding="utf-8"))
    versions = {p["version"] for p in lock["package"] if p["name"] == crate}
    require(len(versions) == 1, f"expected one locked {crate} version")
    return versions.pop()


def crate_file(crate, path):
    """A file of a locked crate in the sources that Cargo has unpacked."""
    registry = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/src"
    return unique_file(registry.glob(f"*/{crate}-{locked_version(crate)}/{path}"), f"locked {crate} {path}")


def unique_file(paths, label):
    choices = sorted({p for p in paths if p.is_file() and not p.is_symlink()})
    require(choices, f"missing {label}")
    require(len({digest(p) for p in choices}) == 1, f"conflicting {label} inputs, set an explicit prefix")
    return choices[0]


def stage_files(directory, files, workspace=ROOT):
    target = workspace / directory / "vendor"
    require(not target.is_symlink() and not any(p.is_symlink() for p in target.rglob("*")), "linked vendor directory")
    for name, src in files.items():
        require(src.is_file() and not src.is_symlink() and not Path(name).is_absolute()
                and ".." not in Path(name).parts, f"invalid vendor input {name}")
    marker = target / ".staged"
    if target.exists():
        existing = {p.relative_to(target).as_posix() for p in target.rglob("*") if p.is_file() and p != marker}
        # Existing installs of the first SQLite and curl stagers predate the
        # marker. Adopt only a complete byte-identical set, never unknown files.
        if existing == set(files) and all(digest(target / key) == digest(src) for key, src in files.items()):
            if not marker.exists():
                marker.touch(exist_ok=False)
            return
        require(marker.is_file(), f"refusing to overwrite an unmanaged {directory} vendor directory")
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".stage-") as work:
        new, old = Path(work) / "new", Path(work) / "previous"
        for name, src in files.items():
            dest = new / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            # UPSTREAM(blood/workspace-symlinks): the workspace needs its own copy of every C input.
            shutil.copyfile(src, dest)
        (new / ".staged").touch()
        if target.exists():
            target.rename(old)
        try:
            new.rename(target)
        except BaseException:
            if old.exists():
                old.rename(target)
            raise
