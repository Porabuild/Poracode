"""The private command pipe: validation, processes, custody, login environment and checkpoints."""
from __future__ import annotations

import concurrent.futures as futures
import contextlib
import io
import json
import os
import random
import re
import shutil
import subprocess as sp
import time
from pathlib import Path

from lab import alive, compact, finish_input, git_sandbox, identical, line, require, running, sandbox

FORGE = "/.poracode/forge-http/poracode-forge-http"


class Service:
    def __init__(self, child):
        # The harness opens raw pipes. Replies here can exceed 100 MB.
        child.stdout = io.BufferedReader(child.stdout, 1 << 20)
        self.child = child
        self.count = 0
        self.hello = line(child.stdout)

    def send(self, op, body, **extra):
        self.count += 1
        self.write(compact(dict(id=f"r{self.count}", op=op, body=body) | extra) + b"\n")

    def write(self, data):
        self.child.stdin.write(data)
        self.child.stdin.flush()

    def ask(self, op, body, **extra):
        self.send(op, body, **extra)
        return line(self.child.stdout, 30)


def both(left, right, op, body):
    """The arms are separate processes, so they can work at the same time."""
    left.send(op, body)
    right.send(op, body)
    return [line(arm.child.stdout, 30) for arm in (left, right)]


@contextlib.contextmanager
def service(binary, root, env):
    with running([binary, "--commands-v1"], root, env) as child:
        yield Service(child)
        out, err = finish_input(child, 10)
        require(child.returncode == 0 and not out and not err, f"command service exit {child.returncode}: {out[:200]!r} {err[:200]!r}")


def validation(pair, root, env):
    ok = {"cwd": "/", "args": []}
    texts = []
    for op in ("/v1/process/exec", "/v1/git/exec", "/v1/gh/version", "/v1/process/batch", "/v1/git/batch", "/v1/git/checkpoint-snapshot", "/v1/nope", ""):
        for body in (None, 5, "x", [], {}, {"cwd": "relative"}, {"command": ""}, {"command": 5, **ok}, {"commands": 5}, {"commands": []},
                     {"commands": [5]}, {"commands": [{}] * 257}, {"commands": [{"command": "true"}]}, {"commands": [{"command": "true", **ok}, {}]}):
            texts.append((op, body))
    good = {"command": "/bin/true", **ok}
    values = [None, 0, 1, -1, 1.5, "", "x", True, False, [], {}, ["a"], [1], {"A": "b"}, {"A": 1}, {"": "x"}, {"A=B": "x"}, {"A\0": "x"},
              {"A": "x\0"}, {"A" * 257: "x"}, {"A": "x" * 262145}, 1e300, 600001, "a\0b"]
    for key in ("command", "cwd", "args", "env", "input", "loginEnv", "timeoutMs", "maxInputBytes", "maxOutputBytes", "unknown"):
        for value in values:
            if key == "loginEnv" and value is True:
                continue
            texts.append(("/v1/process/exec", good | {key: value}))
    texts += [("/v1/process/exec", good | {"input": "x" * 1048577}), ("/v1/process/exec", good | {"input": "é" * 524289}),
              ("/v1/process/exec", good | {"input": "x" * 1048576})]
    forge = {"command": "/missing" + FORGE, "cwd": "/", "args": ["--forge-http-stdio"]}
    for limits in ({}, {"maxInputBytes": 8388608}, {"maxInputBytes": 8388609}, {"maxOutputBytes": 71303168}, {"maxOutputBytes": 71303169},
                   {"maxInputBytes": 0}, {"maxInputBytes": 1, "input": "xx"}, {"args": []}, {"command": "x" + FORGE, "maxInputBytes": 5}):
        texts.append(("/v1/process/exec", forge | limits))
        texts.append(("/v1/process/batch", {"commands": [forge | limits]}))
    with service(pair.rust, root, env) as left, service(pair.blood, root, env) as right:
        identical("commands hello", left.hello, right.hello)
        pair.record("commands.hello")
        for op, body in texts:
            replies = both(left, right, op, body)
            try:
                identical("commands.validation", *replies)
            except AssertionError as error:
                raise AssertionError(f"{op} {str(body)[:300]}") from error
            pair.record("commands.validation")


def frames(pair, root, env):
    base = b'{"id":"a","op":"/v1/nope","body":{}}'
    big = lambda size, **extra: compact(dict(id="b", op="/v1/process/exec", body=dict(
        command="/missing" + FORGE, cwd="/", args=["--forge-http-stdio"], maxInputBytes=8388608, maxOutputBytes=71303168, input="x" * size) | extra))
    cases = [b"", base, base[:-1] + b"\n", b"\n", b"5\n", b"[]\n", b'["p","/v1/nope",{}]\n', b'["p","/v1/nope"]\n', b'["p","/v1/nope",{},1]\n',
             b'{"id":"","op":"x","body":1}\n', b'{"id":5,"op":"x","body":1}\n', b'{"id":"x","op":"x"}\n', b'{"id":"x","op":"x","body":null,"more":1}\n',
             b'{"id":"x","id":"y","op":"x","body":1}\n', compact(dict(id="i" * 128, op="o" * 128, body=1)) + b"\n",
             compact(dict(id="i" * 129, op="o", body=1)) + b"\n", compact(dict(id="i", op="o" * 129, body=1)) + b"\n", base + b"\xff\n",
             base.ljust(2098176) + b"\n", base.ljust(2098177) + b"\n", big(3 << 20) + b"\n", big(3 << 20, args=[]) + b"\n",
             big(3 << 20, maxInputBytes=8388607) + b"\n", big(8388608) + b"\n", big(8388609) + b"\n"]
    for raw in cases:
        def exercise(binary):
            with running([binary, "--commands-v1"], root, env) as child:
                line(child.stdout)
                child.stdin.write(raw)
                child.stdin.flush()
                # A rejected frame ends the service without waiting for EOF.
                reply = None
                if raw.endswith(b"\n"):
                    reply = line(child.stdout, 10)
                out, _ = finish_input(child, 10)
                return reply, out, child.returncode
        try:
            pair.compare("commands.frames", exercise)
        except (AssertionError, TimeoutError) as error:
            raise AssertionError(f"frame {raw[:120]!r} ({len(raw)} bytes)") from error


def processes(pair, root, env):
    sh = lambda script, **extra: dict(command="sh", cwd=str(root), args=["-c", script]) | extra
    cases = [sh("printf '%s' \"$HOME|$PWD\""), sh("cat", input="héllo\n" * 9), sh("exit 7"), sh("printf out; printf err >&2; exit 3"),
             sh("kill -TERM $$"), sh("kill -HUP $$"), sh("kill -INT $$"), sh("kill -QUIT $$"), sh("kill -PIPE $$"), sh("kill -USR1 $$"), sh("kill -9 $$"),
             sh("printf '\\377\\376ok\\0\\001\\033'"), sh("sleep 9", timeoutMs=1), sh("trap '' TERM; echo started; sleep 9", timeoutMs=1000),
             sh("exec <&-; sleep 0.1; echo closed", input="x" * 1000000), sh("wc -c", input="y" * 1048576), dict(command="nope-missing", cwd="/", args=[]),
             dict(command="/etc/passwd", cwd="/", args=[]), dict(command="/bin", cwd="/", args=[]), sh("true", cwd="/missing/dir"),
             sh("printf '%s' \"$A$GIT_DIR$PORACODE_HOOK_SECRET$GIT_OPTIONAL_LOCKS\"", env={"A": "é ü", "GIT_DIR": "given"}),
             sh("printf '%s' \"$GIT_DIR$PORACODE_HOOK_SECRET$KEEP\""), sh("env | sort | cut -d= -f1", env={"PATH": "/usr/bin:/bin"}),
             dict(command="printf", cwd="/", args=["%s|", "a b", "", "$HOME", "é"]), dict(command="sh", cwd="/", args=["-c", "true"], env={"PATH": "/missing"}),
             sh("head -c 52428800 /dev/zero | tr '\\0' z | md5sum"), sh("(sleep 5; echo late) & echo now"), sh("ps -o pgid= -p $$ | tr -d ' ' | grep -qx $$ && echo leader"),
             sh("cat /proc/self/status | grep -E 'Sig(Blk|Ign)'"), sh("ls /proc/self/fd | wc -l"), sh("read x; echo \"[$x]\"")]
    env = env | {"GIT_DIR": "/leaked", "PORACODE_HOOK_SECRET": "leaked", "KEEP": "kept", "bad-name": "x"}
    with service(pair.rust, root, env) as left, service(pair.blood, root, env) as right:
        for body in cases:
            replies = both(left, right, "/v1/process/exec", body)
            try:
                identical("commands.process", *replies)
            except AssertionError as error:
                raise AssertionError(str(body)[:300]) from error
            pair.record("commands.process")
        for body in ({"cwd": str(root)}, {"cwd": "/", "args": ["ignored"], "command": "ignored"}, {"cwd": str(root), "loginEnv": 1}):
            identical("commands.version", *both(left, right, "/v1/gh/version", body))
            pair.record("commands.version")
        identical("commands.git", *both(left, right, "/v1/git/exec", dict(cwd="/", args=["--version"])))
        pair.record("commands.git")
        batches = [[sh(f"sleep 0.{9 - i}; printf {i}") for i in range(9)], [sh("exit 1"), sh("sleep 9"), dict(command="nope-missing", cwd="/", args=[])],
                   [sh("printf x")] * 40]
        for commands in batches:
            identical("commands.batch", *both(left, right, "/v1/process/batch", dict(timeoutMs=1500, commands=commands)))
            pair.record("commands.batch")
        identical("commands.batch", *both(left, right, "/v1/git/batch", dict(commands=[dict(cwd="/", args=["--version"]), dict(cwd="/", args=["nope"])])))
        pair.record("commands.batch")


def outcome(raw):
    data = json.loads(raw)
    identical("large reply accepted", True, data["ok"])
    result = data["data"]
    return len(result["stdout"]), len(result["stderr"]), {k: v for k, v in result.items() if k not in ("stdout", "stderr")}


def limits(pair, root, env):
    sh = lambda script, **extra: dict(command="sh", cwd="/", args=["-c", script]) | extra
    helper = root / FORGE.lstrip("/")
    helper.parent.mkdir(parents=True)
    helper.write_text("#!/bin/sh\nhead -c 60000000 /dev/zero | tr '\\0' f\nsleep 1\n")
    helper.chmod(0o755)
    with service(pair.rust, root, env) as left, service(pair.blood, root, env) as right:
        for script in ("head -c 52428800 /dev/zero | tr '\\0' a", "head -c 52428801 /dev/zero | tr '\\0' a; sleep 9", "head -c 60000000 /dev/zero | tr '\\0' a >&2; sleep 9"):
            identical("output limit", *map(outcome, both(left, right, "/v1/process/exec", sh(script))))
            pair.record("commands.output-limit")
        forge = dict(command=str(helper), cwd="/", args=["--forge-http-stdio"])
        for limit in (71303168, 1000, None):
            identical("forge limit", *map(outcome, both(left, right, "/v1/process/exec", forge | ({"maxOutputBytes": limit} if limit else {}))))
            pair.record("commands.output-limit")
        # NUL bytes grow sixfold on the wire and pass the reply limit.
        replies = both(left, right, "/v1/process/exec", sh("head -c 30000000 /dev/zero"))
        identical("reply overflow", *replies)
        identical("reply code", "EOVERFLOW", json.loads(replies[0])["code"])
        pair.record("commands.reply-overflow")
        # The members of a batch share one output budget.
        body = dict(commands=[sh("head -c 40000000 /dev/zero | tr '\\0' b")] * 3)
        for reply in both(left, right, "/v1/process/batch", body):
            sizes = [len(item["stdout"]) for item in json.loads(reply)["data"]["results"]]
            identical("batch budget", 104857600, sum(sizes))
        pair.record("commands.batch-budget")


def custody(pair, root, env):
    def orphans(binary):
        mark = root / f"orphans-{binary.parent.name}"
        with service(binary, root, env) as arm:
            script = f"for i in 1 2 3; do setsid sh -c 'echo $$ >> {mark}; exec sleep 60' </dev/null >/dev/null 2>&1 & done; sleep 0.4"
            reply = json.loads(arm.ask("/v1/process/exec", dict(command="sh", cwd="/", args=["-c", script])))
            pids = [int(x) for x in mark.read_text().split()]
            mark.unlink()
            return reply["data"], len(pids), [alive(p) for p in pids]
    result = pair.compare("commands.orphans", orphans)
    identical("orphans were killed", [False] * 3, result[2])

    def revoked(binary):
        mark = root / f"revoked-{binary.parent.name}"
        with running([binary, "--commands-v1"], root, env) as child:
            arm = Service(child)
            for i in range(6):
                arm.send("/v1/process/exec", dict(command="sh", cwd="/", args=["-c", f"echo $$ >> {mark}; sleep 60"]))
            deadline = time.monotonic() + 8
            while (not mark.exists() or len(mark.read_text().split()) < 4) and time.monotonic() < deadline:
                time.sleep(0.02)
            time.sleep(0.2)
            pids = [int(x) for x in mark.read_text().split()]
            started = time.monotonic()
            out, _ = finish_input(child, 10)
            require(time.monotonic() - started < 3, "cancellation was slow")
            mark.unlink()
            return out, child.returncode, len(pids), [alive(p) for p in pids]
    identical("four workers, all revoked", (b"", 0, 4, [False] * 4), pair.compare("commands.revoked", revoked))

    def busy(binary):
        with running([binary, "--commands-v1"], root, env) as child:
            arm = Service(child)
            for _ in range(4):
                arm.send("/v1/process/exec", dict(command="sleep", cwd="/", args=["30"]))
            time.sleep(0.4)
            for _ in range(35):
                arm.send("/v1/process/exec", dict(command="sleep", cwd="/", args=["30"]))
            return [line(child.stdout, 8) for _ in range(3)]
    pair.compare("commands.busy", busy)

    def parallel(binary):
        with service(binary, root, env) as arm:
            started = time.monotonic()
            for i in range(8):
                arm.send("/v1/process/exec", dict(command="sh", cwd="/", args=["-c", f"sleep 0.5; echo {i}"]))
            replies = sorted(line(arm.child.stdout) for _ in range(8))
            return replies, round((time.monotonic() - started) / 0.5)

    def pipelined(binary):
        """Requests that need no process finish at once. Their replies must not wait for other activity."""
        with service(binary, root, env) as arm:
            arm.ask("/v1/forge/environment", {})
            replies = []
            for op, body in (("/v1/forge/environment", {}), ("/v1/git/batch", dict(commands=[])), ("/v1/process/exec", dict(command="true", cwd="/", args=["a\0b"]))):
                first = arm.count + 1
                arm.count += 12
                arm.write(b"".join(compact(dict(id=f"r{first + i}", op=op, body=body)) + b"\n" for i in range(12)))
                replies.append(sorted(line(arm.child.stdout, 3) for _ in range(12)))
            return replies
    pair.compare("commands.pipelined", pipelined)

    # sudo itself keeps the real user, which may still kill it. This copy
    # becomes root and then runs the command in the same process. Only this
    # user can reach it, and it goes away with the fixture.
    become = root / "become"
    sp.run(["sudo", "-n", "install", "-m", "4750", "-g", str(os.getgid()), shutil.which("setpriv"), become], check=True)

    def unkillable(binary):
        """A process that outlives its kill, here one of another user, holds up neither other replies nor other kills."""
        stuck = dict(command=str(become), cwd="/", args=["--reuid=0", "--regid=0", "--clear-groups", "sleep", "4"], timeoutMs=1000)
        with service(binary, root, env) as arm:
            started = time.monotonic()
            arm.send("/v1/process/exec", stuck)
            arm.send("/v1/process/exec", dict(command="sh", cwd="/", args=["-c", "sleep 1.2; echo free"]))
            replies = [line(arm.child.stdout, 10)]
            require(time.monotonic() - started < 3, "one stuck command held up another")
            replies.append(line(arm.child.stdout, 10))
            require(b'"timedOut":true' in replies[1] and time.monotonic() - started > 3.5, "the command could be killed")
        with service(binary, root, env) as arm:
            pid = root / "sibling"
            pid.unlink(missing_ok=True)
            arm.send("/v1/process/exec", stuck | dict(timeoutMs=9000))
            arm.send("/v1/process/exec", dict(command="sh", cwd="/", args=["-c", f"echo $$ > '{pid}.new'; mv '{pid}.new' '{pid}'; exec sleep 30"]))
            deadline = time.monotonic() + 10
            while not pid.exists():
                require(time.monotonic() < deadline, "the sibling did not start")
                time.sleep(0.01)
            arm.child.stdin.close()
            time.sleep(1)
            # An ended process that nobody has collected yet has no command line.
            with contextlib.suppress(FileNotFoundError, ProcessLookupError):
                require(not Path(f"/proc/{int(pid.read_text())}/cmdline").read_bytes(), "one stuck command held up the end of another")
            require(arm.child.poll() is None, "the command could be killed")
        return replies
    pair.compare("commands.unkillable", unkillable)
    become.unlink()
    identical("two rounds of four", 2, pair.compare("commands.parallel", parallel)[1])


def login(pair, root, env):
    home = root / "login home"
    home.mkdir()
    (home / ".profile").write_text("echo noise\nexport FROM_PROFILE='multi\nline'\nexport GITLAB_TOKEN=synthetic\nexport GIT_DIR=/leaked\nexport GITEA_HOST=\n")
    (home / ".bash_profile").write_text(". ~/.profile\n")
    show = dict(command="sh", cwd="/", args=["-c", "printf '%s' \"$FROM_PROFILE|$GIT_DIR|$GITLAB_TOKEN\""])
    fake = root / "fake-shell"
    fake.write_text("#!/bin/sh\nsleep 0.3\necho x >> \"$COUNT_FILE\"\nprintf 'login noise\\nA=1\\0009bad=x\\000EMPTY=\\000_v=ok\\000B=a=b\\000HOME=/h\\000TEA_CONFIG=t\\000'\n")
    fake.chmod(0o755)
    broken = root / "broken-shell"
    broken.write_text("#!/bin/sh\nexit 3\n")
    broken.chmod(0o755)
    for shell in (None, "/bin/sh", "/bin/bash", str(fake), str(broken), "relative", "/missing/shell"):
        def exercise(binary):
            count = root / f"count-{binary.parent.name}"
            values = {k: v for k, v in env.items() if k != "SHELL"} | {"HOME": str(home), "COUNT_FILE": str(count), "GIT_SSH": "own-ssh"}
            if shell:
                values["SHELL"] = shell
            with service(binary, root, values) as arm:
                for _ in range(3):
                    arm.send("/v1/process/exec", show | {"loginEnv": True})
                arm.send("/v1/forge/environment", None)
                arm.send("/v1/process/batch", dict(commands=[show, show | {"loginEnv": True}]))
                replies = sorted(line(arm.child.stdout, 20) for _ in range(5))
            captures = len(count.read_text().split()) if count.exists() else 0
            if count.exists():
                count.unlink()
            return replies, captures
        result = pair.compare("commands.login", exercise)
        if shell == str(fake):
            identical("one capture serves every request", 1, result[1])


COMMIT = re.compile(rb'"commit":"[0-9a-f]{40}"')


def checkpoints(pair):
    with git_sandbox() as (root, env):
        env = env | {"HOME": str(root / "home")}

        def git(repo, *args, **extra):
            return sp.run(["git", "-C", str(repo), *args], env=env, check=True, capture_output=True, **extra).stdout

        def exercise(binary, *, commits, identity, linked):
            repo = root / f"{binary.parent.name} repo é"
            base = repo
            git(root, "init", "-q", "-b", "main", str(repo))
            if identity:
                git(repo, "config", "user.name", "Fixture")
                git(repo, "config", "user.email", "fixture@example.test")
            (repo / "tracked").write_text("before\n")
            (repo / ".gitignore").write_text("ignored\n")
            fixture = ["-c", "user.name=F", "-c", "user.email=f@example.test"]
            if commits:
                git(repo, "add", ".")
                git(repo, *fixture, "commit", "-qm", "first", )
                if linked:
                    repo = root / f"{binary.parent.name} linked"
                    git(base, "worktree", "add", "-q", "--detach", str(repo))
                (repo / "tracked").write_text("after\n")
            (repo / "staged").write_text("staged\n")
            git(repo, "add", "staged")
            (repo / "untracked é").write_text("new\n")
            (repo / "ignored").write_text("no\n")
            index = Path(git(repo, "rev-parse", "--path-format=absolute", "--git-path", "index").decode().strip())
            before = index.read_bytes(), git(repo, "status", "--porcelain")
            with service(binary, root, env) as arm:
                metadata = {"z": 1, "a": {"y": "é\n", "x": [1.0, None]}, "threadId": "t"}
                name = "refs/poracode/checkpoints/thread_1/snap-2"
                replies = [arm.ask("/v1/git/checkpoint-snapshot", dict(projectRoot=str(repo) + "/x/../", ref=name, metadata=metadata)) for _ in range(2)]
            identical("user index and status unchanged", before, (index.read_bytes(), git(repo, "status", "--porcelain")))
            identical("no temporary index", [], [p.name for p in index.parent.iterdir() if ".poracode-" in p.name])
            raw = git(repo, "cat-file", "commit", name).decode()
            raw = re.sub(r"(?m)^parent [0-9a-f]{40}$", "parent P", re.sub(r"\d{10} [+-]\d{4}", "TIME", raw))
            tree = git(repo, "ls-tree", "-r", name)
            identical("reference is the last reply", git(repo, "rev-parse", name).strip().decode(), json.loads(replies[1])["data"]["commit"])
            for used in {base, repo}:
                sp.run(["rm", "-rf", str(used)], check=True)
            return [COMMIT.sub(b'"commit":"C"', r) for r in replies], raw, tree
        for options in (dict(commits=True, identity=True, linked=False), dict(commits=False, identity=True, linked=False),
                        dict(commits=True, identity=False, linked=False), dict(commits=True, identity=True, linked=True)):
            result = pair.compare("commands.checkpoint", lambda b: exercise(b, **options))
            require("untracked" in result[2].decode() and "ignored" not in result[2].decode().replace(".gitignore", ""), "wrong snapshot content")

        plain = root / "plain"
        plain.mkdir()
        with service(pair.rust, root, env) as left, service(pair.blood, root, env) as right:
            good = dict(projectRoot=str(plain), ref="refs/poracode/checkpoints/a/b", metadata={})
            for change in ({}, {"projectRoot": "relative"}, {"projectRoot": ""}, {"projectRoot": "/a\0"}, {"projectRoot": None}, {"projectRoot": "/missing"},
                           {"projectRoot": "/../../"}, {"ref": "refs/heads/main"}, {"ref": "refs/poracode/checkpoints/a"}, {"ref": "refs/poracode/checkpoints/a/b/c"},
                           {"ref": "refs/poracode/checkpoints/../b"}, {"ref": "refs/poracode/checkpoints/a/é"}, {"ref": None}, {"metadata": []}, {"metadata": None}):
                identical("commands.checkpoint-errors", *both(left, right, "/v1/git/checkpoint-snapshot", good | change))
                pair.record("commands.checkpoint-errors")


def fuzzed(pair, root, env):
    rng = random.Random(5)
    source = compact(dict(id="x", op="/v1/process/exec", body=dict(command="true", cwd="/", args=["a"], env={"A": "b"}, timeoutMs=5)))
    for _ in range(40):
        i = rng.randrange(len(source))
        raw = source[:i] + bytes([rng.randrange(256)]) + source[i + 1:]

        def exercise(binary):
            p = sp.run([binary, "--commands-v1"], input=raw + b"\n", capture_output=True, cwd=root, env=env, timeout=10)
            # A valid request can be revoked by the end of the input first.
            return p.returncode, p.stdout.splitlines()[0]
        pair.compare("commands.mutations", exercise)


def isolated_group(pair, groups):
    with sandbox("wslexec") as (root, env):
        env = env | {"PATH": "/usr/bin:/bin", "SHELL": "/bin/sh"}
        for group in groups:
            group(pair, root, env)


def run(pair):
    # Independent services. Each group has its own processes and directories.
    with futures.ThreadPoolExecutor(3) as pool:
        jobs = [pool.submit(isolated_group, pair, groups) for groups in
                ((limits,), (validation, frames, fuzzed), (processes, custody, login))]
        jobs.append(pool.submit(checkpoints, pair))
        for job in jobs:
            job.result()
