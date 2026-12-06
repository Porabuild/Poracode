import { expect, it, vi } from "vitest";
import type { ThreadCrewBinding } from "@/shared/crew";
import { agentCapabilitySchema } from "@/shared/contracts";
import { dispatchTool, type SubagentToolContext } from "./toolRegistry";
import { flush, makeHarness, PARENT } from "./testHarness";
import type { SpawnableAgent } from "./types";

const WORKER: SpawnableAgent = {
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
};

const CAPABILITIES = agentCapabilitySchema.parse({
  supportsResume: true,
  models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
  efforts: ["high"],
  approvalPolicies: [{ id: "never", label: "Full access" }],
  sandboxModes: [{ id: "danger-full-access", label: "Full access" }],
});

const CREW: ThreadCrewBinding = {
  version: 1,
  policy: "crew-only",
  roles: [
    {
      id: "builder",
      label: "Builder",
      parallel: 1,
      selection: { agentKind: "codex", model: "gpt-5.5", effort: "high" },
    },
  ],
};

function deferred<T>() {
  return Promise.withResolvers<T>();
}

it("does not spawn a background task that resolved after the parent stopped", async () => {
  const h = makeHarness();
  const roster = deferred<SpawnableAgent[]>();
  const listSpawnableAgents = vi.fn<() => Promise<SpawnableAgent[]>>(() => roster.promise);
  const ctx: SubagentToolContext = {
    parentThreadId: PARENT,
    runManager: h.manager,
    listSpawnableAgents,
  };

  const pending = dispatchTool(
    "spawn_agent",
    { provider: "codex", prompt: "Implement the brief", background: true },
    ctx,
  );
  await flush();
  expect(listSpawnableAgents).toHaveBeenCalledOnce();
  void h.manager.interruptForThread(PARENT);
  roster.resolve([WORKER]);

  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("stopped");
  expect(h.manager.listRuns(PARENT)).toEqual([]);
  expect(h.inputs).toHaveLength(0);
});

it("does not start a workflow whose provider resolution outlived a parent stop", async () => {
  const h = makeHarness();
  const roster = deferred<SpawnableAgent[]>();
  const listSpawnableAgents = vi.fn<() => Promise<SpawnableAgent[]>>(() => roster.promise);
  const ctx: SubagentToolContext = {
    parentThreadId: PARENT,
    runManager: h.manager,
    listSpawnableAgents,
  };

  const pending = dispatchTool(
    "run_workflow",
    {
      action: "start",
      background: true,
      tasks: [{ id: "build", prompt: "Implement the brief", write_scope: [] }],
    },
    ctx,
  );
  await flush();
  expect(listSpawnableAgents).toHaveBeenCalledOnce();
  void h.manager.interruptForThread(PARENT);
  roster.resolve([WORKER]);

  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("stopped");
  expect(h.manager.listRuns(PARENT)).toEqual([]);
  expect(h.inputs).toHaveLength(0);
});

it("does not continue a completed worker when a parent stop overtook role resolution", async () => {
  const h = makeHarness({
    resume: { sessionId: "helper-session" },
    statusCapabilities: CAPABILITIES,
  });
  const roster = deferred<SpawnableAgent[]>();
  const listSpawnableAgents = vi.fn<() => Promise<SpawnableAgent[]>>(() => roster.promise);
  const ctx: SubagentToolContext = {
    parentThreadId: PARENT,
    runManager: h.manager,
    getCrew: () => CREW,
    listSpawnableAgents,
  };

  // Start with a resolved roster so the first role run launches.
  const firstRoster = Promise.resolve([WORKER]);
  ctx.listSpawnableAgents = () => firstRoster;
  const spawned = await dispatchTool(
    "spawn_agent",
    { role: "builder", prompt: "First task", background: true },
    ctx,
  );
  expect(spawned.isError).not.toBe(true);
  const runId = (JSON.parse(spawned.content[0]!.text) as { run_id: string }).run_id;
  await h.waitForTurn(0, 1);
  h.handles[0]!.completeTurn("completed");
  await h.manager.waitForSettlement(PARENT, runId);

  ctx.listSpawnableAgents = listSpawnableAgents;
  const pending = dispatchTool(
    "steer_agent",
    { run_id: runId, prompt: "Second task", background: true },
    ctx,
  );
  await flush();
  expect(listSpawnableAgents).toHaveBeenCalledOnce();
  void h.manager.interruptForThread(PARENT);
  roster.resolve([WORKER]);

  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("stopped");
  expect(h.inputs).toHaveLength(1);
  expect(h.manager.listRuns(PARENT)[0]?.continued_by).toBeUndefined();
});

it("allows the next delegation after a parent stop", async () => {
  const h = makeHarness();
  const ctx: SubagentToolContext = {
    parentThreadId: PARENT,
    runManager: h.manager,
    listSpawnableAgents: async () => [WORKER],
  };

  void h.manager.interruptForThread(PARENT);
  const result = await dispatchTool(
    "spawn_agent",
    { provider: "codex", prompt: "Next task", background: true },
    ctx,
  );
  expect(result.isError).not.toBe(true);
  h.manager.cancelAllForThread(PARENT);
});
