"""Check archived macOS medians and render the HANDOVER tables from raw measurements."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
from lab import HELPERS, ROOT, TMP, identical, require, sources

ARCHIVE = HERE / "benchmarks.json"
HOT_PATHS = {
    "credstore": ("vault_ops_per_s", "vault ops/s"),
    "usage-scanner": ("MiB_per_s", "MiB/s JSONL"),
    "relay-server": ("frames_per_s", "WS frames/s"),
    "git-helper": ("git_ops_per_s", "Git ops/s"),
    "mcp-relay": ("http_probe_ms", "ms/probe"),
    "execd": ("pty_mib_per_s", "MiB/s PTY"),
}
METRICS = {
    "unstripped_bytes", "stripped_bytes", "hello_ms", "hello_cpu_ms", "hello_peak_bytes",
    "hot_peak_bytes", "hot_cpu_ms", "incremental_check_ms", "incremental_check_cpu_ms",
    "clean_build_ms", "clean_build_cpu_ms",
}


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def driver_hash():
    digest = hashlib.sha256()
    for name in ("benchmark.py", "benchmark_hot.py"):
        digest.update((ROOT / "scripts" / name).read_bytes() + b"\0")
    return digest.hexdigest()


def verify(helper, item, receipts):
    receipt = read(receipts / "darwin" / (helper + ".json"))
    identical(helper + " source", sources(helper), receipt["source"])
    identical(helper + " Rust source", sources(helper, True), receipt["reference"])
    identical(helper + " binaries", {key: receipt[key] for key in ("rust", "blood")}, item["binaries"])
    count = item["runs"]
    require(type(count) is int and count >= 7, "need seven or more samples")
    require("arm64" in item["platform"] and "macOS" in item["platform"], "wrong benchmark platform")
    expected = METRICS | {HOT_PATHS[helper][0]}
    identical("size measurement arms", {"rust", "blood"}, set(item["sizeImages"]))
    for side in ("rust", "blood"):
        sizes = item["sizeImages"][side]
        raw, stripped = sizes["unstripped_sha256"], sizes["stripped_sha256"]
        require(raw != stripped and all(re.fullmatch("[0-9a-f]{64}", s) for s in (raw, stripped)),
                "unverified symbol or strip image")
        if side == "rust":
            identical("Rust symbol image", receipt["rust"], raw)
        samples = item["samples"][side]
        identical("sample count", count, len(samples))
        for sample in samples:
            identical("sample metrics", expected, set(sample))
            require(all(type(v) in (float, int) and math.isfinite(v) and v > 0 for v in sample.values()),
                    "missing or invalid measurement")
            for field in ("stripped_bytes", "unstripped_bytes"):
                identical("size image " + field, sizes[field], sample[field])
            require(sample["stripped_bytes"] < sample["unstripped_bytes"], "unexpected size after strip")
        medians = {k: statistics.median(row[k] for row in samples) for k in expected}
        identical(helper + " " + side + " medians", medians, item["median"][side])


def tables(results):
    def pair(key, scale=1, digits=2):
        return " / ".join(f"{row[side][key] / scale:,.{digits}f}" for side in ("rust", "blood"))

    print("| Helper | Unstripped bytes | Stripped bytes | Hello ms | Hello peak MiB | Workload peak MiB | Workload |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for h in HELPERS:
        key, unit = HOT_PATHS[h]
        row = results[h]["median"]
        print(f"| {h} | {pair('unstripped_bytes', digits=0)} | {pair('stripped_bytes', digits=0)} |"
              f" {pair('hello_ms')} | {pair('hello_peak_bytes', 1048576)} | {pair('hot_peak_bytes', 1048576)} |"
              f" {pair(key)} {unit} |")
    print()
    print("| Helper | Hello CPU ms | Workload CPU ms | Incremental check ms | Check CPU ms | Clean build s | Build CPU s |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for h in HELPERS:
        row = results[h]["median"]
        print(f"| {h} | {pair('hello_cpu_ms')} | {pair('hot_cpu_ms')} | {pair('incremental_check_ms')} |"
              f" {pair('incremental_check_cpu_ms')} | {pair('clean_build_ms', 1000)} | {pair('clean_build_cpu_ms', 1000)} |")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", action="store_true", help="validate and save a complete set of fresh results")
    parser.add_argument("--table", action="store_true")
    args = parser.parse_args()
    if args.archive:
        results = {h: read(TMP / "bench" / (h + ".json")) for h in HELPERS}
        payload = dict(version=2, driver=driver_hash(), helpers=results)
    else:
        payload = read(ARCHIVE)
        identical("benchmark version", 2, payload["version"])
        identical("measurement driver", driver_hash(), payload["driver"])
        results = payload["helpers"]
    identical("benchmark inventory", set(HELPERS), set(results))
    for helper in HELPERS:
        verify(helper, results[helper], (TMP if args.archive else HERE) / "evidence")
    if args.archive:
        ARCHIVE.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    if args.table:
        tables(results)
    else:
        print("All six release comparisons match the recorded executables and raw sample medians")


if __name__ == "__main__":
    main()
