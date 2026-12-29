"""Produce source-bound evidence only after every selected comparison succeeds."""

from __future__ import annotations

import json
import platform
import sys
from pathlib import Path

from campaign import check_campaign, guards, selected_plan
from cross import FOREIGN, UNIVERSAL_HOST
from eligibility import selection
from inventory import all_groups, resolve, rust_tests
from live_evidence import check_live
from measurements import check_benchmarks, check_dispatch_trial, verified_hash
from native_objects import sources
from reference import CRATES, RUSTC
from workspace import VERSION, digest, source_digest

FORMAT = 3


def coverage(links, caught, baseline, *, staged):
    passed = {x["name"] for x in baseline["choices"]}
    groups = selection(links, sys.platform, staged)
    for key, name in {**groups["verified"], **groups["portable"]}.items():
        if name not in passed:
            raise ValueError(f"{key}: test absent from guarded baseline")
        expected = links[key]["mutations"]
        if not expected or any(name not in caught.get(m, []) for m in expected):
            raise ValueError(f"{key}: named assertion did not fail for every assigned mutation")
    return groups


def record(groups, baseline, seeds, props, fuzz, tapes, links, caught, pairs, artifacts, rust, staged):
    if groups == all_groups():
        names, _ = guards(sys.platform, staged)
        actual = {c["name"] for c in baseline["choices"]}
        if actual != names:
            raise ValueError(f"guarded test set mismatch: {sorted(names ^ actual)[:10]}")
    return {
        "format": FORMAT,
        "platform": sys.platform,
        "cpu": platform.machine(),
        "blood": VERSION,
        "rust": RUSTC,
        "source": source_digest(),
        "groups": groups,
        "staged": staged,
        "guarded": baseline["passed"],
        "properties": props,
        "seeds": seeds,
        "tapes": tapes,
        "casesPerTape": fuzz,
        "mutations": sorted(caught),
        "pairs": pairs,
        "reference": digest(rust),
        "drivers": {k: digest(v) for k, v in artifacts.items()},
        **coverage(links, caught, baseline, staged=staged),
    }


def check_images(report, groups):
    if set(report) != set(groups):
        raise ValueError("missing cross-target drivers")
    for group in groups:
        targets = report[group]
        if set(targets) != {"universal", *FOREIGN}:
            raise ValueError(f"{group}: missing cross-target artifact")
        verified_hash(targets["universal"])
        for arch in FOREIGN:
            if targets[arch]["objects"] != 1 or targets[arch]["shards"] < 1:
                raise ValueError(f"{group}: missing {arch} objects")
            verified_hash(targets[arch]["sha256"])


def check_native(native):
    if set(native) != set(FOREIGN):
        raise ValueError("incomplete set of native targets")
    for triple, machine in FOREIGN.items():
        artifact = native[triple]
        target = "x86_64-w64-windows-gnu" if machine == 0x8664 else triple
        if artifact["objects"] != len(sources(machine)) or artifact["target"] != target:
            raise ValueError(f"{triple}: missing or incorrect native objects")
        verified_hash(artifact["sha256"])


def check_resources(winres, platform_name):
    windows = platform_name == "win32"
    build_tests = {test for group, _, test in rust_tests().values() if group == "winres"}
    loader = {"windows_reads_the_version_strings", "windows_loads_the_icon"}
    missing = set() if windows else loader
    if (
        winres["passed"] != sorted(build_tests - missing)
        or winres["excluded"] != sorted(missing)
        or winres["passed"] != winres["mutated"]
    ):
        raise ValueError("stale Windows resource checks")
    filename = "poracode-test-helper." + ("exe" if windows else "dll")
    required = [f"{name}/{filename}" for name in ("stable", "nightly", "short")]
    if windows:
        required.append("loader/poracode-winres.exe")
    if [image["name"] for image in winres["images"]] != required:
        raise ValueError("missing Windows resource images")
    for image in winres["images"]:
        verified_hash(image["sha256"])


def check_result(result, *, archive=False):
    if archive and not all(result.get(field) for field in ("cross", "native", "benchmarks", "staged")):
        raise ValueError("archived evidence requires the staged, cross, FFI and benchmark runs")
    host = result.get("platform"), result.get("cpu")
    if result.get("cross") and host != UNIVERSAL_HOST:
        raise ValueError("cross evidence requires the universal host")
    if bench := result.get("benchmarks"):
        os_name, cpu = host
        prefix = {"darwin": ("macOS-", "Darwin-"), "linux": ("Linux-",)}.get(os_name, ())
        if not cpu or bench.get("arch") != cpu or not bench.get("platform", "").startswith(prefix):
            raise ValueError("benchmark host differs from the qualification host")
    if type(result["staged"]) is not bool:
        raise ValueError("invalid staged-resource declaration")
    if result.get("format") != FORMAT:
        raise ValueError("obsolete receipt format, regenerate delivery and latency measurements")
    if (result["source"], result["blood"], result["rust"]) != (
        source_digest(),
        VERSION,
        RUSTC,
    ):
        raise ValueError("stale source or compiler fingerprint")
    groups = all_groups()
    if sorted(result["groups"]) != groups or sorted(result["pairs"]) != groups:
        raise ValueError("incomplete set of paired drivers")
    artifact = result["drivers"]
    if (
        sorted(artifact) != groups
        or result["reference"] in artifact.values()
        or len(set(artifact.values())) != len(groups)
    ):
        raise ValueError("missing driver or non-independent reference")
    verified_hash(result["reference"])
    for driver in artifact.values():
        verified_hash(driver)
    check_campaign(result, groups)
    links, plan = resolve(groups, CRATES)
    expected = selection(links, result["platform"], result["staged"])
    if any(result[field] != entries for field, entries in expected.items()):
        raise ValueError("stale or incomplete Rust inventory")
    if result["guarded"] < len(expected["verified"]) + len(expected["portable"]):
        raise ValueError("more mappings than executed tests")
    check_resources(result["winres"], result["platform"])
    planned = selected_plan(links, plan, result["platform"], result["staged"])
    mutations = {label for label, _, _ in planned}
    if sorted(mutations) != result["mutations"]:
        raise ValueError("incomplete mutation campaign")
    if result["cross"]:
        check_images(result["cross"], groups)
    if result["native"]:
        check_native(result["native"])
    if result["benchmarks"]:
        check_benchmarks(result["benchmarks"])
        if result["platform"] == "darwin":
            check_live(result)


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate receipt field")
    return result


def check_receipt(path: Path):
    result = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    check_result(result, archive=True)
    trial = CRATES / "evidence/dispatcher.json"
    check_dispatch_trial(json.loads(trial.read_text(encoding="utf-8"), object_pairs_hook=unique_fields))
    print(
        f"{path.name}: {len(result['verified'])} native runtime mappings, {len(result['portable'])} portable, {len(result['excluded'])} exclusions, "
        f"{sum(result['pairs'].values())} comparisons, {len(result['mutations'])} caught mutations"
    )
