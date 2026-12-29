#!/usr/bin/env python3
"""List Blood modules that no shipped client can reach.

Reachability starts at the desktop shell, the web shell and the shared views,
and follows every declared name. Matching by name can only overstate what is
reachable, so a module listed here has no production caller. A passing test
for such a module proves the module, not the client.
"""
import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLIENTS = ("ui_app", "app_web", "shell_desktop")
TEST_FILE = re.compile(r"(_tests|_fixtures?|test_support)\.blood$")
DECLARATION = re.compile(r"^(?:pub |priv )?(?:shareable )?(?:fn|struct|enum|const) (?:\w+\.)?(\w+)", re.M)
WORD = re.compile(r"[A-Za-z_]\w*")


def modules():
    for path in sorted((ROOT / "packages").glob("*/*.blood")):
        if path.name != "package.blood" and not TEST_FILE.search(path.name):
            yield path.relative_to(ROOT).as_posix(), path.read_text(encoding="utf-8")


def unreachable():
    sources = dict(modules())
    words = {name: set(WORD.findall(text)) for name, text in sources.items()}
    owners = defaultdict(set)
    for name, text in sources.items():
        for declared in DECLARATION.findall(text):
            owners[declared].add(name)
    queue = [name for name in sources if name.split("/")[1] in CLIENTS]
    seen = set(queue)
    while queue:
        for word in words[queue.pop()]:
            fresh = owners.get(word, set()) - seen
            seen |= fresh
            queue.extend(fresh)
    return sorted(set(sources) - seen), len(sources)


def coverage(proofs):
    """Yield each complete proof that cites a module no client can reach."""
    missing = set(unreachable()[0])
    for name, proof in proofs.items():
        files = [item for item in proof.get("implementation", []) if item.startswith("packages/")]
        stale = [item for item in files if item in missing]
        if proof.get("complete") is True and stale:
            yield name, stale, len(stale) == len(files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", action="store_true",
                        help="list complete proofs that cite an unreachable module")
    args = parser.parse_args()
    if args.evidence:
        hollow = False
        for name, stale, every in coverage(json.loads((ROOT / "parity/evidence.json").read_text(encoding="utf-8"))):
            print(f"{name}: {', '.join(stale)}" + (" (no reachable module)" if every else ""))
            hollow |= every
        return 1 if hollow else 0
    dead, total = unreachable()
    print("\n".join(dead))
    print(f"{len(dead)} of {total} production modules are unreachable", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
