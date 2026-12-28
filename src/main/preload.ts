import { contextBridge, ipcRenderer, webUtils } from "electron";
import { installSmokeNativePreload } from "./testing/smokeNativeControls";
import { type PoracodeChannel, normalizeChannel } from "@/shared/channel";
import type { RemoteThreadCommand } from "@/shared/contracts";
import { appThreadTransferRequestSchema } from "@/shared/contracts/appThreadTransfer";
import { appDesktopActionStartSchema } from "@/shared/contracts/appDesktopAction";
import { appMemorySyncRequestSchema } from "@/shared/contracts/appMemorySync";
import { appCrossHostThreadReadRequestSchema } from "@/shared/contracts/appCrossHostThreadRead";
import { appExperimentRequestSchema } from "@/shared/contracts/appExperiment";
import { appProviderLoginRequestSchema } from "@/shared/contracts/appProviderAuth";
import type { RemoteAccessPairingInfo } from "@/shared/remote";
import type { SharedSettings } from "@/shared/settings";
import type { GitStatePatch } from "@/shared/gitState";
import type { UserNotification } from "@/shared/threadNotification";
import { PORACODE_CLIENT_RUNTIME_VERSION, type ElectronHostBridge } from "@/shared/clientRuntime";
import {
  hostServiceCapabilitiesSchema,
  UNKNOWN_HOST_SERVICE_CAPABILITIES,
} from "@/shared/hostControlProtocol";
import type { StandaloneAttachInfo } from "@/shared/standaloneAttach";
import { standaloneAttachInfoSchema } from "@/shared/standaloneAttach";
import {
  REMOTE_HTTP_BRIDGE_VERSION,
  isRemoteHttpBridgePortEnvelope,
} from "@/shared/remote/httpBridgeProtocol";
import {
  IPC_EVENT_CHANNELS,
  IPC_WINDOW_CHANNELS,
  PORACODE_WINDOW_KINDS,
  type PoracodeWindowKind,
} from "@/shared/ipc/channels";
import { IPC_PROCEDURE_MAP_VERSION } from "@/shared/ipc/procedureMap";
import {
  type BrowserEvent,
  type PrWatchMergedEvent,
  type PrWatchStatusEvent,
  type QuickComposerSubmission,
  type ThreadOpenRequestedEvent,
  type UpdateStatus,
} from "@/shared/ipc";

function onDesktopAction<Request, Result>(
  channel: string,
  parseRequest: (input: unknown) => { success: true; data: Request } | { success: false },
  listener: (request: Request, begin: () => Promise<void>) => Promise<Result>,
): () => void {
  const handler = (event: Electron.IpcRendererEvent, payload: unknown) => {
    const port = event.ports[0];
    if (!port) return;
    const parsed = parseRequest(payload);
    if (!parsed.success) {
      port.postMessage({
        version: 1,
        type: "error",
        message: "Invalid desktop action request.",
      });
      return;
    }
    const admitted = Promise.withResolvers<void>();
    port.onmessage = (message) => {
      if (!appDesktopActionStartSchema.safeParse(message.data).success) return;
      port.onmessage = null;
      admitted.resolve();
    };
    const begin = async () => {
      port.postMessage({ version: 1, type: "accepted" });
      const timer = setTimeout(
        () => admitted.reject(new Error("The desktop action request expired.")),
        5_000,
      );
      try {
        await admitted.promise;
      } finally {
        clearTimeout(timer);
      }
    };
    port.postMessage({ version: 1, type: "attached" });
    void Promise.resolve()
      .then(() => listener(parsed.data, begin))
      .then(
        (result) => port.postMessage({ version: 1, type: "result", result }),
        (error: unknown) =>
          port.postMessage({
            version: 1,
            type: "error",
            message: error instanceof Error ? error.message : "The desktop action failed.",
          }),
      )
      .catch(() => undefined);
  };
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

/**
 * Host home dir without `node:os` — sandboxed preload must not import Node
 * built-ins that can fail and drop the native host bridge during index.html boot.
 */
function resolveHomeDir(): string | undefined {
  const env = process.env;
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) return userProfile;
  const home = env.HOME?.trim();
  if (home) return home;
  // Windows often has HOMEDRIVE+HOMEPATH when USERPROFILE is unset.
  const combined = `${env.HOMEDRIVE ?? ""}${env.HOMEPATH ?? ""}`.trim();
  return combined.length > 0 ? combined : undefined;
}

function resolveAppVersion(): string {
  const prefix = "--lc-app-version=";
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      const raw = arg.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return process.env.npm_package_version ?? "dev";
}

function resolveIsDev(): boolean {
  const prefix = "--lc-is-dev=";
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) === "1";
    }
  }
  return false;
}

function resolveChannel(): PoracodeChannel {
  const prefix = "--lc-channel=";
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      return normalizeChannel(arg.slice(prefix.length));
    }
  }
  return "stable";
}

function resolveWindowKind(): PoracodeWindowKind {
  const kind = resolveArgValue("--lc-window-kind=");
  return (PORACODE_WINDOW_KINDS as readonly string[]).includes(kind)
    ? (kind as PoracodeWindowKind)
    : "main";
}

function resolveSentryEnabled(): boolean {
  const prefix = "--lc-sentry-enabled=";
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) === "1";
    }
  }
  return false;
}

function resolveArgValue(prefix: string): string {
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      const raw = arg.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

function resolveArgBoolean(prefix: string): boolean {
  return resolveArgValue(prefix) === "1";
}

function resolveHostCapabilities(): import("@/shared/hostControlProtocol").HostServiceCapabilities {
  const raw = resolveArgValue("--lc-host-capabilities=");
  if (!raw) return UNKNOWN_HOST_SERVICE_CAPABILITIES;
  try {
    const parsed = hostServiceCapabilitiesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : UNKNOWN_HOST_SERVICE_CAPABILITIES;
  } catch {
    return UNKNOWN_HOST_SERVICE_CAPABILITIES;
  }
}

const homeDir = resolveHomeDir();
const managedProfileNamespace = resolveArgValue("--lc-managed-profile-namespace=");
const bridge: ElectronHostBridge = {
  clientRuntimeVersion: PORACODE_CLIENT_RUNTIME_VERSION,
  platform: process.platform,
  appVersion: resolveAppVersion(),
  arch: process.arch,
  chromeVersion: process.versions.chrome ?? "unknown",
  isDev: resolveIsDev(),
  windowKind: resolveWindowKind(),
  openSideChatWindow: (input) => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatOpen, input),
  openSideChatPanel: (input) => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatPanelOpen, input),
  attachSideChatWindow: (input) => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatAttach, input),
  closeSideChatPanel: (sourceThreadId) =>
    ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatPanelClose, sourceThreadId),
  releaseSideChatThread: (threadId) =>
    ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatReleased, threadId),
  getSideChatWindowInfo: () => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatInfo),
  bindSideChatThread: (input) => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatBindThread, input),
  getSideChatThreadIds: () => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.sideChatThreadIds),
  onSideChatWindowsChanged: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: import("@/shared/ipc/sideChat").SideChatWindowsChanged,
    ) => listener(payload);
    ipcRenderer.on(IPC_EVENT_CHANNELS.sideChatWindowsChanged, handler);
    return () => ipcRenderer.removeListener(IPC_EVENT_CHANNELS.sideChatWindowsChanged, handler);
  },
  openThreadWindow: (input) => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.threadWindowOpen, input),
  closeThreadWindow: (threadId, options) =>
    ipcRenderer.invoke(IPC_WINDOW_CHANNELS.threadWindowClose, threadId, options),
  navigateFromThreadWindow: (navigation) =>
    ipcRenderer.invoke(IPC_WINDOW_CHANNELS.threadWindowNavigate, navigation),
  getThreadWindowInfo: () => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.threadWindowInfo),
  getThreadWindowIds: () => ipcRenderer.invoke(IPC_WINDOW_CHANNELS.threadWindowIds),
  onThreadWindowsChanged: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: import("@/shared/ipc/threadWindow").ThreadWindowsChanged,
    ) => listener(payload);
    ipcRenderer.on(IPC_EVENT_CHANNELS.threadWindowsChanged, handler);
    return () => ipcRenderer.removeListener(IPC_EVENT_CHANNELS.threadWindowsChanged, handler);
  },
  channel: resolveChannel(),
  hostCapabilities: resolveHostCapabilities(),
  ...(homeDir ? { homeDir } : {}),
  ...(managedProfileNamespace ? { managedProfileNamespace } : {}),
  electronVersion: process.versions.electron ?? "unknown",
  nodeVersion: process.versions.node,
  posthogEnableDev: resolveArgBoolean("--lc-posthog-enable-dev="),
  posthogEnabled: resolveArgValue("--lc-posthog-enabled=") !== "0",
  telemetryHardDisabled: resolveArgBoolean("--lc-telemetry-hard-disabled="),
  posthogHost: resolveArgValue("--lc-posthog-host="),
  posthogKey: resolveArgValue("--lc-posthog-key="),
  sentryEnabled: resolveSentryEnabled(),
  getDroppedFilePaths(files) {
    return files.map((file) => webUtils.getPathForFile(file)).filter((path) => path.length > 0);
  },
  // Hop 17: forwards the renderer-produced invocation envelope UNCHANGED.
  // Preload never manufactures or overwrites the declared generation — a
  // legacy positional call arrives here as a bare first argument and is
  // forwarded as-is, so main's version gate refuses it before any effect.
  invokeProcedure(invocation) {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.clientProcedureInvoke, invocation);
  },
  remoteHttpBridgeVersion: REMOTE_HTTP_BRIDGE_VERSION,
  openRemoteHttpBridge(request) {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.remoteHttpBridgeOpen, request) as Promise<
      Awaited<ReturnType<NonNullable<ElectronHostBridge["openRemoteHttpBridge"]>>>
    >;
  },
  cancelRemoteHttpBridge(request) {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.remoteHttpBridgeCancel, request) as Promise<void>;
  },
  getClientDraftImportToken() {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.clientDraftImportToken) as Promise<string>;
  },
  async getStandaloneAttachInfo() {
    const info: unknown = await ipcRenderer.invoke(IPC_WINDOW_CHANNELS.standaloneAttachInfo);
    // Fail closed: only an explicit null selects managed-local. A present
    // getter that resolves to undefined or a schema-invalid payload must
    // reject so the renderer refuses instead of installing managed. Thrown
    // IPC rejections propagate unchanged. (An absent optional method on older
    // managed preloads is handled renderer-side as managed.)
    if (info === null) return null;
    const parsed = standaloneAttachInfoSchema.safeParse(info);
    if (!parsed.success) {
      throw new Error("Invalid standalone attach configuration.");
    }
    return parsed.data as StandaloneAttachInfo;
  },
  // Procedure-map version handshake (V5 plan 2.6): the renderer asserts this
  // against its own map before installing the runtime, so a mixed bundle or
  // foreign preload pair rejects typed instead of guessing semantics.
  ipcProcedureMapVersion: IPC_PROCEDURE_MAP_VERSION,
  onBackendSupervisorReset(listener) {
    const handler = () => listener();
    ipcRenderer.on(IPC_EVENT_CHANNELS.backendSupervisorReset, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.backendSupervisorReset, handler);
    };
  },
  onUpdateStatus(listener) {
    const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => {
      listener(status);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.updateStatus, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.updateStatus, handler);
    };
  },
  onBrowserEvent(listener) {
    const handler = (_event: Electron.IpcRendererEvent, payload: BrowserEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.browserEvent, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.browserEvent, handler);
    };
  },
  onRemoteThreadCommand(listener) {
    const handler = (_event: Electron.IpcRendererEvent, command: RemoteThreadCommand) => {
      listener(command);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.remoteThreadCommand, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.remoteThreadCommand, handler);
    };
  },
  onAppThreadTransfer(listener) {
    return onDesktopAction(
      IPC_EVENT_CHANNELS.appThreadTransfer,
      (payload) => appThreadTransferRequestSchema.safeParse(payload),
      listener,
    );
  },
  onAppMemorySync(listener) {
    return onDesktopAction(
      IPC_EVENT_CHANNELS.appMemorySync,
      (payload) => appMemorySyncRequestSchema.safeParse(payload),
      listener,
    );
  },
  onAppCrossHostThreadRead(listener) {
    return onDesktopAction(
      IPC_EVENT_CHANNELS.appCrossHostThreadRead,
      (payload) => appCrossHostThreadReadRequestSchema.safeParse(payload),
      listener,
    );
  },
  onAppExperiment(listener) {
    return onDesktopAction(
      IPC_EVENT_CHANNELS.appExperiment,
      (payload) => appExperimentRequestSchema.safeParse(payload),
      listener,
    );
  },
  onAppProviderLogin(listener) {
    return onDesktopAction(
      IPC_EVENT_CHANNELS.appProviderLogin,
      (payload) => appProviderLoginRequestSchema.safeParse(payload),
      listener,
    );
  },
  onRemoteAccessPairingChanged(listener) {
    const handler = (_event: Electron.IpcRendererEvent, info: RemoteAccessPairingInfo) => {
      listener(info);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.remoteAccessPairingChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.remoteAccessPairingChanged, handler);
    };
  },
  onSharedSettingsChanged(listener) {
    const handler = (
      _event: Electron.IpcRendererEvent,
      settings: SharedSettings,
      pluginInventoryChanged?: true,
    ) => {
      listener(settings, pluginInventoryChanged);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.sharedSettingsChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.sharedSettingsChanged, handler);
    };
  },
  onGitStateChanged(listener) {
    const handler = (_event: Electron.IpcRendererEvent, patch: GitStatePatch) => {
      listener(patch);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.gitStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.gitStateChanged, handler);
    };
  },
  onUserNotification(listener) {
    const handler = (_event: Electron.IpcRendererEvent, notification: UserNotification) => {
      listener(notification);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.userNotification, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.userNotification, handler);
    };
  },
  onPrWatchMerged(listener) {
    const handler = (_event: Electron.IpcRendererEvent, payload: PrWatchMergedEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.prWatchMerged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.prWatchMerged, handler);
    };
  },
  onPrWatchStatus(listener) {
    const handler = (_event: Electron.IpcRendererEvent, payload: PrWatchStatusEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.prWatchStatus, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.prWatchStatus, handler);
    };
  },
  onThreadOpenRequested(listener) {
    const handler = (_event: Electron.IpcRendererEvent, payload: ThreadOpenRequestedEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.threadOpenRequested, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.threadOpenRequested, handler);
    };
  },
  submitQuickComposer(submission) {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.quickComposerSubmit, submission);
  },
  dismissQuickComposer() {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.quickComposerDismiss);
  },
  pickQuickComposerFiles() {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.quickComposerPickFiles);
  },
  notifyQuickComposerMainReady() {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.quickComposerMainReady);
  },
  reloadRenderer() {
    return ipcRenderer.invoke(IPC_WINDOW_CHANNELS.rendererReload);
  },
  startWindowDrag() {
    ipcRenderer.send(IPC_WINDOW_CHANNELS.windowDragStart);
  },
  moveWindowDrag() {
    ipcRenderer.send(IPC_WINDOW_CHANNELS.windowDragMove);
  },
  endWindowDrag() {
    ipcRenderer.send(IPC_WINDOW_CHANNELS.windowDragEnd);
  },
  onQuickComposerSubmit(listener) {
    const handler = (_event: Electron.IpcRendererEvent, payload: QuickComposerSubmission) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_EVENT_CHANNELS.quickComposerSubmit, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.quickComposerSubmit, handler);
    };
  },
  onQuickComposerDismissRequested(listener) {
    const handler = () => listener();
    ipcRenderer.on(IPC_EVENT_CHANNELS.quickComposerDismissRequested, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.quickComposerDismissRequested, handler);
    };
  },
  onQuickComposerShown(listener) {
    const handler = () => listener();
    ipcRenderer.on(IPC_EVENT_CHANNELS.quickComposerShown, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNELS.quickComposerShown, handler);
    };
  },
};

contextBridge.exposeInMainWorld("poracodeHost", bridge);
// Facade 11: forward each per-request bridge port into the main world via the
// documented preload -> main-world port pattern. The isolated world never sees
// body bytes; only the port handle crosses. Unknown/malformed envelopes are
// dropped and their ports closed.
const windowLoaded = new Promise<void>((resolve) => {
  if (document.readyState === "complete") {
    resolve();
    return;
  }
  window.addEventListener("load", () => resolve(), { once: true });
});
ipcRenderer.on(IPC_WINDOW_CHANNELS.remoteHttpBridgePort, (event, payload: unknown) => {
  if (event.ports.length !== 1 || !isRemoteHttpBridgePortEnvelope(payload)) {
    for (const port of event.ports) port.close();
    return;
  }
  void windowLoaded.then(() => {
    window.postMessage(payload, "*", event.ports);
  });
});
installSmokeNativePreload({
  contextBridge,
  ipcRenderer,
  isDev: bridge.isDev,
  mockAgents: process.env.PORACODE_MOCK_AGENTS === "1",
});
