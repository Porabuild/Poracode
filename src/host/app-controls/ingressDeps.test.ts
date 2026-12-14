// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { defaultSharedSettings } from "@/shared/settings";

const db = vi.hoisted(() => ({
  projects: [] as Project[],
  threads: [] as Thread[],
  upsertedProjects: [] as Project[],
}));

vi.mock("@/host/db/asyncReads", () => ({
  readDatabaseAsync: async (operation: string, [key]: unknown[]) => {
    if (operation === "experimentAuthority") return { raw: null, projects: [], threads: [] };
    if (operation === "project") return db.projects.find((row) => row.id === key) ?? null;
    if (operation === "thread") return db.threads.find((row) => row.id === key) ?? null;
    if (operation === "projects") return db.projects;
    if (operation === "projectByLocation")
      return (
        db.projects.find((row) => JSON.stringify(row.location) === JSON.stringify(key)) ?? null
      );
    throw new Error("Unexpected launcher read " + operation);
  },
}));
vi.mock("@/host/db", () => ({
  dbGetProject: (projectId: string) =>
    db.projects.find((project) => project.id === projectId) ?? null,
  dbGetProjects: () => db.projects,
  dbGetThread: (threadId: string) => db.threads.find((thread) => thread.id === threadId) ?? null,
  dbGetThreads: () => db.threads,
  dbUpsertThread: (thread: Thread) => {
    const index = db.threads.findIndex((entry) => entry.id === thread.id);
    if (index === -1) db.threads.push(thread);
    else db.threads[index] = thread;
  },
  dbDeleteThread: (threadId: string) => {
    db.threads = db.threads.filter((thread) => thread.id !== threadId);
  },
  dbRegisterProject: async (project: Project) => {
    db.upsertedProjects.push(project);
    if (!db.projects.some((entry) => entry.id === project.id)) db.projects.push(project);
    return null;
  },
  dbUpdateProject: () => {},
  dbDeleteProject: () => {},
}));

import { buildSharedAppControlsIngressDeps, ensureHomeProjectWithPublish } from "./ingressDeps";

function alphaProject(): Project {
  return {
    id: "p1",
    name: "Alpha",
    location: { kind: "posix", path: "/work/alpha" },
    createdAt: "2026-01-01T00:00:00.000Z",
  } as Project;
}

function buildDeps(
  overrides: {
    publishProjectsChanged?: () => void;
    publishThreadsChanged?: (threadIds: readonly string[]) => void;
  } = {},
) {
  return buildSharedAppControlsIngressDeps({
    call: (async (name: string) =>
      name === "getAgentStatuses" ? { fromCache: true, windows: [], wsl: [] } : null) as never,
    sendThreadCommand: () => true,
    getSharedSettings: () => defaultSharedSettings,
    publishProjectsChanged: overrides.publishProjectsChanged ?? (() => {}),
    ...(overrides.publishThreadsChanged
      ? { publishThreadsChanged: overrides.publishThreadsChanged }
      : {}),
  });
}

describe("app-controls ingress host-local invalidation", async () => {
  it("publishes the new thread id after create_thread persists the row", async () => {
    db.projects = [alphaProject()];
    db.threads = [];
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const deps = buildDeps({ publishThreadsChanged });

    const result = await deps.createThread({
      projectId: "p1",
      prompt: "Do the thing",
      agentKind: "codex",
      model: "gpt-5.6",
    });

    expect(db.threads.some((thread) => thread.id === result.threadId)).toBe(true);
    expect(publishThreadsChanged).toHaveBeenCalledExactlyOnceWith([result.threadId]);
  });

  it("forwards the ephemeral launch admission options to the launcher", async () => {
    db.projects = [alphaProject()];
    db.threads = [];
    const deps = buildDeps();
    const gates: string[] = [];

    await deps.createThread(
      {
        projectId: "p1",
        prompt: "Do the thing",
        agentKind: "codex",
        model: "gpt-5.6",
      },
      {
        admitLaunch: () => {
          gates.push("admit");
        },
      },
    );

    // Entry and post-await seams, all before the row became durable.
    expect(gates.length).toBeGreaterThanOrEqual(2);
    expect(db.threads).toHaveLength(1);
  });

  it("rolls a refused launch back without publishing the transient row", async () => {
    db.projects = [alphaProject()];
    db.threads = [];
    const publishThreadsChanged = vi.fn<(threadIds: readonly string[]) => void>();
    const deps = buildDeps({ publishThreadsChanged });
    let calls = 0;

    await expect(
      deps.createThread(
        {
          projectId: "p1",
          prompt: "Do the thing",
          agentKind: "codex",
          model: "gpt-5.6",
        },
        {
          admitLaunch: () => {
            calls += 1;
            if (calls > 2) throw new Error("refused before persistence");
          },
        },
      ),
    ).rejects.toThrow("refused before persistence");

    expect(db.threads).toHaveLength(0);
    expect(publishThreadsChanged).not.toHaveBeenCalled();
  });

  it("refuses Home creation and publication when the native owner is absent", async () => {
    db.projects = [];
    db.upsertedProjects = [];
    const publishProjectsChanged = vi.fn<() => void>();
    await expect(ensureHomeProjectWithPublish(publishProjectsChanged)).rejects.toThrow(
      "Home requires the managed native writer",
    );
    expect(db.upsertedProjects).toEqual([]);
    expect(publishProjectsChanged).not.toHaveBeenCalled();
  });
});
