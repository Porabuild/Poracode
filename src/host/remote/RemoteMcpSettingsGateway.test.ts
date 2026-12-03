import { describe, expect, it, vi } from "vitest";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import type { McpServer, Project } from "@/shared/contracts";
import { remoteMcpSettingsCommandSchema } from "@/shared/remote/contract/routeSchemas";
import { redactMcpServer } from "@/host/mcpSettings";
import {
  createRemoteMcpSettingsGateway,
  type RemoteMcpSettingsGatewayDependencies,
} from "./RemoteMcpSettingsGateway";

const secretServer: McpServer = {
  id: "global-secret",
  name: "private_api",
  description: "Private API",
  enabled: true,
  timeoutMs: 30_000,
  transport: {
    type: "http",
    url: "https://example.test/mcp?token=url-secret",
    headers: { Authorization: "Bearer header-secret" },
  },
};
const projectScope = { kind: "project", projectId: "project-1" } as const;

function project(servers: McpServer[] = []): Project {
  return {
    id: "project-1",
    name: "Project",
    location: { kind: "posix", path: "/repo" },
    createdAt: "2026-08-22T00:00:00.000Z",
    mcpServers: servers,
  };
}

function harness(
  options: {
    global?: McpServer[];
    project?: McpServer[];
    beforeGlobalCommit?: () => Promise<void>;
  } = {},
) {
  let settings: SharedSettings = {
    ...defaultSharedSettings,
    mcpServers: options.global ?? [secretServer],
  };
  let storedProject = project(options.project);
  const writes: string[] = [];
  const projectsChanged = vi.fn<() => void>();
  const dependencies: RemoteMcpSettingsGatewayDependencies = {
    readSettings: () => settings,
    editGlobalServers: async (edit) => {
      await options.beforeGlobalCommit?.();
      const servers = edit(settings.mcpServers);
      writes.push("global");
      settings = { ...settings, mcpServers: servers };
    },
    readProject: (projectId) => (projectId === storedProject.id ? storedProject : undefined),
    writeProject: (next) => {
      writes.push("project");
      storedProject = next;
    },
    projectsChanged,
  };
  return {
    gateway: createRemoteMcpSettingsGateway(dependencies),
    settings: () => settings,
    project: () => storedProject,
    editProject: (servers: McpServer[]) => {
      storedProject = { ...storedProject, mcpServers: servers };
    },
    writes,
    projectsChanged,
  };
}

describe("RemoteMcpSettingsGateway", () => {
  it("redacts every credential-bearing value on reads", () => {
    const { gateway } = harness();
    const serialized = JSON.stringify(gateway.read());

    expect(serialized).not.toContain("url-secret");
    expect(serialized).not.toContain("header-secret");
    expect(serialized).toContain("«redacted»");
    expect(gateway.read().servers[0]?.transport).toMatchObject({
      type: "http",
      headers: { Authorization: "«redacted»" },
    });
  });

  it("resolves stored servers for host-owned operations without redacting them", () => {
    const { gateway } = harness();

    expect(gateway.resolveServer({ kind: "global" }, secretServer.id)).toEqual({
      server: secretServer,
    });
    expect(gateway.resolveScope({ kind: "project", projectId: "project-1" })).toEqual({
      servers: [],
      projectLocation: { kind: "posix", path: "/repo" },
    });
  });

  it("restores unchanged redaction markers while applying ordinary edits", async () => {
    const state = harness();
    const redacted = state.gateway.read().servers[0]!;

    await state.gateway.command({
      kind: "upsert",
      scope: { kind: "global" },
      server: { ...redacted, description: "Updated", enabled: false },
    });

    expect(state.settings().mcpServers[0]).toEqual({
      ...secretServer,
      description: "Updated",
      enabled: false,
    });
  });

  it("rejects redaction markers when creating a server with no stored secret", async () => {
    const state = harness({ global: [] });
    await expect(
      state.gateway.command({
        kind: "upsert",
        scope: { kind: "global" },
        server: {
          ...secretServer,
          transport: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "«redacted»" },
          },
        },
      }),
    ).rejects.toThrow("The MCP server change is invalid.");
    expect(state.settings().mcpServers).toEqual([]);
  });

  it("preserves duplicate-name refusal and canonical defaults through the shared definition writer", async () => {
    const state = harness();
    await expect(
      state.gateway.command({
        kind: "upsert",
        scope: { kind: "global" },
        server: { ...secretServer, id: "another-id", name: "PRIVATE_API" },
      }),
    ).rejects.toThrow("The MCP server change is invalid.");
    expect(state.writes).toEqual([]);
    expect(state.settings().mcpServers).toEqual([secretServer]);
    await state.gateway.command({
      kind: "upsert",
      scope: { kind: "global" },
      server: {
        ...secretServer,
        id: "another-id",
        name: "another_server",
        transport: { type: "stdio", command: "fixture", args: [], env: {} },
      },
    });
    expect(state.settings().mcpServers[1]).toMatchObject({
      id: "another-id",
      name: "another_server",
      enabled: true,
      timeoutMs: 30_000,
    });
    expect(state.settings().mcpServers[0]).toEqual(secretServer);
  });

  it.each(["edit", "delete", "create"] as const)(
    "refuses a stale project %s after a queued legacy upsert",
    async (operation) => {
      const state = harness({ project: operation === "create" ? [] : [secretServer] });
      const newer = { ...secretServer, timeoutMs: 42_000 };
      const peer = { ...secretServer, id: "peer", name: "peer" };
      const earlier = [
        state.gateway.command({ kind: "upsert", scope: projectScope, server: newer }),
        state.gateway.command({ kind: "upsert", scope: projectScope, server: peer }),
      ];
      const expected = operation === "create" ? null : redactMcpServer(secretServer);
      const desired = operation === "delete" ? null : { ...secretServer, enabled: false };
      await expect(
        state.gateway.command({
          kind: "compare-and-set-project",
          scope: projectScope,
          serverId: secretServer.id,
          expected,
          desired,
        }),
      ).rejects.toMatchObject({ status: 409, code: "mcp_project_edit_conflict" });
      await Promise.all(earlier);
      expect(state.project().mcpServers).toEqual([newer, peer]);
      expect(state.writes).toEqual(["project", "project"]);
      expect(state.projectsChanged).toHaveBeenCalledTimes(2);
    },
  );

  it("applies matching project edits, creates and removals while restoring current credentials", async () => {
    const stored: McpServer = {
      ...secretServer,
      transport: {
        type: "http",
        url: "https://EXAMPLE.test:443/mcp?token=rotated-token",
        headers: { Authorization: "Bearer rotated-secret", "X-Key": "rotated-key" },
      },
    };
    const peer = { ...secretServer, id: "peer", name: "peer" };
    const state = harness({ project: [stored, peer], global: [] });
    const publicBefore = {
      ...secretServer,
      transport: {
        type: "http",
        url: "https://example.test/mcp?token=«redacted»",
        headers: { "X-Key": "«redacted»", Authorization: "«redacted»" },
      },
    } as const;
    const publicAfter = { ...publicBefore, enabled: false };
    const mutation = {
      kind: "compare-and-set-project",
      scope: projectScope,
    } as const;
    const command = (serverId: string, expected: McpServer | null, desired: McpServer | null) =>
      state.gateway.command(
        remoteMcpSettingsCommandSchema.parse({ ...mutation, serverId, expected, desired }),
      );

    await command(stored.id, publicBefore, publicAfter);
    expect(state.project().mcpServers).toEqual([
      {
        ...stored,
        enabled: false,
        transport: { ...stored.transport, url: "https://example.test/mcp?token=rotated-token" },
      },
      peer,
    ]);
    const created = { ...secretServer, id: "created", name: "created" };
    await command(created.id, null, created);
    await command(stored.id, publicAfter, null);
    expect(state.project().mcpServers).toEqual([peer, created]);
    expect(state.settings().mcpServers).toEqual([]);
    expect(state.projectsChanged).toHaveBeenCalledTimes(3);

    await state.gateway.command({ kind: "remove", scope: projectScope, serverId: peer.id });
    expect(state.project().mcpServers).toEqual([created]);
  });

  it("rejects a global conditional scope and mismatched row ids before writing", async () => {
    const state = harness({ project: [secretServer] });
    const command = {
      kind: "compare-and-set-project",
      scope: projectScope,
      serverId: secretServer.id,
      expected: redactMcpServer(secretServer),
      desired: { ...secretServer, id: "different" },
    } as const;
    expect(
      remoteMcpSettingsCommandSchema.safeParse({ ...command, scope: { kind: "global" } }).success,
    ).toBe(false);
    await expect(state.gateway.command(command)).rejects.toMatchObject({
      status: 400,
      code: "mcp_invalid_conditional_edit",
    });
    expect(state.writes).toEqual([]);
  });

  it("moves the unredacted server destination-first and emits project state", async () => {
    const state = harness();

    const response = await state.gateway.command({
      kind: "move",
      source: { kind: "global" },
      destination: { kind: "project", projectId: "project-1" },
      serverId: secretServer.id,
    });

    expect(state.writes).toEqual(["project", "global"]);
    expect(state.project().mcpServers).toEqual([secretServer]);
    expect(state.settings().mcpServers).toEqual([]);
    expect(state.projectsChanged).toHaveBeenCalledOnce();
    expect(JSON.stringify(response)).not.toContain("header-secret");
  });

  it("finishes an interrupted move when the destination already has the same id", async () => {
    const state = harness({ project: [secretServer] });

    await state.gateway.command({
      kind: "move",
      source: { kind: "global" },
      destination: { kind: "project", projectId: "project-1" },
      serverId: secretServer.id,
    });

    expect(state.writes).toEqual(["global"]);
    expect(state.project().mcpServers).toEqual([secretServer]);
    expect(state.settings().mcpServers).toEqual([]);
  });

  it("returns the committed, redacted list after a global write", async () => {
    const commit = Promise.withResolvers<void>();
    const { gateway } = harness({ global: [], beforeGlobalCommit: () => commit.promise });
    const result = gateway.command({
      kind: "upsert",
      scope: { kind: "global" },
      server: secretServer,
    });
    expect(gateway.read().servers).toEqual([]);
    commit.resolve();
    const response = await result;
    expect(response.servers.map((server) => server.id)).toEqual([secretServer.id]);
    expect(JSON.stringify(response)).not.toContain("header-secret");
  });

  it("keeps the project source if a global destination cannot commit", async () => {
    const { gateway, project: readProject } = harness({
      global: [],
      project: [secretServer],
      beforeGlobalCommit: () => Promise.reject(new Error("Write refused")),
    });
    await expect(
      gateway.command({
        kind: "move",
        source: { kind: "project", projectId: "project-1" },
        destination: { kind: "global" },
        serverId: secretServer.id,
      }),
    ).rejects.toThrow("Write refused");
    expect(readProject().mcpServers).toEqual([secretServer]);
  });

  it("keeps an edited source and peer addition during a project-to-global move and refuses retry", async () => {
    const entered = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const state = harness({
      global: [],
      project: [secretServer],
      beforeGlobalCommit: () => {
        entered.resolve();
        return commit.promise;
      },
    });
    const command = {
      kind: "move",
      source: { kind: "project", projectId: "project-1" },
      destination: { kind: "global" },
      serverId: secretServer.id,
    } as const;
    const result = state.gateway.command(command);
    await entered.promise;
    const peer = { ...secretServer, id: "peer", name: "peer" };
    const edited = { ...secretServer, timeoutMs: 42_000 };
    state.editProject([edited, peer]);
    commit.resolve();
    await expect(result).rejects.toMatchObject({ code: "mcp_move_conflict" });
    await expect(state.gateway.command(command)).rejects.toMatchObject({
      code: "mcp_duplicate_id",
    });
    expect(state.writes).toEqual(["global"]);
    expect(state.settings().mcpServers).toEqual([secretServer]);
    expect(state.project().mcpServers).toEqual([edited, peer]);
  });

  it("moves a project server without disturbing peers added during the destination commit", async () => {
    const peer = { ...secretServer, id: "peer", name: "peer" };
    const state = harness({
      global: [],
      project: [secretServer],
      beforeGlobalCommit: async () => state.editProject([secretServer, peer]),
    });
    const response = await state.gateway.command({
      kind: "move",
      source: { kind: "project", projectId: "project-1" },
      destination: { kind: "global" },
      serverId: secretServer.id,
    });
    expect(state.settings().mcpServers).toEqual([secretServer]);
    expect(state.project().mcpServers).toEqual([peer]);
    expect(response.servers[0]?.transport).toMatchObject({
      headers: { Authorization: "«redacted»" },
    });
  });
});
