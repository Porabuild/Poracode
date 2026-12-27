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
