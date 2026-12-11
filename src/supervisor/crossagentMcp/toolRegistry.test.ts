import { defaultCrossagentRuntime } from "./availability";
import { prepareWorkerTurn } from "./continuationPlan";
import { describe, expect, it, vi } from "vitest";
import type { AgentKind, AgentStatus } from "@/shared/contracts";
import type { ThreadCrewBinding } from "@/shared/crew";
import type { AgentAdapter } from "@/supervisor/agents/base";
import { MAX_CONCURRENT_CHILDREN_PER_PARENT, type SubagentRunManager } from "./SubagentRunManager";
import { listCrossagentEligibleProviders } from "./routingSnapshot";
import { CREW_INSTRUCTIONS_ABSENT_TEXT, crewSetBriefText } from "./crewBrief";
import {
  buildSpawnableAgents,
  buildSubagentInstructions,
  CROSSAGENT_MCP_INSTRUCTIONS_BASE,
  CROSSAGENT_MCP_INSTRUCTIONS_BASE_WITHOUT_CREW_INSTRUCTIONS,
  dispatchTool,
  TOOLS,
} from "./toolRegistry";
import type { SubagentToolContext } from "./toolRegistry";
import { resolveSelectionArgs } from "./toolSpawn";
import { prepareSubagentRun } from "./spawnPlan";
import type { SpawnableAgent } from "./types";

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind: "claude" as AgentKind,
    label: "Claude",
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: [
        { id: "claude-haiku-4", label: "Haiku 4" },
        { id: "claude-sonnet-4.5", label: "Sonnet 4.5" },
        { id: "claude-opus-4", label: "Opus 4.8" },
      ],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: false,
      supportsDirectInput: true,
    },
    ...overrides,
  } as unknown as AgentStatus;
}

describe("buildSpawnableAgents", () => {
  it("advertises one profile and keeps same-model ACP and SDK choices distinct through launch", () => {
    const kind = "grok:work";
    const status = makeStatus({ kind, label: "Work" });
    const caps = {
      ...status.capabilities,
      models: [{ id: "shared", label: "Shared" }],
    };
    const installed = {
      installed: true,
      authState: "authenticated",
      authUsesProviderLogin: false,
    } as const;
    status.runtimeVariants = {
      acp: { ...installed, presentationMode: "gui", capabilities: caps },
      sdk: {
        ...installed,
        presentationMode: "gui",
        capabilities: { ...caps, modelEfforts: { shared: ["high"] } },
      },
      cli: { ...installed, presentationMode: "terminal", capabilities: caps },
    };
    status.sessionRuntimeRouting = {
      prefixes: { "sdk:": "sdk" },
      fallbackRuntime: "acp",
    };
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        kind,
        {
          kind,
          label: "Work",
          capabilities: caps,
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const agents = buildSpawnableAgents(adapters, [status]);
    expect(agents).toHaveLength(1);
    expect(Object.keys(agents[0]!.runtimeVariants!)).toEqual(["acp", "sdk"]);
    expect(
      resolveSelectionArgs({ provider: "cursor:work", model: "shared", reasoning: "high" }, agents)
        .args,
    ).toMatchObject({
      provider: kind,
      model: "shared",
      runtimeVariant: "sdk",
      reasoning: "high",
    });
    expect(() =>
      resolveSelectionArgs({ provider: kind, model: "shared", runtimeVariant: "cli" }, agents),
    ).toThrow(/not currently available/);
    const plan = prepareSubagentRun(
      {
        adapters,
        getStatusCapabilities: (_kind, runtime) =>
          runtime ? status.runtimeVariants?.[runtime]?.capabilities : undefined,
      },
      {
        projectLocation: { kind: "windows", path: "C:/repo" },
        config: { model: "lead" },
      },
      {
        agent: kind,
        model: "shared",
        runtimeVariant: "sdk",
        prompt: "Check the fixture",
        fallbacks: [{ agent: kind, model: "shared", runtimeVariant: "acp" }],
      },
    );
    expect(plan.attempts.map(({ config }) => [config.model, config.runtimeVariant])).toEqual([
      ["shared", "sdk"],
      ["shared", "acp"],
    ]);
    status.runtimeVariants.acp!.authState = "missing";
    const mixedAuth = buildSpawnableAgents(adapters, [status]);
    expect(mixedAuth[0]?.defaultRuntimeVariant).toBe("sdk");
    expect(resolveSelectionArgs({ provider: kind, model: "shared" }, mixedAuth).args).toMatchObject(
      {
        provider: kind,
        model: "shared",
        runtimeVariant: "sdk",
      },
    );
    expect(() =>
      resolveSelectionArgs(
        {
          provider: kind,
          model: "shared",
          runtimeVariant: "acp",
        },
        mixedAuth,
      ),
    ).toThrow(/not currently available/);

    const deps = {
      adapters,
      getDefaultRuntimeVariant: () => defaultCrossagentRuntime(status, "structured"),
      getStatusCapabilities: (_kind: AgentKind, runtime?: string) => {
        const variant = runtime ? status.runtimeVariants?.[runtime] : undefined;
        return variant?.authState === "authenticated" ? variant.capabilities : null;
      },
    };
    const parent = {
      projectLocation: { kind: "windows" as const, path: "C:/repo" },
      config: { model: "lead" },
    };
    expect(
      prepareSubagentRun(deps, parent, {
        agent: kind,
        model: "shared",
        prompt: "Check the fixture",
      }).attempts[0]?.config.runtimeVariant,
    ).toBe("sdk");
    expect(() =>
      prepareWorkerTurn(deps, parent, { plan, attemptIndex: 1 }, "Continue", false),
    ).toThrow("Runtime acp is unavailable");
  });

  it("attaches a tier to each model", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()]);
    expect(agent?.models).toEqual([
      {
        value: "claude-haiku-4",
        label: "Haiku 4",
        tier: "fast-cheap",
        reasoning: { values: [] },
      },
      {
        value: "claude-sonnet-4.5",
        label: "Sonnet 4.5",
        tier: "balanced",
        reasoning: { values: [] },
      },
      {
        value: "claude-opus-4",
        label: "Opus 4.8",
        tier: "max-capability",
        reasoning: { values: [] },
      },
    ]);
    expect(agent?.provider).toEqual({ value: "claude", label: "Claude" });
    expect(agent?.reasoningOptions).toEqual([]);
    expect(agent?.permissions).toEqual({
      options: [{ value: "full-access", label: "Full access" }],
      default: "full-access",
    });
  });

  it("nests composer reasoning and Fast data under each model", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const status = makeStatus();
    status.capabilities.modelEfforts = {
      "claude-opus-4": ["low", "high", "xhigh"],
    };
    status.capabilities.defaultEffort = "high";
    status.capabilities.fastModels = ["claude-opus-4"];
    const [provider] = buildSpawnableAgents(adapters, [status]);
    expect(provider?.models[2]).toMatchObject({
      reasoning: {
        values: ["low", "high", "xhigh"],
        default: "high",
      },
      fast: { available: true },
    });
    expect(provider?.reasoningOptions).toEqual([
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
      { value: "xhigh", label: "Extra High" },
    ]);
  });

  it("marks structured-runtime agents with execution: structured", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()]);
    expect(agent?.execution).toBe("structured");
  });

  it("includes CLI-only agents via buildSubagentOneShotCommand, marked one-shot", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          buildSubagentOneShotCommand: () => ({ command: "x", args: [] }),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()]);
    expect(agent?.execution).toBe("one-shot");
  });

  it("honors an explicit one-shot preference when both child lanes exist", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "antigravity" as AgentKind,
        {
          createStructuredSession: async () => ({}),
          buildSubagentOneShotCommand: () => ({ command: "agy", args: ["-p"] }),
          subagentExecutionPreference: "one-shot",
        } as unknown as AgentAdapter,
      ],
    ]);

    expect(
      buildSpawnableAgents(adapters, [
        makeStatus({ kind: "antigravity" as AgentKind, label: "Antigravity" }),
      ])[0]?.execution,
    ).toBe("one-shot");
  });

  it("excludes agents that support neither a structured session nor a one-shot child", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      ["claude" as AgentKind, {} as unknown as AgentAdapter],
    ]);
    expect(buildSpawnableAgents(adapters, [makeStatus()])).toEqual([]);
  });

  it("excludes providers disabled in settings", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    expect(
      buildSpawnableAgents(adapters, [makeStatus()], {
        disabledAgents: ["claude"],
        hiddenModels: {},
      }),
    ).toEqual([]);
  });

  it("excludes providers paused only for Crossagents", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    expect(
      buildSpawnableAgents(adapters, [makeStatus()], {
        disabledAgents: [],
        hiddenModels: {},
        crossagentPausedProviders: ["claude"],
      }),
    ).toEqual([]);
  });

  it("keeps paused and fully-filtered providers listed as eligible, but not globally disabled ones", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    expect(
      listCrossagentEligibleProviders(adapters, [makeStatus()], {
        disabledAgents: [],
        hiddenModels: {},
        crossagentPausedProviders: ["claude"],
        crossagentHiddenModels: {
          claude: ["claude-haiku-4", "claude-sonnet-4.5", "claude-opus-4"],
        },
      }),
    ).toEqual([{ kind: "claude", label: "Claude", execution: "structured" }]);
    expect(
      listCrossagentEligibleProviders(adapters, [makeStatus()], {
        disabledAgents: ["claude"],
        hiddenModels: {},
      }),
    ).toEqual([]);
  });

  it("filters hidden models and recomputes the advertised default", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()], {
      disabledAgents: [],
      hiddenModels: { claude: ["claude-haiku-4", "claude-sonnet-4.5"] },
    });
    expect(agent?.models.map((model) => model.value)).toEqual(["claude-opus-4"]);
    expect(agent?.defaultModel).toBe("claude-opus-4");
  });

  it("applies Crossagents-only model visibility on top of global visibility", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()], {
      disabledAgents: [],
      hiddenModels: { claude: ["claude-haiku-4"] },
      crossagentHiddenModels: { claude: ["claude-sonnet-4.5"] },
    });
    expect(agent?.models.map((model) => model.value)).toEqual(["claude-opus-4"]);
    expect(agent?.defaultModel).toBe("claude-opus-4");
  });

  it("uses a structured provider's dedicated ACP visibility surface when configured", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const [agent] = buildSpawnableAgents(adapters, [makeStatus()], {
      disabledAgents: [],
      hiddenModels: { "claude-acp": ["claude-opus-4"] },
    });
    expect(agent?.models.map((model) => model.value)).not.toContain("claude-opus-4");
  });

  it("ranks the live spawnable roster by matching task tags", () => {
    const adapters = new Map<AgentKind, AgentAdapter>([
      [
        "claude" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
      [
        "kimi" as AgentKind,
        {
          createStructuredSession: async () => ({}),
        } as unknown as AgentAdapter,
      ],
    ]);
    const claude = makeStatus();
    const kimi = makeStatus({
      kind: "kimi" as AgentKind,
      label: "Kimi",
      capabilities: {
        ...makeStatus().capabilities,
        models: [{ id: "k3", label: "K3" }],
      },
    });
    const ranked = buildSpawnableAgents(
      adapters,
      [claude, kimi],
      {
        disabledAgents: [],
        hiddenModels: {},
        favoriteModels: [],
        agentSelectionUsage: [],
        crossagentSelectionUsage: [
          {
            agentKind: "claude",
            modelId: "claude-opus-4",
            fast: false,
            tags: ["frontend", "design"],
            count: 3,
            lastUsedAt: 10,
          },
          {
            agentKind: "kimi",
            modelId: "k3",
            fast: false,
            tags: ["bugfix"],
            count: 20,
            lastUsedAt: 20,
          },
        ],
      },
      ["frontend"],
    );

    expect(ranked.map((agent) => agent.provider.value)).toEqual(["claude", "kimi"]);
    expect(ranked[0]?.preference).toMatchObject({
      source: "tag-affinity",
      matchedTags: ["frontend"],
      learnedTags: [
        { tag: "design", count: 3 },
        { tag: "frontend", count: 3 },
      ],
    });
  });
});

function makeToolContext(): {
  ctx: SubagentToolContext;
} {
  const provider = (id: string, model: string): SpawnableAgent => ({
    provider: { value: id, label: id },
    models: [
      {
        value: model,
        label: model,
        reasoning: { values: ["high"], default: "high" },
      },
    ],
    reasoningOptions: [{ value: "high", label: "High" }],
    defaultModel: model,
    permissions: {
      options: [{ value: "full-access", label: "Full access" }],
      default: "full-access",
    },
    execution: "structured",
    preference: {
      rank: id === "codex" ? 1 : 2,
      source: "built-in",
      usageCount: 0,
      model,
      reasoning: "high",
      fast: false,
    },
  });
  return {
    ctx: {
      parentThreadId: "parent-1",
      runManager: {} as unknown as SubagentRunManager,
      listSpawnableAgents: async () => [provider("codex", "gpt-5.5"), provider("claude", "sonnet")],
    },
  };
}

function resultText(result: { content: Array<{ text: string }> }): string {
  return result.content[0]?.text ?? "";
}

describe("provider discovery", () => {
  const provider: SpawnableAgent = {
    provider: { value: "codex", label: "Codex" },
    models: [
      {
        value: "gpt-5.5",
        label: "GPT-5.5",
        reasoning: { values: ["high"], default: "high" },
      },
    ],
    reasoningOptions: [{ value: "high", label: "High" }],
    defaultModel: "gpt-5.5",
    permissions: {
      options: [{ value: "full-access", label: "Full access" }],
      default: "full-access",
    },
    execution: "structured",
    preference: {
      rank: 1,
      source: "built-in",
      usageCount: 0,
      model: "gpt-5.5",
      reasoning: "high",
      fast: false,
    },
  };

  it("lists compact summaries and resolves full options by id", async () => {
    const { ctx } = makeToolContext();
    ctx.listSpawnableAgents = async () => [provider];

    const listed = await dispatchTool("list_agents", {}, ctx);
    expect(JSON.parse(resultText(listed))).toEqual([
      {
        id: "codex",
        label: "Codex",
        execution: "structured",
        defaultModel: "gpt-5.5",
        modelCount: 1,
        rank: 1,
        preferenceSource: "built-in",
        usageCount: 0,
        preferredModel: "gpt-5.5",
        preferredReasoning: "high",
        preferredFast: false,
        matchedTags: [],
        learnedTags: [],
      },
    ]);

    const detail = await dispatchTool("get_agent", { id: "codex" }, ctx);
    expect(JSON.parse(resultText(detail))).toEqual(provider);
  });

  it("adds the current crew description to list_agents without changing no-crew output", async () => {
    const { ctx } = makeToolContext();
    ctx.listSpawnableAgents = async () => [provider];
    ctx.getCrew = () => ({
      version: 1,
      name: "Ship crew",
      policy: "crew-only",
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5", effort: "high" },
        },
      ],
    });
    ctx.runManager = {
      listRuns: () => [{ role: "builder", status: "running" }],
    } as unknown as SubagentRunManager;
    const listed = JSON.parse(resultText(await dispatchTool("list_agents", {}, ctx)));
    expect(listed).toEqual({
      crew: {
        name: "Ship crew",
        policy: "crew-only",
        instructions:
          "Spawn work with role=<id>; the role sets provider, model, reasoning and Fast. Crew only: use roles for automatic delegation. When the user explicitly requests other agents or models, omit role and pass user_requested=true with the requested selection; no crew change or additional confirmation is needed.",
        roles: [
          {
            role: "builder",
            label: "Builder",
            provider: "codex",
            model: "gpt-5.5",
            reasoning: "high",
            fast: false,
            parallel: 1,
            running: 1,
            available: true,
          },
        ],
      },
    });
  });

  it("includes the unchanged ranked agents array only when policy is crew-first", async () => {
    const { ctx } = makeToolContext();
    ctx.listSpawnableAgents = async () => [provider];
    const ordinary = JSON.parse(resultText(await dispatchTool("list_agents", {}, ctx)));
    ctx.getCrew = () => ({
      version: 1,
      policy: "crew-first",
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    });
    ctx.runManager = { listRuns: () => [] } as unknown as SubagentRunManager;
    const withCrew = JSON.parse(resultText(await dispatchTool("list_agents", {}, ctx)));
    expect(withCrew.agents).toEqual(ordinary);
    expect(withCrew.crew.policy).toBe("crew-first");
    expect(withCrew.crew.instructions).toBe(
      "Spawn work with role=<id>; the role sets provider, model, reasoning and Fast. Crew first: if no role fits or a role is unavailable, you may spawn one of agents without a role.",
    );
  });

  it("returns each specified crew role error through spawn_agent", async () => {
    const { ctx } = makeToolContext();
    ctx.listSpawnableAgents = async () => [provider];
    const baseCrew = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5", effort: "high" },
        },
      ],
    };
    const failure = async (args: Record<string, unknown>, crew?: typeof baseCrew) => {
      delete ctx.getCrew;
      if (crew) ctx.getCrew = () => crew;
      return resultText(await dispatchTool("spawn_agent", args, ctx));
    };
    expect(await failure({ role: "builder", prompt: "work" })).toBe(
      "This thread has no crew; omit role.",
    );
    expect(await failure({ role: "missing", prompt: "work" }, baseCrew)).toBe(
      "Unknown crew role: missing. Roles: builder.",
    );
    expect(await failure({ role: "builder", provider: "claude", prompt: "work" }, baseCrew)).toBe(
      "role=builder sets provider, model, reasoning, Fast and context length; omit them.",
    );
    expect(await failure({ role: "builder", fallbacks: [], prompt: "work" }, baseCrew)).toBe(
      "role=builder uses the role's own fallbacks; omit fallbacks.",
    );
    expect(await failure({ prompt: "work" }, baseCrew)).toBe(
      "This thread's crew is Crew only: spawn with role=<id> (builder) for automatic delegation. If the user explicitly requested other agents or models, omit role and pass user_requested=true with their requested selection.",
    );
  });

  it("returns one requested model without mutating the cached provider catalog", async () => {
    const { ctx } = makeToolContext();
    const full: SpawnableAgent = {
      ...provider,
      models: [
        ...provider.models,
        { value: "other-model", label: "Other", reasoning: { values: [] } },
      ],
    };
    ctx.listSpawnableAgents = async () => [full];
    const result = await dispatchTool("get_agent", { id: "codex", model: "gpt-5.5" }, ctx);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(resultText(result))).toEqual({
      ...full,
      models: [provider.models[0]],
    });
    const all = await dispatchTool("get_agent", { id: "codex" }, ctx);
    expect(JSON.parse(resultText(all))).toEqual(full);
    expect(full.models).toHaveLength(2);
  });

  it.each(["missing", "", false, 123])(
    "rejects unavailable or invalid model filter %j",
    async (model) => {
      const { ctx } = makeToolContext();
      ctx.listSpawnableAgents = async () => [provider];
      const result = await dispatchTool("get_agent", { id: "codex", model }, ctx);
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/model/i);
    },
  );

  it("returns a tool error for an unknown provider id", async () => {
    const { ctx } = makeToolContext();
    ctx.listSpawnableAgents = async () => [provider];
    const result = await dispatchTool("get_agent", { id: "missing" }, ctx);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Unknown provider id");
  });
});

describe("manual routing preference tools", () => {
  it("normalizes, validates, lists, and removes user-pinned routes", async () => {
    const { ctx } = makeToolContext();
    let overrides: NonNullable<ReturnType<NonNullable<typeof ctx.listRoutingOverrides>>> = [];
    ctx.listRoutingOverrides = () => overrides;
    ctx.setRoutingOverride = (override) => {
      overrides = [override];
    };
    ctx.removeRoutingOverride = (tags) => {
      overrides = overrides.filter((override) => override.tags.join("\0") !== tags.join("\0"));
    };

    const saved = await dispatchTool(
      "set_routing_preference",
      {
        tags: ["User Interface", "FE"],
        provider: "claude",
        model: "sonnet",
        reasoning: "high",
        fast: false,
      },
      ctx,
    );
    expect(JSON.parse(resultText(saved))).toMatchObject({
      status: "saved",
      override: {
        tags: ["frontend", "ui"],
        agentKind: "claude",
        modelId: "sonnet",
        effort: "high",
        fast: false,
      },
    });

    const listed = await dispatchTool("list_routing_preferences", {}, ctx);
    expect(JSON.parse(resultText(listed))).toEqual(overrides);

    const removed = await dispatchTool(
      "remove_routing_preference",
      { tags: ["front-end", "ui"] },
      ctx,
    );
    expect(JSON.parse(resultText(removed))).toEqual({
      status: "removed",
      tags: ["frontend", "ui"],
    });
    expect(overrides).toEqual([]);
  });

  it("rejects a pinned route that is not currently available", async () => {
    const { ctx } = makeToolContext();
    const saved: unknown[] = [];
    ctx.setRoutingOverride = (override) => {
      saved.push(override);
    };

    const result = await dispatchTool(
      "set_routing_preference",
      {
        tags: ["frontend"],
        provider: "claude",
        model: "missing",
      },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("not currently available");
    expect(saved).toEqual([]);
  });
});

describe("subagent tool registration", () => {
  it("registers the ephemeral subagent-run tools and no full-thread tools", () => {
    const names = new Set(TOOLS.map((tool) => tool.name));
    for (const name of [
      "list_agents",
      "get_agent",
      "crew_instructions",
      "spawn_agent",
      "list_routing_preferences",
      "set_routing_preference",
      "remove_routing_preference",
      "wait_for_agent",
      "get_status",
      "list_runs",
      "cancel",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    for (const legacy of ["run_agent", "spawn_agents", "wait_for_agents"]) {
      expect(names.has(legacy)).toBe(false);
    }
    // Full-thread orchestration moved to the `poracode` (app-controls) MCP.
    for (const name of [
      "create_thread",
      "list_threads",
      "get_thread",
      "read_thread",
      "send_to_thread",
      "wait_for_thread",
      "interrupt_thread",
      "close_thread",
    ]) {
      expect(names.has(name)).toBe(false);
    }
  });

  it("declares required fields on the subagent tool schemas", () => {
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    // Cursor's backend rejects tool schemas with a root-level union and fails the
    // whole turn with a provider error, so the prompt/tasks choice is documented
    // in the tool description and enforced by the request parser instead.
    expect(byName.get("spawn_agent")!.inputSchema).not.toHaveProperty("oneOf");
    expect(byName.get("wait_for_agent")!.inputSchema).not.toHaveProperty("oneOf");
    expect(byName.get("spawn_agent")!.inputSchema).toMatchObject({
      type: "object",
      properties: {
        prompt: expect.anything(),
        user_requested: { type: "boolean" },
        tasks: {
          items: { properties: { user_requested: { type: "boolean" } } },
        },
        role: {
          type: "string",
          description:
            "Crew role id from list_agents (for example `sidekick`) when this thread has a crew. The role sets provider, model, reasoning and Fast; omit those.",
        },
      },
    });
    expect(byName.get("run_workflow")!.inputSchema).toMatchObject({
      properties: {
        role: expect.anything(),
        user_requested: { type: "boolean" },
        tasks: {
          items: {
            properties: {
              role: expect.anything(),
              user_requested: { type: "boolean" },
            },
          },
        },
      },
    });
    expect(byName.get("get_agent")!.inputSchema).toMatchObject({
      required: ["id"],
    });
    expect(byName.get("set_routing_preference")!.inputSchema).toMatchObject({
      required: ["tags", "provider"],
    });
    expect(byName.get("remove_routing_preference")!.inputSchema).toMatchObject({
      required: ["tags"],
    });
    expect(byName.get("wait_for_agent")!.inputSchema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        run_id: expect.anything(),
        run_ids: expect.anything(),
      }),
    });
    expect(byName.get("get_status")!.inputSchema).toMatchObject({
      required: ["run_id"],
    });
    expect(byName.get("cancel")!.inputSchema).toMatchObject({
      required: ["run_id"],
    });
    const steerSchema = byName.get("steer_agent")!.inputSchema;
    expect(steerSchema.required).toEqual(["run_id", "prompt"]);
    expect(steerSchema.required).not.toContain("name");
    expect(steerSchema.properties).toMatchObject({ name: { type: "string" } });
    expect(byName.get("list_agents")!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("spawn_agent")!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("keeps repeated bootstrap small and loads coordination policy once", () => {
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain(
      "load the subagent-delegation skill by name",
    );
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain("once using its known path or ID");
  });

  it("drops the crew_instructions pointer from the bootstrap when the tool is disabled", () => {
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain(
      "crew_instructions returns the current roster and delegation rules",
    );
    const disabled = buildSubagentInstructions(undefined, { crewInstructions: false });
    expect(disabled).toBe(CROSSAGENT_MCP_INSTRUCTIONS_BASE_WITHOUT_CREW_INSTRUCTIONS);
    expect(disabled).not.toContain("crew_instructions");
    // The rest of the bootstrap is untouched.
    expect(disabled).toContain("crossagents-qualified tool names");
    expect(disabled).toContain("in this thread");
  });

  it("does not describe an elapsed wait as a reason to cancel an active run", () => {
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("spawn_agent")!.inputSchema).toMatchObject({
      properties: {
        timeout_s: {
          description: expect.stringContaining("leaves the subagent running"),
        },
      },
    });
    expect(byName.get("wait_for_agent")!.description).toContain(
      "wait call timed out while the child stayed active",
    );
    expect(byName.get("cancel")!.description).toContain(
      "Never cancel solely because a wait timed out",
    );
  });

  it("documents cursor-based incremental output with a full_output escape hatch", () => {
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("wait_for_agent")!.description).toContain("incremental");
    expect(byName.get("wait_for_agent")!.inputSchema).toMatchObject({
      properties: {
        full_output: { type: "boolean" },
        after_output_chars: { type: "integer", minimum: 0 },
        after_output_chars_by_run: {
          type: "object",
          additionalProperties: { type: "integer", minimum: 0 },
        },
      },
    });
    expect(byName.get("get_status")!.description).toContain("incremental output");
    expect(byName.get("get_status")!.inputSchema).toMatchObject({
      properties: {
        full_output: { type: "boolean" },
        after_output_chars: { type: "integer", minimum: 0 },
      },
    });
  });

  it("passes full_output and aliased timeouts through to the run manager", async () => {
    const { ctx } = makeToolContext();
    const calls: Array<{ timeoutMs?: number; options?: unknown }> = [];
    ctx.runManager = {
      waitFor: async (
        _runId: string,
        timeoutMs: number,
        _parent: string | undefined,
        options: unknown,
      ) => {
        calls.push({ timeoutMs, options });
        return { status: "completed", output: "x" };
      },
      getStatus: (_runId: string, _parent: string | undefined, options: unknown) => {
        calls.push({ options });
        return { status: "running", output: "" };
      },
    } as unknown as SubagentRunManager;

    // `timeout_seconds` is a common miss for `timeout_s` — it must not silently
    // fall back to the default wait duration.
    await dispatchTool("wait_for_agent", { run_id: "r", timeout_seconds: 30 }, ctx);
    await dispatchTool("wait_for_agent", { run_id: "r", full_output: true }, ctx);
    await dispatchTool("get_status", { run_id: "r", after_output_chars: 25 }, ctx);
    expect(calls).toEqual([
      {
        timeoutMs: 30_000,
        options: {
          outputMode: "quiet",
          fullOutput: false,
          afterOutputChars: 0,
        },
      },
      { timeoutMs: 480_000, options: { fullOutput: true } },
      {
        options: {
          outputMode: "quiet",
          fullOutput: false,
          afterOutputChars: 25,
        },
      },
    ]);
  });

  it("passes independent cursors for a batch wait", async () => {
    const { ctx } = makeToolContext();
    const optionsByRun: unknown[] = [];
    ctx.runManager = {
      waitForMany: async (
        _runIds: readonly string[],
        _timeoutMs: number,
        _parentThreadId: string | undefined,
        options: unknown,
      ) => {
        if (typeof options === "function") {
          const resolveOptions = options as (runId: string) => unknown;
          optionsByRun.push(resolveOptions("a"), resolveOptions("b"));
        }
        return [];
      },
    } as unknown as SubagentRunManager;

    await dispatchTool(
      "wait_for_agent",
      {
        run_ids: ["a", "b"],
        after_output_chars_by_run: { a: 100, b: 20 },
      },
      ctx,
    );

    expect(optionsByRun).toEqual([
      { outputMode: "quiet", fullOutput: false, afterOutputChars: 100 },
      { outputMode: "quiet", fullOutput: false, afterOutputChars: 20 },
    ]);
  });

  it("resolves names in the crossagents namespace", () => {
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain("crossagents-qualified tool names");
  });

  it("requires an explicit user ask in the thread before delegating", () => {
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain("in this thread");
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain("only after the user's explicit request");
    expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain("authorization persists");
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("spawn_agent")!.description).toContain("never spawn before it");
    expect(byName.get("spawn_agent")!.description).toContain(
      "root provider/model/reasoning/fast/permissions/role/user_requested are batch defaults",
    );
  });

  it("asks parents to give every spawned run a descriptive task label", () => {
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("spawn_agent")!.inputSchema).toMatchObject({
      properties: {
        name: {
          description: expect.stringContaining("describing what this run does"),
        },
      },
    });
  });

  it("returns an isError result (not a throw) for removed full-thread tools", async () => {
    const { ctx } = makeToolContext();
    const result = await dispatchTool("create_thread", { prompt: "x" }, ctx);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Unknown tool");
  });

  it("returns the full current crew rules on each crew_instructions call", async () => {
    const { ctx } = makeToolContext();
    expect(resultText(await dispatchTool("crew_instructions", {}, ctx))).toBe(
      CREW_INSTRUCTIONS_ABSENT_TEXT,
    );

    const role = (id: string, label: string, noEdits = false) => ({
      id,
      label,
      ...(noEdits ? { noEdits: true as const } : {}),
      selection: { agentKind: "codex", model: "gpt-5.5" },
    });
    let binding: ThreadCrewBinding = {
      version: 1,
      name: "Ship crew",
      policy: "crew-only",
      roles: [role("builder", "Builder")],
    };
    ctx.getCrew = () => binding;
    const first = await dispatchTool("crew_instructions", {}, ctx);
    expect(resultText(first)).toBe(crewSetBriefText(binding));

    // Resolved fresh on every call: a crew change needs no reconnect or re-initialize.
    binding = {
      ...binding,
      roles: [role("builder", "Builder"), role("reviewer", "Reviewer", true)],
    };
    const second = await dispatchTool("crew_instructions", {}, ctx);
    expect(resultText(second)).toBe(crewSetBriefText(binding));
    expect(resultText(second)).toContain("- reviewer (Reviewer):");
    expect(resultText(second)).toContain("you may run one independent pass with reviewer");
    expect(resultText(second)).not.toBe(resultText(first));
  });

  it("parses parallel tasks, background lifetime, and fallback selections", async () => {
    const { ctx } = makeToolContext();
    const received: unknown[] = [];
    ctx.runManager = {
      spawnMany: (_parentThreadId: string, requests: unknown[]) => {
        received.push(...requests);
        return requests.map((_, index) => ({ runId: `run-${index + 1}` }));
      },
    } as unknown as SubagentRunManager;

    const result = await dispatchTool(
      "spawn_agent",
      {
        background: true,
        tasks: [
          {
            provider: "codex",
            model: "gpt-5.5",
            prompt: "inspect",
            retry_on: "any-failure",
            fallbacks: [{ provider: "claude", model: "sonnet", reasoning: "high" }],
          },
          { provider: "claude", prompt: "review" },
        ],
      },
      ctx,
    );

    expect(JSON.parse(resultText(result))).toEqual({
      runs: [
        { run_id: "run-1", status: "running", output: "" },
        { run_id: "run-2", status: "running", output: "" },
      ],
    });
    expect(received).toEqual([
      {
        agent: "codex",
        model: "gpt-5.5",
        effort: "high",
        fast: false,
        prompt: "inspect",
        background: true,
        retryMode: "any-failure",
        fallbacks: [{ agent: "claude", model: "sonnet", effort: "high" }],
        dispatchProvenance: expect.objectContaining({
          fallbackSource: "per-call",
          retryModeSource: "per-call",
          selection: expect.objectContaining({ source: "explicit" }),
        }),
      },
      {
        agent: "claude",
        model: "sonnet",
        effort: "high",
        fast: false,
        prompt: "review",
        background: true,
        dispatchProvenance: expect.objectContaining({
          fallbackSource: "none",
          retryModeSource: "default",
          selection: expect.objectContaining({ source: "explicit" }),
        }),
      },
    ]);
  });

  it("applies a batch-level selection to tasks unless a task overrides it", async () => {
    const { ctx } = makeToolContext();
    const received: unknown[] = [];
    const listSpawnableAgents = ctx.listSpawnableAgents;
    ctx.listSpawnableAgents = async (tags) =>
      (await listSpawnableAgents(tags)).map((agent) => ({
        ...agent,
        models: agent.models.map((model) => ({
          ...model,
          reasoning: { values: ["low", "high"], default: "low" },
          fast: { available: true },
        })),
        ...(agent.preference
          ? {
              preference: {
                ...agent.preference,
                reasoning: "low",
                fast: false,
              },
            }
          : {}),
      }));
    ctx.runManager = {
      spawnMany: (_parentThreadId: string, requests: unknown[]) => {
        received.push(...requests);
        return requests.map((_, index) => ({ runId: `run-${index + 1}` }));
      },
    } as unknown as SubagentRunManager;

    await dispatchTool(
      "spawn_agent",
      {
        provider: "claude",
        model: "sonnet",
        reasoning: "high",
        fast: true,
        permissions: "full-access",
        tasks: [
          {
            name: "inherited",
            provider: "",
            model: null,
            reasoning: "",
            permissions: null,
            prompt: "inspect",
          },
          {
            name: "overridden",
            provider: "codex",
            model: "gpt-5.5",
            reasoning: "low",
            fast: false,
            prompt: "review",
          },
        ],
      },
      ctx,
    );

    expect(received).toEqual([
      {
        agent: "claude",
        model: "sonnet",
        effort: "high",
        fast: true,
        prompt: "inspect",
        name: "inherited",
        dispatchProvenance: expect.objectContaining({
          fallbackSource: "none",
          retryModeSource: "default",
          selection: expect.objectContaining({ source: "explicit" }),
        }),
      },
      {
        agent: "codex",
        model: "gpt-5.5",
        effort: "low",
        fast: false,
        prompt: "review",
        name: "overridden",
        dispatchProvenance: expect.objectContaining({
          fallbackSource: "none",
          retryModeSource: "default",
          selection: expect.objectContaining({ source: "explicit" }),
        }),
      },
    ]);
  });

  it("rejects oversized task batches before resolving their providers", async () => {
    const { ctx } = makeToolContext();
    const listSpawnableAgents = vi.fn<typeof ctx.listSpawnableAgents>(ctx.listSpawnableAgents);
    ctx.listSpawnableAgents = listSpawnableAgents;

    const result = await dispatchTool(
      "spawn_agent",
      {
        tasks: Array.from({ length: MAX_CONCURRENT_CHILDREN_PER_PARENT + 1 }, (_, index) => ({
          prompt: `task ${index}`,
        })),
      },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(`at most ${MAX_CONCURRENT_CHILDREN_PER_PARENT}`);
    expect(listSpawnableAgents).not.toHaveBeenCalled();
  });

  it("advertises, spawns, and waits for the maximum parallel tasks", async () => {
    const { ctx } = makeToolContext();
    const runs = Array.from({ length: MAX_CONCURRENT_CHILDREN_PER_PARENT }, (_, index) => ({
      runId: `run-${index}`,
    }));
    const results = runs.map(({ runId }) => ({
      run_id: runId,
      status: "completed" as const,
      output: "done",
    }));
    const spawnMany = vi.fn<SubagentRunManager["spawnMany"]>(() => runs);
    const waitForMany = vi.fn<SubagentRunManager["waitForMany"]>(async () => results);
    ctx.runManager = {
      spawnMany,
      waitForMany,
    } as unknown as SubagentRunManager;

    for (const [name, field] of [
      ["spawn_agent", "tasks"],
      ["wait_for_agent", "run_ids"],
    ] as const) {
      expect(TOOLS.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
        properties: { [field]: { maxItems: MAX_CONCURRENT_CHILDREN_PER_PARENT } },
      });
    }
    const spawned = await dispatchTool(
      "spawn_agent",
      {
        background: true,
        tasks: runs.map(({ runId }) => ({ provider: "codex", prompt: runId })),
      },
      ctx,
    );
    expect(spawned.isError).not.toBe(true);
    expect(spawnMany.mock.calls[0]?.[1]).toHaveLength(MAX_CONCURRENT_CHILDREN_PER_PARENT);

    const waited = await dispatchTool(
      "wait_for_agent",
      {
        run_ids: runs.map(({ runId }) => runId),
      },
      ctx,
    );
    expect(waited.isError).not.toBe(true);
    expect(JSON.parse(resultText(waited))).toEqual(results);
    expect(waitForMany).toHaveBeenCalledOnce();
  });

  it("returns immediately when spawn_agent is explicitly backgrounded", async () => {
    const { ctx } = makeToolContext();
    let waited = false;
    let spawnedRequest: unknown;
    ctx.runManager = {
      spawn: (_parentThreadId: string, request: unknown) => {
        spawnedRequest = request;
        return { runId: "run-bg" };
      },
      waitFor: async () => {
        waited = true;
        return { status: "completed" as const, output: "too late" };
      },
    } as unknown as SubagentRunManager;

    const result = await dispatchTool(
      "spawn_agent",
      { provider: "codex", prompt: "keep working", background: true },
      ctx,
    );

    expect(JSON.parse(resultText(result))).toEqual({
      run_id: "run-bg",
      status: "running",
      output: "",
    });
    expect(waited).toBe(false);
    expect(spawnedRequest).toMatchObject({ background: true });
  });

  it("waits by default when spawn_agent is foregrounded", async () => {
    const { ctx } = makeToolContext();
    let waitOptions: unknown;
    ctx.runManager = {
      spawn: () => ({ runId: "run-fg" }),
      waitFor: async (
        _runId: string,
        _timeoutMs: number,
        _parentThreadId: string | undefined,
        options: unknown,
      ) => {
        waitOptions = options;
        return { status: "completed" as const, output: "done" };
      },
    } as unknown as SubagentRunManager;

    const result = await dispatchTool(
      "spawn_agent",
      { provider: "codex", prompt: "finish first" },
      ctx,
    );
    expect(JSON.parse(resultText(result))).toEqual({
      run_id: "run-fg",
      status: "completed",
      output: "done",
    });
    expect(waitOptions).toEqual({
      outputMode: "quiet",
      fullOutput: false,
      currentAttemptOnly: true,
    });
  });

  it.each([false, true])(
    "respects full_output=%s for a foreground task batch",
    async (fullOutput) => {
      const { ctx } = makeToolContext();
      let waitOptions: unknown;
      ctx.runManager = {
        spawnMany: () => [{ runId: "run-1" }, { runId: "run-2" }],
        waitForMany: async (
          _runIds: readonly string[],
          _timeoutMs: number,
          _parentThreadId: string | undefined,
          options: unknown,
        ) => {
          waitOptions = options;
          return [
            { run_id: "run-1", status: "completed" as const, output: "one" },
            { run_id: "run-2", status: "completed" as const, output: "two" },
          ];
        },
      } as unknown as SubagentRunManager;

      await dispatchTool(
        "spawn_agent",
        {
          full_output: fullOutput,
          tasks: [
            { provider: "codex", prompt: "one" },
            { provider: "claude", prompt: "two" },
          ],
        },
        ctx,
      );

      expect(waitOptions).toEqual({
        outputMode: "quiet",
        fullOutput: fullOutput,
        currentAttemptOnly: true,
      });
    },
  );

  it("preserves list_runs and exposes capacity only when requested", async () => {
    const { ctx } = makeToolContext();
    const runs = [{ run_id: "r", status: "running", can_steer: true }];
    const capacity = {
      running: 1,
      limit: MAX_CONCURRENT_CHILDREN_PER_PARENT,
      available_slots: MAX_CONCURRENT_CHILDREN_PER_PARENT - 1,
    };
    ctx.runManager = {
      listRuns: () => runs,
      getCapacity: () => capacity,
    } as unknown as SubagentRunManager;
    expect(JSON.parse(resultText(await dispatchTool("list_runs", {}, ctx)))).toEqual(runs);
    expect(
      JSON.parse(resultText(await dispatchTool("list_runs", { include_capacity: true }, ctx))),
    ).toEqual({ runs, capacity });
  });

  it("routes wait-any and rejects invalid modes", async () => {
    const { ctx } = makeToolContext();
    const waitForMany = vi.fn<SubagentRunManager["waitForMany"]>(async () => []);
    ctx.runManager = { waitForMany } as unknown as SubagentRunManager;
    await dispatchTool("wait_for_agent", { run_ids: ["a", "b"], wait_mode: "any" }, ctx);
    expect(waitForMany.mock.calls[0]?.[4]).toBe("any");
    expect(
      (await dispatchTool("wait_for_agent", { run_ids: ["a"], wait_mode: "wrong" }, ctx)).isError,
    ).toBe(true);
    expect(waitForMany).toHaveBeenCalledOnce();
  });

  it("validates and routes steering with parent ownership", async () => {
    const { ctx } = makeToolContext();
    const steer = vi.fn<SubagentRunManager["steer"]>(async (runId) => ({
      runId,
    }));
    ctx.runManager = { steer } as unknown as SubagentRunManager;
    expect((await dispatchTool("steer_agent", { run_id: "r", prompt: "  " }, ctx)).isError).toBe(
      true,
    );
    expect((await dispatchTool("steer_agent", { prompt: "focus" }, ctx)).isError).toBe(true);
    expect(steer).not.toHaveBeenCalled();
    const result = await dispatchTool(
      "steer_agent",
      { run_id: "r", prompt: "focus on tests", background: true },
      ctx,
    );
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      run_id: "r",
      status: "accepted",
    });
    expect(steer).toHaveBeenCalledWith(
      "r",
      "focus on tests",
      ctx.parentThreadId,
      true,
      undefined,
      undefined,
    );
    expect(TOOLS.find((tool) => tool.name === "steer_agent")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("uses the highest-ranked available selection when provider details are omitted", async () => {
    const { ctx } = makeToolContext();
    let spawnedRequest: unknown;
    const recorded: unknown[] = [];
    ctx.runManager = {
      spawn: (_parentThreadId: string, request: unknown) => {
        spawnedRequest = request;
        return { runId: "run-ranked" };
      },
      waitFor: async () => ({ status: "completed" as const, output: "done" }),
    } as unknown as SubagentRunManager;
    ctx.recordExplicitSelections = (selections) => recorded.push(...selections);

    await dispatchTool("spawn_agent", { prompt: "choose for me" }, ctx);

    expect(spawnedRequest).toMatchObject({
      agent: "codex",
      model: "gpt-5.5",
      effort: "high",
      prompt: "choose for me",
    });
    expect(recorded).toEqual([]);
  });

  it("records which selection fields were explicit without promoting filled defaults", async () => {
    const { ctx } = makeToolContext();
    const recorded: unknown[] = [];
    ctx.runManager = {
      spawn: () => ({ runId: "run-explicit" }),
      waitFor: async () => ({ status: "completed" as const, output: "done" }),
    } as unknown as SubagentRunManager;
    ctx.recordExplicitSelections = (selections) => recorded.push(...selections);

    await dispatchTool("spawn_agent", { provider: "claude", prompt: "use Claude" }, ctx);

    expect(recorded).toEqual([
      {
        selection: expect.objectContaining({
          agent: "claude",
          model: "sonnet",
          effort: "high",
        }),
        explicitFields: {
          provider: true,
          model: false,
          effort: false,
          fast: false,
        },
        tags: [],
      },
    ]);
  });

  it("honors an explicit model by choosing the highest-ranked provider that offers it", async () => {
    const { ctx } = makeToolContext();
    let spawnedRequest: unknown;
    ctx.runManager = {
      spawn: (_parentThreadId: string, request: unknown) => {
        spawnedRequest = request;
        return { runId: "run-model" };
      },
      waitFor: async () => ({ status: "completed" as const, output: "done" }),
    } as unknown as SubagentRunManager;

    await dispatchTool(
      "spawn_agent",
      { model: "sonnet", reasoning: "high", prompt: "use this model" },
      ctx,
    );

    expect(spawnedRequest).toMatchObject({
      agent: "claude",
      model: "sonnet",
      effort: "high",
    });
  });

  it("normalizes task tags for contextual discovery and learned selections", async () => {
    const { ctx } = makeToolContext();
    const rosterTags: string[][] = [];
    const recorded: unknown[] = [];
    const originalList = ctx.listSpawnableAgents;
    ctx.listSpawnableAgents = async (tags) => {
      rosterTags.push([...(tags ?? [])]);
      return originalList();
    };
    ctx.runManager = {
      spawn: () => ({ runId: "run-tags" }),
      waitFor: async () => ({ status: "completed" as const, output: "done" }),
    } as unknown as SubagentRunManager;
    ctx.recordExplicitSelections = (selections) => recorded.push(...selections);

    await dispatchTool("list_agents", { tags: ["FE", "User Interface"] }, ctx);
    await dispatchTool(
      "spawn_agent",
      {
        provider: "claude",
        model: "sonnet",
        prompt: "fix the component",
        tags: ["User Interface", "front-end", "FE"],
      },
      ctx,
    );

    expect(rosterTags).toEqual([
      ["frontend", "ui"],
      ["frontend", "ui"],
    ]);
    expect(recorded).toEqual([
      expect.objectContaining({
        tags: ["frontend", "ui"],
      }),
    ]);
  });

  it("searches an implicitly selected provider's models for explicit constraints", async () => {
    const { ctx } = makeToolContext();
    let spawnedRequest: unknown;
    ctx.listSpawnableAgents = async () => [
      {
        provider: { value: "codex", label: "Codex" },
        models: [
          {
            value: "preferred",
            label: "Preferred",
            reasoning: { values: ["high"], default: "high" },
          },
          {
            value: "capable",
            label: "Capable",
            reasoning: { values: ["high", "max"], default: "high" },
            fast: { available: true },
          },
        ],
        reasoningOptions: [
          { value: "high", label: "High" },
          { value: "max", label: "Max" },
        ],
        defaultModel: "preferred",
        permissions: {
          options: [{ value: "full-access", label: "Full access" }],
          default: "full-access",
        },
        execution: "structured",
        preference: {
          rank: 1,
          source: "crossagent-usage",
          usageCount: 3,
          model: "preferred",
          reasoning: "high",
          fast: false,
        },
      },
    ];
    ctx.runManager = {
      spawn: (_parentThreadId: string, request: unknown) => {
        spawnedRequest = request;
        return { runId: "run-capable" };
      },
      waitFor: async () => ({ status: "completed" as const, output: "done" }),
    } as unknown as SubagentRunManager;

    await dispatchTool(
      "spawn_agent",
      { reasoning: "max", fast: true, prompt: "use a capable model" },
      ctx,
    );

    expect(spawnedRequest).toMatchObject({
      agent: "codex",
      model: "capable",
      effort: "max",
      fast: true,
    });
  });

  it("rejects an explicit provider that is not in the live spawnable roster", async () => {
    const { ctx } = makeToolContext();
    const result = await dispatchTool(
      "spawn_agent",
      { provider: "removed", prompt: "do not launch" },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("not currently available");
  });

  it("waits for parallel tasks through the same spawn_agent call", async () => {
    const { ctx } = makeToolContext();
    ctx.runManager = {
      spawnMany: () => [{ runId: "run-1" }, { runId: "run-2" }],
      waitForMany: async () => [
        { run_id: "run-1", status: "completed" as const, output: "one" },
        { run_id: "run-2", status: "completed" as const, output: "two" },
      ],
    } as unknown as SubagentRunManager;

    const result = await dispatchTool(
      "spawn_agent",
      {
        tasks: [
          { provider: "codex", prompt: "one" },
          { provider: "claude", prompt: "two" },
        ],
      },
      ctx,
    );
    expect(JSON.parse(resultText(result))).toEqual({
      runs: [
        { run_id: "run-1", status: "completed", output: "one" },
        { run_id: "run-2", status: "completed", output: "two" },
      ],
    });
  });
});

describe("union-free schema runtime enforcement", () => {
  function trackingManager() {
    let calls = 0;
    const bump = () => {
      calls += 1;
    };
    const manager = {
      spawn: () => {
        bump();
        return { runId: "run-1" };
      },
      spawnMany: () => {
        bump();
        return [{ runId: "run-1" }];
      },
      waitFor: async () => {
        bump();
        return { status: "completed", output: "" };
      },
      waitForMany: async () => {
        bump();
        return [];
      },
    } as unknown as SubagentRunManager;
    return { manager, count: () => calls };
  }

  it("rejects spawn_agent calls that pass both prompt and tasks", async () => {
    const { ctx } = makeToolContext();
    const { manager, count } = trackingManager();
    ctx.runManager = manager;
    const result = await dispatchTool(
      "spawn_agent",
      { provider: "codex", prompt: "solo", tasks: [{ prompt: "batched" }] },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("not both");
    expect(count()).toBe(0);
  });

  it("rejects wait_for_agent calls that pass both run_id and run_ids", async () => {
    const { ctx } = makeToolContext();
    const { manager, count } = trackingManager();
    ctx.runManager = manager;
    const result = await dispatchTool(
      "wait_for_agent",
      { run_id: "run-1", run_ids: ["run-2"] },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("not both");
    expect(count()).toBe(0);
  });
});

describe("quiet monitoring contract", () => {
  it.each(["spawn_agent", "wait_for_agent", "get_status"])(
    "advertises output_mode on %s",
    (name) => {
      expect(TOOLS.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
        properties: {
          output_mode: { type: "string", enum: ["quiet", "progress"] },
        },
      });
    },
  );

  it.each([{ prompt: "go" }, { tasks: [{ prompt: "one" }, { prompt: "two" }] }])(
    "rejects invalid output modes before spawning %j",
    async (shape) => {
      const { ctx } = makeToolContext();
      const spawn = vi.fn<SubagentRunManager["spawn"]>();
      const spawnMany = vi.fn<SubagentRunManager["spawnMany"]>();
      const record = vi.fn<NonNullable<SubagentToolContext["recordExplicitSelections"]>>();
      ctx.recordExplicitSelections = record;
      ctx.runManager = { spawn, spawnMany } as unknown as SubagentRunManager;
      const result = await dispatchTool(
        "spawn_agent",
        { ...shape, output_mode: "silent", full_output: true },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("output_mode must be quiet or progress");
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnMany).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it("passes quiet through foreground single/batch spawn and cursor-based single/batch reads", async () => {
    const { ctx } = makeToolContext();
    const result = {
      status: "running" as const,
      output: "",
      total_output_chars: 0,
    };
    const waitFor = vi.fn<SubagentRunManager["waitFor"]>(async () => result);
    const waitForMany = vi.fn<SubagentRunManager["waitForMany"]>(async () => [
      { run_id: "a", ...result },
    ]);
    const getStatus = vi.fn<SubagentRunManager["getStatus"]>(() => result);
    ctx.runManager = {
      spawn: () => ({ runId: "a" }),
      spawnMany: () => [{ runId: "a" }],
      waitFor,
      waitForMany,
      getStatus,
    } as unknown as SubagentRunManager;
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      for (const shape of [{ prompt: "go" }, { tasks: [{ prompt: "go" }] }]) {
        expect(
          (await dispatchTool("spawn_agent", { ...shape, output_mode: "quiet" }, ctx)).isError,
        ).not.toBe(true);
      }
    } finally {
      clock.mockRestore();
    }
    expect(waitFor).toHaveBeenLastCalledWith("a", 480000, "parent-1", {
      outputMode: "quiet",
      fullOutput: false,
      currentAttemptOnly: true,
    });
    expect(waitForMany).toHaveBeenLastCalledWith(["a"], 480000, "parent-1", {
      outputMode: "quiet",
      fullOutput: false,
      currentAttemptOnly: true,
    });
    for (const name of ["wait_for_agent", "get_status"]) {
      await dispatchTool(name, { run_id: "a", output_mode: "quiet", after_output_chars: 7 }, ctx);
    }
    expect(waitFor).toHaveBeenLastCalledWith("a", 480000, "parent-1", {
      outputMode: "quiet",
      fullOutput: false,
      afterOutputChars: 7,
    });
    expect(getStatus).toHaveBeenLastCalledWith("a", "parent-1", {
      outputMode: "quiet",
      fullOutput: false,
      afterOutputChars: 7,
    });
    await dispatchTool(
      "wait_for_agent",
      {
        run_ids: ["a"],
        output_mode: "quiet",
        after_output_chars_by_run: { a: 9 },
        wait_mode: "any",
      },
      ctx,
    );
    const call = vi.mocked(ctx.runManager.waitForMany).mock.calls.at(-1)!;
    expect(call[4]).toBe("any");
    expect(typeof call[3] === "function" && call[3]("a")).toEqual({
      outputMode: "quiet",
      fullOutput: false,
      afterOutputChars: 9,
    });
  });
});

it.each(["wait_for_agent", "wait_for_agents"])(
  "rejects invalid batch output_mode before %s waits",
  async (name) => {
    const { ctx } = makeToolContext();
    const waitForMany = vi.fn<SubagentRunManager["waitForMany"]>();
    ctx.runManager = { waitForMany } as unknown as SubagentRunManager;
    const result = await dispatchTool(
      name,
      { run_ids: ["a"], wait_mode: "any", output_mode: "silent" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("output_mode must be quiet or progress");
    expect(waitForMany).not.toHaveBeenCalled();
  },
);

describe("compact result spawn contract", () => {
  it.each([{ prompt: "go" }, { tasks: [{ prompt: "one" }, { prompt: "two" }] }])(
    "validates result_mode before starting %j",
    async (shape) => {
      const { ctx } = makeToolContext();
      const spawn = vi.fn<SubagentRunManager["spawn"]>();
      const spawnMany = vi.fn<SubagentRunManager["spawnMany"]>();
      ctx.runManager = { spawn, spawnMany } as unknown as SubagentRunManager;
      const result = await dispatchTool(
        "spawn_agent",
        { ...shape, result_mode: "invalid", background: true },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnMany).not.toHaveBeenCalled();
    },
  );

  it("applies a batch compact default and rejects an invalid task override atomically", async () => {
    const { ctx } = makeToolContext();
    const spawnMany = vi.fn<SubagentRunManager["spawnMany"]>(() => [
      { runId: "a" },
      { runId: "b" },
    ]);
    ctx.runManager = { spawnMany } as unknown as SubagentRunManager;
    await dispatchTool(
      "spawn_agent",
      {
        result_mode: "compact",
        background: true,
        tasks: [{ prompt: "one" }, { prompt: "two" }],
      },
      ctx,
    );
    expect(spawnMany.mock.calls[0]![1].map((task) => task.resultMode)).toEqual([
      "compact",
      "compact",
    ]);
    spawnMany.mockClear();
    const result = await dispatchTool(
      "spawn_agent",
      {
        result_mode: "compact",
        background: true,
        tasks: [{ prompt: "one" }, { prompt: "two", result_mode: "wrong" }],
      },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(spawnMany).not.toHaveBeenCalled();
  });
});

it("advertises workflow-specific retries and continuation", () => {
  const workflow = TOOLS.find((tool) => tool.name === "run_workflow")!;
  expect(workflow.inputSchema).toMatchObject({
    properties: {
      tasks: {
        maxItems: MAX_CONCURRENT_CHILDREN_PER_PARENT,
        items: { properties: { retry_on: { enum: ["startup"] } } },
      },
      timeout_s: {
        description: expect.stringContaining("run_workflow action=wait"),
      },
    },
  });
});
