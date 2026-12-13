import { create } from "zustand";
import { reconcileAcpRegistryInstalls } from "./reconcileAcpRegistryInstalls";
import { isRemoteSession, readBridge } from "../bridge";
import { hasAnyClientBridge, isStandaloneAttachRuntime } from "../clientRuntime";
import { msg } from "@lingui/core/macro";
import {
  admitInitialRead,
  admitLocalSettingsWrites,
  beginInitialRead,
  noteExternalPush,
  noteInitialReadFailure,
  preservedReadRefusal,
  settingsWritesAdmitted,
  takeInitialReadReconciliation,
  whenWritesAdmitted,
} from "./sharedSettingsAuthority";
import { customThemeSchema, MAX_CUSTOM_THEMES, type CustomTheme } from "@/shared/customThemes";
import {
  defaultSharedSettings,
  normalizeSidebarShortcutOrder,
  normalizeKeepAwakeConditions,
  normalizeSharedSettings,
  normalizeThreadDocksOrder,
  WINDOWS_SHELL_ARGUMENTS_MAX,
  type CliPickerTarget,
  type FollowUpBehavior,
  type ThreadDocksPlacement,
  type ThreadDockKind,
  type KeepAwakeCondition,
  type ProviderModelPreference,
  type SidebarShortcutId,
  type SharedSettings,
  type SharedSettingsInput,
  type UsageDisplayMode,
} from "@/shared/settings";
import { memorySettingsSchema, type MemorySettings } from "@/shared/memory";
import {
  isThreadConfigCrewEqual,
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
import { areSelectionBindingsEqual, nextWorkspaceIconId } from "@/shared/contracts";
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
import { writeStoredJson } from "@/renderer/utils/localStorage";

const STORAGE_KEY = "poracode-shared-settings";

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
  setPreventSleepWhen: (value: KeepAwakeCondition[]) => void;
  setPreventScreenLockWhen: (value: KeepAwakeCondition[]) => void;
  setLaunchAtStartup: (value: boolean) => void;
  setStartMinimized: (value: boolean) => void;
  setCloseToTray: (value: boolean) => void;
  setThreadRemoveAction: (value: ThreadRemoveAction) => void;
  setAutoMarkDoneOnPrMerge: (value: boolean) => void;
  setNewThreadMode: (value: NewThreadMode) => void;
  setHomeScopeEnabled: (value: boolean) => void;
  setSidebarShortcutVisible: (id: SidebarShortcutId, visible: boolean) => void;
  setSidebarShortcutOrder: (order: SidebarShortcutId[]) => void;
  setSidebarTranslucency: (value: boolean) => void;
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
function hasBridge(): boolean {
  return hasAnyClientBridge();
}

/**
 * Whether this surface's settings bridge write is the mirror-bounded diff
 * push rather than a whole-document replacement. The remote-session runtime
 * (a browser client, or Electron attached to a standalone owner — both
 * transport `remote-http-websocket`) intercepts `setSharedSettings` as
 * `remoteSettingsSync.pushDesktopSettingsDiff`; only the managed Electron
 * transport replaces the whole host document. An Electron preload alone says
 * nothing about the write path — it is a client surface fact, not a service
 * one. Fail closed to the whole-document flavor when no runtime is installed
 * yet: an unknown write path must not be granted bounded admission.
 */
function settingsBridgeWriteIsBounded(): boolean {
  try {
    return isRemoteSession();
  } catch {
    return false;
  }
}

function loadFallbackSettings(): SharedSettings {
  if (typeof window === "undefined") {
    return { ...defaultSharedSettings };
  }

  try {
    return normalizeSharedSettings(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return { ...defaultSharedSettings };
  }
}

// Admission state (what admits a persisted write, which push supersedes the
// initial read, and how a late read reconciles with in-flight pushes) lives
// in `sharedSettingsAuthority.ts` — this module only orchestrates it.
let pendingSharedSettingsWrite: Promise<void> | undefined;
let queuedSharedSettingsWrite: SharedSettingsInput | undefined;
let latestSharedSettingsWriteResult: { ok: true } | { ok: false; error: unknown } = { ok: true };
let initialReadSettled: Promise<void> = Promise.resolve();

function drainSharedSettingsWrites(): void {
  if (pendingSharedSettingsWrite || !queuedSharedSettingsWrite) return;
  pendingSharedSettingsWrite = (async () => {
    while (queuedSharedSettingsWrite) {
      const settings = queuedSharedSettingsWrite;
      queuedSharedSettingsWrite = undefined;
      await readBridge()
        .setSharedSettings(settings)
        .then(() => {
          latestSharedSettingsWriteResult = { ok: true };
        })
        .catch((error: unknown) => {
          latestSharedSettingsWriteResult = { ok: false, error };
        });
    }
  })().finally(() => {
    pendingSharedSettingsWrite = undefined;
    // A setter can run after the loop observes an empty queue but before this
    // finalizer. Recheck so that update cannot be stranded.
    drainSharedSettingsWrites();
  });
}

/**
 * Stores the renderer's snapshot. While an owner already holds the change it
 * is only a cache, and a full quota must not cancel or block that write.
 * Without an owner this storage is the only durable copy, so a failed write
 * keeps surfacing instead of dropping the change.
 */
function writeSettingsCache(settings: SharedSettingsInput, ownerHasIt: boolean): void {
  if (ownerHasIt) writeStoredJson(STORAGE_KEY, settings);
  else localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

function persistSettings(settings: SharedSettingsInput): void {
  if (typeof window === "undefined") {
    return;
  }

  const ownerWrite = hasBridge() && settingsWritesAdmitted();
  writeSettingsCache(settings, ownerWrite);

  if (ownerWrite) {
    // Whole-document writes must stay ordered. Coalesce changes that arrive
    // while one write is in flight so a slower older IPC call can never land
    // after the newest settings and resurrect stale plugin/provider state.
    queuedSharedSettingsWrite = settings;
    drainSharedSettingsWrites();
  }
}

export async function waitForPendingSharedSettings(): Promise<void> {
  for (;;) {
    const pending = pendingSharedSettingsWrite;
    if (!pending) return;
    await pending;
  }
}

/**
 * Awaitable counterpart to `persistSettings`'s fire-and-forget bridge write.
 * Callers that need a guarantee the settings file reflects the latest store
 * state before triggering IPC that re-reads it from disk (e.g. reloading a
 * provider's live MCP servers) should `await` this first — otherwise a fast
 * follow-up call can race the write above and observe stale settings.
 *
 * While the store holds no settings authority (a refused or still pending
 * initial read with no recovering push) the flush stays passive: without
 * `requireSuccess` it resolves without writing, and with `requireSuccess` it
 * rejects — with the preserved read refusal when one exists — instead of
 * silently claiming a write confirmation that never happened. A required
 * flush with no verdict yet waits for the initial read to settle, but an
 * owner push that lands meanwhile establishes authority first and the flush
 * proceeds — it never starves on a read that never settles.
 */
export async function flushSharedSettings(
  options: { requireSuccess?: boolean } = {},
): Promise<void> {
  if (!hasBridge()) {
    return;
  }
  if (options.requireSuccess && !settingsWritesAdmitted()) {
    const admission = whenWritesAdmitted();
    try {
      await Promise.race([initialReadSettled, admission.promise]);
    } finally {
      // Promise.race never cancels its losing promise: whether the read
      // settled first — granting authority or surfacing the preserved
      // refusal — this flush must release its admission subscription instead
      // of keeping a waiter registered until some future grant.
      admission.unsubscribe();
    }
  }
  if (!settingsWritesAdmitted()) {
    if (options.requireSuccess) {
      // Surface the preserved read refusal when one exists; otherwise no
      // authority was ever established for this surface.
      const refusal = preservedReadRefusal();
      if (refusal.refused) throw refusal.error;
      const { i18n } = await import("../i18n/i18n");
      throw new Error(
        i18n._(
          msg`Settings aren't available yet, so your changes couldn't be saved. Please try again.`,
        ),
      );
    }
    return;
  }
  if (pendingSharedSettingsWrite) {
    await waitForPendingSharedSettings();
    if (options.requireSuccess && !latestSharedSettingsWriteResult.ok) {
      throw latestSharedSettingsWriteResult.error;
    }
    return;
  }
  await readBridge().setSharedSettings(selectSharedSettings(useSharedSettings.getState()));
}

function cacheSettingsSnapshot(settings: SharedSettingsInput): void {
  if (typeof window === "undefined") {
    return;
  }

  writeSettingsCache(settings, hasBridge());
}

function providerDraftConfigEqual(
  a: ProviderDraftConfig | undefined,
  b: ProviderDraftConfig,
): boolean {
  return (
    a !== undefined &&
    isThreadConfigCrewEqual(a.crew, b.crew) &&
    areSelectionBindingsEqual(a.selectionBinding, b.selectionBinding) &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.contextSize === b.contextSize &&
    a.fast === b.fast &&
    a.thinking === b.thinking &&
    a.mode === b.mode &&
    a.approvalPolicy === b.approvalPolicy &&
    a.approvalsReviewer === b.approvalsReviewer &&
    a.sandboxMode === b.sandboxMode
  );
}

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
    set({ hiddenModels: { ...current, [agentKind]: hiddenIds } });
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
    set({ threadDocksOrder: next });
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
    if (providerDraftConfigEqual(current[agentKind], config)) {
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

function selectSharedSettings(state: SharedSettingsState): SharedSettingsInput {
  return {
    themeMode: state.themeMode,
    themePreset: state.themePreset,
    customThemes: state.customThemes,
    locale: state.locale,
    gitTextLanguage: state.gitTextLanguage,
    terminalPosition: state.terminalPosition,
    windowsShellPath: state.windowsShellPath,
    windowsInternalShellPath: state.windowsInternalShellPath,
    windowsShellArguments: state.windowsShellArguments,
    commitGenProvider: state.commitGenProvider,
    commitGenModel: state.commitGenModel,
    commitGenEffort: state.commitGenEffort,
    commitGenFast: state.commitGenFast,
    titleGenProvider: state.titleGenProvider,
    titleGenModel: state.titleGenModel,
    titleGenEffort: state.titleGenEffort,
    titleGenFast: state.titleGenFast,
    conflictResolverProvider: state.conflictResolverProvider,
    conflictResolverModel: state.conflictResolverModel,
    conflictResolverEffort: state.conflictResolverEffort,
    conflictResolverFast: state.conflictResolverFast,
    // Canonical complete utility selections ride the same whole-document
    // write as their legacy scalar siblings. Deliberate preset edits keep
    // both in sync (the present tuple is the sole complete preset); there is
    // deliberately no backfill — an absent object stays absent until a
    // preset setter writes one.
    ...(state.commitGenSelection !== undefined
      ? { commitGenSelection: state.commitGenSelection }
      : {}),
    ...(state.titleGenSelection !== undefined
      ? { titleGenSelection: state.titleGenSelection }
      : {}),
    ...(state.conflictResolverSelection !== undefined
      ? { conflictResolverSelection: state.conflictResolverSelection }
      : {}),
    ...(state.experimentJudgeSelection !== undefined
      ? { experimentJudgeSelection: state.experimentJudgeSelection }
      : {}),
    ...(state.wslCommitGenSelection !== undefined
      ? { wslCommitGenSelection: state.wslCommitGenSelection }
      : {}),
    ...(state.wslTitleGenSelection !== undefined
      ? { wslTitleGenSelection: state.wslTitleGenSelection }
      : {}),
    ...(state.wslConflictResolverSelection !== undefined
      ? { wslConflictResolverSelection: state.wslConflictResolverSelection }
      : {}),
    experimentJudgeProvider: state.experimentJudgeProvider,
    experimentJudgeModel: state.experimentJudgeModel,
    experimentJudgeEffort: state.experimentJudgeEffort,
    experimentJudgeFast: state.experimentJudgeFast,
    memory: state.memory,
    conflictResolverPresentationMode: state.conflictResolverPresentationMode,
    wslCommitGenProvider: state.wslCommitGenProvider,
    wslCommitGenModel: state.wslCommitGenModel,
    wslCommitGenEffort: state.wslCommitGenEffort,
    wslCommitGenFast: state.wslCommitGenFast,
    wslTitleGenProvider: state.wslTitleGenProvider,
    wslTitleGenModel: state.wslTitleGenModel,
    wslTitleGenEffort: state.wslTitleGenEffort,
    wslTitleGenFast: state.wslTitleGenFast,
    wslConflictResolverProvider: state.wslConflictResolverProvider,
    wslConflictResolverModel: state.wslConflictResolverModel,
    wslConflictResolverEffort: state.wslConflictResolverEffort,
    wslConflictResolverFast: state.wslConflictResolverFast,
    wslConflictResolverPresentationMode: state.wslConflictResolverPresentationMode,
    agentSettings: state.agentSettings,
    machineScopeModes: state.machineScopeModes,
    machineSettings: state.machineSettings,
    hiddenModels: state.hiddenModels,
    disabledAgents: state.disabledAgents,
    providerOrder: state.providerOrder,
    acpRegistryInstalledAgents: state.acpRegistryInstalledAgents,
    acpRegistryAutoInstallOptOuts: state.acpRegistryAutoInstallOptOuts,
    agentInstances: state.agentInstances,
    collapseTerminalComposer: state.collapseTerminalComposer,
    followUpBehavior: state.followUpBehavior,
    cliPickerTarget: state.cliPickerTarget,
    threadDocksPlacement: state.threadDocksPlacement,
    threadDocksOrder: state.threadDocksOrder,
    staleThreadUnloadMinutes: state.staleThreadUnloadMinutes,
    autoArchiveDoneAfterDays: state.autoArchiveDoneAfterDays,
    scrollSpeed: state.scrollSpeed,
    terminalFontFamily: state.terminalFontFamily,
    agentTerminalFontSize: state.agentTerminalFontSize,
    guiChatFontSize: state.guiChatFontSize,
    terminalPanelFontSize: state.terminalPanelFontSize,
    preventSleepWhen: state.preventSleepWhen,
    preventScreenLockWhen: state.preventScreenLockWhen,
    launchAtStartup: state.launchAtStartup,
    startMinimized: state.startMinimized,
    closeToTray: state.closeToTray,
    remoteAccessEnabled: state.remoteAccessEnabled,
    remoteAccessLanEnabled: state.remoteAccessLanEnabled,
    remoteAccessTailscaleHttps: state.remoteAccessTailscaleHttps,
    remoteAccessAdvertisedUrl: state.remoteAccessAdvertisedUrl,
    threadRemoveAction: state.threadRemoveAction,
    autoMarkDoneOnPrMerge: state.autoMarkDoneOnPrMerge,
    newThreadMode: state.newThreadMode,
    homeScopeEnabled: state.homeScopeEnabled,
    sidebarHiddenShortcuts: state.sidebarHiddenShortcuts,
    sidebarShortcutOrder: state.sidebarShortcutOrder,
    sidebarTranslucency: state.sidebarTranslucency,
    newsLineEnabled: state.newsLineEnabled,
    newsLineActivity: state.newsLineActivity,
    dismissedPromotions: state.dismissedPromotions,
    sidebarGlassTint: state.sidebarGlassTint,
    autoShowTerminalPanel: state.autoShowTerminalPanel,
    computerUseLockedUse: state.computerUseLockedUse,
    computerUseLockedUseDimDisplay: state.computerUseLockedUseDimDisplay,
    worktreeStorageMode: state.worktreeStorageMode,
    worktreeBasePath: state.worktreeBasePath,
    wslWorktreeBasePath: state.wslWorktreeBasePath,
    gitReviewMode: state.gitReviewMode,
    prCreateMode: state.prCreateMode,
    prAutomationDefault: state.prAutomationDefault,
    prMergeMethod: state.prMergeMethod,
    commitDefaultAction: state.commitDefaultAction,
    providerConfigs: state.providerConfigs,
    providerModelPreferences: state.providerModelPreferences,
    lastPresentationModeByAgent: state.lastPresentationModeByAgent,
    lastUsedProjectDirs: state.lastUsedProjectDirs,
    editorLspEnabled: state.editorLspEnabled,
    searchUseIgnoreFiles: state.searchUseIgnoreFiles,
    searchExclude: state.searchExclude,
    disableCliHookPlugin: state.disableCliHookPlugin,
    dismissedHookInstallProposals: state.dismissedHookInstallProposals,
    enabledMcpServers: state.enabledMcpServers,
    mcpServers: state.mcpServers,
    disabledBuiltInMcpServers: state.disabledBuiltInMcpServers,
    installedPlugins: state.installedPlugins,
    disabledBuiltInMcpTools: state.disabledBuiltInMcpTools,
    notificationsEnabled: state.notificationsEnabled,
    notificationSound: state.notificationSound,
    notificationFilter: state.notificationFilter,
    notificationStatuses: state.notificationStatuses,
    notifyL2Cli: state.notifyL2Cli,
    remotePushEnabled: state.remotePushEnabled,
    remotePushRedactContent: state.remotePushRedactContent,
    workspaces: state.workspaces,
    crews: state.crews,
    wslCrews: state.wslCrews,
    favoriteModels: state.favoriteModels,
    recentModels: state.recentModels,
    agentSelectionUsage: state.agentSelectionUsage,
    crossagentPausedProviders: state.crossagentPausedProviders,
    crossagentHiddenModels: state.crossagentHiddenModels,
    browser: state.browser,
    audio: state.audio,
    usage: state.usage,
    usageDisplayMode: state.usageDisplayMode,
    privacy: state.privacy,
    hostResourceAdmission: state.hostResourceAdmission,
    crossagentRoutingGuide: state.crossagentRoutingGuide,
  };
}

/**
 * Applies settings that changed outside this renderer's setters — a remote
 * client editing desktop settings, or (in the PWA) the paired desktop's
 * values arriving over the remote API. Updates the store and the local cache
 * WITHOUT writing back through the bridge, so external updates never echo.
 */
/**
 * Resolves once the authoritative settings have been loaded from the main
 * process (or immediately when there is no bridge). Callers making a
 * settings-dependent decision right after app launch — before hydration —
 * should await this instead of reading defaults or a stale cache.
 */
export function whenSharedSettingsHydrated(): Promise<void> {
  if (useSharedSettings.getState().sharedSettingsHydrated) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useSharedSettings.subscribe((state) => {
      if (state.sharedSettingsHydrated) {
        unsubscribe();
        resolve();
      }
    });
  });
}

export function applyExternalSharedSettings(partial: Partial<SharedSettings>): void {
  useSharedSettings.setState((state) => ({ ...state, ...partial, sharedSettingsHydrated: true }));
  cacheSettingsSnapshot(selectSharedSettings(useSharedSettings.getState()));
  // Owner-pushed settings are authoritative (paired desktop values arriving
  // over the remote sync, or a remote client's edit): mark the store hydrated
  // so persistence and hydration waiters proceed without a local read-back.
  // Admission is deliberate though: only a whole snapshot speaks for every
  // settings key, so only it can recover write authority while the initial
  // read is pending or was refused. A partial push must not bless the
  // untouched fallback defaults as whole truth — unless this surface's write
  // path is the mirror-bounded diff push (the browser client and Electron
  // attached to a standalone owner alike), which the delivered values do
  // authorize. Which write path applies is a runtime transport fact, not an
  // Electron boolean.
  noteExternalPush(partial, settingsBridgeWriteIsBounded());
}

if (!hasBridge()) {
  // No client bridge: persistence is device-local only — there is no host
  // settings document to clobber, so writes are admitted from the start.
  admitLocalSettingsWrites();
} else if (!isStandaloneAttachRuntime()) {
  const readEpoch = beginInitialRead();
  initialReadSettled = (async () => {
    try {
      const settings = await readBridge().getSharedSettings();
      // A whole owner push that landed mid-read granted complete authority:
      // its values — and any local edit accepted since — are newer than this
      // snapshot by construction, and the push already hydrated the store.
      // Publishing the read then would roll the store and the cache back to
      // obsolete state, so the read is retired unpublished. Otherwise pushes
      // delivered newer owner fields that are reconciled over the read: it
      // stays admitted — it is the only complete authoritative base — so
      // neither the older snapshot nor a partial push can clobber the other.
      const settlement = takeInitialReadReconciliation(readEpoch);
      if (settlement.supersededByWholeAuthority) {
        return;
      }
      const normalized = normalizeSharedSettings(settings);
      const admitted = settlement.pushedFields
        ? { ...normalized, ...settlement.pushedFields }
        : normalized;
      useSharedSettings.setState((state) => ({
        ...state,
        ...admitted,
        sharedSettingsHydrated: true,
      }));
      writeStoredJson(STORAGE_KEY, admitted);
      admitInitialRead();
    } catch (error) {
      // A refused read is never authority: the refusal is preserved so a
      // required flush can surface it, persisted writes stay blocked until
      // a successful read or a whole owner push recovers, and hydration
      // waiters still proceed with the best-available view. A failure that
      // settles after a newer push superseded the read records nothing.
      if (noteInitialReadFailure(error, readEpoch)) {
        useSharedSettings.setState({ sharedSettingsHydrated: true });
      }
    }
  })();
}
// Attached Electron (bridge present, standalone-attach runtime) starts no
// local read: the local handler loud-rejects `getSharedSettings` and the
// owner's values arrive over the remote pull/push sync, whose delivered
// mirror pushes grant the bounded write admission.
