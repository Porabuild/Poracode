// Main-side device-only IPC for standalone attach mode.
//
// Attached Electron owns native device/window functions; the headless owner
// owns backend processes, authoritative SQLite/settings/keys and server
// procedures. This module registers the explicit attach allowlist (real
// implementations only) plus the quick-composer/renderer-reload window
// channels, and loud-rejects everything else. It never acquires the owner
// lease, never forks a backend host, never runs migration or secret-key init,
// and never opens SQLite: attach startup stays backend-free by construction.
//
// `getSharedSettings` is intentionally not served here: settings are
// server-authoritative and sync over the existing remote owner pull/push path.
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, type WebContents } from "electron";
import type { PoracodeChannel } from "@/shared/channel";
import type { PoracodeDiagnosticTags } from "@/shared/diagnostics/sentryPrivacy";
import {
  IPC_EVENT_CHANNELS,
  IPC_WINDOW_CHANNELS,
  parseIpcProcedureArgs,
  quickComposerSubmissionSchema,
} from "@/shared/ipc";
import { isAttachDeviceProcedure } from "@/shared/ipc/attachProcedureAllowlist";
import { parseClientProcedureInvocation } from "@/shared/ipc/invocation";
import type { KeybindingsFile } from "@/shared/keybindings";
import { readKeybindingsFile } from "../keybindingsFile";
import { applyKeybindingsWrite } from "../keybindingsApply";
import { showAndFocusWindow } from "../window/showAndFocusWindow";
import { notifyRendererStartupReady } from "../window/deferredDevTools";
import { requestTrackedRendererReload } from "../window/windowHardening";
import { registerSideChatWindowIpc, isSideChatWindow } from "../window/sideChatWindows";
import { registerThreadWindowIpc, isThreadWindow } from "../window/threadWindows";
import { registerWindowDragIpc } from "../window/windowDrag";
import type { SideChatBootstrap } from "@/shared/ipc/sideChat";
import type { ThreadWindowBootstrap, ThreadWindowNavigation } from "@/shared/ipc/threadWindow";
import type { QuickComposerLifecycle } from "../window/quickComposerLifecycle";
import { createAutoUpdaterController, type AutoUpdaterController } from "../updates/autoUpdater";
import { probeTlsCertificateFingerprint } from "@/shared/host/remote/certFingerprintProbe";

export interface StandaloneAttachIpcDeps {
  createSideChatWindow?: (bootstrap: SideChatBootstrap) => BrowserWindow;
  createThreadWindow?: (bootstrap: ThreadWindowBootstrap) => BrowserWindow;
  /** Queues a thread returned from its own window until the main renderer is ready. */
  showThreadInMain?: (threadId: string, navigation?: ThreadWindowNavigation) => void;
  /** Delivers the queued thread; called on every main renderer ready ping. */
  flushMainThreadOpen?: () => void;
  getMainWindow(): BrowserWindow | null;
  getQuickComposerWindow(): BrowserWindow | null;
  /** Owned profile namespace from the attach payload; device keybindings live here. */
  profileNamespace: string;
  channel: PoracodeChannel;
  isDev: boolean;
  reportError(error: unknown, tags?: PoracodeDiagnosticTags): void;
  markQuitting(): void;
  /** True once the app quits; thread windows closed by the quit stay closed. */
  isQuitting?: () => boolean;
  /**
   * Shared quick-composer device lifecycle (pending submit flush, graceful
   * dismiss, picker focus). Constructed by the attach startup with the
   * ephemeral shell state, so submit/dismiss behave exactly like managed.
   */
  quickComposer: QuickComposerLifecycle;
  /** Re-applies the device shortcut registration after keybinding changes. */
  onKeybindingsChanged?(file: KeybindingsFile): void;
  /** Truthful global-shortcut suspension while the renderer captures keys. */
  setShortcutsSuspended?(suspended: boolean): void;
}

/** Sender must be the attach main window or the quick-composer window. */
function attachSenderWindow(
  sender: WebContents,
  deps: StandaloneAttachIpcDeps,
): BrowserWindow | null {
  const window = BrowserWindow.fromWebContents(sender);
  if (!window || window.isDestroyed()) return null;
  const mainWindow = deps.getMainWindow();
  const quickComposerWindow = deps.getQuickComposerWindow();
  if (
    window !== mainWindow &&
    window !== quickComposerWindow &&
    !isSideChatWindow(window) &&
    !isThreadWindow(window)
  )
    return null;
  return window;
}

/**
 * Register the attach-mode `clientProcedureInvoke` handler (device allowlist
 * only) and the attach window channels. Call once from
 * `startStandaloneAttachMode` before the main window is created. Returns the
 * attach auto-update controller (real updater, renderer notifications only).
 */
export function registerStandaloneAttachIpc(deps: StandaloneAttachIpcDeps): AutoUpdaterController {
  registerSideChatWindowIpc({
    getMainWindow: deps.getMainWindow,
    statePath: join(deps.profileNamespace, "side-chat-ownership.json"),
    createWindow: (bootstrap) => {
      if (!deps.createSideChatWindow) throw new Error("Side chat windows are unavailable");
      return deps.createSideChatWindow(bootstrap);
    },
  });
  registerThreadWindowIpc({
    getMainWindow: deps.getMainWindow,
    createWindow: (bootstrap) => {
      if (!deps.createThreadWindow) throw new Error("Thread windows are unavailable");
      return deps.createThreadWindow(bootstrap);
    },
    showThreadInMain: (threadId, navigation) => deps.showThreadInMain?.(threadId, navigation),
    isQuitting: () => deps.isQuitting?.() ?? false,
  });
  const autoUpdater = createAutoUpdaterController(
    (status) => {
      deps.getMainWindow()?.webContents.send(IPC_EVENT_CHANNELS.updateStatus, status);
    },
    deps.channel,
    deps.isDev,
    deps.reportError,
    () => deps.markQuitting(),
  );
  autoUpdater.initialize();

  const keybindingsPath = join(deps.profileNamespace, "keybindings.json");

  ipcMain.handle(IPC_WINDOW_CHANNELS.clientProcedureInvoke, (event, request: unknown) => {
    if (!attachSenderWindow(event.sender, deps)) {
      throw new Error("Unknown client procedure sender.");
    }
    // Hop 17 checked exchange: the renderer-supplied envelope declares the hop
    // version, asserted BEFORE any shape parse or device effect (see
    // `shared/ipc/invocation.ts`). The device allowlist still applies after
    // admission — version 17 admits nothing beyond the attach surface.
    const { name, args } = parseClientProcedureInvocation(request);
    if (!isAttachDeviceProcedure(name)) {
      throw new Error(`Client procedure '${name}' is not available in standalone attach.`);
    }
    switch (name) {
      case "getKeybindings":
        return readKeybindingsFile(keybindingsPath);
      case "setKeybindings": {
        // Managed parity via the shared write-with-rollback helper: un-
        // suspend capture, re-apply the device shortcuts, then persist; on
        // write failure roll the shortcuts back to the file still on disk.
        const file = parseIpcProcedureArgs("setKeybindings", args);
        deps.setShortcutsSuspended?.(false);
        return applyKeybindingsWrite({
          path: keybindingsPath,
          file,
          ...(deps.onKeybindingsChanged ? { onKeybindingsChanged: deps.onKeybindingsChanged } : {}),
        });
      }
      case "setGlobalShortcutsSuspended":
        deps.setShortcutsSuspended?.(
          parseIpcProcedureArgs("setGlobalShortcutsSuspended", args).suspended,
        );
        return;
      case "focusWindow": {
        const mainWindow = deps.getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) showAndFocusWindow(mainWindow);
        return;
      }
      case "showEmojiPanel":
        if (app.isEmojiPanelSupported()) app.showEmojiPanel();
        return;
      case "getUpdateStatus":
        return autoUpdater.getStatus();
      // Real updater actions on the same controller managed uses: check and
      // download resolve (the controller owns status/error reporting), and
      // install keeps its quit semantics via beforeInstall -> markQuitting.
      // No update is ever installed by tests: delegation is observed through
      // the controller, never by running an installer.
      case "checkForUpdate":
        return autoUpdater.checkForUpdate();
      case "startUpdateDownload":
        return autoUpdater.startUpdateDownload();
      case "installUpdate":
        return autoUpdater.installUpdate();
      case "probeTlsCertificateFingerprint":
        return probeTlsCertificateFingerprint(
          parseIpcProcedureArgs("probeTlsCertificateFingerprint", args).url,
        );
      default:
        // Unreachable: the allowlist check above already rejected anything
        // else, but kept as a throw so a future list/desync can never fall
        // through to an undefined reply.
        throw new Error(`Client procedure '${name}' is not available in standalone attach.`);
    }
  });

  // Quick-composer device lifecycle: the shared state machine owns
  // open/ready/submit/pending-flush/dismiss/picker-focus with managed parity,
  // while the main window's ready ping resolves instead of crash-looping the
  // boot. Sender checks stay here; transitions live in the lifecycle.
  ipcMain.handle(IPC_WINDOW_CHANNELS.quickComposerMainReady, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const mainWindow = deps.getMainWindow();
    if (!window || window !== mainWindow || window.isDestroyed()) return;
    notifyRendererStartupReady(window.webContents);
    deps.quickComposer.handleMainReady();
    deps.flushMainThreadOpen?.();
  });
  ipcMain.handle(IPC_WINDOW_CHANNELS.quickComposerSubmit, (event, payload: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const overlay = deps.getQuickComposerWindow();
    if (!window || !overlay || window !== overlay || window.isDestroyed()) return;
    deps.quickComposer.handleSubmit(overlay, quickComposerSubmissionSchema.parse(payload));
  });
  ipcMain.handle(IPC_WINDOW_CHANNELS.quickComposerDismiss, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const overlay = deps.getQuickComposerWindow();
    if (!window || !overlay || window !== overlay || window.isDestroyed()) return;
    deps.quickComposer.finishDismiss(overlay);
  });
  ipcMain.handle(IPC_WINDOW_CHANNELS.quickComposerPickFiles, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const overlay = deps.getQuickComposerWindow();
    if (!window || !overlay || window !== overlay || window.isDestroyed()) return null;
    return deps.quickComposer.handlePickFiles(overlay);
  });
  // Crash-screen recovery: the reload button must work instead of re-rejecting
  // into the crash loop.
  ipcMain.handle(IPC_WINDOW_CHANNELS.rendererReload, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) requestTrackedRendererReload(window);
  });
  registerWindowDragIpc(ipcMain);

  return autoUpdater;
}
