import { describe, expect, it } from "vitest";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { modelVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import { resolveHandoffExtractSelection } from "./handoffExtraction";

function sourceAgent(capabilities: Record<string, unknown>): AgentStatus {
  return {
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: [
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.4", label: "GPT-5.4" },
      ],
      efforts: ["low", "high"],
      defaultEffort: "low",
      presentationMode: "gui",
      presentationModes: ["gui"],
      ...capabilities,
    },
  } as unknown as AgentStatus;
}

function sourceThread(config: Thread["config"]): Pick<Thread, "agentKind" | "config"> {
  return { agentKind: "codex", config };
}

function select(
  config: Thread["config"],
  agent: AgentStatus | undefined,
  hiddenModelsByAgent: Record<string, string[]> = {},
) {
  return resolveHandoffExtractSelection({
    thread: sourceThread(config),
    sourceAgent: agent,
    sourcePresentationMode: "gui",
    hiddenModelsByAgent,
  });
}

describe("resolveHandoffExtractSelection", () => {
  it("keeps the thread's own model and effort when the source still offers them", () => {
    expect(select({ model: "gpt-5.4", effort: "high" }, sourceAgent({}))).toEqual({
      model: "gpt-5.4",
      effort: "high",
    });
  });

  it("falls back to the first visible model when the thread has none", () => {
    const agent = sourceAgent({});
    const hidden = { [modelVisibilityKey("codex", "gui")]: ["gpt-5.5"] };
    expect(select({ model: "" }, agent, hidden).model).toBe("gpt-5.4");
    expect(select({ model: "" }, agent).model).toBe("gpt-5.5");
  });

  it("replaces an effort the model does not offer with the default effort", () => {
    expect(select({ model: "gpt-5.5", effort: "xhigh" }, sourceAgent({}))).toEqual({
      model: "gpt-5.5",
      effort: "low",
    });
    expect(select({ model: "gpt-5.5" }, sourceAgent({}))).toEqual({
      model: "gpt-5.5",
      effort: "low",
    });
  });

  it("uses the model's own effort list over the provider-wide one", () => {
    const agent = sourceAgent({ modelEfforts: { "gpt-5.5": ["medium", "max"] } });
    expect(select({ model: "gpt-5.5", effort: "max" }, agent).effort).toBe("max");
    // The default effort is not on this model's list, so its first effort stands in.
    expect(select({ model: "gpt-5.5", effort: "low" }, agent).effort).toBe("medium");
    // A model without its own list uses the provider-wide efforts.
    expect(select({ model: "gpt-5.4", effort: "high" }, agent).effort).toBe("high");
  });

  it("selects no effort when the model offers none", () => {
    const agent = sourceAgent({ efforts: [], defaultEffort: undefined });
    expect(select({ model: "gpt-5.5", effort: "high" }, agent).effort).toBe("");
  });

  it("keeps the thread's model with no effort once the source provider is gone", () => {
    expect(select({ model: "gpt-5.5", effort: "high" }, undefined)).toEqual({
      model: "gpt-5.5",
      effort: "",
    });
    expect(select({ model: "" }, undefined)).toEqual({ model: "", effort: "" });
  });
});
