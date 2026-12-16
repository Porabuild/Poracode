import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSharedSettingsFile, writeSharedSettingsFile } from "@/host/sharedSettingsFile";
import {
  AGENT_INSTANCE_REMOVAL_FIELDS,
  removeAgentInstanceSettings,
} from "@/shared/agentInstanceSettings";
import { AGENT_PROFILE_DRIVERS } from "@/shared/contracts";
import type { AgentInstanceConfig } from "@/shared/contracts";
import { defaultSharedSettings } from "@/shared/settings";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  configureSecretStorageKey,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
} from "@/shared/secretStorage";
import { REDACTED_SECRET_VALUE } from "@/shared/secretFormat";
import type { SharedSettings } from "@/shared/settings";
import {
  SETTINGS_TRANSACTION_VERSION,
  settingsEditSchema,
  settingsSubjectId,
  type SettingsEdit,
  type SettingsMutation,
} from "@/shared/settingsTransactions";
import { createBackendSettingsAccess } from "./BackendSettingsService";
import { configureSettingsTestManagedHost } from "./settings/settingsAuthority.testFixtures";
import { observeRoutingSettingsEvent } from "./BackendRoutingSettings";

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("./settings/settingsTestManagedHost");
  return {
    ...actual,
    getAsyncDatabaseWrites: () =>
      fixture.getSettingsTestAsyncDatabaseWrites(
        actual.getAsyncDatabaseWrites() as never,
      ) as ReturnType<typeof actual.getAsyncDatabaseWrites>,
  };
});

vi.mock("@/host/managedHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/managedHost")>();
  const fixture = await import("./settings/settingsTestManagedHost");
  return { ...actual, bindManagedHost: fixture.bindSettingsTestManagedHost };
});

vi.mock("@/shared/agentSecrets", () => ({
  isSensitiveAgentSetting: (agent: string, key: string) =>
    agent === "fixture-agent" && key === "token",
  sensitiveAgentSettingKeys: (agent: string) => (agent === "fixture-agent" ? ["token"] : []),
}));

describe("backend settings authority access", () => {
  let root: string;
  let path: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "backend-settings-"));
    path = join(root, "settings.json");
    configureSettingsTestManagedHost(root);
    configureSecretStorageKey(Buffer.alloc(32, 29).toString("base64"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const secret = { agentKind: "fixture-agent", key: "token", value: "fixture-secret" };

  it("exposes trusted computed multi-field edits through the same desktop settings authority", async () => {
    const service = access();
    try {
      await service.editSettingsField("themeMode", () => "dark");
      const result = await service.editSettingsFields(
        ["agentInstances", "mcpServers"],
        (current) => ({
          agentInstances: current.agentInstances,
          mcpServers: current.mcpServers,
        }),
      );
      expect(result.status).toBe("committed");
      const settings = await service.call("getSharedSettings", {});
      expect(settings.themeMode).toBe("dark");
      expect(service.onChanged).toHaveBeenCalled();
    } finally {
      await service.dispose();
    }
  });

  it("an old window's preference save preserves MCP creation, edits and deletion", async () => {
    const service = access();
    const subject = { kind: "field", field: "mcpServers" } as const;
    const saveServers = async (servers: SharedSettings["mcpServers"]) => {
      const snapshot = await service.call("settingsTransactionSnapshot", {});
      const edit = settingsEditSchema.parse({
        subject,
        expectedRevision: snapshot.revisions[settingsSubjectId(subject)],
        operation: "set",
        value: servers,
      });
      const result = await service.call("settingsTransactionMutate", {
        version: SETTINGS_TRANSACTION_VERSION,
        authorityId: snapshot.authorityId,
        edits: [edit],
      });
      expect(result.status).toBe("committed");
    };

    try {
      const beforeAdd = await service.call("getSharedSettings", {});
      const server = {
        id: "shared",
        name: "shared",
        description: "",
        enabled: true,
        timeoutMs: 30_000,
        transport: {
          type: "stdio" as const,
          command: "fixture",
          args: [],
          env: { TOKEN: "fixture-only" },
        },
      };
      await saveServers([server]);
      await service.call("setSharedSettings", { ...beforeAdd, themeMode: "dark" });
      const beforeEdit = await service.call("getSharedSettings", {});
      expect(beforeEdit).toMatchObject({ themeMode: "dark", mcpServers: [server] });

      const updated = {
        ...server,
        enabled: false,
        transport: { ...server.transport, command: "updated" },
      };
      await saveServers([updated]);
      await service.call("setSharedSettings", { ...beforeEdit, themeMode: "light" });
      expect(await service.call("getSharedSettings", {})).toMatchObject({
        themeMode: "light",
        mcpServers: [updated],
      });
      await saveServers([]);
      await service.call("setSharedSettings", beforeEdit);
      expect((await service.call("getSharedSettings", {})).mcpServers).toEqual([]);
      expect(readSharedSettingsFile(path).mcpServers).toEqual([]);
    } finally {
      await service.dispose();
    }
  });

  function admission() {
    const custody = {
      paths: { dataRoot: root },
      generation: "fixture",
      assertActive: vi.fn<() => void>(),
    };
    return {
      lease: () => custody,
      // Unit dependency only; no SQLite preparation claim.
      assertPreparedDatabaseForWrite: vi.fn<() => void>(),
    };
  }

  function access() {
    const onChanged = vi.fn<(settings: SharedSettings) => void>((settings) => {
      expect(readSharedSettingsFile(path)).toEqual(settings);
    });
    const service = {
      ...createBackendSettingsAccess({ settingsPath: () => path, onChanged, ...admission() }),
      onChanged,
    };
    return service;
  }

  function routingOptions(service: ReturnType<typeof access>) {
    return {
      editSettingsField: service.editSettingsField,
      supervisor: { call: vi.fn<(name: string, payload: unknown) => Promise<null>>() } as never,
    };
  }

  const selectionEvent: SupervisorEvent = {
    type: "crossagent-selection-used",
    selections: [
      {
        agentKind: "fixture-agent",
        modelId: "small",
        fast: false,
        tags: ["review"],
        explicitFields: { provider: true, model: true, effort: false, fast: false },
      },
    ],
  };

  it("commits disjoint concurrent writers through one authority without losing either", async () => {
    const service = access();
    try {
      const routing = observeRoutingSettingsEvent(routingOptions(service), selectionEvent);
      expect(routing).toBe(true);
      // A whole-snapshot write from a renderer whose copy predates the routing
      // event must not revert the learned-usage record.
      await service.call("setSharedSettings", {
        ...readSharedSettingsFile(path),
        themeMode: "dark",
      });
      await vi.waitFor(async () => {
        const settings = (await service.call("getSharedSettings", {})) as SharedSettings;
        expect(settings.themeMode).toBe("dark");
        expect(settings.crossagentSelectionUsage).toHaveLength(1);
        expect(settings.crossagentSelectionUsage[0]).toMatchObject({ count: 1, tags: ["review"] });
      });
      // The authority persisted its canonical versioned document.
      expect(JSON.parse(readFileSync(path, "utf8")).$poracodeSettingsVersion).toBe(3);
      expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await service.dispose();
    }
  });

  it("keeps sealed settings during a stale renderer replacement and clears them only by command", async () => {
    const service = access();
    try {
      const stale = (await service.call("getSharedSettings", {})) as SharedSettings;
      const { storedValue } = (await service.call("setAgentSecretSetting", secret)) as {
        storedValue: string | null;
      };
      expect(isEncryptedSecret(storedValue!)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toContain(secret.value);

      await service.call("setSharedSettings", { ...stale, themeMode: "dark" });
      expect(
        ((await service.call("getSharedSettings", {})) as SharedSettings).agentSettings[
          secret.agentKind
        ]?.token,
      ).toBe(storedValue);
      expect(await service.call("setAgentSecretSetting", { ...secret, value: "" })).toEqual({
        storedValue: null,
      });
      expect(
        ((await service.call("getSharedSettings", {})) as SharedSettings).agentSettings[
          secret.agentKind
        ]?.token,
      ).toBeUndefined();
    } finally {
      await service.dispose();
    }
  });

  it("seals profile creation and environment edits using the configured host key", async () => {
    const service = access();
    try {
      const descriptor = AGENT_PROFILE_DRIVERS.find((driver) => driver.credentialEnvVar)!;
      const envKey = descriptor.credentialEnvVar!;
      const created = (await service.call("createProfile", {
        driver: descriptor.driver,
        id: "fixture-profile",
        displayName: "Fixture",
        environment: { [envKey]: { value: "first-fixture-secret" } },
      })) as AgentInstanceConfig;
      const first = created.environment![envKey]!.value;
      expect(isEncryptedSecret(first)).toBe(true);
      expect(decryptSecret(root, first)).toBe("first-fixture-secret");
      const updated = (await service.call("setProfileEnvironment", {
        instanceId: created.id,
        environment: { [envKey]: { value: "second-fixture-secret" } },
      })) as AgentInstanceConfig;
      expect(decryptSecret(root, updated.environment![envKey]!.value)).toBe(
        "second-fixture-secret",
      );
      expect(readSharedSettingsFile(path).agentInstances[created.id]).toEqual(updated);
      expect(readFileSync(path, "utf8")).not.toContain("fixture-secret");
    } finally {
      await service.dispose();
    }
  });

  it("accepts a legacy desktop profile create and preserves the key on redacted replay", async () => {
    const service = access();
    try {
      const created = await service.call("createProfile", {
        driver: "cursor",
        id: "work",
        displayName: "Work",
      });
      expect(created).toEqual({ id: "work", driver: "grok", displayName: "Work" });
      const withKey = await service.call("setProfileEnvironment", {
        instanceId: created.id,
        environment: { CURSOR_API_KEY: { value: "desktop-grok-fixture" } },
      });
      await expect(
        service.call("setProfileEnvironment", {
          instanceId: created.id,
          environment: { CURSOR_API_KEY: { value: REDACTED_SECRET_VALUE } },
        }),
      ).resolves.toEqual(withKey);
      expect(readFileSync(path, "utf8")).not.toContain("desktop-grok-fixture");
      expect(JSON.stringify(withKey)).not.toContain("desktop-grok-fixture");
    } finally {
      await service.dispose();
    }
  });

  it("keeps stale desktop preference flushes from deleting, undoing, or recreating a profile", async () => {
    const machineCredentials = {
      "fixture-agent": { token: encryptSecret(root, "legacy-machine") },
    };
    writeSharedSettingsFile(path, {
      ...defaultSharedSettings,
      machineSettings: { local: { agentSettings: machineCredentials } },
    });
    const service = access();
    try {
      const beforeCreate = await service.call("getSharedSettings", {});
      const profile = await service.call("createProfile", {
        driver: "grok",
        id: "work",
        displayName: "Work",
        environment: { CURSOR_API_KEY: { value: "desktop-profile-fixture" } },
      });
      const sibling = await service.call("createProfile", {
        driver: "grok",
        id: "work-sdk",
        displayName: "Sibling",
        environment: { CURSOR_API_KEY: { value: "desktop-sibling-fixture", sensitive: true } },
      });
      const siblingSecret = sibling.environment?.CURSOR_API_KEY?.value;
      const sealed = profile.environment?.CURSOR_API_KEY?.value;
      expect(isEncryptedSecret(sealed ?? "")).toBe(true);
      await service.call("setSharedSettings", { ...beforeCreate, themeMode: "light" });
      const saved = await service.call("getSharedSettings", {});
      expect(saved.agentInstances.work).toEqual(profile);
      const baseVisibility = { "grok-sdk": ["base-sdk"], "grok:work-sdk": ["sibling-model"] };
      const visibility = {
        ...baseVisibility,
        "grok:work": ["model"],
        "grok:work-acp": ["work-acp-model"],
      };
      const favorites: SharedSettings["favoriteModels"] = [
        {
          agentKind: "grok:work",
          modelId: "model",
          presentationMode: "gui",
          runtimeVariant: "acp",
        },
        {
          agentKind: "grok:work",
          modelId: "model",
          presentationMode: "gui",
          runtimeVariant: "sdk",
        },
        {
          agentKind: "grok:work-sdk",
          modelId: "model",
          presentationMode: "gui",
          runtimeVariant: "sdk",
        },
      ];
      await service.call("setSharedSettings", {
        ...saved,
        hiddenModels: visibility,
        favoriteModels: favorites,
        recentModels: favorites,
        providerOrder: ["grok", "grok:work"],
      });
      await service.editSettingsField("machineSettings", () => ({
        local: { hiddenModels: visibility, agentSettings: machineCredentials },
      }));
      const stale = await service.call("getSharedSettings", {});
      const snapshot = await service.call("settingsTransactionSnapshot", {});
      const profileSubject = { kind: "entry", field: "agentInstances", key: "work" } as const;
      const profiles = snapshot.settings.agentInstances;
      expect(profiles).toEqual({ work: profile, "work-sdk": sibling });
      expect(JSON.stringify(snapshot)).not.toContain("desktop-profile-fixture");
      expect(JSON.stringify(snapshot)).not.toContain("desktop-sibling-fixture");
      const mapSubject = { kind: "field", field: "agentInstances" } as const;
      await expect(
        service.call("settingsTransactionMutate", {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: snapshot.authorityId,
          edits: [
            settingsEditSchema.parse({
              subject: mapSubject,
              operation: "set",
              expectedRevision: snapshot.revisions[settingsSubjectId(mapSubject)],
              value: {
                ...profiles,
                "work-sdk": {
                  ...sibling,
                  environment: {
                    CURSOR_API_KEY: { value: REDACTED_SECRET_VALUE, sensitive: true },
                  },
                },
              },
            }),
          ],
        }),
      ).rejects.toThrow("not authorized");
      expect(
        (await service.call("settingsTransactionSnapshot", {})).settings.agentInstances,
      ).toEqual(profiles);
      await expect(
        service.call("settingsTransactionMutate", {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: snapshot.authorityId,
          edits: [
            settingsEditSchema.parse({
              subject: profileSubject,
              operation: "set",
              expectedRevision: snapshot.revisions[settingsSubjectId(profileSubject)],
              value: { ...profile, displayName: "Renamed", enabled: false },
            }),
          ],
        }),
      ).resolves.toMatchObject({ status: "committed" });
      await service.call("setSharedSettings", { ...stale, themeMode: "dark" });
      expect((await service.call("getSharedSettings", {})).agentInstances.work).toMatchObject({
        displayName: "Renamed",
        enabled: false,
        environment: { CURSOR_API_KEY: { value: sealed } },
      });

      const beforeDelete = await service.call("settingsTransactionSnapshot", {});
      const removal = removeAgentInstanceSettings(
        beforeDelete.settings,
        beforeDelete.settings.agentInstances.work!,
      );
      await expect(
        service.call("settingsTransactionMutate", {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: beforeDelete.authorityId,
          edits: [
            settingsEditSchema.parse({
              subject: profileSubject,
              operation: "delete",
              expectedRevision: beforeDelete.revisions[settingsSubjectId(profileSubject)],
            }),
            ...AGENT_INSTANCE_REMOVAL_FIELDS.filter(
              (field) =>
                field !== "agentInstances" &&
                JSON.stringify(beforeDelete.settings[field]) !== JSON.stringify(removal[field]),
            ).map((field) => {
              const fieldSubject = { kind: "field", field } as const;
              return settingsEditSchema.parse({
                subject: fieldSubject,
                operation: "set",
                expectedRevision: beforeDelete.revisions[settingsSubjectId(fieldSubject)],
                value: removal[field],
              });
            }),
          ],
        }),
      ).resolves.toMatchObject({ status: "committed" });
      const afterDelete = await service.call("getSharedSettings", {});
      expect(afterDelete.hiddenModels).toEqual(baseVisibility);
      expect(afterDelete.machineSettings.local?.hiddenModels).toEqual(baseVisibility);
      await service.call("setSharedSettings", { ...stale, themeMode: "light" });
      const after = await service.call("getSharedSettings", {});
      expect(after.agentInstances.work).toBeUndefined();
      expect(after.agentInstances["work-sdk"]).toEqual(sibling);
      expect(after.agentInstances["work-sdk"]?.environment?.CURSOR_API_KEY?.value).toBe(
        siblingSecret,
      );
      expect(after.hiddenModels).toEqual(baseVisibility);
      expect(after.machineSettings).toEqual({
        local: { hiddenModels: baseVisibility, agentSettings: machineCredentials },
      });
      expect(after.favoriteModels).toEqual([favorites[2]]);
      expect(after.recentModels).toEqual([favorites[2]]);
      expect(after.providerOrder).toEqual(["grok"]);
      expect(readFileSync(path, "utf8")).not.toContain(sealed ?? "desktop-profile-fixture");
      await service.call("createProfile", {
        driver: "grok",
        id: "work",
        displayName: "Work again",
      });
      const recreated = await service.call("getSharedSettings", {});
      expect(recreated.hiddenModels).toEqual(baseVisibility);
      expect(recreated.machineSettings).toEqual(after.machineSettings);
    } finally {
      await service.dispose();
    }
  });

  it("does not write or notify when an edit is rejected", async () => {
    const service = access();
    try {
      writeSharedSettingsFile(path, { ...defaultSharedSettings, themeMode: "dark" });
      // An equal snapshot is a committed no-op; a rejected command changes nothing.
      await service.call("setSharedSettings", await service.call("getSharedSettings", {}));
      service.onChanged.mockClear();
      const before = readFileSync(path, "utf8");
      await expect(
        service.call("setAgentSecretSetting", { ...secret, key: "unsupported" }),
      ).rejects.toThrow("Unsupported sensitive agent setting");
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(service.onChanged).not.toHaveBeenCalled();
    } finally {
      await service.dispose();
    }
  });

  it("returns a committed edit even when notification and diagnostic callbacks throw", async () => {
    const notificationError = new Error("Fixture renderer notification unavailable");
    const diagnosticError = new Error("Fixture diagnostic observer unavailable");
    const reportError = vi.fn<(error: unknown) => never>(() => {
      throw diagnosticError;
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const service = createBackendSettingsAccess({
      ...admission(),
      settingsPath: () => path,
      onChanged: () => {
        throw notificationError;
      },
      reportError,
    });
    try {
      await expect(service.call("setAgentSecretSetting", secret)).resolves.toMatchObject({
        storedValue: expect.any(String),
      });
      expect(
        ((await service.call("getSharedSettings", {})) as SharedSettings).agentSettings[
          secret.agentKind
        ]?.token,
      ).toEqual(expect.any(String));
      await vi.waitFor(() =>
        expect(
          reportError.mock.calls.filter(([error]) => error === notificationError),
        ).toHaveLength(1),
      );
    } finally {
      warning.mockRestore();
      await service.dispose();
    }
  });

  it("serves the transaction procedures with explicit stale-revision conflicts", async () => {
    const service = access();
    try {
      const snapshot = await service.call("settingsTransactionSnapshot", {});
      expect(snapshot.authorityId).toEqual(expect.any(String));
      expect(snapshot.revisions[settingsSubjectId({ kind: "field", field: "themeMode" })]).toEqual(
        expect.any(String),
      );
      const edit: SettingsEdit = {
        subject: { kind: "field", field: "themeMode" },
        expectedRevision: "missing",
        operation: "set",
        value: "light",
      };
      const stale: SettingsMutation = {
        version: SETTINGS_TRANSACTION_VERSION,
        authorityId: snapshot.authorityId,
        edits: [edit],
      };
      await expect(service.call("settingsTransactionMutate", stale)).resolves.toMatchObject({
        status: "conflict",
        reason: "revision-changed",
      });
      // An unknown authority is refused before any revision comparison.
      await expect(
        service.call("settingsTransactionMutate", { ...stale, authorityId: crypto.randomUUID() }),
      ).resolves.toMatchObject({ status: "conflict", reason: "authority-changed" });
      expect(((await service.call("getSharedSettings", {})) as SharedSettings).themeMode).not.toBe(
        "light",
      );
    } finally {
      await service.dispose();
    }
  });

  it("refuses a settings path outside its explicit leased root", async () => {
    const service = createBackendSettingsAccess({
      ...admission(),
      settingsPath: () => join(root, "foreign.json"),
      onChanged: () => {},
    });
    await expect(service.call("getSharedSettings", {})).rejects.toThrow("leased data root");
    await service.dispose();
    expect(readdirSync(root)).toEqual([]);
  });

  it.each(["lease", "database"])("forwards live %s refusal without writing", async (kind) => {
    const guards = admission();
    const onChanged = vi.fn<() => void>();
    const service = createBackendSettingsAccess({ ...guards, settingsPath: () => path, onChanged });
    await service.call("getSharedSettings", {});
    const guard =
      kind === "lease" ? guards.lease().assertActive : guards.assertPreparedDatabaseForWrite;
    guard.mockImplementation(() => {
      throw new Error("fixture admission lost");
    });
    await expect(service.editSettingsField("themeMode", () => "light")).rejects.toThrow(
      "fixture admission lost",
    );
    expect(readdirSync(root)).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("drains already queued mutations when disposed and rejects new calls", async () => {
    const service = access();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    configureSettingsTestManagedHost(root, {
      beforeReplace: async () => {
        ready.resolve();
        await release.promise;
      },
    });
    try {
      const first = service.editSettingsField("themeMode", () => "light");
      await ready.promise;
      const queued = service.editSettingsField("guiChatFontSize", () => 18);
      // Let the wrapper enqueue the second mutation before closing admission.
      await Promise.resolve();
      const closing = service.dispose();
      await expect(service.call("getSharedSettings", {})).rejects.toThrow("closed");
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: "committed", sequence: 1 });
      await expect(queued).resolves.toMatchObject({ status: "committed", sequence: 2 });
      await closing;
      expect(readSharedSettingsFile(path)).toMatchObject({
        themeMode: "light",
        guiChatFontSize: 18,
      });
    } finally {
      release.resolve();
      await service.dispose();
    }
  });

  it("obtains and captures custody only when the authority first opens", async () => {
    const guards = admission();
    const lease = vi.fn<typeof guards.lease>(guards.lease);
    const service = createBackendSettingsAccess({
      ...guards,
      lease,
      settingsPath: () => path,
      onChanged: () => {},
    });
    expect(lease).not.toHaveBeenCalled();
    await service.call("getSharedSettings", {});
    await service.editSettingsField("themeMode", () => "light");
    expect(lease).toHaveBeenCalledOnce();
    await service.dispose();
  });

  it("fails closed when lazy custody acquisition refuses", async () => {
    const service = createBackendSettingsAccess({
      ...admission(),
      lease: () => {
        throw new Error("fixture custody unavailable");
      },
      settingsPath: () => path,
      onChanged: () => {},
    });
    await expect(service.call("getSharedSettings", {})).rejects.toThrow(
      "fixture custody unavailable",
    );
    await service.dispose();
    expect(readdirSync(root)).toEqual([]);
  });
});
