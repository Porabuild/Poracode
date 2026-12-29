"""Reproduce the qualified Blood toolchain and C inputs without writing Rust resources."""
import argparse
import contextlib
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE = ROOT / "blood-helpers"
NATIVE = ROOT / "native"
CACHE = ROOT / "tmp/blood-deps"
TARGET = NATIVE / "target/blood-deps"
CPU = {"x86_64": "x86_64", "amd64": "x86_64", "arm64": "aarch64", "aarch64": "aarch64"}[platform.machine().lower()]
VERSION = "0.0.25"
TOOLCHAINS = {
    ("darwin", "aarch64"): ("macos-arm64.tar.gz", "d480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566"),
    ("win32", "x86_64"): ("windows-x86_64.zip", "5a1b0c39c73243f5371d05e60f9f9880255f1d8e3b5069a86c4c77f4bf81b914"),
    ("linux", "x86_64"): ("linux-x86_64.tar.gz", "0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84"),
    ("linux", "aarch64"): ("linux-arm64.tar.gz", "68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249"),
}
CURL = "8.24.0"
OPENSSL = "3.5.10"


def run(*args, cwd=WORKSPACE, **env):
    sp.run(args, cwd=cwd, env={**os.environ, **env}, check=True)


def extract(url, sha, directory):
    archive = directory / url.rsplit("/", 1)[1]
    if not archive.exists():
        run("curl", "--fail", "--location", "--retry", "3", "--output", archive, url)
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != sha:
            raise RuntimeError(f"Checksum mismatch: {archive.name}")
    if os.name == "nt":
        # Git Bash's GNU tar treats absolute drive paths as remote archives.
        shutil.unpack_archive(archive, directory)
    else:
        run("tar", "-xf", archive, "-C", directory)


def compiler(install):
    archive, digest = TOOLCHAINS[(sys.platform, CPU)]
    directory = ROOT / "tmp/blood-toolchain"
    if install:
        directory.mkdir(parents=True, exist_ok=True)
        extract(f"https://github.com/anomalyco/blood/releases/download/v{VERSION}/blood-{VERSION}-{archive}", digest, directory)
    if install or (directory.is_dir() and not os.environ.get("BLOOD")):
        binary, = [p for p in directory.rglob("blood.exe" if os.name == "nt" else "blood") if p.is_file()]
    else:
        binary = os.environ.get("BLOOD") or shutil.which("blood") or str(Path.home() / ".blood/bin/blood")
    # An installed compiler hands over to the version that the workspace asks for.
    if sp.check_output([binary, "--version"], cwd=WORKSPACE, text=True).split()[:2] != ["blood", VERSION]:
        raise RuntimeError(f"Blood {VERSION} is required")
    os.environ["BLOOD"] = str(binary)


def cargo(triple, *helpers, **env):
    packages = [arg for helper in helpers for arg in ("-p", "poracode-" + helper)]
    run("cargo", "build", "--locked", "--profile", "ci-release", "--target", triple, *packages,
        cwd=NATIVE, CARGO_TARGET_DIR=str(TARGET), CARGO_BUILD_BUILD_DIR=str(TARGET),
        LIBGIT2_NO_PKG_CONFIG="1", **env)
    return TARGET / triple / "ci-release"


def static_curl(work):
    extract(f"https://curl.se/download/curl-{CURL}.tar.xz",
            "fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174", work)
    return work / f"curl-{CURL}"


def schannel(prefix, work):
    src = static_curl(work)
    build = work / "cmake"
    disabled = ("BUILD_CURL_EXE BUILD_TESTING BUILD_SHARED_LIBS CURL_USE_OPENSSL CURL_USE_LIBPSL "
                "CURL_USE_LIBSSH2 CURL_USE_LIBSSH CURL_BROTLI CURL_ZSTD CURL_ZLIB USE_NGHTTP2 "
                "USE_LIBIDN2 CURL_USE_LIBUV CURL_USE_GSSAPI ENABLE_CURL_MANUAL BUILD_EXAMPLES")
    run("cmake", "-S", src, "-B", build, "-G", "Ninja", "-DCMAKE_C_COMPILER=cl.exe",
        "-DCMAKE_BUILD_TYPE=Release", f"-DCMAKE_INSTALL_PREFIX={prefix}", "-DCMAKE_INSTALL_LIBDIR=lib",
        "-DCURL_USE_SCHANNEL=ON", "-DCURL_STATIC_CRT=ON", "-DBUILD_STATIC_LIBS=ON",
        "-DCURL_DISABLE_LDAP=ON", "-DCURL_DISABLE_LDAPS=ON",
        *["-D" + key + "=OFF" for key in disabled.split()])
    run("cmake", "--build", build, "--target", "install", "--parallel", "3")
    archive = prefix / "lib/libcurl.lib"
    if not archive.exists():
        (prefix / "lib/libcurl_static.lib").rename(archive)


def prefer_msvc_linker():
    # Git Bash prepends its POSIX link.exe even after msvc-dev-cmd. Both
    # Cargo host build scripts and the target linker must use the MSVC bin.
    cl = shutil.which("cl.exe")
    if not cl or not Path(cl).with_name("link.exe").is_file():
        raise RuntimeError("Run inside an MSVC x64 developer prompt with cl.exe and link.exe")
    directory = Path(cl).parent
    os.environ["PATH"] = str(directory) + os.pathsep + os.environ["PATH"]
    linker = shutil.which("link.exe")
    if not linker or not (directory / "link.exe").samefile(linker):
        raise RuntimeError("MSVC link.exe is shadowed on PATH")


def musl(prefix, work):
    include = prefix / "include"
    lib = prefix / "lib"
    kernel = work / "kernel"
    for folder in ("linux", "asm-generic", f"{CPU}-linux-gnu/asm"):
        shutil.copytree(Path("/usr/include") / folder, kernel / Path(folder).name)
    extract(f"https://github.com/openssl/openssl/releases/download/openssl-{OPENSSL}/openssl-{OPENSSL}.tar.gz",
            "809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03", work)
    ssl = work / f"openssl-{OPENSSL}"
    env = dict(CC="musl-gcc", CFLAGS="-O2 -fPIC", C_INCLUDE_PATH=str(kernel))
    run("./Configure", "linux-" + CPU, f"--prefix={prefix}", "--openssldir=/etc/ssl", "--libdir=lib",
        "no-shared", "no-tests", "no-module", "no-dso", "no-engine", cwd=ssl, **env)
    run("make", "-j3", "build_libs", cwd=ssl, **env)
    run("make", "-j2", "install_dev", cwd=ssl, **env)
    src = static_curl(work)
    env.update(PKG_CONFIG_LIBDIR=str(lib / "pkgconfig"), CPPFLAGS=f"-I{include}", LDFLAGS=f"-L{lib} -static")
    run("./configure", f"--prefix={prefix}", f"--libdir={lib}", "--disable-shared", "--enable-static",
        "--disable-ldap", "--disable-ldaps", "--disable-manual", "--disable-docs",
        *["--without-" + dep for dep in "libpsl libssh2 libidn2 zstd zlib brotli nghttp2 nghttp3 ngtcp2 quiche librtmp".split()],
        f"--with-openssl={prefix}", "--with-ca-fallback", "--with-ca-bundle=/etc/ssl/certs/ca-certificates.crt",
        "--with-ca-path=/etc/ssl/certs", cwd=src, **env)
    run("make", "-C", "lib", "-j3", cwd=src, **env)
    for part in ("lib", "include"):
        run("make", "-C", part, "install", cwd=src, **env)
    triple = CPU + "-unknown-linux-musl"
    key = triple.replace("-", "_")
    deps = cargo(triple, "git-helper", "execd", LIBZ_SYS_STATIC="1", **{
        f"CC_{key}": "musl-gcc", f"CFLAGS_{key}": f"-I{kernel} -O2 -fPIC",
        f"CARGO_TARGET_{key.upper()}_LINKER": "musl-gcc"}) / "build"
    for pattern in ("libgit2-sys*/**/out/build/libgit2.a", "libz-sys*/**/out/lib/libz.a", "libsqlite3-sys*/**/out/libsqlite3.a"):
        archive, = deps.glob(pattern)
        shutil.copyfile(archive, lib / archive.name)
    for pattern in ("libgit2-sys*/**/out/include/git2*", "libz-sys*/**/out/include/z*.h"):
        for path in deps.glob(pattern):
            if path.is_dir():
                shutil.copytree(path, include / path.name)
            else:
                shutil.copyfile(path, include / path.name)


@contextlib.contextmanager
def linux_linker():
    with tempfile.TemporaryDirectory() as directory:
        # UPSTREAM(blood/packed-relocations-linker): select a linker that knows the relocation option.
        clang = Path(directory) / "blood-clang"
        clang.write_text('#!/bin/sh\nexec clang -fuse-ld=lld "$@"\n')
        clang.chmod(0o700)
        yield str(clang)


def verify_cli():
    """Compare the CLI that was just built with the Rust one of this system, command by command."""
    triple, env = {
        "darwin": ("aarch64-apple-darwin", {"MACOSX_DEPLOYMENT_TARGET": "15.0"}),
        # The released program of Linux uses musl, whose error texts differ from the ones of glibc.
        "linux": (CPU + "-unknown-linux-musl", {f"CC_{CPU}_unknown_linux_musl": "musl-gcc", "BLOOD_MUSL_PREFIX": str(CACHE / "musl"), "BLOOD_MUSL_CC": "clang"}),
        "win32": ("x86_64-pc-windows-msvc", {"CARGO_ENCODED_RUSTFLAGS": "-C\x1ftarget-feature=+crt-static"}),
    }[sys.platform]
    # The MCP relay turns on `preserve_order` of serde_json, as the host does for the released CLI.
    # A target folder of its own holds exactly one copy of each library.
    target = TARGET.with_name("blood-cli")
    env |= dict(CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target))
    group = ("--locked", "--profile", "ci-release", "--target", triple, "-p", "poracode-cli", "-p", "poracode-mcp-relay")
    run("cargo", "build", *group, cwd=NATIVE, **env)
    run("cargo", "test", *group, "--test", "cli", "--no-run", cwd=NATIVE, **env)
    env["RUST_BIN_DIR"] = str(target / triple / "ci-release")
    with linux_linker() if sys.platform == "linux" else contextlib.nullcontext() as linker:
        env["BLOOD_CC"] = linker or shutil.which("clang") or "clang"
        run(sys.executable, "scripts/rust_contracts.py", "poracode-cli", **env)
        run(sys.executable, "scripts/test_cli_lab.py", **env)
        run(sys.executable, "scripts/verify_poracode_cli.py", **env)


def linux_prefix():
    prefix = CACHE / "musl"
    CACHE.mkdir(parents=True, exist_ok=True)
    if not prefix.exists():
        with tempfile.TemporaryDirectory(dir=CACHE) as directory:
            work = Path(directory)
            musl(work / "prefix", work)
            (work / "prefix").rename(prefix)
    return prefix


def build_cli():
    """The CLI alone, for a package without the opt-in helpers."""
    if sys.platform == "linux":
        prefix = linux_prefix()
        with linux_linker() as clang:
            run(sys.executable, "scripts/build.py", "--linux-musl-prefix", prefix, "poracode-cli", BLOOD_CC=clang, BLOOD_MUSL_CC="clang")
        return
    if sys.platform == "win32":
        run(sys.executable, "scripts/build.py", "poracode-cli", BLOOD_CC=shutil.which("clang.exe") or "clang.exe")
        return
    run(sys.executable, "scripts/build.py", "poracode-cli")
    run(sys.executable, "scripts/macos_universal.py", "--cli")


def verify_hostdb():
    """Compare the storage writer that was just built with the Rust one of this system."""
    triple, env = {
        "darwin": ("aarch64-apple-darwin", {"MACOSX_DEPLOYMENT_TARGET": "15.0"}),
        # The error texts of musl differ from the ones of glibc, and the Blood program uses musl.
        "linux": (CPU + "-unknown-linux-musl", {f"CC_{CPU}_unknown_linux_musl": "musl-gcc", "BLOOD_MUSL_PREFIX": str(CACHE / "musl"), "BLOOD_MUSL_CC": "clang"}),
        "win32": ("x86_64-pc-windows-msvc", {"CARGO_ENCODED_RUSTFLAGS": "-C\x1ftarget-feature=+crt-static"}),
    }[sys.platform]
    if os.name == "nt" and "RUNNER_TEMP" in os.environ:
        # The system drive of the hosted machines is several times slower than this folder.
        env |= dict.fromkeys(("TEMP", "TMP"), os.environ["RUNNER_TEMP"])
    # A target folder of its own holds exactly one copy of each library.
    target = TARGET.with_name("blood-hostdb")
    env |= dict(CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target))
    run("cargo", "build", "--locked", "--profile", "ci-release", "--target", triple, "-p", "poracode-hostdb-writer", cwd=NATIVE, **env)
    env["RUST_BIN_DIR"] = str(target / triple / "ci-release")
    with linux_linker() if sys.platform == "linux" else contextlib.nullcontext() as linker:
        env["BLOOD_CC"] = linker or shutil.which("clang") or "clang"
        run(sys.executable, "scripts/verify_hostdb_writer.py", **env)
        run(sys.executable, "scripts/test_verify_hostdb_writer.py", **env)


def build():
    if sys.platform == "darwin":
        # UPSTREAM(blood/macos-deployment-floor): match the minimum that Blood writes.
        os.environ["MACOSX_DEPLOYMENT_TARGET"] = "15.0"
        native = cargo("aarch64-apple-darwin", "git-helper", "execd")
        intel = cargo("x86_64-apple-darwin", "credstore", "usage-scanner", "relay", "git-helper", "mcp-relay", "execd",
                      "hook", "chrome-native-host", "hostdb-writer", "cli")
        run(sys.executable, "scripts/build.py", RUST_BIN_DIR=str(native))
        run(sys.executable, "scripts/macos_universal.py", intel)
        return
    if sys.platform == "linux":
        prefix = linux_prefix()
        native = cargo(CPU + "-unknown-linux-gnu", "git-helper", "execd")
        with linux_linker() as clang:
            run(sys.executable, "scripts/build.py", "--linux-musl-prefix", prefix, RUST_BIN_DIR=str(native),
                BLOOD_CC=clang, BLOOD_MUSL_CC="clang")
    else:
        prefix = CACHE / "schannel"
        CACHE.mkdir(parents=True, exist_ok=True)
        if not prefix.exists():
            with tempfile.TemporaryDirectory(dir=CACHE) as directory:
                work = Path(directory)
                schannel(work / "prefix", work)
                (work / "prefix").rename(prefix)
        native = cargo("x86_64-pc-windows-msvc", "git-helper", "execd",
                       CARGO_ENCODED_RUSTFLAGS="-C\x1ftarget-feature=+crt-static", LIBZ_SYS_STATIC="1")
        run(sys.executable, "scripts/build.py", RUST_BIN_DIR=str(native), CURL_PREFIX=str(prefix),
            BLOOD_CC=shutil.which("clang.exe") or "clang.exe")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    parser.add_argument("--cli", action="store_true", help="Build only the CLI")
    mode.add_argument("--install", action="store_true", help="Install the checksum-pinned compiler into the CI scratch directory")
    mode.add_argument("--verify-cli", action="store_true", help="Compare the built CLI with the Rust one on this system")
    mode.add_argument("--verify-hostdb", action="store_true", help="Compare the built storage writer with the Rust one on this system")
    mode.add_argument("--verify-staged", action="store_true", help="Run the real host resolver against the finished package")
    args = parser.parse_args()
    if os.name == "nt":
        prefer_msvc_linker()
    if args.verify_staged:
        run("cargo", "test", "--locked", "--profile", "ci-release", "-p", "poracode-hello", "--lib",
            "backend::tests::staged_bundle_matches_host_contract", "--", "--ignored", "--exact", cwd=NATIVE)
    elif args.verify_cli:
        compiler(False)
        verify_cli()
    elif args.verify_hostdb:
        compiler(False)
        verify_hostdb()
    else:
        # A developer machine without the compiler gets the same pinned one as CI.
        known = os.environ.get("BLOOD") or shutil.which("blood") or (Path.home() / ".blood/bin/blood").is_file() or (ROOT / "tmp/blood-toolchain").is_dir()
        compiler(args.install or (args.cli and not known))
        build_cli() if args.cli else build()
