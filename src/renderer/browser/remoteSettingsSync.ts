import { useExperimentalRuntime, offersExperiments } from "@/renderer/state/experimentalRuntime";
import { msg } from "@lingui/core/macro";
import {
  applyExternalSharedSettings,
  useSharedSettings,
} from "@/renderer/state/sharedSettingsStore";
import {
  REMOTE_SETTINGS_KEYS,
  type RemoteSettingsClient,
  type RemoteSettings,
  type RemoteSettingsPatch,
} from "@/shared/remote";
import type { SharedSettingsInput, UsageSettings } from "@/shared/settings";

/**
 * Two-way sync for the desktop's remote-editable settings (AI helpers,
 * agent/model configuration, host thread/git/shell policies, and persistent
 * composer MCP enablement).
 * The browser client's settings store holds both kinds of keys: device-local ones that
 * live in this device's localStorage, and the remote keys mirrored here from
 * the paired desktop. Hydration pulls the desktop's values in (without
 * echoing a write); the bridge shim routes every store persist through
 * {@link pushDesktopSettingsDiff}, which forwards only the host-owned remote
 * keys that actually changed.
 */

let desktopSettings: RemoteSettings | null = null;
let pendingPushes = 0;
let settingsGeneration = 0;
const additiveRemoteSettingsKeys = new Set<keyof RemoteSettings>([
  "usage",
  "searchUseIgnoreFiles",
  "searchExclude",
  "crews",
  "crossagentPausedProviders",
  "crossagentHiddenModels",
  "wslCrews",
  "autoArchiveDoneAfterDays",
  "autoMarkDoneOnPrMerge",
  "showAllPermissionModes",
  "staleThreadUnloadMinutes",
  "hostResourceAdmission",
  "windowsShellPath",
  "windowsInternalShellPath",
  "windowsShellArguments",
  "prCreateMode",
  "memory",
  "installedPlugins",
]);
// Monotonic id of the most recent push. Only its resolution may write back to
// desktopSettings, so a slow or failed earlier push can't clobber the value a
// newer push already committed (nor a late push repopulate after a reset).
let latestPushToken = 0;
/**
 * Orders what this bridge has learned about the host's settings. Every truth
 * applied to the snapshot carries the clock value from when it was read or
 * confirmed, so a host read issued before a newer truth was applied is known
 * to be stale when it resolves. Without that, a slow read landing after a
 * paired-host write would put the pre-write value back in the store, and the
 * edit after that would push it to the host.
 */
let truthClock = 0;
let appliedTruth = 0;

/** Remote-editable values are JSON data (scalars plus the agent/model
 * records); structural comparison is what "changed" means here. */
function settingChanged(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return false;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    return JSON.stringify(a) !== JSON.stringify(b);
  }
  return true;
}

// These remain on the wire for older hosts/clients, but each client owns its
// own value locally instead of pulling or pushing it across hosts.
const clientOwnedSettingsKeys: ReadonlySet<keyof RemoteSettings> = new Set([
  // Host-specific choices use only the selected host's guarded settings editor.
  // Never push a browser's cached opt-in to a different machine.
  "bloodHelpersBackend",
  "bloodFrontend",
  "experimentalRuntime",
  "newsLineEnabled",
  "newsLineActivity",
  "followUpBehavior",
  "prCreateMode",
]);

const HOST_USAGE_KEYS = [
  "autoRefresh",
  "refreshIntervalMinutes",
  "providerRefreshIntervals",
  "disabledProviders",
] as const satisfies readonly (keyof UsageSettings)[];

function readClientUsageDisplay():
  | Pick<
      UsageSettings,
      | "showInSidebar"
      | "sidebarHiddenProviders"
      | "showEstimatedCost"
      | "providerOrder"
      | "collapsedProviders"
      | "selectedRingGroups"
    >
  | undefined {
  const current = useSharedSettings?.getState?.()?.usage;
  if (!current) return undefined;
  return {
    showInSidebar: current.showInSidebar,
    sidebarHiddenProviders: current.sidebarHiddenProviders,
    showEstimatedCost: current.showEstimatedCost,
    providerOrder: current.providerOrder,
    collapsedProviders: current.collapsedProviders,
    selectedRingGroups: current.selectedRingGroups,
  };
}

/** Combine host-owned collection policy with this client's local usage display preferences. */
function projectHostUsage(hostUsage: UsageSettings): UsageSettings {
  const clientDisplay = readClientUsageDisplay();
  return clientDisplay ? { ...hostUsage, ...clientDisplay } : hostUsage;
}

function hostUsageChanged(localUsage: UsageSettings, syncedUsage: UsageSettings): boolean {
  return HOST_USAGE_KEYS.some((field) => settingChanged(localUsage[field], syncedUsage[field]));
}

/** Build the wire `usage` object from local collection edits while keeping the host's display fields intact. */
function mergeHostUsageForWire(
  localUsage: UsageSettings,
  syncedUsage: UsageSettings,
): UsageSettings {
  return {
    ...syncedUsage,
    autoRefresh: localUsage.autoRefresh,
    refreshIntervalMinutes: localUsage.refreshIntervalMinutes,
    providerRefreshIntervals: localUsage.providerRefreshIntervals,
    disabledProviders: localUsage.disabledProviders,
  };
}

/**
 * The part of a host settings document that belongs in the settings store: the
 * keys it carries, minus the client-owned ones. `keys` narrows it to the keys
 * an edit changed. A key the host leaves out stays out, because an optional
 * key must be omitted rather than passed as `undefined`.
 */
function storeViewOf(
  settings: RemoteSettings,
  keys?: readonly (keyof RemoteSettings)[],
): Partial<SharedSettingsInput> {
  const view: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) continue;
    if (clientOwnedSettingsKeys.has(key as keyof RemoteSettings)) continue;
    if (keys && !keys.includes(key as keyof RemoteSettings)) continue;
    view[key] = key === "usage" ? projectHostUsage(value as UsageSettings) : value;
  }
  return view as Partial<SharedSettingsInput>;
}

/**
 * Reads the host's settings and applies them once the read settles, unless
 * `isCurrent` turned false or a newer truth was applied in the meantime. The
 * read is stamped here, when it is issued, for that second check. Rejects when
 * the host cannot be read; the caller decides what that means for it.
 */
export function refreshDesktopSettings(
  client: RemoteSettingsClient,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const generation = settingsGeneration;
  const read = ++truthClock;
  return Promise.resolve()
    .then(() => client.settings())
    .then((settings) => {
      if (isCurrent() && generation === settingsGeneration) applyDesktopSettings(settings, read);
    });
}

/**
 * Applies the desktop's settings into the shared store (no write-back).
 * `read` is the stamp of the read that produced `settings`; a truth already in
 * hand, such as a paired write's response, may leave it out.
 */
export function applyDesktopSettings(settings: RemoteSettings, read: number = ++truthClock): void {
  // A refresh fetched concurrently with an in-flight edit carries values from
  // before that edit; let the push response win instead of flip-flopping.
  if (pendingPushes > 0) return;
  // The read predates a truth applied since, so it carries older values.
  if (read < appliedTruth) return;
  appliedTruth = read;
  desktopSettings = settings;
  useExperimentalRuntime.setState({
    remoteAvailable: offersExperiments(settings.experimentalRuntime),
  });
  applyExternalSharedSettings(storeViewOf(settings));
}

/** Forget the synced snapshot (disconnect / switching desktops). */
export function resetDesktopSettings(): void {
  desktopSettings = null;
  useExperimentalRuntime.setState({ remoteAvailable: false });
  settingsGeneration += 1;
  pendingPushes = 0;
  // Invalidate any in-flight push so its late resolution can't repopulate the
  // snapshot for a desktop we've since switched away from.
  latestPushToken += 1;
}

/** Identifies the current snapshot; changes whenever {@link resetDesktopSettings} runs. */
export function readDesktopSettingsGeneration(): number {
  return settingsGeneration;
}

/**
 * Mirrors an edit that reached the host through its own client (a paired-host
 * write) into this bridge's snapshot and the settings store.
 *
 * A remote client edits its bridge host two ways: most settings through the
 * bridge, and some pages through the host's paired client. The two must agree
 * on every key this client did not edit itself. Without the mirror the next
 * push response teaches the bridge the host's new value while the store still
 * holds the old one, and the edit after that reads as a local change and
 * pushes the old value back, undoing the paired write.
 *
 * Once a snapshot exists only the edited keys are mirrored, so an unrelated
 * local edit still in flight keeps its value. Before that the write's response
 * is the host's whole truth and seeds the snapshot from it. `generation` must
 * be the value read before the write started: a mirror that outlives a reset
 * belongs to another host's snapshot.
 */
export function mirrorDesktopSettingsEdit(
  settings: RemoteSettings,
  keys: readonly (keyof RemoteSettings)[],
  generation: number,
): void {
  if (generation !== settingsGeneration) return;
  // The response confirms the host's truth now, after any read issued earlier.
  appliedTruth = ++truthClock;
  if (desktopSettings === null) {
    desktopSettings = settings;
    applyExternalSharedSettings(storeViewOf(settings));
    return;
  }
  const rawEdited: Record<string, unknown> = {};
  for (const key of keys) {
    if (settings[key] === undefined || clientOwnedSettingsKeys.has(key)) continue;
    rawEdited[key] = settings[key];
  }
  const edited = storeViewOf(settings, keys);
  if (Object.keys(edited).length === 0) return;
  desktopSettings = { ...desktopSettings, ...rawEdited } as RemoteSettings;
  applyExternalSharedSettings(edited);
}

/** Forwards changed host-owned remote-editable keys to the desktop. No-op until the
 * desktop's settings have been hydrated, so local defaults never clobber it. */
export function pushDesktopSettingsDiff(
  client: RemoteSettingsClient | null,
  settings: SharedSettingsInput,
): void {
  const synced = desktopSettings;
  if (!client || !synced) return;
  const patch: RemoteSettingsPatch = {};
  const merged: RemoteSettings = { ...synced };
  for (const key of REMOTE_SETTINGS_KEYS) {
    if (clientOwnedSettingsKeys.has(key)) continue;
    // An omitted additive key identifies an older host. Do not repeatedly
    // send that host a field its remote-v3 settings schema cannot retain.
    if (additiveRemoteSettingsKeys.has(key) && synced[key] === undefined) continue;
    if (key === "usage") {
      const localUsage = settings.usage;
      const syncedUsage = synced.usage;
      if (localUsage && syncedUsage && hostUsageChanged(localUsage, syncedUsage)) {
        const nextWireUsage = mergeHostUsageForWire(localUsage, syncedUsage);
        patch.usage = nextWireUsage;
        merged.usage = nextWireUsage;
      }
      continue;
    }
    if (settingChanged(settings[key], synced[key])) {
      (patch as Record<string, unknown>)[key] = settings[key];
      (merged as Record<string, unknown>)[key] = settings[key];
    }
  }
  if (Object.keys(patch).length === 0) return;
  // Optimistically advance the snapshot so identical follow-up persists
  // (the store writes the full object on every change) don't re-send.
  desktopSettings = merged;
  pendingPushes += 1;
  const generation = settingsGeneration;
  const token = ++latestPushToken;
  let refused = false;
  client
    .updateSettings(patch)
    .then((next) => {
      // Ignore an out-of-order resolution from a superseded push.
      if (generation === settingsGeneration && token === latestPushToken) {
        appliedTruth = ++truthClock;
        desktopSettings = next;
      }
    })
    .catch(() => {
      // Only the latest push's failure invalidates the snapshot; an older push
      // failing after a newer one succeeded must not discard the newer value.
      if (generation === settingsGeneration && token === latestPushToken) {
        desktopSettings = null;
        refused = true;
      }
    })
    .finally(() => {
      if (generation !== settingsGeneration) return;
      pendingPushes -= 1;
      if (refused) recoverFromRefusedEdit(client);
    });
}

/**
 * Follows a push the host did not take, such as a write from a read-only
 * pairing. The store still shows the unsaved edit and, with the snapshot
 * gone, nothing more would be sent: tell the user, then read the host again.
 * That read returns the store to what the host holds and revives the
 * snapshot, unless a newer truth was applied in the meantime.
 */
function recoverFromRefusedEdit(client: RemoteSettingsClient): void {
  void refreshDesktopSettings(client).catch(() => undefined);
  // Loaded here rather than at startup: this path runs only on a failed write.
  void Promise.all([import("@heroui/react"), import("@/renderer/i18n/i18n")])
    .then(([{ toast }, { i18n }]) =>
      toast.danger(
        i18n._(
          msg`Couldn't save this change on the host. Check your connection and permissions, then try again.`,
        ),
      ),
    )
    .catch(() => undefined);
}
