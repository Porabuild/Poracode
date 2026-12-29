"""Supplement Blood code generation with foreign C object checks on the host."""

from __future__ import annotations

import hashlib
import subprocess as sp
from pathlib import Path

from workspace import CRATES, HELPERS, digest


def sources(machine):
    project = ["hello/platform.c", "forge-http/exchange.c", "supervisor/transport/output.c"]
    if machine == 0x8664:
        project += ["supervisor/child/job.c", "paths/windows.c", "contracts/winres/loader.c"]
    else:
        project += [
            "supervisor/child/launch_posix.c",
            "supervisor/child/ready_posix.c",
            "paths/posix.c",
            "terminal/session_linux.c",
        ]
    shared = ("tls/http.c", "process/input.c", "crypto/platform.c", "crypto/stream.c")
    return [CRATES / src for src in project] + [HELPERS / src for src in shared]


def object_header(obj, machine):
    with obj.open("rb") as stream:
        header = stream.read(64)
    if machine == 0x8664:
        return int.from_bytes(header[:2], "little") == machine
    return (
        header[:6] == b"\x7fELF\x02\x01"
        and int.from_bytes(header[16:18], "little") == 1
        and int.from_bytes(header[18:20], "little") == machine
    )


def c_objects(clang, sdk: Path, work, targets):
    """Use only the header trees. No foreign executable or compiler is run."""
    libc = sdk / "ziglang/lib/libc/include"
    curl = sdk / "curl-8.24.0/include"
    if not (curl / "curl/curl.h").is_file() or not (libc / "any-windows-any/windows.h").is_file():
        raise ValueError("expected Zig libc and curl header directories in the cross SDK")
    result = {}
    for triple, machine in targets.items():
        dest = work / "ffi" / triple
        dest.mkdir(parents=True)
        includes = ["-isystem", curl]
        if machine == 0x8664:
            # The Blood driver uses the MSVC triple. This independent ABI
            # check uses MinGW's Win64 declarations and emits AMD64 COFF.
            target = "x86_64-w64-windows-gnu"
            includes += ["-D_WIN32_WINNT=0x0A00", "-isystem", libc / "any-windows-any"]
            includes += ["-I", HELPERS / "execd"]
        else:
            target = triple
            arch = "x86" if machine == 62 else "aarch64"
            for component in (arch + "-linux-gnu", "generic-glibc", arch + "-linux-any", "any-linux-any"):
                includes += ["-isystem", libc / component]
            includes += ["-isystem", "/opt/homebrew/opt/openssl@3/include"]
        flags = [clang, "-target", target, "-std=gnu17", "-nostdlibinc", *includes, "-O2", "-c"]
        # Apply the stricter warning gate to Wave 3B sources. Existing shared
        # adapters also need to compile and produce the correct object type.
        units = sources(machine)
        h = hashlib.sha256()
        for i, src in enumerate(units):
            obj = dest / f"{i}-{src.stem}.o"
            warnings = ["-Wall", "-Wextra", "-Werror"] if src.is_relative_to(CRATES) else []
            sp.run([*flags, *warnings, src, "-o", obj], check=True)
            if not object_header(obj, machine):
                raise ValueError(f"{src.name}: wrong object format for {target}")
            h.update(src.relative_to(HELPERS).as_posix().encode() + b"\0" + bytes.fromhex(digest(obj)))
        result[triple] = {"target": target, "objects": len(units), "sha256": h.hexdigest()}
        print(f"{target}: {len(units)} native adapter objects", flush=True)
    return result
