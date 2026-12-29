#!/usr/bin/env python3
"""Exercise all local HeroUI proposals together on a disposable pinned archive."""
from pathlib import Path
import os
import runpy
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
import build
import hero_runtime


def exercise(root, store):
    env = dict(os.environ, BLOOD_DB=str(store / "db"), BLOOD_THREADS="3", BLOOD_JOBS="3",
               RAYON_NUM_THREADS="2", PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1")
    if store.is_relative_to(build.REPO):
        raise ValueError("Choose a temporary directory outside the checkout for the compiler store")

    def run(*cmd):
        subprocess.run(cmd, check=True, cwd=root, env=env)

    command, ref = hero_runtime.source(build.CACHE)
    source = HERE / "bloodheroui"
    with tempfile.TemporaryFile() as archive:
        subprocess.run([*command[:-1], "archive", ref], stdout=archive, check=True)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-"], cwd=root, stdin=archive, check=True)
    if any(p.is_symlink() for p in root.rglob("*")):
        raise ValueError("Unexpected symlink in the upstream archive")

    # The catalog adds paths that rely on the smooth quadratic compiler.
    def order(p):
        return 16.5 if p.name.startswith("018-") else int(p.name[:3])

    patches = sorted(source.glob("*.patch"), key=order)
    for proposal in patches:
        run("git", "apply", "--whitespace=error", proposal)
    print(f"Applied {len(patches)} proposals to {ref}", flush=True)

    for note in source.glob("*-repro.blood"):
        name = note.stem.replace("-", "_") + "_tests.blood"
        shutil.copyfile(note, root / "packages/components" / name)
    for case in ("atlas-repro.mjs", "atlas-tracking.mjs"):
        run("node", source / case, root)

    # Check the browser adapter with both stock and tracking-aware runs.
    scripts = root / "scripts"
    sys.path.insert(0, str(scripts))
    adapter = runpy.run_path(str(scripts / "build_wasm.py"))
    shader = adapter["web_frost_shader"](
        (build.package("ui") / "linux/shaders.wgsl.inc").read_text(), adapter["replace"]
    )
    if shader != build.web_shader():
        raise ValueError("Upstream overlay alpha transform diverged from the production shader")
    web = root / "pkg/ui/web/js"
    shutil.copytree(build.package("ui.web") / "js", web)
    for patched in (False, True):
        if patched:
            run("git", "apply", "--whitespace=error", HERE / "blood/017-web-tracking.patch")
            run("node", HERE / "blood/web-tracking.mjs", web)
        render = adapter["adapt_render"]((web / "render.js").read_text())
        if any(s not in render for s in ("displayScrim", "cssFont", "part.displayShadow",
                                         "passApi.publishFrame(split && showShapes && part.localFrost?.length)",
                                         "paintLines(ink, r, tx, 0, scale)")):
            raise ValueError("Combined adapter lost a required transformation")
        (root / "render.mjs").write_text(render)
        run("node", "--check", "render.mjs")

    run(sys.executable, "scripts/sync_lucide.py")
    run(sys.executable, "scripts/sync_lucide.py", "--check")
    run("blood", "pkg", "fetch", "--offline", "--frozen")
    run("blood", "load", ".", "--all-errors")
    run("blood", "check", "--all-errors")
    run("blood", "lint")
    run("blood", "test", "--guard", "-k", "proposal", "-k", "Lucide", "-k", "vector icons",
        "-k", "raster", "-k", "button", "-k", "modal", "-k", "dialog", "-k", "popover",
        "-k", "text area", "-k", "switch")


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    with tempfile.TemporaryDirectory(prefix="hero-proposals-") as home, \
            tempfile.TemporaryDirectory(prefix="hero-compiler-") as compiler:
        exercise(Path(home).resolve(), Path(compiler).resolve())
