"""Schedule the existing storage comparisons without changing the receipt-bound drivers."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys

import hostdb_run
from lab import Pair, NATIVE, require
import verify_hostdb_writer as verify


def groups(platform):
    # A seed is indivisible: its refusal threshold applies across ALL starting schemas.
    # Each Windows runner also exercises the migration edge cases. Keep the two
    # heaviest operation groups (thousands of launches and large imports) apart.
    rest = tuple(p for p in verify.PARTS if p not in ("migrations", "imports", "custody"))
    if platform == "win32":
        return [
            (("migrations", "custody"), verify.SEEDS[:1]),
            (("migrations", "imports", "history"), verify.SEEDS[1:3]),
            (("migrations", *(p for p in rest if p != "history")), verify.SEEDS[3:]),
        ]
    # Imports dominated Linux. On macOS they took only 81 s versus 270 s
    # on Linux x64, so put the 93 s history suite beside them there.
    large = ("imports", "history") if platform == "darwin" else ("imports",)
    return [
        (("migrations", *large), verify.SEEDS),
        (("custody", *(p for p in rest if p not in large)), ()),
    ]


def compare(parts, seeds):
    pair = Pair("hostdb-writer", alone=True)
    pair.hello()
    # This process owns one group. Leave the original refusal checks, edge cases,
    # worker limits and per-part failure handling in verify.run.
    verify.SEEDS = seeds
    print(f"Writer parts {parts}, migration seeds {seeds}", flush=True)
    if sys.platform == "win32":
        # The migrations spend most of their time waiting on disk. Overlap
        # operations in separate temp directories. Both tables and migrations
        # use the same cached schema builder, so finish linking it first.
        verify.rust_tool()
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(verify.run, pair, subset)
                    for subset in (("migrations",), tuple(p for p in parts if p != "migrations"))]
            errors = [exc for job in jobs if (exc := job.exception())]
        if errors:
            raise ExceptionGroup("Windows writer comparisons failed", errors)
    else:
        verify.run(pair, parts)
    return dict(parts=parts, cases=pair.cases, accepted=hostdb_run.ACCEPTED,
                operations=sorted(getattr(pair, "operations", ())),
                blood=pair.binaries[1], source=pair.source, reference=pair.reference)


def check(reports):
    require(len({(r["blood"], r["source"], r["reference"]) for r in reports}) == 1,
            "writer shards used different Blood images or source trees")
    parts = Counter(p for r in reports for p in r["parts"])
    expected = Counter(verify.PARTS.keys())
    expected["migrations"] = sum("migrations" in names for names, _ in groups(sys.platform))
    require(parts == expected, f"incomplete or duplicate writer parts: {parts}")
    cases = Counter()
    operations = set()
    accepted = Counter()
    for report in reports:
        cases.update(report["cases"])
        operations.update(report["operations"])
        accepted.update(report["accepted"])
    hostdb_run.ACCEPTED = accepted
    count = len(verify.versions(NATIVE / "hostdb-writer"))
    for seed in verify.SEEDS:
        case = "migrate-empty" if seed is None else f"migrate-seed-{seed}"
        require(cases[case] == count, f"{case}: expected {count} schemas, got {cases[case]}")
    verify.everything_accepted(operations)
    verify.everything_covered(verify.ledger(), cases)
    print(f"hostdb-writer: {sum(cases.values())} differential comparisons across {len(cases)} cases")


if __name__ == "__main__":
    if not __debug__:
        sys.exit("assertions are required")
    plan = groups(sys.platform)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--group", type=int, choices=range(len(plan)))
    args = parser.parse_args()
    paths = [args.directory / f"writer-{i}.json" for i in range(len(plan))]
    if args.group is None:
        check([json.loads(path.read_text(encoding="utf-8")) for path in paths])
    else:
        result = compare(*plan[args.group])
        args.directory.mkdir(parents=True, exist_ok=True)
        paths[args.group].write_text(json.dumps(result), encoding="utf-8")
