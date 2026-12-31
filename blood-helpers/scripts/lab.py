"""Shared black-box harness. All data roots and homes are private to a run."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import platform
import queue
import re
import shutil
import signal
import subprocess as sp
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = ROOT / "tmp"
NATIVE = ROOT.parent / "native"
STACK = ("credstore", "usage-scanner", "relay-server", "git-helper", "mcp-relay", "execd")
# The remaining helpers are leaves. A host never starts them as one group, and
# four of them exist on some systems only.
TARGETS = {**dict.fromkeys((*STACK, "hook", "chrome-native-host", "poracode-cli", "hostdb-writer"), ("darwin", "linux", "windows")),
           "wslfs": ("linux",), "wslexec": ("linux",),
           "service-launcher": ("windows",), "pty-job-owner": ("windows",)}
HELPERS = tuple(TARGETS)
CRATES = {"hook": "poracode-hook", "service-launcher": "server-service-launcher"}
GUI = ("usage-scanner", "git-helper", "execd", "hook", "service-launcher", "pty-job-owner")
VERSIONED = ("service-launcher", "pty-job-owner")
NAMES = {h: "poracode-" + ("relay" if h == "relay-server" else h.removeprefix("poracode-")) for h in HELPERS}
ENTRIES = {h: h.replace("-", "_") + ".main" for h in HELPERS}
ENTRIES["hostdb-writer"] = "hostdb.main"
BIN = ROOT / "bin"
RUST = Path(os.environ.get("RUST_BIN_DIR", NATIVE / "target/release")).resolve()
WINDOWS = os.name == "nt"
EXT = ".exe" if WINDOWS else ""
SYSTEM = platform.system().lower()


def release_flags(helper):
    # The CLI waits for people, files and the host: a small program starts and works as fast as a large one.
    return ["--release", *(["--opt", "s"] if helper == "poracode-cli" else [])]


def supported(system=SYSTEM):
    return tuple(h for h in HELPERS if system in TARGETS[h])


def crate(helper):
    return NATIVE / CRATES.get(helper, helper)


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


# Inputs outside native/ referenced by include_str! and host/transport build
# scripts. Cross-platform fixtures copy these files byte for byte.
HOST_INPUTS = (
    "package.json",
    "protocol/remote/v3/generated/ir.json",
    "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json",
    "resources/plugins/app-controls/skills/app-controls/SKILL.md",
    "resources/plugins/computer-use/plugin.json",
    "resources/plugins/devices/skills/device-control/SKILL.md",
    "src/shared/contracts/mcpServer.ts", "src/shared/fixtures/forge-host-replies.json",
    "src/shared/inlineVisuals.ts", "src/shared/mcpAppSandbox.ts", "src/shared/messages.ts",
    "src/shared/scheduleTimeZones.ts", "src/shared/sshRemoteShell.ts",
    "src/shared/sshRemoteScripts.ts", "src/shared/remote/protocol/core.ts",
)

DRIVERS = {
    "credstore": ("linux_keyring.py",),
    "usage-scanner": (),
    "relay-server": ("ws.py", "relay_deadlines.py", "fixtures/relay_deadlines.rs", "fixtures/relay_deadlines.blood"),
    "git-helper": ("git_deps.py",),
    "mcp-relay": ("curl_deps.py", "fixtures/mcp_stdio.py", "mcp_http.py", "mcp_edges.py",
                  "mcp_recovery.py", "tls_fixture.py"),
    "execd": ("sqlite_deps.py", "executor.py", "executor_store.py", "executor_stress.py",
              "executor_boundaries.py", "host_stack.py", "fixtures/execd_child.py",
              "hardening.py", "fixtures/custody_windows.c"),
    "hook": ("loopback.py",),
    "chrome-native-host": (),
    "hostdb-writer": ("sqlite_deps.py", "nfkc_tables.py", "fixtures/hostdb_schema.rs", "fixtures/hostdb_schema.blood",
                      *sorted(p.name for p in (ROOT / "scripts").glob("hostdb_*.py"))),
    "wslfs": (),
    "wslexec": ("wsl_commands.py", "wsl_daemon.py", "wsl_watch.py", "wsl_bridge.py"),
    "service-launcher": (),
    "pty-job-owner": (),
    "poracode-cli": ("idna_tables.py", "fixtures/idna_dump.rs", "cli_lab.py", "cli_units.py", "cli_upgrades.py", "fixtures/cli_host.c", "fixtures/cli_signals.c", "fixtures/cli_services.rs", "fixtures/cli_services.blood", "verify_admin_cli.py", "admin_host.py", "fixtures/admin_cli.json"),
}
# Provider mappings are part of the forwarder's contract.
HOOK_INPUTS = "src/supervisor/agents/*/plugin/hook-spec.json"


def dependencies(folders):
    """The folders of these packages and of every package they declare as a dependency."""
    texts = {p.parent.name: p.read_text(encoding="utf-8") for p in ROOT.glob("*/package.blood")}
    # The first name in a manifest is the package's own.
    names = {re.search(r'name: "([^"]+)"', text)[1]: folder for folder, text in texts.items()}
    found, pending = set(), list(folders)
    while pending:
        folder = pending.pop()
        if folder not in found:
            found.add(folder)
            pending += [names[name] for name in re.findall(r'Dep \{ name: "([^"]+)"', texts[folder])]
    return found


def source_paths(helper, rust=False):
    """The executor's hostd.all-six scenario consumes the entire release set."""
    helpers = set(STACK) if helper == "execd" else {helper}
    if rust:
        folders = {"crates", "hostd", "hostdb-writer", "chrome-native-host", "mcp-relay"} | {
            CRATES.get(item, item) for item in helpers}
        paths = {NATIVE / f for f in ("Cargo.lock", "Cargo.toml", "rust-toolchain.toml", ".cargo/config.toml")}
        paths.update(NATIVE.parent / f for f in HOST_INPUTS)
        if helper == "hook":
            paths.update(NATIVE.parent.glob(HOOK_INPUTS))
        for folder in folders:
            paths.update(p for p in (NATIVE / folder).rglob("*") if p.is_file() and
                         p.suffix in {".rs", ".toml", ".c", ".h", ".sh", ".json", ".ico", ".mjs", ".ps1"})
        return paths
    paths = {ROOT / "package.lock", ROOT / "workspace.blood", ROOT / "blood-lint.json"}
    scripts = {"lab.py", "hostd.py", "differential_verify.py", "build.py", "windows_release.py", "windows_clang.c", "rust_contracts.py",
               "linux_release.py", "libraries.py", "git_deps.py", "curl_deps.py"}
    if helper not in ("relay-server", "hostdb-writer", *VERSIONED):
        scripts.add("original_cases.py")
    if helper in STACK and helper != "credstore":
        scripts.add("rpc.py")
    for item in helpers:
        scripts.add("verify_" + item.replace("-", "_") + ".py")
        scripts.update(DRIVERS[item])
        paths.add(ROOT / item / "fuzz_tests.blood")
    paths.update(ROOT / "scripts" / name for name in scripts)
    for folder in dependencies(helpers):
        paths.add(ROOT / folder / "package.blood")
        paths.update(p for p in (ROOT / folder).rglob("*") if "vendor" not in p.parts
                     and p.is_file() and p.suffix in {".c", ".h", ".blood"})
    return paths


def sources(helper, rust=False):
    sha = hashlib.sha256()
    paths = source_paths(helper, rust)
    for path in sorted(paths, key=lambda p: p.relative_to(ROOT.parent).as_posix().encode()):
        require(not path.is_symlink() and path.is_file(), f"missing regular input {path.name}")
        sha.update(path.relative_to(ROOT.parent).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
    return sha.hexdigest()


def stack_images():
    return {arm: {h: digest(executable(directory, h)) for h in STACK}
            for arm, directory in (("rust", RUST), ("blood", BIN))}


def identical(label, left, right):
    if left != right:
        raise AssertionError(f"{label} differs\nRust  {repr(left)[:600]}\nBlood {repr(right)[:600]}")


def require(ok, label):
    if not ok:
        raise AssertionError(label)


def invoke(binary, args, data, root, env, *, timeout=20):
    done = sp.run([binary, *args], input=data, capture_output=True, cwd=root, env=env, timeout=timeout)
    return done.returncode, done.stdout, done.stderr


def join(label, jobs):
    """Wait for every job, then report all failures and not just the first."""
    failures = [job.exception() for job in jobs if job.exception()]
    if failures:
        raise ExceptionGroup(label + " checks failed", failures[:12])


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
def disposable(parent, prefix):
    target = Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
    try:
        yield target
    finally:
        # Windows can keep both an image section and its current directory
        # open while an exiting fixture is being released. Only poll unlink.
        deadline = time.monotonic() + 5
        while target.exists():
            try:
                shutil.rmtree(target)
            except PermissionError:
                if not WINDOWS or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)


@contextlib.contextmanager
def sandbox(label):
    TMP.mkdir(exist_ok=True)
    with disposable(TMP, label + "-") as root:
        yield root, isolated(root)


def line(stream, timeout=15):
    result = queue.Queue(maxsize=1)
    reader = threading.Thread(target=lambda: result.put(stream.readline()), daemon=True)
    reader.start()
    try:
        return result.get(timeout=timeout)
    except queue.Empty:
        raise TimeoutError("no response line within deadline") from None


def helper_pid(owner, binary, mode):
    if WINDOWS:
        script = ("Get-CimInstance Win32_Process -Filter 'ParentProcessId=" + str(owner) +
                  "' | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress")
        proc = sp.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                      capture_output=True, timeout=10, check=True)
        items = json.loads(proc.stdout or b"[]")
        for item in items if isinstance(items, list) else [items]:
            if item.get("ExecutablePath") and Path(item["ExecutablePath"]).samefile(binary) and mode in item["CommandLine"]:
                return int(item["ProcessId"])
    else:
        text = sp.check_output(["ps", "-axww", "-o", "pid=,ppid=,args="], timeout=6).decode(errors="replace")
        for row in text.splitlines():
            parts = row.strip().split(None, 2)
            if len(parts) == 3 and parts[1] == str(owner) and parts[2].startswith(str(binary) + " " + mode):
                return int(parts[0])
    raise AssertionError(f"no direct {binary.name} {mode} child of isolated host")


def alive(pid):
    if WINDOWS:
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.restype = wintypes.HANDLE
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        handle = k.OpenProcess(0x00100000, False, pid)
        if not handle:
            return False
        try:
            return k.WaitForSingleObject(handle, 0) == 258
        finally:
            k.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def write_all(stream, data):
    pending = memoryview(data)
    while pending:
        n = stream.write(pending)
        require(n, "short pipe write")
        pending = pending[n:]
    stream.flush()


def finish_input(child, timeout):
    child.stdin.close()
    child.stdin = None
    return child.communicate(timeout=timeout)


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
    """The two builds of one helper. `alone` is for a run that leaves no receipt and has no host."""

    def __init__(self, helper, alone=False):
        self.helper = helper
        self.alone = alone
        self.rust = executable(RUST, helper)
        self.blood = executable(BIN, helper)
        for binary in (self.rust, self.blood):
            require(binary.is_file() and not binary.is_symlink(), f"missing regular binary {binary}")
        require(not self.rust.samefile(self.blood), "the two binaries must be independent")
        require(digest(self.rust) != digest(self.blood), "identical binary supplied as both implementations")
        self.source = sources(helper)
        self.reference = sources(helper, True)
        self.binaries = (digest(self.rust), digest(self.blood), None if alone else digest(executable(RUST, "hostd")))
        self.stack = None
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
        identical("sources changed during verification", (self.source, self.reference), (result["source"], result["reference"]))
        identical("images changed during verification", self.binaries, (result["rust"], result["blood"], result["hostd"]))
        if SYSTEM == "linux":
            from linux_release import linkage
            result["elf"] = linkage(self.blood)
            identical("ELF target", self.arch, result["elf"]["arch"])
        if self.helper == "execd":
            result["stack"] = stack_images()
            identical("helper stack changed during verification", self.stack, result["stack"])
            require(self.inventory_identity, "missing executor inventory identity")
            result["inventoryHello"] = self.inventory_identity
        return result

    def hello(self):
        if self.helper in VERSIONED:
            # Started by the task scheduler or over a private pipe. The version
            # line and the format of the image are all that a stager can probe.
            line = self.compare("version", lambda binary: sp.run([binary, "--version"], capture_output=True, check=True, timeout=10).stdout)
            name, version = line.decode().split()
            require(name == NAMES[self.helper], "bad helper name")
            identical("Windows PE subsystem", windows_subsystem(self.rust), windows_subsystem(self.blood))
            self.arch = "x64"
            self.identity = dict(helper=name, helperVersion=version, platform="win32", arch=self.arch)
            return self.identity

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
        # The storage writer does not name its system. The image does.
        self.arch = hello.get("arch") or ("arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64")
        if WINDOWS:
            require(self.arch == "x64", "expected Windows x64 helper")
            identical("Windows PE subsystem", windows_subsystem(self.rust), windows_subsystem(self.blood))
            if not self.alone:
                windows_subsystem(executable(RUST, "hostd"))
        return hello
