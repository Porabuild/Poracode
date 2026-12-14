# Terminal cursor encoding: phase 0 compatibility contract

This document records the behavior a future producer must match before it can
replace the current JavaScript terminal-output path. It does not change a wire
version or storage schema. The executable examples are in
[`tests/fixtures/terminal-cursor/conformance.json`](../../tests/fixtures/terminal-cursor/conformance.json).
The contract concerns terminal transcript cursors; the opaque, base64url catalog
pagination cursors in [`catalogReadContract.ts`](../../src/shared/remote/catalogReadContract.ts)
are a different protocol.

## Units and ranges

- A terminal instance starts with `outputLength = 0`. After a decoded string
  `data`, the supervisor adds **`data.length` UTF-16 code units**. This counts
  ASCII, BMP characters, NUL, control and escape characters, combining marks,
  variation selectors and ZWJ individually. A non-BMP scalar occupies two
  units. Graphemes, terminal cells, Unicode scalar values and UTF-8 bytes are
  not cursor units; no Unicode normalization is applied.
- A normal event covers the half-open absolute interval
  `[outputLength - data.length, outputLength)`. Adjacent output from the same
  instance has no gap or overlap. The counter is independent of retained-tail
  length; discarded leading content does not reset it. Wire cursor numbers are
  nonnegative safe integers, at most `9007199254740991`. Behavior after a live
  producer would exceed that limit is not specified; a replacement must not
  silently wrap or publish an unsafe cursor.
- A tagged live frame uses `fromCursor = max(0, toCursor - data.length)`.
  This clamp is a defensive implementation detail, not permission to send a
  shortened range: the remote schema rejects a frame unless
  `toCursor - fromCursor === data.length`. In particular, a nonempty payload
  whose end cursor is too small is invalid. The fixture records this edge.
- Cursors belong to a terminal generation. Clients may append a live range only
  in the same non-null generation, reconciling duplicate/overlapping portions
  by UTF-16 slicing and resynchronizing on gaps or generation changes.
  Persisted fallback has null generation and is replace-only, even relative to
  another null generation. Empty data advances no cursor.
- The wire schema accepts an empty live output frame with equal endpoints, but
  the shared cursor-machine message decoder rejects an empty `data` string.
  The fixture records both behaviors; it does not prescribe a new empty-frame
  policy. A v2 empty baseline completion is a separate message.

The supervisor counts its raw `onData` strings before OSC/title/status parsing
([`threadOutputPipeline.ts`](../../src/supervisor/runtime/threadOutputPipeline.ts));
shell output follows the same rule. Snapshots and wire validators use that
same coordinate system. The counter is a JS number, not a byte offset.

## UTF-8 stream boundary

The supervisor's terminal API receives **strings**, not raw PTY bytes. On the
inspected Node PTY paths, socket/pipe `setEncoding("utf8")` performs streaming
decoding upstream of that API. The Windows managed PTY also passes through a
broker that writes strings to stdout and a pipe decoded by the supervisor.
There is no single repository-owned byte decoder to call at the supervisor
boundary, and native PTY/platform processing can occur before it. The fixture
harness uses Node `StringDecoder("utf8")` as the compatibility reference for
the inspected Node stream-decoding boundary; it is not proof that every native
PTY supplies identical raw bytes or teardown behavior.

The following are compatibility requirements **derived from current Node/JS
behavior**, including edges not otherwise specified as a product policy:

- Keep one decoder state per byte stream. An incomplete multibyte sequence is
  held across writes, including empty writes, and contributes no cursor units
  until decoding emits text. Decoding the chunks independently is incompatible.
  At a normal decoder end, emit the result of `end()` and count it: an
  incomplete sequence can emit U+FFFD. Abrupt termination and native PTY exit
  ordering do not have a separately established cross-platform guarantee here.
- Malformed UTF-8 is decoded with replacement, not rejected or interpreted as
  UTF-16. Match Node's emitted code units and the timing across chunk boundaries;
  do not assume one U+FFFD per input byte or per malformed sequence. For
  example, `e2 82` followed by `41` emits U+FFFD then `A`; a completed
  `ed a0 80` emits three U+FFFD units. A truncated `ed a0` emits two at end.
  The fixture has invalid lead/continuation, overlong, surrogate-encoded,
  out-of-range, interrupted and incomplete examples. A UTF-8 BOM is retained
  as U+FEFF on this Node decoding path.
- Valid UTF-8 encodes Unicode scalar values, never a lone surrogate. An astral
  scalar becomes its high and low UTF-16 surrogate pair and advances two units
  together when emitted by this decoder. The string boundary nevertheless
  accepts arbitrary JS code units: separately emitted halves can join, and
  lone or reversed halves remain distinct units. The string fixtures test that
  independently of byte decoding. An implementation limited to Rust `String`
  cannot represent all such values; use a code-unit-preserving representation
  where these values are possible.
- UTF-16 slicing in the transcript buffer, retention, overlap reconciliation,
  and persisted fallback can cut between a high and low surrogate. Preserve
  the resulting lone half and count it as one unit. Do not repair, replace, or
  round the cursor to a scalar boundary. JSON stringification escapes isolated
  surrogates as `\uXXXX`, allowing JS JSON parsing to recover the code unit;
  UTF-8 encoding a standalone half directly instead produces replacement bytes.
  In particular, a broker's UTF-8 string write is a separate potentially lossy
  boundary; the fixtures do not assert that every transport preserves arbitrary
  lone halves end to end.

## Batching and durable scrollback

For successful, contiguous same-generation output, coalescing must preserve the
exact ordered concatenation of code units and the last absolute end cursor.
The IPC sender buffers per thread, flushes on an instance or column change,
before other events, on its timer, or at its size threshold; it concatenates
strings and uses the last event's `outputLength`. It does not itself verify
cursor continuity. Therefore matching range arithmetic depends on the producer
supplying contiguous events, not on batching repairing a gap. Batch boundaries
and timing are not part of the cursor.

The host persistence coalescer also separates generations. Within a generation
it can combine different widths, retaining absolute column spans when their
ranges are contiguous. If ranges are discontinuous it still joins the raw
strings but discards the batch geometry; a future producer must not use that as
a way to hide missing output. Its size accounting uses the UTF-8 byte length of
the **joined** pending string: separate high and low surrogate halves cost
three bytes each when encoded separately, but four bytes as a joined pair.
IPC batching's threshold is in JS units; persistence's is in UTF-8 bytes.
Overflow, retry, and recovery are separate from cursor arithmetic.

The [Rust writer](../../native/hostdb-writer/src/writer.rs) stores terminal
history in ordered UTF-16LE BLOB chunks of up to 8,192 code units. Each unit
occupies two bytes. A pair can span two chunks. A contiguous append converts
a legacy unchunked row. An append whose starting cursor differs from the stored
end replaces the retained window. A reset deletes both the history and the
thread’s byte offsets in one transaction. Replacement output waits for the
reset receipt, even if the new cursor happens to match the old end.

[Terminal recovery](../../native/hostdb-writer/src/writer/terminal_recovery.rs)
reads up to 200,000 units in one SQLite snapshot. It validates chunk lengths
and order and passes UTF-16LE bytes to the host so the first retained unit
can be a lone low surrogate. The supervisor receives the matching executor
byte offset only when the retained history and execution scope are present.
The host checks the executor identity before resuming. A missing offset
requires replay with a new generation.

A watch for an exited terminal uses the same reader after the host drains
pending output for that thread. A missing thread returns a watch miss. A
cleared thread or invalid end cursor gives an empty baseline at zero. A
shorter valid end limits the data to its final units. The starting cursor is
`toCursor - data.length`. Width changes and generation boundaries stay
within the retained window. A damaged chunk fails the read.

## Remote baseline chunks

Cursor-sync v2 divides a frozen baseline into ordered chunks with contiguous
UTF-16 ranges. Unlike general retention and storage slicing, the baseline
chunker keeps an existing high/low pair together; lone halves are allowed and
JSON-escaped. An empty baseline emits one empty completion chunk. Its budget is
for the encoded JSON envelope, not cursor units: the implementation reserves
overhead and counts each control unit and each lone surrogate as six bytes,
quotes/backslashes as two, other BMP units as one to three, and valid pairs as
four. A zero data budget yields one unsplit chunk; if even one scalar or lone
unit does not fit, the chunker emits it anyway to make progress. Chunk sizes
and boundaries are deterministic for the same inputs but are not necessarily
maximal. See [`terminalCursorSync.ts`](../../src/host/remote/server/terminalCursorSync.ts).

## Fixture format

`formatVersion` is `1`. All `units`, `dataUnits`, `tailUnits` and `headUnits`
fields are arrays of unsigned 16-bit integers, not Unicode scalar
arrays; this makes isolated surrogates portable even to a strict JSON parser.
Each `hex` is an even-length lowercase hex byte string, including `""` for an
empty chunk. Integers and cursors are JSON numbers within the safe range.

- `decodeCases` gives a starting absolute cursor, ordered byte chunks, expected
  decoded units and `toCursor` **after each write**, then the expected `end()`
  output and cursor. A nonzero start models earlier output outside the fixture.
- `stringCases` starts at an absolute cursor and feeds each `steps` units array
  to the string boundary. Optional `repeat` repeats the entire array; omitted
  means once. Each step gives its expected end cursor. `maxLength` and
  `tailUnits` describe the in-memory retained tail; `storageRows` asserts each
  persisted row's unit count and leading/trailing units in order. The test also
  compares the whole reconstructed transcript and fallback range.
- `baselineCases` supplies data units, initial cursor, byte budget, envelope
  overhead, and the exact ordered chunks and ranges. `rangeCases` asserts live
  frame tagging, whether the resulting frame passes the wire schema, and
  whether the cursor-machine message decoder accepts it; the undershooting
  example is deliberately invalid.
- `batchCase` gives ordered events with generation, width, units and end cursor,
  followed by expected IPC batches and expected durable append batches. These
  show how two coalescers can have different boundaries without changing text
  or cursors. The test additionally checks joined-string byte accounting.

The test uses the real buffer, IPC sender, persistence coalescer, SQLite
scrollback store, remote range builder, wire schema and baseline slicer. Its
test-only `StringDecoder` represents the upstream Node stream boundary; it does
not replace or modify production APIs. Existing host tests remain responsible
for lifecycle, retention limits, database migration and failure recovery.
