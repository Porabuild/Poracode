"""Replay seeded, overlapping MSP commands and transcripts against both drivers."""

import json
import random
import subprocess
from pathlib import Path

from equivalence import equivalent


def send(kind, now=0, **fields):
    return {"dir": "send", "ms": now, "frame": {"msp": kind, **fields}}


def handshake():
    return [
        send("request", method="initialize", requestId="init"),
        {"dir": "response", "frame": {"id": 1, "result": {"schema": {"version": 1}}}},
        send("notification", method="initialized"),
    ]


def registry_traces(rng):
    for _ in range(40):
        steps = handshake()
        now = 0
        for _ in range(64):
            now += rng.randrange(3)
            key = f"req.{rng.randrange(8)}"
            action = rng.choice(("start", "start", "reply", "reply", "tick", "cancel", "answer", "request"))
            if action == "start":
                step = send(
                    "request", now, method="session/read", requestId=key, timeoutMs=rng.randrange(1, 21)
                )
            elif action == "reply":
                step = {
                    "dir": "response",
                    "ms": now,
                    "frame": {"id": rng.randrange(1, 21), "result": {"seq": now}},
                }
            elif action == "tick":
                step = {"dir": "tick", "ms": now}
            elif action == "cancel":
                step = send("cancel", now, requestId=key)
            elif action == "answer":
                step = send("respond", now, id=key, result={})
            else:
                step = {"dir": "request", "ms": now, "frame": {"id": key, "method": "approval/request"}}
            steps.append(step)
        steps.append({"dir": "tick", "ms": now + 21})
        yield {"op": "registry", "steps": steps}

    # The first full request after 4,096 live requests must not advance the
    # numeric id. Permit another only after partial timeout or cancellation.
    steps = handshake()
    for i in range(4097):
        steps.append(send("request", method="session/read", requestId=str(i), timeoutMs=1 + i % 2))
    steps.extend(
        [
            {"dir": "tick", "ms": 1},
            send("request", 1, method="session/read", requestId="4096"),
            {"dir": "response", "ms": 1, "frame": {"id": 4098, "result": {"reused": True}}},
            {"dir": "tick", "ms": 2},
        ]
    )
    yield {"op": "registry", "steps": steps}

    steps = [{"dir": "request", "frame": {"id": i, "method": "approval/request"}} for i in range(4097)]
    steps.extend([steps[0], send("respond", id=0, result={}), steps[-1]])
    yield {"op": "registry", "steps": steps}


def transcripts(rng):
    for key in ("args", "input"):
        item = {
            "itemId": key,
            "kind": "toolCall",
            "status": "inProgress",
            key: r'{"k":1,"\u006b":2,"list":[-0,{"a":"old","a":"new"}]}',
            "displayLabel": r'{"active":"old","active":"shown"}',
        }
        frame = {"jsonrpc": "2.0", "method": "item/started", "params": {"item": item}}
        yield {"op": "events", "frames": [frame]}

    for _ in range(48):
        rows = []
        for i in range(25):
            item_id = str(rng.randrange(4))
            if rng.randrange(2):
                method = rng.choice(("item/started", "item/updated", "item/completed"))
                item = {
                    "itemId": item_id,
                    "kind": rng.choice(("agentMessage", "reasoning", "toolCall", "future")),
                    "summary": ["Plan", 0, "Reason"],
                    "status": rng.choice(("inProgress", "completed", "success", "denied", None)),
                    "args": rng.choice(('{"command":"ls"}', "not-json", [], {"op": i})),
                    "displayLabel": {"active": "Running", "done": "Done", "neutral": "Rejected"},
                }
                params = {"item": item}
            else:
                method = "item/delta"
                params = {
                    "itemId": item_id,
                    "field": rng.choice(("thought", "text", "output", "summary.1", "summary.2", "future")),
                    "delta": rng.choice(("", "مرحبا", "😀", "a\x00b", "🧠\n")),
                }
            rows.append({"jsonrpc": "2.0", "method": method, "params": params})
        yield {"op": "events", "frames": rows}


def check(rust: Path, blood: Path) -> int:
    rng = random.Random(0x4D5350)
    cases = [*registry_traces(rng), *transcripts(rng)]
    for raw in ([255], [32, 255, 10], [34, 240, 159], [240, 159, 144, 10], [237, 160, 128], [226, 130, 10]):
        cases.append({"op": "events", "bytes": raw})
    data = b"".join(
        json.dumps(case, separators=(",", ":"), ensure_ascii=False).encode() + b"\n" for case in cases
    )
    outputs = []
    for command in ([rust, "muse"], [blood]):
        child = subprocess.run(command, input=data, capture_output=True, timeout=30, check=True)
        rows = child.stdout.splitlines()
        if len(rows) != len(cases):
            raise AssertionError(f"{command[0]} returned {len(rows)} of {len(cases)} replies")
        outputs.append(rows)
    for i, (a, b) in enumerate(zip(*outputs, strict=True)):
        if not equivalent(json.loads(a), json.loads(b)):
            raise AssertionError(f"Muse {cases[i]['op']} trace {i} differs")
    return len(cases)
