"""Build the Intel slices and merge them with the qualified arm64 releases."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile

from build import blood
from lab import BIN, ENTRIES, HELPERS, ROOT, SYSTEM, digest, executable, identical, require, sandbox


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("intel_release", type=Path, help="Intel reference release directory with matching C archives")
    args = parser.parse_args()
    require(SYSTEM == "darwin" and os.uname().machine == "arm64", "run on an Apple Silicon Mac with Rosetta")
    intel = args.intel_release.resolve()
    out = BIN / "darwin-universal"
    out.mkdir(exist_ok=True)
    results = {}
    require(not any(p.is_symlink() for p in ROOT.rglob("*")), "symlink in workspace")
    with tempfile.TemporaryDirectory(prefix="bh-intel-") as work, sandbox("universal") as (root, runtime):
        stage = Path(work).resolve()
        require(not stage.is_relative_to(ROOT.parent), "build caches must be outside the checkout")
        for name in ("package.lock", "workspace.blood"):
            shutil.copyfile(ROOT / name, stage / name)
        for manifest in ROOT.glob("*/package.blood"):
            shutil.copytree(manifest.parent, stage / manifest.parent.name)
        for package, lib in [("git-helper", "libgit2.a"), ("execd", "libsqlite3.a")]:
            matches = list((intel / "build").glob("**/" + lib))
            require(len(matches) == 1, f"provide exactly one Intel {lib} archive")
            sp.run(["lipo", "-verify_arch", "x86_64", matches[0]], check=True)
            shutil.copyfile(matches[0], stage / package / "vendor/lib" / lib)
        env = os.environ.copy()
        # Keep Blood's store outside the staged source tree as well.
        with tempfile.TemporaryDirectory(prefix="bh-intel-store-") as cache:
            env.update(BLOOD_DB=str(Path(cache) / "db"), BLOOD_CACHE_DIR=str(Path(cache) / "cache"))
            for helper in HELPERS:
                native = executable(BIN, helper)
                foreign = executable(stage, helper)
                require(native.is_file(), f"build {helper} for arm64 first")
                blood(env, "build", ENTRIES[helper], "--target", "x86_64-apple-darwin",
                      "--release", "--lto", "full", "-o", foreign, cwd=stage)
                merged = executable(out, helper)
                sp.run(["lipo", "-create", native, foreign, "-output", merged], check=True)
                merged.chmod(0o755)
                for arch, reference in [("arm64", native), ("x86_64", executable(intel, helper))]:
                    extract = stage / f"{helper}-{arch}"
                    sp.run(["lipo", merged, "-thin", arch, "-output", extract], check=True)
                    identical("extracted " + arch + " " + helper, digest(native if arch == "arm64" else foreign),
                              digest(extract))
                    for arg in (["--hello", "--hello-v6"] if helper == "execd" else ["--hello"]):
                        expected = sp.check_output([reference, arg], cwd=root, env=runtime, timeout=15)
                        actual = sp.check_output(["/usr/bin/arch", "-" + arch, merged, arg],
                                                 cwd=root, env=runtime, timeout=15)
                        identical("universal " + arch + " " + helper, json.loads(expected), json.loads(actual))
                results[helper] = dict(arm64=digest(native), x64=digest(foreign), universal=digest(merged),
                                       referenceX64=digest(executable(intel, helper)))
                print(f"{helper}: verified both slices", flush=True)
    (out / "slices.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
