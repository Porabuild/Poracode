/**
 * Tracks, per terminal, how far host output has been observed and how far it
 * was actually streamed live to a client. A later baseline may re-answer
 * terminal queries (DA, CPR, OSC, …) only for the never-streamed suffix and
 * only while that suffix is fresh: older bytes were already shown to (or
 * replayed for) someone, and answering their embedded queries would be wrong.
 */
export const TERMINAL_UNSTREAMED_REPLY_WINDOW_MS = 5_000;
/**
 * Bound on tracked terminals. Entries are otherwise removed only on
 * thread-reset/thread-exited, so shells closed via retireLiveShell (which
 * emits neither) would grow the map for the host lifetime. Evicting the
 * least recently observed entry is safe: a missing entry only makes
 * {@link TerminalLiveDeliveryTracker.repliesFromCursor} return undefined
 * (legacy suppression — the baseline parses wholly suppressed), and a
 * re-created entry starts `deliveredThrough` at the observed `fromCursor`,
 * so it never re-answers bytes it has not seen as unstreamed output.
 */
export const MAX_TRACKED_TERMINALS = 1_024;

interface DeliveryEntry {
  generation: string;
  observedThrough: number;
  deliveredThrough: number;
  firstUnstreamedAt: number | null;
}

export class TerminalLiveDeliveryTracker {
  private readonly entries = new Map<string, DeliveryEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  observeOutput(
    terminalId: string,
    generation: string,
    fromCursor: number,
    toCursor: number,
    streamedLive: boolean,
  ): void {
    let entry = this.entries.get(terminalId);
    if (entry && entry.generation === generation) {
      // Keep the map in recency order: re-observe moves this terminal to the end.
      this.entries.delete(terminalId);
      this.entries.set(terminalId, entry);
    } else {
      entry = {
        generation,
        observedThrough: fromCursor,
        deliveredThrough: fromCursor,
        firstUnstreamedAt: null,
      };
      // Delete first so a replaced generation also lands at the end.
      this.entries.delete(terminalId);
      this.entries.set(terminalId, entry);
      while (this.entries.size > MAX_TRACKED_TERMINALS) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    if (fromCursor !== entry.observedThrough) {
      // Missed or reordered output (e.g. shed frames): its delivery is unknown, so never answer it.
      entry.observedThrough = Math.max(entry.observedThrough, toCursor);
      entry.deliveredThrough = entry.observedThrough;
      entry.firstUnstreamedAt = null;
      return;
    }
    entry.observedThrough = toCursor;
    if (streamedLive) {
      entry.deliveredThrough = toCursor;
      entry.firstUnstreamedAt = null;
    } else if (entry.firstUnstreamedAt === null && toCursor > entry.deliveredThrough) {
      // In-flight bytes already handed out in a baseline (markDelivered past
      // observedThrough) are not unstreamed and must not start the window.
      entry.firstUnstreamedAt = this.now();
    }
  }

  repliesFromCursor(
    terminalId: string,
    generation: string | null,
    fromCursor: number,
    toCursor: number,
  ): number | undefined {
    if (generation === null) return undefined;
    const entry = this.entries.get(terminalId);
    if (!entry || entry.generation !== generation) return undefined;
    const start = Math.max(fromCursor, entry.deliveredThrough);
    if (start >= toCursor) return undefined;
    // firstUnstreamedAt === null here means the bytes past deliveredThrough are still in flight to the host: fresh by definition.
    if (
      entry.firstUnstreamedAt !== null &&
      this.now() - entry.firstUnstreamedAt > TERMINAL_UNSTREAMED_REPLY_WINDOW_MS
    )
      return undefined;
    return start;
  }

  /**
   * Marks bytes through `throughCursor` as handed to a client (e.g. a
   * baseline carrying `repliesFromCursor`), so a later baseline does not
   * re-answer them. Deliberately leaves `observedThrough` alone: advancing
   * it on bytes never observed as output would defeat gap detection in
   * {@link observeOutput}.
   */
  markDelivered(terminalId: string, generation: string, throughCursor: number): void {
    const entry = this.entries.get(terminalId);
    if (!entry || entry.generation !== generation) return;
    entry.deliveredThrough = Math.max(entry.deliveredThrough, throughCursor);
    if (entry.deliveredThrough >= entry.observedThrough) entry.firstUnstreamedAt = null;
  }

  forget(terminalId: string): void {
    this.entries.delete(terminalId);
  }

  clear(): void {
    this.entries.clear();
  }
}
