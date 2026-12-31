"""Feed both clients the same missing, mistyped and well-formed fields."""

from __future__ import annotations

import json
import random
import subprocess
from pathlib import Path


def messages():
    rng = random.Random(7331)
    values = [
        None,
        True,
        False,
        0,
        1,
        -1,
        1.0,
        1.75,
        2**64 - 1,
        -(2**63),
        "",
        " ",
        "\n",
        "💥",
        'quote"',
        "t",
        "u",
        "i",
        "雪",
        [],
        {},
        [0],
        ["str"],
        {"field": 0},
    ]
    methods = [
        "thread/started",
        "turn/started",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
        "turn/completed",
        "error",
        "future",
    ]

    def distort(fields):
        for key in list(fields):
            if rng.randrange(3) == 0:
                fields[key] = rng.choice(values)
            elif rng.randrange(5) == 0:
                del fields[key]
        return fields

    for _ in range(500):
        # The relay and the typed client deliberately have different validation
        # policies. Test the same ambiguous envelope against both entry points.
        msg = distort({"jsonrpc": "2.0", "id": 1, "result": {}, "method": "one"})
        yield {"op": "classify", "message": msg}
        yield {"op": "initialize", "messages": [msg]}
        yield {"op": "initialize", "messages": [{"id": 1, "result": rng.choice(values)}]}
        params = distort(
            {
                "threadId": "t",
                "turnId": "u",
                "itemId": "m",
                "delta": "test",
                "thread": {"id": "child"},
                "turn": {"id": "u"},
                "item": distort({"id": "i", "type": "agentMessage", "text": "msg"}),
                "error": {"message": "oops"},
            }
        )
        yield {"op": "idle", "messages": [{"method": rng.choice(methods), "params": params}]}
        incoming = distort({"jsonrpc": "2.0", "id": "x", "method": "time", "params": params})
        yield {"op": "idle", "messages": [incoming]}
        thread = distort(
            {
                "thread": distort({"id": "abc"}),
                "model": "m",
                "modelProvider": "provider",
            }
        )
        yield {"op": "start", "cwd": "/tmp", "messages": [{"id": 1, "result": thread}]}


def check(rust: Path, blood: Path) -> int:
    cases = list(messages())
    payload = "".join(json.dumps(case, ensure_ascii=False) + "\n" for case in cases).encode()

    def run(*cmd):
        result = subprocess.run(cmd, input=payload, stdout=subprocess.PIPE, timeout=60, check=True)
        lines = result.stdout.splitlines()
        if len(lines) != len(cases):
            raise ValueError(f"{cmd[0].name} returned {len(lines)} of {len(cases)} replies")
        # Dict equality in Python conflates booleans with integers. Compare
        # normalized JSON to retain wire types while ignoring key order.
        return [json.dumps(json.loads(line), sort_keys=True, allow_nan=False) for line in lines]

    expected = run(rust, "codex")
    actual = run(blood)
    for i, (reference, candidate) in enumerate(zip(expected, actual, strict=True)):
        if reference != candidate:
            raise AssertionError(f"Codex case {i} {cases[i]!r}\nRust {reference}\nBlood {candidate}")
    return len(cases)
