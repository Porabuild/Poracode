import { useCommandPaletteStore } from "@/renderer/commands/commandPaletteStore";
import type { ProjectSettingsSection } from "./projectSettings/sections";
import { create } from "zustand";
import type { ThreadDockKind } from "@/shared/settings";
import type { ProjectLocation } from "@/shared/contracts";
import type { DeviceSession } from "@/shared/deviceWorkspace";
import { persistStoreSlice, readPersistedSlice } from "@/renderer/utils/persistStoreSlice";
import {
  commitPanelPersistMigration,
  PANEL_PERSIST_KEY,
  PANEL_PERSIST_VERSION,
  type PersistedPanelSlice,
} from "./panelPersist";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import type {
  ThreadListLayout,
  ThreadSortMode,
} from "@/renderer/views/MainView/parts/Sidebar/parts/sortMode";
import { useFileEditorStore } from "./fileEditorStore";

export interface GitReviewContext {
  projectId: string;
  worktreePath?: string;
  originComposerId?: string;
}

export interface PrReviewContext {
  projectId: string;
  worktreePath?: string;
  prNumber: number;
  /** Skip pulling locally for PR contexts that are not tied to a verified local checkout. */
  skipLocalSync?: boolean;
  /**
   * Explicit prData key override for selectors (title/url/checks). Set when
   * opening a PR for a branch that has no worktree, so the overlay reads the
   * branch-keyed prefetch entry instead of the main-branch key. Defaults to
   * `resolvePrKey(projectId, worktreePath)` when omitted.
   */
  prKey?: string;
}

export interface GitHubActionsContext {
  projectId?: string;
  runId?: number;
}

export interface FilesPanelContext {
  projectId: string;
  projectName: string;
  worktreePath?: string;
  rootLabel: string;
}

export interface SubAgentPanelContext {
  threadId: string;
  parentItemId: string;
  projectLocation?: ProjectLocation;
}

export type RightPanelTab =
  | "git"
  | "files"
  | "terminal"
  | "browser"
  | "usage"
  | "notes"
  | "devices"
  | "ports"
  | "docks"
  | "subagent"
  | "sideChat";

/** Compact-browser destinations that replace the home list as a full page. */
export type MobileUtilityPage =
  | "profile"
  | "usage"
  | "projects"
  | "terminal"
  | "browser"
  | "ports"
  | "notes"
  | "workspace"
  | "pullRequests"
  | "schedules"
  | "githubActions"
  | "subagent"
  | "projectSettings"
  | "settings";

export type { ThreadDockKind } from "@/shared/settings";
export type ThreadDockFocus = ThreadDockKind | "images";

/** Tabs whose content is a project checkout rather than a thread or the whole app. */
export type ScopedPanelTab = Extract<RightPanelTab, "files" | "git" | "terminal">;

/** Tabs that can be dragged into a dock zone. Thread-transient tabs (docks, subagent) and ports stay fixed. */
export const DOCKABLE_PANEL_TABS: ReadonlySet<RightPanelTab> = new Set([
  "git",
  "files",
  "terminal",
  "browser",
  "usage",
  "notes",
]);

/** A second panel section stacked above or below the active right-panel tab. */
export interface RightPanelSplit {
  tab: RightPanelTab;
  /** Which half of the right panel the split tab occupies. */
  placement: "top" | "bottom";
}

export type BottomDockPlacement = "left" | "right";

/**
 * Panels docked in the bottom row, one per side. The terminal (when open) sits
 * between them, so the row reads `left | terminal | right`; with the terminal
 * closed the docks own the row on their own.
 */
export interface BottomPanelDocks {
  left: RightPanelTab | null;
  right: RightPanelTab | null;
}

export const EMPTY_BOTTOM_PANEL_DOCKS: BottomPanelDocks = { left: null, right: null };

export type PanelDockZone = "right-panel" | "bottom-panel";

/** Resolved drop location for a dragged panel-tab icon. */
export type PanelDockTarget =
  | { zone: "right-panel"; placement: "top" | "bottom" }
  | { zone: "bottom-panel"; placement: BottomDockPlacement };

interface PanelState {
  gitReviewContext: GitReviewContext | null;
  gitReviewAsPanel: boolean;
  gitOverlayOpen: boolean;
  /** The selected review inside the pull-request overlay; null shows the list only. */
  prReviewContext: PrReviewContext | null;
  /** The pull-request overlay is open on its list even without a selected review. */
  pullRequestsOverlayOpen: boolean;
  automationsOverlayOpen: boolean;
  githubActionsContext: GitHubActionsContext | null;
  filesPanelContext: FilesPanelContext | null;
  subAgentPanelContext: SubAgentPanelContext | null;
  subAgentHistoryStack: readonly SubAgentPanelContext[];
  subAgentPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  /**
   * Session-scoped like `rightPanelTab`: a second tab rendered stacked with the
   * active one in the right panel, or null when the panel is unsplit.
   */
  rightPanelSplit: RightPanelSplit | null;
  /** Panels rendered in the bottom row. Only meaningful with terminalPosition "bottom". */
  bottomPanelDocks: BottomPanelDocks;
  /**
   * When true, the open right-panel tools re-scope to whichever thread is
   * focused instead of staying on the project/worktree they were opened from.
   * Persisted. Defaults to on so Changes / files / terminal follow the focused
   * checkout; turn off "Sync right panel to active thread" in Settings -> General
   * to pin the panel to one worktree. Unversioned
   * 1.8.x slices are flipped to locked once (`PANEL_PERSIST_VERSION` v1).
   */
  rightPanelFollowsThread: boolean;
  /** Tabs opened explicitly from the focused view; see `panelFocusScope`. */
  rightPanelRevealed: { focusKey: string; tabs: readonly ScopedPanelTab[] } | null;
  /** Vertical offset (px from the pane's top) of the per-thread tool rail. */
  threadToolRailOffset: number;
  browserPanelOpen: boolean;
  usagePanelOpen: boolean;
  notesPanelOpen: boolean;
  deviceWorkspaceThreadId: string | null;
  deviceWorkspaceDetached: boolean;
  pendingAdoptedDeviceSession: { threadId: string; session: DeviceSession } | null;
  portsPanelOpen: boolean;
  sideChatPanelOpen: boolean;
  /**
   * Session-scoped: whether the focused thread's Docks tab (goal, plan, agents,
   * background tasks, or images in the right panel) is showing.
   */
  threadDocksPanelOpen: boolean;
  /** Keep a returned Thread Info page available if its last task has finished. */
  threadDocksReturnThreadId: string | null;
  /** Dock section the Docks tab should scroll to (and expand) on its next open; consumed once. */
  threadDocksFocus: ThreadDockFocus | null;
  /** Thread that originated `threadDocksFocus`, so an unconsumed focus cannot leak across threads. */
  threadDocksFocusThreadId: string | null;
  browserOverlayOpen: boolean;
  browserOverlayMaximized: boolean;
  browserOverlayDrawerWidth: number;
  settingsOpen: boolean;
  /** When the overlay is opened deep-linked to a section (e.g. "usage"); else null. */
  settingsSection: string | null;
  /** Current page after a one-shot Settings deep link has been consumed. */
  activeSettingsSection: string | null;
  /** Optional setting row to scroll to after opening a deep-linked section. */
  settingsAnchor: string | null;
  /** Machine a cross-section Settings deep link wants scoped (e.g. a remote crew). */
  settingsMachineId: string | null;
  projectSettingsId: string | null;
  /** Section the project settings view opens on (e.g. "mcp"); null = its default page. */
  projectSettingsSection: ProjectSettingsSection | null;
  threadSortMode: ThreadSortMode;
  threadListLayout: ThreadListLayout;
  /** Whether the "New project" create-project modal is open. */
  createProjectModalOpen: boolean;
  /** Whether the "Clone a repository" modal is open. */
  cloneProjectModalOpen: boolean;
  /**
   * Paired connection whose folder browser "Add folder" opened, or
   * null while it is closed.
   */
  remoteFolderPickerConnectionKey: string | null;
  /** Session-only compact PWA page. Desktop panel state remains independent. */
  mobileUtilityPage: MobileUtilityPage | null;
  setGitReviewContext: (ctx: GitReviewContext | null) => void;
  setThreadSortMode: (mode: ThreadSortMode) => void;
  setThreadListLayout: (layout: ThreadListLayout) => void;
  setGitReviewAsPanel: (v: boolean) => void;
  setGitOverlayOpen: (v: boolean) => void;
  setPrReviewContext: (ctx: PrReviewContext | null) => void;
  /** Opens the pull-request overlay on its list, keeping any selected review. */
  openPullRequestsOverlay: () => void;
  /** Closes the overlay and clears its selection. */
  closePullRequestsOverlay: () => void;
  openAutomationsOverlay: () => void;
  closeAutomationsOverlay: () => void;
  setGitHubActionsContext: (ctx: GitHubActionsContext | null) => void;
  setFilesPanelContext: (ctx: FilesPanelContext | null) => void;
  setSubAgentPanelContext: (ctx: SubAgentPanelContext | null) => void;
  pushSubAgentPanelContext: (ctx: SubAgentPanelContext) => void;
  popSubAgentPanelContext: () => boolean;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setRightPanelSplit: (split: RightPanelSplit | null) => void;
  /** Put a tab in one bottom slot (or clear it); a tab never occupies two slots. */
  setBottomPanelDock: (placement: BottomDockPlacement, tab: RightPanelTab | null) => void;
  /** Remove a tab from whichever bottom slot holds it. */
  clearBottomPanelDockTab: (tab: RightPanelTab) => void;
  clearBottomPanelDocks: () => void;
  setRightPanelFollowsThread: (follows: boolean) => void;
  setRightPanelRevealed: (revealed: PanelState["rightPanelRevealed"]) => void;
  setThreadToolRailOffset: (offset: number) => void;
  setBrowserPanelOpen: (v: boolean) => void;
  setUsagePanelOpen: (v: boolean) => void;
  openUsagePanel: () => void;
  setThreadDocksPanelOpen: (v: boolean) => void;
  openThreadDocksPanel: (focus?: ThreadDockFocus, threadId?: string) => void;
  clearThreadDocksFocus: () => void;
  returnToThreadDocksPanel: (threadId: string) => void;
  setNotesPanelOpen: (v: boolean) => void;
  openNotesPanel: () => void;
  setDeviceWorkspaceThreadId: (threadId: string | null) => void;
  openAdoptedDeviceWorkspace: (threadId: string, session: DeviceSession) => void;
  consumePendingAdoptedDeviceSession: (threadId: string) => DeviceSession | null;
  setDeviceWorkspaceDetached: (detached: boolean) => void;
  setPortsPanelOpen: (v: boolean) => void;
  openPortsPanel: () => void;
  setBrowserOverlayOpen: (v: boolean) => void;
  setBrowserOverlayMaximized: (v: boolean) => void;
  setBrowserOverlayDrawerWidth: (v: number) => void;
  openBrowserPanel: () => void;
  openSettings: () => void;
  openSettingsSection: (section: string, anchor?: string, machineId?: string) => void;
  clearSettingsSection: () => void;
  setActiveSettingsSection: (section: string) => void;
  closeSettings: () => void;
  openProjectSettings: (projectId: string, section?: ProjectSettingsSection) => void;
  closeProjectSettings: () => void;
  openCreateProjectModal: () => void;
  closeCreateProjectModal: () => void;
  openCloneProjectModal: () => void;
  closeCloneProjectModal: () => void;
  openRemoteFolderPicker: (connectionKey: string) => void;
  closeRemoteFolderPicker: () => void;
  openMobileUtilityPage: (page: MobileUtilityPage) => void;
  closeMobileUtilityPage: () => void;
  closeAllPanels: () => void;
}

/**
 * Legacy hand-rolled storage keys, read once as the initial seed so existing
 * installs keep their state; the slice under PERSIST_KEY takes over on the first
 * write and wins on every launch where it exists.
 */
const LEGACY_GIT_CONTEXT_KEY = "poracode-git-panel-context";
const LEGACY_DRAWER_WIDTH_KEY = "poracode-browser-drawer-width";
const PERSIST_KEY = PANEL_PERSIST_KEY;
const DEFAULT_DRAWER_WIDTH = 640;
const MIN_DRAWER_WIDTH = 420;
const MAX_DRAWER_WIDTH = 1400;

function projectLocationsEqual(
  a: ProjectLocation | undefined,
  b: ProjectLocation | undefined,
): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "wsl" && b.kind === "wsl") {
    return a.distro === b.distro && a.linuxPath === b.linuxPath && a.uncPath === b.uncPath;
  }
  return a.kind !== "wsl" && b.kind !== "wsl" && a.path === b.path;
}

function subAgentContextsEqual(
  a: SubAgentPanelContext | null,
  b: SubAgentPanelContext | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.threadId === b.threadId &&
    a.parentItemId === b.parentItemId &&
    projectLocationsEqual(a.projectLocation, b.projectLocation)
  );
}

function loadInitialGitContext(): GitReviewContext | null {
  try {
    const raw = localStorage.getItem(LEGACY_GIT_CONTEXT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clampDrawerWidth(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_DRAWER_WIDTH;
  return Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, Math.round(v)));
}

function loadInitialDrawerWidth(): number {
  try {
    const raw = localStorage.getItem(LEGACY_DRAWER_WIDTH_KEY);
    if (raw === null) return DEFAULT_DRAWER_WIDTH;
    const parsed = Number.parseInt(raw, 10);
    return clampDrawerWidth(parsed);
  } catch {
    return DEFAULT_DRAWER_WIDTH;
  }
}

const initialPersisted = readPersistedSlice<PersistedPanelSlice>(PERSIST_KEY);
const initialFollowsThread = commitPanelPersistMigration(initialPersisted).followsThread;

// Kept in sync with `ThreadSortMode`/`ThreadListLayout` manually — importing
// the option tables would pull the icon module (lucide) into the store.
// Unknown persisted values (e.g. written by a newer app version) fall back to
// the defaults.
function sanitizeThreadSortMode(value: unknown): ThreadSortMode {
  return value === "updated" || value === "created" || value === "manual" ? value : "updated";
}

function sanitizeThreadListLayout(value: unknown): ThreadListLayout {
  return value === "grouped" || value === "flat" ? value : "flat";
}

/**
 * A dock placement may only hold a tab whose content is still open. When a
 * panel closes itself (its close button, a removed worktree, a project going
 * away) the slot has to be released too — otherwise an empty section keeps its
 * header, and the bottom row it lives in, on screen with nothing inside.
 */
function releaseClosedTab(state: PanelState, tab: RightPanelTab): Partial<PanelState> {
  const { left, right } = state.bottomPanelDocks;
  return {
    ...(left === tab || right === tab
      ? {
          bottomPanelDocks: {
            left: left === tab ? null : left,
            right: right === tab ? null : right,
          },
        }
      : {}),
    ...(state.rightPanelSplit?.tab === tab ? { rightPanelSplit: null } : {}),
  };
}

/** Default rail offset: below the pane header, near the top of the conversation. */
const DEFAULT_THREAD_TOOL_RAIL_OFFSET = 56;

function sanitizeRailOffset(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_THREAD_TOOL_RAIL_OFFSET;
  return Math.max(0, Math.round(value));
}

export const usePanelStore = create<PanelState>()((set, get) => ({
  gitReviewContext: initialPersisted
    ? (initialPersisted.gitReviewContext ?? null)
    : loadInitialGitContext(),
  gitReviewAsPanel: false,
  gitOverlayOpen: false,
  prReviewContext: null,
  pullRequestsOverlayOpen: false,
  automationsOverlayOpen: false,
  githubActionsContext: null,
  filesPanelContext: null,
  subAgentPanelContext: null,
  subAgentHistoryStack: [],
  subAgentPanelOpen: false,
  rightPanelTab: "git",
  rightPanelSplit: null,
  bottomPanelDocks: EMPTY_BOTTOM_PANEL_DOCKS,
  rightPanelFollowsThread: initialFollowsThread,
  rightPanelRevealed: null,
  threadToolRailOffset: sanitizeRailOffset(
    initialPersisted?.threadToolRailOffset ?? DEFAULT_THREAD_TOOL_RAIL_OFFSET,
  ),
  browserPanelOpen: false,
  usagePanelOpen: false,
  notesPanelOpen: false,
  deviceWorkspaceThreadId: null,
  deviceWorkspaceDetached: false,
  pendingAdoptedDeviceSession: null,
  portsPanelOpen: false,
  sideChatPanelOpen: false,
  threadDocksPanelOpen: false,
  threadDocksReturnThreadId: null,
  threadDocksFocus: null,
  threadDocksFocusThreadId: null,
  browserOverlayOpen: false,
  browserOverlayMaximized: false,
  browserOverlayDrawerWidth: clampDrawerWidth(
    initialPersisted?.browserOverlayDrawerWidth ?? loadInitialDrawerWidth(),
  ),
  settingsOpen: false,
  settingsSection: null,
  activeSettingsSection: null,
  settingsAnchor: null,
  settingsMachineId: null,
  projectSettingsId: null,
  projectSettingsSection: null,
  threadSortMode: sanitizeThreadSortMode(initialPersisted?.threadSortMode),
  threadListLayout: sanitizeThreadListLayout(initialPersisted?.threadListLayout),
  createProjectModalOpen: false,
  cloneProjectModalOpen: false,
  remoteFolderPickerConnectionKey: null,
  mobileUtilityPage: null,

  setGitReviewContext: (ctx) => {
    const prev = usePanelStore.getState().gitReviewContext;
    if (
      (prev === null && ctx === null) ||
      (prev !== null &&
        ctx !== null &&
        prev.projectId === ctx.projectId &&
        prev.worktreePath === ctx.worktreePath &&
        prev.originComposerId === ctx.originComposerId)
    ) {
      return;
    }
    set((state) => ({
      gitReviewContext: ctx,
      ...(ctx === null ? releaseClosedTab(state, "git") : {}),
    }));
  },
  setGitReviewAsPanel: (v) =>
    set((state) => (state.gitReviewAsPanel === v ? {} : { gitReviewAsPanel: v })),
  setGitOverlayOpen: (v) =>
    set((state) => (state.gitOverlayOpen === v ? {} : { gitOverlayOpen: v })),
  setPrReviewContext: (ctx) =>
    set((state) => {
      const prev = state.prReviewContext;
      if (
        (prev === null && ctx === null) ||
        (prev !== null &&
          ctx !== null &&
          prev.projectId === ctx.projectId &&
          prev.worktreePath === ctx.worktreePath &&
          prev.prNumber === ctx.prNumber &&
          prev.prKey === ctx.prKey &&
          prev.skipLocalSync === ctx.skipLocalSync)
      ) {
        return {};
      }
      return { prReviewContext: ctx };
    }),
  openPullRequestsOverlay: () =>
    set((state) => (state.pullRequestsOverlayOpen ? {} : { pullRequestsOverlayOpen: true })),
  openAutomationsOverlay: () => set({ automationsOverlayOpen: true }),
  closeAutomationsOverlay: () => set({ automationsOverlayOpen: false }),
  closePullRequestsOverlay: () =>
    set((state) =>
      !state.pullRequestsOverlayOpen && state.prReviewContext === null
        ? {}
        : { pullRequestsOverlayOpen: false, prReviewContext: null },
    ),
  setGitHubActionsContext: (ctx) =>
    set((state) => {
      const prev = state.githubActionsContext;
      if (
        (prev === null && ctx === null) ||
        (prev !== null &&
          ctx !== null &&
          prev.projectId === ctx.projectId &&
          prev.runId === ctx.runId)
      ) {
        return {};
      }
      const compactLayout = isCompactLayoutViewport();
      return {
        githubActionsContext: ctx,
        ...(compactLayout && ctx !== null ? { mobileUtilityPage: "githubActions" as const } : {}),
        ...(compactLayout && ctx === null && state.mobileUtilityPage === "githubActions"
          ? { mobileUtilityPage: null }
          : {}),
      };
    }),
  setFilesPanelContext: (ctx) =>
    set((state) => {
      const prev = state.filesPanelContext;
      if (
        (prev === null && ctx === null) ||
        (prev !== null &&
          ctx !== null &&
          prev.projectId === ctx.projectId &&
          prev.projectName === ctx.projectName &&
          prev.worktreePath === ctx.worktreePath &&
          prev.rootLabel === ctx.rootLabel)
      ) {
        return {};
      }
      return {
        filesPanelContext: ctx,
        ...(ctx === null ? releaseClosedTab(state, "files") : {}),
      };
    }),
  setSubAgentPanelContext: (ctx) =>
    set((state) => {
      const prev = state.subAgentPanelContext;
      if (subAgentContextsEqual(prev, ctx)) {
        return ctx && !state.subAgentPanelOpen ? { subAgentPanelOpen: true } : {};
      }
      return {
        subAgentPanelContext: ctx,
        subAgentPanelOpen: ctx !== null,
        ...(ctx === null && state.subAgentHistoryStack.length > 0
          ? { subAgentHistoryStack: [] }
          : {}),
      };
    }),
  pushSubAgentPanelContext: (ctx) =>
    set((state) => {
      const prev = state.subAgentPanelContext;
      if (subAgentContextsEqual(prev, ctx)) {
        return state.subAgentPanelOpen ? {} : { subAgentPanelOpen: true };
      }
      return {
        subAgentHistoryStack: prev
          ? [...state.subAgentHistoryStack, prev]
          : state.subAgentHistoryStack,
        subAgentPanelContext: ctx,
        subAgentPanelOpen: true,
      };
    }),
  popSubAgentPanelContext: () => {
    const state = get();
    const previous = state.subAgentHistoryStack[state.subAgentHistoryStack.length - 1];
    if (!previous) return false;
    set({
      subAgentHistoryStack: state.subAgentHistoryStack.slice(0, -1),
      subAgentPanelContext: previous,
      subAgentPanelOpen: true,
    });
    return true;
  },
  setRightPanelTab: (tab) =>
    set((state) => {
      const reopenSubAgent =
        tab === "subagent" && state.subAgentPanelContext !== null && !state.subAgentPanelOpen;
      const reopenSideChat = tab === "sideChat" && !state.sideChatPanelOpen;
      if (state.rightPanelTab === tab && !reopenSubAgent && !reopenSideChat) return {};
      return {
        rightPanelTab: tab,
        ...(reopenSubAgent ? { subAgentPanelOpen: true } : {}),
        ...(reopenSideChat ? { sideChatPanelOpen: true } : {}),
      };
    }),
  setRightPanelSplit: (split) =>
    set((state) => {
      const prev = state.rightPanelSplit;
      if (
        (prev === null && split === null) ||
        (prev !== null &&
          split !== null &&
          prev.tab === split.tab &&
          prev.placement === split.placement)
      ) {
        return {};
      }
      return { rightPanelSplit: split };
    }),
  setBottomPanelDock: (placement, tab) =>
    set((state) => {
      const other = placement === "left" ? "right" : "left";
      // A tab lives in exactly one place: dropping it in the opposite slot moves
      // it rather than rendering the same surface twice.
      const otherTab =
        tab !== null && state.bottomPanelDocks[other] === tab
          ? null
          : state.bottomPanelDocks[other];
      if (state.bottomPanelDocks[placement] === tab && state.bottomPanelDocks[other] === otherTab) {
        return {};
      }
      return {
        bottomPanelDocks: {
          ...EMPTY_BOTTOM_PANEL_DOCKS,
          [placement]: tab,
          [other]: otherTab,
        },
      };
    }),
  clearBottomPanelDockTab: (tab) =>
    set((state) => {
      const { left, right } = state.bottomPanelDocks;
      if (left !== tab && right !== tab) return {};
      return {
        bottomPanelDocks: {
          left: left === tab ? null : left,
          right: right === tab ? null : right,
        },
      };
    }),
  clearBottomPanelDocks: () =>
    set((state) =>
      state.bottomPanelDocks.left === null && state.bottomPanelDocks.right === null
        ? {}
        : { bottomPanelDocks: EMPTY_BOTTOM_PANEL_DOCKS },
    ),
  setRightPanelFollowsThread: (follows) =>
    set((state) =>
      state.rightPanelFollowsThread === follows ? state : { rightPanelFollowsThread: follows },
    ),
  setRightPanelRevealed: (rightPanelRevealed) => set({ rightPanelRevealed }),
  setThreadToolRailOffset: (offset) =>
    set((state) => {
      const clamped = sanitizeRailOffset(offset);
      // Return `state` (not `{}`) so Zustand's Object.is bailout actually skips
      // listener notification — this fires on every pointermove frame during drag.
      return state.threadToolRailOffset === clamped ? state : { threadToolRailOffset: clamped };
    }),
  // Toggling the docked right-panel browser is independent of the floating
  // overlay (drawer/fullscreen): hiding the panel must NOT tear down an active
  // overlay, otherwise maximizing the browser and then hiding the right panel
  // would make the fullscreen page vanish. Callers that genuinely want to
  // dismiss both (e.g. the last tab closing) close the overlay explicitly.
  setBrowserPanelOpen: (v) =>
    set((state) =>
      state.browserPanelOpen === v
        ? {}
        : { browserPanelOpen: v, ...(v ? {} : releaseClosedTab(state, "browser")) },
    ),
  // NOTE: overlay state is intentionally independent of the right-panel
  // browser in both directions. Opening the overlay does NOT enable the
  // right-panel browser tab, and closing the overlay leaves the right panel in
  // whatever state the user had it. Maximized resets on close so the next open
  // lands in drawer mode.
  setBrowserOverlayOpen: (v) =>
    set((state) =>
      state.browserOverlayOpen === v
        ? {}
        : {
            browserOverlayOpen: v,
            ...(v ? {} : { browserOverlayMaximized: false }),
          },
    ),
  setBrowserOverlayMaximized: (v) =>
    set((state) => (state.browserOverlayMaximized === v ? {} : { browserOverlayMaximized: v })),
  setBrowserOverlayDrawerWidth: (v) =>
    set((state) => {
      const clamped = clampDrawerWidth(v);
      if (state.browserOverlayDrawerWidth === clamped) return {};
      return { browserOverlayDrawerWidth: clamped };
    }),
  openBrowserPanel: () =>
    set((state) =>
      state.browserPanelOpen && state.rightPanelTab === "browser"
        ? {}
        : { browserPanelOpen: true, rightPanelTab: "browser" as const },
    ),
  setUsagePanelOpen: (v) =>
    set((state) =>
      state.usagePanelOpen === v
        ? {}
        : { usagePanelOpen: v, ...(v ? {} : releaseClosedTab(state, "usage")) },
    ),
  openUsagePanel: () =>
    set((state) =>
      state.usagePanelOpen && state.rightPanelTab === "usage"
        ? {}
        : { usagePanelOpen: true, rightPanelTab: "usage" as const },
    ),
  setThreadDocksPanelOpen: (v) =>
    set((state) =>
      state.threadDocksPanelOpen === v
        ? {}
        : {
            threadDocksPanelOpen: v,
            ...(v
              ? {}
              : {
                  threadDocksFocus: null,
                  threadDocksFocusThreadId: null,
                  threadDocksReturnThreadId: null,
                }),
          },
    ),
  openThreadDocksPanel: (focus, threadId) =>
    set({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks" as const,
      threadDocksFocus: focus ?? null,
      threadDocksFocusThreadId: focus ? (threadId ?? null) : null,
      threadDocksReturnThreadId: null,
    }),
  clearThreadDocksFocus: () =>
    set((state) =>
      state.threadDocksFocus === null && state.threadDocksFocusThreadId === null
        ? state
        : { threadDocksFocus: null, threadDocksFocusThreadId: null },
    ),
  returnToThreadDocksPanel: (threadId) =>
    set({
      subAgentPanelContext: null,
      subAgentPanelOpen: false,
      threadDocksPanelOpen: true,
      threadDocksReturnThreadId: threadId,
      threadDocksFocus: null,
      threadDocksFocusThreadId: null,
      rightPanelTab: "docks",
    }),
  setDeviceWorkspaceThreadId: (threadId) =>
    set((state) =>
      state.deviceWorkspaceThreadId === threadId &&
      !state.deviceWorkspaceDetached &&
      (threadId === null || state.rightPanelTab === "devices")
        ? {}
        : {
            deviceWorkspaceThreadId: threadId,
            deviceWorkspaceDetached: false,
            ...(threadId === null ? { pendingAdoptedDeviceSession: null } : {}),
            ...(threadId !== null
              ? { rightPanelTab: "devices" as const }
              : releaseClosedTab(state, "devices")),
          },
    ),
  openAdoptedDeviceWorkspace: (threadId, session) =>
    set({
      deviceWorkspaceThreadId: threadId,
      deviceWorkspaceDetached: false,
      rightPanelTab: "devices" as const,
      pendingAdoptedDeviceSession: { threadId, session },
    }),
  consumePendingAdoptedDeviceSession: (threadId) => {
    const pending = get().pendingAdoptedDeviceSession;
    if (!pending || pending.threadId !== threadId) return null;
    set({ pendingAdoptedDeviceSession: null });
    return pending.session;
  },
  setDeviceWorkspaceDetached: (detached) =>
    set((state) =>
      state.deviceWorkspaceThreadId === null
        ? {}
        : {
            deviceWorkspaceDetached: detached,
            ...(!detached ? { rightPanelTab: "devices" as const } : {}),
          },
    ),
  setNotesPanelOpen: (v) =>
    set((state) =>
      state.notesPanelOpen === v
        ? {}
        : { notesPanelOpen: v, ...(v ? {} : releaseClosedTab(state, "notes")) },
    ),
  openNotesPanel: () =>
    set((state) =>
      state.notesPanelOpen && state.rightPanelTab === "notes"
        ? {}
        : { notesPanelOpen: true, rightPanelTab: "notes" as const },
    ),
  setPortsPanelOpen: (v) =>
    set((state) => (state.portsPanelOpen === v ? {} : { portsPanelOpen: v })),
  openPortsPanel: () =>
    set((state) =>
      state.portsPanelOpen && state.rightPanelTab === "ports"
        ? {}
        : { portsPanelOpen: true, rightPanelTab: "ports" as const },
    ),
  setThreadSortMode: (mode) =>
    set((state) => (state.threadSortMode === mode ? {} : { threadSortMode: mode })),
  setThreadListLayout: (layout) =>
    set((state) => (state.threadListLayout === layout ? {} : { threadListLayout: layout })),
  openSettings: () =>
    set((state) => {
      const compact = isCompactLayoutViewport();
      if (
        state.settingsSection === null &&
        state.settingsAnchor === null &&
        (compact ? state.mobileUtilityPage === "settings" : state.settingsOpen)
      )
        return {};
      return {
        settingsOpen: !compact,
        settingsSection: null,
        activeSettingsSection: "general",
        settingsAnchor: null,
        settingsMachineId: null,
        ...(compact ? { mobileUtilityPage: "settings" as const } : {}),
      };
    }),
  openSettingsSection: (section, anchor, machineId) =>
    set((state) => {
      const compact = isCompactLayoutViewport();
      if (
        state.settingsSection === section &&
        state.settingsAnchor === (anchor ?? null) &&
        state.settingsMachineId === (machineId ?? null) &&
        (compact ? state.mobileUtilityPage === "settings" : state.settingsOpen)
      )
        return {};
      return {
        settingsOpen: !compact,
        settingsSection: section,
        activeSettingsSection: section,
        settingsAnchor: anchor ?? null,
        settingsMachineId: machineId ?? null,
        ...(compact ? { mobileUtilityPage: "settings" as const } : {}),
      };
    }),
  clearSettingsSection: () =>
    set((state) =>
      state.settingsSection === null &&
      state.settingsAnchor === null &&
      state.settingsMachineId === null
        ? {}
        : { settingsSection: null, settingsAnchor: null, settingsMachineId: null },
    ),
  setActiveSettingsSection: (section) =>
    set((state) =>
      state.activeSettingsSection === section ? {} : { activeSettingsSection: section },
    ),
  closeSettings: () =>
    set((state) => ({
      ...(state.settingsOpen ? { settingsOpen: false } : {}),
      ...(state.mobileUtilityPage === "settings" ? { mobileUtilityPage: null } : {}),
    })),
  openProjectSettings: (projectId, section) =>
    set((state) => {
      const compactLayout = isCompactLayoutViewport();
      const projectSettingsSection = section ?? null;
      if (
        state.projectSettingsId === projectId &&
        state.projectSettingsSection === projectSettingsSection &&
        (!compactLayout || state.mobileUtilityPage === "projectSettings")
      ) {
        return {};
      }
      return {
        projectSettingsId: projectId,
        projectSettingsSection,
        ...(compactLayout ? { mobileUtilityPage: "projectSettings" as const } : {}),
      };
    }),
  closeProjectSettings: () =>
    set((state) => ({
      ...(state.projectSettingsId !== null ? { projectSettingsId: null } : {}),
      ...(state.projectSettingsSection !== null ? { projectSettingsSection: null } : {}),
      ...(state.mobileUtilityPage === "projectSettings" ? { mobileUtilityPage: null } : {}),
    })),
  openCreateProjectModal: () =>
    set((state) => (state.createProjectModalOpen ? {} : { createProjectModalOpen: true })),
  closeCreateProjectModal: () =>
    set((state) => (state.createProjectModalOpen ? { createProjectModalOpen: false } : {})),
  openCloneProjectModal: () =>
    set((state) => (state.cloneProjectModalOpen ? {} : { cloneProjectModalOpen: true })),
  closeCloneProjectModal: () =>
    set((state) => (state.cloneProjectModalOpen ? { cloneProjectModalOpen: false } : {})),
  openRemoteFolderPicker: (connectionKey) =>
    set((state) =>
      state.remoteFolderPickerConnectionKey === connectionKey
        ? {}
        : { remoteFolderPickerConnectionKey: connectionKey },
    ),
  closeRemoteFolderPicker: () =>
    set((state) =>
      state.remoteFolderPickerConnectionKey === null
        ? {}
        : { remoteFolderPickerConnectionKey: null },
    ),
  openMobileUtilityPage: (page) =>
    set((state) => ({
      ...(state.mobileUtilityPage === page ? {} : { mobileUtilityPage: page }),
      ...(page !== "projectSettings" && state.projectSettingsId !== null
        ? { projectSettingsId: null, projectSettingsSection: null }
        : {}),
      ...(page !== "subagent" && state.subAgentHistoryStack.length > 0
        ? { subAgentHistoryStack: [] }
        : {}),
    })),
  closeMobileUtilityPage: () =>
    set((state) => ({
      ...(state.mobileUtilityPage !== null ? { mobileUtilityPage: null } : {}),
      ...(state.mobileUtilityPage === "projectSettings" && state.projectSettingsId !== null
        ? { projectSettingsId: null, projectSettingsSection: null }
        : {}),
      ...(state.mobileUtilityPage === "subagent"
        ? { subAgentPanelContext: null, subAgentHistoryStack: [], subAgentPanelOpen: false }
        : {}),
    })),
  closeAllPanels: () => {
    set((state) => {
      // The floating browser overlay (drawer/fullscreen) is intentionally NOT
      // touched here: it is a standalone surface with its own close controls.
      // Closing the docked right panel — including the narrow-viewport auto-hide
      // that fires when the window shrinks — must not tear down a standalone
      // browser overlay or the temporary subagent target. The latter has its own
      // explicit close control in the panel header.
      //
      // Bottom-docked tabs are likewise a separate surface: hiding the right
      // panel must leave them (and the open flag that feeds their content)
      // alone, otherwise a docked Usage/Git would blank out beside the terminal.
      const { left, right } = state.bottomPanelDocks;
      const isDocked = (tab: RightPanelTab) => left === tab || right === tab;
      const next = {
        ...(isDocked("git") ? {} : { gitReviewContext: null }),
        ...(isDocked("files") ? {} : { filesPanelContext: null }),
        ...(isDocked("browser") ? {} : { browserPanelOpen: false }),
        ...(isDocked("usage") ? {} : { usagePanelOpen: false }),
        ...(isDocked("notes") ? {} : { notesPanelOpen: false }),
        portsPanelOpen: false,
        ...(state.deviceWorkspaceDetached ? {} : { deviceWorkspaceThreadId: null }),
        subAgentPanelOpen: false,
        sideChatPanelOpen: false,
        threadDocksPanelOpen: false,
        threadDocksReturnThreadId: null,
        threadDocksFocus: null,
        threadDocksFocusThreadId: null,
        rightPanelSplit: null,
      };
      const alreadyClosed =
        (next.gitReviewContext === undefined || state.gitReviewContext === null) &&
        (next.filesPanelContext === undefined || state.filesPanelContext === null) &&
        !state.subAgentPanelOpen &&
        !state.sideChatPanelOpen &&
        !state.threadDocksPanelOpen &&
        (next.browserPanelOpen === undefined || !state.browserPanelOpen) &&
        (next.usagePanelOpen === undefined || !state.usagePanelOpen) &&
        (next.notesPanelOpen === undefined || !state.notesPanelOpen) &&
        !state.portsPanelOpen &&
        (state.deviceWorkspaceThreadId === null || state.deviceWorkspaceDetached) &&
        state.rightPanelSplit === null;
      return alreadyClosed ? {} : next;
    });
  },
}));

// Only the cross-launch slices persist; every other panel/overlay flag is
// session-scoped and resets on launch. Persisting just this slice keeps the
// frequent session-only toggles (right-panel tab, settings/search/modal open,
// …) off localStorage — they change the store constantly but never the
// persisted value. The thread sort/layout mode persists so a flat-list user
// isn't reset to project grouping on relaunch. Initial hydration is
// synchronous, seeded above from readPersistedSlice so the restored git panel
// and drawer width are present before first paint.
persistStoreSlice(usePanelStore, PERSIST_KEY, (state) => ({
  version: PANEL_PERSIST_VERSION,
  gitReviewContext: state.gitReviewContext
    ? {
        projectId: state.gitReviewContext.projectId,
        ...(state.gitReviewContext.worktreePath
          ? { worktreePath: state.gitReviewContext.worktreePath }
          : {}),
      }
    : null,
  browserOverlayDrawerWidth: state.browserOverlayDrawerWidth,
  rightPanelFollowsThread: state.rightPanelFollowsThread,
  threadToolRailOffset: state.threadToolRailOffset,
  threadSortMode: state.threadSortMode,
  threadListLayout: state.threadListLayout,
}));

// Returns true when any full-window overlay (z-50) is currently rendered above
// the right panel (z-10). Used by the browser sync layer to force the in-app
// browser into overlay mode (z-80) when a link is opened from within one of
// those overlays — otherwise the navigated page would render in the right
// panel, hidden behind the active overlay. Add new obstructing overlays here.
export function selectAnyObstructingOverlayOpen(): boolean {
  const p = usePanelStore.getState();
  if (
    p.settingsOpen ||
    p.projectSettingsId !== null ||
    p.gitOverlayOpen ||
    selectPullRequestsOverlayVisible(p) ||
    p.automationsOverlayOpen ||
    p.githubActionsContext !== null ||
    useCommandPaletteStore.getState().isOpen
  ) {
    return true;
  }
  // File editor modal and fullscreen both cover the right panel — including
  // modal (not only fullscreen) so PDF/browser preview isn't hidden behind it.
  return useFileEditorStore.getState().overlayMode !== null;
}

// Narrow selectors — primitive returns, stable under Object.is.
export function useGitReviewProjectId(): string | undefined {
  return usePanelStore((s) => s.gitReviewContext?.projectId);
}
export function useGitReviewWorktreePath(): string | undefined {
  return usePanelStore((s) => s.gitReviewContext?.worktreePath);
}
export function useIsGitReviewPanel(): boolean {
  return usePanelStore((s) => s.gitReviewAsPanel);
}
export function useIsGitOverlayOpen(): boolean {
  return usePanelStore((s) => s.gitOverlayOpen);
}
export function useFilesPanelProjectId(): string | undefined {
  return usePanelStore((s) => s.filesPanelContext?.projectId);
}
export function useFilesPanelWorktreePath(): string | undefined {
  return usePanelStore((s) => s.filesPanelContext?.worktreePath);
}
export function useRightPanelTab(): RightPanelTab {
  return usePanelStore((s) => s.rightPanelTab);
}

/** The pull-request overlay shows its list, a selected review, or both. */
export function selectPullRequestsOverlayVisible(
  state: Pick<PanelState, "pullRequestsOverlayOpen" | "prReviewContext">,
): boolean {
  return state.pullRequestsOverlayOpen || state.prReviewContext !== null;
}
