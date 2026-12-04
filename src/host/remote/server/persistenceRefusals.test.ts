import { describe, expect, it } from "vitest";
import {
  RuntimePersistenceBusyError,
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
  RuntimePersistenceDurableStateUnavailableError,
  RuntimePersistenceGapIdentityError,
} from "@/host/db/runtimePersistenceTypes";
import { DatabaseReadUnavailableError } from "@/host/db/databaseReadProtocol";
import { RemoteHttpError } from "../auth";
import { mapFenceRefusal, mapPersistenceRefusal } from "./persistenceRefusals";

/**
 * Direct tests for the one HTTP mapping in `persistenceRefusals.ts`.
 *
 * These are pure functions: one typed input -> one `RemoteHttpError` outcome,
 * each pinned to its exact code, message, status and retry hint. The route
 * tests keep only the HTTP wiring (status + `Retry-After` header + JSON body)
 * and the effects only a whole-app request can prove (receipts, follow-ups).
 * Per-class mapping decisions live here, at the fastest level that proves them.
 */

/**
 * `RemoteHttpError` is an `Error`, whose `toEqual` compares only `message` and
 * `name`; its meaningful fields are own readonly properties. This small
 * assertion projects exactly those fields so a case can compare the whole
 * outcome with one `toEqual`.
 */
function httpErrorFields(value: unknown): {
  code: string;
  message: string;
  status: number;
  retryAfterMs: number | undefined;
} {
  expect(value).toBeInstanceOf(RemoteHttpError);
  const error = value as RemoteHttpError;
  return {
    code: error.code,
    message: error.message,
    status: error.status,
    retryAfterMs: error.retryAfterMs,
  };
}

describe("mapPersistenceRefusal", () => {
  it("a database read unavailability", () => {
    const input = new DatabaseReadUnavailableError("database read is unavailable right now");
    expect(httpErrorFields(mapPersistenceRefusal(input))).toEqual({
      code: "persistence_read_refused",
      message: "database read is unavailable right now",
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("a degraded thread", () => {
    const input = new RuntimePersistenceDegradedError("t-1", 1, 64, "storage", 500);
    expect(httpErrorFields(mapPersistenceRefusal(input))).toEqual({
      code: "persistence_degraded",
      message:
        "Host storage is degraded: accepted events for this thread could not be committed, so the transcript is refused instead of served short. Retry shortly.",
      status: 503,
      retryAfterMs: 500,
    });
  });

  it("a contaminated thread", () => {
    const input = new RuntimePersistenceContaminatedError("t-1", "thread-bytes", 3, 512, 250);
    expect(httpErrorFields(mapPersistenceRefusal(input))).toEqual({
      code: "persistence_contaminated",
      message:
        'Runtime persistence for thread "t-1" is contaminated (thread-bytes): at least 3 event(s) were refused, so the saved history is incomplete. Use Continue with incomplete history to acknowledge the gap; missing history is not restored. If this option is unavailable, open the thread in a client that supports it.',
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("a busy mutation", () => {
    const input = new RuntimePersistenceBusyError("t-1", "mutation", 250);
    expect(httpErrorFields(mapPersistenceRefusal(input))).toEqual({
      code: "persistence_busy",
      message:
        'Host persistence is busy for thread "t-1" (mutation): too many queued waiters. Retry shortly.',
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("unavailable durable state", () => {
    const input = new RuntimePersistenceDurableStateUnavailableError("t-1", "gap-descriptor");
    expect(httpErrorFields(mapPersistenceRefusal(input))).toEqual({
      code: "persistence_unavailable",
      message:
        'Runtime durable history state is unavailable for thread "t-1" (gap-descriptor); it was refused instead of assuming a clean transcript. Retry shortly.',
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("an invalid gap episode identity (non-retryable, no retry hint)", () => {
    const input = new RuntimePersistenceGapIdentityError("t-1", "missing episode uuid");
    const outcome = mapPersistenceRefusal(input);
    expect(httpErrorFields(outcome)).toEqual({
      code: "persistence_identity_invalid",
      message:
        'Runtime history episode identity for thread "t-1" is invalid: missing episode uuid.',
      status: 500,
      retryAfterMs: undefined,
    });
  });

  it("an unrelated error passes through unchanged (same object)", () => {
    const input = new Error("an unrelated failure");
    expect(mapPersistenceRefusal(input)).toBe(input);
  });
});

describe("mapFenceRefusal", () => {
  it("a contaminated fence", () => {
    expect(
      httpErrorFields(
        mapFenceRefusal("t-1", {
          kind: "contaminated",
          persistSeq: 7,
          reason: "thread-bytes",
          refusedEvents: 3,
          refusedBytes: 512,
        }),
      ),
    ).toEqual({
      code: "persistence_contaminated",
      message:
        'Runtime persistence for thread "t-1" is contaminated (thread-bytes): at least 3 event(s) were refused, so the saved history is incomplete. Use Continue with incomplete history to acknowledge the gap; missing history is not restored. If this option is unavailable, open the thread in a client that supports it.',
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("a degraded fence", () => {
    expect(
      httpErrorFields(
        mapFenceRefusal("t-1", { kind: "degraded", persistSeq: 7, errorClass: "storage" }),
      ),
    ).toEqual({
      code: "persistence_degraded",
      message:
        'Host persistence refused a cursor-consistent read for thread "t-1": accepted events could not be committed. Retry shortly.',
      status: 503,
      retryAfterMs: 250,
    });
  });

  it("a cancelled fence", () => {
    expect(httpErrorFields(mapFenceRefusal("t-1", { kind: "cancelled", persistSeq: 7 }))).toEqual({
      code: "persistence_read_refused",
      message:
        'Host persistence refused a cursor-consistent read for thread "t-1": a reset cancelled the read. Retry shortly.',
      status: 503,
      retryAfterMs: 100,
    });
  });

  it("a deadline fence", () => {
    expect(httpErrorFields(mapFenceRefusal("t-1", { kind: "deadline", persistSeq: 7 }))).toEqual({
      code: "persistence_read_refused",
      message:
        'Host persistence refused a cursor-consistent read for thread "t-1": the read barrier deadline elapsed. Retry shortly.',
      status: 503,
      retryAfterMs: 100,
    });
  });
});
