"""Paired release drivers. No local expectations can stand in for the Rust arm."""

from __future__ import annotations

import json
import runpy
import subprocess as sp
import sys
from pathlib import Path

from equivalence import equivalent
from reference import CRATES, EXE
from workspace import digest


def rows(program, data, env):
    proc = sp.run(program, env=env, input=data, capture_output=True, timeout=60, check=True)
    if proc.stderr:
        raise AssertionError(f"unexpected diagnostics from {Path(program[0]).name}")
    return [json.loads(line) for line in proc.stdout.splitlines()]


def compare_rows(group, data, rust, blood, env):
    cases = data.splitlines()
    if not cases or not data.endswith(b"\n") or any(not row.strip() for row in cases):
        raise ValueError(f"{group}: invalid JSONL fixture file")
    expected = rows([rust, group], data, env)
    actual = rows([blood], data, env)
    for index, (_, left, right) in enumerate(zip(cases, expected, actual, strict=True), start=1):
        # Ignore object member ordering only. Preserve null, absent, false, 0,
        # string-vs-numeric ids and array order.
        if not equivalent(left, right):
            raise AssertionError(f"{group} case {index}: {str(left)[:240]} != {str(right)[:240]}")
    return len(cases)


def compare(group, candidate, rust, env):
    if candidate.samefile(rust) or digest(candidate) == digest(rust):
        raise ValueError("the candidate and the Rust reference must be distinct binaries")
    folder = CRATES / "contracts" / group
    static = folder / "cases.jsonl"
    samples = compare_rows(group, static.read_bytes(), rust, candidate, env) if static.exists() else 0
    dynamic = folder / "cases.py"
    if dynamic.exists():
        # Child scripts inherit only a disposable home and allowed environment.
        # A separate Python process isolates fixture imports and tempdir caches.
        proc = sp.run(
            [sys.executable, "-B", __file__, dynamic, rust, candidate],
            env=env,
            cwd=candidate.parent,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode:
            raise RuntimeError(f"{group} failed:\n{proc.stdout[-700:]}\n{proc.stderr[-1800:]}")
        count = int(proc.stdout.strip().splitlines()[-1])
        if count <= 0:
            raise ValueError(f"no generated comparisons for {group}")
        samples += count
    if not samples:
        raise ValueError(f"empty differential suite: {group}")
    print(f"{group}: {samples} Rust/Blood pairs", flush=True)
    return samples


def build_drivers(blood, groups, work):
    output = work / "bin"
    output.mkdir(exist_ok=True)
    drivers = {}
    for group in groups:
        drivers[group] = blood.build(group + "_driver.main", output / (group + EXE))
    return drivers


def distro_cli(blood, work, rust=None):
    """The distro executable has exactly one Linux-only flag and one stdin request."""
    app = blood.build("forge_http.main", work / ("forge-stdio" + EXE))
    if rust is None:
        return 0
    count = 0
    for args in ([], ["--unknown"], ["--forge-http-stdio"], ["--forge-http-stdio", "extra"]):
        for data in (b"{}", b"not-json", b'{"url":"http://127.0.0.1/","method":"GET","headers":{}}'):
            replies = []
            for exe in (rust, app):
                run = sp.run(
                    [exe, *args], env=blood.env, input=data, capture_output=True, timeout=5, check=False
                )
                replies.append((run.returncode, run.stdout, run.stderr))
            if replies[0] != replies[1]:
                raise ValueError(f"forge CLI {args}: differing exit, stdout or stderr")
            count += 1
    print(f"forge executable: {count} Rust/Blood pairs", flush=True)
    return count


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("fixture assertions must be enabled")
    cases, reference, candidate = map(Path, sys.argv[1:])
    print(runpy.run_path(str(cases))["check"](reference, candidate))
