"""Drive the actual framed owner through both backends with the same child."""

import base64
import json
import os
import runpy
import struct
import subprocess as sp
import sys
import tempfile
from pathlib import Path

from equivalence import equivalent

host = runpy.run_path(str(Path(__file__).with_name("channel.py")))
packet, environment = host["packet"], host["environment"]
HELLO, GREETING = host["HELLO"], host["GREETING"]
exchange, assert_gone = host["exchange"], host["assert_gone"]


def decode(raw):
    frames = []
    while raw:
        n, kind = struct.unpack(">IB", raw[:5])
        assert kind == 1 and n <= len(raw) - 5
        frames.append(json.loads(raw[5 : 5 + n]))
        raw = raw[n + 5 :]
    return frames


def malformed(program, root, data):
    child = sp.run(
        program, input=data, capture_output=True, timeout=5, cwd=root, env=environment(root), check=False
    )
    assert child.returncode in (0, 1)
    assert b"never-echo-me" not in child.stderr + child.stdout
    return child.returncode, decode(child.stdout)


def errors():
    yield b""
    yield packet(HELLO)
    yield packet({**HELLO, "role": "supervisor"})
    yield packet({**HELLO, "protocolVersion": 2})
    yield packet(HELLO) + packet({"kind": "kill"})
    yield b"\0\0"
    yield struct.pack(">IB", 1, 2)
    yield struct.pack(">IB", 2**32 - 1, 1)
    yield packet(HELLO) + packet(
        {"kind": "start", "provider": "one-shot", "command": "/not/a/program", "args": []}
    )
    yield packet(HELLO) + packet({"kind": "start", "provider": "bad", "command": "none", "args": []})
    for extra in (
        {"args": None},
        {"args": ["\0"]},
        {"command": "\0"},
        {"env": False},
        {"cwd": 0},
        {"env": {"A=B": "never-echo-me"}},
        {"env": {"X": None}},
        {"timeoutMs": 1.5},
        {"gracefulStdinEof": "yes"},
    ):
        yield packet(HELLO) + packet(
            {"kind": "start", "provider": "one-shot", "command": "missing", "args": [], **extra}
        )
    raw = b'{"kind":"start","provider":"one-shot","cwd":"\xff","command":"missing","args":[]}'
    yield packet(HELLO) + struct.pack(">IB", len(raw), 1) + raw


def grouped(events):
    # The two pipes have independent scheduling. Preserve every byte and
    # per-stream order while allowing different kernel read boundaries.
    streams = {"stdout": bytearray(), "stderr": bytearray()}
    state = []
    for row in events:
        if row["kind"] == "terminalOutput":
            streams[row["stream"]] += base64.b64decode(row["data"], validate=True)
        else:
            state.append(row)
    return streams, state


def rpc(call, delay=8000):
    return {
        "kind": "rpcCall",
        "channelId": "thread",
        "callId": call,
        "timeoutMs": delay,
        "data": {"jsonrpc": "2.0", "id": call, "method": "probe", "params": {"x": 1}},
    }


def interact(command, scenario, root):
    (root / "marker").unlink(missing_ok=True)
    with exchange(command, root) as p:
        if scenario == "echo":
            p.start("echo", timeoutMs=5000, gracefulStdinEof=True)
            data = "echo 💡\0" * 2048
            p.send({"kind": "write", "writeId": 1, "data": data})
            assert equivalent(p.recv(), {"kind": "written", "writeId": 1})
            p.send({"kind": "stdinEnd"})
            p.child.stdin.close()
            result = grouped(p.through_exit())
            assert result[0] == {"stdout": data.encode() + b"\0\xff", "stderr": b"diagnostic\r\n"}
        elif scenario == "terminal":
            p.start("isolate", private=True)
            streams, state = grouped(p.through_exit())
            child = json.loads(streams["stdout"])
            cwd = Path(child.pop("cwd"))
            assert cwd.parent.resolve() == root.resolve()
            assert child == {"token": None, "selected": "only-this", "eof": True}
            p.finish()
            assert not cwd.exists(), "private provider cwd survived exit"
            return child, state
        elif scenario == "graceful":
            p.start("close", gracefulStdinEof=True)
            p.child.stdin.close()
            p.finish()
            data = (root / "marker").read_bytes()
            assert data == b"observed-eof"
            return data
        elif scenario == "timeout":
            p.start("wait", timeoutMs=200)
            result = p.through_exit()
            assert result[0]["code"] == "ETIMEDOUT"
        elif scenario in {"wake-stdout", "wake-stderr"}:
            p.start(scenario)
            marker = p.recv()
            assert marker["kind"] == "terminalOutput" and marker["stream"] == scenario.removeprefix("wake-")
            assert base64.b64decode(marker["data"], validate=True) == b"ready"
            p.send({"kind": "write", "writeId": 1, "data": "x" * (1024 * 1024)})
            assert equivalent(p.recv(), {"kind": "written", "writeId": 1})
            p.send({"kind": "stdinEnd"})
            result = grouped([marker, *p.through_exit()])
            assert result[0]["stdout"].endswith(b"complete")
            assert result[1] == [{"kind": "exit", "code": 0, "signal": None}]
        elif scenario == "exit-only":
            p.start("exit-only")
            result = p.through_exit()
            assert result == [{"kind": "exit", "code": 7, "signal": None}]
        elif scenario == "wide-stderr":
            p.start("wide-stderr")
            text = ""
            while len(text) < 4096:
                row = p.recv()
                assert row["kind"] == "stderr" and row["data"]
                text += row["data"]
            assert text == "a" * 4095 + "🌙"
            p.send({"kind": "stdinEnd"})
            result = [text, *p.through_exit()]
        elif scenario == "descendant":
            p.start("descendant")
            result = p.through_exit()
            assert_gone(int((root / "marker").read_text()))
        elif scenario == "reject":
            p.start("exit")
            result = grouped(p.through_exit())
            assert result[0]["stderr"] == b"exit before stdin\n" and result[1][-1]["code"] == 7
        elif scenario in {"blocked", "reject-input"}:
            p.start(scenario, timeoutMs=1500)
            p.send({"kind": "write", "writeId": 1, "data": "x" * (1024 * 1024)})
            result = grouped(p.through_exit())
            output, events = result
            assert output["stderr"] == b"input pending\n" and not output["stdout"]
            if scenario == "blocked":
                assert [entry["kind"] for entry in events] == ["error", "exit"]
                assert events[0]["code"] == "ETIMEDOUT"
            else:
                assert events == [{"kind": "exit", "code": 7, "signal": None}]
        elif scenario == "broken":
            p.start("wait")
            p.send({"kind": "kill", "signal": "SIGTERM"})
            result = p.through_exit()
            assert result[-1]["signal"] == "SIGTERM"
        elif scenario == "sequence":
            p.start("consume")
            p.send({"kind": "write", "writeId": 9, "data": "ignored"})
            result = p.recv()
            assert result["kind"] == "error" and "next id" in result["message"]
        elif scenario == "acp-parse":
            p.start("acp-parse")
            result = p.through_exit()
            assert result[0]["raw"]["params"] == {"path": "/x"}
            assert b'1.00,"text":"\\u03c0"}' in p.raw[-2]
        elif scenario == "acp-duplicate":
            p.start("acp-duplicate")
            p.written(1, {"id": 7, "method": "ping"})
            p.send({"kind": "writeJson", "writeId": 2, "data": {"id": 7, "method": "other"}})
            conflict = p.recv()
            assert conflict["raw"]["error"]["code"] == -32600
            assert equivalent(p.recv(), {"kind": "written", "writeId": 2})
            p.written(3, {"id": "7", "method": "ping"})
            result = [conflict, *p.through_exit()]
            assert len(result) == 3 and result[1]["raw"]["result"] == "accepted"
        elif scenario == "acp-stream":
            p.start("acp-stream")
            p.written(1, {"id": "a", "method": "ping"})
            result = p.through_exit()
            assert len(result) == 4098
            assert [e["raw"]["params"]["i"] for e in result[:-2]] == list(range(4096))
            assert result[-2]["raw"] == {"id": "a", "result": True}
        elif scenario == "partial":
            p.start("partial")
            result = p.recv()
            assert result["kind"] == "error" and "partial" in result["message"]
        elif scenario == "invalid":
            p.start("invalid")
            result = p.through_exit()
            assert result[0]["kind"] == "stderr"
        elif scenario == "codex":
            p.start("codex")
            p.send(rpc("call-7"))
            assert p.recv() == {"kind": "rpcAccepted", "callId": "call-7"}
            result = p.through_exit()
            assert [e["kind"] for e in result] == ["rpcResult", "message", "exit"]
            assert b'1.00,"text":"\\u03c0"}' in p.raw[-3]
        elif scenario in {"cancel", "expire"}:
            p.start("consume")
            p.send(rpc("call-2", 100 if scenario == "expire" else 8000))
            assert p.recv()["kind"] == "rpcAccepted"
            if scenario == "cancel":
                p.send({"kind": "cancelRpcChannel", "channelId": "thread"})
            failure = p.recv()
            assert failure["kind"] == "rpcFailure"
            if scenario == "cancel":
                assert p.recv() == {"kind": "rpcChannelCancelled", "channelId": "thread"}
            p.send({"kind": "stdinEnd"})
            result = [failure, *p.through_exit()]
        elif scenario == "pi":
            p.start("pi")
            p.written(1, {"pi": "request", "requestId": "abc", "message": {"type": "ping"}})
            result = p.through_exit()
            assert len(result) == 2 and result[0]["raw"]["id"] == "abc"
        elif scenario == "muse":
            p.start("muse")
            p.written(1, {"msp": "request", "requestId": "abc", "method": "initialize"})
            response = p.recv()
            assert response["raw"]["id"] == "abc"
            p.written(2, {"msp": "notification", "method": "initialized"})
            result = [response, *p.through_exit()]
            assert result[1]["classification"] == "request"
        else:
            raise ValueError(scenario)
        p.finish()
        return result


def broken_output(command, root):
    reader, writer = os.pipe()
    os.close(reader)
    try:
        proc = sp.run(
            command,
            input=packet(HELLO),
            stdout=writer,
            stderr=sp.PIPE,
            cwd=root,
            timeout=5,
            env=environment(root),
            check=False,
        )
        assert proc.returncode == 1, f"closed output must report a write failure, got {proc.returncode}"
        return proc.returncode
    finally:
        os.close(writer)


def check(rust: Path, blood: Path) -> int:
    cases = {
        "one-shot": [
            "echo", "graceful", "timeout", "reject", "blocked", "reject-input", "sequence", "descendant",
            "wake-stdout", "wake-stderr", "exit-only",
        ],
        "acp-terminal": ["terminal"],
        "acp": ["acp-parse", "acp-duplicate", "acp-stream", "partial", "wide-stderr"],
        "codex": ["codex", "cancel", "expire", "invalid"],
        "pi": ["pi"],
        "muse": ["muse"],
    }
    if os.name == "posix":
        cases["one-shot"].append("broken")
    count = 0
    with tempfile.TemporaryDirectory(prefix="peer-") as temp:
        root = Path(temp).resolve()
        left, right = [rust, "transport", "one-shot"], [blood, "one-shot"]
        # Additional owner liveness contract. Do not count as a paired trace.
        stalled_reader = runpy.run_path(str(Path(__file__).with_name("pressure.py")))["stalled_reader"]
        stalled_reader(right, root)
        if os.name == "posix":
            launch = runpy.run_path(str(Path(__file__).with_name("launch.py")))
            launch["isolated"](right, root)
            launch["script"](left, root, forms=("named", "direct")[: 1 + (sys.platform == "darwin")])
            launch["script"](right, root)
            for expected, actual in zip(launch["lookup"](left, root), launch["lookup"](right, root), strict=True):
                assert expected == actual
                count += 1
            for expected, actual in zip(launch["refusals"](left, root), launch["refusals"](right, root), strict=True):
                assert expected == actual, (expected, actual)
                count += 1
        for n, data in enumerate(errors()):
            expected, actual = malformed(left, root, data), malformed(right, root, data)
            if not equivalent(expected, actual):
                raise AssertionError(f"transport error case {n}: {expected!r} != {actual!r}")
            count += 1
        assert broken_output(left, root) == broken_output(right, root)
        count += 1
        for mode, actions in cases.items():
            for case in actions:
                expected = interact([rust, "transport", mode], case, root)
                actual = interact([blood, mode], case, root)
                if not equivalent(expected, actual):
                    raise AssertionError(f"{mode}/{case}: {str(expected)[:180]} != {str(actual)[:180]}")
                count += 1
    return count
