"""Exercise an actual Rust owner with explicit, isolated helper paths."""
from __future__ import annotations

import contextlib
import http.client
import json
import os
import subprocess as sp
from lab import BIN, RUST, executable, identical, line, require, running, sandbox


def get(ready, path):
    conn = http.client.HTTPConnection(ready["host"], ready["port"], timeout=10)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        data = response.read()
        require(response.status == 200, f"HTTP {response.status} for {path}")
        return json.loads(data)
    finally:
        conn.close()


@contextlib.contextmanager
def serve(root, env, slots, extra=(), *, owner_pids=None):
    argv = [executable(RUST, "hostd"), "--serve", "--root", root / "owner",
            "--host", "127.0.0.1", "--port", "0", "--exit-on-stdin-eof", *extra]
    for slot, path in slots.items():
        argv.extend(["--" + slot, path])
    with running(argv, root, env) as child:
        if owner_pids is not None:
            owner_pids.append(child.pid)
        first = line(child.stdout, timeout=45)
        if not first:
            raise RuntimeError(f"hostd startup failed: {child.stderr.read(1800)!r}")
        ready = json.loads(first)
        require(ready["type"] == "ready" and ready["host"] == "127.0.0.1", "invalid ready line")
        identical("health", {"ok": True}, get(ready, "/healthz"))
        metrics = get(ready, "/metrics")
        identical("probed helper metrics", ready["helpers"], metrics["helpers"])
        require(metrics["ownerGeneration"] == ready["ownerGeneration"], "owner mismatch")
        for slot, path in slots.items():
            require(os.path.samefile(path, ready["helpers"][slot]["path"]), "unexpected helper path")
        try:
            yield ready
        finally:
            child.stdin.close()
            child.stdin = None
            _, err = child.communicate(timeout=20)
            require(child.returncode == 0, f"hostd shutdown failed {child.returncode}: {err[:350]!r}")


def check_slot(pair):
    def exercise(binary):
        with sandbox("host") as (root, env):
            slots = {pair.helper: binary}
            with serve(root, env, slots) as ready:
                info = dict(ready["helpers"][pair.helper])
                del info["path"]
            # The second real owner must reacquire the same persisted root.
            with serve(root, env, slots) as next_ready:
                require(next_ready["ownerGeneration"] != ready["ownerGeneration"], "owner generation reused")
                require(next_ready["schemaVersion"] == ready["schemaVersion"], "unexpected migration")
            return info
    pair.compare("hostd.probe-restart", exercise)
