"""Terminal custody: the version 1 pipe and the detached version 2 daemon.

The last group mixes the arms: a daemon started by one image must serve, keep
and hand back executions through the launcher of the other.
"""
from __future__ import annotations

import base64
import concurrent.futures as futures
import contextlib
import json
import os
import queue
import random
import re
import signal
import subprocess as sp
import threading
import time
from pathlib import Path

from lab import alive, compact, identical, line, require, running, sandbox

SPAWN = dict(op="spawn", executionId="e", command="/bin/sh", argv=["-c", "exit 0"], cwd="/", env={}, cols=80, rows=24)
FOREIGN = {"pid", "emptySinceMs", "executorInstanceId", "streamGenerationId", "leaseRemainingMs", "leaseExpiresInMs"}


MINTED = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b")


def clean(value):
    """Identities and durations differ between any two runs."""
    if isinstance(value, str):
        return MINTED.sub("<minted>", value)
    if isinstance(value, dict):
        return {key: (type(item).__name__ if key in FOREIGN else clean(item)) for key, item in value.items()}
    return [clean(item) for item in value] if isinstance(value, list) else value


def session(messages):
    """Replies in order, then for each execution its joined output and its events."""
    replies, runs = [], {}
    for message in messages:
        if "event" not in message:
            replies.append(clean(message))
            continue
        run = runs.setdefault(message["executionId"], dict(output=b"", events=[]))
        if message["event"] != "output":
            run["events"].append(clean(message))
            continue
        data = base64.b64decode(message["dataBase64"])
        if "from" in message:
            require(message["to"] - message["from"] == len(data), f"output range {str(message)[:200]}")
            require(run.setdefault("at", message["from"]) == message["from"], f"output is not contiguous at {message['from']}")
            run["at"] = message["to"]
        run["output"] += data
    return replies, dict(sorted((clean(name), run) for name, run in runs.items()))


class Client:
    def __init__(self, child):
        self.child = child
        self.messages, self.taken, self.count = queue.Queue(), [], 0
        self.hello = json.loads(line(child.stdout))
        self.reader = threading.Thread(target=self.collect, daemon=True)
        self.reader.start()

    def collect(self):
        with contextlib.suppress(ValueError):
            for text in self.child.stdout:
                self.messages.put(json.loads(text))
        self.messages.put(None)

    def send(self, request, **extra):
        self.count += 1
        self.write(compact(dict(id=self.count, request=request) | extra) + b"\n")
        return self.count

    def write(self, data):
        self.child.stdin.write(data)
        self.child.stdin.flush()

    def until(self, found, timeout=15):
        """Keep messages until one matches. The end of the output is None."""
        end = time.monotonic() + timeout
        while True:
            message = self.messages.get(timeout=max(0.01, end - time.monotonic()))
            if message is None:
                return None
            self.taken.append(message)
            if found(message):
                return message

    def ask(self, **request):
        number = self.send(request)
        return self.until(lambda message: message.get("id") == number)

    def event(self, kind, name):
        known = next((message for message in self.taken if message.get("event") == kind and message["executionId"] == name), None)
        return known or self.until(lambda message: message.get("event") == kind and message["executionId"] == name)

    def output(self, name, size):
        """Wait for a number of bytes from the start of this connection."""
        while sum(len(base64.b64decode(m["dataBase64"])) for m in self.taken if m.get("event") == "output" and m["executionId"] == name) < size:
            require(self.until(lambda message: message.get("event") == "output" and message["executionId"] == name), "the output ended early")

    def drain(self):
        while self.until(lambda message: False) is not None:
            pass

    def take(self):
        taken, self.taken = self.taken, []
        return session(taken)


@contextlib.contextmanager
def connected(argv, root, env):
    with running(argv, root, env) as child:
        client = Client(child)
        try:
            yield client
        finally:
            # The owner has a session of its own and ends with its input. A reader that
            # outlives its pipe would take bytes from the next pipe with the same number.
            if child.stdin:
                with contextlib.suppress(OSError):
                    child.stdin.close()
            client.reader.join(timeout=10)
            require(not client.reader.is_alive(), "the service outlived its input")


def bad_frames():
    good = {"id": 1, "request": SPAWN}
    values = [None, 0, 1, -1, 1.5, 4294967296, "", "x", True, [], {}, ["a"], [1], {"A": "b"}, {"A": 1}, "a\0b", 1 << 64, "é", "polite", "force"]
    requests = [SPAWN | {key: value} for key in SPAWN for value in values if not (key in ("executionId", "command") and value in ("é", "x", "polite", "force"))]
    requests += [{key: value for key, value in SPAWN.items() if key != gone} for gone in SPAWN]
    for op, fields in (("input", dict(executionId="e", dataBase64="eA==")), ("resize", dict(executionId="e", cols=80, rows=24)), ("close", dict(executionId="e", mode="force"))):
        full = dict(op=op, **fields)
        requests += [full, *(full | {key: value} for key in fields for value in values), *({key: value for key, value in full.items() if key != gone} for gone in fields)]
    requests += [SPAWN | {"command": "/missing"}, SPAWN | {"command": "/etc/passwd"}, SPAWN | {"cwd": "/missing"}, SPAWN | {"cwd": "/etc/passwd"}, SPAWN | {"cwd": "relative"}, SPAWN | {"command": "sh", "env": {"PATH": "/missing"}}, SPAWN | {"env": {"": "x"}}, SPAWN | {"env": {"A=B": "x"}},
                 SPAWN | {"cols": 65535, "rows": 65536}, SPAWN | {"argv": ["\0"]}, {"op": "input", "executionId": "e", "dataBase64": "x"}, {"op": "nope"}, {"op": "attach"}, {"op": "shutdown", "extra": 1}, {}, None, 5, "x", []]
    frames = [compact({"id": 1, "request": request}) for request in requests]
    envelopes = [good | {"id": value} for value in values] + [*({"id": 1, "request": [op, *fields]} for op in ("spawn", "input", "resize", "close", "shutdown", "nope", 5, "attach", "collect-final", "output-ack") for fields in
                 ([], ["e"], [None], ["e", "/bin/sh", ["-c", "exit 0"], "/", {}, 80, 24], ["e", "/bin/sh", ["-c", "exit 0"], "/", {}, 80, 24, 1], [5, "/bin/sh"], ["e", "eA=="], ["e", 80, 24], ["e", "force"], ["e", "force", 1], ["e", 3], ["e", None])),
                 {"id": 1, "request": []}, {"id": 1}, {"request": SPAWN}, *(good | {"protocolVersion": value} for value in (1, 2, "1", None, 1.0, 0)), good | {"extra": 1}, [1, SPAWN], 5, None, "x", {}, []]
    frames += [compact(envelope) for envelope in envelopes]
    text = compact({"id": 1, "request": {"op": "close", "executionId": "e", "mode": "force"}})
    frames += [b"", b" ", b"garbage", b"{", text[:-1], text + b"x", b" " + text + b" \r", text.replace(b'"e"', b'"\xff"'), text.replace(b'"e"', b'"\\ud800"'), text[:-1] + b',"id":2}', text.replace(b'"op"', b'"mode":"x","op"'), text.replace(b'"close"', b'"close","op":"input"'), b'{"id":1,"request":{"executionId":"e","mode":"force","op":"close"}}',
               b'{"id":1e0,"request":{"op":"shutdown"}}', b'{"id":18446744073709551616,"request":{}}', b"[" * 200, b'{"a":1e999}', b'{"id":1,"request":{"op":"shutdown"},"x":1e999}', text * 2]
    rng = random.Random(17)
    for _ in range(120):
        broken = bytearray(rng.choice([text, compact(good)]))
        for _ in range(rng.randint(1, 2)):
            at = rng.randrange(len(broken))
            broken[at:at + rng.randint(0, 2)] = rng.choice([b"", b'"', b"{", b"}", b",", b":", b"0", b"null", b"\\", b" ", b"-"])
        frames.append(bytes(broken))
    return frames


def pipe_refusals(pair, root, env):
    """One frame each, because some end the service."""
    def outcome(binary, frame):
        done = sp.run([binary, "--serve-v1"], input=frame + b"\n", cwd=root, env=env, capture_output=True, timeout=20)
        replies, runs = session([json.loads(text) for text in done.stdout.splitlines()])
        # The end of the input races a shell's prompt, so output is compared elsewhere.
        return done.returncode, replies, {name: sorted(event["event"] for event in run["events"]) for name, run in runs.items()}, done.stderr

    frames = bad_frames()
    with futures.ThreadPoolExecutor(8) as pool:
        for frame, left, right in zip(frames, pool.map(lambda frame: outcome(pair.rust, frame), frames), pool.map(lambda frame: outcome(pair.blood, frame), frames)):
            identical(f"custody frame {frame[:300]}", left, right)
            pair.record("custody.frames")


SCRIPTS = {
    "exit": "exit 0", "code": "exit 42", "signal": "kill -9 $$", "term": "kill -TERM $$", "size": "stty size", "terminal": "tty | cut -c1-9; [ -t 0 ] && [ -t 1 ] && [ -t 2 ] && echo all; ps -o tty= -p $$ | cut -c1-4",
    "environment": "echo $EXTRA $TERM $HOME | tr / _; pwd", "bytes": "stty -opost; head -c 300000 /dev/zero | tr '\\0' x", "utf8": "stty -opost; printf '\\342\\202'; sleep 0.1; printf '\\254\\377'", "background": "sleep 30 & exit 3", "session": "setsid sleep 30 & sleep 0.05; exit 0",
    "orphans": "for i in 1 2 3; do (setsid sh -c 'sleep 30 & sleep 30' &) ; done; sleep 0.1", "hangup": "trap '' HUP TERM; sleep 0.05; exit 5", "signals": "trap", "fds": "ls /proc/self/fd | wc -l", "ids": "[ $(ps -o sid= -p $$) = $$ ] && [ $(ps -o tpgid= -p $$) = $$ ] && echo leader",
}


def file_output(pair, root, env):
    """Events and log lines that share one file must not overwrite each other."""
    request = compact(dict(id=1, request=SPAWN | dict(executionId="one", argv=["-c", "exit 5"]))) + b"\n"

    def exercise(binary):
        path = root / (binary.parent.name + ".log")
        with path.open("wb") as out, sp.Popen([binary, "--serve-v1"], stdin=sp.PIPE, stdout=out, stderr=out, cwd=root, env=env) as child:
            child.stdin.write(request)
            child.stdin.flush()
            deadline = time.monotonic() + 15
            while b'"retired"' not in path.read_bytes():
                require(time.monotonic() < deadline, f"no retirement in {path.read_bytes()!r}")
                time.sleep(0.02)
            child.stdin.close()
            code = child.wait(timeout=10)
        lines = path.read_bytes().splitlines()
        messages = [json.loads(text) for text in lines if not text.startswith(b"[poracode-wslexec]")]
        return code, len(lines), [sorted(message) for message in messages]
    pair.compare("custody.file-output", exercise)


def pipe_runs(pair, root, env):
    """Every script alone, all of them in one service, then control requests on live executions."""
    def scripted(name):
        return SPAWN | dict(executionId=name, argv=["-c", SCRIPTS[name]], env={"EXTRA": "é x"}, cols=101, rows=33, cwd="/tmp")

    def alone(work):
        binary, name = work
        with connected([binary, "--serve-v1"], root, env) as client:
            client.send(scripted(name))
            client.event("retired", name)
            result = client.take()
            if name in ("orphans", "background", "session"):
                # A process that lives for less than one scan is not counted.
                result[1][name]["events"][-1]["proof"].pop("reapedCount")
            return result

    def together(work):
        """Side by side in one service, each script ends as it does alone."""
        binary, known = work
        for _ in range(5):
            with connected([binary, "--serve-v1"], root, env) as client:
                for name in SCRIPTS:
                    client.send(scripted(name))
                for name in SCRIPTS:
                    client.event("retired", name)
                _, runs = client.take()
            for name, (_, before) in zip(SCRIPTS, known):
                for run in (runs[name], before[name]):
                    run["events"][-1].pop("proof", None)
                identical(f"{name} among other executions", before[name], runs[name])

    with futures.ThreadPoolExecutor(8) as pool:
        results = list(pool.map(alone, [(binary, name) for name in SCRIPTS for binary in (pair.rust, pair.blood)]))
    for name, left, right in zip(SCRIPTS, results[::2], results[1::2]):
        identical(f"custody script alone {name}", left, right)
        pair.record("custody.scripts")
    with futures.ThreadPoolExecutor(2) as pool:
        list(pool.map(together, ((pair.rust, results[::2]), (pair.blood, results[1::2]))))
    pair.record("custody.together", 5 * len(SCRIPTS))

    def outcome(binary):
        with connected([binary, "--serve-v1"], root, env) as client:
            client.ask(**SPAWN | dict(executionId="cat", argv=["-c", "stty -echo; echo ready; exec cat"]))
            client.output("cat", 7)
            for data in (b"hello\n", "é\n".encode(), b"x" * 3000 + b"\n", b""):
                client.ask(op="input", executionId="cat", dataBase64=base64.b64encode(data).decode())
            client.output("cat", 7 + 7 + 4 + 3002)
            client.ask(**SPAWN | dict(executionId="cat"))
            for cols, rows in ((1, 1), (65535, 65535), (0, 5), (65536, 5)):
                client.ask(op="resize", executionId="cat", cols=cols, rows=rows)
            for mode in ("nope", "polite"):
                client.ask(op="close", executionId="cat", mode=mode)
            client.event("retired", "cat")
            for request in (dict(op="close", executionId="cat", mode="force"), dict(op="input", executionId="cat", dataBase64=""), dict(op="resize", executionId="cat", cols=1, rows=1)):
                client.ask(**request)
            client.ask(**SPAWN | dict(executionId="stubborn", argv=["-c", "trap '' HUP TERM INT; sleep 30 & echo up; while :; do wait; done"]))
            client.output("stubborn", 4)
            client.ask(op="close", executionId="stubborn", mode="polite")
            client.ask(op="close", executionId="stubborn", mode="force")
            client.event("retired", "stubborn")
            unnamed = client.ask(**{key: value for key, value in SPAWN.items() if key != "executionId"})
            name = unnamed["result"].get("executionId", "") if unnamed["ok"] else ""
            require(len(name) == 36, f"no minted identity in {unnamed}")
            client.event("retired", name)
            second, runs = client.take()
            events = {name: (run["output"], [event | {"executionId": "x"} for event in run["events"]]) for name, run in runs.items()}
            pid = client.ask(**SPAWN | dict(executionId="last", argv=["-c", "setsid sleep 30 & sleep 30 & echo up; wait"]))["result"]["pid"]
            client.output("last", 4)
            client.send(dict(op="shutdown"))
            client.drain()
            code = client.child.wait(timeout=10)
            require(not alive(pid), "an execution outlived the service")
            return client.hello, second, events, client.take(), code, client.child.stderr.read()

    with futures.ThreadPoolExecutor(2) as pool:
        left, right = pool.map(outcome, (pair.rust, pair.blood))
    for index, (one, two) in enumerate(zip(left, right)):
        identical(f"custody part {index}", one, two)
    pair.record("custody.controls", len(left[1]))


@contextlib.contextmanager
def launcher(binary, root, env, home):
    with connected([binary, "--serve-v2"], root, env | {"HOME": str(home), "PORACODE_WSLEXEC_LEASE_MS": "60000"}) as client:
        yield client


@contextlib.contextmanager
def daemon_home(root, name):
    home = root / name
    home.mkdir()
    try:
        yield home
    finally:
        with contextlib.suppress(OSError, ValueError):
            pid = int((home / ".poracode/wslexec/daemon.pid").read_text())
            if b"--daemon-v2" in Path(f"/proc/{pid}/cmdline").read_bytes():
                os.kill(pid, signal.SIGKILL)


def attach(client, epoch, incarnation="host"):
    return client.ask(op="attach", protocolVersion=2, epoch=epoch, incarnation=incarnation)


def daemon_refusals(pair, root, env):
    """Bad frames on their own connections to one daemon."""
    frames = bad_frames()
    values = [None, 0, -1, 1.5, "", "x", True, [], {}, 1 << 64]
    ops = [dict(op="attach", protocolVersion=2, epoch=10 ** 6, incarnation="h"), dict(op="output-ack", executionId="e", highWater=0), dict(op="readopt", executionId="e", highWater=0, streamGenerationId="g"), dict(op="collect-final", executionId="e"), dict(op="renew")]
    frames += [compact(dict(id=3, request=full | {key: value})) for full in ops for key in full if key != "op" for value in values if not (key in ("epoch", "protocolVersion") and value == 0)]
    frames += [compact(dict(id=3, request={key: value for key, value in full.items() if key != gone})) for full in ops for gone in full if gone != "op"]
    frames += [compact(dict(id=3, request=dict(op="attach", protocolVersion=version, epoch=1, incarnation="h"))) for version in (0, 1, 2, 3)]
    frames = [frame.replace(b'"e"', b'"e%d"' % index) for index, frame in enumerate(frames) if b'"shutdown"' not in frame and b"\n" not in frame]

    def outcome(binary, home, attached, frame, epoch):
        done = b""
        with launcher(binary, root, env, home) as client:
            if attached:
                attach(client, epoch)
            client.taken.clear()
            client.write(frame + b"\n")
            client.child.stdin.close()
            client.child.stdin = None
            client.drain()
            replies, _ = client.take()
            for reply in replies:
                # Earlier executions are still retiring at their own pace.
                if isinstance(reply.get("result"), dict):
                    reply["result"].pop("inventory", None)
            return replies, client.child.wait(timeout=10), client.child.stderr.read()

    def all_of(binary, name):
        with daemon_home(root, name) as home:
            # A newer attachment fences the older one, so these run in turn.
            attached = [outcome(binary, home, True, frame, 100 + index) for index, frame in enumerate(frames[::2])]
            with futures.ThreadPoolExecutor(4) as pool:
                return attached + list(pool.map(lambda frame: outcome(binary, home, False, frame.replace(b'"e', b'"u'), 0), frames))

    with futures.ThreadPoolExecutor(2) as pool:
        left, right = pool.map(all_of, (pair.rust, pair.blood), ("rust", "blood"))
    for frame, one, two in zip(frames[::2] + frames, left, right):
        identical(f"daemon frame {frame[:300]}", one, two)
    pair.record("daemon.frames", len(left))


def continuity(pair, root, env, starter, visitor, name):
    """One session through two launchers. The first image also owns the daemon."""
    transcript = []

    def note(label, client):
        transcript.append((label, client.take()))

    script = "stty -opost -echo; head -c 5000 /dev/zero | tr '\\0' a; printf '\\342\\202'; exec sleep 60"
    with daemon_home(root, name) as home:
        with launcher(starter, root, env, home) as client:
            transcript.append(("hello", clean(client.hello)))
            instance = client.hello["executorInstanceId"]
            attach(client, 5, "first")
            client.ask(**SPAWN | dict(executionId="long", argv=["-c", script]))
            generation = client.taken[-1]["result"]["streamGenerationId"]
            client.output("long", 5002)
            client.ask(**SPAWN | dict(executionId="code", argv=["-c", "stty -opost; echo done; exit 7"]))
            client.event("exited", "code")
            client.ask(**SPAWN | dict(executionId="cat", argv=["-c", "stty -opost -echo; echo ready; exec cat"]))
            echo = client.taken[-1]["result"]["streamGenerationId"]
            client.output("cat", 6)
            for high in (0, 1000, 999, 5003, 1 << 40):
                client.ask(op="output-ack", executionId="long", highWater=high)
            note("first launcher", client)
            os.kill(client.child.pid, signal.SIGKILL)
        with launcher(visitor, root, env, home) as client:
            require(client.hello["executorInstanceId"] == instance, "the daemon did not survive its launcher")
            attach(client, 4, "older")
            attach(client, 6, "second")
            client.taken[-1].get("result", {}).get("inventory", client.taken[-1].get("result", {}).get("executions", [])).sort(key=lambda item: item["executionId"])
            for high, stream in ((1000, generation), (2000, "other"), (0, generation), (9000, generation)):
                client.ask(op="readopt", executionId="long", highWater=high, streamGenerationId=stream)
                time.sleep(0.05)
                # Each adoption can start the stream again from its own place.
                client.ask(op="renew")
                part, client.taken = client.taken, []
                transcript.append((f"readopt {high} {stream == generation}", clean([m for m in part if "event" not in m]), sorted({m["from"] for m in part if "from" in m})[:1], sum(m["to"] - m["from"] for m in part if "from" in m)))
            client.ask(op="readopt", executionId="cat", highWater=6, streamGenerationId=echo)
            client.ask(op="input", executionId="cat", dataBase64=base64.b64encode(b"again\n").decode())
            client.output("cat", 6)
            client.ask(op="resize", executionId="cat", cols=9, rows=9)
            client.ask(op="output-ack", executionId="cat", highWater=12)
            client.ask(op="collect-final", executionId="cat")
            client.ask(op="collect-final", executionId="code")
            client.ask(op="collect-final", executionId="missing")
            client.ask(op="close", executionId="cat", mode="force")
            client.event("retired", "cat")
            client.ask(op="collect-final", executionId="cat")
            client.ask(op="output-ack", executionId="code", highWater=5)
            client.ask(op="collect-final", executionId="code")
            note("second launcher", client)
            with launcher(starter, root, env, home) as newer:
                attach(newer, 7, "third")
                newer.taken[-1].get("result", {}).get("inventory", newer.taken[-1].get("result", {}).get("executions", [])).sort(key=lambda item: item["executionId"])
                note("third launcher", newer)
                client.ask(op="renew")
                client.ask(op="close", executionId="long", mode="force")
                note("fenced launcher", client)
                folder = home / ".poracode/wslexec"
                transcript.append(("files", sorted((path.name, oct(path.lstat().st_mode)) for path in folder.iterdir()), oct(folder.stat().st_mode)))
                pid = int((folder / "daemon.pid").read_text())
                newer.send(dict(op="shutdown"))
                newer.drain()
                note("shutdown", newer)
                for _ in range(100):
                    if not alive(pid):
                        break
                    time.sleep(0.05)
                transcript.append(("after", alive(pid), sorted(path.name for path in folder.iterdir()), newer.child.wait(timeout=10)))
    return transcript


def mixed(pair, root, env):
    arms = {"rust": pair.rust, "blood": pair.blood}
    combinations = [(one, two) for one in arms for two in arms]
    with futures.ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda names: continuity(pair, root, env, arms[names[0]], arms[names[1]], "-".join(names)), combinations))
    for names, result in zip(combinations[1:], results[1:]):
        for one, two in zip(results[0], result):
            identical(f"daemon of {names[0]} through {names[1]}: {one[0]}", one, two)
            pair.record("daemon.continuity")
        require(len(result) == len(results[0]), "a transcript is incomplete")


def run(pair):
    # Every group owns its processes and its home.
    with futures.ThreadPoolExecutor(4) as pool:
        def one(group):
            with sandbox("custody") as (root, env):
                group(pair, root, env)
        jobs = [pool.submit(one, group) for group in (pipe_refusals, file_output, pipe_runs, daemon_refusals, mixed)]
    failures = [job.exception() for job in jobs if job.exception()]
    if failures:
        raise ExceptionGroup("custody checks failed", failures)
