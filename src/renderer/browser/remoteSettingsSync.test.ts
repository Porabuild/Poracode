import { beforeEach, describe, expect, it, vi } from "vitest";
import { pickRemoteSettings, type RemoteSettings, type RemoteSettingsPatch } from "@/shared/remote";
import { defaultSharedSettings } from "@/shared/settings";
import type { SharedSettingsInput } from "@/shared/settings";
import type { RemoteDesktopClient } from "@/shared/remote/client";

// applyDesktopSettings mirrors into the shared store; stub it so these tests
// exercise only the push-ordering state machine.
const h = vi.hoisted(() => ({
  applyExternalSharedSettings: vi.fn<() => void>(),
  toastDanger: vi.fn<(message: string) => void>(),
  localUsage: undefined as SharedSettingsInput["usage"] | undefined,
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  applyExternalSharedSettings: h.applyExternalSharedSettings,
  useSharedSettings: {
    getState: () => ({ usage: h.localUsage }),
  },
}));
// A refused push reports through a toast; keep the UI library out of these tests.
vi.mock("@heroui/react", () => ({ toast: { danger: h.toastDanger } }));

import {
  applyDesktopSettings,
  refreshDesktopSettings,
  mirrorDesktopSettingsEdit,
  pushDesktopSettingsDiff,
  readDesktopSettingsGeneration,
  resetDesktopSettings,
} from "./remoteSettingsSync";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Only titleGenProvider differs across the pushes; every other remote key stays
// undefined on both sides, so settingChanged() reports no diff for them.
const settings = (provider: string): RemoteSettings =>
  ({ titleGenProvider: provider }) as unknown as RemoteSettings;
const input = (provider: string): SharedSettingsInput =>
  ({ titleGenProvider: provider }) as unknown as SharedSettingsInput;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("pushDesktopSettingsDiff push ordering", () => {
  it("cannot copy a cached experimental choice to a different or older desktop", () => {
    const client = {
      updateSettings: vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(),
    } as unknown as RemoteDesktopClient;
    for (const remote of [
      settings("v0"),
      { ...settings("v0"), bloodHelpersBackend: "rust" as const, bloodFrontend: false },
    ]) {
      applyDesktopSettings(remote);
      pushDesktopSettingsDiff(client, {
        ...input("v0"),
        bloodHelpersBackend: "blood",
        bloodFrontend: true,
      });
    }
    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps PWA microphone and transcription choices device-local", () => {
    applyDesktopSettings(settings("v0"));
    const client = {
      updateSettings: vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(),
    } as unknown as RemoteDesktopClient;
    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      audio: {
        ...defaultSharedSettings.audio,
        microphoneDeviceId: "browser-mic",
        transcriptionBackend: "hex",
        hexModel: "whisper_large_v3_turbo",
      },
    });
    expect(client.updateSettings).not.toHaveBeenCalled();
  });
  it("never sends the device-local terminal family to the paired desktop", () => {
    applyDesktopSettings(settings("v0"));
    const client = {
      updateSettings: vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(),
    } as unknown as RemoteDesktopClient;
    pushDesktopSettingsDiff(client, { ...input("v0"), terminalFontFamily: "Menlo" });
    expect(client.updateSettings).not.toHaveBeenCalled();
    expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(settings("v0"));
    expect(settings("v0")).not.toHaveProperty("terminalFontFamily");
  });
  it.each([
    ["usageDisplayMode", "remaining"],
    ["colorfulProjectBadges", true],
    ["chatWidth", "wide"],
    ["uiDensity", "compact"],
    ["interfaceContrast", 120],
    ["uiFontFamily", "Inter"],
    ["codeFontFamily", "JetBrains Mono"],
    ["codeWordWrap", true],
  ] as const)(
    "keeps %s device-local across remote hydration and edits",
    (settingKey, sampleValue) => {
      const remotePayload = pickRemoteSettings({
        ...defaultSharedSettings,
        titleGenProvider: "v0",
        [settingKey]: sampleValue,
      });
      expect(remotePayload).not.toHaveProperty(settingKey);
      applyDesktopSettings(remotePayload as unknown as RemoteSettings);
      expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(
        expect.not.objectContaining({ [settingKey]: expect.anything() }),
      );
      const client = {
        updateSettings: vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(),
      } as unknown as RemoteDesktopClient;
      pushDesktopSettingsDiff(client, {
        ...defaultSharedSettings,
        titleGenProvider: "v0",
        [settingKey]: sampleValue,
      });
      expect(client.updateSettings).not.toHaveBeenCalled();
    },
  );

  beforeEach(() => {
    resetDesktopSettings();
    h.applyExternalSharedSettings.mockClear();
    h.localUsage = undefined;
  });

  it("keeps usage display fields client-local while pushing host collection policy", async () => {
    const hostUsage = {
      ...defaultSharedSettings.usage,
      showInSidebar: true,
      showEstimatedCost: false,
      sidebarHiddenProviders: [],
      collapsedProviders: [],
      providerOrder: ["host-order"],
      selectedRingGroups: { fixture: "host-ring" },
      autoRefresh: true,
      refreshIntervalMinutes: 5,
      disabledProviders: ["fixture"],
      providerRefreshIntervals: { fixture: 10 },
    };
    h.localUsage = {
      ...defaultSharedSettings.usage,
      showInSidebar: false,
      showEstimatedCost: true,
      sidebarHiddenProviders: ["local-only"],
      collapsedProviders: ["collapsed-local"],
      providerOrder: ["local-order"],
      selectedRingGroups: { fixture: "local-ring" },
    };
    const remote = { ...settings("owner"), usage: hostUsage };
    applyDesktopSettings(remote);

    // Hydrating host usage merges host collection policy with this client's display preferences.
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({
      ...settings("owner"),
      usage: {
        ...hostUsage,
        showInSidebar: false,
        showEstimatedCost: true,
        sidebarHiddenProviders: ["local-only"],
        collapsedProviders: ["collapsed-local"],
        providerOrder: ["local-order"],
        selectedRingGroups: { fixture: "local-ring" },
      },
    });

    // Display-only edits stay on this client and never push to the host.
    const ownerClient = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(),
    };
    pushDesktopSettingsDiff(ownerClient as unknown as RemoteDesktopClient, {
      ...input("owner"),
      usage: {
        ...hostUsage,
        showInSidebar: false,
        showEstimatedCost: true,
        sidebarHiddenProviders: ["fixture"],
        collapsedProviders: ["fixture"],
        providerOrder: ["client-order"],
        selectedRingGroups: { fixture: "client-ring" },
      },
    });
    expect(ownerClient.updateSettings).not.toHaveBeenCalled();

    // Collection-policy edits push to the host while preserving the host's wire display fields.
    const nextWireUsage = {
      ...hostUsage,
      autoRefresh: false,
      refreshIntervalMinutes: 15,
    };
    ownerClient.updateSettings.mockResolvedValue({ ...remote, usage: nextWireUsage });
    pushDesktopSettingsDiff(ownerClient as unknown as RemoteDesktopClient, {
      ...input("owner"),
      usage: {
        ...hostUsage,
        showInSidebar: false,
        showEstimatedCost: true,
        sidebarHiddenProviders: ["fixture"],
        collapsedProviders: ["fixture"],
        providerOrder: ["client-order"],
        selectedRingGroups: { fixture: "client-ring" },
        autoRefresh: false,
        refreshIntervalMinutes: 15,
      },
    });
    expect(ownerClient.updateSettings).toHaveBeenCalledExactlyOnceWith({ usage: nextWireUsage });
    const actualUsage = ownerClient.updateSettings.mock.calls[0]![0].usage;
    expect(actualUsage?.autoRefresh).toBe(false);
    expect(actualUsage?.refreshIntervalMinutes).toBe(15);
    expect(actualUsage?.showInSidebar).toBe(true);
    expect(actualUsage?.showEstimatedCost).toBe(false);
    expect(actualUsage?.providerOrder).toEqual(["host-order"]);
    expect(actualUsage?.selectedRingGroups).toEqual({ fixture: "host-ring" });
    await flush();
  });

  it("hydrates the desktop's persistent composer MCP toggles", () => {
    const remote = {
      ...settings("v0"),
      enabledMcpServers: { browser: true, crossagents: false, "computer-use": true },
      disabledBuiltInMcpServers: { chrome: true },
    } as RemoteSettings;

    applyDesktopSettings(remote);

    expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(remote);
  });

  it("hydrates additive desktop search preferences when the host provides them", () => {
    const remote = {
      ...settings("v0"),
      searchUseIgnoreFiles: false,
      searchExclude: { "**/generated": true },
      crossagentPausedProviders: ["example"],
      crossagentHiddenModels: { example: ["mini"] },
    } as RemoteSettings;

    applyDesktopSettings(remote);

    expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(remote);
  });

  it("does not push additive preferences omitted by an older host", () => {
    applyDesktopSettings(settings("v0"));
    const client = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(),
    } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      searchUseIgnoreFiles: false,
      searchExclude: { "**/generated": true },
      crossagentPausedProviders: ["example"],
      crossagentHiddenModels: { example: ["mini"] },
      autoMarkDoneOnPrMerge: false,
      staleThreadUnloadMinutes: 30,
      hostResourceAdmission: {
        maxActiveAgentSessions: 4,
        maxActiveTerminalShells: 2,
        maxActiveGenerationHelpers: 1,
      },
      windowsShellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      windowsInternalShellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      windowsShellArguments: "-NoProfile",
    } as SharedSettingsInput);

    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("hydrates and forwards additive host lifecycle, admission, and Windows shell settings when advertised", async () => {
    const initial = {
      ...settings("v0"),
      autoMarkDoneOnPrMerge: true,
      staleThreadUnloadMinutes: 60,
      hostResourceAdmission: {
        maxActiveAgentSessions: 0,
        maxActiveTerminalShells: 0,
        maxActiveGenerationHelpers: 0,
      },
      windowsShellPath: "auto",
      windowsInternalShellPath: "auto",
      windowsShellArguments: "",
    } as RemoteSettings;
    applyDesktopSettings(initial);
    expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(initial);

    const nextPatch = {
      autoMarkDoneOnPrMerge: false,
      staleThreadUnloadMinutes: 45,
      hostResourceAdmission: {
        maxActiveAgentSessions: 6,
        maxActiveTerminalShells: 3,
        maxActiveGenerationHelpers: 2,
      },
      windowsShellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      windowsInternalShellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      windowsShellArguments: "-NoProfile",
    };
    const committed = { ...initial, ...nextPatch } as RemoteSettings;
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => committed,
    );
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      ...nextPatch,
    } as SharedSettingsInput);
    await flush();

    expect(updateSettings).toHaveBeenCalledWith(nextPatch);
  });

  it("does not push crews to a host that omitted the additive field", () => {
    applyDesktopSettings(settings("v0"));
    const client = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(),
    } as unknown as RemoteDesktopClient;
    const crew = {
      id: "ship",
      name: "Ship crew",
      lead: { agentKind: "claude", model: "opus-5.5" },
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
      policy: "crew-only" as const,
    };

    pushDesktopSettingsDiff(client, { ...input("v0"), crews: [crew] } as SharedSettingsInput);

    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("forwards saved crew changes when the host advertises the crews field", async () => {
    const crew = {
      id: "ship",
      name: "Ship crew",
      lead: { agentKind: "claude", model: "opus-5.5" },
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
      policy: "crew-only" as const,
    };
    applyDesktopSettings({ ...settings("v0"), crews: [] } as RemoteSettings);
    const committed = { ...settings("v0"), crews: [crew] } as RemoteSettings;
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => committed,
    );
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, { ...input("v0"), crews: [crew] } as SharedSettingsInput);
    await flush();

    expect(updateSettings).toHaveBeenCalledWith({ crews: [crew] });
  });

  it("does not push installedPlugins to a host that omitted the additive field", () => {
    applyDesktopSettings(settings("v0"));
    const client = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(),
    } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      installedPlugins: {
        github: {
          version: "1.0.0",
          enabled: false,
          disabledSkillIds: [],
          disabledMcpServerNames: [],
        },
      },
    } as SharedSettingsInput);

    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("hydrates and forwards installedPlugins when the host advertises the field", async () => {
    const installedPlugins = {
      github: {
        version: "1.0.0",
        enabled: false,
        disabledSkillIds: ["triage"],
        disabledMcpServerNames: [],
      },
    };
    const initial = { ...settings("v0"), installedPlugins: {} } as RemoteSettings;
    applyDesktopSettings(initial);
    expect(h.applyExternalSharedSettings).toHaveBeenCalledWith(initial);

    const committed = { ...settings("v0"), installedPlugins } as RemoteSettings;
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => committed,
    );
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      installedPlugins,
    } as SharedSettingsInput);
    await flush();

    expect(updateSettings).toHaveBeenCalledWith({ installedPlugins });
  });

  it("keeps follow-up behavior and Create PR mode client-local instead of syncing across hosts", () => {
    applyDesktopSettings({
      ...settings("v0"),
      followUpBehavior: "steer",
      prCreateMode: "dialog",
    } as RemoteSettings);
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith(settings("v0"));

    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>();
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      followUpBehavior: "queue",
      prCreateMode: "auto",
    } as SharedSettingsInput);

    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("forwards a persistent composer MCP toggle change to the desktop", async () => {
    applyDesktopSettings({
      ...settings("v0"),
      enabledMcpServers: { browser: true, crossagents: false },
      disabledBuiltInMcpServers: {},
    } as RemoteSettings);
    const committed = {
      ...settings("v0"),
      enabledMcpServers: { browser: true, crossagents: true },
      disabledBuiltInMcpServers: {},
    } as RemoteSettings;
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => committed,
    );
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      enabledMcpServers: committed.enabledMcpServers,
      disabledBuiltInMcpServers: committed.disabledBuiltInMcpServers,
    } as SharedSettingsInput);
    await flush();

    expect(updateSettings).toHaveBeenCalledWith({
      enabledMcpServers: { browser: true, crossagents: true },
    });
  });

  it("forwards worktree placement changes to the selected desktop", async () => {
    applyDesktopSettings({
      ...settings("v0"),
      worktreeStorageMode: "global",
      worktreeBasePath: "D:\\worktrees",
      wslWorktreeBasePath: "/mnt/worktrees",
    } as RemoteSettings);
    const committed = {
      ...settings("v0"),
      worktreeStorageMode: "project-relative",
      worktreeBasePath: "E:\\worktrees",
      wslWorktreeBasePath: "/home/me/worktrees",
    } as RemoteSettings;
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => committed,
    );
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      worktreeStorageMode: committed.worktreeStorageMode,
      worktreeBasePath: committed.worktreeBasePath,
      wslWorktreeBasePath: committed.wslWorktreeBasePath,
    } as SharedSettingsInput);
    await flush();

    expect(updateSettings).toHaveBeenCalledWith({
      worktreeStorageMode: "project-relative",
      worktreeBasePath: "E:\\worktrees",
      wslWorktreeBasePath: "/home/me/worktrees",
    });
  });

  it("an older push's failure does not discard a newer push's committed value", async () => {
    applyDesktopSettings(settings("v0"));

    const first = deferred<RemoteSettings>();
    const second = deferred<RemoteSettings>();
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => settings("committed"),
    );
    updateSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    // Two rapid edits → two concurrent pushes.
    pushDesktopSettingsDiff(client, input("v1"));
    pushDesktopSettingsDiff(client, input("v2"));
    expect(updateSettings).toHaveBeenCalledTimes(2);

    // The newer push resolves first and commits its server value…
    second.resolve(settings("v2-server"));
    await flush();
    // …then the OLDER push fails. It must NOT null the snapshot.
    first.reject(new Error("network blip"));
    await flush();

    // Snapshot survived: a further distinct edit still diffs + forwards
    // (a nulled snapshot would early-return and never call updateSettings).
    pushDesktopSettingsDiff(client, input("v3"));
    expect(updateSettings).toHaveBeenCalledTimes(3);
  });

  it("the latest push's failure still invalidates the snapshot", async () => {
    applyDesktopSettings(settings("v0"));

    const only = deferred<RemoteSettings>();
    const updateSettings = vi.fn<(patch: RemoteSettingsPatch) => Promise<RemoteSettings>>(
      async () => settings("committed"),
    );
    updateSettings.mockReturnValueOnce(only.promise);
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, input("v1"));
    only.reject(new Error("network blip"));
    await flush();
    // Settle the asynchronous recovery (toast + truth refresh) before the next
    // test clears the toast mock; the dynamic imports outlive two macrotasks.
    await vi.waitFor(() => expect(h.toastDanger).toHaveBeenCalled());

    // Snapshot invalidated → next push has nothing to diff against and no-ops
    // until the next hydration restores the desktop's truth.
    pushDesktopSettingsDiff(client, input("v2"));
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it("accepts a new desktop hydration while the previous desktop still has a pending push", async () => {
    applyDesktopSettings(settings("desktop-a"));
    const pending = deferred<RemoteSettings>();
    const client = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(() => pending.promise),
    } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, input("desktop-a-edit"));
    resetDesktopSettings();
    applyDesktopSettings(settings("desktop-b"));

    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith(settings("desktop-b"));
    pending.resolve(settings("late-desktop-a"));
    await flush();

    pushDesktopSettingsDiff(client, input("desktop-b-edit"));
    expect(client.updateSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps host newsLine settings read-only and never pushes local changes", () => {
    const initial = {
      ...settings("v0"),
      newsLineEnabled: false,
      newsLineActivity: false,
    } as RemoteSettings;
    applyDesktopSettings(initial);
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith(settings("v0"));

    const client = {
      updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>(),
    } as unknown as RemoteDesktopClient;
    pushDesktopSettingsDiff(client, {
      ...input("v0"),
      newsLineEnabled: true,
      newsLineActivity: true,
    } as SharedSettingsInput);

    expect(client.updateSettings).not.toHaveBeenCalled();
  });
});

const host = (overrides: object): RemoteSettings =>
  ({ ...settings("v0"), ...overrides }) as unknown as RemoteSettings;
const store = (overrides: object): SharedSettingsInput =>
  ({ ...input("v0"), ...overrides }) as unknown as SharedSettingsInput;
const owner = (reply: RemoteSettings) =>
  ({
    updateSettings: vi.fn<RemoteDesktopClient["updateSettings"]>().mockResolvedValue(reply),
  }) as unknown as RemoteDesktopClient;

describe("paired-host edits on the bridge host", () => {
  beforeEach(() => {
    resetDesktopSettings();
    h.applyExternalSharedSettings.mockClear();
    h.localUsage = undefined;
  });

  it("keeps a paired-host edit when later store edits push again", async () => {
    // A real host always reports `usage`; an additive key missing from its
    // snapshot marks an older host that must not be sent that key.
    const usage = defaultSharedSettings.usage;
    applyDesktopSettings(host({ searchUseIgnoreFiles: true, installedPlugins: {}, usage }));

    // The Search page edits the bridge host through its own client.
    mirrorDesktopSettingsEdit(
      host({ searchUseIgnoreFiles: false, installedPlugins: {}, usage }),
      ["searchUseIgnoreFiles"],
      readDesktopSettingsGeneration(),
    );
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({
      searchUseIgnoreFiles: false,
    });

    // A plugin install pushes through the bridge; its response carries the host's truth.
    const installedPlugins = { github: { enabled: true } };
    const client = owner(host({ searchUseIgnoreFiles: false, installedPlugins, usage }));
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, installedPlugins, usage }),
    );
    expect(client.updateSettings).toHaveBeenCalledExactlyOnceWith({ installedPlugins });
    await flush();

    // The next store edit carries only itself, never the pre-edit search value.
    const withInterval = { ...usage, refreshIntervalMinutes: 15 };
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, installedPlugins, usage: withInterval }),
    );
    expect(client.updateSettings).toHaveBeenLastCalledWith({ usage: withInterval });
  });

  it("mirrors only the keys the edit changed and the host defines", () => {
    const usage = defaultSharedSettings.usage;
    applyDesktopSettings(host({ searchUseIgnoreFiles: true, newsLineEnabled: false, usage }));

    // `crews` is absent on this host and the news line belongs to this client.
    const installedPlugins = { github: { enabled: true } };
    mirrorDesktopSettingsEdit(
      host({
        searchUseIgnoreFiles: false,
        usage,
        newsLineEnabled: true,
        installedPlugins,
      }),
      ["searchUseIgnoreFiles", "crews", "newsLineEnabled", "installedPlugins"],
      readDesktopSettingsGeneration(),
    );
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({
      searchUseIgnoreFiles: false,
      installedPlugins,
    });

    // Mirrored values are the host's own, so a store holding them has nothing to push.
    const client = owner(host({ searchUseIgnoreFiles: false, usage, installedPlugins }));
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, usage, installedPlugins }),
    );
    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("ignores a mirror that started before the bridge switched to another host", () => {
    applyDesktopSettings(host({ searchUseIgnoreFiles: true }));
    const generation = readDesktopSettingsGeneration();
    resetDesktopSettings();
    applyDesktopSettings(host({ titleGenProvider: "v1", searchUseIgnoreFiles: true }));

    mirrorDesktopSettingsEdit(
      host({ titleGenProvider: "v1", searchUseIgnoreFiles: false }),
      ["searchUseIgnoreFiles"],
      generation,
    );
    // Only the two hydrations reached the store, and the old host's edit did
    // not reach the baseline: a store holding the new host's own value has
    // nothing to push.
    expect(h.applyExternalSharedSettings).toHaveBeenCalledTimes(2);
    const client = owner(host({ titleGenProvider: "v1", searchUseIgnoreFiles: true }));
    pushDesktopSettingsDiff(client, store({ titleGenProvider: "v1", searchUseIgnoreFiles: true }));
    expect(client.updateSettings).not.toHaveBeenCalled();
  });

  it("seeds the snapshot from the paired write when nothing is hydrated yet", () => {
    const usage = defaultSharedSettings.usage;
    const after = host({ searchUseIgnoreFiles: false, installedPlugins: {}, usage });

    // The bridge was reset and its host read is still in flight.
    mirrorDesktopSettingsEdit(after, ["searchUseIgnoreFiles"], readDesktopSettingsGeneration());
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({
      titleGenProvider: "v0",
      searchUseIgnoreFiles: false,
      installedPlugins: {},
      usage,
    });

    // Two later store edits: the second must not carry a pre-edit value.
    const installedPlugins = { github: { enabled: true } };
    const client = owner(host({ searchUseIgnoreFiles: false, installedPlugins, usage }));
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, installedPlugins, usage }),
    );
    const withInterval = { ...usage, refreshIntervalMinutes: 15 };
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, installedPlugins, usage: withInterval }),
    );
    expect(client.updateSettings).toHaveBeenNthCalledWith(1, { installedPlugins });
    expect(client.updateSettings).toHaveBeenNthCalledWith(2, { usage: withInterval });
  });

  it("drops a host read issued before a paired write confirmed newer truth", async () => {
    const usage = defaultSharedSettings.usage;
    applyDesktopSettings(host({ searchUseIgnoreFiles: true, usage }));
    // The bridge rebinds and its read of the host is still in flight…
    const reading = deferred<RemoteSettings>();
    const client = {
      settings: vi.fn<RemoteDesktopClient["settings"]>().mockReturnValue(reading.promise),
      updateSettings: vi
        .fn<RemoteDesktopClient["updateSettings"]>()
        .mockResolvedValue(host({ searchUseIgnoreFiles: false, usage })),
    } as unknown as RemoteDesktopClient;
    const refresh = refreshDesktopSettings(client);
    // …when a paired write lands and its response is mirrored.
    mirrorDesktopSettingsEdit(
      host({ searchUseIgnoreFiles: false, usage }),
      ["searchUseIgnoreFiles"],
      readDesktopSettingsGeneration(),
    );
    const applied = h.applyExternalSharedSettings.mock.calls.length;

    // The read settles late with what the host had before the write.
    reading.resolve(host({ searchUseIgnoreFiles: true, usage }));
    await refresh;
    expect(h.applyExternalSharedSettings).toHaveBeenCalledTimes(applied);
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({ searchUseIgnoreFiles: false });

    // So a later store edit carries only itself.
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, usage: { ...usage, refreshIntervalMinutes: 15 } }),
    );
    expect(client.updateSettings).toHaveBeenCalledExactlyOnceWith({
      usage: { ...usage, refreshIntervalMinutes: 15 },
    });
  });

  it("applies a host read issued after a paired write", async () => {
    const usage = defaultSharedSettings.usage;
    applyDesktopSettings(host({ searchUseIgnoreFiles: true, usage }));
    mirrorDesktopSettingsEdit(
      host({ searchUseIgnoreFiles: false, usage }),
      ["searchUseIgnoreFiles"],
      readDesktopSettingsGeneration(),
    );
    const client = {
      settings: vi
        .fn<RemoteDesktopClient["settings"]>()
        .mockResolvedValue(host({ titleGenProvider: "v1", searchUseIgnoreFiles: false, usage })),
    } as unknown as RemoteDesktopClient;

    await refreshDesktopSettings(client);

    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith({
      titleGenProvider: "v1",
      searchUseIgnoreFiles: false,
      usage,
    });
  });

  it("leaves the snapshot alone when the bridge was reset while a host read was in flight", async () => {
    applyDesktopSettings(host({ searchUseIgnoreFiles: true }));
    const reading = deferred<RemoteSettings>();
    const client = {
      settings: vi.fn<RemoteDesktopClient["settings"]>().mockReturnValue(reading.promise),
    } as unknown as RemoteDesktopClient;
    const refresh = refreshDesktopSettings(client);

    resetDesktopSettings();
    reading.resolve(host({ searchUseIgnoreFiles: false }));
    await refresh;

    // Only the first hydration reached the store.
    expect(h.applyExternalSharedSettings).toHaveBeenCalledTimes(1);
  });
});

describe("a refused push", () => {
  const usage = defaultSharedSettings.usage;
  const view = (overrides: object) => ({ titleGenProvider: "v0", ...overrides });
  const edited = (overrides: object) => ({ ...usage, ...overrides });

  beforeEach(() => {
    resetDesktopSettings();
    h.applyExternalSharedSettings.mockClear();
    h.toastDanger.mockClear();
    h.localUsage = undefined;
  });

  it("tells the user and returns the store to the host's truth", async () => {
    const truth = host({ searchUseIgnoreFiles: false, usage });
    applyDesktopSettings(truth);
    const client = {
      updateSettings: vi
        .fn<RemoteDesktopClient["updateSettings"]>()
        .mockRejectedValue(new Error("403")),
      settings: vi.fn<RemoteDesktopClient["settings"]>().mockResolvedValue(truth),
    } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, usage: edited({ refreshIntervalMinutes: 15 }) }),
    );
    await vi.waitFor(() => expect(h.toastDanger).toHaveBeenCalledTimes(1));
    expect(h.applyExternalSharedSettings).toHaveBeenLastCalledWith(
      view({ searchUseIgnoreFiles: false, usage }),
    );
    // The snapshot is back, so a later edit reaches the host again.
    pushDesktopSettingsDiff(
      client,
      store({ searchUseIgnoreFiles: false, usage: edited({ autoRefresh: false }) }),
    );
    expect(client.updateSettings).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(h.toastDanger).toHaveBeenCalledTimes(2));
  });

  it("does not report a superseded push's failure", async () => {
    applyDesktopSettings(host({ usage }));
    const first = deferred<RemoteSettings>();
    const updateSettings = vi
      .fn<RemoteDesktopClient["updateSettings"]>()
      .mockResolvedValue(host({ usage }));
    updateSettings.mockReturnValueOnce(first.promise);
    const client = { updateSettings } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, store({ usage: edited({ autoRefresh: false }) }));
    pushDesktopSettingsDiff(
      client,
      store({ usage: edited({ autoRefresh: false, refreshIntervalMinutes: 15 }) }),
    );
    first.reject(new Error("network blip"));
    await flush();
    await flush();

    expect(h.toastDanger).not.toHaveBeenCalled();
  });

  it("still reports, and stays idle, when the host cannot be read either", async () => {
    applyDesktopSettings(host({ usage }));
    const client = {
      updateSettings: vi
        .fn<RemoteDesktopClient["updateSettings"]>()
        .mockRejectedValue(new Error("offline")),
    } as unknown as RemoteDesktopClient;

    pushDesktopSettingsDiff(client, store({ usage: edited({ autoRefresh: false }) }));
    await vi.waitFor(() => expect(h.toastDanger).toHaveBeenCalledTimes(1));
    // Nothing replaced the invalidated snapshot, so a later edit is not sent.
    pushDesktopSettingsDiff(
      client,
      store({ usage: edited({ autoRefresh: false, refreshIntervalMinutes: 15 }) }),
    );
    expect(client.updateSettings).toHaveBeenCalledTimes(1);
  });
});
