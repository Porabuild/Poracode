import { UnconfirmedDatabaseWrite } from "@/host/db/unconfirmedDatabaseWrite";
// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCapabilitySchema, loadedPluginSchema, threadConfigSchema } from "@/shared/contracts";
import type { Project, RemoteThreadCommand, StartThreadPayload, Thread } from "@/shared/contracts";
import { defaultSharedSettings } from "@/shared/settings";
import { ThreadLaunchFailedRefusalError } from "@/shared/threadLaunchRefusal";
import type { AppThreadLauncherDeps, CreateAppThreadRequest } from "./appThreadLauncher";
import { createAppThread } from "./appThreadLauncher";

const project: Project = {
  id: "p1",
  name: "Alpha",
  location: { kind: "posix", path: "/work/alpha" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const binding = {
  version: 1 as const,
  kind: "family-member" as const,
  owner: { agentKind: "vendor:profile", presentationMode: "gui" as const },
  model: "member-1",
  inertValues: { effort: "" },
};

const fullSelectionRequest: CreateAppThreadRequest = {
  projectId: project.id,
  prompt: "Fix the failing check.",
  agentKind: "vendor:profile",
  model: "member-1",
  effort: "",
  fast: false,
  thinking: false,
  contextSize: "32k",
  selectionBinding: binding,
  title: "Fix PR",
};

function setup(overrides: Partial<AppThreadLauncherDeps> = {}): {
  deps: AppThreadLauncherDeps;
  threads: Map<string, Thread>;
  commands: RemoteThreadCommand[];
  startPayloads: StartThreadPayload[];
  events: string[];
} {
  const events: string[] = [];
  const threads = new Map<string, Thread>();
  const commands: RemoteThreadCommand[] = [];
  const startPayloads: StartThreadPayload[] = [];
  const deps: AppThreadLauncherDeps = {
    startThread: async (payload) => {
      events.push("startThread");
      startPayloads.push(payload);
    },
    getAgentStatuses: async () => ({ fromCache: true, windows: [], wsl: [] }),
    getPlugins: async () => [],
    listWorktrees: async () => [],
    addWorktree: async ({ branch }) => {
      events.push("addWorktree");
      return { path: `/work/alpha/.worktrees/${branch}` };
    },
    removeWorktree: async ({ path }) => {
      events.push(`removeWorktree:${path}`);
    },
    sendThreadCommand: (command) => {
      commands.push(command);
      return true;
    },
    ensureHomeProject: () => {
      events.push("ensureHomeProject");
      return project;
    },
    getProject: (projectId) => (projectId === project.id ? project : null),
    getSharedSettings: () => defaultSharedSettings,
    upsertThread: (thread) => {
      events.push("upsertThread");
      threads.set(thread.id, thread);
    },
    deleteThread: (threadId) => {
      events.push("deleteThread");
      threads.delete(threadId);
    },
    threadExists: () => false,
    ...overrides,
  };
  return { deps, threads, commands, startPayloads, events };
}

describe("createAppThread execution scope fields", () => {
  const wsl: Project = {
    ...project,
    location: {
      kind: "wsl",
      distro: "Ubuntu",
      linuxPath: "/work/alpha",
      uncPath: "\\\\wsl$\\Ubuntu\\work\\alpha",
    },
  };
  const remote: Project = {
    ...project,
    remoteServerId: "host-a",
    location: { kind: "posix", path: "/work/alpha", remoteServerId: "host-a" },
  };
  const cases: Array<{ name: string; before: Project; after: Project }> = [
    {
      name: "WSL UNC",
      before: wsl,
      after: {
        ...wsl,
        location: {
          ...wsl.location,
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/work/alpha",
          uncPath: "\\\\other\\alpha",
        },
      },
    },
    {
      name: "location remote tag hidden by the project remote tag",
      before: remote,
      after: { ...remote, location: { ...remote.location, remoteServerId: "host-b" } },
    },
    { name: "project remote tag", before: remote, after: { ...remote, remoteServerId: "host-b" } },
    {
      name: "normalized Windows spelling",
      before: { ...project, location: { kind: "windows", path: "C:\\Alpha" } },
      after: { ...project, location: { kind: "windows", path: "C:\\ALPHA" } },
    },
  ];

  it.each(cases)(
    "refuses a changed $name after permission resolution",
    async ({ before, after }) => {
      const entered = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      let current = before;
      const { deps, events, threads, commands } = setup({
        getProject: () => current,
        getAgentStatuses: async () => {
          entered.resolve();
          await held.promise;
          return { fromCache: false, windows: [], wsl: [] };
        },
      });
      const launch = createAppThread(deps, fullSelectionRequest);
      await entered.promise;
      current = after;
      held.resolve();
      await expect(launch).rejects.toThrow("moved or was removed");
      expect(events).toEqual([]);
      expect(threads.size).toBe(0);
      expect(commands).toEqual([]);
    },
  );
});

describe("createAppThread selection carriage", () => {
  it("carries the complete selection into the thread row and launch payload", async () => {
    const { deps, threads, startPayloads } = setup();

    const result = await createAppThread(deps, fullSelectionRequest);

    const thread = threads.get(result.threadId);
    expect(thread?.config).toEqual({
      model: "member-1",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "32k",
      selectionBinding: binding,
    });
    expect(thread?.agentKind).toBe("vendor:profile");
    expect(startPayloads[0]?.config).toEqual(thread?.config);
    expect(startPayloads[0]?.presentationMode).toBe("gui");
  });

  it("keeps omitted selection carriers absent while empty and false values stay exact", async () => {
    const bare = setup();
    const bareResult = await createAppThread(bare.deps, {
      projectId: project.id,
      prompt: "Fix it.",
      agentKind: "codex",
      model: "m-1",
      title: "T",
    });
    const bareConfig = bare.threads.get(bareResult.threadId)?.config;
    expect(bareConfig).toEqual({ model: "m-1" });
    for (const axis of ["effort", "fast", "thinking", "contextSize", "selectionBinding"] as const) {
      expect(axis in bareConfig!).toBe(false);
    }

    const exact = setup();
    const exactResult = await createAppThread(exact.deps, {
      projectId: project.id,
      prompt: "Fix it.",
      agentKind: "codex",
      model: "m-1",
      effort: "",
      fast: false,
      title: "T",
    });
    const exactConfig = exact.threads.get(exactResult.threadId)?.config;
    expect(exactConfig?.effort).toBe("");
    expect(exactConfig?.fast).toBe(false);
    expect("effort" in exactConfig!).toBe(true);
    expect("fast" in exactConfig!).toBe(true);
    expect("thinking" in exactConfig!).toBe(false);
  });
});

describe("createAppThread new-thread MCP defaults", () => {
  it("allows a bundled tool plugin installed without a persisted settings entry", async () => {
    const plugin = loadedPluginSchema.parse({
      name: "browser-tools",
      source: "bundled",
      root: "/plugins/browser",
      manifest: {
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "browser-tools",
        version: "1.0.0",
      },
      poracode: { builtInMcpServerIds: ["browser"] },
      skills: [],
      mcpServers: [],
      diagnostics: [],
    });
    const { deps, threads } = setup({ getPlugins: async () => [plugin] });
    const { threadId } = await createAppThread(deps, {
      ...fullSelectionRequest,
      plugins: { "browser-tools": false },
    });
    expect(threads.get(threadId)?.config.pluginOverrides).toEqual({ "browser-tools": false });
    expect(defaultSharedSettings.installedPlugins).toEqual({});
  });
  it("applies explicit choices and sends file and image attachments through the normal segment path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "thread-attachments-"));
    try {
      const image = join(directory, "image.png");
      const file = join(directory, "notes.txt");
      await writeFile(image, new Uint8Array([137, 80, 78, 71]));
      await writeFile(file, "Notes");
      const settings = {
        ...defaultSharedSettings,
        enabledMcpServers: { crossagents: true },
        installedPlugins: {
          github: {
            version: "1.0.0",
            enabled: false,
            disabledSkillIds: [],
            disabledMcpServerNames: [],
          },
        },
        mcpServers: [
          {
            id: "custom",
            name: "custom",
            description: "",
            enabled: false,
            timeoutMs: 30000,
            transport: { type: "http" as const, url: "https://example.test/mcp", headers: {} },
          },
        ],
      };
      const { deps, threads, commands, startPayloads } = setup({
        getSharedSettings: () => settings,
        getPlugins: async () => [
          loadedPluginSchema.parse({
            name: "github",
            source: "user",
            root: directory,
            manifest: {
              $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
              name: "github",
              version: "1.0.0",
            },
            poracode: {},
            skills: [],
            mcpServers: [],
            diagnostics: [],
          }),
        ],
        getAgentStatuses: async () => ({
          fromCache: true,
          windows: [
            {
              kind: fullSelectionRequest.agentKind,
              label: "Fixture",
              installed: true,
              authState: "unknown",
              capabilities: agentCapabilitySchema.parse({}),
            },
          ],
          wsl: [],
        }),
      });
      const { threadId } = await createAppThread(deps, {
        ...fullSelectionRequest,
        browserMcp: true,
        crossagentMcp: false,
        chromeMcp: true,
        computerUse: true,
        mcpServers: { custom: true },
        plugins: { github: true },
        attachments: [{ path: image }, { path: file }],
      });
      const config = threads.get(threadId)!.config;
      expect(config).toMatchObject({
        browserMcp: true,
        chromeMcp: true,
        computerUse: true,
        mcpServerOverrides: { custom: true },
        pluginOverrides: { github: true },
      });
      expect(config.crossagentMcp).toBe(false);
      expect(startPayloads[0]?.mcpServers?.[0]?.id).toBe("custom");
      const segments = [
        { kind: "attachment", path: image, mimeType: "image/png" },
        { kind: "attachment", path: file, mimeType: "text/plain" },
        { kind: "text", content: fullSelectionRequest.prompt },
      ];
      expect(startPayloads[0]?.segments).toEqual(segments);
      expect(commands[0]).toMatchObject({ kind: "start", segments, config });
      expect(settings.enabledMcpServers).toEqual({ crossagents: true });
      expect(settings.installedPlugins.github.enabled).toBe(false);
      expect(settings.mcpServers[0]?.enabled).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses unknown tool ids and invalid attachments before persistence or launch", async () => {
    for (const controls of [
      { mcpServers: { unknown: true } },
      { plugins: { unknown: true } },
      { attachments: [{ path: "relative.png" }] },
    ]) {
      const { deps, events } = setup();
      await expect(createAppThread(deps, { ...fullSelectionRequest, ...controls })).rejects.toThrow(
        /Unknown MCP server|Plugin is not installed|Attachment must/,
      );
      expect(events).toEqual([]);
    }
  });

  it.each([true, false])(
    "persists and launches composer defaults with a connected UI: %s",
    async (connected) => {
      const settings = {
        ...defaultSharedSettings,
        enabledMcpServers: {
          browser: true,
          crossagents: true,
          chrome: false,
          "computer-use": true,
        },
        mcpServers: [
          {
            id: "custom",
            name: "custom",
            description: "",
            enabled: true,
            timeoutMs: 30000,
            transport: { type: "http" as const, url: "https://example.test/mcp", headers: {} },
          },
        ],
      };
      const { deps, threads, commands, startPayloads } = setup({
        getSharedSettings: () => settings,
        getAgentStatuses: async () => ({
          fromCache: true,
          windows: [
            {
              kind: fullSelectionRequest.agentKind,
              label: "Fixture agent",
              installed: true,
              authState: "unknown",
              capabilities: agentCapabilitySchema.parse({}),
            },
          ],
          wsl: [],
        }),
        sendThreadCommand: (command) => {
          commands.push(command);
          return connected;
        },
      });

      const { threadId } = await createAppThread(deps, fullSelectionRequest);
      const config = threads.get(threadId)!.config;
      expect(config).toMatchObject({ browserMcp: true, crossagentMcp: true, computerUse: true });
      expect(config).not.toHaveProperty("chromeMcp");
      expect(startPayloads[0]?.config).toEqual(config);
      expect(startPayloads[0]?.mcpServers).toEqual(settings.mcpServers);
      expect(commands[0]).toMatchObject({
        kind: "start",
        config,
        launchRuntime: false,
        focus: false,
      });
      // Existing persisted threads retain their opt-ins; defaults apply only to new rows.
      expect(threadConfigSchema.parse({ model: "old-model", browserMcp: false })).toEqual({
        model: "old-model",
        browserMcp: false,
      });
    },
  );
});

describe("createAppThread launch admission", () => {
  it("invokes the gate before effects and after the worktree, permission, and title awaits", async () => {
    const { deps, events } = setup();
    const gate = () => events.push("admit");

    await createAppThread(
      deps,
      // A slash-command prompt forces the awaited title lookup; a worktree
      // request forces the awaited worktree creation.
      (() => {
        const { title: _omitted, ...withoutTitle } = fullSelectionRequest;
        return { ...withoutTitle, prompt: "/goal ship it", worktree: {} };
      })(),
      { admitLaunch: gate },
    );

    expect(events).toEqual([
      "admit",
      "addWorktree",
      "admit",
      "admit",
      "admit",
      "upsertThread",
      "admit",
      "startThread",
    ]);
  });

  it("refuses before any effect when the gate throws at entry", async () => {
    const { deps, threads, commands, events } = setup();

    await expect(
      createAppThread(deps, fullSelectionRequest, {
        admitLaunch: () => {
          throw new Error("refused");
        },
      }),
    ).rejects.toThrow("refused");

    expect(events).toEqual([]);
    expect(threads.size).toBe(0);
    expect(commands).toEqual([]);
  });

  it("rolls the created worktree back when the gate refuses after it", async () => {
    const { deps, threads, commands, events } = setup();
    let calls = 0;

    await expect(
      createAppThread(
        deps,
        { ...fullSelectionRequest, worktree: { branch: "pr-42" } },
        {
          admitLaunch: () => {
            calls += 1;
            if (calls > 1) throw new Error("refused-after-worktree");
          },
        },
      ),
    ).rejects.toThrow("refused-after-worktree");

    // The gate ran at entry and again after the awaited worktree creation,
    // where the refusal triggers the rollback of the created checkout.
    expect(calls).toBe(2);
    expect(events).toEqual(["addWorktree", "removeWorktree:/work/alpha/.worktrees/pr-42"]);
    expect(threads.size).toBe(0);
    expect(commands).toEqual([]);
  });

  it("rolls back after the supervisor confirms the launch failed before effects", async () => {
    const { deps, threads, commands, events } = setup({
      startThread: async () => {
        events.push("startThread");
        throw new ThreadLaunchFailedRefusalError("supervisor down");
      },
    });

    await expect(
      createAppThread(deps, { ...fullSelectionRequest, worktree: { branch: "pr-42" } }),
    ).rejects.toThrow("supervisor down");

    expect(events).toEqual([
      "addWorktree",
      "upsertThread",
      "startThread",
      "deleteThread",
      "removeWorktree:/work/alpha/.worktrees/pr-42",
    ]);
    expect(threads.size).toBe(0);
    expect(commands.map((command) => command.kind)).toEqual(["start", "delete"]);
  });

  it("retains the checkout if the native insert reply is lost before launch", async () => {
    const onUncertainLaunch = vi.fn<(id: string) => void>();
    const { deps, commands, events } = setup({
      onUncertainLaunch,
      upsertThread: async () => {
        throw new UnconfirmedDatabaseWrite(new Error("lost receipt"));
      },
    });
    await expect(
      createAppThread(deps, { ...fullSelectionRequest, worktree: { branch: "pr-42" } }),
    ).rejects.toBeInstanceOf(UnconfirmedDatabaseWrite);
    expect(onUncertainLaunch).toHaveBeenCalledOnce();
    expect(events).toEqual(["addWorktree"]);
    expect(commands).toEqual([]);
  });

  it("preserves and publishes the thread and checkout when launch acknowledgement is lost", async () => {
    const onUncertainLaunch = vi.fn<(threadId: string) => void>();
    const { deps, threads, commands, events } = setup({
      onUncertainLaunch,
      startThread: async () => {
        events.push("startThread");
        throw new Error("Supervisor response timed out");
      },
    });

    await expect(
      createAppThread(deps, { ...fullSelectionRequest, worktree: { branch: "pr-42" } }),
    ).rejects.toThrow(/Launch outcome is uncertain.*Check get_thread/u);
    const [thread] = threads.values();
    expect(thread?.worktreePath).toBe("/work/alpha/.worktrees/pr-42");
    expect(onUncertainLaunch).toHaveBeenCalledExactlyOnceWith(thread?.id);
    expect(events).toEqual(["addWorktree", "upsertThread", "startThread"]);
    expect(commands.map((command) => command.kind)).toEqual(["start"]);
  });

  it("keeps a pre-existing row when the start fails", async () => {
    const { deps, threads, commands } = setup({
      threadExists: () => true,
      startThread: async () => {
        throw new Error("supervisor down");
      },
    });

    await expect(createAppThread(deps, fullSelectionRequest)).rejects.toThrow("supervisor down");

    // A pre-existing row is never deleted by the rollback.
    expect(threads.size).toBe(1);
    expect(commands.map((command) => command.kind)).toEqual(["start"]);
  });

  it("launches existing callers unchanged without admission options", async () => {
    const { deps, events } = setup();

    await createAppThread(deps, {
      projectId: project.id,
      prompt: "Fix it.",
      agentKind: "codex",
      model: "m-1",
      title: "T",
    });

    expect(events).toEqual(["upsertThread", "startThread"]);
  });
});

describe("createAppThread entry selection validation", () => {
  const invalidSelections: Array<[string, Record<string, unknown>]> = [
    ["empty model", { model: "" }],
    ["non-string model", { model: 42 }],
    ["mistyped effort", { effort: 3 }],
    ["mistyped fast", { fast: "yes" }],
    ["mistyped thinking", { thinking: 1 }],
    ["mistyped contextSize", { contextSize: 7 }],
    ["future binding version", { selectionBinding: { ...binding, version: 200 } }],
    ["unknown binding key", { selectionBinding: { ...binding, temperature: 1 } }],
    ["empty binding record", { selectionBinding: { version: 1, kind: "family-member" } }],
  ];

  it.each(invalidSelections)(
    "refuses %s before any effect, with or without admission options",
    async (_name, override) => {
      const withGate = setup();
      await expect(
        createAppThread(withGate.deps, {
          ...fullSelectionRequest,
          ...override,
        } as unknown as CreateAppThreadRequest),
      ).rejects.toThrow("unsupported selection data");
      expect(withGate.events).toEqual([]);
      expect(withGate.threads.size).toBe(0);
      expect(withGate.commands).toEqual([]);

      const withoutGate = setup();
      await expect(
        createAppThread(withoutGate.deps, {
          ...fullSelectionRequest,
          ...override,
        } as unknown as CreateAppThreadRequest),
      ).rejects.toThrow("unsupported selection data");
      expect(withoutGate.events).toEqual([]);
      expect(withoutGate.threads.size).toBe(0);
    },
  );

  it("keeps own empty and false carriers exact on the validated launch", async () => {
    const { deps, threads, startPayloads } = setup();

    const result = await createAppThread(deps, fullSelectionRequest);

    const config = threads.get(result.threadId)?.config;
    expect(config?.effort).toBe("");
    expect(config?.fast).toBe(false);
    expect(config?.thinking).toBe(false);
    expect(config?.contextSize).toBe("32k");
    expect(config?.selectionBinding).toEqual(binding);
    expect(startPayloads[0]?.config).toEqual(config);
  });
});

describe("createAppThread project scope", () => {
  const movedProject: Project = {
    ...project,
    location: { kind: "posix", path: "/work/alpha-moved" },
  };

  it("refuses with a rollback when the project relocates across a held permission await", async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let relocated = false;
    const { deps, threads, commands, events } = setup({
      getProject: (projectId) => {
        if (projectId !== project.id) return null;
        return relocated ? movedProject : project;
      },
      getAgentStatuses: async () => {
        entered.resolve();
        await held.promise;
        return { fromCache: true, windows: [], wsl: [] };
      },
    });

    const launching = createAppThread(deps, { ...fullSelectionRequest, worktree: {} });
    await entered.promise;
    relocated = true;
    held.resolve();
    await expect(launching).rejects.toThrow("moved or was removed");

    // The created checkout is rolled back and nothing was persisted or spawned.
    expect(events).toEqual([
      "addWorktree",
      expect.stringContaining("removeWorktree:/work/alpha/.worktrees/"),
    ]);
    expect(threads.size).toBe(0);
    expect(commands).toEqual([]);
  });

  it("refuses before persistence when the project relocates across a held title await", async () => {
    const held = Promise.withResolvers<void>();
    let statusCalls = 0;
    let relocated = false;
    const { deps, threads, commands, events } = setup({
      getProject: (projectId) => {
        if (projectId !== project.id) return null;
        return relocated ? movedProject : project;
      },
      getAgentStatuses: async () => {
        statusCalls += 1;
        // First call: the permission seam resolves; second call: the title
        // lookup is held so the relocation lands between it and persistence.
        if (statusCalls === 1) return { fromCache: true, windows: [], wsl: [] };
        await held.promise;
        return { fromCache: true, windows: [], wsl: [] };
      },
    });
    const { title: _omitted, ...withoutTitle } = fullSelectionRequest;

    const launching = createAppThread(deps, {
      ...withoutTitle,
      prompt: "/goal ship it",
    });
    await vi.waitFor(() => expect(statusCalls).toBe(2));
    relocated = true;
    held.resolve();
    await expect(launching).rejects.toThrow("moved or was removed");

    // The post-title scope check fired before the row was persisted.
    expect(events).not.toContain("upsertThread");
    expect(threads.size).toBe(0);
    expect(commands).toEqual([]);
  });
});

describe("new-thread checkout and composer parity", () => {
  it("uses the composer fallback for a terminal-only provider and preserves legacy launch mode", async () => {
    const { deps, startPayloads } = setup({
      getAgentStatuses: async () => ({
        fromCache: true,
        wsl: [],
        windows: [
          {
            kind: fullSelectionRequest.agentKind,
            label: "Fixture agent",
            installed: true,
            authState: "unknown",
            capabilities: agentCapabilitySchema.parse({
              presentationModes: ["terminal"],
              presentationMode: "terminal",
            }),
          },
        ],
      }),
    });
    await createAppThread(deps, {
      ...fullSelectionRequest,
      config: { model: fullSelectionRequest.model },
    });
    await createAppThread(deps, fullSelectionRequest);
    expect(startPayloads.map(({ presentationMode }) => presentationMode)).toEqual([
      "terminal",
      "gui",
    ]);
  });

  it("uses the registered path and terminal settings when opening an existing worktree", async () => {
    const addWorktree = vi.fn<AppThreadLauncherDeps["addWorktree"]>();
    const prepareWorktree = vi.fn<NonNullable<AppThreadLauncherDeps["prepareWorktree"]>>();
    const path = "/work/alpha/.worktrees/feature";
    const listWorktrees = vi.fn<AppThreadLauncherDeps["listWorktrees"]>(async () => [
      { path, branch: "feature", commit: "abc", isMain: false },
    ]);
    const { deps, threads, commands, startPayloads } = setup({
      addWorktree,
      prepareWorktree,
      listWorktrees,
    });
    const config = { model: "member-1", thinking: false, fast: true, mode: "plan" as const };
    const request = {
      ...fullSelectionRequest,
      config,
      presentationMode: "terminal" as const,
      initialSize: { cols: 122, rows: 37 },
      existingWorktreePath: path,
    };

    await expect(
      createAppThread(deps, { ...request, expectedWorktreeBranch: "stale" }),
    ).rejects.toThrow("not registered");
    expect(threads.size).toBe(0);
    const result = await createAppThread(deps, { ...request, expectedWorktreeBranch: "feature" });
    expect(result).toMatchObject({ worktreePath: path, branch: "feature" });
    expect(startPayloads[0]).toMatchObject({
      presentationMode: "terminal",
      initialSize: request.initialSize,
      config,
      projectLocation: { kind: "posix", path },
    });
    expect(threads.get(result.threadId)).toMatchObject({
      presentationMode: "terminal",
      worktreePath: path,
      config,
    });
    expect(commands[0]).toMatchObject({
      kind: "start",
      presentationMode: "terminal",
      worktreePath: path,
    });
    expect(addWorktree).not.toHaveBeenCalled();
    expect(prepareWorktree).not.toHaveBeenCalled();
  });

  it("copies changes and ignored patterns into a new branch, then runs the host setup once", async () => {
    const path = "/work/alpha/.worktrees/feature";
    const current = { ...project, scripts: { worktreeCopyPatterns: [".env.local"], actions: [] } };
    const addWorktree = vi.fn<AppThreadLauncherDeps["addWorktree"]>(async () => ({
      path,
      changesTransferred: false,
    }));
    const prepareWorktree = vi.fn<NonNullable<AppThreadLauncherDeps["prepareWorktree"]>>(
      async () => undefined,
    );
    const { deps } = setup({ getProject: () => current, addWorktree, prepareWorktree });
    const result = await createAppThread(deps, {
      ...fullSelectionRequest,
      worktree: {
        branch: "feature",
        startPoint: "origin/main",
        createBranch: true,
        transferUncommitted: true,
      },
    });

    expect(result).toMatchObject({ worktreePath: path, changesTransferred: false });
    expect(addWorktree).toHaveBeenCalledExactlyOnceWith({
      projectLocation: current.location,
      branch: "feature",
      startPoint: "origin/main",
      createBranch: true,
      transferUncommitted: true,
      keepChangesInSource: true,
      copyIgnoredPatterns: [".env.local"],
    });
    expect(prepareWorktree).toHaveBeenCalledExactlyOnceWith(current.id, path, result.threadId);
  });

  it("keeps a pre-existing branch when rolling back its newly linked checkout", async () => {
    const removeWorktree = vi.fn<AppThreadLauncherDeps["removeWorktree"]>(async () => undefined);
    const { deps } = setup({
      removeWorktree,
      startThread: async () => {
        throw new ThreadLaunchFailedRefusalError("launch failed");
      },
    });
    await expect(
      createAppThread(deps, {
        ...fullSelectionRequest,
        worktree: { branch: "existing", createBranch: false },
      }),
    ).rejects.toThrow("launch failed");
    expect(removeWorktree).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deleteBranch: false }),
    );
  });

  it("seeds Trusted defaults for partial request.config without overwriting explicit permission choices", async () => {
    const capabilities = agentCapabilitySchema.parse({
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Trusted" },
      ],
      sandboxModes: [
        { id: "workspace-write", label: "Workspace" },
        { id: "danger-full-access", label: "Full Access" },
      ],
      defaultApprovalPolicy: "never",
      defaultSandboxMode: "danger-full-access",
    });
    const { deps, startPayloads } = setup({
      getAgentStatuses: async () => ({
        fromCache: true,
        wsl: [],
        windows: [
          {
            kind: fullSelectionRequest.agentKind,
            label: "Fixture",
            installed: true,
            authState: "authenticated",
            capabilities,
          },
        ],
      }),
    });

    await createAppThread(deps, {
      ...fullSelectionRequest,
      config: { model: fullSelectionRequest.model },
    });
    expect(startPayloads[0]?.config).toMatchObject({
      model: fullSelectionRequest.model,
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
    });

    await createAppThread(deps, {
      ...fullSelectionRequest,
      config: { model: fullSelectionRequest.model, approvalPolicy: "on-request" },
    });
    expect(startPayloads[1]?.config.approvalPolicy).toBe("on-request");
    expect(startPayloads[1]?.config.sandboxMode).toBeUndefined();

    await createAppThread(deps, {
      ...fullSelectionRequest,
      config: { model: fullSelectionRequest.model, approvalsReviewer: "user" },
    });
    expect(startPayloads[2]?.config.approvalsReviewer).toBe("user");
    expect(startPayloads[2]?.config.approvalPolicy).toBeUndefined();
    expect(startPayloads[2]?.config.sandboxMode).toBeUndefined();
  });
});
