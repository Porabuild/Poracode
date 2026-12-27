"""Exercise the two release implementations' internal deadline settings."""
import contextlib
import shutil
import subprocess as sp
import tempfile
from pathlib import Path

from build import blood, compiler_env, copy_workspace
from lab import EXT, NATIVE, ROOT, RUST, compact, identical, require
from rust_contracts import link_dir, target_flags


@contextlib.contextmanager
def drivers():
    with tempfile.TemporaryDirectory(prefix="relay-drivers-") as directory:
        base = Path(directory)
        fixtures = ROOT / "scripts/fixtures"
        rs = base / ("rust-deadlines" + EXT)
        bl = base / ("blood-deadlines" + EXT)
        deps = link_dir(base)
        args = ["rustc", "--edition", "2024", "-O", "-Clto=thin", fixtures / "relay_deadlines.rs",
                "--extern", f"poracode_relay={RUST / 'libporacode_relay.rlib'}",
                "-L", f"dependency={deps}", "-o", rs]
        sp.run([*args, *target_flags()], cwd=NATIVE, check=True)
        stage = base / "workspace"
        copy_workspace(stage)
        shutil.copyfile(fixtures / "relay_deadlines.blood", stage / "relay-server/entry.blood")
        blood(compiler_env(base / "stores"), "build", "relay_server.main", "--release", "-o", bl, cwd=stage)
        yield rs, bl


def exercise(binary, permanent):
    from verify_relay_server import DEFAULT, relay, response
    variables = {"FIXTURE_BIND_FOREVER": "1"} if permanent else {}
    with relay(binary, **variables) as server:
        old, _ = server.host(serverId="abandoned")
        old.send(8, b"\x03\xe8")
        old.closed()
        host, _ = server.host()
        body = compact({"kind": "delete-worktree-group"})
        removal = server.send(b"POST /s/test/api/threads/t/command HTTP/1.1\r\nContent-Length: " +
                              str(len(body)).encode() + b"\r\n\r\n" + body)
        ordinary = host.recv("req")
        streamed = server.send(b"POST /s/test/api/threads/t/command HTTP/1.1\r\nContent-Length: " +
                               str(len(body)).encode() + b"\r\n\r\n" + body)
        long = host.recv("req")
        # A streamed removal must keep the extended interval through both
        # res-open and res-chunk. Synchronize on the first actual bytes.
        host.json(dict(t="res-open", id=long["id"], status=200, headers={}))
        host.json(dict(t="res-chunk", id=long["id"], body="YQ=="))
        first = bytearray()
        while not first.endswith(b"1\r\na\r\n"):
            block = streamed.recv(4096)
            require(block and len(first) < 65536, "missing removal response prefix")
            first.extend(block)
        sock = server.send(b"GET /s/test/timeout HTTP/1.1\r\n\r\n")
        req = host.recv("req")
        wire = response(sock)
        require(wire.endswith(b"Relay request timed out."), "timeout missing")
        identical("timeout cancellation", req["id"], host.recv("req-cancel")["id"])
        host.json(dict(t="res", id=ordinary["id"], status=204, headers={}, body=""))
        require(response(removal).startswith(b"HTTP/1.1 204 "), "thread removal timed out too soon")
        host.json(dict(t="res-chunk", id=long["id"], body="Yg=="))
        host.json(dict(t="res-end", id=long["id"]))
        identical("streamed thread removal deadline", b"1\r\nb\r\n0\r\n\r\n", response(streamed))
        attempt = server.ws()
        attempt.json(DEFAULT | {"secret": "another"})
        identical("live binding", (1008, "serverId already registered"), attempt.closed())
        retry = server.ws()
        retry.json(DEFAULT | {"serverId": "abandoned", "secret": "another"})
        if permanent:
            binding = retry.closed()
            identical("zero TTL", (1008, "serverId already registered"), binding)
        else:
            binding = retry.recv("registered")["serverId"]
            identical("expired binding", "abandoned", binding)
        pending = server.send(b"GET /s/test/stream HTTP/1.1\r\n\r\n")
        req = host.recv("req")
        host.json(dict(t="res-open", id=req["id"], status=200, headers={}))
        interrupted = response(pending)
        require(interrupted.endswith(b"\r\n\r\n") and b"chunked" in interrupted, "stream deadline")
        identical("cancel timed-out stream", req["id"], host.recv("req-cancel")["id"])
        return binding, wire, interrupted


def check(pair):
    with drivers() as (rust, blood):
        for permanent in (False, True):
            identical("deadline behavior", exercise(rust, permanent), exercise(blood, permanent))
            pair.record("binding-forever" if permanent else "binding-expiry")
