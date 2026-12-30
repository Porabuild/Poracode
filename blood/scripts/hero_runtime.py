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


# UPSTREAM(bloodheroui/web-frost-alpha): premultiply the panel tint in display space on a separate browser plane.
def web_frost_shader(src, replace):
    """Adapt only the browser's copy. Linux retains the shared frame layout."""
    src = replace(src, "    frame_ix: u32,", "    frame_ix: u32,\n    split_frost: u32,")
    marker = "    // A constant fill has no ramp to band; dither only where the shadow ramp is visible."
    return replace(src, marker, """    // A split canvas expects sRGB(straight) * alpha. Its sRGB target
    // encodes after blending, so invert the transfer on that product.
    // The black shadow contributes opacity but no tint. Include fractional
    // rounded and clip coverage once, even at the edge of an opaque panel.
    if (u.split_frost != 0u && (q.flags & 20u) == 20u && quad_col.a > 0.0005 &&
        quad_col.a * clip_cov < 1.0 && max_rad > 0.0 && f16x4(q.border).w > 0.0) {
        let c = clamp(quad_col.rgb / quad_col.a, vec3f(0.0), vec3f(1.0));
        let p = vec3f(txb_srgb_encode(c.r), txb_srgb_encode(c.g), txb_srgb_encode(c.b))
                * (quad_col.a * clip_cov);
        return vec4f(txb_srgb_decode(p.r), txb_srgb_decode(p.g), txb_srgb_decode(p.b), out_col.a);
    }
""" + marker)


def web_frost_plane(src, replace):
    # FrameUniforms is local to this WebGPU pass. Extend the private uniform
    # without changing Wasm frame bytes or copying a full-size intermediate
    # texture. Also punch out detached overlay drop shadows inside translucent
    # rounded frosted panels (matching CSS box-shadow) before drawing the tint.
    for old in ("allocate(STRIDE.uniforms, GPUBufferUsage.UNIFORM)", "new ArrayBuffer(STRIDE.uniforms)"):
        src = replace(src, old, old.replace("STRIDE.uniforms", "STRIDE.uniforms + 16"))
    src = replace(src, "    device.queue.writeBuffer(uniforms, 0, uniformBuf)\n", "")
    src = replace(src, """  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'quad_vs' },
    fragment: { module, entryPoint: 'quad_fs', targets: [{ format, blend: { color: over, alpha: over } }] },
  })""", """  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'quad_vs' },
    fragment: { module, entryPoint: 'quad_fs', targets: [{ format, blend: { color: over, alpha: over } }] },
  })
  const punch = { operation: 'add', srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' }
  const frostPunchPipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'quad_vs' },
    fragment: { module, entryPoint: 'vibrancy_fs', targets: [{ format, blend: { color: punch, alpha: punch } }] },
  })""")
    src = replace(src, "  let group = bind()", """  let group = bind()
  const bindPunch = () => device.createBindGroup({
    layout: frostPunchPipeline.getBindGroupLayout(0),
    entries: [
      { binding: BINDING.uniforms, resource: { buffer: uniforms } },
      { binding: BINDING.quads, resource: { buffer: storage } },
      { binding: BINDING.clips, resource: { buffer: clips } },
    ],
  })
  let punchGroup = bindPunch()""")
    src = replace(src, "    if (rebind) group = bind()", "    if (rebind) { group = bind(); punchGroup = bindPunch() }")
    src = replace(src, """    if (validQuads > 0) {
      if (part.direct) {
        device.queue.writeBuffer(storage, 0, frame.quads.buffer, frame.quads.byteOffset, validQuads * STRIDE.quad)
      } else {
        const totalBytes = validQuads * STRIDE.quad
        if (staging.byteLength < totalBytes) {
          let cap = Math.max(128 * STRIDE.quad, staging.byteLength)
          while (cap < totalBytes) cap *= 2
          staging = new Uint8Array(cap)
        }
        const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        const srcBytes = new Uint8Array(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        scatterQuadsByBand(data, quadCount, fbClipCount, field, pointerFocus, part, baseFirst, ovFirst, (slot, srcOff) => {
          staging.set(srcBytes.subarray(srcOff, srcOff + STRIDE.quad), slot * STRIDE.quad)
        })
        device.queue.writeBuffer(storage, 0, staging.buffer, 0, totalBytes)
      }
    }""", """    let frostPunchSlots = null
    const wantFrostPunch = !!(part.localFrost?.length)
    const isLocalFrostPunch = (d, off) => {
      const flags = d.getUint32(off + QUAD.flags, true)
      if (!(flags & QUAD_OVERLAY) || !(flags & QUAD_FROST)) return false
      if (d.getUint32(off + QUAD.kind, true) !== QUAD_KIND.rect) return false
      const r = decodeHalf(d.getUint16(off + QUAD.radii, true))
      const frostA = decodeHalf(d.getUint16(off + QUAD.border + 6, true))
      const fillA = decodeHalf(d.getUint16(off + QUAD.fill + 6, true))
      return r > 0 && frostA > 0 && fillA > 0 && fillA < 0.999
    }
    if (validQuads > 0) {
      if (part.direct) {
        device.queue.writeBuffer(storage, 0, frame.quads.buffer, frame.quads.byteOffset, validQuads * STRIDE.quad)
        if (wantFrostPunch) {
          const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, validQuads * STRIDE.quad)
          for (let slot = part.baseCount; slot < validQuads; slot++) {
            if (isLocalFrostPunch(data, slot * STRIDE.quad)) (frostPunchSlots ??= []).push(slot)
          }
        }
      } else {
        const totalBytes = validQuads * STRIDE.quad
        if (staging.byteLength < totalBytes) {
          let cap = Math.max(128 * STRIDE.quad, staging.byteLength)
          while (cap < totalBytes) cap *= 2
          staging = new Uint8Array(cap)
        }
        const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        const srcBytes = new Uint8Array(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        scatterQuadsByBand(data, quadCount, fbClipCount, field, pointerFocus, part, baseFirst, ovFirst, (slot, srcOff) => {
          staging.set(srcBytes.subarray(srcOff, srcOff + STRIDE.quad), slot * STRIDE.quad)
          if (wantFrostPunch && isLocalFrostPunch(data, srcOff)) (frostPunchSlots ??= []).push(slot)
        })
        if (frostPunchSlots && frostPunchSlots.length > 1) frostPunchSlots.sort((a, b) => a - b)
        device.queue.writeBuffer(storage, 0, staging.buffer, 0, totalBytes)
      }
    }""")
    src = replace(src,
                  "    return { part, baseFirst, ovFirst, strokePart, strokeBaseFirst, strokeOvFirst, triPart, triBaseFirst, triOvFirst }",
                  "    return { part, baseFirst, ovFirst, frostPunchSlots, strokePart, strokeBaseFirst, strokeOvFirst, triPart, triBaseFirst, triOvFirst }")
    src = replace(src,
                  "        const { part, baseFirst, ovFirst, strokePart, strokeBaseFirst, strokeOvFirst, triPart, triBaseFirst, triOvFirst } = prep",
                  "        const { part, baseFirst, ovFirst, frostPunchSlots, strokePart, strokeBaseFirst, strokeOvFirst, triPart, triBaseFirst, triOvFirst } = prep")
    src = replace(src, """        pass.setPipeline(pending.kind === 'quad' ? pipeline : pending.kind === 'tri' ? triPipeline : strokePipeline)
        pass.setBindGroup(0, pending.kind === 'quad' ? group : pending.kind === 'tri' ? triGroup : strokeGroup)""", """        pass.setPipeline(pending.kind === 'quad' ? pipeline : pending.kind === 'punch' ? frostPunchPipeline : pending.kind === 'tri' ? triPipeline : strokePipeline)
        pass.setBindGroup(0, pending.kind === 'quad' ? group : pending.kind === 'punch' ? punchGroup : pending.kind === 'tri' ? triGroup : strokeGroup)""")
    src = replace(src, """        const qn = bandCount(layer.qCounts, layer.qTotal, b)
        if (qn > 0) queue('quad', layer.qFirst ? layer.qFirst[b] : layer.qBase, qn)""", """        const qn = bandCount(layer.qCounts, layer.qTotal, b)
        if (qn > 0) {
          const qStart = layer.qFirst ? layer.qFirst[b] : layer.qBase
          const qPunch = layer.qPunch
          if (qPunch && qPunch.length) {
            let cur = qStart
            const qEnd = qStart + qn
            for (let i = 0; i < qPunch.length; i++) {
              const slot = qPunch[i]
              if (slot < qStart) continue
              if (slot >= qEnd) break
              if (slot > cur) queue('quad', cur, slot - cur)
              queue('punch', slot, 1)
              queue('quad', slot, 1)
              cur = slot + 1
            }
            if (cur < qEnd) queue('quad', cur, qEnd - cur)
          } else {
            queue('quad', qStart, qn)
          }
        }""")
    src = replace(src, "  return { prepare, encodeLayers, submitLayers, frost, destroy }", """  const publishFrame = splitFrost => {
    uniformU32[4] = splitFrost ? 1 : 0
    device.queue.writeBuffer(uniforms, 0, uniformBuf)
  }
  return { prepare, publishFrame, encodeLayers, submitLayers, frost, destroy }""")
    src = replace(src, "        const split = !!(wantSplit && activeOvGpu)", """        const split = !!(wantSplit && activeOvGpu)
        ovLayer.qPunch = split && showShapes ? frostPunchSlots : null
        passApi.publishFrame(split && showShapes && part.localFrost?.length)""")
    src = replace(src,
                  "function createQuadPainter(ctx, frame, data, fbClipCount, field, pointerFocus, scale) {",
                  "function createQuadPainter(ctx, frame, data, fbClipCount, field, pointerFocus, scale, splitFrost = false) {")
    src = replace(src,
                  "const drawQuad = qTotal ? createQuadPainter(target, frame, data, fbClipCount, field, pointerFocus, scale) : null",
                  "const drawQuad = qTotal ? createQuadPainter(target, frame, data, fbClipCount, field, pointerFocus, scale, !!(ovCtx && wantOverlay && !strength && part.localFrost?.length)) : null")
    return replace(src, """      } else if (!hasShadow) {
        ctx.fill()
      }""", """      } else if (!hasShadow) {
        if (splitFrost && (flags & QUAD_OVERLAY) && (flags & QUAD_FROST) && kind === QUAD_KIND.rect &&
            radii[0] > 0 && finiteNonNeg(half(p + QUAD.border + 6)) > 0) {
          const frostFillA = finiteNonNeg(half(p + QUAD.fill + 6))
          if (frostFillA > 0 && frostFillA < 0.999) {
            ctx.save()
            try {
              ctx.globalCompositeOperation = 'destination-out'
              ctx.fillStyle = '#000'
              ctx.fill()
            } finally {
              ctx.restore()
            }
          }
        }
        ctx.fill()
      }""")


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
    # UPSTREAM(bloodheroui/local-frost): carry rounded overlay materials through the ordinary quad validation pass.
    src = 'import { QUAD_FROST } from "./abi.js";\nimport { syncLocalFrost } from "./local-frost.js";\n' + src
    # Reuse the renderer's validated quad scan. No extra scan on idle frames,
    # no overlay allocation for pages without an elevated floating surface.
    src = replace(src, "  return scanBanded(quads, count, STRIDE.quad, (data, off) => readQuadFlags(data, off, clipCount, field, pointerFocus))",
                  """  let displayShadow = false, localFrost = null
  const part = scanBanded(quads, count, STRIDE.quad, (data, off) => {
    const flags = readQuadFlags(data, off, clipCount, field, pointerFocus)
    if (flags >= 0 && (flags & QUAD_OVERLAY) && (flags & QUAD_FROST) &&
        data.getUint32(off + QUAD.kind, true) === QUAD_KIND.rect) {
      const r = decodeHalf(data.getUint16(off + QUAD.radii, true))
      const a = decodeHalf(data.getUint16(off + QUAD.border + 6, true))
      if (r > 0 && a > 0) {
        const point = delta => data.getFloat32(off + QUAD.rect + delta, true)
        ;(localFrost ??= []).push({ x: point(0), y: point(4), w: point(8), h: point(12), r, a })
      }
    }
    if (!displayShadow && flags >= 0 && (flags & QUAD_OVERLAY) &&
        data.getUint32(off + QUAD.kind, true) === QUAD_KIND.rect &&
        decodeHalf(data.getUint16(off + QUAD.shadow, true)) > 0 &&
        decodeHalf(data.getUint16(off + QUAD.shadow + 6, true)) > 0) displayShadow = true
    return flags
  })
  part.displayShadow = displayShadow || !!localFrost
  part.localFrost = localFrost
  return part""")
    src = replace(src, "        const strength = !split && ovLayer.qTotal",
                  """        syncLocalFrost(overlay, split && showShapes ? part.localFrost : null)
        const strength = !split && ovLayer.qTotal""")
    src = replace(src, "      const baseRuns = baseInk ? scanRuns(frame.runs, false) : null",
                  """      syncLocalFrost(ovCtx.canvas, !strength && showShapes ? part.localFrost : null)
      const baseRuns = baseInk ? scanRuns(frame.runs, false) : null""")
    src = replace(src, "        if (destroyed) return\n        destroyed = true",
                  "        if (destroyed) return\n        syncLocalFrost(overlay, null)\n        destroyed = true")
    src = replace(src, "  return ['Canvas 2D', draw, () => {}]",
                  "  return ['Canvas 2D', draw, () => syncLocalFrost(ovCtx?.canvas, null)]")
    src = web_frost_plane(src, replace)
    # UPSTREAM(bloodheroui/paragraph-layout): render replaces the atlas and fallback paragraph painters together.
    # UPSTREAM(blood/web-tracking): the indexed text run carries spacing in the feature word above its band.
    src = replace(src, "    const band = banded ? (data.getUint32(p + RUN.clip + 4, true) & 0xff) : 0",
                  """    const styleBits = banded ? data.getUint32(p + RUN.clip + 4, true) : 0
    const band = styleBits & 0xff
    const tracking = (styleBits >>> 8) & 511
    const em = (tracking <= 256 ? tracking : 256 + 3 * (tracking - 256)) / 4096""")
    src = replace(src, "      size: (sizeMilli / 16) * runScale,",
                  """      size: (sizeMilli / 16) * runScale,
      tabularDigits: !!(styleBits & 0x20000),
      letterSpacing: em * (sizeMilli / 16) * runScale * (styleBits & 0x40000 ? -1 : 1),""")
    src = replace(src, "import { makeTextAtlas, paintLines }", "import { makeTextAtlas }")
    src = 'import { paintParagraph } from "./text.js";\nimport { faceStack } from "./themes.js";\n' + src
    src = replace(src, "paintLines(ink, r, tx, by, scale)", "paintParagraph(ink, r, tx, by, scale)")
    src = replace(src, "ink.fillText(text, tx, 0, w)", "paintParagraph(ink, r, tx, 0, scale)")
    src = replace(src, """ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))""",
                  """ink.font = (FACES[face] ?? FACES[0]).split(' ', 1)[0] + ' ' + size + 'px ' +
        faceStack(face === FACE.mono || face === FACE.tabularMono, face, r.tabularDigits)""")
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
            if (prevRuns[i].letterSpacing !== frame.runs[i].letterSpacing ||
                prevRuns[i].tabularDigits !== frame.runs[i].tabularDigits) {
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
    first = first.replace("    model: Model", '    model: ui_app.Model\n    outgoing: str = ""\n    device_patch: str = ""\n    edit_menu_outgoing: str = ""\n    metadata_cache_outgoing: str = ""')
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
    body=body.replace(step,"    ui_app.prepare_frame(mut s.model,mut s.surface.win)\n"+step)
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
