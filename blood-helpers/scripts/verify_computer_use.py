"""Black-box, non-interactive qualification for both computer-use images.

No foreground input, app launches, captures or guard starts on the host. The
fixture executable is a distinct, test-only entry point with no runtime switch.
"""

import argparse
import json
import os
import platform
import subprocess as sp
import sys
import tempfile
from pathlib import Path

from lab import digest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "computer-use-helper/tests"))
REFERENCE = ROOT.parent / "native" / "computer-use-helper"
EXE = "poracode-computer-use" + (".exe" if os.name == "nt" else "")
SETTINGS = (
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "PORACODE_BASE_DIR",
    "TMP",
    "TEMP",
    "TMPDIR",
)


def isolated(root):
    env = {
        key: os.environ[key]
        for key in (
            "PATH",
            "SystemRoot",
            "WINDIR",
            "LANG",
            "LC_ALL",
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XAUTHORITY",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
        )
        if key in os.environ
    }
    env.update(dict.fromkeys(SETTINGS, str(root)))
    return env


def run_image(path, root, args=(), data=b""):
    result = sp.run(
        [path, *args], env=isolated(root), cwd=root, input=data, capture_output=True, timeout=15, check=False
    )
    return result.returncode, result.stdout, result.stderr


def packet(identity, action, data):
    return json.dumps(
        {"id": identity, "action": action, "input": data}, separators=(",", ":"), ensure_ascii=False
    ).encode()


def outcomes(path, root, lines, args=()):
    code, stdout, stderr = run_image(path, root, args, b"\n".join(lines) + b"\n")
    if code or stderr or not stdout.endswith(b"\n"):
        raise AssertionError(f"{path.name} status {code}, stderr bytes {len(stderr)}")
    parsed = [json.loads(row) for row in stdout.splitlines()]
    if len(parsed) != len(lines):
        raise AssertionError(f"expected {len(lines)} lines, got {len(parsed)}")
    return sorted(parsed, key=lambda reply: (reply["id"] is not None, reply["id"] or 0))


class Comparison:
    def __init__(self, rust, blood):
        self.rust, self.blood = rust, blood
        self.programs = (rust, blood)
        if not all(p.is_file() and not p.is_symlink() for p in (rust, blood)):
            raise ValueError("two regular binaries are required")
        self.images = (digest(rust), digest(blood))
        if rust.samefile(blood) or self.images[0] == self.images[1]:
            raise ValueError("use independent implementations")
        self.cases = {}

    def record(self, name, count=1):
        self.cases[name] = self.cases.get(name, 0) + count

    def compare(self, name, operation):
        left, right = (operation(program) for program in self.programs)
        if left != right:
            raise AssertionError(f"{name}: Rust {left!r:.500}, Blood {right!r:.500}")
        self.record(name)
        return left


def cli(pair, root):
    status, out, err = pair.compare("hello.bare", lambda path: run_image(path, root, ["--hello"]))
    hello = json.loads(out)
    assert status == 0 and not err and out.count(b"\n") == 1
    assert (hello["protocolVersion"], hello["minClientProtocolVersion"], hello["helperVersion"]) == (
        4,
        1,
        "0.5.1",
    )
    assert hello["lockedUse"]["signed"] is False, "only unsigned fixtures may run here"
    assert hello["lockedUse"]["active"] is False and len(hello["capabilities"]) == 9
    state = str(root / "state ü")
    cases = [
        ["--version"],
        ["--hello", "--version"],
        ["--unknown"],
        ["-h"],
        ["--state-dir"],
        ["--state-dir", state, "--hello"],
        ["--hello", "--state-dir", state, "--state-dir", state],
        # Also invalidate the snapshot so even a precedence regression cannot
        # start an overlay on the verifier's desktop.
        ["--version", "--locked-use-guard", "--restore-brightness", "invalid"],
        ["--version", "--bad"],
        ["--overlay-title", "Test 🖥", "--overlay-subtitle", "test", "--restore-brightness", "[]", "--version"],
        ["--locked-use-guard", "--restore-brightness", "invalid"],
    ]
    for flag in ("--overlay-title", "--overlay-subtitle", "--restore-brightness"):
        cases.extend([[flag], ["--version", flag], [flag, "--version", "--hello"]])
        if os.name != "nt":
            cases.append([flag, b"\xff"])
    if os.name != "nt":
        cases.extend([[b"--invalid-\xff"], ["--state-dir", os.fsencode(root) + b"/\xff", "--version"]])
    for index, args in enumerate(cases):
        result = pair.compare(f"arguments.{index}", lambda path, args=args: run_image(path, root, args))
        if index == 0:
            assert result == (0, b"0.5.1\n", b"")


def protocol(pair, root):
    from input_cases import packets

    fixture = REFERENCE / "fixtures" / "protocol-v1.ndjson"
    pair.compare("protocol.v1", lambda path: outcomes(path, root, fixture.read_bytes().splitlines()))
    malformed = (
        b"",
        b"not json",
        b"{",
        b'{"id":1',
        b"null",
        b"[]",
        b"[1]",
        b"{}",
        b"123",
        b"false",
        b'{"id":"3","action":"test"}',
        b'{"id":12,"action":5}',
        b'{"id":17}',
        b'{"action":"a"}',
        b'{"id":1,"id":2,"action":"hello"}',
        b'{"id":42,"action":"hello","action":"bad"}',
        b'{"id":5,"action":"a","input":{},"input":null}',
        b'{"id":-1,"action":"bad"}',
        b'{"id":1,"action":"a","input":"\\ud800"}',
        b'{"id":123,"action":"a"}garbage',
    )
    from replay import replay

    lines = [packet(index, action, data) for index, (action, data) in enumerate(packets(), start=1)]
    reference, candidate = [replay(image, root, isolated(root), malformed, lines) for image in pair.programs]
    for idx, (left, right) in enumerate(zip(reference[0], candidate[0], strict=True)):
        if left != right:
            raise AssertionError(f"malformed {idx}: Rust {left!r}, Blood {right!r}")
        pair.record(f"malformed.{idx}")
    for raw, left, right in zip(lines, reference[1], candidate[1], strict=True):
        if left != right:
            raise AssertionError(f"{raw!r}: Rust {left!r}, Blood {right!r}")
        pair.record("ndjson." + json.loads(raw)["action"].splitlines()[0])
    for index, data in enumerate(
        (b"", b"\xff\n", packet(1, "shutdown", {}), b'{"id":1,"action":"shutdown"}\r\nBAD\n')
    ):
        pair.compare(f"stdio.{index}", lambda path, data=data: run_image(path, root, data=data))


def admission(pair, root):
    # No desktop methods. A burst must survive EOF with exactly one answer
    # per id, and a long line must not corrupt the following request.
    burst = [packet(j, "probe", {}) for j in range(512)]
    large = [packet(1, "probe", "x" * (16 * 1024 * 1024 + 1)), packet(2, "probe", {})]
    for name, lines, start in (("burst", burst, 0), ("large", large, 1)):
        a, b = [outcomes(path, root, lines) for path in pair.programs]
        for offset, (left, right) in enumerate(zip(a, b, strict=True)):
            expected = {
                "id": start + offset,
                "ok": False,
                "code": "unknown_action",
                "error": "unknown action: probe",
            }
            assert left == right == expected, (name, offset, left, right)
            pair.record("stdio." + name)


def closed_pipe(path, root):
    reader, writer = os.pipe()
    os.close(reader)
    try:
        with sp.Popen(
            [path], cwd=root, env=isolated(root), stdin=sp.PIPE, stdout=writer, stderr=sp.PIPE
        ) as proc:
            try:
                _, stderr = proc.communicate(packet(1, "hello", {}) + b"\n", timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
            return proc.returncode, stderr
    finally:
        os.close(writer)


def passive(pair, root):
    # Never print, write or attach window contents. Compare the intersection of
    # stable, unchanged windows sampled on both sides of the candidate call.
    def query(binary, action, data):
        return outcomes(binary, root, [packet(1, action, data)])[0]

    def read(binary):
        response = query(binary, "list_windows", {})
        assert response["ok"]
        return {row["id"]: row for row in response["result"]}

    before = read(pair.rust)
    candidate = read(pair.blood)
    after = read(pair.rust)
    stable = {key for key, value in before.items() if after.get(key) == value}
    assert all(candidate.get(key) == before[key] for key in stable), "stable window metadata differs"
    assert not (set(candidate) - before.keys() - after.keys()), "unexpected additional windows"
    pair.record("darwin.list_windows")
    for key in list(stable)[:3]:
        target = {"id": key, "app": before[key]["app"]}
        left, right = (query(image, "get_window", target) for image in (pair.rust, pair.blood))
        assert left == right, "get_window metadata differs"
        pair.record("darwin.get_window")
    # communicate() closes stdin before the catalog warmup usually returns.
    # An interrupted warmup must not publish an empty successful cache.
    app = root / "Applications" / "Wave2C Éditeur.app"
    app.mkdir(parents=True)
    for data in (
        {"query": "wave2c édit"},
        {},
        {"query": "poracode-test-catalog-never-match"},
        {"query": "Calculator"},
    ):
        left, right = (query(image, "list_apps", data) for image in (pair.rust, pair.blood))
        if data.get("query") == "wave2c édit":
            assert left["ok"] and [row["id"] for row in left["result"]] == [str(app)]
        assert left == right, "list_apps differs"
        pair.record("darwin.list_apps")
    for target in ({"id": -1, "app": "fixture.invalid"}, {"window": {"id": "-1", "app": "fixture.invalid"}}):
        pair.compare("darwin.missing-window", lambda p, target=target: query(p, "get_window", target))


def pause_compatibility(pair, root):
    state = root / "legacy-state"
    state.mkdir()
    path = state / "locked-use.json"
    records = [
        (None, False),
        (b'{"schemaVersion":1,"paused":false}', False),
        (b'{"schemaVersion":1,"paused":true,"reason":"local_input","pausedAtMs":12}', True),
        (b'{"schemaVersion":1,"paused":true,"reason":"budget_exhausted"}', True),
        (b'{"schemaVersion":2,"paused":false,"custody":"future"}', True),
        (b'{"schemaVersion":1,"paused":false,"reason":"future"}', True),
        (b'{"schemaVersion":1,"paused":true,"paused":false}', True),
        (b"{broken", True),
        (b"", True),
    ]
    for data, paused in records:
        if data is not None:
            path.write_bytes(data)

        def probe(binary, data=data):
            code, raw, _ = run_image(binary, root, ["--state-dir", str(state), "--hello"])
            assert code == 0
            assert (path.read_bytes() if path.exists() else None) == data
            return json.loads(raw)["lockedUse"]

        flags = pair.compare("darwin.pause-v1", probe)
        assert flags["paused"] == paused and not flags["active"] and not flags["signed"]


def interactive_stream(path, root):
    # A partial line must never be treated as EOF. The reader must also emit
    # a completed response while stdin remains open and no more data arrives.
    from replay import pipe

    answers = []
    with pipe(path, root, isolated(root), 5) as exchange:
        for j in range(12):
            data = packet(j, "unknown_🙂", {"value": "ā" * j})
            at = data.index("🙂".encode()) + 2
            (row,) = exchange(f"fragment {j}", [data[:at], data[at:] + b"\r\n"], 1)
            assert row["id"] == j and row["code"] == "unknown_action"
            answers.append(row)
    return answers


def run(pair, *, job_root=None):
    with tempfile.TemporaryDirectory(prefix="cu-verify-") as directory:
        root = Path(directory)
        if os.name == "nt":
            from rust_suite import windows_job

            # Only the reference prewarms PowerShell with inheritable
            # standard handles. Exercise Blood directly, including EOF.
            launcher, image = windows_job(job_root or root, pair.rust)
            if digest(image) != pair.images[0]:
                raise ValueError("unexpected Windows reference image")
            pair.programs = (launcher, pair.blood)
        cli(pair, root)
        protocol(pair, root)
        admission(pair, root)
        if platform.system() == "Darwin":
            passive(pair, root)
            pause_compatibility(pair, root)
        pair.compare("stdio.partial-utf8", lambda path: interactive_stream(path, root))
        pair.compare("stdio.broken-pipe", lambda path: closed_pipe(path, root))
        if os.name == "nt" and digest(image) != pair.images[0]:
            raise ValueError("Windows reference changed during comparison")
        if job_root is None:
            pair.programs = (pair.rust, pair.blood)


def driver_digests(folder):
    return {
        key: digest(folder / (filename + (".exe" if os.name == "nt" else "")))
        for key, filename in (("rust", "reference"), ("blood", "fixture"), ("mock", "mock"))
    }


def report(pair, metrics, hosted=False, drivers=None):
    from parity import VERSION, sources

    if isinstance(pair, Comparison) and pair.images != (digest(pair.rust), digest(pair.blood)):
        raise ValueError("binaries changed during qualification")
    return {
        "toolchain": "0.0.28",
        "contract": VERSION,
        "fixtures": metrics,
        "system": platform.system(),
        "arch": platform.machine(),
        "rust": digest(pair.rust),
        "blood": digest(pair.blood),
        "source": sources("blood"),
        "reference": sources("rust"),
        "hostedWindow": hosted,
        "cases": pair.cases,
        "total": sum(pair.cases.values()),
        "drivers": drivers or {},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--fixtures", type=Path, help="directory with independent synthetic capture/tree drivers"
    )
    parser.add_argument(
        "--rust",
        type=Path,
        default=Path(os.environ.get("RUST_BIN_DIR", ROOT.parent / "native/target/release")) / EXE,
    )
    parser.add_argument("--blood", type=Path, default=ROOT / "bin" / EXE)
    args = parser.parse_args()
    if not __debug__:
        parser.error("assertions must be enabled")
    pair = Comparison(args.rust.absolute(), args.blood.absolute())
    run(pair)
    metrics = []
    drivers = None
    if args.fixtures:
        from fixtures import compare

        drivers = driver_digests(args.fixtures)
        metrics = compare(args.fixtures)
        if platform.system() == "Darwin":
            from mock_compare import compare as compare_mock

            for action, count in compare_mock(args.fixtures.absolute()).items():
                pair.record("mock." + action, count)
        for item in metrics:
            pair.record("fixture." + item.get("task", item.get("format", "unknown")))
        if drivers != driver_digests(args.fixtures):
            raise ValueError("fixture changed during qualification")
    print(json.dumps(report(pair, metrics, drivers=drivers), indent=2))


if __name__ == "__main__":
    main()
