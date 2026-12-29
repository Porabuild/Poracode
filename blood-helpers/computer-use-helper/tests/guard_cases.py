"""Destructive paths are reachable here only through the inert bridge."""

import json
import select
import tempfile
import time
from pathlib import Path

from mock_host import TARGET, session


def wait_trigger(pipe):
    assert select.select([pipe], [], [], 5)[0], "no pending mock trigger"
    assert pipe.readline() == b"mock-trigger-pending\n"


def guard_lifetime(binary):
    begin = {"threadId": "thread"}
    end = {"reason": "turn_end"}
    with session(binary, "validation") as c:
        key = c.send("locked_use_begin", begin)
        pipe = c.p.stderr
        assert select.select([pipe], [], [], 5)[0] and pipe.readline() == b"mock-validation-pending\n"
        assert c.result("locked_use_end", end) == {"outcome": "inactive"}
        reply = c.reply(key)
        assert reply.get("code") == "cancelled", reply
        status = c.result("locked_use_status")
        assert status["screenLocked"] and not status["active"] and not status["paused"]
    # An end can overtake a pending begin on the passive lane. Once it
    # acknowledges the turn end, the queued request must never start a guard.
    with session(binary, "guard") as c:
        blocker = c.send("type_text", {"window": TARGET, "text": "wait"})
        pending = c.send("locked_use_begin", begin)
        assert c.result("locked_use_end", end) == {"outcome": "inactive"}
        assert c.result("cancel", {"id": blocker})["cancelled"]
        assert c.reply(blocker)["code"] == "cancelled"
        assert c.reply(pending).get("code") == "cancelled", "guard started after turn ended"
        assert c.result("locked_use_status")["screenLocked"]
        assert c.result("locked_use_begin", begin)["outcome"] == "unlocked"
        assert c.result("locked_use_end", end) == {"outcome": "relocked"}
    # Hold the fake lock operation open. The foreground action must observe
    # an active guard while the simulated console is still unlocked.
    with session(binary, "guard", "barrier") as c:
        assert c.result("locked_use_begin", begin)["outcome"] == "unlocked"
        terminal = c.send("locked_use_end", end)
        pipe = c.p.stderr
        assert select.select([pipe], [], [], 5)[0] and pipe.readline() == b"mock-relock-pending\n"
        response = c.result("activate_window", {"window": TARGET})
        assert response.get("refused", {}).get("code") == "screen_locked"
        assert c.reply(terminal)["result"] == {"outcome": "relocked"}
    for mode, stage in [
        ("missing", "plugin_not_installed"),
        ("start", "guard_failed"),
        ("early", "guard_failed"),
        ("field", "no_password_field"),
        ("occupied", "password_field_not_empty"),
        ("takeover", "guard_failed"),
        ("unconsumed", "not_consumed"),
    ]:
        with session(binary, "guard", mode) as c:
            assert c.result("locked_use_begin", begin).get("stage") == stage
            status = c.result("locked_use_status")
            assert status["screenLocked"] and not status["active"]
            assert status["paused"] == (mode in ("takeover", "early"))
            if mode == "occupied":
                assert c.result("locked_use_begin", begin).get("stage") == stage
                assert c.result("locked_use_begin", begin).get("stage") == "budget_exhausted"
                assert c.result("locked_use_begin", {"threadId": "B"})["outcome"] == "paused"
    for mode in ("normal", "dim", "local", "display", "exit", "relock", "unconfirmed", "eof"):
        with session(binary, "guard", mode) as c:
            reply = c.result("locked_use_begin", {**begin, "dimDisplay": mode == "dim"})
            assert reply == {"outcome": "unlocked", "approvalId": "ab" * 32}
            if mode in ("local", "display", "exit"):
                until = time.monotonic() + 2
                while (state := c.result("locked_use_status"))["active"] and time.monotonic() < until:
                    time.sleep(0.025)
                assert state["screenLocked"] and not state["active"] and state["paused"] == (mode != "exit")
                assert (
                    state.get("lastEnd", {}).get("reason")
                    == {"local": "local_input", "display": "display_changed", "exit": "guard_exited"}[mode]
                )
            elif mode in ("relock", "unconfirmed"):
                assert c.request("locked_use_end", end).get("code") == "internal"
                assert c.result("locked_use_status")["paused"]
            elif mode == "eof":
                c.p.stdin.close()
            else:
                assert c.result("locked_use_begin", begin)["outcome"] == "already_active"
                assert c.result("activate_window", {"window": TARGET})["refused"]["code"] == "screen_locked"
                assert c.result("locked_use_end", end) == {"outcome": "relocked"}
                assert c.result("locked_use_end", end) == {"outcome": "inactive"}
    with session(binary, "guard", "cancel") as c:
        key = c.send("locked_use_begin", begin)
        wait_trigger(c.p.stderr)
        assert c.result("cancel", {"id": key})["cancelled"]
        assert c.reply(key)["code"] == "cancelled" and not c.result("locked_use_status")["paused"]


def unexpected_unlock(binary):
    with session(binary, "guard", "unexpected-unlock") as c:
        begin = {"threadId": "thread"}
        for _ in range(2):
            result = c.result("locked_use_begin", begin)
            assert result == {"outcome": "failed", "stage": "not_consumed"}
            assert c.result("locked_use_status")["screenLocked"]
        assert c.result("locked_use_status")["paused"]


def limits(binary):
    with session(binary, "guard", "cap") as c:
        begin = {"threadId": "thread", "maxSessionMs": 1}
        assert c.result("locked_use_begin", begin)["outcome"] == "unlocked"
        start = time.monotonic()
        while (state := c.result("locked_use_status"))["active"] and time.monotonic() - start < 7:
            time.sleep(0.05)
        assert not state["active"] and state["screenLocked"] and state["lastEnd"]["reason"] == "max_session"
    with session(binary, "guard", "abort") as c:
        # Keep the trigger waiting until the passive lane explicitly revokes it.
        key = c.send("locked_use_begin", {"threadId": "first"})
        wait_trigger(c.p.stderr)
        assert c.result("locked_use_end", {"reason": "disabled"})["outcome"] == "inactive"
        pipe = c.p.stderr
        assert select.select([pipe], [], [], 1)[0] and pipe.readline() == b"mock-trigger-aborted\n"
        assert c.reply(key)["code"] == "cancelled"
        assert not c.result("locked_use_status")["paused"]


def persistent_pause(binary):
    with tempfile.TemporaryDirectory(prefix="cu-pause-") as directory:
        path = Path(directory) / "locked-use.json"
        begin = {"threadId": "thread"}
        with session(binary, "guard", "occupied", state=directory) as c:
            assert not c.result("locked_use_status")["paused"] and not path.exists()
            for attempt in range(2):
                assert c.result("locked_use_begin", begin)["outcome"] == "failed"
                assert c.result("locked_use_status")["paused"] == bool(attempt)
        assert path.is_file() and path.stat().st_mode & 0o777 == 0o600
        before = path.read_bytes()
        saved = json.loads(before)
        assert saved == {
            "schemaVersion": 1,
            "paused": True,
            "reason": "budget_exhausted",
            "pausedAtMs": saved["pausedAtMs"],
        }
        assert saved["pausedAtMs"] > 0
        with session(binary, "guard", state=directory) as c:
            assert c.result("locked_use_begin", begin) == {"outcome": "paused"}
        assert path.read_bytes() == before
        with session(binary, "manual-unlock", state=directory) as c:
            until = time.monotonic() + 4
            while c.result("locked_use_status")["paused"] and time.monotonic() < until:
                time.sleep(0.025)
            assert not path.exists()
            assert c.result("locked_use_begin", begin) == {"outcome": "not_locked"}
        future = b'{"schemaVersion":2,"paused":false,"owner":"future"}'
        path.write_bytes(future)
        with session(binary, "manual-unlock", state=directory) as c:
            assert c.result("locked_use_status")["paused"]
            assert c.result("locked_use_begin", begin) == {"outcome": "paused"}
        assert path.read_bytes() == future
        with session(binary, "manual-unlock", state=directory) as c:
            assert c.result("locked_use_status")["paused"]
            # The current owner replaces the unknown record with a compatible
            # one. Recovery must not require restarting a long-lived helper.
            path.write_bytes(before)
            until = time.monotonic() + 4
            while c.result("locked_use_status")["paused"] and time.monotonic() < until:
                time.sleep(0.025)
            assert not path.exists()
            assert c.result("locked_use_begin", begin) == {"outcome": "not_locked"}
