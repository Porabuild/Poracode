"""Both clients dial the same ephemeral loopback port and receive the same script."""

import json
import socket
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from equivalence import equivalent


def response(payload=None, status=200):
    body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode()
    return (
        f"HTTP/1.1 {status} Fixture\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode() + body


def chunks(*parts):
    return (
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: Identity, CHUNKED\r\n\r\n"
        + b"".join(f"{len(part):X};x=y\r\n".encode() + part + b"\r\n" for part in parts)
        + b"0\r\nTrailer: fixture\r\n\r\n"
    )


def scenarios(port):
    no_content = response(status=204)
    file = {"uri": "file:///a.png", "name": "a.png"}
    session = {"id": "ses_local", "title": "local"}
    first = {"data": [{"id": "last", "type": "user"}], "cursor": {"next": "a/b +?"}}
    second = {"data": [{"info": {"id": "older", "role": "user"}}]}
    cases, replies = [], []

    def add(action, *answers, **fields):
        cases.append({"op": "http", "port": port, "id": "s/1 #☃", "action": action, **fields})
        replies.extend(answers or (no_content,))

    add("create", response({"data": session}), text="A テスト", dir="/repo a")
    add("resume", response(session))
    add("interrupt", response({"interrupted": False}))
    add("model", name="vendor", text="model/id", variant="low")
    add("agent", name="plan")
    add("rules", rules=[{"permission": "read", "pattern": "*", "action": "allow"}])
    add("ready", response({"data": [{"id": 1}]}), dir="/repo a")
    add("ready", response({"data": []}), dir="/repo a")
    add("generate", chunks(b'{"da', b'ta":{"text":"ok"}}'), text="hello")
    add("delete")
    add("send", text="hello")
    add("steer", text="shorter")
    add("prompt", text="describe", files=[file], skills=[{"id": "review"}], steer=True)
    add("compact", steer=True)
    for endpoint in ("models", "commands", "skills", "agents", "config"):
        add(endpoint, response({"data": [endpoint]}), dir="/repo a?b")
    add("goal", response({"output": {"status": "active"}}), dir="/repo a")
    add("command", b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK", name="test", text="")
    add("command_files", name="team/review", text="go", files=[file], skills=[{"id": "run"}], steer=True)
    for decision in ("accept", "approve", "allow", "once", "acceptForSession", "always", "other"):
        add("permission", name="perm 1", response={"optionId": decision})
    add("permission", name="perm 2", response={"decision": None, "optionId": "allow"})
    add("form", name="form/1", response={"answers": {"str": "ok", "bool": True, "null": None, "list": ["a"]}})
    add("form", name="form/2", response={"content": {"n": 0.5, "invalid": [1], "obj": {}}})
    add("form", name="form/3", reject=True)
    add("rollback", response(first), response(second), turns=2)
    add("rollback", response(first), response(first), turns=3)
    add("rollback", response([{"id": "a", "role": "user"}]), turns=203)
    add("revert", response({"data": {}}), no_content, name="m/1")
    add("revert", response({"error": "locked"}, 409), name="m/2")
    add(
        "events",
        chunks(
            b': keepalive\r\n\nevent: session.text.delta\nid: 7\nretry: 12\ndata: {"part":"\xf0',
            b'\x9f\x98\x80"}\n\ndata: b\r\n',
            b"data: c\n\nevent: final\ndata: done",
        ),
    )
    add("events", b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n:ping\n\ndata: hello\n\n")
    add("events", response({"error": "unauthorized"}, 401))
    add("events", b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\ndata:")
    add("resume", b"HTTP/1.1 200 OK\r\nContent-Length: 70000000\r\n\r\n")
    add("resume", b"HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n")
    add("resume", b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort")
    add("resume", b"HTTP/1.1 200 OK\r\n\r\n{bad")
    add("resume", b"HTTP/1.1 200 OK\r\ninvalid\r\n\r\n")
    add("resume", b"SSE/1.1 200 OK\r\n\r\n")
    add("resume", response({"data": {}}))
    add("create", response({"data": None}))
    add("interrupt", response({"interrupted": 1}))
    add("resume", response({"kind": "SessionNotFoundError"}, 404))
    add("resume", b"")
    # Leave the server silent until the client closes it. This verifies
    # timeout cleanup without a race between sleep and process startup.
    add("command", None, name="slow", timeout=100)
    add("events", None, timeout=100)
    return cases, replies


def serve(listener, replies):
    observed = []
    for reply in replies:
        with listener.accept()[0] as peer:
            peer.settimeout(8)
            with peer.makefile("rb") as stream:
                line = stream.readline(8192)
                assert line.endswith(b" HTTP/1.1\r\n"), line
                headers = {}
                while True:
                    entry = stream.readline(8192)
                    if entry == b"\r\n":
                        break
                    key, value = entry.decode().split(":", 1)
                    assert key.lower() not in headers
                    headers[key.lower()] = value.strip()
                assert headers["authorization"] == "Basic Zml4dHVyZQ=="
                assert headers["connection"] == "close"
                assert headers["host"] == f"127.0.0.1:{listener.getsockname()[1]}"
                body = stream.read(int(headers.get("content-length", 0)))
                if body:
                    assert headers["content-type"] == "application/json"
                headers.pop("content-length", None)
                observed.append((line, headers, json.loads(body) if body else None))
                if reply is None:
                    assert stream.read(1) == b""
                elif reply:
                    peer.sendall(reply)
    return observed


def check(rust: Path, blood: Path) -> int:
    with socket.create_server(("127.0.0.1", 0)) as listener, ThreadPoolExecutor(1) as pool:
        listener.settimeout(8)
        cases, replies = scenarios(listener.getsockname()[1])
        payload = b"".join(json.dumps(case).encode() + b"\n" for case in cases)
        runs = []
        for command in ([rust, "webstream"], [blood]):
            seen = pool.submit(serve, listener, replies)
            result = subprocess.run(command, input=payload, capture_output=True, timeout=30, check=True)
            rows = [json.loads(row) for row in result.stdout.splitlines()]
            assert len(rows) == len(cases)
            runs.append((rows, seen.result()))
        for i, (left, right) in enumerate(zip(runs[0][0], runs[1][0], strict=True)):
            assert equivalent(left, right), (cases[i]["action"], i, left, right)
        for i, (left, right) in enumerate(zip(runs[0][1], runs[1][1], strict=True)):
            assert equivalent(left, right), (i, left, right)
        assert runs[0][0][-2:] == [["io"], ["io"]]
    return len(cases) + generated_transcripts(rust, blood)


def generated_transcripts(rust: Path, blood: Path) -> int:
    """Compare randomized framing, Unicode and tagged unions with the public readers."""
    import random

    rng = random.Random(0xB100D)
    rows = []
    letters = ["a", ":", " ", "\t", "λ", "\x00", "😀", "\r", "\ufeff"]
    for seq in range(100):
        text = "".join(rng.choices(letters, k=rng.randrange(50)))
        fields = ["event", "retry", "id", "data", "data", "unknown", ""]
        rng.shuffle(fields)
        source = "".join(f"{key}: {seq if key == 'retry' else text}\r\n" for key in fields)
        rows.append({"op": "sse", "input": source + rng.choice(["\n", "", "\r\n"])})
        count = len(text.encode())
        if seq % 4 == 0:
            count += 1
        chunk = f"{count:x};id={seq}\r\n{text}\r\n0\r\n\r\n"
        rows.append({"op": "chunks", "input": chunk})
        tag = rng.choice(["text", "thinking", "tool_use", "citation", None])
        block = {"type": tag, "id": str(seq), "name": "Read", "text": text, "thinking": text, "input": {}}
        agent = {"type": "assistant", "message": {"content": [block], "id": str(seq)}}
        end = {"type": "result", "subtype": "success", "num_turns": seq}
        rows.append(
            {
                "op": "turn",
                "text": f"{seq} {text}",
                "input": json.dumps(agent, ensure_ascii=False) + "\n" + json.dumps(end),
            }
        )
    payload = b"".join(json.dumps(row).encode() + b"\n" for row in rows)
    runs = []
    for command in ([rust, "webstream"], [blood]):
        output = subprocess.run(command, input=payload, capture_output=True, timeout=30, check=True)
        run = [json.loads(row) for row in output.stdout.splitlines()]
        assert len(run) == len(rows)
        runs.append(run)
    for i, (left, right) in enumerate(zip(*runs, strict=True)):
        assert equivalent(left, right), (rows[i], left, right)
    return len(rows)
