"""Differential executor workflows with real children and disposable databases."""
from __future__ import annotations

import hashlib
import io
import json
import subprocess as sp
import sys
import time

import hostd
from executor import (AUTH_ID, MAX, MIGRATION, PROOF, encoded, identity, local_endpoint,
                      provision, service, uid, unpack)
from lab import ROOT, WINDOWS, alive, compact, identical, line, require, running, sandbox, write_all

FIXTURE = str(ROOT / "scripts/fixtures/execd_child.py")


def program(root, env, mode, *args):
    return dict(command=sys.executable, args=[FIXTURE, mode, *map(str, args)], cwd=str(root),
                env={**env, "PYTHONUTF8": "1"}, cols=80, rows=24)


def launch(peer, root, env, mode, *args, seq=1, key="scope", transport="pipe", **opts):
    execution = identity(seq)
    settings = {**program(root, env, mode, *args), **opts}
    peer.send("start", execution, mode=transport, scopeKey=key, **settings)
    result = peer.read("started")
    for field, value in execution.items():
        identical("launch identity", value, result[field])
    require(result["outputByteCursor"] == 0 and result["cols"] == settings["cols"] and
            result["rows"] == settings["rows"] and result["pid"] > 0 and int(result["creationTicks"]) > 0,
            "incomplete launch evidence")
    return execution, result


def stream(peer, execution, size, offset=0, ack=False):
    data = bytearray()
    while len(data) < size:
        frame = peer.read("output")
        identical("stream generation", execution["executionGenerationId"], frame["executionGenerationId"])
        identical("stream start", offset + len(data), frame["fromByte"])
        data.extend(unpack(frame["data"]))
        identical("stream end", offset + len(data), frame["toByte"])
        if ack:
            peer.send("output-ack", execution, committedHighWaterByte=offset + len(data))
    identical("output length", size, len(data))
    return bytes(data)


def take_inventory(peer):
    peer.send("inventory")
    return peer.read("inventory")["items"]


def stable_rows(rows):
    out = []
    for row in rows:
        rec = row.copy()
        if rec.get("pid") is not None:
            require(rec.pop("pid") > 0 and int(rec.pop("creationTicks")) > 0, "missing process evidence")
            if not WINDOWS:
                require(rec["jobName"].startswith("pgid:"), "missing process group")
                rec["jobName"] = "pgid"
        if rec.get("remainingLeaseMs") is not None:
            require(0 < rec.pop("remainingLeaseMs") <= 30000, "invalid lease")
        if rec["state"] == "retired":
            identical("retirement proof", PROOF, rec["proof"])
        out.append(rec)
    return out


def cli(pair, root, env):
    for flags in [[], ["--hello-v6"], ["--hello", "--binary-framing"], ["--hello-v6", "--binary-framing"],
                  ["--binary-framing", "--hello", "--binary-framing"], ["--hello", "extra"],
                  ["--serve"], ["--unknown"], ["--pty", "extra"], ["--binary-framing"]]:
        def exercise(binary):
            result = sp.run([binary, *flags], input=b"", env=env, cwd=root, capture_output=True, timeout=8)
            return result.returncode, result.stdout, result.stderr
        code, stdout, err = pair.compare("cli", exercise)
        if code == 0:
            hello = json.loads(stdout)
            version = 6 if "--hello-v6" in flags else 5
            require(hello["protocolVersion"] == version and hello["helperVersion"] == "0.5.0", "version drift")
            require(("executor-inventory-pages-v1" in hello["capabilities"]) == (version == 6), "wrong v6 advertisement")
            require(("orphan-reconcile-v1" in hello["capabilities"]) == (version == 6), "wrong orphan capability")
            if version == 6:
                if pair.inventory_identity is not None:
                    identical("inventory handshake with binary framing", pair.inventory_identity, hello)
                pair.inventory_identity = hello
            elif pair.identity:
                identical("v5 handshake with binary framing", pair.identity, hello)
        else:
            require(err.startswith(b"executor: invalid arguments") and not stdout, "invalid CLI accepted")

    with local_endpoint() as short:
        valid = provision(short)
        invalid = [b"", b"\n", b"\xff\n", compact(valid), b"x" * MAX + b"\n",
                   b'{"rootId":"x",' + compact(valid)[1:] + b"\n"]
        for key, values in {"protocolVersion": [2, 4, 6, 7, 5.0, "5", False], "storeMode": ["reset", "", 0],
                            "controlKey": ["ab" * 31, "A0" * 32, "gh" * 32, None],
                            "rootId": ["bad", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "0" * 32],
                            "pipeEndpoint": ["relative.sock", "\\\\.\\pipe\\wrong", "/tmp/bad", "x\0.sock"],
                            "migrationId": [MIGRATION], "extra": ["oops"]}.items():
            invalid.extend(compact({**valid, key: value}) + b"\n" for value in values)
        for migration in ["", MIGRATION.upper(), "x", None]:
            invalid.append(compact({**valid, "protocolVersion": 6, "migrationId": migration}) + b"\n")
        for raw in invalid:
            def attempt(binary):
                p = sp.run([binary, "--serve", root / "forbidden"], input=raw,
                           capture_output=True, env=env, cwd=root, timeout=10)
                require(not (root / "forbidden").exists(), "invalid bootstrap changed the filesystem")
                return p.returncode, p.stdout, p.stderr
            result = pair.compare("provision.invalid", attempt)
            require(result[0] == 1 and not result[1] and result[2].startswith(b"executor: invalid provisioning"),
                    "bad provisioning accepted")


def auth(pair, root, env):
    for version, framing in [(5, "ndjson"), (5, "flag"), (6, "env")]:
        def exercise(binary):
            directory = root / f"handshake-{binary.parent.name}-{version}-{framing}"
            with service(binary, directory, env, version, framing=framing) as owner:
                first = owner.connect(chunks=True)
                identical("empty initial inventory", [], first.open(repeat=True))
                nonce = "1a" * 24
                reasons = []
                for opts in [dict(bad_key=True), dict(overrides={"protocolVersion": 1}),
                             dict(overrides={"extra": True}), dict(incarnation=1),
                             dict(authority=uid(90)), dict(bad_key=True, nonce=nonce), dict(nonce=nonce)]:
                    item = owner.connect(incarnation=opts.pop("incarnation", 2),
                                         authority=opts.pop("authority", AUTH_ID), accept=False)
                    reasons.append(item.authenticate(**opts))
                    item.close()
                identical("rejected authority offers",
                          ["authentication", "protocol", "protocol", "stale-incarnation",
                           "stale-epoch", "authentication", "authentication"], reasons)
                if version == 5:
                    identical("valid owner survived failed authentication", [], take_inventory(first))
                second = owner.connect(incarnation=2)
                second.open(repeat=True)
                first.close()
                third = owner.connect(epoch=2, authority=uid(92), incarnation=1)
                third.open(repeat=True)
                second.close()
                old = owner.connect(epoch=1, incarnation=4, accept=False)
                identical("prior epoch", "stale-epoch", old.authenticate())
                old.close()
                third.shutdown()
                return reasons, owner.ready["capabilities"], owner.child.stderr.read()
        pair.compare(f"auth.v{version}.{framing}", exercise)


def pipe_modes(pair, root, env):
    data = bytes(range(256)) * 255 + b"\0\xffline\r\n"
    for version, framing, mode in [(5, "ndjson", "pipe"), (5, "flag", "pipe-merged"), (6, "env", "pipe")]:
        def exercise(binary):
            folder = root / f"pipe-{binary.parent.name}-{version}-{mode}"
            with service(binary, folder, env, version, framing=framing) as owner:
                peer = owner.connect()
                peer.open()
                execution, start = launch(peer, root, env, "pipe", len(data), transport=mode)
                prefix = stream(peer, execution, 6)
                peer.send("renew", execution)
                renewal = peer.read("renewed")
                identical("lease duration", 30000, renewal["remainingLeaseMs"])
                peer.send("input", execution, inputSeq=1, data=encoded(data))
                expected = (b"private-stderr" if mode == "pipe-merged" else b"") + data
                out = stream(peer, execution, len(expected), len(prefix))
                identical("byte-transparent pipe", expected, out)
                end = peer.read("exited")
                identical("exit status", 19, end["exitCode"])
                retirement = peer.read("retired")
                require(not alive(start["pid"]), "retirement before process exit")
                if version == 6:
                    identical("retirement proof", PROOF, retirement["proof"])
                peer.send("collect-final", execution, committedHighWaterByte=9)
                replay = stream(peer, execution, len(out) - 3, 9)
                identical("final writeback", out[3:], replay)
                peer.send("output-ack", execution, committedHighWaterByte=len(out) + len(prefix))
                rows = stable_rows(take_inventory(peer)) if version == 5 else []
                peer.shutdown()
                return prefix, out, end, retirement, renewal, rows
        pair.compare(f"pipe.v{version}.{mode}", exercise)

    def tail(binary):
        folder = root / f"tail-{binary.parent.name}"
        with service(binary, folder, env, framing="flag") as owner:
            peer = owner.connect()
            peer.open()
            execution, start = launch(peer, root, env, "tail", transport="pipe-tail")
            identical("stdout separate", b"one.", stream(peer, execution, 4))
            time.sleep(0.05)
            output = []
            for seq in range(1, 5):
                if seq == 3:
                    peer.send("input", execution, inputSeq=1, data=encoded(b"x"))
                    identical("stdout after take", b"two.", stream(peer, execution, 4, 4))
                    time.sleep(0.05)
                peer.send("stderr-take", execution, takeId=seq)
                value = peer.read("stderr")
                identical("take id", seq, value["takeId"])
                output.append(unpack(value["data"]))
            require(len(output[0]) == 4096 and output[0].endswith(b"END") and output[1:] == [b"", b"two", b""],
                    "stderr tail did not forget its bytes")
            peer.send("input", execution, inputSeq=2, data=encoded(b"x"))
            peer.until("retired")
            peer.shutdown()
            require(not alive(start["pid"]), "stderr worker process survived")
        for path in folder.glob("*"):
            if path.is_file():
                require(b"PRIVATE_TEST_MARKER" not in path.read_bytes(), "stderr persisted to disk")
        return output
    pair.compare("pipe.tail", tail)


def bridge_write(child, value):
    write_all(child.stdin, compact(value) + b"\n")


def bridge_read(child):
    raw = line(child.stdout)
    if not raw:
        raise AssertionError(f"PTY closed: {child.poll()}, {child.stderr.read(180)!r}")
    require(raw.endswith(b"\n"), "truncated bridge frame")
    return json.loads(raw)


def bridge_until(child, marker):
    text = bytearray()
    while marker not in text:
        frame = bridge_read(child)
        require(frame["type"] == "data", f"missing PTY output before {frame}")
        text.extend(unpack(frame["data"]))
        require(len(text) < MAX, "PTY runaway")
    return bytes(text)


def bridge(pair, root, env):
    for raw in [b"", b"\n", b"\xff\n", b"[]\n", b'{"command":1}\n', b'{"command":"a\\u0000b"}\n']:
        def reject(binary):
            result = sp.run([binary, "--pty"], input=raw, env=env, cwd=root, capture_output=True, timeout=6)
            return result.returncode, result.stdout, result.stderr
        identical("invalid PTY bootstrap", (1, b"", b""), pair.compare("pty.invalid", reject))

    for finish in ["eof", "signal", "ctrl-c", "natural"]:
        def exercise(binary):
            with running([binary, "--pty"], root, env) as child:
                child.stdout = io.BufferedReader(child.stdout, buffer_size=65536)
                bridge_write(child, program(root, env, "pty"))
                start = bridge_read(child)
                require(start["type"] == "started" and start["pid"] > 0, "missing PTY pid")
                bridge_until(child, b"pty-online")
                child.stdin.write(b"\n{invalid\n")
                bridge_write(child, {"type": "input", "data": "!"})
                bridge_write(child, {"type": "resize", "cols": 112, "rows": 36})
                mark = b"live-custody-42"
                digest = hashlib.sha256(mark).hexdigest().encode()
                bridge_write(child, {"type": "input", "data": encoded(mark + b"\r")})
                output = bridge_until(child, b"pty-ack")
                require(b"112/36/" in output and digest in output, f"PTY checksum or size: {output[:220]!r}")
                if finish == "ctrl-c":
                    bridge_write(child, {"type": "input", "data": encoded(b"\x03")})
                    bridge_until(child, b"caught-int")
                elif finish == "signal":
                    bridge_write(child, {"type": "kill", "signal": "SIGKILL"})
                elif finish == "eof":
                    child.stdin.close()
                    child.stdin = None
                else:
                    bridge_write(child, {"type": "input", "data": encoded(b"exit\r")})
                frame = bridge_read(child)
                while frame["type"] == "data":
                    frame = bridge_read(child)
                require(frame["type"] == "exit" and child.wait(timeout=6) == 0, "bridge failed")
                require(not alive(start["pid"]), "PTY child outlived its owner")
                return digest, frame, child.stderr.read()
        _, result, _ = pair.compare("pty." + finish, exercise)
        if finish in ("ctrl-c", "natural"):
            identical("exit code", 22 if finish == "ctrl-c" else 23, result["exitCode"])
        elif not WINDOWS:
            identical("termination signal", 9 if finish == "signal" else 1, result["signal"])


def detached_bridge(pair, root, env):
    def exercise(binary):
        with running([binary, "--pty"], root, env) as child:
            bridge_write(child, program(root, env, "pty"))
            start = bridge_read(child)
            identical("PTY start", "started", start["type"])
            bridge_until(child, b"pty-online")
            child.stdout.close()
            # Trigger a write after the reader disappeared. stdin remains
            # open, so the bridge must discover the failed output on its own.
            bridge_write(child, {"type": "input", "data": encoded(b"ping\r")})
            require(child.wait(timeout=6) != 0, "disconnected PTY reported success")
            # Windows ends a killed process after the call that kills it. The Rust helper exits
            # without waiting, and its child was still there for up to 3 ms in 12 of 257 runs.
            deadline = time.monotonic() + (1 if WINDOWS else 0)
            while alive(start["pid"]) and time.monotonic() < deadline:
                time.sleep(0.002)
            require(not alive(start["pid"]), "PTY child outlived disconnected output")
            return child.returncode, child.stderr.read()
    pair.compare("pty.detached", exercise)


def benchmark(binary, root, env):
    if WINDOWS:
        raise RuntimeError("raw bytes benchmark requires a POSIX PTY")
    expected = hashlib.sha256(bytes(range(256)) * (256 * 176)).digest()
    n = 0
    digest = hashlib.sha256()
    with running([binary, "--pty"], root, env) as child:
        child.stdout = io.BufferedReader(child.stdout, buffer_size=65536)
        bridge_write(child, program(root, env, "throughput"))
        hello = bridge_read(child)
        require(hello["type"] == "started", "benchmark child not running")
        started = time.perf_counter_ns()
        for raw in child.stdout:
            frame = json.loads(raw)
            if frame["type"] == "exit":
                require(frame["exitCode"] == 0, "bad benchmark exit")
                break
            block = unpack(frame["data"])
            digest.update(block)
            n += len(block)
        elapsed = (time.perf_counter_ns() - started) / 1e9
        require(child.wait(timeout=8) == 0 and digest.digest() == expected, "PTY checksum mismatch")
    return "pty_mib_per_s", (n / 1048576) / elapsed


def adoption(pair, root, env):
    for version, keep in [(5, True), (5, False), (6, True), (6, False)]:
        def exercise(binary):
            folder = root / f"adopt-{binary.parent.name}-{version}-{keep}"
            with service(binary, folder, env, version, framing="flag") as owner:
                initial = owner.connect()
                initial.open()
                execution, start = launch(initial, root, env, "echo")
                observed = stream(initial, execution, 6)
                initial.send("input", execution, inputSeq=1, data=encoded(b"before"))
                observed += stream(initial, execution, 6, 6)
                initial.send("output-ack", execution, committedHighWaterByte=4)
                initial.send("output-ack", execution, committedHighWaterByte=2)
                initial.send("renew", execution)
                initial.read("renewed")
                initial.close()
                next_peer = owner.connect(incarnation=2)
                inventory = next_peer.open()
                require(inventory[0]["state"] == "orphaned", "disconnect not reflected in inventory")
                attempted = dict(operationId=uid(50), operationSeq=2, executionGenerationId=execution["executionGenerationId"],
                                 streamGenerationId=uid(51), leaseId=execution["leaseId"])
                params = dict(executorInstanceId=owner.cfg["executorInstanceId"],
                              executorStoreId=owner.ready["executorStoreId"], pid=start["pid"],
                              creationTicks=start["creationTicks"], incarnation=2, newLeaseId=uid(52),
                              committedHighWaterByte=7 if keep else 1,
                              preservedStreamGenerationId=execution["streamGenerationId"])
                next_peer.send("readopt", attempted, **{**params, "creationTicks": "1"})
                denied = next_peer.read("error")
                identical("wrong process identity refused", "control", denied["code"])
                next_peer.send("readopt", attempted, **params)
                accepted = next_peer.read("readopted")
                identical("continuity", "preserved" if keep else "replaced", accepted["continuity"])
                require(accepted["highestInputSeq"] == 1 and accepted["retainedFromByte"] == 4 and
                        accepted["retainedToByte"] == 12 and accepted["disconnectByte"] == 12, "invalid readoption cursors")
                position = 7 if keep else 4
                replay = stream(next_peer, execution, len(observed) - position, position)
                identical("readoption replay", observed[position:], replay)
                next_peer.send("renew", execution)
                stale = next_peer.read("error")
                identical("rotated lease cannot control", "control", stale["code"])
                live = {**execution, "leaseId": uid(52), "streamGenerationId": accepted["streamGenerationId"]}
                next_peer.send("renew", live)
                renewed = next_peer.read("renewed")
                next_peer.send("input", live, inputSeq=2, data=encoded(b"after"))
                out = stream(next_peer, live, 5, 12)
                identical("new owner input", b"after", out)
                next_peer.send("output-ack", live, committedHighWaterByte=17)
                next_peer.send("input", live, inputSeq=3, data=encoded(b"FINISH"))
                next_peer.until("retired")
                next_peer.shutdown()
            return accepted, replay, renewed, stale, denied, stable_rows(inventory), out
        pair.compare(f"adopt.v{version}." + ("preserved" if keep else "replaced"), exercise)


def invalid_controls(pair, root, env):
    ident = identity()
    for name in ["wrong-version", "extra", "duplicate", "nested", "utf8", "size", "base64",
                 "unsafe-integer", "bad-mode", "dimensions", "unknown", "rules", "wrong-epoch"]:
        def exercise(binary):
            folder = root / f"invalid-{name}-{binary.parent.name}"
            marker = root / "not-started"
            with service(binary, folder, env) as owner:
                peer = owner.connect()
                peer.open()
                request = peer.frame("start", dict(ident, **program(root, env, "record", marker), scopeKey="probe"))
                invalid = {
                    "wrong-version": request.replace(b'"v":5', b'"v":4'),
                    "extra": request[:-2] + b',"unexpected":null}\n',
                    "duplicate": request[:-2] + b',"\\u0076":5}\n',
                    "nested": request.replace(b'"env":{', b'"env":{"A":"x","\\u0041":"y",'),
                    "utf8": request.replace(b"probe", b"\xff"),
                    "size": b" " * MAX + b"\n",
                    "base64": peer.frame("input", dict(ident, inputSeq=1, data="!")),
                    "unsafe-integer": request.replace(b'"operationSeq":1', b'"operationSeq":9007199254740992'),
                    "bad-mode": request[:-2] + b',"mode":"pipe-unsafe"}\n',
                    "dimensions": request.replace(b'"cols":80', b'"cols":32768'),
                    "unknown": peer.frame("not-supported"),
                    "rules": request[:-2] + b',"statusRules":[{"id":"invalid","status":"working","condition":"always","attention":"working","priority":0,"kind":"regex","pattern":"("}]}\n',
                    "wrong-epoch": request.replace(b'"rootEpoch":1', b'"rootEpoch":2'),
                }[name]
                require(invalid != request, "test mutation did not change the frame")
                peer.wire.send(invalid)
                frame = peer.read("error")
                identical("closed protocol error", "protocol", frame["code"])
                owner.wait(1)
                require(not marker.exists(), "malformed request reached a child")
                return frame
        pair.compare("control.invalid." + name, exercise)

    def half_closed(binary):
        folder = root / ("incomplete-" + binary.parent.name)
        with service(binary, folder, env) as owner:
            first = owner.connect()
            first.open()
            first.wire.send(b'{"type":"start"')
            first.close()
            peer = owner.connect(incarnation=2)
            result = peer.open()
            peer.shutdown()
            return result
    pair.compare("control.partial", half_closed)


def multiplex(pair, root, env):
    def exercise(binary):
        folder = root / ("multi-" + binary.parent.name)
        with service(binary, folder, env, framing="env") as owner:
            peer = owner.connect()
            peer.open()
            written = folder / "first-write"
            a, pa = launch(peer, root, env, "multiplex", written)
            identical("first ready", b"ready.", stream(peer, a, 6))
            b, pb = launch(peer, root, env, "echo", seq=2, key="other")
            identical("second ready", b"ready.", stream(peer, b, 6))
            peer.send("pause", a)
            peer.send("input", a, inputSeq=1, data=encoded(b"paused"))
            until = time.monotonic() + 5
            while not written.exists():
                require(time.monotonic() < until, "pause blocked child input")
                time.sleep(0.005)
            # Windows' blocking reader can finish one read issued before pause.
            # POSIX checks pause again after reading. Keep both streams strict
            # about generation, byte ranges, content and the remaining backlog.
            expected = b"paused" + bytes(range(256)) * 256
            pending = b""
            separate = b""
            peer.send("input", b, inputSeq=1, data=encoded(b"independent"))
            while len(separate) < 11:
                frame = peer.read("output")
                data = unpack(frame["data"])
                require(data and frame["toByte"] == frame["fromByte"] + len(data), "output span")
                if frame["executionGenerationId"] == a["executionGenerationId"]:
                    require(WINDOWS and not pending and len(data) <= 48 * 1024,
                            "paused reader advanced beyond an outstanding read")
                    identical("outstanding start", 6, frame["fromByte"])
                    identical("outstanding bytes", expected[:len(data)], data)
                    pending = data
                else:
                    identical("active generation", b["executionGenerationId"], frame["executionGenerationId"])
                    identical("active start", 6 + len(separate), frame["fromByte"])
                    separate += data
            identical("unblocked peer", b"independent", separate)
            peer.send("resume", a)
            resumed = pending + stream(peer, a, len(expected) - len(pending), 6 + len(pending))
            identical("resumed output", expected, resumed)
            peer.send("clear", a)
            peer.send("resize", b, cols=110, rows=40)
            peer.send("input", a, inputSeq=1, data=encoded(b"bad"))
            denied = [peer.read("error")]
            for key in ["leaseId", "streamGenerationId"]:
                altered = {**b, key: uid(200)}
                peer.send("close", altered)
                denied.append(peer.read("error"))
            for msg in denied:
                require(msg["code"] == "control" and msg["detail"] == "stale execution control", "wrong scope")
            peer.send("input", a, inputSeq=2, data=encoded(b"ok"))
            identical("continued input", b"ok", stream(peer, a, 2, 6 + len(expected)))
            before = stable_rows(take_inventory(peer))
            require([r["state"] for r in before] == ["running", "running"], "unrelated terminal retired")
            for item in (a, b):
                peer.send("close", item)
                peer.until("retired")
                peer.send("close", item)
            require(not alive(pa["pid"]) and not alive(pb["pid"]), "live child after retirement")
            after = stable_rows(take_inventory(peer))
            peer.shutdown()
            return denied, separate, resumed, before, after
    pair.compare("control.multiplex", exercise)


def terminal_rules(pair, root, env):
    status = [{"id": "early", "kind": "substring", "pattern": "ready", "status": "idle", "priority": 2,
               "condition": "always", "attention": "none"},
              {"id": "winning", "kind": "regex", "pattern": r"(?i)^READY-(?:for|a)-\w+$", "priority": 30,
               "status": "needs_reply", "condition": "inactive", "attention": "needs_reply",
               "hints": {"planMode": True, "approvalPolicy": "ask", "model": "fixture",
                         "effort": "sample", "corroborated": True}}]
    auto = [{"id": "confirm", "kind": "regex", "pattern": r"\bprompt$", "condition": "needs_reply",
             "response": "yes\n", "priority": 5}]
    for framing in ["ndjson", "flag"]:
        def exercise(binary):
            folder = root / f"events-{binary.parent.name}-{framing}"
            with service(binary, folder, env, framing=framing) as owner:
                peer = owner.connect()
                peer.open()
                execution, _ = launch(peer, root, env, "osc", statusRules=status, autoResponseRules=auto)
                data = bytearray(stream(peer, execution, len(b"\x1b]2;Term")))
                peer.send("input", execution, inputSeq=1, data=encoded(b"x"))
                events, matches = [], []
                while not matches or matches[-1]["type"] != "terminal-auto-response":
                    frame = peer.read()
                    if frame["type"] == "output":
                        identical("output byte cursor", len(data), frame["fromByte"])
                        data.extend(unpack(frame["data"]))
                        if b"ready-for-prompt" in data:
                            require(matches and matches[0]["type"] == "terminal-status", "status after related output")
                    elif frame["type"] == "terminal-osc":
                        events.extend(frame["events"])
                        require(frame["latestTitle"] == "Terminal", "split title lost")
                    else:
                        require(frame["type"] in ["terminal-status", "terminal-auto-response"], "unexpected event")
                        matches.append(frame)
                identical("status priority", ["winning", "confirm"], [item["ruleId"] for item in matches])
                identical("OSC events", ["title", "cwd", "program-status", "notification", "notification",
                                           "notification", "shell", "shell", "shell", "shell"],
                          [item["kind"] for item in events])
                require(matches[0]["planMode"] and matches[0]["corroborated"] and matches[1]["response"] == "yes\n",
                        "rule hints dropped")
                peer.send("input", execution, inputSeq=2, data=encoded(b"x"))
                peer.until("retired")
                peer.send("collect-final", execution, committedHighWaterByte=0)
                identical("replay includes bytes only", bytes(data), stream(peer, execution, len(data)))
                peer.shutdown()
                return events, matches, data
        pair.compare("terminal." + framing, exercise)


def backpressure(pair, root, env):
    def exercise(binary):
        folder = root / ("pressure-" + binary.parent.name)
        with service(binary, folder, env, framing="flag") as owner:
            peer = owner.connect()
            peer.open()
            execution, start = launch(peer, root, env, "pause")
            stream(peer, execution, 6)
            peer.send("input", execution, inputSeq=1, data=encoded(b"x"))
            data = bytearray()
            target = 4194304 + 8192
            while len(data) < target:
                frame = peer.read("output")
                require(frame["fromByte"] == len(data) + 6, "gap under backpressure")
                data.extend(unpack(frame["data"]))
                if len(data) >= 4194304 - 6:
                    peer.send("output-ack", execution, committedHighWaterByte=len(data) + 6)
            frames = peer.until("retired")
            require(frames[0]["type"] == "exited" and data == b"x" * target, "close lost buffered data")
            peer.shutdown()
            return len(data), [frame["type"] for frame in frames]
    pair.compare("budget.output", exercise)


def run(pair):
    import executor_boundaries as boundaries
    import executor_store as store
    import executor_stress as stress
    from host_stack import all_helpers
    with sandbox("exe") as (root, env):
        for check in [cli, boundaries.split_bootstrap, bridge, detached_bridge, auth, pipe_modes, adoption,
                      boundaries.split_scalars, boundaries.orphan_retirement, boundaries.reconcile, boundaries.closed_reconcile,
                      boundaries.windows, multiplex, terminal_rules,
                      invalid_controls, backpressure, store.cross_open, store.upgrades, store.rejected_stores,
                      store.pages, store.pending, store.refused_write, store.journal, store.capacity, store.saturation,
                      store.invalid_recovery, store.locks, stress.pressure, stress.process_overlap,
                      stress.stale_inventory, stress.platforms, stress.descriptor_custody, stress.lifecycle, stress.wsl_pipe, all_helpers]:
            print(f"execd: {check.__name__}", flush=True)
            check(pair, root, env)
    hostd.check_slot(pair)
