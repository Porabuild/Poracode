import { useExperimentalRuntime } from "./experimentalRuntime";
import { msg } from "@lingui/core/macro";
import { isRemoteSession, readBridge } from "../bridge";
import { hasAnyClientBridge, isStandaloneAttachRuntime } from "../clientRuntime";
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
import {
  defaultSharedSettings,
  normalizeSharedSettings,
  type SharedSettings,
  type SharedSettingsInput,
} from "@/shared/settings";
import { writeStoredJson } from "@/renderer/utils/localStorage";

const STORAGE_KEY = "poracode-shared-settings";

/**
 * The store surface this module drives. `sharedSettingsStore` binds it once
 * its zustand store exists, so persistence and hydration never import the
 * store back — the two modules have no runtime import cycle.
 */
interface SharedSettingsBridgeBinding {
  getSettings: () => SharedSettings;
  isHydrated: () => boolean;
  mergeState: (partial: Partial<SharedSettings>, hydrated: boolean) => void;
  subscribeHydrated: (listener: () => void) => () => void;
}

let binding: SharedSettingsBridgeBinding | undefined;

function requireBinding(): SharedSettingsBridgeBinding {
  if (!binding) {
    throw new Error("Shared settings bridge used before the store was bound");
  }
  return binding;
}

export function bindSharedSettingsBridge(next: SharedSettingsBridgeBinding): void {
  binding = next;
}

export function hasBridge(): boolean {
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

export function selectSharedSettings(state: SharedSettings): SharedSettingsInput {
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
    threadDocksOrderCustomized: state.threadDocksOrderCustomized,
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
    remoteAccessLanAllowed: state.remoteAccessLanAllowed,
    remoteAccessTailscaleHttps: state.remoteAccessTailscaleHttps,
    remoteAccessAdvertisedUrl: state.remoteAccessAdvertisedUrl,
    threadRemoveAction: state.threadRemoveAction,
    autoMarkDoneOnPrMerge: state.autoMarkDoneOnPrMerge,
    showAllPermissionModes: state.showAllPermissionModes,
    newThreadMode: state.newThreadMode,
    homeScopeEnabled: state.homeScopeEnabled,
    sidebarHiddenShortcuts: state.sidebarHiddenShortcuts,
    sidebarShortcutOrder: state.sidebarShortcutOrder,
    sidebarTranslucency: state.sidebarTranslucency,
    colorfulProjectBadges: state.colorfulProjectBadges,
    chatWidth: state.chatWidth,
    uiDensity: state.uiDensity,
    interfaceContrast: state.interfaceContrast,
    uiFontFamily: state.uiFontFamily,
    codeFontFamily: state.codeFontFamily,
    codeWordWrap: state.codeWordWrap,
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
    bloodHelpersBackend: state.bloodHelpersBackend,
    bloodFrontend: state.bloodFrontend,
    privacy: state.privacy,
    hostResourceAdmission: state.hostResourceAdmission,
    crossagentRoutingGuide: state.crossagentRoutingGuide,
  };
}

export function loadFallbackSettings(): SharedSettings {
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
let deferredExternalSharedSettings: Partial<SharedSettings> | undefined;
let localSettingsWriteGeneration = 0;
let initialReadSettled: Promise<void> = Promise.resolve();

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], b[i])) return false;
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
    if (!valuesEqual(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

function partialDiffersFromCurrent(partial: Partial<SharedSettings>): boolean {
  const current = requireBinding().getSettings();
  for (const [key, value] of Object.entries(partial) as [keyof SharedSettings, unknown][]) {
    if (value === undefined) continue;
    if (!valuesEqual(current[key], value)) return true;
  }
  return false;
}

function reconcileDeferredExternalSettings(): void {
  const deferred = deferredExternalSharedSettings;
  deferredExternalSharedSettings = undefined;
  if (!deferred) return;
  if (latestSharedSettingsWriteResult.ok && !partialDiffersFromCurrent(deferred)) return;
  let bridge: ReturnType<typeof readBridge>;
  try {
    bridge = readBridge();
  } catch {
    return;
  }
  if (typeof bridge.getSharedSettings !== "function") return;
  const reconcileGeneration = localSettingsWriteGeneration;
  void bridge
    .getSharedSettings()
    .then((authoritative) => {
      if (
        pendingSharedSettingsWrite !== undefined ||
        queuedSharedSettingsWrite !== undefined ||
        localSettingsWriteGeneration !== reconcileGeneration
      ) {
        return;
      }
      const normalized = normalizeSharedSettings(authoritative);
      const store = requireBinding();
      store.mergeState(normalized, true);
      cacheSettingsSnapshot(selectSharedSettings(store.getSettings()));
    })
    .catch(() => {
      // A later push or write will reconcile if the host is temporarily unavailable.
    });
}

function drainSharedSettingsWrites(): void {
  if (pendingSharedSettingsWrite || !queuedSharedSettingsWrite) return;
  pendingSharedSettingsWrite = (async () => {
    while (queuedSharedSettingsWrite) {
      const settings = queuedSharedSettingsWrite;
      queuedSharedSettingsWrite = undefined;
      deferredExternalSharedSettings = undefined;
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
    if (queuedSharedSettingsWrite) {
      drainSharedSettingsWrites();
      return;
    }
    reconcileDeferredExternalSettings();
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

export function persistSettings(settings: SharedSettingsInput): void {
  if (typeof window === "undefined") {
    return;
  }

  const ownerWrite = hasBridge() && settingsWritesAdmitted();
  writeSettingsCache(settings, ownerWrite);

  if (ownerWrite) {
    // Whole-document writes must stay ordered. Coalesce changes that arrive
    // while one write is in flight so a slower older IPC call can never land
    // after the newest settings and resurrect stale plugin/provider state.
    localSettingsWriteGeneration += 1;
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
  await readBridge().setSharedSettings(selectSharedSettings(requireBinding().getSettings()));
}

export function cacheSettingsSnapshot(settings: SharedSettingsInput): void {
  if (typeof window === "undefined") {
    return;
  }

  writeSettingsCache(settings, hasBridge());
}

/**
 * Resolves once the authoritative settings have been loaded from the main
 * process (or immediately when there is no bridge). Callers making a
 * settings-dependent decision right after app launch — before hydration —
 * should await this instead of reading defaults or a stale cache.
 */
export function whenSharedSettingsHydrated(): Promise<void> {
  const store = requireBinding();
  if (store.isHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.subscribeHydrated(() => {
      unsubscribe();
      resolve();
    });
  });
}

/**
 * Applies settings that changed outside this renderer's setters — a remote
 * client editing desktop settings, or (in the PWA) the paired desktop's
 * values arriving over the remote API. Updates the store and the local cache
 * WITHOUT writing back through the bridge, so external updates never echo.
 */
export function applyExternalSharedSettings(partial: Partial<SharedSettings>): void {
  // While a managed whole-document write is in flight or queued, an incoming
  // settings-changed IPC event can carry an earlier snapshot echoed back after
  // a newer optimistic local edit was already applied. Skip it so the UI does
  // not flicker backward; the queued newest write will commit the true state.
  if (
    (pendingSharedSettingsWrite !== undefined || queuedSharedSettingsWrite !== undefined) &&
    !settingsBridgeWriteIsBounded()
  ) {
    deferredExternalSharedSettings = partial;
    return;
  }
  const store = requireBinding();
  store.mergeState(partial, true);
  cacheSettingsSnapshot(selectSharedSettings(store.getSettings()));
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

/** Starts the one-shot initial read (or the no-bridge local admission). */
export function startSharedSettingsHydration(): void {
  if (!hasBridge()) {
    // No client bridge: persistence is device-local only — there is no host
    // settings document to clobber, so writes are admitted from the start.
    admitLocalSettingsWrites();
  } else if (!isStandaloneAttachRuntime()) {
    const readEpoch = beginInitialRead();
    initialReadSettled = (async () => {
      try {
        const settings = await readBridge().getSharedSettings();
        if (!isRemoteSession())
          useExperimentalRuntime.setState({ local: settings.experimentalRuntime });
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
        requireBinding().mergeState(admitted, true);
        writeStoredJson(STORAGE_KEY, admitted);
        admitInitialRead();
      } catch (error) {
        // A refused read is never authority: the refusal is preserved so a
        // required flush can surface it, persisted writes stay blocked until
        // a successful read or a whole owner push recovers, and hydration
        // waiters still proceed with the best-available view. A failure that
        // settles after a newer push superseded the read records nothing.
        if (noteInitialReadFailure(error, readEpoch)) {
          requireBinding().mergeState({}, true);
        }
      }
    })();
  }
  // Attached Electron (bridge present, standalone-attach runtime) starts no
  // local read: the local handler loud-rejects `getSharedSettings` and the
  // owner's values arrive over the remote pull/push sync, whose delivered
  // mirror pushes grant the bounded write admission.
}
