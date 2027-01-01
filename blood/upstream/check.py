#!/usr/bin/env python3
"""Check marked workarounds. Refresh the Markdown site lists with --write."""
import argparse
from collections import defaultdict
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
REPOS = {
    "blood": ("anomalyco/blood",),
    "bloodheroui": ("Porabuild/BloodHeroUI", "Porabuild/PoraUI"),
    "uidiff": ("Porabuild/uidiff",),
}
MARK = re.compile(r"^\s*(?://|#|/\*) UPSTREAM\(([a-z]+/[a-z0-9-]+)\): (\S.*?)\s*(?:\*/)?\s*$")
NAME = re.compile(r"(\d{3})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md")
META = re.compile(r"^Version `([^`]+)` · Platforms ([^|\n]+) · Status ([^|\n]+)$", re.M)
START, END = "<!-- sites -->", "<!-- /sites -->"


def markers():
    sites = defaultdict(list)
    for folder in ("packages", "libs", "scripts", "tests", "workspace.blood"):
        base = ROOT / folder
        for path in sorted(base.rglob("*")) if base.is_dir() else (base,):
            if path.is_symlink() or not path.is_file() or path.suffix not in {
                ".blood", ".py", ".js", ".mjs", ".c", ".m", ".h", ".sh", ".css", ".ts", ""
            }:
                continue
            rel = path.relative_to(ROOT).as_posix()
            for n, line in enumerate(path.read_text().splitlines(), 1):
                if "UPSTREAM(" not in line:
                    continue
                found = MARK.fullmatch(line)
                if not found or found[1].split("/")[0] not in REPOS:
                    raise ValueError(f"{rel}:{n} invalid UPSTREAM marker")
                sites[found[1]].append((rel, found[2]))
    return sites


def publish(path, expected, write):
    def canonical(text):
        # Allow Markdown formatters to pad the index table.
        return [re.sub(r"(?<=\|)-{3,}(?=\|)", "---", re.sub(r" *\| *", "|", line))
                if line.startswith("|") else line for line in text.splitlines()]
    if path.is_file() and canonical(path.read_text()) == canonical(expected):
        return
    if not write:
        raise ValueError(f"Stale {path.name}. Run python3 blood/upstream/check.py --write")
    path.write_text(expected)


def build(write):
    sites = markers()
    entries, numbers = {}, set()
    for target, repo in REPOS.items():
        for path in sorted((HERE / target).glob("*.md")):
            name = NAME.fullmatch(path.name)
            if not name or (target, name[1]) in numbers:
                raise ValueError(f"Invalid or duplicate report number in {path.name}")
            numbers.add((target, name[1]))
            tag = f"{target}/{name[2]}"
            if tag in entries or tag not in sites:
                raise ValueError(f"Duplicate or unreferenced report {tag}")
            source = path.read_text()
            metadata = META.search(source)
            if not metadata or not any(f"https://github.com/{slug}" in source for slug in repo):
                raise ValueError(f"Check the upstream, version, platforms and status in {tag}")
            for title in ("Root cause", "Minimal repro", "Proposed fix", "Cleanup and verification"):
                if not re.search(rf"^## {title}\n\n\S", source, re.M):
                    raise ValueError(f"{tag} needs {title}")
            if source.count(START) != 1 or source.count(END) != 1:
                raise ValueError(f"{tag} needs a single marker list")
            links = [f"- [`{rel}`](../../{rel}) — {detail}" for rel, detail in sorted(sites[tag])]
            before, after = source.split(START)
            _, after = after.split(END)
            expected = before + START + "\n\n" + "\n".join(links) + "\n\n" + END + after
            publish(path, expected, write)
            for link in re.findall(r"\]\(([^)]+)\)", expected):
                if "://" in link:
                    continue
                linked = (path.parent / link.split("#")[0]).resolve()
                if not linked.is_relative_to(ROOT) or not linked.is_file():
                    raise ValueError(f"{tag} has a missing or external artifact {link}")
            entries[tag] = (target, name[1], *metadata.groups(), path)
    untracked = sorted(sites.keys() - entries.keys())
    if untracked:
        raise ValueError(f"Workaround without a report {untracked}")
    for path in HERE.glob("*/*.patch"):
        patch = path.read_text()
        header = re.match(r"(?:diff --git a/[^\n]+ b/[^\n]+\n(?:new file mode 100644\n)?)?"
                          r"--- (?:a/[^\n]+|/dev/null)\n\+\+\+ b/[^\n]+\n@@ ", patch)
        if not path.with_suffix(".md").is_file() or not header:
            raise ValueError(f"Unpaired or invalid patch {path.name}")
    rows = [
        "# Upstream workarounds",
        "",
        "These reports and patch proposals are local. A source observation can still require a platform retest. No patch is applied by the build.",
        "",
        "Search for `UPSTREAM(target/slug)` to find the removal sites. Each linked report gives the affected release, a minimal repro, the proposed fix and the cleanup checks.",
        "",
        "Add one numbered note per cause and one marker per independent adaptation. Run `python3 blood/upstream/check.py --write` to refresh the site lists and this table. Run the same command without `--write` to validate them. Retire a note and its patch with the final marker after the upstream release passes those checks. Git history retains the record.",
        "",
        "| id | target | version | platforms | status | poracode_workarounds | patch_or_repro_path |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for tag in sorted(entries, key=lambda key: entries[key][:2]):
        target, number, version, platforms, status, path = entries[tag]
        note = path.relative_to(HERE)
        detail = f"[Repro]({note}#minimal-repro)"
        if path.with_suffix(".patch").is_file():
            detail += f" · [Patch]({note.with_suffix('.patch')})"
        files = sorted({rel for rel, _ in sites[tag]})
        work = " · ".join(f"[{Path(rel).name}](../{rel})" for rel in files)
        rows.append(f"| [{target}/{number}]({note}) | {target} | {version} | {platforms} | {status} | {work} | {detail} |")
    publish(HERE / "INDEX.md", "\n".join(rows) + "\n", write)
    print(f"{len(entries)} upstream reports, {sum(map(len, sites.values()))} marked sites, "
          f"{len(list(HERE.glob('*/*.patch')))} patch proposals")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    try:
        build(parser.parse_args().write)
    except ValueError as exc:
        sys.exit(str(exc))
