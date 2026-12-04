import { describe, expect, it } from "vitest";
import { aggregateClaudeCost } from "./cost";

const NOW = Date.parse("2026-05-29T00:00:00Z");
const SINCE = NOW - 30 * 86_400_000;
const TS = "2026-05-28T12:00:00Z";

function line(obj: unknown): string {
  return JSON.stringify(obj);
}

const OPTS = { sinceMs: SINCE, nowMs: NOW };

function assistant(usage: unknown, extra: Record<string, unknown> = {}): string {
  return line({
    type: "assistant",
    timestamp: TS,
    message: { id: "m", model: "claude-sonnet-4-5", usage },
    ...extra,
  });
}

describe("aggregateClaudeCost", () => {
  it("sums tokens per model, dedups by message:request, prices at list rates", () => {
    const a = line({
      type: "assistant",
      requestId: "r1",
      timestamp: TS,
      message: {
        id: "m1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 500 },
      },
    });
    const dup = a; // same message:request → ignored
    const b = line({
      type: "assistant",
      requestId: "r2",
      timestamp: TS,
      message: { id: "m2", model: "claude-opus-4-8", usage: { input_tokens: 1_000_000 } },
    });
    const noise = line({ type: "user", message: {} });

    const est = aggregateClaudeCost([`${a}\n${dup}\n${b}\n${noise}`], {
      sinceMs: SINCE,
      nowMs: NOW,
    });
    // One complete literal output at the pricing.ts list rates ($15.03): keeps
    // every property the original field-by-field assertions pinned (input,
    // output, cacheRead, total, topModel, estimated, currency, amount > 15).
    expect(est).toEqual({
      cost: { currency: "USD", amount: 15.03, period: "30d", estimated: true },
      tokens: {
        total: 1_003_500,
        input: 1_001_000,
        output: 2000,
        cacheRead: 500,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-opus-4-8",
    });
  });

  it("excludes an entry outside the 30-day window", () => {
    const old = line({
      type: "assistant",
      requestId: "r",
      timestamp: "2020-01-01T00:00:00Z",
      message: { id: "m", model: "claude-sonnet", usage: { input_tokens: 100 } },
    });
    expect(aggregateClaudeCost([old], { sinceMs: SINCE, nowMs: NOW })).toBeUndefined();
  });

  it("returns undefined for a file with no events", () => {
    expect(aggregateClaudeCost([""], { sinceMs: 0, nowMs: NOW })).toBeUndefined();
  });

  it("skips invalid JSON lines", () => {
    expect(aggregateClaudeCost(["not json\n{broken"], OPTS)).toBeUndefined();
  });

  it("ignores non-assistant lines even when they carry usage", () => {
    expect(
      aggregateClaudeCost(
        [
          line({
            type: "user",
            timestamp: TS,
            message: { id: "u", model: "claude-sonnet", usage: { input_tokens: 100 } },
          }),
        ],
        OPTS,
      ),
    ).toBeUndefined();
  });

  it("ignores assistant lines with no usage", () => {
    expect(
      aggregateClaudeCost(
        [line({ type: "assistant", timestamp: TS, message: { id: "a", model: "claude-sonnet" } })],
        OPTS,
      ),
    ).toBeUndefined();
  });

  it("excludes entries with a future timestamp", () => {
    expect(
      aggregateClaudeCost(
        [assistant({ input_tokens: 100 }, { timestamp: "2027-01-01T00:00:00Z" })],
        OPTS,
      ),
    ).toBeUndefined();
  });

  it("prices a missing model as unknown at zero cost", () => {
    const row = line({
      type: "assistant",
      timestamp: TS,
      message: { id: "m", usage: { input_tokens: 100 } },
    });
    expect(aggregateClaudeCost([row], OPTS)).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 100,
        input: 100,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "unknown",
    });
  });

  it("normalizes negative and non-numeric token counts to zero", () => {
    expect(
      aggregateClaudeCost(
        [
          assistant({
            input_tokens: -5,
            output_tokens: 2,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: "abc",
          }),
        ],
        OPTS,
      ),
    ).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 2,
        input: 0,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-sonnet-4-5",
    });
  });

  it("counts cache-creation tokens as cacheWrite", () => {
    expect(
      aggregateClaudeCost(
        [assistant({ input_tokens: 10, cache_creation_input_tokens: 1000 })],
        OPTS,
      ),
    ).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 1010,
        input: 10,
        output: 0,
        cacheRead: 0,
        cacheWrite: 1000,
        period: "30d",
      },
      topModel: "claude-sonnet-4-5",
    });
  });

  it("accepts a line with an invalid timestamp", () => {
    expect(
      aggregateClaudeCost([assistant({ input_tokens: 100 }, { timestamp: "not-a-date" })], OPTS),
    ).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 100,
        input: 100,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-sonnet-4-5",
    });
  });

  it("accepts a line with no timestamp", () => {
    const row = line({
      type: "assistant",
      message: { id: "m", model: "claude-sonnet-4-5", usage: { input_tokens: 100 } },
    });
    expect(aggregateClaudeCost([row], OPTS)).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 100,
        input: 100,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-sonnet-4-5",
    });
  });

  it("keeps the first chunk for a repeated message:request id", () => {
    const first = line({
      type: "assistant",
      requestId: "r",
      message: { id: "m", model: "claude-sonnet", usage: { input_tokens: 100 } },
    });
    const later = line({
      type: "assistant",
      requestId: "r",
      message: { id: "m", model: "claude-sonnet", usage: { input_tokens: 999 } },
    });
    expect(aggregateClaudeCost([`${first}\n${later}`], OPTS)).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 100,
        input: 100,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-sonnet",
    });
  });

  it("counts every line when neither message nor request id is present", () => {
    const rows = [
      line({
        type: "assistant",
        timestamp: TS,
        message: { model: "claude-sonnet", usage: { input_tokens: 100 } },
      }),
      line({
        type: "assistant",
        timestamp: TS,
        message: { model: "claude-sonnet", usage: { input_tokens: 200 } },
      }),
    ];
    expect(aggregateClaudeCost([rows.join("\n")], OPTS)).toEqual({
      cost: { currency: "USD", amount: 0, period: "30d", estimated: true },
      tokens: {
        total: 300,
        input: 300,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        period: "30d",
      },
      topModel: "claude-sonnet",
    });
  });

  it("keeps the first model on a cost tie", () => {
    const rows = [
      line({
        type: "assistant",
        requestId: "1",
        timestamp: TS,
        message: { id: "1", model: "claude-haiku", usage: { input_tokens: 0 } },
      }),
      line({
        type: "assistant",
        requestId: "2",
        timestamp: TS,
        message: { id: "2", model: "claude-sonnet", usage: { input_tokens: 0 } },
      }),
    ];
    expect(aggregateClaudeCost([rows.join("\n")], OPTS)?.topModel).toBe("claude-haiku");
  });
});
