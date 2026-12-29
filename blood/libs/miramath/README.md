# Miramath

A portable TeX math-list parser and two-dimensional typesetter for Blood
0.0.25. It returns positioned glyphs, horizontal rules, line segments and
cubic Béziers. There is no DOM, file access, font loading or network access
in the core. The Blood UI adapter is a separate package.

## Blood

Add `Dep { name: "miramath" }` to a consumer of the core. Include
`miramath.ui` only when drawing into a Blood view. Each package can also be
referenced by its path at the same Git tag.

```blood
let formula = miramath.Formula.new()
if formula.layout(r"\sum_{k=1}^n \frac{x_k}{\sqrt{k}}", true) {
    let box = formula.metrics()
    let baseline = box.h
    for cmd in formula.commands() {
        // Replay in em units with a single scale for positions and strokes.
    }
}
```

Reuse one Formula per independently changing expression. The default is
inline math. Passing true selects display math. The first call or a larger
high-water mark can grow scratch and output vectors. `commands()` and
`nodes()` borrow those vectors until the next layout. `layout` returns false
on transport or size rejection and leaves the previous layout available.
Syntactically invalid TeX produces a visible error layout. See
[the core tests](core/layout_tests.blood).

`miramath.ui.equation(mut v, key, formula, accessibleLabel, theme)` draws a
prepared formula in a fixed-size stack. The text group owns accessibility.
`paths` replays scalable paths on an existing canvas. Set `Theme.em` in
points, `color` for inherited ink, `baseline` for your host's text baseline
and `first_face` to the first user face when supplying the KaTeX fonts.
The default uses built-in fallback faces. For matching glyphs, register
the faces in the order below. Font files are not included.

## Engine

The [lexer](core/lexer.blood) reads borrowed UTF-8. [The parser](core/parser.blood)
uses a bounded recursive descent with iterative sibling lists. Groups carry
a local style. The layout functions place children at group closure, then
[the display pass](core/display.blood) accumulates baseline translations
into a flat command array. All coordinates, including curve control points,
are absolute in that array. The source math list uses indices with zero for
a missing child. Each node has a first child and next sibling.

- Fractions, binomials, optional root indices, paired scripts, prime marks,
  named operators, sums, products and integrals with explicit or automatic
  limits. Display, text, script and scriptscript sizes affect the geometry.
- Matrix, pmatrix, bmatrix, Bmatrix, vmatrix, Vmatrix, smallmatrix, array,
  cases, aligned, align and gathered groups. Delimiters, accents, overlines,
  underlines, font variants, text, spacing and literal color changes.
- The parser accepts 16,384 UTF-8 bytes, 48 nested argument levels, 64
  columns and 256 rows per array. A control word is at most 23 bytes.
  It never executes a definition or opens a link. Unsupported commands are
  shown in error ink. Malformed input and attempts at macro definition use
  whole-source fallback. The command vocabulary is fixed. Array rules, row options, arbitrary
  CSS colors, HTML extensions and font discovery are outside this API.

## ABI v1

Check `miramath_abi_version() == 1`. See [abi.c](abi.c) for both generated
headers and [abi.mjs](abi.mjs) for the import-free module. Register the
calling native thread with `miramath_rt_thread_enter` and pair it with
`miramath_rt_thread_leave`. Read `miramath_rt_last_trap_code` on that same
thread after a refusal. On Wasm run the module constructors once, use
`blood_alloc(n, 16)`, refresh typed arrays after memory growth and free
each block with its original byte size.

1. Supply a validated byte count to `miramath_capacity`. Allocate that many
   nodes using `miramath_node_bytes`. The workspace can be reused.
2. Call `miramath_layout(source, length, display, scratch, slots, out, count)`
   with a zero-length output to query the command count. A short command
   buffer stays untouched. Scratch is overwritten. A zero result rejects
   malformed UTF-8, an invalid display bit, oversized input or short scratch.
3. Allocate enough records using `miramath_command_bytes` and repeat, or reuse
   a sufficiently large output for a single-pass layout. All lengths are
   element counts. Supply aligned, mutually disjoint mutable buffers.
   No pointer survives the call. Null is valid only for a zero length.

Command zero is the metrics header. Its `w`, `h`, `u` hold width, ascent and
descent. `face` gives the root node index and `rgba` the used node count
including the null slot. `code` is 0 for success, 1 for whole-source error
and 2 for unsupported commands. The origin is top left. The baseline is y =
ascent, and y increases downwards. Zero color inherits the host ink. Other
colors use RRGGBBAA. All measurements are in em.

| Kind    | Fields                                                                      |
| ------- | --------------------------------------------------------------------------- |
| 1 glyph | code point, face, (x, y) baseline, em scale, w advance, h ascent, u descent |
| 2 rule  | (x, y) top left, w width, h thickness                                       |
| 3 line  | (x, y) to (w, h), em stroke width                                           |
| 4 cubic | (x, y), controls (u, v) and (s, t), end (w, h), em stroke width             |

Face IDs 0 through 15 follow KaTeX's Main-Regular, Math-Italic, AMS-Regular,
Caligraphic-Regular, Main-Bold, Main-Italic, Fraktur-Regular,
SansSerif-Regular, Typewriter-Regular, Size1-Regular through Size4-Regular,
Math-BoldItalic, Script-Regular and Main-BoldItalic. The [generator](benchmarks/generate.mjs)
extracts 1,797 numeric metrics and 881 symbol and control entries from the
installed KaTeX 0.19.1. The generated data carries the [KaTeX MIT notice](KATEX-LICENSE).
The rest of the library is Apache-2.0.

## Reproduce

Use the pinned Blood toolchain, C11, wasm-ld and Node 26. The comparison
also needs `katex@0.19.1`, `pngjs@7.0.0`, `playwright@1.66.0` and its Chromium executable. Only
the development scripts import these packages. The browser runs offline.
For a standalone comparison, install the development packages in a parent
directory with `npm install --no-save --package-lock=false katex@0.19.1 pngjs@7.0.0 playwright@1.66.0` and run `npx playwright install chromium` there.

```sh
out=$(mktemp -d)
export BLOOD_DB="$out/store" BLOOD_CACHE_DIR="$out/cache" BLOOD_PKG_CACHE="$out/pkg"
sh build.sh "$out"
blood check
blood lint
blood test --guard core/layout_tests.blood ui
blood test --fuzz 150 -k 'formula tape'
node benchmarks/generate.mjs --check
node abi.mjs "$out"
node differential.mjs "$out"
node benchmarks/run.mjs "$out"
```

### Measurement protocol

The [corpus](benchmarks/equations.tex) covers algebra, calculus, probability,
linear algebra, machine learning, computing and physics. The differential
compares nesting of fractions, roots, scripts, arrays and accents. Chromium
measures base widths and CSS struts at 100 px per em with the installed KaTeX
fonts. It also draws the Wasm commands to a canvas at 40 px per em and
compares the four outermost edges of the rasterized ink, relative to a
common baseline. These measurements do not establish pixel identity inside
the outline. Error cases use the nonthrowing KaTeX renderer.

The timing loop runs three warm-up passes and 17 measured passes per target.
Native and Wasm return the same total command count. Native receives UTF-8,
Wasm includes UTF-8 encoding, and the JS reference renders an HTML and MathML
string. Blood allocation counts exclude caller buffers. V8 byte deltas
include the harness. Run on a quiet machine for stable results.

### Recorded results

Apple M5 Pro, macOS arm64, Blood 0.0.25 release and Node 26.15.1. All 237
distinct equations ran in both display and inline mode. The comparison
also checks the rendered letters and digits, including Greek, separately
from the structure. All 17 malformed cases reproduced error fallback.

| Per equation |    Median |       p95 | Blood allocations |
| ------------ | --------: | --------: | ----------------: |
| Native C ABI |  0.625 µs |  1.208 µs |                 0 |
| Wasm ABI     |  1.125 µs |  2.375 µs |                 0 |
| KaTeX 0.19.1 | 27.125 µs | 68.375 µs |               n/a |

| Absolute difference, em        |   Median |      p95 |  Maximum |
| ------------------------------ | -------: | -------: | -------: |
| Width                          | 0.001023 | 0.014261 | 0.079930 |
| Ascent                         | 0.000046 | 0.000190 | 0.001223 |
| Descent                        | 0.000005 | 0.000540 | 0.008400 |
| Largest raster edge difference |        0 |    0.025 |     0.15 |

A local mutation moved the fraction axis from 0.25 to 2.5 em. It failed
the raster gate with a p95 edge error of 2.225 em. The two native link
modes and Wasm produced identical bytes on the integration example.
