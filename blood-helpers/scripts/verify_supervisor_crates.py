"""Build, compare and qualify the Wave 3B in-process libraries."""

from __future__ import annotations

import argparse
import json
import os
import runpy
import subprocess as sp
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "crates/verification"))
from campaign import reference_count, selected_plan
from cross import FOREIGN, cross, llc
from differential import build_drivers, compare, distro_cli
from evidence import check_receipt, check_result, record
from guarded import (
    embedded_owner,
    fuzz,
    guarded,
    mutations,
    platform_smoke,
    privacy,
    test_targets,
)
from inventory import all_groups, resolve, rust_tests
from native_objects import c_objects
from reference import CRATES, EXE, baseline, driver
from workspace import (
    ROOT,
    Blood,
    audit,
    dependencies,
    runtime_env,
    source_digest,
    stage,
)


def parse():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument(
        "--group", action="append", choices=all_groups(), help="select one contract suite, repeatable"
    )
    cli.add_argument("--seeds", type=int, default=150)
    cli.add_argument("--fuzz", type=int, default=250)
    cli.add_argument(
        "--mutate", action="store_true", help="prove each mapping using an isolated production mutation"
    )
    cli.add_argument(
        "--cross", action="store_true", help="run both macOS slices and compile ELF and COFF objects"
    )
    cli.add_argument(
        "--c-headers", type=Path, help="also compile FFI objects with the Zig libc and curl headers"
    )
    cli.add_argument(
        "--bench", action="store_true", help="compare optimized binaries on identical generated input"
    )
    cli.add_argument(
        "--prior-transport", type=Path, help="also measure an earlier Blood transport driver on macOS"
    )
    cli.add_argument("--runs", type=int, default=7)
    cli.add_argument("--resources", type=Path, help="resources directory containing the packaged Blood helpers")
    cli.add_argument("--report", type=Path, help="write JSON after successful qualification")
    mode = cli.add_mutually_exclusive_group()
    mode.add_argument("--recorded", type=Path, help="validate an archived source-bound report only")
    mode.add_argument(
        "--smoke", action="store_true", help="check, lint, link native drivers and run OS-specific tests"
    )
    mode.add_argument(
        "--inventory", action="store_true", help="check local test discovery and planned mutation sites only"
    )
    args = cli.parse_args()
    if min(args.runs, args.seeds, args.fuzz) < 1:
        cli.error("use positive run, seed and fuzz counts")
    if args.bench and args.runs < 3:
        cli.error("benchmarks require at least three samples per arm")
    if args.c_headers and not args.cross:
        cli.error("--c-headers requires --cross")
    if args.group and args.bench:
        cli.error("benchmarks require the full package set")
    if args.prior_transport and (not args.bench or sys.platform != "darwin" or not args.prior_transport.is_file()):
        cli.error("--prior-transport requires --bench on macOS and an existing release driver")
    if (args.smoke or args.inventory or args.recorded) and (
        args.mutate or args.bench or args.cross or args.report
    ):
        cli.error("select either full verification or a standalone check")
    if args.report and not args.mutate:
        cli.error("only mutation-qualified runs can write parity evidence")
    if not __debug__:
        cli.error("verification needs Python assertions")
    return args


def winres(work, b, env, mutate):
    verify = runpy.run_path(str(CRATES / "contracts/winres/verify.py"))["verify"]
    return verify(work / "winres", b.binary, env, mutations=mutate, build=os.name == "nt")


def run(args, work, profile):
    groups = sorted(set(args.group or all_groups()))
    selected = dependencies(groups) if args.group else None
    resources = args.resources or os.environ.get("PORACODE_TEST_RESOURCES")
    if resources and not (Path(resources) / "blood-helpers").is_dir():
        raise ValueError("expected a resources folder with blood-helpers")
    before = source_digest() if args.mutate else None
    folder = stage(work, selected, resources=bool(resources))
    if args.inventory:
        links, plan = resolve(groups, folder)
        print(
            f"{len(rust_tests())} source tests including build scripts. "
            f"{len(links)} selected runtime tests, {len(plan)} planned mutations. No tests executed."
        )
        return
    env = runtime_env(work)
    env["PORACODE_BASE_DIR"] = str(profile)
    if resources:
        env["PORACODE_TEST_RESOURCES"] = str(Path(resources).resolve())
    b = Blood(folder, env)
    b.run("check")
    b.run("lint")
    print("check and lint: zero findings", flush=True)
    if args.smoke:
        drivers = build_drivers(b, groups, work)
        if "helpers" in groups:
            distro_cli(b, work)
        if not args.group:
            embedded_owner(b)
            platform_smoke(b, drivers["transport"])
        if os.name == "nt" and not args.group:
            winres(work, b, env, True)
        print(f"{len(drivers)} native release drivers linked", flush=True)
        return
    links, plan = resolve(groups, folder)
    passed = baseline(env, tests=not args.group)
    rust_count = 0 if args.group else reference_count(sys.platform, bool(resources), passed)
    if rust_count:
        print(f"Rust: {rust_count} target-eligible tests passed", flush=True)
    env["PORACODE_TEST_ACP_AGENT"] = str(work / "cargo/release" / ("fake_acp_agent" + EXE))
    privacy(b)
    targets = test_targets(folder)
    report, props = guarded(b, targets, args.seeds)
    tapes = fuzz(b, groups, args.fuzz)
    reference = driver(work, [g for g in groups if g != "transport"], env)
    drivers = build_drivers(b, groups, work)
    pairs = {g: compare(g, drivers[g], reference, env) for g in groups}
    if "helpers" in groups:
        pairs["helpers"] += distro_cli(b, work, work / "cargo/release" / ("poracode-forge-http" + EXE))
    print(f"{sum(pairs.values())} paired comparisons", flush=True)
    platform = cross(b, drivers, work) if args.cross else {}
    native = (
        c_objects(Path(llc()).with_name("clang"), args.c_headers.resolve(), work, FOREIGN)
        if args.c_headers
        else {}
    )
    windows = {} if args.group else winres(work, b, env, args.mutate)
    benchmarks = {}
    if args.bench:
        run_comparison = runpy.run_path(str(CRATES / "bench/run.py"))["compare"]
        rust = driver(work, [], env, bench=True)
        candidate = b.build("bench_runner.main", work / ("bench-blood" + EXE))
        benchmarks = run_comparison(rust, candidate, args.runs, binary=b.binary)
        variants = b.build("bench_delivery.main", work / ("bench-delivery" + EXE))
        compare_modes = runpy.run_path(str(CRATES / "bench/delivery.py"))["compare"]
        benchmarks["delivery"] = compare_modes(variants, env, max(13, args.runs))
        if sys.platform == "darwin":
            paths = {"rust": reference, "blood": drivers["transport"]}
            if args.prior_transport:
                paths["prior"] = args.prior_transport.resolve(strict=True)
            compare_live = runpy.run_path(str(CRATES / "bench/transport.py"))["compare"]
            benchmarks["live"] = compare_live(paths, 3)
            print(json.dumps(benchmarks["live"]["summary"], indent=2))
        for suite in (benchmarks, benchmarks["delivery"]):
            print(json.dumps({k: v["median"] for k, v in suite["workloads"].items()}, indent=2))
    if args.mutate:
        selected = selected_plan(links, plan, sys.platform, bool(resources))
        caught = mutations(b, selected, report)
        restored = b.tests("--guard", *targets)
        if {c["name"] for c in restored["choices"]} != {c["name"] for c in report["choices"]}:
            raise ValueError("restored tests differ from the original guarded set")
        result = record(
            groups,
            report,
            args.seeds,
            props,
            args.fuzz,
            tapes,
            links,
            caught,
            pairs,
            drivers,
            reference,
            bool(resources),
        )
        result.update(
            rustTests=rust_count, cross=platform, native=native, winres=windows, benchmarks=benchmarks
        )
        if before != result["source"]:
            raise ValueError("verification inputs changed during this run")
        if not args.group and args.seeds >= 150 and args.fuzz >= 250:
            check_result(result)
        if args.report:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(
            f"{len(caught)} mutations caught. {len(result['verified'])} native runtime mappings verified, "
            f"{len(result['portable'])} portable, {len(result['excluded'])} excluded by platform or staging.",
            flush=True,
        )


def main():
    args = parse()
    if args.recorded:
        audit()
        check_receipt(args.recorded)
        return
    if not args.inventory and not os.getenv("CI") and not os.getenv("PORACODE_HEAVY_GATE_HELD"):
        gate = ROOT / "scripts/heavy-run-gate.mjs"
        raise SystemExit(sp.call(["node", gate, "--", sys.executable, "-B", __file__, *sys.argv[1:]], cwd=ROOT))
    scratch = ROOT / "tmp"
    scratch.mkdir(exist_ok=True)
    with (
        tempfile.TemporaryDirectory(prefix="poracode-crates-") as directory,
        tempfile.TemporaryDirectory(prefix="supervisor-profile-", dir=scratch) as profile,
    ):
        # Also isolate in-process smoke fixtures which do not run in a
        # separate Python worker. Neither path depends on the active profile.
        os.environ["PORACODE_BASE_DIR"] = profile
        run(args, Path(directory).resolve(), Path(profile))


if __name__ == "__main__":
    main()
