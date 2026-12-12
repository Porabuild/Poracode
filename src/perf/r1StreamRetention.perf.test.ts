/**
 * R1 — renderer stream retention append cost.
 *
 * Real module: `src/renderer/state/slices/runtimeStreamRetention.ts`
 * (`appendRuntimeStream`), bounded by HEAD_CHARS + TAIL_CHARS.
 *
 * Baseline before Phase 1 (RESULTS.md, 2,000 deltas of 256 units, M5 Pro):
 *   - below the cap: ~0.0001 ms/delta
 *   - past the cap, Latin-1: 0.276 ms/delta
 *   - past the cap, two-byte strings: 0.824 ms/delta
 * Each past-the-cap delta re-projected the whole 4.26M-unit bounded string.
 *
 * After R1 a past-cap append retains the tail as a flat base plus pending
 * deltas, so it copies only the small delta and compacts once per 64 KiB.
 * The budget below is the fix's target; a regression to whole-projection
 * copies is ~8-400x over it.
 */
import { describe, expect, it } from "vitest";
import {
  appendRuntimeStream,
  type RetainedRuntimeStream,
} from "@/renderer/state/slices/runtimeStreamRetention";
import { HEAD_CHARS, TAIL_CHARS } from "@/shared/runtimeStreamRetentionPolicy";
import { perfReps, report, sized, stats } from "./benchUtil";

const DELTA_UNITS = 256;
const NON_LATIN1 = "→"; // outside Latin-1: V8 stores two-byte strings
const PAST_CAP_BUDGET_MS_PER_DELTA = 0.05;

/** Flat, line-structured synthetic output of exactly `units` UTF-16 units. */
function makeText(units: number, nonLatin1: boolean, seed = 0): string {
  const parts: string[] = [];
  let length = 0;
  let line = seed;
  while (length < units) {
    const body = `[${String(line).padStart(8, "0")}] build step ok: compiled module chunk ${line % 997} ${
      nonLatin1 ? NON_LATIN1 : "-"
    } elapsed ${line % 89}ms\n`;
    parts.push(body);
    length += body.length;
    line += 1;
  }
  return parts.join("").slice(0, units);
}

function makeDeltas(count: number, nonLatin1: boolean): string[] {
  const deltas: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const delta = makeText(DELTA_UNITS, nonLatin1, 1_000_000 + index * 7);
    if (delta.length !== DELTA_UNITS) throw new Error("bad delta length");
    deltas.push(delta);
  }
  return deltas;
}

/** Append past the cap without reading the projection: the hot reducer path. */
function appendAll(initial: RetainedRuntimeStream, deltas: readonly string[]): number {
  let text = initial.text;
  let retention = initial.retention;
  const start = performance.now();
  for (const delta of deltas) {
    const next = appendRuntimeStream(text, delta, retention);
    text = next.text;
    retention = next.retention;
  }
  const ms = performance.now() - start;
  // Outside the timed loop: a read pays the one flat copy when needed.
  const newest = deltas.at(-1)!;
  if (!text.endsWith(newest)) throw new Error("retained text lost the newest delta");
  if (text.length > HEAD_CHARS + TAIL_CHARS + 128) throw new Error("retained text is unbounded");
  return ms;
}

describe("R1 stream retention append cost", () => {
  it("keeps appendRuntimeStream within the per-delta budget", () => {
    const deltaCount = sized(150, 2_000);
    const runs = perfReps();
    const belowCapUnits = sized(100_000, 1_000_000);
    const pastCapUnits = HEAD_CHARS + TAIL_CHARS + 100_000;

    const scenarios = [
      {
        name: "A_below_cap_latin1",
        initial: {
          text: makeText(belowCapUnits, false),
        } as RetainedRuntimeStream,
        deltas: makeDeltas(deltaCount, false),
        budgetMsPerDelta: 0.05,
        baselineMsPerDelta: 0.0001,
      },
      {
        name: "B_past_cap_latin1",
        initial: appendRuntimeStream("", makeText(pastCapUnits, false)),
        deltas: makeDeltas(deltaCount, false),
        budgetMsPerDelta: PAST_CAP_BUDGET_MS_PER_DELTA,
        baselineMsPerDelta: 0.276,
      },
      {
        name: "B_past_cap_non_latin1",
        initial: appendRuntimeStream("", makeText(pastCapUnits, true)),
        deltas: makeDeltas(deltaCount, true),
        budgetMsPerDelta: PAST_CAP_BUDGET_MS_PER_DELTA,
        baselineMsPerDelta: 0.824,
      },
    ];

    const output: Record<string, unknown> = {};
    for (const scenario of scenarios) {
      expect(scenario.initial.text.length).toBeGreaterThanOrEqual(
        scenario.name.startsWith("A") ? 0 : HEAD_CHARS + TAIL_CHARS,
      );
      const perDelta: number[] = [];
      for (let run = 0; run < runs; run += 1) {
        perDelta.push(appendAll(scenario.initial, scenario.deltas) / scenario.deltas.length);
      }
      const measured = stats(perDelta);
      output[scenario.name] = {
        inputs: { deltaCount, deltaUnits: DELTA_UNITS, runs },
        baselineMsPerDelta: scenario.baselineMsPerDelta,
        budgetMsPerDelta: scenario.budgetMsPerDelta,
        measuredMsPerDelta: measured,
      };
      expect(
        measured.median,
        `${scenario.name} median ${measured.median.toFixed(4)} ms/delta exceeded budget ${scenario.budgetMsPerDelta}`,
      ).toBeLessThan(scenario.budgetMsPerDelta);
    }

    report("r1-stream-retention", { runs, deltaCount, scenarios: output });
  });
});
