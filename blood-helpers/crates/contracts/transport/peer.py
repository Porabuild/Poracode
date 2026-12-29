"""Short-lived provider used only by the two framed transports."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

mode = sys.argv[1]
into = sys.stdout.buffer
source = sys.stdin.buffer


def emit(value):
    into.write(json.dumps(value).encode() + b"\n")
    into.flush()


if mode == "echo":
    data = source.read()
    into.write(data + b"\0\xff")
    into.flush()
    sys.stderr.buffer.write(b"diagnostic\r\n")
elif mode == "isolate":
    emit(
        {
            "token": os.getenv("W3_TEST_SECRET"),
            "selected": os.getenv("SELECTED"),
            "cwd": str(Path.cwd()),
            "eof": not source.read(1),
        }
    )
elif mode == "exit":
    sys.stderr.buffer.write(b"exit before stdin\n")
    sys.exit(7)
elif mode in {"blocked", "reject-input"}:
    # Wait until a frame is in flight, then leave the rest in the pipe.
    if source.read(1) != b"x":
        sys.exit(3)
    sys.stderr.buffer.write(b"input pending\n")
    sys.stderr.flush()
    if mode == "blocked":
        time.sleep(20)
    sys.exit(7)
elif mode == "wait":
    time.sleep(20)
elif mode == "flood":
    Path(sys.argv[2]).write_text(str(os.getpid()))
    into.write(b"y" * (2 * 1024 * 1024))
    into.flush()
    time.sleep(20)
elif mode == "descendant":
    child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(20)"])
    Path(sys.argv[2]).write_text(str(child.pid))
    sys.exit(0)
elif mode in {"inherited-pipe", "periodic-pipe"}:
    # A separate session owns this fixture. It holds stdout and stderr until
    # the test releases it, even after the original group has been swept.
    keeper = """
import os, sys, time
deadline = time.monotonic() + 20
while not os.path.exists("release") and time.monotonic() < deadline:
    if sys.argv[1] == "periodic-pipe":
        try:
            os.write(2, b"x")
        except BrokenPipeError:
            break
        time.sleep(0.25)
    else:
        time.sleep(0.01)
"""
    child = subprocess.Popen(
        [sys.executable, "-I", "-S", "-c", keeper, mode], stdin=subprocess.DEVNULL, start_new_session=True
    )
    Path(sys.argv[2]).write_text(str(child.pid))
    sys.exit(0)
elif mode == "close":
    source.read()
    Path(sys.argv[2]).write_bytes(b"observed-eof")
elif mode in {"wake-stdout", "wake-stderr"}:
    # Remain silent until the owner has parked. The host cannot submit
    # the next write until it sees this marker from exactly one stream.
    stream = into if mode == "wake-stdout" else sys.stderr.buffer
    time.sleep(0.08)
    stream.write(b"ready")
    stream.flush()
    data = source.read()
    if data != b"x" * (1024 * 1024):
        sys.exit(4)
    into.write(b"complete")
    into.flush()
elif mode == "exit-only":
    # A leader can close both pipes before exiting. Keep the host open
    # until it gets the exit notification, with no command deadline.
    os.close(1)
    os.close(2)
    time.sleep(0.08)
    os._exit(7)
elif mode == "wide-stderr":
    time.sleep(0.08)
    os.write(2, b"a" * 4095 + "🌙".encode())
    source.read()
elif mode == "acp-parse":
    into.write(b"banner\r\n{broken}\n")
    into.flush()
    reply = json.loads(source.readline())
    if reply != {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}:
        sys.exit(3)
    emit({"jsonrpc": "2.0", "method": "fs/read_text_file", "id": 29, "params": {"path": "/x", "line": "bad"}})
    into.write(b'{"jsonrpc":"2.0","method":"session/update","params":{"unknown":1.00,"text":"\\u03c0"}}\r\n')
elif mode == "acp-duplicate":
    first = json.loads(source.readline())
    second = json.loads(source.readline())
    emit({"jsonrpc": "2.0", "id": first["id"], "result": "late"})
    emit({"jsonrpc": "2.0", "id": second["id"], "result": "accepted"})
    emit({"jsonrpc": "2.0", "id": second["id"], "result": "duplicate"})
elif mode == "acp-stream":
    command = json.loads(source.readline())
    for i in range(4096):
        emit({"method": "session/update", "params": {"i": i, "text": "é" * 30}})
    emit({"id": command["id"], "result": True})
elif mode == "partial":
    into.write(b'{"method":"partial"}')
elif mode == "invalid":
    into.write(b'{"method":false,"params":{"private":"never-echo-me"}}\n')
elif mode == "codex":
    request = json.loads(source.readline())
    if request["method"] != "probe":
        sys.exit(3)
    into.write(b'{"id":"call-7","result":{"unknown":1.00,"text":"\\u03c0"}}\n')
    into.write(b'{"id":"call-7","result":"duplicate"}\n')
    emit({"method": "tick", "params": {}})
elif mode == "pi":
    row = json.loads(source.readline())
    into.write(b"diagnostic banner\n")
    emit({"type": "response", "id": row["id"], "command": row["type"], "success": True, "data": "ok"})
    emit({"type": "response", "id": row["id"], "command": row["type"], "success": True})
elif mode == "muse":
    row = json.loads(source.readline())
    emit({"jsonrpc": "2.0", "id": row["id"], "result": {"schema": {"version": 1}}})
    ready = json.loads(source.readline())
    if ready.get("method") != "initialized":
        sys.exit(4)
    emit({"jsonrpc": "2.0", "id": "request", "method": "tool/request", "params": {}})
elif mode == "consume":
    source.read()
else:
    raise ValueError(mode)
