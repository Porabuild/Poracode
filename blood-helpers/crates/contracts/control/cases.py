"""Paired hook, admission, dispatcher, bounded queue and registry transcripts."""

import json
import random
import subprocess
from pathlib import Path

from equivalence import equivalent


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def hooks():
    base = {
        "protocolVersion": 1,
        "ts": 1700000000000,
        "agentKind": "test",
        "pluginVersion": "1",
        "intent": "session.turn_started",
        "threadId": "thread",
        "sessionId": "session",
        "extra": {"nested": [1, 2]},
    }
    for key in base:
        for value in (None, False, "", " ", {}, [], -1, 1.5, 1 << 53):
            yield {"op": "hook", "body": compact({**base, key: value})}
        yield {"op": "hook", "body": compact({k: v for k, v in base.items() if k != key})}
    for action in ("started", "turn_started", "needs_approval", "needs_reply", "turn_finished", "turn_errored"):
        for intent in (f"session.{action}", {f"session.{action}": None}):
            yield {"op": "hook", "body": compact({**base, "intent": intent, "change": {"status": "error"}})}
    body = compact(base)
    for n in (65535, 65536, 65537):
        yield {"op": "hook", "body": body.ljust(n)}
    for number in (
        "0.99",
        "-0",
        "1.5",
        "1e3",
        "1.7e12",
        "1e999",
        "1e-999",
        "9007199254740991",
        "9007199254740992",
    ):
        yield {"op": "hook", "body": body.replace('"protocolVersion":1', f'"protocolVersion":{number}')}
        yield {"op": "hook", "body": body.replace("1700000000000", number)}
    for target in (
        '{"session.started":1,"session.started":null}',
        '{"session.started":null,"session.started":0}',
    ):
        yield {"op": "hook", "body": body.replace('"intent":"session.turn_started"', f'"intent":{target}')}
    yield {"op": "hook", "body": body.replace('"nested":[1,2]', '"nested":[1,2],"nested":{"a":1,"a":2}')}
    yield {
        "op": "hook",
        "body": compact({**base, "agentKind": "", "pluginVersion": "", "threadId": "", "sessionId": ""}),
    }
    yield {"op": "hook", "body": compact({k: v for k, v in base.items() if k not in ("threadId", "sessionId")})}
    for malformed in ("null", "false", "[]", "{}", "0", "{", r'{"bad":"\ud800"}', "{} x", "   "):
        yield {"op": "hook", "body": malformed}


def manifests():
    entry = {
        "id": "test",
        "displayName": "Test",
        "binary": "bin",
        "acpArgs": ["a", "--acp"],
        "supportsMcp": True,
        "supportsSteering": False,
        "supportsSessionResume": True,
        "hookSupported": False,
    }
    for key in entry:
        for value in (None, 42, [True], "\0", ""):
            yield {"op": "manifest", "body": compact({**entry, key: value})}
        yield {"op": "manifest", "body": compact({k: v for k, v in entry.items() if k != key})}
    for raw in (
        "[]",
        "0",
        "{",
        compact(list(entry.values())),
        compact({**entry, "model": "x"}),
        compact(entry)[:-1] + ',"id":"twice"}',
    ):
        yield {"op": "manifest", "body": raw}
    for name in ("", " ", "test", "codex", "claude", "agent:base", " agent", "gen\0eric", "new"):
        yield {
            "op": "dispatch",
            "body": compact([entry, {**entry, "id": name}]),
            "steps": ["test:work", "test:team:eu", "test:work :other", " test ", "new", "new: ", "muse"],
        }


def traces():
    rng = random.Random(0xB100D)
    threads = ("a", "b", "c", "a", "é", "😀", " ", " x")
    for field in ("thread", "command", "cwd", "args", "env", "cols", "rows"):
        values = {
            "args": [["a", "\0"], ["界", ""]],
            "env": [{"A": "a\0"}, {"A=B": ""}, {"\0": "v"}, {"": "bad"}, {"B=": "bad", "A": "\0"}],
            "cols": [0, 1, 65535],
            "rows": [0, 1, 65535],
        }.get(field, ["", "\u2003", "a\0b", "valid"])
        yield {
            "op": "admit",
            "steps": [{"thread": "t", "command": "node", "cwd": "/tmp", field: value} for value in values],
        }
    for _ in range(64):
        steps = [
            {
                "action": rng.choice(("open", "open", "close", "work", "list")),
                "thread": rng.choice(threads),
                "gen": rng.randrange(3),
                "ms": rng.randrange(4000),
            }
            for _ in range(32)
        ]
        yield {"op": "sessions", "steps": steps}
        operations = []
        for _ in range(96):
            action = rng.choice(("add", "add", "add", "ready", "drain", "discard", "clear"))
            event = rng.choice(
                (None, True, 65536, "é😀\u007f", {"delta": "\n\t\u0000" * rng.randrange(8)}, ["x", False])
            )
            operations.append(
                {
                    "action": action,
                    "thread": rng.choice(threads),
                    "event": event,
                    "events": rng.randrange(7),
                    "bytes": rng.randrange(60),
                }
            )
        yield {
            "op": "buffer",
            "threadBytes": rng.randrange(110),
            "bytes": rng.randrange(180),
            "threadEvents": rng.randrange(6),
            "events": rng.randrange(10),
            "steps": operations,
        }


def duplicate_events():
    # Keep duplicate and escaped spellings intact through the driver boundary.
    for event in (
        '{"k":"stale","k":"v"}',
        r'{"k":"stale","\u006b":"v"}',
        '[{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"a":9}]',
        '{"x":0,"b":[{"k":"old","y":1,"k":2},["a",{"a":0,"a":3}]],"x":4,"z":0,"x":5}',
        "[1e+15,-0,1e-6,1.0,1.2300000000000004,5e-324]",
    ):
        yield (
            '{"op":"buffer","steps":[{"action":"add","thread":"id","event":'
            + event
            + '},{"action":"drain","thread":"id"}]}'
        )


def check(rust: Path, blood: Path) -> int:
    requests = [compact(item) for group in (hooks(), manifests(), traces()) for item in group]
    requests.extend(duplicate_events())
    payload = ("\n".join(requests) + "\n").encode()
    answers = []
    for command in ([rust, "control"], [blood]):
        child = subprocess.run(command, input=payload, capture_output=True, timeout=30, check=True)
        replies = [json.loads(line) for line in child.stdout.splitlines()]
        if len(replies) != len(requests):
            raise AssertionError(f"{command[0]} returned {len(replies)} of {len(requests)} replies")
        answers.append(replies)
    for i, (a, b) in enumerate(zip(*answers, strict=True)):
        if not equivalent(a, b):
            op = json.loads(requests[i])["op"]
            raise AssertionError(f"control {i} {op} Rust {str(a)[:512]} Blood {str(b)[:512]}")
    return len(requests)
