import { beforeEach, describe, expect, it } from "vitest";
import type { AgentCapability, AgentStatus, Thread, ThreadConfig } from "@/shared/contracts";
import type { CrewMemberSelection, ThreadCrewBinding } from "@/shared/crew";
import { useAppStore } from "@/renderer/state/appStore";
import {
  buildLeadHandoffConfig,
  buildLeadHandoffProviders,
  resolveLeadHandoffContext,
} from "./leadHandoff";

function capabilities(overrides: Partial<AgentCapability> = {}): AgentCapability {
  return {
    models: [
      { id: "opus-5.5", label: "Opus 5.5" },
      { id: "sonnet-5.5", label: "Sonnet 5.5" },
    ],
    efforts: ["low", "high"],
    modelEfforts: { "opus-5.5": ["low", "high"], "sonnet-5.5": ["low", "high"] },
    defaultEffort: "low",
    fastModels: ["opus-5.5"],
    modes: ["agent"],
    approvalPolicies: [
      { id: "on-request", label: "On request" },
      { id: "never", label: "Never" },
    ],
    defaultApprovalPolicy: "on-request",
    sandboxModes: [{ id: "workspace-write", label: "Workspace write" }],
    defaultSandboxMode: "workspace-write",
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    presentationModes: ["gui"],
    mcpScope: { gui: "launch", terminal: "none" },
    settingDefs: [],
    ...overrides,
  };
}

function agent(kind: string, label: string, caps = capabilities()): AgentStatus {
  return { kind, label, installed: true, authState: "authenticated", capabilities: caps };
}

const claude = agent("claude", "Claude");
const codex = agent(
  "codex",
  "Codex",
  capabilities({ models: [{ id: "gpt-5.5", label: "GPT-5.5" }], modelEfforts: {} }),
);
const binding: ThreadCrewBinding = {
  version: 1,
  crewId: "crew-1",
  name: "Night shift",
  policy: "crew-only",
  roles: [{ id: "builder", label: "Builder", selection: { agentKind: "codex", model: "gpt-5.5" } }],
};
const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  agentKind: "codex",
  config: { model: "gpt-5.5", crossagentMcp: true, crew: binding },
  title: "Thread",
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  presentationMode: "gui",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

function seedTranscript() {
  useAppStore.setState({
    runtimeItemIdsByThread: { [thread.id]: ["u1"] },
    runtimeItemsByIdByThread: {
      [thread.id]: {
        u1: {
          id: "u1",
          type: "user_message",
          state: "completed",
          payload: { content: [{ kind: "text", text: "Fix the flaky test" }] },
          streams: {},
        },
      },
    },
  } as never);
}

describe("buildLeadHandoffProviders", () => {
  const current = {
    kind: "codex",
    label: "Codex",
    capabilities: codex.capabilities,
    presentationMode: "gui" as const,
  };

  it("lists the current provider first, then every installed provider that can lead a crew", () => {
    const noCrewLead = agent(
      "gemini",
      "Gemini",
      capabilities({ mcpScope: { gui: "none", terminal: "none" } }),
    );
    const providers = buildLeadHandoffProviders({
      agents: [codex, claude, noCrewLead],
      hiddenModelsByAgent: {},
      current,
    });
    expect(providers.map((provider) => provider.kind)).toEqual(["codex", "claude"]);
    expect(providers[0]).toBe(current);
  });

  it("keeps hidden models out of the other providers", () => {
    const providers = buildLeadHandoffProviders({
      agents: [codex, agent("fixture-lead", "Fixture lead")],
      hiddenModelsByAgent: { "fixture-lead": ["sonnet-5.5"] },
      current,
    });
    const models = providers.find((provider) => provider.kind === "fixture-lead")?.capabilities
      .models;
    expect(models?.map((model) => model.id)).toEqual(["opus-5.5"]);
  });
});

describe("buildLeadHandoffConfig", () => {
  const selection: CrewMemberSelection = {
    agentKind: "claude",
    model: "opus-5.5",
    effort: "high",
    fast: true,
    contextSize: "1m",
  };
  const baseInput = {
    agent: claude,
    selection,
    binding,
    sourceConfig: thread.config,
    deps: { providerConfigs: {}, hiddenModelsByAgent: {} },
  };

  it("keeps the crew binding and applies the picked model, effort, Fast and context size", () => {
    const config = buildLeadHandoffConfig(baseInput);
    expect(config.crew).toEqual(binding);
    expect(config).toMatchObject({
      model: "opus-5.5",
      effort: "high",
      fast: true,
      contextSize: "1m",
    });
  });

  it("carries the picked runtime variant", () => {
    const config = buildLeadHandoffConfig({
      ...baseInput,
      selection: { ...selection, runtimeVariant: "sdk" },
    });
    expect(config.runtimeVariant).toBe("sdk");
  });

  it("applies the target provider's saved defaults, such as its permission level", () => {
    const config = buildLeadHandoffConfig({
      ...baseInput,
      deps: {
        providerConfigs: { claude: { model: "sonnet-5.5", approvalPolicy: "never" } },
        hiddenModelsByAgent: {},
      },
    });
    expect(config.approvalPolicy).toBe("never");
    // The saved launch model does not override the picked one.
    expect(config.model).toBe("opus-5.5");
  });

  it("falls back to the provider default permission level without saved defaults", () => {
    expect(buildLeadHandoffConfig(baseInput).approvalPolicy).toBe("on-request");
  });

  it("carries the source thread's MCP servers into the target config", () => {
    expect(buildLeadHandoffConfig(baseInput).crossagentMcp).toBe(true);
  });
});

describe("resolveLeadHandoffContext", () => {
  const targetConfig: ThreadConfig = { model: "opus-5.5" };
  const input = {
    thread,
    sourceLabel: "Codex",
    sourcePresentationMode: "gui" as const,
    targetAgent: claude,
    targetConfig,
    readThreadToolEnabled: true,
    threadMentionToolsAvailable: true,
  };

  beforeEach(() => {
    useAppStore.setState({ runtimeItemIdsByThread: {}, runtimeItemsByIdByThread: {} } as never);
  });

  it("hands the target the source thread to read when read_thread is available", () => {
    expect(resolveLeadHandoffContext(input)).toEqual({ strategy: "thread-transcript" });
  });

  it("writes the stored transcript to a context file when read_thread is unavailable", () => {
    seedTranscript();
    const context = resolveLeadHandoffContext({ ...input, readThreadToolEnabled: false });
    expect(context).toMatchObject({
      strategy: "context-file",
      extracted: { contentKind: "transcript" },
    });
    expect(context?.strategy === "context-file" && context.extracted?.summary).toContain(
      "Fix the flaky test",
    );
  });

  it("starts without context when there is neither history nor a session", () => {
    expect(resolveLeadHandoffContext({ ...input, readThreadToolEnabled: false })).toEqual({
      strategy: "context-file",
      extracted: null,
    });
  });

  it("returns undefined when a stored session has to be extracted by the provider", () => {
    const withSession: Thread = {
      ...thread,
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-10-01T00:00:00.000Z" },
    };
    expect(
      resolveLeadHandoffContext({ ...input, thread: withSession, readThreadToolEnabled: false }),
    ).toBeUndefined();
  });

  it("returns undefined for a terminal source, which cannot continue in place", () => {
    expect(
      resolveLeadHandoffContext({ ...input, sourcePresentationMode: "terminal" }),
    ).toBeUndefined();
  });

  it("falls back to a context file when the target cannot guarantee read_thread", () => {
    const targetWithoutMcp = agent(
      "claude",
      "Claude",
      capabilities({ mcpScope: { gui: "none", terminal: "none" } }),
    );
    seedTranscript();
    expect(resolveLeadHandoffContext({ ...input, targetAgent: targetWithoutMcp })).toMatchObject({
      strategy: "context-file",
    });
  });
});
