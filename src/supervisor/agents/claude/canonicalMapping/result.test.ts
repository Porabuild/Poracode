import { describe, expect, it } from "vitest";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { mapClaudeContextUsageResponse } from "./result";

describe("mapClaudeContextUsageResponse", () => {
  it("maps SDK current context usage into provider context usage", () => {
    const event = mapClaudeContextUsageResponse("thread-1", {
      categories: [
        { name: "System prompt", tokens: 20_000, color: "#999999", kind: "used" },
        { name: "Messages", tokens: 45_000, color: "#3366ff", kind: "used" },
        { name: "Deferred tools", tokens: 0, color: "#666666", isDeferred: true, kind: "deferred" },
        { name: "Free space", tokens: 915_000, color: "#222222", kind: "free" },
        { name: "Autocompact buffer", tokens: 20_000, color: "#444444", kind: "buffer" },
      ],
      totalTokens: 65_000,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      percentage: 6.5,
      gridRows: [],
      model: "claude-opus-4-7[1m]",
      memoryFiles: [],
      mcpTools: [],
      isAutoCompactEnabled: true,
      agents: [],
      apiUsage: null,
    } satisfies SDKControlGetContextUsageResponse);

    expect(event).toEqual({
      type: "context.updated",
      threadId: "thread-1",
      usage: {
        usedTokens: 65_000,
        maxTokens: 1_000_000,
        breakdown: [
          { id: "system-prompt-0", label: "System prompt", tokens: 20_000 },
          { id: "messages-1", label: "Messages", tokens: 45_000 },
        ],
      },
    });
  });

  it("does not emit placeholder zero-token context usage from a sparse SDK response", () => {
    const event = mapClaudeContextUsageResponse("thread-1", {
      categories: [],
      totalTokens: 0,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      percentage: 0,
      gridRows: [],
      model: "claude-opus-4-7[1m]",
      memoryFiles: [],
      mcpTools: [],
      isAutoCompactEnabled: true,
      agents: [],
      apiUsage: null,
    } satisfies SDKControlGetContextUsageResponse);

    expect(event).toEqual({
      type: "context.updated",
      threadId: "thread-1",
      usage: { maxTokens: 1_000_000 },
    });
  });
});
