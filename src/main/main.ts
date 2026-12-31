import { startNodePerformanceDiagnostics } from "@/shared/diagnostics/nodePerformanceDiagnostics";
import { app, protocol } from "electron";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { LOCAL_FILE_PRIVILEGED_SCHEMES } from "./attachments/localFiles";
import { PICKER_PRIVILEGED_SCHEME } from "./browser/picker/pickerProtocol";
import { buildBrowserUserAgent } from "./browser/userAgent";
import { sampleElectronAppMetrics } from "./diagnostics/appMetricsSample";
import { shouldStartMinimized } from "./startupSettings";
import { handleStartupFailure } from "./startupFailureDialog";
import { reportSingleInstanceRefusal } from "./singleInstanceRefusal";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { captureMainException, initializeMainSentry } from "./diagnostics/sentry";
import { legacyProductNameFor } from "@/shared/legacyProductPaths";
import { shouldUseMockKeychain } from "./mockKeychain";
import { configureLinuxDesktopSwitches } from "./linuxDesktopEnv";
import { disableWindowsCameraAccess } from "./windowsCameraAccess";
import { resolveElectronUserDataPath } from "./userDataPath";
import { installProcessStdioErrorHandlers } from "./processStdio";
import { resolveDesktopHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import {
  resolveDesktopBaseDir,
  shouldDeferLeaseForAttachProbe,
} from "./backend/standaloneAttachBootstrap";
import {
  baseDirOverride,
  channel,
  defaultElectronUserDataDir,
  desktopApp,
  isDev,
  preserveLegacySafeStorageIdentity,
} from "./desktopAppState";
import { shouldRegisterPosixDesktopCli } from "./desktopCliRegistration";
import { selectedDesktopAppImage } from "@/shared/desktopAppImage";

// Electron can remain alive after its launching terminal or dev runner exits.
// Install this before any startup logging so a detached diagnostic pipe cannot
// recurse through the global exception handler below and wedge the main loop.
installProcessStdioErrorHandlers();

// Electron keys macOS Keychain and Linux secret-store entries by app name.
// Initialize Chromium's crypto under the pre-rebrand technical identity so
// migrated secrets and browser sessions remain decryptable. The visible name
// is restored after Electron captures the crypto configuration during startup.
if (preserveLegacySafeStorageIdentity) {
  app.setName(legacyProductNameFor(channel));
  app.setPath("userData", defaultElectronUserDataDir);
}

if (process.env.PORACODE_CDP_PORT) {
  app.commandLine.appendSwitch("remote-debugging-port", process.env.PORACODE_CDP_PORT);
}

// Isolated smoke runs replace HOME so they cannot read developer credentials;
// on macOS that hides the login keychain from Chromium. Dev-identity Electron
// binaries on macOS can also fail keychain resolution outright (blocking
// "Keychain Not Found" dialog each launch), so darwin DEV launches default to
// Chromium's mock keychain — dev profiles are disposable. Packaged launches
// always keep the real OS keychain; PORACODE_USE_REAL_KEYCHAIN=1 opts a dev
// launch back in, and PORACODE_USE_MOCK_KEYCHAIN=1 lets a harness-driven
// unpackaged launch (built bundle on the node_modules electron binary) opt
// into the mock — never a packaged app.
const useMockKeychain = shouldUseMockKeychain({ isDev, isPackaged: app.isPackaged });
if (useMockKeychain) {
  app.commandLine.appendSwitch("use-mock-keychain");
}

// Windows HDR can make DWM acrylic visibly change opacity when Chromium starts
// compositing image content in the display color space. Keep Chromium in sRGB so
// acrylic stays translucent without breathing as image planes appear/disappear.
if (process.platform === "win32") {
  app.commandLine.appendSwitch("force-color-profile", "srgb");
}
disableWindowsCameraAccess(app.commandLine);
configureLinuxDesktopSwitches({
  commandLine: app.commandLine,
  useMockKeychain,
});

desktopApp.browserUserAgent = buildBrowserUserAgent(app.userAgentFallback);
app.userAgentFallback = desktopApp.browserUserAgent;

const userDataOverride = resolveElectronUserDataPath({
  isPackaged: app.isPackaged,
  isDev,
  baseDirOverride,
  currentUserDataDir: app.getPath("userData"),
  cdpUserDataDir: process.env.PORACODE_CDP_USER_DATA_DIR,
  cliUserDataDir:
    typeof app.commandLine.getSwitchValue === "function"
      ? app.commandLine.getSwitchValue("user-data-dir")
      : undefined,
});
if (userDataOverride) {
  app.setPath("userData", userDataOverride);
}

const hasSingleInstanceLock = isDev || app.requestSingleInstanceLock();
let consentSettingsPath: string | null = null;
if (hasSingleInstanceLock) {
  const baseDir = resolveDesktopBaseDir({
    ...(baseDirOverride ? { baseDirOverride } : {}),
    isDev,
    channel,
  });
  // Both first launch and recovery run the authenticated attach decision
  // before native admission. No profile writes before that decision.
  desktopApp.deferredStandaloneProbe = { baseDir };
  if (!shouldDeferLeaseForAttachProbe(baseDir)) {
    consentSettingsPath = resolvePoracodePaths(
      resolveDesktopHostRootPaths(baseDir).dataRoot,
    ).settingsPath;
  }
}

desktopApp.sentryEnabled = initializeMainSentry({
  appVersion: app.getVersion(),
  isDev,
  channel,
  settingsPath: consentSettingsPath,
});

// Fallback global handlers so a stray throw in any main-process callback
// (IPC handler, Electron event listener, timer) is reported rather than
// silently taking the whole app — and the supervisor and all windows — down.
// Sentry's Electron integration also hooks these, but only when a DSN is
// configured and initialization succeeded; this guarantees coverage otherwise.
process.on("uncaughtException", (error) => {
  console.error("[poracode] uncaught exception:", error);
  captureMainException(error, { "poracode.feature_area": "main" });
});
process.on("unhandledRejection", (reason) => {
  console.error("[poracode] unhandled rejection:", reason);
  captureMainException(reason, { "poracode.feature_area": "main" });
});

// Rider (Gate 4 plan, folded into this lane): opt-in Electron per-process
// CPU/memory samples appended to each NDJSON sample line. Purely additive to
// format v2 (optional new field, sample lines only).
desktopApp.performanceDiagnostics =
  startNodePerformanceDiagnostics("desktop-main", process.env, {
    sampleAppMetrics: sampleElectronAppMetrics,
  }) ?? null;

// Electron allows only one registerSchemesAsPrivileged call; subsequent calls
// replace earlier registrations, so register every privileged scheme together.
protocol.registerSchemesAsPrivileged([...LOCAL_FILE_PRIVILEGED_SCHEMES, PICKER_PRIVILEGED_SCHEME]);

if (!hasSingleInstanceLock) {
  // Electron has forwarded this launch to the running app's second-instance
  // handler, which restores its window. Keep diagnostics without a modal.
  reportSingleInstanceRefusal(app.getPath("userData"));
  app.quit();
} else {
  let startupSucceeded = false;
  let startupReadyPromise: Promise<void> = Promise.resolve();

  const focusAfterStartup = (commandLine?: string[]): void => {
    // An instance that is quitting brings nothing back for a new launch.
    if (desktopApp.isQuitting) return;
    void startupReadyPromise
      .then(async () => {
        if (!startupSucceeded || !app.isReady() || desktopApp.isQuitting) return;
        if (
          commandLine &&
          desktopApp.poracodePaths &&
          shouldStartMinimized(
            readSharedSettingsFile(desktopApp.poracodePaths.settingsPath),
            commandLine,
            process.platform,
          )
        ) {
          return;
        }
        if (desktopApp.bloodFrontend?.focus()) return;
        const [{ ensureMainWindow }, { showAndFocusWindow }] = await Promise.all([
          import("./desktopAppWindows"),
          import("./window/showAndFocusWindow"),
        ]);
        if (!app.isReady() || desktopApp.isQuitting) return;
        if (desktopApp.standaloneAttachShellState) {
          showAndFocusWindow(ensureMainWindow(true, desktopApp.standaloneAttachShellState));
          return;
        }
        showAndFocusWindow(ensureMainWindow());
      })
      .catch((error: unknown) => {
        captureMainException(error, { "poracode.feature_area": "second-instance-window" });
      });
  };
  app.on("second-instance", (_event, commandLine) => focusAfterStartup(commandLine));
  app.on("open-url", (event, url) => {
    // Managed v1 supports focus only. Never forward a URL or its credentials.
    if (!url.startsWith("poracode://") || URL.parse(url)?.protocol !== "poracode:") return;
    event.preventDefault();
    focusAfterStartup();
  });

  startupReadyPromise = app
    .whenReady()
    .then(async () => {
      const { startDesktopApp } = await import("./desktopAppReady");
      await startDesktopApp();
      startupSucceeded = true;
      // This common continuation also runs after attached-mode startup. Command
      // validation does not delay host admission; disposable/dev launches skip it.
      if (
        shouldRegisterPosixDesktopCli({
          platform: process.platform,
          isPackaged: app.isPackaged,
          isDev,
          baseDirOverride,
          env: process.env,
        })
      ) {
        try {
          const { registerPosixDesktopCliForShell } = await import("./desktopCliShell");
          const appImagePath = selectedDesktopAppImage({
            platform: process.platform,
            resourcesDir: process.resourcesPath,
            executablePath: process.execPath,
            env: process.env,
          });
          const result = await registerPosixDesktopCliForShell({
            resourcesDir: process.resourcesPath,
            executablePath: process.execPath,
            appVersion: app.getVersion(),
            channel,
            appDataDir: app.getPath("appData"),
            path: process.env.PATH ?? "",
            env: process.env,
            ...(appImagePath ? { appImagePath } : {}),
          });
          if (result.state === "registered") console.info("[desktop-cli] %s", result.detail);
          else console.warn("[desktop-cli] %s", result.detail);
        } catch (error) {
          console.warn(
            "[desktop-cli] Command registration was not confirmed; desktop startup will continue.",
            error,
          );
        }
      }
    })
    .catch((error: unknown) => {
      captureMainException(error, { "poracode.feature_area": "main-initialization" });
      // Never-silent refusal (V5 H5): a startup failure — e.g. a standalone
      // owner that is still starting — gets the same modal disclosure as the
      // single-instance refusal, with Retry (relaunch re-runs the decision).
      // Harness/CI launches (no user to click) log and exit non-zero instead.
      handleStartupFailure(error);
    });
}

app.on("will-quit", () => {
  void desktopApp.bloodFrontend?.dispose();
  desktopApp.bloodFrontend = null;
  desktopApp.backendHostClient?.dispose();
  desktopApp.backendHostClient = null;
  desktopApp.backendStateStore = null;
  desktopApp.desktopOwnerLease?.release();
  desktopApp.desktopOwnerLease = null;
});

app.on("window-all-closed", () => {
  if (
    desktopApp.isQuitting ||
    process.platform === "darwin" ||
    desktopApp.tray?.available ||
    desktopApp.bloodFrontend?.isActive ||
    desktopApp.bloodFrontend?.isLaunching ||
    desktopApp.bloodFrontend?.shouldLaunch()
  ) {
    return;
  }
  app.quit();
});
