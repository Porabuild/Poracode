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

const useDocuments = create<Record<string, Entry>>(() => ({}));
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

function publish(key: string, entry: Entry) {
  if (online(key, entry.generation)) useDocuments.setState({ [key]: entry });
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

export function usePairedHostSettings(key: string | undefined): Entry | undefined {
  const generation = key ? currentRemoteServerGeneration(key) : 0;
  const status = useRemoteServersStore((s) => (key ? s.runtime[key]?.status : undefined));
  const entry = useDocuments((s) => (key ? s[key] : undefined));
  useEffect(() => {
    if (key && status === "online") refreshPairedHostSettings(key, generation);
  }, [key, generation, status]);
  return status === "online" && entry?.generation === generation ? entry : undefined;
}

/** Compose deltas against the owner's current document, not a UI projection. */
export function editPairedHostSettings(
  key: string,
  edit: (current: RemoteSettings) => RemoteSettingsPatch | undefined,
): Promise<void> {
  const generation = currentRemoteServerGeneration(key);
  const settingsGeneration = readDesktopSettingsGeneration();
  const queued = Promise.all([
    pendingWrites.get(key),
    pendingReads.get(JSON.stringify([key, generation])),
  ]);
  const assertCurrent = () => {
    if (!online(key, generation)) throw new Error(i18n._(msg`Connection failed.`));
  };
  const next = queued.then(async () => {
    assertCurrent();
    await useRemoteServersStore.getState().withClient(key, async (client) => {
      assertCurrent();
      const before = await client.settings();
      assertCurrent();
      const patch = edit(before);
      const settings = patch ? await client.updateSettings(patch) : before;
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
