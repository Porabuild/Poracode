# Koralist

Variable-height list geometry and a keyed viewport for Blood 0.0.28, C and
WebAssembly. Apache-2.0. The portable core needs no capabilities, UI toolkit,
runtime service or global registry. Each list owns its own measurements.

## Blood

Add `Dep { name: "koralist" }` to a package in a workspace containing
`core`. The optional renderer is `koralist.ui` and uses Blood's `ui`.
The two package directories can also be fetched from the same Git tag.

```blood
let .Some(list) = koralist.List.new([48.0, 60.0, 160.0], 120.0) else { return }
list.follow_end(true)
let _ = list.edit(2, .Measure(212.0))
let _ = list.prepend([33.0, 44.0])
let frame = list.window(4)
let rows = list.rows(frame.start, frame.stop)
while rows.next() is .Some(row) {
    // Position relative to the viewport with row.top - frame.top.
    // Keep the content in your model and use row.key for identity.
}
```

- Heights are finite logical pixels from 1/64 through 1,048,576. The viewport
  may be zero. At most 4,194,304 rows are accepted. Multiples of 1/64 have
  exact binary sums across the full range. Use `.Remove` to collapse a row
  completely. A failed operation leaves the list unchanged.
- `window(overscan)` gives the half-open visible range `first..end` and mount
  range `start..stop`. `offset` is the distance into the first visible row.
  `row(index)` includes a monotonic identity that survives edits and rotations.
  Set `.Heading(true)` to enable sticky push-off from the next section.
  A header as tall as the viewport scrolls in the normal flow.
- `scroll(top)` clamps to the reachable range. `resize(height)` updates the
  viewport. `jump(index, align)` supports `.Start`, `.Center`, `.End` and
  `.Auto`. Auto keeps the target clear of a sticky header and leaves an
  oversized row in place if it fills the remaining viewport.
  `navigate(focus, key)` returns a new index for Up, Down, Home, End, PageUp or
  PageDown. Page keys step within a tall item until its edge is reached.
  The caller owns focus. `fling(pxPerSecond)` starts momentum and
  `tick(seconds)` returns whether to request another frame.
- `follow_end(true)` pins immediately. A manual scroll away suspends following
  until the reader returns. Insertions and measurements above the anchor
  preserve its local position. Removing the anchor reveals its successor.
  Call `edit(i, .Insert(h))` to insert before i or append at `len()`.
- `koralist.ui.viewport(mut v, key, list, width, overscan, send, draw)` emits
  scroll and keyboard actions. Its `draw` callback receives a keyed row and
  a flag for the pinned copy. Apply actions to the caller's model, then redraw.
  See [the headless scene](ui/viewport_tests.blood). Use bounded overscan.

## Index

[The prefix-sum index](core/index.blood) is an implicit-order AVL tree in a
flat arena. Each node stores subtree height, row count and section count.
[Rotations](core/balance.blood) update all three. This gives logarithmic rank,
offset and sticky lookup **and** logarithmic arbitrary insert and delete.
The Blood owner can grow its vector on insertion, with amortized constant
storage growth. Bulk construction takes O(n), space is O(peak rows), a batch
of k prepends takes O(k + log n) excluding vector reallocation, and mounting
v rows takes O(log n + v). [History pages](core/history.blood) reuse vacant
slots, form a balanced subtree, and join it to the old root. One anchor
lookup before and after the join preserves the original reading point.
The [range search](core/search.blood) shares the common path of both
viewport edges. The row iterator descends once, then visits the visible
interval in order. Parent boundaries resolve decimal summation differences.
A viewport query, remeasurement or jump never scans the list. Removed slots
go on a free list. The [motion controller](core/motion.blood) integrates drag
in seconds and never schedules a timer itself.

## Native and Wasm ABI v1

Run `sh build.sh "$out"` in this directory with an absolute external output
directory. See [abi.c](abi.c) for both generated headers, [abi.mjs](abi.mjs)
for the import-free module and [model.mjs](benchmarks/model.mjs) for JS calls.
Check `koralist_abi_version() == 1` before using a library. The native
runtime prefix is `koralist_rt`, so multiple static Blood libraries can link
together. Enter and leave each calling thread and inspect the trap code
immediately after a refused call. On Wasm run the constructors once, use
`blood_alloc(n, 16)`, refresh typed arrays after memory growth and release
every buffer with its original size; after any trapping export the Wasm
instance is retired, so discard and recreate it instead of calling `blood_free`.

All lengths count elements. Supply valid aligned spans, with mutable storage
exclusive for the call. A null pointer is valid only for a zero length.
The initialized slot array is opaque live state. Keep its capacity and
contents, never deserialize it or access it concurrently. Reinitialize from
heights after an ABI change. No pointer is retained by Blood.

| Entry after the koralist_ prefix              | Contract                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| slot_bytes                                    | Size of one slot, currently 48 bytes                                                                                         |
| init(heights, slots)                          | Required slots = n + 2. Reserve extra slots for inserts                                                                      |
| frame(slots, top, height, overscan, out)      | 11 doubles in order first, end, start, stop, top, offset, total, sticky index (-1 if absent), sticky y, sticky height, count |
| change(slots, op, i, value, top, height, pin) | 0 measure, 1 insert, 2 remove, 3 set heading (0 or 1). Pass pin=1 to follow the end. Returns corrected scroll offset         |
| prepend(slots, heights, top, height, pin)     | Insert an entire history page in display order. Reserve k extra slots for k new heights. Returns corrected scroll offset     |
| jump(slots, i, mode, top, height)             | 0 start, 1 center, 2 end, 3 auto. Returns target offset                                                                      |
| navigate(slots, focus, key, top, height, out) | 2 doubles, new focus and top. Keys 0–5 are Up, Down, Home, End, PageUp and PageDown                                          |
| step(slots, top, height, speed, seconds, out) | 2 doubles, new top and speed in pixels per second. Supply a positive time step until speed reaches zero                      |
| allocs                                        | Blood allocation counter for the calling thread                                                                              |

Short outputs return the required length without writing. Invalid input
returns 0 from init/frame/navigate/step and -1 from change/prepend/jump.
A short page arena leaves the list unchanged. The C/JS caller owns the
scroll offset and follow policy. Prepend is additive in ABI v1. A dynamically
loaded consumer targeting earlier builds can fall back to inserting the
page in reverse order with change.

## Reproduce

Use the pinned compiler, a C11 compiler, wasm-ld and Node 26. The differential
and timing tools import `@tanstack/react-virtual@3.15.3` with its React peers
from the development environment. The Blood packages and ABI test need no
Node dependencies. For a standalone comparison install the optional tools
with `npm install --no-save --package-lock=false @tanstack/react-virtual@3.15.3 react@19.3.1 react-dom@19.3.1` in a parent directory.

```sh
out=$(mktemp -d)
export BLOOD_DB="$out/store" BLOOD_CACHE_DIR="$out/cache" BLOOD_PKG_CACHE="$out/pkg"
sh build.sh "$out"
blood check
blood lint
blood test --guard core/list_tests.blood core/properties_tests.blood core/geometry_tests.blood ui
blood test --fuzz 256 -k 'edit tape'
node abi.mjs "$out"
node differential.mjs "$out"
node benchmarks/run.mjs "$out"
node benchmarks/history.mjs "$out"
```

The seeded tests use an independent dense array oracle. The tape campaign
runs in the VM because Blood runs guarded tests on the native engine. The
differential checks 2,988 ranges and 47,160 aligned jumps, including 1,200
edits, resizes and scrolls plus 24 multi-row history pages. Another 640 live `resizeItem` calls compare
scroll adjustments above the reader and at the pinned tail. It uses the actual single-lane Virtualizer,
a deterministic scroll element and no DOM measurement latency.

### Measurements

Apple M5 Pro, macOS arm64, Blood 0.0.25 release, Node 26.15.1.
Median / p95 nanoseconds per frame across 31 batches of 2,048 queries
after five warm-up batches, viewport 720, overscan 5. All three paths must
produce the same checksum. Includes the native and JS/Wasm calls, excludes
construction, rendering caller content and DOM updates.

|    Rows |        Native |          Wasm |   TanStack JS | Blood allocations per frame (native / Wasm) |
| ------: | ------------: | ------------: | ------------: | ------------------------------------------: |
|  10,000 | 155.3 / 176.3 | 176.5 / 211.6 | 767.6 / 833.3 |                                       0 / 0 |
| 100,000 | 187.0 / 224.6 | 223.3 / 255.3 | 777.6 / 818.0 |                                       0 / 0 |

Ten times as many rows took 1.20× native and 1.27× Wasm on this run. Timing
depends on CPU cache and machine load. The scripts measure Blood allocations
and V8 allocated bytes separately. V8 byte deltas include the harness and
estimate byte volume. The guarded UI test uses warmed scene
storage and a fixed-size row callback. A caller that allocates its own
content or grows that storage can allocate during rendering.

### Loading older messages

The [history benchmark](benchmarks/history.mjs) prepends 1,024 varying
heights to 100,000 rows. It alternates method order and checks the same
final scroll offset on each run. Both paths reuse caller-owned storage.
The numbers below are microseconds per page, median / p95 over 31 runs
after five warm-ups. The clock resolution on the native run is 1 µs.

| Operation                   |    Native |            Wasm | Blood allocations per page |
| --------------------------- | --------: | --------------: | -------------------------: |
| 1,024 individual insertions | 422 / 439 | 514.79 / 571.46 |                          0 |
| One prepend                 |     6 / 7 |   10.83 / 20.04 |                          0 |
