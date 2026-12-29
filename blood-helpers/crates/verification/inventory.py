"""Discover unit tests by source and tie each obligation to a production mutation."""

from __future__ import annotations

import json
import re
from collections import Counter
from functools import cache
from pathlib import Path

from reference import CRATES, NATIVE

TEST = re.compile(r"#\[(?:tokio::)?test(?:\([^\n]*\))?\]\s*(?:#\[[^\n]*\]\s*)*(?:pub )?(?:async )?fn (\w+)")
BLOOD_TEST = re.compile(r'^test "([^"]+)"', re.MULTILINE)
NAMESPACE = re.compile(r"^namespace ([\w.]+)", re.MULTILINE)
SUPERVISOR = {
    "acp_client": "acp",
    "acp_process": "acp",
    "acp_rpc": "acp",
    "grok_client": "acp",
    "antigravity_client": "acp",
    "admission": "control",
    "event_buffer": "control",
    "dispatcher": "control",
    "session_registry": "control",
    "hook_coordinator": "control",
    "acp_manifest": "control",
    "workflow_dag": "workflow",
    "skills_scanner": "workflow",
    "tool_filter": "workflow",
    "sidecar": "workflow",
    "subagents": "workflow",
    "pi_client": "stdio",
    "pi_rpc": "stdio",
    "devin_client": "stdio",
    "json_lines": "base",
    "codex_client": "codex",
    "opencode_client": "webstream",
    "claude_stream_client": "webstream",
    "muse_rpc": "muse",
    "muse_client": "muse",
}
GROUPS = {
    "custody": "base",
    "framing": "base",
    "json-fields": "base",
    "hello": "helpers",
    "forge-http": "helpers",
    "terminal": "terminal",
    "watch": "trees",
    "paths": "trees",
    "hook-contract": "control",
    "winres": "winres",
}


def group_for(src: Path, test: str):
    crate = src.parts[0].removeprefix("poracode-")
    if crate != "supervisor":
        return GROUPS[crate]
    if src.stem == "provider_transport":
        return "codex" if test.startswith("codex_") else "transport"
    return SUPERVISOR[src.stem]


@cache
def rust_tests():
    found = {}
    root = NATIVE / "crates"
    for file in sorted(root.rglob("*.rs")):
        src = file.relative_to(root)
        text = file.read_text(encoding="utf-8")
        names = TEST.findall(text)
        if len(names) != text.count("#[test]") + text.count("#[tokio::test"):
            raise ValueError(f"unrecognized test attribute in {src}")
        for test in names:
            key = f"{src.as_posix()}::{test}"
            if key in found:
                raise ValueError(f"duplicate Rust obligation {key}")
            found[key] = (group_for(src, test), src.stem, test)
    return found


def declarations(workspace):
    """Use fully qualified Blood names. Two clients can have the same test name."""
    found = {}
    for file in sorted(workspace.rglob("*_tests.blood")):
        text = file.read_text(encoding="utf-8")
        ns = NAMESPACE.search(text)
        for test in BLOOD_TEST.findall(text):
            key = f"{ns[1]}.{test}"
            if key in found:
                raise ValueError(f"duplicate Blood test {key}")
            found[key] = file.relative_to(workspace).as_posix()
    # The packaged-bundle contract is opt-in. Keep it visible to the
    # inventory when no bundle is available, without granting a pass.
    staged = CRATES / "contracts/helpers/staged_tests.blood"
    if (workspace / "hello").is_dir() and not (workspace / "hello/staged_tests.blood").exists():
        for test in BLOOD_TEST.findall(staged.read_text(encoding="utf-8")):
            found["hello." + test] = "contracts/helpers/staged_tests.blood"
    return found


def all_groups():
    return sorted({g for g, _, _ in rust_tests().values()} - {"winres"})


def mutation_specs(groups):
    for group in groups:
        source = CRATES / "contracts" / group / "mutations.json"
        specs = json.loads(source.read_text(encoding="utf-8"))
        if not specs:
            raise ValueError(f"empty mutation set: {group}")
        for number, item in enumerate(specs, start=1):
            path = Path(item["path"])
            if (
                path.is_absolute()
                or ".." in path.parts
                or path.suffix not in {".blood", ".c", ".h"}
                or path.name.endswith("_tests.blood")
                or path.name == "package.blood"
                or path.parts[0] in {"contracts", "fuzz", "probe", "bench"}
            ):
                raise ValueError(f"mutation must target production code: {path}")
            if not item["tests"] or not item["before"] or item["before"] == item["after"]:
                raise ValueError(f"invalid mutation in {source}")
            text = (CRATES / path).read_text(encoding="utf-8")
            if text.count(item["before"]) != 1:
                raise ValueError(f"mutation {group}/{number} has a missing or ambiguous site in {path}")
            yield group, f"{group}/{number}", item


def resolve(groups, stage):
    """Return prospective links only. Success requires a clean run and a killed mutant."""
    names = declarations(stage)
    by_group = {group: {} for group in groups}
    natives = rust_tests()
    counts = Counter((g, t) for g, _, t in natives.values())
    for key, (group, module, test) in natives.items():
        if group not in by_group:
            continue
        label = f"{module}.{test}" if counts[group, test] > 1 else test
        by_group[group][label] = key
    linked = {}
    plan = []
    for group, mutation, spec in mutation_specs(groups):
        matched = []
        for label in spec["tests"]:
            rust = by_group[group].get(label)
            if not rust:
                rust = by_group[group].get(label.split(".")[-1])
            candidates = [n for n in names if n.endswith("." + label)]
            if len(candidates) > 1:
                # Duplicate names across Rust modules are intentional. The package
                # of the mutation or the source module must disambiguate them.
                package = Path(spec["path"]).parent.as_posix()
                same = [n for n in candidates if Path(names[n]).parent.as_posix() == package]
                if not same and rust:
                    module = natives[rust][1].removesuffix("_client")
                    same = [n for n in candidates if n.startswith(module + ".")]
                candidates = same
            if len(candidates) != 1:
                raise ValueError(f"expected exactly one test for {mutation} {label}: {candidates}")
            (name,) = candidates
            if rust:
                if rust in linked and linked[rust]["test"] != name:
                    raise ValueError(f"ambiguous test for {rust}")
                entry = linked.setdefault(rust, {"test": name, "file": names[name], "mutations": []})
                entry["mutations"].append(mutation)
            matched.append(name)
        plan.append((mutation, spec, matched))
    missing = [key for key, (g, _, _) in natives.items() if g in groups and key not in linked]
    if missing:
        raise ValueError(f"{len(missing)} unmapped Rust tests: {missing[:15]}")
    if len({item["test"] for item in linked.values()}) != len(linked):
        raise ValueError("the same Blood test is counted for more than one Rust declaration")
    return linked, plan
