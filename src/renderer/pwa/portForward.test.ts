// @vitest-environment node

import { describe, expect, it } from "vitest";
import { buildEnterUrl, buildRawTcpUrl, isDirectEndpoint } from "./portForward";

describe("PWA port forwarding URLs", () => {
  describe("isDirectEndpoint", () => {
    describe("recognizes direct HTTP endpoints", () => {
      it('"http://192.168.1.10:3200"', () => {
        expect(isDirectEndpoint("http://192.168.1.10:3200")).toBe(true);
      });

      it('"https://desktop.example.test"', () => {
        expect(isDirectEndpoint("https://desktop.example.test")).toBe(false);
      });

      it('"https://relay.example.test/s/desktop-1/"', () => {
        expect(isDirectEndpoint("https://relay.example.test/s/desktop-1/")).toBe(false);
      });
    });
  });

  describe("buildRawTcpUrl", () => {
    it('host "192.168.1.10", port 4100', () => {
      expect(buildRawTcpUrl("192.168.1.10", 4100)).toBe("http://192.168.1.10:4100/");
    });

    it('host "fd7a:115c:a1e0::1", port 4100', () => {
      expect(buildRawTcpUrl("fd7a:115c:a1e0::1", 4100)).toBe("http://[fd7a:115c:a1e0::1]:4100/");
    });

    it('host "[::1]", port 4100', () => {
      expect(buildRawTcpUrl("[::1]", 4100)).toBe("http://[::1]:4100/");
    });
  });

  describe("buildEnterUrl", () => {
    it("a relay URL with a trailing slash and authenticated entry path", () => {
      expect(
        buildEnterUrl("https://relay.example.test/s/desktop-1/", "/forward/fwd-1/enter?fwt=token"),
      ).toBe("https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token");
    });
  });

  it("keeps the relay base path in the enter URL and drops endpoint query parameters", () => {
    // Entry shape is a compatibility boundary: the enter path carries its own
    // single-use token query, so any query on the endpoint must not leak in.
    expect(
      buildEnterUrl(
        "https://relay.example.test/s/desktop-1/?session=abc",
        "/forward/fwd-1/enter?fwt=token",
      ),
    ).toBe("https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token");
  });
});
