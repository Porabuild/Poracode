# Relay HTTP streaming (protocol v3, additive)

Status: implemented 2026-09-12, now in Rust (`native/relay-server` and
`native/hostd/src/relay_client/http_stream.rs`). Tests are in
`native/relay-server/tests/relay_loopback.rs` and beside both modules.

## Why

Before streaming (in the former TypeScript relay), every relayed HTTP response was fully buffered on **both**
hops — the host read the entire origin body before sending one base64 `res`
frame, and the relay answered the visitor only after that frame arrived —
under a single whole-request deadline (`requestTimeoutMs`, default 60 s). Two
consequences: long-running responses (SSE-style endpoints, slow origins, large
downloads on constrained links) either exceeded the deadline or paid full
end-to-end latency before the visitor saw byte one, and a slow visitor could
not be isolated until the whole body was already in flight.

## Negotiated frames

Streaming is **capability-gated, additive within protocol v3** — no version
bump, per the compatibility discipline in `src/shared/remote/relayProtocol.ts`:

- The relay advertises `httpStreaming: true` in its `registered` reply. Older
  hosts strip the unknown field (their zod object schema is non-strict) and
  keep answering with the buffered single-`res` frame.
- A host that sees the capability answers a `req` with the streaming sequence
  instead of `res`:

| Frame       | Direction    | Meaning                                                                                                                            |
| ----------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `res-open`  | host → relay | Origin status + headers (+ `setCookies`) are ready; body slices follow. Sent exactly once per request.                             |
| `res-chunk` | host → relay | One base64 body slice, ≤ `RELAY_RES_CHUNK_BYTES` (256 KiB raw), within the control frame limit. The Rust host sends 16 KiB slices. |
| `res-end`   | host → relay | Body finished. `error` set ⇒ the body failed **after** headers were already delivered.                                             |

Ordering is the control socket's own: frames from one host arrive in send
order, so slices reassemble in order by construction.

**Buffered fallback** is not a degraded mode — it is the unchanged v3 path:
an older relay never advertises `httpStreaming` (so it never receives these
frames), and an older host never sends them. Gap: no Rust test runs an older
build against a newer one.

## Deadlines: idle-based while streaming

- **Before `res-open`** (headers not yet received): the whole-request
  deadline applies exactly as before — fire ⇒ pending entry dropped,
  visitor gets the deliberate 502 verdict ("Relay request timed out."),
  host gets `req-cancel`.
- **After `res-open`**: the deadline becomes an **idle deadline** — every
  `res-chunk` re-arms it on the relay. A slow-but-progressing response is never
  retired mid-stream; a stalled one unwinds within `requestTimeoutMs`. On the
  host, the upstream socket has a 30 s I/O timeout (`RELAY_FORWARD_IO_TIMEOUT`,
  `native/hostd/src/main.rs`).

## Cancellation

- Visitor disconnects mid-stream: the relay drops the pending entry and sends
  `req-cancel`; the host shuts down its upstream socket, so the origin sees it
  close.
- Relay idle deadline fires mid-stream: same unwind — response destroyed,
  entry dropped, `req-cancel` out, host aborts.
- Host's upstream I/O timeout: ends the origin request; the resulting error
  travels as `res-end { error }` once headers were sent (`req-error` before).

## Errors before vs. after headers

- **Before headers** (`req-error`, or the buffered-path verdicts): the visitor
  receives a real HTTP error — 502 with one of the deliberate transport
  verdict bodies, or 413 for over-limit frames.
- **After headers**: no status code can honestly describe a mid-body failure;
  the visitor connection is **shut down**, never answered with
  a fabricated status and never a clean `end`.

## Header and origin policy

The header rules are identical to the buffered path and applied at the same
places: the host strips `set-cookie` from the generic record (sent separately
via `setCookies`), and drops `content-encoding`/`content-length` (the body is
read decoded; framing is stale). The relay additionally strips
`content-length`/`transfer-encoding` from `res-open` headers — the streamed
body's framing belongs to the relay⇄visitor hop. Relay routing cookies are
stripped from requests as before; forward-origin dispatch and per-visitor
`clientId` admission (P1-8) apply unchanged to streaming requests.

## Bounded queues and slow-consumer backpressure

- **Host hop** (origin → control socket): each slice is a blocking write bounded
  by `WRITE_TIMEOUT`, so the host reads the upstream body only as fast as the
  control socket accepts it. A failed write closes the link. One control link
  streams at most 32 requests (`MAX_REQUESTS`).
- **Relay hop** (control socket → visitor): chunks wait in a per-request queue.
  If more than `RELAY_STREAM_MAX_BUFFERED_BYTES` (1 MiB) is queued, because the
  visitor stopped reading, the response is destroyed and the host work canceled:
  one stalled visitor never buffers without bound.

## Resource limits

Per-request: body total ≤ 64 MiB (host-enforced, aborted mid-stream with
`res-end { error }`), per-slice ≤ 256 KiB raw, idle deadline
≤ `requestTimeoutMs` re-armed per chunk. Per-relay: the admission caps
(16 pending per clientId, 256 global) count streaming requests for their
entire lifetime. The relay holds no body bytes beyond the per-request queue.

## Constrained-link testing (the 32 kbps class)

Gap: the TypeScript streaming suite for slow, stalled and stopped-reading cases
was deleted; the Rust tests cover chunked delivery, visitor disconnect and the
idle deadline. The network-shaping matrix (rtt1500ms-32kbps profile) remains
with the calibrated native-E2E harness
(`tests/native-e2e/constrainedNetwork.test.ts`).
