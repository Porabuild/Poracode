// @vitest-environment node

import { describe, expect, it } from "vitest";
import { evaluateWhenClause } from "./when";

describe("evaluateWhenClause", () => {
  describe("evaluates boolean expressions against command context", () => {
    it("project present without focus", () => {
      const context = {
        hasProject: true,
        inputFocus: false,
        editorFocus: false,
        view: "thread",
      };

      expect(evaluateWhenClause("hasProject && !inputFocus && !editorFocus", context)).toBe(true);
    });

    it("project present with input focus", () => {
      const context = {
        hasProject: true,
        inputFocus: false,
        editorFocus: false,
        view: "thread",
      };
      expect(evaluateWhenClause("hasProject && inputFocus", context)).toBe(false);
    });
  });

  describe("supports equality checks for string context", () => {
    it("equality operator matches the string context", () => {
      expect(evaluateWhenClause("view == 'thread'", { view: "thread" })).toBe(true);
    });

    it("inequality operator does not match the string context", () => {
      expect(evaluateWhenClause("view != 'thread'", { view: "thread" })).toBe(false);
    });
  });
});
