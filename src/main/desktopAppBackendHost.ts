// Desktop backend-host composition: the out-of-process backend host client,
// its renderer event dispatch/delivery wiring, the native request/event
// handlers, and the shell state preload. Split out of `desktopAppReady` along
// its backend seam (V5 plan 1.4 / H8). Electron-owned surfaces arrive as
// injected controls: the auto-update controller (created later in startup)
// and the browser-panel native control (owned by the host-services module).

import { FRONTEND_STATE_KEY } from "./backend/desktopFrontendPreference";
import { ipcMain, shell } from "electron";
import type { Project, Thread } from "@/shared/contracts";
import { IPC_EVENT_CHANNELS, IPC_WINDOW_CHANNELS } from "@/shared/ipc";
import { closeLocalPort, listLocalPorts } from "@/shared/host/localPorts";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import type {
  BackendBrowserEvent,
  BackendNativeEvent,
  BackendNativeRequest,
  DbTraySnapshot,
  TrayProjectProjection,
  TrayThreadProjection,
} from "@/shared/backendHostProtocol";
import type { RemoteBrowserCommand, RemoteBrowserInput } from "@/shared/remote";
import { captureMainException } from "./diagnostics/sentry";
import { showOsNotification, showUserNotificationFallback } from "./osNotifications";
import { PENDING_THREAD_COMMAND_LIMIT, desktopApp } from "./desktopAppState";
import type { AutoUpdaterController } from "./updates/autoUpdater";
import { BackendHostClient } from "./backend/BackendHostClient";
import { requestDesktopThreadTransfer } from "./backend/desktopThreadTransferBroker";
import {
  requestDesktopExperiment,
  requestDesktopCrossHostThreadRead,
  requestDesktopMemorySync,
  requestDesktopProviderLogin,
} from "./backend/desktopActionBroker";
import { buildDesktopBackendInitialize } from "./backend/desktopBackendInitialize";
import { BackendStateStore } from "./backend/BackendStateStore";
import {
  ensureReadyMainWindowForDesktopAction,
  openThreadFromTray,
  syncRendererWindowPresence,
} from "./desktopAppWindows";
import { getSideChatWindows } from "./window/sideChatWindows";
import { getThreadWindows } from "./window/threadWindows";
import {
  applyThreadActivity,
  handleSharedSettingsChanged,
  resetThreadActivity,
  updatePowerSaveBlocker,
} from "./desktopAppShell";

/** Browser-panel control the backend host reaches through main (shell-owned). */
export interface DesktopBrowserNativeControl {
  state(): unknown;
  command(payload: RemoteBrowserCommand): Promise<unknown>;
  dispatchInput(payload: RemoteBrowserInput): Promise<unknown>;
  startWatch(publish: (event: BackendBrowserEvent) => void): null;
  stopWatch(): null;
  refresh(): null;
}

export interface DesktopBackendHostDeps {
  readonly initialize: ReturnType<typeof buildDesktopBackendInitialize>;
  readonly backendHostPath: string;
  readonly helperBackend?: import("./backend/desktopHelperBackend").DesktopHelperBackend;
  getFrontendPreference?(): { readonly enabled: boolean } | undefined;
  getAutoUpdater(): AutoUpdaterController;
  readonly browser: DesktopBrowserNativeControl;
}

/** Tray feeds mirrored from backend database projections (zero-window parity). */
export interface DesktopTrayFeed {
  getProjects(): Project[];
  getThreads(): Thread[];
  /** Reload both feeds from the backend and refresh the tray when present. */
  refresh(): Promise<void>;
}

export interface DesktopBackendHost {
  readonly backendHost: BackendHostClient;
  readonly shellState: BackendStateStore;
  readonly trayFeed: DesktopTrayFeed;
  /**
   * Load the renderer stream info, preload the persisted window/browser
   * shell state, and publish both onto the desktop app state — before any
   * window opens.
   */
  preloadShellState(): Promise<void>;
}

function readNotificationSoundEnabled(): boolean {
  if (!desktopApp.poracodePaths) return true;
  try {
    return readSharedSettingsFile(desktopApp.poracodePaths.settingsPath).notificationSound;
  } catch {
    return true;
  }
}

function createNativeRequestHandler(
  getBackendHost: () => BackendHostClient,
  deps: DesktopBackendHostDeps,
): (request: BackendNativeRequest) => Promise<unknown> | unknown {
  return (request) => {
    switch (request.operation) {
      case "thread-transfer":
        return ensureReadyMainWindowForDesktopAction({ show: false }).then((window) =>
          requestDesktopThreadTransfer(window, request.payload),
        );
      case "memory-sync":
        return ensureReadyMainWindowForDesktopAction({ show: false }).then((window) =>
          requestDesktopMemorySync(window, request.payload),
        );
      case "cross-host-thread-read":
        return ensureReadyMainWindowForDesktopAction({ show: false }).then((window) =>
          requestDesktopCrossHostThreadRead(window, request.payload),
        );
      case "experiment-workflow":
        return ensureReadyMainWindowForDesktopAction({ show: false }).then((window) =>
          requestDesktopExperiment(window, request.payload),
        );
      case "provider-login":
        return ensureReadyMainWindowForDesktopAction({ show: true }).then((window) =>
          requestDesktopProviderLogin(window, request.payload),
        );
      case "dispatch-thread-command": {
        const window = desktopApp.mainWindow;
        if (!window || window.isDestroyed()) {
          // Zero-window desktop: do not wake a hidden BrowserWindow. The host
          // already applied the command to SQLite and a future window will
          // hydrate fresh from the database.
          return false;
        }
        const mainReady = desktopApp.quickComposerLifecycle?.isMainReady() ?? true;
        if (!mainReady || desktopApp.pendingThreadCommands.length > 0) {
          // Window exists and is still booting (or an earlier command is
          // queued): preserve ordering until `flushPendingThreadCommands` runs
          // on `main-ready`.
          if (desktopApp.pendingThreadCommands.length >= PENDING_THREAD_COMMAND_LIMIT) {
            desktopApp.pendingThreadCommands.shift();
            captureMainException(new Error("Overflowed the startup remote thread command queue."), {
              "poracode.feature_area": "remote-access",
            });
          }
          desktopApp.pendingThreadCommands.push(request.payload);
          return true;
        }
        window.webContents.send(IPC_EVENT_CHANNELS.remoteThreadCommand, request.payload);
        return true;
      }
      case "open-thread":
        openThreadFromTray(request.payload.threadId);
        return true;
      case "notify-user":
        return showOsNotification(request.payload, () => desktopApp.mainWindow, openThreadFromTray);
      case "check-for-update":
        return deps.getAutoUpdater().checkForUpdate();
      case "install-update":
        deps.getAutoUpdater().installUpdate();
        return null;
      case "local-ports": {
        const command = request.payload.command;
        if (command.action === "list") {
          return listLocalPorts().then((result) => ({ action: command.action, ...result }));
        }
        if (command.action === "open") {
          return listLocalPorts().then(async ({ ports }) => {
            const url = ports.find(
              ({ port, address }) => port === command.port && address === command.address,
            )?.url;
            const action = command.action;
            if (!url) return { action, opened: false };
            const panel = desktopApp.browserPanelManager;
            if (command.target === "app" && panel) {
              await panel.createTab({ url, activate: true, reveal: true });
              return { action, opened: true, url, target: "app" };
            }
            await shell.openExternal(url);
            return { action, opened: true, url, target: "system" };
          });
        }
        const { action, ...target } = command;
        return closeLocalPort(target).then((result) => ({ action, ...result }));
      }
      case "browser-state":
        return deps.browser.state();
      case "agent-vision":
        return (
          desktopApp.hostServices?.agentVision.read(
            request.payload.threadId,
            request.payload.preview,
            request.payload.streaming,
          ) ?? null
        );
      case "browser-command":
        return deps.browser.command(request.payload);
      case "browser-input":
        return deps.browser.dispatchInput(request.payload);
      case "browser-watch-start":
        return deps.browser.startWatch((event) => getBackendHost().publishBrowserEvent(event));
      case "browser-watch-stop":
        return deps.browser.stopWatch();
      case "browser-refresh":
        return deps.browser.refresh();
    }
  };
}

function createNativeEventHandler(
  trayFeed: DesktopTrayFeed,
  getFrontendPreference: DesktopBackendHostDeps["getFrontendPreference"],
): (event: BackendNativeEvent) => void {
  return (event) => {
    switch (event.type) {
      case "database-projection-changed":
        void trayFeed.refresh().catch((error) => {
          // The host can exit mid-refresh during shutdown; report
          // instead of surfacing an unhandled rejection.
          captureMainException(error, { "poracode.feature_area": "tray" });
        });
        return;
      case "shared-settings-changed": {
        const preference = getFrontendPreference?.();
        const settings = preference
          ? { ...event.settings, bloodFrontend: preference.enabled }
          : event.settings;
        updatePowerSaveBlocker();
        handleSharedSettingsChanged(settings);
        for (const window of [
          desktopApp.mainWindow,
          ...getSideChatWindows(),
          ...getThreadWindows(),
        ]) {
          if (window && !window.isDestroyed())
            window.webContents.send(
              IPC_EVENT_CHANNELS.sharedSettingsChanged,
              settings,
              event.pluginInventoryChanged,
            );
        }
        return;
      }
      case "remote-access-pairing-changed":
        desktopApp.mainWindow?.webContents.send(
          IPC_EVENT_CHANNELS.remoteAccessPairingChanged,
          event.info,
        );
        return;
      case "pr-watch-status":
        desktopApp.mainWindow?.webContents.send(IPC_EVENT_CHANNELS.prWatchStatus, event.event);
        return;
      case "pr-watch-merged":
        desktopApp.mainWindow?.webContents.send(IPC_EVENT_CHANNELS.prWatchMerged, event.event);
        return;
      case "git-state-changed":
        for (const window of [desktopApp.mainWindow, ...getThreadWindows()]) {
          if (window && !window.isDestroyed())
            window.webContents.send(IPC_EVENT_CHANNELS.gitStateChanged, event.patch);
        }
        return;
      case "user-notification": {
        const window = desktopApp.mainWindow;
        if (window && !window.isDestroyed()) {
          // Renderer surface (localized Web Notification + toast + sound).
          window.webContents.send(IPC_EVENT_CHANNELS.userNotification, event.notification);
          return;
        }
        // Zero-window desktop fallback: nothing else would show, so main
        // raises the OS notification itself (click reopens the thread).
        showUserNotificationFallback(
          event.notification,
          () => desktopApp.mainWindow,
          openThreadFromTray,
          { silent: !readNotificationSoundEnabled() },
        );
        return;
      }
      case "computer-use-activity":
        desktopApp.computerUseDesktopOverlay?.setActivity(event.event);
        return;
    }
  };
}

/**
 * Compose the desktop backend-host client and its main-side wiring. Pure
 * composition: nothing is awaited and no supervisor starts here. The caller
 * preloads shell state via {@link DesktopBackendHost.preloadShellState}.
 */
/** M2: coalesce database-projection notifications instead of reloading per write. */
const TRAY_REFRESH_DEBOUNCE_MS = 150;

export function createDesktopBackendHost(deps: DesktopBackendHostDeps): DesktopBackendHost {
  // Tray rows are narrow SQL projections; the menu only reads these fields.
  // The public feed keeps the full contract shape so `createTray` stays shared.
  let trayProjects: TrayProjectProjection[] = [];
  let trayThreads: TrayThreadProjection[] = [];
  let trayRefreshFlight: Promise<void> | null = null;
  let trayRefreshQueued = false;
  let scheduledTrayRefresh: Promise<void> | null = null;
  let loadedTrayOnce = false;

  // `dbGetTraySnapshot` is a main→host-only database read (not a renderer IPC
  // procedure), so the generic client caller's name union does not include it.
  // The wire path is the same `call-database` operation.
  const readTraySnapshot = (): Promise<DbTraySnapshot> =>
    (
      backendHost.callDatabase as unknown as (
        name: "dbGetTraySnapshot",
        payload: Record<string, never>,
      ) => Promise<DbTraySnapshot>
    )("dbGetTraySnapshot", {});

  const runTrayRefresh = (): Promise<void> => {
    if (trayRefreshFlight) {
      // A write landed while the bounded query ran: refresh once more after it.
      trayRefreshQueued = true;
      return trayRefreshFlight;
    }
    trayRefreshFlight = (async () => {
      do {
        trayRefreshQueued = false;
        const snapshot = await readTraySnapshot();
        // The bounded snapshot already carries only the menu fields, so main
        // retains no full project or thread rows.
        trayProjects = snapshot.projects;
        trayThreads = snapshot.threads;
        desktopApp.tray?.refreshMenu();
      } while (trayRefreshQueued);
    })().finally(() => {
      trayRefreshFlight = null;
    });
    return trayRefreshFlight;
  };

  const trayFeed: DesktopTrayFeed = {
    getProjects: () => trayProjects as unknown as Project[],
    getThreads: () => trayThreads as unknown as Thread[],
    refresh: () => {
      if (scheduledTrayRefresh) return scheduledTrayRefresh;
      let resolveRefresh!: () => void;
      let rejectRefresh!: (error: unknown) => void;
      const scheduled = new Promise<void>((resolve, reject) => {
        resolveRefresh = resolve;
        rejectRefresh = reject;
      });
      scheduledTrayRefresh = scheduled;
      const finish = (): void => {
        if (scheduledTrayRefresh === scheduled) scheduledTrayRefresh = null;
      };
      const run = () => {
        void runTrayRefresh().then(
          () => {
            finish();
            resolveRefresh();
          },
          (error) => {
            finish();
            rejectRefresh(error);
          },
        );
      };
      // The first (tray-creation) load is immediate; updates are debounced.
      if (!loadedTrayOnce) {
        loadedTrayOnce = true;
        run();
      } else {
        setTimeout(run, TRAY_REFRESH_DEBOUNCE_MS);
      }
      return scheduled;
    },
  };
  const handleBackendReset = (): void => {
    // A new backend child restarts the loopback sequence spaces, so windows
    // must drop their dedupe cursors and rebuild subscribed state. The child
    // only emits transitions, so main's working set is cleared here — a
    // restart can never leave a stale active flag behind.
    resetThreadActivity();
    syncRendererWindowPresence();
    for (const window of [
      desktopApp.mainWindow,
      desktopApp.quickComposerWindow,
      desktopApp.browserExtractWindow,
      ...getSideChatWindows(),
      ...getThreadWindows(),
    ]) {
      if (window && !window.isDestroyed()) {
        window.webContents.send(IPC_EVENT_CHANNELS.backendSupervisorReset);
      }
    }
  };
  // `backendHost` is captured lazily everywhere below: the client invokes
  // these callbacks only after construction has finished.
  const backendHost = new BackendHostClient({
    backendHostPath: deps.backendHostPath,
    ...(deps.helperBackend ? { helperBackend: deps.helperBackend } : {}),
    initialize: deps.initialize,
    resolveExtraEnv: () => desktopApp.hostServices?.supervisorExtraEnv() ?? {},
    ...(desktopApp.performanceDiagnostics
      ? { queueDiagnostics: desktopApp.performanceDiagnostics.queueCapture }
      : {}),
    assignPid: async (pid) => {
      await desktopApp.windowsJobObjectManager?.assignPid(pid);
    },
    reportError: (error, tags) => {
      captureMainException(error, tags);
    },
    onThreadActivity: (changes) => applyThreadActivity(changes),
    onReset: handleBackendReset,
    onHostExit: () => desktopApp.bloodFrontend?.hostExited(),
    handleNativeRequest: createNativeRequestHandler(() => backendHost, deps),
    onNativeEvent: createNativeEventHandler(trayFeed, deps.getFrontendPreference),
  });
  desktopApp.performanceDiagnostics?.observeIpcQueue("main-to-backend", () =>
    backendHost.getQueueDiagnostics(),
  );
  desktopApp.backendHostClient = backendHost;
  // Managed-local path holds no external owner: the renderer bootstrap
  // treats absence (or a rejected invoke on older builds) as managed.
  ipcMain.handle(IPC_WINDOW_CHANNELS.standaloneAttachInfo, () => null);
  const shellState = new BackendStateStore(backendHost);
  return {
    backendHost,
    shellState,
    trayFeed,
    preloadShellState: async () => {
      await shellState.preload([
        FRONTEND_STATE_KEY,
        "window-bounds",
        "browser-extract-window-bounds",
        "browser-panel-tabs-v1",
        "browser-history-v1",
        "browser-credentials-v1",
        "browser-downloads-v1",
        "browser-bookmarks-v1",
        "browser-bookmark-bar-visible-v1",
      ]);
      desktopApp.backendStateStore = shellState;
    },
  };
}
