"""Drive identical request sequences against twin roots and compare replies and trees."""
from __future__ import annotations

import base64
import contextlib
import json
import os
import random
import re
import shutil
import stat
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

from lab import compact, finish_input, identical, line, require, running, sandbox

STAMP = 1_700_000_123_456_789_012
MTIME = re.compile(rb'"mtimeMs":[0-9.e+]+')
MAX_LINE = 16 * 1024 * 1024


def without_openat2():
    """WSL 1 has no openat2. Refuse it with ENOSYS in the child only."""
    import ctypes
    import struct
    number = 437  # The same on every Linux architecture.
    ops = [(0x20, 0, 0, 0), (0x15, 0, 1, number), (0x06, 0, 0, 0x00050000 | 38), (0x06, 0, 0, 0x7FFF0000)]
    code = ctypes.create_string_buffer(b"".join(struct.pack("HBBI", *op) for op in ops))
    program = ctypes.create_string_buffer(struct.pack("HxxxxxxP", len(ops), ctypes.addressof(code)))
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(22, 2, program, 0, 0):
        raise OSError(ctypes.get_errno(), "seccomp")


class Session:
    def __init__(self, child, root):
        self.child, self.root, self.id = child, root, 0

    def raw(self, data):
        self.child.stdin.write(data)
        self.child.stdin.flush()
        try:
            reply = line(self.child.stdout, timeout=5)
        except TimeoutError as error:
            raise AssertionError(f"no reply from {self.child.args[0]} to {data[:200]!r}") from error
        return reply.replace(str(self.root).encode(), b"ROOT")

    def ask(self, kind, path=None, **fields):
        self.id += 1
        request = dict(protocolVersion=2, id=self.id, kind=kind, projectRoot=str(self.root))
        if path is not None:
            request["path"] = path
        return self.raw(compact(request | fields) + b"\n")


@contextlib.contextmanager
def session(binary, root, env, cwd, legacy):
    argv = [binary, "--serve-v2"]
    if legacy:
        script = "import os, sys; from verify_wslfs import without_openat2 as f; f(); os.execv(sys.argv[1], sys.argv[1:])"
        argv = [sys.executable, "-c", script, *map(str, argv)]
        env = env | {"PYTHONPATH": str(Path(__file__).parent), "PYTHONDONTWRITEBYTECODE": "1"}
    with running(argv, cwd, env) as child:
        yield Session(child, root)
        out, err = finish_input(child, 10)
        require(child.returncode == 0 and not out and not err, f"daemon exit {child.returncode}: {out[:200]!r} {err[:200]!r}")


def b64(data):
    return base64.b64encode(data).decode()


def populate(root, outside):
    root.mkdir()
    outside.mkdir()
    (outside / "secret").write_bytes(b"outside")
    for folder in ("src/deep/er", "empty", ".git/refs", "only-git/.git", "node_modules/pkg", "mode 中文"):
        (root / folder).mkdir(parents=True)
    for name, data in {"a.txt": b"hello", "zero": b"", "src/b.bin": bytes(range(256)) * 300, "src/deep/session": b"1",
                       "src/deep/er/session": b"22", "src/session": b"333", ".git/HEAD": b"ref", "node_modules/pkg/session": b"x",
                       "mode 中文/é \"q\"\n.txt": b"q"}.items():
        (root / name).write_bytes(data)
    links = {"link-file": "a.txt", "link-dir": "src", "link-abs": str(root / "src/deep"), "link-up": "src/../a.txt", "loop": "loop",
             "link-out": "../outside", "link-out-file": str(outside / "secret"), "dangling": "missing", "src/deep/up": "../../a.txt",
             "src/deep/escape": "../../../outside", "chain1": "chain2", "chain2": "link-dir/deep", "link-root": str(root), "link-git": ".git",
             "link-colon": "a:b", "link-abs-out": "/", "link-dot": "./src/./deep/"}
    for name, target in links.items():
        (root / name).symlink_to(target)
    os.mkfifo(root / "fifo")
    os.link(root / "a.txt", root / "hard")
    (root / "locked").mkdir()
    (root / "locked/x").write_bytes(b"x")
    (root / "locked").chmod(0)
    with contextlib.suppress(OSError):
        os.mkdir(os.fsencode(root) + b"/bad-\xff")
    order = sorted(root.rglob("*"), key=lambda p: str(p))
    for index, path in enumerate(order):
        with contextlib.suppress(OSError):
            os.utime(path, ns=(STAMP, STAMP + index * 1_000_001), follow_symlinks=False)
    os.utime(root, ns=(STAMP, STAMP))


def tree(root):
    result = []
    for base, folders, files in os.walk(os.fsencode(root)):
        for name in sorted(folders + files):
            path = os.path.join(base, name)
            meta = os.lstat(path)
            content = os.readlink(path) if stat.S_ISLNK(meta.st_mode) else None
            if stat.S_ISREG(meta.st_mode):
                with open(path, "rb") as stream:
                    content = stream.read()
            relative = os.path.relpath(path, os.fsencode(root))
            result.append((relative, meta.st_mode, content if content is None else content.replace(os.fsencode(root.parent), b"PARENT")))
    return sorted(result, key=lambda item: item[0])


class Twin:
    """The same requests, one at a time, on equal but separate roots."""

    def __init__(self, pair, left, right, prefix):
        self.pair, self.left, self.right, self.prefix = pair, left, right, prefix

    def ask(self, name, kind, path=None, *, fresh=False, **fields):
        # A write stamps the current time. Mask only those replies.
        replies = [arm.ask(kind, path, **{k: v(arm.root) if callable(v) else v for k, v in fields.items()}) for arm in (self.left, self.right)]
        if fresh:
            replies = [MTIME.sub(b'"mtimeMs":0', reply) for reply in replies]
        self.record(name, replies, (kind, path, fields))
        return json.loads(replies[0])

    def raw(self, name, data):
        replies = [arm.raw(data) for arm in (self.left, self.right)]
        self.record(name, replies, data[:200])
        return json.loads(replies[0])

    def record(self, name, replies, request):
        try:
            identical(name, *replies)
        except AssertionError as error:
            raise AssertionError(f"{name} {str(request)[:300]}") from error
        self.pair.record(self.prefix + name)

    def trees(self, name):
        identical(name, tree(self.left.root), tree(self.right.root))
        self.pair.record(self.prefix + "tree-state")


@contextlib.contextmanager
def twins(pair, legacy=False):
    with sandbox("wslfs") as (scratch, env):
        # Keep both roots at the same length: absolute links contain them.
        arms = []
        for arm in ("rust ", "blood"):
            (scratch / arm).mkdir()
            populate(scratch / arm / "root", scratch / arm / "outside")
            arms.append(scratch / arm / "root")
        env["HOME"] = "/home/fixture \"é\""
        try:
            with session(pair.rust, arms[0], env, scratch, legacy) as left, session(pair.blood, arms[1], env, scratch, legacy) as right:
                yield Twin(pair, left, right, "legacy-" if legacy else "")
        finally:
            for root in arms:
                with contextlib.suppress(OSError):
                    (root / "locked").chmod(0o700)


PATHS = ["", "a.txt", "zero", "src", "src/", "src//b.bin", "src/./b.bin", "./a.txt", ".", "..", "../outside/secret", "src/../a.txt",
         "/etc/passwd", "missing", "missing/x", "a.txt/x", "link-file", "link-dir", "link-dir/b.bin", "link-abs", "link-abs/session",
         "link-up", "loop", "loop/x", "link-out", "link-out/secret", "link-out-file", "dangling", "src/deep/up", "src/deep/escape/secret",
         "chain1", "chain1/session", "chain1/up", "link-root", "link-root/a.txt", "link-root/link-root/src/session", "link-git/HEAD",
         "link-colon", "link-abs-out", "link-dot", "link-dot/session", "locked", "locked/x", "a:b", "a\\b", "x" * 256, "y/" * 40,
         ".git/HEAD", "mode 中文/é \"q\"\n.txt", "hard", "...", " ", "src/deep/er/../session"]


def reading(twin):
    for path in [*PATHS, "y/" * 3000]:
        if path != "fifo":
            twin.ask("read", "read", path)
        twin.ask("stat", "stat", path)
        twin.ask("stat", "stat", path, follow=False)
        twin.ask("readdir", "readdir", path)
        twin.ask("readdir-children", "readdir", path, includeChildCount=True)
        twin.ask("find", "find", path)
    twin.ask("stat", "stat", "fifo", follow=False)
    for size in (0, 1, 4, 5, 6, 76799, 76800, 2 ** 64 - 1):
        for path in ("a.txt", "zero", "src/b.bin", "src"):
            twin.ask("read-limit", "read", path, maxBytes=size)
    for limit in (None, 0, 1, 2, 3, 5, 9, 100000):
        for options in ({}, {"newestFirst": True}, {"fileName": "session"}, {"fileName": "session", "newestFirst": True},
                        {"fileName": "", "ignore": ["node_modules", ".git", "src"]}, {"newestFirst": True, "ignore": ["deep"]}):
            twin.ask("find-options", "find", "", maxEntries=limit, **options)
    for base in ("src", "link-dir", "link-abs", "chain1", "link-out"):
        twin.ask("find-options", "find", base, newestFirst=True, maxEntries=2)


def changing(twin):
    data = b64(b"new content")
    for path in PATHS:
        twin.ask("write-new", "writeNew", path, contentBase64=data, fresh=True)
        twin.ask("write", "write", path, contentBase64=data, fresh=True)
    twin.trees("written trees")
    for path in PATHS + ["empty/n", "empty/a/b/c", "a.txt/sub", "link-dir/made", "link-out/made", "fifo/x"]:
        twin.ask("mkdir", "mkdir", path)
        twin.ask("mkdir-recursive", "mkdir", path, recursive=True)
    twin.trees("created trees")
    meta = twin.ask("stat", "stat", "src/deep/session", follow=False)["result"]["mtimeMs"]
    for delta in (0, 1, -1, 1.5, -1.5, 1e6, -meta, 1e25):
        twin.ask("mtime-fence", "write", "src/deep/session", contentBase64=data, expectedMtimeMs=meta + delta, fresh=True)
        for arm in (twin.left, twin.right):
            os.utime(arm.root / "src/deep/session", ns=(STAMP, STAMP + 5_000_005))
        meta = twin.ask("stat", "stat", "src/deep/session", follow=False)["result"]["mtimeMs"]
    for text in ("", "AA==", "AA", "AAA", "A", "AB==", "A===", "AA=A", "AAAA\n", "A-AAAAAA", "AAAAAA==AA==", "=", "====", "éé==", "AAAA AAAA",
                 "A" * 65 + "!" + "A" * 30, "/+9=", "AAAAAAA", "AAAAA", "AAAAAAAAB="):
        twin.ask("base64", "write", "zero", contentBase64=text, fresh=True)
        twin.ask("base64", "read", "zero", fresh=True)
    rng = random.Random(9)
    for _ in range(150):
        text = "".join(rng.choice("ABgw/+=\n-é") for _ in range(rng.randrange(1, 14)))
        twin.ask("base64", "write", "zero", contentBase64=text, fresh=True)
    big = b64(random.Random(3).randbytes(3_000_000))
    twin.ask("large-content", "write", "src/large", contentBase64=big)
    twin.ask("large-content", "writeNew", "src/large", contentBase64=big, fresh=True)
    reply = twin.ask("large-content", "read", "src/large", fresh=True)
    # Kernels without openat2 cannot follow links safely, so reads are refused there.
    identical("large reply", None if twin.prefix else big, reply.get("result", {}).get("contentBase64"))
    pairs = [("a.txt", "moved"), ("missing", "x"), ("moved", "src"), ("src", "moved"), ("moved", "empty/inside"), ("link-file", "x"),
             ("empty/inside", "link-dir"), ("empty/inside", "link-dir/x"), ("link-dir/session", "x"), ("src/deep", "src/deep/er/loop"),
             ("empty/inside", "missing/x"), ("only-git", "empty"), ("only-git", "replaced"), ("", "x"), ("x", ""), ("../outside", "x"),
             ("replaced", "../outside/x"), ("empty/inside", "dangling"), ("empty/inside", "a:b"), ("hard", "zero"),
             ("empty/inside", "empty/inside"), ("fifo", "pipe"), ("/etc/passwd", "x"), ("locked/x", "x")]
    for kind in ("rename", "moveNoReplace"):
        for source, target in pairs:
            twin.ask(kind, kind, **{"from": source, "to": target})
        twin.ask(kind, kind, **{"to": "x"})
        twin.ask(kind, kind, **{"from": "x"})
    twin.trees("moved trees")
    for options in ({}, {"force": True}, {"recursive": True}, {"recursive": True, "force": True}):
        for path in [p for p in PATHS if p not in ("src", "src/", "link-root")] + ["empty", "replaced", "pipe", "src/deep", "node_modules"]:
            twin.ask("rm", "rm", path, **options)
    twin.trees("pruned trees")
    twin.ask("rm", "rm", "src", recursive=True)
    twin.trees("final trees")


def protocol(twin):
    twin.ask("home", "home")
    for kind in ("", "Read", "unlink", "é"):
        twin.ask("unknown-verb", kind, "a.txt")
    for verb in ("read", "write", "writeNew", "mkdir", "rm", "rename", "moveNoReplace", "find", "stat", "readdir"):
        for request in ({}, {"projectRoot": "relative"}, {"projectRoot": "/missing/root"}, {"projectRoot": "/etc/passwd"}, {"projectRoot": "/a\0b"},
                        {"projectRoot": "/" + "x" * 5000}, {"projectRoot": "/"}, {"projectRoot": "/", "contentBase64": "!"}):
            twin.raw("arguments", compact(dict(protocolVersion=2, id=1, kind=verb) | request) + b"\n")
    base = dict(protocolVersion=2, id=3, kind="home")
    fields = ["protocolVersion", "id", "kind", "projectRoot", "path", "from", "to", "contentBase64", "expectedMtimeMs", "maxBytes",
              "recursive", "force", "follow", "includeChildCount", "maxEntries", "ignore", "fileName", "newestFirst", "unknown"]
    values = [None, 0, -1, 1, 1.5, 4294967295, 4294967296, 18446744073709551615, 18446744073709551616, "", "x\"é", True, [], ["a"], [1], {}, {"a": [1]}]
    for name in fields:
        for value in values:
            twin.raw("request-types", compact(base | {name: value}) + b"\n")
        twin.raw("request-types", compact(base)[:-1] + b',"' + name.encode() + b'":1,"' + name.encode() + b'":2}\n')
    whole = [2, 3, "home", None, None, None, None, None, None, None, None, None, None, None, None, [], None, None]
    for n in range(len(whole) + 1):
        twin.raw("positional", compact(whole[:n]) + b"\n")
    twin.raw("positional", compact(whole + [1]) + b"\n")
    good = compact(base)
    rng = random.Random(77)
    broken = [good[:i] for i in range(1, len(good))]
    for _ in range(150):
        i = rng.randrange(len(good))
        broken.append(good[:i] + bytes([rng.randrange(32, 127)]) + good[i + 1:])
    broken += [b"null", b"5", b'"x"', good + b"x", b" \t" + good + b" \r", b'{"protocolVersion":2,"id":1,"kind":"\\ud800"}',
               b'{"x":"\\ud800","protocolVersion":2,"id":1,"kind":"home"}', b"[" * 200, b'{"id":1e999}', "\u2003".encode() + good]
    for data in broken:
        twin.raw("malformed", data + b"\n")
    # Blank and undecodable lines have no reply. The next request must.
    twin.raw("silent-lines", b"\n  \n\xff\xfe\n" + good + b"\n")


def lifecycle(pair):
    def invoke(binary, args, data):
        with sandbox("wslfs-cli") as (root, env):
            p = sp.run([binary, *args], input=data, capture_output=True, cwd=root, env=env | {"HOME": "/home/x"}, timeout=30)
            return p.returncode, sorted(p.stdout.splitlines()), p.stderr
    for args in ([], ["--serve-v1"], ["--hello", "x"], ["--serve-v2", "x"], ["-h"]):
        pair.compare("usage", lambda b: invoke(b, args, b""))
    # Every accepted request finishes after EOF, including an unterminated one.
    batch = b"\n".join(compact(dict(protocolVersion=2, id=i, kind="home")) for i in range(400))
    result = pair.compare("drain-after-eof", lambda b: invoke(b, ["--serve-v2"], batch))
    identical("drained replies", 400, len(result[1]))
    limit = compact(dict(protocolVersion=2, id=1, kind="home"))
    for size, code in ((MAX_LINE - 1, 0), (MAX_LINE, 1)):
        identical("line limit", code, pair.compare("line-limit", lambda b: invoke(b, ["--serve-v2"], limit.ljust(size) + b"\n"))[0])

    def concurrent(binary):
        with sandbox("wslfs-load") as (root, env):
            for i in range(60):
                (root / f"f{i}").write_bytes(bytes([i]) * 20000)
            requests = b"".join(compact(dict(protocolVersion=2, id=i, kind="read", projectRoot=str(root), path=f"f{i % 60}")) + b"\n" for i in range(900))
            p = sp.run([binary, "--serve-v2"], input=requests, capture_output=True, cwd=root, env=env, timeout=30)
            replies = {}
            for item in map(json.loads, p.stdout.splitlines()):
                replies[item["id"]] = item["result"]["contentBase64"]
            identical("complete frames", {i: b64(bytes([i % 60]) * 20000) for i in range(900)}, replies)
            return p.returncode, p.stderr
    pair.compare("concurrent-frames", concurrent)


def hidden_names(pair):
    """A NUL byte ends a path for the kernel. Such a name must never mean the project itself."""
    kinds = ("rm", "write", "writeNew", "mkdir", "read", "stat", "readdir", "find", "rename", "moveNoReplace")

    def outcome(binary):
        with sandbox("nul") as (root, env):
            project = root / "project"
            (project / "folder").mkdir(parents=True)
            (project / "folder/file").write_bytes(b"kept")
            with session(binary, project, env, root, False) as peer:
                replies = [peer.ask(kind, path, recursive=True, force=True, contentBase64="eA==", **{"from": path, "to": path})
                           for kind in kinds for path in ("x\0", "\0", "folder/\0", "folder\0/file")]
            identical("files after refused names", [b"kept"], [path.read_bytes() for path in project.rglob("*") if path.is_file()])
            return replies
    pair.compare("hidden-names", outcome)


def storm(pair):
    """A folder that keeps turning into a link must never lead a request outside."""
    def outcome(binary):
        with sandbox("wslfs-storm") as (root, env):
            project, outside = root / "project", root / "outside"
            (project / "a").mkdir(parents=True)
            outside.mkdir()
            kept = {name: f"outside {name}".encode() for name in ("f", "g", "deep")}
            for name, data in kept.items():
                (outside / name).write_bytes(data)
            (project / "link").symlink_to(outside)
            stop = threading.Event()

            def swap():
                while not stop.is_set():
                    with contextlib.suppress(OSError):
                        os.rename(project / "a", project / "folder")
                        os.rename(project / "link", project / "a")
                        os.rename(project / "a", project / "link")
                        os.rename(project / "folder", project / "a")
                    with contextlib.suppress(OSError):
                        # The helper may have removed the folder, or "a" is still the link.
                        (project / "a").mkdir()
                    swaps.append(None)

            swaps = []
            requests = []
            for index in range(3000):
                kind, extra = (("read", {}), ("write", {"contentBase64": b64(b"inside")}), ("writeNew", {"contentBase64": b64(b"inside")}), ("rm", {"force": True}), ("mkdir", {"recursive": True}),
                               ("rm", {"path": "a", "recursive": True, "force": True}))[index % 6]
                requests.append(compact(dict(protocolVersion=2, id=index, kind=kind, projectRoot=str(project), path=f"a/{('f', 'g', 'deep', 'new')[index % 4]}") | extra))
            swapper = threading.Thread(target=swap)
            swapper.start()
            try:
                done = sp.run([binary, "--serve-v2"], input=b"\n".join(requests) + b"\n", capture_output=True, cwd=root, env=env, timeout=60)
            finally:
                stop.set()
                swapper.join()
            require(len(swaps) > 100, f"the folder was exchanged only {len(swaps)} times")
            replies = [json.loads(text) for text in done.stdout.splitlines()]
            identical("replies in a storm", 3000, len(replies))
            require(not any(b"outside" in base64.b64decode((reply.get("result") or {}).get("contentBase64", "")) for reply in replies), "a request read outside its root")
            identical("files outside the root", kept, {path.name: path.read_bytes() for path in outside.iterdir()})
            return done.returncode, done.stderr

    pair.compare("rename-storm", outcome)


def benchmark(binary, root, env):
    """Create, read, inspect and remove files of 64 KiB through one daemon."""
    files = 150
    project = root / f"bench-{os.getpid()}"
    project.mkdir()
    data = b64(bytes(range(256)) * 256)
    start = time.perf_counter_ns()
    with session(binary, project, env, root, False) as peer:
        for n in range(files):
            for kind, extra in (("writeNew", {"contentBase64": data}), ("stat", {}), ("read", {}), ("rm", {})):
                reply = json.loads(peer.ask(kind, f"file-{n}", **extra))
                require("error" not in reply, f"{kind} failed: {str(reply)[:200]}")
    elapsed = (time.perf_counter_ns() - start) / 1e9
    project.rmdir()
    return "file_ops_per_s", 4 * files / elapsed


def run(pair):
    lifecycle(pair)
    hidden_names(pair)
    storm(pair)
    with twins(pair) as twin:
        protocol(twin)
        reading(twin)
        changing(twin)
    with twins(pair, legacy=True) as twin:
        reading(twin)
        changing(twin)
