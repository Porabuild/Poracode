import { describe, expect, it } from "vitest";
import { deriveForwardOwner, ForwardOriginPolicy, isForwardOriginAuthority } from "./forwardOrigin";

const originSecret = Buffer.alloc(32, 1).toString("base64url");
const otherOriginSecret = Buffer.alloc(32, 2).toString("base64url");

const forwardId = "01234567-89ab-4cde-8f01-23456789abcd";

// Per-label-valid hostname of 194 chars, over the policy's 193-char cap.
const overlongHostname = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.dd`;

describe("forward origin ownership", () => {
  it("keeps an owner stable while distinguishing reclaimed IDs and different hosts", () => {
    const owner = deriveForwardOwner(originSecret, "host-a");
    expect(deriveForwardOwner(originSecret, "host-a")).toBe(owner);
    expect(deriveForwardOwner(otherOriginSecret, "host-a")).not.toBe(owner);
    expect(deriveForwardOwner(originSecret, "host-b")).not.toBe(owner);
  });

  it("rejects weak or noncanonical secrets and an empty host id", () => {
    expect(() => deriveForwardOwner("password", "host-a")).toThrow(
      "canonical 32-byte origin secret",
    );
    expect(() => deriveForwardOwner(`${originSecret}=`, "host-a")).toThrow(
      "canonical 32-byte origin secret",
    );
    expect(() => deriveForwardOwner(originSecret, "")).toThrow("canonical 32-byte origin secret");
  });

  it("round-trips host and forward in one wildcard-compatible DNS label", () => {
    const policy = new ForwardOriginPolicy("https://apps.example.test:8443/");
    expect(policy.baseUrl).toBe("https://apps.example.test:8443");
    const ownerId = deriveForwardOwner(originSecret, "host-a");
    const origin = new URL(policy.originFor(ownerId, forwardId));
    expect(origin.hostname.split(".")[0]).toHaveLength(59);
    expect(policy.resolveAuthority(origin.host)).toEqual({ ownerId, forwardId });
    expect(policy.resolveAuthority(origin.hostname)).toBeNull();
    expect(policy.resolveAuthority(`${origin.host}.evil.test`)).toBeNull();
    expect(policy.resolveAuthority(`extra.${origin.host}`)).toBeNull();
    expect(policy.resolveAuthority(`user@${origin.host}`)).toBeNull();
    expect(policy.resolveAuthority(`${origin.host}/api`)).toBeNull();
  });

  it("accepts an explicit default HTTPS port without accepting another port", () => {
    const policy = new ForwardOriginPolicy("https://apps.example.test");
    const ownerId = deriveForwardOwner(originSecret, "host-a");
    const hostname = new URL(policy.originFor(ownerId, forwardId)).hostname;
    expect(policy.resolveAuthority(`${hostname}:443`)).toEqual({ ownerId, forwardId });
    expect(policy.resolveAuthority(`${hostname}:80`)).toBeNull();
  });

  it.each([
    "http://apps.example.test",
    "https://user:password@apps.example.test",
    "https://apps.example.test/prefix",
    "https://apps.example.test?query=1",
    "https://apps.example.test#fragment",
    "https://127.0.0.1",
    "https://[::1]",
    "https://*.example.test",
    "https://apps.example.test.",
    "https://foo_bar.example.test",
    "https://-lead.example.test",
    "https://trail-.example.test",
    `https://${overlongHostname}`,
  ])("rejects unsuitable configured origins: %s", (value) => {
    expect(() => new ForwardOriginPolicy(value)).toThrow(
      "Forward base URL must be an HTTPS DNS origin",
    );
  });

  it("rejects malformed or caller-selected labels", () => {
    const policy = new ForwardOriginPolicy("https://apps.example.test");
    const child = `f-${"a".repeat(24)}-${"b".repeat(32)}.apps.example.test`;
    expect(() => policy.originFor("another-host", forwardId)).toThrow(
      "Invalid forward origin identity.",
    );
    expect(() => policy.originFor("a".repeat(24), "../../api")).toThrow(
      "Invalid forward origin identity.",
    );
    expect(() => policy.originFor("a".repeat(24), forwardId.toUpperCase())).toThrow(
      "Invalid forward origin identity.",
    );
    expect(policy.resolveAuthority("f-selected.apps.example.test")).toBeNull();
    expect(policy.resolveAuthority(`${child}.`)).toBeNull();
    expect(policy.resolveAuthority(`${child}:abc`)).toBeNull();
    expect(policy.resolveAuthority("127.0.0.1")).toBeNull();
    expect(policy.resolveAuthority("")).toBeNull();
  });

  it("reserves a minted child label on any domain but rejects near-miss shapes", () => {
    const ownerId = deriveForwardOwner(originSecret, "host-a");
    const label = `f-${ownerId}-${forwardId.replaceAll("-", "")}`;
    // Reservation is deliberately domain- and port-independent: an origin
    // minted under a previous ingress configuration stays reserved after the
    // configuration changes or disappears.
    expect(isForwardOriginAuthority(`${label}.apps.example.test`)).toBe(true);
    expect(isForwardOriginAuthority(`${label}.unrelated.example.org:8443`)).toBe(true);
    expect(isForwardOriginAuthority(label)).toBe(true);
    expect(isForwardOriginAuthority("apps.example.test")).toBe(false);
    expect(isForwardOriginAuthority(`f-${"a".repeat(23)}-${"b".repeat(32)}.x.test`)).toBe(false);
    expect(isForwardOriginAuthority(`f-${"a".repeat(24)}-${"b".repeat(31)}.x.test`)).toBe(false);
    expect(isForwardOriginAuthority(`f-${"a".repeat(24)}-${"b".repeat(32)}-x.y.test`)).toBe(false);
    expect(isForwardOriginAuthority(`user@${label}.x.test`)).toBe(false);
    expect(isForwardOriginAuthority(`${label}.x.test/api`)).toBe(false);
    expect(isForwardOriginAuthority(`${label}.x.test:abc`)).toBe(false);
    expect(isForwardOriginAuthority("")).toBe(false);
  });

  it("matches the configured namespace at any depth and port while rejecting lookalikes", () => {
    const policy = new ForwardOriginPolicy("https://apps.example.test");
    const ownerId = deriveForwardOwner(originSecret, "host-a");
    const label = `f-${ownerId}-${forwardId.replaceAll("-", "")}`;
    const child = `${label}.apps.example.test`;
    expect(policy.containsHostname("apps.example.test")).toBe(true);
    expect(policy.containsHostname("apps.example.test:9999")).toBe(true);
    expect(policy.containsHostname(child)).toBe(true);
    expect(policy.containsHostname(`a.b.${child}`)).toBe(true);
    // A trailing root dot stays in the namespace (bounded error downstream)
    // even though `resolveAuthority` rejects it exactly.
    expect(policy.containsHostname(`${child}.`)).toBe(true);
    expect(policy.containsHostname("notapps.example.test")).toBe(false);
    expect(policy.containsHostname("apps.example.test.evil.test")).toBe(false);
    expect(policy.containsHostname("example.test")).toBe(false);
    expect(policy.containsHostname("user@apps.example.test")).toBe(false);
    expect(policy.containsHostname("apps.example.test:abc")).toBe(false);
    expect(policy.containsHostname("")).toBe(false);
  });
});
