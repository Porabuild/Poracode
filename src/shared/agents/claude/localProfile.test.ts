import { describe, expect, it } from "vitest";
import { agentCapabilitySchema } from "@/shared/contracts/agent";
import {
  CLAUDE_LOCAL_AUTH_TOKEN_PLACEHOLDER,
  CLAUDE_LOCAL_MODEL_ALIASES,
  clampClaudeLocalCapabilities,
  claudeLocalProfileConfigDir,
  claudeLocalProfileEnv,
  claudeLocalProfileRouteSchema,
  claudeManagedLocalProfileDir,
} from "@/shared/agents/claude/localProfile";

describe("claudeLocalProfileRouteSchema", () => {
  it("accepts a plain local endpoint and model", () => {
    const parsed = claudeLocalProfileRouteSchema.parse({
      endpoint: "http://127.0.0.1:11434",
      model: "  inkling-2-mini:latest  ",
    });
    expect(parsed).toEqual({
      endpoint: "http://127.0.0.1:11434",
      model: "inkling-2-mini:latest",
    });
  });

  it("requires baseModel and contextLength to be paired", () => {
    expect(
      claudeLocalProfileRouteSchema.safeParse({
        endpoint: "http://127.0.0.1:11434",
        model: "poracode-ctx-65536-abc",
        contextLength: 65536,
      }).success,
    ).toBe(false);

    expect(
      claudeLocalProfileRouteSchema.safeParse({
        endpoint: "http://127.0.0.1:11434",
        model: "poracode-ctx-65536-abc",
        baseModel: "inkling-2-mini:latest",
      }).success,
    ).toBe(false);

    expect(
      claudeLocalProfileRouteSchema.safeParse({
        endpoint: "http://127.0.0.1:11434",
        model: "poracode-ctx-65536-abc",
        baseModel: "inkling-2-mini:latest",
        contextLength: 65536,
      }).success,
    ).toBe(true);
  });

  it("rejects out-of-range context lengths and non-http(s) endpoints", () => {
    expect(
      claudeLocalProfileRouteSchema.safeParse({
        endpoint: "http://127.0.0.1:11434",
        model: "alias",
        baseModel: "inkling-2-mini:latest",
        contextLength: 500,
      }).success,
    ).toBe(false);

    expect(
      claudeLocalProfileRouteSchema.safeParse({
        endpoint: "file:///tmp/ollama",
        model: "inkling-2-mini:latest",
      }).success,
    ).toBe(false);
  });
});

describe("claudeLocalProfileEnv", () => {
  it("shadows cloud credentials and pins all Claude model aliases to the route model", () => {
    const env = claudeLocalProfileEnv({
      endpoint: " http://127.0.0.1:11434 ",
      model: " inkling-2-mini:latest ",
    });

    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:11434",
      ANTHROPIC_AUTH_TOKEN: CLAUDE_LOCAL_AUTH_TOKEN_PLACEHOLDER,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_API_KEY_HELPER: "",
      CLAUDE_CODE_API_KEY_HELPER: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
      AWS_BEARER_TOKEN_BEDROCK: "",
      CLAUDE_CODE_USE_BEDROCK: "",
      CLAUDE_CODE_USE_VERTEX: "",
      CLAUDE_CODE_USE_FOUNDRY: "",
      CLAUDE_CODE_USE_MANTLE: "",
      CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
    });
    for (const alias of CLAUDE_LOCAL_MODEL_ALIASES) {
      expect(env[alias]).toBe("inkling-2-mini:latest");
    }
    expect(env).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    expect(env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });

  it("sets auto-compact window only when contextLength reaches 100k", () => {
    for (const contextLength of [65536, 88000]) {
      const env = claudeLocalProfileEnv({
        endpoint: "http://127.0.0.1:11434",
        model: `poracode-ctx-${contextLength}-abc`,
        baseModel: "inkling-2-mini:latest",
        contextLength,
      });
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(contextLength));
      expect(env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    }

    const wide = claudeLocalProfileEnv({
      endpoint: "http://127.0.0.1:11434",
      model: "poracode-ctx-131072-abc",
      baseModel: "inkling-2-mini:latest",
      contextLength: 131072,
    });
    expect(wide).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "131072",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "131072",
    });
  });
});

describe("claudeLocalProfileConfigDir", () => {
  it("derives distinct, encoded profile directories from profile ids", () => {
    const first = claudeLocalProfileConfigDir("work-2");
    const second = claudeLocalProfileConfigDir("work-two");
    expect(first).toBe("~/.poracode/claude-profiles/work-2");
    expect(second).toBe("~/.poracode/claude-profiles/work-two");
    expect(first).not.toBe(second);
    expect(claudeLocalProfileConfigDir("a/b c")).toBe("~/.poracode/claude-profiles/a%2Fb%20c");
    expect(claudeManagedLocalProfileDir("work-2", "host-a")).toBe(
      "~/.poracode/claude-profiles/host-a/work-2",
    );
  });
});

describe("clampClaudeLocalCapabilities", () => {
  it("isolates a local profile to its single model and strips cloud catalog fields", () => {
    const base = agentCapabilitySchema.parse({
      models: [
        { id: "claude-opus-5", label: "Opus 5" },
        { id: "haiku", label: "Haiku" },
      ],
      defaultHiddenModels: ["claude-opus-4-6"],
      efforts: ["low", "medium", "high", "xHigh"],
      defaultEffort: "medium",
      modelEfforts: { "claude-opus-5": ["low", "medium", "high", "xHigh"] },
      contextSizes: [{ id: "1m", label: "1M" }],
      modelContextSizes: { "claude-opus-5": ["400k", "1m"] },
      defaultContextSize: "200k",
      fastModels: ["claude-opus-5"],
      workflowModels: ["claude-opus-5"],
      workflowLabel: "Ultracode",
    });

    const clamped = clampClaudeLocalCapabilities(base, "inkling-2-mini:latest");
    expect(clamped.models).toEqual([
      { id: "inkling-2-mini:latest", label: "inkling-2-mini:latest" },
    ]);
    expect(clamped.efforts).toEqual([]);
    expect(clamped.modelEfforts).toEqual({});
    expect(clamped).not.toHaveProperty("defaultEffort");
    expect(clamped).not.toHaveProperty("defaultHiddenModels");
    expect(clamped).not.toHaveProperty("contextSizes");
    expect(clamped).not.toHaveProperty("modelContextSizes");
    expect(clamped).not.toHaveProperty("defaultContextSize");
    expect(clamped).not.toHaveProperty("fastModels");
    expect(clamped).not.toHaveProperty("workflowModels");
    expect(clamped).not.toHaveProperty("workflowLabel");
  });
});
