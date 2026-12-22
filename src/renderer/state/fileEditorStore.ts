import { create } from "zustand";
import { sha256Hex } from "@/shared/remote/contract/sha256";
import { unprojectProjectLocation } from "@/renderer/remoteProcedureRouter";
import type {
  ProjectFileReadStatus,
  ProjectLocation,
  ReadExternalFileResult,
  ReadProjectFileResult,
} from "@/shared/contracts";
import { readBridge } from "../bridge";
import { captureProductEvent } from "../analytics/productAnalytics";
import { captureRendererException } from "../diagnostics/sentry";
import { hasUnresolvedConflicts } from "@/renderer/utils/mergeConflicts";
import { fileMediaType, isSvgFile } from "@/shared/fileMedia";
import { isMarkdownFile } from "@/shared/pathUtils";
import { useGitStore } from "./gitStore";
import { resolveAbsolutePath } from "@/renderer/utils/resolveAbsolutePath";

/**
 * Paths in the file editor are either project-relative (e.g. `src/foo.ts`)
 * or absolute (including paths resolved from worktree-relative ".." traversals)
 * when the user opens a file outside the active root from chat or commands.
 * Absolute paths skip the project-relative IPC and route through the
 * external-file IPC instead (which has no containment restriction).
 */
function isExternalPath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function containsPathTraversal(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return /(^|\/)\.\.($|\/)/.test(normalized);
}

/**
 * For user-initiated file opens, turn a relative path containing ".." traversal
 * into an absolute path resolved against the active worktree (or project) root.
 * This lets users open sibling directories or files outside the worktree
 * (e.g. from agent chat output) without weakening the strict
 * normalizeRelativePath guard used by the project tree browser and search.
 */
export function resolvePathForFileOpen(
  rootContext: FileEditorRootContext | null,
  rawPath: string,
): string {
  if (!rootContext) return rawPath;
  if (isExternalPath(rawPath)) return rawPath;
  if (!containsPathTraversal(rawPath)) return rawPath;
  return resolveAbsolutePath(rootContext.projectLocation, rawPath);
}

function externalReadAsProjectResult(result: ReadExternalFileResult): ReadProjectFileResult {
  if (result.status === "missing") {
    throw new Error(`File not found: ${result.path}`);
  }
  const base = {
    path: result.path,
    modifiedAtMs: result.modifiedAtMs,
  } as const;
  if (result.status === "ready") {
    return {
      ...base,
      status: "ready",
      ...(result.content !== undefined ? { content: result.content } : {}),
      ...(result.lineEnding !== undefined ? { lineEnding: result.lineEnding } : {}),
      ...(result.hasBom !== undefined ? { hasBom: result.hasBom } : {}),
    };
  }
  return {
    ...base,
    status: result.status,
    ...(result.contentBase64 !== undefined ? { contentBase64: result.contentBase64 } : {}),
    ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
  };
}

export type FileEditorOverlayMode = "modal" | "fullscreen";

export interface FileEditorRootContext {
  projectId: string;
  projectName: string;
  projectLocation: ProjectLocation;
  rootLabel: string;
  worktreePath?: string;
  remoteServerId?: string;
}

export interface FileEditorBuffer {
  path: string;
  status: ProjectFileReadStatus;
  modifiedAtMs: number;
  content: string;
  binaryContentBase64?: string;
  /** Size of a file shown in a viewer instead of the text editor. */
  sizeBytes?: number;
  savedContent: string;
  lineEnding: "lf" | "crlf";
  hasBom: boolean;
  isDirty: boolean;
  isLoading: boolean;
  /** Transient save lease; preserves dirty edits made during the write. */
  saveId?: symbol;
  /** Ephemeral identity retained when a pending read is moved to another path. */
  loadId?: symbol;
  gitDiff?: FileEditorGitDiffContext;
}

export interface FileEditorGitDiffContext {
  diff: string;
}

export interface FileEditorPendingReveal {
  path: string;
  lineNumber: number;
  /** Monotonic token so re-opening the same path at the same line re-triggers the reveal. */
  token: number;
}

interface FileEditorStoreState {
  rootContext: FileEditorRootContext | null;
  overlayMode: FileEditorOverlayMode | null;
  tabs: string[];
  activePath: string | null;
  previewTab: string | null;
  markdownPreviewPath: string | null;
  buffers: Record<string, FileEditorBuffer>;
  refreshToken: number;
  pendingReveal: FileEditorPendingReveal | null;
  setRootContext: (context: FileEditorRootContext | null) => void;
  clearSession: () => void;
  openFile: (
    path: string,
    mode?: FileEditorOverlayMode | null,
    preview?: boolean,
    options?: {
      lineNumber?: number;
      markdownPreview?: boolean;
      gitDiff?: FileEditorGitDiffContext;
    },
  ) => Promise<ReadProjectFileResult>;
  consumeReveal: (token: number) => void;
  pinTab: (path: string) => void;
  setOverlayMode: (mode: FileEditorOverlayMode | null) => void;
  setActivePath: (path: string | null) => void;
  /**
   * Toggle the active file's Markdown/SVG preview. Shared by the eye button and the
   * `editor.toggle-markdown-preview` keybinding so they can't diverge. No-op
   * unless the active file is Markdown or SVG.
   */
  toggleMarkdownPreview: () => void;
  /**
   * Switch to the adjacent open tab in `tabs` order, wrapping at the ends.
   * No-op with fewer than two tabs. Mirrors the tab strip's click-to-activate
   * ({@link setActivePath}).
   */
  cycleTab: (direction: "next" | "previous") => void;
  updateBuffer: (path: string, content: string) => void;
  discardFileChanges: (path: string) => void;
  saveFile: (path: string) => Promise<void>;
  closeTab: (path: string) => void;
  closeTabs: (paths: readonly string[]) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
  renamePath: (oldPath: string, nextPath: string) => void;
  removePath: (path: string) => void;
  bumpRefreshToken: () => void;
  refreshOpenBuffers: (onlyPath?: string) => Promise<void>;
}

// A burst of watcher events needs at most one follow-up read of the current root.
let activeRefresh:
  | { root: FileEditorRootContext; reads: Promise<unknown>; next?: Promise<void> }
  | undefined;

async function maybeStageResolvedConflict(
  rootContext: FileEditorRootContext,
  path: string,
  savedContent: string,
): Promise<void> {
  if (hasUnresolvedConflicts(savedContent)) return;

  const gitState = useGitStore.getState();
  const isWorktree = Boolean(rootContext.worktreePath);
  const storeKey = rootContext.worktreePath ?? rootContext.projectId;
  const status = isWorktree
    ? gitState.worktreeStatuses[rootContext.worktreePath as string]
    : gitState.statuses[rootContext.projectId];
  const wasConflicted = status?.conflictFiles?.some((file) => file.path === path) ?? false;
  if (!wasConflicted) return;

  gitState.optimisticStageFile(storeKey, path, isWorktree);
  try {
    await readBridge().gitStage({
      projectLocation: rootContext.projectLocation,
      filePath: path,
    });
  } catch (error) {
    captureRendererException(error, { featureArea: "git" });
    // Best-effort: a status refresh elsewhere will reconcile.
  }
}

function buildBuffer(result: ReadProjectFileResult): FileEditorBuffer {
  if (result.status !== "ready") {
    return {
      path: result.path,
      status: result.status,
      modifiedAtMs: result.modifiedAtMs,
      content: "",
      ...(result.contentBase64 !== undefined ? { binaryContentBase64: result.contentBase64 } : {}),
      ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
      savedContent: "",
      lineEnding: "lf",
      hasBom: false,
      isDirty: false,
      isLoading: false,
    };
  }

  return {
    path: result.path,
    status: "ready",
    modifiedAtMs: result.modifiedAtMs,
    content: result.content ?? "",
    savedContent: result.content ?? "",
    lineEnding: result.lineEnding ?? "lf",
    hasBom: result.hasBom ?? false,
    isDirty: false,
    isLoading: false,
  };
}

function withGitDiff(
  buffer: FileEditorBuffer,
  gitDiff: FileEditorGitDiffContext | undefined,
): FileEditorBuffer {
  const { gitDiff: _gitDiff, ...rest } = buffer;
  return gitDiff ? { ...rest, gitDiff } : rest;
}

function applyCloseTabs(
  state: FileEditorStoreState,
  targetPaths: readonly string[],
): Partial<FileEditorStoreState> {
  const closing = new Set(targetPaths.filter((path) => state.tabs.includes(path)));
  if (closing.size === 0) return {};

  const tabs = state.tabs.filter((tabPath) => !closing.has(tabPath));
  const buffers = Object.fromEntries(
    Object.entries(state.buffers).filter(([bufferPath]) => !closing.has(bufferPath)),
  );
  const nextActivePath =
    state.activePath && closing.has(state.activePath)
      ? (tabs[tabs.length - 1] ?? null)
      : state.activePath;

  return {
    tabs,
    buffers,
    activePath: nextActivePath,
    previewTab: state.previewTab && closing.has(state.previewTab) ? null : state.previewTab,
    markdownPreviewPath:
      state.markdownPreviewPath && closing.has(state.markdownPreviewPath)
        ? null
        : state.markdownPreviewPath,
    pendingReveal:
      state.pendingReveal && closing.has(state.pendingReveal.path) ? null : state.pendingReveal,
    overlayMode: tabs.length === 0 && state.overlayMode !== "fullscreen" ? null : state.overlayMode,
  };
}

function isRemoteFileEditorContext(
  rootContext: FileEditorRootContext,
): rootContext is FileEditorRootContext & { remoteServerId: string } {
  return typeof rootContext.remoteServerId === "string" && rootContext.remoteServerId.length > 0;
}

function normalizeRootContext(rootContext: FileEditorRootContext): FileEditorRootContext {
  if (!rootContext.remoteServerId) return rootContext;
  return {
    ...rootContext,
    projectLocation: {
      ...rootContext.projectLocation,
      remoteServerId: rootContext.remoteServerId,
    },
  };
}

const savedDigests = new WeakMap<FileEditorBuffer, string>();

async function changedBufferPaths(
  root: FileEditorRootContext,
  paths: string[],
  buffers: Record<string, FileEditorBuffer>,
) {
  const text = paths.filter((path) => !isExternalPath(path) && !fileMediaType(path));
  if (text.length < 2) return paths;
  const owner = root.projectLocation.remoteServerId ?? root.remoteServerId;
  // The host registry installs editor subscriptions during initialization.
  const { hostHandle } = await import("./entityHost");
  if (useFileEditorStore.getState().rootContext !== root) return [];
  const host = hostHandle(owner);
  if (!host?.isConnected()) return paths;
  const unchanged = new Set<string>();
  const location = unprojectProjectLocation(root.projectLocation);
  for (let start = 0; start < text.length; start += 32) {
    const batch = text.slice(start, start + 32);
    const revisions = await host
      .withClient((client) => client.projectFileRevisions(location, batch))
      .catch(() => null);
    if (!host.isCurrent()) return [];
    if (!revisions) break;
    for (const [index, revision] of revisions.entries()) {
      if (!revision || revision.path !== batch[index]) continue;
      const buffer = buffers[revision.path];
      if (!buffer || buffer.modifiedAtMs !== revision.modifiedAtMs) continue;
      const digest = savedDigests.get(buffer) ?? sha256Hex(buffer.savedContent);
      savedDigests.set(buffer, digest);
      if (digest === revision.sha256) unchanged.add(revision.path);
    }
  }
  return paths.filter((path) => !unchanged.has(path));
}

async function readFileForContext(
  rootContext: FileEditorRootContext,
  path: string,
): Promise<ReadProjectFileResult> {
  return isExternalPath(path)
    ? externalReadAsProjectResult(
        await readBridge().readExternalFile({
          projectLocation: rootContext.projectLocation,
          absolutePath: path,
        }),
      )
    : await readBridge().readProjectFile({
        projectLocation: rootContext.projectLocation,
        path,
      });
}

async function writeFileForContext(
  rootContext: FileEditorRootContext,
  path: string,
  content: string,
  baseModifiedAtMs: number,
): Promise<{ modifiedAtMs: number }> {
  return isExternalPath(path)
    ? await readBridge().writeExternalFile({
        projectLocation: rootContext.projectLocation,
        absolutePath: path,
        content,
        baseModifiedAtMs,
      })
    : await readBridge().writeProjectFile({
        projectLocation: rootContext.projectLocation,
        path,
        content,
        baseModifiedAtMs,
      });
}

/**
 * Compute the next tabs/buffers/previewTab state when opening a file.
 * Handles replacing the existing preview tab at the same position.
 */
function computeTabOpen(
  state: {
    tabs: string[];
    previewTab: string | null;
    buffers: Record<string, FileEditorBuffer>;
    overlayMode: FileEditorOverlayMode | null;
  },
  path: string,
  mode: FileEditorOverlayMode | null | undefined,
  preview: boolean,
) {
  const isAlreadyOpen = state.tabs.includes(path);
  const isCurrentPreview = state.previewTab === path;

  if (preview) {
    // If already open as a permanent tab, just activate — don't demote it
    if (isAlreadyOpen && !isCurrentPreview) {
      return {
        tabs: state.tabs,
        buffers: state.buffers,
        previewTab: state.previewTab,
        overlayMode: mode ?? state.overlayMode,
      };
    }

    const oldPreview = state.previewTab;
    let tabs = state.tabs;
    let buffers = state.buffers;

    if (oldPreview && oldPreview !== path) {
      // Replace old preview at the same position
      const idx = tabs.indexOf(oldPreview);
      tabs = tabs.filter((t) => t !== oldPreview);
      if (!tabs.includes(path)) {
        tabs = [...tabs.slice(0, idx), path, ...tabs.slice(idx)];
      }
      const { [oldPreview]: _, ...rest } = buffers;
      buffers = rest;
    } else if (!isAlreadyOpen) {
      tabs = [...tabs, path];
    }

    return {
      tabs,
      buffers,
      previewTab: path as string | null,
      overlayMode: mode ?? state.overlayMode,
    };
  }

  // Permanent open
  return {
    tabs: isAlreadyOpen ? state.tabs : [...state.tabs, path],
    buffers: state.buffers,
    previewTab: isCurrentPreview ? null : state.previewTab,
    overlayMode: mode ?? state.overlayMode,
  };
}

let revealTokenCounter = 0;

export const useFileEditorStore = create<FileEditorStoreState>((set, get) => ({
  rootContext: null,
  overlayMode: null,
  tabs: [],
  activePath: null,
  previewTab: null,
  markdownPreviewPath: null,
  buffers: {},
  refreshToken: 0,
  pendingReveal: null,
  setRootContext: (rootContext) => {
    const nextRootContext = rootContext ? normalizeRootContext(rootContext) : null;
    set((state) => {
      if (
        state.rootContext?.projectId === nextRootContext?.projectId &&
        state.rootContext?.worktreePath === nextRootContext?.worktreePath &&
        state.rootContext?.remoteServerId === nextRootContext?.remoteServerId
      ) {
        return {};
      }

      return {
        rootContext: nextRootContext,
        overlayMode: null,
        tabs: [],
        activePath: null,
        previewTab: null,
        markdownPreviewPath: null,
        buffers: {},
        pendingReveal: null,
        refreshToken: state.refreshToken + 1,
      };
    });
  },
  clearSession: () =>
    set((state) => ({
      rootContext: null,
      overlayMode: null,
      tabs: [],
      activePath: null,
      previewTab: null,
      markdownPreviewPath: null,
      buffers: {},
      pendingReveal: null,
      refreshToken: state.refreshToken + 1,
    })),
  consumeReveal: (token) =>
    set((state) =>
      state.pendingReveal && state.pendingReveal.token === token ? { pendingReveal: null } : {},
    ),
  async openFile(path, mode = "modal", preview = false, options) {
    const rootContext = get().rootContext;
    if (!rootContext) {
      throw new Error("No file editor context is active.");
    }

    // User-initiated opens of relative paths containing ".." (e.g. "../sibling/file"
    // from a worktree) are resolved to absolute against the active worktree root
    // so they route through the unrestricted external read path. This does not
    // affect the strict project-tree browser/search which continues to use
    // normalizeRelativePath on the supervisor.
    const openPath = resolvePathForFileOpen(rootContext, path);

    const lineNumber = options?.lineNumber;
    const markdownPreviewPath = options?.markdownPreview ? openPath : null;
    const reveal: FileEditorPendingReveal | null =
      lineNumber !== undefined && Number.isFinite(lineNumber) && lineNumber > 0
        ? { path: openPath, lineNumber, token: ++revealTokenCounter }
        : null;

    const existing = get().buffers[openPath];
    if (existing && !existing.isLoading) {
      set((state) => {
        const changes = computeTabOpen(state, openPath, mode, preview);
        return {
          ...changes,
          activePath: openPath,
          markdownPreviewPath,
          ...(reveal ? { pendingReveal: reveal } : {}),
          buffers: {
            ...changes.buffers,
            [openPath]: withGitDiff(existing, options?.gitDiff),
          },
        };
      });
      const cachedResult = {
        path: openPath,
        status: existing.status,
        modifiedAtMs: existing.modifiedAtMs,
        ...(existing.status === "ready"
          ? {
              content: existing.content,
              lineEnding: existing.lineEnding,
              hasBom: existing.hasBom,
            }
          : {}),
        ...(existing.binaryContentBase64 !== undefined
          ? { contentBase64: existing.binaryContentBase64 }
          : {}),
        ...(existing.sizeBytes !== undefined ? { sizeBytes: existing.sizeBytes } : {}),
      };
      return cachedResult;
    }

    const loadId = Symbol(openPath);
    const loadingBuffer = withGitDiff(
      {
        ...buildBuffer({ path: openPath, status: "ready", modifiedAtMs: 0 }),
        isLoading: true,
        loadId,
      },
      options?.gitDiff,
    );
    set((state) => {
      const changes = computeTabOpen(state, openPath, mode, preview);
      return {
        ...changes,
        activePath: openPath,
        markdownPreviewPath,
        ...(reveal ? { pendingReveal: reveal } : {}),
        buffers: {
          ...changes.buffers,
          [openPath]: loadingBuffer,
        },
      };
    });

    const currentLoad = () => {
      const state = get();
      if (state.rootContext !== rootContext) return undefined;
      return Object.entries(state.buffers).find(([, buffer]) => buffer.loadId === loadId);
    };
    let readPath = openPath;
    let attemptBuffer = loadingBuffer;
    for (;;) {
      try {
        const result = await readFileForContext(rootContext, readPath);
        const current = currentLoad();
        if (!current) return result;
        const [currentPath] = current;
        const remappedResult = { ...result, path: currentPath };
        set((state) => ({
          buffers: {
            ...state.buffers,
            [currentPath]: withGitDiff(buildBuffer(remappedResult), options?.gitDiff),
          },
        }));
        try {
          captureProductEvent("file.opened", {
            overlay_mode: mode ?? "unchanged",
            source: isExternalPath(currentPath) ? "external" : "project",
          });
        } catch (error) {
          captureRendererException(error, { featureArea: "analytics" });
        }
        return remappedResult;
      } catch (error) {
        const current = currentLoad();
        if (!current) throw error;
        const [currentPath, currentBuffer] = current;
        // A rename may make the old-path request fail. Retry only after an
        // actual move of this same load, including a move away and back.
        if (currentBuffer !== attemptBuffer) {
          readPath = currentPath;
          attemptBuffer = currentBuffer;
          continue;
        }
        // Closing the last tab also dismisses the otherwise empty inline panel.
        get().closeTab(currentPath);
        throw error;
      }
    }
  },
  pinTab: (path) => set((state) => (state.previewTab === path ? { previewTab: null } : {})),
  setOverlayMode: (overlayMode) => set({ overlayMode }),
  setActivePath: (activePath) => set({ activePath }),
  toggleMarkdownPreview: () =>
    set((state) => {
      const path = state.activePath;
      if (!path || !(isMarkdownFile(path) || isSvgFile(path))) return {};
      return {
        markdownPreviewPath: state.markdownPreviewPath === path ? null : path,
      };
    }),
  cycleTab: (direction) =>
    set((state) => {
      if (state.tabs.length < 2) return {};
      const currentIndex = state.activePath ? state.tabs.indexOf(state.activePath) : -1;
      const delta = direction === "next" ? 1 : -1;
      // With no active tab, step from the edge so "next" lands on the first tab
      // and "previous" on the last.
      const from = currentIndex === -1 ? (direction === "next" ? -1 : 0) : currentIndex;
      const nextPath = state.tabs[(from + delta + state.tabs.length) % state.tabs.length];
      return nextPath && nextPath !== state.activePath ? { activePath: nextPath } : {};
    }),
  updateBuffer: (path, content) =>
    set((state) => {
      const buffer = state.buffers[path];
      if (!buffer || buffer.status !== "ready" || buffer.isLoading) return {};
      return {
        // Editing a preview tab promotes it to permanent
        previewTab: state.previewTab === path ? null : state.previewTab,
        buffers: {
          ...state.buffers,
          [path]: {
            ...buffer,
            content,
            isDirty: content !== buffer.savedContent,
          },
        },
      };
    }),
  discardFileChanges: (path) =>
    set((state) => {
      const buffer = state.buffers[path];
      if (!buffer || buffer.status !== "ready" || !buffer.isDirty) return {};
      return {
        buffers: {
          ...state.buffers,
          [path]: {
            ...buffer,
            content: buffer.savedContent,
            isDirty: false,
          },
        },
      };
    }),
  async saveFile(path) {
    const rootContext = get().rootContext;
    const buffer = get().buffers[path];
    if (
      !rootContext ||
      !buffer ||
      buffer.status !== "ready" ||
      buffer.isLoading ||
      buffer.saveId ||
      !buffer.isDirty
    ) {
      return;
    }

    const savedContent = buffer.content;
    const refreshToken = get().refreshToken;
    let refreshPath: string | undefined;
    const isRemoteContext = isRemoteFileEditorContext(rootContext);
    const saveId = Symbol(path);
    set((state) => ({ buffers: { ...state.buffers, [path]: { ...buffer, saveId } } }));
    try {
      const result = await writeFileForContext(
        rootContext,
        path,
        savedContent,
        buffer.modifiedAtMs,
      );
      if (get().rootContext !== rootContext) return;
      const acknowledgedEntry = Object.entries(get().buffers).find(
        ([, entry]) => entry.saveId === saveId,
      );
      const acknowledgedPath = acknowledgedEntry?.[0];
      const acknowledgedBuffer = acknowledgedEntry?.[1];
      // A close/reopen or another completed operation may have installed a newer
      // baseline. Typed edits may differ, but this save only owns its old baseline.
      if (
        !acknowledgedPath ||
        !acknowledgedBuffer ||
        acknowledgedBuffer.status !== "ready" ||
        acknowledgedBuffer.modifiedAtMs !== buffer.modifiedAtMs ||
        acknowledgedBuffer.savedContent !== buffer.savedContent
      ) {
        return;
      }

      set((state) => {
        const current = state.buffers[acknowledgedPath];
        if (!current || current.status !== "ready") return {};
        return {
          buffers: {
            ...state.buffers,
            [acknowledgedPath]: {
              ...current,
              modifiedAtMs: result.modifiedAtMs,
              // The server acknowledged the submitted text, not edits made
              // while the request was pending. Keep those newer edits dirty.
              savedContent,
              isDirty: current.content !== savedContent,
            },
          },
        };
      });

      // The watcher skips dirty buffers. A second writer may already have
      // changed this file before the save acknowledgment arrived.
      if (get().refreshToken !== refreshToken && acknowledgedBuffer.content === savedContent) {
        refreshPath = acknowledgedPath;
      }
      if (!isRemoteContext) {
        void maybeStageResolvedConflict(rootContext, acknowledgedPath, savedContent);
      }
    } finally {
      set((state) => {
        if (state.rootContext !== rootContext) return {};
        const savedEntry = Object.entries(state.buffers).find(
          ([, entry]) => entry.saveId === saveId,
        );
        if (!savedEntry) return {};
        const [savedPath, current] = savedEntry;
        const { saveId: _finished, ...ready } = current;
        return { buffers: { ...state.buffers, [savedPath]: ready } };
      });
    }
    if (refreshPath && get().rootContext === rootContext)
      void get().refreshOpenBuffers(refreshPath);
  },
  closeTab: (path) =>
    set((state) => {
      if (!state.tabs.includes(path)) return {};
      return applyCloseTabs(state, [path]);
    }),
  closeTabs: (paths) =>
    set((state) => {
      if (paths.length === 0) return {};
      return applyCloseTabs(state, paths);
    }),
  reorderTabs: (fromIndex, toIndex) =>
    set((state) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.tabs.length ||
        toIndex >= state.tabs.length
      )
        return {};
      const tabs = [...state.tabs];
      const moved = tabs.splice(fromIndex, 1)[0];
      if (!moved) return {};
      tabs.splice(toIndex, 0, moved);
      return { tabs };
    }),
  renamePath: (oldPath, nextPath) =>
    set((state) => {
      const nextBuffers = { ...state.buffers };

      for (const [bufferPath, buffer] of Object.entries(state.buffers)) {
        if (bufferPath !== oldPath && !bufferPath.startsWith(`${oldPath}/`)) {
          continue;
        }
        delete nextBuffers[bufferPath];
        const remappedPath =
          bufferPath === oldPath ? nextPath : `${nextPath}/${bufferPath.slice(oldPath.length + 1)}`;
        nextBuffers[remappedPath] = { ...buffer, path: remappedPath };
      }

      const remapPath = (p: string | null): string | null => {
        if (!p) return p;
        if (p === oldPath) return nextPath;
        if (p.startsWith(`${oldPath}/`)) return `${nextPath}/${p.slice(oldPath.length + 1)}`;
        return p;
      };

      return {
        buffers: nextBuffers,
        tabs: state.tabs.map((tabPath) => remapPath(tabPath)!),
        activePath: remapPath(state.activePath),
        previewTab: remapPath(state.previewTab),
        markdownPreviewPath: remapPath(state.markdownPreviewPath),
        pendingReveal: state.pendingReveal
          ? {
              ...state.pendingReveal,
              path: remapPath(state.pendingReveal.path) ?? state.pendingReveal.path,
            }
          : null,
        refreshToken: state.refreshToken + 1,
      };
    }),
  removePath: (path) =>
    set((state) => {
      const tabs = state.tabs.filter(
        (tabPath) => tabPath !== path && !tabPath.startsWith(`${path}/`),
      );
      const buffers = Object.fromEntries(
        Object.entries(state.buffers).filter(
          ([bufferPath]) => bufferPath !== path && !bufferPath.startsWith(`${path}/`),
        ),
      );
      const previewRemoved = state.previewTab === path || state.previewTab?.startsWith(`${path}/`);
      const markdownPreviewRemoved =
        state.markdownPreviewPath === path || state.markdownPreviewPath?.startsWith(`${path}/`);
      return {
        tabs,
        buffers,
        activePath:
          state.activePath === path || state.activePath?.startsWith(`${path}/`)
            ? (tabs[tabs.length - 1] ?? null)
            : state.activePath,
        previewTab: previewRemoved ? null : state.previewTab,
        markdownPreviewPath: markdownPreviewRemoved ? null : state.markdownPreviewPath,
        overlayMode:
          tabs.length === 0 && state.overlayMode !== "fullscreen" ? null : state.overlayMode,
        refreshToken: state.refreshToken + 1,
      };
    }),
  bumpRefreshToken: () => set((state) => ({ refreshToken: state.refreshToken + 1 })),
  async refreshOpenBuffers(onlyPath) {
    const { rootContext, buffers } = get();
    if (!rootContext) return;

    if (activeRefresh?.root === rootContext) {
      activeRefresh.next ??= activeRefresh.reads.then(async () => {
        if (get().rootContext === rootContext) await get().refreshOpenBuffers();
      });
      return activeRefresh.next;
    }

    const paths = Object.entries(buffers)
      .filter(
        ([path, buf]) =>
          (!onlyPath || path === onlyPath) &&
          (buf.status === "ready" || fileMediaType(path)) &&
          !buf.isDirty &&
          !buf.isLoading,
      )
      .map(([p]) => p);

    if (paths.length === 0) return;

    const readPaths = (changedPaths: string[]) =>
      Promise.allSettled(
        changedPaths.map((path) =>
          readFileForContext(rootContext, path).then((result) => ({ path, result })),
        ),
      );
    const reads =
      paths.length === 1
        ? readPaths(paths)
        : changedBufferPaths(rootContext, paths, buffers).then(readPaths);
    const refresh: NonNullable<typeof activeRefresh> = { root: rootContext, reads };
    activeRefresh = refresh;
    const results = await reads;
    if (activeRefresh === refresh) activeRefresh = undefined;
    if (get().rootContext !== rootContext) return;

    set((state) => {
      let changed = false;
      const nextBuffers = { ...state.buffers };

      for (const entry of results) {
        if (entry.status !== "fulfilled") continue;
        const { path, result } = entry.value;
        const current = nextBuffers[path];
        // Skip if the buffer was modified by the user while we were reading
        if (
          !current ||
          current !== buffers[path] ||
          current.isDirty ||
          (current.status !== "ready" && !fileMediaType(path))
        )
          continue;

        // Media reads expose status/mtime and may include size on older hosts. Identical
        // metadata keeps buffer/map identity; disk changes invalidate the preview.
        if (
          fileMediaType(path) &&
          result.status !== "ready" &&
          result.status === current.status &&
          result.modifiedAtMs === current.modifiedAtMs &&
          result.sizeBytes === current.sizeBytes
        )
          continue;

        // Fast path: on-disk content matches what the editor shows. Refresh
        // mtime/savedContent in-place so the next compare short-circuits,
        // but don't swap the buffer object out from under Monaco — a prop
        // change there drops focus and causes a visible blink.
        if (result.status === "ready" && result.content === current.content) {
          if (
            result.modifiedAtMs !== current.modifiedAtMs ||
            result.content !== current.savedContent
          ) {
            nextBuffers[path] = {
              ...current,
              modifiedAtMs: result.modifiedAtMs,
              savedContent: result.content,
            };
            changed = true;
          }
          continue;
        }

        nextBuffers[path] = withGitDiff(buildBuffer(result), current.gitDiff);
        changed = true;
      }

      return changed ? { buffers: nextBuffers } : {};
    });
  },
}));

/** Local watcher events and paired host signals share the editor's dirty-buffer protection. */
export function refreshWatchedFiles(projectId: string, worktreePath?: string) {
  const editor = useFileEditorStore.getState();
  const root = editor.rootContext;
  if (!root || root.projectId !== projectId || root.worktreePath !== worktreePath) return;
  editor.bumpRefreshToken();
  void editor.refreshOpenBuffers();
}
