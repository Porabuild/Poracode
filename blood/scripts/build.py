#!/usr/bin/env python3
"""Build only the side-by-side client. Blood's store must live outside Git."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

import catalogs
import desktop_fonts
import hero_runtime
import web_controls
import usage_inventory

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


def web_shader():
    return (package("ui") / "linux/shaders.wgsl.inc").read_text()


def runtime(name):
    """Adapt only the browser host, keeping the pinned frame and editor ABI."""
    src = (package("ui.web") / "js" / name).read_text()
    if name == "render.js":
        src = hero_runtime.render(CACHE, src)
    if name == "editor.js":
        src = web_controls.editor(src, replace)
    if name == "window.js":
        src = web_controls.window(hero_runtime.window(CACHE, src), replace)
        src = 'import { bridge } from "./transport.js";\n' + src
        src = replace(src, "  return {\n    editMenu:", """  const portExports = { get memory() { return e.memory } }
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === 'function') portExports[k] = (...args) => callExport(() => v(...args))
  }
  return {
    editMenu:""")
        src = replace(src, "    get dead() { return dead },", """    port: bridge(portExports, handle, guard, (size) => {
      ensurePlane(planes.input, size)
      return planes.input.ptr
    }),
    get dead() { return dead },""")
    if name == "host.js":
        src = web_controls.host(hero_runtime.host(CACHE, src), replace)
        src = 'import { transport } from "./transport.js";\nimport { resolveFont, fontGeneration } from "./themes.js";\n' + src
        src = replace(src, "export async function start(opts = {}) {",
                      "export async function start(opts = {}) {\n  opts = { displayScrim: true, resolveFont, fontGeneration, ...opts }")
        src = replace(src, "  function teardown() {", "  let remote\n  function teardown() {\n    remote?.close()")
        # No-change frames reuse the rendering and accessible tree. The
        # transport must still drain due reads and pending input.
        src = replace(src, "      updateCursor(frame)\n      paintFieldInk(frame)\n      opts.onFrame", "      remote?.frame(frame)\n      updateCursor(frame)\n      paintFieldInk(frame)\n      opts.onFrame")
        # Fonts and storage can finish during async contract/catalog loading.
        # Apply their model changes immediately. The host's initial resize
        # paints them once the semantic synchronizer exists.
        src = replace(src, "    const hasTabIndex =",
                      "    remote = await transport(ui.port, () => { if (sync && !tornDown) send() }, opts)\n    const hasTabIndex =")

        # Resolve the module inside the versioned app bundle.
        src = replace(src, "compileSurfaceModule(opts?.wasmUrl ?? new URL('surface.wasm', import.meta.url).href)",
                      "compileSurfaceModule(new URL('surface.wasm', import.meta.url).href)")
    return src


def public_content(stage):
    document = json.loads((REPO / "website/public/changelog.json").read_text())
    document["current"] = json.loads((REPO / "package.json").read_text())["version"]
    (stage / "changelog.json").write_text(json.dumps(document, ensure_ascii=False, separators=(",", ":")))


def file_marks(stage):
    subprocess.run(["node", str(ROOT / "scripts/file-icons.mjs"), str(stage / "file-marks.pack")],
                   cwd=REPO, check=True)
    shutil.copyfile(REPO / "node_modules/material-icon-theme/LICENSE",
                    stage / "MATERIAL-ICON-THEME-LICENSE.txt")


def artwork(stage):
    subprocess.run(["node", str(ROOT / "scripts/artwork.mjs"), str(stage / "artwork.json")],
                   cwd=REPO, check=True)


def provider_commands(stage):
    subprocess.run(["node", str(ROOT / "scripts/provider-commands.mjs"),
                    str(stage / "provider-commands.json")], cwd=REPO, check=True)


def wasm_flags(dev=False):
    if dev:
        return ["--emit", "cdylib", "--target", "wasm32-unknown-unknown"]
    return ["--release", "--opt", "z", "--lto", "thin", "--emit", "cdylib", "--target", "wasm32-unknown-unknown"]


def desktop_flags(dev=False):
    if dev:
        return []
    flags = ["--release", "--opt", "3"]
    if sys.platform == "darwin" or (sys.platform == "linux" and shutil.which("ld.lld")):
        flags.extend(["--lto", "thin"])
    return flags


def web(dev=False):
    destination = REPO / "dist" / "web-blood"
    destination.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".web-blood-", dir=destination.parent) as tmp:
        stage = Path(tmp) / "web"
        stage.mkdir()
        hero_runtime.assets(CACHE, stage)
        artwork(stage)
        provider_commands(stage)
        file_marks(stage)
        subprocess.run(["node", str(ROOT / "scripts/speech.mjs"), str(stage)], cwd=REPO, check=True)
        public_content(stage)
        blood("build", "app_web", *wasm_flags(dev), "-o", str(stage / "surface.wasm"))
        # Camera frames and image files use a pure portable module on a
        # disposable worker. Only a decoded candidate crosses into the app.
        blood("build", "kodaqr", *wasm_flags(dev), "-o", str(stage / "kodaqr.wasm"))
        for name in ("abi.js", "editor.js", "host.js", "render.js", "trap.js", "window.js"):
            (stage / name).write_text(runtime(name))
        (stage / "ui.wgsl").write_text(web_shader())
        for license in ("BLOOD-LICENSE.txt", "LUCIDE-LICENSE.txt"):
            shutil.copyfile(ROOT / license, stage / license)
        shutil.copyfile(ROOT / "contracts/v3.schema", stage / "contract.json")
        for font in ("Geist", "GeistMono"):
            name = f"{font}-Variable.woff2"
            shutil.copyfile(REPO / "src/renderer/fonts" / name, stage / name)
        shutil.copyfile(REPO / "build/icon.png", stage / "icon.png")
        shutil.copyfile(REPO / "public/notification.mp3", stage / "notification.mp3")
        for asset in (ROOT / "packages/app_web/browser").iterdir():
            if asset.is_file():
                shutil.copyfile(asset, stage / asset.name)
        # Keep the startup palette in the existing hashed stylesheet. The manifest
        # and HTML use the same fallback before JS can choose a system theme.
        colors = stage / "theme-defaults.css"
        defaults = colors.read_text()
        startup = re.search(r"--content-background: (#[a-f0-9]{6});", defaults)[1]
        colors.unlink()
        style = stage / "app.css"
        style.write_text(defaults + style.read_text())
        for name in ("index.html", "manifest.webmanifest"):
            template = stage / name
            template.write_text(template.read_text().replace("__BOOT_COLOR__", startup))
        version = json.loads((REPO / "protocol/remote/v3/generated/inventory.json").read_text())["protocolVersion"]
        app = stage / "app.js"
        target = "extension" if os.environ.get("PORACODE_BUILD_TARGET") == "extension" else "web"
        source = replace(app.read_text(), "__TARGET__", target)
        app.write_text(replace(source, "__PROTOCOL_VERSION__", str(version)))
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


def desktop(dev=False):
    from desktop import registry, stage_helpers
    from speech_native import stage as stage_speech
    registry()
    dest = REPO / "dist" / "desktop-blood"
    dest.mkdir(parents=True, exist_ok=True)
    output = dest / ("Poracode.exe" if os.name == "nt" else "Poracode")
    blood("build", "shell_desktop.main", *desktop_flags(dev), "-o", str(output))
    desktop_fonts.stage(dest)
    stage_helpers(dest)
    stage_speech(dest)
    hero_runtime.notices(CACHE, dest)
    usage_inventory.stage(REPO, dest)
    artwork(dest)
    provider_commands(dest)
    file_marks(dest)
    public_content(dest)
    shutil.copyfile(REPO / "public/notification.mp3", dest / "notification.mp3")
    shutil.copyfile(ROOT / "LUCIDE-LICENSE.txt", dest / "LUCIDE-LICENSE.txt")
    shutil.copyfile(ROOT / "contracts/v3.schema", dest / "contract.json")
    catalogs.export(dest / "locales")
    print(f"{output} ({output.stat().st_size} bytes)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=["desktop", "web", "all"], default="all", nargs="?")
    parser.add_argument("--dev", action="store_true", help="Build unoptimized dev artifacts for faster local iteration")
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
            # UPSTREAM(blood/thinlto-cc-basename): wrap blood-cc under a *-clang basename so --lto thin accepts it.
            clang_wrapper = Path(temp) / "poracode-clang"
            clang_wrapper.write_text(f"#!/bin/sh\nexec {shlex.quote(str(ROOT / 'scripts/blood-cc'))} \"$@\"\n", encoding="utf-8")
            clang_wrapper.chmod(0o755)
            os.environ["BLOOD_CC"] = str(clang_wrapper)
        blood("pkg", "fetch")
        blood("load", ".")
        if args.target != "web":
            desktop(dev=args.dev)
        if args.target != "desktop":
            web(dev=args.dev)


if __name__ == "__main__":
    main()
