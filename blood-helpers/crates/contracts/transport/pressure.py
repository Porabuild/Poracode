"""Host-side backpressure contracts for the dedicated provider endpoint."""

import json
import os
import runpy
import subprocess as sp
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from equivalence import equivalent

host = runpy.run_path(str(Path(__file__).with_name("channel.py")))
packet, environment = host["packet"], host["environment"]


def reply(pipe):
    n = int.from_bytes(pipe.read(4))
    assert 0 < n < 128 and pipe.read(1) == b"\x01"
    return json.loads(pipe.read(n))


def validate_prefix(data):
    """No frame can be cut in half when input fails during a short write."""
    at = 0
    count = 0
    while at < len(data):
        assert len(data) - at >= 5 and data[at + 4] == 1
        n = int.from_bytes(data[at : at + 4])
        at += 5
        assert 0 < n <= len(data) - at, "truncated committed frame"
        row = json.loads(data[at : at + n])
        at += n
        if at == len(data):
            assert row["kind"] == "error" and "next id" in row["message"]
        else:
            assert row["kind"] == "terminalOutput" and row["stream"] == "stdout"
        count += 1
    assert count > 1


def exercise(command, root, scenario):
    marker = root / "started"
    with (
        sp.Popen(
            command, cwd=root, env=environment(root), stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE
        ) as peer,
        ThreadPoolExecutor(max_workers=1) as pool,
    ):
        try:
            peer.stdin.write(packet(host["HELLO"]))
            peer.stdin.flush()
            assert equivalent(pool.submit(reply, peer.stdout).result(timeout=5), host["GREETING"])
            start = {
                "kind": "start",
                "provider": "one-shot",
                "command": sys.executable,
                "cwd": str(root),
                "args": ["-I", "-S", str(host["FIXTURE"]), "flood", str(marker)],
            }
            if os.name == "nt":
                start["env"] = {"SystemRoot": os.environ["SystemRoot"]}
            if scenario == "relay":
                start.update(timeoutMs=500, gracefulStdinEof=True)
            peer.stdin.write(packet(start))
            peer.stdin.flush()
            assert pool.submit(reply, peer.stdout).result(timeout=5)["kind"] == "ready"
            if scenario == "relay":
                peer.stdin.write(packet({"kind": "stdinEnd"}))
                peer.stdin.flush()
            first = pool.submit(peer.stdout.read, 1).result(timeout=5)
            assert first
            # Even a 1 MiB pipe cannot absorb the remaining frames.
            time.sleep(0.1)
            if scenario == "resume":
                peer.stdin.write(packet({"kind": "write", "writeId": 9, "data": "invalid"}))
                peer.stdin.flush()
                time.sleep(0.1)
                data = first + pool.submit(peer.stdout.read).result(timeout=5)
                validate_prefix(data)
                assert peer.wait(timeout=1) == 0
            else:
                peer.stdin.close()
                if scenario == "relay":
                    assert peer.wait(timeout=5) == 1, "an unread relay must retire after the drain deadline"
                else:
                    assert peer.wait(timeout=1) == 0, "host EOF was ignored"
            host["assert_gone"](int(marker.read_text()))
        finally:
            if peer.poll() is None:
                if not peer.stdin.closed:
                    peer.stdin.close()
                try:
                    peer.wait(timeout=1)
                except sp.TimeoutExpired:
                    peer.kill()
                    peer.wait()
            marker.unlink(missing_ok=True)


def inherited_pipe(command, root, *, periodic=False):
    marker = root / "marker"
    release = root / "release"
    marker.unlink(missing_ok=True)
    release.unlink(missing_ok=True)
    with host["exchange"](command, root) as peer:
        try:
            if periodic:
                peer.start("periodic-pipe", timeoutMs=500)
            else:
                peer.start("inherited-pipe")
            peer.child.wait(timeout=5)
            row = peer.recv()
            ticks = 0
            while row["kind"] == "terminalOutput":
                assert row["stream"] == "stderr"
                ticks += 1
                row = peer.recv()
            assert (ticks > 0) == periodic
            assert row["kind"] == "error" and "pipes remained open" in row["message"]
            peer.finish()
        finally:
            release.touch()
            if marker.exists():
                host["assert_gone"](int(marker.read_text()))
                marker.unlink()
                release.unlink()


def stalled_reader(command, root):
    for case in ("disconnect", "relay", "resume"):
        exercise(command, root, case)
    if os.name == "posix":
        inherited_pipe(command, root)
        inherited_pipe(command, root, periodic=True)
