import { create } from "zustand";
import { reconcileAcpRegistryInstalls } from "./reconcileAcpRegistryInstalls";
import { readBridge } from "../bridge";
import {
  bindSharedSettingsBridge,
  cacheSettingsSnapshot,
  hasBridge,
  loadFallbackSettings,
  persistSettings,
  selectSharedSettings,
  startSharedSettingsHydration,
} from "./sharedSettingsBridge";
import { customThemeSchema, MAX_CUSTOM_THEMES, type CustomTheme } from "@/shared/customThemes";
import {
  normalizeSidebarShortcutOrder,
  normalizeKeepAwakeConditions,
  normalizeThreadDocksOrder,
  WINDOWS_SHELL_ARGUMENTS_MAX,
  type ChatWidth,
  type CliPickerTarget,
  type FollowUpBehavior,
  type ThreadDocksPlacement,
  type ThreadDockKind,
  type KeepAwakeCondition,
  type ProviderModelPreference,
  type SidebarShortcutId,
  type SharedSettings,
  type UiDensity,
  type UsageDisplayMode,
} from "@/shared/settings";
import { memorySettingsSchema, type MemorySettings } from "@/shared/memory";
import {
  MAX_SAVED_CREWS,
  normalizeCrewRoles,
  savedCrewSchema,
  type SavedCrew,
} from "@/shared/crew";
import type { AiContentLanguage, LocaleSetting } from "@/shared/locale";
import type {
  GitReviewMode,
  AgentInstanceConfig,
  CommitDefaultAction,
  InstalledAcpRegistryAgent,
  NewThreadMode,
  NotificationFilter,
  PrAutomationMode,
  PrCreateMode,
  PrMergeMethod,
  ProviderDraftConfig,
  TerminalPosition,
  ThemeMode,
  ThreadPresentationMode,
  ThreadRemoveAction,
  WorktreeStorageMode,
  BuiltInMcpServerId,
  McpServer,
  LoadedPlugin,
  Workspace,
} from "@/shared/contracts";
import { isThreadConfigEqual, nextWorkspaceIconId } from "@/shared/contracts";
import {
  installPlugin as addInstalledPlugin,
  setInstalledPluginEnabled as updateInstalledPluginEnabled,
  setPluginMcpServerEnabled as updatePluginMcpServerEnabled,
  setPluginSkillEnabled as updatePluginSkillEnabled,
  uninstallPlugin as removeInstalledPlugin,
} from "@/shared/plugins/catalog";
import { incrementAgentSelectionUsage } from "@/shared/crossagentRanking";
import { reorderModelPickerRefs, type ModelPickerRef } from "@/shared/modelPickerOrder";
import { isSensitiveAgentSetting } from "@/shared/agentSecrets";
import { removeAgentInstanceSettings } from "@/shared/agentInstanceSettings";
import {
  effectiveProviderOrder,
  type MachineScopeMode,
  type MachineScopeModes,
} from "@/shared/machineSettings";

export {
  applyExternalSharedSettings,
  flushSharedSettings,
  waitForPendingSharedSettings,
  whenSharedSettingsHydrated,
} from "./sharedSettingsBridge";

interface SharedSettingsState extends SharedSettings {
  sharedSettingsHydrated: boolean;
  setThemeMode: (mode: ThemeMode) => void;
  setThemePreset: (id: string) => void;
  saveCustomTheme: (theme: CustomTheme) => boolean;
  removeCustomTheme: (id: string) => void;
  setLocale: (locale: LocaleSetting) => void;
  setGitTextLanguage: (value: AiContentLanguage) => void;
  setTerminalPosition: (position: TerminalPosition) => void;
  setWindowsShellPath: (path: string) => void;
  setWindowsInternalShellPath: (path: string) => void;
  setWindowsShellArguments: (args: string) => void;
  setCommitGenConfig: (provider: string, model: string, effort: string, fast: boolean) => void;
  setTitleGenConfig: (provider: string, model: string, effort: string, fast: boolean) => void;
  setConflictResolverConfig: (
    provider: string,
    model: string,
    effort: string,
    fast: boolean,
  ) => void;
  setExperimentJudgeConfig: (
    provider: string,
    model: string,
    effort: string,
    fast: boolean,
  ) => void;
  setMemorySettings: (patch: Partial<MemorySettings>) => void;
  setConflictResolverPresentationMode: (mode: ThreadPresentationMode) => void;
  setWslCommitGenConfig: (provider: string, model: string, effort: string, fast: boolean) => void;
  setWslTitleGenConfig: (provider: string, model: string, effort: string, fast: boolean) => void;
  setWslConflictResolverConfig: (
    provider: string,
    model: string,
    effort: string,
    fast: boolean,
  ) => void;
  setWslConflictResolverPresentationMode: (mode: ThreadPresentationMode) => void;
  setAgentSetting: (agentKind: string, key: string, value: boolean | string) => void;
  setAgentSecretSetting: (agentKind: string, key: string, value: string) => Promise<boolean>;
  setModelHidden: (agentKind: string, modelId: string, hidden: boolean) => void;
  setHiddenModels: (agentKind: string, hiddenIds: string[]) => void;
  setHiddenModelsBatch: (updates: ReadonlyMap<string, readonly string[]>) => void;
  setAgentDisabled: (agentKind: string, disabled: boolean) => void;
  setCrossagentProviderPaused: (agentKind: string, paused: boolean) => void;
  setCrossagentHiddenModels: (agentKind: string, hiddenIds: string[]) => void;
  setProviderOrder: (order: string[]) => void;
  setMachineScopeMode: (domain: keyof MachineScopeModes, mode: MachineScopeMode) => void;
  setMachineProviderOrder: (machineId: string, order: string[]) => void;
  /** Relock: adopt `machineId`'s effective order globally and clear overrides. */
  lockProviderOrderToMachine: (machineId: string) => void;
  setMachineAgentSetting: (
    machineId: string,
    agentKind: string,
    key: string,
    value: boolean | string,
  ) => void;
  setCollapseTerminalComposer: (value: boolean) => void;
  setFollowUpBehavior: (value: FollowUpBehavior) => void;
  setCliPickerTarget: (value: CliPickerTarget) => void;
  setThreadDocksPlacement: (value: ThreadDocksPlacement) => void;
  setThreadDocksOrder: (order: ThreadDockKind[]) => void;
  setStaleThreadUnloadMinutes: (value: number) => void;
  setAutoArchiveDoneAfterDays: (value: number) => void;
  setScrollSpeed: (value: number) => void;
  setTerminalFontFamily: (value: string) => void;
  setAgentTerminalFontSize: (value: number) => void;
  setGuiChatFontSize: (value: number) => void;
  setTerminalPanelFontSize: (value: number) => void;
  setChatWidth: (value: ChatWidth) => void;
  setUiDensity: (value: UiDensity) => void;
  setInterfaceContrast: (value: number) => void;
  setUiFontFamily: (value: string) => void;
  setCodeFontFamily: (value: string) => void;
  setCodeWordWrap: (value: boolean) => void;
  setPreventSleepWhen: (value: KeepAwakeCondition[]) => void;
  setPreventScreenLockWhen: (value: KeepAwakeCondition[]) => void;
  setLaunchAtStartup: (value: boolean) => void;
  setStartMinimized: (value: boolean) => void;
  setCloseToTray: (value: boolean) => void;
  setThreadRemoveAction: (value: ThreadRemoveAction) => void;
  setAutoMarkDoneOnPrMerge: (value: boolean) => void;
  setShowAllPermissionModes: (value: boolean) => void;
  setNewThreadMode: (value: NewThreadMode) => void;
  setHomeScopeEnabled: (value: boolean) => void;
  setSidebarShortcutVisible: (id: SidebarShortcutId, visible: boolean) => void;
  setSidebarShortcutOrder: (order: SidebarShortcutId[]) => void;
  setSidebarTranslucency: (value: boolean) => void;
  setColorfulProjectBadges: (value: boolean) => void;
  setNewsLineEnabled: (value: boolean) => void;
  setNewsLineActivity: (value: boolean) => void;
  /** Hide a community promotion on every surface (idempotent). */
  dismissPromotion: (id: string) => void;
  setSidebarGlassTint: (appearance: "light" | "dark", value: number | null) => void;
  setAutoShowTerminalPanel: (value: boolean) => void;
  setComputerUseLockedUse: (value: boolean) => void;
  setComputerUseLockedUseDimDisplay: (value: boolean) => void;
  setWorktreeStorageMode: (value: WorktreeStorageMode) => void;
  setWorktreeBasePath: (value: string) => void;
  setWslWorktreeBasePath: (value: string) => void;
  setGitReviewMode: (value: GitReviewMode) => void;
  setPrCreateMode: (value: PrCreateMode) => void;
  setPrAutomationDefault: (value: PrAutomationMode) => void;
  setPrMergeMethod: (value: PrMergeMethod) => void;
  setCommitDefaultAction: (value: CommitDefaultAction) => void;
  setEditorLspEnabled: (value: boolean) => void;
  setSearchUseIgnoreFiles: (value: boolean) => void;
  setSearchExclude: (value: Record<string, boolean>) => void;
  setDisableCliHookPlugin: (value: boolean) => void;
  dismissHookInstallProposal: (key: string) => void;
  /**
   * Turn a composer MCP server on/off persistently, keyed by composer MCP id
   * (`"browser"`, `"crossagents"`, `"computer-use"`). Persisted like the other
   * setters; consumed as the standing default for every new thread.
   */
  setMcpServerEnabled: (id: string, enabled: boolean) => void;
  setMcpServers: (servers: McpServer[]) => void;
  upsertCrew: (crew: SavedCrew) => void;
  deleteCrew: (id: string) => void;
  setWslCrews: (distro: string, crews: SavedCrew[]) => void;
  setCrewFavorite: (id: string, favorite: boolean) => void;
  setCrewLastUsedAt: (id: string, lastUsedAt: number | null) => void;
  setBuiltInMcpServerDisabled: (id: BuiltInMcpServerId, disabled: boolean) => void;
  setBuiltInMcpToolEnabled: (id: BuiltInMcpServerId, tool: string, enabled: boolean) => void;
  installPlugin: (plugin: LoadedPlugin) => void;
  uninstallPlugin: (plugin: LoadedPlugin) => void;
  setPluginEnabled: (plugin: LoadedPlugin, enabled: boolean) => void;
  setPluginSkillEnabled: (plugin: LoadedPlugin, folder: string, enabled: boolean) => void;
  setPluginMcpServerEnabled: (plugin: LoadedPlugin, serverName: string, enabled: boolean) => void;
  setBrowserSetting: <K extends keyof SharedSettings["browser"]>(
    key: K,
    value: SharedSettings["browser"][K],
  ) => void;
  setAudioSetting: <K extends keyof SharedSettings["audio"]>(
    key: K,
    value: SharedSettings["audio"][K],
  ) => void;
  setUsageSetting: <K extends keyof SharedSettings["usage"]>(
    key: K,
    value: SharedSettings["usage"][K],
  ) => void;
  setUsageDisplayMode: (mode: UsageDisplayMode) => void;
  setPrivacySetting: <K extends keyof SharedSettings["privacy"]>(
    key: K,
    value: SharedSettings["privacy"][K],
  ) => void;
  /** Records all first-run telemetry choices together. */
  setTelemetryConsent: (consent: Omit<SharedSettings["privacy"], "consentDecided">) => void;
  /**
   * Update one supervisor host execution-slot bound. Each value is a
   * nonnegative finite **safe** integer with no ceiling; `0` stays explicitly
   * unlimited/transitional. Invalid values (negative, fractional, non-finite,
   * unsafe) are ignored so the persisted document can never carry a value the
   * shared schema would reject as a whole.
   */
  setHostResourceAdmissionSetting: <K extends keyof SharedSettings["hostResourceAdmission"]>(
    key: K,
    value: SharedSettings["hostResourceAdmission"][K],
  ) => void;
  setProviderConfig: (agentKind: string, config: ProviderDraftConfig) => void;
  setProviderModelPreference: (
    agentKind: string,
    modelId: string,
    preference: ProviderModelPreference,
  ) => void;
  setLastPresentationMode: (agentKind: string, mode: ThreadPresentationMode) => void;
  setLastUsedProjectDir: (runtimeKey: string, dir: string) => void;
  setNotificationsEnabled: (value: boolean) => void;
  setNotificationSound: (value: boolean) => void;
  setNotificationFilter: (value: NotificationFilter) => void;
  setRemotePushEnabled: (value: boolean) => void;
  setRemotePushRedactContent: (value: boolean) => void;
  syncAcpRegistryInstalledAgents: (
    installed: InstalledAcpRegistryAgent[],
    agentIds?: readonly string[],
  ) => void;
  setAgentInstance: (instance: AgentInstanceConfig) => void;
  removeAgentInstance: (instanceId: string) => void;
  setNotificationStatuses: (value: {
    done?: boolean;
    needsAttention?: boolean;
    error?: boolean;
  }) => void;
  setNotifyL2Cli: (value: boolean) => void;
  /** Append a workspace and return it, so callers can activate the new entry. */
  addWorkspace: (name: string) => Workspace;
  renameWorkspace: (workspaceId: string, name: string) => void;
  /** Remove a workspace. No-op on the last remaining one — a project must always have a home. */
  removeWorkspace: (workspaceId: string) => void;
  /** Replace the whole list in one persist write (used to seed the defaults). */
  setWorkspaces: (workspaces: Workspace[]) => void;
  toggleFavoriteModel: (
    agentKind: string,
    modelId: string,
    presentationMode: ThreadPresentationMode,
    runtimeVariant?: string,
  ) => void;
  /** Reorder the supplied subset without replacing favorites outside the menu. */
  reorderFavoriteModels: (ordered: readonly ModelPickerRef[]) => void;
  /**
   * Flip a model's favorite state independent of presentation mode: remove every
   * stored entry for `(agentKind, modelId)` if any exist, otherwise add one under
   * `fallbackMode`. Used where no presentation mode is in scope (e.g. the draft
   * screen), so a single keypress clears the favorite across every mode at once
   * and never leaves a duplicate. Returns `true` when the model is now favorited.
   */
  toggleFavoriteModelAnyMode: (
    agentKind: string,
    modelId: string,
    fallbackMode: ThreadPresentationMode,
  ) => boolean;
  setCrossagentRoutingGuide: (value: string) => void;
  /** Remove exact persisted recent references in one write; other presentations stay intact. */
  removeRecentModels: (refs: readonly ModelPickerRef[]) => void;
  pushRecentModel: (
    agentKind: string,
    modelId: string,
    presentationMode: ThreadPresentationMode,
    effort?: string,
    fast?: boolean,
    crewId?: string,
    runtimeVariant?: string,
  ) => void;
}

const RECENT_MODELS_LIMIT = 16;

const initialSettings = loadFallbackSettings();

export const useSharedSettings = create<SharedSettingsState>()((set, get) => ({
  ...initialSettings,
  sharedSettingsHydrated: !hasBridge(),
  setThemeMode: (themeMode) => {
    set({ themeMode });
    persistSettings(selectSharedSettings(get()));
  },
  setThemePreset: (themePreset) => {
    if (get().themePreset === themePreset) return;
    set({ themePreset });
    persistSettings(selectSharedSettings(get()));
  },
  saveCustomTheme: (theme) => {
    const parsed = customThemeSchema.safeParse(theme);
    if (!parsed.success) return false;
    const current = get().customThemes;
    const previous = current.find((entry) => entry.id === parsed.data.id);
    if (previous && JSON.stringify(previous) === JSON.stringify(parsed.data)) {
      get().setThemePreset(parsed.data.id);
      return true;
    }
    if (!previous && current.length >= MAX_CUSTOM_THEMES) return false;
    const customThemes = previous
      ? current.map((entry) => (entry.id === parsed.data.id ? parsed.data : entry))
      : [...current, parsed.data];
    set({ customThemes, themePreset: parsed.data.id });
    persistSettings(selectSharedSettings(get()));
    return true;
  },
  removeCustomTheme: (id) => {
    const current = get();
    if (!current.customThemes.some((entry) => entry.id === id)) return;
    set({
      customThemes: current.customThemes.filter((entry) => entry.id !== id),
      themePreset: current.themePreset === id ? "default" : current.themePreset,
    });
    persistSettings(selectSharedSettings(get()));
  },
  setLocale: (locale) => {
    if (get().locale === locale) return;
    set({ locale });
    persistSettings(selectSharedSettings(get()));
  },
  setGitTextLanguage: (gitTextLanguage) => {
    if (get().gitTextLanguage === gitTextLanguage) return;
    set({ gitTextLanguage });
    persistSettings(selectSharedSettings(get()));
  },
  setTerminalPosition: (terminalPosition) => {
    set({ terminalPosition });
    persistSettings(selectSharedSettings(get()));
  },
  setWindowsShellPath: (windowsShellPath) => {
    set({ windowsShellPath });
    persistSettings(selectSharedSettings(get()));
  },
  setWindowsInternalShellPath: (windowsInternalShellPath) => {
    set({ windowsInternalShellPath });
    persistSettings(selectSharedSettings(get()));
  },
  setWindowsShellArguments: (windowsShellArguments) => {
    set({ windowsShellArguments: windowsShellArguments.slice(0, WINDOWS_SHELL_ARGUMENTS_MAX) });
    persistSettings(selectSharedSettings(get()));
  },
  setCommitGenConfig: (commitGenProvider, commitGenModel, commitGenEffort, commitGenFast) => {
    set({ commitGenProvider, commitGenModel, commitGenEffort, commitGenFast });
    persistSettings(selectSharedSettings(get()));
  },
  setTitleGenConfig: (titleGenProvider, titleGenModel, titleGenEffort, titleGenFast) => {
    set({ titleGenProvider, titleGenModel, titleGenEffort, titleGenFast });
    persistSettings(selectSharedSettings(get()));
  },
  setConflictResolverConfig: (
    conflictResolverProvider,
    conflictResolverModel,
    conflictResolverEffort,
    conflictResolverFast,
  ) => {
    set({
      conflictResolverProvider,
      conflictResolverModel,
      conflictResolverEffort,
      conflictResolverFast,
    });
    persistSettings(selectSharedSettings(get()));
  },
  setExperimentJudgeConfig: (
    experimentJudgeProvider,
    experimentJudgeModel,
    experimentJudgeEffort,
    experimentJudgeFast,
  ) => {
    set({
      experimentJudgeProvider,
      experimentJudgeModel,
      experimentJudgeEffort,
      experimentJudgeFast,
    });
    persistSettings(selectSharedSettings(get()));
  },
  setMemorySettings: (patch) => {
    const current = get().memory;
    const memory = memorySettingsSchema.parse({ ...current, ...patch });
    if (
      (Object.keys(memory) as Array<keyof typeof memory>).every(
        (key) => current[key] === memory[key],
      )
    ) {
      return;
    }
    set({ memory });
    persistSettings(selectSharedSettings(get()));
  },
  setConflictResolverPresentationMode: (conflictResolverPresentationMode) => {
    if (get().conflictResolverPresentationMode === conflictResolverPresentationMode) return;
    set({ conflictResolverPresentationMode });
    persistSettings(selectSharedSettings(get()));
  },
  setWslCommitGenConfig: (
    wslCommitGenProvider,
    wslCommitGenModel,
    wslCommitGenEffort,
    wslCommitGenFast,
  ) => {
    set({ wslCommitGenProvider, wslCommitGenModel, wslCommitGenEffort, wslCommitGenFast });
    persistSettings(selectSharedSettings(get()));
  },
  setWslTitleGenConfig: (
    wslTitleGenProvider,
    wslTitleGenModel,
    wslTitleGenEffort,
    wslTitleGenFast,
  ) => {
    set({ wslTitleGenProvider, wslTitleGenModel, wslTitleGenEffort, wslTitleGenFast });
    persistSettings(selectSharedSettings(get()));
  },
  setWslConflictResolverConfig: (
    wslConflictResolverProvider,
    wslConflictResolverModel,
    wslConflictResolverEffort,
    wslConflictResolverFast,
  ) => {
    set({
      wslConflictResolverProvider,
      wslConflictResolverModel,
      wslConflictResolverEffort,
      wslConflictResolverFast,
    });
    persistSettings(selectSharedSettings(get()));
  },
  setWslConflictResolverPresentationMode: (wslConflictResolverPresentationMode) => {
    if (get().wslConflictResolverPresentationMode === wslConflictResolverPresentationMode) return;
    set({ wslConflictResolverPresentationMode });
    persistSettings(selectSharedSettings(get()));
  },
  setAgentSetting: (agentKind, key, value) => {
    const current = get().agentSettings;
    const agentValues = { ...current[agentKind], [key]: value };
    set({ agentSettings: { ...current, [agentKind]: agentValues } });
    persistSettings(selectSharedSettings(get()));
  },
  setAgentSecretSetting: async (agentKind, key, value) => {
    const { storedValue } = await readBridge().setAgentSecretSetting({ agentKind, key, value });
    const current = get().agentSettings;
    const agentValues = { ...current[agentKind] };
    if (storedValue === null) delete agentValues[key];
    else agentValues[key] = storedValue;
    set({ agentSettings: { ...current, [agentKind]: agentValues } });
    cacheSettingsSnapshot(selectSharedSettings(get()));
    return storedValue !== null;
  },
  setModelHidden: (agentKind, modelId, hidden) => {
    const current = get().hiddenModels;
    const list = current[agentKind] ?? [];
    const next = hidden ? [...new Set([...list, modelId])] : list.filter((id) => id !== modelId);
    set({ hiddenModels: { ...current, [agentKind]: next } });
    persistSettings(selectSharedSettings(get()));
  },
  setHiddenModels: (agentKind, hiddenIds) => {
    const current = get().hiddenModels;
    const prev = current[agentKind];
    if (prev !== undefined && stringArrayEqual(prev, hiddenIds)) return;
    set({ hiddenModels: { ...current, [agentKind]: [...hiddenIds] } });
    persistSettings(selectSharedSettings(get()));
  },
  setHiddenModelsBatch: (updates) => {
    if (updates.size === 0) return;
    const current = get().hiddenModels;
    let next: Record<string, string[]> | undefined;
    for (const [key, hiddenIds] of updates) {
      const prev = current[key];
      if (prev !== undefined && stringArrayEqual(prev, hiddenIds)) continue;
      if (!next) next = { ...current };
      next[key] = [...hiddenIds];
    }
    if (!next) return;
    set({ hiddenModels: next });
    persistSettings(selectSharedSettings(get()));
  },
  setAgentDisabled: (agentKind, disabled) => {
    const current = get().disabledAgents;
    const next = disabled
      ? [...new Set([...current, agentKind])]
      : current.filter((k) => k !== agentKind);
    set({ disabledAgents: next });
    persistSettings(selectSharedSettings(get()));
  },
  setCrossagentProviderPaused: (agentKind, paused) => {
    const current = get().crossagentPausedProviders;
    const next = paused
      ? [...new Set([...current, agentKind])]
      : current.filter((k) => k !== agentKind);
    set({ crossagentPausedProviders: next });
    persistSettings(selectSharedSettings(get()));
  },
  setCrossagentHiddenModels: (agentKind, hiddenIds) => {
    const current = get().crossagentHiddenModels;
    set({ crossagentHiddenModels: { ...current, [agentKind]: hiddenIds } });
    persistSettings(selectSharedSettings(get()));
  },
  setProviderOrder: (order) => {
    const current = get().providerOrder;
    const next = [...new Set(order.filter((kind) => typeof kind === "string" && kind.length > 0))];
    if (current.length === next.length && current.every((kind, i) => kind === next[i])) return;
    set({ providerOrder: next });
    persistSettings(selectSharedSettings(get()));
  },
  setMachineScopeMode: (domain, mode) => {
    const current = get().machineScopeModes;
    if (current[domain] === mode) return;
    set({ machineScopeModes: { ...current, [domain]: mode } });
    persistSettings(selectSharedSettings(get()));
  },
  setMachineProviderOrder: (machineId, order) => {
    const machineSettings = get().machineSettings;
    const next = [...new Set(order.filter((kind) => typeof kind === "string" && kind.length > 0))];
    // An empty order removes the override — the machine falls back to the
    // global order (mirrors the global reset semantics).
    const { providerOrder: _previousOrder, ...entry } = machineSettings[machineId] ?? {};
    set({
      machineSettings: {
        ...machineSettings,
        [machineId]: next.length > 0 ? { ...entry, providerOrder: next } : entry,
      },
    });
    persistSettings(selectSharedSettings(get()));
  },
  lockProviderOrderToMachine: (machineId) => {
    const state = get();
    const adopted = [...effectiveProviderOrder(state, machineId)];
    const machineSettings = Object.fromEntries(
      Object.entries(state.machineSettings).map(([key, entry]) => {
        const { providerOrder: _providerOrder, ...rest } = entry;
        return [key, rest];
      }),
    );
    set({
      providerOrder: adopted,
      machineScopeModes: { ...state.machineScopeModes, providerOrder: "synced" },
      machineSettings,
    });
    persistSettings(selectSharedSettings(get()));
  },
  setMachineAgentSetting: (machineId, agentKind, key, value) => {
    // Secrets are sealed per host and must never be machine-keyed.
    if (isSensitiveAgentSetting(agentKind, key)) {
      throw new Error(`Refusing to store sensitive agent setting per machine: ${key}`);
    }
    const machineSettings = get().machineSettings;
    const entry = machineSettings[machineId];
    const agentSettings = {
      ...entry?.agentSettings,
      [agentKind]: { ...entry?.agentSettings?.[agentKind], [key]: value },
    };
    set({
      machineSettings: { ...machineSettings, [machineId]: { ...entry, agentSettings } },
    });
    persistSettings(selectSharedSettings(get()));
  },
  setCollapseTerminalComposer: (collapseTerminalComposer) => {
    set({ collapseTerminalComposer });
    persistSettings(selectSharedSettings(get()));
  },
  setFollowUpBehavior: (followUpBehavior) => {
    set({ followUpBehavior });
    persistSettings(selectSharedSettings(get()));
  },
  setCliPickerTarget: (cliPickerTarget) => {
    set({ cliPickerTarget });
    persistSettings(selectSharedSettings(get()));
  },
  setThreadDocksPlacement: (threadDocksPlacement) => {
    set({ threadDocksPlacement });
    persistSettings(selectSharedSettings(get()));
  },
  setThreadDocksOrder: (order) => {
    const next = normalizeThreadDocksOrder(order);
    const current = get().threadDocksOrder;
    if (current.length === next.length && current.every((kind, index) => kind === next[index]))
      return;
    set({ threadDocksOrder: next, threadDocksOrderCustomized: true });
    persistSettings(selectSharedSettings(get()));
  },
  setStaleThreadUnloadMinutes: (staleThreadUnloadMinutes) => {
    set({ staleThreadUnloadMinutes });
    persistSettings(selectSharedSettings(get()));
  },
  setAutoArchiveDoneAfterDays: (autoArchiveDoneAfterDays) => {
    set({ autoArchiveDoneAfterDays });
    persistSettings(selectSharedSettings(get()));
  },
  setScrollSpeed: (scrollSpeed) => {
    set({ scrollSpeed });
    persistSettings(selectSharedSettings(get()));
  },
  setTerminalFontFamily: (terminalFontFamily) => {
    if (get().terminalFontFamily === terminalFontFamily) return;
    set({ terminalFontFamily });
    persistSettings(selectSharedSettings(get()));
  },
  setAgentTerminalFontSize: (agentTerminalFontSize) => {
    set({ agentTerminalFontSize });
    persistSettings(selectSharedSettings(get()));
  },
  setGuiChatFontSize: (guiChatFontSize) => {
    set({ guiChatFontSize });
    persistSettings(selectSharedSettings(get()));
  },
  setTerminalPanelFontSize: (terminalPanelFontSize) => {
    set({ terminalPanelFontSize });
    persistSettings(selectSharedSettings(get()));
  },
  setChatWidth: (chatWidth) => {
    if (get().chatWidth === chatWidth) return;
    set({ chatWidth });
    persistSettings(selectSharedSettings(get()));
  },
  setUiDensity: (uiDensity) => {
    if (get().uiDensity === uiDensity) return;
    set({ uiDensity });
    persistSettings(selectSharedSettings(get()));
  },
  setInterfaceContrast: (value) => {
    if (!Number.isFinite(value)) return;
    const interfaceContrast = Math.min(140, Math.max(80, Math.round(value)));
    if (get().interfaceContrast === interfaceContrast) return;
    set({ interfaceContrast });
    persistSettings(selectSharedSettings(get()));
  },
  setUiFontFamily: (uiFontFamily) => {
    if (get().uiFontFamily === uiFontFamily) return;
    set({ uiFontFamily });
    persistSettings(selectSharedSettings(get()));
  },
  setCodeFontFamily: (codeFontFamily) => {
    if (get().codeFontFamily === codeFontFamily) return;
    set({ codeFontFamily });
    persistSettings(selectSharedSettings(get()));
  },
  setCodeWordWrap: (codeWordWrap) => {
    if (get().codeWordWrap === codeWordWrap) return;
    set({ codeWordWrap });
    persistSettings(selectSharedSettings(get()));
  },
  setPreventSleepWhen: (value) => {
    set({ preventSleepWhen: normalizeKeepAwakeConditions(value) });
    persistSettings(selectSharedSettings(get()));
  },
  setPreventScreenLockWhen: (value) => {
    set({ preventScreenLockWhen: normalizeKeepAwakeConditions(value) });
    persistSettings(selectSharedSettings(get()));
  },
  setLaunchAtStartup: (launchAtStartup) => {
    if (get().launchAtStartup === launchAtStartup) return;
    set({ launchAtStartup });
    persistSettings(selectSharedSettings(get()));
  },
  setStartMinimized: (startMinimized) => {
    if (get().startMinimized === startMinimized) return;
    set({ startMinimized });
    persistSettings(selectSharedSettings(get()));
  },
  setCloseToTray: (closeToTray) => {
    if (get().closeToTray === closeToTray) return;
    set({ closeToTray });
    persistSettings(selectSharedSettings(get()));
  },
  setThreadRemoveAction: (threadRemoveAction) => {
    set({ threadRemoveAction });
    persistSettings(selectSharedSettings(get()));
  },
  setAutoMarkDoneOnPrMerge: (autoMarkDoneOnPrMerge) => {
    if (get().autoMarkDoneOnPrMerge === autoMarkDoneOnPrMerge) return;
    set({ autoMarkDoneOnPrMerge });
    persistSettings(selectSharedSettings(get()));
  },
  setShowAllPermissionModes: (showAllPermissionModes) => {
    if (get().showAllPermissionModes === showAllPermissionModes) return;
    set({ showAllPermissionModes });
    persistSettings(selectSharedSettings(get()));
  },
  setNewThreadMode: (newThreadMode) => {
    set({ newThreadMode });
    persistSettings(selectSharedSettings(get()));
  },
  setHomeScopeEnabled: (homeScopeEnabled) => {
    if (get().homeScopeEnabled === homeScopeEnabled) return;
    set({ homeScopeEnabled });
    persistSettings(selectSharedSettings(get()));
  },
  setSidebarShortcutVisible: (id, visible) => {
    const current = get().sidebarHiddenShortcuts;
    const order = get().sidebarShortcutOrder;
    const missing = !order.includes(id);
    const hidden = current.includes(id);
    if (hidden === !visible && !(visible && missing)) return;
    set({
      ...(visible && missing ? { sidebarShortcutOrder: [...order, id] } : {}),
      sidebarHiddenShortcuts: visible
        ? current.filter((shortcutId) => shortcutId !== id)
        : [...current, id],
    });
    persistSettings(selectSharedSettings(get()));
  },
  setSidebarShortcutOrder: (order) => {
    const next = normalizeSidebarShortcutOrder(order);
    const current = get().sidebarShortcutOrder;
    if (current.length === next.length && current.every((id, index) => id === next[index])) return;
    set({
      sidebarShortcutOrder: next,
      sidebarHiddenShortcuts: [
        ...new Set([
          ...get().sidebarHiddenShortcuts,
          ...next.filter((id) => id.startsWith("settings:") && !current.includes(id)),
        ]),
      ],
    });
    persistSettings(selectSharedSettings(get()));
  },
  setSidebarTranslucency: (sidebarTranslucency) => {
    if (get().sidebarTranslucency === sidebarTranslucency) return;
    set({ sidebarTranslucency });
    persistSettings(selectSharedSettings(get()));
  },
  setColorfulProjectBadges: (colorfulProjectBadges) => {
    if (get().colorfulProjectBadges === colorfulProjectBadges) return;
    set({ colorfulProjectBadges });
    persistSettings(selectSharedSettings(get()));
  },
  setNewsLineEnabled: (newsLineEnabled) => {
    if (get().newsLineEnabled === newsLineEnabled) return;
    set({ newsLineEnabled });
    persistSettings(selectSharedSettings(get()));
  },
  setNewsLineActivity: (newsLineActivity) => {
    if (get().newsLineActivity === newsLineActivity) return;
    set({ newsLineActivity });
    persistSettings(selectSharedSettings(get()));
  },
  dismissPromotion: (id) => {
    const current = get().dismissedPromotions;
    if (current.includes(id)) return;
    set({ dismissedPromotions: [...current, id] });
    persistSettings(selectSharedSettings(get()));
  },
  setSidebarGlassTint: (appearance, value) => {
    const current = get().sidebarGlassTint;
    if (current[appearance] === value) return;
    set({ sidebarGlassTint: { ...current, [appearance]: value } });
    persistSettings(selectSharedSettings(get()));
  },
  setAutoShowTerminalPanel: (autoShowTerminalPanel) => {
    set({ autoShowTerminalPanel });
    persistSettings(selectSharedSettings(get()));
  },
  setComputerUseLockedUseDimDisplay: (computerUseLockedUseDimDisplay) => {
    if (get().computerUseLockedUseDimDisplay === computerUseLockedUseDimDisplay) return;
    set({ computerUseLockedUseDimDisplay });
    persistSettings(selectSharedSettings(get()));
  },
  setComputerUseLockedUse: (computerUseLockedUse) => {
    if (get().computerUseLockedUse === computerUseLockedUse) return;
    set({ computerUseLockedUse });
    persistSettings(selectSharedSettings(get()));
  },
  setWorktreeStorageMode: (worktreeStorageMode) => {
    if (get().worktreeStorageMode === worktreeStorageMode) return;
    set({ worktreeStorageMode });
    persistSettings(selectSharedSettings(get()));
  },
  setWorktreeBasePath: (worktreeBasePath) => {
    if (get().worktreeBasePath === worktreeBasePath) return;
    set({ worktreeBasePath });
    persistSettings(selectSharedSettings(get()));
  },
  setWslWorktreeBasePath: (wslWorktreeBasePath) => {
    if (get().wslWorktreeBasePath === wslWorktreeBasePath) return;
    set({ wslWorktreeBasePath });
    persistSettings(selectSharedSettings(get()));
  },
  setGitReviewMode: (gitReviewMode) => {
    set({ gitReviewMode });
    persistSettings(selectSharedSettings(get()));
  },
  setPrCreateMode: (prCreateMode) => {
    if (get().prCreateMode === prCreateMode) return;
    set({ prCreateMode });
    persistSettings(selectSharedSettings(get()));
  },
  setPrAutomationDefault: (prAutomationDefault) => {
    if (get().prAutomationDefault === prAutomationDefault) return;
    set({ prAutomationDefault });
    persistSettings(selectSharedSettings(get()));
  },
  setPrMergeMethod: (prMergeMethod) => {
    if (get().prMergeMethod === prMergeMethod) return;
    set({ prMergeMethod });
    persistSettings(selectSharedSettings(get()));
  },
  setCommitDefaultAction: (commitDefaultAction) => {
    if (get().commitDefaultAction === commitDefaultAction) return;
    set({ commitDefaultAction });
    persistSettings(selectSharedSettings(get()));
  },
  setEditorLspEnabled: (editorLspEnabled) => {
    set({ editorLspEnabled });
    persistSettings(selectSharedSettings(get()));
  },
  setSearchUseIgnoreFiles: (searchUseIgnoreFiles) => {
    set({ searchUseIgnoreFiles });
    persistSettings(selectSharedSettings(get()));
  },
  setSearchExclude: (searchExclude) => {
    set({ searchExclude });
    persistSettings(selectSharedSettings(get()));
  },
  setDisableCliHookPlugin: (disableCliHookPlugin) => {
    set({ disableCliHookPlugin });
    persistSettings(selectSharedSettings(get()));
  },
  dismissHookInstallProposal: (key) => {
    const current = get().dismissedHookInstallProposals;
    if (current[key]) return;
    set({ dismissedHookInstallProposals: { ...current, [key]: true } });
    persistSettings(selectSharedSettings(get()));
  },
  setMcpServerEnabled: (id, enabled) => {
    const current = get().enabledMcpServers;
    if ((current[id] ?? false) === enabled) return;
    set({ enabledMcpServers: { ...current, [id]: enabled } });
    persistSettings(selectSharedSettings(get()));
  },
  setMcpServers: (mcpServers) => {
    set({ mcpServers });
    persistSettings(selectSharedSettings(get()));
  },
  upsertCrew: (crew) => {
    const parsed = savedCrewSchema.safeParse(crew);
    if (!parsed.success) return;
    const normalized = { ...parsed.data, roles: normalizeCrewRoles(parsed.data.roles) };
    if (normalized.roles.length === 0) return;
    const crews = get().crews;
    const index = crews.findIndex((entry) => entry.id === normalized.id);
    if (index < 0 && crews.length >= MAX_SAVED_CREWS) return;
    const nextCrew: SavedCrew = {
      ...crews[index],
      ...normalized,
      updatedAt: Date.now(),
    };
    set({
      crews:
        index < 0
          ? [...crews, nextCrew]
          : crews.map((entry, entryIndex) => (entryIndex === index ? nextCrew : entry)),
    });
    persistSettings(selectSharedSettings(get()));
  },
  setCrewFavorite: (id, favorite) => {
    const crews = get().crews;
    if (!crews.some((crew) => crew.id === id && (crew.favorite ?? false) !== favorite)) return;
    set({ crews: crews.map((crew) => (crew.id === id ? { ...crew, favorite } : crew)) });
    persistSettings(selectSharedSettings(get()));
  },
  setCrewLastUsedAt: (id, lastUsedAt) => {
    const crews = get().crews;
    if (!crews.some((crew) => crew.id === id && crew.lastUsedAt !== (lastUsedAt ?? undefined)))
      return;
    set({
      crews: crews.map((crew) => {
        if (crew.id !== id) return crew;
        const { lastUsedAt: _lastUsedAt, ...rest } = crew;
        return lastUsedAt === null ? rest : { ...rest, lastUsedAt };
      }),
    });
    persistSettings(selectSharedSettings(get()));
  },
  deleteCrew: (id) => {
    const crews = get().crews;
    const next = crews.filter((crew) => crew.id !== id);
    if (next.length === crews.length) return;
    set({ crews: next });
    persistSettings(selectSharedSettings(get()));
  },
  setWslCrews: (distro, crews) => {
    set({ wslCrews: { ...get().wslCrews, [distro]: crews } });
    persistSettings(selectSharedSettings(get()));
  },
  setBuiltInMcpServerDisabled: (id, disabled) => {
    const current = get().disabledBuiltInMcpServers;
    if ((current[id] ?? false) === disabled) return;
    const next = { ...current, [id]: disabled };
    if (!disabled) delete next[id];
    set({ disabledBuiltInMcpServers: next });
    persistSettings(selectSharedSettings(get()));
  },
  setBuiltInMcpToolEnabled: (id, tool, enabled) => {
    const current = get().disabledBuiltInMcpTools;
    const disabled = new Set(current[id] ?? []);
    if (enabled) disabled.delete(tool);
    else disabled.add(tool);
    const next = { ...current, [id]: [...disabled] };
    if (disabled.size === 0) delete next[id];
    set({ disabledBuiltInMcpTools: next });
    persistSettings(selectSharedSettings(get()));
  },
  installPlugin: (plugin) => {
    const installedPlugins = addInstalledPlugin(get().installedPlugins, plugin);
    if (installedPlugins === get().installedPlugins) return;
    set({ installedPlugins });
    persistSettings(selectSharedSettings(get()));
  },
  uninstallPlugin: (plugin) => {
    const installedPlugins = removeInstalledPlugin(get().installedPlugins, plugin.name);
    if (installedPlugins === get().installedPlugins) return;
    set({ installedPlugins });
    persistSettings(selectSharedSettings(get()));
  },
  setPluginEnabled: (plugin, enabled) => {
    const installedPlugins = updateInstalledPluginEnabled(get().installedPlugins, plugin, enabled);
    if (installedPlugins === get().installedPlugins) return;
    set({ installedPlugins });
    persistSettings(selectSharedSettings(get()));
  },
  setPluginSkillEnabled: (plugin, folder, enabled) => {
    const installedPlugins = updatePluginSkillEnabled(
      get().installedPlugins,
      plugin,
      folder,
      enabled,
    );
    if (installedPlugins === get().installedPlugins) return;
    set({ installedPlugins });
    persistSettings(selectSharedSettings(get()));
  },
  setPluginMcpServerEnabled: (plugin, serverName, enabled) => {
    const installedPlugins = updatePluginMcpServerEnabled(
      get().installedPlugins,
      plugin,
      serverName,
      enabled,
    );
    if (installedPlugins === get().installedPlugins) return;
    set({ installedPlugins });
    persistSettings(selectSharedSettings(get()));
  },
  setBrowserSetting: (key, value) => {
    const current = get().browser;
    if (current[key] === value) return;
    set({ browser: { ...current, [key]: value } });
    persistSettings(selectSharedSettings(get()));
  },
  setAudioSetting: (key, value) => {
    const current = get().audio;
    if (current[key] === value) return;
    set({ audio: { ...current, [key]: value } });
    persistSettings(selectSharedSettings(get()));
  },
  setUsageSetting: (key, value) => {
    const current = get().usage;
    if (current[key] === value) return;
    set({ usage: { ...current, [key]: value } });
    persistSettings(selectSharedSettings(get()));
  },
  setUsageDisplayMode: (usageDisplayMode) => {
    if (get().usageDisplayMode === usageDisplayMode) return;
    set({ usageDisplayMode });
    persistSettings(selectSharedSettings(get()));
  },
  setPrivacySetting: (key, value) => {
    const current = get().privacy;
    // Turning ordinary crash reports off revokes the separate raw-dump
    // choice. Toggling it off again still clears a stale raw opt-in.
    const clearsRawConsent = key === "crashReports" && value === false && current.nativeCrashDumps;
    if (current[key] === value && !clearsRawConsent) return;
    // Raw native dumps extend crash reports; they can never be enabled alone.
    if (key === "nativeCrashDumps" && value === true && !current.crashReports) return;
    const privacy = { ...current, consentDecided: true };
    privacy[key] = value;
    if (key === "crashReports" && value === false) privacy.nativeCrashDumps = false;
    set({ privacy });
    persistSettings(selectSharedSettings(get()));
  },
  setTelemetryConsent: (consent) => {
    set({
      privacy: {
        ...consent,
        nativeCrashDumps: consent.crashReports && consent.nativeCrashDumps,
        consentDecided: true,
      },
    });
    persistSettings(selectSharedSettings(get()));
  },
  setHostResourceAdmissionSetting: (key, value) => {
    if (!Number.isSafeInteger(value) || value < 0) return;
    const current = get().hostResourceAdmission;
    if (current[key] === value) return;
    // Spread (rather than a replacement literal) so a newer writer's unknown
    // sub-keys already held in this session are never dropped by an edit here.
    set({ hostResourceAdmission: { ...current, [key]: value } });
    persistSettings(selectSharedSettings(get()));
  },
  setProviderConfig: (agentKind, config) => {
    if (!config.model.trim()) {
      return;
    }
    const current = get().providerConfigs;
    if (isThreadConfigEqual(current[agentKind], config)) {
      return;
    }
    set({ providerConfigs: { ...current, [agentKind]: config } });
    persistSettings(selectSharedSettings(get()));
  },
  setProviderModelPreference: (agentKind, modelId, preference) => {
    if (!modelId.trim()) return;
    const current = get().providerModelPreferences;
    const currentPreference = current[agentKind]?.[modelId];
    if (
      currentPreference?.effort === preference.effort &&
      currentPreference?.fast === preference.fast
    ) {
      return;
    }
    set({
      providerModelPreferences: {
        ...current,
        [agentKind]: { ...current[agentKind], [modelId]: preference },
      },
    });
    persistSettings(selectSharedSettings(get()));
  },
  setLastPresentationMode: (agentKind, mode) => {
    const current = get().lastPresentationModeByAgent;
    if (current[agentKind] === mode) return;
    set({ lastPresentationModeByAgent: { ...current, [agentKind]: mode } });
    persistSettings(selectSharedSettings(get()));
  },
  setLastUsedProjectDir: (runtimeKey, dir) => {
    const current = get().lastUsedProjectDirs;
    if (current[runtimeKey] === dir) return;
    set({ lastUsedProjectDirs: { ...current, [runtimeKey]: dir } });
    persistSettings(selectSharedSettings(get()));
  },
  setNotificationsEnabled: (notificationsEnabled) => {
    if (get().notificationsEnabled === notificationsEnabled) return;
    set({ notificationsEnabled });
    persistSettings(selectSharedSettings(get()));
  },
  setNotificationSound: (notificationSound) => {
    if (get().notificationSound === notificationSound) return;
    set({ notificationSound });
    persistSettings(selectSharedSettings(get()));
  },
  setNotificationFilter: (notificationFilter) => {
    if (get().notificationFilter === notificationFilter) return;
    set({ notificationFilter });
    persistSettings(selectSharedSettings(get()));
  },
  setRemotePushEnabled: (remotePushEnabled) => {
    if (get().remotePushEnabled === remotePushEnabled) return;
    set({ remotePushEnabled });
    persistSettings(selectSharedSettings(get()));
  },
  setRemotePushRedactContent: (remotePushRedactContent) => {
    if (get().remotePushRedactContent === remotePushRedactContent) return;
    set({ remotePushRedactContent });
    persistSettings(selectSharedSettings(get()));
  },
  syncAcpRegistryInstalledAgents: (installed, agentIds) => {
    const current = get().acpRegistryInstalledAgents;
    const next = reconcileAcpRegistryInstalls(current, installed, agentIds);
    if (next === current) return;
    set({ acpRegistryInstalledAgents: next });
    cacheSettingsSnapshot(selectSharedSettings(get()));
  },
  setAgentInstance: (instance) => {
    const current = get().agentInstances;
    set({ agentInstances: { ...current, [instance.id]: instance } });
    cacheSettingsSnapshot(selectSharedSettings(get()));
  },
  removeAgentInstance: (instanceId) => {
    const current = get();
    const instance = current.agentInstances[instanceId];
    if (!instance) return;
    set(removeAgentInstanceSettings(current, instance));
    cacheSettingsSnapshot(selectSharedSettings(get()));
  },
  setNotificationStatuses: (partial) => {
    const current = get().notificationStatuses;
    const next = { ...current, ...partial };
    if (
      current.done === next.done &&
      current.needsAttention === next.needsAttention &&
      current.error === next.error
    ) {
      return;
    }
    set({ notificationStatuses: next });
    persistSettings(selectSharedSettings(get()));
  },
  setNotifyL2Cli: (notifyL2Cli) => {
    if (get().notifyL2Cli === notifyL2Cli) return;
    set({ notifyL2Cli });
    persistSettings(selectSharedSettings(get()));
  },
  addWorkspace: (name) => {
    const current = get().workspaces;
    const workspace: Workspace = {
      id: crypto.randomUUID(),
      name,
      createdAt: new Date().toISOString(),
      icon: nextWorkspaceIconId(current),
    };
    set({ workspaces: [...current, workspace] });
    persistSettings(selectSharedSettings(get()));
    return workspace;
  },
  renameWorkspace: (workspaceId, name) => {
    const current = get().workspaces;
    if (!current.some((w) => w.id === workspaceId && w.name !== name)) return;
    set({ workspaces: current.map((w) => (w.id === workspaceId ? { ...w, name } : w)) });
    persistSettings(selectSharedSettings(get()));
  },
  removeWorkspace: (workspaceId) => {
    const current = get().workspaces;
    // Refuse to drop the last workspace: with none left there is no valid
    // active id, and every project would render as unfiled.
    if (current.length <= 1 || !current.some((w) => w.id === workspaceId)) return;
    set({ workspaces: current.filter((w) => w.id !== workspaceId) });
    persistSettings(selectSharedSettings(get()));
  },
  setWorkspaces: (workspaces) => {
    set({ workspaces });
    persistSettings(selectSharedSettings(get()));
  },
  toggleFavoriteModel: (agentKind, modelId, presentationMode, runtimeVariant) => {
    const current = get().favoriteModels;
    const idx = current.findIndex(
      (m) =>
        m.agentKind === agentKind &&
        m.modelId === modelId &&
        m.presentationMode === presentationMode &&
        m.runtimeVariant === runtimeVariant,
    );
    const next =
      idx >= 0
        ? [...current.slice(0, idx), ...current.slice(idx + 1)]
        : [
            ...current,
            { agentKind, modelId, presentationMode, ...(runtimeVariant ? { runtimeVariant } : {}) },
          ];
    set({ favoriteModels: next });
    persistSettings(selectSharedSettings(get()));
  },
  toggleFavoriteModelAnyMode: (agentKind, modelId, fallbackMode) => {
    const current = get().favoriteModels;
    const matches = (m: (typeof current)[number]) =>
      m.agentKind === agentKind && m.modelId === modelId;
    const isFavorite = current.some(matches);
    const next = isFavorite
      ? current.filter((m) => !matches(m))
      : [...current, { agentKind, modelId, presentationMode: fallbackMode }];
    set({ favoriteModels: next });
    persistSettings(selectSharedSettings(get()));
    return !isFavorite;
  },
  reorderFavoriteModels: (ordered) => {
    const current = get().favoriteModels;
    const next = reorderModelPickerRefs(current, ordered);
    if (next.every((ref, index) => ref === current[index])) return;
    set({ favoriteModels: next });
    persistSettings(selectSharedSettings(get()));
  },
  setCrossagentRoutingGuide: (crossagentRoutingGuide) => {
    if (get().crossagentRoutingGuide === crossagentRoutingGuide) return;
    set({ crossagentRoutingGuide });
    persistSettings(selectSharedSettings(get()));
  },
  removeRecentModels: (refs) => {
    const current = get().recentModels;
    const next = current.filter(
      (entry) =>
        !refs.some(
          (ref) =>
            entry.agentKind === ref.agentKind &&
            entry.modelId === ref.modelId &&
            entry.presentationMode === ref.presentationMode &&
            entry.runtimeVariant === ref.runtimeVariant,
        ),
    );
    if (next.length === current.length) return;
    set({ recentModels: next });
    persistSettings(selectSharedSettings(get()));
  },
  pushRecentModel: (agentKind, modelId, presentationMode, effort, fast, crewId, runtimeVariant) => {
    const crew = get().crews.find((entry) => entry.id === crewId);
    const lastUsedAt = Date.now();
    const current = get().recentModels;
    const samePresentation = current.filter((m) => m.presentationMode === presentationMode);
    const otherPresentations = current.filter((m) => m.presentationMode !== presentationMode);
    const filtered = samePresentation.filter(
      (m) =>
        !(
          m.agentKind === agentKind &&
          m.modelId === modelId &&
          m.runtimeVariant === runtimeVariant
        ),
    );
    const nextForPresentation = [
      {
        agentKind,
        modelId,
        presentationMode,
        lastUsedAt,
        ...(runtimeVariant ? { runtimeVariant } : {}),
      },
      ...filtered,
    ].slice(0, RECENT_MODELS_LIMIT);
    // A crew launch contributes one shortcut, while its lead still contributes
    // to Crossagents usage ranking. Missing/deleted saved crews fall back to the model.
    const next = crew
      ? current
      : [...nextForPresentation, ...otherPresentations].slice(0, RECENT_MODELS_LIMIT * 2);
    const agentSelectionUsage = incrementAgentSelectionUsage(get().agentSelectionUsage, [
      {
        agentKind,
        modelId,
        ...(effort ? { effort } : {}),
        fast: fast === true,
      },
    ]);
    const recentsUnchanged =
      current.length === next.length &&
      current.every(
        (m, i) =>
          m.agentKind === next[i]!.agentKind &&
          m.modelId === next[i]!.modelId &&
          m.presentationMode === next[i]!.presentationMode &&
          m.runtimeVariant === next[i]!.runtimeVariant &&
          m.lastUsedAt === next[i]!.lastUsedAt,
      );
    set({
      ...(recentsUnchanged ? {} : { recentModels: next }),
      ...(crew
        ? {
            crews: get().crews.map((entry) =>
              entry.id === crew.id ? { ...entry, lastUsedAt } : entry,
            ),
          }
        : {}),
      agentSelectionUsage,
    });
    persistSettings(selectSharedSettings(get()));
  },
}));

function stringArrayEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!jsonValueEqual(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

bindSharedSettingsBridge({
  getSettings: () => useSharedSettings.getState(),
  isHydrated: () => useSharedSettings.getState().sharedSettingsHydrated,
  mergeState: (partial, hydrated) => {
    useSharedSettings.setState((state) => {
      let next: SharedSettingsState | undefined;
      for (const [key, value] of Object.entries(partial) as Array<
        [keyof SharedSettings, SharedSettings[keyof SharedSettings]]
      >) {
        if (jsonValueEqual(state[key], value)) continue;
        if (!next) next = { ...state };
        (next as unknown as Record<string, unknown>)[key] = value;
      }
      if (state.sharedSettingsHydrated !== hydrated) {
        if (!next) next = { ...state };
        next.sharedSettingsHydrated = hydrated;
      }
      return next ?? state;
    });
  },
  subscribeHydrated: (listener) =>
    useSharedSettings.subscribe((state) => {
      if (state.sharedSettingsHydrated) listener();
    }),
});

startSharedSettingsHydration();
