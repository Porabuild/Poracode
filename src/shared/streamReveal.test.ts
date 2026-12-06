import { describe, expect, it } from "vitest";
import {
  INITIAL_STREAM_REVEAL_RATE,
  advanceStreamReveal,
  streamRevealVelocity,
} from "./streamReveal";

describe("advanceStreamReveal", () => {
  it("matches single-step behavior for elapsedSeconds <= 0.05", () => {
    const state = { shown: 10, velocity: 40, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    const targetLength = 200;
    const dt = 0.016;

    const expectedVelocity = streamRevealVelocity(
      state.velocity,
      state.arrivalRate,
      targetLength - state.shown,
    );
    const expectedShown = state.shown + expectedVelocity * dt;

    expect(advanceStreamReveal(state, targetLength, dt)).toEqual({
      shown: expectedShown,
      velocity: expectedVelocity,
      arrivalRate: state.arrivalRate,
    });
  });

  it("catches up fully across multi-second background gaps", () => {
    const state = { shown: 0, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    const targetLength = 500;

    const result = advanceStreamReveal(state, targetLength, 4);
    expect(result.shown).toBe(targetLength);
    expect(result.velocity).toBe(0);
  });

  it("advances partway for short mid-chunk gaps while preserving non-zero velocity", () => {
    const state = { shown: 0, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    const targetLength = 1_000;

    const result = advanceStreamReveal(state, targetLength, 0.15);
    expect(result.shown).toBeGreaterThan(0);
    expect(result.shown).toBeLessThan(targetLength);
    expect(result.velocity).toBeGreaterThan(0);
  });

  it("decays velocity to 0 when idle", () => {
    const state = { shown: 100, velocity: 500, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    const result = advanceStreamReveal(state, 100, 2);

    expect(result.shown).toBe(100);
    expect(result.velocity).toBe(0);
  });

  it("bounds work and catches up for huge durations", () => {
    const state = { shown: 0, velocity: 0, arrivalRate: INITIAL_STREAM_REVEAL_RATE };
    const targetLength = 50_000;

    const result = advanceStreamReveal(state, targetLength, 3_600);
    expect(result.shown).toBe(targetLength);
    expect(result.velocity).toBe(0);
  });
});
