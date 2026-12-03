import { describe, expect, it } from "vitest";
import { createCodexContextUsageEvent, createCodexTokenUsageEvent } from "./usage";

describe("createCodexContextUsageEvent", () => {
  it("maps turn usage into context usage when the app-server provides it", () => {
    const params = {
      threadId: "x",
      turn: { id: "t-1", usage: { input_tokens: 10_000, output_tokens: 2_000, size: 200_000 } },
    };
    expect(createCodexContextUsageEvent("t-codex", params)).toEqual({
      type: "context.updated",
      threadId: "t-codex",
      usage: {
        usedTokens: 12_000,
        maxTokens: 200_000,
        breakdown: [
          { id: "input", label: "Input", tokens: 10_000 },
          { id: "output", label: "Output", tokens: 2_000 },
        ],
      },
    });
  });
});

describe("createCodexTokenUsageEvent", () => {
  it("maps Codex token usage notifications into context usage", () => {
    const params = {
      threadId: "x",
      info: {
        last_token_usage: {
          input_tokens: 19_250,
          cached_input_tokens: 2_432,
          output_tokens: 85,
          reasoning_output_tokens: 74,
          total_tokens: 19_335,
        },
        model_context_window: 258_400,
      },
    };
    expect(createCodexTokenUsageEvent("t-codex", params)).toEqual({
      type: "context.updated",
      threadId: "t-codex",
      usage: {
        usedTokens: 19_335,
        maxTokens: 258_400,
        breakdown: [
          { id: "input", label: "Input", tokens: 19_250 },
          { id: "output", label: "Output", tokens: 85 },
          { id: "reasoning", label: "Reasoning", tokens: 74 },
          { id: "cache-read", label: "Cache read", tokens: 2_432 },
        ],
      },
    });
  });

  it("maps current Codex tokenUsage notifications into context usage", () => {
    const params = {
      threadId: "x",
      turnId: "turn-1",
      tokenUsage: {
        total: {
          inputTokens: 11_833,
          cachedInputTokens: 3456,
          outputTokens: 6,
          reasoningOutputTokens: 0,
          totalTokens: 11_839,
        },
        last: {
          inputTokens: 120,
          cachedInputTokens: 0,
          outputTokens: 6,
          reasoningOutputTokens: 4,
          totalTokens: 130,
        },
        modelContextWindow: 258_400,
      },
    };
    expect(createCodexTokenUsageEvent("t-codex", params)).toEqual({
      type: "context.updated",
      threadId: "t-codex",
      usage: {
        usedTokens: 130,
        maxTokens: 258_400,
        breakdown: [
          { id: "input", label: "Input", tokens: 120 },
          { id: "output", label: "Output", tokens: 6 },
          { id: "reasoning", label: "Reasoning", tokens: 4 },
        ],
      },
    });
  });
});
