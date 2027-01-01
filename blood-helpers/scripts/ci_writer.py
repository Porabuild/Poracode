"""Schedule the existing storage comparisons without changing the receipt-bound drivers."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time

import hostdb_migrations
import hostdb_run
from lab import Pair, NATIVE, join, require
import verify_hostdb_writer as verify


def groups(platform):
    # A seed is indivisible: its refusal threshold applies across ALL starting schemas.
    rest = tuple(p for p in verify.PARTS if p not in ("migrations", "imports", "custody"))
    if platform == "win32":
        # Custody's process launches can starve the SQLite contention checks.
        # Give it a runner of its own and put imports with the smaller seed set.
        return [
            (("custody",), ()),
            (("migrations",), verify.SEEDS[:3]),
            (("migrations", "imports"), verify.SEEDS[3:]),
            (("history", *(p for p in rest if p != "history")), ()),
        ]
    # Imports dominated Linux. On macOS they took only 81 s versus 270 s
    # on Linux x64, so put the 93 s history suite beside them there.
    large = ("imports", "history") if platform == "darwin" else ("imports",)
    return [
        (("migrations", *large), verify.SEEDS),
        (("custody", *(p for p in rest if p not in large)), ()),
    ]


def compare(parts, seeds, workers=None):
    # Each child owns one group. Set the limits before hostdb_run.pool() caches
    # its first executor. Schema migrations use a separate thread pool.
    if workers is not None:
        hostdb_run.WORKERS = min(hostdb_run.WORKERS, workers)
        hostdb_migrations.WORKERS = min(hostdb_migrations.WORKERS, workers)
    pair = Pair("hostdb-writer", alone=True)
    pair.hello()
    verify.SEEDS = seeds
    print(f"Writer parts {parts}, migration seeds {seeds}, workers {hostdb_run.WORKERS}", flush=True)
    verify.run(pair, parts)
    return dict(platform=sys.platform, parts=parts, cases=pair.cases, accepted=hostdb_run.ACCEPTED,
                operations=sorted(getattr(pair, "operations", ())),
                blood=pair.binaries[1], source=pair.source, reference=pair.reference)


def check(reports, target):
    require({r["platform"] for r in reports} == {target}, f"expected only {target} writer results")
    require(len({(r["blood"], r["source"], r["reference"]) for r in reports}) == 1,
            "writer shards used different Blood images or source trees")
    parts = Counter(p for r in reports for p in r["parts"])
    expected = Counter(verify.PARTS.keys())
    expected["migrations"] = sum("migrations" in names for names, _ in groups(target))
    require(parts == expected, f"incomplete or duplicate writer parts: {parts}")
    cases = Counter()
    operations = set()
    accepted = Counter()
    for report in reports:
        cases.update(report["cases"])
        operations.update(report["operations"])
        accepted.update(report["accepted"])
    count = len(verify.versions(NATIVE / "hostdb-writer"))
    for seed in verify.SEEDS:
        case = "migrate-empty" if seed is None else f"migrate-seed-{seed}"
        require(cases[case] == count, f"{case}: expected {count} schemas, got {cases[case]}")
    # The receipt-bound checks read module globals. Limit the target override
    # to this aggregation, which may run on a different OS from the writers.
    previous = hostdb_run.ACCEPTED, verify.SYSTEM
    try:
        hostdb_run.ACCEPTED = accepted
        verify.SYSTEM = "windows" if target == "win32" else target
        verify.everything_accepted(operations)
        verify.everything_covered(verify.ledger(), cases)
    finally:
        hostdb_run.ACCEPTED, verify.SYSTEM = previous
    print(f"hostdb-writer: {sum(cases.values())} differential comparisons across {len(cases)} cases")


def parallel(plan):
    # Round up so both groups retain two workers on three-core macOS runners.
    workers = max(1, math.ceil(hostdb_run.WORKERS / len(plan)))

    def group(directory, index):
        start = time.monotonic()
        sp.run([sys.executable, __file__, directory, "--group", str(index), "--workers", str(workers)], check=True)
        print(f"writer-{index}: {time.monotonic() - start:.1f} s", flush=True)

    with tempfile.TemporaryDirectory(prefix="writer-results-") as directory:
        with ThreadPoolExecutor(max_workers=len(plan)) as pool:
            join("writer", [pool.submit(group, directory, i) for i in range(len(plan))])
        check(read_reports(Path(directory), plan), sys.platform)


def read_reports(directory, plan):
    return [json.loads((directory / f"writer-{i}.json").read_text(encoding="utf-8")) for i in range(len(plan))]


def main():
    if not __debug__:
        sys.exit("assertions are required")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", nargs="?", type=Path)
    parser.add_argument("--platform", choices=("darwin", "linux", "win32"), default=sys.platform)
    parser.add_argument("--workers", type=int, help="Limit concurrent comparisons in this group")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--group", type=int, choices=range(len(groups(sys.platform))))
    mode.add_argument("--parallel", action="store_true")
    args = parser.parse_args()
    if args.workers is not None:
        if args.workers < 1:
            parser.error("--workers must be a positive integer")
        if args.group is None:
            parser.error("--workers requires --group")
    if args.platform != sys.platform and (args.parallel or args.group is not None):
        parser.error("only aggregation can use a foreign platform")
    plan = groups(args.platform)
    if args.parallel:
        if args.directory is not None:
            parser.error("--parallel creates its own results directory")
        parallel(plan)
    elif args.directory is None:
        parser.error("a results directory is required")
    elif args.group is None:
        check(read_reports(args.directory, plan), args.platform)
    else:
        result = compare(*plan[args.group], workers=args.workers)
        args.directory.mkdir(parents=True, exist_ok=True)
        path = args.directory / f"writer-{args.group}.json"
        path.write_text(json.dumps(result), encoding="utf-8")


if __name__ == "__main__":
    main()
