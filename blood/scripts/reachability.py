#!/usr/bin/env python3
"""List Blood modules that no shipped client can reach.

Reachability starts at the desktop shell, the web shell and the shared views,
and follows non-private declarations partitioned by package. Comments and
string/raw-string literals are stripped first, cross-package calls must be
qualified with the package name, and `.method(` calls only follow receivers
whose `(package, type)` has already been reached.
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
DECLARATION = re.compile(r"^(pub |priv )?(?:shareable )?(fn|struct|enum|const) (?:(\w+)\.)?(\w+)", re.M)
BARE_WORD = re.compile(r"(?<!\.)\b([A-Za-z_]\w*)\b")
QUALIFIED_2 = re.compile(r"(?<!\.)\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\b")
QUALIFIED_3 = re.compile(r"(?<!\.)\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\.([A-Za-z_]\w*)\b")
METHOD_CALL = re.compile(r"\.([A-Za-z_]\w*)\s*\(")


def _is_ident_char(ch):
    return ch.isalnum() or ch == "_"


def strip_comments_and_strings(text):
    """Blank out //, /* */, r#\"...\"#, \"...\" and char literals, keeping newlines."""
    out = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            out.append("  ")
            i += 2
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            depth = 1
            while i < n and depth > 0:
                if text[i] == "/" and i + 1 < n and text[i + 1] == "*":
                    out.append("  ")
                    i += 2
                    depth += 1
                elif text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    depth -= 1
                else:
                    out.append("\n" if text[i] == "\n" else " ")
                    i += 1
            continue
        if ch == "r" and (i == 0 or not _is_ident_char(text[i - 1])):
            j = i + 1
            while j < n and text[j] == "#":
                j += 1
            if j < n and text[j] == '"':
                hashes = j - (i + 1)
                close = '"' + ("#" * hashes)
                out.append(" " * (j - i + 1))
                i = j + 1
                while i < n:
                    if text.startswith(close, i):
                        out.append(" " * len(close))
                        i += len(close)
                        break
                    out.append("\n" if text[i] == "\n" else " ")
                    i += 1
                continue
        if ch == '"':
            out.append(" ")
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    out.append(" ")
                    out.append("\n" if text[i + 1] == "\n" else " ")
                    i += 2
                    continue
                if c == '"':
                    out.append(" ")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        if ch == "'":
            j = i + 1
            if j < n and text[j] == "\\":
                j += 2
                while j < n and text[j] not in ("'", "\n") and j - i <= 12:
                    j += 1
            elif j < n and text[j] not in ("'", "\n"):
                j += 1
            if j < n and text[j] == "'":
                out.append(" " * (j - i + 1))
                i = j + 1
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def modules():
    for path in sorted((ROOT / "packages").glob("*/*.blood")):
        if path.name != "package.blood" and not TEST_FILE.search(path.name):
            yield path.relative_to(ROOT).as_posix(), path.read_text(encoding="utf-8")


def unreachable():
    sources = {name: strip_comments_and_strings(text) for name, text in modules()}
    packages = {name.split("/")[1] for name in sources}
    free_by_pkg = defaultdict(lambda: defaultdict(set))
    priv_free_by_pkg = defaultdict(lambda: defaultdict(set))
    type_by_pkg = defaultdict(lambda: defaultdict(set))
    priv_type_by_pkg = defaultdict(lambda: defaultdict(set))
    method_by_pkg_type = defaultdict(lambda: defaultdict(set))
    method_by_name = defaultdict(set)

    for name, text in sources.items():
        pkg = name.split("/")[1]
        for vis, kind, recv, decl_name in DECLARATION.findall(text):
            is_priv = vis == "priv "
            if recv:
                # Blood 0.0.25 treats `priv fn Type.method` as file-local.
                if is_priv:
                    continue
                key = (pkg, recv)
                method_by_pkg_type[key][decl_name].add(name)
                method_by_name[decl_name].add(key)
            elif kind in ("struct", "enum"):
                (priv_type_by_pkg if is_priv else type_by_pkg)[pkg][decl_name].add(name)
            else:
                (priv_free_by_pkg if is_priv else free_by_pkg)[pkg][decl_name].add(name)

    queue = [name for name in sources if name.split("/")[1] in CLIENTS]
    seen = set(queue)
    reached_types = set()
    called_methods = set()

    def mark_files(files):
        fresh = files - seen
        if fresh:
            seen.update(fresh)
            queue.extend(fresh)

    def mark_type(pkg, typ):
        key = (pkg, typ)
        if key in reached_types:
            return
        reached_types.add(key)
        mark_files(type_by_pkg[pkg].get(typ, set()))
        methods = method_by_pkg_type.get(key)
        if methods:
            for mname in called_methods:
                targets = methods.get(mname)
                if targets:
                    mark_files(targets)

    while queue:
        mod = queue.pop()
        pkg = mod.split("/")[1]
        text = sources[mod]

        for p, typ, member in QUALIFIED_3.findall(text):
            if p in packages:
                if typ in type_by_pkg[p]:
                    mark_type(p, typ)
                    mark_files(method_by_pkg_type[(p, typ)].get(member, set()))
                elif typ in free_by_pkg[p]:
                    mark_files(free_by_pkg[p][typ])

        for first, second in QUALIFIED_2.findall(text):
            if first in packages:
                if second in free_by_pkg[first]:
                    mark_files(free_by_pkg[first][second])
                if second in type_by_pkg[first]:
                    mark_type(first, second)
            elif first in type_by_pkg[pkg]:
                mark_type(pkg, first)
                mark_files(method_by_pkg_type[(pkg, first)].get(second, set()))

        for word in BARE_WORD.findall(text):
            if word in free_by_pkg[pkg]:
                mark_files(free_by_pkg[pkg][word])
            if word in priv_free_by_pkg[pkg]:
                mark_files(priv_free_by_pkg[pkg][word])
            if word in type_by_pkg[pkg]:
                mark_type(pkg, word)
            if word in priv_type_by_pkg[pkg]:
                mark_files(priv_type_by_pkg[pkg][word])
                mark_type(pkg, word)

        for mname in METHOD_CALL.findall(text):
            if mname not in called_methods:
                called_methods.add(mname)
            for key in method_by_name.get(mname, ()):
                if key in reached_types:
                    mark_files(method_by_pkg_type[key][mname])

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
    parser.add_argument("--strict", action="store_true",
                        help="with --evidence, also exit non-zero on partial unreachable hits")
    args = parser.parse_args()
    if args.evidence:
        failed = False
        for name, stale, every in coverage(json.loads((ROOT / "parity/evidence.json").read_text(encoding="utf-8"))):
            print(f"{name}: {', '.join(stale)}" + (" (no reachable module)" if every else ""))
            failed |= True if args.strict else every
        return 1 if failed else 0
    dead, total = unreachable()
    print("\n".join(dead))
    print(f"{len(dead)} of {total} production modules are unreachable", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
