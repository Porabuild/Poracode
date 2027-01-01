"""Reproduce the qualified Blood toolchain and C inputs without writing Rust resources."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE = ROOT / "blood-helpers"
NATIVE = ROOT / "native"
CACHE = ROOT / "tmp/blood-deps"
TARGET = NATIVE / "target-blood-deps"
CPU = {"x86_64": "x86_64", "amd64": "x86_64", "arm64": "aarch64", "aarch64": "aarch64"}[platform.machine().lower()]
VERSION = "0.0.28"
TOOLCHAINS = {
    ("darwin", "aarch64"): ("macos-arm64.tar.gz", "67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1"),
    ("win32", "x86_64"): ("windows-x86_64.zip", "096ab95093b94792736121437f43f5eed7a240d14030196c126db79dd1f6aa0b"),
    ("linux", "x86_64"): ("linux-x86_64.tar.gz", "6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b"),
    ("linux", "aarch64"): ("linux-arm64.tar.gz", "657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce"),
}
CURL = "8.24.0"
OPENSSL = "3.5.10"
OPENSSL_SHA256 = "809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03"
OPENSSL_COMMON_FLAGS = ("no-shared", "no-tests", "no-module", "no-dso", "no-engine")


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


def static_openssl(work):
    extract(f"https://github.com/openssl/openssl/releases/download/openssl-{OPENSSL}/openssl-{OPENSSL}.tar.gz",
            OPENSSL_SHA256, work)
    return work / f"openssl-{OPENSSL}"


def ensure_cached(prefix, builder):
    CACHE.mkdir(parents=True, exist_ok=True)
    if not prefix.exists():
        with tempfile.TemporaryDirectory(dir=CACHE) as directory:
            work = Path(directory)
            builder(work / "prefix", work)
            (work / "prefix").rename(prefix)
    return prefix


def find_windows_perl():
    # Git Bash prepends MSYS2 /usr/bin/perl which lacks core modules OpenSSL Configure needs.
    # Prefer native Strawberry Perl (only its perl/bin dir, never its MinGW c/bin).
    for candidate in (Path(r"C:\Strawberry\perl\bin\perl.exe"), Path(r"C:\Perl64\bin\perl.exe")):
        if candidate.is_file():
            return candidate
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry:
            continue
        low = entry.replace("/", "\\").lower()
        if "\\git\\usr\\bin" in low or "\\msys" in low or low.endswith("\\usr\\bin"):
            continue
        cand = Path(entry) / "perl.exe"
        if cand.is_file():
            return cand
    raise RuntimeError("Native Windows Perl (e.g. Strawberry Perl) is required to configure OpenSSL")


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


def musl_openssl(prefix, work):
    kernel = work / "kernel"
    for folder in ("linux", "asm-generic", f"{CPU}-linux-gnu/asm"):
        shutil.copytree(Path("/usr/include") / folder, kernel / Path(folder).name)
    ssl = static_openssl(work)
    env = dict(CC="musl-gcc", CFLAGS="-O2 -fPIC", C_INCLUDE_PATH=str(kernel))
    run("./Configure", "linux-" + CPU, f"--prefix={prefix}", "--openssldir=/etc/ssl", "--libdir=lib",
        *OPENSSL_COMMON_FLAGS, cwd=ssl, **env)
    run("make", "-j3", "build_libs", cwd=ssl, **env)
    run("make", "-j2", "install_dev", cwd=ssl, **env)
    return kernel, env


def musl(prefix, work):
    include = prefix / "include"
    lib = prefix / "lib"
    kernel, env = musl_openssl(prefix, work)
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
        "linux": (CPU + "-unknown-linux-musl", {f"CC_{CPU}_unknown_linux_musl": "musl-gcc", "BLOOD_MUSL_CC": "clang"}),
        "win32": ("x86_64-pc-windows-msvc", {"CARGO_ENCODED_RUSTFLAGS": "-C\x1ftarget-feature=+crt-static"}),
    }[sys.platform]
    if sys.platform == "linux":
        env["BLOOD_MUSL_PREFIX"] = str(linux_prefix(cli_only=True))
    # The MCP relay turns on `preserve_order` of serde_json, as the host does for the released CLI.
    # A target folder of its own holds exactly one copy of each library.
    target = TARGET.with_name("target-blood-cli")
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


def darwin_hostd_deps(arch, prefix, work):
    target = "darwin64-arm64-cc" if arch == "arm64" else "darwin64-x86_64-cc"
    ssl = static_openssl(work)
    env = dict(MACOSX_DEPLOYMENT_TARGET="15.0", CFLAGS="-O2 -mmacosx-version-min=15.0")
    run("./Configure", target, f"--prefix={prefix}", "--openssldir=/etc/ssl", "--libdir=lib",
        *OPENSSL_COMMON_FLAGS, cwd=ssl, **env)
    run("make", "-j3", "build_libs", cwd=ssl, **env)
    run("make", "-j2", "install_dev", cwd=ssl, **env)


def patch_openssl_win_makefile(text):
    pat = re.compile(r'(?P<pre>^|[\s="])/MDd?(?=$|[\s"])', re.MULTILINE)
    patched = pat.sub(r"\g<pre>/MT", text)
    if pat.search(patched):
        raise RuntimeError("OpenSSL Windows makefile still references dynamic CRT (/MD)")
    if not re.search(r'(?:^|[\s="])/MT(?=$|[\s"])', patched, re.MULTILINE):
        raise RuntimeError("OpenSSL Windows makefile does not specify static CRT (/MT)")
    return patched


def win_hostd_deps(prefix, work):
    ssl = static_openssl(work)
    perl_exe = find_windows_perl()
    cl = shutil.which("cl.exe")
    path_parts = ([str(Path(cl).parent)] if cl else []) + [str(perl_exe.parent), os.environ.get("PATH", "")]
    ssl_env = {"PATH": os.pathsep.join(p for p in path_parts if p)}
    cfg_args = [
        str(perl_exe), "Configure", "VC-WIN64A", *OPENSSL_COMMON_FLAGS,
        f"--prefix={prefix}", "--libdir=lib",
    ]
    if not shutil.which("nasm", path=ssl_env["PATH"]):
        cfg_args.append("no-asm")
    run(*cfg_args, cwd=ssl, **ssl_env)
    makefile = ssl / "makefile"
    makefile.write_text(patch_openssl_win_makefile(makefile.read_text(encoding="utf-8")), encoding="utf-8")
    run("nmake", "build_libs", cwd=ssl, **ssl_env)
    run("nmake", "install_dev", cwd=ssl, **ssl_env)


def verify_macos_hostd(binary):
    # Some Apple lipo versions parse a second architecture as another input.
    for arch in ("arm64", "x86_64"):
        run("lipo", str(binary), "-verify_arch", arch)


def build_hostd(*, native=None, intel=None, musl_prefix=None, curl_prefix=None):
    """Build Blood poracode-hostd (+ Win32 desktop role binaries) into blood-helpers/bin/."""
    ws_script = WORKSPACE / "hostd/scripts/workspace.py"
    bin_dir = WORKSPACE / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    if sys.platform == "darwin":
        arm_deps = ensure_cached(CACHE / "darwin-arm64", lambda p, w: darwin_hostd_deps("arm64", p, w))
        x64_deps = ensure_cached(CACHE / "darwin-x86_64", lambda p, w: darwin_hostd_deps("x86_64", p, w))
        arm_bin = bin_dir / "poracode-hostd"
        run(sys.executable, "-B", str(ws_script), "--build-release", "--output", str(arm_bin),
            OPENSSL_PREFIX=str(arm_deps),
            RUST_BIN_DIR=str(native), MACOSX_DEPLOYMENT_TARGET="15.0")
        intel_matches = sorted((intel / "build").glob("libsqlite3-sys*/**/out/libsqlite3.a"))
        if len(intel_matches) != 1:
            raise RuntimeError(f"Expected exactly 1 Intel libsqlite3.a archive, found {len(intel_matches)}")
        intel_sqlite = intel_matches[0]
        with tempfile.TemporaryDirectory(prefix="bh-hostd-x64-") as directory:
            x64_bin = Path(directory) / "poracode-hostd"
            run(sys.executable, "-B", str(ws_script), "--build-release",
                "--target", "x86_64-apple-darwin",
                "--sqlite-archive", str(intel_sqlite),
                "--output", str(x64_bin),
                OPENSSL_PREFIX=str(x64_deps),
                MACOSX_DEPLOYMENT_TARGET="15.0")
            universal_dir = bin_dir / "darwin-universal"
            universal_dir.mkdir(parents=True, exist_ok=True)
            merged = universal_dir / "poracode-hostd"
            run("lipo", "-create", str(arm_bin), str(x64_bin), "-output", str(merged))
            merged.chmod(0o755)
            verify_macos_hostd(merged)
            run("codesign", "--force", "--sign", "-", str(merged))
            for arch in ("arm64", "x86_64"):
                thinned = Path(directory) / f"poracode-hostd-{arch}"
                run("lipo", str(merged), "-thin", arch, "-output", str(thinned))
                run(sys.executable, "-B", str(ws_script), "--verify-darwin-otool", str(thinned))
                hello = sp.check_output(["/usr/bin/arch", "-" + arch, str(merged), "--hello"], text=True, timeout=15)
                if '"poracode-hostd"' not in hello:
                    raise RuntimeError(f"Invalid hostd --hello on darwin {arch}")
        return
    if sys.platform == "linux":
        out_bin = bin_dir / "poracode-hostd"
        with linux_linker() as clang:
            run(sys.executable, "-B", str(ws_script), "--build-release",
                "--linux-musl-prefix", str(musl_prefix),
                "--output", str(out_bin),
                OPENSSL_PREFIX=str(musl_prefix),
                SQLITE_PREFIX=str(musl_prefix),
                BLOOD_CC=clang, BLOOD_MUSL_CC="clang")
        return
    win_deps = ensure_cached(CACHE / "win-hostd", win_hostd_deps)
    out_bin = bin_dir / "poracode-hostd.exe"
    win_env = dict(
        OPENSSL_PREFIX=str(win_deps),
        RUST_BIN_DIR=str(native),
        BLOOD_CC=shutil.which("clang.exe") or "clang.exe",
    )
    if curl_prefix is not None:
        win_env["CURL_PREFIX"] = str(curl_prefix)
    run(sys.executable, "-B", str(ws_script), "--build-release", "--win-roles",
        "--output", str(out_bin), **win_env)


def verify_hostd():
    """Compare the staged Blood poracode-hostd against its Rust reference without mutating resources/hostd."""
    triple, env = {
        "darwin": ("aarch64-apple-darwin", {"MACOSX_DEPLOYMENT_TARGET": "15.0"}),
        "linux": (CPU + "-unknown-linux-musl", {f"CC_{CPU}_unknown_linux_musl": "musl-gcc"}),
        "win32": ("x86_64-pc-windows-msvc", {"CARGO_ENCODED_RUSTFLAGS": "-C\x1ftarget-feature=+crt-static"}),
    }[sys.platform]
    target = TARGET.with_name("target-blood-hostd")
    env |= dict(CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target))
    run("cargo", "build", "--locked", "--profile", "ci-release", "--target", triple, "-p", "poracode-hostd", cwd=NATIVE, **env)
    ext = ".exe" if os.name == "nt" else ""
    rust_bin = target / triple / "ci-release" / f"poracode-hostd{ext}"
    blood_bin = (WORKSPACE / "bin/darwin-universal/poracode-hostd") if sys.platform == "darwin" else (WORKSPACE / "bin" / f"poracode-hostd{ext}")
    run(sys.executable, "-B", str(WORKSPACE / "hostd/scripts/verify_hostd.py"), "--static-only", cwd=ROOT)
    run(sys.executable, "-B", str(WORKSPACE / "hostd/scripts/test_desktop_owner.py"),
        PORACODE_HOSTD_BIN=str(blood_bin), cwd=ROOT)
    run(sys.executable, "-B", str(WORKSPACE / "hostd/scripts/diff_phase1.py"),
        "--rust", str(rust_bin), "--blood", str(blood_bin), cwd=ROOT)


def linux_prefix(cli_only=False):
    if cli_only and not (CACHE / "musl").exists():
        return ensure_cached(CACHE / "musl-cli", musl_openssl)
    return ensure_cached(CACHE / "musl", musl)


def build_cli():
    """The CLI alone, for a package without the opt-in helpers."""
    if sys.platform == "linux":
        prefix = linux_prefix(cli_only=True)
        with linux_linker() as clang:
            run(sys.executable, "scripts/build.py", "--linux-musl-prefix", prefix, "poracode-cli", BLOOD_CC=clang, BLOOD_MUSL_CC="clang")
        return
    if sys.platform == "win32":
        run(sys.executable, "scripts/build.py", "poracode-cli", BLOOD_CC=shutil.which("clang.exe") or "clang.exe")
        return
    run(sys.executable, "scripts/build.py", "poracode-cli")
    run(sys.executable, "scripts/macos_universal.py", "--cli")


def build_hostdb_reference(*, stage_sources=False):
    """Build the same reference for the Windows producer and the comparison jobs."""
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
    target = TARGET.with_name("target-blood-hostdb")
    env |= dict(CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target))

    def writer():
        run("cargo", "build", "--locked", "--profile", "ci-release", "--target", triple,
            "-p", "poracode-hostdb-writer", cwd=NATIVE, **env)

    if stage_sources:
        # sqlite_deps.py takes SQLite from this writer build. Its zlib C sources
        # belong to a different crate, so unpack the locked dependency graph too.
        def sources():
            sp.run(["cargo", "metadata", "--locked", "--format-version=1"], cwd=NATIVE,
                   env={**os.environ, **env}, stdout=sp.DEVNULL, check=True)

        together({"Rust writer": writer, "unpack locked sources": sources})
    else:
        writer()
    return dict(env, RUST_BIN_DIR=str(target / triple / "ci-release"))


def verify_hostdb(*, parallel=False, shard=None):
    """Compare the storage writer that was just built with the Rust one of this system."""
    env = build_hostdb_reference()
    with linux_linker() if sys.platform == "linux" else contextlib.nullcontext() as linker:
        env["BLOOD_CC"] = linker or shutil.which("clang") or "clang"
        driver = (sys.executable, "scripts/ci_writer.py")
        if shard is not None:
            run(*driver, ROOT / "tmp/writer-results", "--group", str(shard), **env)
        elif parallel:
            run(*driver, "--parallel", **env)
        else:
            run(sys.executable, "scripts/verify_hostdb_writer.py", **env)
        if shard in (None, 0):
            run(sys.executable, "scripts/test_verify_hostdb_writer.py", **env)


def measured(name, check):
    start = time.monotonic()
    try:
        check()
    finally:
        print(f"{name}: {time.monotonic() - start:.1f} s", flush=True)


def together(tasks):
    """Wait for all independent checks and surface every failure before publication."""
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        jobs = [pool.submit(measured, name, check) for name, check in tasks.items()]
        errors = []
        for job in jobs:
            if (exc := job.exception()) is not None:
                errors.extend(exc.exceptions if isinstance(exc, ExceptionGroup) else [exc])
    if errors:
        raise ExceptionGroup("Blood qualification failed", errors)


def qualify(tasks, *, compare_writer):
    """Keep the timed writer comparisons off CPUs occupied by either build pool."""
    errors = []
    try:
        together(tasks)
    except ExceptionGroup as group:
        # build.py can stage the writer before another helper or comparison fails.
        if not compare_writer or not (WORKSPACE / "bin/poracode-hostdb-writer").is_file():
            raise
        errors.extend(group.exceptions)
    if compare_writer:
        try:
            measured("compare storage writer", lambda: verify_hostdb(parallel=True))
        except Exception as exc:
            errors.append(exc)
    if errors:
        raise ExceptionGroup("Blood qualification failed", errors)


def windows_deps():
    return cargo("x86_64-pc-windows-msvc", "git-helper", "execd",
                 CARGO_ENCODED_RUSTFLAGS="-C\x1ftarget-feature=+crt-static", LIBZ_SYS_STATIC="1")


def build(*, prepared_writer=False, compare=False, compare_writer=None):
    if compare_writer is None:
        compare_writer = compare and not prepared_writer

    if sys.platform == "darwin":
        native = cargo("aarch64-apple-darwin", "git-helper", "execd")
        run(sys.executable, "scripts/build.py", RUST_BIN_DIR=str(native))

        def finish():
            intel = cargo("x86_64-apple-darwin", "credstore", "usage-scanner", "relay", "git-helper", "mcp-relay",
                          "execd", "hook", "chrome-native-host", "hostdb-writer", "cli")
            run(sys.executable, "scripts/macos_universal.py", intel)
            build_hostd(native=native, intel=intel)
    elif sys.platform == "linux":
        prefix = linux_prefix()
        native = cargo(CPU + "-unknown-linux-gnu", "git-helper", "execd")
        with linux_linker() as clang:
            run(sys.executable, "scripts/build.py", "--linux-musl-prefix", prefix, RUST_BIN_DIR=str(native),
                BLOOD_CC=clang, BLOOD_MUSL_CC="clang")

        def finish():
            build_hostd(musl_prefix=prefix)
    else:
        prefix = ensure_cached(CACHE / "schannel", schannel)
        native = windows_deps()
        selected = []
        if prepared_writer:
            # The exact PE image is already being exercised by the Windows shards.
            from lab import supported
            selected = [h for h in supported() if h != "hostdb-writer"]
            if not (WORKSPACE / "bin/poracode-hostdb-writer.exe").is_file():
                raise RuntimeError("missing Windows writer artifact")
        run(sys.executable, "scripts/build.py", *selected, RUST_BIN_DIR=str(native), CURL_PREFIX=str(prefix),
            BLOOD_CC=shutil.which("clang.exe") or "clang.exe")

        def finish():
            build_hostd(native=native, curl_prefix=prefix)

    if not compare:
        finish()
        return

    # build.py has finished staging shared vendor inputs. Each reader now uses
    # its own compiler stores, Cargo target, and fixture directories.
    def daemon():
        finish()
        verify_hostd()

    qualify({"finish and compare hostd": daemon, "compare CLI": verify_cli}, compare_writer=compare_writer)


def qualify_with_computer_use(args):
    # stage.py has a private workspace and Cargo target. Only the outer pool
    # knows when both builds have stopped competing with the writer.
    qualify({
        "computer-use": lambda: run(sys.executable, "blood-helpers/computer-use-helper/stage.py",
                                    "--installed", *args.computer_use, cwd=ROOT),
        "helpers": lambda: build(prepared_writer=args.qualify and os.name == "nt",
                                 compare=args.qualify, compare_writer=False),
    }, compare_writer=args.qualify and os.name != "nt")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    parser.add_argument("--cli", action="store_true", help="Build only the CLI")
    writer_mode = parser.add_mutually_exclusive_group()
    writer_mode.add_argument("--parallel", action="store_true", help="Run independent writer groups concurrently")
    writer_mode.add_argument("--writer-shard", type=int)
    parser.add_argument("--windows-writer", action="store_true", help="Build the Windows writer shared by the CI jobs")
    parser.add_argument("--computer-use", nargs=argparse.REMAINDER, help="Run computer-use qualification alongside the build")
    parser.add_argument("--qualify", action="store_true", help="Compare helpers as they become available in CI")
    mode.add_argument("--install", action="store_true", help="Install the checksum-pinned compiler into the CI scratch directory")
    mode.add_argument("--verify-cli", action="store_true", help="Compare the built CLI with the Rust one on this system")
    mode.add_argument("--verify-hostdb", action="store_true", help="Compare the built storage writer with the Rust one on this system")
    mode.add_argument("--verify-hostd", action="store_true", help="Compare the built host daemon with the Rust one on this system")
    mode.add_argument("--verify-staged", action="store_true", help="Run the real host resolver against the finished package")
    args = parser.parse_args()
    if args.writer_shard is not None and (not args.verify_hostdb or os.name != "nt"):
        parser.error("--writer-shard requires --verify-hostdb on Windows")
    if args.parallel and not args.verify_hostdb:
        parser.error("--parallel requires --verify-hostdb")
    if args.windows_writer and (not args.install or os.name != "nt" or args.qualify or args.cli):
        parser.error("--windows-writer requires a standalone Windows install")
    if args.computer_use is not None and (not args.install or args.cli or args.windows_writer):
        parser.error("--computer-use requires a full install")
    if args.qualify and (not args.install or args.cli):
        parser.error("--qualify requires a full install")
    if os.name == "nt":
        prefer_msvc_linker()
        if args.qualify:
            sys.path.insert(0, str(WORKSPACE / "scripts"))
    if args.verify_staged:
        run("cargo", "test", "--locked", "--profile", "ci-release", "-p", "poracode-hello", "--lib",
            "backend::tests::staged_bundle_matches_host_contract", "--", "--ignored", "--exact", cwd=NATIVE)
    elif args.verify_cli:
        compiler(False)
        verify_cli()
    elif args.verify_hostdb:
        compiler(args.writer_shard is not None)
        verify_hostdb(parallel=args.parallel, shard=args.writer_shard)
    elif args.verify_hostd:
        compiler(False)
        verify_hostd()
    else:
        # A developer machine without the compiler gets the same pinned one as CI.
        known = os.environ.get("BLOOD") or shutil.which("blood") or (Path.home() / ".blood/bin/blood").is_file() or (ROOT / "tmp/blood-toolchain").is_dir()
        compiler(args.install or (args.cli and not known))
        if sys.platform == "darwin" and not args.cli:
            # UPSTREAM(blood/macos-deployment-floor): set once before starting workers.
            os.environ["MACOSX_DEPLOYMENT_TARGET"] = "15.0"
        if args.cli:
            build_cli()
        elif args.windows_writer:
            env = build_hostdb_reference(stage_sources=True)
            run(sys.executable, "scripts/build.py", "hostdb-writer", RUST_BIN_DIR=env["RUST_BIN_DIR"],
                BLOOD_CC=shutil.which("clang.exe") or "clang.exe")
        elif args.computer_use is not None:
            qualify_with_computer_use(args)
        else:
            build(prepared_writer=args.qualify and os.name == "nt", compare=args.qualify)
