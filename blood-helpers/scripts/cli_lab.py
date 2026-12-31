"""Private installations, profiles and terminals for the CLI comparison.

Both programs run at the same paths, one after the other, so that every path
in their output can be compared as it is.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess as sp
import time
from pathlib import Path

from lab import EXT, ROOT, SYSTEM, WINDOWS, alive, digest, disposable, isolated, require

TARGET = {"darwin": "darwin", "linux": "linux", "windows": "win32"}[SYSTEM]
ARCH = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}[
    (os.environ.get("PROCESSOR_ARCHITECTURE") if WINDOWS else os.uname().machine).lower()]
OWN = f"{TARGET}-{'x64' if WINDOWS else ARCH}"
SHARED = "darwin-universal" if SYSTEM == "darwin" else OWN
VOLATILE = [
    (re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"), "UUID"),
    (re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"), "TIME"),
    (re.compile(r"upgrade-\d{13}-\d+"), "UPGRADE"),
    (re.compile(r"generation-\d+"), "generation-N"),
    (re.compile(r'"pid":\d+'), '"pid":N'),
    # The Blood CLI has a help of its own. It also names itself like the server CLI does, and offers more.
    (re.compile(r"(?s)poracode-cli 0\.1\.0\nPortable Poracode host CLI\.\n.*|Poracode runs coding agents on this machine.*|Run poracode ([a-z]+ )?--help\.\n"), "HELP\n"),
    (re.compile(r"poracode-cli: "), "[poracode] "),
    # The Rust CLI does not tell its host the version of the release. A staged start names more after it.
    (re.compile(r"(?m)\t--build-version\t\d+\.\d+\.\d+$"), ""),
    # The checks of `doctor`. The Rust CLI has none.
    (re.compile(r'"checks":\[[^]]*\]'), '"checks":[]'),
    (re.compile(r"(?s)\nok profile: .*|\nwarn profile: .*"), ""),
    (re.compile(r"`poracode-cli serve`"), "`poracode serve`"),
    (re.compile(r"\[poracode\] --out copies only the database.*\n"), ""),
    (re.compile(r"backup requires --out <dir>"), "backup requires --to <dir>"),
]


# The digests of the two programs, which releases and journals record, and of
# the archives with them. Any other digest stays visible.
IMAGES = set()
ARCHIVES = set()


def steady(text):
    """The text without times, random names, process numbers and the program itself."""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "surrogateescape")
    for pattern, name in VOLATILE:
        text = pattern.sub(name, text)
    for image in IMAGES:
        text = text.replace(image, "CLI-DIGEST")
    for archive in ARCHIVES:
        text = text.replace(archive, "ARCHIVE-DIGEST")
    return text


def masked(text, pid, name):
    """The text without a process number, which can be a single digit on Windows."""
    return re.sub(rf"(?<![0-9A-Za-z]){pid}(?![0-9A-Za-z])", name, str(text))


def write(path, data="", mode=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, (dict, list)):
        data = json.dumps(data)
    path.write_bytes(data.encode() if isinstance(data, str) else data)
    if mode is not None:
        path.chmod(mode)
    return path


def script(path, body):
    """A small program. Windows has none that starts like an image."""
    return write(path, "#!/bin/sh\n" + body + "\n", 0o755)


def tree(folder):
    """Every entry with its kind, permissions and contents."""
    found = {}
    if not os.path.lexists(folder):
        return None
    for base, folders, files in os.walk(folder):
        folders.sort()
        for name in folders + sorted(files):
            path = Path(base, name)
            info = path.lstat()
            key = steady(path.relative_to(folder).as_posix())
            # Two upgrades have the same steady name. Keep both, in the order of their times.
            while key in found:
                key += "+"
            if key.endswith("poracode-server.pid"):
                found[key] = "PID"
            elif stat.S_ISLNK(info.st_mode) or os.path.isjunction(path):
                found[key] = ("link", steady(os.readlink(path)))
            elif stat.S_ISDIR(info.st_mode):
                found[key] = ("folder", oct(info.st_mode & 0o777))
            else:
                data = path.read_bytes()
                shown = steady(data if len(data) < 65536 and b"\0" not in data else hashlib.sha256(data).hexdigest())
                found[key] = ("file", oct(info.st_mode & 0o777), shown)
    return found


def difference(left, right, path=""):
    """The first place where two observations differ."""
    if type(left) is type(right) and isinstance(left, (list, tuple)) and len(left) == len(right):
        for i, (a, b) in enumerate(zip(left, right)):
            if a != b:
                shown = left[0] if isinstance(left[0], tuple) and all(isinstance(x, str) for x in left[0]) else i
                return difference(a, b, f"{path}[{i}: {shown}]" if shown != i else f"{path}[{i}]")
    if isinstance(left, dict) and isinstance(right, dict) and left.keys() == right.keys():
        key = next(k for k in left if left[k] != right[k])
        return difference(left[key], right[key], f"{path}[{key!r}]")
    if isinstance(left, str) and isinstance(right, str):
        at = next((i for i, (a, b) in enumerate(zip(left, right)) if a != b), min(len(left), len(right)))
        left, right = left[max(0, at - 80):at + 300], right[max(0, at - 80):at + 300]
    return f"{path}\nRust  {left!r:.1500}\nBlood {right!r:.1500}"


def compile_host(folder):
    target = folder / ("fixture-host" + EXT)
    # A native fixture avoids an emulated Windows process holding its own
    # image open after exit. Both CLIs still run at their release architecture.
    compiler = os.environ.get("BH_CLI_HOST_CC") or os.environ.get("BLOOD_CC") or shutil.which("clang") or "cc"
    sp.run([compiler, "-O1", ROOT / "scripts/fixtures/cli_host.c", "-o", target], check=True)
    return target


# The shell leads the session, as in a real terminal, and tells the code of the program.
# It stays until everything is read: when a leader ends, macOS waits about a second for the
# reader and then drops the rest. A busy machine can keep the reader away for longer.
LEADER = 'trap : INT; held=$1 tell=$2; shift 2; "$@"; echo $? > "/dev/fd/$tell"; read -r _ < "/dev/fd/$held"'


def at_terminal(line, keys, *, cwd, env, streams=(0, 1, 2), timeout=60, asked=lambda question, new: question.encode() in new):
    """Run a program at a terminal: its code, what the terminal showed and the output streams that are pipes.
    `keys` are questions with the bytes that answer them. `asked` finds a question in what is new since the last answer."""
    import fcntl
    import pty
    import select
    import termios
    ours, theirs = pty.openpty()
    (held, release), (told, tell) = os.pipe(), os.pipe()
    pipes = [theirs if n in streams else (sp.DEVNULL if n == 0 else sp.PIPE) for n in range(3)]
    child = sp.Popen(["/bin/sh", "-c", LEADER, "sh", str(held), str(tell), *line], stdin=pipes[0], stdout=pipes[1], stderr=pipes[2], cwd=cwd, env=env,
                     start_new_session=True, preexec_fn=lambda: fcntl.ioctl(theirs, termios.TIOCSCTTY, 0), pass_fds=(held, tell))
    for end in (theirs, held, tell):
        os.close(end)
    shown, waiting, at, code = b"", list(keys), 0, None
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            if waiting and asked(waiting[0][0], shown[at:]):
                at = len(shown)
                # The program can still be about to hide what is typed.
                time.sleep(0.05)
                os.write(ours, waiting.pop(0)[1])
            # Once the program has ended, all that it wrote is there.
            if select.select([ours], [], [], 0.03 if code is None else 0)[0]:
                shown += os.read(ours, 65536)
            elif code is not None:
                break
            elif select.select([told], [], [], 0)[0]:
                code = int(os.read(told, 16))
        require(code is not None, f"the program did not end, got {shown!r}")
        os.close(release)
        release = None
        plain = [stream.read() for stream in (child.stdout, child.stderr) if stream]
        child.wait(timeout=10)
    finally:
        if release is not None:
            os.close(release)
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        for stream in (child.stdout, child.stderr):
            if stream:
                stream.close()
        os.close(ours)
        os.close(told)
    require(not waiting, f"no question {waiting}, got {shown!r}")
    # A shell adds 128 to a signal, which Python shows as a negative number.
    return code if code < 128 else 128 - code, shown, plain


class Stage:
    """One fresh machine: a home, a profile, an installation and a host."""

    def __init__(self, base, host, binary):
        self.base, self.host, self.binary = base, host, binary
        self.env = isolated(base)
        self.env.pop("PORACODE_CREDSTORE_TEST_VAULT_DIR")
        self.fixture = base / "fixture"
        self.fixture.mkdir()
        self.env["CLI_FIXTURE"] = str(self.fixture)
        if WINDOWS:
            # The lock names this machine, and Windows tells its name in the environment.
            self.env["COMPUTERNAME"] = socket.gethostname()
        self.home = base / "home"
        self.profile = base / "profile"
        self.root = base / "profile.host-v1"
        self.prefix = base / "prefix"
        self.tool = base / "tool" / ("poracode-cli" + EXT)
        self.tool.parent.mkdir()
        shutil.copy2(binary, self.tool)
        self.seen = []

    def call(self, *args, program=None, data=b"", timeout=60, cwd=None, **env):
        """Run the CLI and keep what a user sees. An environment value of None removes the variable."""
        merged = {k: v for k, v in {**self.env, **{k: v if v is None else str(v) for k, v in env.items()}}.items() if v is not None}
        done = sp.run([program or self.tool, *map(str, args)], input=data, capture_output=True, cwd=cwd or self.base, env=merged, timeout=timeout)
        code = 0 if args[:1] == ("doctor",) and done.returncode == 1 else done.returncode
        result = (tuple(map(str, args)), code, steady(done.stdout), steady(done.stderr))
        self.seen.append(result)
        return result

    def fake_host(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.host, path)
        return path

    def shown_host(self):
        """A host that only shows how it was started."""
        write(self.fixture / "show")
        return self.fake_host(self.base / ("host" + EXT))

    def unheard(self, *args, program=None, **env):
        """Run the CLI with nobody left to read its messages."""
        ours, theirs = os.pipe()
        os.close(ours)
        try:
            done = sp.run([program or self.tool, *map(str, args)], stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=theirs, cwd=self.base, env={**self.env, **{k: str(v) for k, v in env.items()}}, timeout=60)
        finally:
            os.close(theirs)
        self.seen.append((tuple(map(str, args)), done.returncode, steady(done.stdout)))

    def calls(self):
        path = self.fixture / "calls"
        return steady(path.read_bytes()).splitlines() if path.exists() else []

    def release(self, folder, version="1.0.0", *, cli=True, host=True, target=OWN, **marker):
        """A self-contained release as the installers unpack it."""
        write(folder / "package.json", {"name": "poracode", "version": version})
        write(folder / "standalone.json", {"formatVersion": 2, "kind": "poracode-standalone-runtime", "version": version, "target": target, **marker})
        if cli:
            launcher = folder / "bin" / ("poracode" + EXT)
            launcher.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(self.binary, launcher)
        if host:
            self.fake_host(folder / "resources/hostd" / OWN / ("poracode-hostd" + EXT))
        return folder

    def install(self, version="1.0.0", folder=None, **options):
        """An installation with this release active. Answers its command."""
        release = self.release(self.prefix / "releases" / (folder or version), version, **options)
        self.activate(release)
        return self.prefix / "current/bin" / ("poracode" + EXT)

    def activate(self, release):
        link = self.prefix / "current"
        if WINDOWS:
            import _winapi
            _winapi.CreateJunction(str(release), str(link))
        else:
            link.symlink_to(Path("releases") / release.name)

    def deactivate(self):
        link = self.prefix / "current"
        link.rmdir() if WINDOWS else link.unlink()

    def pack(self, folder, name="release.tar.gz"):
        archive = self.base / name
        # Only the tar of Windows itself writes zip files and takes its paths.
        tar = Path(os.environ["SYSTEMROOT"], "System32/tar.exe") if WINDOWS else "tar"
        sp.run([tar, "-a", "-cf", archive, "-C", folder, "."] if archive.suffix == ".zip" else [tar, "-czf", archive, "-C", folder, "."], check=True, env=self.env)
        return archive

    def owner(self):
        path = self.root / ".host-owner.json"
        try:
            record = json.loads(path.read_text())
            # Other records in these cases name processes that must not be touched.
            return record["pid"] if record["ownerGeneration"] == f"generation-{record['pid']}" else None
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def wait_owner(self, previous=None):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.owner() not in (None, previous) and (self.root / "host-control.json").exists():
                return self.owner()
            time.sleep(0.01)
        raise AssertionError("the fixture host did not start")

    @contextlib.contextmanager
    def served(self, command, *args, **env):
        """The CLI in the foreground with its host."""
        merged = {**self.env, **{k: str(v) for k, v in env.items()}}
        with sp.Popen([command, "serve", *map(str, args)], cwd=self.base, env=merged, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL) as child:
            own = None
            try:
                own = self.wait_owner()
                yield child
            finally:
                # A host that an upgrade put in its place reads the same mark, and must stay.
                if child.poll() is None and self.owner() in (own, None):
                    (self.root / ".fixture-stop").touch()
                child.wait(timeout=15)

    def finish(self):
        """What this run left behind, after stopping its hosts."""
        pid = self.owner()
        running = bool(pid and alive(pid))
        if running:
            (self.root / ".fixture-stop").touch()
            deadline = time.monotonic() + 10
            while alive(pid) and time.monotonic() < deadline:
                time.sleep(0.01)
            with contextlib.suppress(OSError):
                if alive(pid):
                    os.kill(pid, signal.SIGTERM)
        return running

    def terminal(self, *args, answers=(), streams=(0, 1, 2), program=None, timeout=60, **env):
        """Run the CLI at a terminal. Each answer follows the text that asks for it."""
        merged = {**self.env, "TERM": "dumb", **{k: str(v) for k, v in env.items()}}
        keys = [(question, answer.encode() + b"\n") for question, answer in answers]
        code, shown, plain = at_terminal([program or self.tool, *map(str, args)], keys, cwd=self.base, env=merged, streams=streams, timeout=timeout)
        result = (tuple(map(str, args)), code, steady(shown), [steady(text) for text in plain])
        self.seen.append(result)
        return result


@contextlib.contextmanager
def laboratory(pair):
    IMAGES.update((digest(pair.rust), digest(pair.blood)))
    with disposable(None if WINDOWS else "/tmp", "bh-cli-") as scratch:
        scratch = scratch.resolve()
        yield Laboratory(scratch, compile_host(scratch))


class Laboratory:
    def __init__(self, scratch, host):
        self.scratch, self.host = scratch, host

    def run(self, binary, exercise):
        base = self.scratch / "machine"
        base.mkdir()
        stage = Stage(base, self.host, binary)
        try:
            answer = exercise(stage)
            running = stage.finish()
            return stage.seen, answer, stage.calls(), running
        finally:
            stage.finish()
            # A test can leave a folder that nobody may enter.
            for folder, _, _ in os.walk(base):
                os.chmod(folder, 0o755)
            # Windows releases a program that has just ended a little later.
            deadline = time.monotonic() + (20 if WINDOWS else 0)
            while True:
                try:
                    shutil.rmtree(base)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.1)


@contextlib.contextmanager
def service_drivers():
    """The service modules of both programs, driven by a script instead of a service manager."""
    from build import blood, compiler_env, copy_workspace
    from lab import NATIVE
    from rust_contracts import link_dir, locate, optimized, target_flags
    with disposable(None if WINDOWS else "/tmp", "bh-units-") as folder:
        folder = folder.resolve()
        fixtures = ROOT / "scripts/fixtures"
        rust, own = folder / ("rust" + EXT), folder / ("blood" + EXT)
        deps = link_dir(folder)
        flags = ["rustc", "--edition", "2024", *optimized(), "-Awarnings", fixtures / "cli_services.rs", "-L", f"dependency={deps}", "-o", rust]
        for name in ("serde", "serde_json", "sha2", "libc", "tokio", "url"):
            flags += ["--extern", f"{name}={locate(deps, name)}"]
        sp.run([*flags, *target_flags()], cwd=NATIVE, check=True)
        stage = folder / "workspace"
        copy_workspace(stage)
        shutil.copyfile(fixtures / "cli_services.blood", stage / "poracode-cli/main.blood")
        env, target = compiler_env(folder / "stores"), []
        if os.environ.get("BLOOD_MUSL_PREFIX"):
            # The released programs of Linux use musl, whose error texts are its own.
            import linux_release
            target = ["--target", linux_release.prepare(stage, Path(os.environ["BLOOD_MUSL_PREFIX"]), env, helpers=("poracode-cli",))]
        blood(env, "build", "poracode_cli.main", *target, "--release", "-o", own, cwd=stage)
        yield rust, own
