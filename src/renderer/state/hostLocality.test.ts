// @vitest-environment node

import { describe, expect, it } from "vitest";
import { hostRunsOnThisMachine, projectHostRunsOnThisMachine } from "./hostLocality";

describe("hostRunsOnThisMachine", () => {
  describe("is true for the desktop's own rows and false for a paired host's", () => {
    it("a bare empty row is local", () => {
      expect(hostRunsOnThisMachine({})).toBe(true);
    });

    it("an undefined remoteServerId is local", () => {
      expect(hostRunsOnThisMachine({ remoteServerId: undefined })).toBe(true);
    });

    it("a populated remoteServerId is not local", () => {
      expect(hostRunsOnThisMachine({ remoteServerId: "pc" })).toBe(false);
    });

    it("undefined input is local", () => {
      expect(hostRunsOnThisMachine(undefined)).toBe(true);
    });

    it("null input is local", () => {
      expect(hostRunsOnThisMachine(null)).toBe(true);
    });
  });
});

describe("projectHostRunsOnThisMachine", () => {
  describe("needs both the project row and its location to be local", () => {
    it("local row with a local location", () => {
      expect(projectHostRunsOnThisMachine({ location: {} })).toBe(true);
    });

    it("remoteServerId on the row makes it remote", () => {
      expect(projectHostRunsOnThisMachine({ remoteServerId: "pc", location: {} })).toBe(false);
    });

    it("remoteServerId in the location makes it remote", () => {
      expect(projectHostRunsOnThisMachine({ location: { remoteServerId: "pc" } })).toBe(false);
    });
  });
});
