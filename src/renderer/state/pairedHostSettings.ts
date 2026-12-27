import { useEffect } from "react";
import { msg } from "@lingui/core/macro";
import { create } from "zustand";
import type { RemoteSettings, RemoteSettingsPatch } from "@/shared/remote";
import { defaultSharedSettings } from "@/shared/settings";
import { isRemoteSession } from "@/renderer/bridge";
import {
  mirrorDesktopSettingsEdit,
  readDesktopSettingsGeneration,
} from "@/renderer/browser/remoteSettingsSync";
import { i18n } from "@/renderer/i18n/i18n";
import { offersExperiments, useExperimentalRuntime } from "./experimentalRuntime";
import { useSharedSettings } from "./sharedSettingsStore";
import { currentRemoteServerGeneration } from "./remoteServers/eventSocketRegistry";
import { selectBrowserBridgeClientServer } from "./remoteServers/browserBridge";
import { remoteConnectionKey } from "./remoteServers/types";
import { useRemoteServersStore } from "./remoteServersStore";

type Entry = {
  generation: number;
  settings?: RemoteSettings;
  error?: unknown;
};

/** What subscribers see: the host's last document with every pending edit laid over it. */
const useDocuments = create<Record<string, Entry>>(() => ({}));
/** The host's last confirmed document, kept apart from the optimistic view. */
const authoritative = new Map<string, Entry>();
/** Edits shown before the host confirmed them, oldest first. */
const pendingEdits = new Map<string, { generation: number; patch: RemoteSettingsPatch }[]>();
const pendingReads = new Map<string, Promise<void>>();
const pendingWrites = new Map<string, Promise<void>>();

function online(key: string, generation: number) {
  const state = useRemoteServersStore.getState();
  return (
    generation === currentRemoteServerGeneration(key) &&
    state.runtime[key]?.status === "online" &&
    state.servers.some((server) => remoteConnectionKey(server) === key)
  );
}

function applyPatch(settings: RemoteSettings, patch: RemoteSettingsPatch): RemoteSettings {
  const next: Record<string, unknown> = { ...settings };
  for (const [field, value] of Object.entries(patch)) if (value !== undefined) next[field] = value;
  return next as RemoteSettings;
}

function viewOf(key: string, entry: Entry): Entry {
  const settings = entry.settings;
  const edits = pendingEdits.get(key)?.filter((edit) => edit.generation === entry.generation);
  if (!settings || !edits?.length) return entry;
  return { ...entry, settings: edits.reduce((doc, edit) => applyPatch(doc, edit.patch), settings) };
}

/** Advertise online hosts, including an alternate Nightly host in a stable
 * web client. The bridge host already supplies its own availability. */
export function refreshPairedRuntimeAvailability() {
  const state = useRemoteServersStore.getState();
  const pairedAvailable = state.servers.some((server) => {
    const key = remoteConnectionKey(server);
    const entry = authoritative.get(key);
    return (
      entry !== undefined &&
      offersExperiments(entry.settings?.experimentalRuntime) &&
      state.runtime[key]?.status === "online" &&
      entry.generation === currentRemoteServerGeneration(key) &&
      !isBridgeSettingsHost(key)
    );
  });
  if (pairedAvailable !== useExperimentalRuntime.getState().pairedAvailable)
    useExperimentalRuntime.setState({ pairedAvailable });
}

/** Records the host's document and shows it under any edits it has not absorbed yet. */
function publish(key: string, entry: Entry) {
  if (!online(key, entry.generation)) return;
  authoritative.set(key, entry);
  refreshPairedRuntimeAvailability();
  useDocuments.setState({ [key]: viewOf(key, entry) });
}

/**
 * Shows `patch` at once; returns the function that withdraws it. Withdrawing
 * repaints from the host's document unless the caller is about to publish one.
 */
function showOptimistically(key: string, generation: number, patch: RemoteSettingsPatch) {
  const edit = { generation, patch };
  pendingEdits.set(key, [...(pendingEdits.get(key) ?? []), edit]);
  const base = authoritative.get(key);
  if (base && online(key, generation)) useDocuments.setState({ [key]: viewOf(key, base) });
  return (repaint = true) => {
    const rest = (pendingEdits.get(key) ?? []).filter((candidate) => candidate !== edit);
    if (rest.length > 0) pendingEdits.set(key, rest);
    else pendingEdits.delete(key);
    const current = authoritative.get(key);
    if (repaint && current && online(key, current.generation))
      useDocuments.setState({ [key]: viewOf(key, current) });
  };
}

/**
 * True when `key` is the host this client's bridge serves settings for. A
 * remote client then reaches that host two ways — through the bridge for most
 * settings, and through its paired client from pages that scope to a host —
 * and both views of it have to stay equal.
 */
function isBridgeSettingsHost(key: string): boolean {
  if (!isRemoteSession()) return false;
  const bridge = selectBrowserBridgeClientServer(useRemoteServersStore.getState());
  return bridge !== undefined && remoteConnectionKey(bridge) === key;
}

export function refreshPairedHostSettings(key: string, generation: number): void {
  const pendingKey = JSON.stringify([key, generation]);
  if (!online(key, generation) || pendingReads.has(pendingKey)) return;
  const existingWrite = pendingWrites.get(key);
  const request = (existingWrite ?? Promise.resolve())
    .then(() => useRemoteServersStore.getState().withClient(key, (client) => client.settings()))
    .then(
      (settings) => publish(key, { generation, settings }),
      (error: unknown) => publish(key, { generation, error }),
    )
    .finally(() => {
      pendingReads.delete(pendingKey);
    });
  pendingReads.set(pendingKey, request);
}

export function usePairedHostSettingsSelector<T>(
  key: string | undefined,
  selector: (entry: Entry | undefined) => T,
): T {
  const generation = key ? currentRemoteServerGeneration(key) : 0;
  const status = useRemoteServersStore((s) => (key ? s.runtime[key]?.status : undefined));
  useEffect(() => {
    if (key && status === "online") refreshPairedHostSettings(key, generation);
  }, [key, generation, status]);
  return useDocuments((s) => {
    const entry = key ? s[key] : undefined;
    return selector(status === "online" && entry?.generation === generation ? entry : undefined);
  });
}

export function usePairedHostSettings(key: string | undefined): Entry | undefined {
  return usePairedHostSettingsSelector(key, (entry) => entry);
}

/**
 * Compose deltas against the owner's current document, not a UI projection.
 *
 * The edit is also shown at once, computed from the document on screen, so a
 * control does not wait on the host's round trips to move. Writes stay
 * serialized per host; a failed write withdraws its edit and rejects. The
 * owner's document, read at the head of the queue, remains the authority for
 * the patch actually sent.
 */
export function editPairedHostSettings(
  key: string,
  edit: (current: RemoteSettings) => RemoteSettingsPatch | undefined,
): Promise<void> {
  const generation = currentRemoteServerGeneration(key);
  const settingsGeneration = readDesktopSettingsGeneration();
  let withdraw: ((repaint?: boolean) => void) | undefined;
  const shown = useDocuments.getState()[key];
  if (shown?.settings && shown.generation === generation && online(key, generation)) {
    try {
      const preview = edit(shown.settings);
      if (preview) withdraw = showOptimistically(key, generation, preview);
    } catch {
      // The queued run recomputes against the owner's document and reports it.
    }
  }
  const queued = Promise.all([
    pendingWrites.get(key),
    pendingReads.get(JSON.stringify([key, generation])),
  ]);
  const assertCurrent = () => {
    if (!online(key, generation)) throw new Error(i18n._(msg`Connection failed.`));
  };
  const next = queued
    .then(async () => {
      assertCurrent();
      await useRemoteServersStore.getState().withClient(key, async (client) => {
        assertCurrent();
        const before = await client.settings();
        assertCurrent();
        const patch = edit(before);
        const settings = patch ? await client.updateSettings(patch) : before;
        withdraw?.(false);
        withdraw = undefined;
        publish(key, { generation, settings });
        // The bridge did not see this write. Mirror it, or its next push response
        // would show a value the settings store never learned, and the store edit
        // after that would push the old value back over this one.
        if (patch && isBridgeSettingsHost(key))
          mirrorDesktopSettingsEdit(
            settings,
            Object.keys(patch) as (keyof RemoteSettings)[],
            settingsGeneration,
          );
      });
    })
    .catch((error: unknown) => {
      withdraw?.();
      throw error;
    });
  const settled = next
    .catch(() => undefined)
    .finally(() => {
      if (pendingWrites.get(key) === settled) pendingWrites.delete(key);
    });
  pendingWrites.set(key, settled);
  return next;
}

export function readPairedHostSettings(key: string): RemoteSettings | undefined {
  const entry = useDocuments.getState()[key];
  return entry && online(key, entry.generation) ? entry.settings : undefined;
}

/** True when any hydrated paired host has idle-thread unloading enabled. */
export function useAnyPairedHostStaleThreadUnloadEnabled(): boolean {
  return useDocuments((docs) =>
    Object.values(docs).some((entry) => (entry.settings?.staleThreadUnloadMinutes ?? 0) > 0),
  );
}

/** Missing or offline host data must not inherit another machine's preferences. */
export function useHostSetting<
  Key extends keyof RemoteSettings & keyof typeof defaultSharedSettings,
>(connectionKey: string | undefined, field: Key) {
  const local = useSharedSettings((settings) => settings[field]);
  const remote = usePairedHostSettings(connectionKey);
  return connectionKey ? (remote?.settings?.[field] ?? defaultSharedSettings[field]) : local;
}

/** Enables or disables an agent kind on the local store or a paired host. */
export function setHostAgentDisabled(
  connectionKey: string | undefined,
  agentKind: string,
  disabled: boolean,
): void | Promise<void> {
  if (connectionKey === undefined) {
    useSharedSettings.getState().setAgentDisabled(agentKind, disabled);
    return;
  }
  return editPairedHostSettings(connectionKey, (current) => {
    const list = current.disabledAgents ?? [];
    const has = list.includes(agentKind);
    if (disabled === has) return undefined;
    return {
      disabledAgents: disabled ? [...list, agentKind] : list.filter((kind) => kind !== agentKind),
    };
  });
}

/**
 * Adds exact model ids to one visibility key's hidden list on the host that
 * owns the settings: the local store, or a paired host's current document.
 * `defaultHiddenIds` seed the list while the host has no saved one, so the
 * first explicit hide keeps the provider's default-hidden models hidden.
 */
export function addHostHiddenModels(
  connectionKey: string | undefined,
  hiddenModelsKey: string,
  modelIds: readonly string[],
  defaultHiddenIds: readonly string[],
): void | Promise<void> {
  if (connectionKey === undefined) {
    const store = useSharedSettings.getState();
    const saved = store.hiddenModels[hiddenModelsKey] ?? defaultHiddenIds;
    store.setHiddenModels(hiddenModelsKey, [...new Set([...saved, ...modelIds])]);
    return;
  }
  return editPairedHostSettings(connectionKey, (current) => {
    const saved = current.hiddenModels?.[hiddenModelsKey];
    const base = saved ?? defaultHiddenIds;
    const next = [...new Set([...base, ...modelIds])];
    if (saved && next.length === saved.length) return undefined;
    return { hiddenModels: { ...current.hiddenModels, [hiddenModelsKey]: next } };
  });
}
