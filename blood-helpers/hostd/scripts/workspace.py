"""Stage a link-free Blood 0.0.25 workspace for Wave 4 poracode-hostd."""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess as sp
import sys
import tempfile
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


def _find_static_lib(prefix: Path, candidates: tuple[str, ...]) -> Path | None:
    for sub in ("lib", "lib64"):
        base = prefix / sub
        for name in candidates:
            cand = base / name
            if cand.is_file():
                return cand
    return None


def configure_musl_env(work: Path, musl_prefix: Path, env: dict[str, str]) -> str:
    import linux_release

    arch = linux_release.machine()
    prefix = musl_prefix.resolve(strict=True)
    lib, include = prefix / "lib", prefix / "include"
    for name in ("crypto", "ssl", "brotlidec", "brotlicommon", "sqlite3"):
        file = lib / f"lib{name}.a"
        if not file.is_file() or file.is_symlink():
            raise RuntimeError(f"missing static musl library {file.name} in {lib}")
    for key in ("CPATH", "CPLUS_INCLUDE_PATH", "C_INCLUDE_PATH", "LIBRARY_PATH"):
        env.pop(key, None)
    # UPSTREAM(blood/clang-search-env): pass absolute musl include/lib paths via compiler driver.
    cc = os.environ.get("BLOOD_MUSL_CC") or env.get("BLOOD_CC") or "clang"
    wrapper = work.resolve() / "hostd-musl-clang"
    wrapper.write_text(
        "#!/bin/sh\nset -eu\n"
        f'case " $* " in *" -static "*) set -- {shlex.quote("-L" + str(lib))} "$@";; esac\n'
        f'exec {shlex.quote(cc)} -isystem {shlex.quote(str(include))} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o700)
    env["BLOOD_CC"] = str(wrapper)
    return f"{arch}-unknown-linux-musl"


def check_darwin_otool_output(binary_name: str, otool_output: str) -> None:
    forbidden_static = ("libssl", "libcrypto", "libbrotli")
    for raw in otool_output.splitlines()[1:]:
        line = raw.strip()
        if not line:
            continue
        dep = line.split(" (", 1)[0].strip()
        if dep == binary_name or dep.endswith(f"/{binary_name}"):
            continue
        if not (dep.startswith("/usr/lib/") or dep.startswith("/System/Library/")) or any(
            tok in dep for tok in forbidden_static
        ):
            raise RuntimeError(f"Non-system or non-static dynamic dependency in {binary_name}: {dep}")


def verify_darwin_otool(binary: Path) -> None:
    out = sp.check_output(["otool", "-L", str(binary)], text=True)
    check_darwin_otool_output(binary.name, out)


def finish_windows_binary(env: dict[str, str], name: str, target: Path, *, gui: bool) -> None:
    from lab import windows_subsystem

    subsystem = windows_subsystem(target)
    if gui:
        # UPSTREAM(blood/gui-subsystem): prevent console creation on Windows desktop role binaries.
        if subsystem == 3:
            editbin = shutil.which("editbin.exe", path=env.get("PATH", ""))
            if not editbin:
                raise RuntimeError("build inside an MSVC x64 developer prompt with EDITBIN")
            sp.run([editbin, "/NOLOGO", "/SUBSYSTEM:WINDOWS", str(target)], check=True, env=env)
        if windows_subsystem(target) != 2:
            raise RuntimeError(f"{name} is not a GUI subsystem PE image")
    elif subsystem != 3:
        raise RuntimeError(f"{name} expected Console subsystem 3, found {subsystem}")

    dumpbin = shutil.which("dumpbin.exe", path=env.get("PATH", ""))
    if not dumpbin:
        raise RuntimeError("build inside an MSVC x64 developer prompt with DUMPBIN")
    imports = sp.check_output([dumpbin, "/NOLOGO", "/DEPENDENTS", str(target)], env=env)
    names = {line.strip().lower() for line in imports.splitlines() if line.strip().lower().endswith(b".dll")}
    if b"kernel32.dll" not in names:
        raise RuntimeError(f"empty PE import inspection for {name}")
    bad = sorted(
        dll for dll in names
        if re.match(rb"(vcruntime|msvcp|msvcr|ucrtbase|api-ms-win-crt-|libssl|libcrypto|brotli)", dll)
    )
    if bad:
        raise RuntimeError(f"{name} still imports dynamic runtime/TLS/Brotli DLLs: {bad}")


def stage(
    work: Path,
    *,
    with_hostdb: bool = True,
    with_crates: bool = True,
    musl_prefix: Path | None = None,
    sqlite_archive: Path | None = None,
    target_triple: str | None = None,
) -> Path:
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
        if os.name == "nt":
            curl_prefix = os.environ.get("CURL_PREFIX")
            if curl_prefix and (out / "tls").is_dir():
                c_src = Path(curl_prefix)
                c_inc = c_src / "include/curl"
                c_lib = _find_static_lib(c_src, ("libcurl.lib", "libcurl_static.lib"))
                if c_inc.is_dir():
                    shutil.copytree(c_inc, out / "tls/vendor/include/curl", dirs_exist_ok=True)
                if c_lib is not None:
                    (out / "tls/vendor/lib").mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(c_lib, out / "tls/vendor/lib/libcurl.lib")
            if "forge-http" in members:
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
        sqlite_prefix = str(musl_prefix) if musl_prefix else os.environ.get("SQLITE_PREFIX")
        rust_bin = os.environ.get("RUST_BIN_DIR")
        if sqlite_archive is not None:
            archive = sqlite_archive.resolve(strict=True)
            if sys.platform == "darwin" and target_triple == "x86_64-apple-darwin":
                sp.run(["lipo", str(archive), "-verify_arch", "x86_64"], check=True)
            header = sqlite_deps.crate_file("libsqlite3-sys", "sqlite3/sqlite3.h")
            compact = " ".join(header.read_text(encoding="utf-8").split())
            if '#define SQLITE_VERSION "3.55.0"' not in compact:
                raise RuntimeError("use the qualified SQLite 3.55.0 C library")
            src_id = re.search(r'#define SQLITE_SOURCE_ID "([^"]+)"', compact)
            if not src_id or src_id[1].encode() not in archive.read_bytes():
                raise RuntimeError("SQLite archive and header have different source IDs")
            lib_name = "sqlite3.lib" if os.name == "nt" else "libsqlite3.a"
            sqlite_deps.stage_files(
                "hostdb-writer",
                {"include/sqlite3.h": header, f"lib/{lib_name}": archive, **sqlite_deps.zlib_sources()},
                out,
            )
        elif sqlite_prefix or rust_bin:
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

    openssl_prefix = str(musl_prefix) if musl_prefix else os.environ.get("OPENSSL_PREFIX")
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
                ssl_pairs = (
                    ("libssl.lib", ("libssl.lib", "libssl_static.lib")),
                    ("libcrypto.lib", ("libcrypto.lib", "libcrypto_static.lib")),
                ) if os.name == "nt" else (
                    ("libssl.a", ("libssl.a",)),
                    ("libcrypto.a", ("libcrypto.a",)),
                )
                for dest_name, candidates in ssl_pairs:
                    cand = _find_static_lib(ssl_src, candidates)
                    if cand is not None:
                        shutil.copyfile(cand, vendor / "lib" / dest_name)
                        copied_ssl.append(dest_name)
                inc_src = ssl_src / "include/openssl"
                if not inc_src.is_dir() or len(copied_ssl) != 2:
                    raise RuntimeError(f"OpenSSL prefix {ssl_src} is missing required headers or static archives")
                shutil.copytree(inc_src, vendor / "include/openssl", dirs_exist_ok=True)
    elif any((out / pkg).is_dir() for pkg in ("hostd/core", "hostd/transport")):
        raise RuntimeError("OpenSSL static prefix not found; set OPENSSL_PREFIX")

    brotli_prefix = str(musl_prefix) if musl_prefix else os.environ.get("BROTLI_PREFIX")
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
        br_pairs = (
            ("brotlidec.lib", ("brotlidec.lib", "brotlidec-static.lib")),
            ("brotlicommon.lib", ("brotlicommon.lib", "brotlicommon-static.lib")),
        ) if os.name == "nt" else (
            ("libbrotlidec.a", ("libbrotlidec.a", "libbrotlidec-static.a")),
            ("libbrotlicommon.a", ("libbrotlicommon.a", "libbrotlicommon-static.a")),
        )
        for dest_name, candidates in br_pairs:
            cand = _find_static_lib(br_src, candidates)
            if cand is not None:
                shutil.copyfile(cand, vendor / "lib" / dest_name)
                copied_br.append(dest_name)
        inc_br = br_src / "include/brotli"
        if not inc_br.is_dir() or len(copied_br) != 2:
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


def _ensure_pkg_fetched(binary: str, ws: Path, env: dict[str, str]) -> None:
    lock_path = ws / "package.lock"
    if not lock_path.is_file() or "LockedDep" not in lock_path.read_text(encoding="utf-8"):
        return
    sp.run([binary, "pkg", "fetch"], cwd=ws, env=env, check=True)
    sp.run([binary, "--frozen", "pkg", "fetch"], cwd=ws, env=env, check=True)


def build_release(
    output: Path,
    *,
    target_triple: str | None = None,
    musl_prefix: Path | None = None,
    sqlite_archive: Path | None = None,
    win_roles: bool = False,
) -> None:
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    binary = compiler()
    with tempfile.TemporaryDirectory(prefix="poracode-hostd-release-") as tmp:
        work = Path(tmp)
        env = scratch_env(work)
        triple = target_triple
        if musl_prefix is not None:
            triple = configure_musl_env(work, musl_prefix, env)
        ws = stage(
            work,
            musl_prefix=musl_prefix,
            sqlite_archive=sqlite_archive,
            target_triple=triple,
        )
        assert_blood_version(binary, ws, env)
        _ensure_pkg_fetched(binary, ws, env)

        def compile_entry(entry: str, dest: Path) -> None:
            cmd = [binary, "build", entry, "--release"]
            if triple:
                cmd.extend(["--target", triple])
            cmd.extend(["-o", str(dest)])
            sp.run(cmd, cwd=ws, env=env, check=True)

        compile_entry("hostd_bin.main", output)
        if sys.platform == "darwin":
            verify_darwin_otool(output)
        elif sys.platform == "linux" and musl_prefix is not None:
            import linux_release

            info = linux_release.linkage(output)
            if not info.get("static"):
                raise RuntimeError(f"Expected static musl ELF for {output}, got {info}")
        elif os.name == "nt":
            finish_windows_binary(env, "poracode-hostd", output, gui=False)
            if win_roles:
                members = set(hostd_members())
                for pkg, entry, name in (
                    ("profile_owner", "hostd_profile_owner.main", "poracode-profile-owner"),
                    ("shell_listener", "hostd_shell_listener.main", "poracode-shell-listener"),
                ):
                    if pkg not in members:
                        raise RuntimeError(f"Missing Windows hostd role package: hostd/{pkg}")
                    role_out = output.parent / f"{name}.exe"
                    compile_entry(entry, role_out)
                    finish_windows_binary(env, name, role_out, gui=True)


def _cli() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-release", action="store_true", help="Build release poracode-hostd binary")
    parser.add_argument("--output", type=Path, help="Destination path for poracode-hostd binary")
    parser.add_argument("--target", type=str, default=None, help="Explicit Blood target triple")
    parser.add_argument("--linux-musl-prefix", type=Path, default=None, help="Static musl prefix directory")
    parser.add_argument("--sqlite-archive", type=Path, default=None, help="Explicit libsqlite3.a archive")
    parser.add_argument("--win-roles", action="store_true", help="Also build Windows desktop role executables")
    parser.add_argument("--verify-darwin-otool", type=Path, default=None, help="Verify Mach-O otool -L links")
    args = parser.parse_args()
    if args.verify_darwin_otool is not None:
        verify_darwin_otool(args.verify_darwin_otool)
        return 0
    if args.build_release:
        if args.output is None:
            raise SystemExit("--build-release requires --output")
        build_release(
            args.output,
            target_triple=args.target,
            musl_prefix=args.linux_musl_prefix,
            sqlite_archive=args.sqlite_archive,
            win_roles=args.win_roles,
        )
        return 0
    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(_cli())
