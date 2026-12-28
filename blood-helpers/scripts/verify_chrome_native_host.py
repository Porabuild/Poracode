"""Compare native-messaging framing, origin checks, bridge discovery and deadlines."""
from __future__ import annotations

import concurrent.futures as futures
import json
import os
import shutil
import struct
import subprocess as sp
import time

from lab import WINDOWS, compact, identical, require, sandbox

ORIGIN = "chrome-extension://idhpcefbiobbcccipohielcldnhobcgm/"
SECOND = "chrome-extension://nebjdbpljbmgchnecchddbiondbcdbbd/"
REQUEST = {"type": "getBridges", "version": 1}
DEAD = 2147483646
LIMIT = 65536


def frame(body):
    return struct.pack("<I", len(body)) + body


def invoke(binary, args, data, root, env):
    p = sp.run([binary, *args], input=data, capture_output=True, cwd=root, env=env, timeout=10)
    return p.returncode, p.stdout, p.stderr


def decoded(result):
    code, out, err = result
    require(code == 0 and not err and len(out) == 4 + struct.unpack("<I", out[:4])[0], "invalid reply frame")
    return json.loads(out[4:])


def write(folder, name, entry, modified):
    path = folder / name
    path.write_bytes(entry if isinstance(entry, bytes) else compact(entry))
    os.utime(path, ns=(modified, modified))
    return path


def bridge(port, token, pid=None, version=1):
    return dict(version=version, port=port, token=token, pid=os.getpid() if pid is None else pid)


def discovery(pair, root, env):
    base = root / "bridge host 中文"
    folder = base / "bridges"
    env = env | {"PORACODE_CHROME_NATIVE_HOST_DIR": str(base)}
    ask = lambda name, args=(ORIGIN,), body=compact(REQUEST), env=env: pair.compare(
        name, lambda b: invoke(b, args, frame(body), root, env))
    identical("no directory", [], decoded(ask("missing-directory"))["bridges"])
    folder.mkdir(parents=True)
    identical("empty directory", [], decoded(ask("missing-directory"))["bridges"])
    second = 10 ** 9
    base_time = 1_700_000_000 * second
    # Below one microsecond, within the resolution of every tested filesystem.
    write(folder, "older.json", bridge(47820, "tok-a"), base_time)
    write(folder, "newest.json", bridge(47821, "tok-b \"é\n🎵\u007f"), base_time + 30 * second + 200)
    write(folder, "middle.json", bridge(47822, "tok-c"), base_time + 30 * second)
    write(folder, "zero.json", bridge(0, "port-zero"), base_time - second)
    write(folder, "extra.json", bridge(4294967295, "x") | {"future": [None]}, base_time - 2 * second)
    write(folder, "positional.json", [1, 5, "positional", os.getpid()], base_time - 3 * second)
    write(folder, ".json", bridge(6, "hidden"), base_time - 4 * second)
    rejected = [bridge(1, "dead", DEAD), bridge(1, "x", 0), bridge(1, "x", 4294967295), bridge(1, "x", 4294967296),
                bridge(1, "x", version=2), bridge(1, ""), bridge("1", "x"), bridge(-1, "x"), bridge(4294967296, "x"), bridge(1.0, "x"),
                bridge(1, None), b"{", b"", b"null", b"\xff", b"\xef\xbb\xbf{}", [1, 5, "short"], [1, 5, "long", os.getpid(), 1],
                compact(bridge(1, "x"))[:-1] + b',"port":2}', compact(bridge(1, "x")) + b"x"]
    for i, item in enumerate(rejected):
        write(folder, f"rejected-{i}.json", item, base_time + 60 * second)
    write(folder, "live.json.tmp", bridge(1, "x"), base_time)
    write(folder, "live.JSON", bridge(1, "x"), base_time)
    (folder / "directory.json").mkdir()
    if not WINDOWS:
        (folder / "linked.json").symlink_to(folder / "older.json")
        (folder / "dangling.json").symlink_to(folder / "missing")
    found = decoded(ask("discovery"))
    identical("live tokens", ["tok-b \"é\n🎵\u007f", "tok-c"], [b["token"] for b in found["bridges"]][:2])
    require(len(found["bridges"]) == (7 if WINDOWS else 8), "unexpected live bridges")
    for args in ([SECOND], ["--parent-window=0", ORIGIN], [ORIGIN, "extra"], [], ["chrome-extension://" + "a" * 32 + "/"],
                 [ORIGIN + "/"], [ORIGIN[:-1]], [ORIGIN.upper()], ["moz" + ORIGIN], [" " + ORIGIN]):
        ask("origins", args)
    custom = "b" * 32
    for value in (custom, f" x, {custom} ,", f"\u2003{custom}", custom.upper(), "q" * 32, custom[1:], ""):
        ask("development-ids", [f"chrome-extension://{custom}/"], env=env | {"PORACODE_CHROME_EXTENSION_IDS": value})
    for body in (b"", b"{", b"[]", b"null", b"\xff", b'{"type":"getBridges","version":2}', b'{"type":"getBridges","version":"1"}',
                 b'{"type":"getBridges"}', b'{"type":"x","version":1}', b'{"type":"getBridges","version":1.0}',
                 b'{"type":"getBridges","version":1e0,"x":{"y":[1,2]}}', b'{"type":"x","type":"getBridges","version":9,"version":1}',
                 b'{"type":"getBridges","version":1.0000000000000001}', b'{"type":"getBridges","version":1,"x":"\xff"}',
                 b'{"type":"getBridges","version":1,"x":1e999}', b'{"type":"getBridges","version":1,"x":"\\ud800"}',
                 b' {"type":"getBridges","version":1}\n', b'{"type":"getBridges","version":1} x', b'["getBridges",1]'):
        ask("requests", body=body)
    home = {"USERPROFILE" if WINDOWS else "HOME": str(root / "profile home")}
    shutil.copytree(folder, root / "profile home/.poracode-chrome-bridge/bridges", symlinks=True)
    for override in (None, ""):
        values = {k: v for k, v in env.items() if k != "PORACODE_CHROME_NATIVE_HOST_DIR"} | home
        reply = ask("home-directory", env=values | ({} if override is None else {"PORACODE_CHROME_NATIVE_HOST_DIR": ""}))
        require(decoded(reply)["bridges"], "home bridges were not found")
    # Lengths containing each newline byte catch a text-mode stdout.
    for old in folder.iterdir():
        shutil.rmtree(old) if old.is_dir() and not old.is_symlink() else old.unlink()
    empty = len('{"type":"bridges","version":1,"bridges":[{"port":1,"token":""}]}')
    for total in (256 + 10, 256 + 13, 256 + 26, 2560, 2560 + 10, 3328 + 13):
        write(folder, "sized.json", bridge(1, "z" * (total - empty)), base_time)
        identical("frame length", total + 4, len(ask("binary-length")[1]))
    for n in range(40):
        write(folder, f"many-{n}.json", bridge(n + 1, "t" * 400), base_time + (n + 1) * second)
    identical("many", 41, len(decoded(ask("many-bridges"))["bridges"]))


def framing(pair, root, env):
    env = env | {"PORACODE_CHROME_NATIVE_HOST_DIR": str(root)}
    run = lambda name, data: pair.compare(name, lambda b: invoke(b, [ORIGIN], data, root, env))
    for data in (b"", b"\x01", b"\x01\x02\x03", frame(b"{}")[:5], frame(b"{}" * 50)[:-1]):
        identical("early end", (0, b"", b""), run("partial-frame", data))
    for size in (LIMIT + 1, 2 ** 31, 2 ** 32 - 1):
        identical("oversized", (1, b"", b""), run("oversized", struct.pack("<I", size)))
    run("maximum", frame(b" " * LIMIT))
    run("maximum", frame(compact(REQUEST).ljust(LIMIT)))
    run("first-frame", frame(compact(REQUEST)) * 2)
    run("first-frame", frame(b"") + b"trailing")

    def split(binary):
        with sp.Popen([binary, ORIGIN], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, cwd=root, env=env) as p:
            for byte in frame(compact(REQUEST)):
                p.stdin.write(bytes([byte]))
                p.stdin.flush()
            # The reply must not wait for the browser to close its pipe.
            reply = p.stdout.read(4)
            reply += p.stdout.read(struct.unpack("<I", reply)[0])
            return reply, p.wait(timeout=5), p.stdout.read()
    pair.compare("split-frame", split)

    def stalled(binary, data):
        started = time.monotonic()
        with sp.Popen([binary, ORIGIN], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, cwd=root, env=env) as p:
            p.stdin.write(data)
            p.stdin.flush()
            code = p.wait(timeout=9)
            require(4.5 < time.monotonic() - started < 7.5, "startup deadline is not five seconds")
            return code, p.stdout.read(), p.stderr.read()
    with futures.ThreadPoolExecutor(6) as pool:
        stalls = [b"", b"\x02\x00", frame(b"{}")[:5]]
        jobs = {(arm, i): pool.submit(stalled, binary, data) for i, data in enumerate(stalls)
                for arm, binary in (("rust", pair.rust), ("blood", pair.blood))}
        for i in range(len(stalls)):
            identical("stalled browser", jobs["rust", i].result(), jobs["blood", i].result())
            identical("stalled browser status", 1, jobs["rust", i].result()[0])
            pair.record("startup-deadline")


def benchmark(binary, root, env):
    """Exchange the largest accepted request for the entries of 40 bridges."""
    exchanges = 40
    base = root / "bench"
    (base / "bridges").mkdir(parents=True, exist_ok=True)
    for n in range(40):
        write(base / "bridges", f"{n}.json", bridge(n + 1, "t" * 400), 10 ** 18 + n)
    env = env | {"PORACODE_CHROME_NATIVE_HOST_DIR": str(base)}
    request = frame(compact(REQUEST).ljust(LIMIT))
    start = time.perf_counter_ns()
    for _ in range(exchanges):
        require(len(decoded(invoke(binary, [ORIGIN], request, root, env))["bridges"]) == 40, "missing bridges")
    return "exchange_ms", (time.perf_counter_ns() - start) / 1e6 / exchanges


def run(pair):
    with sandbox("chrome") as (root, env):
        for args in (["--hello", ORIGIN], [ORIGIN, "--hello", "x"]):
            pair.compare("hello-precedence", lambda b: invoke(b, args, b"", root, env))
        discovery(pair, root, env)
        framing(pair, root, env)
