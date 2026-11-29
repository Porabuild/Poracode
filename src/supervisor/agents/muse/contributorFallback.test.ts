import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";

const event = (value: RuntimeEvent): RuntimeEvent => value;
import {
  isMuseContributorRejection,
  isMuseContributorRejectionMessage,
  isMuseContributorRetryEligible,
} from "./contributorFallback";

const LIVE_MESSAGE =
  "model `muse-ember-1.0` does not exist or you lack access [request_id=293a3a8e-048b-478a-8f8d-3d2ca379d86a]";

describe("isMuseContributorRejectionMessage", () => {
  it("matches the live 1.4.25 spelling for the selected base", () => {
    expect(isMuseContributorRejectionMessage(LIVE_MESSAGE, "muse-ember-1.0")).toBe(true);
  });

  it("matches a saved alias of the same model", () => {
    expect(
      isMuseContributorRejectionMessage(
        "model `muse-ember-1.0-contributor` does not exist or you lack access",
        "muse-ember-1.0-contributor",
      ),
    ).toBe(true);
  });

  it("accepts the bare and backticked forms without a request id", () => {
    expect(
      isMuseContributorRejectionMessage(
        "model muse-ember-1.0 does not exist or you lack access",
        "muse-ember-1.0",
      ),
    ).toBe(true);
    expect(
      isMuseContributorRejectionMessage(
        "model `muse-ember-1.0` does not exist or you lack access.",
        "muse-ember-1.0",
      ),
    ).toBe(true);
  });

  it("rejects quota, auth, and other-model text", () => {
    expect(
      isMuseContributorRejectionMessage("quota exceeded for muse-ember-1.0", "muse-ember-1.0"),
    ).toBe(false);
    expect(
      isMuseContributorRejectionMessage(
        "model `muse-other-9.9` does not exist or you lack access",
        "muse-ember-1.0",
      ),
    ).toBe(false);
    expect(
      isMuseContributorRejectionMessage(
        "network error while calling muse-ember-1.0",
        "muse-ember-1.0",
      ),
    ).toBe(false);
  });
});

describe("isMuseContributorRejection", () => {
  it("requires modelError, retryable:false, and the exact sentence", () => {
    const base = { kind: "modelError", message: LIVE_MESSAGE, retryable: false };
    expect(isMuseContributorRejection(base, "muse-ember-1.0")).toBe(true);
    expect(isMuseContributorRejection({ ...base, kind: "authRequired" }, "muse-ember-1.0")).toBe(
      false,
    );
    expect(isMuseContributorRejection({ ...base, retryable: true }, "muse-ember-1.0")).toBe(false);
    expect(isMuseContributorRejection(undefined, "muse-ember-1.0")).toBe(false);
  });
});

describe("isMuseContributorRetryEligible", () => {
  // The typed pre-terminal hook IS this attempt's terminal, so recorded
  // evidence never contains one.
  const userRow = [
    event({ type: "turn.started", threadId: "thread-1", turnId: "turn-1" }),
    event({ type: "item.started", threadId: "thread-1", itemId: "u1", itemType: "user_message" }),
    event({ type: "item.completed", threadId: "thread-1", itemId: "u1" }),
  ];

  it("allows a pre-terminal attempt carrying only the prompt echo", () => {
    expect(isMuseContributorRetryEligible({ events: userRow, touched: false })).toBe(true);
    expect(isMuseContributorRetryEligible({ events: [], touched: false })).toBe(true);
  });

  it("rejects any assistant, reasoning, or tool item", () => {
    for (const itemType of ["assistant_message", "reasoning", "tool_call"] as const) {
      expect(
        isMuseContributorRetryEligible({
          events: [
            ...userRow,
            event({ type: "item.started", threadId: "thread-1", itemId: "x", itemType }),
          ],
          touched: false,
        }),
      ).toBe(false);
    }
  });

  it("rejects usage, requests, deltas, and an extra user row", () => {
    expect(
      isMuseContributorRetryEligible({
        events: [
          ...userRow,
          event({
            type: "usage.spent",
            threadId: "thread-1",
            usage: {
              counterKind: "per-call",
              counter: 1,
              scopeId: "s",
              epoch: 0,
              sampleId: "a",
            },
          }),
        ],
        touched: false,
      }),
    ).toBe(false);
    expect(
      isMuseContributorRetryEligible({
        events: [
          ...userRow,
          event({
            type: "request.opened",
            threadId: "thread-1",
            requestId: "r1",
            requestType: "tool_call_approval",
            payload: { summary: "run" },
          }),
        ],
        touched: false,
      }),
    ).toBe(false);
    expect(
      isMuseContributorRetryEligible({
        events: [
          ...userRow,
          event({
            type: "content.delta",
            threadId: "thread-1",
            itemId: "x",
            stream: "assistant_text",
            delta: "hi",
          }),
        ],
        touched: false,
      }),
    ).toBe(false);
    expect(
      isMuseContributorRetryEligible({
        events: [
          ...userRow,
          event({
            type: "item.started",
            threadId: "thread-1",
            itemId: "u2",
            itemType: "user_message",
          }),
        ],
        touched: false,
      }),
    ).toBe(false);
  });

  it("rejects any terminal already recorded, and any unknown activity", () => {
    expect(
      isMuseContributorRetryEligible({
        events: [
          ...userRow,
          event({
            type: "turn.completed",
            threadId: "thread-1",
            turnId: "turn-0",
            state: "failed",
          }),
        ],
        touched: false,
      }),
    ).toBe(false);
    expect(
      isMuseContributorRetryEligible({
        events: [...userRow, event({ type: "warning", threadId: "thread-1", message: "hm" })],
        touched: false,
      }),
    ).toBe(false);
  });

  it("accepts a completion-only echo of the caller's optimistic user id", () => {
    // Real renderer path: canonicalMapping suppresses item.started for a known
    // optimistic id and emits only item.completed, so evidence is a start plus
    // that single completion.
    expect(
      isMuseContributorRetryEligible({
        events: [
          event({ type: "turn.started", threadId: "thread-1", turnId: "turn-1" }),
          event({ type: "item.completed", threadId: "thread-1", itemId: "optimistic-1" }),
        ],
        touched: false,
        userMessageItemId: "optimistic-1",
      }),
    ).toBe(true);
    // A different user item — a steer or a second prompt — still disarms.
    expect(
      isMuseContributorRetryEligible({
        events: [event({ type: "item.completed", threadId: "thread-1", itemId: "other-1" })],
        touched: false,
        userMessageItemId: "optimistic-1",
      }),
    ).toBe(false);
    // So does real work alongside the echo.
    expect(
      isMuseContributorRetryEligible({
        events: [
          event({ type: "item.completed", threadId: "thread-1", itemId: "optimistic-1" }),
          event({
            type: "item.started",
            threadId: "thread-1",
            itemId: "assistant-1",
            itemType: "assistant_message",
          }),
        ],
        touched: false,
        userMessageItemId: "optimistic-1",
      }),
    ).toBe(false);
  });

  it("rejects a steer or Stop", () => {
    expect(isMuseContributorRetryEligible({ events: userRow, touched: true })).toBe(false);
  });
});
