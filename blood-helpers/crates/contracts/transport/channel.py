"""Interactive test host. Keep one bounded binary frame reader per subprocess."""

from __future__ import annotations

import contextlib
import json
import os
import queue
import struct
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

from equivalence import equivalent

HELLO = {"kind": "hello", "role": "host", "protocolVersion": 1}
GREETING = {"kind": "hello", "role": "supervisor", "protocolVersion": 1}
FIXTURE = Path(__file__).with_name("peer.py").resolve()


def packet(value):
    data = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()
    return struct.pack(">IB", len(data), 1) + data


def environment(root):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR", "LANG", "COMSPEC") if k in os.environ}
    for key in ("TMPDIR", "TMP", "TEMP", "HOME", "USERPROFILE"):
        env[key] = str(root)
    env["PORACODE_BASE_DIR"] = os.environ["PORACODE_BASE_DIR"]
    env.update(W3_TEST_SECRET="never-echo-me", PORACODE_TELEMETRY_ENABLED="0")
    return env


def read_packets(stdout, replies):
    try:
        while header := stdout.read(5):
            n, kind = struct.unpack(">IB", header)
            if kind != 1 or n > 64 * 1024 * 1024 + 65536 + 1024:
                raise ValueError("invalid transport output header")
            payload = stdout.read(n)
            if len(payload) != n:
                raise ValueError("truncated output")
            replies.put((json.loads(payload), payload))
    except (OSError, ValueError, struct.error) as exc:
        replies.put(exc)
    finally:
        replies.put(None)


class Channel:
    def __init__(self, command, root, *, path=None, pass_fds=()):
        self.command = command
        self.mode = command[-1]
        self.root = root
        env = environment(root)
        if path is not None:
            env["PATH"] = str(path)
        self.child = sp.Popen(
            command, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, pass_fds=pass_fds
        )
        self.replies = queue.Queue(maxsize=32)
        self.thread = threading.Thread(target=read_packets, args=(self.child.stdout, self.replies), daemon=True)
        self.thread.start()
        self.raw = []
        self.ready_pid = None

    def send(self, value):
        self.child.stdin.write(packet(value))
        self.child.stdin.flush()

    def recv(self):
        item = self.replies.get(timeout=10)
        if isinstance(item, BaseException):
            raise item
        if not item:
            raise AssertionError(f"{self.command} closed unexpectedly: {self.child.poll()}")
        msg, raw = item
        if b"never-echo-me" in raw:
            raise AssertionError("a credential or malformed input was echoed")
        self.raw.append(raw)
        return msg

    def request(self, action, *, private=False, **kw):
        raw = packet(HELLO)
        for part in (raw[:1], raw[1:4], raw[4:]):
            self.child.stdin.write(part)
            self.child.stdin.flush()
        assert equivalent(self.recv(), GREETING)
        value = {
            "kind": "start",
            "provider": self.mode,
            "command": sys.executable,
            "args": ["-I", "-S", str(FIXTURE), action, str(self.root / "marker")],
            "env": {"SELECTED": "only-this"},
            **kw,
        }
        if os.name == "nt":
            # Windows Python needs its system directory even in isolated mode.
            value["env"]["SystemRoot"] = os.environ["SystemRoot"]
        if not private:
            value.setdefault("cwd", str(self.root))
        self.send(value)

    def start(self, action, **kw):
        self.request(action, **kw)
        ready = self.recv()
        assert ready["kind"] == "ready" and type(ready["pid"]) is int and ready["pid"] > 1, ready
        self.ready_pid = ready["pid"]

    def written(self, seq, value):
        self.send({"kind": "writeJson", "writeId": seq, "data": value})
        assert equivalent(self.recv(), {"kind": "written", "writeId": seq})

    def through_exit(self):
        events = []
        while len(events) < 5000:
            row = self.recv()
            events.append(row)
            if row["kind"] == "exit":
                return events
        raise AssertionError("unexpected number of provider messages")

    def finish(self, status=0):
        result = self.child.wait(timeout=10)
        assert result == status, (result, self.command, self.child.stderr.read(512))
        assert self.replies.get(timeout=2) is None, "unexpected trailing data"
        assert b"never-echo-me" not in self.child.stderr.read()
        if self.ready_pid:
            assert_gone(self.ready_pid)


def assert_gone(pid):
    if type(pid) is not int or pid <= 1:
        raise ValueError(f"invalid fixture pid {pid}")
    if os.name == "nt":
        # A zero signal can terminate a Windows process. Open a wait-only
        # handle and accept ERROR_INVALID_PARAMETER for an already retired PID.
        import _winapi

        try:
            handle = _winapi.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        except OSError as exc:
            if exc.winerror == 87:
                return
            raise
        try:
            if _winapi.WaitForSingleObject(handle, 2000) != 0:
                raise AssertionError(f"unreaped fixture process {pid}")
        finally:
            _winapi.CloseHandle(handle)
        return
    end = time.monotonic() + 2
    while True:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        if time.monotonic() >= end:
            raise AssertionError(f"unreaped fixture process {pid}")
        time.sleep(0.01)


@contextlib.contextmanager
def exchange(command, root, **options):
    peer = Channel(command, root, **options)
    try:
        yield peer
    finally:
        with contextlib.suppress(BrokenPipeError):
            peer.child.stdin.close()
        if peer.child.poll() is None:
            try:
                peer.child.wait(timeout=3)
            except sp.TimeoutExpired:
                peer.child.kill()
                peer.child.wait()
        while peer.thread.is_alive():
            try:
                peer.replies.get(timeout=0.1)
            except queue.Empty:
                peer.thread.join(timeout=1)
                if peer.thread.is_alive():
                    raise RuntimeError("transport reader did not exit")
        peer.child.stdout.close()
        peer.child.stderr.close()
