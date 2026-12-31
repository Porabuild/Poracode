"""Build the portable Linux helpers for musl. The executor uses glibc."""
from __future__ import annotations

import os
import platform
import re
import shlex
import struct
from pathlib import Path

from curl_deps import VERSION
from git_deps import prepare as prepare_git
from lab import HELPERS, SYSTEM, require
from sqlite_deps import prepare as prepare_sqlite


# Portable Linux (musl) C dependencies per helper. execd links glibc in ROOT.
OPENSSL_HELPERS = frozenset({"poracode-cli", "relay-server", "mcp-relay", "hostdb-writer"})
CURL_HELPERS = frozenset({"mcp-relay"})
GIT_HELPERS = frozenset({"git-helper"})
SQLITE_HELPERS = frozenset({"hostdb-writer"})


def machine():
    cpu = {"aarch64": "aarch64", "x86_64": "x86_64"}.get(platform.machine())
    require(SYSTEM == "linux" and cpu, "use a native x86-64 or arm64 Linux builder")
    return cpu


def prepare(root, prefix, env, helpers=None):
    arch = machine()
    prefix = prefix.resolve(strict=True)
    lib, include = prefix / "lib", prefix / "include"
    if helpers is None:
        needs_openssl = needs_curl = needs_git = needs_sqlite = True
    else:
        selected = set(helpers)
        unknown = sorted(selected - set(HELPERS))
        require(not unknown, f"unknown helper(s): {', '.join(unknown)}")
        needs_curl = bool(selected & CURL_HELPERS)
        needs_openssl = needs_curl or bool(selected & OPENSSL_HELPERS)
        needs_git = bool(selected & GIT_HELPERS)
        needs_sqlite = bool(selected & SQLITE_HELPERS)
    required_libs = []
    if needs_openssl:
        required_libs.append("crypto")
    if needs_curl:
        required_libs.extend(("ssl", "curl"))
    if needs_git:
        required_libs.extend(("git2", "z"))
    if needs_sqlite:
        required_libs.append("sqlite3")
    for name in required_libs:
        file = lib / ("lib" + name + ".a")
        require(file.is_file() and not file.is_symlink(), f"missing static musl library {file.name}")
    if needs_openssl:
        openssl = (include / "openssl/opensslv.h").read_text(encoding="utf-8")
        require(re.search(r"^#\s*define\s+OPENSSL_VERSION_MAJOR\s+3\b", openssl, re.M), "OpenSSL 3 required")
    if needs_curl:
        curl = (include / "curl/curlver.h").read_text(encoding="utf-8")
        require(f'#define LIBCURL_VERSION "{VERSION}"' in " ".join(curl.split()), "wrong static libcurl version")
    if needs_git:
        prepare_git(prefix, root)
    if needs_sqlite:
        prepare_sqlite(prefix, root)
    # Use only the musl C inputs. Do not mix in a native compiler's CPATH
    # or a glibc archive that happens to have the same linker name.
    for key in ("CPATH", "CPLUS_INCLUDE_PATH", "C_INCLUDE_PATH", "LIBRARY_PATH"):
        env.pop(key, None)
    # UPSTREAM(blood/clang-search-env): Clang's search environment is sanitized. Add the
    # absolute paths to the compiler driver, including its dependency scan.
    compiler = os.environ.get("BLOOD_MUSL_CC") or env.get("BLOOD_CC") or "clang"
    wrapper = root.parent / "musl-clang"
    wrapper.write_text(
        "#!/bin/sh\nset -eu\n"
        f'case " $* " in *" -static "*) set -- {shlex.quote("-L" + str(lib))} "$@";; esac\n'
        f'exec {shlex.quote(compiler)} -isystem {shlex.quote(str(include))} "$@"\n',
        encoding="utf-8")
    wrapper.chmod(0o700)
    env["BLOOD_CC"] = str(wrapper)
    return arch + "-unknown-linux-musl"


def linkage(file: Path):
    # Both Poracode targets are ELF64 little-endian. Reject interpreter or
    # dynamic segments for portable builds, even if a filename says musl.
    with file.open("rb") as stream:
        header = stream.read(64)
        require(len(header) == 64 and header.startswith(b"\x7fELF\x02\x01"), "invalid ELF image")
        arch = {183: "arm64", 62: "x64"}.get(struct.unpack_from("<H", header, 18)[0])
        require(arch, "unexpected Linux architecture")
        offset, = struct.unpack_from("<Q", header, 32)
        size, count = struct.unpack_from("<HH", header, 54)
        require(size == 56 and 0 < count <= 256, "invalid ELF program header table")
        stream.seek(offset)
        table = stream.read(size * count)
        require(len(table) == size * count, "short ELF program header table")
        kinds = {struct.unpack_from("<I", table, n * size)[0] for n in range(count)}
        require(1 in kinds, "missing ELF load segment")
        return {"arch": arch, "static": not kinds.intersection({2, 3})}
