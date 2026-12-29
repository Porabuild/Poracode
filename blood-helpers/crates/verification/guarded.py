"""Qualification gates for guarded tests, seeded properties, tapes and mutants."""

from __future__ import annotations

import runpy
import shutil
import subprocess as sp
import sys
from pathlib import Path

from campaign import tape_names
from eligibility import STAGED, platforms, selection
from inventory import NAMESPACE, resolve
from reference import CRATES, platform_reference
from workspace import Blood, packages, stage_runtime


def test_targets(stage):
    return [folder for folder in sorted(packages().values()) if any((stage / folder).glob("*_tests.blood"))]


def embedded_owner(blood):
    """Link and run a host consumer in a tree containing only the runtime."""
    work = blood.root.parent / "embedded"
    folder = stage_runtime(work, CRATES / "contracts/owner")
    env = dict(blood.env, BLOOD_DB=str(work / "db"), BLOOD_CACHE_DIR=str(work / "cache"))
    owner = Blood(folder, env)
    if any((folder / name).exists() for name in ("probe", "contracts", "bench", "fuzz")):
        raise ValueError("test package leaked into the runtime workspace")
    owner.run("check", "owner")
    result = owner.tests("--guard", "owner")
    print(f"embedded owner: {result['passed']} guards passed in the runtime workspace", flush=True)


def guarded(blood, targets, seeds):
    report = blood.tests("--guard", *targets)
    names = {choice["name"] for choice in report["choices"]}
    if len(names) != report["passed"] or report["failed"]:
        raise ValueError("guarded execution did not pass every selected test")
    print(f"guarded: {len(names)} passed, {report['skipped']} platform exclusions", flush=True)
    if any(c["cases"] > 1 for c in report["choices"]):
        props = blood.tests("--guard", "--seeds", str(seeds), *targets)
        if any(c["observation"]["ran"] != seeds for c in props["choices"]):
            raise ValueError("seed campaign did not reach its declared case count")
        print(f"seeded: {props['passed']} properties x {seeds}", flush=True)
    else:
        props = {"passed": 0}
    return report, props["passed"]


def privacy(blood):
    for source in sorted(CRATES.glob("contracts/*/forbidden.blood.in")):
        group = source.parent.name
        folder = Path("contracts") / group / "driver"
        target = blood.root / folder / "forbidden.blood"
        if not target.parent.is_dir():
            continue
        try:
            shutil.copyfile(source, target)
            check = blood.run("check", str(folder), check=False)
            text = check.stdout + check.stderr
            if not check.returncode or "privacy_violation" not in text or group + "_driver.forged" not in text:
                raise ValueError(f"{group}: private state escaped, or unexpected diagnostic: {text[:500]}")
        finally:
            target.unlink(missing_ok=True)
        blood.run("check", str(folder))
        print(f"{group}: foreign construction rejected", flush=True)


def mutations(blood, plan, report):
    """Execute individual source mutations. A compiler failure never counts as a kill."""
    baseline = {item["name"] for item in report["choices"]}
    caught = {}
    for label, item, tests in plan:
        active = sorted(set(tests))
        if not active or not set(active).issubset(baseline):
            raise ValueError(f"{label}: missing guarded baseline for {set(active) - baseline}")
        path = blood.root / item["path"]
        original = path.read_text(encoding="utf-8")
        if original.count(item["before"]) != 1:
            raise ValueError(f"stale mutation: {label}")
        try:
            path.write_text(original.replace(item["before"], item["after"]), encoding="utf-8")
            failed = blood.tests("--guard", *active, fail=True)
        finally:
            path.write_text(original, encoding="utf-8")
        killed = set()
        for choice in failed["choices"]:
            obs = choice["observation"]
            # The guard identifies a test helper assertion as a trap. Reject
            # production traps, arbitrary diagnostics and all other failures.
            header = obs["detail"].partition("\n")[0]
            assertion = header.startswith(("blood failure: assert failed in ", "blood trap: assertion_failed in "))
            if obs["stop"] == "Failed" and assertion and "_tests.blood:" in header:
                killed.add(choice["name"])
        if set(active) != killed:
            why = [
                (c["name"], c["observation"]["detail"][:260])
                for c in failed["choices"]
                if c["name"] not in killed
            ]
            raise ValueError(f"mutation {label}: expected {active}, got {sorted(killed)}. {why}")
        caught[label] = active
        print(f"mutation {label}: {len(killed)} assertion failures", flush=True)
    return caught


def fuzz(blood, groups, count):
    # UPSTREAM(blood/tape-needs-vm): tape tests run in the VM outside the guard pass.
    pkg = packages()
    files = []
    try:
        for group in groups:
            for driver in sorted((CRATES / "fuzz" / group).glob("*.blood")):
                ns = NAMESPACE.search(driver.read_text(encoding="utf-8"))[1].split(".")[0]
                target = blood.root / pkg[ns] / (driver.stem + "_fuzz_tests.blood")
                if target.exists():
                    raise ValueError(f"duplicate fuzz target {target}")
                shutil.copyfile(driver, target)
                files.append(target.relative_to(blood.root).as_posix())
        if not files:
            raise ValueError("no fuzz drivers selected")
        blood.run("lint", *files)
        report = blood.tests("--fuzz", str(count), *files)
        if {c["name"] for c in report["choices"]} != tape_names(groups):
            raise ValueError("some selected tapes did not run")
        if any(not c["tape"] or c["observation"]["ran"] < count for c in report["choices"]):
            raise ValueError("fuzz campaign did not execute the selected cases")
        print(f"fuzz: {report['passed']} tapes x {count}", flush=True)
        return report["passed"]
    finally:
        for f in files:
            (blood.root / f).unlink()


def platform_smoke(blood, transport):
    """Qualify the contracts that need a native kernel, loader or bundle."""
    links, plan = resolve(["helpers", "terminal", "trees"], blood.root)
    staged = (blood.root / "hello/staged_tests.blood").is_file()
    native = selection(links, sys.platform, staged)["verified"]
    cases = {k: v for k, v in native.items() if k == STAGED or platforms(k) == {sys.platform}}
    platform_reference(blood.env, cases)
    targets = ["watch/live_tests.blood", "supervisor/acp-process", *sorted(cases.values())]
    if sys.platform == "linux":
        targets += ["paths/special_tests.blood", "terminal/linux_session_tests.blood"]
    elif sys.platform == "win32":
        targets += [
            "supervisor/child/environment_tests.blood",
            "supervisor/transport/host_tests.blood",
            "supervisor/providers/router/process_tests.blood",
        ]
    report = blood.tests("--guard", *targets)
    baseline = {c["name"] for c in report["choices"]}
    required = set(cases.values())
    if not required.issubset(baseline):
        raise ValueError(f"missing native tests: {required - baseline}")
    changes = [
        (label, item, sorted(required.intersection(names)))
        for label, item, names in plan
        if required.intersection(names)
    ]
    caught = mutations(blood, changes, report)
    if {name for tests in caught.values() for name in tests} != required:
        raise ValueError("missing platform-specific mutation evidence")
    if changes:
        clean = blood.tests("--guard", *targets)
        if {c["name"] for c in clean["choices"]} != baseline:
            raise ValueError("restored native tests differ from baseline")
    print(
        f"{sys.platform}: {len(baseline)} guarded platform tests, {len(required)} named mutation checks",
        flush=True,
    )
    interact = runpy.run_path(str(CRATES / "contracts/transport/cases.py"))["interact"]
    root = blood.root.parent / "pipe-smoke"
    root.mkdir()
    for action in (
        "echo", "reject-input", "blocked", "graceful", "timeout", "descendant",
        "wake-stdout", "wake-stderr", "exit-only",
    ):
        interact([transport, "one-shot"], action, root)
    interact([transport, "acp"], "wide-stderr", root)
    if sys.platform in ("darwin", "linux"):
        launch = runpy.run_path(str(CRATES / "contracts/transport/launch.py"))
        launch["isolated"]([transport, "one-shot"], root)
        launch["script"]([transport, "one-shot"], root)
        if len(list(launch["lookup"]([transport, "one-shot"], root))) != 3:
            raise ValueError("missing admitted PATH checks")
        verify_exit_fallback(root)
    stalled_reader = runpy.run_path(str(CRATES / "contracts/transport/pressure.py"))["stalled_reader"]
    stalled_reader([transport, "one-shot"], root)
    print(
        f"{sys.platform}: pipe and exit readiness, EOF, broken pipe, stalled output, timeout and descendant cleanup passed",
        flush=True,
    )


def verify_exit_fallback(root):
    source = CRATES / "contracts/transport/wait_fallback.c"
    exe = root / "exit-fallback"
    sp.run(["cc", "-std=gnu17", "-Wall", "-Wextra", "-Werror", str(source), "-o", str(exe)], check=True)
    sp.run([exe], check=True, timeout=5)
