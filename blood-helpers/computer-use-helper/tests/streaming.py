"""Large NDJSON replies through the real stdio host, linked to the inert backend."""

import base64
import hashlib
import json
import queue
import re
import sys
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

from mock_host import TARGET, build, session
from retirement import process

STATE = {"window": TARGET, "format": "png", "max_dimension": 0, "include_text": True}


def post(p, identity, action, data):
    request = json.dumps({"id": identity, "action": action, "input": data})
    p.stdin.write((request + "\n").encode())
    p.stdin.flush()


def read(pipe, length=0):
    # Anonymous pipes cannot be passed to select() on Windows. The process
    # context terminates the fixture on failure and releases a blocked reader.
    result = queue.Queue(1)

    def receive():
        result.put(pipe.read(length) if length else pipe.readline())

    task = threading.Thread(target=receive, daemon=True)
    task.start()
    data = result.get(timeout=8)
    task.join(timeout=1)
    assert not task.is_alive()
    if length:
        assert len(data) == length
    else:
        assert data.endswith(b"\n")
    return data


def mixed(binary):
    with process(binary, "stream-hd") as p:
        post(p, 1, "get_window_state", STATE)
        prefix = read(p.stdout, 1024)
        assert prefix.startswith(b'{"id":1,') and b"\n" not in prefix
        # A later cancellation must never split or discard a committed line.
        post(p, 2, "cancel", {"id": 1})
        post(p, 3, "hello", {})
        post(p, 4, "get_window_state", STATE)
        seen = {}
        image_digest = None
        for _ in range(4):
            line = prefix + read(p.stdout)
            prefix = b""
            row = json.loads(line)
            identity = row["id"]
            assert row["ok"] and identity not in seen
            seen[identity] = hashlib.sha256(line).hexdigest()
            result = row["result"]
            if identity in (1, 4):
                assert result["accessibility"]["elementCount"] == 3
                (image,) = result["screenshots"]
                assert image["width"] == 1920 and image["height"] == 1080
                assert image["mimeType"] == "image/png"
                payload = base64.b64decode(image["data"], validate=True)
                assert len(payload) > 4 * 1024 * 1024
                assert payload.startswith(b"\x89PNG\r\n\x1a\n") and payload.endswith(b"IEND\xaeB`\x82")
                digest = hashlib.sha256(payload).hexdigest()
                assert image_digest is None or digest == image_digest
                image_digest = digest
                del image, payload
            elif identity == 2:
                assert result == {"id": 1, "cancelled": False}
            elif identity == 3:
                assert result["protocolVersion"] == 4
            del line, row, result
        assert set(seen) == {1, 2, 3, 4}
        post(p, 5, "shutdown", {})
        assert json.loads(read(p.stdout)) == {"id": 5, "ok": True, "result": {"shuttingDown": True}}
        assert p.wait(timeout=4) == 0
        assert not p.stdout.read() and not p.stderr.read()
        return seen


def cancel_frame(binary):
    with session(binary, "stream-cancel") as c:
        identity = c.send("get_window_state", STATE)
        # The Windows C runtime expands the newline on stderr to CRLF.
        assert read(c.p.stderr).rstrip() == b"mock-frame-pending"
        assert c.result("cancel", {"id": identity}) == {"cancelled": True, "id": identity}
        assert c.reply(identity) == {
            "id": identity,
            "ok": False,
            "code": "cancelled",
            "error": "request cancelled",
        }
        # The cancelled frame wrote no partial prefix and later captures work.
        result = c.result("get_window_state", STATE)
        assert result["screenshots"][0]["width"] == 1920


@contextmanager
def rebuilt(program, source, constant, value):
    """The same mock with one size constant replaced in a private workspace."""
    path = Path(source)
    original = (Path(__file__).resolve().parents[1] / path).read_text()
    found = re.findall(rf"{constant}: u64 = \d+", original)
    assert len(found) == 1
    with tempfile.TemporaryDirectory(prefix="cu-rebuilt-") as home:
        control = Path(home) / program.name
        build(control, (path, original, original.replace(found[0], f"{constant}: u64 = {value}")))
        yield control


def buffered(program):
    # Force only the old contiguous representation. Both processes use the
    # same OS encoder and should emit identical bytes.
    return rebuilt(program, "protocol/payload.blood", "STREAM_THRESHOLD", 67108864)


def preflight(program):
    def ask(binary):
        with process(binary, "stream-hd") as p:
            post(p, 1, "get_window_state", STATE)
            line = read(p.stdout)
            post(p, 2, "hello", {})
            assert json.loads(read(p.stdout))["result"]["protocolVersion"] == 4
            return line

    # Move the host limit onto a real reply instead of building a 64 MiB one.
    # The limit includes the newline. One byte less must produce only an error.
    line = ask(program)
    with rebuilt(program, "host/stdio.blood", "REPLY_BYTES", len(line)) as exact:
        assert ask(exact) == line
    with rebuilt(program, "host/stdio.blood", "REPLY_BYTES", len(line) - 1) as short:
        reply = json.loads(ask(short))
        assert (reply["id"], reply["ok"], reply["code"]) == (1, False, "capture_failed")
        assert "64 MiB response limit" in reply["error"]


def disconnect(binary):
    for length in (128, 1048576 + 127, 4 * 1048576 + 17):
        with process(binary, "stream-hd") as p:
            post(p, 1, "get_window_state", STATE)
            assert b"\n" not in read(p.stdout, length)
            p.stdout.close()
            # Stdin remains open. The writer must wake the reader on failure.
            assert p.wait(timeout=3) == 0


if __name__ == "__main__":
    if not __debug__:
        sys.exit("assertions are required")
    program = Path(sys.argv[1]).absolute()
    observed = mixed(program)
    cancel_frame(program)
    disconnect(program)
    with buffered(program) as control:
        assert mixed(control) == observed
    preflight(program)
    print("large screenshot bytes, size limit, interleaved commands and mid-line disconnects passed")
