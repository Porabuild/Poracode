import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  boundedTerminalCursorTail,
  reconcileTerminalCursor,
  terminalCursorWatching,
  type TerminalCursorFrame,
  type TerminalCursorState,
} from "./terminalCursorMachine";
import { TERMINAL_CURSOR_BOUNDS } from "./terminalCursorMachineSpec";
import { renderTerminalCursorStatechartMarkdown } from "./renderTerminalCursorStatechart";

const WATCH_ID = "watch-live";
const STALE_WATCH_ID = "watch-stale";
const TERMINAL_ID = "term-1";

/** Arbitrary chunk text mixing ASCII, BMP Unicode, and 4-byte astral emoji (UTF-16 surrogate pairs). */
const terminalTextArb = fc
  .array(
    fc.oneof(
      fc.constantFrom("a", "Z", "0", "\n", "\r", "\x1b[32m", " ", "中", "Ω", "🚀", "🧪", "👨‍👩‍👧‍👦"),
      fc.string({ minLength: 0, maxLength: 8 }),
    ),
    { minLength: 0, maxLength: 10 },
  )
  .map((parts) => parts.join(""));

function isSurrogateSplitAtStart(text: string): boolean {
  if (text.length === 0) return false;
  const first = text.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff;
}

describe("terminalCursorMachine property-based verification", () => {
  it("keeps the checked-in Mermaid statechart doc in sync with terminalCursorMachineSpec", () => {
    const docPath = resolve(process.cwd(), "docs/terminal-cursor-statechart.md");
    const checkedIn = readFileSync(docPath, "utf8").replaceAll("\r\n", "\n");
    expect(checkedIn).toBe(renderTerminalCursorStatechartMarkdown());
  });

  it("boundedTerminalCursorTail never exceeds the UTF-16 limit and never splits a valid surrogate pair", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom("a", "é", "🚀", "🧪", "中", "\n"), {
          minLength: 0,
          maxLength: 500,
        }),
        fc.integer({ min: 0, max: 3 }),
        (tokens, repeatScale) => {
          const base = tokens.join("");
          // Build inputs spanning both under and over the 200k UTF-16 tail limit.
          const input =
            repeatScale === 3 && base.length > 0
              ? base.repeat(
                  Math.ceil(
                    (TERMINAL_CURSOR_BOUNDS.maximumTranscriptUtf16Units + 128) / base.length,
                  ),
                )
              : base;
          const tail = boundedTerminalCursorTail(input);
          const maxUnits = TERMINAL_CURSOR_BOUNDS.maximumTranscriptUtf16Units;
          expect(tail.length).toBeLessThanOrEqual(maxUnits);
          expect(input.endsWith(tail)).toBe(true);
          expect(isSurrogateSplitAtStart(input) || !isSurrogateSplitAtStart(tail)).toBe(true);
          if (input.length <= maxUnits) {
            assert.equal(tail, input);
          } else {
            assert.ok(tail.length >= maxUnits - 1, `Over-truncated tail: ${tail.length}`);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("reconstructs the exact authoritative display tail across arbitrary overlaps, duplicates, pre-baseline buffers, and resume suffixes", async () => {
    type Step =
      | { kind: "append"; text: string }
      | { kind: "duplicate" }
      | { kind: "overlap"; text: string; backUnits: number }
      | { kind: "stale"; text: string }
      | { kind: "resumeSuffix"; text: string }
      | { kind: "fullBaseline"; text: string; newGen: boolean };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("append" as const), text: terminalTextArb }),
      fc.record({ kind: fc.constant("duplicate" as const) }),
      fc.record({
        kind: fc.constant("overlap" as const),
        text: terminalTextArb,
        backUnits: fc.integer({ min: 0, max: 16 }),
      }),
      fc.record({ kind: fc.constant("stale" as const), text: terminalTextArb }),
      fc.record({ kind: fc.constant("resumeSuffix" as const), text: terminalTextArb }),
      fc.record({
        kind: fc.constant("fullBaseline" as const),
        text: terminalTextArb,
        newGen: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.property(
        terminalTextArb,
        fc.array(terminalTextArb, { minLength: 0, maxLength: 6 }),
        fc.array(stepArb, { minLength: 1, maxLength: 30 }),
        (initialBaseline, preBaselineChunks, steps) => {
          let state: TerminalCursorState = terminalCursorWatching(WATCH_ID);
          let generation = "gen-1";
          let genCounter = 1;

          // Build a true authoritative stream for gen-1: initialBaseline + preBaselineChunks.
          let oracleStream = initialBaseline;
          let preCursor = initialBaseline.length;
          const preFrames: TerminalCursorFrame[] = [];
          for (const chunk of preBaselineChunks) {
            const fromCursor = preCursor;
            const toCursor = fromCursor + chunk.length;
            preCursor = toCursor;
            oracleStream += chunk;
            preFrames.push({
              kind: "output",
              terminalId: TERMINAL_ID,
              watchId: WATCH_ID,
              generation,
              fromCursor,
              toCursor,
              data: chunk,
            });
          }

          // Deliver pre-baseline output frames before the baseline arrives.
          for (const frame of preFrames) {
            const res = reconcileTerminalCursor(state, frame);
            expect(res.action).toBe("buffer");
            expect(res.state.needsResync).toBe(false);
            expect(res.state.bufferedOutput.length).toBeLessThanOrEqual(
              TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames,
            );
            expect(res.state.bufferedUtf16Units).toBeLessThanOrEqual(
              TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units,
            );
            state = res.state;
          }

          // Deliver initial baseline; buffered frames must replay cleanly in order.
          const baselineRes = reconcileTerminalCursor(state, {
            kind: "baseline",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation,
            fromCursor: 0,
            toCursor: initialBaseline.length,
            data: initialBaseline,
          });
          expect(baselineRes.action).toBe("replace");
          state = baselineRes.state;
          expect(state.needsResync).toBe(false);
          expect(state.toCursor).toBe(oracleStream.length);
          expect(state.transcript).toBe(boundedTerminalCursorTail(oracleStream));

          // Drive randomized post-baseline protocol steps.
          for (const step of steps) {
            if (step.kind === "stale") {
              const before = state;
              const res = reconcileTerminalCursor(state, {
                kind: "output",
                terminalId: TERMINAL_ID,
                watchId: STALE_WATCH_ID,
                generation: "gen-wrong",
                fromCursor: 999_999,
                toCursor: 999_999 + step.text.length,
                data: step.text,
              });
              assert.equal(res.action, "ignore");
              assert.equal(res.reason, "stale-watch");
              assert.deepEqual(res.state, before);
              continue;
            }

            if (step.kind === "duplicate") {
              const fromCursor = Math.max(0, oracleStream.length - 5);
              const data = oracleStream.slice(fromCursor);
              const res = reconcileTerminalCursor(state, {
                kind: "output",
                terminalId: TERMINAL_ID,
                watchId: WATCH_ID,
                generation,
                fromCursor,
                toCursor: oracleStream.length,
                data,
              });
              assert.equal(res.action, "ignore");
              assert.equal(res.state.toCursor, oracleStream.length);
              state = res.state;
              continue;
            }

            if (step.kind === "append") {
              const fromCursor = oracleStream.length;
              oracleStream += step.text;
              const res = reconcileTerminalCursor(state, {
                kind: "output",
                terminalId: TERMINAL_ID,
                watchId: WATCH_ID,
                generation,
                fromCursor,
                toCursor: oracleStream.length,
                data: step.text,
              });
              assert.equal(res.action, step.text.length === 0 ? "ignore" : "append");
              assert.equal(res.appendedText ?? "", step.text);
              assert.equal(res.state.needsResync, false);
              assert.equal(res.state.toCursor, oracleStream.length);
              assert.equal(res.state.transcript, boundedTerminalCursorTail(oracleStream));
              state = res.state;
              continue;
            }

            if (step.kind === "overlap") {
              const back = Math.min(step.backUnits, oracleStream.length);
              const fromCursor = oracleStream.length - back;
              const prefix = oracleStream.slice(fromCursor);
              oracleStream += step.text;
              const data = prefix + step.text;
              const res = reconcileTerminalCursor(state, {
                kind: "output",
                terminalId: TERMINAL_ID,
                watchId: WATCH_ID,
                generation,
                fromCursor,
                toCursor: oracleStream.length,
                data,
              });
              const expectedAction =
                step.text.length === 0 ? "ignore" : back > 0 ? "append-unseen-suffix" : "append";
              assert.equal(res.action, expectedAction);
              assert.equal(res.appendedText ?? "", step.text);
              assert.equal(res.state.needsResync, false);
              assert.equal(res.state.toCursor, oracleStream.length);
              assert.equal(res.state.transcript, boundedTerminalCursorTail(oracleStream));
              state = res.state;
              continue;
            }

            if (step.kind === "resumeSuffix") {
              const fromCursor = oracleStream.length;
              oracleStream += step.text;
              const res = reconcileTerminalCursor(state, {
                kind: "baseline",
                terminalId: TERMINAL_ID,
                watchId: WATCH_ID,
                generation,
                fromCursor,
                toCursor: oracleStream.length,
                data: step.text,
              });
              assert.equal(res.action, step.text.length === 0 ? "ignore" : "append");
              assert.equal(res.appendedText ?? "", step.text);
              assert.equal(res.state.needsResync, false);
              assert.equal(res.state.toCursor, oracleStream.length);
              assert.equal(res.state.transcript, boundedTerminalCursorTail(oracleStream));
              state = res.state;
              continue;
            }

            // fullBaseline
            const previousToCursor = state.toCursor;
            const previousGeneration = state.generation;
            if (step.newGen) {
              genCounter += 1;
              generation = `gen-${genCounter}`;
            }
            oracleStream = step.text;
            const res = reconcileTerminalCursor(state, {
              kind: "baseline",
              terminalId: TERMINAL_ID,
              watchId: WATCH_ID,
              generation,
              fromCursor: 0,
              toCursor: oracleStream.length,
              data: oracleStream,
            });
            // When fromCursor === 0 === previousToCursor on the same generation,
            // rule `baseline-resume-suffix` wins over `baseline-replace`.
            const isSameGenZeroResume =
              !step.newGen && previousGeneration === generation && previousToCursor === 0;
            if (isSameGenZeroResume) {
              assert.ok(
                res.action === "ignore" ||
                  res.action === "append" ||
                  res.action === "append-unseen-suffix",
              );
            } else {
              assert.equal(res.action, "replace");
            }
            assert.equal(res.state.needsResync, false);
            assert.equal(res.state.toCursor, oracleStream.length);
            assert.equal(res.state.transcript, boundedTerminalCursorTail(oracleStream));
            state = res.state;
          }
          expect(state.transcript).toBe(boundedTerminalCursorTail(oracleStream));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("resync stays sticky across arbitrary output frames until an authoritative baseline arrives", async () => {
    await fc.assert(
      fc.property(
        terminalTextArb,
        fc.array(terminalTextArb, { minLength: 1, maxLength: 10 }),
        terminalTextArb,
        (initial, outputsDuringResync, recoveryBaseline) => {
          let state = reconcileTerminalCursor(terminalCursorWatching(WATCH_ID), {
            kind: "baseline",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-1",
            fromCursor: 0,
            toCursor: initial.length,
            data: initial,
          }).state;

          // Inject a cursor gap to arm needsResync.
          const gapped = reconcileTerminalCursor(state, {
            kind: "output",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-1",
            fromCursor: initial.length + 5,
            toCursor: initial.length + 6,
            data: "x",
          });
          expect(gapped.action).toBe("resync");
          expect(gapped.reason).toBe("cursor-gap");
          expect(gapped.state.needsResync).toBe(true);
          state = gapped.state;

          // Plain output frames never lift needsResync.
          for (const chunk of outputsDuringResync) {
            const res = reconcileTerminalCursor(state, {
              kind: "output",
              terminalId: TERMINAL_ID,
              watchId: WATCH_ID,
              generation: "gen-1",
              fromCursor: state.toCursor,
              toCursor: state.toCursor + chunk.length,
              data: chunk,
            });
            expect(res.action).toBe("resync");
            expect(res.state.needsResync).toBe(true);
            state = res.state;
          }

          // Authoritative baseline always clears needsResync.
          const recovered = reconcileTerminalCursor(state, {
            kind: "baseline",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-2",
            fromCursor: 0,
            toCursor: recoveryBaseline.length,
            data: recoveryBaseline,
          });
          expect(recovered.action).toBe("replace");
          expect(recovered.state.needsResync).toBe(false);
          expect(recovered.state.transcript).toBe(boundedTerminalCursorTail(recoveryBaseline));
        },
      ),
      { numRuns: 150 },
    );
  });

  it("enforces pre-baseline frame-count and UTF-16 budget caps and drops buffer on overflow", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 32 }), (extraFrames) => {
        let state = terminalCursorWatching(WATCH_ID);
        for (let i = 0; i < TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames; i += 1) {
          const res = reconcileTerminalCursor(state, {
            kind: "output",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-1",
            fromCursor: i,
            toCursor: i,
            data: "",
          });
          expect(res.action).toBe("buffer");
          state = res.state;
        }
        expect(state.bufferedOutput.length).toBe(TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames);

        // The 1025th frame exceeds maximumBufferedFrames -> clears buffer and arms resync.
        const overflow = reconcileTerminalCursor(state, {
          kind: "output",
          terminalId: TERMINAL_ID,
          watchId: WATCH_ID,
          generation: "gen-1",
          fromCursor: 0,
          toCursor: 0,
          data: "",
        });
        expect(overflow.action).toBe("resync");
        expect(overflow.reason).toBe("missing-baseline");
        expect(overflow.state.needsResync).toBe(true);
        expect(overflow.state.bufferedOutput).toHaveLength(0);
        expect(overflow.state.bufferedUtf16Units).toBe(0);
        state = overflow.state;

        // Subsequent pre-baseline output frames never lift needsResync and stay bounded.
        for (let j = 0; j < extraFrames; j += 1) {
          const next = reconcileTerminalCursor(state, {
            kind: "output",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-1",
            fromCursor: 0,
            toCursor: 0,
            data: "",
          });
          expect(next.state.needsResync).toBe(true);
          expect(next.state.bufferedOutput.length).toBeLessThanOrEqual(
            TERMINAL_CURSOR_BOUNDS.maximumBufferedFrames,
          );
          expect(next.state.bufferedUtf16Units).toBeLessThanOrEqual(
            TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units,
          );
          state = next.state;
        }
      }),
      { numRuns: 10 },
    );
  });

  it("drops pre-baseline buffer and requests resync when UTF-16 budget exceeds 200k in fewer than 1024 frames", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 2_000, max: 25_000 }), (chunkUnits) => {
        const chunk = "a".repeat(chunkUnits);
        let state = terminalCursorWatching(WATCH_ID);
        let cursor = 0;
        let overflowed = false;
        const maxSteps =
          Math.ceil(TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units / chunkUnits) + 1;
        for (let i = 0; i < maxSteps; i += 1) {
          const res = reconcileTerminalCursor(state, {
            kind: "output",
            terminalId: TERMINAL_ID,
            watchId: WATCH_ID,
            generation: "gen-1",
            fromCursor: cursor,
            toCursor: cursor + chunk.length,
            data: chunk,
          });
          cursor += chunk.length;
          state = res.state;
          if (res.action === "resync") {
            assert.equal(res.reason, "missing-baseline");
            assert.equal(state.needsResync, true);
            assert.equal(state.bufferedOutput.length, 0);
            assert.equal(state.bufferedUtf16Units, 0);
            overflowed = true;
            break;
          }
          assert.equal(res.action, "buffer");
          assert.ok(state.bufferedUtf16Units <= TERMINAL_CURSOR_BOUNDS.maximumBufferedUtf16Units);
        }
        expect(overflowed).toBe(true);
      }),
      { numRuns: 20 },
    );
  });
});
