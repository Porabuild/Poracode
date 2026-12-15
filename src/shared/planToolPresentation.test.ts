import { describe, expect, it } from "vitest";
import fixture from "../../protocol/remote/v3/fixtures/rich-plan-tool-body.json";
import type { ToolCallPayload } from "./contracts";
import { extractPlanToolBody } from "./planToolPresentation";
import { isPlanToolName, isPlanToolPayload } from "./toolCallClassification";

function makePayload(overrides: Partial<ToolCallPayload>): ToolCallPayload {
  return {
    name: "plan_review",
    status: "success",
    ...overrides,
  };
}

describe("planToolPresentation", () => {
  it("extracts markdown plan from plan_handoff without extraArgs", () => {
    const body = extractPlanToolBody(
      makePayload({
        name: "plan_handoff",
        kind: "other",
        args: { plan: "# Plan\n- step" },
      }),
    );

    expect(body).toEqual({ markdown: "# Plan\n- step" });
    expect(body?.extraArgs).toBeUndefined();
  });

  it("extracts markdown reason from plan_review without extraArgs", () => {
    const body = extractPlanToolBody(
      makePayload({
        name: "plan_review",
        kind: "other",
        args: { reason: "Status:\n- done" },
      }),
    );

    expect(body).toEqual({ markdown: "Status:\n- done" });
    expect(body?.extraArgs).toBeUndefined();
  });

  it("supports EnterPlanMode, enter_plan_mode, ExitPlanMode, and exit_plan_mode", () => {
    expect(
      extractPlanToolBody(makePayload({ name: "EnterPlanMode", args: { reason: "Needs design" } })),
    ).toEqual({ markdown: "Needs design" });
    expect(
      extractPlanToolBody(makePayload({ name: "enter_plan_mode", args: { reason: "Paused" } })),
    ).toEqual({ markdown: "Paused" });
    expect(
      extractPlanToolBody(makePayload({ name: "ExitPlanMode", args: { plan: "# Ready" } })),
    ).toEqual({ markdown: "# Ready" });
    expect(
      extractPlanToolBody(makePayload({ name: "exit_plan_mode", args: { plan: "# Ready" } })),
    ).toEqual({ markdown: "# Ready" });
  });

  it("passes through non-empty string args as markdown", () => {
    expect(
      extractPlanToolBody(makePayload({ name: "plan_review", args: "## Review\nAll good." })),
    ).toEqual({ markdown: "## Review\nAll good." });
    expect(extractPlanToolBody(makePayload({ name: "plan_review", args: "   \n  " }))).toBe(
      undefined,
    );
  });

  it("preserves secondary argument keys in extraArgs", () => {
    const body = extractPlanToolBody(
      makePayload({
        name: "plan_handoff",
        args: { plan: "# Plan\n1. Step", scope: "renderer", priority: 1 },
      }),
    );

    expect(body?.markdown).toBe("# Plan\n1. Step");
    expect(body?.extraArgs).toEqual({
      text: JSON.stringify({ scope: "renderer", priority: 1 }, null, 2),
      language: "json",
    });
  });

  it("returns undefined for empty or whitespace plan/reason or empty objects", () => {
    expect(extractPlanToolBody(makePayload({ name: "plan_handoff", args: {} }))).toBeUndefined();
    expect(
      extractPlanToolBody(makePayload({ name: "plan_handoff", args: { plan: "   " } })),
    ).toBeUndefined();
    expect(
      extractPlanToolBody(makePayload({ name: "plan_review", args: { reason: "\n\t" } })),
    ).toBeUndefined();
  });

  it("excludes non-plan tools, MCP tools, and delegated subagents", () => {
    const nonPlan = makePayload({
      name: "ScheduleWakeup",
      args: { delaySeconds: 60, reason: "Check status" },
    });
    expect(isPlanToolPayload(nonPlan)).toBe(false);
    expect(extractPlanToolBody(nonPlan)).toBeUndefined();

    const mcpPrefixed = makePayload({
      name: "mcp__foo__plan_review",
      args: { reason: "MCP reason" },
    });
    expect(isPlanToolPayload(mcpPrefixed)).toBe(false);
    expect(extractPlanToolBody(mcpPrefixed)).toBeUndefined();

    const mcpServerId = makePayload({
      name: "plan_review",
      serverId: "foo",
      args: { reason: "MCP reason" },
    });
    expect(isPlanToolPayload(mcpServerId)).toBe(false);
    expect(extractPlanToolBody(mcpServerId)).toBeUndefined();

    const subagent = makePayload({
      name: "plan_review",
      isSubAgent: true,
      args: { reason: "Subagent reason" },
    });
    expect(isPlanToolPayload(subagent)).toBe(false);
    expect(extractPlanToolBody(subagent)).toBeUndefined();

    expect(isPlanToolName("plan_handoff")).toBe(true);
    expect(isPlanToolName("  plan_review  ")).toBe(true);
    expect(isPlanToolName("manage_task")).toBe(false);
  });

  it.each(fixture.cases)("fixture: $name", (row) => {
    const body =
      row.item.type === "mcp_tool_call"
        ? undefined
        : extractPlanToolBody(row.item.payload as unknown as ToolCallPayload);
    expect(
      body
        ? {
            markdown: body.markdown,
            extraArgs: body.extraArgs ? JSON.parse(body.extraArgs.text) : null,
          }
        : null,
    ).toEqual(row.markdown === null ? null : { markdown: row.markdown, extraArgs: row.extraArgs });
  });
});
