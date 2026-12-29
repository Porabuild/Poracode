"""Paired release measurements. Use the same drivers as differential verification."""

import argparse
import json
import os
import platform
import select
import shutil
import statistics
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from lab import digest as sha


def stripped_bytes(binary, home):
    path = home / binary.name
    shutil.copyfile(binary, path)
    sp.run(["strip", "-x", path], check=True, stdout=sp.DEVNULL, stderr=sp.PIPE)
    return path.stat().st_size


def median(values):
    return round(statistics.median(values), 5)


def run(argv, home, *, exchanges=0):
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "PORACODE_BASE_DIR": str(home)}
    start = time.perf_counter_ns()
    proc = sp.Popen(argv, cwd=home, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE)
    deadline = time.monotonic() + 40

    def read():
        timeout = deadline - time.monotonic()
        if timeout <= 0 or not select.select([proc.stdout], [], [], timeout)[0]:
            raise TimeoutError("no response from benchmark")
        row = proc.stdout.readline()
        if not row:
            raise RuntimeError(f"benchmark exited early: {proc.stderr.read(512)!r}")
        return row

    try:
        if exchanges:
            times = []
            for j in range(exchanges + 10):
                packet = b'{"id":' + str(j).encode() + b',"action":"cancel","input":{"id":777777}}\n'
                t0 = time.perf_counter_ns()
                proc.stdin.write(packet)
                proc.stdin.flush()
                line = read()
                elapsed = time.perf_counter_ns() - t0
                assert json.loads(line) == {"id": j, "ok": True, "result": {"id": 777777, "cancelled": False}}
                if j >= 10:
                    times.append(elapsed)
            proc.stdin.close()
        else:
            proc.stdin.close()
            line = read()
        # Do not let Popen reap the child before wait4. ru_maxrss on macOS
        # is reported in bytes, independent of the Python process.
        if not select.select([proc.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
            raise TimeoutError("benchmark did not close its output")
        assert proc.stdout.read(1) == b""
        _, status, usage = os.wait4(proc.pid, 0)
        wall = time.perf_counter_ns() - start
        proc.returncode = os.waitstatus_to_exitcode(status)
        assert not proc.returncode and not proc.stderr.read()
        if not exchanges:
            if argv[1] == "--hello":
                assert json.loads(line)["helperVersion"] == "0.5.1"
                times = [wall]
            elif argv[1] == "--version":
                assert line == b"0.5.1\n"
                times = [wall]
            else:
                metrics = json.loads(line)
                times = metrics["times"]
                assert metrics["bytes"] > 0 and len(times) == int(argv[3])
        size = len(line) if exchanges or argv[1].startswith("--") else metrics["bytes"]
        return {
            "outputBytes": size,
            "wallMs": wall / 1e6,
            "cpuMs": (usage.ru_utime + usage.ru_stime) * 1000,
            "peakMiB": usage.ru_maxrss / (1024 * 1024),
            "medianMs": median(times) / 1e6,
            "p95Ms": sorted(times)[(len(times) * 95 - 1) // 100] / 1e6,
            "iterations": len(times),
        }
    finally:
        if proc.returncode is None:
            proc.kill()
            proc.wait()
        proc.stdin.close()
        proc.stdout.close()
        proc.stderr.close()


def measure(args, home):
    if platform.system() != "Darwin":
        raise RuntimeError("wait4 accounting and strip flags in this benchmark are for macOS")
    drivers = [args.fixtures / "reference", args.fixtures / "fixture"]
    helpers = [args.rust, args.blood]
    assert len({sha(p) for p in drivers + helpers}) == 4
    binaries = []
    for helper, driver in zip(helpers, drivers, strict=True):
        binaries.append(
            {"sha256": sha(helper), "fixtureSha256": sha(driver), "strippedBytes": stripped_bytes(helper, home)}
        )
    tests = [
        ("version", ["--version"], 0),
        ("hello", ["--hello"], 0),
        ("roundtrip", [], 500),
        ("tree", ["tree", "5000", "21"], 0),
    ]
    for width in (1920, 3840):
        for fmt in ("png", "jpeg"):
            tests.append((f"{fmt}-{width}", [fmt, str(width), "21", "1280"], 0))
    rows = {}
    for name, argv, exchanges in tests:
        selected = drivers if argv and not argv[0].startswith("--") else helpers
        samples = [[], []]
        for j in range(args.runs + 1):
            for side in (j % 2, 1 - j % 2):
                result = run([selected[side], *argv], home, exchanges=exchanges)
                if j > 0:
                    samples[side].append(result)
        metrics = [{key: median([s[key] for s in group]) for key in group[0]} for group in samples]
        rows[name] = {"medians": metrics, "observations": samples}
        print(
            name,
            "Rust / Blood",
            "  ".join(f"{r['medianMs']:.4f} ms, {r['peakMiB']:.2f} MiB" for r in metrics),
            flush=True,
        )
    root = Path(__file__).resolve().parents[3]
    rust = sp.check_output(["rustc", "--version"], cwd=root / "native", text=True).split()[1]
    blood = sp.check_output(["blood", "--version"], cwd=root / "blood-helpers", text=True).split()[1]
    for binary, helper, driver in zip(binaries, helpers, drivers, strict=True):
        if binary["sha256"] != sha(helper) or binary["fixtureSha256"] != sha(driver):
            raise RuntimeError("an image changed during measurement")
    return {
        "order": ["rust", "blood"],
        "rust": rust,
        "blood": blood,
        "cpu": sp.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip(),
        "os": platform.mac_ver()[0],
        "arch": platform.machine(),
        "runs": args.runs,
        "binaries": binaries,
        "rows": rows,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--runs", type=int, default=7)
    opts = parser.parse_args()
    if not __debug__ or opts.runs < 1:
        parser.error("assertions and a positive sample count are required")
    with tempfile.TemporaryDirectory(prefix="cu-bench-") as root:
        data = measure(opts, Path(root))
        opts.output.write_text(json.dumps(data, indent=2) + "\n")
        print("Stripped bytes", [b["strippedBytes"] for b in data["binaries"]])
