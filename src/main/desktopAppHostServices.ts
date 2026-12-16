import { NativeShellListeners } from "@/shared/host/nativeShellListeners";
// Desktop-side native shell services around the shared host-service
// composition (V5 plan 1.1). Everything Electron-bound about the browser
// panel, its remote gateway, and the computer-use overlay is constructed
// here and handed to `composeHostServices` through `nativeShell`; the
// Electron-free services (SSH, Chrome bridge, computer-use ingress) are
// composed by the shared module exactly like the standalone server does.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, session as electronSession } from "electron";
import type { PoracodePaths } from "@/shared/poracodePaths";
import type { ShellStateStore } from "./backend/BackendStateStore";
import type { BackendHostClient } from "./backend/BackendHostClient";
import { BROWSER_SESSION_PARTITION } from "@/shared/browserPartition";
import { RemoteBrowserGateway } from "@/main/hostServices/RemoteBrowserGateway";
import { ComputerUseDesktopOverlay } from "./computer-use";
import {
  composeHostServices,
  type ComposedHostServices,
} from "@/main/hostServices/composeHostServices";
import type { DesktopBrowserNativeControl } from "./desktopAppBackendHost";
import { setComputerUseThreads, type DesktopResourceDirs } from "./desktopAppShell";
import { safeStorageHealth } from "./safeStorageHealth";
import { desktopApp, requirePoracodePaths } from "./desktopAppState";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { chromeNativeHostEnabled } from "@/shared/host/browser/external/chromeNativeHost";
import { ensureMainWindow, focusBrowserExtractWindow } from "./desktopAppWindows";
import { SshEnvironmentSupervisor } from "./ssh/sshEnvironmentSupervisor";
import type { SshEnvironmentController } from "@/main/ssh-host/sshEnvironmentController";

export interface DesktopHostServicesDeps {
  readonly paths: PoracodePaths;
  readonly dirs: DesktopResourceDirs;
  readonly shellState: ShellStateStore;
  /** The composed backend host client. */
  readonly backendHost: BackendHostClient;
}

export interface DesktopHostServices {
  readonly services: ComposedHostServices;
  /** Device-local SSH: main only invokes the utility and presents results. */
  readonly ssh: SshEnvironmentController;
  /** Browser-panel control consumed by the backend host native handlers. */
  readonly browser: DesktopBrowserNativeControl;
  /** Joins the browser watch stop and the remote gateway dispose (quit). */
  disposeBrowserGateway(): Promise<void>;
}

/**
 * Resolve the immutable release archive the artifact pipeline may ship
 * (`resources/ssh-runtime-archive/{manifest.json,<archive>}`). A development
 * checkout has none; the utility then stages the bundle in its worker.
 */
export function resolvePreassembledSshRuntimeArchiveDir(): string | undefined {
  const dir = app.isPackaged
    ? join(process.resourcesPath, "ssh-runtime-archive")
    : join(__dirname, "..", "..", "resources", "ssh-runtime-archive");
  return existsSync(join(dir, "manifest.json")) ? dir : undefined;
}

function createDesktopSshEnvironment(dirs: DesktopResourceDirs): SshEnvironmentController {
  const preassembledArchiveDir = resolvePreassembledSshRuntimeArchiveDir();
  return new SshEnvironmentSupervisor({
    utilityPath: join(dirs.mainBundleDir, "sshEnvironmentWorker.cjs"),
    isPackaged: app.isPackaged,
    config: {
      mainBundleDir: dirs.mainBundleDir,
      agentPluginsDir: dirs.agentPluginsDir,
      wslHelpersDir: dirs.wslHelpersDir,
      bundledSkillsDir: dirs.bundledSkillsDir,
      bundledPluginsDir: dirs.bundledPluginsDir,
      cacheDir: join(requirePoracodePaths().baseDir, "ssh-runtime-bundles"),
      ...(preassembledArchiveDir ? { preassembledArchiveDir } : {}),
    },
  });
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
      desktopApp.computerUseMcpIngress?.interruptActiveActions(threadIds);
    },
  });
  desktopApp.computerUseDesktopOverlay = overlay;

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
      // Device-local SSH is not a host service: the desktop runs it in a
      // utility process (main only invokes and presents), while the shared
      // composition keeps constructing the host-owned manager for
      // backend/headless authorities that orchestrate SSH in-process.
      ssh: null,
      computerUse: {
        helperRootDir: deps.dirs.computerUseHelperRoot,
        stateDir: join(app.getPath("userData"), "computer-use"),
      },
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
      computerUse: {
        onActivity: (event) => desktopApp.computerUseDesktopOverlay?.setActivity(event),
      },
    },
  );
  desktopApp.hostServices = services;
  desktopApp.browserMcpIngress = services.browserMcpIngress;
  desktopApp.computerUseMcpIngress = services.computerUseMcpIngress;
  desktopApp.chromeBridgeServer = services.chromeBridgeServer;
  desktopApp.chromeMcpIngress = services.chromeMcpIngress;

  const ssh = createDesktopSshEnvironment(deps.dirs);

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
    ssh,
    browser,
    disposeBrowserGateway: () => {
      gatewayDisposed ??= (async () => {
        browser.stopWatch();
        remoteBrowserGateway.dispose();
      })();
      return gatewayDisposed;
    },
  };
}
