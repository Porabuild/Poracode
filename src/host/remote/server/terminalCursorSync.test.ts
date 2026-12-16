import { describe, expect, it } from "vitest";
import {
  buildCursorTaggedTerminalOutput,
  buildTerminalWatchResultMessage,
  canAppendTerminalCursorRange,
  isStaleTerminalWatchId,
  isSupportedTerminalCursorSyncVersion,
  readyResultFromSnapshot,
  TerminalCursorSyncRegistry,
  TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS,
  unsupportedCursorSyncVersionResult,
} from "./terminalCursorSync";
import {
  remoteTerminalWatchResultReadySchema,
  remoteWebSocketServerMessageSchema,
  TERMINAL_CURSOR_SYNC_VERSION,
  TERMINAL_CURSOR_SYNC_V2_VERSION,
} from "@/shared/remote";

import { decodeTerminalBaseline } from "@/host/db/nativeTerminalRecovery";

function baseline(data: string, fromCursor = 0) {
  return {
    threadId: "thread",
    utf16le: Buffer.from(data, "utf16le").toString("base64"),
    fromCursor,
    toCursor: fromCursor + data.length,
  };
}

describe("TerminalCursorSyncRegistry", () => {
  it("replaces rewatch state and treats prior watchId as stale", () => {
    const registry = new TerminalCursorSyncRegistry();
    const ws = {} as import("ws").WebSocket;

    const epoch1 = registry.setReliable(ws, "t1", { version: 1, watchId: "w1" });
    expect(registry.isCurrent(ws, "t1", "w1", epoch1)).toBe(true);

    const epoch2 = registry.setReliable(ws, "t1", { version: 1, watchId: "w2" });
    expect(registry.isCurrent(ws, "t1", "w1", epoch1)).toBe(false);
    expect(registry.isCurrent(ws, "t1", "w2", epoch2)).toBe(true);
    expect(isStaleTerminalWatchId(registry.getReliable(ws, "t1")?.watchId, "w1")).toBe(true);

    registry.clearReliable(ws, "t1");
    expect(registry.getReliable(ws, "t1")).toBeUndefined();
  });

  it("gates same watchId reinstalls by epoch so older async work is stale", () => {
    const registry = new TerminalCursorSyncRegistry();
    const ws = {} as import("ws").WebSocket;

    const epochOld = registry.setReliable(ws, "t1", { version: 1, watchId: "same" });
    const epochNew = registry.setReliable(ws, "t1", { version: 1, watchId: "same" });
    expect(epochNew).toBeGreaterThan(epochOld);
    expect(registry.isCurrent(ws, "t1", "same", epochOld)).toBe(false);
    expect(registry.isCurrent(ws, "t1", "same", epochNew)).toBe(true);

    // Older failure must not clear the newer registration.
    expect(registry.clearReliableIfMatch(ws, "t1", "same", epochOld)).toBe(false);
    expect(registry.isCurrent(ws, "t1", "same", epochNew)).toBe(true);
    expect(registry.clearReliableIfMatch(ws, "t1", "same", epochNew)).toBe(true);
    expect(registry.getReliable(ws, "t1")).toBeUndefined();
  });

  it("clearAll drops every reliable registration across connections", () => {
    const registry = new TerminalCursorSyncRegistry();
    const wsA = {} as import("ws").WebSocket;
    const wsB = {} as import("ws").WebSocket;
    registry.setReliable(wsA, "t1", { version: 1, watchId: "w1" });
    registry.setReliable(wsA, "t2", { version: 1, watchId: "w2" });
    registry.setReliable(wsB, "t3", { version: 1, watchId: "w3" });

    registry.clearAll();

    expect(registry.getReliable(wsA, "t1")).toBeUndefined();
    expect(registry.getReliable(wsA, "t2")).toBeUndefined();
    expect(registry.getReliable(wsB, "t3")).toBeUndefined();
    expect(registry.hasReliableWatcher(wsA, "t1")).toBe(false);
    expect(registry.hasReliableWatcher(wsB, "t3")).toBe(false);
  });

  it("scopes registrations per connection so one teardown cannot stale another", () => {
    const registry = new TerminalCursorSyncRegistry();
    const wsA = {} as import("ws").WebSocket;
    const wsB = {} as import("ws").WebSocket;

    // The same public watchId may be installed on two connections at once.
    const epochA = registry.setReliable(wsA, "t1", { version: 1, watchId: "shared" });
    const epochB = registry.setReliable(wsB, "t1", { version: 1, watchId: "shared" });
    expect(registry.isCurrent(wsA, "t1", "shared", epochA)).toBe(true);
    expect(registry.isCurrent(wsB, "t1", "shared", epochB)).toBe(true);
    expect(registry.hasReliableWatcher(wsA, "t1")).toBe(true);
    expect(registry.hasReliableWatcher(wsB, "t1")).toBe(true);

    // An epoch minted for one connection is not current on the other, and a
    // stale continuation holding it cannot clear this connection's watch.
    expect(registry.isCurrent(wsA, "t1", "shared", epochB)).toBe(false);
    expect(registry.clearReliableIfMatch(wsA, "t1", "shared", epochB)).toBe(false);
    expect(registry.isCurrent(wsA, "t1", "shared", epochA)).toBe(true);

    // Socket teardown drops only that connection's registrations.
    registry.clearConnection(wsA);
    expect(registry.getReliable(wsA, "t1")).toBeUndefined();
    expect(registry.hasReliableWatcher(wsA, "t1")).toBe(false);
    expect(registry.isCurrent(wsB, "t1", "shared", epochB)).toBe(true);
    expect(registry.hasReliableWatcher(wsB, "t1")).toBe(true);

    // The torn-down connection can reinstall independently afterwards.
    const epochA2 = registry.setReliable(wsA, "t1", { version: 1, watchId: "shared" });
    expect(registry.isCurrent(wsA, "t1", "shared", epochA2)).toBe(true);
    expect(registry.isCurrent(wsB, "t1", "shared", epochB)).toBe(true);
  });

  it("streams live only past a marked baseline for the same generation", () => {
    const registry = new TerminalCursorSyncRegistry();
    const ws = {} as import("ws").WebSocket;
    const epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w1" });

    // No baseline marked yet: nothing counts as post-baseline live output.
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);

    // Stale epoch / wrong watchId cannot mark.
    registry.markBaseline(ws, "t1", "w1", epoch + 1, "gen", 10);
    registry.markBaseline(ws, "t1", "other", epoch, "gen", 10);
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);

    registry.markBaseline(ws, "t1", "w1", epoch, "gen", 10);
    expect(registry.recordSent(ws, "t1", "gen", 9)).toBe(false);
    expect(registry.recordSent(ws, "t1", "gen", 10)).toBe(false);
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(true);
    expect(registry.recordSent(ws, "t1", "other-gen", 11)).toBe(false);

    // A null-generation baseline never streams live into a named generation.
    registry.markBaseline(ws, "t1", "w1", epoch, null, 10);
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);

    // Replacement registration drops the old marker.
    registry.markBaseline(ws, "t1", "w1", epoch, "gen", 10);
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(true);
    registry.setReliable(ws, "t1", { version: 1, watchId: "w2" });
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);

    // Clearing the registration drops it too.
    const epoch3 = registry.setReliable(ws, "t1", { version: 1, watchId: "w3" });
    registry.markBaseline(ws, "t1", "w3", epoch3, "gen", 10);
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(true);
    registry.clearReliable(ws, "t1");
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);
  });

  it("returns the farthest pre-baseline sent cursor from markBaseline", () => {
    const registry = new TerminalCursorSyncRegistry();
    const ws = {} as import("ws").WebSocket;
    const epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w1" });

    // Frames sent after setReliable but before the baseline are not live
    // yet; the farthest cursor per generation is remembered.
    expect(registry.recordSent(ws, "t1", "gen", 15)).toBe(false);
    expect(registry.recordSent(ws, "t1", "gen", 12)).toBe(false);
    expect(registry.recordSent(ws, "t1", "gen", 18)).toBe(false);

    expect(registry.markBaseline(ws, "t1", "w1", epoch, "gen", 10)).toBe(18);
    // Past the marked baseline the same frames now count as live.
    expect(registry.recordSent(ws, "t1", "gen", 19)).toBe(true);
  });

  it("markBaseline reports no pre-baseline cursor across generations or at/below the baseline", () => {
    const registry = new TerminalCursorSyncRegistry();
    const ws = {} as import("ws").WebSocket;

    // Pre-baseline frame not past the baseline.
    let epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w1" });
    registry.recordSent(ws, "t1", "gen", 10);
    expect(registry.markBaseline(ws, "t1", "w1", epoch, "gen", 10)).toBeUndefined();

    // Pre-baseline frame for a different generation.
    epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w2" });
    registry.recordSent(ws, "t1", "other-gen", 99);
    expect(registry.markBaseline(ws, "t1", "w2", epoch, "gen", 10)).toBeUndefined();

    // A null-generation baseline never reports a named generation's frames.
    epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w3" });
    registry.recordSent(ws, "t1", "gen", 99);
    expect(registry.markBaseline(ws, "t1", "w3", epoch, null, 10)).toBeUndefined();

    // A stale mark reports nothing and does not install the baseline.
    epoch = registry.setReliable(ws, "t1", { version: 1, watchId: "w4" });
    registry.recordSent(ws, "t1", "gen", 99);
    expect(registry.markBaseline(ws, "t1", "w4", epoch + 1, "gen", 10)).toBeUndefined();
    expect(registry.recordSent(ws, "t1", "gen", 11)).toBe(false);

    // Replacement registration drops the recorded pre-baseline frame.
    registry.setReliable(ws, "t1", { version: 1, watchId: "w5" });
    const epoch5 = registry.getReliable(ws, "t1")!.epoch;
    expect(registry.markBaseline(ws, "t1", "w5", epoch5, "gen", 10)).toBeUndefined();
  });
});

describe("terminal cursor helpers", () => {
  it("tags output with absolute cursors without code-point arithmetic", () => {
    // Astral / combining sequences are opaque JS string units.
    const data = "a\u{1F600}e\u0301";
    const toCursor = 100 + data.length;
    const frame = buildCursorTaggedTerminalOutput("t1", data, "w1", "gen-a", toCursor);
    expect(frame.cursorSync).toEqual({
      version: 1,
      watchId: "w1",
      generation: "gen-a",
      fromCursor: 100,
      toCursor,
    });
    expect(frame.data).toBe(data);
    expect(frame.data.length).toBe(toCursor - frame.cursorSync!.fromCursor);
  });

  it("clamps fromCursor at the origin when toCursor undershoots the payload", () => {
    // Degenerate input: without Math.max(0, ...) fromCursor would go negative
    // and fail the wire cursor schema's nonnegative bound.
    const frame = buildCursorTaggedTerminalOutput("t1", "abc", "w1", "gen-a", 2);
    expect(frame.cursorSync).toEqual({
      version: 1,
      watchId: "w1",
      generation: "gen-a",
      fromCursor: 0,
      toCursor: 2,
    });
    expect(frame.data).toBe("abc");
  });

  it("tags reliable output with the observed terminal width only when provided", () => {
    const tagged = buildCursorTaggedTerminalOutput("t1", "hi", "w1", "gen-a", 12, 100);
    expect(tagged.cursorSync).toEqual({
      version: 1,
      watchId: "w1",
      generation: "gen-a",
      fromCursor: 10,
      toCursor: 12,
      terminalColumns: 100,
    });
    const untagged = buildCursorTaggedTerminalOutput("t1", "hi", "w1", "gen-a", 12);
    expect(untagged.cursorSync).not.toHaveProperty("terminalColumns");
    expect(remoteWebSocketServerMessageSchema.parse(tagged)).toEqual(tagged);
  });

  it("rejects append across generation resets and any null generation", () => {
    expect(
      canAppendTerminalCursorRange(
        { generation: "g1", toCursor: 10 },
        { generation: "g1", fromCursor: 10 },
      ),
    ).toBe(true);
    expect(
      canAppendTerminalCursorRange(
        { generation: "g1", toCursor: 10 },
        { generation: "g2", fromCursor: 0 },
      ),
    ).toBe(false);
    expect(
      canAppendTerminalCursorRange(
        { generation: "g1", toCursor: 10 },
        { generation: "g1", fromCursor: 9 },
      ),
    ).toBe(false);

    // Null is snapshot/replace-only — never append-compatible.
    expect(
      canAppendTerminalCursorRange(
        { generation: null, toCursor: 10 },
        { generation: "g1", fromCursor: 10 },
      ),
    ).toBe(false);
    expect(
      canAppendTerminalCursorRange(
        { generation: "g1", toCursor: 10 },
        { generation: null, fromCursor: 10 },
      ),
    ).toBe(false);
    expect(
      canAppendTerminalCursorRange(
        { generation: null, toCursor: 10 },
        { generation: null, fromCursor: 10 },
      ),
    ).toBe(false);
    // First range with no previous is allowed (bootstrap), even if next is null.
    expect(canAppendTerminalCursorRange(null, { generation: null, fromCursor: 0 })).toBe(true);
  });

  it("builds ready results from live snapshots and persisted fallbacks", () => {
    expect(
      readyResultFromSnapshot({
        generation: "gen",
        fromCursor: 0,
        toCursor: 5,
        data: "hello",
        processState: "running",
        terminalSize: { cols: 80, rows: 24 },
      }),
    ).toMatchObject({ status: "ready", generation: "gen", processState: "running" });

    const columnChanges = [
      { fromCursor: 0, columns: 48 },
      { fromCursor: 3, columns: null },
    ];
    const annotated = readyResultFromSnapshot({
      generation: "gen",
      fromCursor: 0,
      toCursor: 5,
      data: "hello",
      processState: "running",
      terminalSize: { cols: 80, rows: 24 },
      columnChanges,
    });
    expect(annotated.columnChanges).toEqual(columnChanges);
    expect(remoteTerminalWatchResultReadySchema.parse(annotated)).toEqual(annotated);

    const persisted = decodeTerminalBaseline("thread", baseline("tail", 10))!;
    expect(readyResultFromSnapshot(persisted)).toEqual({
      status: "ready",
      generation: null,
      fromCursor: 10,
      toCursor: 14,
      data: "tail",
      processState: "exited",
      terminalSize: null,
    });
    expect(decodeTerminalBaseline("thread", null)).toBeNull();
    expect(decodeTerminalBaseline("thread", baseline(""))).toMatchObject({
      data: "",
      fromCursor: 0,
      toCursor: 0,
    });
  });

  it("keeps clipped widths and generation changes on the public wire", () => {
    const columnChanges = [
      { fromCursor: 96, columns: 48 },
      { fromCursor: 98, columns: 100 },
    ];
    const generationBoundaries = [{ fromCursor: 100, generation: "new" }];
    const decoded = decodeTerminalBaseline("thread", {
      ...baseline("🌐ok", 96),
      columnChanges,
      generationBoundaries,
    });
    const ready = readyResultFromSnapshot(decoded!);
    expect(ready).toMatchObject({
      fromCursor: 96,
      toCursor: 100,
      columnChanges,
      generationBoundaries,
    });
    expect(remoteTerminalWatchResultReadySchema.parse(ready)).toEqual(ready);
  });

  it("rejects malformed helper replies before publishing a cursor", () => {
    const raw = baseline("hello", 10);
    for (const error of [
      { threadId: "other" },
      { utf16le: "AA==" },
      { utf16le: "!!!!!!!!" },
      { utf16le: "AA==".repeat(140000) },
      { fromCursor: 11 },
      { toCursor: 0 },
      { toCursor: -1 },
      { toCursor: 4.7 },
      { toCursor: NaN },
      { toCursor: Infinity },
      { toCursor: -Infinity },
      { toCursor: Number.MAX_SAFE_INTEGER + 1 },
      { columnChanges: [{ fromCursor: 9, columns: 48 }] },
      {
        columnChanges: [
          { fromCursor: 14, columns: 48 },
          { fromCursor: 13, columns: 52 },
        ],
      },
      { generationBoundaries: [{ fromCursor: 16, generation: "future" }] },
    ])
      expect(() => decodeTerminalBaseline("thread", { ...raw, ...error })).toThrow(
        /Invalid (?:persisted )?terminal/,
      );
    expect(
      decodeTerminalBaseline("thread", baseline("x", Number.MAX_SAFE_INTEGER - 1))?.toCursor,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("uses UTF-16 code units for Unicode and split surrogate tails", () => {
    const unicode = "é🌐e\u0301";
    for (const data of [unicode, "\udf10ok"]) {
      const result = decodeTerminalBaseline("thread", baseline(data, 50))!;
      expect(result.data).toBe(data);
      expect(result.toCursor - result.fromCursor).toBe(data.length);
    }
    // Live frame tagging uses the same unit space.
    const frame = buildCursorTaggedTerminalOutput("t", unicode, "w", "g", 50 + unicode.length);
    expect(frame.cursorSync!.toCursor - frame.cursorSync!.fromCursor).toBe(frame.data.length);
    expect(frame.cursorSync!.fromCursor).toBe(50);
  });

  it("keeps supported versions at capability 1 and rejects others", () => {
    expect(TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS).toEqual([
      TERMINAL_CURSOR_SYNC_VERSION,
      TERMINAL_CURSOR_SYNC_V2_VERSION,
    ]);
    expect(isSupportedTerminalCursorSyncVersion(1)).toBe(true);
    expect(isSupportedTerminalCursorSyncVersion(2)).toBe(true);
    expect(isSupportedTerminalCursorSyncVersion(0)).toBe(false);
    expect(isSupportedTerminalCursorSyncVersion(3)).toBe(false);
    expect(unsupportedCursorSyncVersionResult()).toEqual({
      status: "error",
      code: "unavailable",
      reason: "unsupported-version",
      retryable: false,
    });
  });

  it("serializes watch-result envelopes", () => {
    expect(
      buildTerminalWatchResultMessage("t1", "w1", {
        status: "error",
        code: "unavailable",
        retryable: true,
      }),
    ).toEqual({
      type: "terminal-watch-result",
      id: "t1",
      cursorSync: {
        version: 1,
        watchId: "w1",
        result: { status: "error", code: "unavailable", retryable: true },
      },
    });
  });

  it("round-trips real ready/error results and tagged output through the public schema", () => {
    const zeroReady = readyResultFromSnapshot(decodeTerminalBaseline("thread", baseline(""))!);
    expect(zeroReady).not.toBeNull();
    const readyEnvelope = buildTerminalWatchResultMessage("t-ready", "w-ready", zeroReady);
    expect(remoteWebSocketServerMessageSchema.parse(readyEnvelope)).toEqual(readyEnvelope);

    const errorEnvelope = buildTerminalWatchResultMessage(
      "t-err",
      "w-err",
      unsupportedCursorSyncVersionResult(),
    );
    expect(remoteWebSocketServerMessageSchema.parse(errorEnvelope)).toEqual(errorEnvelope);

    const live = readyResultFromSnapshot({
      generation: "gen-live",
      fromCursor: 0,
      toCursor: 5,
      data: "hello",
      processState: "running",
      terminalSize: { cols: 80, rows: 24 },
    });
    const liveEnvelope = buildTerminalWatchResultMessage("t-live", "w-live", live);
    expect(remoteWebSocketServerMessageSchema.parse(liveEnvelope)).toEqual(liveEnvelope);

    const tagged = buildCursorTaggedTerminalOutput("t-out", "more", "w-out", "gen-live", 9);
    expect(remoteWebSocketServerMessageSchema.parse(tagged)).toEqual(tagged);
  });
});
