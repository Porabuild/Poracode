"""Recompute rates and medians from every paired measurement."""

from __future__ import annotations

import hashlib
import math
import re
import runpy
import statistics

from reference import CRATES, RUSTC
from workspace import VERSION


def verified_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
        raise ValueError("invalid SHA-256 digest")


def positive(value):
    return type(value) in (float, int) and math.isfinite(value) and value > 0


def same(left, right):
    return positive(left) and math.isclose(left, right, rel_tol=1e-12)


def check_sample(sample, items, size, amount, checksum):
    work = sample["work_ms"]
    if (
        sample["items"] != items
        or sample["bytes"] != size
        or sample["checksum"] != checksum
        or not positive(work)
        or not positive(sample["wall_ms"])
        or work > sample["wall_ms"]
        or not positive(sample["peak_bytes"])
        or min(sample["user_ms"], sample["system_ms"]) < 0
        or not same(sample["cpu_ms"], sample["user_ms"] + sample["system_ms"])
        or not same(sample["ns_per_item"], work * 1_000_000 / items)
        or not same(sample["rate"], amount * 1000 / work)
    ):
        raise ValueError("inconsistent sample or derived measurement")


def check_benchmarks(data):
    bench = runpy.run_path(str(CRATES / "bench/run.py"))
    if data["runs"] < 3:
        raise ValueError("incomplete benchmark workloads")
    if data["versions"]["blood"].split()[:2] != ["blood", VERSION] or data["versions"]["rust"].split()[:2] != [
        "rustc",
        RUSTC,
    ]:
        raise ValueError("benchmark compiler mismatch")
    images = data.get("images", {})
    if set(images) != set(bench["ARMS"]):
        raise ValueError("missing benchmark images")
    for image in images.values():
        verified_hash(image["sha256"])
        verified_hash(image["stripped_sha256"])
        # Mach-O strip may realign an already stripped, ad-hoc-signed image.
        if any(type(image[key]) is not int or image[key] <= 0 for key in ("stripped_bytes", "release_bytes")):
            raise ValueError("invalid image sizes")
    if images["blood"]["sha256"] == images["rust"]["sha256"]:
        raise ValueError("benchmark images are identical")
    check_workloads(bench, data, bench["ARMS"])
    check_delivery(data.get("delivery", {}))


def check_delivery(data):
    suite = runpy.run_path(str(CRATES / "bench/delivery.py"))
    if type(data.get("runs")) is not int or data["runs"] < 13:
        raise ValueError("incomplete delivery benchmark")
    verified_hash(data["image_sha256"])
    arms = suite["ARMS"]
    modes = suite["MODES"]
    fixtures = {f.name: f for f in suite["fixtures"]("w")}
    if set(modes) != set(fixtures):
        raise ValueError("delivery fixtures differ from available modes")
    check_workloads(suite["BENCH"], data, arms, expected=set(modes), fixtures=fixtures)
    for label, run in data["workloads"].items():
        if run["modes"] != dict(zip(arms, modes[label], strict=True)):
            raise ValueError(f"{label}: wrong delivery comparison")


def check_dispatch_trial(data):
    if data["compiler"] != "Blood " + VERSION or data["runs"] != 9:
        raise ValueError("invalid dispatch comparison")
    names = ("before", "after")
    images = data["implementations"]
    for arm, method in zip(names, ("resolve", "route"), strict=True):
        image = images[arm]
        verified_hash(image["image_sha256"])
        if image["lookup"] != method:
            raise ValueError("incorrect dispatcher variant")
        for src in ("bench/routing.blood", "supervisor/core/dispatcher.blood"):
            recorded = image["sources"][src]
            verified_hash(recorded)
            if arm == "after" and recorded != hashlib.sha256((CRATES / src).read_bytes()).hexdigest():
                raise ValueError(f"{src} changed since dispatch measurement")
    if images["before"]["image_sha256"] == images["after"]["image_sha256"]:
        raise ValueError("both dispatch measurements used the same image")
    bench = runpy.run_path(str(CRATES / "bench/run.py"))
    check_workloads(bench, data, names, expected={"dispatch", "fanout"})


def check_workloads(bench, data, arms, expected=None, *, fixtures=None):
    if fixtures is None:
        fixtures = {f.name: f for f in bench["fixtures"]("w")}
    if set(data["workloads"]) != (expected or {"startup", *fixtures}):
        raise ValueError("incomplete set of timed workloads")
    for name, run in data["workloads"].items():
        fixture = fixtures.get(name)
        passes = fixture.passes if fixture else 1
        items = fixture.items * passes if fixture else 1
        size = fixture.size * passes if fixture else len(b"wave-3b\n")
        unit = fixture.unit if fixture else "launches/s"
        payload = fixture.payload if fixture else b""
        pairs = data["runs"] if fixture else max(21, data["runs"])
        warmup = run["warmup_checksums"]
        if (
            run["pairs"] != pairs
            or not run["checksum"]
            or run["unit"] != unit
            or run["passes"] != passes
            or run["input_sha256"] != hashlib.sha256(payload).hexdigest()
            or len(warmup) != 2
            or not all(warmup)
            or (fixture and warmup[0] == warmup[1])
        ):
            raise ValueError(f"{name}: incorrect workload shape or insensitive checksums")
        if not fixture and (run["checksum"] != int.from_bytes(b"wave-3b\n") or warmup != [run["checksum"]] * 2):
            raise ValueError("startup greeting mismatch")
        amount = size / (1 << 20) if unit == "MiB/s" else items
        for arm in arms:
            samples = run["samples"][arm]
            if len(samples) != pairs:
                raise ValueError(f"{name}: incorrect sample count")
            for sample in samples:
                check_sample(sample, items, size, amount, run["checksum"])
            for key in bench["METRICS"]:
                value = statistics.median(sample[key] for sample in samples)
                if value != run["median"][arm][key]:
                    raise ValueError(f"{name}: inconsistent {arm} median for {key}")
