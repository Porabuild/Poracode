import { describe, expect, it, vi } from "vitest";
import { reorderCatalogIds } from "@/shared/catalogOrder";
import type { Project } from "@/shared/contracts";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { remoteProjectCommandSchema } from "@/shared/remote";
import {
  applyRemoteProjectCommand,
  registerExistingProjectDirectory,
  type RemoteProjectCommandDeps,
} from "./projectCommands";

const NOW = "2026-06-30T00:00:00.000Z";

const GENERATED_UUID = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
);

function makeDeps(overrides?: Partial<RemoteProjectCommandDeps>) {
  const projects: Project[] = [];
  const upsertProject = vi.fn<RemoteProjectCommandDeps["upsertProject"]>(async (project) => {
    projects.push(project);
    return null;
  });
  const deleteProject = vi.fn<RemoteProjectCommandDeps["deleteProject"]>(async (id) => {
    const index = projects.findIndex((project) => project.id === id);
    if (index !== -1) projects.splice(index, 1);
  });
  const updateProject = vi.fn<RemoteProjectCommandDeps["updateProject"]>(async (project) => {
    const index = projects.findIndex((candidate) => candidate.id === project.id);
    if (index !== -1) projects[index] = project;
    return project;
  });
  const reorderProject = vi.fn<RemoteProjectCommandDeps["reorderProject"]>(async (input) => {
    const ids = projects.map((project) => project.id);
    if (!ids.includes(input.projectId)) return { status: "project_missing" };
    if (input.projectId !== input.targetProjectId && !ids.includes(input.targetProjectId)) {
      return { status: "target_missing" };
    }
    const nextIds = reorderCatalogIds(ids, input.projectId, input.targetProjectId, input.placement);
    if (nextIds === ids) return { status: "noop" };
    const byId = new Map(projects.map((project) => [project.id, project]));
    let changed = 0;
    ids.forEach((id, index) => {
      if (id !== nextIds[index]) changed += 1;
    });
    projects.splice(0, projects.length, ...nextIds.map((id) => byId.get(id)!));
    return { status: "applied", changed };
  });
  const setProjectWorkspace = vi.fn<RemoteProjectCommandDeps["setProjectWorkspace"]>(
    async (projectId, workspaceId) => {
      const index = projects.findIndex((project) => project.id === projectId);
      if (index === -1) return false;
      const current = projects[index]!;
      projects[index] =
        workspaceId === null
          ? (({ workspaceId: _cleared, ...rest }) => rest)(current)
          : { ...current, workspaceId };
      return true;
    },
  );
  const setProjectLastDraftConfig = vi.fn<RemoteProjectCommandDeps["setProjectLastDraftConfig"]>(
    async (projectId, lastDraftConfig) => {
      const index = projects.findIndex((project) => project.id === projectId);
      if (index === -1) return false;
      const current = projects[index]!;
      projects[index] =
        lastDraftConfig === null
          ? (({ lastDraftConfig: _cleared, ...rest }) => rest)(current)
          : { ...current, lastDraftConfig };
      return true;
    },
  );
  const deps: RemoteProjectCommandDeps = {
    getProjects: () => [...projects],
    getProject: (projectId) => projects.find((project) => project.id === projectId) ?? null,
    findProjectByLocation: (location) => {
      const options = { caseInsensitivePosix: (overrides?.platform ?? "linux") === "darwin" };
      const identity = projectIdentityKey({ location }, options);
      return projects.find((project) => projectIdentityKey(project, options) === identity) ?? null;
    },
    beginProjectRemoval: vi.fn<RemoteProjectCommandDeps["beginProjectRemoval"]>(() => () => {}),
    removeProjectExperiments: vi.fn<RemoteProjectCommandDeps["removeProjectExperiments"]>(
      async () => {},
    ),
    hasRunningProjectThread: () => false,
    relocateProjectRuntime: vi.fn<RemoteProjectCommandDeps["relocateProjectRuntime"]>(
      async () => {},
    ),
    listProjectThreadIds: () => [],
    upsertProject,
    updateProject,
    deleteProject,
    reorderProject,
    setProjectWorkspace,
    setProjectLastDraftConfig,
    closeThread: vi.fn<RemoteProjectCommandDeps["closeThread"]>(async () => ({ confirmed: true })),
    cloneRepo: vi.fn<RemoteProjectCommandDeps["cloneRepo"]>(async () => ({
      path: "/repos/cloned",
    })),
    makeDirectory: vi.fn<RemoteProjectCommandDeps["makeDirectory"]>(),
    platform: "linux",
    now: () => NOW,
    ...overrides,
  };
  return {
    deps,
    projects,
    upsertProject,
    updateProject,
    deleteProject,
    reorderProject,
    setProjectWorkspace,
    setProjectLastDraftConfig,
  };
}

function setupProjectCommands(
  options: {
    platform?: RemoteProjectCommandDeps["platform"];
    clonePath?: string;
    threadIds?: readonly string[];
  } = {},
) {
  const { platform = "linux", clonePath = "/repos/cloned", threadIds = [] } = options;
  const projects: Project[] = [];
  const upsertProject: Parameters<RemoteProjectCommandDeps["upsertProject"]>[] = [];
  const updateProject: [Project][] = [];
  const deleteProject: Parameters<RemoteProjectCommandDeps["deleteProject"]>[] = [];
  const closeThreadCalls: Parameters<RemoteProjectCommandDeps["closeThread"]>[] = [];
  const cloneRepoCalls: Parameters<RemoteProjectCommandDeps["cloneRepo"]>[] = [];
  const makeDirectoryCalls: Parameters<RemoteProjectCommandDeps["makeDirectory"]>[] = [];
  let catalogReads = 0;
  const unexpectedPort = () => {
    throw new Error("Unexpected project command dependency");
  };

  const deps: RemoteProjectCommandDeps = {
    getProjects: () => {
      catalogReads += 1;
      return [...projects];
    },
    getProject: (projectId) => projects.find((project) => project.id === projectId) ?? null,
    findProjectByLocation: (location) => {
      const identityOptions = { caseInsensitivePosix: platform === "darwin" };
      const identity = projectIdentityKey({ location }, identityOptions);
      return (
        projects.find((project) => projectIdentityKey(project, identityOptions) === identity) ??
        null
      );
    },
    upsertProject: async (project, sortOrder) => {
      upsertProject.push([project, sortOrder]);
      projects.push(project);
      return null;
    },
    updateProject: async (project) => {
      updateProject.push([project]);
      const index = projects.findIndex((candidate) => candidate.id === project.id);
      if (index !== -1) projects[index] = project;
      return project;
    },
    deleteProject: async (projectId) => {
      deleteProject.push([projectId]);
      const index = projects.findIndex((project) => project.id === projectId);
      if (index !== -1) projects.splice(index, 1);
    },
    beginProjectRemoval: () => () => {},
    removeProjectExperiments: async () => {},
    hasRunningProjectThread: unexpectedPort,
    relocateProjectRuntime: unexpectedPort,
    reorderProject: unexpectedPort,
    setProjectWorkspace: unexpectedPort,
    setProjectLastDraftConfig: unexpectedPort,
    listProjectThreadIds: () => threadIds,
    closeThread: async (...args) => {
      closeThreadCalls.push(args);
      return { confirmed: true };
    },
    cloneRepo: async (...args) => {
      cloneRepoCalls.push(args);
      return { path: clonePath };
    },
    makeDirectory: (...args) => {
      makeDirectoryCalls.push(args);
    },
    platform,
    now: () => NOW,
  };

  return {
    deps,
    projects,
    upsertProject,
    updateProject,
    deleteProject,
    closeThreadCalls,
    cloneRepoCalls,
    makeDirectoryCalls,
    get catalogReads() {
      return catalogReads;
    },
  };
}

describe("applyRemoteProjectCommand", () => {
  const nativeFolderInputs = [
    {
      platform: "win32",
      path: "C:\\",
      location: { kind: "windows", path: "C:\\" },
    },
    { platform: "linux", path: "/", location: { kind: "posix", path: "/" } },
    {
      platform: "linux",
      path: "/work/repo:fixture",
      location: { kind: "posix", path: "/work/repo:fixture" },
    },
  ] as const;
  for (const { platform, path, location } of nativeFolderInputs) {
    const input = JSON.stringify({ platform, path });
    it(`registers native folders with a valid default label while retaining existing metadata: ${input}`, async () => {
      const f = setupProjectCommands({ platform });
      const result = await registerExistingProjectDirectory(
        { kind: "add-existing", path },
        f.deps,
        {
          resultMode: "bounded",
        },
      );
      const expectedProject = {
        id: GENERATED_UUID,
        name: "Project",
        location,
        createdAt: NOW,
      };
      expect(result).toEqual({
        kind: "bounded",
        response: { ok: true, project: expectedProject, created: true },
      });
      expect(f.projects).toEqual([expectedProject]);
      expect(f.upsertProject).toEqual([[expectedProject, -1782777600000]]);
      expect(result.response.project?.id).toBe(f.projects[0]?.id);
      expect(f.catalogReads).toBe(0);
    });
    it(`reuses a native folder row while retaining its label and scripts: ${input}`, async () => {
      const f = setupProjectCommands({ platform });
      const seeded: Project = {
        id: "native-folder-seeded",
        name: "Keep my label",
        location,
        scripts: { actions: [], setupScript: "preserved-fixture" },
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      f.projects.push(seeded);
      const result = await registerExistingProjectDirectory(
        { kind: "add-existing", path },
        f.deps,
        {
          resultMode: "bounded",
        },
      );
      expect(result).toEqual({
        kind: "bounded",
        response: { ok: true, project: seeded, created: false },
      });
      expect(f.projects).toEqual([seeded]);
      expect(f.upsertProject).toEqual([]);
      expect(f.updateProject).toEqual([]);
      expect(f.catalogReads).toBe(0);
    });
    it(`rejects an invalid project name on a seeded native folder row: ${input}`, () => {
      const f = setupProjectCommands({ platform });
      const seeded: Project = {
        id: "native-folder-seeded",
        name: "Keep my label",
        location,
        scripts: { actions: [], setupScript: "preserved-fixture" },
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      f.projects.push(seeded);
      expect(() =>
        registerExistingProjectDirectory({ kind: "add-existing", path, name: "bad/name" }, f.deps, {
          resultMode: "bounded",
        }),
      ).toThrow(/project name/iu);
      expect(f.projects).toEqual([seeded]);
      expect(f.upsertProject).toEqual([]);
      expect(f.updateProject).toEqual([]);
      expect(f.catalogReads).toBe(0);
    });
  }
  it("registers an existing folder, deriving the name from the path", async () => {
    const { deps, projects } = setupProjectCommands();
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/my-app" },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "my-app",
      location: { kind: "posix", path: "/work/my-app" },
      createdAt: NOW,
    };
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
  });

  it("honors an explicit project name", async () => {
    const { deps, projects } = setupProjectCommands();
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/my-app", name: "Custom" },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "Custom",
      location: { kind: "posix", path: "/work/my-app" },
      createdAt: NOW,
    };
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
  });

  it("files a newly registered project into a workspace", async () => {
    const { deps, projects } = setupProjectCommands();
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/my-app", workspaceId: "ws-work" },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "my-app",
      location: { kind: "posix", path: "/work/my-app" },
      workspaceId: "ws-work",
      createdAt: NOW,
    };
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
  });

  it("reuses a registered location and reports that no row was created", async () => {
    const { deps, projects, upsertProject, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "project-existing",
      name: "Existing App",
      location: { kind: "posix", path: "/work/my-app" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    projects.push(seeded);
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/my-app" },
      deps,
    );
    expect(result).toEqual({
      kind: "complete",
      projects: [seeded],
      response: { projects: [seeded], project: seeded, created: false },
    });
    expect(projects).toEqual([seeded]);
    expect(upsertProject).toEqual([]);
    expect(updateProject).toEqual([]);
  });

  it("reuses a project while applying explicit workspace and name without resetting sort order", async () => {
    const { deps, projects, upsertProject, updateProject } = setupProjectCommands();
    const before: Project = {
      id: "p1",
      name: "Original",
      location: { kind: "posix", path: "/work/app" },
      workspaceId: "old",
      createdAt: NOW,
    };
    projects.push(before);
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/app", name: "Renamed", workspaceId: "new" },
      deps,
    );
    const after: Project = {
      id: "p1",
      name: "Renamed",
      location: { kind: "posix", path: "/work/app" },
      workspaceId: "new",
      createdAt: NOW,
    };
    expect(result).toEqual({
      kind: "complete",
      projects: [after],
      response: { projects: [after], project: after, created: false },
    });
    expect(projects).toEqual([after]);
    expect(upsertProject).toEqual([]);
    expect(updateProject).toEqual([[after]]);
  });

  it("reports a no-op re-registration without writes", async () => {
    const { deps, projects, upsertProject, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "Renamed",
      location: { kind: "posix", path: "/work/app" },
      workspaceId: "new",
      createdAt: NOW,
    };
    projects.push(seeded);
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/app" },
      deps,
    );
    expect(result).toEqual({
      kind: "complete",
      projects: [seeded],
      response: { projects: [seeded], project: seeded, created: false },
    });
    expect(projects).toEqual([seeded]);
    expect(upsertProject).toEqual([]);
    expect(updateProject).toEqual([]);
  });

  it("sorts new projects to the top via a descending-timestamp sortOrder", async () => {
    const { deps, projects, upsertProject } = setupProjectCommands();
    const result = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/work/app" },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "app",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
    expect(upsertProject).toEqual([[expectedProject, -1782777600000]]);
  });

  it("creates a folder then registers it", async () => {
    const { deps, projects, makeDirectoryCalls } = setupProjectCommands();
    const result = await applyRemoteProjectCommand(
      { kind: "create", parentPath: "/work", name: "fresh" },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "fresh",
      location: { kind: "posix", path: "/work/fresh" },
      createdAt: NOW,
    };
    expect(makeDirectoryCalls).toEqual([["/work/fresh"]]);
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
  });

  it("surfaces a directory-creation failure as a 400", async () => {
    const { deps } = makeDeps({
      makeDirectory: vi.fn<RemoteProjectCommandDeps["makeDirectory"]>(() => {
        throw new Error("EEXIST: already exists");
      }),
    });
    await expect(
      applyRemoteProjectCommand({ kind: "create", parentPath: "/work", name: "dup" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "project_directory_failed" });
  });

  it("clones via the supervisor then registers the cloned path", async () => {
    const { deps, projects, cloneRepoCalls } = setupProjectCommands({
      clonePath: "/work/cloned-app",
    });
    const result = await applyRemoteProjectCommand(
      {
        kind: "clone",
        parentPath: "/work",
        name: "cloned-app",
        source: { kind: "url", url: "https://example.com/x.git" },
      },
      deps,
    );
    const expectedProject = {
      id: GENERATED_UUID,
      name: "cloned-app",
      location: { kind: "posix", path: "/work/cloned-app" },
      createdAt: NOW,
    };
    expect(cloneRepoCalls).toEqual([
      [
        {
          parentLocation: { kind: "posix", path: "/work" },
          name: "cloned-app",
          source: { kind: "url", url: "https://example.com/x.git" },
        },
      ],
    ]);
    expect(result).toEqual({
      kind: "complete",
      projects: [expectedProject],
      response: { projects: [expectedProject], project: expectedProject, created: true },
    });
    expect(projects).toEqual([expectedProject]);
    expect(projects[0]?.id).toBe(result.response.project?.id);
  });

  it("removes a project after closing its threads", async () => {
    const { deps, projects, closeThreadCalls, deleteProject } = setupProjectCommands({
      threadIds: ["t1", "t2"],
    });
    const seeded: Project = {
      id: "p1",
      name: "x",
      location: { kind: "posix", path: "/x" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand({ kind: "remove", projectId: "p1" }, deps);

    expect(closeThreadCalls).toEqual([["t1"], ["t2"]]);
    expect(deleteProject).toEqual([["p1"]]);
    expect(result).toEqual({ kind: "complete", projects: [], response: { projects: [] } });
    expect(projects).toEqual([]);
  });

  it("closes every project thread concurrently", async () => {
    const started: string[] = [];
    const gates = new Map<string, (result: { confirmed: boolean }) => void>();
    const closeThread = vi.fn<RemoteProjectCommandDeps["closeThread"]>(
      (threadId) =>
        new Promise<{ confirmed: boolean }>((resolve) => {
          started.push(threadId);
          gates.set(threadId, resolve);
        }),
    );
    const { deps, projects } = makeDeps({
      closeThread,
      listProjectThreadIds: () => ["t1", "t2"],
    });
    projects.push({
      id: "p1",
      name: "x",
      location: { kind: "posix", path: "/x" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const removal = applyRemoteProjectCommand({ kind: "remove", projectId: "p1" }, deps);

    // Both closes start before either settles, so one slow provider cannot
    // hold the other thread's retirement behind it.
    await vi.waitFor(() => expect(started).toEqual(["t1", "t2"]));
    expect(projects).toHaveLength(1);
    for (const resolve of gates.values()) resolve({ confirmed: true });
    await removal;
    expect(projects).toHaveLength(0);
  });

  it("gives an unconfirmed retirement one retry before deleting the project", async () => {
    const attempts = new Map<string, number>();
    const closeThread = vi.fn<RemoteProjectCommandDeps["closeThread"]>(async (threadId) => {
      const count = (attempts.get(threadId) ?? 0) + 1;
      attempts.set(threadId, count);
      return { confirmed: threadId === "t2" || count > 1 };
    });
    const { deps, projects } = makeDeps({
      closeThread,
      listProjectThreadIds: () => ["t1", "t2"],
    });
    projects.push({
      id: "p1",
      name: "x",
      location: { kind: "posix", path: "/x" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await applyRemoteProjectCommand({ kind: "remove", projectId: "p1" }, deps);

    expect(attempts.get("t1")).toBe(2);
    expect(attempts.get("t2")).toBe(1);
    expect(projects).toHaveLength(0);
  });

  it("updates project settings without replacing its location or identity", async () => {
    const { deps, projects, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "Before",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand(
      {
        kind: "update",
        projectId: "p1",
        patch: {
          name: "After",
          scripts: { actions: [], setupScript: "pnpm install" },
          ghAccount: { host: "github.com", login: "octocat" },
          worktreeBaseBranch: "origin/main",
          pinnedBranches: ["release"],
          disabled: true,
        },
      },
      deps,
    );

    const updated: Project = {
      id: "p1",
      name: "After",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
      scripts: { actions: [], setupScript: "pnpm install" },
      ghAccount: { host: "github.com", login: "octocat" },
      worktreeBaseBranch: "origin/main",
      pinnedBranches: ["release"],
      disabled: true,
    };
    expect(updateProject).toEqual([[updated]]);
    expect(result).toEqual({
      kind: "complete",
      projects: [updated],
      response: { projects: [updated], project: updated },
    });
    expect(projects).toEqual([updated]);
  });

  it("clears optional project settings when the patch uses null", async () => {
    const { deps, projects, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "App",
      icon: "lucide:rocket",
      location: { kind: "posix", path: "/work/app" },
      scripts: { actions: [], setupScript: "pnpm install" },
      searchSettings: { useIgnoreFiles: false },
      mcpServers: [],
      ghAccount: { host: "github.com", login: "octocat" },
      worktreeBaseBranch: "origin/main",
      pinnedBranches: ["release"],
      pluginOverrides: { sentry: true },
      createdAt: NOW,
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand(
      {
        kind: "update",
        projectId: "p1",
        patch: {
          icon: null,
          scripts: null,
          searchSettings: null,
          mcpServers: null,
          ghAccount: null,
          worktreeBaseBranch: null,
          pinnedBranches: null,
          pluginOverrides: null,
        },
      },
      deps,
    );

    const updated: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    expect(updateProject).toStrictEqual([[updated]]);
    expect(result).toStrictEqual({
      kind: "complete",
      projects: [updated],
      response: { projects: [updated], project: updated },
    });
    expect(projects).toStrictEqual([updated]);
  });

  it("replaces project plugin switches through the patch", async () => {
    const { deps, projects, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      pluginOverrides: { sentry: true, linear: false },
      createdAt: NOW,
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand(
      { kind: "update", projectId: "p1", patch: { pluginOverrides: { linear: true } } },
      deps,
    );

    const updated: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      pluginOverrides: { linear: true },
      createdAt: NOW,
    };
    expect(updateProject).toEqual([[updated]]);
    expect(result).toEqual({
      kind: "complete",
      projects: [updated],
      response: { projects: [updated], project: updated },
    });
    expect(projects).toEqual([updated]);
  });

  it("sets the project icon through the patch", async () => {
    const { deps, projects, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand(
      { kind: "update", projectId: "p1", patch: { icon: "lucide:rocket" } },
      deps,
    );

    const updated: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      icon: "lucide:rocket",
      createdAt: NOW,
    };
    expect(updateProject).toEqual([[updated]]);
    expect(result).toEqual({
      kind: "complete",
      projects: [updated],
      response: { projects: [updated], project: updated },
    });
    expect(projects).toEqual([updated]);
  });

  it("updates an existing project icon to auto through the patch", async () => {
    const { deps, projects, updateProject } = setupProjectCommands();
    const seeded: Project = {
      id: "p1",
      name: "App",
      icon: "lucide:rocket",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    projects.push(seeded);

    const result = await applyRemoteProjectCommand(
      { kind: "update", projectId: "p1", patch: { icon: "auto" } },
      deps,
    );

    const updated: Project = {
      id: "p1",
      name: "App",
      icon: "auto",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    expect(updateProject).toEqual([[updated]]);
    expect(result).toEqual({
      kind: "complete",
      projects: [updated],
      response: { projects: [updated], project: updated },
    });
    expect(projects).toEqual([updated]);
  });

  it("rejects icon values that would escape the project folder", async () => {
    const { deps, projects, updateProject } = makeDeps();
    projects.push({
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    });

    for (const icon of [
      "file:../../etc/passwd",
      "file:..\\..\\secret.png",
      "file:/etc/passwd",
      "file://server/share/icon.png",
      "bogus:value",
    ]) {
      await expect(
        applyRemoteProjectCommand({ kind: "update", projectId: "p1", patch: { icon } }, deps),
      ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    }
    expect(updateProject).not.toHaveBeenCalled();
    expect(projects[0]?.icon).toBeUndefined();
  });

  it("preserves MCP settings when the parsed patch omits them", async () => {
    const { deps, projects, updateProject } = makeDeps();
    projects.push({
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      mcpServers: [
        {
          id: "memory-id",
          name: "memory-server",
          description: "Memory tools",
          enabled: true,
          timeoutMs: 30_000,
          transport: { type: "stdio", command: "node", args: ["server.js"], env: {} },
        },
      ],
      createdAt: NOW,
    });
    const command = remoteProjectCommandSchema.parse({
      kind: "update",
      projectId: "p1",
      patch: { name: "Renamed" },
    });
    if (command.kind !== "update") throw new Error("Expected an update command.");

    expect(command.patch).not.toHaveProperty("mcpServers");
    await applyRemoteProjectCommand(command, deps);

    expect(updateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Renamed",
        mcpServers: [expect.objectContaining({ id: "memory-id" })],
      }),
      expect.objectContaining({ id: "p1", name: "App" }),
    );
  });

  it("restores redacted MCP values echoed from the settings read, and refuses markers without a stored source", async () => {
    const { deps, projects, updateProject } = makeDeps();
    projects.push({
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      mcpServers: [
        {
          id: "memory-id",
          name: "memory-server",
          description: "Memory tools",
          enabled: true,
          timeoutMs: 30_000,
          transport: {
            type: "stdio",
            command: "node",
            args: ["--api-key=real-secret"],
            env: { API_KEY: "real-secret" },
          },
        },
      ],
      createdAt: NOW,
    });
    // A client echoing the redacted `GET /api/projects/{id}/settings` read
    // back inside a whole-list patch: marker values for the stored server,
    // plus an unrelated real edit (a new server) in the same list.
    const command = remoteProjectCommandSchema.parse({
      kind: "update",
      projectId: "p1",
      patch: {
        mcpServers: [
          {
            id: "memory-id",
            name: "memory-server",
            description: "Memory tools",
            enabled: true,
            timeoutMs: 30_000,
            transport: {
              type: "stdio",
              command: "node",
              args: ["--api-key=«redacted»"],
              env: { API_KEY: "«redacted»" },
            },
          },
          {
            id: "fresh-id",
            name: "fresh-server",
            enabled: true,
            timeoutMs: 30_000,
            transport: { type: "stdio", command: "node", args: [], env: {} },
          },
        ],
      },
    });
    if (command.kind !== "update") throw new Error("Expected an update command.");

    await applyRemoteProjectCommand(command, deps);

    expect(updateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServers: [
          expect.objectContaining({
            id: "memory-id",
            transport: {
              type: "stdio",
              command: "node",
              args: ["--api-key=real-secret"],
              env: { API_KEY: "real-secret" },
            },
          }),
          expect.objectContaining({ id: "fresh-id" }),
        ],
      }),
      expect.objectContaining({ id: "p1", name: "App" }),
    );

    // A marker with no stored source cannot define a new server's secret.
    const orphan = remoteProjectCommandSchema.parse({
      kind: "update",
      projectId: "p1",
      patch: {
        mcpServers: [
          {
            id: "unknown-id",
            name: "unknown-server",
            enabled: true,
            timeoutMs: 30_000,
            transport: { type: "stdio", command: "node", args: [], env: { TOKEN: "«redacted»" } },
          },
        ],
      },
    });
    if (orphan.kind !== "update") throw new Error("Expected an update command.");
    await expect(applyRemoteProjectCommand(orphan, deps)).rejects.toMatchObject({
      code: "mcp_redaction_without_existing_secret",
    });
  });

  it("relocates an idle project and rejects relocation while a thread is running", async () => {
    const baseProject: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    const idle = makeDeps();
    idle.projects.push(baseProject);
    await expect(
      applyRemoteProjectCommand({ kind: "relocate", projectId: "p1", path: "/srv/app" }, idle.deps),
    ).resolves.toMatchObject({
      response: { project: { location: { kind: "posix", path: "/srv/app" } } },
    });
    expect(idle.deps.relocateProjectRuntime).toHaveBeenCalledWith("p1", {
      kind: "posix",
      path: "/srv/app",
    });

    const running = makeDeps({ hasRunningProjectThread: () => true });
    running.projects.push(baseProject);
    await expect(
      applyRemoteProjectCommand(
        { kind: "relocate", projectId: "p1", path: "/srv/app" },
        running.deps,
      ),
    ).rejects.toMatchObject({ code: "project_has_running_threads", status: 409 });
  });

  it("keeps the stored folder when the host cannot re-point its runtime at the new one", async () => {
    const baseProject: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    const { deps, projects, updateProject } = makeDeps({
      relocateProjectRuntime: async () => {
        throw new Error("not a git repository");
      },
    });
    projects.push(baseProject);
    await expect(
      applyRemoteProjectCommand({ kind: "relocate", projectId: "p1", path: "/srv/app" }, deps),
    ).rejects.toThrow("not a git repository");
    expect(updateProject).not.toHaveBeenCalled();
    expect(projects).toEqual([baseProject]);
  });

  it("marks the effect boundary only once the runtime accepted the folder, right before the row write", async () => {
    const baseProject: Project = {
      id: "p1",
      name: "App",
      location: { kind: "posix", path: "/work/app" },
      createdAt: NOW,
    };
    const refusing = makeDeps({
      relocateProjectRuntime: async () => {
        throw new Error("not a git repository");
      },
    });
    refusing.projects.push(baseProject);
    const refused = vi.fn<() => void>();
    await expect(
      applyRemoteProjectCommand(
        { kind: "relocate", projectId: "p1", path: "/srv/app" },
        refusing.deps,
        { onEffectBoundary: refused },
      ),
    ).rejects.toThrow("not a git repository");
    // A definite refusal: no uncertain-effect receipt may be minted for it.
    expect(refused).not.toHaveBeenCalled();

    const accepting = makeDeps();
    accepting.projects.push(baseProject);
    const order: string[] = [];
    accepting.updateProject.mockImplementation(async (project) => {
      order.push("write");
      return project;
    });
    await applyRemoteProjectCommand(
      { kind: "relocate", projectId: "p1", path: "/srv/app" },
      accepting.deps,
      { onEffectBoundary: () => order.push("boundary") },
    );
    expect(order).toEqual(["boundary", "write"]);
  });

  it("rejects removing an unknown project", async () => {
    const { deps } = makeDeps();
    await expect(
      applyRemoteProjectCommand({ kind: "remove", projectId: "missing" }, deps),
    ).rejects.toMatchObject({ status: 404, code: "project_not_found" });
  });

  it("rejects relocating into another registered location without changing either project", async () => {
    const { deps, projects, updateProject } = makeDeps();
    const first = await applyRemoteProjectCommand({ kind: "add-existing", path: "/work/a" }, deps);
    const second = await applyRemoteProjectCommand({ kind: "add-existing", path: "/work/b" }, deps);
    await expect(
      applyRemoteProjectCommand(
        {
          kind: "relocate",
          projectId: second.response.project!.id,
          path: "/work/a/",
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: "project_location_conflict", status: 409 });
    expect(updateProject).not.toHaveBeenCalled();
    expect(projects).toEqual([first.response.project, second.response.project]);
  });

  it("removes a project's experiments before closing threads and deleting the project", async () => {
    const calls: string[] = [];
    const closeThread = vi.fn<RemoteProjectCommandDeps["closeThread"]>(async () => {
      calls.push("close-thread");
      return { confirmed: true };
    });
    const removeProjectExperiments = vi.fn<RemoteProjectCommandDeps["removeProjectExperiments"]>(
      async () => {
        calls.push("remove-experiments");
      },
    );
    const { deps, projects, deleteProject } = makeDeps({
      closeThread,
      removeProjectExperiments,
      listProjectThreadIds: () => ["t1"],
    });
    deleteProject.mockImplementation(async (id) => {
      calls.push("delete-project");
      const index = projects.findIndex((project) => project.id === id);
      if (index !== -1) projects.splice(index, 1);
    });
    projects.push({
      id: "p1",
      name: "x",
      location: { kind: "posix", path: "/x" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await expect(
      applyRemoteProjectCommand({ kind: "remove", projectId: "p1" }, deps),
    ).resolves.toMatchObject({ response: { projects: [] } });
    expect(removeProjectExperiments).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    expect(calls).toEqual(["remove-experiments", "close-thread", "delete-project"]);
  });

  it("keeps the project when experiment cleanup fails", async () => {
    const closeThread = vi.fn<RemoteProjectCommandDeps["closeThread"]>(async () => ({
      confirmed: true,
    }));
    const { deps, projects, deleteProject } = makeDeps({
      closeThread,
      removeProjectExperiments: async () => {
        throw new Error("cleanup failed");
      },
      listProjectThreadIds: () => ["t1"],
    });
    projects.push({
      id: "p1",
      name: "x",
      location: { kind: "posix", path: "/x" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await expect(
      applyRemoteProjectCommand({ kind: "remove", projectId: "p1" }, deps),
    ).rejects.toThrow("cleanup failed");
    expect(closeThread).not.toHaveBeenCalled();
    expect(deleteProject).not.toHaveBeenCalled();
    expect(projects).toHaveLength(1);
  });

  it("rejects an invalid project name", async () => {
    const { deps } = makeDeps();
    await expect(
      applyRemoteProjectCommand({ kind: "add-existing", path: "/x", name: "bad/name" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_name" });
  });

  it("rejects path-traversal segments in add-existing/create/clone", async () => {
    const { deps } = makeDeps();
    await expect(
      applyRemoteProjectCommand({ kind: "add-existing", path: "/a/b/../../etc" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    await expect(
      applyRemoteProjectCommand({ kind: "create", parentPath: "/a/../..", name: "x" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    await expect(
      applyRemoteProjectCommand(
        {
          kind: "clone",
          parentPath: "/a/../b",
          name: "r",
          source: { kind: "url", url: "https://example.com/r.git" },
        },
        deps,
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    // A clean absolute path is still allowed (the granted capability).
    const ok = await applyRemoteProjectCommand(
      { kind: "add-existing", path: "/home/me/app" },
      deps,
    );
    expect(ok.response.project?.location).toEqual({ kind: "posix", path: "/home/me/app" });
  });

  describe("clone URL transport validation", () => {
    async function clone(url: string) {
      const { deps } = makeDeps();
      return applyRemoteProjectCommand(
        { kind: "clone", parentPath: "/work", name: "r", source: { kind: "url", url } },
        deps,
      );
    }

    it("rejects the ext:: remote-helper transport (RCE via git)", async () => {
      await expect(clone("ext::sh -c 'touch /tmp/pwned'")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
    });

    it("rejects any <helper>:: transport", async () => {
      await expect(clone("fd::17")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
    });

    it("rejects the file: transport", async () => {
      await expect(clone("file:///etc/passwd")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
      await expect(clone("file:/etc/passwd")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
    });

    it("rejects a leading-dash URL (argument injection)", async () => {
      await expect(clone("--upload-pack=touch /tmp/x")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
    });

    it("rejects an unknown scheme", async () => {
      await expect(clone("gopher://example.com/x")).rejects.toMatchObject({
        status: 400,
        code: "invalid_clone_url",
      });
    });

    it("allows a valid https URL", async () => {
      const cloneRepo = vi.fn<RemoteProjectCommandDeps["cloneRepo"]>(async () => ({
        path: "/work/r",
      }));
      const { deps } = makeDeps({ cloneRepo });
      const result = await applyRemoteProjectCommand(
        {
          kind: "clone",
          parentPath: "/work",
          name: "r",
          source: { kind: "url", url: "https://github.com/owner/repo.git" },
        },
        deps,
      );
      expect(cloneRepo).toHaveBeenCalledOnce();
      expect(result.response.project?.location).toEqual({ kind: "posix", path: "/work/r" });
    });

    it("allows valid ssh and scp-style URLs", async () => {
      await expect(clone("ssh://git@github.com/owner/repo.git")).resolves.toBeDefined();
      await expect(clone("git@github.com:owner/repo.git")).resolves.toBeDefined();
    });

    it("does not validate a url for github sources (no free URL)", async () => {
      const cloneRepo = vi.fn<RemoteProjectCommandDeps["cloneRepo"]>(async () => ({
        path: "/work/r",
      }));
      const { deps } = makeDeps({ cloneRepo });
      await applyRemoteProjectCommand(
        {
          kind: "clone",
          parentPath: "/work",
          name: "r",
          source: {
            kind: "github",
            nameWithOwner: "owner/repo",
            account: { host: "github.com", login: "me" },
          },
        },
        deps,
      );
      expect(cloneRepo).toHaveBeenCalledOnce();
    });
  });

  it("rejects relative paths in add-existing/create/clone", async () => {
    const { deps } = makeDeps();
    await expect(
      applyRemoteProjectCommand({ kind: "add-existing", path: "relative/app" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    await expect(
      applyRemoteProjectCommand({ kind: "create", parentPath: "relative", name: "app" }, deps),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
    await expect(
      applyRemoteProjectCommand(
        {
          kind: "clone",
          parentPath: "relative",
          name: "r",
          source: { kind: "url", url: "https://example.com/r.git" },
        },
        deps,
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_project_path" });
  });
});
