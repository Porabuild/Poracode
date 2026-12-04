import { describe, expect, it } from "vitest";
import { claudeSdkCliParityDefaults } from "./sdkCliParity";

describe("claudeSdkCliParityDefaults", () => {
  describe("opts into the Artifact tools when the shell env does not set the flag", () => {
    it("undefined", () => {
      expect(claudeSdkCliParityDefaults(undefined)).toEqual({ CLAUDE_CODE_ARTIFACT: "1" });
    });

    it("object with HOME", () => {
      expect(claudeSdkCliParityDefaults({ HOME: "/home/demo" })).toEqual({
        CLAUDE_CODE_ARTIFACT: "1",
      });
    });
  });

  describe("yields to any value the shell env sets, including an explicit opt-out", () => {
    it("explicit zero opt-out", () => {
      expect(claudeSdkCliParityDefaults({ CLAUDE_CODE_ARTIFACT: "0" })).toEqual({});
    });

    it("empty flag value", () => {
      expect(claudeSdkCliParityDefaults({ CLAUDE_CODE_ARTIFACT: "" })).toEqual({});
    });
  });
});
