/**
 * UTF-8 stream boundary analysis for durable stream write-back.
 *
 * The supervisor decodes executor output bytes with a per-execution StringDecoder.
 * The decoder holds an incomplete trailing UTF-8 sequence (1-3 bytes) internally
 * until the missing continuation bytes arrive. Durable commits may only advance
 * the acknowledged byte high-water to a complete sequence boundary: bytes the
 * decoder has consumed but not yet resolved into emitted text must remain
 * unacknowledged so the executor retains and can retransmit them after restart.
 *
 * Empirically (see utf8StreamBoundary.test.ts), Node's StringDecoder holds every
 * structurally incomplete prefix purely by byte pattern: range constraints are
 * not applied while accumulating — `ed a0`, `e0 80`, and `f4 90` are all held
 * even though each violates the stricter UTF-8 continuation ranges, and the
 * out-of-range leads `c0`, `c1`, and `f5`-`f7` are held as well because they
 * match the two- and four-byte lead bit patterns. Only bytes matching no lead
 * pattern at all (`f8`-`ff`), stray continuation bytes, and ASCII resolve
 * immediately. The analysis here is therefore purely structural: a trailing
 * byte run is pending exactly when it is a lead-pattern byte followed by fewer
 * continuation bytes than the pattern requires.
 */

/** Bytes a single incomplete UTF-8 sequence can span: one lead plus three continuations. */
const MAX_SEQUENCE_BYTES = 4;

const isContinuation = (byte: number) => byte >= 0x80 && byte <= 0xbf;

/**
 * Continuation bytes a lead-pattern byte accumulates, or 0 when the byte is not
 * a lead pattern. Matches Node's structural hold behavior exactly: `c0`-`df`
 * accumulate one continuation, `e0`-`ef` two, `f0`-`f7` three — including the
 * out-of-range leads `c0`/`c1`/`f5`-`f7`, which complete into replacement
 * characters only once their full continuation count arrives.
 */
const requiredContinuations = (byte: number) => {
  if (byte >= 0xc0 && byte <= 0xdf) return 1;
  if (byte >= 0xe0 && byte <= 0xef) return 2;
  if (byte >= 0xf0 && byte <= 0xf7) return 3;
  return 0;
};

/**
 * Count how many trailing bytes of `tail` form an incomplete UTF-8 sequence the
 * decoder is still holding (0-3, never more: a sequence spans at most four
 * bytes, so the lead byte of a held sequence is always within reach of the
 * final three trailing positions).
 *
 * `tail` must carry at least the final four bytes of the stream prefix fed to
 * the decoder so far; pass exactly the rolling tail window. Bytes before the
 * window are irrelevant because earlier sequences already completed.
 */
export function utf8IncompleteTailBytes(tail: Uint8Array): number {
  let continuations = 0;
  while (
    continuations < MAX_SEQUENCE_BYTES - 1 &&
    continuations < tail.length &&
    isContinuation(tail[tail.length - 1 - continuations]!)
  )
    continuations++;
  const leadIndex = tail.length - 1 - continuations;
  if (leadIndex < 0) return 0;
  const need = requiredContinuations(tail[leadIndex]!);
  if (need === 0 || continuations >= need) return 0;
  return continuations + 1;
}

/**
 * Ephemeral scanner state for forward commit-boundary tracking. Never persisted:
 * on restart the high-water re-derives from the durable ledger and retransmitted
 * bytes, so this is purely in-memory bookkeeping while a stream is live.
 *
 * `needed` is how many continuation bytes the in-progress sequence still
 * accumulates; zero means the decoder is empty and the stream position is a
 * clean commit boundary.
 */
export interface Utf8ScanState {
  needed: number;
}

export const utf8ScanInitialState = (): Utf8ScanState => ({ needed: 0 });

/**
 * Forward-scan output bytes and report the last clean commit boundary found.
 *
 * A position is clean exactly when the decoder is empty after consuming it.
 * This is stronger than `utf8IncompleteTailBytes` reversal: interruption chains
 * (a lead byte flushing a previously held lead, e.g. a run of `c2` bytes) mean
 * the start of the decoder's current hold run is not necessarily clean, because
 * the byte that began the run may have arrived while an earlier sequence was
 * still held. Only forward scanning reproduces the true empty-decoder positions.
 *
 * `state` carries across frames within one execution. Returns the absolute byte
 * position after the last byte in this scan that left the decoder empty, or -1
 * when no position in this frame is clean; callers combine it with their
 * previously committed high-water. Positions are absolute raw-stream bytes
 * matching the executor wire cursors: `fromByte` is the absolute position of
 * `bytes[0]`.
 */
export function scanUtf8CommitHighWater(
  bytes: Uint8Array,
  fromByte: number,
  state: Utf8ScanState,
): number {
  let lastClean = -1;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    const position = fromByte + index + 1;
    if (state.needed > 0 && isContinuation(byte)) {
      state.needed--;
      if (state.needed === 0) lastClean = position;
      continue;
    }
    // Either the decoder was empty, or this non-continuation byte interrupts
    // the in-progress sequence: the held bytes flush as replacement characters
    // and the byte is then interpreted with an empty decoder.
    const need = requiredContinuations(byte);
    if (need === 0) {
      state.needed = 0;
      lastClean = position;
    } else {
      state.needed = need;
    }
  }
  return lastClean;
}
