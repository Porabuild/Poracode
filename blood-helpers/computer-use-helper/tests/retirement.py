"""Backpressure, timeouts and detached-client cleanup on the inert backend."""

import json
import os
import platform
import subprocess as sp
import tempfile
from contextlib import contextmanager
from pathlib import Path

from mock_host import TARGET, Client, prove_mock, session


@contextmanager
def process(binary, mode, guard="normal"):
    prove_mock(binary)
    with tempfile.TemporaryDirectory(prefix="cu-retire-") as home:
        env = {
            "PATH": os.environ["PATH"],
            "HOME": home,
            "USERPROFILE": home,
            "PORACODE_BASE_DIR": home,
            "CU_TEST_SCENARIO": mode,
            "CU_TEST_GUARD": guard,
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


def abandoned_guard(binary):
    from guard_cases import wait_trigger

    with process(binary, "guard", "wedged") as p:
        c = Client(p)
        c.send("locked_use_begin", {"threadId": "thread"})
        wait_trigger(p.stderr)
        for _ in range(3):
            assert c.request("hello")["code"] == "timeout"
        # A stuck guard worker must not block recycling in the shutdown path.
        try:
            assert p.wait(timeout=4) == 3
        except sp.TimeoutExpired as stuck:
            raise AssertionError("guard operation blocked native worker recycling") from stuck


def unread_guard(binary):
    from guard_cases import wait_trigger

    with process(binary, "guard", "wedged") as p:

        def send(key, action, data):
            line = json.dumps({"id": key, "action": action, "input": data})
            p.stdin.write((line + "\n").encode())
            p.stdin.flush()

        send(1, "locked_use_begin", {"threadId": "thread"})
        wait_trigger(p.stderr)
        # A large error fills the output pipe before the timeouts. Neither
        # the writer nor the guard operation can participate in shutdown.
        send(2, "x" * (1024 * 1024), {})
        for key in range(3, 6):
            send(key, "hello", {})
        try:
            assert p.wait(timeout=3 * 3 + 4) == 3
        except sp.TimeoutExpired as stuck:
            raise AssertionError("an unread output pipe prevented recycling") from stuck


def full_queue(identity):
    return {
        "id": identity,
        "ok": False,
        "code": "internal",
        "error": "Computer-use request queue is full. Retry after a pending request completes.",
    }


def congested_guard(binary):
    from guard_cases import wait_trigger

    with process(binary, "guard", "wedged") as p:
        c = Client(p)
        first = c.send("locked_use_begin", {"threadId": "thread"})
        wait_trigger(p.stderr)
        for _ in range(2049):
            last = c.send("type_text", {})
        assert c.result("cancel", {"id": first})["cancelled"]
        assert not c.result("cancel", {"id": last})["cancelled"]
        assert c.reply(last) == full_queue(last)


def byte_budget(binary):
    from guard_cases import wait_trigger

    with process(binary, "guard", "wedged") as p:
        c = Client(p)
        first = c.send("locked_use_begin", {"threadId": "thread"})
        wait_trigger(p.stderr)
        # A queued job holds the raw input (including quotes) and action.
        payload = "x" * (1024 * 1024 - len("type_text") - 2)
        for _ in range(64):
            last = c.send("type_text", payload)
        excess = c.send("type_text", {})
        assert c.result("cancel", {"id": last})["cancelled"]
        assert not c.result("cancel", {"id": excess})["cancelled"]
        assert c.reply(excess) == full_queue(excess)
        assert c.result("cancel", {"id": first})["cancelled"]
        assert c.result("shutdown") == {"shuttingDown": True}


def end_under_pressure(binary):
    with session(binary, "guard") as c:
        assert c.result("locked_use_begin", {"threadId": "thread"})["outcome"] == "unlocked"
        first = c.send("type_text", {"window": TARGET, "text": "wait"})
        queued = [c.send("type_text", {}) for _ in range(2048)]
        excess = c.send("type_text", {})
        end = {"reason": "turn_end", "padding": "x" * 2048}
        assert c.result("locked_use_end", end) == {"outcome": "relocked"}
        assert c.result("cancel", {"id": first})["cancelled"]
        assert c.reply(excess) == full_queue(excess)
        assert c.reply(first)["code"] == "cancelled"
        assert all(c.reply(k)["code"] == "invalid_input" for k in queued)
        assert c.result("locked_use_status")["screenLocked"]


def oversized(binary):
    with process(binary, "normal") as p:
        c = Client(p)
        p.stdin.write(b'{"action":"probe","id":97,"input":"')
        block = b"x" * (1024 * 1024)
        for _ in range(64):
            p.stdin.write(block)
        p.stdin.write(b'"}\n')
        p.stdin.flush()
        assert c.reply(97) == {
            "id": 97,
            "ok": False,
            "code": "invalid_input",
            "error": "Computer-use request exceeds the 64 MiB limit.",
        }
        assert c.result("hello")["protocolVersion"] == 4
        assert c.result("shutdown") == {"shuttingDown": True}
        assert p.wait(timeout=4) == 0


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
    with session(binary) as c:
        first = c.send("type_text", {"window": TARGET, "text": "wait"})
        # A large input backlog must not prevent a later cancellation.
        requests = [c.send("type_text", {}) for _ in range(2049)]
        assert c.result("cancel", {"id": first})["cancelled"]
        assert c.reply(first)["code"] == "cancelled"
        assert c.reply(requests[-1]) == full_queue(requests[-1])
        assert all(c.reply(k)["code"] == "invalid_input" for k in requests[:-1])
        reused = c.send("hello", identity=requests[-1])
        assert c.reply(reused)["result"]["protocolVersion"] == 4
        assert c.result("hello")["protocolVersion"] == 4


def run(binary):
    closed_reader(binary)
    overload(binary)
    oversized(binary)
    abandoned(binary)
    if platform.system() == "Darwin":
        abandoned_guard(binary)
        unread_guard(binary)
        congested_guard(binary)
        byte_budget(binary)
        end_under_pressure(binary)
    print("detached stdout, bounded admission, responsive controls and recycling passed")


if __name__ == "__main__":
    import sys

    if not __debug__:
        sys.exit("assertions are required")
    run(Path(sys.argv[1]).absolute())
