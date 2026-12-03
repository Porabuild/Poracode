import { describe, expect, it } from "vitest";
import { isCursorSdkSummarizeCommand } from "./sdkSummarizeCommand";

describe("isCursorSdkSummarizeCommand", () => {
  describe("matches only the bare command", () => {
    it("path-like string (10 chars)", () => {
      expect(isCursorSdkSummarizeCommand("/summarize")).toBe(true);
    });

    it("multiline string (14 chars)", () => {
      expect(isCursorSdkSummarizeCommand("  /summarize \n")).toBe(true);
    });

    it("path-like string (29 chars)", () => {
      expect(isCursorSdkSummarizeCommand("/summarize keep the API notes")).toBe(false);
    });

    it("path-like string (12 chars)", () => {
      expect(isCursorSdkSummarizeCommand("/summarizing")).toBe(false);
    });

    it("path-like string (17 chars)", () => {
      expect(isCursorSdkSummarizeCommand("please /summarize")).toBe(false);
    });

    it("empty string", () => {
      expect(isCursorSdkSummarizeCommand("")).toBe(false);
    });
  });
});
