"""Control isolation, capacity and real lease deadlines."""
from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import time
from pathlib import Path

from executor import PROOF, ROOT_ID, encoded, identity, service, uid
from lab import WINDOWS, identical, require
from verify_execd import alive, launch, program, stable_rows, stream, take_inventory


def wait_state(path, state, timeout=7):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        # Use a fresh immutable read to observe durable state even while the
        # service has its exclusive lock. This does not create WAL/SHM files.
        uri = (path / "custody.sqlite3").as_uri() + "?immutable=1"
        with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
            row = db.execute("SELECT state,proof FROM executions WHERE operation_seq=1").fetchone()
        if row and row[0] == state:
            return row[1]
        time.sleep(0.02)
    raise TimeoutError(f"custody never reached {state}")


def lifecycle(pair, root, env):
    def lease(binary):
        folder = root / ("lease-" + binary.parent.name)
        with service(binary, folder, env) as owner:
            first = owner.connect()
            first.open()
            execution, start = launch(first, root, env, "lease")
            stream(first, execution, 4)
            first.send("renew", execution)
            identical("renewed lease", 30000, first.read("renewed")["remainingLeaseMs"])
            first.close()
            begin = time.monotonic()
            while alive(start["pid"]) and time.monotonic() < begin + 39:
                time.sleep(0.1)
            elapsed = time.monotonic() - begin
            require(29 < elapsed < 39 and not alive(start["pid"]), f"incorrect orphan lease lifetime {elapsed:.3f}s")
            require(wait_state(folder, "retired"), "expired but no proof")
            next_peer = owner.connect(incarnation=2)
            records = stable_rows(next_peer.open())
            require(records[0]["state"] == "retired", "orphan did not retire")
            next_peer.shutdown()
            return records
    pair.compare("custody.expiry", lease)

    def deadline(binary):
        folder = root / ("handshake-limit-" + binary.parent.name)
        with service(binary, folder, env) as owner:
            first = owner.connect()
            first.open()
            stalled = []
            for _ in range(15):
                untrusted = owner.connect(accept=False)
                greeting = json.loads(untrusted.wire.read())
                require(greeting["type"] == "server-challenge", "handshake slot missing")
                untrusted.wire.send(b'{"type":')
                stalled.append(untrusted)
            excess = owner.connect(accept=False)
            try:
                excess.wire.read(timeout=3)
                raise AssertionError("connection cap bypassed")
            except (EOFError, ConnectionResetError, BrokenPipeError):
                pass
            identical("authorized owner still served", [], take_inventory(first))
            before = time.monotonic()
            result = None
            try:
                result = json.loads(stalled[0].wire.read(timeout=12))
                require(result["type"] == "connect-reject" and result["reason"] == "protocol", "unexpected timeout")
            except (EOFError, ConnectionResetError, BrokenPipeError):
                pass
            require(time.monotonic() - before > 8, "authentication timed out prematurely")
            identical("stalled peers displaced owner", [], take_inventory(first))
            first.shutdown()
            return result
    pair.compare("custody.handshake-limit", deadline)


def pressure(pair, root, env):
    def exercise(binary):
        folder = root / ("input-budget-" + binary.parent.name)
        with service(binary, folder, env, framing="flag") as owner:
            peer = owner.connect()
            peer.open()
            blocked, _ = launch(peer, root, env, "pressure")
            stream(peer, blocked, 7)
            running, _ = launch(peer, root, env, "echo", seq=2, key="running")
            stream(peer, running, 6)
            data = encoded(b"x" * 65536)
            for seq in range(1, 74):
                peer.send("input", blocked, inputSeq=seq, data=data)
            frame = peer.read("error")
            identical("scoped pressure error", "terminal input budget exhausted", frame["detail"])
            identical("right terminal", blocked["executionGenerationId"], frame["executionGenerationId"])
            peer.until("retired")
            peer.send("input", running, inputSeq=1, data=encoded(b"ok"))
            output = stream(peer, running, 2, 6)
            records = stable_rows(take_inventory(peer))
            require(records[1]["state"] == "running", "pressure crossed terminal boundary")
            peer.send("close", running)
            peer.until("retired")
            peer.shutdown()
            return frame, output, records
    pair.compare("budget.input", exercise)


def stale_inventory(pair, root, env):
    def exercise(binary):
        folder = root / ("stale-v6-" + binary.parent.name)
        marker = root / (binary.parent.name + "-exit")
        with service(binary, folder, env, 6) as owner:
            peer = owner.connect()
            peer.open()
            execution, start = launch(peer, root, env, "trigger", marker)
            stream(peer, execution, 4)
            peer.close()
            next_peer = owner.connect(incarnation=2)
            snapshot = next_peer.barrier["binding"]["snapshotId"]
            marker.touch()
            require(wait_state(folder, "retired"), "lost orphan proof")
            require(not alive(start["pid"]), "trigger still live")
            if WINDOWS:
                with contextlib.suppress(BrokenPipeError, OSError):
                    next_peer.send("inventory-next", snapshotId=snapshot, ordinal=0, afterSeq=0)
                try:
                    value = next_peer.read(timeout=4)
                except (EOFError, ConnectionResetError, BrokenPipeError):
                    value = None
                require(value is None, "stale snapshot accepted")
            else:
                next_peer.send("inventory-next", snapshotId=snapshot, ordinal=0, afterSeq=0)
                value = next_peer.read("inventory-stale")
                identical("invalidated snapshot", snapshot, value.pop("snapshotId"))
            next_peer.close()
            fresh = owner.connect(incarnation=3)
            items = stable_rows(fresh.open())
            require(items[0]["state"] == "retired" and items[0]["proof"] == PROOF, "fresh inventory not recoverable")
            fresh.shutdown()
            return value, items
    pair.compare("recovery.stale", exercise)


def process_overlap(pair, root, env):
    def exercise(binary):
        folder = root / ("reused-" + binary.parent.name)
        with service(binary, folder, env, 5) as owner:
            peer = owner.connect()
            peer.open()
            execution, start = launch(peer, root, env, "echo")
            stream(peer, execution, 6)
            peer.send("close", execution)
            peer.until("retired")
            peer.send("close", execution)
            rows = stable_rows(take_inventory(peer))
            alias = {**execution, "operationId": uid(99), "operationSeq": 2}
            peer.send("close", alias)
            error = peer.read("error")
            require(error["code"] == "protocol", "partial overlap was not fenced")
            owner.wait(1)
            return rows, error
    pair.compare("control.identity-mismatch", exercise)


def wsl_pipe(pair, root, env):
    distro = os.environ.get("PORACODE_TEST_WSL_DISTRO")
    if not WINDOWS:
        return
    require(distro, "set PORACODE_TEST_WSL_DISTRO to a test distribution containing /usr/bin/head")
    data = b"raw\0\r\n\xff\n"
    def exercise(binary):
        folder = root / ("wsl-" + binary.parent.name)
        with service(binary, folder, env, 5) as owner:
            peer = owner.connect()
            peer.open()
            execution = identity()
            command = Path(env.get("SystemRoot", env.get("SYSTEMROOT", "C:\\Windows"))) / "System32/wsl.exe"
            settings = program(root, env, "pipe")
            settings.update(command=str(command), args=["-d", distro, "--exec", "/usr/bin/head", "-c", str(len(data))])
            peer.send("start", execution, mode="pipe", scopeKey="wsl-pipe", **settings)
            peer.read("started")
            peer.send("input", execution, inputSeq=1, data=encoded(data))
            out = stream(peer, execution, len(data))
            identical("raw WSL pipe", data, out)
            frames = peer.until("retired")
            peer.shutdown()
            return out, frames
    pair.compare("pipe.wsl", exercise)


def descriptor_custody(pair, root, env):
    if WINDOWS:
        return
    import fcntl
    import resource
    from lab import running
    from verify_execd import bridge_read, bridge_write, unpack

    # Only an empty file created for this check is passed to the executor.
    # An unrelated descriptor must never reach the provider child.
    def exercise(binary):
        with running([binary, "--pty"], root, env, pass_fds=(extra,)) as child:
            settings = program(root, env, "unused")
            settings["args"] = ["-S", "-c",
                "import errno,os\n"
                f"try: print('open' if os.fstat({extra}).st_ino == {os.fstat(extra).st_ino} else 'other')\n"
                "except OSError as exc:\n"
                "    if exc.errno != errno.EBADF: raise\n"
                "    print('closed')"]
            bridge_write(child, settings)
            bridge_readiness = bridge_read(child)
            identical("descriptor fixture ready", "started", bridge_readiness["type"])
            data = bytearray()
            while True:
                frame = bridge_read(child)
                if frame["type"] == "exit":
                    identical("descriptor fixture exit", 0, frame["exitCode"])
                    break
                identical("descriptor event", "data", frame["type"])
                data.extend(unpack(frame["data"]))
            require(child.wait(timeout=5) == 0 and not child.stderr.read(), "descriptor fixture failed")
            return bytes(data).strip()

    soft, _ = resource.getrlimit(resource.RLIMIT_NOFILE)
    with (root / "empty-descriptor").open("xb") as file:
        for floor in (32, 65536):
            if soft != resource.RLIM_INFINITY and floor >= soft:
                print(f"descriptor {floor} unavailable at this process limit ({soft})")
                continue
            extra = fcntl.fcntl(file, fcntl.F_DUPFD, floor)
            try:
                if floor == 32:
                    identical("ordinary inherited descriptor", b"closed",
                              pair.compare("posix.descriptors", exercise))
                else:
                    # Rust's fallback caps the close loop at 65536. This is
                    # an additional hardening assertion outside parity totals.
                    observed = exercise(pair.rust)
                    require(observed in (b"open", b"closed"), "unexpected reference descriptor state")
                    identical("high descriptor leaked", b"closed", exercise(pair.blood))
                    print(f"descriptor {extra}: Rust {observed.decode()}, Blood closed")
            finally:
                os.close(extra)


def platforms(pair, root, env):
    from lab import SYSTEM, running
    from executor_store import database, seed, seed_records
    import sys
    if WINDOWS:
        def alias(binary):
            folder = root / ("aliases-" + binary.parent.name)
            with service(binary, folder, env) as owner:
                peer = owner.connect()
                peer.open()
                ids = identity()
                spec = program(root, env, "alias")
                spec["env"].update(bh_alias="later", BH_ALIAS="first")
                peer.send("start", ids, mode="pipe", scopeKey="case", **spec)
                peer.read("started")
                data = stream(peer, ids, 5)
                identical("ordinal Windows environment selection", b"first", data)
                peer.until("retired")
                peer.shutdown()
                return data
        pair.compare("windows.environment", alias)
    else:
        def process_groups(binary):
            folder = root / ("groups-" + binary.parent.name)
            with service(binary, folder, env) as owner:
                peer = owner.connect()
                peer.open()
                ids, started = launch(peer, root, env, "groups", transport="pty")
                pid = int(stream(peer, ids, 10))
                require(os.getsid(pid) == started["pid"] and os.getpgid(pid) != started["pid"],
                        "missing separate process group")
                start = time.monotonic()
                peer.send("close", ids)
                peer.until("retired", timeout=6)
                elapsed = time.monotonic() - start
                if SYSTEM == "darwin":
                    require(elapsed >= 1.7, "retired before the separate job ended")
                if SYSTEM == "linux":
                    require(elapsed < 1.7, "session member was not signalled")
                records = stable_rows(take_inventory(peer))
                peer.shutdown()
                return records
        pair.compare("posix.groups", process_groups)

    def prior_boot(binary):
        folder = root / ("previous-" + binary.parent.name)
        seed(binary, folder, env)
        seed_records(folder, 1)
        with running([sys.executable, "-c", "import time; time.sleep(20)"], root, env) as foreign:
            with database(folder) as db:
                same = db.execute("SELECT session_id FROM instances LIMIT 1").fetchone()[0]
                job = ("Local\\poracode-execd-" + ROOT_ID + "-" + uid(3)) if WINDOWS else f"pgid:{foreign.pid}"
                db.execute("UPDATE executions SET job_name=?,pid=?,creation_ticks='1',session_id=?,"
                           "state='running',proof=0", (job, foreign.pid, same))
            with service(binary, folder, env, create=False) as owner:
                client = owner.connect(epoch=2)
                rows = stable_rows(client.open())
                require(foreign.poll() is None, "foreign PID was signalled")
                identical("same boot evidence", "retired" if WINDOWS else "unresolved", rows[0]["state"])
                client.shutdown()
            with database(folder) as db:
                previous = ("f" * 32 + ":0:0") if WINDOWS else "posix:" + uid(700) + ":0"
                db.execute("UPDATE executions SET session_id=?,state='running',proof=0", (previous,))
            with service(binary, folder, env, create=False) as owner:
                client = owner.connect(epoch=3)
                after = stable_rows(client.open())
                require(foreign.poll() is None and after[0]["proof"] == PROOF, "bad reboot evidence")
                client.shutdown()
            return rows, after
    pair.compare("custody.reconciliation", prior_boot)
