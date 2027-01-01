import { createClientPdfPreview } from "./clientPdfPreview";
import { randomUUID } from "node:crypto";
import { BrowserWindow, shell, type Session } from "electron";
import {
  IPC_EVENT_CHANNELS,
  type BrowserEvent,
  type BrowserRevealMode,
  type BrowserCredentialInfo,
  type BrowserDeviceEmulation,
  type BrowserDownloadInfo,
  type BrowserInternalPage,
  type BrowserImportResult,
  type BrowserImportSourceInfo,
  type BrowserPrintResult,
  type BrowserState,
  type BrowserStartPickerResult,
  type BrowserTabGroupInfo,
  type BrowserTabInfo,
} from "@/shared/ipc";
import type { UsageLoginConfirmationAction, UsageLoginDeviceCode } from "@/shared/contracts";
import type { PoracodePaths } from "@/shared/poracodePaths";
import type { BrowserLinkOpenTarget, BrowserLinkPresentationMode } from "@/shared/settings";
import type { ShellStateStore } from "../backend/BackendStateStore";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { saveClipboardImageFile } from "../attachments/localFiles";
import { BrowserLoginCaptureCoordinator } from "./BrowserLoginCaptureCoordinator";
import { BrowserCredentialStore } from "./BrowserCredentialStore";
import { BrowserDownloadManager } from "./BrowserDownloadManager";
import { BrowserTab, resolveWebContentsById, type BrowserTabSnapshot } from "./BrowserTab";
import { ChromiumImportService } from "./ChromiumImportService";
import { BrowserTabGroups } from "./BrowserTabGroups";
import { BrowserHistoryStore, fetchSearchSuggestions } from "./browserHistory";
import { BrowserBookmarkStore, type BrowserBookmark } from "./browserBookmarks";
import { PICKER_COMMIT_ORIGIN, onPickerCommit } from "./picker/pickerProtocol";
import { buildPickerScript } from "./picker/pickerScript";

const PERSIST_KEY = "browser-panel-tabs-v1";
const PERSIST_DEBOUNCE_MS = 750;
const ATTACH_TIMEOUT_MS = 8000;
// How long the browser stays "active" (webviews kept mounted for headless work)
// after the last agent tool call, before the renderer unmounts them.
const AUTOMATION_GRACE_MS = 45_000;
const INTERNAL_BROWSER_PROTOCOLS = new Set(["http:", "https:"]);
const SYSTEM_BROWSER_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const INTERNAL_PAGES: Record<
  BrowserInternalPage,
  { url: string; title: string; legacyUrls: readonly string[] }
> = {
  downloads: {
    url: "poracode://downloads",
    title: "Download history",
    legacyUrls: ["chrome://downloads"],
  },
  passwords: {
    url: "poracode://passwords",
    title: "Password Manager",
    legacyUrls: ["chrome://password-manager/passwords"],
  },
};

interface PersistedTabsState {
  tabs: Array<{ url: string; title: string; groupId?: string }>;
  activeIndex: number | null;
  groups?: BrowserTabGroupInfo[];
}

interface PendingPicker {
  threadId: string;
  tabId: string;
  resolve(result: BrowserStartPickerResult): void;
}

type PickerPayload =
  | { kind: "cancelled" }
  | {
      kind: "picked";
      selector: string;
      rect: { x: number; y: number; width: number; height: number };
      dpr: number;
      url: string;
      title: string;
    };

interface BrowserPanelManagerOptions {
  isExtracted?: () => boolean;
  focusExtractedWindow?: () => void;
  browserSession?: Session;
  resolveWriter?: () => string | undefined;
  /** Creates a host window when automation starts without one; headless tabs
   * mount only in a host renderer. */
  ensureHostWindow?: () => void;
}

export class BrowserPanelManager {
  private tabs: BrowserTab[] = [];
  private readonly tabGroups = new BrowserTabGroups();
  private activeTabId: string | null = null;
  private hosts = new Set<BrowserWindow>();
  /** Out-of-window observers (remote access gateway) fed the same events as
   * the renderer; the renderer stays the only consumer of host-window IPC. */
  private readonly eventListeners = new Set<(event: BrowserEvent) => void>();
  private pendingPicker: PendingPicker | null = null;
  private unsubscribePicker: (() => void) | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly history: BrowserHistoryStore;
  private readonly bookmarks: BrowserBookmarkStore;
  private readonly credentials: BrowserCredentialStore;
  private readonly downloads: BrowserDownloadManager | null;
  private readonly importer: ChromiumImportService | null;
  private readonly internalPages = new Map<string, BrowserInternalPage>();
  private readonly navigationOwners = new Map<string, object>();
  private restored = false;
  private automationActive = false;
  private readonly automationSessions = new Set<string>();
  private automationTimer: ReturnType<typeof setTimeout> | null = null;
  private pickerKeyCleanup: (() => void) | null = null;
  private readonly transientLoginTabs = new Set<string>();
  /** The usage observer owns the lifetime of a confirmed, non-restorable login tab. */
  linkedLoginObserver?: {
    retain: (id: string, tabId: string) => boolean;
    release: (id: string) => void;
  };
  private readonly loginCoordinator = new BrowserLoginCaptureCoordinator({
    createTab: (payload) =>
      this.createTab({ ...payload, reveal: "drawer" }, { transientLogin: true }),
    closeTab: (tabId) => this.closeTab(tabId),
    findTab: (tabId) => this.findTab(tabId),
    emit: (event) => this.emit(event),
    hasHostWindow: () => this.hasHostWindow(),
  });

  constructor(
    private readonly paths: PoracodePaths,
    private readonly browserUserAgent: string,
    private readonly state: ShellStateStore,
    private readonly options: BrowserPanelManagerOptions = {},
  ) {
    this.credentials = new BrowserCredentialStore(state);
    this.history = new BrowserHistoryStore(state);
    this.bookmarks = new BrowserBookmarkStore(state);
    this.downloads = options.browserSession
      ? new BrowserDownloadManager(options.browserSession, state, {
          onEvent: (event) => {
            if (event.type === "removed") {
              this.emit({ type: "download-removed", downloadId: event.downloadId });
            } else {
              this.emit({ type: "download-updated", download: event.download });
            }
          },
        })
      : null;
    this.importer = options.browserSession
      ? new ChromiumImportService(
          options.browserSession,
          this.credentials,
          options.resolveWriter ? { resolveWriter: options.resolveWriter } : {},
        )
      : null;
    this.unsubscribePicker = onPickerCommit((commit) => {
      void this.onPickerCommit(commit);
    });
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        const groups = this.tabGroups.serialize();
        const persistentTabs = this.tabs.filter(
          (tab) =>
            !this.transientLoginTabs.has(tab.tabId) &&
            !this.isClientPdfPreview(tab.tabId, this.toInfo(tab).url),
        );
        const state: PersistedTabsState = {
          tabs: persistentTabs.map((t) => {
            const s = this.toInfo(t);
            const groupId = this.tabGroups.groupIdForTab(t.tabId);
            return { url: s.url, title: s.title, ...(groupId ? { groupId } : {}) };
          }),
          activeIndex:
            this.activeTabId && persistentTabs.some((tab) => tab.tabId === this.activeTabId)
              ? persistentTabs.findIndex((tab) => tab.tabId === this.activeTabId)
              : persistentTabs.length > 0
                ? 0
                : null,
          ...(groups ? { groups } : {}),
        };
        this.state.set(PERSIST_KEY, JSON.stringify(state));
      } catch {}
    }, PERSIST_DEBOUNCE_MS);
  }

  private async restoreFromDisk(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    let parsed: PersistedTabsState | null = null;
    try {
      const raw = this.state.get(PERSIST_KEY);
      if (!raw) return;
      const candidate = JSON.parse(raw) as PersistedTabsState;
      if (!candidate || !Array.isArray(candidate.tabs)) return;
      parsed = candidate;
    } catch {
      return;
    }
    if (!parsed || parsed.tabs.length === 0) return;
    this.tabGroups.restore(parsed.groups);
    // Create every dormant tab before returning: a first bind can run inside
    // an agent's createTab (ensureHostWindow), whose new tab must stay active.
    const persistedTabs = parsed.tabs;
    const persistedActiveIndex = parsed.activeIndex;
    const restored = persistedTabs.map((entry, i) => {
      if (!entry || typeof entry.url !== "string" || entry.url.length === 0) {
        return Promise.resolve(null);
      }
      const isActive = persistedActiveIndex === i;
      // Restored tabs are dormant: don't wake the browser or block on attach —
      // they mount lazily when the user opens the panel or the agent uses them.
      return this.createTab(
        { url: entry.url, activate: isActive },
        { markActivity: false, awaitAttach: false },
      ).catch(() => null);
    });
    const infos = await Promise.all(restored);
    for (let i = 0; i < infos.length; i++) {
      const info = infos[i];
      const entry = persistedTabs[i];
      // Persisted order is already contiguous, so just re-map (no reorder).
      if (info && entry?.groupId) this.tabGroups.assignRestoredTab(info.tabId, entry.groupId);
    }
    this.tabGroups.pruneEmptyGroups();
    this.emitState();
  }

  bindHost(window: BrowserWindow): void {
    this.hosts.add(window);
    const onBeforeInputEvent = (event: Electron.Event, input: Electron.Input) => {
      if (!this.pendingPicker || !isEscapeKeyDown(input)) return;
      event.preventDefault();
      this.cancelPicker();
    };
    window.webContents.on("before-input-event", onBeforeInputEvent);
    window.once("closed", () => {
      this.hosts.delete(window);
      try {
        window.webContents.removeListener("before-input-event", onBeforeInputEvent);
      } catch {}
    });
    void this.restoreFromDisk();
    this.emitState();
  }

  dispose(): void {
    this.unsubscribePicker?.();
    this.unsubscribePicker = null;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.automationTimer) {
      clearTimeout(this.automationTimer);
      this.automationTimer = null;
    }
    this.automationSessions.clear();
    this.automationActive = false;
    this.clearPickerShortcut();
    this.loginCoordinator.cancelLoginConfirmations();
    this.downloads?.dispose();
    const closedPdfTabs = new Set(this.clientPdfFiles.keys());
    for (const t of this.tabs) {
      closedPdfTabs.delete(t.tabId);
      void (async () => {
        try {
          await t.destroy();
        } finally {
          await this.releaseClientPdf(t.tabId);
        }
      })().catch((error: unknown) => console.warn("[browser] client PDF cleanup failed", error));
    }
    for (const tabId of closedPdfTabs) void this.releaseClientPdf(tabId);
    this.tabs = [];
    this.transientLoginTabs.clear();
    this.internalPages.clear();
    this.navigationOwners.clear();
    this.activeTabId = null;
    this.hosts.clear();
  }

  private clearPickerShortcut(): void {
    this.pickerKeyCleanup?.();
    this.pickerKeyCleanup = null;
  }

  private bindPickerShortcut(tab: BrowserTab): void {
    this.clearPickerShortcut();
    if (!tab.isAttached()) return;
    const wc = tab.webContents;
    const onBeforeInputEvent = (event: Electron.Event, input: Electron.Input) => {
      if (this.pendingPicker?.tabId !== tab.tabId || !isEscapeKeyDown(input)) return;
      event.preventDefault();
      this.cancelPicker();
    };
    wc.on("before-input-event", onBeforeInputEvent);
    this.pickerKeyCleanup = () => {
      if (tab.isDestroyed() || !tab.isAttached()) return;
      try {
        wc.removeListener("before-input-event", onBeforeInputEvent);
      } catch {}
    };
  }

  private emit(event: BrowserEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {}
    }
    for (const host of this.hosts) {
      if (host.isDestroyed()) {
        this.hosts.delete(host);
        continue;
      }
      try {
        host.webContents.send(IPC_EVENT_CHANNELS.browserEvent, event);
      } catch {}
    }
  }

  addEventListener(listener: (event: BrowserEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitState(): void {
    this.emit({ type: "state", state: this.snapshot() });
  }

  notifyState(): void {
    this.emitState();
  }

  revealPanel(mode?: BrowserRevealMode): void {
    if (this.options.isExtracted?.()) {
      this.options.focusExtractedWindow?.();
      return;
    }
    this.emit({
      type: "open-panel",
      ...(mode !== undefined ? { mode } : {}),
    });
  }

  /** Reveal using the user's Browser "Show opened links in" preference. */
  revealForUserOpen(): void {
    this.revealPanel(this.readLinkSettings().linkPresentationMode);
  }

  /**
   * Mark agent browser activity. Tells the renderer to keep the browser's
   * <webview>s mounted (off-screen, headless) so the agent can drive tabs with
   * the panel closed; a grace timer flips it back to idle (unmount) once the
   * agent stops. Called from tab-resolution so passive/metadata tools don't
   * needlessly wake the browser.
   */
  markAutomationActivity(): void {
    if (!this.hasHostWindow()) this.options.ensureHostWindow?.();
    if (!this.automationActive) {
      this.automationActive = true;
      this.emit({ type: "automation-active", active: true });
    }
    if (this.automationTimer) clearTimeout(this.automationTimer);
    if (this.automationSessions.size > 0) {
      this.automationTimer = null;
      return;
    }
    this.automationTimer = setTimeout(() => {
      this.automationTimer = null;
      this.automationActive = false;
      this.emit({ type: "automation-active", active: false });
    }, AUTOMATION_GRACE_MS);
  }

  setAutomationSession(sessionId: string, active: boolean): boolean {
    if (active) {
      this.automationSessions.add(sessionId);
      this.markAutomationActivity();
      return false;
    }

    this.automationSessions.delete(sessionId);
    if (this.automationSessions.size > 0) return false;
    if (!this.automationActive) return true;
    if (this.automationTimer) {
      clearTimeout(this.automationTimer);
      this.automationTimer = null;
    }
    this.automationActive = false;
    this.emit({ type: "automation-active", active: false });
    return true;
  }

  /**
   * Ensure a tab is mounted + attached before a tool drives it. Marks activity
   * (so the renderer mounts the headless host) and, if the tab was unmounted
   * while idle, waits for it to remount + re-attach.
   */
  async ensureTabReady(tabId: string): Promise<void> {
    this.markAutomationActivity();
    const tab = this.getTab(tabId);
    if (!tab || tab.isAttached()) return;
    await this.awaitAttach(tab);
  }

  /** Wait for a tab's `<webview>` to mount + attach, capped at ATTACH_TIMEOUT_MS. */
  private awaitAttach(tab: BrowserTab): Promise<void> {
    return Promise.race([
      tab.whenAttached(),
      new Promise<void>((resolve) => setTimeout(resolve, ATTACH_TIMEOUT_MS)),
    ]);
  }

  private hasHostWindow(): boolean {
    for (const host of this.hosts) {
      if (!host.isDestroyed()) return true;
    }
    return false;
  }

  private readLinkSettings(): {
    linkOpenTarget: BrowserLinkOpenTarget;
    linkPresentationMode: BrowserLinkPresentationMode;
  } {
    try {
      const browser = readSharedSettingsFile(this.paths.settingsPath).browser;
      return {
        linkOpenTarget: browser.linkOpenTarget,
        linkPresentationMode: browser.linkPresentationMode,
      };
    } catch {
      return { linkOpenTarget: "internal", linkPresentationMode: "panel" };
    }
  }

  private async openSystemBrowser(rawUrl: string): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }
    if (!SYSTEM_BROWSER_PROTOCOLS.has(url.protocol)) return false;
    await shell.openExternal(url.toString());
    return true;
  }

  async openLink(rawUrl: string): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }

    const settings = this.readLinkSettings();
    if (settings.linkOpenTarget === "system" || !INTERNAL_BROWSER_PROTOCOLS.has(url.protocol)) {
      return this.openSystemBrowser(url.toString());
    }

    void this.createTab({ url: url.toString(), activate: true, reveal: true }).catch(() => {});
    return true;
  }

  private toInfo(t: BrowserTab, s: BrowserTabSnapshot = t.snapshot()): BrowserTabInfo {
    const groupId = this.tabGroups.groupIdForTab(s.tabId);
    const internalPage = this.internalPages.get(s.tabId);
    const internal = internalPage ? INTERNAL_PAGES[internalPage] : null;
    return {
      tabId: s.tabId,
      url: internal?.url ?? s.url,
      title: internal?.title ?? s.title,
      loading: internal ? false : s.loading,
      canGoBack: internal ? false : s.canGoBack,
      canGoForward: internal ? false : s.canGoForward,
      devToolsOpen: s.devToolsOpen,
      zoomFactor: s.zoomFactor,
      ...(internalPage ? { internalPage } : {}),
      ...(!internal && s.deviceEmulation ? { deviceEmulation: s.deviceEmulation } : {}),
      ...(!internal && s.faviconUrl ? { faviconUrl: s.faviconUrl } : {}),
      ...(groupId ? { groupId } : {}),
    };
  }

  snapshot(): BrowserState {
    return {
      tabs: this.tabs.map((t) => this.toInfo(t)),
      activeTabId: this.activeTabId,
      extracted: this.options.isExtracted?.() === true,
      bookmarks: this.bookmarks.list(),
      bookmarkBarVisible: this.bookmarks.isBarVisible(),
      groups: this.tabGroups.snapshot(),
    };
  }

  /**
   * A host renderer's initial sync. Automation travels only as transition
   * events, so a renderer that mounts mid-session (a deferred, recreated or
   * reloaded window) would otherwise never mount the tabs being driven.
   */
  snapshotForHost(): BrowserState {
    if (this.automationActive) this.emit({ type: "automation-active", active: true });
    return this.snapshot();
  }

  // -- Tab groups -----------------------------------------------------------

  setGroupCollapsed(groupId: string, collapsed: boolean): void {
    if (!this.tabGroups.setCollapsed(groupId, collapsed)) return;
    this.emitState();
    this.schedulePersist();
  }

  /** Remove a group and detach all its tabs (the tabs themselves stay open). */
  ungroupGroup(groupId: string): void {
    if (!this.tabGroups.ungroup(groupId)) return;
    this.emitState();
    this.schedulePersist();
  }

  renameGroup(groupId: string, title: string): void {
    if (!this.tabGroups.rename(groupId, title)) return;
    this.emitState();
    this.schedulePersist();
  }

  setGroupColor(groupId: string, color: BrowserTabGroupInfo["color"]): void {
    if (!this.tabGroups.setColor(groupId, color)) return;
    this.emitState();
    this.schedulePersist();
  }

  /** Close every tab in a group (the group is pruned once empty). */
  async closeGroup(groupId: string): Promise<void> {
    const ids = this.tabGroups.tabIdsInGroup(groupId);
    for (const tabId of ids) {
      await this.closeTab(tabId);
    }
  }

  /** Open a new tab already inside `groupId`. */
  async newTabInGroup(groupId: string): Promise<BrowserTabInfo> {
    const info = await this.createTab({ activate: true });
    if (!this.tabGroups.assignTabToGroup(this.tabs, info.tabId, groupId)) return info;
    this.emitState();
    this.schedulePersist();
    return info;
  }

  addBookmark(bookmark: BrowserBookmark): void {
    this.bookmarks.add(bookmark);
    this.emitState();
  }

  removeBookmark(url: string): void {
    this.bookmarks.remove(url);
    this.emitState();
  }

  setBookmarkBarVisible(visible: boolean): void {
    this.bookmarks.setBarVisible(visible);
    this.emitState();
  }

  private findTab(tabId: string): BrowserTab | undefined {
    return this.tabs.find((t) => t.tabId === tabId);
  }

  attachWebContents(tabId: string, webContentsId: number): void {
    const tab = this.getTab(tabId);
    if (!tab) return;
    // Reject a host window's own WebContents by id first, before resolving it.
    for (const host of this.hosts) {
      if (host.webContents.id === webContentsId) return;
    }
    const wc = resolveWebContentsById(webContentsId);
    if (!wc) return;
    for (const host of this.hosts) {
      if (host.webContents === wc) return;
    }
    tab.attach(wc);
  }

  async createTab(
    payload: {
      url?: string;
      activate?: boolean;
      reveal?: boolean | BrowserRevealMode;
      ifEmpty?: boolean;
    },
    opts: {
      markActivity?: boolean;
      awaitAttach?: boolean;
      agent?: boolean;
      threadId?: string;
      threadTitle?: string;
      /** Tab-owned device resources must not be persisted as restorable URLs. */
      releaseResource?: () => Promise<void>;
      transientLogin?: boolean;
    } = {},
  ): Promise<BrowserTabInfo> {
    if (payload.ifEmpty && this.tabs.length > 0) {
      const existing =
        (this.activeTabId ? this.findTab(this.activeTabId) : undefined) ?? this.tabs[0]!;
      return this.toInfo(existing);
    }
    // Creating a tab is agent activity (mounts the headless host). Restore
    // passes markActivity:false so reopening the app doesn't wake dormant tabs.
    if (opts.markActivity !== false) this.markAutomationActivity();
    const tabId = `tab-${randomUUID()}`;
    const internalPage = payload.url ? internalPageForUrl(payload.url) : undefined;
    if (internalPage) this.internalPages.set(tabId, internalPage);
    const tab = new BrowserTab({
      tabId,
      ...(payload.url && !internalPage ? { initialUrl: payload.url } : {}),
      userAgent: this.browserUserAgent,
      onUpdate: (snapshot) => {
        const info = this.toInfo(tab, snapshot);
        this.emit({ type: "tab-updated", tab: info });
        if (!info.loading && !info.internalPage && !this.isClientPdfPreview(tabId, info.url)) {
          this.history.record(info.url, info.title, Date.now());
        }
        this.schedulePersist();
      },
      onAttention: (id) => {
        this.emit({ type: "tab-attention", tabId: id });
      },
      onPopup: (_sourceTabId, popupUrl) => {
        void this.openLink(popupUrl).catch(() => {});
      },
      onFindRequested: (id) => {
        this.emit({ type: "find-open-requested", tabId: id });
      },
      onFindResult: (id, result) => {
        this.emit({ type: "find-result", result: { tabId: id, ...result } });
      },
    });
    if (opts.releaseResource)
      this.clientPdfFiles.set(tabId, {
        url: payload.url ?? "about:blank",
        release: opts.releaseResource,
      });
    if (opts.transientLogin) this.transientLoginTabs.add(tabId);
    this.tabs.push(tab);
    // Agent-created tabs auto-join a group (parity with the external extension)
    // so they're visually distinct from the user's tabs. Tabs carrying a thread
    // get that thread's own group (named after its task); the rest fall back to
    // the shared "Poracode" group.
    if (opts.agent) {
      this.tabGroups.assignAgentTab(this.tabs, tabId, opts.threadId, opts.threadTitle);
    }
    const shouldActivate = payload.activate !== false;
    if (shouldActivate || this.activeTabId === null) {
      this.activeTabId = tabId;
    }
    this.emitState();
    this.schedulePersist();
    // Publish the tab before revealing the panel so its empty-state effect
    // cannot create and activate a default tab ahead of the linked page.
    if (payload.reveal === true) {
      this.revealForUserOpen();
    } else if (payload.reveal) {
      this.revealPanel(payload.reveal);
    }
    // Wait for the renderer to mount the <webview> and attach its webContents
    // so callers (e.g. MCP) can immediately use cdp / dialogs / network.
    if (opts.awaitAttach !== false && !internalPage) {
      await this.awaitAttach(tab);
    }
    return this.toInfo(tab);
  }

  setActiveTab(tabId: string): void {
    if (!this.findTab(tabId)) return;
    if (this.activeTabId === tabId) return;
    this.activeTabId = tabId;
    this.emitState();
    this.schedulePersist();
  }

  moveTab(tabId: string, targetTabId: string, position: "before" | "after"): void {
    if (tabId === targetTabId) return;
    const from = this.tabs.findIndex((t) => t.tabId === tabId);
    const target = this.tabs.findIndex((t) => t.tabId === targetTabId);
    if (from < 0 || target < 0) return;
    const [tab] = this.tabs.splice(from, 1);
    if (!tab) return;
    let to = this.tabs.findIndex((t) => t.tabId === targetTabId);
    if (to < 0) {
      this.tabs.splice(from, 0, tab);
      return;
    }
    if (position === "after") to += 1;
    this.tabs.splice(to, 0, tab);
    this.tabGroups.moveTabToTargetGroup(tabId, targetTabId);
    this.emitState();
    this.schedulePersist();
  }

  private readonly clientPdfFiles = new Map<string, { url: string; release(): Promise<void> }>();

  private isClientPdfPreview(tabId: string, url: string): boolean {
    const resource = this.clientPdfFiles.get(tabId);
    return !!resource && url.split(/[?#]/, 1)[0] === resource.url.split(/[?#]/, 1)[0];
  }

  private async releaseClientPdf(tabId: string): Promise<void> {
    const resource = this.clientPdfFiles.get(tabId);
    if (!resource) return;
    try {
      await resource.release();
      if (this.clientPdfFiles.get(tabId) === resource) this.clientPdfFiles.delete(tabId);
    } catch (error) {
      // Keep ownership after a temporary filesystem refusal so disposal can retry.
      console.warn("[browser] client PDF cleanup failed", error);
    }
  }

  async previewClientPdf(data: Uint8Array): Promise<BrowserTabInfo> {
    const preview = await createClientPdfPreview(data, (url, releaseResource) =>
      this.createTab(
        { url, activate: true, reveal: true },
        { releaseResource, awaitAttach: false },
      ),
    );
    return preview.tab;
  }

  async closeTab(tabId: string): Promise<void> {
    const idx = this.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return;
    const [tab] = this.tabs.splice(idx, 1);
    if (!tab) return;
    this.transientLoginTabs.delete(tabId);
    this.internalPages.delete(tabId);
    this.navigationOwners.delete(tabId);
    this.tabGroups.removeTab(tabId);
    if (this.activeTabId === tabId) {
      const next = this.tabs[idx] ?? this.tabs[idx - 1] ?? this.tabs[0];
      this.activeTabId = next?.tabId ?? null;
    }
    this.emitState();
    this.schedulePersist();
    try {
      await tab.destroy();
    } finally {
      await this.releaseClientPdf(tabId);
    }
  }

  async navigate(tabId: string, url: string): Promise<void> {
    const t = this.findTab(tabId);
    if (!t) throw new Error(`No browser tab: ${tabId}`);
    const internalPage = internalPageForUrl(url);
    if (internalPage) {
      this.navigationOwners.delete(tabId);
      this.internalPages.set(tabId, internalPage);
      this.emitState();
      this.schedulePersist();
      return;
    }
    const previousPage = this.internalPages.get(tabId);
    const owner = {};
    this.navigationOwners.set(tabId, owner);
    this.internalPages.delete(tabId);
    try {
      await t.loadURL(url);
      if (previousPage && this.navigationOwners.get(tabId) === owner && this.findTab(tabId) === t) {
        this.emitState();
        this.schedulePersist();
      }
    } catch (error) {
      if (previousPage && this.navigationOwners.get(tabId) === owner && this.findTab(tabId) === t) {
        this.internalPages.set(tabId, previousPage);
        this.emitState();
        this.schedulePersist();
      }
      throw error;
    } finally {
      if (this.navigationOwners.get(tabId) === owner) this.navigationOwners.delete(tabId);
    }
  }

  async openInternalPage(page: BrowserInternalPage): Promise<BrowserTabInfo> {
    const existing = this.tabs.find((tab) => this.internalPages.get(tab.tabId) === page);
    if (existing) {
      this.setActiveTab(existing.tabId);
      return this.toInfo(existing);
    }
    return await this.createTab(
      { url: INTERNAL_PAGES[page].url, activate: true },
      { awaitAttach: false },
    );
  }

  async back(tabId: string): Promise<void> {
    const t = this.getTab(tabId);
    if (!t || !t.isAttached()) return;
    const wc = t.webContents;
    if (wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    }
  }

  async forward(tabId: string): Promise<void> {
    const t = this.getTab(tabId);
    if (!t || !t.isAttached()) return;
    const wc = t.webContents;
    if (wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    }
  }

  async reload(tabId: string): Promise<void> {
    const t = this.getTab(tabId);
    if (!t || !t.isAttached()) return;
    t.webContents.reload();
  }

  async hardReload(tabId: string): Promise<void> {
    const t = this.getTab(tabId);
    if (!t) return;
    t.hardReload();
  }

  async toggleDevTools(tabId: string): Promise<void> {
    const t = this.getTab(tabId);
    if (!t) return;
    t.toggleDevTools();
  }

  findInPage(
    tabId: string,
    text: string,
    options: { forward: boolean; findNext: boolean; matchCase: boolean },
  ): void {
    this.getTab(tabId)?.findInPage(text, options);
  }

  stopFindInPage(
    tabId: string,
    action: "clearSelection" | "keepSelection" | "activateSelection",
  ): void {
    this.getTab(tabId)?.stopFindInPage(action);
  }

  async print(tabId: string): Promise<BrowserPrintResult> {
    const tab = this.getTab(tabId);
    if (!tab) return { ok: false };
    return await tab.print();
  }

  setZoomFactor(tabId: string, zoomFactor: number): void {
    this.getTab(tabId)?.setZoomFactor(zoomFactor);
  }

  setDeviceEmulation(tabId: string, emulation: BrowserDeviceEmulation | null): void {
    this.getTab(tabId)?.setDeviceEmulation(emulation);
  }

  getDownloads(): BrowserDownloadInfo[] {
    return this.downloads?.list() ?? [];
  }

  async downloadAction(
    downloadId: string,
    action: "pause" | "resume" | "cancel" | "remove" | "open" | "show-in-folder",
  ): Promise<void> {
    if (!this.downloads) return;
    if (action === "pause") this.downloads.pause(downloadId);
    else if (action === "resume") this.downloads.resume(downloadId);
    else if (action === "cancel") this.downloads.cancel(downloadId);
    else if (action === "remove") this.downloads.remove(downloadId);
    else if (action === "open") {
      if (!(await this.downloads.open(downloadId))) throw new Error("Unable to open download");
    } else if (!this.downloads.reveal(downloadId)) {
      throw new Error("Unable to show download in folder");
    }
  }

  listCredentials(): BrowserCredentialInfo[] {
    return this.credentials.list();
  }

  getCredentialPassword(id: string): string | null {
    return this.credentials.get(id)?.password ?? null;
  }

  async upsertCredential(input: {
    id?: string;
    origin: string;
    username: string;
    password: string;
  }): Promise<BrowserCredentialInfo> {
    const credential = await this.credentials.upsert(input);
    this.emit({ type: "credentials-updated" });
    return credential;
  }

  async deleteCredential(id: string): Promise<void> {
    if (await this.credentials.delete(id)) this.emit({ type: "credentials-updated" });
  }

  async listImportSources(): Promise<BrowserImportSourceInfo[]> {
    return (await this.importer?.listSources()) ?? [];
  }

  async importBrowserData(input: {
    sourceId: string;
    passwords: boolean;
    cookies: boolean;
    acknowledgeProtectedData: boolean;
  }): Promise<BrowserImportResult> {
    if (!this.importer) {
      return {
        passwordsImported: 0,
        cookiesImported: 0,
        passwordsSkipped: 0,
        cookiesSkipped: 0,
        protectedItemsSkipped: 0,
        errors: ["browser-import-unavailable"],
      };
    }
    const result = await this.importer.importData(input);
    if (result.passwordsImported > 0) this.emit({ type: "credentials-updated" });
    return result;
  }

  async clearHistory(tabId: string): Promise<void> {
    this.history.clear();
    const t = this.findTab(tabId);
    if (!t) return;
    t.clearHistory();
  }

  async suggest(query: string): Promise<{
    history: Array<{ url: string; title: string }>;
    suggestions: string[];
  }> {
    const history = this.history.query(query, 6).map((e) => ({ url: e.url, title: e.title }));
    const suggestions = await fetchSearchSuggestions(query, this.browserUserAgent);
    return { history, suggestions };
  }

  recentHistory(limit: number): Array<{ url: string; title: string }> {
    return this.history.recent(limit).map((e) => ({ url: e.url, title: e.title }));
  }

  async clearCookies(tabId: string): Promise<void> {
    if (this.options.browserSession) {
      await this.options.browserSession.clearStorageData({ storages: ["cookies"] });
      return;
    }
    const t = this.findTab(tabId);
    if (!t) return;
    await t.clearCookies();
  }

  async clearCache(tabId: string): Promise<void> {
    if (this.options.browserSession) {
      await this.options.browserSession.clearCache();
      return;
    }
    const t = this.findTab(tabId);
    if (!t) return;
    await t.clearCache();
  }

  async capturePng(tabId: string): Promise<Buffer | null> {
    const t = this.getTab(tabId);
    if (!t || !t.isAttached()) return null;
    return await t.capturePng();
  }

  /**
   * Browser-login capture (cookie/device-code flows) lives in
   * {@link BrowserLoginCaptureCoordinator}; these thin delegates keep the public
   * API stable for `UsageLoginManager` and the IPC layer.
   */
  openLoginTab(loginUrl: string) {
    return this.loginCoordinator.openLoginTab(loginUrl);
  }

  captureLoginCookies(opts: {
    loginUrl: string;
    cookieUrl: string;
    authCookiePattern: RegExp;
    timeoutMs: number;
    providerLabel?: string;
    validateSession?: (cookieHeader: string) => Promise<boolean>;
    validateTabUrl?: (url: string) => boolean;
  }): Promise<{
    ok: boolean;
    cookie?: string;
    /** Login tab URL at capture time; carries tenant-scoped ids for some dashboards. */
    url?: string;
    cancelled?: boolean;
    error?: string;
  }> {
    return this.loginCoordinator.captureLoginCookies(opts);
  }

  captureLoginValues(opts: Parameters<BrowserLoginCaptureCoordinator["captureLoginValues"]>[0]) {
    return this.loginCoordinator.captureLoginValues(opts);
  }

  captureLoginLocalStorage(opts: {
    loginUrl: string;
    keys: string[];
    requiredKey: string;
    timeoutMs: number;
    providerLabel?: string;
  }): Promise<{
    ok: boolean;
    values?: Record<string, string>;
    cancelled?: boolean;
    error?: string;
  }> {
    return this.loginCoordinator.captureLoginLocalStorage(opts);
  }

  resolveUsageLoginConfirmation(payload: {
    requestId: string;
    action: UsageLoginConfirmationAction;
  }): void {
    this.loginCoordinator.resolveUsageLoginConfirmation(payload);
  }

  showUsageLoginDeviceCode(deviceCode: UsageLoginDeviceCode): void {
    this.loginCoordinator.showUsageLoginDeviceCode(deviceCode);
  }

  clearUsageLoginDeviceCode(providerId: string): void {
    this.loginCoordinator.clearUsageLoginDeviceCode(providerId);
  }

  clearLoginCookies(opts: { cookieUrl: string; authCookiePattern: RegExp }): Promise<void> {
    return this.loginCoordinator.clearLoginCookies(opts);
  }

  /** Cancel an in-flight `captureLoginCookies` (e.g. user closed the overlay). */
  cancelLoginCapture(): void {
    this.loginCoordinator.cancelLoginCapture();
  }

  getActiveTab(): BrowserTab | null {
    return this.activeTabId ? this.getTab(this.activeTabId) : null;
  }

  getTab(tabId: string): BrowserTab | null {
    if (this.internalPages.has(tabId)) return null;
    return this.findTab(tabId) ?? null;
  }

  async startPicker(payload: {
    threadId: string;
    tabId: string;
  }): Promise<BrowserStartPickerResult> {
    const tab = this.getTab(payload.tabId);
    if (!tab) {
      return { ok: false, error: `No browser tab: ${payload.tabId}` };
    }
    if (!tab.isAttached()) {
      return { ok: false, error: `Browser tab ${payload.tabId} is not ready` };
    }
    if (this.pendingPicker) {
      return { ok: false, error: "Picker already active" };
    }
    return await new Promise<BrowserStartPickerResult>((resolve) => {
      const pendingPicker = { threadId: payload.threadId, tabId: payload.tabId, resolve };
      this.pendingPicker = pendingPicker;
      this.bindPickerShortcut(tab);
      const wc = tab.webContents;
      // Only focus if not already focused — `webContents.focus()` can shift
      // focus onto the currently-focused element of the page, which Chromium
      // may scroll into view, producing a visible page jump the moment the
      // picker starts.
      if (!wc.isFocused()) wc.focus();
      const script = buildPickerScript(payload.tabId, PICKER_COMMIT_ORIGIN);
      wc.executeJavaScript(script, false)
        .then((pickerPayload: unknown) => {
          if (this.pendingPicker !== pendingPicker || !isPickerPayload(pickerPayload)) return;
          void this.onPickerCommit({ tabId: payload.tabId, payload: pickerPayload });
        })
        .catch((err) => {
          if (this.pendingPicker === pendingPicker) {
            this.clearPickerShortcut();
            this.pendingPicker = null;
            resolve({ ok: false, error: (err as Error).message ?? "Picker injection failed" });
          }
        });
    });
  }

  cancelPicker(): void {
    if (!this.pendingPicker) return;
    const active = this.findTab(this.pendingPicker.tabId);
    if (active && active.isAttached()) {
      active.webContents
        .executeJavaScript(
          `(() => { window.dispatchEvent(new CustomEvent("__poracode_picker_cancel")); })()`,
          false,
        )
        .catch(() => {});
    }
    this.clearPickerShortcut();
    this.pendingPicker.resolve({ ok: true, cancelled: true });
    this.pendingPicker = null;
    this.emit({ type: "picker-cancelled" });
  }

  private async onPickerCommit(commit: { tabId: string; payload: PickerPayload }): Promise<void> {
    const pending = this.pendingPicker;
    if (!pending || pending.tabId !== commit.tabId) return;
    this.clearPickerShortcut();
    this.pendingPicker = null;

    if (commit.payload.kind === "cancelled") {
      pending.resolve({ ok: true, cancelled: true });
      this.emit({ type: "picker-cancelled" });
      return;
    }

    try {
      const result = await this.captureElement(pending.threadId, commit.tabId, {
        selector: commit.payload.selector,
        rect: commit.payload.rect,
        url: commit.payload.url,
        title: commit.payload.title,
      });
      pending.resolve(result);
    } catch (err) {
      pending.resolve({ ok: false, error: (err as Error).message ?? "Capture failed" });
    }
  }

  private async captureElement(
    threadId: string,
    tabId: string,
    pick: {
      selector: string;
      rect: { x: number; y: number; width: number; height: number };
      url: string;
      title: string;
    },
  ): Promise<BrowserStartPickerResult> {
    const tab = this.findTab(tabId);
    if (!tab || !tab.isAttached()) return { ok: false, error: `No browser tab: ${tabId}` };

    // The user clicked the element in the picker, so it's already inside the
    // viewport. Capture from the renderer's painted bitmap via
    // `webContents.capturePage` — no scrolling, no CDP off-surface path, and
    // no visible flicker. Convert the picker's layout CSS bounds at the native
    // tab boundary, preserving their original values for attachment metadata.
    const rect = pick.rect;
    const bytes = await tab.captureElementPng(rect);

    const data = new Uint8Array(bytes);
    const path = await saveClipboardImageFile(this.paths, {
      threadId,
      data,
      extension: "png",
    });
    const baseName = path.split(/[\\/]/).pop() ?? "Selection.png";
    return {
      ok: true,
      attachmentPath: path,
      attachmentName: baseName,
      mimeType: "image/png",
      selector: pick.selector,
      sourceUrl: pick.url,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  }
}

function isEscapeKeyDown(input: Electron.Input): boolean {
  if (input.type !== "keyDown") return false;
  return input.key === "Escape" || input.key === "Esc" || input.code === "Escape";
}

function internalPageForUrl(url: string): BrowserInternalPage | undefined {
  const normalized = url.trim().replace(/\/+$/, "");
  return (Object.keys(INTERNAL_PAGES) as BrowserInternalPage[]).find((key) => {
    const page = INTERNAL_PAGES[key];
    return page.url === normalized || page.legacyUrls.includes(normalized);
  });
}

function isPickerPayload(value: unknown): value is PickerPayload {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "cancelled") return true;
  if (kind !== "picked") return false;
  const payload = value as { selector?: unknown; rect?: unknown; url?: unknown; title?: unknown };
  return (
    typeof payload.selector === "string" &&
    typeof payload.url === "string" &&
    typeof payload.title === "string" &&
    typeof payload.rect === "object" &&
    payload.rect !== null
  );
}
