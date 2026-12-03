// @vitest-environment node

import { describe, expect, it } from "vitest";
import { parseGitHubActionsRunId } from "./githubActions";

describe("parseGitHubActionsRunId", () => {
  describe("extracts a run id from run and job URLs", () => {
    it("HTTP URL (46 chars)", () => {
      expect(parseGitHubActionsRunId("https://github.com/owner/repo/actions/runs/501")).toBe(501);
    });

    it("HTTP URL (55 chars)", () => {
      expect(
        parseGitHubActionsRunId("https://github.com/owner/repo/actions/runs/501/job/9001"),
      ).toBe(501);
    });
  });

  describe("ignores non-Actions and invalid URLs", () => {
    it("HTTP URL (32 chars)", () => {
      expect(parseGitHubActionsRunId("https://ci.example.com/build/501")).toBeNull();
    });

    it("string (9 chars)", () => {
      expect(parseGitHubActionsRunId("not-a-url")).toBeNull();
    });
  });
});
