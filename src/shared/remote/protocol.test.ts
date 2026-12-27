import { describe, expect, it } from "vitest";
import hostRemoteSettingsDefaults from "../../../native/hostd/src/remote_settings_defaults.json";
import hostRemoteSettingsKeys from "../../../native/hostd/src/remote_settings_keys.json";
import { z } from "zod";
import { defaultSharedSettings } from "../settings";
import {
  BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH,
  backgroundTaskOutputSchema,
} from "../contracts/runtimeEvent";
import { LAUNCH_REMOTE_SERVER_SCRIPT } from "../sshRemoteScripts";
import {
  PORACODE_REMOTE_PROTOCOL_VERSION,
  hostSupportsCrossHostThreadReads,
  hostSupportsThreadConversationReads,
  remoteEnvironmentCapabilitiesSchema,
  REMOTE_SETTINGS_KEYS,
  pickRemoteSettings,
  remotePushRegistrationSchema,
  remoteAccessPairingInfoSchema,
  remoteSettingsPatchSchema,
  remoteSettingsSchema,
  remoteShellSnapshotSchema,
  remoteTerminalCursorSchema,
  remoteTerminalOutputCursorSyncV1Schema,
  remoteTerminalWatchBaselineChunkSchema,
  remoteTerminalWatchResultReadySchema,
  remoteThreadSnapshotSchema,
  remoteWebSocketServerMessageSchema,
  TERMINAL_CURSOR_SYNC_VERSION,
  TERMINAL_CURSOR_SYNC_V2_VERSION,
} from "./protocol";

it("negotiates desktop-mediated thread reads without changing old descriptors", () => {
  const old = remoteEnvironmentCapabilitiesSchema.parse({});
  expect(hostSupportsCrossHostThreadReads(old.crossHostThreadReads)).toBe(false);
  const current = remoteEnvironmentCapabilitiesSchema.parse({
    crossHostThreadReads: { versions: [1] },
  });
  expect(hostSupportsCrossHostThreadReads(current.crossHostThreadReads)).toBe(true);
  expect(hostSupportsCrossHostThreadReads({ versions: [2] })).toBe(false);
});

it("negotiates conversation reads on new hosts while accepting old descriptors", () => {
  const old = remoteEnvironmentCapabilitiesSchema.parse({});
  expect(hostSupportsThreadConversationReads(old.threadConversationReads)).toBe(false);
  const current = remoteEnvironmentCapabilitiesSchema.parse({
    threadConversationReads: { versions: [1] },
  });
  expect(hostSupportsThreadConversationReads(current.threadConversationReads)).toBe(true);
  expect(hostSupportsThreadConversationReads({ versions: [2] })).toBe(false);
});

describe("device-local terminal settings", () => {
  it("carries helper visibility preferences without adding defaults to older hosts or sparse patches", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      crossagentPausedProviders: ["example"],
      crossagentHiddenModels: { other: ["mini"] },
    });
    expect(remoteSettingsSchema.parse(settings)).toMatchObject({
      crossagentPausedProviders: ["example"],
      crossagentHiddenModels: { other: ["mini"] },
    });
    const legacy = { ...settings };
    delete legacy.crossagentPausedProviders;
    delete legacy.crossagentHiddenModels;
    const parsed = remoteSettingsSchema.parse(legacy);
    expect(parsed).not.toHaveProperty("crossagentPausedProviders");
    expect(parsed).not.toHaveProperty("crossagentHiddenModels");
    const patch = remoteSettingsPatchSchema.parse({ titleGenProvider: "example" });
    expect(patch).not.toHaveProperty("crossagentPausedProviders");
    expect(patch).not.toHaveProperty("crossagentHiddenModels");
  });

  it("round-trips crew picker preferences without adding them to runtime bindings", () => {
    const crew = {
      id: "ship",
      name: "Ship crew",
      policy: "crew-only" as const,
      lead: { agentKind: "example", model: "lead" },
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "example", model: "helper" } },
      ],
      favorite: true,
      lastUsedAt: 123,
    };
    expect(
      remoteSettingsSchema.parse(pickRemoteSettings({ ...defaultSharedSettings, crews: [crew] }))
        .crews,
    ).toEqual([crew]);
    expect(remoteSettingsPatchSchema.parse({ crews: [crew] }).crews).toEqual([crew]);
  });

  it("accepts remote settings from a host that predates the crews field", () => {
    const legacy = pickRemoteSettings(defaultSharedSettings);
    delete legacy.crews;
    expect(remoteSettingsSchema.parse(legacy)).not.toHaveProperty("crews");
    expect(remoteSettingsPatchSchema.parse({ titleGenProvider: "claude" })).not.toHaveProperty(
      "crews",
    );
  });

  it("round-trips host plugin enablement and tolerates hosts that predate it", () => {
    const installedPlugins = {
      github: {
        version: "1.2.0",
        enabled: false,
        disabledSkillIds: ["triage"],
        disabledMcpServerNames: [],
      },
    };
    const settings = pickRemoteSettings({ ...defaultSharedSettings, installedPlugins });
    expect(remoteSettingsSchema.parse(settings).installedPlugins).toEqual(installedPlugins);
    expect(remoteSettingsPatchSchema.parse({ installedPlugins }).installedPlugins).toEqual(
      installedPlugins,
    );
    const legacy = { ...settings };
    delete legacy.installedPlugins;
    expect(remoteSettingsSchema.parse(legacy)).not.toHaveProperty("installedPlugins");
    expect(remoteSettingsPatchSchema.parse({ titleGenProvider: "claude" })).not.toHaveProperty(
      "installedPlugins",
    );
  });

  it("keeps sidebar preferences outside the remote-editable projection", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      sidebarShortcutOrder: ["settings:profile", "settings:agents:missing", "schedules"],
      sidebarHiddenShortcuts: ["settings:agents:missing"],
    });
    for (const field of ["sidebarShortcutOrder", "sidebarHiddenShortcuts"]) {
      expect(REMOTE_SETTINGS_KEYS).not.toContain(field);
      expect(settings).not.toHaveProperty(field);
    }
    expect(
      remoteSettingsPatchSchema.parse({ sidebarShortcutOrder: ["settings:profile"] }),
    ).not.toHaveProperty("sidebarShortcutOrder");
  });

  it("accepts old hosts without experiments, keeps edits sparse and excludes live status from writes", () => {
    const old = pickRemoteSettings(defaultSharedSettings);
    delete old.bloodHelpersBackend;
    delete old.bloodFrontend;
    expect(remoteSettingsSchema.parse(old)).not.toHaveProperty("bloodHelpersBackend");
    expect(
      remoteSettingsPatchSchema.parse({ experimentalRuntime: { activeBackend: "blood" } }),
    ).toEqual({});
    expect(remoteSettingsPatchSchema.parse({ bloodHelpersBackend: "blood" })).toEqual({
      bloodHelpersBackend: "blood",
    });
    expect(remoteSettingsPatchSchema.safeParse({ bloodHelpersBackend: "other" }).success).toBe(
      false,
    );
  });

  it("projects the news line preference without requiring it from older hosts", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      newsLineEnabled: false,
      newsLineActivity: false,
    });
    expect(remoteSettingsSchema.parse(settings)).toMatchObject({
      newsLineEnabled: false,
      newsLineActivity: false,
    });
    delete settings.newsLineEnabled;
    delete settings.newsLineActivity;
    expect(remoteSettingsSchema.parse(settings)).not.toHaveProperty("newsLineEnabled");
    expect(remoteSettingsSchema.parse(settings)).not.toHaveProperty("newsLineActivity");
    expect(REMOTE_SETTINGS_KEYS).not.toContain("newsLineEnabled");
    expect(REMOTE_SETTINGS_KEYS).not.toContain("newsLineActivity");
    expect(
      remoteSettingsPatchSchema.parse({ newsLineEnabled: true, newsLineActivity: true }),
    ).toEqual({});
  });
  it("keeps the host's allowlist of remote-editable settings in step with the schema", () => {
    expect(hostRemoteSettingsKeys).toEqual([...REMOTE_SETTINGS_KEYS].sort());
  });
  it("keeps the defaults the host sends for unsaved settings in step with the schema", () => {
    expect(hostRemoteSettingsDefaults).toEqual(pickRemoteSettings(defaultSharedSettings));
  });
  it("never exposes network enablement in the remote-editable settings subset", () => {
    expect(REMOTE_SETTINGS_KEYS).not.toContain("remoteAccessLanEnabled");
    expect(REMOTE_SETTINGS_KEYS).not.toContain("remoteAccessLanAllowed");
    expect(remoteSettingsPatchSchema.parse({ remoteAccessLanAllowed: true })).toEqual({});
    expect(pickRemoteSettings(defaultSharedSettings)).not.toHaveProperty("remoteAccessLanEnabled");
  });
  it("excludes the font preference from native/browser remote settings", () => {
    expect(REMOTE_SETTINGS_KEYS).not.toContain("terminalFontFamily");
    expect(
      pickRemoteSettings({ ...defaultSharedSettings, terminalFontFamily: "Menlo" }),
    ).not.toHaveProperty("terminalFontFamily");
  });
  it("excludes usageDisplayMode from native/browser remote settings", () => {
    expect(REMOTE_SETTINGS_KEYS).not.toContain("usageDisplayMode");
    expect(
      pickRemoteSettings({ ...defaultSharedSettings, usageDisplayMode: "remaining" }),
    ).not.toHaveProperty("usageDisplayMode");
  });
  it("excludes colorfulProjectBadges from native/browser remote settings", () => {
    expect(REMOTE_SETTINGS_KEYS).not.toContain("colorfulProjectBadges");
    expect(
      pickRemoteSettings({ ...defaultSharedSettings, colorfulProjectBadges: true }),
    ).not.toHaveProperty("colorfulProjectBadges");
  });
});

describe("pairing presence compatibility", () => {
  it("accepts pairing info from before endpoint choices and connection metadata existed", () => {
    const legacy = {
      status: "ready",
      httpBaseUrl: "http://127.0.0.1:49152/",
      localHttpBaseUrl: "http://127.0.0.1:49152",
      wsBaseUrl: "ws://127.0.0.1:49152/ws",
      pairingUrl: "http://127.0.0.1:49152/#token=lc_pair_legacy",
      pairingExpiresAt: "2026-10-15T10:00:00.000Z",
      sessions: [
        {
          id: "legacy-session",
          scopes: ["session:read"],
          issuedAt: "2026-10-15T09:00:00.000Z",
          expiresAt: "2026-10-16T09:00:00.000Z",
        },
      ],
    };
    expect(remoteAccessPairingInfoSchema.parse(legacy)).toEqual(legacy);
  });
});

describe("remote thread snapshots", () => {
  const thread = {
    id: "thread-1",
    projectId: "project-1",
    title: "Thread",
    agentKind: "claude",
    config: { model: "default" },
    status: "working",
    attention: "none",
    canResumeWithConfig: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("accepts authoritative background tasks and legacy snapshots without them", () => {
    const base = {
      snapshotSeq: 1,
      thread,
      runtimeItems: [],
      completedTurns: [],
      contextUsage: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(remoteThreadSnapshotSchema.parse(base).backgroundTasks).toBeUndefined();
    expect(remoteThreadSnapshotSchema.parse(base).runtimeStateCurrent).toBeUndefined();
    expect(
      remoteThreadSnapshotSchema.parse({ ...base, runtimeStateCurrent: true }).runtimeStateCurrent,
    ).toBe(true);
    expect(
      remoteThreadSnapshotSchema.parse({
        ...base,
        backgroundTasks: [{ taskId: "task-1", kind: "command", description: "pnpm test" }],
      }).backgroundTasks,
    ).toEqual([{ taskId: "task-1", kind: "command", description: "pnpm test" }]);
    // Additive display/read capabilities survive a snapshot round-trip; the
    // pre-upgrade shape above stays valid without them.
    const enriched = {
      taskId: "task-1",
      kind: "command" as const,
      category: "command" as const,
      description: "pnpm test",
      command: "pnpm test",
      outputAction: {
        id: "background-task.output.v1",
        payload: { taskId: "task-1", token: "t" },
      },
    };
    expect(
      remoteThreadSnapshotSchema.parse({ ...base, backgroundTasks: [enriched] }).backgroundTasks,
    ).toEqual([enriched]);
  });

  it("preserves a thread's pinned WSL execution environment", () => {
    expect(
      remoteThreadSnapshotSchema.parse({
        snapshotSeq: 1,
        thread: {
          ...thread,
          config: {
            model: "default",
            executionEnvironment: { kind: "wsl", distro: "Ubuntu-24.04" },
          },
        },
        runtimeItems: [],
        completedTurns: [],
        contextUsage: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }).thread.config.executionEnvironment,
    ).toEqual({ kind: "wsl", distro: "Ubuntu-24.04" });
    expect(PORACODE_REMOTE_PROTOCOL_VERSION).toBe(17);
    expect(LAUNCH_REMOTE_SERVER_SCRIPT).toContain(
      `descriptor.protocolVersion === ${PORACODE_REMOTE_PROTOCOL_VERSION}`,
    );
  });
});

describe("background-task output bounds", () => {
  it.each([0, 1])("enforces the native UTF-16 budget with %i extra astral characters", (extra) => {
    const output = "😀".repeat(BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH / 2 + extra);
    expect(
      backgroundTaskOutputSchema.safeParse({
        output,
        totalBytes: Buffer.byteLength(output),
        truncated: false,
      }).success,
    ).toBe(extra === 0);
  });
});

describe("remote push registrations", () => {
  const subscription = {
    endpoint: "https://web.push.apple.com/subscription-1",
    expirationTime: null,
    keys: { p256dh: "key-1", auth: "auth-1" },
  };

  it("accepts an installed-web-app subscription and route base", () => {
    expect(
      remotePushRegistrationSchema.parse({
        deviceId: "browser-1234",
        platform: "web",
        webPushSubscription: subscription,
        webAppBasePath: "/app",
      }),
    ).toMatchObject({ platform: "web", webPushSubscription: subscription });
  });

  it("rejects native credentials on web and web subscriptions on native", () => {
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "browser-1234",
        platform: "web",
        deviceToken: "not-allowed",
        webPushSubscription: subscription,
        webAppBasePath: "/",
      }).success,
    ).toBe(false);
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "native-1234",
        platform: "ios",
        webPushSubscription: subscription,
      }).success,
    ).toBe(false);
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "native-1234",
        platform: "ios",
        routing: {
          version: 1,
          clientConnectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          desktopId: "bad\u0000desktop",
        },
      }).success,
    ).toBe(false);
  });

  it("accepts complete native push-routing v1 and normalizes its UUID", () => {
    expect(
      remotePushRegistrationSchema.parse({
        deviceId: "native-1234",
        platform: "ios",
        routing: {
          version: 1,
          clientConnectionId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
          desktopId: "desktop-1",
        },
      }).routing,
    ).toEqual({
      version: 1,
      clientConnectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      desktopId: "desktop-1",
    });
  });

  it("accepts native alert preferences and rejects them on web", () => {
    const alertPreferences = {
      sound: false,
      statuses: { done: true, needsAttention: false, error: true },
    };
    expect(
      remotePushRegistrationSchema.parse({
        deviceId: "native-1234",
        platform: "ios",
        alertPreferences,
      }).alertPreferences,
    ).toEqual(alertPreferences);
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "browser-1234",
        platform: "web",
        webPushSubscription: subscription,
        webAppBasePath: "/",
        alertPreferences,
      }).success,
    ).toBe(false);
  });

  it("rejects malformed, incomplete, and web push-routing identities", () => {
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "native-1234",
        platform: "android",
        routing: { version: 1, clientConnectionId: "not-a-uuid", desktopId: "desktop-1" },
      }).success,
    ).toBe(false);
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "native-1234",
        platform: "android",
        routing: { version: 1, desktopId: "desktop-1" },
      }).success,
    ).toBe(false);
    expect(
      remotePushRegistrationSchema.safeParse({
        deviceId: "browser-1234",
        platform: "web",
        webPushSubscription: subscription,
        webAppBasePath: "/",
        routing: {
          version: 1,
          clientConnectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          desktopId: "desktop-1",
        },
      }).success,
    ).toBe(false);
  });
});

describe("remote project snapshots", () => {
  it("strip MCP definitions because env and headers may contain secrets", () => {
    const snapshot = remoteShellSnapshotSchema.parse({
      snapshotSeq: 1,
      projects: [
        {
          id: "project-1",
          name: "Project",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-01-01T00:00:00.000Z",
          mcpServers: [
            {
              id: "secret-server",
              name: "private",
              description: "",
              enabled: true,
              timeoutMs: 30_000,
              transport: {
                type: "http",
                url: "https://example.test/mcp",
                headers: { Authorization: "Bearer secret" },
              },
            },
          ],
        },
      ],
      threads: [],
      runtimeSummariesByThread: {},
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.projects[0]).not.toHaveProperty("mcpServers");
    expect(JSON.stringify(snapshot)).not.toContain("Bearer secret");
  });
});

describe("remote settings", () => {
  it("keeps new host preferences optional for older settings documents and sparse updates", () => {
    const legacy = { ...defaultSharedSettings } as Record<string, unknown>;
    for (const key of ["wslCrews", "autoArchiveDoneAfterDays", "prCreateMode"]) delete legacy[key];
    const settings = pickRemoteSettings(legacy);
    expect(settings.wslCrews).toBeUndefined();
    expect(settings.autoArchiveDoneAfterDays).toBeUndefined();
    expect(settings.prCreateMode).toBeUndefined();
    expect(remoteSettingsPatchSchema.parse({ prCreateMode: "dialog" })).toEqual({
      prCreateMode: "dialog",
    });
  });

  it("keeps additive host thread, resource admission, and Windows shell settings optional for older hosts", () => {
    const legacy = { ...defaultSharedSettings } as Record<string, unknown>;
    const additiveKeys = [
      "autoMarkDoneOnPrMerge",
      "showAllPermissionModes",
      "staleThreadUnloadMinutes",
      "hostResourceAdmission",
      "windowsShellPath",
      "windowsInternalShellPath",
      "windowsShellArguments",
    ] as const;
    for (const key of additiveKeys) delete legacy[key];
    const settings = pickRemoteSettings(legacy);
    for (const key of additiveKeys) {
      expect(settings[key]).toBeUndefined();
    }
    const parsedWire = remoteSettingsSchema.parse(settings);
    for (const key of additiveKeys) {
      expect(parsedWire[key]).toBeUndefined();
    }
    const sparsePatch = remoteSettingsPatchSchema.parse({
      autoMarkDoneOnPrMerge: false,
      staleThreadUnloadMinutes: 30,
      windowsShellPath: "pwsh.exe",
    });
    expect(sparsePatch).toEqual({
      autoMarkDoneOnPrMerge: false,
      staleThreadUnloadMinutes: 30,
      windowsShellPath: "pwsh.exe",
    });
    expect(remoteSettingsPatchSchema.parse({ showAllPermissionModes: true })).toEqual({
      showAllPermissionModes: true,
    });
    expect(REMOTE_SETTINGS_KEYS).toContain("showAllPermissionModes");
    expect(sparsePatch).not.toHaveProperty("showAllPermissionModes");
    expect(sparsePatch).not.toHaveProperty("hostResourceAdmission");
    expect(sparsePatch).not.toHaveProperty("windowsInternalShellPath");
    expect(sparsePatch).not.toHaveProperty("windowsShellArguments");
    expect(
      remoteSettingsPatchSchema.parse({
        hostResourceAdmission: {
          maxActiveAgentSessions: 4,
          maxActiveTerminalShells: 2,
          maxActiveGenerationHelpers: 1,
        },
      }),
    ).toEqual({
      hostResourceAdmission: {
        maxActiveAgentSessions: 4,
        maxActiveTerminalShells: 2,
        maxActiveGenerationHelpers: 1,
      },
    });
  });

  it("defaults follow-up behavior for older v9 settings responses", () => {
    const legacySettings = { ...defaultSharedSettings } as Record<string, unknown>;
    delete legacySettings.followUpBehavior;

    expect(pickRemoteSettings(legacySettings).followUpBehavior).toBe("steer");
    expect(REMOTE_SETTINGS_KEYS).toContain("followUpBehavior");
    expect(remoteSettingsPatchSchema.parse({ titleGenProvider: "claude" })).toEqual({
      titleGenProvider: "claude",
    });
  });

  it("exposes composer MCP enablement without exposing custom MCP definitions", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      enabledMcpServers: { browser: true, crossagents: false, "computer-use": true },
      disabledBuiltInMcpServers: { chrome: true },
      mcpServers: [
        {
          id: "secret-server",
          name: "private",
          description: "",
          enabled: true,
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer secret" },
          },
        },
      ],
    });

    expect(settings.enabledMcpServers).toEqual({
      browser: true,
      crossagents: false,
      "computer-use": true,
    });
    expect(settings.disabledBuiltInMcpServers).toEqual({ chrome: true });
    expect(settings).not.toHaveProperty("mcpServers");
    expect(JSON.stringify(settings)).not.toContain("Bearer secret");
  });

  it("does not inject empty MCP maps into an unrelated settings patch", () => {
    expect(remoteSettingsPatchSchema.parse({ titleGenProvider: "claude" })).toEqual({
      titleGenProvider: "claude",
    });
  });

  it("exposes and accepts the selected host's worktree placement settings", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      worktreeStorageMode: "global",
      worktreeBasePath: "D:\\worktrees",
      wslWorktreeBasePath: "/mnt/wsl-worktrees",
    });

    expect(settings).toMatchObject({
      worktreeStorageMode: "global",
      worktreeBasePath: "D:\\worktrees",
      wslWorktreeBasePath: "/mnt/wsl-worktrees",
    });
    expect(
      remoteSettingsPatchSchema.parse({
        worktreeStorageMode: "project-relative",
        worktreeBasePath: "E:\\worktrees",
        wslWorktreeBasePath: "/home/me/worktrees",
      }),
    ).toEqual({
      worktreeStorageMode: "project-relative",
      worktreeBasePath: "E:\\worktrees",
      wslWorktreeBasePath: "/home/me/worktrees",
    });
  });

  it("keeps AI helper fast mode on the selected host", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      titleGenFast: true,
      commitGenFast: true,
      conflictResolverFast: true,
      wslTitleGenFast: true,
      wslCommitGenFast: true,
      wslConflictResolverFast: true,
    });

    expect(settings).toMatchObject({
      titleGenFast: true,
      commitGenFast: true,
      conflictResolverFast: true,
      wslTitleGenFast: true,
      wslCommitGenFast: true,
      wslConflictResolverFast: true,
    });
  });

  it("mirrors the canonical utility selections exactly and keeps absent fields absent", () => {
    const binding = {
      version: 1,
      kind: "family-member",
      owner: { agentKind: "sample-agent", presentationMode: "terminal" },
      model: "member-a",
      inertValues: { effort: "", fast: false },
    } as const;
    const selection = {
      model: "member-a",
      effort: "",
      fast: false,
      thinking: false,
      contextSize: "default",
      selectionBinding: binding,
    };

    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      commitGenSelection: selection,
      titleGenSelection: { model: "" },
    });
    expect(settings.commitGenSelection).toEqual(selection);
    expect(settings.titleGenSelection).toEqual({ model: "" });
    for (const key of [
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const) {
      expect(Object.hasOwn(settings, key)).toBe(false);
    }
    for (const key of [
      "commitGenSelection",
      "titleGenSelection",
      "conflictResolverSelection",
      "experimentJudgeSelection",
      "wslCommitGenSelection",
      "wslTitleGenSelection",
      "wslConflictResolverSelection",
    ] as const) {
      expect(REMOTE_SETTINGS_KEYS).toContain(key);
    }

    // Patches stay sparse: an unrelated edit must not mint canonical objects,
    // and a present object rides with its binding intact.
    expect(remoteSettingsPatchSchema.parse({ prMergeMethod: "rebase" })).toEqual({
      prMergeMethod: "rebase",
    });
    expect(remoteSettingsPatchSchema.parse({ wslTitleGenSelection: selection })).toEqual({
      wslTitleGenSelection: selection,
    });
    expect(
      remoteSettingsPatchSchema.safeParse({ titleGenSelection: { selectionBinding: null } })
        .success,
    ).toBe(false);
  });

  it("never exposes or accepts sensitive agent settings", () => {
    const settings = pickRemoteSettings({
      ...defaultSharedSettings,
      agentSettings: {
        cursor: {
          structuredRuntime: "sdk",
          sdkApiKey: "lc-safe:encrypted-secret",
        },
      },
    });

    expect(settings.agentSettings.cursor).toEqual({ structuredRuntime: "sdk" });
    expect(
      remoteSettingsPatchSchema.parse({
        agentSettings: {
          cursor: {
            structuredRuntime: "acp",
            sdkApiKey: "plaintext-secret",
          },
        },
      }).agentSettings?.cursor,
    ).toEqual({ structuredRuntime: "acp" });
  });
});

describe("remote terminal cursor-sync schemas", () => {
  const validReady = {
    status: "ready" as const,
    generation: "gen-1",
    fromCursor: 0,
    toCursor: 5,
    data: "hello",
    processState: "running" as const,
    terminalSize: { cols: 80, rows: 24 },
  };

  it("accepts ready ranges with matching UTF-16 data length and generation null", () => {
    expect(remoteTerminalWatchResultReadySchema.parse(validReady)).toEqual(validReady);
    const nullGen = {
      ...validReady,
      generation: null,
      fromCursor: 10,
      toCursor: 10,
      data: "",
      processState: "exited" as const,
      terminalSize: null,
    };
    expect(remoteTerminalWatchResultReadySchema.parse(nullGen)).toEqual(nullGen);

    const unicode = "a\u{1F600}e\u0301";
    expect(unicode.length).toBe(5);
    expect(
      remoteTerminalWatchResultReadySchema.parse({
        ...validReady,
        fromCursor: 100,
        toCursor: 100 + unicode.length,
        data: unicode,
      }).data.length,
    ).toBe(5);
  });

  it("rejects reversed, mismatched, fractional, and unsafe cursors on ready results", () => {
    expect(
      remoteTerminalWatchResultReadySchema.safeParse({
        ...validReady,
        fromCursor: 6,
        toCursor: 5,
      }).success,
    ).toBe(false);
    expect(
      remoteTerminalWatchResultReadySchema.safeParse({
        ...validReady,
        fromCursor: 0,
        toCursor: 4,
        data: "hello",
      }).success,
    ).toBe(false);
    expect(remoteTerminalCursorSchema.safeParse(1.5).success).toBe(false);
    expect(remoteTerminalCursorSchema.safeParse(-1).success).toBe(false);
    expect(remoteTerminalCursorSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    expect(
      remoteTerminalWatchResultReadySchema.safeParse({
        ...validReady,
        fromCursor: 1.5,
        toCursor: 6.5,
      }).success,
    ).toBe(false);
  });

  it("rejects reversed/mismatched output cursorSync while preserving legacy frames", () => {
    expect(
      remoteTerminalOutputCursorSyncV1Schema.parse({
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w1",
        generation: "g1",
        fromCursor: 0,
        toCursor: 3,
      }),
    ).toMatchObject({ fromCursor: 0, toCursor: 3 });

    expect(
      remoteTerminalOutputCursorSyncV1Schema.safeParse({
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w1",
        generation: "g1",
        fromCursor: 5,
        toCursor: 3,
      }).success,
    ).toBe(false);

    expect(
      remoteWebSocketServerMessageSchema.safeParse({
        type: "terminal-output",
        id: "t1",
        data: "hi",
        cursorSync: {
          version: TERMINAL_CURSOR_SYNC_VERSION,
          watchId: "w1",
          generation: "g1",
          fromCursor: 0,
          toCursor: 5,
        },
      }).success,
    ).toBe(false);

    const legacy = remoteWebSocketServerMessageSchema.parse({
      type: "terminal-output",
      id: "t1",
      data: "legacy frame",
    });
    expect(legacy).toEqual({ type: "terminal-output", id: "t1", data: "legacy frame" });
    expect(legacy).not.toHaveProperty("cursorSync");

    const matched = remoteWebSocketServerMessageSchema.parse({
      type: "terminal-output",
      id: "t1",
      data: "abc",
      cursorSync: {
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w1",
        generation: "g1",
        fromCursor: 10,
        toCursor: 13,
      },
    });
    expect(matched).toMatchObject({
      data: "abc",
      cursorSync: { fromCursor: 10, toCursor: 13 },
    });
  });

  it("carries additive columnChanges on ready results while old payloads parse unchanged", () => {
    const annotated = {
      ...validReady,
      columnChanges: [
        { fromCursor: 0, columns: 48 },
        { fromCursor: 3, columns: null },
      ],
    };
    expect(remoteTerminalWatchResultReadySchema.parse(annotated)).toEqual(annotated);
    const legacy = remoteTerminalWatchResultReadySchema.parse(validReady);
    expect(legacy).toEqual(validReady);
    expect(legacy).not.toHaveProperty("columnChanges");

    // Bounds mirror terminalSnapshot.columnChanges: cols 20..400 or null,
    // at most MAX_TERMINAL_COLUMN_CHANGES entries.
    for (const columns of [19, 401, 48.5]) {
      expect(
        remoteTerminalWatchResultReadySchema.safeParse({
          ...validReady,
          columnChanges: [{ fromCursor: 0, columns }],
        }).success,
      ).toBe(false);
    }
    expect(
      remoteTerminalWatchResultReadySchema.safeParse({
        ...validReady,
        columnChanges: Array.from({ length: 2050 }, () => ({
          fromCursor: 0,
          columns: 48,
        })),
      }).success,
    ).toBe(false);
  });

  it("carries optional terminalColumns on output cursorSync and baseline chunks", () => {
    const tagged = remoteTerminalOutputCursorSyncV1Schema.parse({
      version: TERMINAL_CURSOR_SYNC_VERSION,
      watchId: "w1",
      generation: "g1",
      fromCursor: 0,
      toCursor: 3,
      terminalColumns: 100,
    });
    expect(tagged).toMatchObject({ terminalColumns: 100 });
    const untagged = remoteTerminalOutputCursorSyncV1Schema.parse({
      version: TERMINAL_CURSOR_SYNC_VERSION,
      watchId: "w1",
      generation: "g1",
      fromCursor: 0,
      toCursor: 3,
    });
    expect(untagged).not.toHaveProperty("terminalColumns");
    expect(
      remoteTerminalOutputCursorSyncV1Schema.safeParse({
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w1",
        generation: "g1",
        fromCursor: 0,
        toCursor: 3,
        terminalColumns: 401,
      }).success,
    ).toBe(false);

    // The full terminal-output envelope accepts the additive field.
    const frame = remoteWebSocketServerMessageSchema.parse({
      type: "terminal-output",
      id: "t1",
      data: "abc",
      cursorSync: {
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w1",
        generation: "g1",
        fromCursor: 10,
        toCursor: 13,
        terminalColumns: 48,
      },
    });
    expect(frame).toMatchObject({ cursorSync: { terminalColumns: 48 } });

    const chunk = {
      version: TERMINAL_CURSOR_SYNC_V2_VERSION,
      watchId: "w1",
      generation: "g1",
      chunkIndex: 0,
      chunkCount: 1,
      fromCursor: 0,
      toCursor: 3,
      data: "abc",
      processState: "running" as const,
      terminalSize: null,
      resumeServed: false,
      terminalColumns: 48,
    };
    expect(remoteTerminalWatchBaselineChunkSchema.parse(chunk)).toEqual(chunk);
    const { terminalColumns: _dropped, ...chunkWithout } = chunk;
    const parsedChunk = remoteTerminalWatchBaselineChunkSchema.parse(chunkWithout);
    expect(parsedChunk).not.toHaveProperty("terminalColumns");
  });

  it("carries optional repliesFromCursor on ready results and baseline chunks", () => {
    const ready = { ...validReady, repliesFromCursor: 3 };
    expect(remoteTerminalWatchResultReadySchema.parse(ready)).toEqual(ready);
    expect(remoteTerminalWatchResultReadySchema.parse(validReady)).not.toHaveProperty(
      "repliesFromCursor",
    );
    expect(
      remoteTerminalWatchResultReadySchema.safeParse({ ...validReady, repliesFromCursor: -1 })
        .success,
    ).toBe(false);

    const chunk = {
      version: TERMINAL_CURSOR_SYNC_V2_VERSION,
      watchId: "w1",
      generation: "g1",
      chunkIndex: 0,
      chunkCount: 1,
      fromCursor: 0,
      toCursor: 3,
      data: "abc",
      processState: "running" as const,
      terminalSize: null,
      resumeServed: false,
      repliesFromCursor: 2,
    };
    expect(remoteTerminalWatchBaselineChunkSchema.parse(chunk)).toEqual(chunk);
    const { repliesFromCursor: _dropped, ...chunkWithout } = chunk;
    expect(remoteTerminalWatchBaselineChunkSchema.parse(chunkWithout)).not.toHaveProperty(
      "repliesFromCursor",
    );
    expect(
      remoteTerminalWatchBaselineChunkSchema.safeParse({ ...chunk, repliesFromCursor: -1 }).success,
    ).toBe(false);
  });

  it("strips repliesFromCursor through a pre-upgrade client's schema", () => {
    // .omit() is unavailable on superRefine-wrapped schemas, so the older shape is built from the underlying object schema; older clients therefore keep suppressing the whole baseline.
    const olderReadySchema = z
      .object(remoteTerminalWatchResultReadySchema.shape)
      .omit({ repliesFromCursor: true });
    const ready = { ...validReady, repliesFromCursor: 3 };
    const parsedReady = olderReadySchema.parse(ready);
    expect(parsedReady).not.toHaveProperty("repliesFromCursor");
    expect(parsedReady).toEqual(validReady);

    const olderChunkSchema = z
      .object(remoteTerminalWatchBaselineChunkSchema.shape)
      .omit({ repliesFromCursor: true });
    const chunk = {
      version: TERMINAL_CURSOR_SYNC_V2_VERSION,
      watchId: "w1",
      generation: "g1",
      chunkIndex: 0,
      chunkCount: 1,
      fromCursor: 0,
      toCursor: 3,
      data: "abc",
      processState: "running" as const,
      terminalSize: null,
      resumeServed: false,
      repliesFromCursor: 2,
    };
    const parsedChunk = olderChunkSchema.parse(chunk);
    expect(parsedChunk).not.toHaveProperty("repliesFromCursor");
    const { repliesFromCursor: _stripped, ...chunkWithoutReplies } = chunk;
    expect(parsedChunk).toEqual(chunkWithoutReplies);
  });
});
