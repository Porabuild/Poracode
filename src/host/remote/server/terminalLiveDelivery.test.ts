import { describe, expect, it } from "vitest";
import {
  MAX_TRACKED_TERMINALS,
  TERMINAL_UNSTREAMED_REPLY_WINDOW_MS,
  TerminalLiveDeliveryTracker,
} from "./terminalLiveDelivery";

describe("TerminalLiveDeliveryTracker", () => {
  it("answers fresh unstreamed output from its first cursor", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(0);
  });

  it("answers only the unstreamed suffix after a streamed chunk", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, true);
    // Everything up to the streamed chunk is already delivered.
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBeUndefined();
    tracker.observeOutput("t1", "gen", 10, 15, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 15)).toBe(10);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBeUndefined();
  });

  it("expires unstreamed replies after the window (injected clock)", () => {
    let now = 1_000;
    const tracker = new TerminalLiveDeliveryTracker(() => now);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    now += TERMINAL_UNSTREAMED_REPLY_WINDOW_MS;
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(0);
    now += 1;
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBeUndefined();
  });

  it("refuses generation mismatches and null generations", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    expect(tracker.repliesFromCursor("t1", "other", 0, 10)).toBeUndefined();
    expect(tracker.repliesFromCursor("t1", null, 0, 10)).toBeUndefined();
    expect(tracker.repliesFromCursor("missing", "gen", 0, 10)).toBeUndefined();
  });

  it("never answers bytes up to a gap in observed output", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    // Gap: fromCursor 20 does not continue observedThrough 10 (shed frames).
    tracker.observeOutput("t1", "gen", 20, 30, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 30)).toBeUndefined();
    expect(tracker.repliesFromCursor("t1", "gen", 0, 20)).toBeUndefined();
  });

  it("treats in-flight snapshot bytes past deliveredThrough as fresh", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, true);
    // Snapshot extends beyond observedThrough with no unstreamed entry yet:
    // those bytes are still in flight to the host, fresh by definition.
    expect(tracker.repliesFromCursor("t1", "gen", 0, 25)).toBe(10);
  });

  it("marks a handed-out baseline delivered so it is not re-answered", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(0);
    tracker.markDelivered("t1", "gen", 10);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBeUndefined();
  });

  it("does not start the reply window for in-flight bytes a baseline already covered", () => {
    let now = 1_000;
    const tracker = new TerminalLiveDeliveryTracker(() => now);
    tracker.observeOutput("t1", "gen", 0, 10, true);
    // A baseline through 20 was handed out before the host observed 10..20.
    tracker.markDelivered("t1", "gen", 20);
    tracker.observeOutput("t1", "gen", 10, 20, false);
    now += TERMINAL_UNSTREAMED_REPLY_WINDOW_MS + 1;
    tracker.observeOutput("t1", "gen", 20, 25, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 25)).toBe(20);
  });

  it("keeps the unstreamed suffix after a partial markDelivered", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    tracker.markDelivered("t1", "gen", 4);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(4);
    // A later mark never moves deliveredThrough backwards.
    tracker.markDelivered("t1", "gen", 2);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(4);
  });

  it("ignores markDelivered for other generations and missing terminals", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    tracker.markDelivered("t1", "other", 10);
    tracker.markDelivered("missing", "gen", 10);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBe(0);
  });

  it("does not advance observedThrough in markDelivered, so gap detection still works", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    // A baseline may extend past observed output (in-flight bytes); marking
    // it delivered must not pretend output up to 25 was observed contiguously.
    tracker.markDelivered("t1", "gen", 25);
    tracker.observeOutput("t1", "gen", 25, 30, false);
    expect(tracker.repliesFromCursor("t1", "gen", 0, 30)).toBeUndefined();
  });

  it("evicts the least recently observed terminal beyond the cap and keeps re-observed ones", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    for (let index = 0; index < MAX_TRACKED_TERMINALS; index += 1) {
      tracker.observeOutput(`t-${index}`, "gen", 0, 10, false);
    }
    // One more distinct terminal evicts the least recently observed (t-0).
    tracker.observeOutput(`t-${MAX_TRACKED_TERMINALS}`, "gen", 0, 10, false);
    expect(tracker.repliesFromCursor("t-0", "gen", 0, 10)).toBeUndefined();
    expect(tracker.repliesFromCursor("t-1", "gen", 0, 10)).toBe(0);

    // Re-observing t-1 moves it to the recency end, so the next insertion
    // evicts t-2 instead of t-1.
    tracker.observeOutput("t-1", "gen", 10, 15, false);
    tracker.observeOutput(`t-${MAX_TRACKED_TERMINALS + 1}`, "gen", 0, 10, false);
    expect(tracker.repliesFromCursor("t-2", "gen", 0, 10)).toBeUndefined();
    expect(tracker.repliesFromCursor("t-1", "gen", 0, 15)).toBe(0);
  });

  it("forgets on demand and clears all entries", () => {
    const tracker = new TerminalLiveDeliveryTracker(() => 1_000);
    tracker.observeOutput("t1", "gen", 0, 10, false);
    tracker.forget("t1");
    expect(tracker.repliesFromCursor("t1", "gen", 0, 10)).toBeUndefined();

    tracker.observeOutput("t2", "gen", 0, 5, false);
    tracker.clear();
    expect(tracker.repliesFromCursor("t2", "gen", 0, 5)).toBeUndefined();
  });
});
