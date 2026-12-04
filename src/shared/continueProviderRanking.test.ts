import { describe, expect, it } from "vitest";
import type { AgentCapability, AgentStatus } from "./contracts";
import { crossagentRankingPreferences } from "./crossagentRanking";
import {
  continueRankingCandidate,
  rankContinueProviders,
  resolveInitialPresentationMode,
} from "./continueProviderRanking";

function capability(overrides: Partial<AgentCapability> = {}): AgentCapability {
  return {
    presentationMode: "gui",
    presentationModes: ["gui", "terminal"],
    models: [{ id: "fast-model" }, { id: "deep-model" }],
    efforts: ["low", "high"],
    defaultEffort: "low",
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    ...overrides,
  } as AgentCapability;
}

function agent(kind: string, overrides: Partial<AgentCapability> = {}): AgentStatus {
  return {
    kind,
    label: kind,
    installed: true,
    capabilities: capability(overrides),
  } as AgentStatus;
}

describe("continueRankingCandidate", () => {
  it("reads models and per-model reasoning from the presentation the agent would open in", () => {
    const candidate = continueRankingCandidate(
      agent("copilot", {
        modelEfforts: { "deep-model": ["medium", "max"] },
        modelDefaultEfforts: { "deep-model": "max" },
        fastModels: ["fast-model"],
      }),
      "gui",
    );

    expect(candidate).toEqual({
      provider: "copilot",
      defaultModel: "fast-model",
      models: [
        { id: "fast-model", efforts: ["low", "high"], defaultEffort: "low", fastAvailable: true },
        {
          id: "deep-model",
          efforts: ["medium", "max"],
          defaultEffort: "max",
          fastAvailable: false,
        },
      ],
    });
  });

  it("marks Fast unavailable when the provider reports it disabled", () => {
    const candidate = continueRankingCandidate(
      agent("claude", { fastModels: ["fast-model"], fastDisabledReason: "plan-not-eligible" }),
      "gui",
    );

    expect(candidate).toEqual({
      provider: "claude",
      defaultModel: "fast-model",
      models: [
        { id: "fast-model", efforts: ["low", "high"], defaultEffort: "low", fastAvailable: false },
        { id: "deep-model", efforts: ["low", "high"], defaultEffort: "low", fastAvailable: false },
      ],
    });
  });

  it("uses the presentation override's models when one exists", () => {
    const candidate = continueRankingCandidate(
      agent("codex", {
        presentationCapabilities: {
          terminal: { models: [{ id: "cli-only-model" }] },
        } as AgentCapability["presentationCapabilities"],
      }),
      "terminal",
    );

    expect(candidate).toEqual({
      provider: "codex",
      defaultModel: "cli-only-model",
      models: [{ id: "cli-only-model", efforts: [], fastAvailable: false }],
    });
  });

  it("defaults to the first visible model when the catalog head is hidden", () => {
    const candidate = continueRankingCandidate(
      agent("copilot", {
        models: [
          { id: "hidden-model", label: "Hidden" },
          { id: "fast-model", label: "Fast" },
          { id: "deep-model", label: "Deep" },
        ],
      }),
      "gui",
      ["hidden-model"],
    );

    expect(candidate).toEqual({
      provider: "copilot",
      defaultModel: "fast-model",
      models: [
        { id: "fast-model", efforts: ["low", "high"], defaultEffort: "low", fastAvailable: false },
        { id: "deep-model", efforts: ["low", "high"], defaultEffort: "low", fastAvailable: false },
      ],
    });
  });
});

describe("rankContinueProviders", () => {
  const agents = [agent("claude"), agent("copilot"), agent("codex")];

  it("proposes the most-used provider ahead of installed-registry order", () => {
    const ranked = rankContinueProviders(
      agents,
      {},
      "gui",
      crossagentRankingPreferences({
        agentSelectionUsage: [
          {
            agentKind: "codex",
            modelId: "deep-model",
            effort: "high",
            fast: false,
            count: 9,
            lastUsedAt: 30,
          },
          {
            agentKind: "copilot",
            modelId: "fast-model",
            effort: "low",
            fast: false,
            count: 2,
            lastUsedAt: 20,
          },
        ],
      }),
    );

    // The whole point of ranking here: the first agent in the list does not win.
    expect(ranked).toEqual([
      {
        provider: "codex",
        rank: 1,
        source: "agent-usage",
        usageCount: 9,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "deep-model", effort: "high", fast: false },
      },
      {
        provider: "copilot",
        rank: 2,
        source: "agent-usage",
        usageCount: 2,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
      {
        provider: "claude",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
    ]);
  });

  it("carries the model and reasoning that provider is normally launched with", () => {
    const ranked = rankContinueProviders(
      agents,
      {},
      "gui",
      crossagentRankingPreferences({
        agentSelectionUsage: [
          {
            agentKind: "copilot",
            modelId: "deep-model",
            effort: "high",
            fast: false,
            count: 5,
            lastUsedAt: 40,
          },
        ],
      }),
    );

    expect(ranked).toEqual([
      {
        provider: "copilot",
        rank: 1,
        source: "agent-usage",
        usageCount: 5,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "deep-model", effort: "high", fast: false },
      },
      {
        provider: "claude",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
      {
        provider: "codex",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
    ]);
  });

  it("ignores a remembered selection whose model the provider no longer offers", () => {
    const ranked = rankContinueProviders(
      [agent("copilot")],
      {},
      "gui",
      crossagentRankingPreferences({
        agentSelectionUsage: [
          {
            agentKind: "copilot",
            modelId: "retired-model",
            effort: "high",
            fast: false,
            count: 5,
            lastUsedAt: 40,
          },
        ],
      }),
    );

    expect(ranked).toEqual([
      {
        provider: "copilot",
        rank: 1,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
    ]);
  });

  it("falls back to registry order when nothing has been used yet", () => {
    const ranked = rankContinueProviders(agents, {}, "gui", crossagentRankingPreferences({}));

    expect(ranked).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
      {
        provider: "copilot",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
      {
        provider: "codex",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "fast-model", effort: "low", fast: false },
      },
    ]);
  });

  it("never proposes a hidden model, however much it was used", () => {
    const ranked = rankContinueProviders(
      [
        agent("copilot", {
          models: [
            { id: "hidden-model", label: "Hidden" },
            { id: "fast-model", label: "Fast" },
            { id: "deep-model", label: "Deep" },
          ],
        }),
      ],
      {},
      "gui",
      crossagentRankingPreferences({
        agentSelectionUsage: [
          {
            agentKind: "copilot",
            modelId: "hidden-model",
            effort: "high",
            fast: false,
            count: 9,
            lastUsedAt: 30,
          },
          {
            agentKind: "copilot",
            modelId: "deep-model",
            effort: "high",
            fast: false,
            count: 3,
            lastUsedAt: 20,
          },
        ],
      }),
      () => ["hidden-model"],
    );

    // The dialog resolves the proposal against its visible surface, so a
    // hidden preferred model would collapse to the first visible entry
    // instead of the most-used visible one.
    expect(ranked).toEqual([
      {
        provider: "copilot",
        rank: 1,
        source: "agent-usage",
        usageCount: 3,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "deep-model", effort: "high", fast: false },
      },
    ]);
  });

  it("reads each agent's hidden models for the surface it will open on", () => {
    const asked: Array<[string, string]> = [];

    rankContinueProviders(
      [agent("copilot"), agent("codex")],
      { copilot: "terminal" },
      "gui",
      crossagentRankingPreferences({}),
      (candidate, mode) => {
        asked.push([candidate.kind, mode]);
        return undefined;
      },
    );

    expect(asked).toEqual([
      ["copilot", "terminal"],
      ["codex", "gui"],
    ]);
  });
});

describe("resolveInitialPresentationMode", () => {
  it("prefers the mode this agent was last opened in", () => {
    expect(resolveInitialPresentationMode(agent("copilot"), { copilot: "terminal" }, "gui")).toBe(
      "terminal",
    );
  });

  it("otherwise mirrors the source thread's mode", () => {
    expect(resolveInitialPresentationMode(agent("copilot"), {}, "terminal")).toBe("terminal");
  });

  it("ignores a remembered mode the agent does not support", () => {
    const guiOnly = agent("copilot", { presentationModes: ["gui"], presentationMode: "gui" });
    expect(resolveInitialPresentationMode(guiOnly, { copilot: "terminal" }, "terminal")).toBe(
      "gui",
    );
  });
});
