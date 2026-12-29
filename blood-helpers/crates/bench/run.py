"""Interleave independent release driver processes. The caller owns the heavy-run gate."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[3]
ARMS = ("rust", "blood")
METRICS = ("wall_ms", "cpu_ms", "peak_bytes", "work_ms", "ns_per_item", "rate")


class Fixture(NamedTuple):
    name: str
    passes: int
    unit: str
    payload: bytes
    items: int
    size: int


def compact(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def fixtures(marker: str):
    """The producer is outside both timed processes. One fixture fits in 512 KiB."""
    raw, framed = bytearray(), bytearray()
    for i in range(128):
        line = compact({"index": i, "text": marker}).encode()
        record = line[:-2] + bytes([ord(marker) - 25 + i % 26]) * (1024 - len(line)) + line[-2:]
        raw.extend(record)
        if i % 2:
            key = "exec-π".encode()
            cursors = (1024 * i).to_bytes(8) + (1024 * (i + 1)).to_bytes(8)
            record = len(key).to_bytes(4) + key + cursors + record
        framed.extend(len(record).to_bytes(4) + bytes([1 + i % 2]) + record)
    for name, passes in (("encode", 2048), ("decode", 4096), ("fragmented", 1024)):
        yield Fixture(name, passes, "MiB/s", bytes(raw if name == "encode" else framed), 128, len(framed))

    manifest = {
        "id": "test-acp",
        "displayName": "Test ACP runtime",
        "binary": "test-agent",
        "acpArgs": ["stdio"],
        "supportsMcp": True,
        "supportsSteering": True,
        "supportsSessionResume": False,
        "hookSupported": False,
    }
    # The fixture selects built-ins through the real registry. No fixture
    # launches a provider or depends on a local provider installation.
    providers = (
        "test-acp",
        "codex",
        "pi",
        "muse",
        "devin",
        "opencode",
        "antigravity",
        "grok",
        "cursor",
        "claude",
    )
    targets = [f"{providers[i % len(providers)]}:{marker}-worker-{i:02}" for i in range(64)]
    events = [
        {"type": "item.delta", "offset": i + 10, "delta": f"{marker}{i:02} " + "context Δ " * 8}
        for i in range(64)
    ]
    data = compact({"manifests": compact([manifest]), "targets": targets, "events": events}).encode()
    sizes = [len(compact(event).encode()) for event in events]
    for name, subscriptions in (("ring", 1), ("dispatch", 0), ("fanout", 4)):
        # The first wave starts at thread zero. Subsequent waves rotate.
        yield Fixture(
            name,
            100,
            "decisions/s" if not subscriptions else "deliveries/s",
            data,
            1000 * max(1, subscriptions),
            subscriptions * sum(sizes[i % 64] for i in range(1000)),
        )

    for name in ("ndjson", "acp"):
        lines = []
        for i in range(1000):
            stamp = f"{marker}-{i:04}"
            text = f"result {i} " + "streamed Δ😀 " * (4 + i % 9)
            if name == "ndjson":
                frame = {"type": "item.delta", "stamp": stamp, "delta": text, "index": i}
            else:
                if i % 50 == 0:
                    lines.append("wrapper banner\n")
                frame = {"jsonrpc": "2.0", "stamp": stamp}
                if i % 4 < 2:
                    frame.update(method="session/update", params={"sessionId": "s1", "update": {"text": text}})
                    if i % 4:
                        frame["id"] = stamp
                else:
                    key = "poracode-steer-" + stamp if i % 4 == 2 else stamp
                    frame.update(id=key, result={"text": text})
            lines.append(compact(frame) + ("\r\n" if i % 3 == 0 else "\n"))
        data = "".join(lines).encode()
        yield Fixture(name, 100, "MiB/s", data, 1000, len(data))

    data = "".join(
        f"{marker} {i:04} \x1b[32mready\x1b[0m\x1b[3C"
        + "stdout 界😀 " * 8
        + f"\x1b]2;build {i}\x07\x1b]133;D;0\x1b\\\r\n"
        for i in range(1024)
    ).encode()
    for name in ("utf8", "ansi"):
        start, chunks = 0, 0
        while start < len(data):
            end = min(start + 4093, len(data))
            if name == "ansi":
                while end < len(data) and data[end] & 192 == 128:
                    end -= 1
            start = end
            chunks += 1
        yield Fixture(name, 128, "MiB/s", data, chunks, len(data))

    # Each layer fans in from the same lane and its neighbour. Reusing the
    # lane's scope is legal only because its preceding writer is an ancestor.
    stages = []
    for i in reversed(range(128)):
        previous = (i // 8 - 1) * 8
        deps = [] if i < 8 else [f"{marker}{previous + j:03}" for j in (i % 8, (i + 1) % 8)]
        stages.append({"id": f"{marker}{i:03}", "depends_on": deps, "write_scope": [f"src/lane{i % 8}"]})
    yield Fixture("dag", 128, "stages/s", compact(stages).encode(), 128, 0)


def digest(path: Path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def image(path: Path, dest: Path):
    subprocess.run(["strip", "-o", dest, path], capture_output=True, check=True)
    return {
        "sha256": digest(path),
        "release_bytes": path.stat().st_size,
        "stripped_sha256": digest(dest),
        "stripped_bytes": dest.stat().st_size,
    }


def launch(path: Path, env: dict, case: Fixture | None, passes: int):
    args = [str(path), case.name, str(passes)] if case else [str(path), "--hello"]
    with tempfile.TemporaryFile() as source, tempfile.TemporaryFile() as output:
        if case:
            source.write(case.payload)
            source.seek(0)
        actions = [(os.POSIX_SPAWN_DUP2, source.fileno(), 0), (os.POSIX_SPAWN_DUP2, output.fileno(), 1)]
        start = time.perf_counter_ns()
        pid = os.posix_spawn(str(path), args, env, file_actions=actions)
        try:
            _, status, usage = os.wait4(pid, 0)
        except BaseException:
            try:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            except ProcessLookupError:
                pass
            raise
        wall = time.perf_counter_ns() - start
        output.seek(0)
        reply = output.read(4096)
    if os.waitstatus_to_exitcode(status):
        raise RuntimeError(f"{path.name} {args[1]} exited with wait status {status}")
    if not case:
        if reply != b"wave-3b\n":
            raise ValueError(f"{path.name} did not return the benchmark greeting")
        work, items, size, checksum = wall, 1, len(reply), int.from_bytes(reply)
    else:
        result = json.loads(reply)
        work, items, size, checksum = (result[k] for k in ("ns", "items", "bytes", "checksum"))
        if items != case.items * passes or size != case.size * passes:
            raise ValueError(f"{path.name} {case.name} returned unexpected counts: {result}")
    if work <= 0 or work > wall or checksum == 0:
        raise ValueError(f"invalid benchmark result from {path.name} {args[1]}")
    amount = size / (1 << 20) if case and case.unit == "MiB/s" else items
    return {
        "items": items,
        "bytes": size,
        "checksum": checksum,
        "work_ms": work / 1e6,
        "wall_ms": wall / 1e6,
        "cpu_ms": (usage.ru_utime + usage.ru_stime) * 1000,
        "user_ms": usage.ru_utime * 1000,
        "system_ms": usage.ru_stime * 1000,
        "peak_bytes": usage.ru_maxrss * (1 if sys.platform == "darwin" else 1024),
        "ns_per_item": work / items,
        "rate": amount * 1e9 / work,
    }


def evaluate(paths: dict, env: dict, case: Fixture | None, alternate: Fixture | None, runs: int):
    passes = case.passes if case else 1
    samples = {side: [] for side in paths}
    expected = None
    probes = []
    # For each workload, the second warmup changes data without changing shape or length.
    # Require both implementations to notice, even on purely read-only paths.
    for fixture in (case, alternate):
        pair = [launch(paths[side], env, fixture, 1)["checksum"] for side in ARMS]
        if pair[0] != pair[1] or (case and pair[0] in probes):
            raise ValueError(
                f"{case.name if case else 'startup'}: unmatched or insensitive warmup checksums {pair}"
            )
        probes.append(pair[0])
    for i in range(runs):
        for side in ARMS if i % 2 == 0 else ARMS[::-1]:
            sample = launch(paths[side], env, case, passes)
            if expected is None:
                expected = sample["checksum"]
            if expected != sample["checksum"]:
                raise ValueError(f"{side}: inconsistent {case.name if case else 'startup'} checksum")
            samples[side].append(sample)
    return {
        "passes": passes,
        "pairs": runs,
        "unit": case.unit if case else "launches/s",
        "input_sha256": hashlib.sha256(case.payload if case else b"").hexdigest(),
        "checksum": expected,
        "warmup_checksums": probes,
        "samples": samples,
        "median": {
            side: {key: statistics.median(row[key] for row in samples[side]) for key in METRICS}
            for side in paths
        },
    }


def toolchains():
    native = ROOT / "native"
    version = tomllib.loads((native / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
    rustc = subprocess.check_output(["rustc", "+" + version, "-V"], text=True).strip()
    installed = Path.home() / ".blood/toolchains/v0.0.25/blood"
    compiler = os.environ.get("BLOOD") or (str(installed) if installed.is_file() else shutil.which("blood"))
    if not compiler:
        raise RuntimeError("Blood 0.0.25 is required")
    blood = subprocess.check_output([compiler, "--version"], cwd=ROOT / "blood-helpers", text=True).strip()
    if blood.split()[:2] != ["blood", "0.0.25"]:
        raise RuntimeError(f"unexpected Blood compiler: {blood}")
    return {"rust": rustc, "blood": blood}


def hardware():
    info = {"logical_cpus": os.cpu_count(), "processor": platform.processor()}
    if sys.platform == "darwin":
        info["processor"] = subprocess.check_output(
            ["sysctl", "-n", "machdep.cpu.brand_string"], text=True
        ).strip()
        info["ram_bytes"] = int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True))
    else:
        info["ram_bytes"] = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
    return info


def compare(rust: Path, blood: Path, runs: int) -> dict:
    if sys.platform not in ("darwin", "linux") or runs < 1:
        raise ValueError("use at least one pair on a POSIX host with wait4")
    paths = {"rust": rust.resolve(strict=True), "blood": blood.resolve(strict=True)}
    if paths["rust"].samefile(paths["blood"]) or digest(paths["rust"]) == digest(paths["blood"]):
        raise ValueError("the two drivers must be independent")
    result = {
        "platform": platform.platform(),
        "arch": platform.machine(),
        "runs": runs,
        "versions": toolchains(),
        "hardware": hardware(),
        "profiles": {
            "rust": "Cargo release, opt-level=s, thin LTO, codegen-units=16",
            "blood": "blood build --release",
        },
        "measurement": {
            "profiles": "Each backend uses its normal deployment profile. The LLVM flags differ.",
            "work_ms": "driver time after reading stdin, including setup and all passes",
            "wall_ms": "spawn through wait4, including startup, stdin and output",
            "cpu_ms": "wait4 user + system for one fresh process",
            "peak_bytes": "wait4 peak RSS; Linux high-water marks may include pre-exec memory",
            "ns_per_item": "amortized driver time per frame, delivery, decision, record, chunk or stage",
            "sample_order": "Rust first on even zero-based sample indices, Blood first on odd indices",
        },
    }
    (ROOT / "tmp").mkdir(exist_ok=True)
    with (
        tempfile.TemporaryDirectory(prefix="wave3b-bench-") as directory,
        tempfile.TemporaryDirectory(prefix="bench-profile-", dir=ROOT / "tmp") as profile,
    ):
        root = Path(directory)
        env = {"HOME": str(root), "TMPDIR": str(root), "PORACODE_BASE_DIR": profile}
        env.update(BLOOD_THREADS="3", PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1")
        images = {side: image(path, root / side) for side, path in paths.items()}
        result["images"] = images
        workloads = {"startup": evaluate(paths, env, None, None, max(21, runs))}
        for case, alternate in zip(fixtures("w"), fixtures("z"), strict=True):
            workloads[case.name] = evaluate(paths, env, case, alternate, runs)
        result["workloads"] = workloads
        for side, path in paths.items():
            if images[side]["sha256"] != digest(path):
                raise ValueError(f"{side} driver changed during measurement")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rust", type=Path)
    parser.add_argument("blood", type=Path)
    parser.add_argument("--runs", type=int, default=7)
    options = parser.parse_args()
    print(json.dumps(compare(options.rust, options.blood, options.runs), indent=2))
