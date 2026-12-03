import { describe, expect, it } from "vitest";
import type { ToolCallPayload } from "./contracts";
import {
  interruptDelegatedAgentToolPayload,
  isCrossagentSpawnAgentTool,
} from "./toolCallClassification";

describe("delegated-agent interruption payload", () => {
  it.each(["running", "paused"] as const)(
    "ends a native %s status without losing details",
    (subAgentStatus) => {
      const payload: ToolCallPayload = {
        name: "Agent",
        isSubAgent: true,
        status: "running",
        subAgentStatus,
        args: { task: "Preserved work" },
        progress: { durationMs: 1234 },
      };
      expect(interruptDelegatedAgentToolPayload(payload, "Session interrupted")).toStrictEqual({
        name: "Agent",
        isSubAgent: true,
        status: "error",
        subAgentStatus: "failed",
        args: { task: "Preserved work" },
        progress: { durationMs: 1234 },
        result: { error: "Session interrupted" },
      });
      expect(payload).toStrictEqual({
        name: "Agent",
        isSubAgent: true,
        status: "running",
        subAgentStatus,
        args: { task: "Preserved work" },
        progress: { durationMs: 1234 },
      });
    },
  );

  it.each([
    ["", ""],
    [null, null],
    [false, false],
    [0, 0],
    [{ output: "Partial output" }, { output: "Partial output" }],
  ])("keeps existing output %j", (result, expectedResult) => {
    const payload: ToolCallPayload = {
      name: "Crossagent",
      isCrossagent: true,
      status: "running",
      crossagentStatus: "running",
      result,
    };
    const interrupted = interruptDelegatedAgentToolPayload(payload, "Session interrupted");
    expect(interrupted).toStrictEqual({
      name: "Crossagent",
      isCrossagent: true,
      status: "error",
      crossagentStatus: "failed",
      result: expectedResult,
    });
    expect(interrupted.result).toBe(result);
  });

  it("does not treat a truthy malformed Crossagent flag as Crossagent identity", () => {
    const payload = {
      name: "Task",
      isCrossagent: "true",
      status: "running",
    } as unknown as ToolCallPayload;
    expect(interruptDelegatedAgentToolPayload(payload, "Session interrupted")).toStrictEqual({
      name: "Task",
      isCrossagent: "true",
      status: "error",
      result: { error: "Session interrupted" },
    });
  });

  it("uses the established Crossagent text shape when there is no saved output", () => {
    const payload: ToolCallPayload = { name: "Crossagent", isCrossagent: true, status: "running" };
    expect(interruptDelegatedAgentToolPayload(payload, "Session interrupted")).toStrictEqual({
      name: "Crossagent",
      isCrossagent: true,
      status: "error",
      crossagentStatus: "failed",
      result: "Session interrupted",
    });
  });

  it("retains an explicitly cancelled native outcome", () => {
    expect(
      interruptDelegatedAgentToolPayload(
        {
          name: "Agent",
          status: "error",
          isSubAgent: true,
          subAgentStatus: "cancelled",
          result: "Cancelled by user",
        },
        "Session interrupted",
      ),
    ).toStrictEqual({
      name: "Agent",
      status: "error",
      isSubAgent: true,
      subAgentStatus: "cancelled",
      result: "Cancelled by user",
    });
  });
});

describe("isCrossagentSpawnAgentTool", () => {
  it("classifies the mcp__crossagents__run_agent transport", () => {
    expect(
      isCrossagentSpawnAgentTool({ name: "mcp__crossagents__run_agent", status: "success" }),
    ).toBe(true);
  });

  it("classifies the mcp__crossagents__spawn_agent transport", () => {
    expect(
      isCrossagentSpawnAgentTool({ name: "mcp__crossagents__spawn_agent", status: "success" }),
    ).toBe(true);
  });

  it("classifies the crossagents-mcp-server-run_agent transport", () => {
    expect(
      isCrossagentSpawnAgentTool({
        name: "crossagents-mcp-server-run_agent",
        status: "success",
      }),
    ).toBe(true);
  });

  it("classifies the crossagents-mcp-server-spawn_agent transport", () => {
    expect(
      isCrossagentSpawnAgentTool({
        name: "crossagents-mcp-server-spawn_agent",
        status: "success",
      }),
    ).toBe(true);
  });

  it("classifies the crossagents__run_agent transport", () => {
    expect(isCrossagentSpawnAgentTool({ name: "crossagents__run_agent", status: "success" })).toBe(
      true,
    );
  });

  it("classifies the crossagents__spawn_agent transport", () => {
    expect(
      isCrossagentSpawnAgentTool({ name: "crossagents__spawn_agent", status: "success" }),
    ).toBe(true);
  });

  it("classifies the crossagents_run_agent transport", () => {
    expect(isCrossagentSpawnAgentTool({ name: "crossagents_run_agent", status: "success" })).toBe(
      true,
    );
  });

  it("classifies the crossagents_spawn_agent transport", () => {
    expect(isCrossagentSpawnAgentTool({ name: "crossagents_spawn_agent", status: "success" })).toBe(
      true,
    );
  });

  it("classifies run_agent on the crossagents serverId", () => {
    expect(
      isCrossagentSpawnAgentTool({
        name: "run_agent",
        status: "success",
        serverId: "crossagents",
      }),
    ).toBe(true);
  });

  it("classifies spawn_agent on the crossagents serverId", () => {
    expect(
      isCrossagentSpawnAgentTool({
        name: "spawn_agent",
        status: "success",
        serverId: "crossagents",
      }),
    ).toBe(true);
  });

  it("rejects the mcp__other__run_agent transport", () => {
    expect(isCrossagentSpawnAgentTool({ name: "mcp__other__run_agent", status: "success" })).toBe(
      false,
    );
  });

  it("rejects the mcp__crossagents__list_agents transport", () => {
    expect(
      isCrossagentSpawnAgentTool({ name: "mcp__crossagents__list_agents", status: "success" }),
    ).toBe(false);
  });
});
