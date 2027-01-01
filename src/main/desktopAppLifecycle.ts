// Managed desktop lifecycle: tray publication, desktop-owner control surface
// publication, post-ready hooks, and the before-quit shutdown join. Split out
// of `desktopAppReady` along its lifecycle seam (V5 plan 1.4 / H8).

import { statSync, watch } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { resolveLocale, type LocaleSetting } from "@/shared/locale";
import { trayUpdateMessages } from "./i18n/trayUpdateMessages";
import { app, safeStorage } from "electron";
import { APP_QUIT_CLEANUP_TIMEOUT_MS, raceWithTimeout } from "./appQuitCleanup";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { HostCredentialAdoptionService } from "@/shared/hostOwnership/nativeSecretKey";
import { captureMainException } from "./diagnostics/sentry";
import { createTray } from "./tray";
import { getAppName } from "@/shared/appName";
import { saveWindowBounds } from "./window/createMainWindow";
import { concealAppUiForQuit } from "./window/quitUiConceal";
import { showAndFocusWindow } from "./window/showAndFocusWindow";
import { safeStorageHealth } from "./safeStorageHealth";
import type { BackendHostClient } from "./backend/BackendHostClient";
import type { BackendStateStore } from "./backend/BackendStateStore";
import { closeDesktopBackend } from "./backend/desktopBackendShutdown";
import type { AutoUpdaterController } from "./updates/autoUpdater";
import type { DesktopTrayFeed } from "./desktopAppBackendHost";
import {
  ensureMainWindow,
  openThreadFromTray,
  toggleQuickComposerWindow,
} from "./desktopAppWindows";
import { desktopApp, channel, isDev } from "./desktopAppState";

const englishUpdates = {
  check: "Check for Updates…",
  checking: "Checking…",
  download: "Downloading update",
  install: "Install Update v{version}",
};

// The native menu has no renderer i18n context. Use the same staged catalog
// as Blood, keeping older bundles without assets usable.
export async function trayUpdateLabels(resources: string, setting: LocaleSetting) {
  const locale = resolveLocale(
    setting,
    setting === "system" ? app.getPreferredSystemLanguages() : [],
  );
  if (locale === "en") return englishUpdates;
  const fallback = trayUpdateMessages[locale];
  try {
    const path = join(resources, "blood-frontend", "assets", "locales", locale + ".json");
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 4194304) return fallback;
    const label = z
      .string()
      .min(1)
      .max(256)
      .refine((value) => !/[\r\n\t]/u.test(value));
    const { messages } = z
      .object({
        format: z.literal(1),
        locale: z.literal(locale),
        messages: z.object({
          "Check for updates": label,
          "Checking…": label.optional(),
          "Downloading update": label.optional(),
          "Install v{version}": label.refine((value) => value.includes("{version}")),
        }),
      })
      .parse(JSON.parse(await readFile(path, "utf8")));
    return {
      check: messages["Check for updates"],
      checking: messages["Checking…"] ?? fallback.checking,
      download: messages["Downloading update"] ?? fallback.download,
      install: messages["Install v{version}"],
    };
  } catch {
    return fallback;
  }
}

function trayUpdateItem(updater: AutoUpdaterController, labels: typeof englishUpdates) {
  const status = updater.getStatus();
  if (status?.type === "downloaded")
    return {
      label: labels.install.replace("{version}", () => status.version),
      click: () => {
        const current = updater.getStatus();
        if (
          !desktopApp.isQuitting &&
          current?.type === "downloaded" &&
          current.version === status.version
        )
          updater.installUpdate();
      },
    };
  const checking = status?.type === "checking";
  const downloading = status?.type === "update-available" || status?.type === "downloading";
  return {
    label: checking ? labels.checking : downloading ? labels.download : labels.check,
    enabled: !checking && !downloading,
    click: () => {
      if (!desktopApp.isQuitting && !checking && !downloading)
        void updater
          .checkForUpdate()
          .catch((error) => captureMainException(error, { "poracode.feature_area": "updates" }));
    },
  };
}

/** Create the tray, bind its feeds, and load the initial projections. */
export async function createDesktopTray(
  feed: DesktopTrayFeed,
  updater?: AutoUpdaterController,
  catalog?: { resources: string; setting: LocaleSetting },
): Promise<void> {
  let labels = englishUpdates;
  desktopApp.tray = createTray({
    channel,
    appName: getAppName(channel, isDev),
    getProjects: feed.getProjects,
    ...(updater ? { updateItem: () => trayUpdateItem(updater, labels) } : {}),
    getThreads: feed.getThreads,
    onOpenThread: openThreadFromTray,
    onShow: () => {
      if (desktopApp.isQuitting) return;
      if (desktopApp.bloodFrontend?.focus() || desktopApp.bloodFrontend?.isLaunching) return;
      showAndFocusWindow(ensureMainWindow());
    },
    onQuickComposer: toggleQuickComposerWindow,
    onQuit: () => {
      desktopApp.isQuitting = true;
      app.quit();
    },
  });
  desktopApp.tray.setQuickComposerShortcut(
    desktopApp.quickComposerShortcutManager?.active[0] ?? null,
  );
  if (catalog) {
    const owner = desktopApp.tray;
    let revision = 0;
    let current: LocaleSetting | undefined;
    owner.setUpdateLocale = (setting) => {
      if (setting === current) return;
      current = setting;
      const request = ++revision;
      void trayUpdateLabels(catalog.resources, setting).then((next) => {
        if (request !== revision || desktopApp.tray !== owner) return;
        labels = next;
        owner.refreshMenu();
      });
    };
    owner.setUpdateLocale(catalog.setting);
  }
  await feed.refresh();
}

/**
 * The backend publishes and joins desktop control under its delegation.
 * Main retains native key adoption on the same parent-owned lease.
 */
export function publishDesktopOwnerServices(): void {
  if (!desktopApp.desktopOwnerLease || !desktopApp.hostServices) return;
  // The native offer lives in the owned profile root and retires on dispose.
  desktopApp.hostCredentialAdoption = new HostCredentialAdoptionService({
    lease: desktopApp.desktopOwnerLease,
    listeners: desktopApp.hostServices.listeners,
    unseal: async (sealedKey) => {
      // P3: refuse on the latched once-per-launch verdict instead of
      // attempting a decrypt the latched-off OS store cannot serve.
      if (safeStorageHealth().kind !== "healthy") {
        throw new Error(
          "OS-backed secret storage is unavailable this launch; credential adoption needs a relaunch.",
        );
      }
      return safeStorage.decryptString(Buffer.from(sealedKey, "base64"));
    },
    reportError: (error) =>
      captureMainException(error, { "poracode.feature_area": "key-adoption" }),
  });
  void desktopApp.hostCredentialAdoption.start().catch((error) => {
    captureMainException(error, { "poracode.feature_area": "key-adoption" });
    void desktopApp.hostCredentialAdoption?.dispose().catch(() => undefined);
    desktopApp.hostCredentialAdoption = null;
  });
}

export interface DesktopLifecycleDeps {
  readonly backendHost: BackendHostClient;
  readonly shellState: BackendStateStore;
  /** Joins the browser watch stop and the remote gateway dispose (quit). */
  disposeBrowserGateway(): Promise<void>;
  readonly autoUpdater: AutoUpdaterController;
  readonly supervisorPath: string;
}

/** Post-ready hooks: updater, dev watch, quit join. Attachment reclamation is
 * owned by the backend composition's durable services (one authoritative
 * reclaimer per attachments root), so main runs no second sweep here. */
export function registerDesktopAppLifecycle(deps: DesktopLifecycleDeps): void {
  if (!isDev || process.env.UPDATE_SERVER_URL) {
    deps.autoUpdater.initialize();
  }

  if (isDev) {
    let debounce: ReturnType<typeof setTimeout> | null = null;
    // Windows also reports permission changes, which agent sandboxes make.
    const modifiedAt = () => statSync(deps.supervisorPath, { throwIfNoEntry: false })?.mtimeMs;
    let lastModified = modifiedAt();
    watch(deps.supervisorPath, () => {
      const modified = modifiedAt();
      if (modified === undefined || modified === lastModified) return;
      lastModified = modified;
      if (debounce) {
        clearTimeout(debounce);
      }
      debounce = setTimeout(() => {
        console.log("[poracode] supervisor changed, restarting…");
        void deps.backendHost.restartSupervisor().catch((error) => {
          captureMainException(error, { "poracode.feature_area": "backend-host" });
        });
      }, 200);
    });
  }

  app.on("activate", () => {
    // A quit in progress brings nothing back and opens no window: both would
    // be attached to a backend that is retiring.
    if (desktopApp.isQuitting) return;
    if (desktopApp.bloodFrontend?.focus() || desktopApp.bloodFrontend?.isLaunching) return;
    if (desktopApp.mainWindow && !desktopApp.mainWindow.isDestroyed()) {
      showAndFocusWindow(desktopApp.mainWindow);
      return;
    }
    ensureMainWindow();
  });

  registerBeforeQuitJoin(deps);
}

function registerBeforeQuitJoin(deps: DesktopLifecycleDeps): void {
  let quitCleanupStarted = false;
  let quitCleanupFinished = false;
  app.on("before-quit", (event) => {
    desktopApp.isQuitting = true;
    if (quitCleanupFinished) return;
    event.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    deps.autoUpdater.onBeforeQuit?.();
    if (desktopApp.mainWindow && !desktopApp.mainWindow.isDestroyed()) {
      saveWindowBounds(desktopApp.mainWindow, deps.shellState, "window-bounds");
    }
    // The composed host services own the ingress set (embedded browser MCP,
    // computer-use MCP, chrome MCP, chrome bridge). Null the individual
    // fields first so late readers see the shutdown exactly like before.
    const hostServicesToClose = desktopApp.hostServices;
    desktopApp.hostServices = null;
    desktopApp.browserMcpIngress = null;
    desktopApp.lockedComputerUseAdmin = null;
    desktopApp.chromeMcpIngress = null;
    desktopApp.chromeBridgeServer = null;
    // Backend disposal joins control, admitted administration and provider
    // retirement before releasing data custody. Main joins the native offer.
    const adoptionToDispose = desktopApp.hostCredentialAdoption;
    desktopApp.hostCredentialAdoption = null;
    const bloodFrontendToDispose = desktopApp.bloodFrontend;
    desktopApp.bloodFrontend = null;
    let bloodFrontendDispose: Promise<void> | undefined;
    let ingressDispose: Promise<void> | undefined;
    try {
      // The joins below retire agents and close the database before the
      // process exits, which takes seconds when a child is slow. The UI leaves
      // now, so the close is seen immediately instead of after those joins.
      concealAppUiForQuit();
      bloodFrontendDispose = bloodFrontendToDispose?.dispose();
      desktopApp.quickComposerShortcutManager?.dispose();
      desktopApp.quickComposerShortcutManager = null;
      desktopApp.quickComposerLifecycle?.dispose();
      desktopApp.computerUseDesktopOverlay?.dispose();
      desktopApp.computerUseDesktopOverlay = null;
      // Disposal starts here (not in the join below) to match the previous
      // ingress shutdown timing relative to window/panel teardown.
      ingressDispose = hostServicesToClose?.dispose(adoptionToDispose);
      desktopApp.browserExtractWindow?.close();
      desktopApp.browserExtractWindow = null;
      desktopApp.quickComposerWindow?.close();
      desktopApp.quickComposerWindow = null;
      desktopApp.browserPanelManager?.dispose();
      desktopApp.browserPanelManager = null;
      void deps.disposeBrowserGateway();
      desktopApp.sleepInhibitor.dispose();
      desktopApp.screenLockInhibitor.dispose();
      desktopApp.tray?.destroy();
      desktopApp.tray = null;
    } catch (error) {
      // The exit is armed below whatever happens above. Once the UI has left
      // for it, a step that throws is skipped and reported, never allowed to
      // cancel the quit and strand a hidden app.
      captureMainException(error, { "poracode.feature_area": "main-shutdown" });
    }
    const finishQuit = async () => {
      try {
        desktopApp.windowsJobObjectManager?.dispose();
        desktopApp.windowsJobObjectManager = null;
        await desktopApp.performanceDiagnostics?.stop();
      } catch (error) {
        captureMainException(error, { "poracode.feature_area": "main-shutdown" });
      } finally {
        quitCleanupFinished = true;
        app.quit();
      }
    };
    const cleanup = joinRuntimeShutdown(
      [
        () => bloodFrontendDispose ?? bloodFrontendToDispose?.dispose(),
        () => ingressDispose ?? hostServicesToClose?.dispose(adoptionToDispose),
        () => closeDesktopBackend(deps.shellState, deps.backendHost, APP_QUIT_CLEANUP_TIMEOUT_MS),
      ],
      "Main shutdown did not complete cleanly.",
    ).catch((error) => {
      captureMainException(error, { "poracode.feature_area": "main-shutdown" });
    });
    void raceWithTimeout(cleanup, APP_QUIT_CLEANUP_TIMEOUT_MS).then(finishQuit, finishQuit);
  });
}
