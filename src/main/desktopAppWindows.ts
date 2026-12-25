// Desktop BrowserWindow factories and tray/composer helpers. Window
// construction is delegated to ./window/*; live refs live on desktopApp.
import { poracodeManagedProfileNamespace } from "@/shared/poracodePaths";
import { join } from "node:path";
import { app, BrowserWindow, nativeTheme, type RenderProcessGoneDetails } from "electron";
import { resolveThemeMode } from "@/shared/themeMode";
import { getAppName } from "@/shared/appName";
import { IPC_EVENT_CHANNELS } from "@/shared/ipc";
import type { ShellStateStore } from "./backend/BackendStateStore";
import { showAddFilesDialog } from "./ipc/localHandlers";
import { captureMainException } from "./diagnostics/sentry";
import {
  classifyRendererProcessGone,
  type RendererProcessGoneIntent,
} from "./diagnostics/processGone";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { createMainWindow } from "./window/createMainWindow";
import type { SideChatBootstrap } from "@/shared/ipc/sideChat";
import type { ThreadWindowBootstrap, ThreadWindowNavigation } from "@/shared/ipc/threadWindow";
import { createMainWindowCloseLifecycle } from "./window/mainWindowClose";
import { installMainRendererInvalidation } from "./window/mainRendererInvalidation";
import { prewarmManagedLoopbackBootstrap } from "./backend/managedLoopbackBootstrapPrewarm";
import {
  createQuickComposerWindow,
  showQuickComposerWindow,
} from "./window/createQuickComposerWindow";
import type { QuickComposerLifecycleHost } from "./window/quickComposerLifecycle";
import { onceWindowReady } from "./window/onceWindowReady";
import { showAndFocusWindow } from "./window/showAndFocusWindow";
import {
  WINDOW_CHROME_HEIGHT,
  channel,
  desktopApp,
  isDev,
  posthogEnableDev,
  posthogEnabled,
  telemetryHardDisabled,
  posthogHost,
  posthogKey,
  requireBackendStateStore,
} from "./desktopAppState";

const MAIN_WINDOW_ACTION_READY_TIMEOUT_MS = 15_000;
const mainWindowReadyWaiters = new Set<() => void>();

function captureRendererProcessGone(
  details: RenderProcessGoneDetails,
  featureArea: "browser" | "quick-composer" | "renderer",
  intent?: RendererProcessGoneIntent,
): void {
  const diagnostic = classifyRendererProcessGone(
    details,
    process.platform,
    desktopApp.isQuitting ? "app-shutdown" : intent,
  );
  if (!diagnostic) return;
  captureMainException(
    new Error(`Electron renderer process gone (${diagnostic.bucket})`),
    {
      "poracode.feature_area": featureArea,
      "poracode.process": "renderer",
    },
    diagnostic.fingerprint,
  );
}

function isCloseToTrayEnabled(): boolean {
  if (!desktopApp.poracodePaths) return false;
  try {
    return readSharedSettingsFile(desktopApp.poracodePaths.settingsPath).closeToTray;
  } catch {
    return false;
  }
}

/** Tell the out-of-process backend whether a live main BrowserWindow exists. */
export function syncRendererWindowPresence(): void {
  const present = Boolean(desktopApp.mainWindow && !desktopApp.mainWindow.isDestroyed());
  // Best-effort and additive: a same-build backend child that predates this
  // service rejects it before any effect, and presence then keeps its default
  // (no window) until the next restart or window event reports again.
  void desktopApp.backendHostClient
    ?.callService("setRendererWindowPresent", { present })
    .catch(() => undefined);
}

/** Wake waiters blocked on the main renderer's startup-ready ping. */
export function notifyMainWindowReady(): void {
  if (mainWindowReadyWaiters.size === 0) return;
  const waiters = [...mainWindowReadyWaiters];
  mainWindowReadyWaiters.clear();
  for (const resolve of waiters) resolve();
}

/**
 * Ensure a ready main BrowserWindow for renderer-brokered desktop actions
 * (thread transfer, memory sync, experiment workflow, provider login). When
 * no main window exists yet, lazily creates the window (hidden or visible per
 * action) and waits for the renderer's ready signal before returning.
 */
export async function ensureReadyMainWindowForDesktopAction(options: {
  show: boolean;
  timeoutMs?: number;
}): Promise<BrowserWindow | null> {
  if (desktopApp.isQuitting) return null;
  const existing = desktopApp.mainWindow;
  if (existing && !existing.isDestroyed()) {
    if (options.show) showAndFocusWindow(existing);
    const ready =
      (desktopApp.quickComposerLifecycle?.isMainReady() ?? true) &&
      !(existing.webContents.isLoadingMainFrame?.() ?? false);
    if (ready) return existing;
  }
  const window = ensureMainWindow(options.show);
  const isReadyNow = (): boolean =>
    !window.isDestroyed() &&
    desktopApp.mainWindow === window &&
    (desktopApp.quickComposerLifecycle?.isMainReady() ?? true) &&
    !(window.webContents.isLoadingMainFrame?.() ?? false);
  if (isReadyNow()) {
    if (options.show) showAndFocusWindow(window);
    return window;
  }
  const timeoutMs = options.timeoutMs ?? MAIN_WINDOW_ACTION_READY_TIMEOUT_MS;
  const ready = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      mainWindowReadyWaiters.delete(onReady);
      window.removeListener("closed", onClosed);
      resolve(ok);
    };
    const onReady = (): void => {
      finish(isReadyNow());
    };
    const onClosed = (): void => {
      finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    mainWindowReadyWaiters.add(onReady);
    window.once("closed", onClosed);
  });
  if (!ready || window.isDestroyed() || desktopApp.mainWindow !== window) return null;
  if (options.show) showAndFocusWindow(window);
  return window;
}

/**
 * Resolves the saved appearance + opt-in translucent ("liquid glass") sidebar in
 * a single settings read, so the window opens already matching the theme and
 * material (flash-free first paint) before the renderer paints.
 */
function resolveWindowChromeOptions(): {
  appearance: "light" | "dark";
  sidebarTranslucency: boolean;
} {
  let mode: "system" | "light" | "dark" = "dark";
  let wantGlass = false;
  if (desktopApp.poracodePaths) {
    try {
      const settings = readSharedSettingsFile(desktopApp.poracodePaths.settingsPath);
      mode = settings.themeMode;
      wantGlass = settings.sidebarTranslucency === true;
    } catch {
      // Fall back to dark / opaque.
    }
  }
  return {
    appearance: resolveThemeMode(mode, nativeTheme.shouldUseDarkColors),
    sidebarTranslucency: wantGlass,
  };
}

export function quickComposerWindowFor(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  const window = BrowserWindow.fromWebContents(event.sender);
  return window && window === desktopApp.quickComposerWindow && !window.isDestroyed()
    ? window
    : null;
}

export function flushTrayThreadOpen(): void {
  if (
    !(desktopApp.quickComposerLifecycle?.isMainReady() ?? false) ||
    !desktopApp.mainWindow ||
    desktopApp.mainWindow.isDestroyed() ||
    !desktopApp.pendingThreadOpenRequest
  )
    return;
  const request = desktopApp.pendingThreadOpenRequest;
  desktopApp.pendingThreadOpenRequest = null;
  desktopApp.mainWindow.webContents.send(IPC_EVENT_CHANNELS.threadOpenRequested, request);
}

/**
 * Flush remote thread commands that arrived during the brief window between
 * BrowserWindow creation and the renderer's `main-ready` signal. Arrival order
 * is preserved; when no main window exists, commands are applied directly on
 * the host and never enter this queue.
 */
export function flushPendingThreadCommands(): void {
  const window = desktopApp.mainWindow;
  if (!window || window.isDestroyed() || desktopApp.pendingThreadCommands.length === 0) return;
  const commands = desktopApp.pendingThreadCommands;
  desktopApp.pendingThreadCommands = [];
  for (const command of commands) {
    window.webContents.send(IPC_EVENT_CHANNELS.remoteThreadCommand, command);
  }
}

export function ensureMainWindow(
  showOnReady = true,
  stateOverride?: ShellStateStore,
): BrowserWindow {
  if (desktopApp.mainWindow && !desktopApp.mainWindow.isDestroyed()) return desktopApp.mainWindow;
  desktopApp.quickComposerLifecycle?.markMainNotReady();
  desktopApp.mainWindow = createMainAppWindow(showOnReady, stateOverride);
  desktopApp.browserPanelManager?.bindHost(desktopApp.mainWindow);
  syncRendererWindowPresence();
  return desktopApp.mainWindow;
}

/**
 * Shows a thread in the main window once its renderer is ready. Attach mode
 * passes its ephemeral shell state for recreating a closed main window.
 */
export function openThreadFromTray(
  threadId: string,
  stateOverride?: ShellStateStore,
  navigation?: ThreadWindowNavigation,
): void {
  // A quit in progress creates no window: there is no backend left for it to load.
  if (desktopApp.isQuitting) return;
  desktopApp.pendingThreadOpenRequest = { threadId, ...(navigation ? { navigation } : {}) };
  showAndFocusWindow(ensureMainWindow(true, stateOverride));
  flushTrayThreadOpen();
}

export function finishQuickComposerDismiss(window: BrowserWindow): void {
  desktopApp.quickComposerLifecycle?.finishDismiss(window);
}

function requestQuickComposerDismiss(window: BrowserWindow): void {
  desktopApp.quickComposerLifecycle?.requestDismiss(window);
}

// Window options shared by every app-renderer window (main + quick composer);
// each factory adds only the fields distinct to its surface.
function commonAppWindowOptions() {
  return {
    title: getAppName(channel, isDev),
    isDev,
    channel,
    preloadPath: join(__dirname, "preload.cjs"),
    rendererHtmlPath: join(__dirname, "../renderer/index.html"),
    appVersion: app.getVersion(),
    posthogEnableDev,
    posthogEnabled,
    telemetryHardDisabled,
    posthogHost,
    posthogKey,
    sentryEnabled: desktopApp.sentryEnabled,
    browserUserAgent: desktopApp.browserUserAgent,
    openDevTools: process.env.PORACODE_DISABLE_DEVTOOLS !== "1",
    ...(process.env.VITE_DEV_SERVER_URL ? { devServerUrl: process.env.VITE_DEV_SERVER_URL } : {}),
    ...(desktopApp.backendHostClient && desktopApp.poracodePaths
      ? {
          managedProfileNamespace: poracodeManagedProfileNamespace({
            PORACODE_DATA_DIR: desktopApp.poracodePaths.baseDir,
          }),
        }
      : {}),
    ...(desktopApp.hostServices?.capabilities
      ? { hostCapabilities: desktopApp.hostServices.capabilities }
      : {}),
  };
}

function createQuickComposerAppWindow(): BrowserWindow {
  const window = createQuickComposerWindow({
    ...commonAppWindowOptions(),
    onClosed: () => {
      if (desktopApp.quickComposerWindow === window) desktopApp.quickComposerWindow = null;
    },
    onRendererProcessGone: (details, intent) => {
      captureRendererProcessGone(details, "quick-composer", intent);
    },
  });
  window.on("blur", () => {
    setTimeout(() => {
      if (
        !(desktopApp.quickComposerLifecycle?.isDialogOpen() ?? false) &&
        !window.isDestroyed() &&
        window.isVisible() &&
        !window.isFocused()
      ) {
        requestQuickComposerDismiss(window);
      }
    }, 0);
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (input.key !== "Escape" || input.type !== "keyDown") return;
    event.preventDefault();
    requestQuickComposerDismiss(window);
  });
  return window;
}

export function createSideChatAppWindow(bootstrap: SideChatBootstrap): BrowserWindow {
  const chrome = resolveWindowChromeOptions();
  return createMainWindow({
    ...commonAppWindowOptions(),
    // Side chats never write the primary window's saved geometry.
    state: { get: () => null, set: () => {} },
    boundsStateKey: null,
    title: bootstrap.title,
    windowKind: "sideChat",
    defaultWidth: 620,
    defaultHeight: 740,
    minWidth: 420,
    minHeight: 400,
    windowChromeHeight: WINDOW_CHROME_HEIGHT,
    appearance: chrome.appearance,
    sidebarTranslucency: false,
    onClosed: () => {},
    onRendererProcessGone: (details, intent) =>
      captureRendererProcessGone(details, "renderer", intent),
  });
}

export function createThreadAppWindow(bootstrap: ThreadWindowBootstrap): BrowserWindow {
  const chrome = resolveWindowChromeOptions();
  return createMainWindow({
    ...commonAppWindowOptions(),
    // Thread windows never write the primary window's saved geometry.
    state: { get: () => null, set: () => {} },
    boundsStateKey: null,
    ...(bootstrap.title ? { title: bootstrap.title } : {}),
    windowKind: "thread",
    defaultWidth: 900,
    defaultHeight: 820,
    minWidth: 420,
    minHeight: 400,
    windowChromeHeight: WINDOW_CHROME_HEIGHT,
    appearance: chrome.appearance,
    sidebarTranslucency: false,
    onClosed: () => {},
    onRendererProcessGone: (details, intent) =>
      captureRendererProcessGone(details, "renderer", intent),
  });
}

export function toggleQuickComposerWindow(): void {
  desktopApp.quickComposerLifecycle?.toggle();
}

// One device lifecycle host for both modes: window factories, delivery, and
// dismissal effects are identical. Only main-window recreation differs —
// managed uses the backend shell store, attach binds its ephemeral shell
// state — so it is the single injected callback.
export function createQuickComposerLifecycleHost(
  ensureMainWindowForComposer: (showOnReady: boolean) => BrowserWindow,
): QuickComposerLifecycleHost {
  return {
    getMainWindow: () => desktopApp.mainWindow,
    getOverlay: () => desktopApp.quickComposerWindow,
    setOverlay: (window) => {
      desktopApp.quickComposerWindow = window;
    },
    createOverlay: () => createQuickComposerAppWindow(),
    ensureMainWindow: ensureMainWindowForComposer,
    showOverlay: (window) => showQuickComposerWindow(window),
    revealMainWindow: (window) => {
      if (window.webContents.isLoading()) {
        onceWindowReady(window, () => showAndFocusWindow(window));
      } else {
        showAndFocusWindow(window);
      }
    },
    deliverSubmission: (window, submission) => {
      window.webContents.send(IPC_EVENT_CHANNELS.quickComposerSubmit, submission);
    },
    requestOverlayDismiss: (window) => {
      window.webContents.send(IPC_EVENT_CHANNELS.quickComposerDismissRequested);
    },
    hideOverlay: (window) => window.hide(),
    pickFiles: (owner) => showAddFilesDialog(owner),
  };
}

function createMainAppWindow(showOnReady = true, stateOverride?: ShellStateStore): BrowserWindow {
  const windowChrome = resolveWindowChromeOptions();
  let window: BrowserWindow;
  const closeLifecycle = createMainWindowCloseLifecycle({
    isQuitting: () => desktopApp.isQuitting,
    closeToTrayEnabled: isCloseToTrayEnabled,
    hide: () => window.hide(),
    markQuitting: () => {
      desktopApp.isQuitting = true;
    },
    quit: () => app.quit(),
  });
  window = createMainWindow({
    ...commonAppWindowOptions(),
    state: stateOverride ?? requireBackendStateStore(),
    windowChromeHeight: WINDOW_CHROME_HEIGHT,
    appearance: windowChrome.appearance,
    sidebarTranslucency: windowChrome.sidebarTranslucency,
    showOnReady,
    beforeLoad: (loadingWindow) => {
      const backendHost = desktopApp.backendHostClient;
      // Attached windows use their external owner's bootstrap instead.
      if (!backendHost) return;
      prewarmManagedLoopbackBootstrap(loadingWindow.webContents, () =>
        backendHost.callService("getManagedLoopbackBootstrap", {}),
      );
    },
    onClosed: () => {
      const wasMainWindow = desktopApp.mainWindow === window;
      if (wasMainWindow) {
        desktopApp.mainWindow = null;
        desktopApp.pendingThreadCommands.length = 0;
        desktopApp.quickComposerLifecycle?.markMainNotReady();
        notifyMainWindowReady();
        syncRendererWindowPresence();
        closeLifecycle.handleClosed();
      }
    },
    onClose: (event) => closeLifecycle.handleClose(event),
    onRendererProcessGone: (details, intent) => {
      captureRendererProcessGone(details, "renderer", intent);
    },
  });
  installMainRendererInvalidation(window.webContents, {
    isCurrent: () => desktopApp.mainWindow === window,
    invalidate: () => {
      desktopApp.quickComposerLifecycle?.markMainNotReady();
    },
  });
  return window;
}

export function focusBrowserExtractWindow(): void {
  if (!desktopApp.browserExtractWindow || desktopApp.browserExtractWindow.isDestroyed()) return;
  showAndFocusWindow(desktopApp.browserExtractWindow);
}

function revealBrowserInMainWindow(): void {
  if (desktopApp.mainWindow && !desktopApp.mainWindow.isDestroyed()) {
    showAndFocusWindow(desktopApp.mainWindow);
  }
  desktopApp.browserPanelManager?.notifyState();
  desktopApp.browserPanelManager?.revealPanel();
}

function createBrowserExtractWindow(): BrowserWindow {
  const windowChrome = resolveWindowChromeOptions();
  const window = createMainWindow({
    state: requireBackendStateStore(),
    title: `${getAppName(channel, isDev)} Browser`,
    windowKind: "browserExtract",
    boundsStateKey: "browser-extract-window-bounds",
    defaultWidth: 1120,
    defaultHeight: 760,
    minWidth: 520,
    minHeight: 420,
    isDev,
    channel,
    preloadPath: join(__dirname, "preload.cjs"),
    rendererHtmlPath: join(__dirname, "../renderer/index.html"),
    appVersion: app.getVersion(),
    posthogEnableDev,
    posthogEnabled,
    telemetryHardDisabled,
    posthogHost,
    posthogKey,
    sentryEnabled: desktopApp.sentryEnabled,
    windowChromeHeight: WINDOW_CHROME_HEIGHT,
    browserUserAgent: desktopApp.browserUserAgent,
    appearance: windowChrome.appearance,
    sidebarTranslucency: windowChrome.sidebarTranslucency,
    openDevTools: false,
    ...(process.env.VITE_DEV_SERVER_URL ? { devServerUrl: process.env.VITE_DEV_SERVER_URL } : {}),
    onClosed: () => {
      desktopApp.browserExtractWindow = null;
      desktopApp.browserPanelManager?.notifyState();
      // Closing the window — whether via the OS controls or "bring back to
      // panel" (injectBrowserToMain) — returns the browser to the main window.
      if (!desktopApp.isQuitting) {
        revealBrowserInMainWindow();
      }
    },
    onRendererProcessGone: (details, intent) => {
      captureRendererProcessGone(details, "browser", intent);
    },
  });
  return window;
}

export function extractBrowserToWindow(): void {
  if (desktopApp.browserExtractWindow && !desktopApp.browserExtractWindow.isDestroyed()) {
    desktopApp.browserPanelManager?.notifyState();
    focusBrowserExtractWindow();
    return;
  }
  desktopApp.browserExtractWindow = createBrowserExtractWindow();
  // Bind the host (which emits state) only after `browserExtractWindow` is
  // assigned, so the snapshot's `extracted` flag reads true. Otherwise the main
  // window keeps showing its own browser until the next unrelated state emit.
  desktopApp.browserPanelManager?.bindHost(desktopApp.browserExtractWindow);
  focusBrowserExtractWindow();
}

export function injectBrowserToMain(): void {
  const window = desktopApp.browserExtractWindow;
  if (!window || window.isDestroyed()) {
    desktopApp.browserExtractWindow = null;
    revealBrowserInMainWindow();
    return;
  }
  // The window's `onClosed` handler returns the browser to the main window.
  window.close();
}
