"""Build release executables. --verify also runs the workspace and VM-only tests."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess as sp
import tempfile
from pathlib import Path

from lab import BIN, ENTRIES, HELPERS, ROOT, WINDOWS, executable, require


def blood(env, *args, cwd=ROOT, lint=False):
    tool = os.environ.get("BLOOD") or shutil.which("blood") or str(Path.home() / ".blood/bin/blood")
    argv = [tool, *map(str, args)]
    print("+ blood", *argv[1:], flush=True)
    if lint:
        p = sp.run(argv, env=env, cwd=cwd, stdout=sp.PIPE, stderr=sp.STDOUT, text=True)
        print(p.stdout, end="")
        p.check_returncode()
        require("lint[" not in p.stdout, "resolve all Blood lints before packaging")
    else:
        sp.run(argv, check=True, env=env, cwd=cwd)


def fuzz(env, scratch, cases):
    # v0.0.23 rejects std.Tape under --guard, and --fuzz requires it.
    # Compile the exact same sources with the VM drivers as sibling tests.
    stage = scratch / "fuzz"
    stage.mkdir()
    for name in ("package.lock", "workspace.blood"):
        shutil.copy2(ROOT / name, stage)
    for manifest in ROOT.glob("*/package.blood"):
        shutil.copytree(manifest.parent, stage / manifest.parent.name)
    targets = []
    for driver in sorted((ROOT / "fuzz").glob("*.blood")):
        path = stage / driver.stem / "fuzz_tests.blood"
        shutil.copy2(driver, path)
        targets.append(path.relative_to(stage).as_posix())
    require(targets, "no VM fuzz tests found")
    isolated = {**env, "BLOOD_DB": str(scratch / "fuzz-db")}
    blood(isolated, "lint", *targets, cwd=stage, lint=True)
    blood(isolated, "test", "--fuzz", str(cases), *targets, cwd=stage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--seeds", default=150, type=int)
    parser.add_argument("--fuzz", default=250, type=int)
    parser.add_argument("helpers", nargs="*")
    args = parser.parse_args()
    require(not any(p.is_symlink() for p in ROOT.rglob("*")), "symlink in Blood workspace")
    if (ROOT / 'git-helper/package.blood').is_file():
        from git_deps import prepare
        prepare()
    if (ROOT / 'tls/package.blood').is_file():
        from curl_deps import prepare
        prepare()
    if (ROOT / 'execd/package.blood').is_file():
        from sqlite_deps import prepare
        prepare()
    BIN.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="poracode-compiler-") as directory:
        scratch = Path(directory).resolve()
        env = os.environ.copy()
        for key in ("BLOOD_DB", "BLOOD_CACHE_DIR", "BLOOD_PKG_CACHE"):
            path = Path(env.setdefault(key, str(scratch / key))).resolve()
            require(not path.is_relative_to(ROOT.parent), f"{key} must be outside the checkout")
        if WINDOWS:
            import windows_release
            windows_release.configure(env)
        blood(env, "--version")
        if args.verify:
            blood(env, "check")
            blood(env, "lint", lint=True)
            blood(env, "test", "--guard")
            blood(env, "test", "--guard", "--seeds", str(args.seeds))
            fuzz(env, scratch, args.fuzz)
        for helper in args.helpers or HELPERS:
            if helper not in HELPERS:
                parser.error(f"unknown helper {helper}")
            target = executable(BIN, helper)
            blood(env, "build", ENTRIES[helper], "--release", "-o", target)
            if WINDOWS:
                windows_release.finish(env, helper, target)


if __name__ == "__main__":
    main()
