import { MAX_CUSTOM_THEMES } from "@/shared/customThemes";
import { THEME_SPECS } from "@/renderer/theme/themePresets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginFixture, seedBuiltInPlugins } from "@/renderer/testUtils/plugins";
import type { SharedSettings } from "@/shared/settings";
import { normalizeSharedSettings } from "@/shared/settings";
import {
  applyExternalSharedSettings,
  flushSharedSettings,
  useSharedSettings,
  waitForPendingSharedSettings,
  whenSharedSettingsHydrated,
} from "./sharedSettingsStore";

const originalPoracodeBridge = window.poracode;

describe("sharedSettingsStore", () => {
  afterEach(() => {
    if (originalPoracodeBridge) window.poracode = originalPoracodeBridge;
    else Reflect.deleteProperty(window, "poracode");
  });

  beforeEach(() => {
    localStorage.clear();
    seedBuiltInPlugins();
    useSharedSettings.setState({
      themeMode: "dark",
      themePreset: "default",
      customThemes: [],
      staleThreadUnloadMinutes: 20,
      followUpBehavior: "steer",
      audio: {
        showVoiceInputButton: true,
        microphoneDeviceId: "",
        transcriptionLanguage: "en",
        transcriptionModel: "tiny",
        transcriptionBackend: "transformers",
        hexModel: "parakeet_v3",
        useWebGpu: true,
      },
      providerConfigs: {},
      providerModelPreferences: {},
      agentInstances: {},
      hiddenModels: {},
      agentSettings: {},
      lastPresentationModeByAgent: {},
      disabledAgents: [],
      favoriteModels: [],
      recentModels: [],
      crews: [],
      agentSelectionUsage: [],
      crossagentSelectionUsage: [],
      crossagentRoutingOverrides: [],
      providerOrder: [],
      threadDocksOrder: ["goal", "plan", "agents", "backgroundTasks", "images"],
      sidebarShortcutOrder: ["pullRequests", "githubActions", "schedules"],
      lastUsedProjectDirs: {},
      enabledMcpServers: {},
      installedPlugins: {},
    });
  });

  it("persists a new terminal family once and ignores an unchanged selection", () => {
    useSharedSettings.setState({ terminalFontFamily: "" });
    const writes = vi.spyOn(Storage.prototype, "setItem");
    useSharedSettings.getState().setTerminalFontFamily("Menlo");
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!)).toMatchObject({
      terminalFontFamily: "Menlo",
    });
    writes.mockClear();
    useSharedSettings.getState().setTerminalFontFamily("Menlo");
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("persists usageDisplayMode once and ignores an unchanged selection", () => {
    useSharedSettings.setState({ usageDisplayMode: "used" });
    const writes = vi.spyOn(Storage.prototype, "setItem");
    useSharedSettings.getState().setUsageDisplayMode("remaining");
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!)).toMatchObject({
      usageDisplayMode: "remaining",
    });
    writes.mockClear();
    useSharedSettings.getState().setUsageDisplayMode("remaining");
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("persists colorfulProjectBadges once and ignores an unchanged selection", () => {
    useSharedSettings.setState({ colorfulProjectBadges: false });
    const writes = vi.spyOn(Storage.prototype, "setItem");
    try {
      useSharedSettings.getState().setColorfulProjectBadges(true);
      expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!)).toMatchObject({
        colorfulProjectBadges: true,
      });
      writes.mockClear();
      useSharedSettings.getState().setColorfulProjectBadges(true);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
      useSharedSettings.setState({ colorfulProjectBadges: false });
    }
  });

  it("defaults theme to dark", () => {
    expect(useSharedSettings.getState().themeMode).toBe("dark");
  });

  it("ignores non-finite interfaceContrast values without persisting", () => {
    useSharedSettings.setState({ interfaceContrast: 110 });
    const writes = vi.spyOn(Storage.prototype, "setItem");
    try {
      useSharedSettings.getState().setInterfaceContrast(Number.NaN);
      useSharedSettings.getState().setInterfaceContrast(Number.POSITIVE_INFINITY);
      expect(useSharedSettings.getState().interfaceContrast).toBe(110);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
      useSharedSettings.setState({ interfaceContrast: 100 });
    }
  });

  it("upserts and deletes saved crews through shared settings persistence", () => {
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
    useSharedSettings.getState().upsertCrew(crew);
    expect(useSharedSettings.getState().crews).toMatchObject([{ ...crew }]);
    expect(useSharedSettings.getState().crews[0]?.updatedAt).toEqual(expect.any(Number));
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!).crews).toHaveLength(1);
    useSharedSettings.getState().upsertCrew({ ...crew, name: "Renamed crew" });
    expect(useSharedSettings.getState().crews).toHaveLength(1);
    expect(useSharedSettings.getState().crews[0]?.name).toBe("Renamed crew");
    useSharedSettings.getState().deleteCrew("ship");
    expect(useSharedSettings.getState().crews).toEqual([]);
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!).crews).toEqual([]);
  });

  it("switches theme mode", () => {
    useSharedSettings.getState().setThemeMode("light");
    expect(useSharedSettings.getState().themeMode).toBe("light");
  });

  it("rejects a new theme at the limit while allowing an existing theme to be edited", () => {
    const themes = Array.from({ length: MAX_CUSTOM_THEMES }, (_, index) => ({
      ...THEME_SPECS[0]!,
      version: 1 as const,
      id: `custom:theme-${index}`,
      label: `Theme ${index}`,
    }));
    useSharedSettings.setState({ customThemes: themes, themePreset: themes[0]!.id });
    expect(
      useSharedSettings.getState().saveCustomTheme({ ...themes[0]!, id: "custom:overflow" }),
    ).toBe(false);
    expect(useSharedSettings.getState().themePreset).toBe(themes[0]!.id);
    expect(
      useSharedSettings.getState().saveCustomTheme({ ...themes[0]!, label: "Edited theme" }),
    ).toBe(true);
    expect(useSharedSettings.getState().customThemes).toHaveLength(MAX_CUSTOM_THEMES);
    expect(useSharedSettings.getState().customThemes[0]!.label).toBe("Edited theme");
  });

  it("updates the Windows shell path and arguments", () => {
    useSharedSettings.getState().setWindowsShellPath("C:\\Tools\\pwsh.exe");
    useSharedSettings.getState().setWindowsInternalShellPath("C:\\Tools\\pwsh-preview.exe");
    useSharedSettings.getState().setWindowsShellArguments("-NoProfile");

    expect(useSharedSettings.getState()).toMatchObject({
      windowsShellPath: "C:\\Tools\\pwsh.exe",
      windowsInternalShellPath: "C:\\Tools\\pwsh-preview.exe",
      windowsShellArguments: "-NoProfile",
    });
  });

  it("clamps Windows shell arguments to the shared settings maximum", () => {
    useSharedSettings.getState().setWindowsShellArguments("x".repeat(8_193));
    expect(useSharedSettings.getState().windowsShellArguments).toHaveLength(8_192);
  });

  it("exposes pending settings persistence as a launch barrier", async () => {
    let finishWrite!: () => void;
    const setSharedSettings = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    );
    window.poracode = { setSharedSettings } as unknown as typeof window.poracode;

    useSharedSettings.getState().setThemeMode("dark");
    let barrierFinished = false;
    const barrier = waitForPendingSharedSettings().then(() => {
      barrierFinished = true;
    });
    await Promise.resolve();

    expect(setSharedSettings).toHaveBeenCalledOnce();
    expect(barrierFinished).toBe(false);
    finishWrite();
    await barrier;
    expect(barrierFinished).toBe(true);
  });

  it("keeps the owner write when the local settings cache cannot be stored", async () => {
    const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(() =>
      Promise.resolve(),
    );
    window.poracode = { setSharedSettings } as unknown as typeof window.poracode;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    try {
      expect(() => useSharedSettings.getState().setThemeMode("dark")).not.toThrow();
    } finally {
      setItem.mockRestore();
    }
    await waitForPendingSharedSettings();
    expect(setSharedSettings).toHaveBeenCalledOnce();
  });

  it("rejects an explicit persistence confirmation when the queued host write failed", async () => {
    let rejectWrite!: (error: unknown) => void;
    const refusal = new Error("Profile dependency is unavailable");
    let ownerSettings = normalizeSharedSettings({ themeMode: "system" });
    let refuse = true;
    const setSharedSettings = async (settings: SharedSettings) => {
      if (refuse) {
        return new Promise<void>((_resolve, reject) => {
          rejectWrite = reject;
        });
      }
      ownerSettings = settings;
    };
    window.poracode = { setSharedSettings } as unknown as typeof window.poracode;
    applyExternalSharedSettings(ownerSettings);
    useSharedSettings.getState().setThemeMode("light");
    const confirmation = flushSharedSettings({ requireSuccess: true });
    queueMicrotask(() => rejectWrite(refusal));
    await expect(confirmation).rejects.toBe(refusal);
    // Passive drain callers retain their previous non-throwing contract.
    await expect(waitForPendingSharedSettings()).resolves.toBeUndefined();
    expect(ownerSettings.themeMode).toBe("system");

    applyExternalSharedSettings(ownerSettings);
    expect(useSharedSettings.getState().themeMode).toBe("system");
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings")!)).toMatchObject({
      themeMode: "system",
    });

    refuse = false;
    useSharedSettings.getState().setScrollSpeed(3);
    await flushSharedSettings({ requireSuccess: true });
    expect(ownerSettings).toMatchObject({ themeMode: "system", scrollSpeed: 3 });
  });

  it("serializes whole-document writes and coalesces queued updates to the newest state", async () => {
    let releaseFirst!: () => void;
    let releaseLast!: () => void;
    let lastStarted!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const lastWrite = new Promise<void>((resolve) => {
      releaseLast = resolve;
    });
    const lastRequest = new Promise<void>((resolve) => {
      lastStarted = resolve;
    });
    const commits: Array<Pick<SharedSettings, "themeMode" | "scrollSpeed">> = [];
    const setSharedSettings = async ({ themeMode, scrollSpeed }: SharedSettings) => {
      if (themeMode === "light") {
        await firstWrite;
      } else if (themeMode === "dark") {
        lastStarted();
        await lastWrite;
      }
      commits.push({ themeMode, scrollSpeed });
    };
    window.poracode = { setSharedSettings } as unknown as typeof window.poracode;
    applyExternalSharedSettings(normalizeSharedSettings({ themeMode: "system", scrollSpeed: 1 }));

    useSharedSettings.getState().setThemeMode("light");
    useSharedSettings.getState().setThemeMode("system");
    useSharedSettings.getState().setScrollSpeed(3);
    useSharedSettings.getState().setThemeMode("dark");
    let drained = false;
    const barrier = waitForPendingSharedSettings().then(() => {
      drained = true;
    });
    // Even the last request must wait until the first is committed.
    let lastDispatched = false;
    void lastRequest.then(() => {
      lastDispatched = true;
    });
    await Promise.resolve();
    expect(lastDispatched).toBe(false);
    expect(commits).toEqual([]);

    releaseFirst();
    await lastRequest;
    expect(commits).toEqual([{ themeMode: "light", scrollSpeed: 1 }]);
    expect(drained).toBe(false);
    releaseLast();
    await barrier;
    expect(commits).toEqual([
      { themeMode: "light", scrollSpeed: 1 },
      { themeMode: "dark", scrollSpeed: 3 },
    ]);
  });

  it("updates the stale thread unload timing", () => {
    useSharedSettings.getState().setStaleThreadUnloadMinutes(30);
    expect(useSharedSettings.getState().staleThreadUnloadMinutes).toBe(30);
  });

  it("marks owner-pushed settings hydrated without echo", async () => {
    const ownerThemes: SharedSettings["themeMode"][] = [];
    const setSharedSettings = async ({ themeMode }: SharedSettings) => {
      ownerThemes.push(themeMode);
    };
    window.poracode = { setSharedSettings } as unknown as typeof window.poracode;
    useSharedSettings.getState().setThemeMode("system");
    await waitForPendingSharedSettings();
    expect(ownerThemes).toEqual(["system"]);

    useSharedSettings.setState({ sharedSettingsHydrated: false });
    let done = false;
    const waiter = whenSharedSettingsHydrated().then(() => {
      done = true;
    });
    applyExternalSharedSettings({ themeMode: "light" });
    await waiter;
    await waitForPendingSharedSettings();
    expect(done).toBe(true);
    expect(useSharedSettings.getState()).toMatchObject({
      themeMode: "light",
      sharedSettingsHydrated: true,
    });
    expect(ownerThemes).toEqual(["system"]);
  });

  it("updates and persists follow-up behavior", () => {
    useSharedSettings.getState().setFollowUpBehavior("queue");

    expect(useSharedSettings.getState().followUpBehavior).toBe("queue");
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "null")).toMatchObject({
      followUpBehavior: "queue",
    });
  });

  it("shows and hides sidebar shortcuts", () => {
    useSharedSettings.setState({ sidebarHiddenShortcuts: ["githubActions"] });

    useSharedSettings.getState().setSidebarShortcutVisible("githubActions", true);
    expect(useSharedSettings.getState().sidebarHiddenShortcuts).toEqual([]);

    useSharedSettings.getState().setSidebarShortcutVisible("schedules", false);
    expect(useSharedSettings.getState().sidebarHiddenShortcuts).toEqual(["schedules"]);
  });

  it("reorders sidebar shortcuts and keeps every supported shortcut", () => {
    useSharedSettings.getState().setSidebarShortcutOrder(["schedules", "pullRequests"]);

    expect(useSharedSettings.getState().sidebarShortcutOrder).toEqual([
      "schedules",
      "pullRequests",
      "githubActions",
    ]);
  });

  it("persists pin, hide, and reorder without enabling unselected settings pages", () => {
    useSharedSettings.setState({ sidebarHiddenShortcuts: ["githubActions"] });
    const state = useSharedSettings.getState();
    state.setSidebarShortcutVisible("settings:profile", true);
    expect(useSharedSettings.getState().sidebarShortcutOrder).toContain("settings:profile");
    expect(useSharedSettings.getState().sidebarHiddenShortcuts).not.toContain("settings:profile");
    state.setSidebarShortcutOrder(["settings:profile", "schedules", "settings:appearance"]);
    expect(useSharedSettings.getState().sidebarHiddenShortcuts).toContain("settings:appearance");
    state.setSidebarShortcutVisible("settings:profile", false);
    expect(JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "null")).toMatchObject({
      sidebarShortcutOrder: [
        "settings:profile",
        "schedules",
        "settings:appearance",
        "pullRequests",
        "githubActions",
      ],
      sidebarHiddenShortcuts: ["githubActions", "settings:appearance", "settings:profile"],
    });
    state.setSidebarShortcutVisible("settings:profile", true);
    expect(useSharedSettings.getState().sidebarShortcutOrder[0]).toBe("settings:profile");
    const before = useSharedSettings.getState();
    state.setSidebarShortcutVisible("settings:profile", true);
    expect(useSharedSettings.getState()).toBe(before);
  });

  it("reorders thread docks and keeps every supported dock", () => {
    useSharedSettings.getState().setThreadDocksOrder(["backgroundTasks", "plan"]);

    expect(useSharedSettings.getState().threadDocksOrderCustomized).toBe(true);
    expect(useSharedSettings.getState().threadDocksOrder).toEqual([
      "backgroundTasks",
      "plan",
      "vision",
      "goal",
      "agents",
      "crossagents",
      "workflows",
      "changes",
      "info",
      "context",
      "usage",
      "images",
      "files",
      "artifacts",
    ]);
  });

  it("persists crew shortcuts independently of roster edits and removes recent without deleting the crew", () => {
    const crew = {
      id: "ship",
      name: "Ship crew",
      policy: "crew-only" as const,
      lead: { agentKind: "example", model: "lead" },
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "example", model: "helper" } },
      ],
    };
    const settings = useSharedSettings.getState();
    settings.upsertCrew(crew);
    settings.setCrewFavorite(crew.id, true);
    settings.setCrewLastUsedAt(crew.id, 123);
    settings.upsertCrew({ ...crew, name: "Renamed" });
    const disk = () =>
      normalizeSharedSettings(JSON.parse(localStorage.getItem("poracode-shared-settings")!));
    expect(disk().crews[0]).toMatchObject({ name: "Renamed", favorite: true, lastUsedAt: 123 });
    settings.setCrewLastUsedAt(crew.id, null);
    expect(disk().crews[0]).not.toHaveProperty("lastUsedAt");
    expect(disk().crews[0]?.favorite).toBe(true);
    settings.setCrewFavorite(crew.id, false);
    expect(disk().crews[0]?.favorite).toBe(false);
    settings.setCrewFavorite("deleted", true);
    settings.setCrewLastUsedAt("deleted", 456);
    expect(disk().crews).toHaveLength(1);
  });

  it("records a crew launch as one recent shortcut while counting its lead usage", () => {
    const crew = {
      id: "ship",
      name: "Ship crew",
      policy: "crew-only" as const,
      lead: { agentKind: "example", model: "lead" },
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "example", model: "helper" } },
      ],
    };
    useSharedSettings.getState().upsertCrew(crew);
    useSharedSettings.getState().pushRecentModel("example", "lead", "gui", "high", false, crew.id);
    expect(useSharedSettings.getState().recentModels).toEqual([]);
    expect(useSharedSettings.getState().crews[0]?.lastUsedAt).toEqual(expect.any(Number));
    expect(useSharedSettings.getState().agentSelectionUsage[0]).toMatchObject({
      modelId: "lead",
      count: 1,
    });
    useSharedSettings
      .getState()
      .pushRecentModel("example", "lead", "gui", "high", false, "deleted");
    expect(useSharedSettings.getState().recentModels[0]?.modelId).toBe("lead");
  });

  it("updates audio settings", () => {
    useSharedSettings.getState().setAudioSetting("transcriptionLanguage", "es");
    expect(useSharedSettings.getState().audio.transcriptionLanguage).toBe("es");
  });

  it("counts repeated normal composer selections for Crossagents fallback ranking", () => {
    const state = useSharedSettings.getState();
    state.pushRecentModel("kimi", "k3", "gui", "max", false);
    state.pushRecentModel("kimi", "k3", "gui", "max", false);

    expect(useSharedSettings.getState().agentSelectionUsage).toEqual([
      expect.objectContaining({
        agentKind: "kimi",
        modelId: "k3",
        effort: "max",
        fast: false,
        count: 2,
      }),
    ]);
  });

  it("updates provider config when only context size, fast, and thinking change", () => {
    useSharedSettings.getState().setProviderConfig("claude", {
      model: "claude-opus-4-7",
      effort: "high",
      contextSize: "1m",
      mode: "agent",
      approvalPolicy: "auto",
    });

    useSharedSettings.getState().setProviderConfig("claude", {
      model: "claude-opus-4-7",
      effort: "high",
      contextSize: "200k",
      fast: true,
      thinking: true,
      mode: "agent",
      approvalPolicy: "auto",
    });

    expect(useSharedSettings.getState().providerConfigs.claude).toMatchObject({
      contextSize: "200k",
      fast: true,
      thinking: true,
    });
  });

  it("keeps effort and Fast preferences independent for subprovider model ids", () => {
    const state = useSharedSettings.getState();
    state.setProviderModelPreference("opencode", "openai/gpt-5.6-sol", {
      effort: "high",
      fast: false,
    });
    state.setProviderModelPreference("opencode", "openai/gpt-5.6-luna", {
      effort: "max",
      fast: true,
    });
    state.setProviderModelPreference("opencode", "github-copilot/gpt-5.6-luna", {
      effort: "medium",
      fast: false,
    });
    state.setProviderModelPreference("codex", "openai/gpt-5.6-luna", {
      effort: "low",
      fast: false,
    });

    expect(useSharedSettings.getState().providerModelPreferences.opencode).toEqual({
      "openai/gpt-5.6-sol": { effort: "high", fast: false },
      "openai/gpt-5.6-luna": { effort: "max", fast: true },
      "github-copilot/gpt-5.6-luna": { effort: "medium", fast: false },
    });
    expect(useSharedSettings.getState().providerModelPreferences.codex).toEqual({
      "openai/gpt-5.6-luna": { effort: "low", fast: false },
    });
  });

  it("preserves the last experiment judge configuration", () => {
    useSharedSettings
      .getState()
      .setExperimentJudgeConfig("claude", "claude-opus-4-8", "high", true);

    expect(useSharedSettings.getState()).toMatchObject({
      experimentJudgeProvider: "claude",
      experimentJudgeModel: "claude-opus-4-8",
      experimentJudgeEffort: "high",
      experimentJudgeFast: true,
    });
  });

  it("records the last-used project directory per runtime key", () => {
    useSharedSettings.getState().setLastUsedProjectDir("native", "/Users/me/code");
    useSharedSettings.getState().setLastUsedProjectDir("Ubuntu", "\\\\wsl.localhost\\Ubuntu\\home");

    expect(useSharedSettings.getState().lastUsedProjectDirs).toEqual({
      native: "/Users/me/code",
      Ubuntu: "\\\\wsl.localhost\\Ubuntu\\home",
    });
  });

  it("overwrites the directory for an existing runtime key", () => {
    useSharedSettings.getState().setLastUsedProjectDir("native", "/Users/me/a");
    useSharedSettings.getState().setLastUsedProjectDir("native", "/Users/me/b");

    expect(useSharedSettings.getState().lastUsedProjectDirs.native).toBe("/Users/me/b");
  });

  it("persists plugin lifecycle and contribution mutations", () => {
    const persistedPlugins = () =>
      JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "null").installedPlugins;

    useSharedSettings.getState().installPlugin(pluginFixture("browser-tools"));
    expect(persistedPlugins()).toEqual({
      "browser-tools": {
        version: pluginFixture("browser-tools").manifest.version,
        enabled: true,
        disabledSkillIds: [],
        disabledMcpServerNames: [],
      },
    });

    useSharedSettings.getState().setPluginEnabled(pluginFixture("browser-tools"), false);
    useSharedSettings
      .getState()
      .setPluginSkillEnabled(pluginFixture("browser-tools"), "browser-control", false);
    expect(persistedPlugins()["browser-tools"]).toEqual({
      version: pluginFixture("browser-tools").manifest.version,
      enabled: false,
      disabledSkillIds: ["browser-control"],
      disabledMcpServerNames: [],
    });

    useSharedSettings.getState().uninstallPlugin(pluginFixture("browser-tools"));
    expect(useSharedSettings.getState().installedPlugins).toEqual({});
    expect(persistedPlugins()).toEqual({});
  });

  it("reorders existing saved favorites, persists their unchanged shape and ignores stale or unchanged moves", () => {
    const saved = normalizeSharedSettings({
      favoriteModels: [
        { agentKind: "agent", modelId: "first", presentationMode: "terminal" },
        { agentKind: "agent", modelId: "other-mode", presentationMode: "gui" },
        { agentKind: "agent", modelId: "last", presentationMode: "terminal" },
      ],
    }).favoriteModels;
    const ordered = [saved[2]!, saved[0]!];
    const expected = structuredClone([saved[2]!, saved[1]!, saved[0]!]);
    useSharedSettings.setState({ favoriteModels: saved });
    useSharedSettings.getState().reorderFavoriteModels(ordered);
    expect(useSharedSettings.getState().favoriteModels).toEqual(expected);
    const disk = JSON.parse(localStorage.getItem("poracode-shared-settings")!);
    expect(normalizeSharedSettings(disk).favoriteModels).toEqual(expected);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    useSharedSettings.getState().reorderFavoriteModels(ordered);
    expect(writes).not.toHaveBeenCalled();
    // A drag started before a favorite was removed must not restore it, and
    // a newly added favorite must retain its existing slot.
    const added = { agentKind: "agent", modelId: "new", presentationMode: "terminal" as const };
    const expectedAfterStaleMove = structuredClone([saved[0]!, added]);
    useSharedSettings.setState({ favoriteModels: [saved[0]!, added] });
    useSharedSettings.getState().reorderFavoriteModels(ordered);
    expect(useSharedSettings.getState().favoriteModels).toEqual(expectedAfterStaleMove);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("removes saved recent references once while retaining other presentations and usage history", () => {
    const saved = normalizeSharedSettings({
      recentModels: [
        { agentKind: "agent", modelId: "model", presentationMode: "terminal" },
        { agentKind: "agent", modelId: "model", presentationMode: "gui" },
        { agentKind: "other", modelId: "model", presentationMode: "terminal" },
      ],
    }).recentModels;
    const expected = structuredClone(saved.slice(1));
    const expectedUsage = [
      { agentKind: "agent", modelId: "model", fast: false, count: 2, lastUsedAt: 123 },
    ];
    const expectedFavorites = structuredClone([saved[1]!]);
    useSharedSettings.setState({
      recentModels: saved,
      agentSelectionUsage: structuredClone(expectedUsage),
      favoriteModels: structuredClone(expectedFavorites),
    });
    const usage = useSharedSettings.getState().agentSelectionUsage;
    const favorites = useSharedSettings.getState().favoriteModels;
    useSharedSettings.getState().removeRecentModels([saved[0]!]);
    expect(useSharedSettings.getState().recentModels).toEqual(expected);
    const disk = JSON.parse(localStorage.getItem("poracode-shared-settings")!);
    expect(normalizeSharedSettings(disk).recentModels).toEqual(expected);
    expect(useSharedSettings.getState().agentSelectionUsage).toBe(usage);
    expect(useSharedSettings.getState().agentSelectionUsage).toEqual(expectedUsage);
    expect(useSharedSettings.getState().favoriteModels).toBe(favorites);
    expect(useSharedSettings.getState().favoriteModels).toEqual(expectedFavorites);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    useSharedSettings.getState().removeRecentModels([saved[0]!]);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  describe("toggleFavoriteModelAnyMode", () => {
    it("adds a favorite under the fallback mode when none exists", () => {
      const nowFavorite = useSharedSettings
        .getState()
        .toggleFavoriteModelAnyMode("claude", "sonnet", "gui");

      expect(nowFavorite).toBe(true);
      expect(useSharedSettings.getState().favoriteModels).toEqual([
        { agentKind: "claude", modelId: "sonnet", presentationMode: "gui" },
      ]);
    });

    it("removes the favorite when it already exists", () => {
      useSharedSettings.setState({
        favoriteModels: [{ agentKind: "claude", modelId: "sonnet", presentationMode: "terminal" }],
      });

      const nowFavorite = useSharedSettings
        .getState()
        .toggleFavoriteModelAnyMode("claude", "sonnet", "terminal");

      expect(nowFavorite).toBe(false);
      expect(useSharedSettings.getState().favoriteModels).toEqual([]);
    });

    it("removes every stored mode for the model regardless of the fallback mode", () => {
      useSharedSettings.setState({
        favoriteModels: [
          { agentKind: "claude", modelId: "sonnet", presentationMode: "terminal" },
          { agentKind: "claude", modelId: "sonnet", presentationMode: "gui" },
          { agentKind: "codex", modelId: "gpt-5", presentationMode: "terminal" },
        ],
      });

      const nowFavorite = useSharedSettings
        .getState()
        .toggleFavoriteModelAnyMode("claude", "sonnet", "gui");

      expect(nowFavorite).toBe(false);
      expect(useSharedSettings.getState().favoriteModels).toEqual([
        { agentKind: "codex", modelId: "gpt-5", presentationMode: "terminal" },
      ]);
    });
  });

  it("adds and removes Claude profile instances with their profile-scoped settings", () => {
    useSharedSettings.getState().setAgentInstance({
      id: "work",
      driver: "claude",
      displayName: "Work",
      config: { configDir: "~/.poracode/claude-profiles/work" },
    });
    useSharedSettings.setState({
      providerConfigs: {
        claude: { model: "sonnet" },
        "claude:work": { model: "haiku" },
      },
      hiddenModels: { "claude:work": ["sonnet"] },
      agentSettings: { "claude:work": { noFlicker: true } },
      lastPresentationModeByAgent: { "claude:work": "gui" },
      disabledAgents: ["claude:work"],
      favoriteModels: [{ agentKind: "claude:work", modelId: "haiku", presentationMode: "gui" }],
      recentModels: [{ agentKind: "claude:work", modelId: "sonnet", presentationMode: "gui" }],
      providerOrder: ["claude", "claude:work"],
    });

    expect(useSharedSettings.getState().agentInstances.work?.displayName).toBe("Work");

    useSharedSettings.getState().removeAgentInstance("work");

    const state = useSharedSettings.getState();
    expect(state.agentInstances.work).toBeUndefined();
    expect(state.providerConfigs.claude).toEqual({ model: "sonnet" });
    expect(state.providerConfigs["claude:work"]).toBeUndefined();
    expect(state.hiddenModels["claude:work"]).toBeUndefined();
    expect(state.agentSettings["claude:work"]).toBeUndefined();
    expect(state.lastPresentationModeByAgent["claude:work"]).toBeUndefined();
    expect(state.disabledAgents).not.toContain("claude:work");
    expect(state.favoriteModels).toEqual([]);
    expect(state.recentModels).toEqual([]);
    expect(state.providerOrder).toEqual(["claude"]);
  });

  it("removes Cursor profile-scoped settings with the profile instance", () => {
    useSharedSettings.getState().setAgentInstance({
      id: "work",
      driver: "cursor",
      displayName: "Work",
    });
    useSharedSettings.setState({
      agentSettings: { "cursor:work": { structuredRuntime: "sdk" } },
      providerOrder: ["cursor", "cursor:work"],
    });

    useSharedSettings.getState().removeAgentInstance("work");

    expect(useSharedSettings.getState().agentSettings["cursor:work"]).toBeUndefined();
    expect(useSharedSettings.getState().providerOrder).toEqual(["cursor"]);
  });

  describe("host resource admission limits", () => {
    beforeEach(() => {
      useSharedSettings.setState({
        hostResourceAdmission: {
          maxActiveAgentSessions: 0,
          maxActiveTerminalShells: 0,
          maxActiveGenerationHelpers: 0,
        },
      });
    });

    it("updates one execution-slot limit without touching the others", () => {
      const state = useSharedSettings.getState();
      state.setHostResourceAdmissionSetting("maxActiveAgentSessions", 4);
      state.setHostResourceAdmissionSetting("maxActiveTerminalShells", 2);
      state.setHostResourceAdmissionSetting("maxActiveGenerationHelpers", 1);

      expect(useSharedSettings.getState().hostResourceAdmission).toEqual({
        maxActiveAgentSessions: 4,
        maxActiveTerminalShells: 2,
        maxActiveGenerationHelpers: 1,
      });
    });

    it("persists the field and accepts 0 and the maximum safe integer", () => {
      useSharedSettings
        .getState()
        .setHostResourceAdmissionSetting("maxActiveAgentSessions", Number.MAX_SAFE_INTEGER);
      useSharedSettings.getState().setHostResourceAdmissionSetting("maxActiveTerminalShells", 0);

      expect(JSON.parse(localStorage.getItem("poracode-shared-settings") ?? "null")).toMatchObject({
        hostResourceAdmission: {
          maxActiveAgentSessions: Number.MAX_SAFE_INTEGER,
          maxActiveTerminalShells: 0,
          maxActiveGenerationHelpers: 0,
        },
      });
    });

    it("refuses negative, fractional, non-finite, and unsafe values", () => {
      useSharedSettings.setState({
        hostResourceAdmission: {
          maxActiveAgentSessions: 7,
          maxActiveTerminalShells: 7,
          maxActiveGenerationHelpers: 7,
        },
      });
      const setLimit = useSharedSettings.getState().setHostResourceAdmissionSetting;

      setLimit("maxActiveAgentSessions", -1);
      setLimit("maxActiveAgentSessions", 1.5);
      setLimit("maxActiveAgentSessions", Number.NaN);
      setLimit("maxActiveAgentSessions", Number.POSITIVE_INFINITY);
      setLimit("maxActiveAgentSessions", Number.MAX_SAFE_INTEGER + 1);

      expect(useSharedSettings.getState().hostResourceAdmission.maxActiveAgentSessions).toBe(7);
    });

    it("keeps configured limits when an older whole snapshot omits the field", () => {
      useSharedSettings.getState().setHostResourceAdmissionSetting("maxActiveAgentSessions", 3);

      applyExternalSharedSettings({ themeMode: "light" });

      expect(useSharedSettings.getState().hostResourceAdmission.maxActiveAgentSessions).toBe(3);
    });

    it("preserves unknown sub-keys of a newer writer across an edit", () => {
      useSharedSettings.setState({
        hostResourceAdmission: {
          maxActiveAgentSessions: 1,
          maxActiveTerminalShells: 1,
          maxActiveGenerationHelpers: 1,
          futureAdmissionKnob: 9,
        } as SharedSettings["hostResourceAdmission"],
      });

      useSharedSettings.getState().setHostResourceAdmissionSetting("maxActiveAgentSessions", 5);

      expect(useSharedSettings.getState().hostResourceAdmission).toMatchObject({
        futureAdmissionKnob: 9,
        maxActiveAgentSessions: 5,
      });
    });

    it("forwards the field through the persistence bridge", async () => {
      const setSharedSettings = vi.fn<() => Promise<void>>(() => Promise.resolve());
      window.poracode = { setSharedSettings } as unknown as typeof window.poracode;

      useSharedSettings.getState().setHostResourceAdmissionSetting("maxActiveTerminalShells", 6);
      await waitForPendingSharedSettings();

      expect(setSharedSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          hostResourceAdmission: expect.objectContaining({ maxActiveTerminalShells: 6 }),
        }),
      );
    });
  });

  describe("news line settings", () => {
    beforeEach(() => {
      useSharedSettings.setState({
        newsLineEnabled: true,
        newsLineActivity: true,
        dismissedPromotions: [],
      });
    });

    it("persists a promotion dismissal once and ignores repeats", async () => {
      const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(() =>
        Promise.resolve(),
      );
      window.poracode = { setSharedSettings } as unknown as typeof window.poracode;

      useSharedSettings.getState().dismissPromotion("github-star");
      await waitForPendingSharedSettings();
      useSharedSettings.getState().dismissPromotion("github-star");
      await waitForPendingSharedSettings();

      expect(useSharedSettings.getState().dismissedPromotions).toEqual(["github-star"]);
      expect(setSharedSettings).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ dismissedPromotions: ["github-star"] }),
      );
    });

    it("persists the news line toggles", async () => {
      const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(() =>
        Promise.resolve(),
      );
      window.poracode = { setSharedSettings } as unknown as typeof window.poracode;

      useSharedSettings.getState().setNewsLineActivity(false);
      useSharedSettings.getState().setNewsLineEnabled(false);
      await waitForPendingSharedSettings();

      expect(setSharedSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ newsLineEnabled: false, newsLineActivity: false }),
      );
    });
  });

  describe("hiddenModels batching and external sync stability", () => {
    it("batches multiple hiddenModels keys into one persist write and skips unchanged updates", async () => {
      const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(() =>
        Promise.resolve(),
      );
      window.poracode = { setSharedSettings } as unknown as typeof window.poracode;
      const writes = vi.spyOn(Storage.prototype, "setItem");

      try {
        useSharedSettings.getState().setHiddenModelsBatch(
          new Map([
            ["orbit", ["m1"]],
            ["orbit-acp", ["m1", "m2"]],
          ]),
        );
        await waitForPendingSharedSettings();

        expect(useSharedSettings.getState().hiddenModels).toEqual({
          orbit: ["m1"],
          "orbit-acp": ["m1", "m2"],
        });
        expect(writes).toHaveBeenCalledOnce();
        expect(setSharedSettings).toHaveBeenCalledOnce();

        writes.mockClear();
        setSharedSettings.mockClear();
        useSharedSettings.getState().setHiddenModelsBatch(
          new Map([
            ["orbit", ["m1"]],
            ["orbit-acp", ["m1", "m2"]],
          ]),
        );
        await waitForPendingSharedSettings();

        expect(writes).not.toHaveBeenCalled();
        expect(setSharedSettings).not.toHaveBeenCalled();
      } finally {
        writes.mockRestore();
      }
    });

    it("preserves references and skips unrelated subscribers on equal external snapshots", () => {
      const hidden = { orbit: ["m1"] };
      const configs = { orbit: { model: "m1" } };
      useSharedSettings.setState({
        themeMode: "dark",
        hiddenModels: hidden,
        providerConfigs: configs,
        sharedSettingsHydrated: true,
      });

      const beforeState = useSharedSettings.getState();
      const subscriber = vi.fn<() => void>();
      const unsubscribe = useSharedSettings.subscribe(subscriber);
      try {
        applyExternalSharedSettings({
          themeMode: "dark",
          hiddenModels: { orbit: ["m1"] },
          providerConfigs: { orbit: { model: "m1" } },
        });
        expect(useSharedSettings.getState()).toBe(beforeState);
        expect(useSharedSettings.getState().hiddenModels).toBe(hidden);
        expect(useSharedSettings.getState().providerConfigs).toBe(configs);
        expect(subscriber).not.toHaveBeenCalled();

        applyExternalSharedSettings({
          themeMode: "dark",
          hiddenModels: { orbit: ["m1", "m2"] },
          providerConfigs: { orbit: { model: "m1" } },
        });
        expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m1", "m2"] });
        expect(useSharedSettings.getState().providerConfigs).toBe(configs);
        expect(subscriber).toHaveBeenCalledOnce();
      } finally {
        unsubscribe();
      }
    });

    it("ignores stale external echoes while a whole-document write is in flight or queued", async () => {
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      let markSecondStarted!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        markSecondStarted = resolve;
      });
      let callCount = 0;
      const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        markSecondStarted();
        return new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
      });
      window.poracode = { setSharedSettings } as unknown as typeof window.poracode;

      // Kick off first write (hiding m1) and second queued write (hiding m1 + m2).
      useSharedSettings.getState().setHiddenModels("orbit", ["m1"]);
      useSharedSettings.getState().setHiddenModels("orbit", ["m1", "m2"]);
      await Promise.resolve();

      // Stale echo from before the local edits must not roll the store back.
      applyExternalSharedSettings({ hiddenModels: { orbit: [] } });
      expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m1", "m2"] });

      releaseFirst();
      await secondStarted;

      // While the queued write is still in flight, an echo of the first write is still ignored.
      applyExternalSharedSettings({ hiddenModels: { orbit: ["m1"] } });
      expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m1", "m2"] });

      releaseSecond();
      await waitForPendingSharedSettings();

      // Once writes have drained, external snapshots apply normally again.
      applyExternalSharedSettings({ hiddenModels: { orbit: ["m3"] } });
      expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m3"] });
    });

    it("reconciles external edits arriving mid-write and skips re-read for matching echoes", async () => {
      let releaseWrite!: () => void;
      const setSharedSettings = vi.fn<(settings: SharedSettings) => Promise<void>>(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          }),
      );
      let serverSettings: Partial<SharedSettings> = {
        themeMode: "light",
        hiddenModels: { orbit: ["m1"] },
      };
      const getSharedSettings = vi.fn<() => Promise<SharedSettings>>(() =>
        Promise.resolve(serverSettings as SharedSettings),
      );
      window.poracode = {
        setSharedSettings,
        getSharedSettings,
      } as unknown as typeof window.poracode;

      useSharedSettings.setState({
        themeMode: "dark",
        hiddenModels: { orbit: [] },
        sharedSettingsHydrated: true,
      });

      // External edit arrives while local write W1 is in flight.
      useSharedSettings.getState().setHiddenModels("orbit", ["m1"]);
      await Promise.resolve();
      applyExternalSharedSettings({ themeMode: "light", hiddenModels: { orbit: ["m1"] } });
      expect(useSharedSettings.getState().themeMode).toBe("dark");

      releaseWrite();
      await waitForPendingSharedSettings();
      await Promise.resolve();
      await Promise.resolve();

      expect(getSharedSettings).toHaveBeenCalledOnce();
      expect(useSharedSettings.getState().themeMode).toBe("light");
      expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m1"] });

      // Matching echo of the final write triggers zero extra getSharedSettings calls.
      getSharedSettings.mockClear();
      useSharedSettings.getState().setHiddenModels("orbit", ["m1", "m2"]);
      await Promise.resolve();
      applyExternalSharedSettings({ themeMode: "light", hiddenModels: { orbit: ["m1", "m2"] } });
      releaseWrite();
      await waitForPendingSharedSettings();
      await Promise.resolve();

      expect(getSharedSettings).not.toHaveBeenCalled();
      expect(useSharedSettings.getState().hiddenModels).toEqual({ orbit: ["m1", "m2"] });
    });
  });
});
