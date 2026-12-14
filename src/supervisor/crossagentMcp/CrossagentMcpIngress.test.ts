import pluginManifest from "../../../resources/plugins/subagent-delegation/plugin.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadCrewBinding, threadCrewBindingSchema, type ThreadCrewBinding } from "@/shared/crew";
import { CREW_INSTRUCTIONS_ABSENT_TEXT, crewMcpBriefText, crewSetBriefText } from "./crewBrief";
import { JSON_KEEPALIVE_INTERVAL_MS } from "./jsonResponseKeepalive";
import { CROSSAGENT_PROVIDER_SESSION_ID_ARG, CrossagentMcpIngress } from "./CrossagentMcpIngress";
import type { SubagentRunManager } from "./SubagentRunManager";
import {
  CROSSAGENT_MCP_CREW_INSTRUCTIONS_BASE,
  CROSSAGENT_MCP_INSTRUCTIONS_BASE,
  buildSubagentInstructions,
} from "./toolRegistry";
import type { SpawnableAgent, SpawnAgentRequest } from "./types";

const AGENTS: SpawnableAgent[] = [
  {
    provider: { value: "codex", label: "Codex" },
    models: [
      {
        value: "gpt-5.5",
        label: "GPT-5.5",
        reasoning: {
          values: ["low", "high"],
          default: "high",
        },
        fast: { available: true },
      },
    ],
    reasoningOptions: [
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
    ],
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
  },
];

const PROVIDER_SESSION_THREADS: Record<string, string> = {
  "session-1": "thread-1",
  "session-2": "thread-2",
  "child-1": "thread-1",
};

function makeRunManager(): {
  runManager: SubagentRunManager;
  spawned: Array<{ parentThreadId: string } & SpawnAgentRequest>;
  waitTimeouts: number[];
  setWaitFor: (next: () => Promise<{ status: "completed"; output: string }>) => void;
} {
  const spawned: Array<{ parentThreadId: string } & SpawnAgentRequest> = [];
  const waitTimeouts: number[] = [];
  let waitFor = async () => ({ status: "completed" as const, output: "done" });
  const runManager = {
    spawn: (parentThreadId: string, request: SpawnAgentRequest) => {
      spawned.push({ parentThreadId, ...request });
      return { runId: "run-xyz" };
    },
    spawnMany: (parentThreadId: string, requests: SpawnAgentRequest[]) =>
      requests.map((request, index) => {
        spawned.push({ parentThreadId, ...request });
        return { runId: `run-${index + 1}` };
      }),
    waitFor: (_runId: string, timeoutMs: number) => {
      waitTimeouts.push(timeoutMs);
      return waitFor();
    },
    waitForMany: async (runIds: string[], timeoutMs: number) => {
      waitTimeouts.push(timeoutMs);
      return runIds.map((runId) => ({
        run_id: runId,
        status: "completed" as const,
        output: "done",
      }));
    },
    getStatus: () => ({ status: "completed" as const, output: "done" }),
    listRuns: () => [],
    cancel: async () => {},
    cancelAllForThread: () => {},
  } as unknown as SubagentRunManager;
  return {
    runManager,
    spawned,
    waitTimeouts,
    setWaitFor: (next) => {
      waitFor = next;
    },
  };
}

describe("CrossagentMcpIngress", () => {
  let ingress: CrossagentMcpIngress;
  let token: string;
  let mcpUrl: string;
  let providerToken: string;
  let providerMcpUrl: string;
  let spawned: Array<{ parentThreadId: string } & SpawnAgentRequest>;
  let waitTimeouts: number[];
  let setWaitFor: ReturnType<typeof makeRunManager>["setWaitFor"];
  let crews: Map<string, ThreadCrewBinding>;
  let routingGuide: string;

  beforeEach(async () => {
    const rm = makeRunManager();
    spawned = rm.spawned;
    waitTimeouts = rm.waitTimeouts;
    setWaitFor = rm.setWaitFor;
    crews = new Map();
    routingGuide = "PREFER codex for search.";
    ingress = new CrossagentMcpIngress({
      runManager: rm.runManager,
      getSpawnableAgents: async () => AGENTS,
      getThreadCrew: (threadId) => crews.get(threadId),
      resolveProviderSessionThreadId: (sessionId) => PROVIDER_SESSION_THREADS[sessionId],
      getRoutingGuide: () => routingGuide,
    });
    await ingress.start();
    const config = ingress.registerThread("thread-1");
    if (!config) throw new Error("registerThread returned undefined");
    token = config.token;
    mcpUrl = config.url;
    const providerConfig = ingress.registerProviderSessionThread("thread-1");
    if (!providerConfig) throw new Error("registerProviderSessionThread returned undefined");
    providerToken = providerConfig.token;
    providerMcpUrl = providerConfig.url;
  });

  afterEach(async () => {
    await ingress.dispose();
    vi.useRealTimers();
  });

  async function rpc(method: string, params?: unknown, bearer = token): Promise<Response> {
    return await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
  }

  async function providerRpc(method: string, params?: unknown): Promise<Response> {
    return await fetch(providerMcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${providerToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
  }

  it("honors explicit reviewer requests on an existing crew through the MCP connection", async () => {
    crews.set("thread-1", {
      version: 1,
      policy: "crew-only",
      roles: [
        { id: "sidekick", label: "Sidekick", selection: { agentKind: "claude", model: "sonnet" } },
      ],
    });
    const args = { provider: "codex", model: "gpt-5.5", reasoning: "high", prompt: "Review" };
    const refused = await (
      await rpc("tools/call", { name: "spawn_agent", arguments: args })
    ).json();
    expect(refused.result.isError).toBe(true);
    expect(spawned).toHaveLength(0);
    const allowed = await (
      await rpc("tools/call", {
        name: "spawn_agent",
        arguments: { ...args, user_requested: true },
      })
    ).json();
    expect(allowed.result.isError).not.toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      parentThreadId: "thread-1",
      agent: "codex",
      model: "gpt-5.5",
      effort: "high",
    });
    expect(spawned[0]?.crewRole).toBeUndefined();
    // The exception is scoped to the call, not a persistent policy change.
    const again = await (await rpc("tools/call", { name: "spawn_agent", arguments: args })).json();
    expect(again.result.isError).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(crews.get("thread-1")?.policy).toBe("crew-only");
  });

  it("mints a per-thread token and a /mcp endpoint url", () => {
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(token).toHaveLength(64);
    // Re-registering the same thread reuses the token.
    expect(ingress.registerThread("thread-1")!.token).toBe(token);
  });

  it("closes the native listener and invalidates registrations on disposal", async () => {
    await ingress.dispose();
    expect(ingress.getInfo()).toBeNull();
    expect(ingress.registerThread("thread-1")).toBeUndefined();
    await expect(fetch(mcpUrl)).rejects.toThrow(/fetch failed|ECONNREFUSED|connect/i);
    await expect(ingress.dispose()).resolves.toBeUndefined();
  });

  it("rejects unknown tokens with 401", async () => {
    const res = await rpc("tools/list", undefined, "deadbeef");
    expect(res.status).toBe(401);
  });

  it("flushes silent keepalives while pending and returns one unchanged JSON result", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const deferred = Promise.withResolvers<{ status: "completed"; output: string }>();
    setWaitFor(() => deferred.promise);
    const res = await rpc("tools/call", {
      name: "wait_for_agent",
      arguments: { run_id: "run-xyz" },
    });
    expect(res.headers.get("content-type")).toBe("application/json");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(text).toBe("\n");
    await vi.advanceTimersByTimeAsync(JSON_KEEPALIVE_INTERVAL_MS);
    text += decoder.decode((await reader.read()).value);
    expect(text).toBe("\n\n");
    deferred.resolve({ status: "completed", output: "ready" });
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    expect(JSON.parse(text)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "completed", output: "ready" }),
          },
        ],
      },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up keepalives on disconnection without cancelling the pending worker", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const deferred = Promise.withResolvers<{ status: "completed"; output: string }>();
    setWaitFor(() => deferred.promise);
    const res = await rpc("tools/call", {
      name: "wait_for_agent",
      arguments: { run_id: "run-xyz" },
    });
    await res.body!.cancel();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    deferred.resolve({ status: "completed", output: "ready" });
  });

  it("shares one provider credential while routing concurrent sessions independently", async () => {
    const secondConfig = ingress.registerProviderSessionThread("thread-2");
    expect(secondConfig?.token).toBe(providerToken);
    expect(providerToken).not.toBe(token);

    await Promise.all([
      providerRpc("tools/call", {
        name: "spawn_agent",
        arguments: {
          provider: "codex",
          prompt: "first",
        },
        _meta: { threadId: "session-1" },
      }),
      providerRpc("tools/call", {
        name: "spawn_agent",
        arguments: {
          provider: "codex",
          prompt: "second",
          [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "session-2",
        },
      }),
    ]);

    expect(spawned).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ parentThreadId: "thread-1", prompt: "first" }),
        expect.objectContaining({ parentThreadId: "thread-2", prompt: "second" }),
      ]),
    );
  });

  it("invalidates the shared provider credential when the ingress restarts", async () => {
    const rm = makeRunManager();
    const restarted = new CrossagentMcpIngress({
      runManager: rm.runManager,
      getSpawnableAgents: async () => AGENTS,
      resolveProviderSessionThreadId: (sessionId) => PROVIDER_SESSION_THREADS[sessionId],
    });
    await restarted.start();
    try {
      const restartedConfig = restarted.registerProviderSessionThread("thread-1");
      expect(restartedConfig?.token).not.toBe(providerToken);
    } finally {
      await restarted.dispose();
    }
  });

  it("fails closed when provider-session routing metadata is missing or stale", async () => {
    const missing = await providerRpc("tools/call", {
      name: "list_agents",
      arguments: {},
    });
    expect((await missing.json()).result).toMatchObject({ isError: true });

    const stale = await providerRpc("tools/call", {
      name: "list_agents",
      arguments: { [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "unknown" },
    });
    expect((await stale.json()).result).toMatchObject({ isError: true });
  });

  it("maps child provider sessions to the registered parent thread", async () => {
    const response = await providerRpc("tools/call", {
      name: "spawn_agent",
      arguments: {
        provider: "codex",
        prompt: "from child",
        [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "child-1",
      },
    });
    expect((await response.json()).result.isError).not.toBe(true);
    expect(spawned.at(-1)?.parentThreadId).toBe("thread-1");
  });

  it("enforces disabled tools per resolved provider session", async () => {
    ingress.registerProviderSessionThread("thread-1", ["spawn_agent"]);
    ingress.registerProviderSessionThread("thread-2");

    const blocked = await providerRpc("tools/call", {
      name: "spawn_agent",
      arguments: {
        provider: "codex",
        prompt: "blocked",
        [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "session-1",
      },
    });
    expect((await blocked.json()).result).toMatchObject({ isError: true });

    const allowed = await providerRpc("tools/call", {
      name: "spawn_agent",
      arguments: {
        provider: "codex",
        prompt: "allowed",
        [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "session-2",
      },
    });
    expect((await allowed.json()).result.isError).not.toBe(true);
  });

  it("rejects provider-session calls after the parent thread unregisters", async () => {
    ingress.unregisterThread("thread-1");
    const response = await providerRpc("tools/call", {
      name: "list_agents",
      arguments: { [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "session-1" },
    });
    expect((await response.json()).result).toMatchObject({ isError: true });
  });

  it("returns instructions with the routing guide on initialize", async () => {
    const res = await rpc("initialize");
    const body = await res.json();
    expect(body.result.serverInfo).toEqual({
      name: "crossagents",
      version: pluginManifest.version,
    });
    expect(body.result.protocolVersion).toBe("2025-03-26");
    expect(body.result.instructions).toBe(
      `${CROSSAGENT_MCP_INSTRUCTIONS_BASE}\n\nPREFER codex for search.`,
    );
  });

  it("adds the crew brief and role note only on a crew thread's own connection", async () => {
    crews.set("thread-1", {
      version: 1,
      name: "Night shift",
      policy: "crew-only",
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    });
    const init = await (await rpc("initialize")).json();
    // The crew brief's playbook replaces the core-skill bootstrap for the lead.
    expect(init.result.instructions).toContain(CROSSAGENT_MCP_CREW_INSTRUCTIONS_BASE);
    expect(init.result.instructions).not.toContain("Before first delegation");
    expect(init.result.instructions).toContain(
      '[crew] The user gave this thread a Poracode crew named "Night shift" (Crew only).',
    );
    expect(init.result.instructions).toContain("- builder (Builder; may edit; up to 1 at once).");
    const list = await (await rpc("tools/list")).json();
    const descriptionOf = (name: string) =>
      (list.result.tools as Array<{ name: string; description: string }>).find(
        (tool) => tool.name === name,
      )?.description;
    const note =
      "This thread has a crew: pass role=<id> (builder). Crew only: use roles for automatic delegation. When the user explicitly requests other agents or models, omit role and pass user_requested=true with the requested selection; no crew change or additional confirmation is needed.";
    expect(descriptionOf("spawn_agent")).toContain(note);
    expect(descriptionOf("run_workflow")).toContain(note);
    expect(descriptionOf("list_agents")).not.toContain(note);

    const providerInit = await (await providerRpc("initialize")).json();
    expect(providerInit.result.instructions).not.toContain("[crew]");
    const providerList = await (await providerRpc("tools/list")).json();
    expect(
      (providerList.result.tools as Array<{ name: string; description: string }>).find(
        (tool) => tool.name === "spawn_agent",
      )?.description,
    ).not.toContain("This thread has a crew");
  });

  it("initializes a four-role crew with the compact playbook below the MCP instruction budget", async () => {
    const binding: ThreadCrewBinding = {
      version: 1,
      name: "Product engineering crew",
      policy: "crew-only",
      roles: [
        {
          id: "builder",
          label: "Implementation lead",
          brief: "Implement scoped changes, run targeted checks, and report exact evidence.",
          parallel: 2,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
        {
          id: "reviewer",
          label: "Quality reviewer",
          brief: "Review the entire diff for correctness, regressions, and missed requirements.",
          noEdits: true,
          parallel: 2,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
        {
          id: "scout",
          label: "Codebase explorer",
          brief: "Find the relevant code paths and return specific file and line evidence.",
          noEdits: true,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
        {
          id: "tester",
          label: "Test engineer",
          brief: "Run the requested tests and return results, failures, and artifact paths.",
          parallel: 3,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    };
    crews.set("thread-1", binding);
    const init = await (await rpc("initialize")).json();
    const instructions = init.result.instructions as string;
    const base = buildSubagentInstructions(undefined, { crew: true });

    expect(instructions).toBe(
      `${base}\n\n${crewMcpBriefText(binding, 4096 - base.length - 2)}\n\n${routingGuide}`,
    );
    expect(instructions.length).toBeLessThan(4096);
    expect(instructions).toContain("- Optional review with reviewer:");
    expect(instructions).toContain("- scout (Codebase explorer; no edits; up to 1 at once).");
    for (const role of binding.roles) expect(instructions).toContain(role.brief);
    expect(instructions).not.toContain(crewSetBriefText(binding));
    expect(instructions).not.toContain("How to use the crew:");
  });

  it("keeps critical instructions and a complete overflow notice for 64 short roles", async () => {
    const binding: ThreadCrewBinding = {
      version: 3,
      policy: "crew-only",
      roles: Array.from({ length: 64 }, (_, index) => ({
        id: index === 63 ? "reviewer" : `role-${String(index).padStart(2, "0")}`,
        label: index === 63 ? "Reviewer" : `Engineer ${String(index).padStart(2, "0")}`,
        selection: { agentKind: "codex", model: "gpt-5.5" },
        ...(index === 63 ? { noEdits: true as const } : {}),
      })),
    };
    expect(threadCrewBindingSchema.safeParse(binding).success).toBe(true);
    expect(threadCrewBinding({ crew: binding })?.roles).toHaveLength(64);
    crews.set("thread-1", binding);
    const instructions = (await (await rpc("initialize")).json()).result.instructions as string;
    const repeated = (await (await rpc("initialize")).json()).result.instructions as string;
    const overflow = instructions.match(/^- \+(\d+) more; call list_agents\.$/mu);
    const displayed = instructions.match(/^- role-\d\d \(/gmu) ?? [];

    expect(instructions).toBe(repeated);
    expect(instructions.length).toBeLessThanOrEqual(4096);
    expect(overflow).not.toBeNull();
    expect(displayed.length + Number(overflow?.[1])).toBe(64);
    expect(instructions).toContain(
      "- Delegate work spanning 3+ files, independent parallel slices (spawn_agent tasks=[...]), or broad search/tests to save lead tokens; stay in-loop for small 1–2 file fixes.",
    );
    expect(instructions).toContain("Ask for changed files/lines and exact check results.");
    expect(instructions).toContain("list_agents returns the current roles");
    // The reviewer role is the last of 64 and falls in the overflow, so the
    // compact brief omits the optional review line rather than referencing a role the
    // lead cannot see; the overflow directive points at the roster tools.
    expect(instructions.slice(0, 4096)).not.toContain("Optional review with reviewer");
  });

  it("prioritizes full reviewer briefs over a 512-character routing guide", async () => {
    const binding: ThreadCrewBinding = {
      version: 3,
      policy: "crew-only",
      roles: Array.from({ length: 64 }, (_, index) => ({
        id: `review-${String(index).padStart(2, "0")}-${"r".repeat(22)}`,
        label: `Review ${String(index).padStart(2, "0")} ${"x".repeat(14)}`,
        brief: `${"Review assigned work and return evidence. ".padEnd(159, "x")}.`,
        noEdits: true,
        selection: { agentKind: "codex", model: "gpt-5.5" },
      })),
    };
    routingGuide = `Review routed work. ${"x".repeat(512 - "Review routed work. ".length)}`;
    expect(routingGuide).toHaveLength(512);
    expect(binding.roles[0]?.id).toHaveLength(32);
    expect(binding.roles[0]?.label).toHaveLength(24);
    expect(binding.roles[0]?.brief).toHaveLength(160);
    expect(threadCrewBindingSchema.safeParse(binding).success).toBe(true);
    expect(threadCrewBinding({ crew: binding })?.roles).toHaveLength(64);
    crews.set("thread-1", binding);
    const instructions = (await (await rpc("initialize")).json()).result.instructions as string;
    const base = buildSubagentInstructions(undefined, { crew: true });

    expect(instructions.startsWith(`${base}\n\n`)).toBe(true);
    expect(instructions.length).toBeLessThanOrEqual(4096);
    expect(instructions.slice(0, 4096)).toContain(`- Optional review with ${binding.roles[0]!.id}`);
    expect(instructions).toMatch(/^- \+\d+ more; call list_agents\.$/mu);
    expect(instructions).toContain(binding.roles[0]!.brief);
    expect(instructions).toContain("[Routing guide truncated.]");
  });

  it.each([false, true])("bounds routing guidance with crew=%s", async (withCrew) => {
    if (withCrew) {
      crews.set("thread-1", {
        version: 1,
        policy: "crew-only",
        roles: [
          { id: "reviewer", label: "Reviewer", selection: { agentKind: "codex", model: "m" } },
        ],
      });
    }
    routingGuide = "";
    const initial = (await (await rpc("initialize")).json()).result.instructions as string;
    const capacity = 4096 - initial.length - 2;
    routingGuide = "x".repeat(capacity);
    const exact = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(exact).toBe(`${initial}\n\n${routingGuide}`);
    expect(exact).toHaveLength(4096);

    routingGuide = `First complete sentence. Second complete line\n${"unfinished".repeat(10_000)}`;
    const byNewline = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(byNewline).toBe(
      `${initial}\n\nFirst complete sentence. Second complete line\n[Routing guide truncated.]`,
    );
    expect(byNewline.length).toBeLessThanOrEqual(4096);

    routingGuide = `First complete sentence. ${"Unfinished".repeat(10_000)}`;
    const bySentence = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(bySentence).toBe(`${initial}\n\nFirst complete sentence.\n[Routing guide truncated.]`);

    routingGuide = `If the work affects e.g. ${"unfinished".repeat(10_000)}`;
    const abbreviation = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(abbreviation).toBe(`${initial}\n\nIf the work affects e.g.\n[Routing guide truncated.]`);

    routingGuide = `Use the docs.\nhttps://example.com/${"path".repeat(10_000)}`;
    const withUrl = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(withUrl).toBe(`${initial}\n\nUse the docs.\n[Routing guide truncated.]`);
    expect(withUrl).not.toContain("example.com");

    routingGuide = "unbroken".repeat(20_000);
    const noBoundary = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(noBoundary).toBe(`${initial}\n\n[Routing guide truncated.]`);
    expect(noBoundary.length).toBeLessThanOrEqual(4096);
    expect(noBoundary.includes("- Optional review with reviewer:")).toBe(withCrew);
  });

  it("reserves a truncation notice when a large roster leaves no room for one", async () => {
    const base = buildSubagentInstructions(undefined, { crew: true });
    let binding: ThreadCrewBinding | undefined;
    for (let padding = 0; padding <= 160; padding++) {
      const candidate: ThreadCrewBinding = {
        version: 3,
        policy: "crew-only",
        roles: Array.from({ length: 64 }, (_, index) => ({
          id: `role-${String(index).padStart(2, "0")}`,
          label: `Engineer ${String(index).padStart(2, "0")}`,
          ...(index === 0 && padding > 0 ? { brief: "x".repeat(padding) } : {}),
          selection: { agentKind: "codex", model: "gpt-5.5" },
        })),
      };
      const crewText = crewMcpBriefText(candidate, 4096 - base.length - 2);
      if (4096 - base.length - 2 - crewText.length < "\n\n[Routing guide truncated.]".length) {
        binding = candidate;
        break;
      }
    }
    expect(binding).toBeDefined();
    crews.set("thread-1", binding!);
    routingGuide = "unfinished".repeat(10_000);
    const instructions = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(instructions.length).toBeLessThanOrEqual(4096);
    expect(instructions).toContain("[crew]");
    expect(instructions).toMatch(/^- \+\d+ more; call list_agents\.$/mu);
    expect(instructions).toContain("[Routing guide truncated.]");
  });

  it("uses the current crew for later initialize and tool discovery requests", async () => {
    const binding: ThreadCrewBinding = {
      version: 1,
      policy: "crew-only",
      roles: [{ id: "builder", label: "Builder", selection: { agentKind: "codex", model: "m" } }],
    };
    crews.set("thread-1", binding);
    expect((await (await rpc("initialize")).json()).result.instructions).toContain("builder");

    crews.set("thread-1", {
      ...binding,
      roles: [{ id: "reviewer", label: "Reviewer", selection: { agentKind: "codex", model: "m" } }],
    });
    const changed = await (await rpc("initialize")).json();
    expect(changed.result.instructions).toContain("- Optional review with reviewer:");
    expect(changed.result.instructions).toContain("- reviewer (Reviewer;");
    expect(changed.result.instructions).not.toContain("- builder (");
    const changedTools = await (await rpc("tools/list")).json();
    expect(
      (changedTools.result.tools as Array<{ name: string; description: string }>).find(
        (tool) => tool.name === "spawn_agent",
      )?.description,
    ).toContain("pass role=<id> (reviewer)");

    crews.delete("thread-1");
    const removed = await (await rpc("initialize")).json();
    expect(removed.result.instructions).not.toContain("[crew]");
    const removedTools = await (await rpc("tools/list")).json();
    expect(
      (removedTools.result.tools as Array<{ name: string; description: string }>).every(
        (tool) => !tool.description.includes("This thread has a crew"),
      ),
    ).toBe(true);
  });

  it("always advertises crew_instructions and answers from the crew at call time", async () => {
    const toolNames = async () =>
      ((await (await rpc("tools/list")).json()).result.tools as Array<{ name: string }>).map(
        (tool) => tool.name,
      );
    expect(await toolNames()).toContain("crew_instructions");
    const noCrew = await (
      await rpc("tools/call", { name: "crew_instructions", arguments: {} })
    ).json();
    expect(noCrew.result).toEqual({
      content: [{ type: "text", text: CREW_INSTRUCTIONS_ABSENT_TEXT }],
    });

    const first: ThreadCrewBinding = {
      version: 1,
      name: "Night shift",
      policy: "crew-only",
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "codex", model: "gpt-5.5" } },
      ],
    };
    crews.set("thread-1", first);
    // No reconnect or re-initialize: the same advertised list, resolved fresh.
    expect(await toolNames()).toContain("crew_instructions");
    const firstCall = await (
      await rpc("tools/call", { name: "crew_instructions", arguments: {} })
    ).json();
    expect(firstCall.result.content[0].text).toBe(crewSetBriefText(first));

    crews.set("thread-1", {
      ...first,
      roles: [
        ...first.roles,
        {
          id: "reviewer",
          label: "Reviewer",
          noEdits: true,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    });
    const changed = crews.get("thread-1")!;
    const secondCall = await (
      await rpc("tools/call", { name: "crew_instructions", arguments: {} })
    ).json();
    expect(secondCall.result.content[0].text).toBe(crewSetBriefText(changed));
    expect(secondCall.result.content[0].text).toContain("- reviewer (Reviewer):");
    expect(secondCall.result.content[0].text).not.toBe(firstCall.result.content[0].text);
  });

  it("answers crew_instructions on a provider-session connection with the no-crew text", async () => {
    // Provider-session connections have no crew-scoped initialize; a call with
    // no resolvable crew gets the same short answer as a crew-less thread.
    const response = await providerRpc("tools/call", {
      name: "crew_instructions",
      arguments: { [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: "session-1" },
    });
    expect((await response.json()).result).toEqual({
      content: [{ type: "text", text: CREW_INSTRUCTIONS_ABSENT_TEXT }],
    });
  });

  it("resolves each provider session's own crew for crew_instructions", async () => {
    ingress.registerProviderSessionThread("thread-2");
    crews.set("thread-1", {
      version: 1,
      policy: "crew-only",
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "codex", model: "gpt-5.5" } },
      ],
    });
    crews.set("thread-2", {
      version: 1,
      policy: "crew-first",
      roles: [
        {
          id: "reviewer",
          label: "Reviewer",
          noEdits: true,
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    });
    const call = async (sessionId: string, name = "crew_instructions") =>
      (
        await providerRpc("tools/call", {
          name,
          arguments: { [CROSSAGENT_PROVIDER_SESSION_ID_ARG]: sessionId },
        })
      ).json();

    const first = await call("session-1");
    expect(first.result.content[0].text).toBe(crewSetBriefText(crews.get("thread-1")!));
    const second = await call("session-2");
    expect(second.result.content[0].text).toBe(crewSetBriefText(crews.get("thread-2")!));
    expect(second.result.content[0].text).toContain("- reviewer (Reviewer):");
    expect(second.result.content[0].text).not.toBe(first.result.content[0].text);

    // Same identity boundary as list_agents: unknown and unregistered sessions fail closed.
    const forged = await call("forged-session");
    expect(forged.result).toMatchObject({ isError: true });
    expect(forged.result.content[0].text).toBe(
      "Unable to route Crossagents call to a live parent thread.",
    );
    expect((await call("forged-session", "list_agents")).result).toEqual(forged.result);

    ingress.unregisterThread("thread-2");
    const stale = await call("session-2");
    expect(stale.result).toMatchObject({ isError: true });
    expect(stale.result.content[0].text).toBe(
      "Unable to route Crossagents call to a live parent thread.",
    );
  });

  it("leaves crew-less threads unchanged", async () => {
    const init = await (await rpc("initialize")).json();
    expect(init.result.instructions).not.toContain("[crew]");
    const list = await (await rpc("tools/list")).json();
    expect(
      (list.result.tools as Array<{ name: string; description: string }>).every(
        (tool) => !tool.description.includes("This thread has a crew"),
      ),
    ).toBe(true);
  });

  it("lists the subagent tools", async () => {
    const res = await rpc("tools/list");
    const body = await res.json();
    const names = (body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual([
      "cancel",
      "crew_instructions",
      "get_agent",
      "get_status",
      "list_agents",
      "list_routing_preferences",
      "list_runs",
      "remove_routing_preference",
      "run_workflow",
      "set_routing_preference",
      "spawn_agent",
      "steer_agent",
      "wait_for_agent",
    ]);
  });

  it("filters disabled subagent tools from discovery and calls", async () => {
    ingress.registerThread("thread-1", ["spawn_agent"]);
    const list = await rpc("tools/list");
    const listBody = await list.json();
    expect(listBody.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "spawn_agent",
    );
    expect(listBody.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "spawn_agents",
    );

    const call = await rpc("tools/call", { name: "spawn_agent", arguments: {} });
    expect((await call.json()).result).toMatchObject({ isError: true });
    expect(listBody.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "run_workflow",
    );
    const workflowCall = await rpc("tools/call", {
      name: "run_workflow",
      arguments: { action: "start", tasks: [] },
    });
    expect((await workflowCall.json()).result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Tool disabled by Poracode: run_workflow" }],
    });
    const batchCall = await rpc("tools/call", { name: "spawn_agents", arguments: {} });
    expect((await batchCall.json()).result).toMatchObject({ isError: true });
  });

  it("fails a workflow at native DAG validation before any stage is spawned", async () => {
    const rm = makeRunManager();
    const validateWorkflowDag = vi.fn<() => Promise<never>>(async () => {
      throw new Error("Workflow dependencies must not contain cycles");
    });
    const nativeIngress = new CrossagentMcpIngress({
      runManager: rm.runManager,
      getSpawnableAgents: async () => AGENTS,
      validateWorkflowDag,
    });
    try {
      await nativeIngress.start();
      const config = nativeIngress.registerThread("native-validation-test");
      if (!config) throw new Error("registerThread returned undefined");
      const response = await fetch(config.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "run_workflow",
            arguments: {
              background: true,
              tasks: [{ id: "build", prompt: "Build", write_scope: ["src/build"] }],
            },
          },
        }),
      });
      const result = (await response.json()).result;
      expect(result).toMatchObject({ isError: true });
      expect(result.content[0]?.text).toContain("Workflow dependencies must not contain cycles");
      expect(validateWorkflowDag).toHaveBeenCalledOnce();
      expect(rm.spawned).toHaveLength(0);
    } finally {
      await nativeIngress.dispose();
    }
  });

  it("omits the crew_instructions pointer and tool when the connection disables it", async () => {
    ingress.registerThread("thread-1", ["crew_instructions"]);
    crews.set("thread-1", {
      version: 1,
      policy: "crew-only",
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "codex", model: "gpt-5.5" } },
      ],
    });
    const init = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(init).not.toContain("crew_instructions");
    // The crew brief itself still ships, just without the pointer to the disabled tool.
    expect(init).toContain("[crew]");
    expect(init).toContain("- builder (Builder; may edit; up to 1 at once).");

    const listed = (
      (await (await rpc("tools/list")).json()).result.tools as Array<{ name: string }>
    ).map((tool) => tool.name);
    expect(listed).not.toContain("crew_instructions");
    const call = await rpc("tools/call", { name: "crew_instructions", arguments: {} });
    expect((await call.json()).result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Tool disabled by Poracode: crew_instructions" }],
    });

    // Disabling an unrelated tool leaves the crew_instructions pointer in place.
    ingress.registerThread("thread-1", ["spawn_agent"]);
    const reinit = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(reinit).toContain("The full current rules are available by calling crew_instructions.");
    crews.delete("thread-1");
    const crewless = (await (await rpc("initialize")).json()).result.instructions as string;
    expect(crewless).toContain("crew_instructions returns the current roster");
  });

  it("enforces disabled steering in discovery and calls", async () => {
    ingress.registerThread("thread-1", ["steer_agent"]);
    const list = await rpc("tools/list");
    const body = await list.json();
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "steer_agent",
    );
    const call = await rpc("tools/call", {
      name: "steer_agent",
      arguments: { run_id: "r", prompt: "focus" },
    });
    expect((await call.json()).result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Tool disabled by Poracode: steer_agent" }],
    });
  });

  it("dispatches list_agents", async () => {
    const res = await rpc("tools/call", { name: "list_agents", arguments: {} });
    const body = await res.json();
    const text = body.result.content[0].text;
    expect(JSON.parse(text)).toEqual([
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
  });

  it("resolves the crew from the routed parent for each list_agents call", async () => {
    crews.set("thread-1", {
      version: 1,
      name: "Ship crew",
      policy: "crew-only",
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    });
    const res = await rpc("tools/call", { name: "list_agents", arguments: {} });
    const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(body.result.content[0]!.text)).toMatchObject({
      crew: { name: "Ship crew", policy: "crew-only", roles: [{ role: "builder" }] },
    });
  });

  it("dispatches get_agent by provider id", async () => {
    const res = await rpc("tools/call", {
      name: "get_agent",
      arguments: { id: "codex" },
    });
    const body = await res.json();
    expect(JSON.parse(body.result.content[0].text)).toEqual(AGENTS[0]);
  });

  it("dispatches blocking spawn_agent to the run manager with the caller's parent thread", async () => {
    const res = await rpc("tools/call", {
      name: "spawn_agent",
      arguments: {
        provider: "codex",
        model: "gpt-5.5",
        reasoning: "high",
        fast: true,
        permissions: "full-access",
        prompt: "search the code",
      },
    });
    const body = await res.json();
    expect(JSON.parse(body.result.content[0].text)).toEqual({
      run_id: "run-xyz",
      status: "completed",
      output: "done",
    });
    expect(spawned).toEqual([
      {
        parentThreadId: "thread-1",
        agent: "codex",
        model: "gpt-5.5",
        effort: "high",
        fast: true,
        prompt: "search the code",
        dispatchProvenance: expect.objectContaining({
          fallbackSource: "none",
          retryModeSource: "default",
          selection: expect.objectContaining({ source: "explicit", rankSource: "built-in" }),
        }),
      },
    ]);
  });

  it("executes JSON-RPC batch calls concurrently while preserving response order", async () => {
    let entered = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let bothEntered!: () => void;
    const both = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    setWaitFor(async () => {
      entered += 1;
      if (entered === 2) bothEntered();
      await gate;
      return { status: "completed", output: "done" };
    });

    const responsePromise = fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "spawn_agent",
            arguments: { provider: "codex", prompt: "one" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "spawn_agent",
            arguments: { provider: "codex", prompt: "two" },
          },
        },
      ]),
    });

    await Promise.race([
      both,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("batch calls ran serially")), 500),
      ),
    ]);
    release();
    const body = (await (await responsePromise).json()) as Array<{ id: number }>;
    expect(body.map((reply) => reply.id)).toEqual([1, 2]);
  });

  it("returns an isError result for unknown tools", async () => {
    const res = await rpc("tools/call", { name: "bogus", arguments: {} });
    const body = await res.json();
    expect(body.result.isError).toBe(true);
  });

  it("returns an isError result for spawn_agent without a prompt", async () => {
    const res = await rpc("tools/call", {
      name: "spawn_agent",
      arguments: { provider: "codex" },
    });
    const body = await res.json();
    expect(body.result.isError).toBe(true);
  });

  it("clamps blocking wait timeouts and advertises the cap for threads with a shorter HTTP deadline", async () => {
    ingress.registerThread("thread-1", [], { maxWaitTimeoutMs: 90_000 });
    const listBody = await (await rpc("tools/list")).json();
    const timeoutDescriptionOf = (name: string) =>
      (
        listBody.result.tools as Array<{
          name: string;
          inputSchema: { properties?: { timeout_s?: { description?: string } } };
        }>
      ).find((tool) => tool.name === name)?.inputSchema.properties?.timeout_s?.description;

    expect(timeoutDescriptionOf("spawn_agent")).toContain("default/cap 90");
    expect(timeoutDescriptionOf("wait_for_agent")).toContain("default/cap 90");
    expect(timeoutDescriptionOf("steer_agent")).toContain("default/cap 90");
    expect(timeoutDescriptionOf("run_workflow")).toContain("default/cap 90");

    // Provider-session discovery stays shared/uncapped, while tools/call still
    // enforces the resolved thread's cap.
    const providerListBody = await (await providerRpc("tools/list")).json();
    const providerSpawnTimeout = (
      providerListBody.result.tools as Array<{
        name: string;
        inputSchema: { properties?: { timeout_s?: { description?: string } } };
      }>
    ).find((tool) => tool.name === "spawn_agent")?.inputSchema.properties?.timeout_s?.description;
    expect(providerSpawnTimeout).toContain("default/cap 480");

    await (
      await rpc("tools/call", {
        name: "spawn_agent",
        arguments: { provider: "codex", prompt: "work" },
      })
    ).json();
    await (
      await rpc("tools/call", {
        name: "wait_for_agent",
        arguments: { run_id: "run-xyz", timeout_s: 300 },
      })
    ).json();
    await (
      await rpc("tools/call", {
        name: "wait_for_agent",
        arguments: { run_ids: ["run-xyz"], timeout_s: 30 },
      })
    ).json();
    expect(waitTimeouts[0]).toBeLessThanOrEqual(90_000);
    expect(waitTimeouts[0]).toBeGreaterThan(85_000);
    expect(waitTimeouts[1]).toBe(90_000);
    expect(waitTimeouts[2]).toBe(30_000);

    // Re-registering without a cap restores the full wait window.
    ingress.registerThread("thread-1", []);
    waitTimeouts.length = 0;
    await (
      await rpc("tools/call", {
        name: "wait_for_agent",
        arguments: { run_id: "run-xyz" },
      })
    ).json();
    expect(waitTimeouts).toEqual([480_000]);
  });

  it("acknowledges Streamable HTTP DELETE /mcp session teardown with 204", async () => {
    const res = await fetch(mcpUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(204);
  });

  it("stops routing a thread after unregister", async () => {
    ingress.unregisterThread("thread-1");
    const res = await rpc("tools/list");
    expect(res.status).toBe(401);
  });
});
