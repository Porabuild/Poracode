import { describe, expect, it } from "vitest";
import {
  SUPERVISOR_EVENT_BACKPRESSURE_VERSION,
  canonicalFlowSeqOf,
  isSupervisorFlowControl,
  isSupervisorFlowControlCapabilities,
} from "./events";

/**
 * B1 compatibility boundary: the supervisor discriminates flow-control
 * messages by `control` and ignores unknown values, and the host only sends
 * `set-event-backpressure` to a peer that advertised version 1. These guards
 * are the shared half of that contract.
 */
describe("supervisor flow-control guards", () => {
  it("isSupervisorFlowControl accepts set-output-backpressure with paused true", () => {
    expect(isSupervisorFlowControl({ control: "set-output-backpressure", paused: true })).toBe(
      true,
    );
  });

  it("isSupervisorFlowControl accepts set-event-backpressure with a degraded reason", () => {
    expect(
      isSupervisorFlowControl({
        control: "set-event-backpressure",
        paused: true,
        reason: "host-persistence-degraded",
      }),
    ).toBe(true);
  });

  it("isSupervisorFlowControl rejects set-future-control", () => {
    expect(isSupervisorFlowControl({ control: "set-future-control", paused: true })).toBe(false);
  });

  it("isSupervisorFlowControl rejects set-event-backpressure without paused", () => {
    expect(isSupervisorFlowControl({ control: "set-event-backpressure" })).toBe(false);
  });

  it("isSupervisorFlowControl rejects a startThread request", () => {
    expect(isSupervisorFlowControl({ id: "req", type: "startThread", payload: {} })).toBe(false);
  });

  it("isSupervisorFlowControl rejects null", () => {
    expect(isSupervisorFlowControl(null)).toBe(false);
  });

  it("isSupervisorFlowControlCapabilities accepts the full version-1 advertisement with byte and canonical limits", () => {
    expect(
      isSupervisorFlowControlCapabilities({
        kind: "supervisor-flow-control-capabilities",
        versions: [SUPERVISOR_EVENT_BACKPRESSURE_VERSION],
        maxInFlightBytes: 14 * 1024 * 1024,
        maxEnvelopeBytes: 8 * 1024 * 1024,
        supportsCanonicalCredit: true,
        canonicalFlowGeneration: "boot-1",
      }),
    ).toBe(true);
  });

  it("isSupervisorFlowControlCapabilities rejects a versions-only advertisement", () => {
    expect(
      isSupervisorFlowControlCapabilities({
        kind: "supervisor-flow-control-capabilities",
        versions: ["1"],
      }),
    ).toBe(false);
  });

  it("isSupervisorFlowControlCapabilities rejects a thread-reset event", () => {
    expect(isSupervisorFlowControlCapabilities({ type: "thread-reset", threadId: "t1" })).toBe(
      false,
    );
  });

  it("isSupervisorFlowControl accepts ack-canonical-flow with ackSeq 7 and generation boot-1", () => {
    expect(
      isSupervisorFlowControl({
        control: "ack-canonical-flow",
        ackSeq: 7,
        generation: "boot-1",
      }),
    ).toBe(true);
  });

  it("isSupervisorFlowControl rejects ack-canonical-flow without a generation", () => {
    expect(isSupervisorFlowControl({ control: "ack-canonical-flow", ackSeq: 7 })).toBe(false);
  });

  it("isSupervisorFlowControl rejects ack-canonical-flow with an empty generation", () => {
    expect(
      isSupervisorFlowControl({ control: "ack-canonical-flow", ackSeq: 7, generation: "" }),
    ).toBe(false);
  });

  it("isSupervisorFlowControl rejects ack-canonical-flow with a string ackSeq", () => {
    expect(
      isSupervisorFlowControl({ control: "ack-canonical-flow", ackSeq: "7", generation: "g" }),
    ).toBe(false);
  });

  it("canonicalFlowSeqOf returns undefined without a flowSeq", () => {
    expect(canonicalFlowSeqOf({ type: "thread-runtime-events", threadId: "t1", events: [] })).toBe(
      undefined,
    );
  });

  it("canonicalFlowSeqOf extracts flowSeq 3", () => {
    expect(
      canonicalFlowSeqOf({
        type: "thread-runtime-events",
        threadId: "t1",
        events: [],
        flowSeq: 3,
      }),
    ).toBe(3);
  });

  it("canonicalFlowSeqOf rejects flowSeq 0", () => {
    expect(
      canonicalFlowSeqOf({
        type: "thread-runtime-events",
        threadId: "t1",
        events: [],
        flowSeq: 0,
      }),
    ).toBe(undefined);
  });

  it("canonicalFlowSeqOf rejects a fractional flowSeq 1.5", () => {
    expect(
      canonicalFlowSeqOf({
        type: "thread-runtime-events",
        threadId: "t1",
        events: [],
        flowSeq: 1.5,
      }),
    ).toBe(undefined);
  });

  it("canonicalFlowSeqOf returns undefined for a thread-state event cast as never", () => {
    expect(canonicalFlowSeqOf({ type: "thread-state", threadId: "t1" } as never)).toBe(undefined);
  });
});
