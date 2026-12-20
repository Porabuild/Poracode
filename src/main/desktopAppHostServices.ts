import { NativeShellListeners } from "@/shared/host/nativeShellListeners";
// Desktop-side native shell services around the shared host-service
// composition (V5 plan 1.1). Everything Electron-bound about the browser
// panel, its remote gateway, and the computer-use overlay is constructed
// here and handed to `composeHostServices` through `nativeShell`; the
// Electron-free services (Chrome bridge, computer-use ingress) are composed by
// the shared module, while device-local SSH runs natively inside `poracode-hostd`.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, session as electronSession } from "electron";
import type { PoracodePaths } from "@/shared/poracodePaths";
import type { ShellStateStore } from "./backend/BackendStateStore";
import type { BackendHostClient } from "./backend/BackendHostClient";
import { BROWSER_SESSION_PARTITION } from "@/shared/browserPartition";
import { RemoteBrowserGateway } from "@/main/hostServices/RemoteBrowserGateway";
import {
  ComputerUseDesktopOverlay,
  LockedComputerUseAdmin,
  resolveLockedComputerUseResourcesDir,
} from "./computer-use";
import { isComputerUseBackendAvailable } from "@/shared/computerUseHelperBinary";
import {
  composeHostServices,
  type ComposedHostServices,
} from "@/main/hostServices/composeHostServices";
import type { DesktopBrowserNativeControl } from "./desktopAppBackendHost";
import { setComputerUseThreads, type DesktopResourceDirs } from "./desktopAppShell";
import { safeStorageHealth } from "./safeStorageHealth";
import { desktopApp, requirePoracodePaths } from "./desktopAppState";
import { observeVisibleBalances } from "./usageLogin/visibleBalance";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { chromeNativeHostEnabled } from "@/shared/host/browser/external/chromeNativeHost";
import { ensureMainWindow, focusBrowserExtractWindow } from "./desktopAppWindows";

export interface DesktopHostServicesDeps {
  readonly paths: PoracodePaths;
  readonly dirs: DesktopResourceDirs;
  readonly shellState: ShellStateStore;
  /** The composed backend host client. */
  readonly backendHost: BackendHostClient;
  /** Precomputed Computer Use helper availability (recomputed if omitted). */
  readonly computerUseAvailable?: boolean;
}

export interface DesktopHostServices {
  readonly services: ComposedHostServices;
  /** Browser-panel control consumed by the backend host native handlers. */
  readonly browser: DesktopBrowserNativeControl;
  /** Joins the browser watch stop and the remote gateway dispose (quit). */
  disposeBrowserGateway(): Promise<void>;
}

/**
 * Resolve the immutable release archive the artifact pipeline may ship
 * (`resources/ssh-runtime-archive/{manifest.json,<archive>}`). Local native
 * rebuilds can leave an archive with a matching JavaScript source hash.
 */
export function resolvePreassembledSshRuntimeArchiveDir(): string | undefined {
  if (!app.isPackaged) return undefined;
  const dir = join(process.resourcesPath, "ssh-runtime-archive");
  return existsSync(join(dir, "manifest.json")) ? dir : undefined;
}

export async function createDesktopHostServices(
  deps: DesktopHostServicesDeps,
): Promise<DesktopHostServices> {
  // M3: the browser panel (and the MCP tool modules behind its barrel) loads
  // only when the desktop host reaches this seam, not when main boots.
  const { BrowserPanelManager, BrowserMcpIngress } = await import("./browser");
  const panelManager = new BrowserPanelManager(
    deps.paths,
    desktopApp.browserUserAgent,
    deps.shellState,
    {
      isExtracted: () =>
        desktopApp.browserExtractWindow !== null && !desktopApp.browserExtractWindow.isDestroyed(),
      focusExtractedWindow: focusBrowserExtractWindow,
      browserSession: electronSession.fromPartition(BROWSER_SESSION_PARTITION),
      ensureHostWindow: () => {
        if (!desktopApp.isQuitting) ensureMainWindow(false);
      },
    },
  );
  desktopApp.browserPanelManager = panelManager;
  const stopBalances = observeVisibleBalances(
    panelManager,
    deps.paths.cacheDir,
    (id, defaultMinutes) => {
      const usage = readSharedSettingsFile(deps.paths.settingsPath).usage;
      if (!usage.autoRefresh || usage.disabledProviders.includes(id)) return 0;
      return (
        usage.providerRefreshIntervals[id] ?? Math.max(usage.refreshIntervalMinutes, defaultMinutes)
      );
    },
    (id) => deps.backendHost.call("refreshProviderUsage", { providerIds: [id], force: true }),
  );
  const listeners = new NativeShellListeners();
  const browserMcpIngress = new BrowserMcpIngress(listeners);
  const remoteBrowserGateway = new RemoteBrowserGateway(() => desktopApp.browserPanelManager);
  // External-Chrome control: a localhost WS bridge the companion extension
  // connects to, plus a `chrome` MCP ingress agents reach the same way as the
  // embedded `browser` server. They live side by side (composed in the shared
  // module below, identical to the standalone server).

  // Escape and the badge exit cancel computer-use tools, leaving the agent's
  // turn running. Session activity also feeds the keep-awake condition.
  const overlay = new ComputerUseDesktopOverlay({
    onActivityState: (state) =>
      setComputerUseThreads(state.level === "hidden" ? [] : state.threadIds),
    onExit: (threadIds) => {
      void deps.backendHost
        .callService("interruptComputerUse", { threadIds })
        .catch(() => undefined);
    },
  });
  desktopApp.computerUseDesktopOverlay = overlay;
  desktopApp.lockedComputerUseAdmin = new LockedComputerUseAdmin({
    resourcesDir: resolveLockedComputerUseResourcesDir(deps.dirs.computerUseHelperRoot),
    getStatus: () => deps.backendHost.callService("getLockedComputerUseStatus", {}),
    prepareUninstall: async () => {
      await deps.backendHost.callService("prepareLockedComputerUseUninstall", {});
    },
    refreshStatus: () => deps.backendHost.callService("refreshLockedComputerUseStatus", {}),
  });

  const services = composeHostServices(
    {
      baseDir: deps.paths.baseDir,
      getChatBootstrap: () =>
        deps.backendHost.callService("getManagedLoopbackBootstrap", {
          browserExtension: true,
        }),
      resolvePooledIdentity: (metadata, serverId) =>
        deps.backendHost.call("resolveMcpSessionIdentity", {
          metadata,
          serverId,
        }),
      // Unpacked dev and smoke runs must not repoint the installed app's launcher.
      ...(chromeNativeHostEnabled(app.isPackaged, process.env)
        ? { chromeNativeHost: { homeDir: homedir() } }
        : {}),
      getSharedSettings: () => readSharedSettingsFile(requirePoracodePaths().settingsPath),
      computerUseAvailable:
        deps.computerUseAvailable ?? isComputerUseBackendAvailable(deps.dirs.computerUseHelperRoot),
      // The desktop host seals captured secrets with safeStorage; a latched
      // unhealthy probe means this launch cannot honor native custody.
      nativeSecrets: safeStorageHealth().kind === "healthy",
      // The desktop remote server (backend child) composes the port-forward
      // gateway for this host (DesktopRemoteAccessController).
      portForward: true,
      autoUpdate: true,
      osNotifications: true,
    },
    {
      listeners,
      browserMcpIngress,
      browserPanelManager: panelManager,
    },
  );
  desktopApp.hostServices = services;
  desktopApp.browserMcpIngress = services.browserMcpIngress;
  desktopApp.chromeBridgeServer = services.chromeBridgeServer;
  desktopApp.chromeMcpIngress = services.chromeMcpIngress;

  let watchStop: (() => void) | null = null;
  let gatewayDisposed: Promise<void> | null = null;
  const browser: DesktopBrowserNativeControl = {
    state: () => remoteBrowserGateway.state(),
    command: (payload) => remoteBrowserGateway.command(payload),
    dispatchInput: (payload) => remoteBrowserGateway.dispatchInput(payload),
    startWatch: (publish) => {
      watchStop ??= remoteBrowserGateway.watch({
        onFrame: (frame) => publish({ type: "frame", ...frame }),
        onState: (state) => publish({ type: "state", state }),
        onStatus: (status) => publish({ type: "status", status }),
      });
      return null;
    },
    stopWatch: () => {
      watchStop?.();
      watchStop = null;
      return null;
    },
    refresh: () => {
      void remoteBrowserGateway.refresh();
      return null;
    },
  };

  return {
    services,
    browser,
    disposeBrowserGateway: () => {
      gatewayDisposed ??= (async () => {
        stopBalances();
        browser.stopWatch();
        remoteBrowserGateway.dispose();
      })();
      return gatewayDisposed;
    },
  };
}
