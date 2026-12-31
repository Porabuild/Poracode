"""Check the size and membership of the deterministic test campaigns."""

from __future__ import annotations

import re
from collections import Counter
from functools import cache

from eligibility import applicable, selection
from inventory import BLOOD_TEST, NAMESPACE, rust_tests
from reference import CRATES
from workspace import packages

TEST = re.compile(r'^(?:@target\(([^\n]*)\)\n)?test "([^"]+)"(.*)', re.MULTILINE)
OS = {"darwin": "macos", "win32": "windows", "linux": "linux"}


@cache
def guards(platform, staged):
    """Discover guards from package source, separately from Blood's runner."""
    targets, properties = set(), set()
    files = [src for package in packages().values() for src in (CRATES / package).glob("*_tests.blood")]
    if staged:
        files.append(CRATES / "contracts/helpers/staged_tests.blood")
    for src in files:
        text = src.read_text(encoding="utf-8")
        ns = NAMESPACE.search(text)[1]
        for target, name, suffix in TEST.findall(text):
            if target and f'"{OS[platform]}"' not in target:
                continue
            key = f"{ns}.{name}"
            if key in targets:
                raise ValueError(f"duplicate guard {key}")
            targets.add(key)
            if "(seed:" in suffix:
                properties.add(key)
    return targets, properties


def selected_plan(links, plan, platform_name, staged):
    # Rust mappings follow their own cfg. Extra regressions in the port
    # have only Blood's @target, including the POSIX child-process probes.
    cases = selection(links, platform_name, staged)
    required = set(cases["verified"].values()) | set(cases["portable"].values())
    available, _ = guards(platform_name, staged)
    if not required.issubset(available):
        raise ValueError(f"mapped guards are unavailable: {required - available}")
    excluded = {links[key]["test"] for key in cases["excluded"]}
    selected = []
    for label, item, tests in plan:
        names = [name for name in tests if name in available and name not in excluded]
        if names:
            selected.append((label, item, names))
    return selected


FUZZ_PACKAGES = {
    "acp": ("supervisor/acp",),
    "base": ("framing", "json-fields", "supervisor/streams"),
    "codex": ("supervisor/providers/codex",),
    "control": ("supervisor/core",),
    "helpers": ("forge-http", "hello"),
    "muse": ("supervisor/providers/muse",),
    "stdio": ("supervisor/providers/devin", "supervisor/providers/pi"),
    "terminal": ("terminal",),
    "transport": ("supervisor/transport",),
    "trees": ("paths", "watch"),
    "webstream": ("supervisor/providers/claude_stream", "supervisor/providers/opencode"),
    "workflow": (
        "supervisor/sidecar",
        "supervisor/skills",
        "supervisor/subagents",
        "supervisor/tool-filter",
        "supervisor/workflow",
    ),
}


def fuzz_files(groups):
    known = {pkg for pkgs in FUZZ_PACKAGES.values() for pkg in pkgs}
    actual = {p.parent.relative_to(CRATES).as_posix() for p in CRATES.rglob("fuzz_tests.blood")}
    if known != actual:
        raise ValueError(f"fuzz package map mismatch: missing={sorted(actual - known)}, extra={sorted(known - actual)}")
    return [f"{pkg}/fuzz_tests.blood" for group in groups for pkg in FUZZ_PACKAGES[group]]


def tape_names(groups):
    names = set()
    for rel in fuzz_files(groups):
        text = (CRATES / rel).read_text(encoding="utf-8")
        ns = NAMESPACE.search(text)[1]
        for test in BLOOD_TEST.findall(text):
            name = ns + "." + test
            if name in names:
                raise ValueError(f"duplicate tape {name}")
            names.add(name)
    return names


def minimum_pairs(group, platform, staged):
    # The static transcript file and the generated campaign are additive.
    # These independent floors stop an early return in a fixture generator
    # from silently certifying a smaller matrix. Extra comparisons are fine.
    file = CRATES / "contracts" / group / "cases.jsonl"
    fixed = len(file.read_bytes().splitlines()) if file.is_file() else 0
    posix = platform != "win32"
    generated = {
        "acp": 231,
        "base": 1763,
        "codex": 3000,
        "control": 330,
        "muse": 98,
        "stdio": 0,
        "terminal": 1468,
        "webstream": 355,
        "workflow": 667,
        "transport": 44 + 10 * posix + (platform == "darwin"),
        "trees": 735 + 7 * posix,
        # Includes 12 invocations of the independent distro executable.
        "helpers": 46 + 3 * posix + (5 + 2 * posix) * staged,
    }
    return fixed + generated[group]


def reference_count(platform, staged, passed=None):
    expected = Counter(test for key, (_, _, test) in rust_tests().items() if applicable(key, platform, staged))
    if passed is not None and (expected - passed or passed - expected):
        raise ValueError(
            f"Rust run differs from inventory. Missing {expected - passed}, extra {passed - expected}"
        )
    return expected.total()


def check_campaign(result, groups):
    if result["rustTests"] != reference_count(result["platform"], result["staged"]):
        raise ValueError("incomplete named Rust baseline")
    guarded, properties = guards(result["platform"], result["staged"])
    if (
        result["seeds"] < 150
        or result["casesPerTape"] < 250
        or result["properties"] != len(properties)
        or result["guarded"] != len(guarded)
        or result["tapes"] != len(tape_names(groups))
    ):
        raise ValueError("incomplete guard, property or fuzz campaign")
    for group in groups:
        minimum = minimum_pairs(group, result["platform"], result["staged"])
        if type(result["pairs"][group]) is not int or result["pairs"][group] < minimum:
            raise ValueError(f"expected at least {minimum} paired cases for {group}")
