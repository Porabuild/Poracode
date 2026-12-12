import { useEffect, useState } from "react";
import { toast } from "@heroui/react";
import type { ProjectTreeEntry } from "@/shared/contracts";
import { getBasename } from "@/shared/pathUtils";
import { resolveSearchConfig } from "@/shared/searchExclude";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useFileEditorStore, type FileEditorRootContext } from "@/renderer/state/fileEditorStore";
import { useProjectTreeStore } from "@/renderer/state/projectTreeStore";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { resolveAbsolutePath } from "@/renderer/utils/resolveAbsolutePath";
import {
  getParentPath,
  optimisticCreate,
  optimisticMove,
  optimisticRemove,
} from "./projectTreeOptimistic";
import { isMissingPathError, useProjectTreeReloads } from "./useProjectTreeReloads";

export interface TreeDraftState {
  mode: "create" | "rename";
  type: "file" | "directory";
  parentPath: string;
  path?: string;
  value: string;
}

export function useProjectTree(props: {
  rootContext: FileEditorRootContext;
  onSelectFile: (path: string) => void;
  onPinFile?: (path: string) => void;
  visible?: boolean;
}) {
  const remoteServerId = props.rootContext.remoteServerId;
  const refreshToken = useFileEditorStore((state) => state.refreshToken);
  const rootKey = `${props.rootContext.projectId}:${props.rootContext.worktreePath ?? ""}`;

  const [stateRootKey, setStateRootKey] = useState(rootKey);
  const [searchQuery, setSearchQueryState] = useState("");
  const [searchResults, setSearchResults] = useState<ProjectTreeEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [draft, setDraft] = useState<TreeDraftState | null>(null);

  const globalUseIgnoreFiles = useHostSetting(remoteServerId, "searchUseIgnoreFiles");
  const globalExclude = useHostSetting(remoteServerId, "searchExclude");
  const projectSearchSettings = useAppStore(
    (s) => s.projects.find((p) => p.id === props.rootContext.projectId)?.searchSettings,
  );

  const { reloadPaths, refresh, invalidatePendingLoads } = useProjectTreeReloads(
    props.rootContext.projectLocation,
    rootKey,
    refreshToken,
    props.visible ?? true,
  );

  if (stateRootKey !== rootKey) {
    setStateRootKey(rootKey);
    setDraft(null);
    setSearchQuery("");
  }

  function setSearchQuery(query: string) {
    setSearchQueryState(query);
    setSearchLoading(Boolean(query.trim()));
    if (!query.trim()) setSearchResults([]);
  }

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      useProjectTreeStore.getState().setCommittedSearchQuery("");
      return;
    }

    const handle = setTimeout(() => {
      setSearchLoading(true);
      useProjectTreeStore.getState().setCommittedSearchQuery(trimmed);
      const searchConfig = resolveSearchConfig({
        globalUseIgnoreFiles,
        globalExclude,
        projectUseIgnoreFiles: projectSearchSettings?.useIgnoreFiles,
        projectExclude: projectSearchSettings?.exclude,
      });
      void readBridge()
        .searchProjectTree({
          projectLocation: props.rootContext.projectLocation,
          query: searchQuery,
          limit: 50,
          searchConfig,
        })
        .then((result) => setSearchResults(result.entries))
        .catch(() => setSearchResults([]))
        .finally(() => setSearchLoading(false));
    }, 120);

    return () => clearTimeout(handle);
  }, [
    props.rootContext.projectLocation,
    searchQuery,
    globalUseIgnoreFiles,
    globalExclude,
    projectSearchSettings,
  ]);

  async function toggleDirectory(path: string) {
    const treeStore = useProjectTreeStore.getState();
    const isExpanded = treeStore.expandedPaths[path] ?? false;
    treeStore.toggleExpanded(path);
    if (!isExpanded && !(path in treeStore.directoryEntries) && !treeStore.loadingPaths[path]) {
      await reloadPaths([path]);
    }
  }

  function ensureActiveBufferCanChange(nextPath: string): boolean {
    const store = useFileEditorStore.getState();
    const activePath = store.activePath;
    const activeBuffer = activePath ? store.buffers[activePath] : undefined;
    if (
      !activePath ||
      activePath === nextPath ||
      !activeBuffer ||
      activeBuffer.status !== "ready" ||
      !activeBuffer.isDirty
    ) {
      return true;
    }
    if (!window.confirm(`Discard unsaved changes in ${activePath}?`)) {
      return false;
    }
    store.discardFileChanges(activePath);
    return true;
  }

  async function handleSelectFile(path: string) {
    if (!ensureActiveBufferCanChange(path)) return;
    props.onSelectFile(path);
  }

  async function handleCopyAbsolutePath(path: string) {
    await navigator.clipboard.writeText(
      resolveAbsolutePath(props.rootContext.projectLocation, path),
    );
  }

  /** Reopens the inline input after a failed commit so the name can be corrected. */
  function restoreDraft(draftToRestore: TreeDraftState, startGeneration: number) {
    if (useProjectTreeStore.getState().generation !== startGeneration) return;
    setDraft((current) => current ?? draftToRestore);
  }

  async function handleCreateEntry(parentPath: string, type: "file" | "directory", name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const nextPath = parentPath ? `${parentPath}/${trimmed}` : trimmed;
    const previousDraft: TreeDraftState = { mode: "create", type, parentPath, value: trimmed };
    const startGeneration = useProjectTreeStore.getState().generation;
    invalidatePendingLoads();
    setDraft(null);
    const rollback = optimisticCreate({
      name: trimmed,
      path: nextPath,
      type,
      ...(type === "directory" ? { hasChildren: false } : {}),
    });
    try {
      await readBridge().createProjectEntry({
        projectLocation: props.rootContext.projectLocation,
        path: nextPath,
        type,
      });
    } catch (error) {
      rollback();
      restoreDraft(previousDraft, startGeneration);
      void reloadPaths([parentPath]);
      throw error;
    }
    invalidatePendingLoads();
    useFileEditorStore.getState().bumpRefreshToken();
    if (type === "file") {
      await handleSelectFile(nextPath);
      props.onPinFile?.(nextPath);
    }
  }

  async function runOptimisticMove(params: {
    from: string;
    to: string;
    reloadTargets: readonly string[];
    commit: () => Promise<void>;
    onRollback?: () => void;
  }) {
    const { from, to, reloadTargets, commit, onRollback } = params;
    invalidatePendingLoads();
    const rollbackTree = optimisticMove(from, to);
    try {
      await commit();
    } catch (error) {
      rollbackTree?.();
      onRollback?.();
      void reloadPaths([...reloadTargets]);
      throw error;
    }
    invalidatePendingLoads();
    // Remap open editor tabs and bump refreshToken only after the host confirms:
    // an optimistic renamePath would overwrite an existing open buffer on EEXIST
    // and start a 275ms reload timer before a slow remote rename finishes.
    useFileEditorStore.getState().renamePath(from, to);
  }

  async function handleRenameEntry(path: string, nextName: string) {
    const trimmed = nextName.trim();
    if (!trimmed) return;
    const parentPath = getParentPath(path);
    const nextPath = parentPath ? `${parentPath}/${trimmed}` : trimmed;
    const previousDraft = draft?.path === path ? draft : undefined;
    const startGeneration = useProjectTreeStore.getState().generation;
    setDraft(null);
    await runOptimisticMove({
      from: path,
      to: nextPath,
      reloadTargets: [parentPath],
      commit: () =>
        readBridge().renameProjectEntry({
          projectLocation: props.rootContext.projectLocation,
          path,
          nextName: trimmed,
        }),
      onRollback: () => {
        if (previousDraft) restoreDraft({ ...previousDraft, value: trimmed }, startGeneration);
      },
    });
  }

  async function handleDeleteEntry(entry: ProjectTreeEntry) {
    if (!window.confirm(`Delete ${entry.path}?`)) return;
    const parentPath = getParentPath(entry.path);
    invalidatePendingLoads();
    const rollback = optimisticRemove(entry.path);
    try {
      await readBridge()
        .deleteProjectEntry({
          projectLocation: props.rootContext.projectLocation,
          path: entry.path,
        })
        .catch((error: unknown) => {
          if (!isMissingPathError(error)) throw error;
        });
    } catch (error) {
      rollback();
      void reloadPaths([parentPath]);
      throw error;
    }
    invalidatePendingLoads();
    // Open tabs close only once the host confirms: a failed delete must not discard unsaved edits.
    useFileEditorStore.getState().removePath(entry.path);
    if (entry.type === "directory") {
      useProjectTreeStore.getState().setDirectoryEntries({ [entry.path]: [] });
    }
    await reloadPaths([parentPath]);
  }

  async function handleMovePath(sourcePath: string, nextParentPath: string) {
    const currentName = getBasename(sourcePath);
    if (!currentName) return;
    const nextPath = nextParentPath ? `${nextParentPath}/${currentName}` : currentName;
    const sourceParentPath = getParentPath(sourcePath);
    await runOptimisticMove({
      from: sourcePath,
      to: nextPath,
      reloadTargets: [sourceParentPath, nextParentPath],
      commit: () =>
        readBridge().moveProjectEntry({
          projectLocation: props.rootContext.projectLocation,
          path: sourcePath,
          nextParentPath,
        }),
    });
  }

  function expandAncestors(path: string) {
    const parts = path.split("/");
    let cursor = "";
    const pathsToExpand = [""];
    const pathsToLoad = [""];
    for (let index = 0; index < parts.length - 1; index += 1) {
      cursor = cursor ? `${cursor}/${parts[index]}` : parts[index]!;
      pathsToExpand.push(cursor);
      pathsToLoad.push(cursor);
    }
    useProjectTreeStore.getState().expandMany(pathsToExpand);
    const treeStore = useProjectTreeStore.getState();
    void reloadPaths(
      pathsToLoad.filter(
        (ancestorPath) =>
          !(ancestorPath in treeStore.directoryEntries) && !treeStore.loadingPaths[ancestorPath],
      ),
    );
  }

  function openSearchResult(entry: ProjectTreeEntry) {
    expandAncestors(entry.path);
    setSearchQuery("");
    setSearchResults([]);
    if (entry.type === "directory") {
      useProjectTreeStore.getState().setExpanded(entry.path, true);
      void reloadPaths([entry.path]);
      return;
    }
    void handleSelectFile(entry.path);
  }

  async function handleEntryAction(entry: ProjectTreeEntry, action: string) {
    try {
      if (action === "reveal") {
        if (remoteServerId) return;
        await readBridge().revealProjectEntry({
          projectLocation: props.rootContext.projectLocation,
          path: entry.path,
        });
        return;
      }
      if (action === "copy-path") {
        await handleCopyAbsolutePath(entry.path);
        return;
      }
      if (action === "copy-relative-path") {
        await navigator.clipboard.writeText(entry.path);
        return;
      }
      if (action === "rename") {
        setDraft({
          mode: "rename",
          type: entry.type,
          parentPath: entry.path.includes("/")
            ? entry.path.slice(0, entry.path.lastIndexOf("/"))
            : "",
          path: entry.path,
          value: entry.name,
        });
        return;
      }
      if (action === "delete") {
        await handleDeleteEntry(entry);
        return;
      }
      if (action === "new-file") {
        useProjectTreeStore.getState().setExpanded(entry.path, true);
        setDraft({
          mode: "create",
          type: "file",
          parentPath: entry.path,
          value: "",
        });
        void reloadPaths([entry.path]);
        return;
      }
      if (action === "new-folder") {
        useProjectTreeStore.getState().setExpanded(entry.path, true);
        setDraft({
          mode: "create",
          type: "directory",
          parentPath: entry.path,
          value: "",
        });
        void reloadPaths([entry.path]);
      }
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleRootAction(action: string) {
    try {
      if (action === "reveal-root") {
        if (remoteServerId) return;
        await readBridge().revealProjectEntry({
          projectLocation: props.rootContext.projectLocation,
          path: "",
        });
        return;
      }
      if (action === "new-file") {
        setDraft({ mode: "create", type: "file", parentPath: "", value: "" });
        return;
      }
      if (action === "new-folder") {
        setDraft({ mode: "create", type: "directory", parentPath: "", value: "" });
        return;
      }
      if (action === "collapse-all") {
        const treeStore = useProjectTreeStore.getState();
        treeStore.collapseAll();
        treeStore.clearDirectoryEntries();
        await reloadPaths([""]);
        return;
      }
      if (action === "refresh") {
        await refresh();
        void useFileEditorStore.getState().refreshOpenBuffers();
      }
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : String(error));
    }
  }

  return {
    searchQuery,
    setSearchQuery,
    searchResults,
    searchLoading,
    draft,
    setDraft,
    toggleDirectory,
    handleSelectFile,
    handleCreateEntry,
    handleRenameEntry,
    handleMovePath,
    handleEntryAction,
    handleRootAction,
    openSearchResult,
  };
}
