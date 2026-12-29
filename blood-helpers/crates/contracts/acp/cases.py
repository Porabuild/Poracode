"""Feed identical transcripts to the two clients, including interactive Rust fake-agent turns."""

from __future__ import annotations

import json
import os
import random
import subprocess as sp
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

from equivalence import equivalent


def _run(command: list[Path | str], cases: list[dict]) -> list[object]:
    payload = b"".join(json.dumps(case, separators=(",", ":")).encode() + b"\n" for case in cases)
    result = sp.run(command, input=payload, capture_output=True, check=True, timeout=30)
    if result.stderr:
        raise AssertionError(f"unexpected diagnostics from {Path(command[0]).name}")
    replies = [json.loads(row) for row in result.stdout.splitlines()]
    if len(replies) != len(cases):
        raise AssertionError(f"expected {len(cases)} replies, received {len(replies)}")
    return replies


def _pair(rust: Path, blood: Path, cases: list[dict]) -> list[object]:
    expected = _run([rust, "acp"], cases)
    actual = _run([blood], cases)
    for i, (reference, candidate) in enumerate(zip(expected, actual, strict=True)):
        if not equivalent(reference, candidate):
            raise AssertionError(f"ACP dynamic case {i}: expected {reference!r}, got {candidate!r}")
    return expected


def _recovery(rust: Path, blood: Path) -> int:
    # Rust writes this warning to stderr. The embedded client hands it to
    # the host so the host can use its own diagnostic sink.
    case = {
        "op": "transcript",
        "action": "prompt",
        "lines": [
            "{broken",
            {
                "jsonrpc": "2.0",
                "id": 1,
                "result": {"stopReason": "end_turn", "usage": {"totalTokens": 42}, "_meta": {"source": 1}},
            },
        ],
    }
    payload = json.dumps(case, separators=(",", ":")).encode() + b"\n"
    reference = sp.run([rust, "acp"], input=payload, capture_output=True, check=True, timeout=10)
    [candidate] = _run([blood], [case])
    warning = candidate.pop("warning")
    assert warning == reference.stderr.decode().strip()
    assert warning == "[acp] ignored a malformed message: key must be a string at line 1 column 2"
    assert equivalent(candidate, json.loads(reference.stdout))
    assert candidate["outcome"]["stop"] == "end_turn"
    return 1


def _peer(rust: Path, blood: Path, prompt: str) -> int:
    # Each driver replays the prefix read so far through its actual client.
    # A missing answer causes Closed, but the outgoing messages are already
    # available. Send only newly produced requests to one real fake agent.
    agent = Path(os.environ["PORACODE_TEST_ACP_AGENT"]).resolve(strict=True)
    with TemporaryDirectory(prefix="acp-contract-") as work, ThreadPoolExecutor(max_workers=1) as pool:
        log = Path(work) / "inbound.jsonl"
        with sp.Popen(
            [agent, "--log", log],
            cwd=work,
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            env={key: os.environ[key] for key in ("SystemRoot", "SYSTEMROOT") if key in os.environ},
        ) as child:
            assert child.stdin is not None and child.stdout is not None
            try:
                lines = []
                written = []
                for n in range(24):
                    [reply] = _pair(
                        rust,
                        blood,
                        [{"op": "transcript", "action": "conversation", "text": prompt, "lines": lines}],
                    )
                    messages = reply["requests"]
                    assert messages[: len(written)] == written
                    for frame in messages[len(written) :]:
                        child.stdin.write(json.dumps(frame).encode() + b"\n")
                        child.stdin.flush()
                    written = messages
                    if reply["outcome"].get("stop") == "end_turn":
                        child.stdin.close()
                        assert child.wait(timeout=5) == 0
                        assert [json.loads(line) for line in log.read_bytes().splitlines()] == written
                        assert [msg.get("method") for msg in written[:3]] == [
                            "initialize",
                            "session/new",
                            "session/prompt",
                        ]
                        if "[client-requests]" in prompt:
                            assert [msg["id"] for msg in written[3:]] == [1001, 1002]
                            assert reply["updates"][-1]["kind"] == [
                                "message",
                                {"type": "text", "text": "Read file: handler file contents"},
                            ]
                        else:
                            assert len(reply["updates"]) == 4
                        return n + 1
                    assert reply["outcome"] == {"error": "agent closed the ACP stream"}
                    line = pool.submit(child.stdout.readline).result(timeout=5)
                    if not line:
                        raise AssertionError("fake ACP agent closed before the prompt response")
                    lines.append(json.loads(line))
                raise AssertionError("fake ACP script failed to converge")
            finally:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=5)


def _invalid_records() -> list[dict]:
    """Exercise exact field diagnostics and positional representations from serde."""
    cases = []

    def add(action: str, result: object):
        cases.append(
            {
                "op": "transcript",
                "action": action,
                "lines": [{"jsonrpc": "2.0", "id": 1, "result": result}],
            }
        )

    for action, field in (("initialize", "protocolVersion"), ("new", "sessionId"), ("prompt", "stopReason")):
        for record in (False, {}, None, [], ["invalid", False, "3", True]):
            add(action, record)
        for bad in (1.0, None, True, {}, -1, "1", "x\n"):
            add(action, {field: bad})
    for caps in (
        "a",
        [],
        [False, {}, False],
        None,
        {"loadSession": "yes"},
        {"mcpCapabilities": 123},
        {"promptCapabilities": None},
        {"promptCapabilities": {"image": "yes"}},
        {"sessionCapabilities": None},
    ):
        add("initialize", {"protocolVersion": 1, "agentCapabilities": caps})
    for info in (
        False,
        {},
        ["name"],
        {"name": "abc", "version": None},
        {"name": 2, "version": "abc"},
        {"title": False, "name": "abc", "version": "1"},
    ):
        add("initialize", {"protocolVersion": 1, "agentInfo": info})
    for methods in (False, {}, "authentication"):
        add("initialize", {"protocolVersion": 1, "authMethods": methods})
    for record in (
        {"protocolVersion": 2**32},
        {"protocolVersion": 1.5},
        {"protocolVersion": 1, "agentCapabilities": {"loadSession": None}},
        {"protocolVersion": 1, "agentInfo": {"name": "x", "version": "v", "title": "ui"}},
        [1, [], ["agent", "version"]],
        [1, "bad", False, 1, 2, 3],
    ):
        add("initialize", record)
    for content in (
        None,
        False,
        {},
        [],
        {"type": 2},
        {"type": "text"},
        {"type": "text", "text": False},
        {"type": "audio"},
        {"type": "image", "data": "xx"},
        {"type": "resource", "resource": None},
        {"type": "resource_link", "uri": "abc", "name": "abc", "size": -1},
        {"type": "resource_link", "uri": "abc", "name": "abc", "size": "bad"},
        ["text", "hi"],
        ["text"],
        ["future", 1],
        ["image", "AA==", "image/png", None],
        ["resource", ["file:///x", None, "hi"]],
        {"type": "resource", "resource": ["file:///x", None, "hi"]},
        {"type": "resource", "resource": {"uri": False}},
        {"type": "resource_link", "name": "x", "size": -2},
        {"type": "image", "uri": True},
        {"type": "image", "data": "x", "uri": True},
    ):
        cases.append(
            {
                "op": "transcript",
                "action": "prompt",
                "lines": [
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "s",
                            "update": {"sessionUpdate": "agent_message_chunk", "content": content},
                        },
                    },
                    {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "end_turn"}},
                ],
            }
        )
    return cases


def check(rust: Path, blood: Path) -> int:
    rng = random.Random(88421)
    cases = _invalid_records()
    steps = [["register", str(i)] for i in range(1024)]
    steps.extend([["register", "0"], ["register", "full"], ["resolve", "0"], ["register", "full"]])
    for _ in range(500):
        steps.append([rng.choice(("register", "resolve")), str(rng.randrange(1100))])
    cases.append({"op": "registry", "steps": steps})
    for i in range(128):
        rid = rng.choice([None, True, 2**64 - 1, i, str(i), "\n" * i, "😀" * i])
        method = rng.choice(["fs/read_text_file", "terminal/create", "extension", None])
        value = rng.choice([None, " ", i, -i, float(i), 2**32, {}, [], ["a", i, "b"]])
        message = {
            "id": rid,
            "method": method,
            "params": {
                "args": value,
                "env": value,
                "line": value,
                "limit": value,
                "outputByteLimit": value,
                "vendor": i,
            },
        }
        cases.append({"op": "envelope", "message": message})
    _pair(rust, blood, cases)
    return (
        len(cases)
        + _recovery(rust, blood)
        + _peer(rust, blood, "Hello")
        + _peer(rust, blood, "[client-requests] read notes")
    )
