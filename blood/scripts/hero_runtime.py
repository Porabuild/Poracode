"""Consume the browser adapter shipped at the exact BloodHeroUI dependency commit."""
from functools import lru_cache
import hashlib
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
# The gallery adapter is Python build code outside the five hashed packages.
# Review its host/renderer transformations before accepting a new release.
ADAPTER_SHA256 = "860703cdabe22a632efca2011c75fca941f494bf6b19fd1237b260784d715e3a"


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


@lru_cache(maxsize=1)
def adapter(cache):
    raw = read(cache, "scripts/build_wasm.py")
    if hashlib.sha256(raw).hexdigest() != ADAPTER_SHA256:
        raise ValueError("BloodHeroUI Wasm adapter changed. Review the browser ABI before upgrading")
    module = {"__file__": str(ROOT / "scripts/build_wasm.py"), "__name__": "bloodhero_web"}
    exec(compile(raw, "BloodHeroUI/scripts/build_wasm.py", "exec"), module)
    return module


def notices(cache, stage):
    for name in ("NOTICE", "LICENSE"):
        (stage / f"BLOODHEROUI-{name}.txt").write_bytes(read(cache, name))


def assets(cache, stage):
    notices(cache, stage)
    for name in ("atlas.js", "frost.js"):
        (stage / name).write_bytes(read(cache, f"gallery/browser/{name}"))


def render(cache, src, replace):
    # Use the release's linear compositor, text atlas and Canvas 2D fallback.
    # Keep Poracode's configurable fonts and grapheme-aware wrapping.
    src = adapter(cache)["adapt_render"](src)
    src = replace(src, "import { makeTextAtlas, paintLines }", "import { makeTextAtlas }")
    src = 'import { paintParagraph } from "./text.js";\nimport { faceStack } from "./themes.js";\n' + src
    src = replace(src, "paintLines(ink, r, tx, cy, scale)", "paintParagraph(ink, r, tx, cy, scale)")
    src = replace(src, "ink.fillText(text, tx, 0, w)", "paintParagraph(ink, r, tx, 0, scale)")
    src = replace(src, """ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))""",
                  """ink.font = (FACES[face] ?? FACES[0]).split(' ', 1)[0] + ' ' + size + 'px ' +
        faceStack(face === FACE.mono || face === FACE.tabularMono)""")
    # The atlas tracks face indices. A local family change can keep those
    # indices (and every layout rectangle) unchanged.
    src = replace(src, "let overlayDirty = false, inkDirty = false",
                  "let overlayDirty = false, inkDirty = false, lastUI = '', lastMono = ''")
    return replace(src, "        passApi.text.prepare(",
                   """        if (lastUI !== faceStack(false) || lastMono !== faceStack(true)) {
          lastUI = faceStack(false)
          lastMono = faceStack(true)
          passApi.text.plan.invalidate()
        }
        passApi.text.prepare(""")


def host(cache, src, replace):
    src = adapter(cache)["adapt_host"](src)
    # Gallery-specific entry points and key bindings do not own Poracode's
    # theme, preferences or command palette.
    src = replace(src, """    teardown.studio = () => ui.studio()
    teardown.configure = options => {
      if (tornDown || ui.dead || !ui.configure(options)) return false
      return !!send()
    }
    if (opts.initial && !ui.configure(opts.initial)) throw Error('Unsupported gallery configuration')""", "")
    src = replace(src, """    listen(window, 'keydown', e => {
      if ((e.ctrlKey || e.metaKey) && !e.isComposing && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (!e.repeat) send(ev.key, e.ctrlKey ? 8 : 1, 107)
      }
    })""", "")
    return replace(src, "14px BloodInter,system-ui,sans-serif", "14px Geist,system-ui,sans-serif")
