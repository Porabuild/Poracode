// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Project } from "@/shared/contracts";
import type { RemoteServersState } from "./types";
import {
  persistedRemoteServersState,
  removeCachedProjects,
  replaceCachedProjects,
} from "./projectCache";

const project: Project = {
  id: "p1",
  name: "Remote App",
  icon: "lucide:rocket:blue",
  iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  location: { kind: "posix", path: "/srv/app", remoteServerId: "desktop-1" },
  remoteServerId: "desktop-1",
  remoteId: "remote-p1",
  workspaceId: "workspace-1",
  scripts: { setupScript: "pnpm install", actions: [] },
  mcpServers: [
    {
      id: "memory-id",
      name: "memory",
      description: "Memory tools",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "node", args: ["server.js"], env: {} },
    },
  ],
  disabled: true,
  createdAt: "2026-08-02T00:00:00.000Z",
};

describe("remote project cache", () => {
  it("persists only the fields needed to retain offline sidebar rows", () => {
    const cached = replaceCachedProjects({}, "desktop-1", [project]);

    expect(cached["desktop-1"]).toEqual([
      {
        id: "p1",
        name: "Remote App",
        icon: "lucide:rocket:blue",
        location: { kind: "posix", path: "/srv/app", remoteServerId: "desktop-1" },
        disabled: true,
        createdAt: "2026-08-02T00:00:00.000Z",
      },
    ]);
    expect(cached["desktop-1"]?.[0]).not.toHaveProperty("iconDataUrl");
    expect(replaceCachedProjects(cached, "desktop-1", [project])).toBe(cached);
  });

  it("handles pre-upgrade caches without icon and omits undefined icon across updates", () => {
    const legacyEntry: Project = {
      id: "p1",
      name: "Remote App",
      location: { kind: "posix", path: "/srv/app", remoteServerId: "desktop-1" },
      disabled: true,
      createdAt: "2026-08-02T00:00:00.000Z",
    };
    const legacyCached = { "desktop-1": [legacyEntry] };

    const { icon: _omitted, ...autoProjectBase } = project;
    expect(replaceCachedProjects(legacyCached, "desktop-1", [autoProjectBase])).toBe(legacyCached);
    expect(
      replaceCachedProjects({}, "desktop-1", [autoProjectBase])["desktop-1"]?.[0],
    ).not.toHaveProperty("icon");

    const upgraded = replaceCachedProjects(legacyCached, "desktop-1", [project]);
    expect(upgraded["desktop-1"]?.[0]?.icon).toBe("lucide:rocket:blue");

    const disabledIcon = replaceCachedProjects(upgraded, "desktop-1", [
      { ...project, icon: "none" },
    ]);
    expect(disabledIcon["desktop-1"]?.[0]?.icon).toBe("none");

    const clearedIcon = replaceCachedProjects(disabledIcon, "desktop-1", [autoProjectBase]);
    expect(clearedIcon["desktop-1"]?.[0]).not.toHaveProperty("icon");
  });

  it("removes one host without rewriting an unchanged cache", () => {
    const cached = { "desktop-1": [project] };
    expect(removeCachedProjects(cached, "missing")).toBe(cached);
    expect(removeCachedProjects(cached, "desktop-1")).toEqual({});
  });

  it("excludes live connection machinery from persisted store state", () => {
    const persisted = persistedRemoteServersState({
      servers: [],
      excludedProjectIds: {},
      projectWorkspaceIds: {},
      homeThreadWorkspaceIds: {},
      projectNameOverrides: {},
      lastKnownProjects: { "desktop-1": [project] },
      runtime: { "desktop-1": { status: "online", projects: [project], threads: [] } },
      openThread: null,
    } as unknown as RemoteServersState);

    expect(persisted).toEqual({
      servers: [],
      excludedProjectIds: {},
      projectWorkspaceIds: {},
      homeThreadWorkspaceIds: {},
      projectNameOverrides: {},
      lastKnownProjects: { "desktop-1": [project] },
    });
    expect(persisted).not.toHaveProperty("runtime");
    expect(persisted).not.toHaveProperty("openThread");
  });
});
