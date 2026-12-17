import { describe, expect, it } from "vitest";
import { claudeCapabilitiesFromSdkModels } from "./models";

describe("claudeCapabilitiesFromSdkModels", () => {
  it("returns undefined for empty or missing SDK model catalogs", () => {
    expect(claudeCapabilitiesFromSdkModels(undefined)).toBeUndefined();
    expect(claudeCapabilitiesFromSdkModels([])).toBeUndefined();
  });

  it("exposes smaller working windows for newly discovered long-context Claude models", () => {
    const models = [
      "claude-fable-5-2",
      "claude-opus-5-1",
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-mythos-5-1",
    ];
    const capabilities = claudeCapabilitiesFromSdkModels(
      models.map((value) => ({ value, displayName: value, description: "" })),
    );
    for (const model of models) {
      expect(capabilities?.modelContextSizes?.[model]).toEqual(["400k", "1m"]);
    }
  });

  it("keeps 200k Claude models fixed and makes an external [1m] id a selectable window", () => {
    const capabilities = claudeCapabilitiesFromSdkModels([
      { value: "claude-sonnet-4-5", displayName: "Sonnet 4.5", description: "" },
      { value: "glm-5.2[1m]", displayName: "GLM", description: "" },
      { value: "kimi-for-coding", displayName: "Kimi", description: "" },
    ]);
    expect(capabilities?.modelContextSizes?.["claude-sonnet-4-5"]).toEqual(["200k"]);
    expect(capabilities?.models).toContainEqual({ id: "glm-5.2[1m]", label: "GLM" });
    // The [1m] id is the provider's 1M variant: a working window to choose.
    expect(capabilities?.modelContextSizes?.["glm-5.2[1m]"]).toEqual(["400k", "1m"]);
    // An external id without the suffix keeps its fixed window.
    expect(capabilities?.modelContextSizes?.["kimi-for-coding"]).toEqual(["1m"]);
  });

  it("maps the Claude Code 2.1.219 Opus 5 capability payload", () => {
    const capabilities = claudeCapabilitiesFromSdkModels([
      {
        value: "default",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Default (recommended)",
        description: "Opus 5 with 1M context",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        supportsAdaptiveThinking: true,
        supportsFastMode: true,
        supportsAutoMode: true,
      },
    ]);

    expect(capabilities?.modelEfforts["claude-opus-5"]).toEqual([
      "low",
      "medium",
      "high",
      "xHigh",
      "max",
    ]);
    expect(capabilities?.fastModels).toContain("claude-opus-5");
    expect(capabilities?.workflowModels).toContain("claude-opus-5");
  });

  it("offers ultracode only on models that report xhigh effort", () => {
    const capabilities = claudeCapabilitiesFromSdkModels([
      {
        value: "claude-fable-5-2",
        displayName: "Fable 5.2",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "claude-sonnet-5-1",
        displayName: "Sonnet 5.1",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
    ]);

    expect(capabilities?.workflowModels).toContain("claude-fable-5-2");
    expect(capabilities?.workflowModels).not.toContain("claude-sonnet-5-1");
    expect(capabilities?.modelEfforts["claude-fable-5-2"]).not.toContain("ultracode");
  });

  it("does not erase explicit historical models absent from the current SDK catalog", () => {
    const capabilities = claudeCapabilitiesFromSdkModels([
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5-20251001",
        displayName: "Haiku",
        description: "Fastest for quick answers",
      },
    ]);

    expect(capabilities?.models.map((model) => model.id)).toContain("claude-opus-4-6");
    expect(capabilities?.modelEfforts["claude-opus-4-8"]).toContain("high");
    expect(capabilities?.fastModels).toContain("claude-opus-4-8");
    expect(capabilities?.defaultHiddenModels).toContain("claude-opus-4-8");
  });

  it("excludes unresolved SDK default and auto aliases", () => {
    expect(
      claudeCapabilitiesFromSdkModels([
        { value: "default", displayName: "Default", description: "" },
        { value: "auto", displayName: "Auto", description: "" },
      ]),
    ).toBeUndefined();
  });

  it("uses the resolved model identity instead of the SDK Default label", () => {
    const result = claudeCapabilitiesFromSdkModels([
      { value: "default", resolvedModel: "qwen3.8-max", displayName: "Default", description: "" },
    ]);
    expect(result?.models).toContainEqual({ id: "qwen3.8-max", label: "qwen3.8-max" });
  });

  it("merges the native Haiku resolution into its built-in alias and metadata", () => {
    const result = claudeCapabilitiesFromSdkModels([
      {
        value: "claude-haiku-4-5-20251001",
        displayName: "Haiku",
        description: "",
        supportsEffort: false,
      },
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5-20251001",
        displayName: "Haiku",
        description: "",
        supportsEffort: false,
      },
    ]);
    expect(result?.models.filter((model) => model.label === "Haiku")).toEqual([
      { id: "haiku", label: "Haiku" },
    ]);
    expect(result?.modelEfforts.haiku).toEqual([]);
    expect(result?.modelContextSizes?.haiku).toEqual(["200k"]);
    expect(result?.modelContextSizes).not.toHaveProperty("claude-haiku-4-5-20251001");
  });

  it("keeps external targets of the Haiku alias as distinct profile models", () => {
    const result = claudeCapabilitiesFromSdkModels([
      {
        value: "haiku",
        resolvedModel: "qwen3.8-flash",
        displayName: "Qwen3.8 Flash",
        description: "",
      },
    ]);
    expect(result?.models).toContainEqual({ id: "qwen3.8-flash", label: "Qwen3.8 Flash" });
  });

  it("updates fastModels when the SDK disables fast mode for a built-in model", () => {
    const result = claudeCapabilitiesFromSdkModels([
      {
        value: "claude-opus-4-6",
        displayName: "Opus 4.6",
        description: "",
        supportsFastMode: false,
      },
    ]);
    expect(result?.fastModels).not.toContain("claude-opus-4-6");
    expect(result?.fastModels).toContain("claude-opus-5");
  });
});
