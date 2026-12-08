import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  parsePortableCrossHostThreadReference,
  type CrossHostReadRelayCancel,
  type CrossHostReadRelayRequest,
  type CrossHostReadRelayResult,
} from "@/shared/contracts/appCrossHostThreadRead";
import { CrossHostThreadReadRelay } from "./crossHostThreadReadRelay";

const nonce = "f23073ab-110d-4745-a574-219634e1b080";
const otherNonce = "12120d76-5adc-44e1-84a8-07aef423bcb9";
const grantId = "5704a46b-a965-44fe-983e-e00a0d2288b0";
const registration = {
  socketNonce: nonce,
  targetThreadId: "target-thread",
  responder: "relay" as const,
  sourceHostId: "source-host",
  sourceThreadId: "source-thread",
  grantId,
  ttlMs: 60_000,
};
const request = (reference: string) => ({
  version: 1 as const,
  threadId: reference,
  before: 12,
  limit: 2,
});

function reply(frame: CrossHostReadRelayRequest): CrossHostReadRelayResult {
  return {
    type: "cross-host-read-result",
    requestId: frame.requestId,
    targetThreadId: frame.targetThreadId,
    reference: frame.reference,
    grantId: frame.grantId,
    outcome: {
      status: "ok",
      page: {
        threadId: frame.reference,
        messageCount: 1,
        nextCursor: 6,
        items: [
          { itemId: "i", role: "user", type: "user_message", state: "completed", text: "hi" },
        ],
      },
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("cross-host read relay broker", () => {
  it("reclaims expired owners while refusing to rebind their durable grants", () => {
    vi.useFakeTimers();
    const granted = new Set<string>();
    const relay = new CrossHostThreadReadRelay();
    relay.connect("session-a", nonce, () => true);
    relay.connect("session-b", otherNonce, () => true);
    for (let index = 0; index < 4096; index += 1) {
      const id = randomUUID();
      const ref = relay.register("session-a", { ...registration, grantId: id });
      expect(ref).toBeDefined();
      granted.add(ref!);
    }
    const nextId = randomUUID();
    const next = { ...registration, grantId: nextId };
    expect(relay.register("session-a", next)).toBeUndefined();
    vi.advanceTimersByTime(60_001);
    const oldReference = granted.values().next().value!;
    const oldGrant = parsePortableCrossHostThreadReference(oldReference)!;
    expect(
      relay.register("session-b", {
        ...registration,
        socketNonce: otherNonce,
        reference: oldReference,
        grantId: oldGrant.grantId,
      }),
    ).toBeUndefined();
    expect(relay.register("session-a", next)).toBeDefined();
    expect(
      relay.register("session-a", {
        ...registration,
        reference: oldReference,
        grantId: oldGrant.grantId,
      }),
    ).toBe(oldReference);
  });
  it("retains responder ownership across disconnect and refuses old grants after restart", () => {
    const relay = new CrossHostThreadReadRelay();
    const disconnect = relay.connect("session-a", nonce, () => true);
    const reference = relay.register("session-a", registration)!;
    disconnect();
    relay.connect("session-b", otherNonce, () => true);
    expect(
      relay.register("session-b", { ...registration, reference, socketNonce: otherNonce }),
    ).toBeUndefined();
    relay.connect("session-a", otherNonce, () => true);
    expect(
      relay.register("session-a", { ...registration, reference, socketNonce: otherNonce }),
    ).toBe(reference);
    const restarted = new CrossHostThreadReadRelay();
    restarted.connect("session-a", nonce, () => true);
    expect(restarted.register("session-a", { ...registration, reference })).toBeUndefined();
  });

  it("rejects an overlapping stale socket after a newer generation refreshes the same receipt", () => {
    const relay = new CrossHostThreadReadRelay();
    const disconnectOld = relay.connect("session-a", nonce, () => true);
    const reference = relay.register("session-a", registration)!;
    const disconnectNew = relay.connect("session-a", otherNonce, () => true);
    expect(
      relay.register("session-a", { ...registration, reference, socketNonce: otherNonce }),
    ).toBe(reference);
    expect(relay.register("session-a", { ...registration, reference })).toBeUndefined();
    disconnectNew();
    expect(relay.register("session-a", { ...registration, reference })).toBeUndefined();
    disconnectOld();
  });
  it("requires the matching authenticated socket and reference fields", () => {
    const relay = new CrossHostThreadReadRelay();
    const send = vi.fn<(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean>(
      () => true,
    );
    relay.connect("session-a", nonce, send);
    relay.connect("session-b", otherNonce, send);
    expect(relay.register("session-b", registration)).toBeUndefined();
    const reference = relay.register("session-a", registration)!;
    expect(
      relay.register("session-a", { ...registration, reference, sourceHostId: "other" }),
    ).toBeUndefined();
    expect(
      relay.register("session-b", { ...registration, reference, socketNonce: otherNonce }),
    ).toBeUndefined();
    expect(relay.hasBinding("target-thread", reference)).toBe(true);
    expect(relay.hasBinding("other-thread", reference)).toBe(false);
  });

  it("keeps managed responders distinct from relay registrations", () => {
    const relay = new CrossHostThreadReadRelay();
    relay.connect("operator-a", nonce, () => true);
    relay.connect("operator-b", otherNonce, () => true);
    const managed = {
      targetThreadId: registration.targetThreadId,
      sourceHostId: registration.sourceHostId,
      sourceThreadId: registration.sourceThreadId,
      grantId: registration.grantId,
      ttlMs: registration.ttlMs,
      responder: "managed" as const,
    };
    const reference = relay.register("operator-a", managed)!;
    expect(relay.responder("target-thread", reference)).toBe("managed");
    expect(
      relay.register("operator-b", { ...registration, reference, socketNonce: otherNonce }),
    ).toBeUndefined();
    expect(relay.register("operator-a", { ...registration, reference })).toBeUndefined();
    expect(relay.register("operator-a", { ...managed, reference })).toBe(reference);
    expect(relay.responder("other-thread", reference)).toBeUndefined();
    const freshOther = relay.register("operator-b", managed);
    expect(freshOther).toBeDefined();
    expect(freshOther).not.toBe(reference);
    expect(new CrossHostThreadReadRelay().responder("target-thread", reference)).toBeUndefined();
  });

  it("accepts one matching reply from the registered socket and preserves the cursor", async () => {
    const relay = new CrossHostThreadReadRelay();
    const send = vi.fn<(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean>(
      () => true,
    );
    relay.connect("session-a", nonce, send);
    relay.connect("session-b", otherNonce, () => true);
    const reference = relay.register("session-a", registration)!;
    const pending = relay.read("target-thread", request(reference));
    const frame = send.mock.calls[0]?.[0] as unknown as CrossHostReadRelayRequest;
    const result = reply(frame);
    relay.respond("session-b", otherNonce, result);
    relay.respond("session-a", nonce, { ...result, targetThreadId: "other" });
    relay.respond("session-a", nonce, result);
    await expect(pending).resolves.toMatchObject({ nextCursor: 6, messageCount: 1 });
    relay.respond("session-a", nonce, result);
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends cancellation and ignores late replies", async () => {
    const relay = new CrossHostThreadReadRelay();
    const send = vi.fn<(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean>(
      () => true,
    );
    relay.connect("session-a", nonce, send);
    const reference = relay.register("session-a", registration)!;
    const controller = new AbortController();
    const pending = relay.read("target-thread", request(reference), controller.signal);
    const frame = send.mock.calls[0]?.[0] as unknown as CrossHostReadRelayRequest;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(send.mock.calls[1]?.[0]).toMatchObject({ type: "cross-host-read-cancel" });
    relay.respond("session-a", nonce, reply(frame));
  });

  it("times out, rejects disconnected sockets, and allows explicit reconnect registration", async () => {
    vi.useFakeTimers();
    const relay = new CrossHostThreadReadRelay();
    const send = vi.fn<(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean>(
      () => true,
    );
    const disconnect = relay.connect("session-a", nonce, send);
    const reference = relay.register("session-a", { ...registration, ttlMs: 120_000 })!;
    const pending = relay.read("target-thread", request(reference));
    const rejection = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await rejection).toMatchObject({ code: "timeout" });
    expect(send.mock.calls[1]?.[0]).toMatchObject({ type: "cross-host-read-cancel" });
    relay.register("session-a", { ...registration, reference });
    const disconnected = relay.read("target-thread", request(reference));
    disconnect();
    await expect(disconnected).rejects.toMatchObject({ code: "unavailable" });
    await expect(relay.read("target-thread", request(reference))).rejects.toMatchObject({
      code: "unavailable",
    });
    relay.connect("session-a", otherNonce, send);
    expect(
      relay.register("session-a", { ...registration, reference, socketNonce: otherNonce }),
    ).toBe(reference);
  });

  it("rejects invalid cursors and oversized replies", async () => {
    const relay = new CrossHostThreadReadRelay();
    const send = vi.fn<(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean>(
      () => true,
    );
    relay.connect("session-a", nonce, send);
    const reference = relay.register("session-a", registration)!;
    const pending = relay.read("target-thread", request(reference));
    const frame = send.mock.calls[0]?.[0] as unknown as CrossHostReadRelayRequest;
    const invalid = reply(frame);
    if (invalid.outcome.status !== "ok") throw new Error("fixture");
    invalid.outcome.page.nextCursor = 12;
    relay.respond("session-a", nonce, invalid);
    await expect(pending).rejects.toMatchObject({ code: "500" });
    const oversized = relay.read("target-thread", request(reference));
    const oversizedFrame = send.mock.calls[1]![0] as CrossHostReadRelayRequest;
    const oversizedReply = reply(oversizedFrame);
    if (oversizedReply.outcome.status !== "ok") throw new Error("fixture");
    oversizedReply.outcome.page.items[0]!.text = "x".repeat(600_000);
    relay.respond("session-a", nonce, oversizedReply);
    await expect(oversized).rejects.toMatchObject({ code: "500" });
  });
});
