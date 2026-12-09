import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectLocation,
  ResolvedMcpServer,
  RuntimeEvent,
  ThreadConfig,
} from "@/shared/contracts";
import type { CreateStructuredSessionInput, StructuredSessionUpdate } from "../../base";

const request = vi.hoisted(() =>
  vi.fn<(method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>>(),
);
const initialize = vi.hoisted(() =>
  vi
    .fn<
      (
        clientName: string,
        clientVersion: string,
        requestedCapabilities?: readonly string[],
        options?: { experimentalApi?: boolean },
      ) => Promise<{
        schema: { version: number; fingerprint: string };
        grantedCapabilities: string[];
      }>
    >()
    .mockResolvedValue({
      schema: { version: 1, fingerprint: "fixture" },
      grantedCapabilities: ["sessionMcp"],
    }),
);
const disposeClient = vi.hoisted(() => vi.fn<() => void>());
const terminate = vi.hoisted(() =>
  vi.fn<(child: EventEmitter, options: { ownedProcessGroup: boolean }) => Promise<void>>(),
);
const spawnMuseServeHost = vi.hoisted(() =>
  vi.fn<
    () => Promise<{ child: EventEmitter; transport: Record<string, never>; hostCookie: string }>
  >(),
);
let notificationHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;
let clientErrorHandler: ((error: Error) => void) | undefined;
let serverRequestHandler:
  | ((request: {
      id: number;
      method: string;
      params: Record<string, unknown>;
    }) => Record<string, unknown>)
  | undefined;

const batchWslCommandsAsync = vi.hoisted(() =>
  vi.fn<() => Promise<{ ok: boolean; stdout: string }[]>>(),
);
vi.mock("@/shared/awaitProcessTermination", () => ({ awaitProcessTermination: terminate }));
vi.mock("../../base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../base")>()),
  batchWslCommandsAsync,
}));
vi.mock("./client", () => ({
  spawnMuseServeHost,
  MuseMspClient: class {
    initialize = initialize;
    request = request;
    dispose = disposeClient;
    onNotification(handler: (method: string, params: Record<string, unknown>) => void) {
      notificationHandler = handler;
    }
    onError(handler: (error: Error) => void) {
      clientErrorHandler = handler;
    }
    onServerRequest(
      handler: (request: {
        id: number;
        method: string;
        params: Record<string, unknown>;
      }) => Record<string, unknown>,
    ) {
      serverRequestHandler = handler;
    }
  },
}));

import { MuseMspStructuredSession } from "./session";
import { MuseMspToolOutputs } from "./toolOutputs";

const projectLocation: ProjectLocation = {
  kind: "wsl",
  distro: "Ubuntu",
  linuxPath: "/mnt/c/project",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\mnt\\c\\project",
};
const config: ThreadConfig = {
  model: "muse-spark-1.3",
  effort: "high",
  approvalPolicy: "on-request",
};

function input(
  overrides: Partial<CreateStructuredSessionInput> = {},
): CreateStructuredSessionInput {
  return {
    threadId: "thread-1",
    projectLocation,
    config,
    presentationMode: "gui",
    ...overrides,
  };
}

function sessionRecord(sessionId = "session-1"): Record<string, unknown> {
  return { sessionId, activeTurnId: null };
}

async function createSession(
  overrides: Partial<CreateStructuredSessionInput> = {},
  respond?: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined,
  variant: "contributor" | "standard" = "contributor",
  forkSource?: { sessionId: string; lastTurnId: string },
) {
  const runtimeEvents: RuntimeEvent[] = [];
  const updates: StructuredSessionUpdate[] = [];
  const errors: string[] = [];
  const closes: string[] = [];
  const child = new EventEmitter();
  spawnMuseServeHost.mockResolvedValue({
    child,
    transport: {},
    hostCookie: "test-host-cookie",
  });
  request.mockImplementation(async (method, params) => {
    const custom = await respond?.(method, params);
    if (custom !== undefined) return custom;
    if (method === "permissionProfile/list") {
      return { profiles: [{ profileId: ":read-only", available: true }] };
    }
    if (method === "session/start" || method === "session/resume") {
      return { session: sessionRecord() };
    }
    if (method === "turn/start") {
      return { turnId: "turn-1", status: "accepted", disposition: "started" };
    }
    return { status: "accepted" };
  });
  const session =
    variant === "standard"
      ? await MuseMspStructuredSession.createStandard(input(overrides), forkSource)
      : await MuseMspStructuredSession.create(input(overrides));
  session.setListener({
    onClose() {
      closes.push("close");
    },
    onError(message) {
      errors.push(message);
    },
    onUpdate(update) {
      updates.push(update);
    },
    onRuntimeEvent(event) {
      runtimeEvents.push(event);
    },
  });
  await session.activate();
  return { session, child, runtimeEvents, updates, errors, closes };
}

beforeEach(() => {
  vi.clearAllMocks();
  terminate.mockResolvedValue(undefined);
  batchWslCommandsAsync.mockResolvedValue([{ ok: true, stdout: "" }]);
  notificationHandler = undefined;
  clientErrorHandler = undefined;
  serverRequestHandler = undefined;
});

function appControlsMcpFixture(): ResolvedMcpServer[] {
  return [
    {
      id: "app-controls",
      name: "poracode",
      timeoutMs: 30_000,
      transport: {
        type: "http",
        url: "http://127.0.0.1:1234/mcp?threadId=thread-1",
        headers: { Authorization: "Bearer wire-token" },
      },
    },
  ];
}

describe("MuseMspStructuredSession", () => {
  it("activates read-only with experimentalApi and starts the exact permission profile", async () => {
    const readOnly = { ...config, approvalPolicy: "read-only" as const };
    const { session } = await createSession({ config: readOnly });

    await session.openThread(readOnly);

    expect(initialize).toHaveBeenCalledWith("poracode", "1.0.0", undefined, {
      experimentalApi: true,
    });
    expect(request).toHaveBeenCalledWith("permissionProfile/list", {});
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({
        approvalMode: "promptUnmatched",
        permissionProfile: ":read-only",
      }),
    );
  });

  it.each([
    ["absent", []],
    ["unavailable", [{ profileId: ":read-only", available: false }]],
  ])("refuses read-only activation when the profile is %s", async (_label, profiles) => {
    const readOnly = { ...config, approvalPolicy: "read-only" as const };
    await expect(
      createSession({ config: readOnly }, (method) =>
        method === "permissionProfile/list" ? { profiles } : undefined,
      ),
    ).rejects.toThrow(/read-only permission profile/);
  });

  it("refuses to open a read-only thread when activation did not admit the profile", async () => {
    const { session } = await createSession();
    await expect(session.openThread({ ...config, approvalPolicy: "read-only" })).rejects.toThrow(
      /read-only permission profile/,
    );
  });

  it("rejects approval transitions into or out of read-only before setApprovalMode", async () => {
    const readOnly = { ...config, approvalPolicy: "read-only" as const };
    const locked = await createSession({ config: readOnly });
    await locked.session.openThread(readOnly);
    request.mockClear();
    await expect(
      locked.session.startTurn("hello", { ...readOnly, approvalPolicy: "on-request" }),
    ).rejects.toThrow(/fixed when the session launches/);
    expect(request).not.toHaveBeenCalledWith("session/setApprovalMode", expect.anything());
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());

    const open = await createSession();
    await open.session.openThread(config);
    request.mockClear();
    await expect(
      open.session.startTurn("hello", { ...config, approvalPolicy: "read-only" }),
    ).rejects.toThrow(/fixed when the session launches/);
    expect(request).not.toHaveBeenCalledWith("session/setApprovalMode", expect.anything());
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
  });

  it("keeps read-only when the host echoes promptUnmatched after the profile launch", async () => {
    const readOnly = { ...config, approvalPolicy: "read-only" as const };
    const { session, updates } = await createSession({ config: readOnly });
    await session.openThread(readOnly);
    updates.length = 0;

    notificationHandler?.("session/approvalModeChanged", {
      sessionId: "session-1",
      mode: "onRequest",
    });

    expect(updates.at(-1)?.config?.approvalPolicy).toBe("read-only");
  });

  it("keeps read-only policy when a durable resume reports promptUnmatched", async () => {
    const readOnly = { ...config, approvalPolicy: "read-only" as const };
    const { session } = await createSession(
      {
        config: readOnly,
        sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-11-17T00:00:00.000Z" },
      },
      (method) =>
        method === "session/resume"
          ? {
              session: { ...sessionRecord(), approvalMode: { mode: "promptUnmatched" } },
            }
          : undefined,
    );

    await expect(session.openThread(readOnly)).resolves.toBe("session-1");
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ permissionProfile: ":read-only" }),
    );
  });

  it("repairs legacy control rows without replaying them as agent invocations", async () => {
    const { session, runtimeEvents } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-11-17T00:00:00.000Z" },
    });
    request.mockImplementation(async (method) =>
      method === "session/resume"
        ? {
            session: sessionRecord(),
            history: {
              items: [
                {
                  itemId: "old-cancel",
                  kind: "toolCall",
                  tool: "subagent_cancel",
                  status: "completed",
                  visibleOutput: '{"status":"rejected","reason":"not_stoppable"}',
                },
              ],
            },
          }
        : {},
    );
    await session.openThread(config);
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: "old-cancel",
        payload: expect.objectContaining({
          isSubAgent: false,
          isSubAgentResume: false,
          status: "error",
          result: '{"status":"rejected","reason":"not_stoppable"}',
        }),
      }),
    );
    expect(runtimeEvents.filter((event) => event.type === "item.started")).toEqual([]);
    await session.dispose();
  });

  it("repairs retained tool media on resume without replaying message history", async () => {
    const { session, runtimeEvents } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-11-17T00:00:00.000Z" },
    });
    const observe = vi.spyOn(MuseMspToolOutputs.prototype, "observe");
    const item = {
      itemId: "old-tool",
      kind: "toolCall",
      status: "completed",
      tool: "read_file",
      callId: "old-call",
      turnId: "old-turn",
      visibleOutput: "Read image file old.png",
    };
    request.mockImplementation(async (method) =>
      method === "session/resume"
        ? {
            session: sessionRecord(),
            history: {
              snapshot: {
                state: {
                  items: [
                    item,
                    { itemId: "old-message", kind: "agentMessage", text: "previous answer" },
                  ],
                },
              },
            },
          }
        : {},
    );
    await session.openThread(config);
    expect(observe).toHaveBeenCalledWith("session-1", "old-tool", item);
    expect(runtimeEvents.filter((event) => event.type === "item.started")).toEqual([]);
    observe.mockRestore();
    await session.dispose();
  });

  it("routes session/start through the catalog's provider for the model", async () => {
    // `session/start` without `providerId` falls back to the server default,
    // whose retained-history policy rejects media — unlike the catalog route
    // the CLI uses.
    const { session } = await createSession();
    request.mockImplementation(async (method) => {
      if (method === "model/list") {
        return {
          models: [
            {
              modelId: "muse-spark-1.3",
              displayLabel: "Muse Spark 1.3",
              providerId: "meta",
              isDefault: true,
              isActive: true,
              contextLimit: 1_000_000,
            },
          ],
          providerId: "meta",
          source: "bundledCatalog",
        };
      }
      if (method === "session/start" || method === "session/resume") {
        return { session: sessionRecord() };
      }
      return { status: "accepted" };
    });
    await session.openThread(config);
    const start = request.mock.calls.find(([method]) => method === "session/start");
    expect(start?.[1]).toMatchObject({ modelId: "muse-spark-1.3", providerId: "meta" });
  });

  it("omits providerId when the catalog lists the model without one, keeping the server default", async () => {
    const { session } = await createSession();
    await session.openThread(config);
    const start = request.mock.calls.find(([method]) => method === "session/start");
    expect(start?.[1]).not.toHaveProperty("providerId");
  });

  it("omits providerId when the model/list lookup fails, keeping the server default", async () => {
    const { session } = await createSession();
    request.mockImplementation(async (method) => {
      if (method === "model/list") throw new Error("model/list unavailable");
      if (method === "session/start" || method === "session/resume") {
        return { session: sessionRecord() };
      }
      return { status: "accepted" };
    });
    await session.openThread(config);
    const start = request.mock.calls.find(([method]) => method === "session/start");
    expect(start?.[1]).not.toHaveProperty("providerId");
  });

  it("launches the writer in Standard mode for old settings that inherit an ambient 1", async () => {
    // Contributor mode is Poracode's opt-in. A settings file that predates the
    // key (or a shell that exports the CLI variable) must not opt a thread in:
    // the writer host always gets an explicit value, and the observer host —
    // which only reads transcripts — stays Standard unconditionally.
    const inherited = { MUSE_CONTRIBUTOR_MODE: "1", PORACODE_TEST_KEEP: "kept" };
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3", effort: "max" },
      env: inherited,
      agentSettings: { existingSetting: "kept" },
    });
    await session.openThread({ ...config, model: "muse-spark-1.3" });

    expect(spawnMuseServeHost).toHaveBeenCalledWith(
      projectLocation,
      expect.objectContaining({
        label: "[muse-msp]",
        serveArgs: ["serve", "--trust-workspace"],
        extraEnv: { MUSE_CONTRIBUTOR_MODE: "0", PORACODE_TEST_KEEP: "kept" },
      }),
    );
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ modelId: "muse-spark-1.3" }),
    );
    await session.dispose();
  });

  it.each(["muse-wonder-1.0", "muse-spark-1.3", "muse-wonder-full-1.0"])(
    "enables contributor mode for opted-in %s",
    async (model) => {
      const optedIn = { allowModelTraining: true };
      const { session } = await createSession({
        config: { ...config, model },
        env: { MUSE_CONTRIBUTOR_MODE: "0" },
        agentSettings: optedIn,
      });
      await session.openThread({ ...config, model });

      expect(spawnMuseServeHost).toHaveBeenCalledWith(
        projectLocation,
        expect.objectContaining({
          label: "[muse-msp]",
          extraEnv: { MUSE_CONTRIBUTOR_MODE: "1" },
        }),
      );
      expect(request).toHaveBeenCalledWith(
        "session/start",
        expect.objectContaining({ modelId: model }),
      );
      await session.dispose();
    },
  );

  it.each(["muse-ember-1.0", "muse-spark-1.1"])(
    "keeps documented Standard-only %s out of contributor mode even when opted in",
    async (model) => {
      const { session } = await createSession({
        config: { ...config, model },
        agentSettings: { allowModelTraining: true },
      });
      await session.openThread({ ...config, model });

      expect(spawnMuseServeHost).toHaveBeenCalledWith(
        projectLocation,
        expect.objectContaining({ label: "[muse-msp]", extraEnv: { MUSE_CONTRIBUTOR_MODE: "0" } }),
      );
      expect(request).toHaveBeenCalledWith(
        "session/start",
        expect.objectContaining({ modelId: model }),
      );
      await session.dispose();
    },
  );

  it("lets an opted-in unknown official model try Contributor on the GUI lane", async () => {
    const model = "muse-ember-2.0";
    const { session } = await createSession({
      config: { ...config, model },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model });

    expect(spawnMuseServeHost).toHaveBeenCalledWith(
      projectLocation,
      expect.objectContaining({ label: "[muse-msp]", extraEnv: { MUSE_CONTRIBUTOR_MODE: "1" } }),
    );
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ modelId: model }),
    );
    await session.dispose();
  });

  it("never forces contributor mode without the strict opt-in", async () => {
    const model = "muse-ember-2.0";
    const { session } = await createSession({
      config: { ...config, model },
      agentSettings: { allowModelTraining: "true" },
    });
    await session.openThread({ ...config, model });
    expect(spawnMuseServeHost).toHaveBeenCalledWith(
      projectLocation,
      expect.objectContaining({ extraEnv: { MUSE_CONTRIBUTOR_MODE: "0" } }),
    );
    await session.dispose();
  });

  it("creates a forced-Standard successor that downgrades a saved alias", async () => {
    const model = "muse-ember-2.0-contributor";
    const { session } = await createSession(
      {
        config: { ...config, model },
        agentSettings: { allowModelTraining: true },
      },
      undefined,
      "standard",
    );
    await session.openThread({ ...config, model });

    expect(spawnMuseServeHost).toHaveBeenCalledWith(
      projectLocation,
      expect.objectContaining({ label: "[muse-msp]", extraEnv: { MUSE_CONTRIBUTOR_MODE: "0" } }),
    );
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ modelId: "muse-ember-2.0" }),
    );
    await session.dispose();
  });

  it("keeps the fallback pin without restarting the same model", async () => {
    const model = "muse-ember-2.0";
    const { session } = await createSession(
      {
        config: { ...config, model },
        agentSettings: { allowModelTraining: true },
      },
      undefined,
      "standard",
    );
    expect(session.requiresRestartForConfig({ model }, { allowModelTraining: true })).toBe(false);
    expect(
      session.requiresRestartForConfig({ model: "muse-ember-3.0" }, { allowModelTraining: true }),
    ).toBe(true);
    await session.dispose();
  });

  it("cold-forks a Standard successor at the source's completed turn", async () => {
    const source = { sessionId: "source-session", lastTurnId: "turn-9" };
    const { session } = await createSession(
      {
        config: { ...config, model: "muse-ember-2.0" },
        agentSettings: { allowModelTraining: true },
        sessionRef: { providerSessionId: "source-session", discoveredAt: "2026-01-01T00:00:00Z" },
      },
      (method) =>
        method === "session/fork"
          ? {
              session: {
                sessionId: "fork-session",
                activeTurnId: null,
                modelId: "muse-ember-2.0",
              },
            }
          : undefined,
      "standard",
      source,
    );
    await session.openThread({ ...config, model: "muse-ember-2.0" });

    expect(request).toHaveBeenCalledWith("session/fork", {
      commandId: expect.any(String),
      sessionId: "source-session",
      cutPoint: { lastTurnId: "turn-9" },
      modelId: "muse-ember-2.0",
    });
    // The source is never resumed or replayed.
    expect(request).not.toHaveBeenCalledWith("session/resume", expect.anything());
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
    expect(session.getSessionRef()?.providerSessionId).toBe("fork-session");
    await session.dispose();
  });

  it("reconciles a fork that reports a different model than requested", async () => {
    const { session } = await createSession(
      {
        config: { ...config, model: "muse-ember-2.0" },
        agentSettings: { allowModelTraining: true },
      },
      (method) =>
        method === "session/fork"
          ? {
              session: { sessionId: "fork-session", activeTurnId: null, modelId: "muse-other-1.0" },
            }
          : undefined,
      "standard",
      { sessionId: "source-session", lastTurnId: "turn-9" },
    );
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({ model: expect.objectContaining({ modelId: "muse-ember-2.0" }) }),
    );
    await session.dispose();
  });

  it("reports an unknown history when a resume omits .lastTurn", async () => {
    const { session } = await createSession(
      {
        config: { ...config, model: "muse-ember-2.0" },
        agentSettings: { allowModelTraining: true },
        sessionRef: { providerSessionId: "old-session", discoveredAt: "2026-01-01T00:00:00Z" },
      },
      (method) =>
        method === "session/resume"
          ? { session: { sessionId: "old-session", activeTurnId: null } }
          : undefined,
    );
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    expect(session.successorHistory()).toEqual({ kind: "none" });
    await session.dispose();
  });

  it("offers a fork boundary from a resume whose last turn completed", async () => {
    const { session } = await createSession(
      {
        config: { ...config, model: "muse-ember-2.0" },
        agentSettings: { allowModelTraining: true },
        sessionRef: { providerSessionId: "old-session", discoveredAt: "2026-01-01T00:00:00Z" },
      },
      (method) =>
        method === "session/resume"
          ? {
              session: { sessionId: "old-session", activeTurnId: null },
              lastTurn: { turnId: "turn-7", terminal: "completed" },
            }
          : undefined,
    );
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    expect(session.successorHistory()).toEqual({
      kind: "fork",
      sessionId: "old-session",
      lastTurnId: "turn-7",
    });
    await session.dispose();
  });

  it("treats a session it just created as known empty", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-ember-2.0" },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    expect(session.successorHistory()).toEqual({ kind: "fresh" });
    await session.dispose();
  });

  it("decides the rejection before publishing the failed terminal", async () => {
    const { session, runtimeEvents } = await createSession({
      config: { ...config, model: "muse-ember-2.0" },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    const notices: Array<{ turnId: string; events: readonly RuntimeEvent[] }> = [];
    const terminalsAtDecision: number[] = [];
    session.observeContributorRejection((notice) => {
      notices.push(notice);
      terminalsAtDecision.push(
        runtimeEvents.filter((event) => event.type === "turn.completed").length,
      );
      // Taking recovery: the losing failure must never be published.
      return true;
    });
    // A fresh session is known empty, so the wrapper would accept this case.

    notificationHandler?.("turn/started", { sessionId: "session-1", turnId: "turn-1" });
    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "turn-1",
      terminal: "failed",
      error: {
        kind: "modelError",
        retryable: false,
        message:
          "model `muse-ember-2.0` does not exist or you lack access [request_id=293a3a8e-048b-478a-8f8d-3d2ca379d86a]",
      },
    });

    expect(notices).toHaveLength(1);
    expect(notices[0]?.turnId).toBe("turn-1");
    // The decision precedes every terminal, so its evidence contains none.
    expect(terminalsAtDecision).toEqual([0]);
    expect(
      notices[0]?.events.some((event) => (event as { type: string }).type === "turn.completed"),
    ).toBe(false);
    // Recovery took it: no canonical failure reached the thread.
    expect(runtimeEvents.filter((event) => event.type === "turn.completed")).toEqual([]);
    expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([]);
    await session.dispose();
  });

  it("keeps the ordinary failure when the observer declines", async () => {
    const { session, runtimeEvents } = await createSession({
      config: { ...config, model: "muse-ember-2.0" },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    session.observeContributorRejection(() => false);

    notificationHandler?.("turn/started", { sessionId: "session-1", turnId: "turn-1" });
    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "turn-1",
      terminal: "failed",
      error: {
        kind: "modelError",
        retryable: false,
        message: "model `muse-ember-2.0` does not exist or you lack access",
      },
    });

    expect(runtimeEvents.some((event) => event.type === "error")).toBe(true);
    expect(
      runtimeEvents.some((event) => event.type === "turn.completed" && event.state === "failed"),
    ).toBe(true);
    await session.dispose();
  });

  it("does not flag an auth failure that merely mentions the model", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-ember-2.0" },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model: "muse-ember-2.0" });
    const notices: unknown[] = [];
    session.observeContributorRejection((notice) => {
      notices.push(notice);
      return false;
    });

    notificationHandler?.("turn/started", { sessionId: "session-1", turnId: "turn-2" });
    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "turn-2",
      terminal: "failed",
      error: {
        kind: "authRequired",
        retryable: false,
        message: "model `muse-ember-2.0` does not exist or you lack access",
      },
    });

    expect(notices).toEqual([]);
    await session.dispose();
  });

  it("downgrades a saved contributor alias on start and on a later model switch", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3-contributor" },
      agentSettings: {},
    });
    await session.openThread({ ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ modelId: "muse-spark-1.3" }),
    );

    await session.startTurn("next", {
      ...config,
      model: "muse-spark-1.2-contributor",
    });
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({ model: expect.objectContaining({ modelId: "muse-spark-1.2" }) }),
    );
    // No second downgrade once the host already holds the Standard id.
    const setModels = request.mock.calls.filter(([method]) => method === "session/setModel");
    expect(setModels).toHaveLength(1);
    await session.dispose();
  });

  it("keeps the saved alias for an opted-in compatible model", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3-contributor" },
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread({ ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ modelId: "muse-spark-1.3-contributor" }),
    );
    await session.dispose();
  });

  it("downgrades the alias the resumed host reports", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3" },
      agentSettings: {},
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    request.mockImplementation(async (method) => {
      if (method === "session/resume") {
        return {
          session: {
            sessionId: "session-1",
            activeTurnId: null,
            modelId: "muse-spark-1.3-contributor",
          },
        };
      }
      return { status: "accepted" };
    });
    await session.openThread({ ...config, model: "muse-spark-1.3" });
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({ model: expect.objectContaining({ modelId: "muse-spark-1.3" }) }),
    );
    await session.dispose();
  });

  it("requires a restart only across a contributor-mode boundary", async () => {
    const standard = await createSession({
      config: { ...config, model: "muse-spark-1.3" },
      agentSettings: {},
    });
    // Unchanged mode never restarts, including a different supported model.
    expect(standard.session.requiresRestartForConfig({ model: "muse-wonder-1.0" }, {})).toBe(false);
    // Supported with the opt-in flips the mode on.
    expect(
      standard.session.requiresRestartForConfig(
        { model: "muse-spark-1.3" },
        { allowModelTraining: true },
      ),
    ).toBe(true);
    await standard.session.dispose();

    const contributor = await createSession({
      config: { ...config, model: "muse-spark-1.3" },
      agentSettings: { allowModelTraining: true },
    });
    // Ember is Standard-only even when opted in, so it crosses the boundary.
    expect(
      contributor.session.requiresRestartForConfig(
        { model: "muse-ember-1.0" },
        { allowModelTraining: true },
      ),
    ).toBe(true);
    expect(
      contributor.session.requiresRestartForConfig(
        { model: "muse-wonder-1.0" },
        { allowModelTraining: true },
      ),
    ).toBe(false);
    await contributor.session.dispose();

    const ember = await createSession({
      config: { ...config, model: "muse-ember-1.0" },
      agentSettings: {},
    });
    // Ember → supported-with-opt-in crosses back the other way.
    expect(
      ember.session.requiresRestartForConfig(
        { model: "muse-spark-1.3" },
        { allowModelTraining: true },
      ),
    ).toBe(true);
    expect(ember.session.requiresRestartForConfig({ model: "muse-ember-1.0" }, {})).toBe(false);
    await ember.session.dispose();
  });

  it("refuses a turn or steer whose effective mode differs from the launch process", async () => {
    // Launch in contributor mode (opted in) so Ember — always Standard —
    // crosses a real boundary.
    const launched = { ...config, model: "muse-spark-1.3" };
    const { session } = await createSession({
      config: launched,
      agentSettings: { allowModelTraining: true },
    });
    await session.openThread(launched);
    const turnStartsBefore = request.mock.calls.filter(
      ([method]) => method === "turn/start",
    ).length;

    // Direct callers that skip the runtime gate fail visibly, before any user
    // item or inference submission.
    await expect(
      session.startTurn("guarded", { ...config, model: "muse-ember-1.0" }),
    ).rejects.toThrow(/contributor mode changed/i);
    await expect(
      session.steerTurn("guarded", { ...config, model: "muse-ember-1.0" }),
    ).rejects.toThrow(/contributor mode changed/i);
    expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(
      turnStartsBefore,
    );
    expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
    await session.dispose();
  });

  it("starts a durable GUI session and streams a turn", async () => {
    const { session, runtimeEvents, updates } = await createSession();
    await expect(session.openThread(config)).resolves.toBe("session-1");
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({
        workspaceRoot: "/mnt/c/project",
        modelId: "muse-spark-1.3",
        approvalMode: "onRequest",
      }),
    );

    await session.startTurn("hello", config, undefined, { userMessageItemId: "user-1" });
    const turnStart = request.mock.calls.find(([method]) => method === "turn/start");
    const commandId = turnStart?.[1]?.["commandId"];
    notificationHandler?.("item/completed", {
      sessionId: "session-1",
      item: {
        itemId: "provider-user-1",
        commandId,
        kind: "userMessage",
        status: "completed",
        text: "hello",
      },
    });
    notificationHandler?.("item/started", {
      sessionId: "session-1",
      item: { itemId: "assistant-1", kind: "agentMessage", status: "inProgress", text: "" },
    });
    notificationHandler?.("item/delta", {
      sessionId: "session-1",
      itemId: "assistant-1",
      field: "text",
      delta: "hello back",
    });
    notificationHandler?.("item/completed", {
      sessionId: "session-1",
      item: {
        itemId: "assistant-1",
        kind: "agentMessage",
        status: "completed",
        text: "hello back",
      },
    });
    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "turn-1",
      terminal: "completed",
    });

    expect(runtimeEvents).toContainEqual({
      type: "content.delta",
      threadId: "thread-1",
      itemId: "assistant-1",
      stream: "assistant_text",
      delta: "hello back",
    });
    expect(
      runtimeEvents.filter(
        (event) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toHaveLength(0);
    expect(runtimeEvents).toContainEqual({
      type: "turn.completed",
      threadId: "thread-1",
      turnId: "turn-1",
      state: "completed",
    });
    expect(updates.at(-1)).toMatchObject({
      status: "idle",
      sessionRef: { providerSessionId: "session-1" },
    });
  });

  it("delivers a snapshot-only reply before the native turn completes", async () => {
    const { session, runtimeEvents, updates } = await createSession();
    await session.openThread(config);
    updates.length = 0;
    runtimeEvents.length = 0;
    const admitted = Promise.withResolvers<Record<string, unknown>>();
    request.mockImplementation(async (method) => {
      if (method === "turn/start") return admitted.promise;
      return { status: "accepted" };
    });

    const start = session.startTurn("Reply with exactly SIDEKICK_OK.", config);
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith("turn/start", expect.anything()));
      // Transitioning to working before config sync avoids echoing a prior
      // idle or error snapshot ahead of command admission.
      expect(updates[0]?.status).toBe("working");
      expect(runtimeEvents).not.toContainEqual(expect.objectContaining({ type: "turn.completed" }));
      admitted.resolve({ turnId: "turn-1", status: "accepted", disposition: "started" });
      await start;
      notificationHandler?.("item/completed", {
        sessionId: "session-1",
        item: {
          itemId: "assistant-1",
          kind: "agentMessage",
          status: "completed",
          text: "SIDEKICK_OK",
          revision: 1,
        },
      });
      notificationHandler?.("turn/completed", {
        sessionId: "session-1",
        turnId: "turn-1",
        terminal: "completed",
      });

      const text = runtimeEvents.findIndex(
        (event) => event.type === "content.delta" && event.stream === "assistant_text",
      );
      expect(text).toBeGreaterThanOrEqual(0);
      expect(runtimeEvents[text]).toMatchObject({ delta: "SIDEKICK_OK" });
      expect(runtimeEvents.findIndex((event) => event.type === "item.completed")).toBeGreaterThan(
        text,
      );
      expect(runtimeEvents.at(-1)).toMatchObject({ type: "turn.completed", state: "completed" });
      expect(updates.at(-1)?.status).toBe("idle");
    } finally {
      admitted.resolve({ turnId: "turn-1", status: "accepted", disposition: "started" });
      await start;
      await session.dispose();
    }
  });

  it("transitions to working before syncing config after a failed turn", async () => {
    const { session, updates } = await createSession();
    try {
      await session.openThread(config);
      request.mockImplementation(async (method) => {
        if (method === "turn/start") {
          return { turnId: "turn-1", status: "accepted", disposition: "started" };
        }
        if (method === "model/list") {
          return { providerId: "muse-provider", models: [{ modelId: "muse-next" }] };
        }
        if (method === "session/setModel") {
          notificationHandler?.("session/modelChanged", {
            sessionId: "session-1",
            model: { modelId: "muse-next" },
          });
          return { status: "accepted" };
        }
        return { status: "accepted" };
      });

      await session.startTurn("first", config);
      notificationHandler?.("turn/completed", {
        sessionId: "session-1",
        turnId: "turn-1",
        terminal: "failed",
        error: "previous failure",
      });
      expect(updates.at(-1)?.status).toBe("error");

      updates.length = 0;
      await session.startTurn("retry", { ...config, model: "muse-next" });

      expect(updates.length).toBeGreaterThan(0);
      expect(updates.every((update) => update.status === "working")).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  it("delivers launch MCP servers in the session config once sessionMcp is granted", async () => {
    const mcpServers = appControlsMcpFixture();
    const { session } = await createSession({ mcpServers });
    expect(initialize).toHaveBeenCalledWith("poracode", "1.0.0", ["sessionMcp"]);
    await session.openThread(config);
    const start = request.mock.calls.find(([method]) => method === "session/start");
    expect(start?.[1]).toMatchObject({
      config: {
        mcpServers: {
          poracode: {
            transport: "streamableHttp",
            url: "http://127.0.0.1:1234/mcp?threadId=thread-1",
            headers: { Authorization: "Bearer wire-token" },
            mode: "optional",
          },
        },
      },
    });
  });

  it("re-supplies the MCP session config on resume", async () => {
    const mcpServers = appControlsMcpFixture();
    const { session } = await createSession({
      mcpServers,
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    await session.openThread(config);
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({
        config: {
          mcpServers: {
            poracode: expect.objectContaining({ transport: "streamableHttp" }),
          },
        },
      }),
    );
  });

  it("starts without an MCP session config when the host does not grant sessionMcp", async () => {
    initialize.mockResolvedValueOnce({
      schema: { version: 1, fingerprint: "fixture" },
      grantedCapabilities: [],
    });
    const mcpServers = appControlsMcpFixture();
    const { session } = await createSession({ mcpServers });
    await session.openThread(config);
    const start = request.mock.calls.find(([method]) => method === "session/start");
    expect(start?.[1]).not.toHaveProperty("config");
  });

  it("resumes a legacy contributor alias with the Standard model override", async () => {
    // The host resolves `modelId` before restoring the retained binding, so
    // the opted-out alias must never be re-bound on resume.
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3-contributor" },
      agentSettings: {},
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    await session.openThread({ ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ modelId: "muse-spark-1.3" }),
    );
    await session.dispose();
  });

  it("resumes an opted-in compatible alias with the alias model override", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-spark-1.3-contributor" },
      agentSettings: { allowModelTraining: true },
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    await session.openThread({ ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ modelId: "muse-spark-1.3-contributor" }),
    );
    await session.dispose();
  });

  it("resumes across a contributor-mode boundary on the target model", async () => {
    const { session } = await createSession({
      config: { ...config, model: "muse-ember-1.0" },
      agentSettings: { allowModelTraining: true },
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    await session.openThread({ ...config, model: "muse-ember-1.0" });
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ modelId: "muse-ember-1.0" }),
    );
    await session.dispose();
  });

  it("resumes only the supplied Poracode session without replaying history", async () => {
    const { session } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    await session.openThread(config);
    // Snapshot serves the folded goal/todo state with no transcript items.
    expect(request).toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ sessionId: "session-1", history: "snapshot" }),
    );
    expect(request).not.toHaveBeenCalledWith(
      "session/resume",
      expect.objectContaining({ excludeItems: expect.anything() }),
    );
  });

  it("hydrates the retained goal and plan from the resume snapshot", async () => {
    const { session, runtimeEvents } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    request.mockImplementation(async (method) => {
      if (method === "session/resume") {
        return {
          session: { sessionId: "session-1", activeTurnId: null },
          history: {
            mode: "snapshot",
            items: null,
            snapshot: {
              state: {
                goal: { objective: "Retained goal", status: "paused", percentComplete: 10 },
                todoList: { items: [{ text: "Retained task", status: "inProgress" }] },
              },
            },
          },
        };
      }
      return { status: "accepted" };
    });
    await session.openThread(config);
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "goal",
        payload: expect.objectContaining({
          action: "set",
          objective: "Retained goal",
          status: "paused",
        }),
      }),
    );
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "plan",
        payload: { steps: [{ step: "Retained task", status: "in_progress" }] },
      }),
    );
  });

  it("acknowledges re-issued server requests and restores resumed active turns", async () => {
    const { session, runtimeEvents, updates } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    request.mockImplementation(async (method) => {
      if (method === "session/resume") {
        return { session: { sessionId: "session-1", activeTurnId: "turn-resumed" } };
      }
      return { status: "accepted" };
    });
    await session.openThread(config);
    expect(
      serverRequestHandler?.({
        id: 18,
        method: "userInput/request",
        params: {
          sessionId: "session-1",
          userInputId: "input-resumed",
          questions: [
            {
              id: "database",
              header: "Database",
              question: "Choose a database",
              selection: { mode: "single" },
              options: [{ label: "Postgres" }],
            },
          ],
        },
      }),
    ).toEqual({});
    expect(runtimeEvents).toContainEqual({
      type: "turn.started",
      threadId: "thread-1",
      turnId: "turn-resumed",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "request.opened", requestId: "input-resumed" }),
    );
    expect(updates.at(-1)).toMatchObject({ status: "needs_reply", attention: "needs_reply" });
  });

  it("preserves re-issued request attention when it arrives with the resume response", async () => {
    const { session, updates } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    request.mockImplementation(async (method) => {
      if (method === "session/resume") {
        serverRequestHandler?.({
          id: 18,
          method: "userInput/request",
          params: {
            sessionId: "session-1",
            userInputId: "input-resumed",
            questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes" }] }],
          },
        });
        return { session: { sessionId: "session-1", activeTurnId: "turn-resumed" } };
      }
      return { status: "accepted" };
    });

    await session.openThread(config);

    expect(updates.at(-1)).toMatchObject({ status: "needs_reply", attention: "needs_reply" });
  });

  it("applies model and approval changes before the next turn", async () => {
    const { session } = await createSession();
    request.mockImplementation(async (method) => {
      if (method === "session/start") return { session: sessionRecord() };
      if (method === "turn/start") {
        return { turnId: "turn-1", status: "accepted", disposition: "started" };
      }
      return method === "model/list"
        ? {
            models: [
              {
                modelId: "muse-spark-1.3-contributor",
                displayLabel: "Muse Spark 1.3 Contributor",
                providerId: "meta",
              },
            ],
            providerId: "meta",
            profileId: "tbh",
          }
        : { status: "accepted" };
    });
    await session.openThread(config);
    await session.startTurn("next", {
      ...config,
      model: "muse-spark-1.2-contributor",
      approvalPolicy: "never",
    });
    // No contributor opt-in, so the saved alias is sent as its Standard base.
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({
        model: {
          modelId: "muse-spark-1.2",
          providerId: "meta",
          profileId: "tbh",
        },
      }),
    );
    expect(request).toHaveBeenCalledWith(
      "session/setApprovalMode",
      expect.objectContaining({ mode: "allowAll" }),
    );
  });

  it("re-applies the safe model after a resume that reports no model id", async () => {
    // An older host can omit `session.modelId`; that is an unknown binding, not
    // proof the resume override took effect. The session must send
    // session/setModel for the resolved id before the first turn.
    const { session } = await createSession(
      {
        config: { ...config, model: "muse-spark-1.3-contributor" },
        agentSettings: {},
        sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
      },
      (method) =>
        method === "session/resume"
          ? { session: { sessionId: "session-1", activeTurnId: null } }
          : undefined,
    );
    await session.openThread({ ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({ model: expect.objectContaining({ modelId: "muse-spark-1.3" }) }),
    );

    request.mockClear();
    await session.startTurn("next", { ...config, model: "muse-spark-1.3-contributor" });
    expect(request).toHaveBeenCalledWith("turn/start", expect.anything());
    // Already corrected once, so the turn does not re-send the same model.
    expect(request.mock.calls.filter(([method]) => method === "session/setModel")).toHaveLength(0);
    await session.dispose();
  });

  it("reconciles requested configuration when a resumed Muse session differs", async () => {
    const { session } = await createSession({
      sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-01-01T00:00:00Z" },
    });
    request.mockImplementation(async (method) => {
      if (method === "session/resume") {
        return {
          session: {
            sessionId: "session-1",
            activeTurnId: null,
            modelId: "muse-old",
            approvalMode: { mode: "promptUnmatched" },
          },
        };
      }
      return { status: "accepted" };
    });
    await session.openThread(config);
    expect(request).toHaveBeenCalledWith(
      "session/setModel",
      expect.objectContaining({ model: { modelId: config.model } }),
    );
    expect(request).toHaveBeenCalledWith(
      "session/setApprovalMode",
      expect.objectContaining({ mode: "onRequest" }),
    );
  });

  it("maps approvals and structured questions to canonical requests", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    notificationHandler?.("approval/requested", {
      sessionId: "session-1",
      approvalId: "approval-1",
      currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
      availableChoices: [
        { choiceId: "allow", decision: "approved", label: "Allow", scope: "once" },
        { choiceId: "deny", decision: "denied", label: "Deny", scope: "once" },
      ],
      subject: { kind: "shell", command: "pwd" },
      toolName: "shell",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "request.opened",
        requestId: "approval-1",
        requestType: "command_execution_approval",
      }),
    );
    await session.resolveServerRequest("approval-1", { optionId: "deny" });
    expect(request).toHaveBeenCalledWith(
      "approval/decide",
      expect.objectContaining({ approvalId: "approval-1", choiceId: "deny" }),
    );
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({ type: "request.resolved", requestId: "approval-1" }),
    );
    notificationHandler?.("approval/resolved", {
      sessionId: "session-1",
      approvalId: "approval-1",
      decision: "approvedPolicyAmendment",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "request.resolved",
        requestId: "approval-1",
        outcome: "accepted",
      }),
    );

    notificationHandler?.("userInput/requested", {
      sessionId: "session-1",
      userInputId: "input-1",
      questions: [
        {
          id: "color",
          header: "Color",
          question: "Choose a color",
          selection: { mode: "single" },
          options: [{ label: "Blue", description: "Calm" }],
        },
      ],
    });
    await session.resolveServerRequest("input-1", { answers: { color: "Blue" } });
    expect(request).toHaveBeenCalledWith(
      "userInput/answer",
      expect.objectContaining({
        userInputId: "input-1",
        answers: [{ questionId: "color", selectedLabel: "Blue" }],
      }),
    );
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({ type: "request.resolved", requestId: "input-1" }),
    );
    notificationHandler?.("userInput/settled", {
      sessionId: "session-1",
      userInputId: "input-1",
      outcome: "answered",
      answers: [{ questionId: "color", freeText: "Red" }],
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "question_answer",
        payload: {
          questions: [expect.objectContaining({ question: "Choose a color", customAnswer: "Red" })],
        },
      }),
    );

    notificationHandler?.("userInput/requested", {
      sessionId: "session-1",
      userInputId: "input-multiple",
      questions: [
        {
          id: "tags",
          question: "Choose tags",
          selection: { mode: "multiple" },
          options: [{ label: "Known" }],
        },
      ],
    });
    await session.resolveServerRequest("input-multiple", {
      answers: { tags: "Custom tag" },
    });
    expect(request).toHaveBeenCalledWith(
      "userInput/answer",
      expect.objectContaining({
        userInputId: "input-multiple",
        answers: [{ questionId: "tags", freeText: "Custom tag" }],
      }),
    );
    notificationHandler?.("userInput/settled", {
      sessionId: "session-1",
      userInputId: "input-multiple",
      outcome: "interrupted",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "request.resolved",
        requestId: "input-multiple",
        outcome: "cancelled",
      }),
    );
  });

  it("keeps a replacement approval stage pending across the decide acknowledgement", async () => {
    let releaseDecision!: (value: Record<string, unknown>) => void;
    const decision = new Promise<Record<string, unknown>>((resolve) => {
      releaseDecision = resolve;
    });
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "approval/decide") return decision;
      return { status: "accepted" };
    });
    const first = {
      sessionId: "session-1",
      approvalId: "approval-1",
      currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
      availableChoices: [{ choiceId: "allow-1", decision: "approved", label: "Allow" }],
      subject: { kind: "shell", command: "pwd" },
    };
    notificationHandler?.("approval/requested", first);
    const resolving = session.resolveServerRequest("approval-1", { optionId: "allow-1" });
    notificationHandler?.("approval/updated", {
      ...first,
      currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
      availableChoices: [{ choiceId: "allow-2", decision: "approved", label: "Allow next" }],
    });
    releaseDecision({ status: "accepted", terminal: false });
    await resolving;
    expect(runtimeEvents.filter((event) => event.type === "request.resolved")).toHaveLength(0);
    await session.resolveServerRequest("approval-1", { optionId: "allow-2" });
    expect(request).toHaveBeenLastCalledWith(
      "approval/decide",
      expect.objectContaining({
        requirementId: { approvalId: "approval-1", sourceIndex: 1 },
        choiceId: "allow-2",
      }),
    );
  });

  it("preserves attention for other pending requests", async () => {
    const { session, updates } = await createSession();
    await session.openThread(config);
    notificationHandler?.("approval/requested", {
      sessionId: "session-1",
      approvalId: "approval-1",
      currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
      availableChoices: [{ choiceId: "deny", decision: "denied", label: "Deny" }],
      subject: { kind: "shell", command: "pwd" },
    });
    notificationHandler?.("userInput/requested", {
      sessionId: "session-1",
      userInputId: "input-1",
      questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes" }] }],
    });
    await session.resolveServerRequest("input-1", { optionId: "Yes" });
    notificationHandler?.("userInput/settled", {
      sessionId: "session-1",
      userInputId: "input-1",
      outcome: "answered",
      answers: [{ questionId: "q", selectedLabel: "Yes" }],
    });
    expect(updates.at(-1)).toMatchObject({
      status: "needs_approval",
      attention: "needs_approval",
    });
  });

  it("prioritizes a pending question regardless of request arrival order", async () => {
    const { session, updates } = await createSession();
    await session.openThread(config);
    notificationHandler?.("userInput/requested", {
      sessionId: "session-1",
      userInputId: "input-1",
      questions: [{ id: "q", question: "Continue?", options: [{ label: "Yes" }] }],
    });
    notificationHandler?.("approval/requested", {
      sessionId: "session-1",
      approvalId: "approval-1",
      currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
      availableChoices: [{ choiceId: "deny", decision: "denied", label: "Deny" }],
      subject: { kind: "shell", command: "pwd" },
    });
    expect(updates.at(-1)).toMatchObject({ status: "needs_reply", attention: "needs_reply" });
  });

  it("waits for turn/started when Muse queues a start acknowledgement", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) =>
      method === "turn/start"
        ? { turnId: "turn-queued", status: "accepted", disposition: "queued" }
        : { status: "accepted" },
    );
    await session.startTurn("queued", config);
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "turn-queued" }),
    );
    notificationHandler?.("turn/started", { sessionId: "session-1", turnId: "turn-queued" });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "turn-queued" }),
    );
  });

  it("keeps an idle native steer working while its fallback synchronizes settings", async () => {
    const { session, updates } = await createSession();
    await session.openThread(config);
    const settings = Promise.withResolvers<Record<string, unknown>>();
    request.mockImplementation(async (method) => {
      if (method === "session/setApprovalMode") return settings.promise;
      if (method === "turn/start")
        return { turnId: "follow-up", status: "accepted", disposition: "started" };
      return { status: "accepted" };
    });
    updates.length = 0;
    const followUp = session.steerTurn("follow-up", { ...config, approvalPolicy: "never" });
    try {
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
      settings.resolve({ status: "accepted" });
      await followUp;
      expect(updates.every((update) => update.status === "working")).toBe(true);
    } finally {
      settings.resolve({ status: "accepted" });
      await followUp;
    }
  });

  it("starts the follow-up when the running turn completes during steer preparation", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    request.mockImplementation(async (method) => {
      if (method === "turn/start") {
        return { turnId: "turn-2", status: "accepted", disposition: "started" };
      }
      return { status: "accepted" };
    });
    const steering = session.steerTurn("follow-up", config, undefined, {
      userMessageItemId: "user-follow-up",
    });
    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "turn-1",
      terminal: "completed",
    });
    await steering;

    expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(0);
    expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2);
    expect(request.mock.calls.findLast(([method]) => method === "turn/start")?.[1]).toMatchObject({
      input: [{ type: "text", text: "follow-up" }],
    });
    expect(runtimeEvents).toContainEqual({
      type: "turn.started",
      threadId: "thread-1",
      turnId: "turn-2",
    });
    expect(
      runtimeEvents.filter(
        (event) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toEqual([expect.objectContaining({ itemId: "user-follow-up" })]);
  });

  it("cancels an idle native fallback before delayed settings can start work", async () => {
    const { session, updates } = await createSession();
    await session.openThread(config);
    const settings = Promise.withResolvers<Record<string, unknown>>();
    request.mockImplementation(async (method) => {
      if (method === "session/setApprovalMode") return settings.promise;
      return { status: "accepted" };
    });
    const followUp = session.steerTurn("follow-up", { ...config, approvalPolicy: "never" });
    try {
      await session.interruptTurn();
      settings.resolve({ status: "accepted" });
      expect(await followUp).toEqual({ outcome: "completed-without-turn" });
      expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
    } finally {
      settings.resolve({ status: "accepted" });
      await followUp;
    }
  });

  it("steers the turn returned by an in-flight start instead of queueing another start", async () => {
    let releaseStart!: (value: Record<string, unknown>) => void;
    const startResult = new Promise<Record<string, unknown>>((resolve) => {
      releaseStart = resolve;
    });
    const { session } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "turn/start") return startResult;
      return { status: "accepted" };
    });

    const starting = session.startTurn("first", config);
    const steering = session.steerTurn("follow-up", config);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
    releaseStart({ turnId: "turn-delayed", status: "accepted", disposition: "started" });
    await Promise.all([starting, steering]);

    expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      "turn/steer",
      expect.objectContaining({ expectedTurnId: "turn-delayed" }),
    );
  });

  it("falls back to a fresh turn when a steer loses the completion race", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    request.mockImplementation(async (method) => {
      if (method === "turn/steer") {
        throw new MspRpcError("turn is no longer active", {
          code: -32030,
          kind: "commandRejected",
        });
      }
      if (method === "turn/start") {
        return { turnId: "turn-2", status: "accepted", disposition: "started" };
      }
      return { status: "accepted" };
    });
    await session.steerTurn("follow-up", config, undefined, { userMessageItemId: "user-2" });
    expect(request.mock.calls.map(([method]) => method)).toContain("turn/steer");
    expect(request.mock.calls.map(([method]) => method)).toContain("turn/start");
  });

  it("admits a native steer only after its successful RPC response", async () => {
    const { session } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    const result = Promise.withResolvers<Record<string, unknown>>();
    const submitted = vi.fn<() => void>();
    request.mockImplementation(async (method) =>
      method === "turn/steer" ? result.promise : { status: "accepted" },
    );
    const steering = session.steerTurn("redirect", config, undefined, {
      onPromptSubmitted: submitted,
    });
    await vi.waitFor(() =>
      expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(true),
    );
    expect(submitted).not.toHaveBeenCalled();
    result.resolve({ status: "accepted" });
    await steering;
    expect(submitted).toHaveBeenCalledOnce();
  });

  it("does not admit a failed native steer RPC", async () => {
    const { session } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    const submitted = vi.fn<() => void>();
    request.mockImplementation(async (method) => {
      if (method === "turn/steer") throw new Error("steer failed");
      return { status: "accepted" };
    });
    await expect(
      session.steerTurn("redirect", config, undefined, { onPromptSubmitted: submitted }),
    ).rejects.toThrow("steer failed");
    expect(submitted).not.toHaveBeenCalled();
  });

  it("retargets a steer when a newer turn starts before the stale rejection", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    let steerCount = 0;
    request.mockImplementation(async (method) => {
      if (method === "turn/steer" && steerCount++ === 0) {
        notificationHandler?.("turn/started", { sessionId: "session-1", turnId: "turn-2" });
        throw new MspRpcError("old turn completed", {
          code: -32030,
          kind: "commandRejected",
        });
      }
      return { status: "accepted" };
    });
    await session.steerTurn("redirect", config);
    const steerCalls = request.mock.calls.filter(([method]) => method === "turn/steer");
    expect(steerCalls).toHaveLength(2);
    expect(steerCalls[1]?.[1]).toMatchObject({ expectedTurnId: "turn-2" });
    expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
  });

  it("aliases Muse steer user messages to the optimistic item", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    await session.steerTurn("redirect", config, undefined, { userMessageItemId: "user-steer" });
    const steer = request.mock.calls.find(([method]) => method === "turn/steer");
    notificationHandler?.("item/completed", {
      sessionId: "session-1",
      item: {
        itemId: "provider-steer",
        commandId: steer?.[1]?.["commandId"],
        kind: "userMessage",
        status: "completed",
        text: "redirect",
        steered: true,
      },
    });
    // The steer paints the row itself; the provider echo must not add a second.
    expect(
      runtimeEvents.filter(
        (event) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toEqual([expect.objectContaining({ itemId: "user-steer" })]);
  });

  it("paints the steered user message when the caller supplies no optimistic id", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    await session.steerTurn("redirect", config);
    const started = runtimeEvents.filter(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "user_message",
    );
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      payload: { content: [{ kind: "text", text: "redirect" }] },
    });
    const itemId = started[0]?.itemId;
    expect(
      runtimeEvents.some((event) => event.type === "item.completed" && event.itemId === itemId),
    ).toBe(true);
  });

  it("keeps one user row when a rejected steer falls back to a fresh turn", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("first", config);
    request.mockImplementation(async (method) => {
      if (method === "turn/steer") {
        throw new MspRpcError("turn is no longer active", {
          code: -32030,
          kind: "commandRejected",
        });
      }
      if (method === "turn/start") {
        return { turnId: "turn-2", status: "accepted", disposition: "started" };
      }
      return { status: "accepted" };
    });
    await session.steerTurn("redirect", config);
    const start = request.mock.calls.findLast(([method]) => method === "turn/start");
    const started = runtimeEvents.filter(
      (event) => event.type === "item.started" && event.itemType === "user_message",
    );
    expect(started).toHaveLength(1);
    notificationHandler?.("item/completed", {
      sessionId: "session-1",
      item: {
        itemId: "provider-start",
        commandId: start?.[1]?.["commandId"],
        kind: "userMessage",
        status: "completed",
        text: "redirect",
      },
    });
    expect(
      runtimeEvents.filter(
        (event) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toHaveLength(1);
  });

  it("shares concurrent disposal and waits for both local and WSL exit confirmation", async () => {
    const { session, closes } = await createSession();
    let finishLocal!: () => void;
    let finishRemote!: (result: { ok: boolean; stdout: string }[]) => void;
    terminate.mockReturnValue(
      new Promise((resolve) => {
        finishLocal = resolve;
      }),
    );
    batchWslCommandsAsync.mockReturnValue(
      new Promise((resolve) => {
        finishRemote = resolve;
      }),
    );
    const first = session.dispose();
    expect(session.dispose()).toBe(first);
    expect(terminate).toHaveBeenCalledTimes(1);
    finishLocal();
    await Promise.resolve();
    expect(closes).toEqual([]);
    finishRemote([{ ok: true, stdout: "" }]);
    await first;
    expect(closes).toEqual(["close"]);
  });

  it.each(["local", "remote"])("allows retry after an unconfirmed %s shutdown", async (failure) => {
    const { session, closes } = await createSession();
    if (failure === "local") terminate.mockRejectedValueOnce(new Error("Still running"));
    else batchWslCommandsAsync.mockResolvedValueOnce([{ ok: false, stdout: "" }]);
    await expect(session.dispose()).rejects.toThrow("Muse MSP shutdown failed");
    expect(closes).toEqual([]);
    await session.dispose();
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(batchWslCommandsAsync).toHaveBeenCalledTimes(2);
    expect(closes).toEqual(["close"]);
  });

  it("interrupts the exact active turn and terminates its owned host on dispose", async () => {
    const { session, child } = await createSession();
    await session.openThread(config);
    await session.startTurn("long", config);
    await session.interruptTurn();
    expect(request).toHaveBeenCalledWith(
      "turn/interrupt",
      expect.objectContaining({ sessionId: "session-1", turnId: "turn-1", retract: false }),
    );
    await session.dispose();
    expect(disposeClient).toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledWith(child, {
      ownedProcessGroup: process.platform !== "win32",
    });
  });

  it("owns child Muse sessions announced by subagent items", async () => {
    const { session } = await createSession();
    await session.openThread(config);
    notificationHandler?.("item/started", {
      sessionId: "session-1",
      item: {
        itemId: "subagent-1",
        kind: "subagent",
        status: "inProgress",
        childSessionId: "session-child",
      },
    });
    expect(session.ownsProviderSession("session-1")).toBe(true);
    expect(session.ownsProviderSession("session-child")).toBe(true);
  });

  it("closes the runtime after a transport error followed by process close", async () => {
    const { child, errors, closes, runtimeEvents } = await createSession();
    child.emit("error", new Error("EPIPE"));
    child.emit("close", 1, null);
    expect(errors).toEqual(["EPIPE", "Muse MSP server exited unexpectedly (code 1)."]);
    expect(closes).toEqual(["close"]);
    expect(runtimeEvents).toContainEqual({
      type: "session.exited",
      threadId: "thread-1",
      reason: "exited",
    });
  });

  it("tears down the owned host after an unexpected exit, once across a later dispose", async () => {
    const { session, child } = await createSession();
    child.emit("close", 143, null);
    await vi.waitFor(() => expect(batchWslCommandsAsync).toHaveBeenCalledTimes(1));
    expect(disposeClient).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledExactlyOnceWith(child, {
      ownedProcessGroup: process.platform !== "win32",
    });

    await session.dispose();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(batchWslCommandsAsync).toHaveBeenCalledTimes(1);
  });

  it("retries a failed crash cleanup on dispose", async () => {
    const { session, child } = await createSession();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    batchWslCommandsAsync.mockResolvedValueOnce([{ ok: false, stdout: "" }]);
    child.emit("close", 143, null);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();

    await session.dispose();
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(batchWslCommandsAsync).toHaveBeenCalledTimes(2);
  });

  it("reports a failed write channel while the server process remains open", async () => {
    const { errors } = await createSession();

    clientErrorHandler?.(new Error("EPIPE"));

    expect(errors).toEqual(["EPIPE"]);
  });

  it("maps session/goalChanged notifications into canonical goal items", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);

    notificationHandler?.("session/goalChanged", {
      sessionId: "session-1",
      goal: {
        objective: "Deploy to staging",
        status: "active",
        percentComplete: 0,
      },
    });

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "goal",
        payload: expect.objectContaining({
          action: "set",
          objective: "Deploy to staging",
          status: "active",
        }),
      }),
    );
  });

  it("maps session/todoListChanged notifications into canonical plan items and closes on dispose", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);

    notificationHandler?.("session/todoListChanged", {
      sessionId: "session-1",
      items: [
        { text: "Check credentials", status: "completed" },
        { text: "Verify endpoints", status: "inProgress", activeForm: "Verifying endpoints..." },
        { text: "Deploy release", status: "pending" },
      ],
      revision: 1,
    });

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "plan",
        payload: {
          steps: [
            { step: "Check credentials", status: "completed" },
            { step: "Verifying endpoints...", status: "in_progress" },
            { step: "Deploy release", status: "pending" },
          ],
        },
      }),
    );

    await session.dispose();

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        itemId: "muse-plan",
      }),
    );
  });
  const approvalNotification = {
    sessionId: "session-1",
    approvalId: "approval-auto",
    currentRequirementId: { approvalId: "approval-auto", sourceIndex: 0 },
    availableChoices: [
      { choiceId: "allow_once", decision: "approved", label: "Allow once", scope: "once" },
      { choiceId: "abort", decision: "abort", label: "Reject" },
    ],
    subject: { kind: "shell", command: "python3 - <<'PY'", stages: [] },
    toolName: "shell",
  };

  it("auto-approves host approvals under bypass policies", async () => {
    // `allowAll` still raises approvals for pipelines the host cannot parse,
    // and `muse serve` has no flag to disable them.
    const { session, runtimeEvents } = await createSession({
      config: { ...config, approvalPolicy: "yolo" },
    });
    await session.openThread({ ...config, approvalPolicy: "yolo" });
    notificationHandler?.("approval/requested", approvalNotification);
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith(
      "approval/decide",
      expect.objectContaining({ approvalId: "approval-auto", choiceId: "allow_once" }),
    );
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({ type: "request.opened", requestId: "approval-auto" }),
    );
  });

  it("still surfaces host approvals under ask policies", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    notificationHandler?.("approval/requested", approvalNotification);
    await Promise.resolve();
    expect(request).not.toHaveBeenCalledWith("approval/decide", expect.anything());
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "request.opened", requestId: "approval-auto" }),
    );
  });

  it("opens untrusted as prompt-unmatched and still surfaces host approvals", async () => {
    const untrustedConfig = { ...config, approvalPolicy: "untrusted" };
    const { session, runtimeEvents } = await createSession({ config: untrustedConfig });
    await session.openThread(untrustedConfig);
    expect(request).toHaveBeenCalledWith(
      "session/start",
      expect.objectContaining({ approvalMode: "promptUnmatched" }),
    );
    notificationHandler?.("approval/requested", approvalNotification);
    await Promise.resolve();
    // Poracode never auto-decides under ask policies. The host simply does not
    // raise an approval for writes its built-in workspace authority covers.
    expect(request).not.toHaveBeenCalledWith("approval/decide", expect.anything());
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "request.opened", requestId: "approval-auto" }),
    );
  });

  it("decides a projected child approval once across repeated notifications and requests", async () => {
    const bypassConfig = { ...config, approvalPolicy: "yolo" };
    const { session, runtimeEvents } = await createSession({ config: bypassConfig });
    await session.openThread(bypassConfig);
    const projected = {
      ...approvalNotification,
      subagentOrigin: {
        subagentId: "subagent-1",
        childRunId: "child-turn-1",
        childSessionId: "child-session-1",
      },
    };
    notificationHandler?.("approval/requested", projected);
    serverRequestHandler?.({ id: 101, method: "approval/request", params: projected });
    notificationHandler?.("approval/updated", projected);
    await Promise.resolve();
    await Promise.resolve();
    serverRequestHandler?.({ id: 102, method: "approval/request", params: projected });
    notificationHandler?.("approval/resolved", {
      sessionId: "session-1",
      approvalId: projected.approvalId,
      decision: "approved",
    });
    notificationHandler?.("approval/requested", projected);
    serverRequestHandler?.({ id: 103, method: "approval/request", params: projected });
    await Promise.resolve();
    expect(request.mock.calls.filter(([method]) => method === "approval/decide")).toHaveLength(1);
    expect(
      runtimeEvents.filter((event) => event.type === "error" || event.type === "request.opened"),
    ).toEqual([]);
  });

  it("settles a displayed approval from the winning conflict outcome", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session, runtimeEvents, updates } = await createSession();
    await session.openThread(config);
    notificationHandler?.("approval/requested", approvalNotification);
    request.mockRejectedValueOnce(
      new MspRpcError("already resolved", {
        code: -32051,
        kind: "approvalAlreadyResolved",
        data: { resolution: { decision: "approved", resolvedBy: "policy", viewCursor: "v:1" } },
      }),
    );
    await session.resolveServerRequest(approvalNotification.approvalId, { optionId: "allow_once" });
    notificationHandler?.("approval/resolved", {
      sessionId: "session-1",
      approvalId: approvalNotification.approvalId,
      decision: "approved",
    });
    expect(runtimeEvents.filter((event) => event.type === "request.resolved")).toEqual([
      expect.objectContaining({ requestId: approvalNotification.approvalId, outcome: "accepted" }),
    ]);
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
    expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([]);
  });

  it("never auto-answers structured questions under bypass policies", async () => {
    const { session, runtimeEvents } = await createSession({
      config: { ...config, approvalPolicy: "yolo" },
    });
    await session.openThread({ ...config, approvalPolicy: "yolo" });
    notificationHandler?.("userInput/requested", {
      sessionId: "session-1",
      userInputId: "input-auto",
      questions: [
        {
          id: "color",
          question: "Choose a color",
          selection: { mode: "single" },
          options: [{ label: "Blue" }],
        },
      ],
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "request.opened", requestId: "input-auto" }),
    );
    expect(request).not.toHaveBeenCalledWith("userInput/answer", expect.anything());
  });

  const compactionItem = {
    itemId: "item-compaction",
    kind: "compaction",
    // Real 1.0.3 wire shape: the item is tagged with the PREVIOUS turn's id.
    turnId: "turn-earlier",
    status: "completed",
    fallbackText: "Context compaction",
    outcome: "compacted",
    trigger: "manual",
  };

  it("routes /compact through session/compact instead of a turn", async () => {
    const { session, updates, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("/compact", config);
    expect(request).toHaveBeenCalledWith(
      "session/compact",
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
    // The command only acks; the compaction item arrives seconds later, so the
    // turn has to stay open until then — the submitting renderer paints
    // "working" optimistically and only a *changed* status clears it.
    expect(runtimeEvents).toContainEqual(expect.objectContaining({ type: "turn.started" }));
    expect(runtimeEvents.at(-1)?.type).not.toBe("turn.completed");
    expect(updates.at(-1)?.status).toBe("working");

    notificationHandler?.("item/started", { sessionId: "session-1", item: compactionItem });
    expect(updates.at(-1)?.status).toBe("working");
    notificationHandler?.("item/completed", { sessionId: "session-1", item: compactionItem });

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "tool_call",
        payload: expect.objectContaining({ name: "ContextCompaction", status: "success" }),
      }),
    );
    // Nothing may follow `turn.completed`: a trailing item event re-opens the
    // settled GUI turn in the renderer and nothing would close it again.
    expect(runtimeEvents.at(-1)).toEqual(
      expect.objectContaining({ type: "turn.completed", state: "completed" }),
    );
    expect(updates.at(-1)?.status).toBe("idle");
    expect(updates.at(-1)?.attention).toBe("none");
  });

  it("completes the compact turn when no compaction item ever arrives", async () => {
    vi.useFakeTimers();
    try {
      const { session, updates } = await createSession();
      await session.openThread(config);
      await session.startTurn("/compact", config);
      expect(updates.at(-1)?.status).toBe("working");
      vi.advanceTimersByTime(30_000);
      expect(updates.at(-1)?.status).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a pending compact locally instead of interrupting an unknown turn", async () => {
    const { session, updates } = await createSession();
    await session.openThread(config);
    await session.startTurn("/compact", config);
    await session.interruptTurn();
    expect(request).not.toHaveBeenCalledWith("turn/interrupt", expect.anything());
    expect(updates.at(-1)?.status).toBe("idle");
  });

  it("warns when the host reports nothing to compact", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "session/compact") return { status: "noop", reason: "History is empty." };
      return { status: "accepted" };
    });
    await session.startTurn("/compact", config);
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "warning", message: "History is empty." }),
    );
    // Nothing will be compacted, so there is no item to wait for.
    expect(runtimeEvents.at(-1)).toEqual(
      expect.objectContaining({ type: "turn.completed", state: "completed" }),
    );
  });
});

describe("Muse MSP goal commands", () => {
  it("routes /goal set through goal/set and adopts the woken turn", async () => {
    const { session, runtimeEvents, updates } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "goal/set") return { status: "accepted", turnId: "goal-turn-1" };
      return { status: "accepted" };
    });

    const result = await session.startTurn("/goal Ship the feature", config);

    expect(request).toHaveBeenCalledWith(
      "goal/set",
      expect.objectContaining({ sessionId: "session-1", objective: "Ship the feature" }),
    );
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
    // The host owns the turn lifecycle from here: no local completion.
    expect(result).toBeUndefined();
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "goal-turn-1" }),
    );
    expect(updates.at(-1)?.status).toBe("working");

    notificationHandler?.("turn/completed", {
      sessionId: "session-1",
      turnId: "goal-turn-1",
      terminal: "completed",
    });
    expect(runtimeEvents.at(-1)).toEqual(
      expect.objectContaining({ type: "turn.completed", turnId: "goal-turn-1" }),
    );
    expect(updates.at(-1)?.status).toBe("idle");
  });

  it("settles pause and clear without a turn", async () => {
    const { session, runtimeEvents, updates } = await createSession();
    await session.openThread(config);

    for (const prompt of ["/goal pause", "/goal clear"]) {
      const result = await session.startTurn(prompt, config);
      expect(result).toEqual({ outcome: "completed-without-turn" });
    }

    expect(request).toHaveBeenCalledWith(
      "goal/pause",
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(request).toHaveBeenCalledWith(
      "goal/clear",
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
    expect(
      runtimeEvents.filter(
        (event) => event.type === "turn.started" || event.type === "turn.completed",
      ),
    ).toHaveLength(0);
    // Working is still visited so the renderer's optimistic Working clears.
    expect(updates.map((update) => update.status)).toContain("working");
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
  });

  it("treats a busy-admission turn id as owned by the running turn", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    await session.startTurn("hello", config);
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "turn-1" }),
    );

    request.mockImplementation(async (method) => {
      if (method === "goal/pause") return { status: "accepted", turnId: "turn-1" };
      return { status: "accepted" };
    });
    const result = await session.startTurn("/goal pause", config);

    expect(result).toBeUndefined();
    expect(runtimeEvents.filter((event) => event.type === "turn.started")).toHaveLength(1);
  });

  it("warns on /goal view without a goal and on a bare edit", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);

    await expect(session.startTurn("/goal", config)).resolves.toEqual({
      outcome: "completed-without-turn",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "warning", message: "No active goal in this session." }),
    );
    expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/^goal\//), expect.anything());

    await expect(session.startTurn("/goal edit", config)).resolves.toEqual({
      outcome: "completed-without-turn",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "warning", message: "Usage: /goal edit <objective>" }),
    );
  });

  it("reports a failed goal dispatch inline without failing the session", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session, runtimeEvents, updates, errors } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "goal/pause") {
        throw new MspRpcError("method not found", { code: -32601, kind: "methodNotFound" });
      }
      if (method === "turn/start") {
        return { turnId: "turn-1", status: "accepted", disposition: "started" };
      }
      return { status: "accepted" };
    });

    const result = await session.startTurn("/goal pause", config);

    expect(result).toEqual({ outcome: "completed-without-turn" });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "error",
        message:
          "This version of Muse Code does not support session goals. Update Muse Code and try again.",
      }),
    );
    expect(updates.at(-1)?.status).toBe("idle");
    expect(errors).toHaveLength(0);

    // The session survives: ordinary turns still start.
    await session.startTurn("hello", config);
    expect(request).toHaveBeenCalledWith("turn/start", expect.anything());
  });

  it("runs dock controls as goal RPCs and adopts resume turns", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);

    await session.controlGoal({ action: "pause" });
    expect(request).toHaveBeenCalledWith(
      "goal/pause",
      expect.objectContaining({ sessionId: "session-1" }),
    );

    await session.controlGoal({ action: "edit", objective: "Edited goal" });
    expect(request).toHaveBeenCalledWith(
      "goal/edit",
      expect.objectContaining({ sessionId: "session-1", objective: "Edited goal" }),
    );

    request.mockImplementation(async (method) => {
      if (method === "goal/resume") return { status: "accepted", turnId: "goal-turn-2" };
      return { status: "accepted" };
    });
    await session.controlGoal({ action: "resume" });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "goal-turn-2" }),
    );

    // Stop targets the adopted goal turn.
    await session.interruptTurn();
    expect(request).toHaveBeenCalledWith(
      "turn/interrupt",
      expect.objectContaining({ turnId: "goal-turn-2" }),
    );
  });

  it("rejects dock controls on pre-goal hosts with the unsupported error", async () => {
    const { MspRpcError } = await import("./protocol");
    const { session } = await createSession();
    await session.openThread(config);
    request.mockImplementation(async (method) => {
      if (method === "goal/clear") {
        throw new MspRpcError("method not found", { code: -32601, kind: "methodNotFound" });
      }
      return { status: "accepted" };
    });
    await expect(session.controlGoal({ action: "clear" })).rejects.toThrow(
      "This version of Muse Code does not support session goals. Update Muse Code and try again.",
    );
  });
});

describe("Muse MSP todo list mapping", () => {
  it("maps todo create/update/complete/cancel into plan steps", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    notificationHandler?.("session/todoListChanged", {
      sessionId: "session-1",
      items: [
        { status: "pending", text: "First" },
        { status: "inProgress", text: "Second", activeForm: "Working on second" },
        { status: "completed", text: "Third" },
        { status: "cancelled", text: "Fourth" },
      ],
    });
    const planEvent = runtimeEvents.find(
      (event) => event.type === "item.started" && event.itemType === "plan",
    );
    if (planEvent?.type !== "item.started" || planEvent.itemType !== "plan") {
      throw new Error("expected a plan item.started event");
    }
    const payload = planEvent.payload as {
      steps: Array<{ step: string; status: string }>;
    };
    expect(payload.steps).toEqual([
      { step: "First", status: "pending" },
      { step: "Working on second", status: "in_progress" },
      { step: "Third", status: "completed" },
      { step: "Fourth (cancelled)", status: "completed" },
    ]);
  });

  it("clears the plan when the todo list empties", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);
    notificationHandler?.("session/todoListChanged", {
      sessionId: "session-1",
      items: [{ status: "pending", text: "Only" }],
    });
    notificationHandler?.("session/todoListChanged", { sessionId: "session-1", items: [] });
    const lastPlanUpdate = [...runtimeEvents]
      .reverse()
      .find(
        (event) =>
          event.type === "item.updated" &&
          Array.isArray((event.payload as { steps?: unknown } | undefined)?.steps),
      );
    if (lastPlanUpdate?.type !== "item.updated") {
      throw new Error("expected a plan item.updated event after clearing the list");
    }
    expect((lastPlanUpdate.payload as { steps: unknown[] }).steps).toEqual([]);
  });

  it("emits reconciled tokens and non-partial USD cost on session/tokenUsage and drops unsplit cache tokens", async () => {
    const { session, runtimeEvents } = await createSession();
    await session.openThread(config);

    notificationHandler?.("session/tokenUsage", {
      sessionId: "session-1",
      turnId: "turn-1",
      modelId: "claude-sonnet-4-6",
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        cachedTokens: 400,
        cacheReadTokens: 400,
        reasoningTokens: 0,
      },
      cumulative: {
        promptTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 400,
        cacheWriteTokens: 100,
        totalTokens: 1200,
        cost: { usd: 0.05, partial: false },
      },
    });

    const first = runtimeEvents.find((event) => event.type === "usage.spent");
    expect(first).toMatchObject({
      type: "usage.spent",
      usage: {
        counterKind: "cumulative",
        counter: 1200,
        tokens: { input: 500, output: 200, cacheRead: 400, cacheWrite: 100 },
        cost: { amount: 0.05, currency: "USD" },
        model: "claude-sonnet-4-6",
      },
    });

    // Once unsplit cachedTokens appears without cacheReadTokens/cacheWriteTokens, omit tokens
    // rather than charging cached tokens as uncached input, and omit partial cost.
    notificationHandler?.("session/tokenUsage", {
      sessionId: "session-1",
      turnId: "turn-2",
      modelId: "gpt-5.4",
      usage: { inputTokens: 600, outputTokens: 100, cachedTokens: 500, reasoningTokens: 0 },
      cumulative: {
        promptTokens: 1600,
        outputTokens: 300,
        totalTokens: 1900,
        cost: { usd: 0.09, partial: true },
      },
    });

    const spentEvents = runtimeEvents.filter((event) => event.type === "usage.spent");
    expect(spentEvents).toHaveLength(2);
    const second = spentEvents[1]!;
    expect(second).toMatchObject({
      type: "usage.spent",
      usage: { counter: 1900, model: "gpt-5.4" },
    });
    expect(second.type === "usage.spent" ? second.usage.tokens : undefined).toBeUndefined();
    expect(second.type === "usage.spent" ? second.usage.cost : undefined).toBeUndefined();
  });
});
