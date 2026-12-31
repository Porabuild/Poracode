# Strumdown

Streaming Markdown for Blood 0.0.28, C and WebAssembly. Apache-2.0. The
portable core has no capabilities. Blood's pure `md` and `html` packages (pinned by
`package.lock`) supply CommonMark and GFM tokenization, reference links
and the URL safety policy. Strumdown adds a flat typed document, chat math,
incomplete-token previews and incremental replacement ranges. Rendering is
in the optional `strumdown.ui` package.

## Blood

Include the core as `Dep { name: "strumdown" }` in the same workspace, or
reference the core path by Git tag. A UI consumer can include
`Dep { name: "strumdown.ui" }` as well.

```blood
let stream = strumdown.Stream.new()
let accepted = stream.push(b"# Notes\n\n**in progress")
let snapshot = stream.cursor()
let document = stream.document()
let update_from = snapshot.replace.to_u64()
for i in update_from..document.nodes().len() {
    let node = document.nodes()[i]
    // Read document.text(node) and document.aux(node).
}
let done = stream.push(b"**\n", true)
```

- `parse(text)` returns an optional Document. The default `.Chat` enables
  GFM and TeX delimiters. Pass `.Gfm` for GFM alone or `.CommonMark` for
  CommonMark 0.31.2. The streaming API uses chat mode.
- `Stream.push(bytes)` accepts splits inside UTF-8. Up to three incomplete
  bytes wait for the next chunk. `finish()` flushes and seals the stream.
  `clear()` starts an independent document and reuses capacity. Failed
  appends reject the whole chunk and retain the prior projection.
- Nodes are in preorder. Children occupy the next index through `end`
  exclusive. Jump directly to `end` for a sibling. The source range
  `from..to` identifies the enclosing block, in original UTF-8 bytes.
  Text and auxiliary byte ranges point into one decoded UTF-8 pool.
  A live tail borrows `stream.source()[from..to]` instead.
- Code text omits the fence and its final newline. Its auxiliary data
  is the info string. Inline and display math carry delimiter-free source,
  ready for a math-box callback. Both dollar and backslash forms are
  understood. A math code fence also becomes display math. Inline code
  and ordinary fenced code are opaque to math extraction. In ambiguous
  currency prose, a dollar inside a matched code span cannot close math
  outside it, even where an inline math plugin would consume the span.
- Links and images store their destination in text and title in aux.
  The label is the child subtree. Only `SAFE` links are actionable. The
  adapter never injects HTML, fetches images or opens a destination. Treat
  raw HTML as inert data. The embedding application decides which local or
  remote actions to allow.

## Streaming and limits

[The scanner](core/scanner.blood) inspects incoming bytes for completed
lines and unambiguous block boundaries. It holds ambiguous suffixes when
a later reference definition, list continuation or raw block can change
their interpretation. [The patcher](core/stream.blood) only changes nodes
from `cursor.replace` and bytes from `cursor.replace_text`. Synthetic
punctuation is confined to the provisional projection. The original source
always wins at EOF. Previously returned slices are borrowed only until the
next mutation.

Plain paragraphs extend in place while their appended bytes cannot
change Markdown syntax. Only added text enters the dirty byte range.
Unindented LF fences with a short header retain a single growing node.
An ordinary label such as `js` or `math` and its newly arrived body bytes
can be copied directly from the source into the caller's final buffers.
Long pipe tables retain completed rows and rebuild
only the header metadata and open row (up to 512 bytes each).
Other live suffixes up to 512 bytes are previewed immediately. For larger
open blocks a geometric checkpoint limits re-tokenization, with a
source-backed tail between checkpoints. Long unresolved blocks can briefly show new
plain text until the next checkpoint. A [deferred reference](core/deferred.blood)
keeps a provisional boundary at a blank line so the next heading, paragraph
or formula can still be formatted before EOF. No previous full snapshot is retained.
`cursor.scanned` counts bytes submitted to the block parser before synthetic
closers. `cursor.stable` is the committed source prefix.

| Budget              |   Limit |
| ------------------- | ------: |
| UTF-8 input         |   1 MiB |
| Decoded output pool |   8 MiB |
| Nodes               | 262,144 |
| Nesting             |      96 |
| Table columns       |   1,024 |

These bounds also cover repeated large reference targets and table padding.
A rejected document can be shown as literal text by the caller.

## Blood UI

Prepare a block once with `strumdown.ui.prepare(document, source, start,
width, theme, measure, size)`. Supply the host font measurement and the
sizes of custom code and math boxes. Retain the layout until its width,
content or theme changes. Cache each top-level block separately and discard
only blocks affected by a stream patch. `Layout.height` is the measurement
for an outer virtual list. The adapter has no list or math dependency.

Use [LiveLayout](ui/live.blood) for a changing block. Construct it with
`LiveLayout.new(start, width, theme)` and call `cache.update(stream, measure, size)`
after each successful push. Pass `cache.layout()` to the renderer or detach
the prepared layout with `LiveLayout.finish(move cache)`. Treat a false
result as invalidation. Recreate it for a new stream, font metrics, width
or theme. The cache keeps committed table rows and rewinds prose to its
last word. Long words split at UTF-8 boundaries every 256 bytes. For a live
fence it retains fallback text, adds the new bytes and asks the caller for
the latest box height. The caller owns code highlighting and math layout.
See [prefix and fallback tests](ui/live_tests.blood).

`strumdown.ui.block(mut v, key, layout, theme, follow, highlight, math)`
takes callbacks for a link index and code and math slots. Each slot contains
its document index, kind and available width. Return true after drawing or
false for the plain-text fallback. The host can resolve a link by index and
reject stale actions after a content revision. See [the headless example](ui/view_tests.blood).

## Native and Wasm ABI v1

Check `strumdown_abi_version() == 1`. See [abi.c](abi.c) for both generated
headers and [abi.mjs](abi.mjs) for the import-free module. Register each
native calling thread with `strumdown_rt_thread_enter` and leave it with
`strumdown_rt_thread_leave`. Read `strumdown_rt_last_trap_code` immediately
on refusal. Invoke Wasm constructors once and allocate aligned spans using
`blood_alloc(n, 16)`. Refresh typed arrays after memory growth. Call
`blood_free` with the original allocation size; after any Wasm trap,
discard and recreate the instance instead of calling `blood_free` or
re-entering exports.

`strumdown_parse(source, length, mode, nodes, count, pool, bytes)` takes mode
0 for chat, 1 for GFM and 2 for CommonMark. A zero result rejects invalid
input. Otherwise the high 32 bits are the required node count **plus one**,
and the low 32 bits are the required pool length. Query with zero-length
outputs. No writes occur when either output is short.

`strumdown_append(source, length, final, cursor, 1, nodes, count, pool, bytes)`
takes a growing source prefix and a zeroed cursor on the first call. Retain
all three outputs and the immutable source prefix. On growth, copy the old
contents and retry. A short output does not advance the cursor. Only the
reported output lengths are current. Old bytes past the new end are stale.
Do not serialize the cursor or share mutable state between concurrent calls.
All lengths count elements. A null pointer requires a zero length, and
mutable buffers require exclusive access. No pointers survive a call.

| Node kind                                                  | Value or payload                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| 1 paragraph, 2 heading, 3 quote                            | heading level in value                                           |
| 4 list, 5 item                                             | start or ordinal, flags for ordered, tight, task and checked     |
| 6 code block, 7 thematic break                             | code text and info string                                        |
| 8 table, 9 row, 10 cell                                    | column count or alignment (0 default, 1 left, 2 right, 3 center) |
| 11 text, 12 emphasis, 13 strong, 14 strike, 15 inline code | text on leaves                                                   |
| 16 link, 17 image, 18 line break                           | safe destination, title and child label, or break flags          |
| 19 inline math, 20 display math, 21 HTML                   | literal text                                                     |
| 22 tail                                                    | raw source, presentation hint in value                           |

The stable bit assignments are in [arena.blood](core/arena.blood).
`strumdown_node_bytes` and `strumdown_stream_bytes` expose the record strides.

## Reproduce

Use the pinned Blood compiler, a C11 compiler, wasm-ld and Node 26. The JS
comparisons use the installed development tools `streamdown-marked`
(alias of marked 18.4.2), `streamdown`, `remend`, `unified`, `remark-parse`,
`remark-gfm` and `remark-math-extended`. The two Blood packages and ABI
test have no dependency on these JS tools. For standalone verification,
install the development tools in a parent directory.

```sh
npm install --no-save --package-lock=false streamdown-marked@npm:marked@18.4.2 \
  streamdown@2.8.3 remend@1.5.2 unified@11.0.5 remark-parse@11.0.0 \
  remark-gfm@4.0.1 remark-math-extended@6.1.1 mdast-util-to-hast@13.2.1
```

```sh
out=$(mktemp -d)
export BLOOD_DB="$out/store" BLOOD_CACHE_DIR="$out/cache" BLOOD_PKG_CACHE="$out/pkg"
sh build.sh "$out"
blood check
blood lint
blood test --guard core/engine_tests.blood core/stream_tests.blood core/continuity_tests.blood ui
blood test --fuzz 256 -k 'Markdown tape'
node abi.mjs "$out"
node benchmarks/corpus.mjs "$out"
node differential.mjs "$out"
node benchmarks/run.mjs "$out"
```

The corpus step is required once for the differential and benchmark unless
the verified fixtures are already in the output directory. It downloads the [CommonMark 0.31.2 examples](https://spec.commonmark.org/0.31.2/spec.json)
and public [UltraChat assistant turns](https://huggingface.co/datasets/HuggingFaceH4/ultrachat_200k)
to the output directory and checks the content digests. The replay concatenates
assistant replies from the test split and takes exactly 51,200 UTF-8 bytes.
It contains prose, links, lists and code, without private chat data.

### Recorded results

Apple M5 Pro, macOS arm64, Blood 0.0.25 release, Node 26.15.1. The comparison
passed all 652 CommonMark examples against remark-parse, 21 GFM fixtures
against remark-gfm and Marked block types, 40 math cases and 161,626
streaming prefix checks. For code-span whitespace and missing GFM cells,
the oracle uses the rendered mdast-to-hast result. Replays use both exact
Unicode scalar boundaries (1 and 4) and byte boundaries (1, 4 and 256).
The test checks newly committed ranges and the entire final byte sequence.
A local mutation mapping strong spans to emphasis failed at example 378.
All times below are microseconds per parse or chunk.

| Workload    | Native median / p95 | Wasm median / p95 |                    JS median / p95 | Blood allocations per call, native / Wasm |
| ----------- | ------------------: | ----------------: | ---------------------------------: | ----------------------------------------: |
| Full 50 KiB |     40.833 / 42.958 | 157.083 / 179.375 |         Marked 823.458 / 1,067.125 |                                   39 / 39 |
| Same input  |                   — |                 — | remark-gfm 12,294.625 / 15,732.583 |                                         — |
| Warmed Wasm |                   — |   52.541 / 67.750 |                                  — |                                    — / 39 |
| 1 byte      |       0.042 / 1.042 |     0.083 / 1.791 |                  190.958 / 379.125 |                             3.977 / 3.977 |
| 4 bytes     |       0.042 / 1.000 |     0.083 / 1.709 |                  205.042 / 362.917 |                               4.08 / 4.08 |
| 256 bytes   |       0.792 / 2.583 |     1.292 / 4.834 |                  190.167 / 391.125 |                             10.81 / 10.81 |

Full parses use 101 samples after eight warm-ups. The warmed Wasm row
uses 101 additional samples after streaming and 256 further full parses.
Each streaming row measures one complete replay. Strumdown receives an
append-only UTF-8 prefix in already allocated input memory. The JS streaming comparison uses Streamdown
2.8.3's block splitter, including prefix decoding. The outputs have different
representations. Timing includes calls and excludes file I/O, allocation of
the caller's initial buffers and painting. Values near the timer resolution
are approximate. Parsing allocates. The guarded warmed UI replay does not.

### Active block cost

These guarded tests count work across complete byte-by-byte traces. The
parser owns the input and decoded text in the first case. UI numbers
include layout updates only. Host highlighting and text shaping are
caller costs.

| Trace                                                      |     Before | With incremental updates |
| ---------------------------------------------------------- | ---------: | -----------------------: |
| 4 KiB code fence, parser allocations                       |     12,309 |                       22 |
| 4 KiB UTF-8 code fence, cumulative layout allocation bytes | 10,321,440 |                   12,394 |
| 2,000 bytes after a pending reference, text measurements   |    800,298 |                    3,003 |
| 5,999 visible prose bytes, total dirty bytes               | 18,000,200 |                    5,999 |

The matching math fence used 23 parser allocations and 12,394 layout
bytes. For either fence the UI retains the longest seen prefix and can
hide a possible closing line without reallocating. The [core tests](core/continuity_tests.blood)
and [layout tests](ui/live_tests.blood) enforce growth limits.
