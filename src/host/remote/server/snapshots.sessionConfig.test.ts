import { ThreadHistoryReplay } from "@/host/remote/server/threadHistoryReplay";
import {
  seedThreadLiveReadState,
  ThreadLiveReadState,
} from "@/host/remote/server/threadLiveReadState";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Project,
  SessionConfigOptions,
  Thread,
  ThreadRuntimeSnapshot,
} from "@/shared/contracts";
import { agentStatusSchema } from "@/shared/contracts";
import {
  remoteAgentStatusesSchema,
  remoteThreadSnapshotSchema,
} from "@/shared/remote/protocol/resources";
import { historyResumeResponseSchema } from "@/shared/remote/historyResume";
import type { RuntimeFenceToken } from "@/host/db/runtimePersistenceTypes";
import type { RemoteBroadcastEvent, RemoteServerContext } from "./context";
import {
  notePendingInterruptedTurn,
  resetPendingInterruptedTurnsForTests,
} from "./pendingInterruptedTurns";
import { SessionConfigInventory } from "./sessionConfigInventory";
import { buildAgentStatuses, buildAgentSlashCommands, buildThreadSnapshot } from "./snapshots";
import { dbGetProjects } from "@/host/db";
const mockedCatalogReads = vi.hoisted(() => ({
  projects: vi.fn<() => Project[]>(() => []),
  project: vi.fn<(projectId: string) => Project | null>(() => null),
  state: vi.fn<(key: string) => string | null>(() => null),
  threads: vi.fn<() => Thread[]>(() => []),
  thread: vi.fn<() => Thread | null>(() => null),
  page: vi.fn<() => { threads: Thread[]; nextCursor: null }>(() => ({
    threads: [],
    nextCursor: null,
  })),
}));
const mockedRuntimeReads = vi.hoisted(() => ({
  summaries: vi.fn<(threadIds: readonly string[]) => Record<string, never>>(() => ({})),
  items: vi.fn<(threadId: string) => never[]>(() => []),
  latestGoal: vi.fn<(threadId: string) => null>(() => null),
  completedTurns: vi.fn<(threadId: string) => never[]>(() => []),
  contextUsage: vi.fn<(threadId: string) => null>(() => null),
}));
const dbGetThreads = mockedCatalogReads.threads;
const dbGetThread = mockedCatalogReads.thread;
const dbGetThreadsPage = mockedCatalogReads.page;

import { buildShellSnapshot, buildThreadListPage } from "./snapshots.testFixtures";
vi.mock("@/host/db", () => ({
  dbGetThreads: mockedCatalogReads.threads,
  dbGetThreadsPage: mockedCatalogReads.page,
  dbGetProjects: mockedCatalogReads.projects,
  dbGetProject: mockedCatalogReads.project,
  dbGetState: mockedCatalogReads.state,
  dbGetThreadRuntimeSummariesCommitted: mockedRuntimeReads.summaries,
  dbGetThread: mockedCatalogReads.thread,
  dbReadThreadRuntimeItems: mockedRuntimeReads.items,
  dbReadLatestThreadGoalItem: mockedRuntimeReads.latestGoal,
  dbGetThreadCompletedTurns: mockedRuntimeReads.completedTurns,
  dbGetThreadContextUsage: mockedRuntimeReads.contextUsage,

  beginRuntimeFence: vi.fn<(threadId: string) => RuntimeFenceToken>((threadId) => ({
    threadId,
    throughPersistSeq: 0,
    generation: 1,
  })),
  flushRuntimeFence: vi.fn<() => Promise<unknown>>(async () => ({
    kind: "committed",
    persistSeq: 0,
    pendingEvents: 0,
    pendingBytes: 0,
  })),
  readRuntimeFenceAsync: vi.fn<
    (token: RuntimeFenceToken, read: () => Promise<unknown>) => Promise<unknown>
  >((_token, read) => read()),
}));

// The async read fixture imports this module directly, bypassing the `@/host/db`
// mock above. Point its catalog reads at the same spies so reads stay isolated.
vi.mock("@/host/db/projectsThreads.testFixtures", () => ({
  dbGetProjects: mockedCatalogReads.projects,
  dbGetProject: mockedCatalogReads.project,
  dbGetState: mockedCatalogReads.state,
  dbFindProjectByLocation: vi.fn<() => null>(() => null),
  dbGetThreads: mockedCatalogReads.threads,
  dbGetThread: mockedCatalogReads.thread,
  dbGetThreadsPage: mockedCatalogReads.page,
}));
vi.mock("@/host/db/runtimeReferenceReads.testFixtures", () => ({
  dbGetThreadRuntimeItemCommitted: vi.fn<() => null>(() => null),
  dbGetThreadRuntimeSummariesCommitted: mockedRuntimeReads.summaries,
  dbReadThreadRuntimeItemsPage: vi.fn<() => null>(() => null),
  dbReadThreadRuntimeItems: mockedRuntimeReads.items,
  dbReadLatestThreadGoalItem: mockedRuntimeReads.latestGoal,
  dbGetThreadCompletedTurns: mockedRuntimeReads.completedTurns,
  dbGetThreadContextUsage: mockedRuntimeReads.contextUsage,
}));

// These tests own host projection behavior; the read layer supplies committed
// data through its new aggregate seam instead of querying a real database.
vi.mock(
  "@/host/db/legacyCatalogReads.testFixtures",
  async () => import("./snapshotReads.testFixtures"),
);
vi.mock(
  "@/host/db/runtimeSnapshotRead.testFixtures",
  async () => import("./snapshotReads.testFixtures"),
);

const controls: SessionConfigOptions = [
  {
    type: "select",
    id: "model",
    name: "Model",
    role: "model",
    values: [{ value: "default", name: "Default" }],
    groups: [{ id: "main", name: "Main" }],
  },
];

function dbRow(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project",
    title: "Chat",
    agentKind: "acp-agent",
    config: { model: "default" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-10-08T00:00:00Z",
    updatedAt: "2026-10-08T00:00:00Z",
    ...overrides,
  };
}

function runtimeSnapshot(overrides: Partial<ThreadRuntimeSnapshot>): ThreadRuntimeSnapshot {
  return {
    threadId: "thread-1",
    agentKind: "acp-agent",
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    ...overrides,
  };
}

function context(
  inventory: SessionConfigInventory,
  callSupervisor?: RemoteServerContext["options"]["callSupervisor"],
) {
  return {
    options: {
      // Non-seeded procedures answer the null/empty shape so the builder's
      // fallbacks apply (empty scrollback falls back to the persisted read,
      // a null terminal size stays absent).
      callSupervisor:
        callSupervisor ??
        (async (method: string) =>
          method === "getThreadSnapshots" ? ([] as never) : (null as never)),
    },
    seq: 7,
    backgroundTasksByThread: new Map(),
    threadLiveReadState: new ThreadLiveReadState(),
    threadHistoryReplay: new ThreadHistoryReplay(),
    sessionConfigInventory: inventory,
  } as unknown as RemoteServerContext;
}

beforeEach(() => {
  resetPendingInterruptedTurnsForTests();
  vi.mocked(dbGetProjects).mockReturnValue([]);
  vi.mocked(mockedCatalogReads.project).mockReturnValue(null);
  vi.mocked(mockedCatalogReads.state).mockReturnValue(null);
  vi.mocked(dbGetThread).mockReturnValue(dbRow());
  vi.mocked(dbGetThreads).mockReturnValue([dbRow()]);
  vi.mocked(dbGetThreadsPage).mockReturnValue({ threads: [dbRow()], nextCursor: null });
});

afterEach(() => {
  resetPendingInterruptedTurnsForTests();
});

describe("agent snapshot WSL scope", () => {
  it.each([false, true])(
    "only probes enabled project distros (WSL enabled: %s)",
    async (enabled) => {
      vi.mocked(dbGetProjects).mockReturnValue([
        { id: "native", location: { kind: "windows", path: "C:\\repo" } },
        { id: "disabled", disabled: true, location: { kind: "wsl", distro: "Ubuntu" } },
        { id: "active", disabled: !enabled, location: { kind: "wsl", distro: "Debian" } },
        { id: "duplicate", disabled: !enabled, location: { kind: "wsl", distro: "Debian" } },
      ] as Project[]);
      const callSupervisor = vi
        .fn<RemoteServerContext["options"]["callSupervisor"]>()
        .mockResolvedValue({
          windows: [
            agentStatusSchema.parse({
              kind: "demo",
              label: "Demo",
              installed: true,
              authState: "unknown",
              capabilities: {},
            }),
          ],
          wsl: [],
          fromCache: true,
        } as never);
      const ctx = context(new SessionConfigInventory(), callSupervisor);
      const expected = { wslDistros: enabled ? ["Debian"] : [] };

      await buildAgentStatuses(ctx);
      await buildAgentSlashCommands(ctx, "demo");

      expect(callSupervisor.mock.calls).toEqual([
        ["getAgentStatuses", expected],
        ["getAgentStatuses", expected],
      ]);
    },
  );

  it("publishes detecting: true only while agent detection cache is warming up", async () => {
    const callSupervisor = vi
      .fn<RemoteServerContext["options"]["callSupervisor"]>()
      .mockResolvedValueOnce({ windows: [], wsl: [], fromCache: false } as never)
      .mockResolvedValueOnce({ windows: [], wsl: [], fromCache: true } as never);
    const ctx = context(new SessionConfigInventory(), callSupervisor);

    const warming = await buildAgentStatuses(ctx);
    expect(warming.detecting).toBe(true);

    // Protocol 14 peers can omit or ignore the additive detection flag.
    const previousResponse = remoteAgentStatusesSchema.omit({ detecting: true }).parse(warming);
    expect(previousResponse).not.toHaveProperty("detecting");
    expect(remoteAgentStatusesSchema.parse(previousResponse)).toEqual(previousResponse);

    const warm = await buildAgentStatuses(ctx);
    expect(warm.detecting).toBeUndefined();
  });
});

describe("session-config pull enrichment", () => {
  it("seeds foreign-read eligibility without a config inventory and serves it to reconnecting clients", async () => {
    const callSupervisor = vi.fn<RemoteServerContext["options"]["callSupervisor"]>(
      async (method) =>
        (method === "getThreadSnapshots"
          ? [runtimeSnapshot({ crossHostThreadReadsAvailable: true })]
          : null) as never,
    );
    const ctx = context(new SessionConfigInventory(), callSupervisor);
    const published: RemoteBroadcastEvent[] = [];
    await seedThreadLiveReadState(ctx, (event) => published.push(event));
    expect(published).toContainEqual(
      expect.objectContaining({ type: "thread-state", crossHostThreadReadsAvailable: true }),
    );
    const snapshot = await buildThreadSnapshot(ctx, "thread-1");
    expect(snapshot.crossHostThreadReadsAvailable).toBe(true);

    const oldReader = remoteThreadSnapshotSchema.omit({ crossHostThreadReadsAvailable: true });
    const oldShape = oldReader.parse(snapshot);
    expect(oldShape).not.toHaveProperty("crossHostThreadReadsAvailable");
    expect(remoteThreadSnapshotSchema.parse(oldShape)).not.toHaveProperty(
      "crossHostThreadReadsAvailable",
    );
    const resume = historyResumeResponseSchema.parse({
      ...snapshot,
      kind: "events",
      runtimeResumeCursor: "hr1.cursor",
      batches: [],
    });
    expect(resume).toHaveProperty("crossHostThreadReadsAvailable", true);
  });

  it("overlays the event inventory onto shell snapshot rows and prunes deleted threads", () => {
    const inventory = new SessionConfigInventory();
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "acp-agent",
      sessionConfigOptions: controls,
    });
    inventory.observeThreadState({
      threadId: "deleted-thread",
      agentKind: "acp-agent",
      sessionConfigOptions: controls,
    });
    const snapshot = buildShellSnapshot(context(inventory));
    expect(snapshot.threads[0]?.sessionConfigOptions).toEqual(controls);
    // The unbounded list saw the full catalog: the deleted thread's entry is gone.
    expect(inventory.entryFor("deleted-thread")).toBeUndefined();
  });

  it("serves a retired (null) inventory on the shell snapshot", () => {
    const inventory = new SessionConfigInventory();
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "acp-agent",
      sessionConfigOptions: null,
    });
    const snapshot = buildShellSnapshot(context(inventory));
    expect(snapshot.threads[0]?.sessionConfigOptions).toBeNull();
  });

  it("leaves shell rows untouched when the store has no inventory", () => {
    const snapshot = buildShellSnapshot(context(new SessionConfigInventory()));
    expect(snapshot.threads[0]).not.toHaveProperty("sessionConfigOptions");
  });

  it("overlays the event inventory and pending interrupted turn onto thread-list pages without pruning", () => {
    const inventory = new SessionConfigInventory();
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "acp-agent",
      sessionConfigOptions: controls,
    });
    inventory.observeThreadState({
      threadId: "deleted-thread",
      agentKind: "acp-agent",
      sessionConfigOptions: controls,
    });
    notePendingInterruptedTurn({ id: "thread-1", agentKind: "acp-agent" }, "restart");
    const page = buildThreadListPage(context(inventory), { limit: 10 });
    expect(page.threads[0]?.sessionConfigOptions).toEqual(controls);
    expect(page.threads[0]?.interruptedTurn).toBe("restart");
    // A bounded page cannot vouch for absence, so it never prunes.
    expect(inventory.entryFor("deleted-thread")).toBeDefined();
  });

  it("seeds the inventory independently of history and serves cached controls", async () => {
    const inventory = new SessionConfigInventory();
    const callSupervisor = vi.fn<RemoteServerContext["options"]["callSupervisor"]>(
      async (method) => {
        if (method === "getThreadSnapshots") {
          return [
            runtimeSnapshot({ threadId: "thread-1", sessionConfigOptions: controls }),
            runtimeSnapshot({ threadId: "other-live-thread", sessionConfigOptions: controls }),
          ] as never;
        }
        return null as never;
      },
    );
    const ctx = context(inventory, callSupervisor);
    await seedThreadLiveReadState(ctx, () => {});
    callSupervisor.mockClear();
    const snapshot = await buildThreadSnapshot(ctx, "thread-1");
    expect(callSupervisor).not.toHaveBeenCalled();
    expect(snapshot.thread.sessionConfigOptions).toEqual(controls);
    // The no-arg pull seeds every live session, not just the opened one.
    expect(inventory.entryFor("other-live-thread")).toBeDefined();
  });

  it("prefers an event that landed while the seed was in flight", async () => {
    const inventory = new SessionConfigInventory();
    let releaseSeed!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSeed = resolve;
    });
    let markSeedStarted!: () => void;
    const seedStarted = new Promise<void>((resolve) => {
      markSeedStarted = resolve;
    });
    const callSupervisor = vi.fn<RemoteServerContext["options"]["callSupervisor"]>(
      async (method) => {
        if (method === "getThreadSnapshots") {
          markSeedStarted();
          await gate;
        }
        return null as never;
      },
    );
    const ctx = context(inventory, callSupervisor);
    const seed = seedThreadLiveReadState(ctx, () => {});
    // Wait until the builder captured its seed token, then race the event in.
    await seedStarted;
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "acp-agent",
      sessionConfigOptions: null,
    });
    releaseSeed();
    await seed;
    const snapshot = await buildThreadSnapshot(ctx, "thread-1");
    // The late seed (empty supervisor answer) must not clobber the retirement.
    expect(snapshot.thread.sessionConfigOptions).toBeNull();
  });

  it("keeps the older-host row shape when the seed call fails", async () => {
    const inventory = new SessionConfigInventory();
    const callSupervisor = vi.fn<RemoteServerContext["options"]["callSupervisor"]>(
      async (method) => {
        if (method === "getThreadSnapshots") throw new Error("old supervisor");
        return null as never;
      },
    );
    const snapshot = await buildThreadSnapshot(context(inventory, callSupervisor), "thread-1");
    expect(snapshot.thread).not.toHaveProperty("sessionConfigOptions");
  });

  it("serves an event-installed inventory on the opened-thread snapshot", async () => {
    const inventory = new SessionConfigInventory();
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "acp-agent",
      sessionConfigOptions: controls,
    });
    const snapshot = await buildThreadSnapshot(context(inventory), "thread-1");
    expect(snapshot.thread.sessionConfigOptions).toEqual(controls);
  });

  it("retires a foreign-owner inventory on the opened-thread snapshot", async () => {
    const inventory = new SessionConfigInventory();
    inventory.observeThreadState({
      threadId: "thread-1",
      agentKind: "previous-agent",
      sessionConfigOptions: controls,
    });
    vi.mocked(dbGetThread).mockReturnValue(dbRow({ agentKind: "switched-agent" }));
    const snapshot = await buildThreadSnapshot(context(inventory), "thread-1");
    expect(snapshot.thread).not.toHaveProperty("sessionConfigOptions");
    expect(inventory.entryFor("thread-1")).toBeUndefined();
  });
  it.each(["switch", "delete"])(
    "re-reads the row after a %s during a pending inventory seed",
    async (mutation) => {
      const inventory = new SessionConfigInventory();
      let releaseSeed!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseSeed = resolve;
      });
      let markSeedStarted!: () => void;
      const seedStarted = new Promise<void>((resolve) => {
        markSeedStarted = resolve;
      });
      const callSupervisor = vi.fn<RemoteServerContext["options"]["callSupervisor"]>(
        async (method) => {
          if (method === "getThreadSnapshots") {
            markSeedStarted();
            await gate;
            return [runtimeSnapshot({ sessionConfigOptions: controls })] as never;
          }
          return null as never;
        },
      );
      const ctx = context(inventory, callSupervisor);
      const seed = seedThreadLiveReadState(ctx, () => {});
      await seedStarted;
      // Let all other reads settle while this final read is deliberately held.
      await new Promise((resolve) => setTimeout(resolve, 0));
      vi.mocked(dbGetThread).mockReturnValue(
        mutation === "switch" ? dbRow({ agentKind: "replacement" }) : null,
      );
      releaseSeed();
      await seed;
      const outcome = await buildThreadSnapshot(ctx, "thread-1").then(
        (snapshot) => ({
          kind: "row",
          owner: snapshot.thread.agentKind,
          options: snapshot.thread.sessionConfigOptions,
        }),
        (error) => ({ kind: "error", code: error.code }),
      );
      expect(outcome).toEqual(
        mutation === "delete"
          ? { kind: "error", code: "thread_not_found" }
          : { kind: "row", owner: "replacement", options: undefined },
      );
    },
  );
});

vi.mock("@/host/db/asyncReads", async () => ({
  readDatabaseAsync: (await import("./snapshotReads.testFixtures")).readFixtureDatabaseAsync,
}));

vi.mock("@/host/db/terminalScrollback.testFixtures", () => ({
  dbGetThreadTerminalScrollback: () => "",
}));
