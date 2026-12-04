import { describe, expect, it } from "vitest";
import {
  crossagentSelectionUsageEntryKey,
  incrementAgentSelectionUsage,
  incrementCrossagentSelectionUsage,
  normalizeCrossagentTags,
  rankCrossagentCandidates,
  rankCrossagentModels,
  removeCrossagentRoutingOverride,
  removeCrossagentSelectionUsageEntry,
  retagCrossagentSelectionUsageEntry,
  upsertCrossagentRoutingOverride,
  type CrossagentRankingCandidate,
} from "./crossagentRanking";
import { MAX_CROSSAGENT_ROUTING_OVERRIDES } from "./settings";

const candidates: CrossagentRankingCandidate[] = [
  {
    provider: "claude",
    defaultModel: "sonnet",
    models: [{ id: "sonnet", efforts: ["high"], defaultEffort: "high", fastAvailable: false }],
  },
  {
    provider: "kimi",
    defaultModel: "k3",
    models: [{ id: "k3", efforts: ["high", "max"], defaultEffort: "high", fastAvailable: false }],
  },
  {
    provider: "codex",
    defaultModel: "gpt",
    models: [{ id: "gpt", efforts: ["high"], defaultEffort: "high", fastAvailable: true }],
  },
];

const claudeSonnetOpus: CrossagentRankingCandidate = {
  provider: "claude",
  defaultModel: "sonnet",
  models: [
    { id: "sonnet", efforts: ["high"], defaultEffort: "high", fastAvailable: false },
    { id: "opus", efforts: ["high", "max"], defaultEffort: "high", fastAvailable: true },
  ],
};

const cursorAndClaude: CrossagentRankingCandidate[] = [
  {
    provider: "cursor",
    defaultModel: "fable",
    models: [
      { id: "fable", efforts: ["high"], defaultEffort: "high", fastAvailable: false },
      { id: "grok", efforts: ["high"], defaultEffort: "high", fastAvailable: false },
      { id: "k3", efforts: ["high"], defaultEffort: "high", fastAvailable: false },
    ],
  },
  {
    provider: "claude",
    defaultModel: "opus",
    models: [{ id: "opus", efforts: ["high", "max"], defaultEffort: "high", fastAvailable: true }],
  },
];

describe("rankCrossagentCandidates", () => {
  const affinityPreferences = {
    crossagentSelectionUsage: [
      {
        agentKind: "claude",
        modelId: "sonnet",
        effort: "high",
        fast: false,
        tags: ["frontend", "ui"],
        count: 3,
        lastUsedAt: 10,
      },
      {
        agentKind: "codex",
        modelId: "gpt",
        effort: "high",
        fast: true,
        tags: ["backend", "bugfix"],
        count: 20,
        lastUsedAt: 20,
      },
    ],
    favoriteModels: [],
    agentSelectionUsage: [],
  };

  it("uses matching task affinity ahead of higher global Crossagents popularity", () => {
    expect(
      rankCrossagentCandidates(candidates, {
        ...affinityPreferences,
        contextTags: ["FE", "user-interface"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "tag-affinity",
        usageCount: 3,
        matchedTags: ["frontend", "ui"],
        learnedTags: [
          { tag: "frontend", count: 3 },
          { tag: "ui", count: 3 },
        ],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
      {
        provider: "codex",
        rank: 2,
        source: "crossagent-usage",
        usageCount: 20,
        matchedTags: [],
        learnedTags: [
          { tag: "backend", count: 20 },
          { tag: "bugfix", count: 20 },
        ],
        preferredSelection: { model: "gpt", effort: "high", fast: true },
      },
      {
        provider: "kimi",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "high", fast: false },
      },
    ]);
  });

  it("ranks by global Crossagents popularity without task context", () => {
    expect(rankCrossagentCandidates(candidates, affinityPreferences)).toEqual([
      {
        provider: "codex",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 20,
        matchedTags: [],
        learnedTags: [
          { tag: "backend", count: 20 },
          { tag: "bugfix", count: 20 },
        ],
        preferredSelection: { model: "gpt", effort: "high", fast: true },
      },
      {
        provider: "claude",
        rank: 2,
        source: "crossagent-usage",
        usageCount: 3,
        matchedTags: [],
        learnedTags: [
          { tag: "frontend", count: 3 },
          { tag: "ui", count: 3 },
        ],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
      {
        provider: "kimi",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "high", fast: false },
      },
    ]);
  });

  it("uses task affinity to select a provider's learned model configuration", () => {
    expect(
      rankCrossagentCandidates([claudeSonnetOpus], {
        crossagentSelectionUsage: [
          {
            agentKind: "claude",
            modelId: "sonnet",
            effort: "high",
            fast: false,
            tags: ["review"],
            count: 20,
            lastUsedAt: 20,
          },
          {
            agentKind: "claude",
            modelId: "opus",
            effort: "max",
            fast: true,
            tags: ["design", "frontend"],
            count: 3,
            lastUsedAt: 10,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["design"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "tag-affinity",
        usageCount: 3,
        matchedTags: ["design"],
        learnedTags: [
          { tag: "review", count: 20 },
          { tag: "design", count: 3 },
          { tag: "frontend", count: 3 },
        ],
        preferredSelection: { model: "opus", effort: "max", fast: true },
      },
    ]);
  });

  it("puts explicit Crossagents popularity ahead of favorites and normal usage", () => {
    expect(
      rankCrossagentCandidates(candidates, {
        crossagentSelectionUsage: [
          {
            agentKind: "kimi",
            modelId: "k3",
            effort: "max",
            fast: false,
            count: 7,
            lastUsedAt: 20,
          },
        ],
        favoriteModels: [{ agentKind: "claude", modelId: "sonnet", presentationMode: "gui" }],
        agentSelectionUsage: [
          {
            agentKind: "codex",
            modelId: "gpt",
            effort: "high",
            fast: true,
            count: 50,
            lastUsedAt: 30,
          },
        ],
      }),
    ).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 7,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "max", fast: false },
      },
      {
        provider: "codex",
        rank: 2,
        source: "agent-usage",
        usageCount: 50,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "gpt", effort: "high", fast: true },
      },
      {
        provider: "claude",
        rank: 3,
        source: "favorite",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
    ]);
  });

  it("keeps provider votes but ignores unavailable model, reasoning, and Fast details", () => {
    expect(
      rankCrossagentCandidates(candidates.slice(0, 2), {
        crossagentSelectionUsage: [
          {
            agentKind: "removed-provider",
            modelId: "gone",
            fast: false,
            count: 100,
            lastUsedAt: 100,
          },
          {
            agentKind: "kimi",
            modelId: "removed-model",
            effort: "max",
            fast: false,
            count: 90,
            lastUsedAt: 90,
          },
          {
            agentKind: "kimi",
            modelId: "k3",
            effort: "ultra",
            fast: false,
            count: 80,
            lastUsedAt: 80,
          },
          {
            agentKind: "kimi",
            modelId: "k3",
            effort: "max",
            fast: true,
            count: 70,
            lastUsedAt: 70,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
      }),
    ).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 240,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "max", fast: false },
      },
      {
        provider: "claude",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
    ]);
  });

  it("ranks providers only from explicit provider choices and resolves other fields independently", () => {
    expect(
      rankCrossagentCandidates([claudeSonnetOpus, candidates[1]!], {
        crossagentSelectionUsage: [
          {
            agentKind: "claude",
            modelId: "sonnet",
            effort: "high",
            fast: false,
            count: 50,
            lastUsedAt: 30,
            explicitFields: {
              provider: false,
              model: false,
              effort: false,
              fast: false,
            },
          },
          {
            agentKind: "kimi",
            modelId: "k3",
            effort: "max",
            fast: false,
            count: 2,
            lastUsedAt: 20,
            explicitFields: {
              provider: true,
              model: false,
              effort: true,
              fast: false,
            },
          },
          {
            agentKind: "claude",
            modelId: "opus",
            effort: "max",
            fast: true,
            count: 1,
            lastUsedAt: 10,
            explicitFields: {
              provider: false,
              model: true,
              effort: true,
              fast: true,
            },
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
      }),
    ).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 2,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "max", fast: false },
      },
      {
        provider: "claude",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "opus", effort: "max", fast: true },
      },
    ]);
  });

  it("puts the most-specific available manual task route ahead of learned affinity", () => {
    expect(
      rankCrossagentCandidates(candidates, {
        crossagentSelectionUsage: [
          {
            agentKind: "codex",
            modelId: "gpt",
            effort: "high",
            fast: true,
            tags: ["frontend", "ui"],
            count: 100,
            lastUsedAt: 100,
          },
        ],
        routingOverrides: [
          {
            tags: ["frontend"],
            agentKind: "claude",
            modelId: "sonnet",
            effort: "high",
            updatedAt: 20,
          },
          {
            tags: ["frontend", "ui"],
            agentKind: "kimi",
            modelId: "k3",
            effort: "max",
            fast: false,
            updatedAt: 10,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["FE", "user-interface", "design"],
      }),
    ).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["frontend", "ui"],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "max", fast: false },
        matchedOverride: {
          tags: ["frontend", "ui"],
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          fast: false,
          updatedAt: 10,
        },
      },
      {
        provider: "claude",
        rank: 2,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["frontend"],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
        matchedOverride: {
          tags: ["frontend"],
          agentKind: "claude",
          modelId: "sonnet",
          effort: "high",
          updatedAt: 20,
        },
      },
      {
        provider: "codex",
        rank: 3,
        source: "tag-affinity",
        usageCount: 100,
        matchedTags: ["frontend", "ui"],
        learnedTags: [
          { tag: "frontend", count: 100 },
          { tag: "ui", count: 100 },
        ],
        preferredSelection: { model: "gpt", effort: "high", fast: true },
      },
    ]);
  });

  it("carries the exact matched manual override on only its selected primary", () => {
    const broadOverride = {
      tags: ["frontend"],
      agentKind: "claude",
      fallbacks: [{ agentKind: "codex", modelId: "gpt" }],
      updatedAt: 20,
    };
    const exactOverride = {
      tags: ["frontend", "ui"],
      agentKind: "kimi",
      modelId: "k3",
      fallbacks: [{ agentKind: "claude", modelId: "sonnet" }],
      updatedAt: 10,
    };

    expect(
      rankCrossagentCandidates(candidates, {
        crossagentSelectionUsage: [],
        routingOverrides: [broadOverride, exactOverride],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["frontend", "ui"],
      }),
    ).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["frontend", "ui"],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "high", fast: false },
        matchedOverride: exactOverride,
      },
      {
        provider: "claude",
        rank: 2,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["frontend"],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
        matchedOverride: broadOverride,
      },
      {
        provider: "codex",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "gpt", effort: "high", fast: false },
      },
    ]);
  });

  it("ignores manual routes whose provider or selection is unavailable", () => {
    expect(
      rankCrossagentCandidates(candidates.slice(0, 2), {
        crossagentSelectionUsage: [],
        routingOverrides: [
          {
            tags: ["review"],
            agentKind: "removed-provider",
            updatedAt: 30,
          },
          {
            tags: ["review"],
            agentKind: "kimi",
            modelId: "removed-model",
            updatedAt: 20,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["review"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
      {
        provider: "kimi",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "high", fast: false },
      },
    ]);
  });

  it("falls back to a less-specific valid manual route", () => {
    expect(
      rankCrossagentCandidates(candidates.slice(0, 2), {
        crossagentSelectionUsage: [],
        routingOverrides: [
          {
            tags: ["frontend", "ui"],
            agentKind: "kimi",
            modelId: "removed-model",
            updatedAt: 20,
          },
          {
            tags: ["frontend"],
            agentKind: "claude",
            modelId: "sonnet",
            updatedAt: 10,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["frontend", "ui"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["frontend"],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
        matchedOverride: {
          tags: ["frontend"],
          agentKind: "claude",
          modelId: "sonnet",
          updatedAt: 10,
        },
      },
      {
        provider: "kimi",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "high", fast: false },
      },
    ]);
  });

  it("resolves an effort-only manual route against available models", () => {
    expect(
      rankCrossagentCandidates([claudeSonnetOpus], {
        crossagentSelectionUsage: [],
        routingOverrides: [
          {
            tags: ["review"],
            agentKind: "claude",
            effort: "max",
            updatedAt: 10,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["review"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["review"],
        learnedTags: [],
        preferredSelection: { model: "opus", effort: "max", fast: false },
        matchedOverride: {
          tags: ["review"],
          agentKind: "claude",
          effort: "max",
          updatedAt: 10,
        },
      },
    ]);
  });

  it("resolves a Fast-only manual route against available models", () => {
    expect(
      rankCrossagentCandidates([claudeSonnetOpus], {
        crossagentSelectionUsage: [],
        routingOverrides: [
          {
            tags: ["implementation"],
            agentKind: "claude",
            fast: true,
            updatedAt: 20,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["implementation"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "manual-override",
        usageCount: 0,
        matchedTags: ["implementation"],
        learnedTags: [],
        preferredSelection: { model: "opus", effort: "high", fast: true },
        matchedOverride: {
          tags: ["implementation"],
          agentKind: "claude",
          fast: true,
          updatedAt: 20,
        },
      },
    ]);
  });

  it("keeps an explicit provider vote when its old model details are unavailable", () => {
    expect(
      rankCrossagentCandidates(candidates.slice(0, 2), {
        crossagentSelectionUsage: [
          {
            agentKind: "claude",
            modelId: "removed-model",
            effort: "removed-effort",
            fast: true,
            tags: ["review"],
            count: 5,
            lastUsedAt: 20,
            explicitFields: {
              provider: true,
              model: true,
              effort: true,
              fast: true,
            },
          },
          {
            agentKind: "kimi",
            modelId: "k3",
            effort: "high",
            fast: false,
            tags: ["implementation"],
            count: 2,
            lastUsedAt: 10,
          },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
        contextTags: ["review"],
      }),
    ).toEqual([
      {
        provider: "claude",
        rank: 1,
        source: "tag-affinity",
        usageCount: 5,
        matchedTags: ["review"],
        learnedTags: [{ tag: "review", count: 5 }],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
      {
        provider: "kimi",
        rank: 2,
        source: "crossagent-usage",
        usageCount: 2,
        matchedTags: [],
        learnedTags: [{ tag: "implementation", count: 2 }],
        preferredSelection: { model: "k3", effort: "high", fast: false },
      },
    ]);
  });

  it("the provider ranking behind the global #1 model", () => {
    const preferences = {
      crossagentSelectionUsage: [
        {
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          fast: false,
          count: 7,
          lastUsedAt: 20,
        },
      ],
      favoriteModels: [],
      agentSelectionUsage: [],
    };
    expect(rankCrossagentCandidates(candidates, preferences)).toEqual([
      {
        provider: "kimi",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 7,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "k3", effort: "max", fast: false },
      },
      {
        provider: "claude",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "sonnet", effort: "high", fast: false },
      },
      {
        provider: "codex",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        preferredSelection: { model: "gpt", effort: "high", fast: false },
      },
    ]);
  });
});

describe("rankCrossagentModels", () => {
  it("interleaves models across providers by their own usage", () => {
    expect(
      rankCrossagentModels(cursorAndClaude, {
        crossagentSelectionUsage: [
          { agentKind: "cursor", modelId: "fable", fast: false, count: 9, lastUsedAt: 30 },
          { agentKind: "claude", modelId: "opus", fast: false, count: 5, lastUsedAt: 20 },
          { agentKind: "cursor", modelId: "grok", fast: false, count: 3, lastUsedAt: 10 },
        ],
        favoriteModels: [],
        agentSelectionUsage: [],
      }),
    ).toEqual([
      {
        provider: "cursor",
        model: "fable",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 12,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: true,
      },
      {
        provider: "claude",
        model: "opus",
        rank: 2,
        source: "crossagent-usage",
        usageCount: 5,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: true,
      },
      {
        provider: "cursor",
        model: "grok",
        rank: 3,
        source: "crossagent-usage",
        usageCount: 3,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: false,
      },
      {
        provider: "cursor",
        model: "k3",
        rank: 4,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: false,
      },
    ]);
  });

  it("keeps the global #1 aligned with the top provider's preferred selection", () => {
    const preferences = {
      crossagentSelectionUsage: [
        {
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          fast: false,
          count: 7,
          lastUsedAt: 20,
        },
      ],
      favoriteModels: [],
      agentSelectionUsage: [],
    };
    expect(rankCrossagentModels(candidates, preferences)).toEqual([
      {
        provider: "kimi",
        model: "k3",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 7,
        matchedTags: [],
        learnedTags: [],
        effort: "max",
        fast: false,
        preferred: true,
      },
      {
        provider: "claude",
        model: "sonnet",
        rank: 2,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: true,
      },
      {
        provider: "codex",
        model: "gpt",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: true,
      },
    ]);
  });

  it("ranks favorites and per-model learned tags on non-preferred models", () => {
    expect(
      rankCrossagentModels(cursorAndClaude, {
        crossagentSelectionUsage: [
          {
            agentKind: "cursor",
            modelId: "grok",
            fast: false,
            tags: ["implementation"],
            count: 2,
            lastUsedAt: 10,
          },
        ],
        favoriteModels: [{ agentKind: "cursor", modelId: "k3", presentationMode: "gui" }],
        agentSelectionUsage: [],
      }),
    ).toEqual([
      {
        provider: "cursor",
        model: "grok",
        rank: 1,
        source: "crossagent-usage",
        usageCount: 2,
        matchedTags: [],
        learnedTags: [{ tag: "implementation", count: 2 }],
        effort: "high",
        fast: false,
        preferred: true,
      },
      {
        provider: "cursor",
        model: "k3",
        rank: 2,
        source: "favorite",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: false,
      },
      {
        provider: "claude",
        model: "opus",
        rank: 3,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: true,
      },
      {
        provider: "cursor",
        model: "fable",
        rank: 4,
        source: "built-in",
        usageCount: 0,
        matchedTags: [],
        learnedTags: [],
        effort: "high",
        fast: false,
        preferred: false,
      },
    ]);
  });
});

describe("upsertCrossagentRoutingOverride", () => {
  it("reclassifies an exact normalized tag set", () => {
    expect(
      upsertCrossagentRoutingOverride(
        [
          {
            tags: ["frontend", "ui"],
            agentKind: "claude",
            modelId: "sonnet",
            updatedAt: 10,
          },
        ],
        {
          tags: ["User Interface", "FE"],
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          updatedAt: 20,
        },
      ),
    ).toEqual([
      {
        tags: ["frontend", "ui"],
        agentKind: "kimi",
        modelId: "k3",
        effort: "max",
        updatedAt: 20,
      },
    ]);
  });

  it("caps the number of persisted manual routes", () => {
    let overrides: ReturnType<typeof upsertCrossagentRoutingOverride> = [];
    for (let index = 0; index <= MAX_CROSSAGENT_ROUTING_OVERRIDES; index += 1) {
      overrides = upsertCrossagentRoutingOverride(overrides, {
        tags: [`task-${index}`],
        agentKind: "claude",
        updatedAt: index,
      });
    }

    expect(overrides).toEqual([
      { agentKind: "claude", tags: ["task-100"], updatedAt: 100 },
      { agentKind: "claude", tags: ["task-99"], updatedAt: 99 },
      { agentKind: "claude", tags: ["task-98"], updatedAt: 98 },
      { agentKind: "claude", tags: ["task-97"], updatedAt: 97 },
      { agentKind: "claude", tags: ["task-96"], updatedAt: 96 },
      { agentKind: "claude", tags: ["task-95"], updatedAt: 95 },
      { agentKind: "claude", tags: ["task-94"], updatedAt: 94 },
      { agentKind: "claude", tags: ["task-93"], updatedAt: 93 },
      { agentKind: "claude", tags: ["task-92"], updatedAt: 92 },
      { agentKind: "claude", tags: ["task-91"], updatedAt: 91 },
      { agentKind: "claude", tags: ["task-90"], updatedAt: 90 },
      { agentKind: "claude", tags: ["task-89"], updatedAt: 89 },
      { agentKind: "claude", tags: ["task-88"], updatedAt: 88 },
      { agentKind: "claude", tags: ["task-87"], updatedAt: 87 },
      { agentKind: "claude", tags: ["task-86"], updatedAt: 86 },
      { agentKind: "claude", tags: ["task-85"], updatedAt: 85 },
      { agentKind: "claude", tags: ["task-84"], updatedAt: 84 },
      { agentKind: "claude", tags: ["task-83"], updatedAt: 83 },
      { agentKind: "claude", tags: ["task-82"], updatedAt: 82 },
      { agentKind: "claude", tags: ["task-81"], updatedAt: 81 },
      { agentKind: "claude", tags: ["task-80"], updatedAt: 80 },
      { agentKind: "claude", tags: ["task-79"], updatedAt: 79 },
      { agentKind: "claude", tags: ["task-78"], updatedAt: 78 },
      { agentKind: "claude", tags: ["task-77"], updatedAt: 77 },
      { agentKind: "claude", tags: ["task-76"], updatedAt: 76 },
      { agentKind: "claude", tags: ["task-75"], updatedAt: 75 },
      { agentKind: "claude", tags: ["task-74"], updatedAt: 74 },
      { agentKind: "claude", tags: ["task-73"], updatedAt: 73 },
      { agentKind: "claude", tags: ["task-72"], updatedAt: 72 },
      { agentKind: "claude", tags: ["task-71"], updatedAt: 71 },
      { agentKind: "claude", tags: ["task-70"], updatedAt: 70 },
      { agentKind: "claude", tags: ["task-69"], updatedAt: 69 },
      { agentKind: "claude", tags: ["task-68"], updatedAt: 68 },
      { agentKind: "claude", tags: ["task-67"], updatedAt: 67 },
      { agentKind: "claude", tags: ["task-66"], updatedAt: 66 },
      { agentKind: "claude", tags: ["task-65"], updatedAt: 65 },
      { agentKind: "claude", tags: ["task-64"], updatedAt: 64 },
      { agentKind: "claude", tags: ["task-63"], updatedAt: 63 },
      { agentKind: "claude", tags: ["task-62"], updatedAt: 62 },
      { agentKind: "claude", tags: ["task-61"], updatedAt: 61 },
      { agentKind: "claude", tags: ["task-60"], updatedAt: 60 },
      { agentKind: "claude", tags: ["task-59"], updatedAt: 59 },
      { agentKind: "claude", tags: ["task-58"], updatedAt: 58 },
      { agentKind: "claude", tags: ["task-57"], updatedAt: 57 },
      { agentKind: "claude", tags: ["task-56"], updatedAt: 56 },
      { agentKind: "claude", tags: ["task-55"], updatedAt: 55 },
      { agentKind: "claude", tags: ["task-54"], updatedAt: 54 },
      { agentKind: "claude", tags: ["task-53"], updatedAt: 53 },
      { agentKind: "claude", tags: ["task-52"], updatedAt: 52 },
      { agentKind: "claude", tags: ["task-51"], updatedAt: 51 },
      { agentKind: "claude", tags: ["task-50"], updatedAt: 50 },
      { agentKind: "claude", tags: ["task-49"], updatedAt: 49 },
      { agentKind: "claude", tags: ["task-48"], updatedAt: 48 },
      { agentKind: "claude", tags: ["task-47"], updatedAt: 47 },
      { agentKind: "claude", tags: ["task-46"], updatedAt: 46 },
      { agentKind: "claude", tags: ["task-45"], updatedAt: 45 },
      { agentKind: "claude", tags: ["task-44"], updatedAt: 44 },
      { agentKind: "claude", tags: ["task-43"], updatedAt: 43 },
      { agentKind: "claude", tags: ["task-42"], updatedAt: 42 },
      { agentKind: "claude", tags: ["task-41"], updatedAt: 41 },
      { agentKind: "claude", tags: ["task-40"], updatedAt: 40 },
      { agentKind: "claude", tags: ["task-39"], updatedAt: 39 },
      { agentKind: "claude", tags: ["task-38"], updatedAt: 38 },
      { agentKind: "claude", tags: ["task-37"], updatedAt: 37 },
      { agentKind: "claude", tags: ["task-36"], updatedAt: 36 },
      { agentKind: "claude", tags: ["task-35"], updatedAt: 35 },
      { agentKind: "claude", tags: ["task-34"], updatedAt: 34 },
      { agentKind: "claude", tags: ["task-33"], updatedAt: 33 },
      { agentKind: "claude", tags: ["task-32"], updatedAt: 32 },
      { agentKind: "claude", tags: ["task-31"], updatedAt: 31 },
      { agentKind: "claude", tags: ["task-30"], updatedAt: 30 },
      { agentKind: "claude", tags: ["task-29"], updatedAt: 29 },
      { agentKind: "claude", tags: ["task-28"], updatedAt: 28 },
      { agentKind: "claude", tags: ["task-27"], updatedAt: 27 },
      { agentKind: "claude", tags: ["task-26"], updatedAt: 26 },
      { agentKind: "claude", tags: ["task-25"], updatedAt: 25 },
      { agentKind: "claude", tags: ["task-24"], updatedAt: 24 },
      { agentKind: "claude", tags: ["task-23"], updatedAt: 23 },
      { agentKind: "claude", tags: ["task-22"], updatedAt: 22 },
      { agentKind: "claude", tags: ["task-21"], updatedAt: 21 },
      { agentKind: "claude", tags: ["task-20"], updatedAt: 20 },
      { agentKind: "claude", tags: ["task-19"], updatedAt: 19 },
      { agentKind: "claude", tags: ["task-18"], updatedAt: 18 },
      { agentKind: "claude", tags: ["task-17"], updatedAt: 17 },
      { agentKind: "claude", tags: ["task-16"], updatedAt: 16 },
      { agentKind: "claude", tags: ["task-15"], updatedAt: 15 },
      { agentKind: "claude", tags: ["task-14"], updatedAt: 14 },
      { agentKind: "claude", tags: ["task-13"], updatedAt: 13 },
      { agentKind: "claude", tags: ["task-12"], updatedAt: 12 },
      { agentKind: "claude", tags: ["task-11"], updatedAt: 11 },
      { agentKind: "claude", tags: ["task-10"], updatedAt: 10 },
      { agentKind: "claude", tags: ["task-9"], updatedAt: 9 },
      { agentKind: "claude", tags: ["task-8"], updatedAt: 8 },
      { agentKind: "claude", tags: ["task-7"], updatedAt: 7 },
      { agentKind: "claude", tags: ["task-6"], updatedAt: 6 },
      { agentKind: "claude", tags: ["task-5"], updatedAt: 5 },
      { agentKind: "claude", tags: ["task-4"], updatedAt: 4 },
      { agentKind: "claude", tags: ["task-3"], updatedAt: 3 },
      { agentKind: "claude", tags: ["task-2"], updatedAt: 2 },
      { agentKind: "claude", tags: ["task-1"], updatedAt: 1 },
    ]);
  });
});

describe("removeCrossagentRoutingOverride", () => {
  it("removes a route by normalized tag aliases", () => {
    expect(
      removeCrossagentRoutingOverride(
        [
          {
            tags: ["frontend", "ui"],
            agentKind: "kimi",
            modelId: "k3",
            effort: "max",
            updatedAt: 20,
          },
        ],
        ["front-end", "ui"],
      ),
    ).toEqual([]);
  });
});

describe("incrementAgentSelectionUsage", () => {
  it("the first recorded provider model and effort choice", () => {
    expect(
      incrementAgentSelectionUsage(
        [],
        [{ agentKind: "kimi", effort: "max", fast: false, modelId: "k3" }],
        10,
      ),
    ).toEqual([
      { agentKind: "kimi", count: 1, effort: "max", fast: false, lastUsedAt: 10, modelId: "k3" },
    ]);
  });

  it("an existing provider model and effort choice", () => {
    expect(
      incrementAgentSelectionUsage(
        [
          {
            agentKind: "kimi",
            count: 1,
            effort: "max",
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
          },
        ],
        [{ agentKind: "kimi", effort: "max", fast: false, modelId: "k3" }],
        20,
      ),
    ).toEqual([
      { agentKind: "kimi", count: 2, effort: "max", fast: false, lastUsedAt: 20, modelId: "k3" },
    ]);
  });
});

describe("incrementCrossagentSelectionUsage", () => {
  it("merges legacy entries with equivalent fully explicit selections", () => {
    expect(
      incrementCrossagentSelectionUsage(
        [
          {
            agentKind: "claude",
            modelId: "opus",
            effort: "max",
            fast: true,
            tags: ["review"],
            count: 2,
            lastUsedAt: 10,
          },
        ],
        [
          {
            agentKind: "claude",
            modelId: "opus",
            effort: "max",
            fast: true,
            tags: ["review"],
            explicitFields: {
              provider: true,
              model: true,
              effort: true,
              fast: true,
            },
          },
        ],
        20,
      ),
    ).toEqual([
      {
        agentKind: "claude",
        modelId: "opus",
        effort: "max",
        fast: true,
        tags: ["review"],
        explicitFields: {
          provider: true,
          model: true,
          effort: true,
          fast: true,
        },
        count: 3,
        lastUsedAt: 20,
      },
    ]);
  });

  it("a provider-only selection in empty usage", () => {
    expect(
      incrementCrossagentSelectionUsage(
        [],
        [
          {
            agentKind: "kimi",
            effort: "max",
            explicitFields: { effort: false, fast: false, model: false, provider: true },
            fast: false,
            modelId: "k3",
          },
        ],
        10,
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        count: 1,
        effort: "max",
        explicitFields: { effort: false, fast: false, model: false, provider: true },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
      },
    ]);
  });

  it("a full selection with an existing provider-only bucket", () => {
    expect(
      incrementCrossagentSelectionUsage(
        [
          {
            agentKind: "kimi",
            count: 1,
            effort: "max",
            explicitFields: { effort: false, fast: false, model: false, provider: true },
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
          },
        ],
        [
          {
            agentKind: "kimi",
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: false,
            modelId: "k3",
          },
        ],
        20,
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        count: 1,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: false,
        lastUsedAt: 20,
        modelId: "k3",
      },
      {
        agentKind: "kimi",
        count: 1,
        effort: "max",
        explicitFields: { effort: false, fast: false, model: false, provider: true },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
      },
    ]);
  });

  it("frontend aliases on a first selection", () => {
    expect(
      incrementCrossagentSelectionUsage(
        [],
        [
          {
            agentKind: "claude",
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: true,
            modelId: "opus",
            tags: ["FE", "User Interface"],
          },
        ],
        10,
      ),
    ).toEqual([
      {
        agentKind: "claude",
        count: 1,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: true,
        lastUsedAt: 10,
        modelId: "opus",
        tags: ["frontend", "ui"],
      },
    ]);
  });

  it("a review selection beside an existing frontend bucket", () => {
    expect(
      incrementCrossagentSelectionUsage(
        [
          {
            agentKind: "claude",
            count: 1,
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: true,
            lastUsedAt: 10,
            modelId: "opus",
            tags: ["frontend", "ui"],
          },
        ],
        [
          {
            agentKind: "claude",
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: true,
            modelId: "opus",
            tags: ["code review"],
          },
        ],
        20,
      ),
    ).toEqual([
      {
        agentKind: "claude",
        count: 1,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: true,
        lastUsedAt: 20,
        modelId: "opus",
        tags: ["review"],
      },
      {
        agentKind: "claude",
        count: 1,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: true,
        lastUsedAt: 10,
        modelId: "opus",
        tags: ["frontend", "ui"],
      },
    ]);
  });
});

describe("normalizeCrossagentTags", () => {
  it("normalizes aliases, removes duplicates, and bounds the tag list", () => {
    expect(
      normalizeCrossagentTags([
        " FE ",
        "front-end",
        "User Interface",
        "Code Review",
        "sim driver",
        "backend",
        "extra",
      ]),
    ).toEqual(["backend", "frontend", "review", "simulator", "ui"]);
  });
});

describe("removeCrossagentSelectionUsageEntry", () => {
  const entry = {
    agentKind: "kimi",
    modelId: "k3",
    effort: "max",
    fast: false,
    count: 4,
    lastUsedAt: 10,
    tags: ["mobile", "simulator"],
  };
  const other = {
    agentKind: "claude",
    modelId: "sonnet",
    fast: false,
    count: 2,
    lastUsedAt: 5,
    tags: ["frontend"],
  };

  it("removes one entry and keeps the rest", () => {
    expect(
      removeCrossagentSelectionUsageEntry([entry, other], {
        agentKind: "kimi",
        modelId: "k3",
        effort: "max",
        fast: false,
        tags: ["mobile", "simulator"],
      }),
    ).toEqual([other]);
  });

  it("removes only the entry with matching explicit fields", () => {
    expect(
      removeCrossagentSelectionUsageEntry(
        [
          {
            agentKind: "kimi",
            count: 4,
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
            tags: ["mobile", "simulator"],
          },
          {
            agentKind: "kimi",
            count: 4,
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: false },
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
            tags: ["mobile", "simulator"],
          },
        ],
        {
          agentKind: "kimi",
          effort: "max",
          explicitFields: { effort: true, fast: true, model: true, provider: true },
          fast: false,
          modelId: "k3",
          tags: ["mobile", "simulator"],
        },
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        count: 4,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: false },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
        tags: ["mobile", "simulator"],
      },
    ]);
  });
});

describe("retagCrossagentSelectionUsageEntry", () => {
  const entry = {
    agentKind: "kimi",
    modelId: "k3",
    effort: "max",
    fast: false,
    count: 4,
    lastUsedAt: 10,
    tags: ["mobile", "simulator"],
  };

  it("retags an entry with normalized tags", () => {
    expect(
      retagCrossagentSelectionUsageEntry(
        [
          {
            agentKind: "kimi",
            count: 4,
            effort: "max",
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
            tags: ["mobile", "simulator"],
          },
          {
            agentKind: "claude",
            count: 2,
            fast: false,
            lastUsedAt: 5,
            modelId: "sonnet",
            tags: ["frontend"],
          },
        ],
        {
          agentKind: "kimi",
          effort: "max",
          fast: false,
          modelId: "k3",
          tags: ["mobile", "simulator"],
        },
        ["Mobile Sim", "testing"],
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        count: 4,
        effort: "max",
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
        tags: ["simulator", "testing"],
      },
      {
        agentKind: "claude",
        count: 2,
        fast: false,
        lastUsedAt: 5,
        modelId: "sonnet",
        tags: ["frontend"],
      },
    ]);
  });

  it("merges counts when a retag collides with an existing entry", () => {
    const duplicate = { ...entry, count: 3, lastUsedAt: 50, tags: ["frontend"] };
    expect(
      retagCrossagentSelectionUsageEntry(
        [entry, duplicate],
        {
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          fast: false,
          tags: ["mobile", "simulator"],
        },
        ["frontend"],
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        modelId: "k3",
        effort: "max",
        fast: false,
        count: 7,
        lastUsedAt: 50,
        tags: ["frontend"],
      },
    ]);
  });

  it("drops the tags field when the last tag is removed", () => {
    expect(
      retagCrossagentSelectionUsageEntry(
        [entry],
        {
          agentKind: "kimi",
          modelId: "k3",
          effort: "max",
          fast: false,
          tags: ["mobile", "simulator"],
        },
        [],
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        modelId: "k3",
        effort: "max",
        fast: false,
        count: 4,
        lastUsedAt: 10,
      },
    ]);
  });

  it("retags only the entry with matching explicit fields", () => {
    expect(
      retagCrossagentSelectionUsageEntry(
        [
          {
            agentKind: "kimi",
            count: 4,
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: true },
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
            tags: ["mobile", "simulator"],
          },
          {
            agentKind: "kimi",
            count: 4,
            effort: "max",
            explicitFields: { effort: true, fast: true, model: true, provider: false },
            fast: false,
            lastUsedAt: 10,
            modelId: "k3",
            tags: ["mobile", "simulator"],
          },
        ],
        {
          agentKind: "kimi",
          effort: "max",
          explicitFields: { effort: true, fast: true, model: true, provider: true },
          fast: false,
          modelId: "k3",
          tags: ["mobile", "simulator"],
        },
        ["frontend"],
      ),
    ).toEqual([
      {
        agentKind: "kimi",
        count: 4,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
        tags: ["frontend"],
      },
      {
        agentKind: "kimi",
        count: 4,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: false },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
        tags: ["mobile", "simulator"],
      },
    ]);
  });
});

describe("crossagentSelectionUsageEntryKey", () => {
  it("a selection with all fields explicit", () => {
    expect(
      crossagentSelectionUsageEntryKey({
        agentKind: "kimi",
        count: 4,
        effort: "max",
        explicitFields: { effort: true, fast: true, model: true, provider: true },
        fast: false,
        lastUsedAt: 10,
        modelId: "k3",
        tags: ["mobile", "simulator"],
      }),
    ).toEqual({
      agentKind: "kimi",
      effort: "max",
      explicitFields: { effort: true, fast: true, model: true, provider: true },
      fast: false,
      modelId: "k3",
      tags: ["mobile", "simulator"],
    });
  });
});
