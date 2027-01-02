"""Reproduce the Blood package set with no generated files in the checkout."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess as sp
import sys
from functools import cache
from pathlib import Path

from reference import CRATES, EXE, NATIVE, RUSTC

HELPERS = CRATES.parent
ROOT = HELPERS.parent
JOB_INPUTS = ("win.h", "child.h", "argv_windows.c")
SHARED = ("common", "crypto", "tls", "process")
VERSION = "0.0.30"
BANNED = re.compile(r"\bstd\.crypto\b|\bpkg/(?:tls|bls|jwt|kzg|merkle|secp256k1)\b")
PACKAGE = re.compile(r'\bname:\s*"([\w.-]+)"')
DEPENDENCY = re.compile(r'\bDep\s*\{\s*name:\s*"([\w.-]+)"')


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def source_digest() -> str:
    folders = [CRATES, NATIVE / "crates", *(HELPERS / d for d in SHARED)]
    files = [
        p
        for d in folders
        for p in d.rglob("*")
        if p.is_file()
        and p.suffix in {".blood", ".c", ".h", ".rs", ".toml", ".py", ".in", ".jsonl", ".lock"}
        and "vendor" not in p.parts
    ]
    files.extend(
        (
            NATIVE / "Cargo.lock",
            NATIVE / "Cargo.toml",
            NATIVE / "rust-toolchain.toml",
            CRATES / "evidence/dispatcher.json",
            HELPERS / "scripts/verify_supervisor_crates.py",
        )
    )
    files.extend(HELPERS / "execd" / name for name in JOB_INPUTS)
    files.extend((HELPERS / "execd").glob("regex_*.blood"))
    files.extend(CRATES.glob("contracts/*/mutations.json"))
    files.extend(
        (
            ROOT / "build/icon.ico",
            ROOT / "build/icon-nightly.ico",
            ROOT / "tests/fixtures/terminal-cursor/conformance.json",
            HELPERS / "scripts/tls_fixture.py",
        )
    )
    files.extend((NATIVE / "crates/poracode-winres/assets").glob("*.ico"))
    h = hashlib.sha256()
    for path in sorted(files, key=lambda x: x.relative_to(ROOT).as_posix()):
        h.update(path.relative_to(ROOT).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
    return h.hexdigest()


@cache
def packages():
    result = {}
    for manifest in sorted(CRATES.rglob("package.blood")):
        name = PACKAGE.search(manifest.read_text(encoding="utf-8"))[1]
        if name in result:
            raise ValueError(f"duplicate Blood package {name}")
        result[name] = manifest.parent.relative_to(CRATES).as_posix()
    return result


def runtime_members():
    return sorted(
        path for path in packages().values() if path.split("/")[0] not in {"probe", "contracts", "bench"}
    )


def dependencies(groups):
    paths = packages()
    pending = [group + "_driver" for group in groups]
    if "helpers" in groups:
        pending.append("forge_http_cli")
    selected = set()
    while pending:
        name = pending.pop()
        if name in {"wire", "transport", "oscrypto", "childio", "brotli"} or name in selected:
            continue
        selected.add(name)
        text = (CRATES / paths[name] / "package.blood").read_text(encoding="utf-8")
        pending.extend(DEPENDENCY.findall(text))
    return {paths[k] for k in selected}


def audit():
    # UPSTREAM(blood/workspace-symlinks): never traverse a source or staged link.
    inputs = [HELPERS / "execd" / name for name in (*JOB_INPUTS, "unicode-license.txt")]
    inputs.extend((HELPERS / "execd").glob("regex_*.blood"))
    if any(p.is_symlink() or not p.is_file() for p in inputs):
        raise ValueError("the executor adapters must be regular files")
    for directory in [CRATES, *(HELPERS / d for d in SHARED)]:
        for path in directory.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"symlink in workspace: {path}")
            if path.suffix != ".blood":
                continue
            text = path.read_text(encoding="utf-8")
            if path == CRATES / "forge-http/package.blood":
                text = text.replace('Dep { name: "brotli", source: .Blood, caps: [] }', "")
            if BANNED.search(text) or re.search(r"\bsource:\s*\.(Git|Blood)\b", text):
                raise ValueError(f"unexpected dependency in {path}")
            if len(text.splitlines()) > 600:
                raise ValueError(f"split oversized module {path}")
    if f'toolchain: "{VERSION}"' not in (CRATES / "workspace.blood").read_text(encoding="utf-8"):
        raise ValueError("unexpected Blood toolchain pin")
    # Imports only point from the provider adapters toward the runtime.
    catalog = packages()
    members = set(runtime_members())
    for member in members:
        manifest = (CRATES / member / "package.blood").read_text(encoding="utf-8")
        for dependency in DEPENDENCY.findall(manifest):
            target = catalog.get(dependency)
            if target is None:
                continue
            if target not in members:
                raise ValueError(f"{member} imports a test package {dependency}")
            providers = "supervisor/providers/"
            if target.startswith(providers) and not member.startswith(providers):
                raise ValueError(f"{member} imports provider-specific code from {target}")


def compiler():
    if explicit := os.getenv("BLOOD"):
        return str(Path(explicit).resolve())
    installed = Path.home() / ".blood" / "toolchains" / ("v" + VERSION) / ("blood" + EXE)
    if installed.is_file():
        return str(installed)
    tools = [p for p in (ROOT / "tmp/blood-toolchain").rglob("blood" + EXE) if p.is_file()]
    if len(tools) == 1:
        return str(tools[0])
    path = shutil.which("blood")
    if not path:
        raise RuntimeError(f"install Blood {VERSION} or set BLOOD")
    return path


def build_environment(source, *, windows):
    # The providers are local fakes. None needs the caller's tokens, proxy
    # credentials, signing configuration, real workspace or real profile.
    allow = {
        "PATH",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "LANG",
        "LC_ALL",
        "PORACODE_HEAVY_GATE_HELD",
        "PORACODE_TEST_RESOURCES",
        "PORACODE_TEST_ACP_AGENT",
        "RUSTUP_HOME",
        "CARGO_HOME",
        "SDKROOT",
        "DEVELOPER_DIR",
        "LIB",
        "LIBPATH",
        "INCLUDE",
        "VCINSTALLDIR",
        "VCToolsInstallDir",
        "WindowsSdkDir",
        "WindowsSDKVersion",
        "BLOOD_CC",
        "BLOOD_STD_STORE",
        "CURL_PREFIX",
    }
    if windows:
        # Windows Python uppercases environment keys. Preserve the modern
        # toolset root together with VCINSTALLDIR so Clang finds link.exe.
        names = {name.upper(): name for name in allow}
        return {names[key.upper()]: value for key, value in source.items() if key.upper() in names}
    return {k: v for k, v in source.items() if k in allow}


def runtime_env(work):
    env = build_environment(os.environ, windows=os.name == "nt")
    for key in ("HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "PORACODE_BASE_DIR"):
        p = work / ({"TEMP": "tmp", "TMP": "tmp", "TMPDIR": "tmp", "USERPROFILE": "HOME"}.get(key, key))
        p.mkdir(exist_ok=True, parents=True)
        env[key] = str(p)
    for k in ("BLOOD_DB", "BLOOD_CACHE_DIR", "BLOOD_PKG_CACHE"):
        env[k] = str(work / k)
    env.update(
        RUSTUP_TOOLCHAIN=RUSTC,
        # A compiler-cache daemon can outlive this disposable home. Its
        # bootstrap socket can also exceed Darwin's Unix socket path limit.
        RUSTC_WRAPPER="",
        BLOOD_OFFLINE="1",
        BLOOD_NO_VERDICT_CACHE="1",
        BLOOD_JOBS="3",
        BLOOD_THREADS="3",
        CARGO_TARGET_DIR=str(work / "cargo"),
        CARGO_BUILD_BUILD_DIR=str(work / "cargo"),
        CARGO_BUILD_JOBS=str(min(int(os.environ.get("CARGO_BUILD_JOBS", "3")), 3)),
        RUST_TEST_THREADS="2",
        PORACODE_TELEMETRY_ENABLED="0",
        DO_NOT_TRACK="1",
    )
    env.setdefault("CARGO_HOME", str(Path.home() / ".cargo"))
    env.setdefault("RUSTUP_HOME", str(Path.home() / ".rustup"))
    if sys.platform == "darwin":
        # UPSTREAM(blood/macos-deployment-floor): compare with the same minimum macOS.
        env["MACOSX_DEPLOYMENT_TARGET"] = "15.0"
    if sys.platform == "linux" and "BLOOD_CC" not in env:
        # UPSTREAM(blood/packed-relocations-linker): use the same linker as the helper build.
        clang = work / "blood-clang"
        clang.write_text('#!/bin/sh\nexec clang -fuse-ld=lld "$@"\n', encoding="utf-8")
        clang.chmod(0o700)
        env["BLOOD_CC"] = str(clang)
    if os.name == "nt":
        # UPSTREAM(blood/static-msvc-crt): match the static curl archive.
        import windows_release

        cl = shutil.which("cl.exe", path=env["PATH"])
        if not cl or not Path(cl).with_name("link.exe").is_file():
            raise ValueError("use an MSVC developer prompt with the x64 toolchain")
        env["PATH"] = str(Path(cl).parent) + os.pathsep + env["PATH"]
        windows_release.configure(env, work / "msvc")
    return env


def stage(work: Path, selected=None, *, resources=False, owner=None):
    audit()
    if work.resolve().is_relative_to(ROOT):
        raise ValueError("use a scratch directory outside the checkout")
    out = work / "workspace"
    out.mkdir(parents=True)
    names = sorted(selected if selected is not None else packages().values())
    for name in [*SHARED, *names]:
        origin = HELPERS if name in SHARED else CRATES
        shutil.copytree(origin / name, out / name, ignore=shutil.ignore_patterns("__pycache__", ".blood"))
    if "supervisor/child" in names:
        for name in JOB_INPUTS:
            shutil.copyfile(HELPERS / "execd" / name, out / "supervisor/child" / name)
    if "terminal" in names:
        # The executor's private matcher and generated Unicode data have a
        # single source. Bind it into this namespace in the build tree only.
        for path in (HELPERS / "execd").glob("regex_*.blood"):
            text = path.read_text(encoding="utf-8")
            if text.count("namespace execd\n") != 1:
                raise ValueError(f"unexpected matcher source {path}")
            (out / "terminal" / path.name).write_text(
                text.replace("namespace execd", "namespace terminal", 1), encoding="utf-8"
            )
        shutil.copyfile(HELPERS / "execd/unicode-license.txt", out / "terminal/unicode-license.txt")
    if os.name == "nt" and "forge-http" in names:
        headers = out / "tls/vendor/include"
        if not (headers / "curl/curl.h").is_file():
            raise ValueError("stage the Schannel curl headers using the helper build first")
        shutil.copytree(headers, out / "forge-http/vendor/include", dirs_exist_ok=True)
    if resources and "hello" in names:
        shutil.copyfile(CRATES / "contracts/helpers/staged_tests.blood", out / "hello/staged_tests.blood")
    if "forge-http" in names:
        shutil.copyfile(CRATES / "package.lock", out / "package.lock")
    else:
        (out / "package.lock").write_text("Lock { deps: [] }\n", encoding="utf-8")
    if owner is not None:
        if (
            not (owner / "package.blood").is_file()
            or owner.is_symlink()
            or any(p.is_symlink() for p in owner.rglob("*"))
        ):
            raise ValueError("the owner needs a link-free Blood package")
        shutil.copytree(owner, out / "owner", ignore=shutil.ignore_patterns("__pycache__", ".blood"))
        names.append("owner")
    if selected is None and owner is None:
        shutil.copyfile(CRATES / "workspace.blood", out / "workspace.blood")
    else:
        members = json.dumps([*SHARED, *names])
        (out / "workspace.blood").write_text(
            f'Workspace {{ toolchain: "{VERSION}", members: {members} }}\n', encoding="utf-8"
        )
    return out


def stage_runtime(work: Path, owner: Path):
    """Compose the libraries with an embedding package without any test drivers."""
    return stage(work, runtime_members(), owner=owner)


class Blood:
    def __init__(self, path, env):
        self.root, self.env = path, env
        self.binary = compiler()
        version = self.run("--version").stdout.strip()
        if version.split()[:2] != ["blood", VERSION]:
            raise RuntimeError(f"requires Blood {VERSION}, found {version}")
        print(version, flush=True)
        if (path / "forge-http").is_dir():
            self.compression()

    def compression(self):
        # The only non-local package is the capability-free Brotli decoder.
        # Pin its source, inspect production modules and freeze subsequent runs.
        lock = self.root / "package.lock"
        original = lock.read_bytes()
        content = original.decode("utf-8")
        if (
            content.count("LockedDep {") != 1
            or 'path: "pkg/brotli"' not in content
            or 'url: "https://github.com/anomalyco/blood.git"' not in content
            or f'ref: "refs/tags/v{VERSION}"' not in content
        ):
            raise ValueError("unexpected external dependency")
        cache = Path(self.env["BLOOD_PKG_CACHE"])
        module = cache / re.search(r'hash: "blake3:([0-9a-f]{64})"', content)[1]
        if not module.exists():
            online = dict(self.env)
            if not os.getenv("BLOOD_OFFLINE"):
                online.pop("BLOOD_OFFLINE", None)
            sp.run([self.binary, "pkg", "fetch"], env=online, cwd=self.root, check=True)
        self.run("--frozen", "pkg", "fetch")
        if lock.read_bytes() != original or not (module / "brotli.blood").is_file():
            raise ValueError("Brotli fetch changed pinned inputs")
        for path in module.rglob("*.blood"):
            if not path.name.endswith("_tests.blood") and BANNED.search(path.read_text(encoding="utf-8")):
                raise ValueError("unexpected crypto dependency in the compression library")

    def run(self, *args, check=True):
        proc = sp.run(
            [self.binary, *args],
            env=self.env,
            cwd=self.root,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        output = proc.stdout + proc.stderr
        if check and (proc.returncode or ("lint" in args and "lint[" in output)):
            raise RuntimeError(f"blood {' '.join(map(str, args))}\n{output[:4000]}")
        return proc

    def tests(self, *args, fail=False):
        result = self.run("--json", "test", *args, check=False)
        try:
            report = json.loads(result.stdout)
        except ValueError as exc:
            raise RuntimeError((result.stdout + result.stderr)[:2000]) from exc
        if (
            result.returncode != int(fail)
            or not report.get("executed")
            or report.get("refused")
            or report.get("cached")
            or report.get("ok") != (not fail)
        ):
            failures = [
                c["observation"]["detail"]
                for c in report.get("choices", [])
                if (c.get("observation") or {}).get("stop") == "Failed"
            ]
            diagnostic = failures[:5] or result.stderr[:1800] or str(report.get("diagnostics", report))[:1800]
            raise RuntimeError(f"blood test {args}: {diagnostic}")
        return report

    def build(self, entry, output, *options):
        self.run("build", entry, "--release", *options, "-o", output)
        if not output.is_file() or not output.stat().st_size:
            raise ValueError(f"empty build output {output.name}")
        return output
