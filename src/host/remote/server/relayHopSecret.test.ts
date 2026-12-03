import { describe, expect, it } from "vitest";
import {
  RELAY_LOOPBACK_HOP_HEADER,
  hasRelayLoopbackHopMarker,
  relayLoopbackHopSecret,
  resetRelayLoopbackHopSecretForTests,
  stripUnauthenticatedRelayHopMarker,
} from "./relayHopSecret";

describe("relay hop secret", () => {
  it("treats a literal 1 as unauthenticated and strips it", () => {
    resetRelayLoopbackHopSecretForTests();
    const headers = { [RELAY_LOOPBACK_HOP_HEADER]: "1" };
    expect(hasRelayLoopbackHopMarker({ headers })).toBe(false);
    stripUnauthenticatedRelayHopMarker(headers);
    expect(headers[RELAY_LOOPBACK_HOP_HEADER]).toBeUndefined();
  });

  it("keeps this process's secret and recognizes it", () => {
    resetRelayLoopbackHopSecretForTests();
    const secret = relayLoopbackHopSecret();
    const headers = { [RELAY_LOOPBACK_HOP_HEADER]: secret };
    expect(hasRelayLoopbackHopMarker({ headers })).toBe(true);
    stripUnauthenticatedRelayHopMarker(headers);
    expect(headers[RELAY_LOOPBACK_HOP_HEADER]).toBe(secret);
  });

  it("rejects and strips a forged secret of the same length", () => {
    resetRelayLoopbackHopSecretForTests();
    const secret = relayLoopbackHopSecret();
    const forged = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
    expect(forged).not.toBe(secret);
    expect(forged).toHaveLength(secret.length);
    const forgedHeaders = { [RELAY_LOOPBACK_HOP_HEADER]: forged };
    const validHeaders = { [RELAY_LOOPBACK_HOP_HEADER]: secret };
    expect(hasRelayLoopbackHopMarker({ headers: forgedHeaders })).toBe(false);
    expect(hasRelayLoopbackHopMarker({ headers: validHeaders })).toBe(true);
    stripUnauthenticatedRelayHopMarker(forgedHeaders);
    stripUnauthenticatedRelayHopMarker(validHeaders);
    expect(forgedHeaders[RELAY_LOOPBACK_HOP_HEADER]).toBeUndefined();
    expect(validHeaders[RELAY_LOOPBACK_HOP_HEADER]).toBe(secret);
  });

  it("treats an empty header value as absent and strips it", () => {
    resetRelayLoopbackHopSecretForTests();
    relayLoopbackHopSecret();
    const headers = { [RELAY_LOOPBACK_HOP_HEADER]: "" };
    expect(hasRelayLoopbackHopMarker({ headers })).toBe(false);
    stripUnauthenticatedRelayHopMarker(headers);
    expect(headers[RELAY_LOOPBACK_HOP_HEADER]).toBeUndefined();
  });
});
