"""Compare the Windows service launcher: selection, pinned images, the started host and its end.

A renamed Python stands in for the hosts. It reports what it was started with.
"""
from __future__ import annotations

import concurrent.futures as futures
import contextlib
import ctypes
import json
import os
import shutil
import subprocess as sp
import sys
import sysconfig
import threading
import time
from pathlib import Path

from lab import digest, identical, isolated, require, sandbox

NONCE = "0123456789abcdef" * 3
PROBE = r"""
import ctypes, json, os, sys, time
k = ctypes.WinDLL("kernel32")
k.GetCommandLineW.restype = ctypes.c_wchar_p
k.GetEnvironmentStringsW.restype = ctypes.c_void_p
at, block = k.GetEnvironmentStringsW(), []
while text := ctypes.wstring_at(at):
    block.append(text); at += 2 * len(text.encode("utf-16-le")) // 2 + 2
folder = os.path.dirname(os.path.dirname(os.path.dirname(sys.argv[0]))) if sys.argv[0].endswith("server.cjs") else os.getcwd()
folder = os.path.dirname(folder) if sys.argv[0].endswith("server.cjs") else folder
print("probe output"); print("probe error", file=sys.stderr)
report = dict(line=k.GetCommandLineW(), args=sys.argv, cwd=os.getcwd(), block=block, image=sys.executable, stdin=sys.stdin.read(), console=bool(k.GetConsoleWindow()))
with open(os.path.join(folder, "probe.tmp"), "w", encoding="utf-8") as out: json.dump(report, out)
os.replace(os.path.join(folder, "probe.tmp"), os.path.join(folder, "probe.json"))
if os.path.exists(os.path.join(folder, "wait")):
    while not os.path.exists(os.path.join(folder, "go")): time.sleep(0.02)
sys.stdout.flush(); sys.stderr.flush()
k.ExitProcess(int(open(os.path.join(folder, "exit")).read()))
"""
IMAGES = (("hostd", "poracode-hostd.exe"), ("hostdb-writer", "poracode-hostdb-writer.exe"), ("execd", "execd-v1.exe"), ("wsl-helpers/mcp-relay", "poracode-mcp-relay.exe"))
KEPT = "SystemRoot SystemDrive ComSpec TEMP TMP USERPROFILE APPDATA LOCALAPPDATA ProgramData ProgramFiles ProgramFiles(x86) USERNAME USERDOMAIN HOMEDRIVE HOMEPATH PATH PATHEXT".split()


def interpreter(folder, name):
    """This Python under another name, with its library where it is."""
    folder.mkdir(parents=True, exist_ok=True)
    home = Path(sys.base_prefix)
    for file in (f"python{sys.version_info.major}{sys.version_info.minor}.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
        if (home / file).exists():
            shutil.copy2(home / file, folder / file)
    shutil.copy2(home / "python.exe", folder / name)
    (folder / f"python{sys.version_info.major}{sys.version_info.minor}._pth").write_text(f"{sysconfig.get_path('stdlib')}\n{home / 'DLLs'}\n", encoding="utf-8")
    return folder / name


def junction(link, to):
    import _winapi
    _winapi.CreateJunction(str(to), str(link))


class Install:
    """One arm's prefix. Both have the same shape, so only their folder differs."""

    def __init__(self, root, name, binary, node):
        self.root = root / name
        self.prefix = self.root / "selected préfix"
        self.release = self.prefix / "releases" / "r 1"
        self.node = node
        self.profile = self.root / "pro file"
        (self.release / "lib").mkdir(parents=True)
        (self.release / "lib/server.cjs").write_text(PROBE, encoding="utf-8")
        for version in ("v1", "v2"):
            shutil.copy2(binary, self.prefix / f"service-launcher-{version}.exe")
        junction(self.prefix / "current", self.release)
        (self.prefix / "exit").write_text("0")
        self.images = []

    def native(self):
        self.images = [interpreter(self.release / "bin", "poracode.exe")]
        (self.prefix / "serve").write_text(PROBE, encoding="utf-8")
        for folder, file in IMAGES:
            path = self.release / "resources" / folder / "win32-x64" / file
            path.parent.mkdir(parents=True)
            path.write_bytes(f"image {file}".encode() * 40000)
            self.images.append(path)
        return self

    def run(self, args, version="v1", env=None, **options):
        done = sp.run([options.pop("image", self.prefix / f"service-launcher-{version}.exe"), *map(str, args)], stdin=sp.DEVNULL, capture_output=True, cwd=self.root, env=env, timeout=30)
        return self.report(done.returncode, done.stdout, done.stderr)

    def v1(self, config="", node=None, prefix=None, profile=None, nonce=NONCE):
        return ["--run-v1", nonce, node or self.node, prefix or self.prefix, profile or self.profile, config]

    def v2(self, prefix=None, profile=None, hashes=(), root="C:\\", nonce=NONCE):
        known = [digest(path) if path.is_file() else "0" * 64 for path in self.images]
        for index, value in hashes:
            known[index] = value
        return ["--run-native-v2", nonce, prefix or self.prefix, profile or self.profile, *known, root]

    def report(self, code, out, err):
        """Everything observable, with this arm's own folder and process ids removed."""
        probe, log = self.prefix / "probe.json", self.prefix / "service-startup.log"
        seen = probe.read_text(encoding="utf-8") if probe.is_file() else ""
        text = log.read_text(encoding="utf-8") if log.is_file() else None
        report = json.loads(seen) if seen else None
        plain = lambda value: value.replace(str(self.root), "ROOT").replace(str(self.root).replace("\\", "/"), "ROOT") if isinstance(value, str) else [plain(item) for item in value] if isinstance(value, list) else value
        if text:
            import re
            text = re.sub(r"\(pid \d+\)", "(pid N)", plain(text))
        return code, out, err, {key: plain(value) for key, value in report.items()} if report else None, text


def both(pair, root, name, prepare, act):
    """The same case for each arm in a new prefix of its own."""
    folder = root / name.replace(" ", "-")
    folder.mkdir()
    arms = [Install(folder, arm, binary, NODE[0]) for arm, binary in (("one", pair.rust), ("two", pair.blood))]
    results = []
    for arm in arms:
        prepare(arm)
        results.append(act(arm))
    identical(f"launcher {name}", *results)
    pair.record("launches")
    return results[0]


NODE = [None]


def node_cases(root, env):
    nothing = lambda arm: None
    run = lambda **values: lambda arm: arm.run(arm.v1(**{key: value(arm) if callable(value) else value for key, value in values.items()}), env=env)

    def config(arm):
        (arm.root / "con fig.json").write_text("{}")

    def outside(arm):
        os.rmdir(arm.prefix / "current")
        other = arm.root / "elsewhere"
        shutil.copytree(arm.release, other)
        junction(arm.prefix / "current", other)

    def nested(arm):
        os.rmdir(arm.prefix / "current")
        (arm.release / "deep/lib").mkdir(parents=True)
        shutil.copy2(arm.release / "lib/server.cjs", arm.release / "deep/lib")
        junction(arm.prefix / "current", arm.release / "deep")

    def linked_lib(arm):
        (arm.release / "lib").rename(arm.release / "real")
        junction(arm.release / "lib", arm.release / "real")

    def twice_linked_log(arm):
        (arm.prefix / "other.log").write_text("before\n")
        os.link(arm.prefix / "other.log", arm.prefix / "service-startup.log")

    cases = {"plain": (nothing, run()), "config": (config, run(config=lambda arm: arm.root / "con fig.json")), "missing config": (nothing, run(config=lambda arm: arm.root / "none")), "folder as config": (nothing, run(config=lambda arm: arm.root)), "relative config": (config, run(config="con fig.json")),
             "profile with a quote": (nothing, run(profile='C:\\a "b\\"c\\\\" d')), "profile ending in slashes": (nothing, run(profile="C:\\with space\\\\")), "short profile": (nothing, run(profile="C:\\p\\")), "unicode profile": (nothing, run(profile="C:\\日本 é\\\U0001f3b5")), "forward slashes": (nothing, run(prefix=lambda arm: str(arm.prefix).replace("\\", "/"), profile="C:/p")),
             "verbatim prefix": (nothing, run(prefix=lambda arm: "\\\\?\\" + str(arm.prefix))), "lower case prefix": (nothing, run(prefix=lambda arm: str(arm.prefix).lower())), "trailing slash": (nothing, run(prefix=lambda arm: str(arm.prefix) + "\\")), "dotted prefix": (nothing, run(prefix=lambda arm: str(arm.prefix / "releases" / "..")))}
    for index, value in enumerate(("relative", "", "\\rooted", "C:relative", "C:\\a\nb", "C:\\a\x7fb", "C:\\a\u0085b", "\\\\server\\share\\x", "\\\\.\\C:\\x", "\\\\?\\C:\\x", "//server/share/x", "C:", "C:/", "/rooted", "\\\\server", "\\\\server\\", "\\\\", "\\\\\\server\\share", "\\\\?\\", "\\\\?\\x", "\\/server\\share", "1:\\x", "é:\\x", "\\\\.\\", "\\??\\C:\\x", "CC:\\x", "C:\\\\x", "\\\\?\\UNC\\a\\b", "//?/C:/x")):
        cases[f"profile {index}"] = (nothing, run(profile=value))
        cases[f"prefix {index}"] = (nothing, run(prefix=value))
    for index, nonce in enumerate(("", NONCE[:-1], NONCE + "0", "g" * 48, NONCE.upper())):
        cases[f"nonce {index}"] = (nothing, run(nonce=nonce))
    cases |= {"outside releases": (outside, run()), "nested release": (nested, run()), "linked lib": (linked_lib, run()), "no current": (lambda arm: os.rmdir(arm.prefix / "current"), run()), "no entry": (lambda arm: (arm.release / "lib/server.cjs").unlink(), run()),
              "folder as entry": (lambda arm: ((arm.release / "lib/server.cjs").unlink(), (arm.release / "lib/server.cjs").mkdir()), run()), "log twice linked": (twice_linked_log, run()), "log is a folder": (lambda arm: (arm.prefix / "service-startup.log").mkdir(), run()), "log kept": (lambda arm: (arm.prefix / "service-startup.log").write_text("before\n"), run()),
              "read only log": (lambda arm: ((arm.prefix / "service-startup.log").write_text(""), (arm.prefix / "service-startup.log").chmod(0o400)), lambda arm: (run()(arm), (arm.prefix / "service-startup.log").chmod(0o600))[0]), "missing node": (nothing, run(node=lambda arm: arm.root / "node.exe")), "folder as node": (lambda arm: (arm.root / "node.exe").mkdir(), run(node=lambda arm: arm.root / "node.exe")),
              "not a program": (lambda arm: (arm.root / "node.exe").write_text("no"), run(node=lambda arm: arm.root / "node.exe")), "another name": (lambda arm: shutil.copy2(arm.node, arm.root / "other.exe"), run(node=lambda arm: arm.root / "other.exe")), "upper case node": (nothing, run(node=lambda arm: arm.node.with_name("NODE.EXE"))),
              "wrong image": (nothing, lambda arm: arm.run(arm.v1(), "v2", env)), "image elsewhere": (lambda arm: shutil.copy2(arm.prefix / "service-launcher-v1.exe", arm.root), lambda arm: arm.run(arm.v1(), env=env, image=arm.root / "service-launcher-v1.exe")),
              "other image name": (lambda arm: shutil.copy2(arm.prefix / "service-launcher-v1.exe", arm.prefix / "Service-Launcher-v1.exe.exe"), lambda arm: arm.run(arm.v1(), env=env, image=arm.prefix / "Service-Launcher-v1.exe.exe"))}
    for code in (1, 3, 255, 256, 1223, 0x7fffffff, 0x80000000, 0xc0000005, 0xffffffff):
        cases[f"exit {code}"] = (lambda arm, code=code: (arm.prefix / "exit").write_text(str(code)), run())
    for index, args in enumerate(([], ["--version"], ["--version", "x"], ["--hello"], [""], ["x"] * 6, ["x"] * 10)):
        cases[f"arguments {index}"] = (nothing, lambda arm, args=args: arm.run(args, env=env))
    for count in (5, 7, 9, 10):
        cases[f"{count} arguments"] = (nothing, lambda arm, count=count: arm.run((arm.v1() + ["x"] * 4)[:count], env=env))
    cases["changed environment"] = (nothing, lambda arm: arm.run(arm.v1(), env=env | {"node_options": "--x", "NODE_PATH": "x", "Electron_Run_As_Node": "1", "PORACODE_BASE_DIR": "x", "PORACODE_APP_VERSION": "x", "PORACODE_UPGRADE_STAGING": "x", "PORACODE_OTHER": "stays é", "zz": "", "A B": "c=d"}))
    return cases


def native_cases(root, env):
    ready = lambda arm: arm.native()
    run = lambda **values: lambda arm: arm.run(arm.v2(**{key: value(arm) if callable(value) else value for key, value in values.items()}), "v2", env)

    def change(action):
        return lambda arm: action(arm.native())

    def linked(name):
        def act(arm):
            folder = arm.native().release / name
            folder.rename(folder.with_name("moved"))
            junction(folder, folder.with_name("moved"))
        return change(lambda arm: None) if name is None else act

    cases = {"native": (ready, run()), "native root with spaces": (ready, run(root="C:\\a b\\")), "native relative root": (ready, run(root="x")), "native empty root": (ready, run(root="")), "native profile": (ready, run(profile="\\\\server\\share\\pro file")), "native verbatim": (ready, run(prefix=lambda arm: "\\\\?\\" + str(arm.prefix))),
             "native upper case hashes": (ready, run(hashes=lambda arm: [(index, digest(path).upper()) for index, path in enumerate(arm.images)])), "native wrong image": (ready, lambda arm: arm.run(arm.v2(), "v1", env))}
    for index in range(5):
        for label, value in (("wrong", "0" * 64), ("short", "0" * 63), ("text", "g" * 64), ("empty", "")):
            cases[f"native {label} hash {index}"] = (ready, run(hashes=[(index, value)]))
        cases[f"native changed image {index}"] = (ready, lambda arm, index=index: (lambda args: (arm.images[index].open("ab").write(b"x"), arm.run(args, "v2", env))[1])(arm.v2()))
        cases[f"native missing image {index}"] = (change(lambda arm, index=index: arm.images[index].unlink()), run())
        cases[f"native twice linked image {index}"] = (change(lambda arm, index=index: os.link(arm.images[index], arm.root / "second")), run())
    for name in ("bin", "resources", "resources/wsl-helpers", "resources/hostd", "resources/hostd/win32-x64", "resources/wsl-helpers/mcp-relay", "resources/execd/win32-x64"):
        cases[f"native linked {name.replace('/', ' ')}"] = (linked(name), run())
    for code in (7, 0xc0000005):
        cases[f"native exit {code}"] = (change(lambda arm, code=code: (arm.prefix / "exit").write_text(str(code))), run())
    cases["native environment"] = (ready, lambda arm: arm.run(arm.v2(), "v2", {key.upper(): value for key, value in env.items()} | {"PORACODE_HELPER_BACKEND": "blood", "PORACODE_HOSTD_BIN": "x", "SECRET": "x", "programfiles(X86)": "C:\\other", "appdata": "é"}))
    cases["native small environment"] = (ready, lambda arm: arm.run(arm.v2(), "v2", {"systemroot": os.environ["SystemRoot"]}))
    return cases


def holding(pair, root, env):
    """While a host runs, nobody can replace what was verified."""
    def outcome(arm):
        arm.native()
        (arm.prefix / "wait").write_text("")
        with sp.Popen([arm.prefix / "service-launcher-v2.exe", *map(str, arm.v2())], stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE, cwd=arm.root, env=env) as child:
            try:
                deadline = time.monotonic() + 15
                while not (arm.prefix / "probe.json").exists():
                    require(time.monotonic() < deadline and child.poll() is None, "the host did not start")
                    time.sleep(0.02)
                attempts = {}
                for path in (*arm.images, arm.release / "bin", arm.release / "resources", arm.release / "resources/hostd", arm.release / "resources/hostd/win32-x64", arm.release / "resources/wsl-helpers", arm.release, arm.prefix / "releases", arm.prefix):
                    for name, act in (("move", lambda: path.rename(path.with_name("stolen"))), ("write", lambda: path.open("r+b").close()), ("read", lambda: path.open("rb").close()), ("remove", lambda: path.unlink())):
                        try:
                            act()
                            attempts[f"{name} {path.relative_to(arm.root)}"] = None
                        except OSError as error:
                            attempts[f"{name} {path.relative_to(arm.root)}"] = error.winerror or error.errno
                (arm.prefix / "go").write_text("")
                out, err = child.communicate(timeout=15)
                return attempts, arm.report(child.returncode, out, err)
            finally:
                (arm.prefix / "go").write_text("")
                child.wait(timeout=15)

    attempts, _ = both(pair, root, "held images", lambda arm: None, outcome)
    require(all(value for name, value in attempts.items() if not name.startswith("read ")), f"a verified path could be changed {attempts}")
    pair.record("held", len(attempts))


def run(pair):
    with sandbox("launcher") as (root, _), contextlib.ExitStack():
        env = {key: value for key, value in os.environ.items() if key.upper() in {"PATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERNAME", "USERDOMAIN", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "HOMEDRIVE", "HOMEPATH"}}
        # Neither arm sees this process's own temporary or profile folders.
        env |= isolated(root)
        NODE[0] = interpreter(root / "node files", "node.exe")
        plain = both(pair, root, "first", lambda arm: None, lambda arm: arm.run(arm.v1(), env=env))
        require(plain[0] == 0 and plain[3] and "probe output" in plain[4] and "host joined (exit 0)" in plain[4], f"the stand-in host did not run {plain}")
        with futures.ThreadPoolExecutor(4) as pool:
            jobs = [pool.submit(both, pair, root, name, *case) for name, case in (node_cases(root, env) | native_cases(root, env)).items()]
            jobs.append(pool.submit(holding, pair, root, env))
        failures = [job.exception() for job in jobs if job.exception()]
        if failures:
            raise ExceptionGroup("launcher checks failed", failures[:12])
