"""Measure framed ACP notification latency, driver CPU and burst retention on macOS."""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import math
import os
import platform
import random
import signal
import statistics
import struct
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

SCRIPT = Path(__file__).resolve()
ROOT = SCRIPT.parents[3]
QUIET = 50
STREAM = 240
LARGE = 4 * 1024 * 1024
BURST = 6


def emit(seed):
    """The child is local and writes only synthetic notifications."""
    rng = random.Random(seed)

    def send(phase, number=0, size=40):
        update = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "a" * size}}
        params = {"sessionId": "fixture", "update": update, "phase": phase, "index": number}
        message = {"jsonrpc": "2.0", "method": "session/update", "params": params}
        prefix = json.dumps(message, separators=(",", ":")).encode()[:-2] + b',"sent":'
        # Start the clock after constructing the payload and before the first write.
        remaining = memoryview(prefix + str(time.monotonic_ns()).encode() + b"}}\n")
        while remaining:
            remaining = remaining[os.write(1, remaining) :]

    send("ready")
    time.sleep(0.65)
    send("begin")
    for mode, count, fast, slow in (("quiet", QUIET, 0.045, 0.085), ("stream", STREAM, 0.001, 0.004)):
        for i in range(count):
            time.sleep(rng.uniform(fast, slow))
            send(mode, i)
    send("before")
    time.sleep(0.35)
    for i in range(BURST):
        send("large", i, LARGE)
        send("small", i)
        if i + 1 < BURST:
            time.sleep(0.08)
    send("after")
    time.sleep(1.4)
    send("done")


class ProcessUsage:
    """The same rusage_info_v2 counters as native/quality's macos-counters."""

    def __init__(self):
        if sys.platform != "darwin":
            raise ValueError("the driver RSS and CPU sampler requires macOS")
        self.lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        ratio = (ctypes.c_uint32 * 2)()
        if self.lib.mach_timebase_info(ctypes.byref(ratio)) or not all(ratio):
            raise OSError("Mach timebase unavailable")
        self.nanos = ratio[0] / ratio[1]

    def read(self, pid):
        # The first 16 bytes are the UUID. Never charge the Python child
        # or the observer to the transport being compared.
        values = (ctypes.c_uint64 * 20)()
        if self.lib.proc_pid_rusage(pid, 2, ctypes.byref(values)):
            raise OSError(ctypes.get_errno(), "driver counters unavailable")
        return {
            "cpu_ms": (values[2] + values[3]) * self.nanos / 1e6,
            "interrupt_wakeups": values[5],
            "rss": values[8],
            "footprint": values[9],
            "clock_ns": time.monotonic_ns(),
        }


def packet(peer, obj):
    data = json.dumps(obj, separators=(",", ":")).encode()
    peer.stdin.write(struct.pack(">IB", len(data), 1) + data)
    peer.stdin.flush()


def receive(peer):
    size, tag = struct.unpack(">IB", peer.stdout.read(5))
    if tag != 1 or size > LARGE + 4096:
        raise ValueError("invalid driver frame")
    body = peer.stdout.read(size)
    received = time.monotonic_ns()
    if len(body) != size:
        raise ValueError("incomplete frame")
    return json.loads(body), received


def observe(peer, phase, index=0, length=40):
    frame, received = receive(peer)
    if frame.get("kind") != "message" or frame.get("classification") != "notification":
        raise ValueError("unexpected driver message")
    raw = frame["raw"]
    params = raw["params"]
    if (
        raw["method"] != "session/update"
        or raw["jsonrpc"] != "2.0"
        or params["sessionId"] != "fixture"
        or params["phase"] != phase
        or params["index"] != index
        or params["update"]["content"]["text"] != "a" * length
        or params["sent"] >= received
    ):
        raise ValueError("altered notification, order or timestamp")
    return received - params["sent"]


def measure(peer, root, seed, usage):
    packet(peer, {"kind": "hello", "role": "host", "protocolVersion": 1})
    if receive(peer)[0] != {"kind": "hello", "role": "supervisor", "protocolVersion": 1}:
        raise ValueError("transport did not greet host")
    packet(peer, {
        "kind": "start",
        "provider": "acp",
        "cwd": root,
        "command": sys.executable,
        "args": ["-I", "-S", str(SCRIPT), "--emit", str(seed)],
        "env": {},
    })
    if receive(peer)[0].get("kind") != "ready":
        raise ValueError("startup failed")
    observe(peer, "ready")
    time.sleep(0.05)
    idle = usage.read(peer.pid)
    time.sleep(0.45)
    rest = usage.read(peer.pid)
    observe(peer, "begin")
    quiet = [observe(peer, "quiet", i) for i in range(QUIET)]
    stream = [observe(peer, "stream", i) for i in range(STREAM)]
    observe(peer, "before")
    before = usage.read(peer.pid)
    large = []
    for i in range(BURST):
        large.append(observe(peer, "large", i, LARGE))
        observe(peer, "small", i)
    observe(peer, "after")
    time.sleep(0.1)
    after = usage.read(peer.pid)
    time.sleep(1)
    settled = usage.read(peer.pid)
    observe(peer, "done")
    if receive(peer)[0] != {"kind": "exit", "code": 0, "signal": None} or peer.wait(timeout=5):
        raise ValueError("driver did not exit cleanly")
    if peer.stdout.read() or peer.stderr.read():
        raise ValueError("unexpected trailing data")
    return {
        "seed": seed,
        "quiet_ns": quiet,
        "stream_ns": stream,
        "large_ns": large,
        "samples": {"idle": idle, "rest": rest, "before": before, "after": after, "settled": settled},
    }


def launch(command, seed, profile, usage):
    def expired(_signal, _frame):
        raise TimeoutError("driver stalled while handling notifications")

    with tempfile.TemporaryDirectory(prefix="provider-timing-") as root:
        env = {
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": root,
            "TMPDIR": root,
            "PORACODE_BASE_DIR": profile,
            "DO_NOT_TRACK": "1",
            "PORACODE_TELEMETRY_ENABLED": "0",
            "BLOOD_THREADS": "3",
        }
        with sp.Popen(command, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as peer:
            old = signal.signal(signal.SIGALRM, expired)
            try:
                signal.alarm(22)
                return measure(peer, root, seed, usage)
            finally:
                signal.alarm(0)
                signal.signal(signal.SIGALRM, old)
                peer.stdin.close()
                if peer.poll() is None:
                    try:
                        peer.wait(timeout=3)
                    except sp.TimeoutExpired:
                        peer.kill()
                        peer.wait()


def summarize(rows):
    result = {}
    for mode in ("quiet", "stream", "large"):
        times = sorted(n / 1e6 for row in rows for n in row[mode + "_ns"])
        result[mode + "_median_ms"] = statistics.median(times)
        result[mode + "_p95_ms"] = times[math.ceil(0.95 * len(times)) - 1]
    samples = [row["samples"] for row in rows]
    for phase in ("before", "after", "settled"):
        result[phase + "_rss_bytes"] = statistics.median(s[phase]["rss"] for s in samples)
    for label, start, end in (("idle", "idle", "rest"), ("notifications", "rest", "before"), ("burst", "before", "after")):
        result[label + "_cpu_ms"] = statistics.median(s[end]["cpu_ms"] - s[start]["cpu_ms"] for s in samples)
    result["idle_wakeups_per_s"] = statistics.median(
        (s["rest"]["interrupt_wakeups"] - s["idle"]["interrupt_wakeups"])
        * 1e9 / (s["rest"]["clock_ns"] - s["idle"]["clock_ns"])
        for s in samples
    )
    return result


def compare(paths, runs):
    if runs < 3 or len(paths) < 2:
        raise ValueError("use at least three rounds and two different builds")
    hashes = {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in paths.items()}
    if len(set(hashes.values())) != len(paths):
        raise ValueError("transport images must differ")
    usage = ProcessUsage()
    results = {name: [] for name in paths}
    names = list(paths)
    (ROOT / "tmp").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT / "tmp", prefix="provider-timing-") as profile:
        for i in range(runs):
            for name in names:
                cmd = [paths[name], "transport", "acp"] if name == "rust" else [paths[name], "acp"]
                row = launch(cmd, 300 + i, profile, usage)
                results[name].append(row)
                print(name, i + 1, "quiet p95 ms", round(summarize([row])["quiet_p95_ms"], 3), flush=True)
            names = names[1:] + names[:1]
    return {
        "platform": platform.platform(),
        "arch": platform.machine(),
        "runs": runs,
        "images": hashes,
        "samples": results,
        "summary": {name: summarize(rows) for name, rows in results.items()},
    }


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--emit":
        emit(int(sys.argv[2]))
    else:
        cli = argparse.ArgumentParser(description=__doc__)
        cli.add_argument("--arm", action="append", required=True, help="NAME=path to a transport driver, reserve rust for crates-rust")
        cli.add_argument("--runs", type=int, default=3)
        cli.add_argument("--report", type=Path, required=True)
        options = cli.parse_args()
        arms = dict(item.split("=", 1) for item in options.arm)
        result = compare({k: Path(v).resolve(strict=True) for k, v in arms.items()}, options.runs)
        options.report.write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps(result["summary"], indent=2))
