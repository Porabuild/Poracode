import { describe, expect, it } from "vitest";
import {
  authenticateHostControlRequest,
  createHostControlRequestProof,
  createHostControlResponseProof,
  verifyHostControlResponse,
} from "./hostControlAuth";

const secret = Buffer.alloc(32, 21).toString("base64url");
const otherSecret = Buffer.alloc(32, 22).toString("base64url");
const now = 1_789_000_000_000;
const input = {
  method: "POST",
  path: "/control",
  authority: "127.0.0.1:43123",
  body: Buffer.from('{"operation":"describe"}'),
};

describe("local owner request and response proofs", () => {
  it("proves both peers without sending the discovery secret", () => {
    const authorization = createHostControlRequestProof(secret, input, now);
    expect(authorization).not.toContain(secret);
    expect(authenticateHostControlRequest(secret, { ...input, authorization }, now)).toBe(true);
    const reply = Buffer.from('{"ok":true}');
    const proof = createHostControlResponseProof(secret, authorization, 200, reply);
    expect(verifyHostControlResponse(secret, authorization, 200, reply, proof)).toBe(true);
  });

  it.each([
    { method: "GET" },
    { path: "/other" },
    { authority: "127.0.0.1:43124" },
    { body: Buffer.from('{"operation":"issue-pairing"}') },
  ])("rejects request tampering (%j)", (changed) => {
    const authorization = createHostControlRequestProof(secret, input, now);
    expect(
      authenticateHostControlRequest(secret, { ...input, ...changed, authorization }, now),
    ).toBe(false);
  });

  it.each([-5_001, 1_001])("rejects a proof outside its same-host time window (%s)", (offset) => {
    const authorization = createHostControlRequestProof(secret, input, now + offset);
    expect(authenticateHostControlRequest(secret, { ...input, authorization }, now)).toBe(false);
  });

  it("accepts a proof exactly on either edge of its window", () => {
    const oldest = createHostControlRequestProof(secret, input, now - 5_000);
    const newest = createHostControlRequestProof(secret, input, now + 1_000);
    expect(authenticateHostControlRequest(secret, { ...input, authorization: oldest }, now)).toBe(
      true,
    );
    expect(authenticateHostControlRequest(secret, { ...input, authorization: newest }, now)).toBe(
      true,
    );
  });

  it("refuses the old raw bearer, another credential and malformed proof material", () => {
    const authorization = createHostControlRequestProof(otherSecret, input, now);
    expect(authenticateHostControlRequest(secret, { ...input, authorization }, now)).toBe(false);
    for (const invalid of [
      undefined,
      `Bearer ${secret}`,
      "Poracode-Control invalid",
      `${authorization} `,
    ])
      expect(
        authenticateHostControlRequest(secret, { ...input, authorization: invalid }, now),
      ).toBe(false);
  });

  it("prevents reflected, stale-call and modified responses", () => {
    const authorization = createHostControlRequestProof(secret, input, now);
    const nextCall = createHostControlRequestProof(secret, input, now);
    const reply = Buffer.from('{"ok":true}');
    const proof = createHostControlResponseProof(secret, authorization, 200, reply);
    expect(
      verifyHostControlResponse(secret, authorization, 200, reply, authorization.split(".").at(-1)),
    ).toBe(false);
    expect(verifyHostControlResponse(secret, nextCall, 200, reply, proof)).toBe(false);
    expect(verifyHostControlResponse(secret, authorization, 500, reply, proof)).toBe(false);
    expect(
      verifyHostControlResponse(secret, authorization, 200, Buffer.from('{"ok":false}'), proof),
    ).toBe(false);
    expect(verifyHostControlResponse(otherSecret, authorization, 200, reply, proof)).toBe(false);
    expect(verifyHostControlResponse(secret, authorization, 200, reply, undefined)).toBe(false);
  });

  it("refuses a malformed response proof instead of throwing", () => {
    const authorization = createHostControlRequestProof(secret, input, now);
    const reply = Buffer.from('{"ok":true}');
    expect(verifyHostControlResponse(secret, authorization, 200, reply, "forged")).toBe(false);
  });

  it("rejects a noncanonical base64url response proof that decodes identically", () => {
    const reply = Buffer.from("ok");
    const canonical = createHostControlResponseProof(secret, "auth", 200, reply);
    expect(canonical).toBe("Dp2qP_m8J2igx5GHj6uBC5diivwW7ZKdB-QN0kr74_g");
    expect(verifyHostControlResponse(secret, "auth", 200, reply, canonical)).toBe(true);
    expect(
      verifyHostControlResponse(
        secret,
        "auth",
        200,
        reply,
        "Dp2qP_m8J2igx5GHj6uBC5diivwW7ZKdB-QN0kr74_h",
      ),
    ).toBe(false);
  });

  it.each([
    { issuedAt: 0, label: "zero" },
    { issuedAt: now + 0.5, label: "fractional" },
    { issuedAt: Number.MAX_SAFE_INTEGER + 1, label: "an unsafe integer" },
  ])("rejects issuedAt that is $label at proof creation", ({ issuedAt }) => {
    expect(() => createHostControlRequestProof(secret, input, issuedAt)).toThrow(
      new Error("Invalid host control proof parameters."),
    );
  });

  it.each([
    { nonce: "short", label: "too short" },
    { nonce: `${"A".repeat(42)}B`, label: "bad last character" },
  ])("rejects a nonce that is $label at proof creation", ({ nonce }) => {
    expect(() => createHostControlRequestProof(secret, input, now, nonce)).toThrow(
      new Error("Invalid host control proof parameters."),
    );
  });

  it.each([
    { badSecret: "not-a-secret", label: "not base64url" },
    { badSecret: `${"A".repeat(42)}B`, label: "bad last character" },
  ])("rejects a secret that is $label at proof creation", ({ badSecret }) => {
    expect(() => createHostControlRequestProof(badSecret, input, now)).toThrow(
      new Error("Invalid host control credential."),
    );
  });
});
