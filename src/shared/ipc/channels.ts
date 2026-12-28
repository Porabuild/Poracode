import { createChannel } from "./core";

export const PORACODE_WINDOW_KINDS = [
  "main",
  "browserExtract",
  "quickComposer",
  "sideChat",
  "thread",
] as const;
export type PoracodeWindowKind = (typeof PORACODE_WINDOW_KINDS)[number];

export const IPC_EVENT_CHANNELS = {
  sideChatWindowsChanged: createChannel("sideChatWindowsChanged"),
  threadWindowsChanged: createChannel("threadWindowsChanged"),
  updateStatus: createChannel("updateStatus"),
  browserEvent: createChannel("browserEvent"),
  remoteThreadCommand: createChannel("remoteThreadCommand"),
  appThreadTransfer: createChannel("appThreadTransfer"),
  appMemorySync: createChannel("appMemorySync"),
  appCrossHostThreadRead: createChannel("appCrossHostThreadRead"),
  appExperiment: createChannel("appExperiment"),
  appProviderLogin: createChannel("appProviderLogin"),
  remoteAccessPairingChanged: createChannel("remoteAccessPairingChanged"),
  sharedSettingsChanged: createChannel("sharedSettingsChanged"),
  gitStateChanged: createChannel("gitStateChanged"),
  userNotification: createChannel("userNotification"),
  prWatchMerged: createChannel("prWatchMerged"),
  prWatchStatus: createChannel("prWatchStatus"),
  threadOpenRequested: createChannel("threadOpenRequested"),
  quickComposerSubmit: createChannel("quickComposerSubmit"),
  quickComposerDismissRequested: createChannel("quickComposerDismissRequested"),
  quickComposerShown: createChannel("quickComposerShown"),
  /**
   * Backend reset (V5 2.5; A2): a new backend child restarts the loopback
   * sequence spaces, so renderer windows drop their dedupe cursors and rebuild
   * subscribed state. The removed desktop-IPC bulk relay's gap channel
   * (`backendSupervisorEventGap`) went with the relay.
   */
  backendSupervisorReset: createChannel("backendSupervisorReset"),
} as const;

export const IPC_WINDOW_CHANNELS = {
  sideChatOpen: createChannel("sideChatOpen"),
  sideChatPanelOpen: createChannel("sideChatPanelOpen"),
  sideChatAttach: createChannel("sideChatAttach"),
  sideChatPanelClose: createChannel("sideChatPanelClose"),
  sideChatInfo: createChannel("sideChatInfo"),
  sideChatBindThread: createChannel("sideChatBindThread"),
  sideChatThreadIds: createChannel("sideChatThreadIds"),
  sideChatReleased: createChannel("sideChatReleased"),
  threadWindowOpen: createChannel("threadWindowOpen"),
  threadWindowClose: createChannel("threadWindowClose"),
  threadWindowNavigate: createChannel("threadWindowNavigate"),
  threadWindowInfo: createChannel("threadWindowInfo"),
  threadWindowIds: createChannel("threadWindowIds"),
  clientProcedureInvoke: createChannel("clientProcedureInvoke"),
  /** Off-main remote HTTP bridge admission (window-scoped native channel). */
  remoteHttpBridgeOpen: createChannel("remoteHttpBridgeOpen"),
  /** Main-side cancel fallback before a renderer's request port attaches. */
  remoteHttpBridgeCancel: createChannel("remoteHttpBridgeCancel"),
  /** Per-request port delivery; only `WebContents.postMessage` can transfer it. */
  remoteHttpBridgePort: createChannel("remoteHttpBridgePort"),
  /**
   * Standalone-attach bootstrap (additive, process-lifetime): main resolves
   * to the authenticated owner endpoint + fresh pairing URL, or null on the
   * managed-local path. Same-build only; never persisted.
   */
  standaloneAttachInfo: createChannel("standaloneAttachInfo"),
  /** Per-launch capability token authorizing streaming `poracode-local://` draft imports. */
  clientDraftImportToken: createChannel("clientDraftImportToken"),
  quickComposerSubmit: createChannel("quickComposerWindowSubmit"),
  quickComposerDismiss: createChannel("quickComposerWindowDismiss"),
  quickComposerPickFiles: createChannel("quickComposerWindowPickFiles"),
  quickComposerMainReady: createChannel("quickComposerMainReady"),
  rendererReload: createChannel("rendererReload"),
  windowDragStart: createChannel("windowDragStart"),
  windowDragMove: createChannel("windowDragMove"),
  windowDragEnd: createChannel("windowDragEnd"),
} as const;
