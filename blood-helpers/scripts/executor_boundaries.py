"""Deterministic executor boundaries that require a live, independent peer."""
from __future__ import annotations

import json
import time

from executor import PROOF, Service, encoded, identity, local_endpoint, provision, service, uid
from lab import WINDOWS, alive, compact, identical, line, require, running, write_all
from verify_execd import bridge_read, launch, program, stable_rows, stream


def split_bootstrap(pair, root, env):
    def send(child, body):
        raw = compact(body).ljust(70000) + b"\n"
        write_all(child.stdin, raw[:8])
        # Permit a stalled inter-write read, then force a second boundary
        # even if the child has not yet been scheduled.
        time.sleep(0.1)
        write_all(child.stdin, raw[8:])

    def daemon(binary):
        folder = root / ("split-" + binary.parent.name)
        with local_endpoint() as short, running([binary, "--serve", folder], root, env) as child:
            cfg = provision(short, 6)
            send(child, cfg)
            child.stdin.close()
            child.stdin = None
            ready = json.loads(line(child.stdout))
            identical("fragmented provisioning", "service-ready", ready["type"])
            owner = Service(child, cfg, ready, False)
            try:
                peer = owner.connect()
                rows = peer.open()
                peer.shutdown()
                return rows, child.returncode
            finally:
                owner.close()
    pair.compare("provision.split", daemon)

    def pty(binary):
        with running([binary, "--pty"], root, env) as child:
            send(child, program(root, env, "once", "54657374"))
            start = bridge_read(child)
            require(start["type"] == "started" and start["pid"] > 0, "fragmented PTY program")
            while True:
                result = bridge_read(child)
                if result["type"] == "exit":
                    break
                identical("PTY data", "data", result["type"])
            identical("fragmented PTY exit", 0, child.wait(timeout=10))
            return result
    pair.compare("pty.split", pty)


def split_scalars(pair, root, env):
    def exercise(binary):
        folder = root / ("scalars-" + binary.parent.name)
        with service(binary, folder, env, version=6) as owner:
            peer = owner.connect()
            peer.open()
            execution, _ = launch(peer, root, env, "echo")
            data = stream(peer, execution, 6)
            for seq, payload in enumerate([b"a\xf0\x9f", b"\x98\x80caf\xc3", b"\xa9"], 1):
                peer.send("input", execution, inputSeq=seq, data=encoded(payload))
                received = stream(peer, execution, len(payload), len(data))
                identical("exact split payload", payload, received)
                data += received
            identical("complete text", "ready.a😀café", data.decode())
            peer.send("output-ack", execution, committedHighWaterByte=10)
            peer.send("input", execution, inputSeq=4, data=encoded(b"FINISH"))
            frames = peer.until("retired")
            peer.send("collect-final", execution, committedHighWaterByte=0)
            identical("acknowledged into an emoji", data[10:], stream(peer, execution, len(data) - 10, 10))
            peer.send("output-ack", execution, committedHighWaterByte=len(data))
            peer.shutdown()
            return data, frames
    pair.compare("terminal.split-scalars", exercise)


def orphan_retirement(pair, root, env):
    def exercise(binary):
        folder = root / ("orphan-event-" + binary.parent.name)
        trigger = folder / "exit-now"
        with service(binary, folder, env, version=6, framing="flag") as owner:
            first = owner.connect()
            first.open()
            execution, start = launch(first, root, env, "trigger", trigger)
            identical("initial output", b"live", stream(first, execution, 4))
            first.close()
            following = owner.connect(incarnation=2)
            records = following.open()
            identical("orphaned while active", "orphaned", records[0]["state"])
            trigger.touch()
            event = following.read("orphan-retired")
            require(not alive(start["pid"]), "retirement before orphan exit")
            identical("orphan evidence", PROOF, event["proof"])
            for key, value in execution.items():
                identical("retiring execution " + key, value, event[key])
            following.send("collect-final", execution, committedHighWaterByte=0)
            identical("orphan output", b"live", stream(following, execution, 4))
            following.send("output-ack", execution, committedHighWaterByte=4)
            following.shutdown()
            return event
    pair.compare("recovery.orphan-retired", exercise)


def windows(pair, root, env):
    if not WINDOWS:
        return

    # These decisions are internal to the Windows job tracker. Compare the
    # native unit tests against the same assertions in the C adapter fixture.
    def job_proof(binary):
        import subprocess as sp
        from hardening import custody_faults
        from lab import NATIVE, RUST

        if binary == pair.blood:
            custody_faults()
            return
        tests = ["system_process_creation_time_matches_current_process",
                 "close_and_verify_absent_proves_retirement_when_job_capture_missed_child",
                 "job_completion_distinguishes_pending_proven_and_capture_mismatch",
                 "root_pid_creation_and_absent_job_fail_closed_on_missing_or_unverifiable"]
        output = sp.check_output(["cargo", "test", "--locked", "--profile", RUST.name, "--target",
                                  "x86_64-pc-windows-msvc", "-p", "poracode-execd", "--bin",
                                  "poracode-execd", "--", "--test-threads=2", *tests],
                                 cwd=NATIVE, text=True, timeout=180)
        for test in tests:
            require("::" + test + " ... ok" in output, "missing job proof: " + test)
    pair.compare("windows.job-proof", job_proof)

    def reused_pid(binary):
        """One live job member and a different process holding the recorded PID."""
        import ctypes as c
        from ctypes import wintypes as w
        import sys
        import uuid
        from executor import ROOT_ID
        from executor_store import database, seed, seed_records

        folder = root / ("reuse-" + binary.parent.name)
        seed(binary, folder, env)
        seed_records(folder, 1)
        generation = str(uuid.uuid4())
        name = "Local\\poracode-execd-" + ROOT_ID + "-" + generation
        kernel = c.WinDLL("kernel32", use_last_error=True)
        kernel.CreateJobObjectW.argtypes = (w.LPVOID, w.LPCWSTR)
        kernel.CreateJobObjectW.restype = w.HANDLE
        kernel.AssignProcessToJobObject.argtypes = (w.HANDLE, w.HANDLE)
        kernel.CloseHandle.argtypes = (w.HANDLE,)
        child = [sys.executable, "-c", "import time; time.sleep(60)"]
        with running(child, root, env) as foreign, running(child, root, env) as member:
            c.set_last_error(0)
            job = kernel.CreateJobObjectW(None, name)
            if not job:
                raise c.WinError(c.get_last_error())
            try:
                require(c.get_last_error() != 183, "fixture job already exists")
                if not kernel.AssignProcessToJobObject(job, int(member._handle)):
                    raise c.WinError(c.get_last_error())
                with database(folder) as db:
                    db.execute("UPDATE executions SET generation_id=?,operation_id=?,job_name=?,pid=?,"
                               "creation_ticks='1',session_id=(SELECT session_id FROM instances LIMIT 1),"
                               "state='running',proof=0", (generation, generation, name, foreign.pid))
                with service(binary, folder, env, create=False) as owner:
                    peer = owner.connect(epoch=2)
                    row, = stable_rows(peer.open())
                    require(row["state"] == "retired" and member.poll() is not None, "job member survived")
                    require(foreign.poll() is None, "unrelated PID was signalled")
                    peer.shutdown()
                    return row["proof"]
            finally:
                kernel.CloseHandle(job)
    pair.compare("windows.reused-pid", reused_pid)

    def before_open(binary):
        folder = root / ("preopen-" + binary.parent.name)
        with service(binary, folder, env, version=6) as owner:
            peer = owner.connect()
            peer.shutdown()
            return owner.child.returncode
    pair.compare("windows.preopen-shutdown", before_open)

    def failed_launch(binary):
        folder = root / ("no-launch-" + binary.parent.name)
        with service(binary, folder, env, version=6) as owner:
            peer = owner.connect()
            peer.open()
            settings = program(root, env, "once", "41")
            settings["command"] = str(root / "absent-fixture.exe")
            peer.send("start", identity(), mode="pipe", scopeKey="missing", **settings)
            error = peer.read("error")
            identical("failed launch", "launch", error["code"])
            event = peer.read("retired")
            identical("empty job proof", PROOF, event["proof"])
            peer.close()
            second = owner.connect(incarnation=2)
            rows = stable_rows(second.open())
            identical("no output on failed launch", "acknowledged", rows[0]["outputDisposition"])
            second.shutdown()
            return error, event, rows
    pair.compare("windows.failed-launch", failed_launch)

    def orphan_gap(binary):
        folder = root / ("osc-gap-" + binary.parent.name)
        trigger = folder / "send-gap"
        ready = folder / "gap-sent"
        with service(binary, folder, env, version=6) as owner:
            first = owner.connect()
            first.open()
            execution, start = launch(first, root, env, "gap", trigger, ready)
            prefix = b"\x1b]2;prior"
            identical("partial OSC", prefix, stream(first, execution, len(prefix)))
            first.close()
            second = owner.connect(incarnation=2)
            identical("wait for ownership barrier", "orphaned", second.open()[0]["state"])
            trigger.touch()
            until = time.monotonic() + 8
            while not ready.exists() and time.monotonic() < until:
                time.sleep(0.01)
            require(ready.exists(), "orphan did not write")
            # A control round trip after the orphan writes lets the owner
            # consume the gap before readoption. Assert the exact snapshot.
            second.send("renew", execution)
            identical("orphan lease", "control", second.read("error")["code"])
            attempt = dict(operationId=uid(50), operationSeq=2, executionGenerationId=execution["executionGenerationId"],
                           streamGenerationId=uid(51), leaseId=execution["leaseId"])
            second.send("readopt", attempt, executorInstanceId=owner.cfg["executorInstanceId"],
                        executorStoreId=owner.ready["executorStoreId"], pid=start["pid"], creationTicks=start["creationTicks"],
                        incarnation=2, newLeaseId=uid(52), committedHighWaterByte=len(prefix),
                        preservedStreamGenerationId=execution["streamGenerationId"])
            reply = second.read("readopted")
            identical("replay includes orphan bytes", len(prefix) + 4, reply["retainedToByte"])
            live = {**execution, "leaseId": uid(52), "streamGenerationId": reply["streamGenerationId"]}
            second.send("input", live, inputSeq=1, data=encoded(b"x"))
            data = stream(second, live, 11, len(prefix))
            identical("no OSC joined across replay", b"-gap-after\x07", data)
            second.send("input", live, inputSeq=2, data=encoded(b"x"))
            second.until("retired")
            second.shutdown()
            return data, reply
    pair.compare("windows.orphan-gap", orphan_gap)


def reconcile(pair, root, env):
    """A stale lease identifies a live generation but cannot authorize retirement."""
    def exercise(binary):
        folder = root / ("reconcile-" + binary.parent.name)
        with service(binary, folder, env, version=6) as owner:
            first = owner.connect()
            first.open()
            execution, start = launch(first, root, env, "trigger", folder / "exit-now")
            identical("running child", b"live", stream(first, execution, 4))
            request = {k: v for k, v in execution.items() if k != "streamGenerationId"}
            stale = dict(request, leaseId=uid(90))
            replies = []

            def unresolved(peer, kind, fields, state):
                peer.send(kind, fields)
                reply = peer.read("reconcile-unresolved")
                identical(kind + " state", state, reply["state"])
                for key, value in fields.items():
                    identical(kind + " " + key, value, reply[key])
                replies.append(reply)

            for kind in ("retire-orphan", "reconcile-scope"):
                unresolved(first, kind, stale, "running")
                unresolved(first, kind, request, "running")
            require(alive(start["pid"]), "owned execution terminated before disconnect")
            first.close()
            second = owner.connect(incarnation=2)
            identical("disconnect", "orphaned", second.open()[0]["state"])
            for kind in ("retire-orphan", "reconcile-scope"):
                unresolved(second, kind, stale, "orphaned")
            unresolved(second, "reconcile-scope", request, "orphaned")
            require(alive(start["pid"]), "stale request retired the live child")
            second.send("retire-orphan", request)
            retired = second.read("orphan-retired")
            identical("retire-orphan proof", PROOF, retired["proof"])
            require(not alive(start["pid"]), "live child after retirement proof")
            replies.append(retired)
            unresolved(second, "reconcile-scope", stale, "missing")
            # Lookup is case-insensitive, but the reply must echo the request.
            mixed = dict(request, leaseId=request["leaseId"].upper())
            require(mixed != request, "fixture lease must contain hex letters")
            second.send("reconcile-scope", mixed)
            proof = second.read("orphan-retired")
            identical("stored proof", PROOF, proof["proof"])
            identical("reconciliation lease casing", mixed["leaseId"], proof["leaseId"])
            replies.append(proof)
            second.shutdown()
            return replies
    pair.compare("recovery.reconcile", exercise)


def closed_reconcile(pair, root, env):
    for kind in ("retire-orphan", "reconcile-scope"):
        for version in (5, 6):
            def exercise(binary):
                folder = root / f"{kind}-{version}-{binary.parent.name}"
                with service(binary, folder, env, version=version) as owner:
                    peer = owner.connect()
                    peer.open()
                    fields = identity()
                    if version == 5:
                        del fields["streamGenerationId"]
                    # v5 has no such request. v6 forbids the extra stream ID.
                    peer.send(kind, fields)
                    if version == 5 or WINDOWS:
                        reply = peer.read("error")
                        identical("closed request", "protocol", reply["code"])
                        owner.wait(1)
                        return reply
                    try:
                        peer.read()
                    except (EOFError, ConnectionResetError, BrokenPipeError):
                        peer.close()
                    else:
                        raise AssertionError("invalid reconciliation frame kept its connection")
                    next_peer = owner.connect(incarnation=2)
                    identical("rejected control changed inventory", [], next_peer.open())
                    next_peer.shutdown()
            pair.compare("recovery.reconcile-closed", exercise)
