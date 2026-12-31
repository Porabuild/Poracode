"""Compile the unmodified upstream integration tests with an explicit binary path.

Cargo normally sets CARGO_BIN_EXE_* at rustc invocation time. Set the same
compile-time variable for each arm without replacing a Cargo artifact.
"""
from __future__ import annotations

import argparse
import contextlib
import os
import shutil
import subprocess as sp
import tomllib
from pathlib import Path

from lab import BIN, EXT, NATIVE, NAMES, RUST, SYSTEM, WINDOWS, crate as crate_path, disposable, executable, isolated, require

DEPS = {
    "credstore": ("poracode_credstore", "tempfile", "base64"),
    "usage-scanner": ("poracode_usage_scanner", "tempfile"),
    "git-helper": ("poracode_git_helper", "git2", "mimalloc"),
    "mcp-relay": ("poracode_mcp_relay", "base64"),
    "hook": ("poracode_hook",),
    "chrome-native-host": ("poracode_chrome_native_host", "tempfile"),
    "wslexec": ("base64", "libc"),
    "poracode-cli": ("poracode_cli", "tempfile", "sha2") if WINDOWS else ("poracode_cli", "tempfile", "sha2", "libc"),
    "execd": ("base64", "uuid", "windows", "rusqlite") if WINDOWS else ("base64", "libc", "rusqlite"),
}


SEARCH_KINDS = frozenset({"dependency", "crate", "native", "framework", "all"})


def optimized():
    """ThinLTO needs the bitcode that only the release profile keeps in its libraries."""
    return ["-Clto=thin", "-Copt-level=1"] if RUST.name == "release" else ["-Copt-level=1"]


def link_search_flags(rust=None):
    """Forward cargo:rustc-link-search paths emitted by Cargo build scripts under RUST/build."""
    build = (rust or RUST) / "build"
    if not build.is_dir():
        return []
    outputs = sorted(
        {
            *build.glob("*/output"),
            *build.glob("*/*/output"),
            *build.glob("*/*/run/stdout"),
        }
    )
    flags, seen = [], set()
    for path in outputs:
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            for prefix in ("cargo::rustc-link-search=", "cargo:rustc-link-search="):
                if line.startswith(prefix):
                    spec = line[len(prefix):].strip()
                    kind, sep, rest = spec.partition("=")
                    raw_path = rest if (sep and kind in SEARCH_KINDS) else spec
                    if raw_path and Path(raw_path).is_dir() and spec not in seen:
                        seen.add(spec)
                        flags.extend(["-L", spec])
                    break
    return flags


def target_flags():
    flags = (
        ["--target", "x86_64-pc-windows-msvc", "-Ctarget-feature=+crt-static"]
        if WINDOWS
        else (["--target", RUST.parent.name] if RUST.parent.name.endswith("-musl") else [])
    )
    return [*flags, *link_search_flags()]


def link_dir(directory):
    deps = RUST / "deps"
    if deps.is_dir():
        return deps
    deps = directory / "deps"
    deps.mkdir()
    for lib in (RUST / "build").glob("*/*/out/*"):
        if lib.suffix not in {".rlib", ".dll", ".so", ".dylib", ".lib", ".a"}:
            continue
        dest = deps / lib.name
        if dest.exists():
            continue
        try:
            os.link(lib, dest)
        except OSError:
            shutil.copyfile(lib, dest)
    # A build with an explicit target keeps procedural macros with the host compiler.
    if RUST.parent.name.count("-") > 1:
        hosts = {RUST.parent.parent / name / "build" for name in ("release", RUST.name)}
        for lib in (lib for host in hosts for kind in ("dll", "so", "dylib") for lib in host.glob("*/*/out/*." + kind)):
            dest = deps / lib.name
            if not dest.exists():
                try:
                    os.link(lib, dest)
                except OSError:
                    shutil.copyfile(lib, dest)
    return deps


def locate(deps, name):
    path = RUST / f"lib{name}.rlib"
    if path.exists():
        return path
    choices = list(deps.glob(f"lib{name}-*.rlib"))
    require(choices, f"build the {name} dependency before running integration tests")
    return max(choices, key=lambda item: item.stat().st_size)


def extern(deps, *names):
    return [arg for name in names for arg in ("--extern", f"{name}={locate(deps, name)}")]


def run_tests(argv, root, env):
    if not WINDOWS:
        sp.run(argv, cwd=root, env=env, check=True)
        return
    # Several unmodified upstream tests spawn their own cmd /c ping fixtures
    # outside the executor. Closing cmd leaves ping holding the temporary cwd.
    # Start the runner suspended and bind it to a private outer job first.
    import _winapi
    import ctypes as c
    from ctypes import wintypes as w

    k = c.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
    k.CreateJobObjectW.restype = w.HANDLE
    k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    k.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
    k.ResumeThread.argtypes = [w.HANDLE]
    k.ResumeThread.restype = w.DWORD
    job = k.CreateJobObjectW(None, None)
    if not job:
        raise c.WinError(c.get_last_error())
    try:
        process, thread, _, _ = _winapi.CreateProcess(
            None, sp.list2cmdline(argv), None, None, True, 4, env, str(root), sp.STARTUPINFO())
        try:
            if not k.AssignProcessToJobObject(job, process) or k.ResumeThread(thread) == 0xffffffff:
                error = c.get_last_error()
                _winapi.TerminateProcess(process, 1)
                raise c.WinError(error)
            _winapi.WaitForSingleObject(process, _winapi.INFINITE)
            code = _winapi.GetExitCodeProcess(process)
            if code:
                raise sp.CalledProcessError(code, argv)
        finally:
            _winapi.CloseHandle(thread)
            _winapi.CloseHandle(process)
    finally:
        cleaned = k.TerminateJobObject(job, 1)
        _winapi.CloseHandle(job)
        if not cleaned:
            raise c.WinError(c.get_last_error())


# Tests of what only the Rust program does. They run against Rust alone, and the
# named comparison covers the same command. Rust hands commands to the server CLI,
# starts its messages with another name, and ends `doctor` with 0 without a host program.
SUPERSEDED = {"poracode-cli": {
    "commands_the_binary_lacks_run_in_the_bundled_server_cli": "administration",
    "unknown_and_empty_commands_exit_two": "arguments",
    "doctor_json_reports_checks_and_host_services_capabilities": "doctor-discovery",
}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper", choices=DEPS)
    parser.add_argument("--arm", choices=("both", "rust", "blood"), default="both")
    parser.add_argument("--suite")
    parser.add_argument("--filter", action="append")
    parser.add_argument("--ignored", action="store_true")
    parser.add_argument("--extended", action="store_true", help="also run the opt-in executor reconnect test")
    args = parser.parse_args()
    helper = args.helper
    crate = crate_path(helper)
    version = tomllib.loads((crate / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    if isinstance(version, dict):
        version = tomllib.loads((NATIVE / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]["package"]["version"]
    with disposable(None if WINDOWS else "/tmp", "bh-") as scratch:
        deps = link_dir(scratch)
        modules = sorted((crate / "tests").glob("*.rs"))
        if args.suite:
            modules = [p for p in modules if args.suite == p.stem]
        require(modules, "unknown test suite")
        for source in modules:
            if source.stem == ("posix" if WINDOWS else "windows"):
                continue
            for arm, folder in (("rust", RUST), ("blood", BIN)):
                if args.arm not in ("both", arm):
                    continue
                binary = executable(folder, helper)
                require(binary.is_file(), f"missing {binary}")
                runner = scratch / f"{arm}_{source.stem}{EXT}"
                flags = ["rustc", "--edition", "2024", *optimized(),
                         "--test", source, "-L", f"dependency={deps}", "-o", runner]
                flags.extend(target_flags())
                for dep in ("serde_json", *DEPS[helper]):
                    flags.extend(["--extern", f"{dep}={locate(deps, dep)}"])
                build = dict(os.environ, CARGO_PKG_VERSION=version, CARGO_MANIFEST_DIR=str(crate))
                build["CARGO_BIN_EXE_" + NAMES[helper]] = str(binary)
                print(f"{helper} {source.name} -> {arm}", flush=True)
                sp.run(flags, cwd=NATIVE, env=build, check=True)
                with disposable(scratch, "bh-") as root, contextlib.ExitStack() as stack:
                    env = isolated(Path(root))
                    env.pop("PORACODE_CREDSTORE_TEST_VAULT_DIR")
                    env.pop("GIT_CONFIG_GLOBAL")
                    env.pop("GIT_CONFIG_NOSYSTEM")
                    env.update(GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.test",
                               GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.test")
                    if SYSTEM == "darwin" and helper == "credstore":
                        from verify_credstore import local_keychain
                        stack.enter_context(local_keychain(env))
                        env["PORACODE_CREDSTORE_REAL_KEYCHAIN_TEST"] = "1"
                    tests = [runner, "--test-threads=2"]
                    if arm == "blood":
                        for name in SUPERSEDED.get(helper, ()):
                            tests += ["--skip", name]
                    if args.ignored:
                        tests.append("--ignored")
                    tests.extend(args.filter or [])
                    if WINDOWS and helper == "execd" and os.environ.get("PORACODE_TEST_WSL_DISTRO"):
                        env["PORACODE_TEST_WSL_DISTRO"] = os.environ["PORACODE_TEST_WSL_DISTRO"]
                    run_tests(tests, root, env)
                    if args.extended and helper == "execd" and source.stem in ("posix", "windows"):
                        run_tests([runner, "--ignored", "--exact", "repeated_executor_reconnect_and_retirement"],
                                  root, env)
                        if WINDOWS and env.get("PORACODE_TEST_WSL_DISTRO"):
                            run_tests([runner, "--ignored", "--exact", "wsl_pipe_forwards_stdin_and_retires_the_job"],
                                      root, env)


if __name__ == "__main__":
    main()
