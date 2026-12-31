"""Compare full scans, stable inventory hashes and generation-to-generation v3 cache reuse."""
import copy
import json
import os
import random
import subprocess as sp
import tempfile
import time
from pathlib import Path

from lab import WINDOWS, compact, identical, require, sandbox
from hostd import serve

NOW = 1_796_951_100_000
SINCE = NOW - 30 * 86400000
SPEC = dict(timestampField="timestamp", dedupKeyFields=["message.id", "requestId"],
            modelField="message.model", usageField="message.usage",
            recordType=dict(field="type", value="assistant"),
            tokenFields=dict(input="message.usage.input_tokens", output="message.usage.output_tokens",
                             cacheRead="message.usage.cache_read_input_tokens",
                             cacheWrite="message.usage.cache_creation_input_tokens"))


def record(index, value=1, model="model-sonnet", stamp="2026-12-10T00:00:00Z", **extra):
    return compact(dict(type="assistant", timestamp=stamp, requestId="r:" + str(index),
                        message=dict(id=index, model=model, usage=dict(input_tokens=value, output_tokens=1,
                                     cache_read_input_tokens=2, cache_creation_input_tokens=3)), **extra)) + b"\n"


def request(roots, **overrides):
    return dict(roots=[str(p) for p in roots], sinceMs=SINCE, nowMs=NOW, fieldSpec=SPEC) | overrides


def scan(binary, root, env, req, *, blocked=False):
    with sp.Popen([binary, "--scan"], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env=env, cwd=root) as p:
        if blocked:
            temp = Path(req["cachePath"] + ".tmp-" + str(p.pid))
            temp.write_bytes(b"busy")
        try:
            stdout, stderr = p.communicate(input=compact(req), timeout=90)
        except BaseException:
            p.kill()
            p.wait()
            raise
        if blocked:
            identical("preserve reserved file", b"busy", temp.read_bytes())
            temp.unlink()
        require(p.returncode == 0 and not stderr, f"invalid scan exit {p.returncode}: {stderr[:300]}")
        require(stdout.endswith(b"\n") and stdout.count(b"\n") == 1, "scan response framing")
        return json.loads(stdout)


def snapshot(cache):
    # Sidecar identifiers are random. Compare all referenced content and the
    # file set instead of expecting independent random draws to coincide.
    data = json.loads(cache.read_bytes())
    require(data["version"] == 3, "expected cache v3")
    directory = cache.with_name(cache.name + ".keyed")
    names = set()
    for entry in data["files"]:
        name = f"{entry.pop('sidecarId'):016x}.json"
        names.add(name)
        entry["sidecar"] = json.loads((directory / name).read_bytes())
        require(entry["sidecar"]["version"] == 1, "expected keyed sidecar v1")
    actual = {p.name for p in directory.iterdir() if len(p.name) == 21 and p.name.endswith(".json")}
    identical("no orphan sidecars", names, actual)
    return data


class Fixture:
    def __init__(self, pair, root, env):
        self.pair, self.root, self.env = pair, root, env
        self.logs = root / "logs 中文"
        self.logs.mkdir()
        self.caches = {pair.rust: root / "rust.json", pair.blood: root / "blood.json"}

    def compare(self, name, *, roots=None, cached=True, blocked=False, **overrides):
        req = request(roots if roots is not None else [self.logs], **overrides)
        def exercise(binary):
            cache = self.caches[binary]
            body = req | ({"cachePath": str(cache)} if cached else {})
            response = scan(binary, self.root, self.env, body, blocked=blocked)
            state = snapshot(cache) if cached and cache.exists() else None
            return response, state
        left = exercise(self.pair.rust)
        right = exercise(self.pair.blood)
        identical(name + " response", left[0], right[0])
        identical(name + " cache", left[1], right[1])
        self.pair.record(name)
        return left[0]

    def exchange(self):
        a, b = self.pair.rust, self.pair.blood
        self.caches[a], self.caches[b] = self.caches[b], self.caches[a]


def cli(pair):
    def compare(args, data, status, name):
        def exercise(binary):
            with sandbox("args") as (root, env):
                p = sp.run([binary, *args], input=data, capture_output=True, timeout=10, cwd=root, env=env)
                require(p.returncode == status, f"{name} expected {status}, got {p.returncode}")
                if status:
                    require(not p.stdout and p.stderr, f"missing diagnostic for {name}")
                    return p.stderr
                return json.loads(p.stdout)
        pair.compare(name, exercise)
    compare(["--hello", "--scan"], b"malformed", 0, "precedence")
    compare([], b"", 2, "usage")
    compare(["--nope"], b"", 2, "usage")
    for raw in [b"", b"{", b"{}", b"nope", b"null", b"[]", b'{"roots":[]}',
                b'{"roots":1}', b'{"roots":[],"sinceMs":0,"nowMs":1,"fieldSpec":{}}',
                b'{"roots":[],"sinceMs":1,"sinceMs":2}', b'\xff', b'{"roots":[]}\nextra']:
        compare(["--scan"], raw, 2, "malformed")
    req = compact(request([]))
    compare(["--scan"], req.ljust(8388608), 0, "request-cap")
    compare(["--scan"], req.ljust(8388609), 2, "request-cap")


def request_corpus(pair):
    # Every byte truncation and reproducible single-byte mutations of a real
    # caller request. Compare the entire observable result, including columns.
    source = compact(request([]))
    cases = [source[:i] for i in range(len(source))]
    cases.extend([
        b'{"roots": []', b'{"roots": ["x"', b'{"roots":[],"sinceMs":2,"nowMs":55,"fieldSpec":1}',
        b'{"roots":[],"roots":{},"nowMs":1}', b'{"nowMs":3,"roots":[],"sinceMs":3,"fieldSpec":[]}',
        b'["x",0,1]', b'["a"]', b'["x",1,2,null,null,{}]', b'[[],0,1]', b'[[],0,1,null,null,{}]',
        b'{"roots":{}}', b'{"roots":true}', b'{"roots":[null]}', b'\n{\n ', b'{"roots":[],"sinceMs":1,}',
        b'{"roots"', b'{"a":', b'{x:1}', b'{"roots":[}', b'nullX', b'{"roots": []}{', b'{"roots":{"x":"b"}}',
    ])
    rng = random.Random(222)
    for _ in range(120):
        i = rng.randrange(len(source))
        cases.append(source[:i] + bytes([rng.randrange(256)]) + source[i + 1:])
    with sandbox("malformed") as (root, env):
        for index, raw in enumerate(cases):
            def exercise(binary):
                proc = sp.run([binary, "--scan"], input=raw, timeout=10,
                              capture_output=True, cwd=root, env=env)
                require(proc.returncode in (0, 2), f"scanner crashed on case {index}")
                return proc.returncode, proc.stdout, proc.stderr
            try:
                pair.compare("request-corpus", exercise)
            except AssertionError as error:
                raise AssertionError(f"request #{index}: {raw!r}") from error


def discovery(pair):
    with sandbox("usage") as (root, env):
        f = Fixture(pair, root, env)
        nested = f.logs / "nested"
        nested.mkdir()
        (nested / "one.jsonl").write_bytes(record("🐈", 1) + record("🐈", 999))
        (f.logs / "two.jsonl").write_bytes(record(2, 2, "opus"))
        (f.logs / "old.jsonl").write_bytes(record("old", 123))
        (f.logs / "wrong.JSONL").write_bytes(record("wrong", 456))
        os.utime(f.logs / "old.jsonl", (0, 0))
        os.utime(f.logs / "two.jsonl", (1893456000, 1893456000))
        roots = [f.logs, nested, f.logs, root / "missing"]
        cold = f.compare("nested", roots=roots)
        require(cold["filesScanned"] == 2 and cold["filesIgnored"] == 1, "discovery")
        require(cold["perModel"]["model-sonnet"]["input"] == 1, "first wins")
        unchanged = f.compare("inventory-memo", roots=roots, previousSignature=cold["signature"])
        require(unchanged["unchanged"] and unchanged["bytesRead"] == 0, "signature reuse")
        (nested / "new.jsonl").write_bytes(record("n", 7))
        changed = f.compare("inventory-memo", roots=roots, previousSignature=cold["signature"])
        require(not changed["unchanged"] and changed["filesScanned"] == 1, "new nested file")
        (f.logs / "two.jsonl").unlink()
        require("opus" not in f.compare("delete")["perModel"], "deleted log remained cached")
        require(not f.compare("invalid-window", sinceMs=NOW + 1)["perModel"], "invalid date range")
        extra = root / "other"
        extra.mkdir()
        (extra / "a.jsonl").write_bytes(record("other"))
        f.compare("root-retention", roots=[extra])
        require(f.compare("root-retention")["filesCached"] == 2, "profile cache lost")
    if not WINDOWS:
        with tempfile.TemporaryDirectory(prefix="scanner-link-") as directory, sandbox("link") as (root, env):
            external = Path(directory)
            log = external / "source"
            log.mkdir()
            (log / "keep.jsonl").write_bytes(record("keep"))
            (external / "ignored.jsonl").write_bytes(record("drop", 999))
            (log / "d.jsonl").symlink_to(external / "ignored.jsonl")
            (log / "directory").symlink_to(external, target_is_directory=True)
            (external / "alias").symlink_to(log, target_is_directory=True)
            f = Fixture(pair, root, env)
            for path in (log, external / "alias"):
                require(f.compare("symlinks", roots=[path], cached=False)["filesScanned"] == 1, "link traversal")


def incremental(pair):
    with sandbox("append") as (root, env):
        f = Fixture(pair, root, env)
        path = f.logs / "one.jsonl"
        header = record(1, 7, content="x" * 800)
        path.write_bytes(header + record(2, 10))
        f.compare("cold")
        f.exchange()
        require(f.compare("cache-exchange")["filesCached"] == 1, "cross-read v3 cache")
        partial = record(3, 5)
        with path.open("ab") as stream:
            stream.write(partial[:-7])
        require(f.compare("partial")["bytesRead"] == 0, "partial tail counted")
        with path.open("ab") as stream:
            stream.write(partial[-7:])
        require(f.compare("append")["bytesRead"] == len(partial), "append offset")
        f.exchange()
        path.write_bytes(header + record(2, 88) + record(3, 99) + record(4, 33))
        require(f.compare("replacement")["bytesRead"] == path.stat().st_size, "shared prefix rewrite")
        path.write_bytes(record("short", 3))
        f.compare("shrink")
        old = copy.deepcopy(SPEC)
        old["tokenFields"]["input"] = old["tokenFields"]["output"]
        require(f.compare("field-invalidation", fieldSpec=old)["filesScanned"] == 1, "changed field spec")
        f.compare("field-invalidation")
        for attribute in (b'"input":', b'"version":', b'"size":', b'"modelField":'):
            for cache in f.caches.values():
                original = cache.read_bytes()
                duplicate = attribute + (b'"old",' if attribute == b'"modelField":' else b'99,')
                require(attribute in original, "missing cache field in test")
                cache.write_bytes(original.replace(attribute, duplicate + attribute, 1))
            require(f.compare("duplicate-field")["filesScanned"] == 1, "duplicate typed field not rejected")
        for version in (2, 999):
            for cache in f.caches.values():
                content = json.loads(cache.read_bytes())
                content["version"] = version
                cache.write_bytes(compact(content))
            require(f.compare("version")["filesScanned"] == 1, "cache version")
        for invalid in ("1:猫", "9:x", "x:y", "999999999999999999999999:a", "123"):
            for cache in f.caches.values():
                content = json.loads(cache.read_bytes())
                content["files"][0]["seenKeys"] = invalid
                cache.write_bytes(compact(content))
            require(f.compare("bad-key-length")["filesScanned"] == 1, "malformed key lengths")
        for cache in f.caches.values():
            cache.write_bytes(b"[")
        f.compare("corrupt-main")
        for cache in f.caches.values():
            for side in cache.with_name(cache.name + ".keyed").glob("*.json"):
                side.unlink()
        require(f.compare("missing-sidecar")["filesScanned"] == 1, "missing sidecar not rescanned")


def live(pair):
    from rpc import Client
    def exercise(binary):
        with sandbox("host-usage") as (root, env):
            config = root / "synthetic"
            projects = config / "projects"
            projects.mkdir(parents=True)
            (projects / "sample.jsonl").write_bytes(record("one", 123, stamp=None))
            (root / "owner").mkdir()
            (root / "owner/settings.json").write_bytes(compact({
                "usage": {"autoRefresh": False, "showEstimatedCost": True}
            }))
            env.update(PORACODE_MOCK_AGENTS="0", CLAUDE_CONFIG_DIR=str(config), CFFIXED_USER_HOME=env["HOME"],
                       PORACODE_USAGE_SCANNER_BIN=str(binary), PATH=str(root / "empty"))
            with serve(root, env, {}, ("--mint-pairing-token",)) as ready:
                result = Client(ready).rpc("refreshProviderUsage", providerIds=["claude"], force=True)
                snapshots = result["snapshots"]
                require(len(snapshots) == 1, "expected one local snapshot")
                require(snapshots[0].get("tokens", {}).get("total") == 129, "missing scanner output")
                caches = list(root.rglob("claude-cost/*.json"))
                require(len(caches) == 1 and snapshot(caches[0])["files"][0]["offset"] > 0, "missing v3 cache")
                return snapshots[0]["tokens"]
    pair.compare("hostd.refresh", exercise)


def windows_and_collisions(pair):
    with sandbox("window") as (root, env):
        f = Fixture(pair, root, env)
        a = f.logs / "a.jsonl"
        b = f.logs / "b.jsonl"
        a.write_bytes(record("later", 7))
        b.write_bytes(record("early", 4) + record("later", 99))
        for _ in range(2):
            row = f.compare("cross-file")
            require(row["perModel"]["model-sonnet"]["input"] == 11, "cross-file dedup")
        for path in f.caches.values():
            state = json.loads(path.read_bytes())
            side = path.with_name(path.name + ".keyed") / ("%016x.json" % state["files"][1]["sidecarId"])
            side.write_bytes(b"[]")
        require(f.compare("sidecar-rollback")["filesScanned"] == 1, "rollback rescan")
        a.write_bytes(record("moved", 27))
        f.compare("earlier-key-removed")
        with a.open("ab") as stream:
            stream.write(record("early", 10))
        f.compare("earlier-key-added")
        b.unlink()
        a.write_bytes(record("old", 2, stamp=SINCE - 5) + record("future", 3, stamp=NOW + 5))
        require(not f.compare("window-empty")["perModel"], "out of window")
        f.compare("window-partial", sinceMs=SINCE - 10)
        require(f.compare("window-wide", sinceMs=SINCE - 10, nowMs=NOW + 5)["filesCached"] == 1,
                "lifetime cache should be reused")
        a.write_bytes(record("old", 2, stamp=SINCE - 5))
        f.compare("window-expired")
        require(f.compare("window-expired")["filesCached"] == 1, "expired")
        with a.open("ab") as stream:
            stream.write(record("old", 8, stamp=NOW))
        f.compare("expired-append")
        a.write_bytes(record("no-time", 8, stamp=None) + record("out", 4, stamp=NOW))
        f.compare("untimed")
        f.compare("untimed", nowMs=SINCE + 10)


def rollback(pair):
    with sandbox("publication") as (root, env):
        f = Fixture(pair, root, env)
        a, b = f.logs / "a.jsonl", f.logs / "b.jsonl"
        a.write_bytes(record("same", 11))
        b.write_bytes(record("same", 22))
        f.compare("initial-generation")
        before = {}
        for path in f.caches.values():
            before[path] = path.read_bytes()
            (path.with_name(path.name + ".keyed") / "notes.json").write_bytes(b"keep")
        other = copy.deepcopy(SPEC)
        other["tokenFields"]["input"] = other["tokenFields"]["output"]
        f.compare("interrupted-spec", fieldSpec=other, blocked=True)
        for path in before:
            identical("main cache preserved", before[path], path.read_bytes())
        require(f.compare("interrupted-spec")["filesCached"] == 2, "lost original generation")
        # The intervening successful reuse may have reserialized decimal mtimes.
        before = {path: path.read_bytes() for path in f.caches.values()}
        with a.open("ab") as stream:
            stream.write(record("next", 2))
        f.compare("reserved-temp", blocked=True)
        for path in before:
            identical("old generation", before[path], path.read_bytes())
            identical("unrelated file", b"keep", (path.with_name(path.name + ".keyed") / "notes.json").read_bytes())
        f.compare("reserved-temp")


def records(pair):
    with sandbox("projection") as (root, env):
        f = Fixture(pair, root, env)
        path = f.logs / "record.jsonl"
        bad = [b"", b"not-json", b"[]", b'{"type":"assistant","message":{"usage":{}}',
               b'{"message":{"usage":{}},"type":"assistant","x":"\xff"}']
        odd = [b'"cut \\ud83d"', b"1e999", b"[" * 200 + b"]" * 200]
        prefix = b'{"type":"assistant","message":{"usage":{"input_tokens":3}},"content":'
        path.write_bytes(b"\n".join(bad + [prefix + v + b"}" for v in odd]) + b"\n")
        response = f.compare("skipped-fields")
        require(response["perModel"]["unknown"]["input"] == 9, "unrelated odd JSON discarded")
        invalid = []
        for field in (b'"model-sonnet"', b'"invalid-id"', b'"2026-12-10T00:00:00Z"', b'"input_tokens":1'):
            for value in (b'"\\ud800"', b'"\\udfed"', b"1e9999"):
                raw = record("invalid-id")
                invalid.append(raw.replace(field, (b'"input_tokens":' if field.endswith(b':1') else b'') + value))
        path.write_bytes(b"".join(invalid))
        require(not f.compare("invalid-selected-fields")["perModel"], "invalid projected values counted")
        whitespace = ["\v", "\f", "\x85", "\xa0", "\u2007", "\u2029", "\u3000"]
        path.write_bytes(b"".join(mark.encode() + record(i, stamp=mark + "2026-12-10T00:00:00Z" + mark)[:-1]
                                  + mark.encode() + b"\n" for i, mark in enumerate(whitespace)))
        require(f.compare("unicode-trim")["perModel"]["model-sonnet"]["input"] == len(whitespace),
                "Unicode whitespace at record boundaries")
        path.write_bytes(record("good", 4.85) + record("bad", -7) + record(True, "not a number") +
                         b'{"type":"assistant","message":{"usage":{},"model":"empty"}}\n' +
                         b'{"type":"user","message":{"usage":{"input_tokens":42}}}\n' +
                         b'{"type":"assistant","message":{"usage":null}}\n' +
                         record(False, 11, model=None).replace(b'"usage"', b'"us\\u0061ge"'))
        f.compare("projection")
        f.compare("no-usage-field", fieldSpec={k: v for k, v in SPEC.items() if k != "usageField"})
        path.write_bytes(b"".join(record(i, i + 1, stamp=stamp) for i, stamp in enumerate([
            "2026-12-10T00:00:00Z", "2026-12-10t00:00:00.123456z", "2026-12-10 00:01:00,1-05:30",
            "2026-12-12T12:23:60+02:00", "1970-01-01T00:00:00Z", "0000-02-29T23:59:59Z",
            "2026-02-31T23:59:59Z", "2026-11-31", "bad", "2026-12-01T00:00:00+24:00",
            NOW, SINCE, SINCE - 1, NOW + 1, None, False])))
        f.compare("timestamps")
        f.compare("timestamps", sinceMs=0, nowMs=100)
        path.write_bytes(record(1, 2**64 - 1) + record(2, 255))
        f.compare("saturation")
        minimal = dict(modelField="model", tokenFields=dict(input="a", output="b", cacheRead="c", cacheWrite="d"))
        path.write_bytes(b'{"model":"one","a":10,"b":-2,"c":"bad"}\n{"a":null}\n{"x":5}\n')
        f.compare("defaults", fieldSpec=minimal)


def unreadable(pair):
    # Fail after discovery. No partial result may be published on a read error.
    with sandbox("unreadable") as (root, env):
        logs = root / "logs"
        logs.mkdir()
        (logs / "one.jsonl").write_bytes(record(1))
        file = logs / "two.jsonl"
        file.write_bytes(record(2))
        cache = root / "cache.json"
        if WINDOWS:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateFileW.restype = wintypes.HANDLE
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = k32.CreateFileW(str(file), 0x80000000, 0, None, 3, 0, None)
            require(handle not in (0, None, ctypes.c_void_p(-1).value), "cannot lock fixture")
        else:
            file.chmod(0)
        try:
            def exercise(binary):
                data = compact(request([logs], cachePath=str(cache)))
                proc = sp.run([binary, "--scan"], input=data, capture_output=True,
                              env=env, cwd=root, timeout=10)
                require(not cache.exists() and not proc.stdout and proc.returncode == 2,
                        f"unreadable log was not rejected by {binary.name}: {proc.returncode}")
                return proc.stderr
            pair.compare("unreadable", exercise)
        finally:
            if WINDOWS:
                k32.CloseHandle(handle)
            else:
                file.chmod(0o600)


def large(pair):
    with sandbox("large") as (root, env):
        f = Fixture(pair, root, env)
        path = f.logs / "large.jsonl"
        path.write_bytes(record("existing", 7))
        f.compare("oversized")
        with path.open("ab") as stream:
            stream.write(b'{"content":"')
            for _ in range(17):
                stream.write(b"x" * 1048576)
        require(f.compare("oversized")["bytesRead"] == 0, "incomplete giant line")
        with path.open("ab") as stream:
            stream.write(b'",' + record("second", 13)[1:])
        require(f.compare("oversized")["perModel"]["model-sonnet"]["input"] == 20, "oversized projection")
        path.unlink()
        for i in range(20):
            with (f.logs / f"{i}.jsonl").open("wb") as stream:
                for j in range((i + 1) * 40):
                    padding = 600 * 1024 if i in (0, 19) and j == 7 else (j * 37) % 1500
                    stream.write(compact(dict(type="user", content="x" * padding)) + b"\n")
                    stream.write(record(f"{i}-{j}", 1, content="y" * padding))
        require(f.compare("boundaries")["perModel"]["model-sonnet"]["input"] == 8400, "lost records")
    with sandbox("many") as (root, env):
        f = Fixture(pair, root, env)
        path = f.logs / "large.jsonl"
        with path.open("wb") as stream:
            for i in range(400000):
                stream.write(record(i))
        require(path.stat().st_size > 64 * 1024 * 1024, "fixture too small")
        require(f.compare("large-log", cached=False)["perModel"]["model-sonnet"]["input"] == 400000,
                "incomplete large file")


def run(pair):
    for group in (cli, request_corpus, discovery, incremental, windows_and_collisions, rollback, records, unreadable, large, live):
        group(pair)


def benchmark(binary, root, env):
    folder = root / "sample"
    runs = 50000
    if not folder.exists():
        folder.mkdir()
        for i in range(4):
            with (folder / f"{i}.jsonl").open("wb") as stream:
                for n in range(runs // 4):
                    stream.write(record(f"{i}-{n}", content="s" * 128))
    before = time.perf_counter_ns()
    result = scan(binary, root, env, request([folder]))
    duration = time.perf_counter_ns() - before
    require(result["perModel"]["model-sonnet"]["input"] == runs, "incomplete benchmark")
    return "MiB_per_s", (result["bytesRead"] / 1048576) * 1e9 / duration
