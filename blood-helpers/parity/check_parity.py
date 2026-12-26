"""Match every recorded obligation to fresh differential evidence, failing closed."""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
from lab import BIN, HELPERS, NATIVE, ROOT, RUST, SYSTEM, TMP, digest, executable, sources

TEST = re.compile(r"#\[test\]\s*(?:#\[[^\n]*\]\s*)*(?:pub )?(?:async )?fn (\w+)")
FLAGS = re.compile(r'"(--[a-z][a-z0-9-]+)"')
LEDGER = HERE / "ledger.json"
PLATFORMS = ("darwin", "linux", "windows")


def inventory(helper):
    folder = NATIVE / helper
    tests, flags = {}, set()
    for path in sorted(folder.rglob("*.rs")):
        text = path.read_text(encoding="utf-8")
        found = TEST.findall(text)
        if len(found) != text.count("#[test]"):
            raise ValueError(f"unrecognized Rust test attribute in {path}")
        for test in found:
            key = path.relative_to(folder).as_posix() + "::" + test
            if key in tests:
                raise ValueError("ambiguous test " + key)
            tests[key] = []
        if "test" not in path.relative_to(folder).as_posix():
            flags.update(FLAGS.findall(text))
    return tests, flags


def update(ledger):
    for helper in HELPERS:
        tests, flags = inventory(helper)
        spec = ledger["helpers"].setdefault(helper, {})
        for key in ("modes", "commands", "errors", "edges", "platforms", "internalFlags"):
            spec.setdefault(key, {})
        for flag in sorted(flags - set(spec["internalFlags"])):
            spec["modes"].setdefault(flag, [])
        spec["rustTests"] = {name: spec.get("rustTests", {}).get(name, []) for name in tests}
    LEDGER.write_text(json.dumps(ledger, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def check(helper, spec, platforms, evidence):
    missing = []
    tests, flags = inventory(helper)
    if set(tests) != set(spec["rustTests"]):
        missing.append("stale Rust test list")
    if set(spec["modes"]) | set(spec["internalFlags"]) != flags:
        missing.append("stale CLI inventory")
    if any(not reason for reason in spec["internalFlags"].values()):
        missing.append("unclassified internal flag")
    receipts = {}
    for platform in platforms:
        path = evidence / platform / (helper + ".json")
        if not path.is_file():
            missing.append(f"{platform} lacks a differential run")
            continue
        receipt = json.loads(path.read_text(encoding="utf-8"))
        if (receipt.get("helper") != helper or receipt.get("platform") != platform or
                receipt.get("rust") == receipt.get("blood") or
                receipt.get("source") != sources(helper) or receipt.get("reference") != sources(helper, True)):
            missing.append(f"stale or invalid {platform} evidence")
            continue
        if platform == SYSTEM:
            for name, folder in (("rust", RUST), ("blood", BIN)):
                if digest(executable(folder, helper)) != receipt[name]:
                    missing.append(f"stale {name} binary")
        receipts[platform] = receipt["cases"]

    total = wired = verified = 0
    used = set()
    for group in ("modes", "commands", "errors", "edges", "rustTests"):
        if not spec[group]:
            missing.append(f"empty {group}")
        for label, cases in spec[group].items():
            if not isinstance(cases, list) or not cases:
                total += 1
                missing.append(f"{group}.{label} is unwired")
                continue
            used.update(cases)
            if not any(set(platforms) & set(spec["platforms"].get(c, PLATFORMS)) for c in cases):
                continue
            total += 1
            wired += 1
            absent = [(p, c) for c in cases for p in platforms
                      if p in spec["platforms"].get(c, PLATFORMS)
                      and receipts.get(p, {}).get(c, 0) <= 0]
            if absent:
                missing.append(f"{label} lacks {absent[0]}")
            else:
                verified += 1
    for case, targets in spec["platforms"].items():
        if not targets or not set(targets) <= set(PLATFORMS) or case not in used:
            missing.append(f"bad platform binding for {case}")
    for p, cases in receipts.items():
        unused = set(cases) - used
        if unused:
            missing.append(f"{p} has untracked cases {unused}")
    print(f"{helper}: {len(tests)} Rust tests, {wired}/{total} wired, "
          f"{verified}/{total} differentially verified on applicable targets")
    for problem in missing[:8]:
        print("  " + problem)
    return not missing and total == wired == verified


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", action="store_true", help="refresh discovery without claiming parity")
    parser.add_argument("--platform", choices=PLATFORMS, action="append")
    parser.add_argument("--evidence", type=Path, default=TMP / "evidence")
    parser.add_argument("helpers", nargs="*")
    args = parser.parse_args()
    ledger = json.loads(LEDGER.read_text(encoding="utf-8")) if LEDGER.exists() else {"version": 1, "helpers": {}}
    if args.inventory:
        update(ledger)
        return
    if ledger["version"] != 1 or set(ledger["helpers"]) != set(HELPERS):
        raise SystemExit("ledger schema or helper set mismatch")
    results = [check(h, ledger["helpers"][h], args.platform or PLATFORMS, args.evidence)
               for h in args.helpers or HELPERS]
    if not all(results):
        raise SystemExit("parity incomplete")
    print("100% of selected obligations wired, tested and differentially verified")


if __name__ == "__main__":
    main()
