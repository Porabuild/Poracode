#!/usr/bin/env python3
"""Build only the side-by-side client. Blood's store must live outside Git."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import catalogs
import web_controls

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
        src = replace(src, "ink.fillText(text, tx, 0)", "paintParagraph(ink, r, tx, 0, scale)")
        src = 'import { faceStack } from "./themes.js";\n' + src
        src = replace(src, """ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))""",
                      """ink.font = (FACES[face] ?? FACES[0]).split(' ', 1)[0] + ' ' + size + 'px ' +
        faceStack(face === FACE.mono || face === FACE.tabularMono)""")
    if name == "window.js":
        src = web_controls.window(src, replace)
        src = 'import { bridge } from "./transport.js";\n' + src
        src = replace(src, "    get dead() { return dead },", """
    port: bridge(e, handle, guard, (size) => {
      ensurePlane(planes.input, size)
      return planes.input.ptr
    }),
    get dead() { return dead },""")
    if name == "host.js":
        src = web_controls.host(src, replace)
        src = 'import { transport } from "./transport.js";\n' + src
        src = replace(src, "  function teardown() {", "  let remote\n  function teardown() {\n    remote?.close()")
        src = replace(src, "      sync(frame, type === ev.down)", "      sync(frame, type === ev.down)\n      remote?.frame(frame)")
        # Locale fetch is asynchronous. Install input handlers and ResizeObserver
        # only after the model is ready so the first frame cannot race hydration.
        src = replace(src, "    const hasTabIndex =",
                      "    remote = await transport(ui.port, () => send(), opts)\n    const hasTabIndex =")

        boot = "if (typeof document !== 'undefined' && document.getElementById('surface')) {\n  start().catch(fail)\n}"
        src = replace(src, boot, "")
        src = replace(src, "load('surface.wasm')", "load(new URL('surface.wasm', import.meta.url))")
        src = replace(src, "if (input) b.syncEditor(c, frame)",
                      "if (input) { b.toggleAttribute('data-leading', c.leading); b.placeholder = c.name; b.syncEditor(c, frame) }")
    return src


def public_content(stage):
    document = json.loads((REPO / "website/public/changelog.json").read_text())
    document["current"] = json.loads((REPO / "package.json").read_text())["version"]
    (stage / "changelog.json").write_text(json.dumps(document, ensure_ascii=False, separators=(",", ":")))


def artwork(stage):
    subprocess.run(["node", str(ROOT / "scripts/artwork.mjs"), str(stage / "artwork.json")],
                   cwd=REPO, check=True)


def web():
    destination = REPO / "dist" / "web-blood"
    destination.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".web-blood-", dir=destination.parent) as tmp:
        stage = Path(tmp) / "web"
        stage.mkdir()
        artwork(stage)
        subprocess.run(["node", str(ROOT / "scripts/speech.mjs"), str(stage)], cwd=REPO, check=True)
        public_content(stage)
        blood("build", "app_web", "--emit", "cdylib", "--target", "wasm32-unknown-unknown",
              "-o", str(stage / "surface.wasm"))
        for name in ("abi.js", "editor.js", "host.js", "render.js", "trap.js", "window.js"):
            (stage / name).write_text(runtime(name))
        shutil.copyfile(package("ui") / "linux/shaders.wgsl.inc", stage / "ui.wgsl")
        for license in ("BLOOD-LICENSE.txt", "LUCIDE-LICENSE.txt"):
            shutil.copyfile(ROOT / license, stage / license)
        shutil.copyfile(ROOT / "contracts/v3.schema", stage / "contract.json")
        for font in ("Geist", "GeistMono"):
            name = f"{font}-Variable.woff2"
            shutil.copyfile(REPO / "src/renderer/fonts" / name, stage / name)
        shutil.copyfile(REPO / "build/icon.png", stage / "icon.png")
        for asset in (ROOT / "packages/app_web/browser").iterdir():
            if asset.is_file():
                shutil.copyfile(asset, stage / asset.name)
        version = json.loads((REPO / "protocol/remote/v3/generated/inventory.json").read_text())["protocolVersion"]
        app = stage / "app.js"
        target = "extension" if os.environ.get("PORACODE_BUILD_TARGET") == "extension" else "web"
        source = replace(app.read_text(), "__TARGET__", target)
        app.write_text(replace(source, "await start({ dark, link, appearance, system })",
                               f"await start({{ dark, link, appearance, system, version: {version} }})"))
        digest = hashlib.sha256()
        for asset in sorted(stage.iterdir()):
            digest.update(asset.name.encode())
            digest.update(hashlib.sha256(asset.read_bytes()).digest())
        summary = catalogs.export(stage / "locales")
        digest.update(json.dumps(summary, sort_keys=True).encode())
        worker = stage / "service-worker.js"
        key = digest.hexdigest()[:20]
        bundle = stage / "assets" / key
        bundle.mkdir(parents=True)
        (stage / "locales").rename(bundle / "locales")
        (stage / "icons").mkdir()
        (stage / "icon.png").rename(stage / "icons/icon.png")
        for file in list(stage.iterdir()):
            if file.is_file() and file.name not in ("index.html", "manifest.webmanifest", "service-worker.js"):
                file.rename(bundle / file.name)
        index = stage / "index.html"
        index.write_text(index.read_text().replace("__HASH__", key))
        assets = ["./" + p.relative_to(stage).as_posix() for p in sorted(stage.rglob("*")) if p.is_file() and p != worker
                  and p.name != "voice-worker.js" and not p.name.startswith("ort-wasm")]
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
    print(f"{destination} ({(destination / 'assets' / key / 'surface.wasm').stat().st_size} Wasm bytes)")


def desktop():
    from desktop import registry, stage_helpers
    registry()
    dest = REPO / "dist" / "desktop-blood"
    dest.mkdir(parents=True, exist_ok=True)
    output = dest / ("Poracode.exe" if os.name == "nt" else "Poracode")
    blood("build", "shell_desktop.main", "-o", str(output))
    stage_helpers(dest)
    artwork(dest)
    public_content(dest)
    shutil.copyfile(ROOT / "LUCIDE-LICENSE.txt", dest / "LUCIDE-LICENSE.txt")
    shutil.copyfile(ROOT / "contracts/v3.schema", dest / "contract.json")
    catalogs.export(dest / "locales")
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
        if os.name != "nt":
            os.environ["BLOOD_CC"] = str(ROOT / "scripts/blood-cc")
        blood("pkg", "fetch")
        blood("load", ".")
        if args.target != "web":
            desktop()
        if args.target != "desktop":
            web()


if __name__ == "__main__":
    main()
