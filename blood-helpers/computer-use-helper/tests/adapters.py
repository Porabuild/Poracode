"""Build the macOS link-boundary checks in disposable state."""

import os
import subprocess as sp
import tempfile
from pathlib import Path

HELPER = Path(__file__).resolve().parents[1]
FLAGS = ["clang", "-mmacosx-version-min=15.0", "-fblocks", "-O1", "-Wall", "-Wextra", "-Werror"]
FRAMEWORKS = (
    "AppKit",
    "CoreFoundation",
    "CoreGraphics",
    "ApplicationServices",
    "ImageIO",
    "Security",
    "Accelerate",
    "ScreenCaptureKit",
    "CoreVideo",
    "Carbon",
    "ColorSync",
    "IOKit",
)


def extension(section):
    if section == "automation":
        return ".cpp"
    return ".m" if section in ("adapters", "catalog", "cleanup", "ownership", "session") else ".c"


def compile_adapter(helper, section, dest, sanitize=False):
    if section == "adapters":
        inputs = [
            "tests/darwin/adapters.m",
            "backend/darwin/locked/overlay.m",
            "backend/darwin/locked/process.c",
            "backend/darwin/locked/listener.c",
            "backend/darwin/keys.c",
            "backend/darwin/ax_snapshot.m",
            "backend/darwin/chromium.m",
            "backend/darwin/encode.c",
            "capture/frame.c",
            "elements/tree.c",
            "host/tokens.c",
        ]
    elif section == "catalog":
        inputs = ["tests/darwin/catalog.m", "backend/entries.c", "backend/app_file.c", "host/tokens.c"]
    else:
        inputs = [f"tests/darwin/{section}" + extension(section)]
    args = FLAGS + (["-fsanitize=address,undefined", "-fno-sanitize-recover=all"] if sanitize else [])
    if section == "automation":
        args[0] = "clang++"
        args.append("-std=c++20")
    args.extend(str(helper / p) for p in inputs)
    for name in FRAMEWORKS:
        args.extend(["-framework", name])
    sp.run([*args, "-o", str(dest)], cwd=dest.parent, check=True)


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="cu-test-") as home:
        Path(home, ".cu-disposable").touch()
        env = {"PATH": os.environ["PATH"], "HOME": home, "PORACODE_BASE_DIR": home, "TMPDIR": home}
        return sp.run([binary], cwd=home, env=env, capture_output=True, timeout=15, check=False)


def run():
    with tempfile.TemporaryDirectory(prefix="cu-link-") as root:
        for section in (
            "custody",
            "process",
            "adapters",
            "catalog",
            "cleanup",
            "ownership",
            "session",
            "portable",
            "automation",
        ):
            binary = Path(root) / section
            compile_adapter(HELPER, section, binary, True)
            result = exercise(binary)
            if result.returncode:
                raise RuntimeError(f"{section}: {result.stderr[:1800]!r}")
            print(result.stdout.decode().strip())


if __name__ == "__main__":
    run()
