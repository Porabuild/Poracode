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
import tempfile
import tomllib
from pathlib import Path

from lab import BIN, EXT, NATIVE, NAMES, RUST, SYSTEM, WINDOWS, executable, isolated, require

DEPS = {
    "credstore": ("poracode_credstore", "tempfile", "base64"),
    "usage-scanner": ("poracode_usage_scanner", "tempfile"),
    "git-helper": ("poracode_git_helper", "git2", "mimalloc"),
    "mcp-relay": ("poracode_mcp_relay", "base64"),
    "execd": ("base64", "uuid", "windows") if WINDOWS else ("base64", "libc"),
}


def link_dir(directory):
    deps = RUST / "deps"
    if deps.is_dir():
        return deps
    deps = directory / "deps"
    deps.mkdir()
    for lib in (RUST / "build").glob("*/*/out/*"):
        if lib.suffix not in {".rlib", ".dll", ".so", ".dylib"}:
            continue
        dest = deps / lib.name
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper", choices=DEPS)
    parser.add_argument("--arm", choices=("both", "rust", "blood"), default="both")
    parser.add_argument("--suite")
    parser.add_argument("--filter")
    args = parser.parse_args()
    helper = args.helper
    crate = NATIVE / helper
    version = tomllib.loads((crate / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    with tempfile.TemporaryDirectory(prefix="bh-tests-", dir=None if WINDOWS else "/tmp") as work:
        scratch = Path(work)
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
                flags = ["rustc", "--edition", "2024", "-Clto=thin", "-Copt-level=1",
                         "--test", source, "-L", f"dependency={deps}", "-o", runner]
                if WINDOWS:
                    flags.extend(["--target", "x86_64-pc-windows-msvc"])
                for dep in ("serde_json", *DEPS[helper]):
                    flags.extend(["--extern", f"{dep}={locate(deps, dep)}"])
                build = dict(os.environ, CARGO_PKG_VERSION=version, CARGO_MANIFEST_DIR=str(crate))
                build["CARGO_BIN_EXE_" + NAMES[helper]] = str(binary)
                print(f"{helper} {source.name} -> {arm}", flush=True)
                sp.run(flags, cwd=NATIVE, env=build, check=True)
                with tempfile.TemporaryDirectory(dir=scratch) as root, contextlib.ExitStack() as stack:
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
                    if args.filter:
                        tests.append(args.filter)
                    sp.run(tests, cwd=root, env=env, check=True)


if __name__ == "__main__":
    main()
