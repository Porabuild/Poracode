// Managed desktop startup after app.whenReady(), including the deferred
// attach-vs-managed decision. The orchestrator only sequences the startup
// seams; each seam lives in its own module (V5 plan 1.1 + 1.4):
//
//   desktopAppAdmission     attach-vs-managed decision, lease, data root
//   desktopAppShell         native shell bootstrap, power/settings reactions
//   desktopAppBackendHost   backend host client + event/native wiring
//   desktopAppHostServices  native-shell services around composeHostServices
//   desktopAppIpc           managed IPC registration
//   desktopAppLifecycle     tray, owner publication, before-quit join
//   hostServices            the shared Electron-free service composition
import { DesktopFrontendPreference } from "./backend/desktopFrontendPreference";
import { join } from "node:path";
import { app, globalShortcut, Menu } from "electron";
import { DESKTOP_HOST_CONTROL_VERSION } from "@/shared/desktopHostControl";
import { isComputerUseBackendAvailable } from "@/shared/computerUseHelperBinary";
import { IPC_EVENT_CHANNELS } from "@/shared/ipc";
import { productNameFor } from "@/shared/channel";
import type { UpdateStatus } from "@/shared/ipc";
import type { RemoteHostUpdateStatus } from "@/shared/remote";
import { RemoteHttpBridgeSupervisor } from "./remoteHttp/RemoteHttpBridgeSupervisor";
import { registerRemoteHttpBridgeIpc } from "./remoteHttp/registerRemoteHttpBridgeIpc";
import type { AutoUpdaterController } from "./updates/autoUpdater";
import { readKeybindingsFile } from "./keybindingsFile";
import { QuickComposerShortcutManager } from "./quickComposerShortcut";
import { repairLegacyMacAppPath } from "./macAppPathMigration";
import { refreshMacDockIcon } from "./macDockIcon";
import {
  channel,
  desktopApp,
  isDev,
  preserveLegacySafeStorageIdentity,
  requirePoracodePaths,
} from "./desktopAppState";
import {
  createQuickComposerLifecycleHost,
  ensureMainWindow,
  toggleQuickComposerWindow,
} from "./desktopAppWindows";
import {
  prepareDesktopNativeShell,
  resolveCommittedSharedSettings,
  updatePowerSaveBlocker,
} from "./desktopAppShell";
import { buildDesktopBackendInitialize } from "./backend/desktopBackendInitialize";
import {
  createDesktopBackendHost,
  type DesktopBrowserNativeControl,
} from "./desktopAppBackendHost";
import { createDesktopHostServices } from "./desktopAppHostServices";
import { QuickComposerLifecycle } from "./window/quickComposerLifecycle";
import { deferLoginLaunchWindow } from "./window/loginLaunchWindow";
import { showAndFocusWindow } from "./window/showAndFocusWindow";
import { registerDesktopIpc } from "./desktopAppIpc";
import {
  createDesktopTray,
  publishDesktopOwnerServices,
  registerDesktopAppLifecycle,
} from "./desktopAppLifecycle";
import { captureMainException } from "./diagnostics/sentry";
import {
  type DesktopBloodFrontend,
  type LaunchBloodFrontendOptions,
  electronFrontendStatus,
  frontendOverride,
  resolveDesktopBloodFrontend,
} from "./backend/desktopBloodFrontend";
import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";
import { safeStorageHealth } from "./safeStorageHealth";
import { hostServiceCapabilities } from "@/shared/hostControlProtocol";
import {
  INSTALL_REMOTE_RUNTIME_SCRIPT,
  LAUNCH_REMOTE_SERVER_SCRIPT,
  PAIR_REMOTE_SERVER_SCRIPT,
  PREPARE_REMOTE_UPLOAD_SCRIPT,
  RELEASE_REMOTE_RUNTIME_SCRIPT,
  PROBE_REMOTE_RUNTIME_SCRIPT,
} from "@/shared/sshRemoteScripts";

export function prepareDesktopUpdate() {
  desktopApp.isQuitting = true;
  // dispose closes stdin immediately and joins the same bounded retirement
  // promise used by before-quit. Do not wait for an arbitrary grace delay.
  return desktopApp.bloodFrontend?.dispose();
}

export function restoreDesktopAfterFailedInstall(
  show = () => showAndFocusWindow(ensureMainWindow(true)),
) {
  desktopApp.isQuitting = false;
  if (desktopApp.bloodFrontend) show();
}

export function desktopUpdateProjection() {
  let lastTrayStatusType: UpdateStatus["type"] | undefined;
  return (status: UpdateStatus) => {
    desktopApp.bloodFrontend?.sendUpdateStatus(status);
    if (status.type !== "downloading" || lastTrayStatusType !== "downloading")
      desktopApp.tray?.refreshMenu();
    lastTrayStatusType = status.type;
  };
}

export interface LaunchManagedBloodFrontendDeps {
  readonly autoUpdater?: AutoUpdaterController;
  readonly preference?: DesktopFrontendPreference;
  readonly control?: LaunchBloodFrontendOptions["control"];
  readonly privacy?: LaunchBloodFrontendOptions["privacy"];
  readonly bloodFrontend: Pick<DesktopBloodFrontend, "launch" | "recordFallback">;
  readonly backendHost: {
    callService(
      procedure: "getManagedLoopbackBootstrap",
      payload: Record<string, never>,
    ): Promise<ManagedLoopbackBootstrap | null>;
  };
  readonly ownerLease: LaunchBloodFrontendOptions["ownerLease"];
  readonly rootDir: string;
  readonly channel: string;
  readonly showOnReady: boolean;
  readonly isQuitting: () => boolean;
  readonly assignWindowsJobPid?: LaunchBloodFrontendOptions["assignWindowsJobPid"];
  readonly openElectronStartupWindow: () => void;
  readonly showAndFocusElectronWindow: () => void;
  readonly onCleanExit: () => void;
}

export async function launchManagedBloodFrontend(
  deps: LaunchManagedBloodFrontendDeps,
): Promise<void> {
  let pairingUrl: string | undefined;
  let bootstrapFailed = false;
  try {
    const bootstrap = await deps.backendHost.callService("getManagedLoopbackBootstrap", {});
    const candidate = typeof bootstrap?.pairingUrl === "string" ? bootstrap.pairingUrl.trim() : "";
    if (candidate) {
      pairingUrl = candidate;
    }
  } catch {
    bootstrapFailed = true;
  }

  if (deps.isQuitting()) return;

  if (!pairingUrl) {
    const detail = bootstrapFailed
      ? "Managed loopback bootstrap failed."
      : "Managed loopback bootstrap did not provide a pairing URL.";
    if (deps.bloodFrontend.recordFallback("handshake", detail)) deps.showAndFocusElectronWindow();
    else deps.openElectronStartupWindow();
    return;
  }

  await deps.bloodFrontend.launch({
    ownerLease: deps.ownerLease,
    rootDir: deps.rootDir,
    channel: deps.channel,
    appVersion: app.getVersion(),
    ...(deps.autoUpdater ? { getUpdateStatus: deps.autoUpdater.getStatus } : {}),
    onUpdateAction: (action) => {
      const updater = deps.autoUpdater;
      if (!updater || deps.isQuitting()) return;
      const phase = updater.getStatus()?.type;
      if (action === "install") {
        if (phase === "downloaded") updater.installUpdate();
        return;
      }
      if (action === "download") {
        // The controller already classified the failure and published its status.
        if (phase === "update-available") void updater.startUpdateDownload().catch(() => {});
        return;
      }
      void updater.checkForUpdate().catch((error) => {
        desktopApp.bloodFrontend?.sendUpdateStatus({
          type: "error",
          messageKey: "update.operationFailed",
        });
        captureMainException(error, { "poracode.feature_area": "updates" });
      });
    },
    pairingUrl,
    ...(deps.control ? { control: deps.control } : {}),
    ...(deps.privacy ? { privacy: deps.privacy } : {}),
    ...(deps.preference ? { preference: deps.preference } : {}),
    showOnReady: deps.showOnReady,
    ...(deps.assignWindowsJobPid ? { assignWindowsJobPid: deps.assignWindowsJobPid } : {}),
    onFallback: ({ afterReady, wasVisible }) => {
      if (deps.isQuitting()) return;
      const effectiveVisible = wasVisible ?? afterReady;
      if (
        (afterReady && effectiveVisible) ||
        (!afterReady && effectiveVisible && deps.showOnReady === false)
      ) {
        deps.showAndFocusElectronWindow();
      } else {
        deps.openElectronStartupWindow();
      }
    },
    onCleanExit: deps.onCleanExit,
  });
}

export async function startDesktopApp(): Promise<void> {
  // Seam 1: authority admission (attach mode returns after its own startup).
  // Imported here so the admission/attach graph (and the browser/updater
  // modules it statically reaches) loads after app-ready instead of at boot.
  const { admitDesktopStartup } = await import("./desktopAppAdmission");
  if ((await admitDesktopStartup()).kind === "attached") return;

  if (preserveLegacySafeStorageIdentity) app.setName(productNameFor(channel));
  repairLegacyMacAppPath(channel, { isPackaged: app.isPackaged });
  refreshMacDockIcon();
  Menu.setApplicationMenu(null);

  // Seam 2: native shell bootstrap (protocol handlers, session, job object,
  // secret key, bundled resource directories).
  const shell = await prepareDesktopNativeShell();
  const dirs = shell.dirs;

  // The browser-panel control is composed in seam 4, but the backend host's
  // native request handler is built now; requests can only arrive once the
  // supervisor starts, long after the composition below has filled this in.
  let browserControl: DesktopBrowserNativeControl | null = null;
  const requireBrowserControl = (): DesktopBrowserNativeControl => {
    if (!browserControl) throw new Error("Browser unavailable.");
    return browserControl;
  };
  const lazyBrowserControl: DesktopBrowserNativeControl = {
    state: () => requireBrowserControl().state(),
    command: (payload) => requireBrowserControl().command(payload),
    dispatchInput: (payload) => requireBrowserControl().dispatchInput(payload),
    startWatch: (publish) => requireBrowserControl().startWatch(publish),
    stopWatch: () => requireBrowserControl().stopWatch(),
    refresh: () => requireBrowserControl().refresh(),
  };

  // Seam 3: backend host client, renderer event wiring, native handlers.
  // The fence path comes from the admission lease's canonical mapping: the
  // prepared baseDir IS the owned `.host-v1` root since the unification, and
  // re-deriving the mapping from it would refuse the literal owned root.
  const ownerLease = desktopApp.desktopOwnerLease;
  if (!ownerLease) {
    throw new Error("The desktop host owner lease is required before the backend forks.");
  }
  ownerLease.assertActive();
  const computerUseAvailable = isComputerUseBackendAvailable(dirs.computerUseHelperRoot);
  let frontendPreference: DesktopFrontendPreference | undefined;
  const backend = createDesktopBackendHost({
    getFrontendPreference: () => frontendPreference,
    backendHostPath: dirs.backendHostPath,
    helperBackend: shell.helperBackend,
    initialize: buildDesktopBackendInitialize({
      baseDir: shell.paths.baseDir,
      dbPath: shell.paths.dbPath,
      channel,
      settingsPath: shell.paths.settingsPath,
      devServerUrl: process.env.VITE_DEV_SERVER_URL,
      dataFencePath: ownerLease.paths.dataFencePath,
      localControl: {
        version: DESKTOP_HOST_CONTROL_VERSION,
        profileNamespace: ownerLease.paths.profileNamespace,
        ownerGeneration: ownerLease.generation,
      },
      environmentAssets: {
        agentPluginsDir: dirs.agentPluginsDir,
        // Every published app has a server of the same version for SSH machines.
        ...(app.isPackaged ? { releaseVersion: app.getVersion() } : {}),
        mainBundleDir: dirs.mainBundleDir,
        scripts: {
          probeScript: PROBE_REMOTE_RUNTIME_SCRIPT,
          prepareScript: PREPARE_REMOTE_UPLOAD_SCRIPT,
          releaseScript: RELEASE_REMOTE_RUNTIME_SCRIPT,
          installScript: INSTALL_REMOTE_RUNTIME_SCRIPT,
          launchScript: LAUNCH_REMOTE_SERVER_SCRIPT,
          pairScript: PAIR_REMOTE_SERVER_SCRIPT,
        },
      },
      hostCapabilities: hostServiceCapabilities({
        // ADR-ENV-5: the host-service `ssh` flag means "this host serves
        // server-owned SSH environment routes". Device-local SSH runs natively in
        // `poracode-hostd`'s `DesktopHostRouter` for local desktop IPC and is
        // never advertised as a remote-host capability.
        ssh: false,
        browserPanel: true,
        chromeBridge: true,
        computerUse: computerUseAvailable,
        nativeSecrets: safeStorageHealth().kind === "healthy",
        portForward: true,
        autoUpdate: true,
        osNotifications: true,
      }),
      computerUse: {
        helperRootDir: dirs.computerUseHelperRoot,
        stateDir: join(app.getPath("userData"), "computer-use"),
      },
      supervisor: {
        appVersion: app.getVersion(),
        isDev,
        supervisorPath: dirs.supervisorPath,
        wslHelpersDir: dirs.wslHelpersDir,
        bundledSkillsDir: dirs.bundledSkillsDir,
        bundledPluginsDir: dirs.bundledPluginsDir,
        secretStorageKey: shell.secretStorageKey,
        preferUiResponsiveness: true,
      },
    }),
    // Assigned later in this startup; consumers read it lazily.
    getAutoUpdater: () => autoUpdater,
    browser: lazyBrowserControl,
  });
  const backendHost = backend.backendHost;

  // M3: `electron-updater` is only imported when the updater is first used
  // (lifecycle initialize or an explicit check), not while main boots.
  const projectUpdate = desktopUpdateProjection();
  let autoUpdaterController: AutoUpdaterController | null = null;
  let autoUpdaterLoading: Promise<AutoUpdaterController> | null = null;
  const loadAutoUpdater = (): Promise<AutoUpdaterController> => {
    autoUpdaterLoading ??= import("./updates/autoUpdater")
      .then(({ createAutoUpdaterController }) => {
        const controller = createAutoUpdaterController(
          (status) => {
            projectUpdate(status);
            desktopApp.mainWindow?.webContents.send(IPC_EVENT_CHANNELS.updateStatus, status);
            void backendHost.callService("updateStatusChanged", {
              status: status as RemoteHostUpdateStatus,
            });
          },
          channel,
          isDev,
          captureMainException,
          prepareDesktopUpdate,
          restoreDesktopAfterFailedInstall,
        );
        autoUpdaterController = controller;
        return controller;
      })
      .catch((error: unknown) => {
        autoUpdaterLoading = null;
        throw error;
      });
    return autoUpdaterLoading;
  };
  const autoUpdater: AutoUpdaterController = {
    initialize: () => {
      void loadAutoUpdater()
        .then((controller) => controller.initialize())
        .catch((error) => {
          captureMainException(error, { "poracode.feature_area": "updates" });
        });
    },
    getStatus: () => autoUpdaterController?.getStatus() ?? null,
    checkForUpdate: async () => {
      await (await loadAutoUpdater()).checkForUpdate();
    },
    startUpdateDownload: async () => {
      await (await loadAutoUpdater()).startUpdateDownload();
    },
    onBeforeQuit: () => autoUpdaterController?.onBeforeQuit?.(),
    installUpdate: () => {
      if (desktopApp.isQuitting) return;
      void loadAutoUpdater()
        .then((controller) => {
          if (!desktopApp.isQuitting) controller.installUpdate();
        })
        .catch((error: unknown) => {
          projectUpdate({ type: "error", messageKey: "update.operationFailed" });
          captureMainException(error, { "poracode.feature_area": "updates" });
        });
    },
  };

  await backend.preloadShellState();
  frontendPreference = new DesktopFrontendPreference(
    backend.shellState,
    shell.initialSettings.bloodFrontend,
  );
  const savedBloodFrontend = frontendPreference.enabled;
  const resourcesDir = shell.helperBackend.resources;
  const requested = frontendOverride() ?? (savedBloodFrontend ? "blood" : "electron");

  // Seam 4: host services — the SAME composition the standalone server runs,
  // plus the native-shell browser panel and computer-use overlay.
  const [hostShell, bloodFrontend] = await Promise.all([
    createDesktopHostServices({
      paths: shell.paths,
      dirs,
      shellState: backend.shellState,
      backendHost,
      helperBackend: shell.helperBackend,
      computerUseAvailable,
    }),
    requested === "blood"
      ? resolveDesktopBloodFrontend({ resourcesDir, savedBloodFrontend })
      : null,
  ]);
  browserControl = hostShell.browser;

  desktopApp.quickComposerShortcutManager = new QuickComposerShortcutManager(
    globalShortcut,
    process.platform,
    toggleQuickComposerWindow,
    (accelerator) => {
      desktopApp.tray?.setQuickComposerShortcut(accelerator);
      if (accelerator) {
        console.log(`[poracode] registered ${accelerator} for quick composer`);
      }
    },
  );
  try {
    desktopApp.quickComposerShortcutManager.apply(
      readKeybindingsFile(requirePoracodePaths().keybindingsPath).file,
    );
  } catch (error) {
    console.warn("[poracode] failed to register the quick composer shortcut", error);
  }

  // Off-main remote HTTP bridge (V4 F8): one lazily spawned poracode-hostd
  // child performs client outbound HTTP. Main owns admission, window/frame
  // identity, lifecycle, and the per-request port relay.
  const remoteHttpBridgeSupervisor = new RemoteHttpBridgeSupervisor({
    hostdPath: dirs.backendHostPath,
    isPackaged: app.isPackaged,
    ...(process.env.PORACODE_REMOTE_HTTP_BRIDGE_DEBUG === "1"
      ? { log: (message: string) => console.log(message) }
      : {}),
  });
  registerRemoteHttpBridgeIpc({ supervisor: remoteHttpBridgeSupervisor });

  desktopApp.quickComposerLifecycle = new QuickComposerLifecycle(
    createQuickComposerLifecycleHost((showOnReady) => ensureMainWindow(showOnReady)),
  );

  let installed: ReturnType<typeof electronFrontendStatus> | undefined;
  registerDesktopIpc({
    getBloodFrontendStatus: () =>
      bloodFrontend?.status() ?? (installed ??= electronFrontendStatus(resourcesDir)),
    frontendPreference,
    backendHost,
    autoUpdater,
    quickComposerShortcutManager: desktopApp.quickComposerShortcutManager,
    quickComposerLifecycle: desktopApp.quickComposerLifecycle,
  });

  // Warm native ingresses and the backend alongside page loading. Preserve the
  // job-object and MCP environment gates before the supervisor can start.
  const runtimeReady = Promise.all([shell.jobObjectReady, hostShell.services.start()]).then(() =>
    backendHost.startSupervisor(),
  );
  // Observe early failure while tray/window setup runs; the await below still
  // propagates it through the normal startup-failure path.
  void runtimeReady.catch(() => undefined);

  const openElectronStartupWindow = (): void => {
    if (desktopApp.isQuitting) return;
    if (shell.showMainWindowOnReady) {
      ensureMainWindow(true);
    } else {
      deferLoginLaunchWindow(
        () => ensureMainWindow(false),
        () => desktopApp.isQuitting,
      );
    }
  };

  if (desktopApp.isQuitting) {
    await bloodFrontend?.dispose();
    return;
  }
  desktopApp.bloodFrontend = bloodFrontend;
  if (!bloodFrontend?.shouldLaunch()) {
    openElectronStartupWindow();
  }

  await createDesktopTray(backend.trayFeed, autoUpdater, {
    resources: resourcesDir,
    setting: resolveCommittedSharedSettings().locale,
  });

  const hookDebugOn =
    Boolean(process.env.PORACODE_HOOK_DEBUG) && process.env.PORACODE_HOOK_DEBUG !== "0";
  if (hookDebugOn) {
    console.log(
      "[poracode] PORACODE_HOOK_DEBUG is on — watch for [supervisor] hook-debug lines (HookIngress, WSL bridge, L1/L2 spawn, envelopes).",
    );
  }

  await runtimeReady;
  ownerLease.assertActive();
  desktopApp.desktopOwnerLease?.setPhase("ready");
  publishDesktopOwnerServices();

  updatePowerSaveBlocker();

  registerDesktopAppLifecycle({
    backendHost,
    shellState: backend.shellState,
    disposeBrowserGateway: hostShell.disposeBrowserGateway,
    autoUpdater,
    supervisorPath: dirs.supervisorPath,
  });

  // Launch the optional Blood Frontend only after the single host owner lease
  // is ready and published. Any bootstrap failure, handshake timeout, or crash
  // falls back to the Electron window without restarting the backend host.
  if (bloodFrontend?.shouldLaunch() && !desktopApp.isQuitting) {
    await launchManagedBloodFrontend({
      preference: frontendPreference,
      control: backendHost,
      privacy: {
        read: () => backendHost.callService("settingsTransactionSnapshot", {}),
        mutate: (edit) => backendHost.callService("settingsTransactionMutate", edit),
      },
      autoUpdater,
      bloodFrontend,
      backendHost,
      ownerLease,
      rootDir: shell.paths.baseDir,
      channel,
      showOnReady: shell.showMainWindowOnReady,
      isQuitting: () => desktopApp.isQuitting,
      assignWindowsJobPid: async (pid) => {
        await desktopApp.windowsJobObjectManager?.assignPid(pid);
      },
      openElectronStartupWindow,
      showAndFocusElectronWindow: () => {
        showAndFocusWindow(ensureMainWindow(true));
      },
      onCleanExit: () => {
        if (desktopApp.isQuitting) return;
        if (process.platform === "darwin" || desktopApp.tray?.available) return;
        app.quit();
      },
    });
  }
}
