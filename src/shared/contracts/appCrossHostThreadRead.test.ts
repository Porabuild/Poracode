import { describe, expect, it } from "vitest";
import {
  encodePortableCrossHostThreadReference,
  encodeBoundCrossHostThreadReference,
  parseBoundCrossHostThreadReference,
  parsePortableCrossHostThreadReference,
} from "./appCrossHostThreadRead";

const reference = {
  sourceHostId: "desktop-ä",
  sourceThreadId: "thread:with/slashes",
  grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
};

function rawReference(json: string): string {
  const bytes = new TextEncoder().encode(json);
  const base64 = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  return `xhost-thread-read:v1.${base64}`;
}

describe("portable cross-host thread references", () => {
  it("round-trips an epoch-bound host receipt without changing v1 parsing", () => {
    const bound = {
      ...reference,
      brokerEpoch: "0529e0a1-37dc-4db8-a167-980e2d2422ea",
      owner: "A".repeat(43),
      responder: "relay" as const,
      proof: "B".repeat(43),
    };
    const encoded = encodeBoundCrossHostThreadReference(bound);
    expect(encoded).toMatch(/^xhost-thread-read:v2\.[A-Za-z0-9_-]+$/u);
    expect(parseBoundCrossHostThreadReference(encoded)).toEqual(bound);
    expect(parsePortableCrossHostThreadReference(encoded)).toEqual(bound);
    for (const invalid of [
      `${encoded}=`,
      "xhost-thread-read:v2._w",
      `xhost-thread-read:v2.${"A".repeat(2_049)}`,
      rawReference(JSON.stringify({ ...bound, extra: true })).replace(":v1.", ":v2."),
      rawReference(JSON.stringify({ ...bound, sourceThreadId: "\u0000" })).replace(":v1.", ":v2."),
      rawReference(
        JSON.stringify({
          owner: bound.owner,
          sourceHostId: bound.sourceHostId,
          sourceThreadId: bound.sourceThreadId,
          grantId: bound.grantId,
          brokerEpoch: bound.brokerEpoch,
          responder: bound.responder,
          proof: bound.proof,
        }),
      ).replace(":v1.", ":v2."),
    ]) {
      expect(parseBoundCrossHostThreadReference(invalid)).toBeUndefined();
      expect(parsePortableCrossHostThreadReference(invalid)).toBeUndefined();
    }
  });
  it("round-trips authenticated host and thread identities without credentials", () => {
    const encoded = encodePortableCrossHostThreadReference(reference);
    expect(encoded).toMatch(/^xhost-thread-read:v1\.[A-Za-z0-9_-]+$/u);
    expect(parsePortableCrossHostThreadReference(encoded)).toEqual(reference);
    expect(encoded).not.toContain(reference.sourceHostId);
  });

  it("refuses legacy, future, malformed, oversized and noncanonical references", () => {
    const valid = encodePortableCrossHostThreadReference(reference);
    for (const invalid of [
      "remote:mac:thread:source",
      valid.replace(":v1.", ":v2."),
      `${valid}=`,
      "xhost-thread-read:v1._w",
      `xhost-thread-read:v1.${"A".repeat(2_049)}`,
      rawReference(JSON.stringify({ ...reference, extra: true })),
      rawReference(JSON.stringify({ ...reference, grantId: "not-random" })),
      rawReference(JSON.stringify({ ...reference, sourceThreadId: "" })),
      rawReference(
        JSON.stringify({
          grantId: reference.grantId,
          sourceHostId: reference.sourceHostId,
          sourceThreadId: reference.sourceThreadId,
        }),
      ),
      rawReference(
        JSON.stringify(reference).replace(
          '"sourceHostId":',
          '"sourceHostId":"other","sourceHostId":',
        ),
      ),
    ]) {
      expect(parsePortableCrossHostThreadReference(invalid)).toBeUndefined();
    }
  });

  it("rejects control characters, invalid grants, and oversized identifiers before encoding", () => {
    expect(() =>
      encodePortableCrossHostThreadReference({ ...reference, grantId: "grant" }),
    ).toThrow("Invalid");
    expect(() =>
      encodePortableCrossHostThreadReference({ ...reference, sourceHostId: "a\u0000b" }),
    ).toThrow("Invalid");
    expect(() =>
      encodePortableCrossHostThreadReference({ ...reference, sourceThreadId: "x".repeat(513) }),
    ).toThrow("Too big");
  });
});
