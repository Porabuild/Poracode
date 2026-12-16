import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectLocation, Thread } from "@/shared/contracts";
import { dbGetProjects, dbGetThreads } from "@/host/db";
import { testThread } from "@/host/db/runtimeItems.testFixtures";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { authorizeProjectProcedurePayload } from "./projectProcedureAuthorization";

const getThreads = dbGetThreads as unknown as () => Thread[];

vi.mock("@/host/db", () => ({
  dbGetProjects: vi.fn<typeof dbGetProjects>(),
  dbGetThreads: vi.fn<typeof dbGetThreads>(),
}));

vi.mock("@/host/db/asyncReads", () => ({
  readDatabaseAsync: async () => ({ projects: dbGetProjects(), worktrees: getThreads() }),
}));
const root: ProjectLocation = { kind: "posix", path: "/repo" };
function register(location: ProjectLocation = root): void {
  vi.mocked(dbGetProjects).mockReturnValue([
    { id: "project-1", name: "Repo", createdAt: "2026-01-01", location } satisfies Project,
  ]);
}

describe("project procedure authorization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    register();
    vi.mocked(getThreads).mockReturnValue([]);
  });

  it.each(["readProjectFile", "writeProjectFile", "getGitStatus", "scanSkills"] as const)(
    "refuses an unregistered root for %s",
    async (procedure) => {
      await expect(
        authorizeProjectProcedurePayload(procedure, {
          projectLocation: { kind: "posix", path: "/private" },
        }),
      ).rejects.toThrow(
        expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
      );
    },
  );

  it("normalizes dot segments and dispatches only the stored location", async () => {
    const payload = { projectLocation: { kind: "posix", path: "/repo/src/.." } };
    await authorizeProjectProcedurePayload("readProjectFile", payload);
    expect(payload.projectLocation).toEqual(root);
    await expect(
      authorizeProjectProcedurePayload("readProjectFile", {
        projectLocation: { kind: "posix", path: "/repo/../private" },
      }),
    ).rejects.toThrow("Project location is not registered");
  });

  it("accepts durable worktrees", async () => {
    vi.mocked(getThreads).mockReturnValue([{ ...testThread(), worktreePath: "/worktrees/one" }]);
    const payload = { worktreeLocation: { kind: "posix", path: "/worktrees/one/" } };
    await authorizeProjectProcedurePayload("gitAbortMerge", payload);
    expect(payload.worktreeLocation).toEqual({ kind: "posix", path: "/worktrees/one" });
  });

  it("refuses an unregistered worktreeLocation for gitAbortMerge", async () => {
    const payload: { worktreeLocation: ProjectLocation } = {
      worktreeLocation: { kind: "posix", path: "/worktrees/ghost" },
    };
    await expect(authorizeProjectProcedurePayload("gitAbortMerge", payload)).rejects.toThrow(
      expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
    );
    expect(payload.worktreeLocation).toEqual({ kind: "posix", path: "/worktrees/ghost" });
  });

  it("binds project/canonical location independently of shared-worktree thread order and equivalent path spelling", async () => {
    const a = { ...testThread(), id: "a", worktreePath: "/worktrees/one" };
    const c = { ...a, id: "c", worktreePath: "/worktrees/one/./" };
    const owner = async () =>
      (
        await authorizeProjectProcedurePayload("readProjectFile", {
          projectLocation: { kind: "posix", path: "/worktrees/one" },
        })
      )?.projectLocation;
    vi.mocked(getThreads).mockReturnValue([a]);
    const original = await owner();
    expect(original).toBeDefined();
    for (const threads of [[c, a], [a, c], [c]]) {
      vi.mocked(getThreads).mockReturnValue(threads);
      expect(await owner()).toBe(original);
    }
    vi.mocked(getThreads).mockReturnValue([]);
    await expect(owner()).rejects.toThrow("Project location is not registered");
  });

  it("replaces forged WSL UNC and distro values with stored identity", async () => {
    const location: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/user/repo",
      uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\user\\repo",
    };
    register(location);
    const payload = { projectLocation: { ...location, distro: "ubuntu", uncPath: "C:\\private" } };
    await authorizeProjectProcedurePayload("readProjectFile", payload);
    expect(payload.projectLocation).toEqual(location);
  });

  it("binds the stored WSL UNC root while preserving canonical equivalent UNC spelling", async () => {
    // Public-helper policy proof only; this does not exercise Windows or WSL I/O.
    const location: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/home/user/repo",
      uncPath: String.raw`\\wsl.localhost\Ubuntu\home\user\repo`,
    };
    const owner = async () =>
      (
        await authorizeProjectProcedurePayload("readProjectFile", {
          projectLocation: { ...location },
        })
      )?.projectLocation;
    register(location);
    const original = await owner();
    expect(original).toBeDefined();
    register({ ...location, uncPath: `${location.uncPath.toUpperCase()}\\` });
    expect(await owner()).toBe(original);
    // Distro and Linux path stay the same; only the trusted host route changes.
    register({ ...location, uncPath: String.raw`\\wsl.localhost\Ubuntu\other\repo` });
    const changed = await owner();
    expect(changed).toBeDefined();
    expect(changed).not.toBe(original);
  });

  it("refuses an unregistered location for workflowGetRun", async () => {
    await expect(
      authorizeProjectProcedurePayload("workflowGetRun", {
        location: { kind: "posix", path: "/elsewhere" },
      }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
    );
  });

  it("preserves broad management and optional global procedures", async () => {
    await authorizeProjectProcedurePayload("readAbsoluteFile", {
      projectLocation: { kind: "posix", path: "/private" },
    });
    await authorizeProjectProcedurePayload("scanSkills", {});
    expect(dbGetProjects).not.toHaveBeenCalled();
  });

  it("does not turn the synthetic Home runtime into viewer filesystem authority", async () => {
    vi.mocked(dbGetProjects).mockReturnValue([
      { id: HOME_PROJECT_ID, name: "Home", createdAt: "2026-01-01", location: root },
    ]);
    await expect(
      authorizeProjectProcedurePayload("readProjectFile", { projectLocation: root }),
    ).rejects.toThrow("Project location is not registered");
    await expect(
      authorizeProjectProcedurePayload("getGitFileContent", { projectLocation: root }),
    ).rejects.toThrow("Project location is not registered");
    await authorizeProjectProcedurePayload("startThread", { projectLocation: root });
    await authorizeProjectProcedurePayload("workflowGetRun", { location: root });
    await authorizeProjectProcedurePayload(
      "readProjectFile",
      { projectLocation: root },
      () => true,
    );
  });

  it("enforces project-management scope on local plugin catalogs and registered roots on remote plugin artwork", async () => {
    await expect(
      authorizeProjectProcedurePayload("pluginCatalog", {
        action: "add",
        source: { type: "local", path: "/private/marketplace" },
      }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "plugin_catalog_local_source_forbidden", status: 403 }),
    );

    await authorizeProjectProcedurePayload(
      "pluginCatalog",
      { action: "add", source: { type: "local", path: "/private/marketplace" } },
      () => true,
    );
    await authorizeProjectProcedurePayload("pluginCatalog", {
      action: "add",
      source: { type: "git", url: "https://example.com/marketplace.git" },
    });

    await expect(
      authorizeProjectProcedurePayload("pluginCatalog", {
        action: "artwork",
        version: 1,
        target: { type: "plugin", pluginName: "demo", projectFsPath: "/private" },
      }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
    );

    const registeredArtwork = {
      action: "artwork",
      version: 1,
      target: { type: "plugin", pluginName: "demo", projectFsPath: "/repo/src/.." },
    };
    await authorizeProjectProcedurePayload("pluginCatalog", registeredArtwork);
    expect(registeredArtwork.target.projectFsPath).toBe("/repo");

    await authorizeProjectProcedurePayload(
      "pluginCatalog",
      {
        action: "artwork",
        version: 1,
        target: { type: "plugin", pluginName: "demo", projectFsPath: "/private" },
      },
      () => true,
    );

    await expect(
      authorizeProjectProcedurePayload("listPlugins", {
        projectLocation: { kind: "posix", path: "/private" },
      }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
    );
    await expect(
      authorizeProjectProcedurePayload("refreshPlugins", {
        projectLocation: { kind: "posix", path: "/private" },
      }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "project_location_not_registered", status: 403 }),
    );
    await authorizeProjectProcedurePayload("listPlugins", {});
    await authorizeProjectProcedurePayload("refreshPlugins", { projectLocation: root });
  });

  it("fails closed when the registry cannot be read", async () => {
    vi.mocked(dbGetProjects).mockImplementation(() => {
      throw new Error("database unavailable");
    });
    await expect(
      authorizeProjectProcedurePayload("readProjectFile", { projectLocation: root }),
    ).rejects.toThrow(
      expect.objectContaining({ code: "project_registry_unavailable", status: 503 }),
    );
  });
});
