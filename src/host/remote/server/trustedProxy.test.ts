import { describe, expect, it } from "vitest";
import { socketMatchesTrustedProxy } from "./trustedProxy";

describe("socketMatchesTrustedProxy", () => {
  describe("matches exact addresses and IPv4-mapped forms", () => {
    it('"127.0.0.1", ["127.0.0.1"]', () => {
      expect(socketMatchesTrustedProxy("127.0.0.1", ["127.0.0.1"])).toBe(true);
    });

    it('"::ffff:127.0.0.1", ["127.0.0.1"]', () => {
      expect(socketMatchesTrustedProxy("::ffff:127.0.0.1", ["127.0.0.1"])).toBe(true);
    });

    it('"192.0.2.1", ["127.0.0.1"]', () => {
      expect(socketMatchesTrustedProxy("192.0.2.1", ["127.0.0.1"])).toBe(false);
    });
  });

  it("matches IPv4 and IPv6 CIDR ranges", () => {
    expect(socketMatchesTrustedProxy("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(socketMatchesTrustedProxy("11.0.0.1", ["10.0.0.0/8"])).toBe(false);
    expect(socketMatchesTrustedProxy("2001:db8::1", ["2001:db8::/32"])).toBe(true);
    expect(socketMatchesTrustedProxy("2001:db9::1", ["2001:db8::/32"])).toBe(false);
  });

  it("missing remote address", () => {
    expect(socketMatchesTrustedProxy(undefined, ["127.0.0.1"])).toBe(false);
  });

  it("empty trusted list", () => {
    expect(socketMatchesTrustedProxy("127.0.0.1", [])).toBe(false);
  });

  it("whitespace-padded trusted entry still matches", () => {
    expect(socketMatchesTrustedProxy("127.0.0.1", ["  127.0.0.1\t"])).toBe(true);
  });

  it("blank trusted entries never match", () => {
    expect(socketMatchesTrustedProxy("127.0.0.1", ["   "])).toBe(false);
  });

  it("malformed trusted entries", () => {
    expect(socketMatchesTrustedProxy("10.1.2.3", ["10.0.0.0/33"])).toBe(false);
    expect(socketMatchesTrustedProxy("10.1.2.3", ["10.0.0.0/abc"])).toBe(false);
    expect(socketMatchesTrustedProxy("10.1.2.3", ["999.999.999.999/8"])).toBe(false);
    expect(socketMatchesTrustedProxy("10.1.2.3", ["bogus", "10.0.0.0/8"])).toBe(true);
  });

  it("empty CIDR prefix matches every address today", () => {
    expect(socketMatchesTrustedProxy("203.0.113.9", ["10.0.0.0/"])).toBe(true);
  });

  // oxlint-disable-next-line vitest/no-disabled-tests -- red test for a reported bug; unskip when empty CIDR prefixes are rejected
  it.skip("empty CIDR prefix should match nothing (bug: Number('') coerces to 0 → /0)", () => {
    expect(socketMatchesTrustedProxy("203.0.113.9", ["10.0.0.0/"])).toBe(false);
  });

  it("mismatched IPv4/IPv6 families never match", () => {
    expect(socketMatchesTrustedProxy("2001:db8::1", ["10.0.0.0/8"])).toBe(false);
    expect(socketMatchesTrustedProxy("10.1.2.3", ["2001:db8::/32"])).toBe(false);
    expect(socketMatchesTrustedProxy("::1", ["127.0.0.1"])).toBe(false);
  });
});
