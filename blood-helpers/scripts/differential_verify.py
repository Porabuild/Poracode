"""Run identical external workloads against the release binaries on this OS."""
import argparse
import importlib
import json
import sys
from lab import Pair, SYSTEM, TMP, VERSIONED, supported
from original_cases import paired


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helpers", nargs="*", metavar="HELPER")
    args = parser.parse_args()
    if not __debug__:
        sys.exit("assertions are required")
    evidence = TMP / "evidence" / SYSTEM
    evidence.mkdir(parents=True, exist_ok=True)
    for helper in args.helpers or supported():
        if helper not in supported():
            parser.error(f"unknown helper {helper} for this system")
        dest = evidence / (helper + ".json")
        dest.unlink(missing_ok=True)
        pair = Pair(helper)
        pair.hello()
        importlib.import_module("verify_" + helper.replace("-", "_")).run(pair)
        if helper not in ("relay-server", "wslfs", "hostdb-writer", *VERSIONED):
            paired(pair)
        result = pair.result()
        dest.write_text(json.dumps(result, indent=2) + "\n")
        print(f"{helper}: {sum(pair.cases.values())} differential comparisons across {len(pair.cases)} cases")


if __name__ == "__main__":
    main()
