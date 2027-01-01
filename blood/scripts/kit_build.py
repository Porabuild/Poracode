#!/usr/bin/env python3
"""Build a test-only client pair using the production UI and platform renderers.

The disposable workspace supplies the root model's fixture, two entry points
and a local browser port. No test route, bypass or alternate host is compiled
into the shipped app. Store binaries in the ignored kit output between runs.
"""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import build
import desktop_fonts

ROOT, REPO = build.ROOT, build.REPO
KIT = ROOT / "tests/kit"
DEST = REPO / "tmp/blood/kit"
BROWSER = ROOT / "packages/app_web/browser"


def inputs():
    yield ROOT/"scripts/artwork.mjs"
    yield ROOT/"scripts/file-icons.mjs"
    yield KIT/"file-icon-oracle.mjs"
    yield REPO/"src/renderer/components/common/fileIcons.ts"
    yield REPO/"node_modules/material-icon-theme/dist/material-icons.json"
    yield from sorted((REPO/"node_modules/material-icon-theme/icons").glob("*.svg"))
    yield REPO/"src/renderer/components/common/BrandIcons.tsx"
    yield from sorted((REPO/"src/renderer/components/providers").rglob("*Icon.tsx"))
    yield from sorted((REPO/"src/renderer/components/providers").glob("*/index.tsx"))
    yield from sorted((REPO/"src/renderer/components/providers").glob("*/manifest.ts"))
    for tree in (ROOT / "packages", ROOT / "libs", ROOT / "tests/live", KIT):
        for path in sorted(tree.rglob("*")):
            if path.is_symlink():
                raise RuntimeError(f"Unexpected symlink in {path}")
            if path.is_file() and (tree != KIT or path.relative_to(tree).parts[0] in ("web", "ui_app", "desktop")):
                yield path
    for name in ("scripts/desktop_fonts.py",
                 "package.lock", "workspace.blood", "scripts/kit_build.py", "scripts/build.py",
                 "scripts/hero_runtime.py", "scripts/web_controls.py", "scripts/blood-cc"):
        yield ROOT / name


def fingerprint(deep=False):
    digest = hashlib.sha256()
    for path in inputs():
        digest.update(path.relative_to(REPO).as_posix().encode())
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    if deep:
        digest.update((ROOT / "tests/deep_scenes.blood").read_bytes())
    return digest.hexdigest()


def bind_kit_fonts(root):
    """Bind the bundled Geist faces in the isolated kit capture and control-tree helpers."""
    shell = root / "packages/shell_desktop"
    controls = shell / "control_tree.blood"
    content = build.replace(controls.read_text(), "needs { ui.WindowHost, std.sys.Fs } fails",
                            "needs { ui.WindowHost, Installation, std.sys.Fs } fails")
    controls.write_text(build.replace(content, "    let requested:u16=0", """    let families=install_families(mut platform,model.appearance,install_dir()?)
    model.appearance_ui.faces=families.faces
    if families.faces!=BUNDLED_FACES {fail .Install}
    let requested=families.requested"""))
    capture = shell / "capture.blood"
    content = build.replace(capture.read_text(), "needs { ui.WindowHost, std.sys.Fs, std.sys.Env, std.sys.Process, std.sys.Stdio }",
                            "needs { ui.WindowHost, Installation, std.sys.Fs, std.sys.Env, std.sys.Process, std.sys.Stdio }")
    capture.write_text(build.replace(content, "        let options = poraui.capture.Options {", """        copy.appearance_ui.faces=BUNDLED_FACES
        let options = poraui.capture.Options {
            faces:capture_faces(install_dir()?)"""))


def fixture(root):
    for name in ("package.lock", "workspace.blood"):
        shutil.copyfile(ROOT / name, root / name)
    for name in ("packages", "libs", "tests/live"):
        shutil.copytree(ROOT / name, root / name)
    bind_kit_fonts(root)
    ui = root / "packages/ui_app"
    for src in (KIT / "ui_app").glob("*.blood"):
        shutil.copyfile(src, ui / ("kit_" + src.name))
    # Add the fixture dispatch at the root. All actual component render and
    # input paths, metrics, GPU code, semantic tree and retained frame stay intact.
    model = ui / "app_model.blood"
    source = build.replace(model.read_text(), "pub struct Model {", "pub struct Model {\n    pub kit:KitState=KitState {}")
    model.write_text(build.replace(source, "pub enum Msg {", "pub enum Msg {\n    Kit {action:KitAction}"))
    app = ui / "app.blood"
    marker = "        defer {if s.appearance_ui.faces!=0 {bind_families(mut v,s.appearance_ui.faces)}}"
    source = build.replace(app.read_text(), marker,
                           marker + "\n        if !s.kit.spec.scene.is_empty() {kit_draw(s,mut v);return}")
    source = build.replace(source, "        .Runtime(event)=>s.request_event(event,mut cmds)",
                           "        .Kit(action)=>s.kit_on(action,mut cmds)\n        .Runtime(event)=>s.request_event(event,mut cmds)")
    app.write_text(source)
    # The fixture has its own document, like any new view with a
    # multiline owner. Keep its dispatch out of the shipping application.
    docs=ui/"documents.blood"
    entry="pub fn Model.edit_document(mut s:Model,id:ui.Id,change:ui.FieldChange) -> bool {"
    docs.write_text(build.replace(docs.read_text(),entry,
        entry+"\n    if !s.kit.spec.scene.is_empty() {return s.kit_document(id,change)}"))
    shutil.copyfile(KIT / "desktop/main.blood", root / "packages/shell_desktop/kit_entry.blood")
    entry = root / "packages/shell_desktop/main.blood"
    launch = "        let status=launch() catch {"
    dispatch = '        if !std.os.args().contains("remote") || std.sys.Env.var("PORACODE_CAPTURE_SET").is_none() {return kit_main()}'
    entry.write_text(build.replace(entry.read_text(), launch, dispatch + "\n" + launch))
    shutil.copyfile(KIT / "web/kit.blood", root / "packages/app_web/kit.blood")


def web(stage):
    build.hero_runtime.assets(build.CACHE, stage)
    shutil.copyfile(DEST/"artwork.json",stage/"artwork.json")
    shutil.copyfile(DEST/"file-marks.pack",stage/"file-marks.pack")
    for file in BROWSER.iterdir():
        if file.suffix in (".js", ".css"):
            shutil.copyfile(file, stage / file.name)
    for name in ("abi.js", "editor.js", "host.js", "render.js", "trap.js", "window.js"):
        (stage / name).write_text(build.runtime(name))
    for font in ("Geist", "GeistMono"):
        name = f"{font}-Variable.woff2"
        shutil.copyfile(REPO / "src/renderer/fonts" / name, stage / name)
    (stage / "ui.wgsl").write_text(build.web_shader())
    (stage / "app.css").write_text((BROWSER / "theme-defaults.css").read_text() + (BROWSER / "app.css").read_text())
    transport = (BROWSER / "transport.js").read_text().split("export async function transport(", 1)[0]
    # The test port keeps the production bridge and local font measurement.
    # No release, host, speech or credential subsystem runs in this window.
    transport = 'import { applyTheme } from "./themes.js";\n' + transport[transport.index("const limit = "):]
    transport = build.replace(transport, "    configure(dark, seed) {", """    kit(spec, width) {
      return transfer(encoder.encode(JSON.stringify(spec)), (ptr, n) =>
        exports.poracode_kit(handle, width, ptr, n));
    },
    configure(dark, seed) {""")
    (stage / "transport.js").write_text(transport + (KIT / "web/transport.mjs").read_text())
    shutil.copyfile(KIT / "web/app.mjs", stage / "app.js")
    template = (BROWSER / "index.html").read_text().replace("./assets/__HASH__/", "./")
    template = "\n".join(line for line in template.splitlines()
                         if "icons/icon" not in line and "manifest.webmanifest" not in line and "__BOOT_COLOR__" not in line)
    (stage / "index.html").write_text(template)


def stage_deep(root):
    """Add the dispatcher only to the disposable private-pipe fixture."""
    source = ROOT / "tests/deep_scenes.blood"
    shell = root / "packages/shell_desktop"
    shutil.copyfile(source, shell / source.name)
    # Select a real conversation after the private client's first catalog.
    # The production window, event loop and paint paths stay in control.
    worker = shell / "worker.blood"
    content = build.replace(worker.read_text(), "    let ready_sent = false",
        '''    let ready_sent = false
    let chrome_case=std.sys.Env.var("VISUAL_CHROME") ?? ""
    let chrome_ready=false''')
    worker.write_text(build.replace(content, "            model.reconcile()", '''            model.reconcile()
            if !chrome_ready && !chrome_case.is_empty() && model.connection.phase==.Live &&
                model.connection.workspace.threads.find_index({ row => row.id=="smoke-fork-source" }) is .Some(index) {
                model.conversation(index)
                if model.sidebar==(chrome_case=="collapsed") {
                    let cmds=ui.Cmds.new<ui_app.Msg>()
                    ui.App.on(mut model,.Sidebar,mut cmds)
                }
                chrome_ready=true
                scene.invalidate()
                std.sys.Stdio.eprintln("visual-chrome-ready")
            }'''))
    session = shell / "session.blood"
    session.write_text(build.replace(session.read_text(), "return capture_set(model, bytes.to_str()?)?",
        '''let .Some(deep)=std.sys.Env.var("VISUAL_DEEP") else {fail .Install}
            prepare_deep(mut model,deep)?
            return capture_set(model, bytes.to_str()?)?'''))


def ensure(target="all", guard=False, *, deep=False):
    if deep and target!="native":
        raise ValueError("Deep scenes are desktop-only")
    DEST.mkdir(parents=True, exist_ok=True)
    tag = fingerprint(deep)
    native = DEST / ("deep" if deep else "native")
    wasm = DEST / "web/surface.wasm"
    stamp = DEST / "source.sha256"
    native_stamp = native.with_suffix(".sha256")
    if not guard and native.is_file():
        if target == "native" and native_stamp.is_file() and native_stamp.read_text() == tag:
            return
        if not deep and stamp.is_file() and stamp.read_text() == tag and wasm.is_file():
            return
    if not deep:
        stamp.unlink(missing_ok=True)
    if target in ("native", "all"):
        native_stamp.unlink(missing_ok=True)
    env = {**os.environ, "BLOOD_JOBS": "3", "BLOOD_THREADS": "3", "BLOOD_CC": str(ROOT / "scripts/blood-cc")}
    with tempfile.TemporaryDirectory(prefix="kit-input-", dir=DEST.parent) as temp, \
            tempfile.TemporaryDirectory(prefix="kit-db-") as db:
        root = Path(temp)
        store = Path(env.get("BLOOD_DB", db)).resolve()
        if store.is_relative_to(REPO):
            raise RuntimeError("The compiler database must be outside the checkout")
        env["BLOOD_DB"] = str(store.parent / (store.name + "-kit")) if "BLOOD_DB" in os.environ else db
        fixture(root)
        if deep:
            stage_deep(root)

        def blood(*args):
            subprocess.run(["blood", *args], env=env, cwd=root, check=True)

        blood("pkg", "fetch", "--offline", "--frozen")
        blood("load", ".", "--all-errors")
        blood("check", "--all-errors")
        if guard or target in ("native","web","all"):
            build.file_marks(DEST)
        if guard:
            shutil.copyfile(DEST/"file-marks.pack",root/"file-marks.pack")
            subprocess.run(["node",KIT/"file-icon-oracle.mjs",root/"file-marks.tsv"],cwd=REPO,check=True)
            blood("lint")
            blood("test", "--guard", "-k", "isolated kit")
        if target in ("native","web","all"):
            build.artwork(DEST)
        if target in ("native", "all"):
            desktop_fonts.stage(DEST)
            blood("build", "shell_desktop.main", "-o", str(native))
        if target in ("web", "all"):
            wasm.parent.mkdir(parents=True, exist_ok=True)
            blood("build", "app_web", "--emit", "cdylib", "--target", "wasm32-unknown-unknown", "-o", str(wasm))
            web(wasm.parent)
        if fingerprint(deep) != tag:
            raise RuntimeError("Kit sources changed during compilation")
        if target in ("native", "all"):
            native_stamp.write_text(tag)
        if target == "all":
            stamp.write_text(tag)


def ensure_pages(deep=False):
    """Use the same Retina capture and accessibility renderer for live scenes.

    The test executable can only attach using a private pipe. No host helpers
    or credentials are staged with it. Page data comes from the same sources
    as the regular desktop build.
    """
    ensure(target="native", deep=deep)
    build.usage_inventory.stage(REPO, DEST)
    build.public_content(DEST)
    build.provider_commands(DEST)
    shutil.copyfile(ROOT / "contracts/v3.schema", DEST / "contract.json")
    build.catalogs.export(DEST / "locales")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("all", "native", "web", "check"), default="all")
    parser.add_argument("--guard", action="store_true")
    args = parser.parse_args()
    ensure(args.target, args.guard)
