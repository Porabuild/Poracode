"""Consume the browser adapter shipped at the exact BloodHeroUI dependency commit."""
from functools import lru_cache
import hashlib
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
# The gallery adapter is Python build code outside the five hashed packages.
# Review its host/renderer transformations before accepting a new release.
ADAPTER_SHA256 = "5a0b0b009a5252c6834068da3af2641d0ce07ab570e06feea5ce588a0c277fbe"


def revision():
    pins = {}
    for entry in (ROOT / "package.lock").read_text().split("LockedDep {")[1:]:
        if 'url: "https://github.com/Porabuild/BloodHeroUI.git"' in entry:
            name = re.search(r'name: "([^"]+)"', entry)[1]
            pins[name] = re.search(r'commit: "([0-9a-f]{40})"', entry)[1]
    expected = {"hero", "hero.capture", "hero.core", "hero.scene", "hero.theme"}
    if set(pins) != expected or len(set(pins.values())) != 1:
        raise ValueError("All BloodHeroUI packages must use one release")
    return pins["hero"]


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
    raise FileNotFoundError(f"Missing BloodHeroUI source {commit} in {cache}/git. Run blood pkg fetch")


def read(cache, path):
    command, commit = source(cache)
    return subprocess.check_output([*command, "blob", f"{commit}:{path}"])


TRIANGLES_SHA256 = "ec76c0965d33ac980582898f38d323a0ed369a20169ecef074b321ffd8993bb1"


@lru_cache(maxsize=1)
# UPSTREAM(bloodheroui/gallery-runtime): adapter verifies the Python gallery sources outside the component package hashes.
def adapter(cache):
    raw = read(cache, "scripts/build_wasm.py")
    if hashlib.sha256(raw).hexdigest() != ADAPTER_SHA256:
        raise ValueError("BloodHeroUI Wasm adapter changed. Review the browser ABI before upgrading")
    module = {"__file__": str(ROOT / "scripts/build_wasm.py"), "__name__": "bloodhero_web"}
    # Verify both build inputs before execution. Never resolve a sibling
    # module by name from the caller's Python search path.
    triangles = read(cache, "scripts/wasm_triangles.py")
    if hashlib.sha256(triangles).hexdigest() != TRIANGLES_SHA256:
        raise ValueError("BloodHeroUI triangle adapter changed. Review it before upgrading")
    token = b"from wasm_triangles import adapt_triangles"
    if raw.count(token) != 1:
        raise ValueError("Unexpected triangle adapter import")
    support = {"__name__": "bloodhero_triangles"}
    exec(compile(triangles, "BloodHeroUI/scripts/wasm_triangles.py", "exec"), support)
    module["adapt_triangles"] = support["adapt_triangles"]
    exec(compile(raw.replace(token, b""), "BloodHeroUI/scripts/build_wasm.py", "exec"), module)
    return module


def notices(cache, stage):
    for name in ("NOTICE", "LICENSE"):
        (stage / f"BLOODHEROUI-{name}.txt").write_bytes(read(cache, name))


def assets(cache, stage):
    verify_frame(cache)
    notices(cache, stage)
    for name in ("atlas.js", "frost.js", "triangles.js"):
        (stage / name).write_bytes(read(cache, f"gallery/browser/{name}"))


# UPSTREAM(bloodheroui/canvas-scrim): render preserves the authored alpha on separate WebGPU and Canvas overlay planes.
def render(cache, src, replace):
    # Use the release's linear compositor, text atlas and Canvas 2D fallback.
    # Keep Poracode's configurable fonts and grapheme-aware wrapping.
    src = adapter(cache)["adapt_render"](src)
    # Modal and drawer washes carry the CSS alpha from the shared adapter.
    # A separate overlay plane is composited in display sRGB by the browser.
    src = replace(src, """          ctx.fillStyle = 'rgba(0,0,0,' + (1 - linToSrgbByte(1 - fillA)/255) + ')'""",
                  """          ctx.fillStyle = color(fill)""")
    # UPSTREAM(bloodheroui/canvas-scrim): also preserve authored display-space opacity for floating shadows without a modal.
    src = replace(src, "frame.controls.some(c => c.role === ROLE.textField && !c.overlay)",
                  "frame.modal || part.displayShadow || frame.controls.some(c => c.role === ROLE.textField && !c.overlay)")
    # Reuse the renderer's validated quad scan. No extra scan on idle frames,
    # no overlay allocation for pages without an elevated floating surface.
    src = replace(src, "  return scanBanded(quads, count, STRIDE.quad, (data, off) => readQuadFlags(data, off, clipCount, field, pointerFocus))",
                  """  let displayShadow = false
  const part = scanBanded(quads, count, STRIDE.quad, (data, off) => {
    const flags = readQuadFlags(data, off, clipCount, field, pointerFocus)
    if (!displayShadow && flags >= 0 && (flags & QUAD_OVERLAY) &&
        data.getUint32(off + QUAD.kind, true) === QUAD_KIND.rect &&
        decodeHalf(data.getUint16(off + QUAD.shadow, true)) > 0 &&
        decodeHalf(data.getUint16(off + QUAD.shadow + 6, true)) > 0) displayShadow = true
    return flags
  })
  part.displayShadow = displayShadow
  return part""")
    # UPSTREAM(bloodheroui/paragraph-layout): render replaces the atlas and fallback paragraph painters together.
    # UPSTREAM(blood/web-tracking): the indexed text run carries spacing in the feature word above its band.
    src = replace(src, "    const band = banded ? (data.getUint32(p + RUN.clip + 4, true) & 0xff) : 0",
                  """    const styleBits = banded ? data.getUint32(p + RUN.clip + 4, true) : 0
    const band = styleBits & 0xff
    const tracking = (styleBits >>> 8) & 511
    const em = (tracking <= 256 ? tracking : 256 + 3 * (tracking - 256)) / 4096""")
    src = replace(src, "      size: (sizeMilli / 16) * runScale,",
                  """      size: (sizeMilli / 16) * runScale,
      letterSpacing: em * (sizeMilli / 16) * runScale * (styleBits & 0x40000 ? -1 : 1),""")
    src = replace(src, "import { makeTextAtlas, paintLines }", "import { makeTextAtlas }")
    src = 'import { paintParagraph } from "./text.js";\nimport { faceStack } from "./themes.js";\n' + src
    src = replace(src, "paintLines(ink, r, tx, by, scale)", "paintParagraph(ink, r, tx, by, scale)")
    src = replace(src, "ink.fillText(text, tx, 0, w)", "paintParagraph(ink, r, tx, 0, scale)")
    src = replace(src, """ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))""",
                  """ink.font = (FACES[face] ?? FACES[0]).split(' ', 1)[0] + ' ' + size + 'px ' +
        faceStack(face === FACE.mono || face === FACE.tabularMono, face)""")
    # UPSTREAM(bloodheroui/paragraph-layout): render snaps centered control baselines to the CSS line box before device scaling.
    src = replace(src, """(r.trimCap && cap > 0) ? y + (h + cap) / 2 : y + (h + asc - desc) / 2""",
                  """r.trimCap ? y + h / 2 + Math.floor((asc - desc) / 2) : y + (h + asc - desc) / 2""")
    # UPSTREAM(bloodheroui/font-generation): render compares UI, code and terminal families before preparing the atlas.
    # The atlas tracks face indices. A local family change can keep those
    # indices (and every layout rectangle) unchanged.
    src = replace(src, "let overlayDirty = false, inkDirty = false",
                  "let overlayDirty = false, inkDirty = false, lastUI = '', lastMono = '', lastTerminal = ''")
    # UPSTREAM(bloodheroui/atlas-tracking): invalidate the retained atlas for a spacing-only change.
    return replace(src, "        text.prepare(",
                   """        if (lastUI !== faceStack(false) || lastMono !== faceStack(true) || lastTerminal !== faceStack(true,23)) {
          lastUI = faceStack(false)
          lastMono = faceStack(true)
          lastTerminal = faceStack(true,23)
          text.plan.invalidate()
        }
        // The current atlas cache key does not include tracking. Preserve
        // every existing comparison and invalidate on this extra style.
        const prevRuns = text.plan.previous
        if (mixed && prevRuns && prevRuns.length === frame.runs.length) {
          for (let i=0; i<prevRuns.length; i++) {
            if (prevRuns[i].letterSpacing !== frame.runs[i].letterSpacing) {
              text.plan.invalidate()
              break
            }
          }
        }
        text.prepare(""")


# UPSTREAM(bloodheroui/gallery-runtime): window removes the studio-only Wasm endpoints.
def window(cache, src, replace):
    # Preserve the release's module cache, frame sequence, memory checks
    # and field ABI. Remove the example-only model mutation endpoints.
    src = adapter(cache)["adapt_window"](src)
    a = src.index("    studio() {")
    b = src.index("    edit(now, id, command,", a)
    if "e.bloodhero_configure" not in src[a:b] or "e.bloodhero_studio" not in src[a:b]:
        raise ValueError("Unexpected gallery window ABI")
    src = replace(src, src[a:b], "")
    return src


# UPSTREAM(bloodheroui/gallery-runtime): host strips the tile runner, example mutations and gallery key binding.
def host(cache, src, replace):
    src = adapter(cache)["adapt_host"](src)
    a = src.index("let tileUi = null,")
    b = src.index("export async function start(opts = {})", a)
    if "export function paintTile" not in src[a:b]:
        raise ValueError("Unexpected gallery tile runner")
    src = replace(src, src[a:b], "")
    # Gallery-specific entry points and key bindings do not own Poracode's
    # theme, preferences or command palette.
    # The gallery also wires an off-screen example runner here. Exclude
    # the whole gallery lifecycle so a client can never open another model.
    first = "    teardown.studio = () => ui.studio()"
    last = "    if (opts.initial && !ui.configure(opts.initial)) throw Error('Unsupported gallery configuration')"
    a, b = src.index(first), src.index(last) + len(last)
    if a >= b or "teardown.captureBatch" not in src[a:b]:
        raise ValueError("Unexpected BloodHeroUI gallery entry points")
    src = replace(src, src[a:b], "")
    src = replace(src, "import { load, renderer, create2d }", "import { load, renderer }")
    src = replace(src, """    listen(window, 'keydown', e => {
      if ((e.ctrlKey || e.metaKey) && !e.isComposing && e.key.toLowerCase() === 'k') {
        if (opts?.globalHotkeys === false && !inSurface(document.activeElement)) return
        e.preventDefault()
        if (!e.repeat) send(ev.key, e.ctrlKey ? 8 : 1, 107)
      }
    })""", "")
    return replace(src, "14px BloodInter,system-ui,sans-serif", "14px Geist,system-ui,sans-serif")


FRAME_HASH = "509c8af8c86047a06373a1231163cb3f1b397befe678bf6d065e4b1b2baf31eb"
FRAME_PATH = ROOT / "packages/app_web/frame_generated.blood"


# UPSTREAM(blood/web-metrics): frame_source specializes the pinned step with the shared metrics.
def frame_source(raw):
    """Specialize the upstream ui.web frame adapter for the application model.

    ui.web 0.0.25 fixes the font to OutlineText in its public step API and
    keeps finish_step private. Use the same event / projection specialization
    as the matching HeroUI release, without a second layout or frame timer.
    """
    if hashlib.sha256(raw).hexdigest() != FRAME_HASH:
        raise ValueError("Review BloodHeroUI gallery/web.blood before upgrading")
    src = raw.decode("utf8")
    first = src[src.index("priv struct State {"):src.index("priv fn font_set_lines")]
    first = first.replace("    reduced: bool = false\n", "")
    first = first.replace("    model: Model", '    model: ui_app.Model\n    outgoing: str = ""\n    device_patch: str = ""')
    frame = src[src.index("priv fn web_has_active_modal_dialog"):src.index("/// Open an independent gallery surface")]
    if frame.count("InterText {}") != 1:
        raise ValueError("Expected a single scene step in the frame adapter")
    policy_start = src.index("/// Read focus RGB, preset index and appearance")
    policy = src[policy_start:src.index("@derive(std.Json)", policy_start)]
    if policy.count("@export(") != 2 or "bloodhero_interaction" not in policy:
        raise ValueError("Unexpected browser theme and interaction exports")
    body = (first + frame + policy).replace("<Msg>", "<ui_app.Msg>").replace("InterText {}", "s.model.metrics")
    step="    let frame_kind = s.surface.win.step("
    if body.count(step)!=1:
        raise ValueError("Missing or repeated browser scene step")
    body=body.replace(step,"    ui_app.advance_indicators(mut s.model.indicator_clock,mut s.surface.win)\n"+step)
    return """// Derived from Blood 0.0.25 tools/ui-preview/frame.blood. MIT, Copyright (c) 2026 Anomaly.
// BloodHeroUI gallery/web.blood, Copyright 2026 BloodHeroUI contributors, Apache-2.0.
// Generated by scripts/hero_runtime.py. Changes specialize the model and text measurement
// and omit gallery setup, capture and examples. Edit the generator instead.
namespace app_web

""" + body.rstrip() + "\n"


def verify_frame(cache, write=False):
    expected = frame_source(read(cache, "gallery/web.blood"))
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
