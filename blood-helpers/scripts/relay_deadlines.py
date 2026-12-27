"""Exercise the two release implementations' internal deadline settings."""
import contextlib
import os
import shutil
import subprocess as sp
import tempfile
from pathlib import Path

from lab import EXT, NATIVE, ROOT, RUST, WINDOWS, compact, identical, require


@contextlib.contextmanager
def drivers():
    with tempfile.TemporaryDirectory(prefix="relay-drivers-") as directory:
        base = Path(directory)
        fixtures = ROOT / "scripts/fixtures"
        rs = base / ("rust-deadlines" + EXT)
        bl = base / ("blood-deadlines" + EXT)
        deps = RUST / "deps"
        if not deps.is_dir():
            # Cargo's split build tree stores dependencies under build/NAME/HASH/out.
            deps = base / "deps"
            deps.mkdir()
            for lib in (RUST / "build").glob("*/*/out/*.rlib"):
                try:
                    os.link(lib, deps / lib.name)
                except OSError:
                    shutil.copyfile(lib, deps / lib.name)
        args = ["rustc", "--edition", "2024", "-O", "-Clto=thin", fixtures / "relay_deadlines.rs",
                "--extern", f"poracode_relay={RUST / 'libporacode_relay.rlib'}",
                "-L", f"dependency={deps}", "-o", rs]
        if WINDOWS:
            args.extend(["--target", "x86_64-pc-windows-msvc", "-Ctarget-feature=+crt-static"])
        # Use the pinned toolchain and the same release library as the reference CLI.
        sp.run(args, cwd=NATIVE, check=True)
        for folder in ("common", "relay-server", "crypto"):
            shutil.copytree(ROOT / folder, base / folder)
        (base / "workspace.blood").write_text('Workspace { members: ["common", "crypto", "relay-server"] }\n')
        shutil.copy2(ROOT / "package.lock", base)
        shutil.copy2(fixtures / "relay_deadlines.blood", base / "relay-server/entry.blood")
        env = dict(os.environ, BLOOD_DB=str(base.parent / (base.name + "-db")))
        try:
            sp.run(["blood", "build", "relay_server.main", "-o", bl], env=env, cwd=base, check=True)
            yield rs, bl
        finally:
            shutil.rmtree(env["BLOOD_DB"], ignore_errors=True)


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
        long = host.recv("req")
        sock = server.send(b"GET /s/test/timeout HTTP/1.1\r\n\r\n")
        req = host.recv("req")
        wire = response(sock)
        require(wire.endswith(b"Relay request timed out."), "timeout missing")
        identical("timeout cancellation", req["id"], host.recv("req-cancel")["id"])
        host.json(dict(t="res", id=long["id"], status=204, headers={}, body=""))
        require(response(removal).startswith(b"HTTP/1.1 204 "), "thread removal timed out too soon")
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
