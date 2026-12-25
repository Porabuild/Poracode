import type {
  CloseThreadPayload,
  RefreshAgentScope,
  ProfileIdentity,
  ProfileStatsRequest,
  StartShellPayload,
  StartThreadPayload,
  ScheduledTaskInput,
} from "@/shared/contracts";
import {
  createProcedureBridge,
  parseIpcProcedureArgs,
  type BrowserState,
  type BrowserTabInfo,
  type PoracodeBridge,
} from "@/shared/ipc";
import {
  invokeRemoteIpcProcedure,
  isRemoteIpcAdapterProcedure,
  isRemoteProcedure,
  RemoteTerminalOwnership,
  type RemoteBrowserCommand,
  type RemoteImageRefValue,
  type RemoteRuntimeItemsPageRequest,
} from "@/shared/remote";
import { setRemoteLocalImageResolver } from "@/shared/localImageDisplay";
import { localImageCoordinate } from "@/shared/localImageRevision";
import { setRemoteImageRefResolver } from "@/shared/imageRefDisplay";
import {
  RemoteEnvironmentImageCache,
  type RemoteEnvironmentImageBytes,
} from "@/shared/remote/clientEnvironmentImages";
import { RemoteEnvironmentClient } from "@/shared/remote/clientEnvironments";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import { createCacheImageReadiness } from "@/renderer/state/cacheImageReadiness";
import {
  DEFAULT_KEYBINDINGS,
  keybindingsFileSchema,
  migrateThreadSearchCommand,
  type KeybindingsConfig,
  type KeybindingsFile,
} from "@/shared/keybindings";
import type { SharedSettingsInput } from "@/shared/settings";
import { localizeAttachmentUploadError } from "@/renderer/actions/attachmentUploadErrors";
import { pickAndUploadBrowserFiles } from "@/renderer/utils/browserFilePicker";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { refreshSlashCommandCatalogs } from "@/renderer/state/remoteServers/slashCommandCatalogs";
import { invokeBoundedRuntimeItemsPage } from "@/renderer/state/remoteServers/catalog/boundedHistoryRegistry";
import { selectBrowserBridgeServer } from "@/renderer/state/remoteServers/browserBridge";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useBrowserMirrorStore } from "./browserMirror";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { readCachedBrowserThreadSnapshot } from "./offlineThreadCache";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { pushDesktopSettingsDiff } from "./remoteSettingsSync";
import { callBrowserReviewProcedure } from "./offlineReviewCache";
import { RemoteClientError } from "@/shared/remote/clientErrors";

/**
 * Remote-session implementation of `window.poracode`. The desktop renderer
 * components reused by the PWA (ChatPane, ThreadComposerSection,
 * ThreadDraftView, …) call the bridge for thread mutations and shell
 * conveniences. Here those calls are routed to the paired desktop over the
 * remote HTTP API; everything desktop-only resolves to a benign empty result
 * or a rejected promise the callers already handle.
 */

let activeClient: RemoteDesktopClient | null = null;
let activeReviewOwnerKey: string | undefined;
let hostSettingsWriteThrough = true;
let browserImages: RemoteEnvironmentImageCache | null = null;
let browserImageReadiness: RemoteImageReadiness | undefined;
const browserImageListeners = new Set<() => void>();
const remoteBridgeClientListeners = new Set<() => void>();
const pendingClientResolvers = new Set<(client: RemoteDesktopClient) => void>();
const remoteTerminals = new RemoteTerminalOwnership<true>();
/** Host OS of the paired desktop (`win32`/`darwin`/`linux`), when known. */
let hostPlatform: NodeJS.Platform | null = null;
let hostAppVersion = "0.0.0";
const BROWSER_KEYBINDINGS_STORAGE_KEY = "poracode.browser.keybindings.v1";

function getBrowserKeybindings(): KeybindingsConfig {
  let file = DEFAULT_KEYBINDINGS;
  try {
    const stored = window.localStorage.getItem(BROWSER_KEYBINDINGS_STORAGE_KEY);
    if (stored) {
      const parsed = keybindingsFileSchema.parse(JSON.parse(stored));
      file = migrateThreadSearchCommand(parsed);
      if (file !== parsed) {
        window.localStorage.setItem(BROWSER_KEYBINDINGS_STORAGE_KEY, JSON.stringify(file));
      }
    }
  } catch {
    // Keep the defaults when browser storage is unavailable or malformed.
  }
  return { path: "browser-storage://keybindings.json", file };
}

function setBrowserKeybindings(file: KeybindingsFile): KeybindingsConfig {
  const parsed = keybindingsFileSchema.parse(file);
  window.localStorage.setItem(BROWSER_KEYBINDINGS_STORAGE_KEY, JSON.stringify(parsed));
  return { path: "browser-storage://keybindings.json", file: parsed };
}

/**
 * The remote session hook keeps this pointing at the active desktop.
 * Pass the desktop's advertised `platform` so host-gated features (Computer Use)
 * key off the paired machine, not the phone's user-agent.
 */
export function setRemoteBridgeClient(
  client: RemoteDesktopClient | null,
  platform?: NodeJS.Platform | null,
  reviewOwnerKey?: string,
  appVersion?: string | null,
): void {
  const clientChanged = activeClient !== client;
  if (clientChanged) {
    useBrowserPanelStore.getState().resetOwner();
    browserImages?.dispose();
    browserImages =
      client && !(client instanceof RemoteEnvironmentClient)
        ? new RemoteEnvironmentImageCache({
            fetchBytes: (path, signal) => client.fetchTicketedImageBytes(path, signal),
            createObjectUrl: (blob) => URL.createObjectURL(blob),
            revokeObjectUrl: (url) => URL.revokeObjectURL(url),
          })
        : null;
    const images = browserImages;
    browserImageReadiness = images ? createCacheImageReadiness(images) : undefined;
    for (const listener of browserImageListeners) listener();
  }
  activeClient = client;
  hostPlatform = client ? (platform ?? null) : null;
  hostAppVersion = client ? (appVersion ?? "0.0.0") : "0.0.0";
  if (clientChanged) {
    for (const listener of remoteBridgeClientListeners) listener();
  }
  activeReviewOwnerKey = client ? reviewOwnerKey : undefined;
  if (client) {
    for (const resolve of pendingClientResolvers) resolve(client);
    pendingClientResolvers.clear();
  }
  remoteTerminals.clear();
  // poracode-local <img> sources load only inside the desktop's Electron
  // shell; in the PWA, swap them for the desktop's authenticated HTTP image
  // endpoint at render time (see shared/localImageDisplay.ts).
  setRemoteLocalImageResolver(client ? (url) => remoteLocalImageUrl(client, url) : null);
  // The host strips inline image bytes out of remote transcripts and sends a
  // reference instead; resolve those to its authenticated image endpoint (see
  // shared/imageRefDisplay.ts).
  setRemoteImageRefResolver(client ? (ref) => client.imageRefUrl(ref) : null);
}

/** Active paired-desktop client, if any (attached Electron owner sync uses this). */
export function getRemoteBridgeClient(): RemoteDesktopClient | null {
  return activeClient;
}

export function subscribeRemoteBridgeClient(listener: () => void): () => void {
  remoteBridgeClientListeners.add(listener);
  return () => remoteBridgeClientListeners.delete(listener);
}

/** Reactive, bounded browser image cache for the paired desktop. */
export function getRemoteBridgeImageReadiness(): RemoteImageReadiness | undefined {
  return browserImageReadiness;
}

/** Admits uploaded local image bytes into the active browser bridge image cache. */
export async function admitRemoteBridgeUploadedLocalImage(
  client: RemoteDesktopClient,
  absolutePath: string,
  image: RemoteEnvironmentImageBytes,
): Promise<void> {
  if (activeClient !== client) return;
  if (client instanceof RemoteEnvironmentClient) {
    await client.admitUploadedLocalImage(absolutePath, image);
    return;
  }
  if (!browserImages) return;
  await browserImages.admitUploadedLocalImage(absolutePath, image);
}

export function subscribeRemoteBridgeImages(listener: () => void): () => void {
  browserImageListeners.add(listener);
  return () => browserImageListeners.delete(listener);
}

/** Renderable image URL for a host path in the browser's current connection. */
export function remoteBridgeLocalImageUrl(path: string): string {
  return browserImages
    ? browserImages.localImageUrl(path)
    : activeClient?.localImageUrl(path) || "";
}

/** Renderable image URL for a host-owned inline transcript reference. */
export function remoteBridgeImageRefUrl(ref: RemoteImageRefValue): string {
  return browserImages ? browserImages.imageRefUrl(ref) : activeClient?.imageRefUrl(ref) || "";
}

/**
 * Maps a poracode-local image URL to the desktop's authenticated image
 * endpoint. The PWA has no `process.platform`, so the path decode keys off the
 * paired desktop's advertised platform when known, else just strips a leading
 * "/" before a Windows drive letter. Falls back to the original URL when the
 * client has no access token or the URL can't be parsed.
 */
function remoteLocalImageUrl(client: RemoteDesktopClient, url: string): string {
  try {
    const path = resolveRemoteBridgeLocalImagePath(url);
    return (browserImages ? browserImages.localImageUrl(path) : client.localImageUrl(path)) || url;
  } catch {
    return url;
  }
}

/** Pure path decode using the current paired host's existing filesystem rules. */
export function resolveRemoteBridgeLocalImagePath(url: string): string {
  // The win32 rule strips "/" only before a drive letter, so it also fits an unknown host.
  return localImageCoordinate(url, hostPlatform ?? "win32");
}

function waitForClient(): Promise<RemoteDesktopClient> {
  if (activeClient) return Promise.resolve(activeClient);
  return new Promise((resolve) => pendingClientResolvers.add(resolve));
}

async function withClient<Result>(
  operation: (client: RemoteDesktopClient) => Promise<Result>,
): Promise<Result> {
  return operation(await waitForClient());
}

/** Runs a remote browser command and propagates the resulting tab state. */
async function runBrowserCommand(command: RemoteBrowserCommand): Promise<BrowserState> {
  const state = await withClient((client) => client.browserCommand(command));
  useBrowserMirrorStore.getState().setState(state);
  return state;
}

function detectClientPlatform(): NodeJS.Platform {
  const ua = navigator.userAgent;
  if (/Mac|iPhone|iPad|iPod/i.test(ua)) return "darwin";
  if (/Win/i.test(ua)) return "win32";
  return "linux";
}

/**
 * Prefer the paired desktop's OS. Fall back to the client UA only when the
 * server hasn't advertised a platform yet (older desktops / pre-pair).
 */
function resolveBridgePlatform(): NodeJS.Platform {
  if (hostPlatform === "win32" || hostPlatform === "darwin" || hostPlatform === "linux") {
    return hostPlatform;
  }
  return detectClientPlatform();
}

/** Copy a Uint8Array's bytes into a standalone ArrayBuffer for Blob/clipboard. */
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(data.byteLength);
  new Uint8Array(buffer).set(data);
  return buffer;
}

async function pickBrowserFiles(options?: {
  readonly attachmentThreadId?: string;
  readonly filters?: readonly { readonly extensions: readonly string[] }[];
}): Promise<string[] | null> {
  if (!options?.attachmentThreadId) {
    throw new Error("Remote file selection requires an attachment destination.");
  }
  const client = await waitForClient();
  return pickAndUploadBrowserFiles({
    attachmentThreadId: options.attachmentThreadId,
    ...(options.filters ? { filters: options.filters } : {}),
    upload: async (input) => {
      try {
        return await client.uploadAttachmentBlob(input);
      } catch (error) {
        throw localizeAttachmentUploadError(error);
      }
    },
  });
}

const remoteBridgeOverrides = {
  // Metadata reads. Analytics/diagnostics stay disabled in remote sessions.
  // `platform` is a getter so it tracks the paired desktop after connect.
  get platform(): NodeJS.Platform {
    return resolveBridgePlatform();
  },
  get appVersion(): string {
    return hostAppVersion;
  },
  arch: "web",
  chromeVersion: "",
  isDev: false,
  windowKind: "main",
  channel: "stable",
  electronVersion: "",
  nodeVersion: "",
  posthogEnableDev: false,
  posthogEnabled: false,
  telemetryHardDisabled: false,
  posthogHost: "",
  posthogKey: "",
  sentryEnabled: false,

  // Thread/session mutations with PWA-specific lifecycle handling. V6 B.2:
  // `startThread` is a registry passthrough procedure — the generic
  // procedure-call route is its client transport (no dedicated client method).
  startThread: (payload: StartThreadPayload) =>
    withClient((client) => client.callRemoteProcedure("startThread", payload)),
  startShell: (payload: StartShellPayload) =>
    remoteTerminals.start(payload.shellId, true, () =>
      withClient((client) => client.startShell(payload)),
    ),
  closeThread: async (payload: CloseThreadPayload) => {
    const shell = await remoteTerminals.close(payload.threadId, () =>
      withClient((client) => client.closeShell({ threadId: payload.threadId })),
    );
    if (shell.routed) return;
    return withClient((client) => client.closeThread(payload.threadId));
  },
  // Live PTY bytes arrive over the WebSocket (terminalFeed); the surface gets
  // its initial scrollback via prop, so the bridge read is a no-op here.
  readTerminalScrollback: () => Promise.resolve(""),
  // Usage panel: snapshots come from the paired desktop's supervisor cache.
  // Login state stays unknown (no remote secrets); login actions are
  // desktop-only and fall through to the rejecting proxy below.
  getUsageLoginState: () => Promise.resolve({ stored: {} }),
  refreshAgentStatuses: async (_wslDistros?: string[], _scope?: RefreshAgentScope) => {
    const { client, statuses } = await withClient(async (requestClient) => {
      const fetched = await requestClient.agentStatuses({ omitSlashCommands: true });
      const refreshedStatuses =
        requestClient === activeClient
          ? await refreshSlashCommandCatalogs(requestClient.endpoint, fetched, (kind) =>
              requestClient.agentSlashCommands(kind).then((result) => result.commands),
            )
          : fetched;
      return { client: requestClient, statuses: refreshedStatuses };
    });
    if (client === activeClient) {
      const server = selectBrowserBridgeServer(useRemoteServersStore.getState());
      if (server?.endpoint === client.endpoint) {
        const connectionKey = remoteConnectionKey(server);
        useRemoteServersStore.setState((state) => {
          const current = state.runtime[connectionKey];
          if (!current) return state;
          return {
            runtime: { ...state.runtime, [connectionKey]: { ...current, agentStatuses: statuses } },
          };
        });
      }
      const store = useAgentStatusesStore.getState();
      store.setAgentStatuses(statuses.windows);
      store.setWslAgentStatuses(statuses.wsl);
    }
    return {
      windows: statuses.windows,
      wsl: statuses.wsl,
    };
  },

  // Profile: identity + local usage stats, read from the paired desktop's
  // SQLite aggregation. copyShareImage is desktop-only (native clipboard) and
  // falls through to the rejecting proxy below.
  getProfileDevices: () => withClient((client) => client.profileDevices()),
  getProfileCoreStats: (req: ProfileStatsRequest) =>
    withClient((client) => client.profileCoreStats(req)),
  getProfileTokenStats: (req: ProfileStatsRequest) =>
    withClient((client) => client.profileTokenStats(req)),
  setProfileIdentity: (identity: ProfileIdentity) =>
    withClient((client) => client.setProfileIdentity(identity)),

  getSchedules: () => withClient((client) => client.schedules()),
  createSchedule: (task: ScheduledTaskInput) => withClient((client) => client.createSchedule(task)),
  updateSchedule: ({ id, task }: { id: string; task: ScheduledTaskInput }) =>
    withClient((client) => client.updateSchedule(id, task)),
  deleteSchedule: ({ id }: { id: string }) => withClient((client) => client.deleteSchedule(id)),
  getAutomationsSnapshot: (payload: import("@/shared/contracts").ScheduleRunInboxQuery) =>
    withClient((client) => client.automationsSnapshot(payload)),
  getScheduleRunInbox: (payload: import("@/shared/contracts").ScheduleRunInboxQuery) =>
    withClient((client) => client.scheduleRunInbox(payload)),
  updateScheduleRunState: (payload: import("@/shared/contracts").UpdateScheduleRunStatePayload) =>
    withClient((client) => client.updateScheduleRunState(payload)),
  cancelScheduleRun: ({ id }: { id: string }) =>
    withClient((client) => client.cancelScheduleRun(id)),
  runScheduleNow: ({ id }: { id: string }) => withClient((client) => client.runScheduleNow(id)),

  // Shared settings persist per device via the store's localStorage fallback.
  // Remote-editable keys (including persistent composer MCP enablement) are
  // additionally diffed and forwarded to the paired desktop — see settingsSync.ts.
  setSharedSettings: (settings: SharedSettingsInput) => {
    if (hostSettingsWriteThrough) pushDesktopSettingsDiff(activeClient, settings);
    return Promise.resolve();
  },
  removeCrossagentRoutingOverride: () =>
    Promise.reject(new Error("Manual routing preferences can only be changed on desktop.")),
  removeCrossagentMemoryEntry: () =>
    Promise.reject(new Error("Learned routing memory can only be changed on desktop.")),
  updateCrossagentMemoryEntryTags: () =>
    Promise.reject(new Error("Learned routing memory can only be changed on desktop.")),

  // Shell conveniences with browser-native equivalents.
  openExternal: (url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
    return Promise.resolve();
  },
  // Notification click handlers focus the app window.
  focusWindow: () => {
    window.focus();
    return Promise.resolve();
  },
  reloadRenderer: () => {
    window.location.reload();
    return Promise.resolve();
  },
  getDroppedFilePaths: () => [],
  pickFiles: pickBrowserFiles,
  // SSH-hosted remote environments are driven by the Electron desktop host, which
  // owns the SSH client. Browsers have none, so these stay inert.
  sshDiscoverHosts: () => Promise.resolve([]),
  sshConnect: () => Promise.reject(new Error("SSH connections require the Poracode desktop app.")),
  sshDisconnect: () => Promise.resolve(),
  saveClipboardImage: (payload: { threadId: string; data: Uint8Array; extension: string }) =>
    withClient((client) =>
      client.uploadAttachment({
        threadId: payload.threadId,
        fileName: `Image.${payload.extension || "png"}`,
        data: payload.data,
      }),
    ),
  // Image copy/download use the browser clipboard and an anchor download in
  // place of the desktop's native clipboard and Save dialog.
  copyImageToClipboard: async ({ data }: { data: Uint8Array }): Promise<boolean> => {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error("Browser clipboard image writes are not available.");
    }
    const blob = new Blob([toArrayBuffer(data)], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  },
  readLocalImageFile: async ({ url }: { url: string }): Promise<Uint8Array> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to load image (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  },
  saveImageFile: ({
    data,
    suggestedName,
  }: {
    data: Uint8Array;
    suggestedName: string;
  }): Promise<string | null> => {
    const url = URL.createObjectURL(new Blob([toArrayBuffer(data)]));
    const link = document.createElement("a");
    link.href = url;
    link.download = suggestedName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return Promise.resolve(null);
  },

  // Runtime history hydration pages the paired host's bounded routes instead
  // of the local DB. The selected thread's tail arrives with its snapshot;
  // older pages are fetched lazily when ChatPane reaches the start. R1: the
  // goal/turns/usage reads and the unbounded transcript read have NO browser
  // override — they dispatch through the shared bounded adapter (and the
  // unbounded read refuses typed), so a remote leg can never silently consume
  // an empty or partial transcript as success.
  dbGetThreadRuntimeItemsPage: async (payload: RemoteRuntimeItemsPageRequest) => {
    if (payload.beforePosition !== undefined) {
      const client = await waitForClient();
      const server = selectBrowserBridgeServer(useRemoteServersStore.getState());
      if (server) {
        const bounded = await invokeBoundedRuntimeItemsPage(
          client,
          remoteConnectionKey(server),
          payload,
        );
        if (bounded) return bounded;
      }
      return invokeRemoteIpcProcedure(client, "dbGetThreadRuntimeItemsPage", payload);
    }
    const snapshot = await readCachedBrowserThreadSnapshot(payload.threadId);
    return {
      items: snapshot?.runtimeItems ?? [],
      nextCursor: snapshot?.runtimeNextCursor ?? null,
    };
  },

  // Browser app state is persisted locally by createDbStorage. The remote host
  // remains authoritative and refreshes these cached rows after reconnect.
  dbGetProjects: () => Promise.resolve([]),
  dbGetThreads: () => Promise.resolve([]),
  dbGetThreadsPage: () => Promise.resolve({ threads: [], nextCursor: null }),
  dbGetState: () => Promise.resolve(null),
  dbSetState: () => Promise.resolve(),
  dbSyncAll: () => Promise.resolve(),
  dbSyncChanges: () => Promise.resolve(),
  getKeybindings: async () => getBrowserKeybindings(),
  setKeybindings: async (file: KeybindingsFile) => setBrowserKeybindings(file),

  // Browser panel: the reused desktop components (tab strip, toolbar) drive
  // the desktop's built-in browser through the remote command API. The state
  // they read arrives via runBrowserCommand/the mirror watch stream.
  browserGetState: () => withClient((client) => client.browserState()),
  browserCreateTab: async (
    payload: Parameters<PoracodeBridge["browserCreateTab"]>[0],
  ): Promise<BrowserTabInfo> => {
    if (payload.ifEmpty) {
      const store = useBrowserPanelStore.getState();
      if (store.residentTabs.length > 0) {
        return (
          store.residentTabs.find((t) => t.tabId === store.activeTabId) ?? store.residentTabs[0]!
        );
      }
      const current = await withClient((client) => client.browserState());
      useBrowserPanelStore.getState().setState(current);
      if (current.tabs.length > 0) {
        return current.tabs.find((t) => t.tabId === current.activeTabId) ?? current.tabs[0]!;
      }
    }
    const state = await runBrowserCommand({
      kind: "create-tab",
      ...(payload.url ? { url: payload.url } : {}),
    });
    const tab = state.tabs.find((t) => t.tabId === state.activeTabId) ?? state.tabs.at(-1);
    if (!tab) throw new Error("The desktop did not open a tab.");
    return tab;
  },
  browserCloseTab: async (payload: { tabId: string }) => {
    await runBrowserCommand({ kind: "close-tab", tabId: payload.tabId });
  },
  browserActivateTab: async (payload: { tabId: string }) => {
    await runBrowserCommand({ kind: "activate-tab", tabId: payload.tabId });
  },
  browserNavigate: async (payload: { tabId: string; url: string }) => {
    await runBrowserCommand({ kind: "navigate", tabId: payload.tabId, url: payload.url });
  },
  browserBack: async (payload: { tabId: string }) => {
    await runBrowserCommand({ kind: "back", tabId: payload.tabId });
  },
  browserForward: async (payload: { tabId: string }) => {
    await runBrowserCommand({ kind: "forward", tabId: payload.tabId });
  },
  browserReload: async (payload: { tabId: string }) => {
    await runBrowserCommand({ kind: "reload", tabId: payload.tabId });
  },
  browserMoveTab: async (payload: {
    tabId: string;
    targetTabId: string;
    position: "before" | "after";
  }) => {
    await runBrowserCommand({
      kind: "move-tab",
      tabId: payload.tabId,
      targetTabId: payload.targetTabId,
      position: payload.position,
    });
  },

  // Event subscriptions: remote events arrive over the WebSocket instead.
  onSupervisorEvent: () => () => undefined,
  onGitStateChanged: () => () => undefined,
  onUserNotification: () => () => undefined,
  onPrWatchMerged: () => () => undefined,
  onPrWatchStatus: () => () => undefined,
  onUpdateStatus: () => () => undefined,
  onBrowserEvent: () => () => undefined,
  onRemoteThreadCommand: () => () => undefined,
  onRemoteAccessPairingChanged: () => () => undefined,
  onSharedSettingsChanged: () => () => undefined,
  onThreadOpenRequested: () => () => undefined,
  onQuickComposerSubmit: () => () => undefined,
  onQuickComposerDismissRequested: () => () => undefined,
  onQuickComposerShown: () => () => undefined,
  submitQuickComposer: () =>
    Promise.reject(new Error("Quick Composer is not available in a remote session.")),
  dismissQuickComposer: () =>
    Promise.reject(new Error("Quick Composer is not available in a remote session.")),
  pickQuickComposerFiles: () =>
    Promise.reject(new Error("Quick Composer is not available in a remote session.")),
  notifyQuickComposerMainReady: () => Promise.resolve(),
};

const remoteBridge = Object.defineProperties(
  createProcedureBridge(async (procedure, args) => {
    if (isRemoteIpcAdapterProcedure(procedure)) {
      const client = await waitForClient();
      return invokeRemoteIpcProcedure(client, procedure, parseIpcProcedureArgs(procedure, args));
    }
    if (isRemoteProcedure(procedure)) {
      const client = await waitForClient();
      if (
        (procedure.startsWith("forge") || procedure.startsWith("gh")) &&
        client !== activeClient
      ) {
        throw new RemoteClientError("Review owner changed.", 499, "cancelled");
      }
      return callBrowserReviewProcedure(client, procedure, args[0], activeReviewOwnerKey);
    }
    return Promise.reject(new Error(`"${procedure}" is not available in a remote session.`));
  }),
  Object.getOwnPropertyDescriptors(remoteBridgeOverrides),
);

export function installRemoteBridge(
  options: {
    /** Independent clients keep UI preferences local instead of editing their host. */
    hostSettingsWriteThrough?: boolean;
  } = {},
): void {
  if (typeof window === "undefined" || window.poracode !== undefined) return;
  hostSettingsWriteThrough = options.hostSettingsWriteThrough ?? true;
  window.poracode = remoteBridge as unknown as PoracodeBridge;
}
