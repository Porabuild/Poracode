import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation, RuntimeEvent, SessionRef, ThreadConfig } from "@/shared/contracts";
import type { CreateStructuredSessionInput, StructuredSessionListener } from "../base";
import { MuseContributorFallbackHandle } from "./contributorSession";

const request = vi.hoisted(() =>
  vi.fn<(method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>>(),
);
const initialize = vi.hoisted(() =>
  vi
    .fn<
      () => Promise<{
        schema: { version: number; fingerprint: string };
        grantedCapabilities: string[];
      }>
    >()
    .mockResolvedValue({ schema: { version: 1, fingerprint: "fixture" }, grantedCapabilities: [] }),
);
const spawnMuseServeHost = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const disposeClient = vi.hoisted(() => vi.fn<() => void>());
const terminate = vi.hoisted(() => vi.fn<() => Promise<void>>());
const stopMuseServeHost = vi.hoisted(() => vi.fn<() => Promise<void>>());
const resolveAgentBinaryPathMock = vi.hoisted(() => vi.fn<() => string | undefined>());

let notificationHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;

vi.mock("@/shared/awaitProcessTermination", () => ({ awaitProcessTermination: terminate }));
vi.mock("../binaryResolver", () => ({ resolveAgentBinaryPath: resolveAgentBinaryPathMock }));
vi.mock("./msp/client", () => ({
  spawnMuseServeHost,
  MuseMspClient: class {
    initialize = initialize;
    request = request;
    dispose = disposeClient;
    onNotification(handler: (method: string, params: Record<string, unknown>) => void) {
      notificationHandler = handler;
    }
    onError() {}
    onServerRequest() {}
  },
}));
vi.mock("./msp/hostLifecycle", () => ({ stopMuseServeHost }));

import { MuseMspStructuredSession } from "./msp/session";

const config: ThreadConfig = {
  model: "muse-ember-2.0",
  effort: "high",
  approvalPolicy: "on-request",
};
const projectLocation: ProjectLocation = { kind: "posix", path: "/tmp/demo" };

/**
 * Drive the REAL `MuseMspStructuredSession` notification handler so these
 * tests assert production ordering: the rejection decision must land before any
 * canonical failure is published.
 */
async function harness(
  options: {
    history?: "fork" | "fresh" | "unknown";
    /** Hold successor creation open until released, to land Stop mid-fork. */
    deferSuccessor?: boolean;
  } = {},
) {
  const runtimeEvents: RuntimeEvent[] = [];
  const updates: Array<{ status?: string; config?: ThreadConfig; sessionRef?: SessionRef }> = [];
  const errors: string[] = [];
  let closed = 0;
  const successorSubmittedCountRef = { value: 0 };
  let successorOptions: Record<string, unknown> | undefined;

  spawnMuseServeHost.mockImplementation(async () => ({
    child: new EventEmitter(),
    transport: {},
    hostCookie: "cookie",
  }));
  request.mockImplementation(async (method) => {
    if (method === "session/start")
      return { session: { sessionId: "source-session", activeTurnId: null } };
    if (method === "session/resume") {
      const lastTurn =
        options.history === "fork"
          ? { turnId: "turn-7", terminal: "completed" }
          : options.history === "unknown"
            ? undefined
            : { turnId: "turn-1", terminal: "failed" };
      return {
        session: { sessionId: "source-session", activeTurnId: null },
        ...(lastTurn ? { lastTurn } : {}),
      };
    }
    if (method === "session/fork")
      return { session: { sessionId: "fork-session", activeTurnId: null } };
    if (method === "turn/start")
      return { turnId: "turn-1", status: "accepted", disposition: "started" };
    return { status: "accepted" };
  });

  const input: CreateStructuredSessionInput = {
    threadId: "thread-1",
    projectLocation,
    config,
    agentSettings: { allowModelTraining: true },
    presentationMode: "gui",
    ...(options.history === "fork" || options.history === "unknown"
      ? {
          sessionRef: { providerSessionId: "source-session", discoveredAt: "2026-01-01T00:00:00Z" },
        }
      : {}),
  };
  const source = await MuseMspStructuredSession.create(input);

  const successor = {
    launchOptions: {},
    activate: vi.fn<() => Promise<void>>(async () => {}),
    openThread: vi.fn<() => Promise<string>>(async () => "fork-session"),
    getSessionRef: () => ({
      providerSessionId: "fork-session",
      discoveredAt: "2026-01-01T00:00:00Z",
    }),
    ownsProviderSession: () => true,
    requiresRestartForConfig: vi.fn<() => boolean>(() => false),
    setListener: vi.fn<(listener: StructuredSessionListener) => void>((listener) => {
      successor.listener = listener;
    }),
    listener: undefined as StructuredSessionListener | undefined,
    startTurn: vi.fn<(...args: unknown[]) => Promise<void>>(async (...args) => {
      successorSubmittedCountRef.value += 1;
      successorOptions = args[3] as Record<string, unknown> | undefined;
    }),
    dispose: vi.fn<() => Promise<void>>(async () => {}),
    successorHistory: () => ({ kind: "fresh" as const }),
  };

  let successorCreateArgs:
    | [CreateStructuredSessionInput, { sessionId: string; lastTurnId: string } | undefined]
    | undefined;
  let releaseSuccessor: (() => void) | undefined;
  const successorGate = options.deferSuccessor
    ? new Promise<void>((resolve) => {
        releaseSuccessor = resolve;
      })
    : undefined;
  const handle = MuseContributorFallbackHandle.wrap(source as never, input, (async (
    successorInput: CreateStructuredSessionInput,
    forkSource: { sessionId: string; lastTurnId: string } | undefined,
  ) => {
    successorCreateArgs = [successorInput, forkSource];
    if (successorGate) await successorGate;
    return successor;
  }) as never);
  handle.setListener({
    onRuntimeEvent: (event) => runtimeEvents.push(event),
    onUpdate: (update) => updates.push(update),
    onError: (message) => errors.push(message),
    onClose: () => {
      closed += 1;
    },
  });
  await source.activate();
  await handle.openThread(config);
  return {
    handle,
    source,
    successor,
    runtimeEvents,
    updates,
    errors,
    closed: () => closed,
    successorSubmitted: () => successorSubmittedCountRef.value,
    successorSubmittedCountRef,
    successorOptions: () => successorOptions,
    successorCreateArgs: () => successorCreateArgs,
    releaseSuccessor: () => releaseSuccessor?.(),
  };
}

/** The exact live 1.4.25 ordering: ACK, user row, failed terminal. */
const PREPARED_ROW = "prepared-user-row";

function rejectTurn(turnId = "turn-1", model = "muse-ember-2.0"): void {
  notificationHandler?.("turn/started", { sessionId: "source-session", turnId });
  notificationHandler?.("item/started", {
    sessionId: "source-session",
    item: { itemId: PREPARED_ROW, kind: "userMessage", text: "hi", commandId: "cmd" },
  });
  notificationHandler?.("turn/completed", {
    sessionId: "source-session",
    turnId,
    terminal: "failed",
    error: {
      kind: "modelError",
      retryable: false,
      message: `model \`${model}\` does not exist or you lack access [request_id=293a3a8e]`,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  notificationHandler = undefined;
  terminate.mockResolvedValue(undefined);
  stopMuseServeHost.mockResolvedValue(undefined);
  resolveAgentBinaryPathMock.mockReturnValue("/usr/bin/muse");
});

describe("MuseContributorFallbackHandle with the real host notification order", () => {
  it("never lets the losing failed terminal, error, or error status escape", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("do it", config, undefined, { userMessageItemId: PREPARED_ROW });
    rejectTurn();

    await vi.waitFor(() => expect(h.successorSubmitted()).toBe(1));
    expect(
      h.runtimeEvents.filter(
        (event) => event.type === "turn.completed" && event.turnId === "turn-1",
      ),
    ).toEqual([]);
    expect(h.errors).toEqual([]);
    expect(h.updates.some((update) => update.status === "error")).toBe(false);
  });

  it("retries exactly once and strips the already-reported submit callback", async () => {
    const h = await harness({ history: "fresh" });
    const onPromptSubmitted = vi.fn<() => void>();
    await h.handle.startTurn("do it", config, undefined, {
      onPromptSubmitted,
      userMessageItemId: PREPARED_ROW,
    });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorSubmitted()).toBe(1));
    expect(h.successorSubmitted()).toBe(1);
    expect(h.successorOptions()?.onPromptSubmitted).toBeUndefined();
  });

  it("forks the completed boundary the resume reported", async () => {
    const h = await harness({ history: "fork" });
    await h.handle.startTurn("again", config, undefined, { userMessageItemId: PREPARED_ROW });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorSubmitted()).toBe(1));
    // The successor is created from the verified completed-turn boundary,
    // forced Standard and with the consent key explicitly off.
    expect(h.successorCreateArgs()).toEqual([
      expect.objectContaining({
        config: { ...config, model: "muse-ember-2.0" },
        agentSettings: { allowModelTraining: false },
      }),
      { sessionId: "source-session", lastTurnId: "turn-7" },
    ]);
  });

  it("declines recovery when the resumed history has no safe boundary", async () => {
    const h = await harness({ history: "unknown" });
    await h.handle.startTurn("again", config, undefined, { userMessageItemId: PREPARED_ROW });
    rejectTurn();
    // Declining keeps the ordinary failure visible rather than replaying.
    await vi.waitFor(() =>
      expect(
        h.runtimeEvents.some(
          (event) => event.type === "turn.completed" && event.state === "failed",
        ),
      ).toBe(true),
    );
    expect(request.mock.calls.some(([method]) => method === "session/fork")).toBe(false);
    expect(h.successorSubmitted()).toBe(0);
  });

  it("keeps the ordinary path once the attempt did real work", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("works", config, undefined, { userMessageItemId: PREPARED_ROW });
    notificationHandler?.("turn/started", { sessionId: "source-session", turnId: "turn-1" });
    notificationHandler?.("item/started", {
      sessionId: "source-session",
      item: { itemId: "assistant-1", kind: "agentMessage", text: "working" },
    });
    rejectTurn();
    await vi.waitFor(() =>
      expect(h.runtimeEvents.some((event) => event.type === "turn.completed")).toBe(true),
    );
    expect(h.successorSubmitted()).toBe(0);
    // The ordinary path still reports the provider failure as a runtime event.
    expect(h.runtimeEvents.some((event) => event.type === "error")).toBe(true);
  });

  it("never forwards the retiring writer's exit during recovery", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("do it", config, undefined, { userMessageItemId: PREPARED_ROW });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorSubmitted()).toBe(1));
    // Recovery disposes the losing writer, whose own dispose emits
    // `session.exited`; that teardown must not paint on the live thread.
    expect(h.runtimeEvents.filter((event) => event.type === "session.exited")).toEqual([]);
  });

  it("disarms on a different user row even before the prompt echo completes", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("first", config, undefined, { userMessageItemId: PREPARED_ROW });
    notificationHandler?.("turn/started", { sessionId: "source-session", turnId: "turn-1" });
    // A second prompt row under a different id is activity, not our prepared row
    // being renamed. It must disarm even though no completion echo arrived yet.
    notificationHandler?.("item/started", {
      sessionId: "source-session",
      item: { itemId: "other-1", kind: "userMessage", text: "second", commandId: "cmd-2" },
    });
    // The eligible-looking rejection follows the foreign row directly.
    notificationHandler?.("turn/completed", {
      sessionId: "source-session",
      turnId: "turn-1",
      terminal: "failed",
      error: {
        kind: "modelError",
        retryable: false,
        message:
          "model `muse-ember-2.0` does not exist or you lack access [request_id=293a3a8e-048b-478a-8f8d-3d2ca379d86a]",
      },
    });
    await vi.waitFor(() =>
      expect(h.runtimeEvents.some((event) => event.type === "turn.completed")).toBe(true),
    );
    expect(h.successorSubmitted()).toBe(0);
  });

  it("forwards a successor terminal and status that arrive before its ACK", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("do it", config, undefined, { userMessageItemId: PREPARED_ROW });
    // Observed synchronously inside the successor's own startTurn: everything
    // emitted before the ACK must already be forwarded.
    let forwardedBeforeAck: { terminals: number; idlesAfterDispatch: number } | undefined;
    // Count only statuses published from here on: the hold covers everything
    // before the dispatch, so nothing idle may appear until it is released.
    const statusesAtDispatch = h.updates.length;
    h.successor.startTurn.mockImplementation(async () => {
      h.successorSubmittedCountRef.value += 1;
      h.successor.listener?.onRuntimeEvent?.({
        type: "item.started",
        threadId: "thread-1",
        itemId: "assistant-1",
        itemType: "assistant_message",
      });
      h.successor.listener?.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: "thread-1",
        turnId: "fork-turn",
        state: "completed",
      });
      h.successor.listener?.onUpdate?.({ status: "idle", attention: "none" });
      forwardedBeforeAck = {
        terminals: h.runtimeEvents.filter(
          (event) => event.type === "turn.completed" && event.turnId === "fork-turn",
        ).length,
        idlesAfterDispatch: h.updates
          .slice(statusesAtDispatch)
          .filter((update) => update.status === "idle").length,
      };
    });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorSubmitted()).toBe(1));
    expect(forwardedBeforeAck).toEqual({ terminals: 1, idlesAfterDispatch: 1 });
  });

  it("settles the cancelled turn and closes after confirmed teardown on Stop", async () => {
    const h = await harness({ history: "fork", deferSuccessor: true });
    await h.handle.startTurn("stop mid fork", config, undefined, {
      userMessageItemId: PREPARED_ROW,
    });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorCreateArgs()).toBeDefined());
    // Stop while the successor host is being created.
    void h.handle.interruptTurn();
    h.releaseSuccessor();
    await vi.waitFor(() => expect(h.closed()).toBe(1));

    // The suppressed attempt is closed as cancelled, so no turn stays open.
    expect(
      h.runtimeEvents.filter(
        (event) => event.type === "turn.completed" && event.state === "cancelled",
      ),
    ).toHaveLength(1);
    // A clean boundary, not a stale working one, and not an error.
    const last = h.updates.at(-1);
    expect(last?.status).toBe("inactive");
    expect(last?.sessionRef?.providerSessionId).toBeDefined();
    // No idle boundary was published for the abandoned attempt: settle closes
    // the handle instead of pretending a live session remains.
    expect(h.updates.at(-1)?.status).toBe("inactive");
    expect(h.updates.at(-2)?.status).toBe("working");
    expect(h.errors).toEqual([]);
    // The late successor is retired exactly once and nothing is resent.
    expect(h.successorSubmitted()).toBe(0);
    expect(h.successor.dispose).toHaveBeenCalledTimes(1);
    // The durable ref survives close, so a fresh owner can reopen the thread.
    expect(h.handle.getSessionRef()?.providerSessionId).toBeDefined();
    expect(h.handle.getSessionRef()?.providerSessionId).toBe(last?.sessionRef?.providerSessionId);
  });

  it("publishes nothing when an external disposal settles the attempt", async () => {
    const h = await harness({ history: "fork", deferSuccessor: true });
    await h.handle.startTurn("external stop", config, undefined, {
      userMessageItemId: PREPARED_ROW,
    });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorCreateArgs()).toBeDefined());
    const updatesBefore = h.updates.length;
    const eventsBefore = h.runtimeEvents.length;
    const disposing = h.handle.dispose();
    h.releaseSuccessor();
    await disposing;
    // External disposal owns its teardown: no close, no boundary, no events.
    expect(h.closed()).toBe(0);
    expect(h.updates.length).toBe(updatesBefore);
    expect(h.runtimeEvents.length).toBe(eventsBefore);
    expect(h.successorSubmitted()).toBe(0);
  });

  it("reports unconfirmed teardown instead of closing the handle", async () => {
    const h = await harness({ history: "fork", deferSuccessor: true });
    await h.handle.startTurn("failed teardown", config, undefined, {
      userMessageItemId: PREPARED_ROW,
    });
    rejectTurn();
    await vi.waitFor(() => expect(h.successorCreateArgs()).toBeDefined());
    h.successor.dispose.mockRejectedValueOnce(new Error("kill failed"));
    void h.handle.interruptTurn();
    h.releaseSuccessor();
    await vi.waitFor(() => expect(h.errors[0]).toMatch(/teardown could not be confirmed/));
    // No false retirement, and no stale working state claimed as closed.
    expect(h.closed()).toBe(0);
    expect(h.updates.some((update) => update.status === "inactive")).toBe(false);
  });

  it("does not retry after a steer touched the attempt", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("steer", config, undefined, { userMessageItemId: PREPARED_ROW });
    await h.handle.steerTurn("more", config);
    rejectTurn();
    await vi.waitFor(() =>
      expect(h.runtimeEvents.some((event) => event.type === "turn.completed")).toBe(true),
    );
    expect(h.successorSubmitted()).toBe(0);
  });

  it("never resends when Stop lands while the fork is still opening", async () => {
    const h = await harness({ history: "fork" });
    await h.handle.startTurn("stop during fork", config, undefined, {
      userMessageItemId: PREPARED_ROW,
    });
    // Stop arrives after recovery has already taken the attempt.
    rejectTurn();
    await h.handle.interruptTurn();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.successorSubmitted()).toBe(0);
  });

  it("does not retry after Stop touched the attempt", async () => {
    const h = await harness({ history: "fresh" });
    await h.handle.startTurn("stop", config, undefined, { userMessageItemId: PREPARED_ROW });
    void h.handle.interruptTurn();
    rejectTurn();
    await vi.waitFor(() =>
      expect(h.runtimeEvents.some((event) => event.type === "turn.completed")).toBe(true),
    );
    expect(h.successorSubmitted()).toBe(0);
  });
});
