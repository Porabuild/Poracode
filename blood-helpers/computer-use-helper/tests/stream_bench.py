"""Measure large screenshot replies with and without streaming on the inert mock.

Usage: stream_bench.py MOCK OUTPUT [TRIALS]. Only STREAM_THRESHOLD differs.
Frames are synthetic noise. No display is read. POSIX only.
"""

import hashlib
import json
import os
import statistics
import sys
import time
from pathlib import Path

from retirement import process
from streaming import STATE, buffered, post

WORK = {
    "4K PNG": ("stream-4k", "png", 0),
    "4K JPEG": ("stream-4k", "jpeg", 0),
    "1080p PNG": ("stream-hd", "png", 0),
    "4K to 1280 JPEG": ("stream-4k", "jpeg", 1280),
}
FRAMES = 4


def sample(binary, mode, image_format, limit):
    data = {**STATE, "format": image_format, "max_dimension": limit, "include_text": False}
    times, digests = [], []
    with process(binary, mode) as p:
        for frame in range(FRAMES + 1):
            start = time.perf_counter()
            post(p, 1, "get_window_state", data)
            line = p.stdout.readline()
            if frame:
                times.append((time.perf_counter() - start) * 1000)
            assert line.startswith(b'{"id":1,"ok":true') and line.endswith(b"\n")
            digests.append(hashlib.sha256(line).hexdigest())
        p.stdin.close()
        _, status, usage = os.wait4(p.pid, 0)
        p.returncode = os.waitstatus_to_exitcode(status)
        assert p.returncode == 0
    peak = usage.ru_maxrss / (2**20 if sys.platform == "darwin" else 2**10)
    cpu = (usage.ru_utime + usage.ru_stime) * 1000 / (FRAMES + 1)
    return {"ms": statistics.median(times), "peakMiB": peak, "cpuMs": cpu, "bytes": len(line)}, digests


def run(arms, trials):
    report = {}
    for name, work in WORK.items():
        rows = {arm: [] for arm in arms}
        replies = []
        for trial in range(trials):
            for arm in list(arms)[:: 1 if trial % 2 else -1]:
                row, digests = sample(arms[arm], *work)
                rows[arm].append(row)
                replies.append(digests)
        assert all(digests == replies[0] for digests in replies)
        report[name] = {
            arm: {key: statistics.median(row[key] for row in found) for key in found[0]}
            for arm, found in rows.items()
        }
        print(name, json.dumps(report[name]), flush=True)
    return report


if __name__ == "__main__":
    if not __debug__:
        sys.exit("assertions are required")
    program = Path(sys.argv[1]).absolute()
    trials = int(sys.argv[3]) if len(sys.argv) > 3 else 7
    with buffered(program) as control:
        report = run({"buffered": control, "streamed": program}, trials)
    Path(sys.argv[2]).write_text(
        json.dumps({"trials": trials, "frames": FRAMES, "rows": report}, indent=2) + "\n"
    )
