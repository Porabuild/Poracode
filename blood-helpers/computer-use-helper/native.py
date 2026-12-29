"""Prepare the native SDK adapters for the Blood linker on Linux and Windows.

The SDK compiler discovers its own target headers. Only the resulting archive
is staged in the link-free package. All members are rebuilt together.
"""

import os
import platform
import shlex
import shutil
import subprocess as sp
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def run(cmd, cwd):
    sp.run(list(map(str, cmd)), check=True, cwd=cwd)


def linux(temp, output):
    flags = shlex.split(
        sp.check_output(
            [
                "pkg-config",
                "--cflags",
                "gio-2.0",
                "gio-unix-2.0",
                "json-c",
                "x11",
                "xi",
                "xtst",
                "xfixes",
                "xrandr",
                "xcomposite",
                "xkbcommon",
                "libpng",
                "libjpeg",
            ],
            text=True,
        )
    )
    compiler = os.environ.get("CC", "clang")
    inputs = sorted((ROOT / "backend/linux").rglob("*.c"))
    if not inputs:
        raise ValueError("missing Linux native adapters")
    objects = []
    for i, source in enumerate(inputs):
        obj = temp / f"desktop-{i}.o"
        run(
            [
                compiler,
                "-std=c11",
                "-O3",
                "-fPIC",
                "-D_GNU_SOURCE",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-fvisibility=hidden",
                *flags,
                "-c",
                source,
                "-o",
                obj,
            ],
            temp,
        )
        objects.append(obj)
    archive = temp / "libcu_desktop.a"
    run(["ar", "rcs", archive, *objects], temp)
    shutil.copyfile(archive, output / archive.name)


def windows(temp, output):
    sources = sorted(f for f in (ROOT / "backend/windows").rglob("*") if f.suffix in (".c", ".cpp"))
    if not sources:
        raise ValueError("missing Windows native adapters")
    objects = []
    for i, source in enumerate(sources):
        obj = temp / f"desktop-{i}.obj"
        flags = ["/std:c++20", "/EHsc", "/permissive-"] if source.suffix == ".cpp" else ["/std:c17"]
        run(
            [
                "cl.exe",
                "/nologo",
                "/O2",
                "/MT",
                "/W3",
                "/WX",
                "/utf-8",
                "/bigobj",
                "/DUNICODE",
                "/D_UNICODE",
                "/DNOMINMAX",
                "/DWIN32_LEAN_AND_MEAN",
                "/D_WIN32_WINNT=0x0A00",
                *flags,
                "/c",
                source,
                "/Fo" + str(obj),
            ],
            temp,
        )
        objects.append(obj)
    archive = temp / "cu_desktop.lib"
    run(["lib.exe", "/NOLOGO", "/OUT:" + str(archive), *objects], temp)
    shutil.copyfile(archive, output / archive.name)


def prepare():
    system = platform.system()
    if system == "Darwin":
        return
    if system not in ("Windows", "Linux"):
        raise ValueError("unsupported desktop target")
    # UPSTREAM(blood/workspace-symlinks): use regular archives in the private package.
    dest = ROOT / "vendor/lib"
    if dest.is_symlink() or dest.parent.is_symlink():
        raise ValueError("refusing linked native output")
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="cu-sdk-") as work:
        (windows if system == "Windows" else linux)(Path(work), dest)


if __name__ == "__main__":
    prepare()
