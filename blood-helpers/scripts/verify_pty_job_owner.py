"""Compare the terminal job owner: its line protocol, kernel custody and every way it ends."""
from __future__ import annotations

import concurrent.futures as futures
import contextlib
import json
import os
import random
import subprocess as sp
import sys
import time

from lab import identical, require, sandbox

NONCE = "0123456789abcdef" * 3
OTHER = "f" * 48
SLEEP = [sys.executable, "-I", "-c", "import time; time.sleep(60)"]
# A process with a child of its own. The first line names the child.
FAMILY = [sys.executable, "-I", "-c", "import subprocess, sys, time; p = subprocess.Popen(sys.argv[1:]); print(p.pid, flush=True); time.sleep(60)", *SLEEP]


def owned(binary, args, data, root, env):
    done = sp.run([binary, *args], input=data, capture_output=True, cwd=root, env=env, timeout=20)
    return done.returncode, done.stdout, done.stderr


def session(*lines, nonce=NONCE):
    return "".join(f"{line}\n" for line in (f"bind-v1 {nonce}", *lines)).encode()


@contextlib.contextmanager
def target(argv=SLEEP, **options):
    with sp.Popen(argv, stdin=sp.DEVNULL, **options) as child:
        try:
            yield child
        finally:
            child.kill()


def refusals(pair, root, env):
    own = str(os.getpid())
    good = ["--pty-job-v1", NONCE, own]
    selections = [[], ["--version"], ["--version", "x"], ["--hello"], ["-h"], [""], good[:2], good + ["x"], ["--pty-job-v2", *good[1:]], ["--PTY-JOB-V1", *good[1:]]]
    selections += [["--pty-job-v1", nonce, own] for nonce in ("", NONCE[:-1], NONCE + "0", NONCE.upper(), "g" * 48, "é" * 24, " " + NONCE[1:])]
    selections += [["--pty-job-v1", NONCE, pid] for pid in ("", "0", "00", "-1", "+1", " 1", "1 ", "x", "4294967296", "4294967295", "99999999999999999999", "4", own.zfill(12))]
    for args in selections:
        pair.compare("selection", lambda binary: owned(binary, args, session("close-v1 " + NONCE), root, env))
    for data in (b"", b"\n", b"\r\n", b"bind-v1", f"bind-v1 {NONCE}".encode(), f"bind-v1 {NONCE}\r\n".encode(), f"bind-v1 {OTHER}\n".encode(), f"bind-v1  {NONCE}\n".encode(), f"Bind-v1 {NONCE}\n".encode(),
                 b"x" * 255 + b"\n", b"x" * 256 + b"\n", b"x" * 5000, "é\n".encode(), b"\0\n", f"close-v1 {NONCE}\n".encode()):
        pair.compare("binding", lambda binary: owned(binary, good, data, root, env))


def requests(pair, root, env):
    """Whole conversations with one idle process as the only possible member."""
    args = ["--pty-job-v1", NONCE, str(os.getpid())]
    with target() as idle, target([sys.executable, "-I", "-c", ""]) as ended:
        ended.wait()
        pid = idle.pid
        n = NONCE
        scripts = [[], [f"close-v1 {n}"], [f"close-v1 {n} x"], [f"close-v1 {OTHER}", f"close-v1 {n}"], [f"prepare-v1 {n} 7 {pid}", f"close-v1 {n}"], [f"prepare-v1 {n} 7 {pid}"], [f"prepare-v1 {n} 7 {ended.pid}"], [f"prepare-v1 {n} 7 4"],
                   [f"prepare-v1 {n} 7 {pid}", f"prepare-v1 {n} 8 {pid}"], [f"prepare-v1 {n} 4294967295 {pid}", f"assign-v1 {n} 1"], [f"assign-v1 {n} 7"], [f"assign-v1 {n} 0"], [f"cancel-prepared-v1 {n} 7"],
                   [f"prepare-v1 {n} 7 {pid}", f"cancel-prepared-v1 {n} 8", f"cancel-prepared-v1 {n} 07", f"cancel-prepared-v1 {n} 7", f"cancel-prepared-v1 {n} 7", f"prepare-v1 {n} 7 {pid}", f"assign-v1 {n} 7", f"close-v1 {n}"],
                   *([f"prepare-v1 {n} {a} {b}", f"close-v1 {n}"] for a, b in (("0", pid), ("7", "0"), ("-1", pid), ("x", pid), ("7", "x"), ("4294967296", pid), ("7", "4294967296"), ("", pid), ("7", ""), ("+7", pid), ("007", f"000{pid}"), ("7", "4294967292"))),
                   ["", f"close-v1 {n}"], [" "], [n], [f"nope-v1 {n}"], [f"prepare-v1 {n}"], [f"prepare-v1 {n} 7 {pid} x"], [f"prepare-v1  {n} 7 {pid}"], [f"PREPARE-v1 {n} 7 {pid}"], [f"close-v1 {n}\r"], [f"close-v1 {n} "], ["é"], ["x" * 255], ["x" * 256], [f"close-v1 {n}", "ignored"],
                   [f"prepare-v1 {n} 7 {pid}", "x" * 300]]
        for script in scripts:
            for end in (b"", b"partial"):
                pair.compare("requests", lambda binary: owned(binary, args, session(*script) + end, root, env))
        rng = random.Random(23)
        texts = [line for script in scripts for line in script if line.isascii()]
        cases = []
        for _ in range(150):
            data = bytearray(session(*rng.sample(texts, rng.randint(1, 5))))
            for _ in range(rng.randint(1, 3)):
                at = rng.randrange(len(data))
                data[at:at + rng.randint(0, 2)] = rng.choice([b"", b" ", b"\n", b"\r", b"0", b"\0", b"-", n.encode()])
            cases.append(bytes(data))
        with futures.ThreadPoolExecutor(4) as pool:
            work = [(data, pool.submit(owned, pair.rust, args, data, root, env), pool.submit(owned, pair.blood, args, data, root, env)) for data in cases]
            for data, left, right in work:
                identical(f"job owner input {data[:300]!r}", left.result(), right.result())
                pair.record("mutations")
        require(idle.poll() is None, "a process that was never assigned did not survive")


class Owner:
    def __init__(self, binary, root, env, parent=None):
        self.child = sp.Popen([binary, "--pty-job-v1", NONCE, str(parent or os.getpid())], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, cwd=root, env=env)
        self.replies = [self.child.stdout.readline(), self.ask("bind-v1 " + NONCE)]

    def ask(self, text):
        self.child.stdin.write(text.encode() + b"\n")
        self.child.stdin.flush()
        return self.child.stdout.readline()


def custody(pair, root, env):
    """Assignment is confirmed by the kernel, and every ending takes the whole family."""
    def outcome(binary, ending):
        with target(FAMILY, stdout=sp.PIPE) as root_process, target() as bystander:
            grandchild = int(root_process.stdout.readline())
            owner = Owner(binary, root, env)
            try:
                known = {str(root_process.pid): "PID"}
                said = [owner.ask(f"prepare-v1 {NONCE} 7 {root_process.pid}")]
                birth = said[0].split()[-1].decode()
                require(int(birth) > 0, "no creation time")
                # Only later children are in the job, as for the Rust owner.
                said += [owner.ask(f"assign-v1 {NONCE} {number}") for number in (8, 7, 7)]
                said += [owner.ask(f"cancel-prepared-v1 {NONCE} 7"), owner.ask(f"prepare-v1 {NONCE} 9 {bystander.pid}")]
                require(root_process.poll() is None, "assignment ended the process")
                if ending == "close":
                    said.append(owner.ask(f"close-v1 {NONCE}"))
                elif ending == "kill":
                    owner.child.kill()
                else:
                    owner.child.stdin.close()
                    owner.child.stdin = None
                code = root_process.wait(timeout=10)
                out, err = owner.child.communicate(timeout=10)
                text = b"".join([*owner.replies, *said, out]).decode().replace(birth, "BIRTH")
                for value, name in known.items():
                    text = text.replace(" " + value, " " + name)
                require(bystander.poll() is None, "an unrelated process ended")
                sp.run(["taskkill", "/F", "/PID", str(grandchild)], capture_output=True)
                return text, err, owner.child.returncode, code
            finally:
                owner.child.kill()

    for ending in ("close", "end of input", "kill"):
        pair.compare("custody", lambda binary: outcome(binary, ending))

    def later_family(binary):
        """Children that start after the assignment belong to the job."""
        script = "import subprocess, sys; sys.stdin.readline(); p = [subprocess.Popen(sys.argv[1:]) for _ in range(3)]; print(*(x.pid for x in p), flush=True); sys.stdin.readline()"
        with sp.Popen([sys.executable, "-I", "-c", script, *SLEEP], stdin=sp.PIPE, stdout=sp.PIPE) as leader:
            owner = Owner(binary, root, env)
            owner.ask(f"prepare-v1 {NONCE} 1 {leader.pid}")
            owner.ask(f"assign-v1 {NONCE} 1")
            leader.stdin.write(b"\n")
            leader.stdin.flush()
            children = leader.stdout.readline().split()
            require(len(children) == 3, "the family did not start")
            last = owner.ask(f"close-v1 {NONCE}")
            # The reply itself promises that none is left.
            left = sp.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, check=True).stdout
            alive = [pid for pid in children if b'"' + pid + b'"' in left]
            return last, alive, owner.child.wait(timeout=10), leader.wait(timeout=10)

    require(pair.compare("family", later_family)[1] == [], "a descendant outlived the reply")

    def ended_member(binary):
        with target() as member:
            owner = Owner(binary, root, env)
            owner.ask(f"prepare-v1 {NONCE} 1 {member.pid}")
            member.kill()
            member.wait()
            return owner.ask(f"assign-v1 {NONCE} 1"), owner.ask(f"close-v1 {NONCE}"), owner.child.wait(timeout=10)

    pair.compare("ended member", ended_member)

    def lost_parent(binary):
        """The owner follows its parent even while the pipe stays open elsewhere."""
        script = """import subprocess, sys, json, os
p = subprocess.Popen([sys.argv[1], "--pty-job-v1", sys.argv[2], str(os.getpid())], stdin=0, stdout=1, stderr=2)
sys.stdin.close(); print(p.pid, file=open(sys.argv[3], "w")); open(sys.argv[3] + ".go", "w").close()
import time; time.sleep(60)"""
        note = root / f"parent-{time.monotonic_ns()}"
        with target() as member, sp.Popen([sys.executable, "-I", "-c", script, str(binary), NONCE, str(note)], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env=env) as parent:
            replies = [parent.stdout.readline()]
            for text in (f"bind-v1 {NONCE}", f"prepare-v1 {NONCE} 1 {member.pid}", f"assign-v1 {NONCE} 1"):
                parent.stdin.write(text.encode() + b"\n")
                parent.stdin.flush()
                replies.append(parent.stdout.readline())
            parent.kill()
            code = member.wait(timeout=10)
            rest = parent.stdout.read(), parent.stderr.read()
            return [reply.split()[0] for reply in replies], code, rest

    pair.compare("lost parent", lost_parent)


def run(pair):
    for group in (refusals, requests, custody):
        with sandbox("job") as (root, env):
            group(pair, root, env)
