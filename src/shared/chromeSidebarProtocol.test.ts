import { describe, expect, it } from "vitest";
import { isBrowserExtensionReachableEndpoint } from "./chromeSidebarProtocol";

describe("isBrowserExtensionReachableEndpoint", () => {
  it("an http localhost endpoint", () => {
    const endpoint = "http://localhost:8787";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(true);
  });

  it("an http 127.0.0.1 endpoint", () => {
    const endpoint = "http://127.0.0.1:8787/";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(true);
  });

  it("an http IPv6 loopback endpoint", () => {
    const endpoint = "http://[::1]:8787";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(true);
  });

  it("an https loopback endpoint", () => {
    const endpoint = "https://localhost:8787";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });

  it("an http LAN endpoint", () => {
    const endpoint = "http://192.168.1.20:8787";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });

  it("an http any-interface endpoint", () => {
    const endpoint = "http://0.0.0.0:8787";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });

  it("an http hostname that begins with localhost", () => {
    const endpoint = "http://localhost.evil.com";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });

  it("an http userinfo spoof of localhost", () => {
    const endpoint = "http://localhost@evil.com";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });

  it("a string that is not a URL", () => {
    const endpoint = "not a url";
    expect(isBrowserExtensionReachableEndpoint(endpoint)).toBe(false);
  });
});
