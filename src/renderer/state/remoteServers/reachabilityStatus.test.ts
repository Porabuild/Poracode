// @vitest-environment node

import { describe, expect, it } from "vitest";
import { isRemoteProjectStatusUnreachable } from "./reachabilityStatus";

describe("isRemoteProjectStatusUnreachable", () => {
  it("online status is reachable", () => {
    expect(isRemoteProjectStatusUnreachable({ remoteServerId: "desktop-1" }, "online")).toBe(false);
  });

  it("error status is reachable", () => {
    expect(isRemoteProjectStatusUnreachable({ remoteServerId: "desktop-1" }, "error")).toBe(false);
  });

  it("connecting status is unreachable", () => {
    expect(isRemoteProjectStatusUnreachable({ remoteServerId: "desktop-1" }, "connecting")).toBe(
      true,
    );
  });

  it("offline status is unreachable", () => {
    expect(isRemoteProjectStatusUnreachable({ remoteServerId: "desktop-1" }, "offline")).toBe(true);
  });

  it("undefined status is unreachable", () => {
    expect(isRemoteProjectStatusUnreachable({ remoteServerId: "desktop-1" }, undefined)).toBe(true);
  });

  it("local project is reachable", () => {
    expect(isRemoteProjectStatusUnreachable({}, "offline")).toBe(false);
  });
});
