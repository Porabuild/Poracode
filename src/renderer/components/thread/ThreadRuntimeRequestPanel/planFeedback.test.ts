// @vitest-environment node

import { describe, expect, it } from "vitest";
import { formatPlanFeedbackMessage, normalizePlanRange } from "./planFeedback";

const PLAN = "# Plan\n\n1. Add the flag\n2. Wire it up\n3. Ship";

describe("formatPlanFeedbackMessage", () => {
  it("quotes the reviewed lines with their line numbers, ordered by position", () => {
    const message = formatPlanFeedbackMessage(PLAN, [
      { id: "b", startLine: 3, endLine: 4, text: " split this step " },
      { id: "a", startLine: 1, endLine: 1, text: "rename" },
    ]);
    expect(message).toBe(
      [
        "Please revise the plan you proposed. My line feedback is anchored to line numbers of that exact plan text, quoted below.",
        "Line 1:\n```\n# Plan\n```\nFeedback: rename",
        "Lines 3-4:\n```\n1. Add the flag\n2. Wire it up\n```\nFeedback: split this step",
        "Respond with a complete revised plan.",
      ].join("\n\n"),
    );
  });

  it("summarizes the rest of a long range instead of quoting it whole", () => {
    const plan =
      "step 1\nstep 2\nstep 3\nstep 4\nstep 5\nstep 6\nstep 7\nstep 8\nstep 9\nstep 10\nstep 11\nstep 12";
    const message = formatPlanFeedbackMessage(plan, [
      { id: "a", startLine: 1, endLine: 12, text: "too long" },
    ]);
    expect(message).toBe(
      [
        "Please revise the plan you proposed. My line feedback is anchored to line numbers of that exact plan text, quoted below.",
        "Lines 1-12:\n```\nstep 1\nstep 2\nstep 3\nstep 4\nstep 5\nstep 6\nstep 7\nstep 8\n… (4 more lines)\n```\nFeedback: too long",
        "Respond with a complete revised plan.",
      ].join("\n\n"),
    );
  });

  it("counts CRLF plans by logical line", () => {
    const message = formatPlanFeedbackMessage("a\r\nb\r\nc", [
      { id: "a", startLine: 2, endLine: 2, text: "x" },
    ]);
    expect(message).toBe(
      [
        "Please revise the plan you proposed. My line feedback is anchored to line numbers of that exact plan text, quoted below.",
        "Line 2:\n```\nb\n```\nFeedback: x",
        "Respond with a complete revised plan.",
      ].join("\n\n"),
    );
  });

  it("lengthens the fence when a quoted line contains backticks", () => {
    const message = formatPlanFeedbackMessage("run ```sh```", [
      { id: "a", startLine: 1, endLine: 1, text: "x" },
    ]);
    expect(message).toBe(
      [
        "Please revise the plan you proposed. My line feedback is anchored to line numbers of that exact plan text, quoted below.",
        "Line 1:\n````\nrun ```sh```\n````\nFeedback: x",
        "Respond with a complete revised plan.",
      ].join("\n\n"),
    );
  });
});

describe("normalizePlanRange", () => {
  it("orders a backwards selection", () => {
    expect(normalizePlanRange(5, 2)).toEqual({ startLine: 2, endLine: 5 });
  });
});
