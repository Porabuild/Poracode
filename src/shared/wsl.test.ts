import { describe, expect, it } from "vitest";
import { isInternalWslDistro, parseWslUncPath, toWslUncPath } from "./wsl";

describe("wsl helpers", () => {
  describe("isInternalWslDistro", () => {
    it("docker-desktop", () => {
      expect(isInternalWslDistro("docker-desktop")).toBe(true);
    });

    it("docker-desktop-data", () => {
      expect(isInternalWslDistro("docker-desktop-data")).toBe(true);
    });
    it("Docker-Desktop", () => {
      expect(isInternalWslDistro("Docker-Desktop")).toBe(true);
    });

    it("Ubuntu", () => {
      expect(isInternalWslDistro("Ubuntu")).toBe(false);
    });
  });
});
