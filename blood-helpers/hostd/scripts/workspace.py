"""Stage a link-free Blood 0.0.25 workspace for Wave 4 poracode-hostd."""
from __future__ import annotations

import json
import os
import shutil
import subprocess as sp
import sys
from pathlib import Path

HOSTD = Path(__file__).resolve().parents[1]
HELPERS = HOSTD.parent
ROOT = HELPERS.parent
CRATES = HELPERS / "crates"
SHARED = ("common", "crypto", "tls", "process")
JOB_INPUTS = ("win.h", "child.h", "argv_windows.c")
VERSION = "0.0.25"
DEFAULT_BLOOD = Path.home() / ".blood/toolchains" / f"v{VERSION}" / (
    "blood.exe" if os.name == "nt" else "blood"
)

import importlib.util  # noqa: E402

_crates_spec = importlib.util.spec_from_file_location(
    "crates_verification_workspace", CRATES / "verification/workspace.py"
)
assert _crates_spec and _crates_spec.loader
sys.path.insert(0, str(CRATES / "verification"))
sys.path.insert(0, str(HELPERS / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
crates_ws = importlib.util.module_from_spec(_crates_spec)
_crates_spec.loader.exec_module(crates_ws)
import codegen as hostd_codegen  # noqa: E402
import sqlite_deps  # noqa: E402


def compiler() -> str:
    explicit = os.environ.get("BLOOD")
    if explicit:
        return str(Path(explicit).resolve())
    if DEFAULT_BLOOD.is_file():
        return str(DEFAULT_BLOOD)
    found = shutil.which("blood")
    if not found:
        raise RuntimeError(f"Install Blood {VERSION} or set BLOOD")
    return found


def assert_blood_version(binary: str, cwd: Path, env: dict[str, str]) -> str:
    out = sp.check_output([binary, "--version"], cwd=cwd, env=env, text=True).strip()
    if out.split()[:2] != ["blood", VERSION]:
        raise RuntimeError(f"Requires Blood {VERSION}, found {out!r}")
    return out


def scratch_env(work: Path) -> dict[str, str]:
    resolved = work.resolve()
    if resolved.is_relative_to(ROOT):
        raise ValueError("Blood caches and staged workspace must be outside the checkout")
    env = dict(os.environ)
    for key in ("BLOOD_DB", "BLOOD_CACHE_DIR", "BLOOD_PKG_CACHE"):
        p = resolved / key
        p.mkdir(parents=True, exist_ok=True)
        env[key] = str(p)
    env["BLOOD_JOBS"] = str(min(int(env.get("BLOOD_JOBS", "3")), 3))
    env["BLOOD_THREADS"] = str(min(int(env.get("BLOOD_THREADS", "3")), 3))
    env["BLOOD_NO_VERDICT_CACHE"] = "1"
    env["PORACODE_TELEMETRY_ENABLED"] = "0"
    env["DO_NOT_TRACK"] = "1"
    if sys.platform == "darwin":
        # UPSTREAM(blood/macos-deployment-floor): match crates/verification/workspace.py floor.
        env.setdefault("MACOSX_DEPLOYMENT_TARGET", "15.0")
    if sys.platform == "linux" and "BLOOD_CC" not in env:
        # UPSTREAM(blood/packed-relocations-linker): use the same linker as the helper build.
        clang = resolved / "blood-clang"
        clang.write_text('#!/bin/sh\nexec clang -fuse-ld=lld "$@"\n', encoding="utf-8")
        clang.chmod(0o700)
        env["BLOOD_CC"] = str(clang)
    if os.name == "nt":
        # UPSTREAM(blood/static-msvc-crt): align Windows CRT with static archives.
        import windows_release

        cl = shutil.which("cl.exe", path=env.get("PATH", ""))
        if not cl or not Path(cl).with_name("link.exe").is_file():
            raise ValueError("use an MSVC developer prompt with the x64 toolchain")
        env["PATH"] = str(Path(cl).parent) + os.pathsep + env["PATH"]
        windows_release.configure(env, resolved / "msvc")
    return env


def hostd_members() -> list[str]:
    members = []
    for manifest in sorted(HOSTD.rglob("package.blood")):
        rel = manifest.parent.relative_to(HOSTD).as_posix()
        if rel == "generated" or rel.startswith("generated/"):
            continue
        members.append(rel)
    return members


def stage(work: Path, *, with_hostdb: bool = True, with_crates: bool = True) -> Path:
    resolved = work.resolve()
    if resolved.is_relative_to(ROOT):
        raise ValueError("Staged workspace must be outside the checkout")
    out = resolved / "workspace"
    out.mkdir(parents=True, exist_ok=True)
    members: list[str] = []

    for name in SHARED:
        shutil.copytree(
            HELPERS / name, out / name, ignore=shutil.ignore_patterns("__pycache__", ".blood")
        )
        members.append(name)

    if with_hostdb:
        shutil.copytree(
            HELPERS / "hostdb-writer",
            out / "hostdb-writer",
            ignore=shutil.ignore_patterns("__pycache__", ".blood"),
        )
        members.append("hostdb-writer")

    if with_crates:
        for rel in crates_ws.runtime_members():
            shutil.copytree(
                CRATES / rel,
                out / rel,
                ignore=shutil.ignore_patterns("__pycache__", ".blood"),
            )
            members.append(rel)
        if "supervisor/child" in members:
            for name in JOB_INPUTS:
                shutil.copyfile(HELPERS / "execd" / name, out / "supervisor/child" / name)
        if "terminal" in members:
            for path in (HELPERS / "execd").glob("regex_*.blood"):
                text = path.read_text(encoding="utf-8")
                if text.count("namespace execd\n") != 1:
                    raise ValueError(f"Unexpected matcher source {path}")
                (out / "terminal" / path.name).write_text(
                    text.replace("namespace execd", "namespace terminal", 1), encoding="utf-8"
                )
            shutil.copyfile(
                HELPERS / "execd/unicode-license.txt", out / "terminal/unicode-license.txt"
            )
        if os.name == "nt" and "forge-http" in members:
            headers = out / "tls/vendor/include"
            if (headers / "curl/curl.h").is_file():
                shutil.copytree(headers, out / "forge-http/vendor/include", dirs_exist_ok=True)

    for rel in hostd_members():
        dest = out / "hostd" / rel
        shutil.copytree(
            HOSTD / rel, dest, ignore=shutil.ignore_patterns("__pycache__", ".blood")
        )
        members.append(f"hostd/{rel}")

    gen_dir = out / "hostd/generated"
    hostd_codegen.generate(gen_dir, write_manifest=True)
    members.append("hostd/generated")

    if with_hostdb:
        sqlite_prefix = os.environ.get("SQLITE_PREFIX")
        rust_bin = os.environ.get("RUST_BIN_DIR")
        if sqlite_prefix or rust_bin:
            if rust_bin:
                sqlite_deps.RUST = Path(rust_bin).resolve()
            sqlite = sqlite_deps.archive_and_header(sqlite_prefix)
            sqlite_deps.stage_files(
                "hostdb-writer", {**sqlite, **sqlite_deps.zlib_sources()}, out
            )

    if sys.platform == "linux" and (out / "hostd/device_workspace").is_dir():
        dev_inc = out / "hostd/device_workspace/vendor/include"
        dev_inc.mkdir(parents=True, exist_ok=True)
        zlib_dir = out / "hostdb-writer/vendor/zlib"
        if (zlib_dir / "zlib.h").is_file() and (zlib_dir / "zconf.h").is_file():
            for hdr in ("zlib.h", "zconf.h"):
                shutil.copyfile(zlib_dir / hdr, dev_inc / hdr)
        else:
            for rel, src in sqlite_deps.zlib_sources().items():
                name = Path(rel).name
                if name in ("zlib.h", "zconf.h"):
                    shutil.copyfile(src, dev_inc / name)

    openssl_prefix = os.environ.get("OPENSSL_PREFIX")
    if openssl_prefix is None and sys.platform == "darwin":
        brew_ssl = Path("/opt/homebrew/opt/openssl@3")
        if (brew_ssl / "lib/libssl.a").is_file() and (brew_ssl / "lib/libcrypto.a").is_file():
            openssl_prefix = str(brew_ssl)
    if openssl_prefix:
        ssl_src = Path(openssl_prefix)
        for pkg in ("hostd/core", "hostd/transport"):
            if (out / pkg).is_dir():
                vendor = out / pkg / "vendor"
                (vendor / "lib").mkdir(parents=True, exist_ok=True)
                (vendor / "include").mkdir(parents=True, exist_ok=True)
                copied_ssl = []
                for lib_name in ("libssl.a", "libcrypto.a", "libssl.lib", "libcrypto.lib"):
                    cand = ssl_src / "lib" / lib_name
                    if cand.is_file():
                        shutil.copyfile(cand, vendor / "lib" / lib_name)
                        copied_ssl.append(lib_name)
                inc_src = ssl_src / "include/openssl"
                if not inc_src.is_dir() or not copied_ssl:
                    raise RuntimeError(f"OpenSSL prefix {ssl_src} is missing required headers or static archives")
                shutil.copytree(inc_src, vendor / "include/openssl", dirs_exist_ok=True)
    elif any((out / pkg).is_dir() for pkg in ("hostd/core", "hostd/transport")):
        raise RuntimeError("OpenSSL static prefix not found; set OPENSSL_PREFIX")

    brotli_prefix = os.environ.get("BROTLI_PREFIX")
    if brotli_prefix is None and sys.platform == "darwin":
        brew_br = Path("/opt/homebrew/opt/brotli")
        if (brew_br / "lib/libbrotlidec.a").is_file() and (brew_br / "lib/libbrotlicommon.a").is_file():
            brotli_prefix = str(brew_br)
    if brotli_prefix and (out / "hostd/remote_http_bridge").is_dir():
        br_src = Path(brotli_prefix)
        vendor = out / "hostd/remote_http_bridge/vendor"
        (vendor / "lib").mkdir(parents=True, exist_ok=True)
        (vendor / "include").mkdir(parents=True, exist_ok=True)
        copied_br = []
        for lib_name in ("libbrotlidec.a", "libbrotlicommon.a", "brotlidec.lib", "brotlicommon.lib"):
            cand = br_src / "lib" / lib_name
            if cand.is_file():
                shutil.copyfile(cand, vendor / "lib" / lib_name)
                copied_br.append(lib_name)
        inc_br = br_src / "include/brotli"
        if not inc_br.is_dir() or not copied_br:
            raise RuntimeError(f"Brotli prefix {br_src} is missing required headers or static archives")
        shutil.copytree(inc_br, vendor / "include/brotli", dirs_exist_ok=True)
    elif (out / "hostd/remote_http_bridge").is_dir():
        raise RuntimeError("Brotli static prefix not found; set BROTLI_PREFIX")

    if with_crates and (CRATES / "package.lock").is_file():
        shutil.copyfile(CRATES / "package.lock", out / "package.lock")
    else:
        (out / "package.lock").write_text("Lock { deps: [] }\n", encoding="utf-8")

    if (HELPERS / "blood-lint.json").is_file():
        shutil.copyfile(HELPERS / "blood-lint.json", out / "blood-lint.json")

    (out / "workspace.blood").write_text(
        f'Workspace {{ toolchain: "{VERSION}", members: {json.dumps(members)} }}\n',
        encoding="utf-8",
    )
    # UPSTREAM(blood/workspace-symlinks): refuse any symlink inside staged tree.
    for p in out.rglob("*"):
        if p.is_symlink():
            raise ValueError(f"Symlink in staged workspace: {p}")
    return out
