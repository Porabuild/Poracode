"""Shared black-box harness. All data roots and homes are private to a run."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import platform
import queue
import signal
import subprocess as sp
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = ROOT / "tmp"
NATIVE = ROOT.parent / "native"
HELPERS = ("credstore", "usage-scanner", "relay-server", "git-helper", "mcp-relay", "execd")
NAMES = {h: "poracode-" + ("relay" if h == "relay-server" else h) for h in HELPERS}
ENTRIES = {h: h.replace("-", "_") + ".main" for h in HELPERS}
BIN = ROOT / "bin"
RUST = Path(os.environ.get("RUST_BIN_DIR", NATIVE / "target/release")).resolve()
WINDOWS = os.name == "nt"
EXT = ".exe" if WINDOWS else ""
SYSTEM = platform.system().lower()


def executable(folder, helper):
    return folder / (NAMES.get(helper, "poracode-" + helper) + EXT)


def windows_subsystem(path):
    with path.open("rb") as stream:
        require(stream.read(2) == b"MZ", "missing DOS header")
        stream.seek(60)
        stream.seek(int.from_bytes(stream.read(4), "little"))
        header = stream.read(94)
        require(len(header) == 94 and header[:6] == b"PE\0\0\x64\x86" and
                header[24:26] == b"\x0b\x02", "expected x64 PE32+")
        return int.from_bytes(header[92:94], "little")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def sources(helper, rust=False):
    """Fingerprint source content, including test drivers, independent of path."""
    sha = hashlib.sha256()
    base = NATIVE if rust else ROOT
    folders = [helper, "crates", "hostd"] if rust else [helper, "common"]
    if not rust and helper in ("relay-server", "execd", "mcp-relay"):
        folders.append("crypto")
    paths = [base / f for f in (["Cargo.lock", "Cargo.toml"] if rust else ["package.lock", "workspace.blood"])]
    if not rust and helper in ("git-helper", "mcp-relay", "execd"):
        folders.append("process")
    if not rust and helper == "mcp-relay":
        folders.append("tls")
    for folder in folders:
        paths.extend(p for p in (base / folder).rglob("*")
                     if "vendor" not in p.parts and p.is_file() and p.suffix in {".rs", ".toml", ".c", ".h", ".blood", ".py"})
    if not rust:
        paths.extend(base / "scripts" / name for name in
                     ("lab.py", "hostd.py", "differential_verify.py", "build.py", "windows_release.py",
                      "verify_" + helper.replace("-", "_") + ".py"))
        paths.append(base / "fuzz" / (helper + ".blood"))
        if helper != "credstore":
            paths.append(base / "scripts/rpc.py")
        if helper == "mcp-relay":
            paths.extend(base / "scripts" / name for name in
                         ("curl_deps.py", "fixtures/mcp_stdio.py", "mcp_http.py", "mcp_edges.py", "tls_fixture.py", "verify_git_helper.py"))
        if helper == "execd":
            paths.extend(base / "scripts" / name for name in
                         ("sqlite_deps.py", "executor.py", "executor_store.py", "executor_stress.py",
                          "host_stack.py", "fixtures/execd_child.py", "rust_contracts.py", "original_cases.py",
                          "verify_git_helper.py", "verify_mcp_relay.py", "fixtures/mcp_stdio.py",
                          "verify_relay_server.py", "verify_usage_scanner.py", "ws.py"))
        if helper == "git-helper":
            paths.append(base / "scripts/git_deps.py")
        if helper == "relay-server":
            paths.extend(base / "scripts" / name for name in
                         ("ws.py", "relay_deadlines.py", "fixtures/relay_deadlines.rs", "fixtures/relay_deadlines.blood"))
    for p in sorted(paths, key=lambda path: path.relative_to(base).as_posix().encode()):
        sha.update(p.relative_to(base).as_posix().encode() + b"\0" + p.read_bytes() + b"\0")
    return sha.hexdigest()


def identical(label, left, right):
    if left != right:
        raise AssertionError(f"{label} differs\nRust  {repr(left)[:600]}\nBlood {repr(right)[:600]}")


def require(ok, label):
    if not ok:
        raise AssertionError(label)


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()


def isolated(root):
    # No inherited product, provider, proxy, Git, agent or keychain configuration.
    env = {k: v for k, v in os.environ.items()
           if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
                            "SYSTEMDRIVE", "PROCESSOR_ARCHITECTURE", "LANG", "TERM"}}
    home = root / "home"
    home.mkdir(exist_ok=True)
    env.update(HOME=str(home), USERPROFILE=str(home), TMPDIR=str(root), TMP=str(root), TEMP=str(root),
               XDG_CONFIG_HOME=str(home / "config"), XDG_CACHE_HOME=str(home / "cache"),
               XDG_DATA_HOME=str(home / "data"), XDG_STATE_HOME=str(home / "state"),
               LOCALAPPDATA=str(home / "Local"), APPDATA=str(home / "Roaming"),
               PORACODE_BASE_DIR=str(root / "profile"), PORACODE_MOCK_AGENTS="1",
               PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1", GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0", GIT_CEILING_DIRECTORIES=str(root), LC_ALL="C", TZ="UTC",
               PORACODE_CREDSTORE_TEST_VAULT_DIR=str(root / "vault"))
    return env


@contextlib.contextmanager
def git_sandbox():
    # A non-repo nested inside a checkout is part of that checkout for both
    # Git and libgit2, including checkpoint reference updates. Keep the
    # entire fixture outside the worktree and refuse any enclosing repo.
    with tempfile.TemporaryDirectory(prefix="poracode-git-") as directory:
        root = Path(directory).resolve()
        require(not root.is_relative_to(ROOT.parent), "temporary repo would be in the checkout")
        require(not any((p / ".git").exists() for p in (root, *root.parents)), "enclosing worktree")
        env = isolated(root)
        probe = sp.run(["git", "rev-parse", "--git-dir"], cwd=root, env=env, capture_output=True, timeout=5)
        require(probe.returncode != 0, "disposable location resolves to a repository")
        yield root, env


@contextlib.contextmanager
def sandbox(label):
    TMP.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TMP, prefix=label + "-") as folder:
        root = Path(folder)
        yield root, isolated(root)


def line(stream, timeout=15):
    result = queue.Queue(maxsize=1)
    reader = threading.Thread(target=lambda: result.put(stream.readline()), daemon=True)
    reader.start()
    try:
        return result.get(timeout=timeout)
    except queue.Empty:
        raise TimeoutError("no response line within deadline") from None


def stop(child):
    if child.poll() is None:
        if WINDOWS:
            sp.run(["taskkill", "/PID", str(child.pid), "/T", "/F"], capture_output=True, timeout=10)
        else:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=10)


@contextlib.contextmanager
def running(argv, cwd, env, *, pass_fds=()):
    with sp.Popen(argv, cwd=cwd, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE,
                  start_new_session=not WINDOWS, bufsize=0, pass_fds=pass_fds) as child:
        try:
            yield child
        finally:
            stop(child)


class Pair:
    def __init__(self, helper):
        self.helper = helper
        self.rust = executable(RUST, helper)
        self.blood = executable(BIN, helper)
        for binary in (self.rust, self.blood):
            require(binary.is_file() and not binary.is_symlink(), f"missing regular binary {binary}")
        require(not self.rust.samefile(self.blood), "the two binaries must be independent")
        require(digest(self.rust) != digest(self.blood), "identical binary supplied as both implementations")
        self.cases = {}
        self.arch = None
        self.identity = None
        self.inventory_identity = None

    def record(self, name, count=1):
        self.cases[name] = self.cases.get(name, 0) + count

    def compare(self, name, exercise):
        left = exercise(self.rust)
        right = exercise(self.blood)
        identical(name, left, right)
        self.record(name)
        return left

    def result(self):
        result = dict(helper=self.helper, platform=SYSTEM, kernel=platform.machine(), arch=self.arch, hello=self.identity,
                      cases=self.cases, source=sources(self.helper), reference=sources(self.helper, True),
                      rust=digest(self.rust), blood=digest(self.blood), hostd=digest(executable(RUST, "hostd")))
        if self.helper == "execd":
            require(self.inventory_identity, "missing executor inventory identity")
            result["inventoryHello"] = self.inventory_identity
        return result

    def hello(self):
        def probe(binary):
            with sandbox("hello") as (root, env):
                p = sp.run([binary, "--hello"], input=b"", capture_output=True,
                           cwd=root, env=env, timeout=10)
                require(p.returncode == 0 and not p.stderr and p.stdout.count(b"\n") == 1, "bad hello framing")
                obj = json.loads(p.stdout)
                require(obj["helper"] == NAMES[self.helper], "bad helper name")
                return obj
        hello = self.compare("hello", probe)
        self.identity = hello
        self.arch = hello["arch"]
        if WINDOWS:
            require(self.arch == "x64", "expected Windows x64 helper")
            identical("Windows PE subsystem", windows_subsystem(self.rust), windows_subsystem(self.blood))
            windows_subsystem(executable(RUST, "hostd"))
        return hello
