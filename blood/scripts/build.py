#!/usr/bin/env python3
"""Build only the side-by-side client. Blood's store must live outside Git."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
CACHE = Path(os.environ.get("BLOOD_PKG_CACHE",
    Path(os.environ.get("LOCALAPPDATA", Path.home() / ".cache")) / "blood"
    / ("cache/v1/pkgs" if os.name == "nt" else "v1/pkgs")))


def package(name):
    for dep in (ROOT / "package.lock").read_text().split("LockedDep {")[1:]:
        if f'name: "{name}"' in dep:
            return CACHE / re.search(r'hash: "blake3:([0-9a-f]{64})"', dep)[1]
    raise ValueError(f"Missing locked dependency {name}")


def blood(*args):
    subprocess.run(["blood", *args], cwd=ROOT, check=True)


def replace(source, old, new):
    if source.count(old) != 1:
        raise ValueError(f"ui.web ABI changed at {old!r}")
    return source.replace(old, new)


def runtime(name):
    """Adapt only the browser host, keeping the pinned frame and editor ABI."""
    src = (package("ui.web") / "js" / name).read_text()
    if name == "render.js":
        src = 'import { paintParagraph } from "./text.js";\n' + src
        src = replace(src, "ink.fillText(text, tx, cy)", "paintParagraph(ink, r, tx, cy, scale)")
        src = replace(src, "ink.fillText(text, tx, 0)", "ink.fillText(text, tx, 0, w)")
        src = src.replace("{s}px system-ui", "{s}px Geist,system-ui")
        src = src.replace("{s}px ui-monospace", "{s}px GeistMono,ui-monospace")
    if name == "host.js":
        boot = "if (typeof document !== 'undefined' && document.getElementById('surface')) {\n  start().catch(fail)\n}"
        src = replace(src, boot, "")
        src = replace(src, "if (input) b.syncEditor(c, frame)",
                      "if (input) { b.placeholder = c.name; b.syncEditor(c, frame) }")
    return src


def web():
    destination = REPO / "dist" / "web-blood"
    destination.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".web-blood-", dir=destination.parent) as tmp:
        stage = Path(tmp) / "web"
        stage.mkdir()
        blood("build", "app_web", "--emit", "cdylib", "--target", "wasm32-unknown-unknown",
              "-o", str(stage / "surface.wasm"))
        for name in ("abi.js", "editor.js", "host.js", "render.js", "trap.js", "window.js"):
            (stage / name).write_text(runtime(name))
        shutil.copyfile(package("ui") / "linux/shaders.wgsl.inc", stage / "ui.wgsl")
        shutil.copyfile(ROOT / "BLOOD-LICENSE.txt", stage / "BLOOD-LICENSE.txt")
        for font in ("Geist", "GeistMono"):
            name = f"{font}-Variable.woff2"
            shutil.copyfile(REPO / "src/renderer/fonts" / name, stage / name)
        shutil.copyfile(REPO / "build/icon.png", stage / "icon.png")
        for asset in (ROOT / "packages/app_web/browser").iterdir():
            if asset.is_file():
                shutil.copyfile(asset, stage / asset.name)
        digest = hashlib.sha256()
        for asset in sorted(stage.iterdir()):
            digest.update(asset.name.encode())
            digest.update(hashlib.sha256(asset.read_bytes()).digest())
        worker = stage / "sw.js"
        assets = [f"./{p.name}" for p in sorted(stage.iterdir()) if p != worker]
        worker.write_text(worker.read_text().replace("__BUILD__", digest.hexdigest())
                          .replace("__PRECACHE__", repr(assets)))
        previous = Path(tmp) / "previous"
        if destination.exists():
            destination.rename(previous)
        try:
            stage.rename(destination)
        except OSError:
            if previous.exists():
                previous.rename(destination)
            raise
    print(f"{destination} ({(destination / 'surface.wasm').stat().st_size} Wasm bytes)")


def desktop():
    dest = REPO / "dist" / "desktop-blood"
    dest.mkdir(parents=True, exist_ok=True)
    output = dest / ("Poracode.exe" if os.name == "nt" else "Poracode")
    blood("build", "shell_desktop.main", "-o", str(output))
    print(f"{output} ({output.stat().st_size} bytes)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=["desktop", "web", "all"], default="all", nargs="?")
    args = parser.parse_args()
    if any(p.is_symlink() for p in ROOT.rglob("*")):
        raise SystemExit("A Blood checkout cannot contain symbolic links")
    with tempfile.TemporaryDirectory(prefix="poracode-blood-") as temp:
        os.environ.setdefault("BLOOD_DB", str(Path(temp) / "store"))
        os.environ.setdefault("BLOOD_JOBS", "3")
        os.environ.setdefault("BLOOD_THREADS", "3")
        if Path(os.environ["BLOOD_DB"]).resolve().is_relative_to(REPO):
            raise SystemExit("Set BLOOD_DB outside the repository")
        blood("pkg", "fetch")
        blood("load", ".")
        if args.target != "web":
            desktop()
        if args.target != "desktop":
            web()


if __name__ == "__main__":
    main()
