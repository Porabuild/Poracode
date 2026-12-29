"""Paired filesystem transcripts and deterministic path/noise permutations."""

import itertools
import json
import os
import subprocess
from pathlib import Path

from equivalence import equivalent


def requests():
    for prefix, middle, leaf in itertools.product(
        ("", "src/", ".git/", "worktrees/topic/", ".git/worktrees/topic/", "dist/"),
        (
            "",
            "node_modules/",
            "target/aarch64-linux/",
            "objects/",
            "refs/",
            ".git/",
            "poracode-heavy-gate/",
            ".poracode/worktrees/",
            "target/debug/",
            "logs/",
        ),
        (
            "",
            "head",
            "index",
            "index.lock",
            "FETCH_HEAD",
            "debug/a",
            "release/",
            "fsmonitor--daemon.ipc",
            ".watchman-cookie-1",
            "x/y",
            "../secret",
            "\0",
        ),
    ):
        yield {"op": "noise", "path": prefix + middle + leaf}

    for path in (
        "",
        ".",
        "./sub",
        "..",
        "/absolute",
        "sub/../shadow",
        "bad\0",
        "sub/\0x",
        "sub/stream:tag",
        "bad\\name",
        "CON",
        "nul.txt",
        "LPT¹",
        "missing",
    ):
        steps = [
            {"cmd": cmd, "path": path}
            for cmd in ("read", "list", "new", "stat", "mkdir", "rmdir", "unlink", "write", "tree")
        ]
        steps += [
            {"cmd": "rename", "path": "shadow", "to": path},
            {"cmd": "rename", "path": path, "to": "tmp"},
            {"cmd": "list"},
        ]
        yield {"op": "fs", "steps": steps}

    if os.name == "posix":
        for path in ("absolute", "sub/relative", "link", "escape", "loop"):
            yield {
                "op": "fs",
                "steps": [
                    {"cmd": "stat", "path": path},
                    {"cmd": "read", "path": path + "/file" if path == "link" else path},
                    {"cmd": "list", "path": path, "follow": True},
                    {"cmd": "read", "path": path + "/file" if path == "link" else path, "follow": True},
                    {"cmd": "write", "path": path, "data": "denied"},
                    {"cmd": "new", "path": path, "data": "denied"},
                    {"cmd": "rename", "path": path, "to": "moved"},
                    {"cmd": "move", "path": "shadow", "to": path},
                    {"cmd": "unlink", "path": path},
                    {"cmd": "list"},
                ],
            }
        yield {
            "op": "fs",
            "steps": [
                {"cmd": "raw", "raw": [*b"sub/", *data]}
                for data in (b"file", b"fi\0le", b"\xff", b"\xc0\x80", b"\xed\xa0\x80", b"\xf0\x9f\x98")
            ],
        }
        yield {
            "op": "fs",
            "steps": [
                {"cmd": "mkdir", "path": "new/a/b", "recursive": True},
                {"cmd": "new", "path": "new/a/file", "data": "test"},
                {"cmd": "rmdir", "path": "new/a"},
                {"cmd": "move", "path": "new/a/file", "to": "new/a/b/file"},
                {"cmd": "list", "path": "new/a/b"},
                {"cmd": "tree", "path": "new"},
                {"cmd": "tree", "path": "link"},
                {"cmd": "mkdir", "path": "link/refuse", "recursive": True},
                {"cmd": "list", "path": "sub"},
            ],
        }
    yield {"op": "live"}


def check(rust: Path, blood: Path) -> int:
    cases = list(requests())
    payload = "".join(json.dumps(case, ensure_ascii=False) + "\n" for case in cases).encode()
    responses = []
    for command in ([rust, "trees"], [blood]):
        child = subprocess.run(command, input=payload, capture_output=True, timeout=30, check=True)
        replies = [json.loads(line) for line in child.stdout.splitlines()]
        if len(replies) != len(cases):
            raise AssertionError(f"trees: {len(replies)} responses for {len(cases)} cases")
        if replies[-1] is not True:
            raise AssertionError(f"{command[0].name} did not see the watch marker")
        responses.append(replies)
    for i, (reference, candidate) in enumerate(zip(*responses, strict=True)):
        if not equivalent(reference, candidate) or reference is None:
            raise AssertionError(f"trees {i}: {cases[i]!r}, Rust {reference!r}, Blood {candidate!r}")
    return len(cases)
