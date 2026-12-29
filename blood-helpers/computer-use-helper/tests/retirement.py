"""Backpressure, timeouts and detached-client cleanup on the inert backend."""

import os
import subprocess as sp
import tempfile
from contextlib import contextmanager
from pathlib import Path

from mock_host import TARGET, Client, prove_mock, session


@contextmanager
def process(binary, mode):
    prove_mock(binary)
    with tempfile.TemporaryDirectory(prefix="cu-retire-") as home:
        env = {
            "PATH": os.environ["PATH"],
            "HOME": home,
            "USERPROFILE": home,
            "PORACODE_BASE_DIR": home,
            "CU_TEST_SCENARIO": mode,
        }
        for key in ("SystemRoot", "WINDIR"):
            if key in os.environ:
                env[key] = os.environ[key]
        with sp.Popen([binary], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, cwd=home, env=env) as p:
            try:
                yield p
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=5)


def closed_reader(binary):
    # Hold the command pipe open even after the response pipe has gone away.
    with process(binary, "normal") as p:
        p.stdout.close()
        p.stdin.write(b'{"id":1,"action":"hello","input":{}}\n')
        p.stdin.flush()
        assert p.wait(timeout=3) == 0


def abandoned(binary):
    # Deliberately stall the platform call, without adjusting production
    # deadlines. A stale completion with the same request id must be ignored.
    with process(binary, "stalled") as p:
        c = Client(p)
        for j in range(3):
            key = c.send("type_text", {"window": TARGET, "text": "stall"}, identity=100)
            assert c.result("hello")["protocolVersion"] == 4
            assert c.reply(key) == {"id": 100, "ok": False, "code": "timeout", "error": "type_text timed out"}
            if j < 2:
                retry = c.send("type_text", {"window": TARGET, "text": "working"}, identity=100)
                assert c.reply(retry)["result"]["delivery"]["delivered"] == "background"
        assert p.wait(timeout=4) == 3


def overload(binary):
    with session(binary) as c:
        first = c.send("type_text", {"window": TARGET, "text": "wait"})
        requests = [c.send("type_text", {"window": TARGET, "text": "queued"}) for _ in range(90)]
        # Cancellation has a separate path and must not wait on a blocked lane.
        assert c.result("cancel", {"id": first})["cancelled"]
        assert c.reply(first)["code"] == "cancelled"
        replies = [c.reply(k) for k in requests]
        assert [r["id"] for r in replies] == requests
        assert all(r["ok"] and r["result"]["delivery"]["delivered"] == "background" for r in replies)
        assert c.result("hello")["protocolVersion"] == 4


def run(binary):
    closed_reader(binary)
    overload(binary)
    abandoned(binary)
    print("detached stdout, lossless admission, timeout isolation and recycling passed")


if __name__ == "__main__":
    import sys

    if not __debug__:
        sys.exit("assertions are required")
    run(Path(sys.argv[1]).absolute())
