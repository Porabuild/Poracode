"""Validate the timing samples against the same transports used for parity."""

from __future__ import annotations

import runpy

from measurements import positive, verified_hash
from reference import CRATES

PHASES = ("idle", "rest", "before", "after", "settled")


def check_row(row, seed, protocol):
    if row["seed"] != seed or set(row["samples"]) != set(PHASES):
        raise ValueError("incorrect transport fixture seed or phase")
    for mode, key in (("quiet", "QUIET"), ("stream", "STREAM"), ("large", "BURST")):
        values = row[mode + "_ns"]
        if len(values) != protocol[key] or any(type(n) is not int or n <= 0 for n in values):
            raise ValueError(f"missing or invalid {mode} timing sample")
    previous = None
    for phase in PHASES:
        sample = row["samples"][phase]
        if (
            not positive(sample["clock_ns"])
            or not positive(sample["rss"])
            or not positive(sample["footprint"])
            or not positive(sample["cpu_ms"])
            or type(sample["interrupt_wakeups"]) is not int
            or sample["interrupt_wakeups"] < 0
        ):
            raise ValueError("invalid process counters")
        if previous and (
            sample["clock_ns"] <= previous["clock_ns"]
            or sample["cpu_ms"] < previous["cpu_ms"]
            or sample["interrupt_wakeups"] < previous["interrupt_wakeups"]
        ):
            raise ValueError("process counters went backwards")
        previous = sample


def check_live(result):
    protocol = runpy.run_path(str(CRATES / "bench/transport.py"))
    bench = result["benchmarks"]
    live = bench.get("live", {})
    if type(live.get("runs")) is not int or live["runs"] < 3:
        raise ValueError("incomplete transport timings")
    if live["arch"] != result["cpu"] or live["platform"] != bench["platform"]:
        raise ValueError("transport and benchmark hosts differ")
    images = live["images"]
    if set(images) not in ({"rust", "blood"}, {"rust", "blood", "prior"}):
        raise ValueError("incorrect set of transport drivers")
    for digest in images.values():
        verified_hash(digest)
    if (
        images["rust"] != result["reference"]
        or images["blood"] != result["drivers"]["transport"]
        or len(set(images.values())) != len(images)
    ):
        raise ValueError("timed drivers differ from qualified drivers")
    if set(live["samples"]) != set(images) or set(live["summary"]) != set(images):
        raise ValueError("missing transport samples")
    for name in images:
        rows = live["samples"][name]
        if len(rows) != live["runs"]:
            raise ValueError("missing transport rounds")
        for i, row in enumerate(rows):
            check_row(row, 300 + i, protocol)
        if live["summary"][name] != protocol["summarize"](rows):
            raise ValueError("incorrect transport statistics")
