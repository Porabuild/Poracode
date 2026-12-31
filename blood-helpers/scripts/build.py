"""Build release executables. --verify also runs the workspace and VM-only tests."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess as sp
import tempfile
from pathlib import Path

from lab import BIN, ENTRIES, HELPERS, ROOT, SYSTEM, WINDOWS, executable, release_flags, require, supported


def compiler():
    return os.environ.get("BLOOD") or shutil.which("blood") or str(Path.home() / ".blood/bin/blood")


def compiler_env(scratch, *, fresh=True):
    env = os.environ.copy()
    for key in ("BLOOD_DB", "BLOOD_CACHE_DIR", "BLOOD_PKG_CACHE"):
        if fresh or not env.get(key):
            env[key] = str(scratch / key)
        require(not Path(env[key]).resolve().is_relative_to(ROOT.parent), f"{key} must be outside the checkout")
    if WINDOWS:
        import windows_release
        windows_release.configure(env, scratch)
    return env


def blood(env, *args, cwd=ROOT, lint=False):
    argv = [compiler(), *map(str, args)]
    print("+ blood", *argv[1:], flush=True)
    if lint:
        p = sp.run(argv, env=env, cwd=cwd, stdout=sp.PIPE, stderr=sp.STDOUT, text=True)
        print(p.stdout, end="")
        p.check_returncode()
        require("lint[" not in p.stdout, "resolve all Blood lints before packaging")
    else:
        sp.run(argv, check=True, env=env, cwd=cwd)


def testable():
    """Packages with tests whose C sources exist on this system. Checks and lints cover the others."""
    absent = set(HELPERS) - set(supported())
    folders = {p.parent.name for p in ROOT.glob("*/package.blood")} - absent
    return sorted(f for f in folders if any(line.startswith("test ") for p in (ROOT / f).glob("*.blood")
                                            for line in p.read_text(encoding="utf-8").splitlines()))


def copy_workspace(stage):
    require(not stage.resolve().is_relative_to(ROOT.parent), "build directories must be outside the checkout")
    stage.mkdir(exist_ok=True)
    for name in ("package.lock", "workspace.blood", "blood-lint.json"):
        shutil.copyfile(ROOT / name, stage / name)
    for manifest in ROOT.glob("*/package.blood"):
        shutil.copytree(manifest.parent, stage / manifest.parent.name, symlinks=True)
    # UPSTREAM(blood/workspace-symlinks): a load refuses links, so copy files and fail early.
    require(not any(p.is_symlink() for p in stage.rglob("*")), "symlink in staged Blood workspace")


def fuzz(scratch, cases):
    # UPSTREAM(blood/tape-needs-vm): --guard refuses std.Tape and --fuzz requires it, so fuzz a separate copy.
    stage = scratch / "fuzz"
    copy_workspace(stage)
    targets = []
    for driver in sorted((ROOT / "fuzz").glob("*.blood")):
        path = stage / driver.stem / "fuzz_tests.blood"
        shutil.copy2(driver, path)
        if driver.stem not in testable():
            continue
        targets.append(path.relative_to(stage).as_posix())
    require(targets, "no VM fuzz tests found")
    isolated = compiler_env(scratch / "fuzz-stores")
    blood(isolated, "lint", *targets, cwd=stage, lint=True)
    blood(isolated, "test", "--fuzz", str(cases), *targets, cwd=stage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--linux-musl-prefix", type=Path,
                        help="build portable Linux helpers against a qualified static C prefix")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--seeds", default=150, type=int)
    parser.add_argument("--fuzz", default=250, type=int)
    parser.add_argument("helpers", nargs="*")
    args = parser.parse_args()
    # UPSTREAM(blood/workspace-symlinks): a load refuses links in the workspace.
    require(not any(p.is_symlink() for p in ROOT.rglob("*")), "symlink in Blood workspace")
    available = supported()
    selected = args.helpers or list(available)
    for helper in selected:
        if helper not in available:
            parser.error(f"unknown helper {helper} for this system")
    # Stage host C dependencies only for targets built in ROOT (or when verifying the workspace).
    host_targets = set(available) if args.verify else (
        {"execd"} & set(selected) if args.linux_musl_prefix else set(selected)
    )
    if "git-helper" in host_targets and (ROOT / 'git-helper/package.blood').is_file():
        from git_deps import prepare
        prepare()
    if "mcp-relay" in host_targets and (ROOT / 'tls/package.blood').is_file():
        from curl_deps import prepare
        prepare()
    if (host_targets & {"execd", "hostdb-writer"}) and (ROOT / 'execd/package.blood').is_file():
        from sqlite_deps import prepare
        prepare()
    BIN.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="poracode-compiler-") as directory:
        scratch = Path(directory).resolve()
        env = compiler_env(scratch, fresh=False)
        blood(env, "--version")
        if args.verify:
            blood(env, "check")
            blood(env, "lint", lint=True)
            blood(env, "test", "--guard", *testable())
            blood(env, "test", "--guard", "--seeds", str(args.seeds), *testable())
            fuzz(scratch, args.fuzz)
        portable_targets = [h for h in selected if h != "execd"]
        if args.linux_musl_prefix and portable_targets:
            import linux_release
            portable = scratch / "musl"
            copy_workspace(portable)
            static_env = compiler_env(scratch / "musl-stores")
            triple = linux_release.prepare(portable, args.linux_musl_prefix, static_env, helpers=portable_targets)
        for helper in selected:
            target = executable(BIN, helper)
            if args.linux_musl_prefix and helper != "execd":
                blood(static_env, "build", ENTRIES[helper], "--target", triple, *release_flags(helper), "-o", target,
                      cwd=portable)
                require(linux_release.linkage(target)["static"], f"{helper} still requires a dynamic loader")
            else:
                blood(env, "build", ENTRIES[helper], *release_flags(helper), "-o", target)
            if WINDOWS:
                import windows_release
                windows_release.finish(env, helper, target)
            elif SYSTEM == "darwin" and helper == "poracode-cli":
                import macos_release
                macos_release.finish(target)


if __name__ == "__main__":
    main()
