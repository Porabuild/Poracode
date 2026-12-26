"""Interleaved release benchmarks. Run under the repository heavy-run gate."""
from __future__ import annotations

import argparse
import importlib
import json
import os
import platform
import shutil
import statistics
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

from lab import BIN, ENTRIES, HELPERS, NAMES, NATIVE, ROOT, RUST, SYSTEM, TMP, digest, executable, require, sandbox


def elapsed(fn):
    start = time.perf_counter_ns()
    fn()
    return (time.perf_counter_ns() - start) / 1e6


def launch(binary, env):
    # wait4 reports the child itself. RUSAGE_CHILDREN would retain earlier peaks.
    start = time.perf_counter_ns()
    pid = os.posix_spawn(str(binary), [str(binary), "--hello"], env, file_actions=[
        (os.POSIX_SPAWN_OPEN, 0, os.devnull, os.O_RDONLY, 0),
        (os.POSIX_SPAWN_OPEN, 1, os.devnull, os.O_WRONLY, 0),
    ])
    _, status, usage = os.wait4(pid, 0)
    took = (time.perf_counter_ns() - start) / 1e6
    require(os.waitstatus_to_exitcode(status) == 0, "handshake failed")
    return took, usage.ru_maxrss * (1 if SYSTEM == "darwin" else 1024)


def sizes(binary, root):
    dest = root / "stripped"
    shutil.copyfile(binary, dest)
    sp.run(["strip", dest], check=True, capture_output=True)
    return binary.stat().st_size, dest.stat().st_size


def build_sample(helper, side):
    # Never clean a developer target or reuse a previous sample's artifacts.
    with tempfile.TemporaryDirectory(prefix="poracode-clean-") as work:
        scratch = Path(work)
        env = os.environ.copy()
        if side == "rust":
            target = str(scratch / "target")
            env.update(CARGO_TARGET_DIR=target, CARGO_BUILD_BUILD_DIR=target,
                       CARGO_PROFILE_RELEASE_STRIP="none", RUSTC_WRAPPER="")
            cwd = NATIVE
            flags = ["--locked", "-p", NAMES[helper]]
            build = ["cargo", "build", "--release", *flags]
            check = ["cargo", "check", *flags]
        else:
            cwd = ROOT
            env.update(BLOOD_DB=str(scratch / "database"), BLOOD_CACHE_DIR=str(scratch / "cache"))
            build = ["blood", "build", "--symbols", ENTRIES[helper], "-o", str(scratch / "bin")]
            check = ["blood", "check", helper]
        def run(cmd):
            sp.run(cmd, check=True, cwd=cwd, env=env, stdout=sp.DEVNULL)
        clean = elapsed(lambda: run(build))
        run(check)
        incremental = elapsed(lambda: run(check))
        return clean, incremental


def measure(helper, count, builds):
    hot = importlib.import_module("verify_" + helper.replace("-", "_")).benchmark
    samples = {"rust": [], "blood": []}
    binaries = {"rust": executable(RUST, helper), "blood": executable(BIN, helper)}
    with sandbox("bench") as (root, env):
        symbols = root / "blood-symbols"
        sp.run(["blood", "build", "--symbols", ENTRIES[helper], "-o", symbols], cwd=ROOT, check=True)
        for run in range(count):
            order = ("blood", "rust") if run % 2 else ("rust", "blood")
            for side in order:
                binary = binaries[side]
                startup, rss = launch(binary, env)
                raw, stripped = sizes(binary if side == "rust" else symbols, root)
                metric, rate = hot(binary, root, env)
                samples[side].append(dict(unstripped_bytes=raw, stripped_bytes=stripped,
                                          hello_ms=startup, hello_peak_bytes=rss, **{metric: rate}))
    if builds:
        for i in range(count):
            for side in (("blood", "rust") if i % 2 else ("rust", "blood")):
                print(helper, "build", i + 1, side, flush=True)
                clean, incremental = build_sample(helper, side)
                samples[side][i].update(clean_build_ms=clean, incremental_check_ms=incremental)
    return {
        "platform": platform.platform(), "runs": count,
        "binaries": {side: digest(path) for side, path in binaries.items()},
        "samples": samples,
        "median": {side: {k: statistics.median(v[k] for v in group) for k in group[0]}
                   for side, group in samples.items()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=7)
    parser.add_argument("--builds", action="store_true")
    parser.add_argument("helpers", nargs="*")
    args = parser.parse_args()
    require(args.runs >= 7, "the release comparison requires at least seven samples")
    require(sys.platform in ("darwin", "linux"), "the RSS measurement uses POSIX wait4")
    dest = TMP / "bench"
    dest.mkdir(parents=True, exist_ok=True)
    for helper in args.helpers or HELPERS:
        report = measure(helper, args.runs, args.builds)
        (dest / (helper + ".json")).write_text(json.dumps(report, indent=2) + "\n")
        print(helper, report["median"], flush=True)


if __name__ == "__main__":
    main()
