"""Interleaved release benchmarks. Run under the repository heavy-run gate."""
from __future__ import annotations

import argparse
import json
import os
import platform
import resource
import shutil
import statistics
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

from lab import BIN, ENTRIES, HELPERS, NAMES, NATIVE, ROOT, RUST, SYSTEM, TMP, digest, executable, git_sandbox, require, sandbox


def elapsed(fn):
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.perf_counter_ns()
    fn()
    duration = (time.perf_counter_ns() - start) / 1e6
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = after.ru_utime - before.ru_utime + after.ru_stime - before.ru_stime
    return duration, 1000 * cpu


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
    return dict(hello_ms=took, hello_cpu_ms=1000 * (usage.ru_utime + usage.ru_stime),
                hello_peak_bytes=usage.ru_maxrss * (1 if SYSTEM == "darwin" else 1024))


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
            build = ["blood", "build", "--release", "--symbols", ENTRIES[helper], "-o", str(scratch / "bin")]
            check = ["blood", "check", helper]
        def run(cmd):
            sp.run(cmd, check=True, cwd=cwd, env=env, stdout=sp.DEVNULL)
        clean, clean_cpu = elapsed(lambda: run(build))
        run(check)
        incremental, inc_cpu = elapsed(lambda: run(check))
        return dict(clean_build_ms=clean, clean_build_cpu_ms=clean_cpu,
                    incremental_check_ms=incremental, incremental_check_cpu_ms=inc_cpu)


def measure(helper, count, builds):
    def hot(binary, root, env):
        argv = [sys.executable, ROOT / "scripts/benchmark_hot.py", helper, binary, root]
        return json.loads(sp.check_output(argv, cwd=root, env=env, timeout=120))

    samples = {"rust": [], "blood": []}
    binaries = {"rust": executable(RUST, helper), "blood": executable(BIN, helper)}
    with (git_sandbox() if helper == "git-helper" else sandbox("bench")) as (root, env):
        symbols = root / "blood-symbols"
        sp.run(["blood", "build", "--release", "--symbols", ENTRIES[helper], "-o", symbols], cwd=ROOT, check=True)
        # Populate log/repository fixtures before sampling so repository
        # initialization and fixture subprocesses never enter the RSS numbers.
        for binary in binaries.values():
            hot(binary, root, env)
        for run in range(count):
            order = ("blood", "rust") if run % 2 else ("rust", "blood")
            for side in order:
                binary = binaries[side]
                startup = launch(binary, env)
                raw, stripped = sizes(binary if side == "rust" else symbols, root)
                samples[side].append(dict(unstripped_bytes=raw, stripped_bytes=stripped,
                                          **startup, **hot(binary, root, env)))
    if builds:
        for i in range(count):
            for side in (("blood", "rust") if i % 2 else ("rust", "blood")):
                print(helper, "build", i + 1, side, flush=True)
                samples[side][i].update(build_sample(helper, side))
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
        require(helper in HELPERS, "unknown helper")
        report = measure(helper, args.runs, args.builds)
        (dest / (helper + ".json")).write_text(json.dumps(report, indent=2) + "\n")
        print(helper, report["median"], flush=True)


if __name__ == "__main__":
    main()
