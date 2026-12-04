import { describe, expect, it } from "vitest";
import { findPlanRevisionOption, isPlanApprovalAccepted, outcomeForSelection } from "./common";

describe("isPlanApprovalAccepted", () => {
  // Kimi Code's plan review offers these three option ids, and its own result
  // text states the consequence: "Plan mode deactivated." for approve and
  // reject-and-exit, "Plan mode remains active." for revise. Only the first
  // means the thread leaves plan mode.
  it.each(["plan_approve", "approve", "default", "auto"])("accepts %s", (optionId) => {
    expect(isPlanApprovalAccepted(optionId)).toBe(true);
  });

  it.each(["plan_revise", "revise", "keep_planning", "keep-planning", "Revision requested"])(
    "does not accept %s",
    (optionId) => {
      expect(isPlanApprovalAccepted(optionId)).toBe(false);
    },
  );

  it.each(["plan_reject_and_exit", "deny", "reject", "cancel"])(
    "does not accept the negative option %s",
    (optionId) => {
      expect(isPlanApprovalAccepted(optionId)).toBe(false);
    },
  );
});

describe("findPlanRevisionOption", () => {
  it("prefers the revise option over a plain negative one", () => {
    const request = {
      requestId: "plan-review",
      threadId: "plan-thread",
      requestType: "tool_user_input" as const,
      receivedAt: "2026-11-03T00:00:00Z",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: { plan: "# Plan\n1. Add the flag\n2. Wire it up" },
        },
        options: [
          { optionId: "plan_approve", label: "Approve" },
          { optionId: "plan_reject_and_exit", label: "Reject and exit" },
          { optionId: "plan_revise", label: "Revise" },
        ],
      },
    };
    expect(findPlanRevisionOption(request)).toEqual({
      optionId: "plan_revise",
      label: "Revise",
    });
  });

  it("selects the deny option labeled keep planning", () => {
    const request = {
      requestId: "plan-review",
      threadId: "plan-thread",
      requestType: "tool_user_input" as const,
      receivedAt: "2026-11-03T00:00:00Z",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: { plan: "# Plan\n1. Add the flag\n2. Wire it up" },
        },
        options: [
          { optionId: "deny", label: "No, keep planning" },
          { optionId: "default", label: "Yes, and manually approve edits" },
        ],
      },
    };
    expect(findPlanRevisionOption(request)).toEqual({
      optionId: "deny",
      label: "No, keep planning",
    });
  });

  it("returns undefined for a non-plan request", () => {
    const request = {
      requestId: "plan-review",
      threadId: "plan-thread",
      requestType: "tool_user_input" as const,
      receivedAt: "2026-11-03T00:00:00Z",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "Bash",
          input: { plan: "# Plan\n1. Add the flag\n2. Wire it up" },
        },
        options: [
          { optionId: "deny", label: "No, keep planning" },
          { optionId: "default", label: "Yes, and manually approve edits" },
        ],
      },
    };
    expect(findPlanRevisionOption(request)).toBeUndefined();
  });

  it("falls back to the negative option", () => {
    const request = {
      requestId: "plan-review",
      threadId: "plan-thread",
      requestType: "tool_user_input" as const,
      receivedAt: "2026-11-03T00:00:00Z",
      payload: {
        summary: "Proposed plan",
        details: {
          toolName: "ExitPlanMode",
          input: { plan: "# Plan\n1. Add the flag\n2. Wire it up" },
        },
        options: [
          { optionId: "deny", label: "Reject" },
          { optionId: "default", label: "Yes, and manually approve edits" },
        ],
      },
    };
    expect(findPlanRevisionOption(request)).toEqual({
      optionId: "deny",
      label: "Reject",
    });
  });
});

describe("outcomeForSelection", () => {
  it("accepts a revise selection", () => {
    expect(outcomeForSelection("tool_call_approval", "plan_revise", true)).toBe("accepted");
  });
});
