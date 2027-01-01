import { mkdir } from "node:fs/promises";
import { closeLocalPort, listLocalPorts } from "@/shared/host/localPorts";
import {
  app,
  clipboard,
  ClipboardItem,
  dialog,
  nativeImage,
  shell,
  type BrowserWindow,
  type WebContents,
} from "electron";
import type { BrowserPanelManager } from "../browser";
import { openMicrophoneSettings } from "../browser/permissions";
import {
  readLocalImageFile,
  readClientDraftFile,
  resolveProjectFsPath,
  saveClipboardImageFile,
  saveHandoffContextFile,
  writeImageFile,
} from "../attachments/localFiles";
import { createProjectDirectory } from "../projectDirectory";
import { detectProjectIconFile, listProjectIconFiles } from "../projectIconDetect";
import { showOsNotification } from "../osNotifications";
import { showAndFocusWindow } from "../window/showAndFocusWindow";
import { DEFAULT_WINDOW_CHROME_HEIGHT } from "../window/windowChromeHeight";
import { readKeybindingsFile } from "../keybindingsFile";
import { applyKeybindingsWrite } from "../keybindingsApply";
import type { KeybindingsFile } from "@/shared/keybindings";
import type { AutoUpdaterController } from "../updates/autoUpdater";
import {
  defineMainLocalIpcHandlers,
  type IpcProcedurePayload,
  type IpcProcedureResult,
  type MainLocalIpcHandlerMap,
  type WindowChromePayload,
  type WindowChromeResult,
} from "@/shared/ipc";
import type {
  BackendDatabaseCaller,
  BackendDatabaseProcedureName,
  BackendServiceCaller,
} from "@/shared/backendHostProtocol";
import { supportsNativeWindowMaterial, syncNativeThemeForMaterial } from "../window/windowMaterial";
import type { CheckpointRevertResult } from "@/shared/contracts";
import type { PoracodePaths } from "@/shared/poracodePaths";
import { UsageLoginManager } from "../usageLogin/UsageLoginManager";
import { homeScopeLocation } from "@/shared/homeScopeLocation";
import { probeTlsCertificateFingerprint } from "@/shared/host/remote/certFingerprintProbe";
import { installManagedLoopbackCertificatePin } from "../remote/managedLoopbackCertificatePin";
import { consumeManagedLoopbackBootstrap } from "../backend/managedLoopbackBootstrapPrewarm";
import { setManagedMcpAppSandboxEndpoint } from "../window/windowHardening";
import type { LockedComputerUseController } from "../computer-use/lockedUseAdmin";
import {
  UNSUPPORTED_LOCKED_COMPUTER_USE_STATUS,
  type LockedComputerUseActionResult,
} from "@/shared/contracts/lockedComputerUse";
import {
  mergeBloodFrontendRuntime,
  type BloodFrontendRuntimeStatus,
} from "@/shared/experimentalRuntime";

interface CreateLocalIpcHandlersOptions {
  getMainWindow(): BrowserWindow | null;
  getBrowserPanelManager(): BrowserPanelManager | null;
  requirePoracodePaths(): PoracodePaths;
  updatePowerSaveBlocker(): void;
  autoUpdater: AutoUpdaterController;
  /** Called with the keybindings just written, so consumers don't re-read the file. */
  onKeybindingsChanged?(file: KeybindingsFile): void;
  setGlobalShortcutsSuspended?(suspended: boolean): void;
  extractBrowserToWindow(): void;
  injectBrowserToMain(): void;
  /** Relaunch the app (exposed via the relaunchApp IPC). */
  requestRelaunch(): void;
  database: BackendDatabaseCaller;
  backendServices: BackendServiceCaller;
  /** WS2 stage 4: forwards the compound checkpoint revert to the backend host. */
  revertCheckpoint(input: {
    threadId: string;
    checkpointItemId: string;
    operationKey: string;
  }): Promise<CheckpointRevertResult>;
  /** V6 C.3: host-declared auto-update. Omitted means offered (managed tests). */
  hostOffersAutoUpdate?(): boolean;
  /** V6 C.3: host-declared OS notification surface. Omitted means offered. */
  hostOffersOsNotifications?(): boolean;
  /** Main-local Locked Computer Use administrator prompt controller; null when unavailable. */
  lockedComputerUse?(): LockedComputerUseController | null;
  /** Desktop-owned Blood Frontend runtime projection merged into shared settings reads. */
  frontendPreference?: import("../backend/desktopFrontendPreference").DesktopFrontendPreference;
  getBloodFrontendStatus?():
    | BloodFrontendRuntimeStatus
    | null
    | Promise<BloodFrontendRuntimeStatus | null>;
  /** Title bar height (px) passed to setTitleBarOverlay on Windows and Linux. */
  windowChromeHeight?: number;
}

const LOCKED_COMPUTER_USE_UNAVAILABLE: LockedComputerUseActionResult = {
  ok: false,
  error: "unsupported_platform",
  status: UNSUPPORTED_LOCKED_COMPUTER_USE_STATUS,
};

function requireBrowserPanel(getter: () => BrowserPanelManager | null): BrowserPanelManager {
  const mgr = getter();
  if (!mgr) {
    throw new Error("Browser panel manager is not initialized.");
  }
  return mgr;
}

let usageLoginManager: UsageLoginManager | null = null;
function getUsageLoginManager(
  requirePaths: () => PoracodePaths,
  getBrowserPanel: () => BrowserPanelManager | null,
): UsageLoginManager {
  usageLoginManager ??= new UsageLoginManager(requirePaths(), getBrowserPanel);
  return usageLoginManager;
}

function roundRect(rect: { x: number; y: number; width: number; height: number }) {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function assertSafeExternalUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid external URL");
  }

  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`External URL protocol is not allowed: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** The composer "attach files" picker, shared by the main window and the quick composer. */
export async function showAddFilesDialog(
  parent: BrowserWindow,
  payload?: { title?: string; filters?: Electron.FileFilter[]; defaultPath?: string },
): Promise<string[] | null> {
  const result = await dialog.showOpenDialog(parent, {
    properties: ["openFile", "multiSelections"],
    title: payload?.title ?? "Add files or photos",
    filters: payload?.filters ?? [{ name: "All Files", extensions: ["*"] }],
    ...(payload?.defaultPath ? { defaultPath: payload.defaultPath } : {}),
  });
  return result.canceled ? null : result.filePaths;
}

export function createLocalIpcHandlers(
  options: CreateLocalIpcHandlersOptions,
): MainLocalIpcHandlerMap {
  const callService = options.backendServices.callService.bind(options.backendServices);
  const callDatabase = <Name extends BackendDatabaseProcedureName>(
    name: Name,
    payload: IpcProcedurePayload<Name>,
  ): Promise<IpcProcedureResult<Name>> | IpcProcedureResult<Name> => {
    return options.database.callDatabase(name, payload);
  };
  return defineMainLocalIpcHandlers({
    pickFolder: async (defaultPath) => {
      const result = await dialog.showOpenDialog(options.getMainWindow()!, {
        properties: ["openDirectory"],
        title: "Add Project",
        ...(defaultPath ? { defaultPath } : {}),
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    pickFiles: (payload) =>
      showAddFilesDialog(options.getMainWindow()!, {
        ...(payload?.title ? { title: payload.title } : {}),
        ...(payload?.filters ? { filters: payload.filters } : {}),
        ...(payload?.defaultPath ? { defaultPath: payload.defaultPath } : {}),
      }),
    detectProjectIcon: ({ projectLocation }) => detectProjectIconFile(projectLocation),
    listProjectIconFiles: ({ projectLocation }) => listProjectIconFiles(projectLocation),
    saveClipboardImage: async (payload) =>
      saveClipboardImageFile(options.requirePoracodePaths(), payload),
    saveHandoffContext: async (payload) =>
      saveHandoffContextFile(options.requirePoracodePaths(), payload),
    saveImageFile: async ({ data, suggestedName }) => {
      const win = options.getMainWindow();
      const result = await dialog.showSaveDialog(win!, {
        title: "Save image",
        defaultPath: suggestedName,
        filters: [
          { name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"] },
        ],
      });
      if (result.canceled || !result.filePath) return null;
      await writeImageFile(result.filePath, data);
      return result.filePath;
    },
    copyImageToClipboard: async ({ data }) => {
      // `nativeImage.createFromBuffer` only decodes PNG/JPEG; the renderer
      // converts other formats to PNG first. Report whether anything landed on
      // the clipboard so the UI doesn't claim success on an empty image.
      const image = nativeImage.createFromBuffer(Buffer.from(data));
      if (image.isEmpty()) return false;
      await clipboard.write([
        new ClipboardItem({ "image/png": new Blob([Uint8Array.from(image.toPNG())]) }),
      ]);
      return true;
    },
    readLocalImageFile: async ({ url }) => readLocalImageFile(url),
    readClientDraftFile: ({ url }) => readClientDraftFile(url),
    createProjectDirectory: (payload) => createProjectDirectory(payload),
    openExternal: async (url) => {
      const safeUrl = assertSafeExternalUrl(url);
      const browserPanel = options.getBrowserPanelManager();
      if (browserPanel && (await browserPanel.openLink(safeUrl))) {
        return;
      }
      await shell.openExternal(safeUrl);
    },
    openExternalNative: async (url) => {
      await shell.openExternal(assertSafeExternalUrl(url));
    },
    openMicrophoneSettings: () => openMicrophoneSettings(),
    showEmojiPanel: () => {
      if (app.isEmojiPanelSupported()) app.showEmojiPanel();
    },
    focusWindow: () => {
      const win = options.getMainWindow();
      if (!win || win.isDestroyed()) return;
      showAndFocusWindow(win);
    },
    showNotification: (payload) => {
      if (options.hostOffersOsNotifications?.() === false) return false;
      return showOsNotification(payload, options.getMainWindow);
    },
    relaunchApp: () => {
      options.requestRelaunch();
    },
    getHomeScopeLocation: () => homeScopeLocation(),
    listLocalPorts: () => listLocalPorts(),
    closeLocalPort: (payload) => closeLocalPort(payload),
    getKeybindings: () => readKeybindingsFile(options.requirePoracodePaths().keybindingsPath),
    setKeybindings: (file) => {
      const path = options.requirePoracodePaths().keybindingsPath;
      options.setGlobalShortcutsSuspended?.(false);
      return applyKeybindingsWrite({
        path,
        file,
        ...(options.onKeybindingsChanged
          ? { onKeybindingsChanged: options.onKeybindingsChanged }
          : {}),
      });
    },
    setGlobalShortcutsSuspended: (payload) =>
      options.setGlobalShortcutsSuspended?.(payload.suspended),
    getRemoteAccessPairing: () => callService("getRemoteAccessPairing", {}),
    getManagedLoopbackBootstrap: async (_payload, sender?: WebContents) => {
      const request = () => callService("getManagedLoopbackBootstrap", {});
      const bootstrap = sender
        ? await consumeManagedLoopbackBootstrap(sender, request)
        : await request();
      // Main-native TLS authority: install the exact loopback origin/leaf pin
      // from the authenticated backend bootstrap before the renderer attaches.
      // A null answer (server not serving/disposed) clears any previous pin.
      if (sender) {
        installManagedLoopbackCertificatePin(sender.session, bootstrap);
        setManagedMcpAppSandboxEndpoint(sender, bootstrap?.endpoint ?? null);
      }
      return bootstrap;
    },
    probeTlsCertificateFingerprint: (payload) => probeTlsCertificateFingerprint(payload.url),
    refreshRemoteAccessPairing: (payload) =>
      callService("refreshRemoteAccessPairing", payload?.preset ? { preset: payload.preset } : {}),
    setRemoteAccessEnabled: (payload) => callService("setRemoteAccessEnabled", payload),
    setRemoteAccessLanEnabled: (payload) => callService("setRemoteAccessLanEnabled", payload),
    sshDiscoverHosts: () => callService("sshDiscoverHosts", {}),
    sshConnect: (payload) => callService("sshConnect", payload),
    sshDisconnect: (payload) => callService("sshDisconnect", payload),
    getRemoteAccessTailscaleStatus: () => callService("getRemoteAccessTailscaleStatus", {}),
    setRemoteAccessTailscaleHttps: (payload) =>
      callService("setRemoteAccessTailscaleHttps", payload),
    startTailscale: () => callService("startTailscale", {}),
    // Main-local only: the administrator prompt appears on this Mac, and only
    // this desktop's own window can reach these handlers.
    getLockedComputerUseStatus: async () =>
      (await options.lockedComputerUse?.()?.status()) ?? UNSUPPORTED_LOCKED_COMPUTER_USE_STATUS,
    installLockedComputerUse: async () =>
      (await options.lockedComputerUse?.()?.install()) ?? LOCKED_COMPUTER_USE_UNAVAILABLE,
    uninstallLockedComputerUse: async () =>
      (await options.lockedComputerUse?.()?.uninstall()) ?? LOCKED_COMPUTER_USE_UNAVAILABLE,
    setRemoteAccessAdvertisedUrl: (payload) => callService("setRemoteAccessAdvertisedUrl", payload),
    revokeRemoteAccessSession: (payload) => callService("revokeRemoteAccessSession", payload),
    revealProjectEntry: async (payload) => {
      shell.showItemInFolder(resolveProjectFsPath(payload));
    },
    openPluginsFolder: async () => {
      // Created on demand so the folder is always there to drop a package into,
      // even on a fresh install that has never loaded a user plugin.
      const pluginsDir = options.requirePoracodePaths().pluginsDir;
      await mkdir(pluginsDir, { recursive: true });
      await shell.openPath(pluginsDir);
    },
    publishRemoteGitSummaries: (payload) => {
      return callService("publishRemoteGitSummaries", payload);
    },
    getSharedSettings: async () => {
      const settings = await callService("getSharedSettings", {});
      const frontendStatus = await options.getBloodFrontendStatus?.();
      const experimentalRuntime = mergeBloodFrontendRuntime(
        settings.experimentalRuntime,
        frontendStatus,
      );
      return {
        ...settings,
        ...(experimentalRuntime ? { experimentalRuntime } : {}),
        ...(options.frontendPreference
          ? { bloodFrontend: options.frontendPreference.enabled }
          : {}),
      };
    },
    setSharedSettings: (settings) => callService("setSharedSettings", settings),
    settingsTransactionMutate: async (payload) => {
      if (
        options.frontendPreference &&
        payload.edits.some(
          (edit) => edit.subject.kind === "field" && edit.subject.field === "bloodFrontend",
        )
      ) {
        if ((await options.getBloodFrontendStatus?.())?.frontendEnvironmentOverride)
          throw new Error("Desktop frontend selection is controlled by the environment.");
        return options.frontendPreference.mutate(
          payload,
          await callService("settingsTransactionSnapshot", {}),
        );
      }
      return callService("settingsTransactionMutate", payload);
    },
    settingsTransactionSnapshot: async () => {
      const snapshot = await callService("settingsTransactionSnapshot", {});
      return options.frontendPreference?.project(snapshot) ?? snapshot;
    },
    setAgentSecretSetting: (payload) => callService("setAgentSecretSetting", payload),
    removeCrossagentRoutingOverride: (payload) =>
      callService("removeCrossagentRoutingOverride", payload),
    removeCrossagentMemoryEntry: (payload) => callService("removeCrossagentMemoryEntry", payload),
    updateCrossagentMemoryEntryTags: (payload) =>
      callService("updateCrossagentMemoryEntryTags", payload),
    setProfileEnvironment: (payload) => callService("setProfileEnvironment", payload),
    createProfile: (payload) => callService("createProfile", payload),
    setWindowChrome: async (payload: WindowChromePayload): Promise<WindowChromeResult> => {
      const nativeCapable = supportsNativeWindowMaterial();
      const mainWindow = options.getMainWindow();
      if (!mainWindow) {
        return { nativeCapable };
      }
      if (process.platform === "win32" || process.platform === "linux") {
        mainWindow.setTitleBarOverlay({
          color: payload.backgroundColor,
          symbolColor: payload.symbolColor,
          height: options.windowChromeHeight ?? DEFAULT_WINDOW_CHROME_HEIGHT,
        });
      }
      // Toggle the native translucency material live. macOS vibrancy is created
      // with the window and revealed/hidden purely via CSS, so there is nothing
      // to switch here. Windows acrylic is toggled at runtime (no relaunch).
      const wantsMaterial = payload.materialEnabled === true && nativeCapable;
      if (process.platform === "win32") {
        mainWindow.setBackgroundMaterial(wantsMaterial ? "acrylic" : "none");
        mainWindow.setBackgroundColor(
          wantsMaterial ? "#00000000" : payload.appearance === "dark" ? "#070709" : "#f1f1f4",
        );
      }
      if (wantsMaterial && payload.appearance) {
        syncNativeThemeForMaterial(payload.appearance);
      }
      return { nativeCapable };
    },
    dbGetProjects: (payload) => callDatabase("dbGetProjects", payload),
    dbGetThreads: (payload) => callDatabase("dbGetThreads", payload),
    dbGetThreadsPage: (payload) => callDatabase("dbGetThreadsPage", payload),
    dbGetState: (payload) => callDatabase("dbGetState", payload),
    dbSetState: (payload) => callDatabase("dbSetState", payload),
    dbUpsertProject: async (project) => {
      await callDatabase("dbUpsertProject", project);
    },
    dbUpsertThread: async (thread) => {
      await callDatabase("dbUpsertThread", thread);
    },
    dbDeleteThread: (payload) => callDatabase("dbDeleteThread", payload),
    // No local attachment rm here: the backend composition's reclaimer owns
    // the attachments root and reclaims the deleted thread's directory from
    // the committed DB seam, for every delete origin.
    dbDeleteProject: async (payload) => {
      await callDatabase("dbDeleteProject", payload);
    },
    dbSyncAll: async (payload) => {
      await callDatabase("dbSyncAll", payload);
    },
    dbSyncChanges: async (payload) => {
      await callDatabase("dbSyncChanges", payload);
    },
    dbGetThreadRuntimeItems: (payload) => callDatabase("dbGetThreadRuntimeItems", payload),
    dbGetThreadRuntimeItemsPage: (payload) => callDatabase("dbGetThreadRuntimeItemsPage", payload),
    dbGetLatestThreadGoalItem: (payload) => callDatabase("dbGetLatestThreadGoalItem", payload),
    dbGetThreadPromptIndex: (payload) => callDatabase("dbGetThreadPromptIndex", payload),
    dbTruncateThreadRuntimeAfter: (payload) =>
      callDatabase("dbTruncateThreadRuntimeAfter", payload),
    revertCheckpoint: (payload) => options.revertCheckpoint(payload),
    dbReplaceThreadRuntimeItems: (payload) => callDatabase("dbReplaceThreadRuntimeItems", payload),
    dbGetThreadCompletedTurns: (payload) => callDatabase("dbGetThreadCompletedTurns", payload),
    dbReplaceThreadCompletedTurns: (payload) =>
      callDatabase("dbReplaceThreadCompletedTurns", payload),
    dbReplaceThreadRuntimeSnapshot: (payload) =>
      callDatabase("dbReplaceThreadRuntimeSnapshot", payload),
    dbGetThreadContextUsage: (payload) => callDatabase("dbGetThreadContextUsage", payload),
    dbGetThreadTokenUsage: (payload) => callDatabase("dbGetThreadTokenUsage", payload),
    dbGetProjectNotes: (payload) => callDatabase("dbGetProjectNotes", payload),
    dbSetProjectNotes: (payload) => callDatabase("dbSetProjectNotes", payload),
    memoryCommand: (payload) => callDatabase("memoryCommand", payload),
    getAutomationsSnapshot: (payload) => callService("getAutomationsSnapshot", payload),
    getScheduleRunInbox: (payload) => callService("getScheduleRunInbox", payload),
    updateScheduleRunState: (payload) => callService("updateScheduleRunState", payload),
    cancelScheduleRun: (payload) => callService("cancelScheduleRun", payload),
    getSchedules: () => callService("getSchedules", {}),
    createSchedule: (task) => callService("createSchedule", task),
    updateSchedule: (payload) => callService("updateSchedule", payload),
    deleteSchedule: (payload) => callService("deleteSchedule", payload),
    runScheduleNow: (payload) => callService("runScheduleNow", payload),
    getScheduleRuns: (payload) => callDatabase("getScheduleRuns", payload),
    getPrWatch: (payload) => callService("getPrWatch", payload),
    checkPrWatch: (payload) => callService("checkPrWatch", payload),
    upsertPrWatch: (watch) => callService("upsertPrWatch", watch),
    upsertForgePrWatch: (watch) => callService("upsertForgePrWatch", watch),
    deletePrWatch: (payload) => callService("deletePrWatch", payload),
    syncPrWatchAgent: (agent) => callService("syncPrWatchAgent", agent),
    getUpdateStatus: () =>
      options.hostOffersAutoUpdate?.() === false ? null : options.autoUpdater.getStatus(),
    checkForUpdate: () => {
      if (options.hostOffersAutoUpdate?.() === false) return Promise.resolve();
      return options.autoUpdater.checkForUpdate();
    },
    startUpdateDownload: () => {
      if (options.hostOffersAutoUpdate?.() === false) return Promise.resolve();
      return options.autoUpdater.startUpdateDownload();
    },
    installUpdate: () => {
      if (options.hostOffersAutoUpdate?.() === false) return;
      options.autoUpdater.installUpdate();
    },
    browserGetState: () => requireBrowserPanel(options.getBrowserPanelManager).snapshotForHost(),
    browserCreateTab: (payload) =>
      requireBrowserPanel(options.getBrowserPanelManager).createTab({
        ...(payload.url !== undefined ? { url: payload.url } : {}),
        ...(payload.activate !== undefined ? { activate: payload.activate } : {}),
        ...(payload.reveal !== undefined ? { reveal: payload.reveal } : {}),
        ...(payload.ifEmpty !== undefined ? { ifEmpty: payload.ifEmpty } : {}),
      }),
    browserPreviewClientPdf: ({ data }) =>
      requireBrowserPanel(options.getBrowserPanelManager).previewClientPdf(data),
    browserOpenInternalPage: ({ page }) =>
      requireBrowserPanel(options.getBrowserPanelManager).openInternalPage(page),
    browserCloseTab: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).closeTab(tabId),
    browserActivateTab: ({ tabId }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setActiveTab(tabId);
    },
    browserMoveTab: ({ tabId, targetTabId, position }) => {
      requireBrowserPanel(options.getBrowserPanelManager).moveTab(tabId, targetTabId, position);
    },
    browserSetGroupCollapsed: ({ groupId, collapsed }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setGroupCollapsed(groupId, collapsed);
    },
    browserUngroupGroup: ({ groupId }) => {
      requireBrowserPanel(options.getBrowserPanelManager).ungroupGroup(groupId);
    },
    browserCloseGroup: ({ groupId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).closeGroup(groupId),
    browserNewTabInGroup: async ({ groupId }) => {
      await requireBrowserPanel(options.getBrowserPanelManager).newTabInGroup(groupId);
    },
    browserRenameGroup: ({ groupId, title }) => {
      requireBrowserPanel(options.getBrowserPanelManager).renameGroup(groupId, title);
    },
    browserSetGroupColor: ({ groupId, color }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setGroupColor(groupId, color);
    },
    browserNavigate: ({ tabId, url }) =>
      requireBrowserPanel(options.getBrowserPanelManager).navigate(tabId, url),
    browserBack: ({ tabId }) => requireBrowserPanel(options.getBrowserPanelManager).back(tabId),
    browserForward: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).forward(tabId),
    browserReload: ({ tabId }) => requireBrowserPanel(options.getBrowserPanelManager).reload(tabId),
    browserHardReload: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).hardReload(tabId),
    browserToggleDevTools: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).toggleDevTools(tabId),
    browserFindInPage: ({ tabId, text, forward, findNext, matchCase }) => {
      requireBrowserPanel(options.getBrowserPanelManager).findInPage(tabId, text, {
        forward,
        findNext,
        matchCase,
      });
    },
    browserStopFindInPage: ({ tabId, action }) => {
      requireBrowserPanel(options.getBrowserPanelManager).stopFindInPage(tabId, action);
    },
    browserPrint: ({ tabId }) => requireBrowserPanel(options.getBrowserPanelManager).print(tabId),
    browserSetZoomFactor: ({ tabId, zoomFactor }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setZoomFactor(tabId, zoomFactor);
    },
    browserSetDeviceEmulation: ({ tabId, emulation }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setDeviceEmulation(tabId, emulation);
    },
    browserClearHistory: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).clearHistory(tabId),
    browserClearCookies: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).clearCookies(tabId),
    browserClearCache: ({ tabId }) =>
      requireBrowserPanel(options.getBrowserPanelManager).clearCache(tabId),
    browserCopyScreenshot: async ({ tabId }) => {
      const bytes = await requireBrowserPanel(options.getBrowserPanelManager).capturePng(tabId);
      if (bytes) {
        await clipboard.write([
          new ClipboardItem({ "image/png": new Blob([Uint8Array.from(bytes)]) }),
        ]);
      }
    },
    browserCapturePreview: async ({ tabId }) => {
      const bytes = await requireBrowserPanel(options.getBrowserPanelManager).capturePng(tabId);
      if (!bytes) return { dataUrl: null };
      return { dataUrl: `data:image/png;base64,${bytes.toString("base64")}` };
    },
    browserAttachWebContents: ({ tabId, webContentsId }) => {
      requireBrowserPanel(options.getBrowserPanelManager).attachWebContents(tabId, webContentsId);
    },
    browserStartPicker: (payload) =>
      requireBrowserPanel(options.getBrowserPanelManager).startPicker(payload),
    browserCancelPicker: () => {
      requireBrowserPanel(options.getBrowserPanelManager).cancelPicker();
    },
    browserSuggest: ({ query }) =>
      requireBrowserPanel(options.getBrowserPanelManager).suggest(query),
    browserAddBookmark: ({ url, title, faviconUrl }) => {
      requireBrowserPanel(options.getBrowserPanelManager).addBookmark({
        url,
        title,
        createdAt: Date.now(),
        ...(faviconUrl ? { faviconUrl } : {}),
      });
    },
    browserRemoveBookmark: ({ url }) => {
      requireBrowserPanel(options.getBrowserPanelManager).removeBookmark(url);
    },
    browserSetBookmarkBarVisible: ({ visible }) => {
      requireBrowserPanel(options.getBrowserPanelManager).setBookmarkBarVisible(visible);
    },
    browserRecentHistory: ({ limit }) =>
      requireBrowserPanel(options.getBrowserPanelManager).recentHistory(limit),
    browserGetDownloads: () => requireBrowserPanel(options.getBrowserPanelManager).getDownloads(),
    browserDownloadAction: ({ id, action }) =>
      requireBrowserPanel(options.getBrowserPanelManager).downloadAction(id, action),
    browserListCredentials: () =>
      requireBrowserPanel(options.getBrowserPanelManager).listCredentials(),
    browserGetCredentialPassword: ({ id }) => {
      const password = requireBrowserPanel(options.getBrowserPanelManager).getCredentialPassword(
        id,
      );
      if (password === null) throw new Error("Browser credential not found");
      return { password };
    },
    browserUpsertCredential: ({ id, origin, username, password }) =>
      requireBrowserPanel(options.getBrowserPanelManager).upsertCredential({
        ...(id !== undefined ? { id } : {}),
        origin,
        username,
        password,
      }),
    browserDeleteCredential: ({ id }) => {
      return requireBrowserPanel(options.getBrowserPanelManager).deleteCredential(id);
    },
    browserListImportSources: () =>
      requireBrowserPanel(options.getBrowserPanelManager).listImportSources(),
    browserImportData: (payload) =>
      requireBrowserPanel(options.getBrowserPanelManager).importBrowserData(payload),
    browserExtractToWindow: () => {
      options.extractBrowserToWindow();
    },
    browserInjectToMain: () => {
      options.injectBrowserToMain();
    },
    startUsageLogin: (payload) =>
      getUsageLoginManager(options.requirePoracodePaths, options.getBrowserPanelManager).startLogin(
        payload.providerId,
      ),
    cancelUsageLogin: (payload) => {
      getUsageLoginManager(
        options.requirePoracodePaths,
        options.getBrowserPanelManager,
      ).cancelLogin(payload.providerId);
    },
    clearUsageLogin: (payload) =>
      getUsageLoginManager(options.requirePoracodePaths, options.getBrowserPanelManager).clearLogin(
        payload.providerId,
      ),
    submitUsageApiKey: (payload) =>
      getUsageLoginManager(
        options.requirePoracodePaths,
        options.getBrowserPanelManager,
      ).submitApiKey(payload.providerId, payload.apiKey),
    resolveUsageLoginConfirmation: (payload) => {
      requireBrowserPanel(options.getBrowserPanelManager).resolveUsageLoginConfirmation(payload);
    },
    getUsageLoginState: () =>
      getUsageLoginManager(
        options.requirePoracodePaths,
        options.getBrowserPanelManager,
      ).getLoginState(),
    getProfileCoreStats: (req) => callService("getProfileCoreStats", req),
    getProfileTokenStats: (req) => callService("getProfileTokenStats", req),
    getProfileDevices: () => callService("getProfileDevices", {}),
    getProfileIdentity: () => callService("getProfileIdentity", {}),
    setProfileIdentity: (identity) => callService("setProfileIdentity", identity),
    copyShareImage: async (rect) => {
      const win = options.getMainWindow();
      if (!win) return;
      const image = await win.webContents.capturePage(roundRect(rect));
      if (!image.isEmpty()) {
        await clipboard.write([
          new ClipboardItem({ "image/png": new Blob([Uint8Array.from(image.toPNG())]) }),
        ]);
      }
    },
    appendUsageEvents: (payload) => callDatabase("appendUsageEvents", payload),
  });
}
