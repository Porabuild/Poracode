"""Cross-check scheduler decisions, retention, v6 sidecar frames and real skill trees."""

from __future__ import annotations

import json
import os
import random
import subprocess
import tempfile
from pathlib import Path

from equivalence import equivalent


def graphs(rng: random.Random):
    for n in (1, 2, 63, 64, 65, 127, 128, 129):
        stages = [
            {"id": f"n{i}", "depends_on": [f"n{i - 1}"] if i else [], "write_scope": ["shared"]}
            for i in range(n)
        ]
        steps = [["peek", "", 4]]
        for i in range(min(n, 65)):
            steps.append(["run", f"n{i}", 4])
            steps.append(["fail" if i == 64 else "complete", f"n{i}", 4])
        yield {"op": "graph", "stages": list(reversed(stages)), "steps": steps}

    for scope in (
        "",
        " ",
        "\0",
        "é",
        "a?b",
        "src/*",
        "src/..",
        "a///b",
        "\\x",
        "a/../x:doc",
        "a\\.\\c",
        ".git",
        "d:/",
        "src/../../a",
        "SRC/Lib",
        "src2",
        "Ａ",
        "a/../.",
    ):
        stages = [{"id": "a", "write_scope": [scope]}, {"id": "b", "write_scope": ["src"]}]
        yield {"op": "graph", "stages": stages}
        yield {"op": "graph", "stages": stages, "retries": ["startup", "startup"]}

    for _ in range(32):
        nodes = [str(i) for i in range(rng.randrange(2, 18))]
        stages, steps = [], []
        for i, node in enumerate(nodes):
            deps = rng.sample(nodes[:i], k=rng.randrange(min(4, i) + 1))
            stages.append({"id": node, "depends_on": deps})
            steps.append(["run", node, rng.randrange(5)])
            steps.append([rng.choice(["complete", "complete", "fail"]), node, rng.randrange(5)])
        rng.shuffle(stages)
        yield {"op": "graph", "stages": stages, "steps": steps}


def children(rng: random.Random):
    for cap in (0, 1, 2, 3, 5, 8, 24, 200):
        for _ in range(8):
            steps = [["register", "r", "p", "c", "label"]]
            for _ in range(24):
                text = "".join(rng.choices("é😀家𝄞Xz\u0301\0\n", k=rng.randrange(24)))
                if rng.randrange(2):
                    steps.append(["append", "r", text])
                else:
                    steps.append(["replace", "r", rng.randrange(15), rng.randrange(20), text])
                steps.extend([["tail", "r", rng.randrange(25)], ["list", "p"]])
            steps.extend([["settle", "r", "failed"], ["append", "r", "late"], ["close", "p"]])
            yield {"op": "children", "limits": [3, 2, cap], "steps": steps}

    for _ in range(32):
        steps = []
        for _ in range(100):
            run, parent = str(rng.randrange(12)), str(rng.randrange(2))
            steps.append(
                rng.choice(
                    [
                        ["register", run, parent, "child", run],
                        ["register", run, parent, "child", "next"],
                        ["settle", run, "completed"],
                        ["settle", run, "cancelled"],
                        ["collect", run],
                        ["tail", run, 3],
                        ["list", parent],
                        ["append", run, "x😀y"],
                        ["close", parent],
                    ]
                )
            )
        yield {"op": "children", "limits": [rng.randrange(4), rng.randrange(5), 4], "steps": steps}


def policy_cases(rng: random.Random):
    for _ in range(64):
        names = ["".join(rng.choices("é🧪xX*_?", k=rng.randrange(12))) for _ in range(30)]
        yield {"op": "filter", "allow": names[: rng.randrange(5)], "deny": names[6:10], "names": names}
        steps = [["start", 0], ["ready", 1]]
        for _ in range(48):
            action = rng.choice(["start", "ready", "begin", "end", "drain", "stop", "peek"])
            steps.append([action, rng.getrandbits(64)])
        yield {"op": "lifecycle", "steps": steps, "limit": rng.randrange(4), "idle": rng.getrandbits(64)}


def frame_cases():
    records = [
        ("request", {"type": "hello", "protocolVersion": 6, "clientVersion": "host"}),
        (
            "request",
            {
                "type": "start_session",
                "sessionId": "s",
                "threadId": "t",
                "providerId": "test",
                "cwd": "/tmp",
                "mcpServers": [],
                "profileEnv": {"A": "test"},
                "agentSettings": {"enabled": False},
                "wslLocation": {"distro": "d", "linuxPath": "/p"},
            },
        ),
        (
            "request",
            {
                "type": "send_prompt",
                "sessionId": "s",
                "turnId": "t",
                "prompt": "Hi\n😀",
                "mcpServers": [],
                "config": {"z": 2, "a": True},
            },
        ),
        ("event", {"type": "runtime_event", "sessionId": "s", "event": {"type": "item.started", "x": None}}),
        ("event", {"type": "rpc_result", "rpcId": "1", "ok": True, "result": [{"x": 1}]}),
        ("usage", {"counterKind": "sample", "counter": 5, "scopeId": "x", "epoch": 2, "sampleId": "y"}),
        ("context", {"usedTokens": 1, "maxTokens": 10, "breakdown": [{"id": "a", "label": "b", "tokens": 1}]}),
    ]
    for kind, record in records:
        yield {"op": kind, "line": json.dumps(record)}
        for key in record:
            yield {"op": kind, "line": json.dumps({k: v for k, v in record.items() if k != key})}
            for invalid in (False, None, 1.5, 1 << 64, [], {"x": 3}, "bad"):
                yield {"op": kind, "line": json.dumps({**record, key: invalid})}
    for kind in ("request", "event"):
        for raw in (
            "",
            "[]",
            "true",
            "null",
            "0",
            "{}",
            "{",
            "not-json",
            '{"type":',
            '{"type":"hello","type":"duplicate"}',
            r'{"type":"\ud800"}',
            '{"type":"hello","protocolVersion":6,"clientVersion":"x","sidecarVersion":"x"}',
            "[0]",
            '["shutdown"]',
            '["shutdown",1]',
            '["hello",6,"test"]',
            '["cancel","abc"]',
            '["session_started","xyz"]',
            '["start_session","s","t","k","/"]',
            '["bad"]',
            '"hello"',
            "1234",
            "-1",
            "1.5",
            "false",
            '{"a":1}',
            '{"type":"x"}',
            '{"type":1}',
            '{"type":null}',
            '{"type":false}',
            '{"type":true}',
            '{"type":{}}',
            '{"type":[]}',
            '{"a":1,"type":"bad"}',
            '{"a":1,"type":"hello"}',
            '{"type":"hello","clientVersion":"x","protocolVersion":1,"protocolVersion":2}',
            '{"type":"shutdown","t":1}\nx',
            '{"type":"hello","clientVersion":"x","protocolVersion":-1}',
            '{"type":"shutdown","x":1e999}',
        ):
            yield {"op": kind, "line": raw}


def skills(root: Path):
    first, second = root / "first", root / "second"
    for folder, label, content in (
        (first, "a", "---\nname: duplicate\ndescription: first\n---\n"),
        (first, "z", "---\nname: duplicate\ndescription: later\n---\n"),
        (second, "copy", "---\nname: duplicate\ndescription: second\n---\n"),
        (first, "literal", "\ufeff---\r\nname: 'I''m quoted'\r\ndescription: |-\r\n a\r\n b\r\n---\r\n"),
        (first, "partial", "---\nname: ignored\n...\n"),
        (first, "deep/a/b/four", "# four"),
        (first, "deep/a/b/four/five", "# five"),
        (second, "overflow", "---\nname: hidden\ndescription: " + "x" * 65536 + "\n---"),
        (second, "node_modules/private", "ignored"),
        (second, ".hidden", "ignored"),
    ):
        directory = folder / label
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(content, encoding="utf-8", newline="")
    (second / "loose-file").write_bytes(b"ignored")
    (second / "lossy").mkdir()
    (second / "lossy/SKILL.md").write_bytes(b"---\nname: ok\ndescription: corrupt \xff\n---")
    if os.name == "posix":
        for label in ("team:review", "team\\tools"):
            directory = first / label
            directory.mkdir()
            (directory / "SKILL.md").write_text("plain", encoding="utf-8")
        (first / "link").symlink_to(second)
        (second / "loop").symlink_to(first)
        (first / "linked-file").mkdir()
        (first / "linked-file/SKILL.md").symlink_to(second / "copy/SKILL.md")
    for roots in ([], [first], [second], [first, second], [second, first], [root / "missing", first]):
        yield {"op": "scan", "roots": list(map(str, roots))}
    for folder in (first, second, root / "missing"):
        for offset, limit in ((0, 0), (0, 64), (1, 2), (64, 1000)):
            yield {"op": "page", "root": str(folder), "offset": offset, "limit": limit}


def check(rust: Path, blood: Path) -> int:
    rng = random.Random(0x3B)
    with tempfile.TemporaryDirectory(prefix="workflow-scan-") as directory:
        requests = [*graphs(rng), *children(rng), *policy_cases(rng), *frame_cases(), *skills(Path(directory))]
        data = b"".join(json.dumps(case).encode() + b"\n" for case in requests)
        replies = []
        for command in ([rust, "workflow"], [blood]):
            child = subprocess.run(command, input=data, capture_output=True, check=True, timeout=30)
            rows = [json.loads(line) for line in child.stdout.splitlines()]
            if len(rows) != len(requests):
                raise AssertionError(f"received {len(rows)} replies for {len(requests)} cases")
            replies.append(rows)
        for i, (expected, actual) in enumerate(zip(*replies, strict=True)):
            if not equivalent(actual, expected):
                raise AssertionError(
                    f"workflow case {i} {str(requests[i])[:400]}, Rust {str(expected)[:400]}, Blood {str(actual)[:400]}"
                )
    return len(requests)
