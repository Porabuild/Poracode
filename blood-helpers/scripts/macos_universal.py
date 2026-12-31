"""Build the Intel slices and merge them with the qualified arm64 releases."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile

import macos_release
from build import blood, compiler_env, copy_workspace
from lab import BIN, ENTRIES, ROOT, SYSTEM, digest, executable, identical, release_flags, require, sandbox, supported


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("intel_release", type=Path, nargs="?", help="Intel reference release directory with matching C archives")
    parser.add_argument("--cli", action="store_true", help="only the CLI, without references")
    args = parser.parse_args()
    require(SYSTEM == "darwin" and os.uname().machine == "arm64", "run on an Apple Silicon Mac with Rosetta")
    require(args.cli or args.intel_release, "name the Intel reference release")
    intel = None if args.cli else args.intel_release.resolve()
    out = BIN / "darwin-universal"
    out.mkdir(exist_ok=True)
    results = {}
    # UPSTREAM(blood/workspace-symlinks): a load refuses links in the workspace.
    require(not any(p.is_symlink() for p in ROOT.rglob("*")), "symlink in workspace")
    with tempfile.TemporaryDirectory(prefix="bh-intel-") as work, sandbox("universal") as (root, runtime):
        stage = Path(work).resolve()
        copy_workspace(stage)
        for package, lib in [] if args.cli else [("git-helper", "libgit2.a"), ("execd", "libsqlite3.a"), ("hostdb-writer", "libsqlite3.a")]:
            matches = list((intel / "build").glob("**/" + lib))
            require(len(matches) == 1, f"provide exactly one Intel {lib} archive")
            # Apple cctools in Xcode 16 consumes everything after -verify_arch as architectures.
            sp.run(["lipo", matches[0], "-verify_arch", "x86_64"], check=True)
            # UPSTREAM(blood/workspace-symlinks): the workspace needs its own copy of every C input.
            shutil.copyfile(matches[0], stage / package / "vendor/lib" / lib)
        # A program can have the same name as the folder of its package.
        built = stage / "intel-programs"
        built.mkdir()
        # Keep Blood's store outside the staged source tree as well.
        with tempfile.TemporaryDirectory(prefix="bh-intel-store-") as cache:
            env = compiler_env(Path(cache))
            for helper in ["poracode-cli"] if args.cli else supported():
                native = executable(BIN, helper)
                foreign = executable(built, helper)
                require(native.is_file(), f"build {helper} for arm64 first")
                blood(env, "build", ENTRIES[helper], "--target", "x86_64-apple-darwin",
                      *release_flags(helper), "-o", foreign, cwd=stage)
                if helper == "poracode-cli":
                    macos_release.finish(foreign)
                merged = executable(out, helper)
                sp.run(["lipo", "-create", native, foreign, "-output", merged], check=True)
                merged.chmod(0o755)
                for arch, reference in [("arm64", native), ("x86_64", foreign if args.cli else executable(intel, helper))]:
                    extract = built / f"{helper}-{arch}"
                    sp.run(["lipo", merged, "-thin", arch, "-output", extract], check=True)
                    identical("extracted " + arch + " " + helper, digest(native if arch == "arm64" else foreign),
                              digest(extract))
                    links = sp.check_output(["otool", "-L", extract], text=True)
                    if helper in ("relay-server", "execd"):
                        require("/Security.framework/" not in links,
                                f"{helper} {arch} unexpectedly loads Security.framework")
                    if helper in ("hook", "chrome-native-host"):
                        # These start for every agent event and browser request.
                        libraries = [line.split()[0] for line in links.splitlines()[1:]]
                        identical(f"{helper} {arch} libraries", ["/usr/lib/libSystem.B.dylib"], libraries)
                    for arg in (["--hello", "--hello-v6"] if helper == "execd" else ["--hello"]):
                        expected = sp.check_output([reference, arg], cwd=root, env=runtime, timeout=15)
                        actual = sp.check_output(["/usr/bin/arch", "-" + arch, merged, arg],
                                                 cwd=root, env=runtime, timeout=15)
                        identical("universal " + arch + " " + helper, json.loads(expected), json.loads(actual))
                if args.cli:
                    return
                results[helper] = dict(arm64=digest(native), x64=digest(foreign), universal=digest(merged),
                                       referenceX64=digest(executable(intel, helper)))
                print(f"{helper}: verified both slices", flush=True)
    (out / "slices.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
