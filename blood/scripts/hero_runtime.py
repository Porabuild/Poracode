"""Consume the reusable browser runtime shipped at the exact PoraUI dependency commit."""
from functools import lru_cache
import hashlib
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
# The browser runtime adapters are Python build code outside the five hashed
# Blood packages. Review their host/renderer transformations before upgrading.
RUNTIME_SHA256 = "6169586faca18abe77e0fcae9776bad05d2aca89bf6e48a538a59ad4dc6e55e8"
RENDER_SHA256 = "934aaffd233b6e03ec5f51d388f7e2282c809c28f340d0ccbf8e3d5a168efeaf"
TRIANGLES_SHA256 = "eb9b9ffab4ac8a18b2e723b02a22a2ce7b265bd62011c5799442443268f36290"
DEFAULT_FONT = "Geist,system-ui,sans-serif"


def revision():
    pins = {}
    for entry in (ROOT / "package.lock").read_text().split("LockedDep {")[1:]:
        if 'url: "https://github.com/Porabuild/PoraUI.git"' in entry:
            name = re.search(r'name: "([^"]+)"', entry)[1]
            pins[name] = re.search(r'commit: "([0-9a-f]{40})"', entry)[1]
    expected = {"poraui", "poraui.capture", "poraui.core", "poraui.scene", "poraui.theme"}
    if set(pins) != expected or len(set(pins.values())) != 1:
        raise ValueError("All PoraUI packages must use one release")
    return pins["poraui"]


@lru_cache(maxsize=1)
def source(cache):
    # blood pkg fetch keeps the full repository next to the unpacked packages.
    # No extra network request, checkout, or dependency on a sibling worktree.
    commit = revision()
    for repo in (cache / "git").glob("*.git"):
        command = ["git", "--no-replace-objects", f"--git-dir={repo}", "cat-file"]
        result = subprocess.run([*command, "-e", f"{commit}^{{commit}}"], stderr=subprocess.DEVNULL)
        if result.returncode == 0:
            return command, commit
    raise FileNotFoundError(f"Missing PoraUI source {commit} in {cache}/git. Run blood pkg fetch")


def read(cache, path):
    command, commit = source(cache)
    return subprocess.check_output([*command, "blob", f"{commit}:{path}"])


@lru_cache(maxsize=1)
def adapter(cache):
    # Verify all three reusable runtime inputs before execution. Never resolve
    # sibling modules by name from the caller's Python search path.
    triangles = read(cache, "bindings/blood/scripts/wasm_triangles.py")
    if hashlib.sha256(triangles).hexdigest() != TRIANGLES_SHA256:
        raise ValueError("PoraUI triangle adapter changed. Review it before upgrading")
    render_raw = read(cache, "bindings/blood/scripts/wasm_render.py")
    if hashlib.sha256(render_raw).hexdigest() != RENDER_SHA256:
        raise ValueError("PoraUI render adapter changed. Review the browser ABI before upgrading")
    runtime_raw = read(cache, "bindings/blood/scripts/wasm_runtime.py")
    if hashlib.sha256(runtime_raw).hexdigest() != RUNTIME_SHA256:
        raise ValueError("PoraUI Wasm runtime changed. Review the browser ABI before upgrading")
    tri_token = b"from wasm_triangles import adapt_triangles"
    if render_raw.count(tri_token) != 1:
        raise ValueError("Unexpected triangle adapter import")
    render_token = b"from wasm_render import adapt_render, replace"
    if runtime_raw.count(render_token) != 1:
        raise ValueError("Unexpected render adapter import")
    tri_mod = {"__name__": "poraui_triangles"}
    exec(compile(triangles, "PoraUI/bindings/blood/scripts/wasm_triangles.py", "exec"), tri_mod)
    render_mod = {"__name__": "poraui_render", "adapt_triangles": tri_mod["adapt_triangles"]}
    exec(
        compile(render_raw.replace(tri_token, b""), "PoraUI/bindings/blood/scripts/wasm_render.py", "exec"),
        render_mod,
    )
    runtime_mod = {
        "__file__": str(ROOT / "scripts/wasm_runtime.py"),
        "__name__": "poraui_runtime",
        "adapt_render": render_mod["adapt_render"],
        "replace": render_mod["replace"],
    }
    exec(
        compile(runtime_raw.replace(render_token, b""), "PoraUI/bindings/blood/scripts/wasm_runtime.py", "exec"),
        runtime_mod,
    )
    return runtime_mod


def notices(cache, stage):
    for name in ("NOTICE", "LICENSE"):
        (stage / f"PORAUI-{name}.txt").write_bytes(read(cache, name))


def assets(cache, stage):
    verify_frame(cache)
    notices(cache, stage)
    for name in ("atlas.js", "frost.js", "triangles.js"):
        (stage / name).write_bytes(read(cache, f"bindings/blood/gallery/browser/{name}"))


def render(cache, src):
    return adapter(cache)["adapt_render"](src, default_font=DEFAULT_FONT)


def window(cache, src):
    return adapter(cache)["adapt_window"](src)


def host(cache, src):
    return adapter(cache)["adapt_host"](src, default_font=DEFAULT_FONT)


FRAME_HASH = "38d83a83c876baa1f7d00072d64d85bf5f961f7d8bd37fc8e6102943da4ee896"
FRAME_PATH = ROOT / "packages/app_web/frame_generated.blood"


# UPSTREAM(blood/web-metrics): frame_source specializes the pinned step with the shared metrics.
def frame_source(raw):
    """Specialize the upstream ui.web frame adapter for the application model.

    ui.web 0.0.30 fixes the font to OutlineText in its public step API and
    keeps finish_step private. Use the same event / projection specialization
    as the matching PoraUI release, without a second layout or frame timer.
    """
    if hashlib.sha256(raw).hexdigest() != FRAME_HASH:
        raise ValueError("Review PoraUI bindings/blood/gallery/web.blood before upgrading")
    src = raw.decode("utf8")
    first = src[src.index("priv struct State {"):src.index("priv fn font_set_lines")]
    first = first.replace("    reduced: bool = false\n", "")
    first = first.replace("    model: Model", '    model: ui_app.Model\n    outgoing: str = ""\n    device_patch: str = ""\n    edit_menu_outgoing: str = ""\n    metadata_cache_outgoing: str = ""')
    frame = src[src.index("priv fn web_has_active_modal_dialog"):src.index("/// Open an independent gallery surface")]
    if frame.count("InterText {}") != 1:
        raise ValueError("Expected a single scene step in the frame adapter")
    policy_start = src.index("/// Read focus RGB, preset index and appearance")
    policy = src[policy_start:src.index("@derive(std.Json)", policy_start)]
    if policy.count("@export(") != 2 or "poraui_interaction" not in policy:
        raise ValueError("Unexpected browser theme and interaction exports")
    body = (first + frame + policy).replace("<Msg>", "<ui_app.Msg>").replace("InterText {}", "s.model.metrics")
    step="    let frame_kind = s.surface.win.step("
    if body.count(step)!=1:
        raise ValueError("Missing or repeated browser scene step")
    body=body.replace(step,"    ui_app.prepare_frame(mut s.model,mut s.surface.win)\n"+step)
    return """// Derived from Blood 0.0.30 tools/ui-preview/frame.blood. MIT, Copyright (c) 2026 Anomaly.
// PoraUI bindings/blood/gallery/web.blood, Copyright 2026 PoraUI contributors, Apache-2.0.
// Generated by scripts/hero_runtime.py. Changes specialize the model and text measurement
// and omit gallery setup, capture and examples. Edit the generator instead.
namespace app_web

""" + body.rstrip() + "\n"


def verify_frame(cache, write=False):
    expected = frame_source(read(cache, "bindings/blood/gallery/web.blood"))
    if write:
        FRAME_PATH.write_text(expected)
    elif not FRAME_PATH.is_file() or FRAME_PATH.read_text() != expected:
        raise ValueError("Run python3 blood/scripts/hero_runtime.py --write")


if __name__ == "__main__":
    import argparse
    import build

    parser = argparse.ArgumentParser(description="Check the pinned Wasm frame adapter")
    parser.add_argument("--write", action="store_true")
    verify_frame(build.CACHE, parser.parse_args().write)
