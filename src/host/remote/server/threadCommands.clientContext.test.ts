import { describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { remoteThreadCommandSchema } from "@/shared/contracts";
import { dbGetProjects, dbGetThreads, dbUpsertThread } from "@/host/db";
import type { RemoteServerContext } from "./context";
import { applyRemoteThreadCommand } from "./threadCommands";

const mockedCatalog = vi.hoisted(() => ({
  projects: vi.fn<() => Project[]>(() => []),
  thread: vi.fn<(threadId: string) => Thread | null>(() => null),
  threads: vi.fn<() => Thread[]>(() => []),
  upsertThread: vi.fn<(thread: Thread) => void>(),
}));

const getThreads = dbGetThreads as unknown as () => Thread[];

vi.mock("@/host/db", () => ({
  dbGetProjects: mockedCatalog.projects,
  dbGetThread: mockedCatalog.thread,
  dbGetThreads: mockedCatalog.threads,
  dbUpsertThread: mockedCatalog.upsertThread,
}));

vi.mock("@/host/db/projectsThreads.testFixtures", () => ({
  dbGetProjects: mockedCatalog.projects,
  dbGetProject: (id: string) => mockedCatalog.projects().find((p) => p.id === id) ?? null,
  dbGetState: vi.fn<() => null>(() => null),
  dbFindProjectByLocation: vi.fn<() => null>(() => null),
  dbGetThread: mockedCatalog.thread,
  dbGetThreads: mockedCatalog.threads,
  dbGetThreadsPage: vi.fn<() => { threads: Thread[]; nextCursor: null }>(() => ({
    threads: [],
    nextCursor: null,
  })),
}));

vi.mock("@/host/db/asyncReads", async (original) => ({
  ...(await original<typeof import("@/host/db/asyncReads")>()),
  readDatabaseAsync: (await import("./snapshotReads.testFixtures")).readFixtureDatabaseAsync,
}));

const project: Project = {
  id: "home",
  name: "Home",
  location: { kind: "posix", path: "/home/user" },
  scripts: { actions: [] },
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("remote start command client context", () => {
  it.each([
    {
      name: "browser focus: supervisor only",
      clientContext: {
        browserFocus: { activeTab: { tabId: 12, title: "Release notes", url: "https://r.test/" } },
      },
    },
    {
      name: "conversation snapshot: supervisor only",
      clientContext: { conversationSnapshot: { text: "private parent marker" } },
    },
  ])("$name", async ({ clientContext }) => {
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    vi.mocked(getThreads).mockReturnValue([]);
    const callSupervisor = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(
      async () => ({ threadId: "t-1" }),
    );
    const ctx = { options: { callSupervisor } } as unknown as RemoteServerContext;
    const command = remoteThreadCommandSchema.parse({
      kind: "start",
      threadId: "t-1",
      projectId: project.id,
      agentKind: "fixture-agent",
      config: { model: "m" },
      prompt: "summarize",
      presentationMode: "gui",
      clientContext,
    });

    await applyRemoteThreadCommand(ctx, command);

    expect(callSupervisor).toHaveBeenCalledWith(
      "startThread",
      expect.objectContaining({ threadId: "t-1", prompt: "summarize", clientContext }),
    );
    const row = vi.mocked(dbUpsertThread).mock.calls[0]?.[0];
    expect(row?.title).toBe("summarize");
    expect(JSON.stringify(row)).not.toContain("r.test");
    expect(JSON.stringify(row)).not.toContain("private parent marker");
  });

  it("omits context from a start that carried none", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    const callSupervisor = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(
      async () => ({ threadId: "t-2" }),
    );
    const ctx = { options: { callSupervisor } } as unknown as RemoteServerContext;
    await applyRemoteThreadCommand(ctx, {
      kind: "start",
      threadId: "t-2",
      projectId: project.id,
      agentKind: "fixture-agent",
      config: { model: "m" },
      prompt: "plain",
      presentationMode: "gui",
    });
    expect(callSupervisor.mock.calls[0]?.[1]).not.toHaveProperty("clientContext");
  });
});

describe("remote start command automatic prompt", () => {
  async function launched(extra: Record<string, unknown>) {
    vi.mocked(dbGetProjects).mockReturnValue([project]);
    vi.mocked(getThreads).mockReturnValue([]);
    const callSupervisor = vi.fn<(name: string, payload: unknown) => Promise<unknown>>(
      async () => ({ threadId: "t-3" }),
    );
    const ctx = { options: { callSupervisor } } as unknown as RemoteServerContext;
    await applyRemoteThreadCommand(
      ctx,
      remoteThreadCommandSchema.parse({
        kind: "start",
        threadId: "t-3",
        projectId: project.id,
        agentKind: "fixture-agent",
        config: { model: "m" },
        prompt: "Continue where you left off.",
        presentationMode: "gui",
        ...extra,
      }),
    );
    return callSupervisor.mock.calls[0]?.[1];
  }

  it("forwards the mark to the supervisor launch", async () => {
    expect(await launched({ automaticPrompt: true })).toMatchObject({ automaticPrompt: true });
  });

  it("omits it from a start that was typed", async () => {
    expect(await launched({})).not.toHaveProperty("automaticPrompt");
  });
});
