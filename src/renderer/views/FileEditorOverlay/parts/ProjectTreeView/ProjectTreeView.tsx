import { useEffect, useRef, useState } from "react";
import { Tooltip, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { CopyMinus, FilePlus, FolderOpen, FolderPlus, RefreshCw, Search, X } from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { ProjectTreeEntry } from "@/shared/contracts";
import { ContextMenu, PixelLoader } from "@/renderer/components/common";
import { useMobileBackHandler } from "@/renderer/components/common/mobileSheetStack";
import { getEntryIconUrl } from "@/renderer/components/common/fileIcons";
import { MobilePageBottomAction } from "@/renderer/components/layout/MobilePageBottomActions";
import {
  panelHeaderIconButtonClass,
  sidebarBodyScrollClass,
} from "@/renderer/components/layout/sidebarChrome";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { useKeyboardVisibilityOffset } from "@/renderer/components/mobileComposer/useKeyboardOffset";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useFindFocusStore } from "@/renderer/state/findFocusStore";
import type { FileEditorRootContext } from "@/renderer/state/fileEditorStore";
import { useIsTabActive, useIsPathOpenInTab } from "@/renderer/state/fileEditorSelectors";
import {
  useIsDropTarget,
  useIsPathLoading,
  useProjectTreeStore,
} from "@/renderer/state/projectTreeStore";
import { InlineDraftRow } from "./parts/InlineDraftRow";
import { ProjectTreeCreateMenu } from "./parts/ProjectTreeCreateMenu";
import { TreeEntryRow } from "./parts/TreeEntryRow";
import { useProjectTree } from "./parts/useProjectTree";
import type { TreeDraftState } from "./parts/useProjectTree";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";

type ProjectTreeRow =
  | { kind: "entry"; entry: ProjectTreeEntry; depth: number }
  | { kind: "draft"; parentPath: string; draft: TreeDraftState; depth: number }
  | { kind: "loading"; parentPath: string; depth: number };

export function ProjectTreeView(props: {
  rootContext: FileEditorRootContext;
  onSelectFile: (path: string) => void;
  onPinFile?: (path: string) => void;
  compact?: boolean;
  compactActionsVisible?: boolean;
  visible?: boolean;
  /** Hide the toolbar collapse button when the parent sheet header owns it. */
  hideCollapseButton?: boolean;
}) {
  const { t } = useLingui();
  const tree = useProjectTree(props);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [compactSearchOpen, setCompactSearchOpen] = useState(false);
  const compactSearchBlurTimerRef = useRef(0);
  const compactSearchSawKeyboardRef = useRef(false);
  const keyboardVisibilityOffset = useKeyboardVisibilityOffset();
  const setSearchQuery = tree.setSearchQuery;
  const hasSearchQuery = tree.searchQuery.trim().length > 0;
  const treeFocusToken = useFindFocusStore((state) => state.treeFocusToken);
  const lastTreeFocusToken = useRef(treeFocusToken);
  const backHandlerActive = Boolean(
    props.compact &&
    compactSearchOpen &&
    props.visible !== false &&
    props.compactActionsVisible !== false,
  );
  useMobileBackHandler(backHandlerActive, () => {
    window.clearTimeout(compactSearchBlurTimerRef.current);
    compactSearchSawKeyboardRef.current = false;
    setCompactSearchOpen(false);
    setSearchQuery("");
  });
  useEffect(() => {
    if (treeFocusToken === lastTreeFocusToken.current) return;
    lastTreeFocusToken.current = treeFocusToken;
    if (props.compact) {
      setCompactSearchOpen(true);
    } else {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [props.compact, treeFocusToken]);
  useEffect(() => {
    if (!props.compact || !compactSearchOpen) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [compactSearchOpen, props.compact]);
  useEffect(() => {
    if (!props.compact || !compactSearchOpen) {
      compactSearchSawKeyboardRef.current = false;
      return;
    }
    if (keyboardVisibilityOffset > 0) {
      compactSearchSawKeyboardRef.current = true;
      return;
    }
    if (!compactSearchSawKeyboardRef.current || hasSearchQuery) return;
    compactSearchSawKeyboardRef.current = false;
    setCompactSearchOpen(false);
    setSearchQuery("");
  }, [compactSearchOpen, hasSearchQuery, keyboardVisibilityOffset, props.compact, setSearchQuery]);
  useEffect(
    () => () => {
      window.clearTimeout(compactSearchBlurTimerRef.current);
    },
    [],
  );
  const rootIsDropTarget = useIsDropTarget("");
  const rootLoading = useIsPathLoading("");
  const { setScrollContainer, scrollRef, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    maxFadePx: 10,
  });
  const directoryEntries = useProjectTreeStore((s) => s.directoryEntries);
  const expandedPaths = useProjectTreeStore((s) => s.expandedPaths);
  const loadingPaths = useProjectTreeStore((s) => s.loadingPaths);
  const isAnyDirectoryLoaded = useProjectTreeStore(
    (s) => Object.keys(s.directoryEntries).length > 0,
  );
  const rows = flattenProjectTreeRows({
    directoryEntries,
    expandedPaths,
    loadingPaths,
    draft: tree.draft,
  });
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (props.compact ? 48 : 24),
    overscan: 16,
  });

  return (
    <ContextMenu
      items={[
        // Only this machine's files can be revealed in its file explorer.
        ...(!hostRunsOnThisMachine(props.rootContext)
          ? []
          : [
              {
                id: "reveal-root",
                label: t`Reveal in File Explorer`,
                icon: <FolderOpen className="size-3.5" />,
              },
            ]),
        { id: "new-file", label: t`New File`, icon: <FilePlus className="size-3.5" /> },
        { id: "new-folder", label: t`New Folder`, icon: <FolderPlus className="size-3.5" /> },
        {
          id: "collapse-all",
          label: t`Collapse All`,
          icon: <CopyMinus className="size-3.5" />,
        },
        { id: "refresh", label: t`Refresh`, icon: <RefreshCw className="size-3.5" /> },
      ]}
      onAction={(action) => {
        void tree.handleRootAction(action);
      }}
    >
      <div
        className={`flex h-full min-h-0 flex-col bg-inherit ${props.compact ? "m-project-tree--touch" : ""}`}
        data-has-toolbar={!props.compact || compactSearchOpen ? "true" : undefined}
        onDragOver={(event) => {
          event.preventDefault();
          useProjectTreeStore.getState().setDropTargetPath("");
        }}
        onDragLeave={() => {
          if (useProjectTreeStore.getState().dropTargetPath === "") {
            useProjectTreeStore.getState().setDropTargetPath(null);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          useProjectTreeStore.getState().setDropTargetPath(null);
          const payload = event.dataTransfer.getData("application/poracode-project-tree");
          if (!payload) return;
          try {
            const { path } = JSON.parse(payload) as { path: string };
            void tree
              .handleMovePath(path, "")
              .catch((error) =>
                toast.danger(error instanceof Error ? error.message : String(error)),
              );
          } catch {
            // ignore malformed drops
          }
        }}
      >
        {props.compact && props.compactActionsVisible ? (
          <>
            <MobilePageBottomAction side="left">
              <Tooltip delay={200}>
                <Tooltip.Trigger>
                  <MobileCircleButton
                    aria-label={compactSearchOpen ? t`Clear search` : t`Search files`}
                    className="text-muted"
                    onPress={() => {
                      window.clearTimeout(compactSearchBlurTimerRef.current);
                      if (compactSearchOpen) {
                        setSearchQuery("");
                        setCompactSearchOpen(false);
                        return;
                      }
                      setCompactSearchOpen(true);
                    }}
                  >
                    {compactSearchOpen ? <X className="size-4" /> : <Search className="size-4" />}
                  </MobileCircleButton>
                </Tooltip.Trigger>
                <Tooltip.Content placement="top">
                  {compactSearchOpen ? <Trans>Clear search</Trans> : <Trans>Search files</Trans>}
                </Tooltip.Content>
              </Tooltip>
            </MobilePageBottomAction>
            <MobilePageBottomAction side="right">
              <ProjectTreeCreateMenu
                compact={props.compact}
                onCreate={(type) =>
                  void tree.handleRootAction(type === "file" ? "new-file" : "new-folder")
                }
              />
            </MobilePageBottomAction>
          </>
        ) : null}

        {!props.compact || compactSearchOpen ? (
          <div
            className={`m-project-tree__toolbar flex items-center gap-1.5 px-0 pb-1 ${
              props.compact ? "pt-1" : "pt-0"
            }`}
          >
            <div
              data-poracode-find-scope="tree"
              className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-3xl bg-[color-mix(in_oklab,var(--foreground)_4%,transparent)] px-2.5 text-muted transition-colors hover:bg-[color-mix(in_oklab,var(--foreground)_6%,transparent)] hover:text-foreground focus-within:bg-[color-mix(in_oklab,var(--foreground)_8%,transparent)] focus-within:text-foreground"
            >
              <Search className="size-3.5 shrink-0 text-muted/80" />
              <input
                ref={searchInputRef}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted/80"
                placeholder={t`Search files`}
                value={tree.searchQuery}
                onChange={(event) => tree.setSearchQuery(event.target.value)}
                onFocus={() => window.clearTimeout(compactSearchBlurTimerRef.current)}
                onBlur={(event) => {
                  if (!props.compact || hasSearchQuery) return;
                  const nextTarget = event.relatedTarget;
                  if (
                    nextTarget instanceof Element &&
                    nextTarget.closest('[data-poracode-find-scope="tree"]')
                  ) {
                    return;
                  }
                  window.clearTimeout(compactSearchBlurTimerRef.current);
                  compactSearchBlurTimerRef.current = window.setTimeout(() => {
                    const active = document.activeElement;
                    if (
                      active instanceof Element &&
                      active !== event.target &&
                      active.closest('[data-poracode-find-scope="tree"]')
                    ) {
                      return;
                    }
                    compactSearchSawKeyboardRef.current = false;
                    setCompactSearchOpen(false);
                    setSearchQuery("");
                  }, 0);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && tree.searchQuery) {
                    event.preventDefault();
                    tree.setSearchQuery("");
                  }
                }}
              />
              {tree.searchQuery && (
                <button
                  type="button"
                  aria-label={t`Clear search`}
                  onClick={() => tree.setSearchQuery("")}
                  className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
            {!props.compact && !props.hideCollapseButton ? (
              <Tooltip delay={200}>
                <Tooltip.Trigger>
                  <button
                    type="button"
                    className={panelHeaderIconButtonClass}
                    aria-label={t`Collapse all folders`}
                    onClick={() => void tree.handleRootAction("collapse-all")}
                  >
                    <CopyMinus className="size-3.5" />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Content placement="bottom">
                  <Trans>Collapse all folders</Trans>
                </Tooltip.Content>
              </Tooltip>
            ) : null}
          </div>
        ) : null}

        <div
          ref={setScrollContainer}
          className={`poracode-project-tree-scroll py-1 ${
            props.compact
              ? "min-h-0 flex-1 overflow-auto px-0"
              : sidebarBodyScrollClass({ overflowX: "auto" })
          } ${rootIsDropTarget ? "ring-1 ring-inset ring-accent/40" : ""}`}
          style={scrollFadeStyle}
        >
          {tree.searchQuery.trim() ? (
            tree.searchLoading ? (
              <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted">
                <PixelLoader size="xs" />
                <Trans>Searching…</Trans>
              </div>
            ) : tree.searchResults.length > 0 ? (
              <div>
                {tree.searchResults.map((entry) => (
                  <SearchResultRow
                    key={entry.path}
                    entry={entry}
                    onOpen={() => tree.openSearchResult(entry)}
                  />
                ))}
              </div>
            ) : (
              <div className="px-2 py-2 text-xs text-muted">
                <Trans>No files match "{tree.searchQuery}".</Trans>
              </div>
            )
          ) : (
            <div>
              {rootLoading && !isAnyDirectoryLoaded ? (
                <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted">
                  <PixelLoader size="xs" />
                  <Trans>Loading…</Trans>
                </div>
              ) : (
                <div className="relative" style={{ height: `${virtualizer.getTotalSize()}px` }}>
                  {virtualizer.getVirtualItems().map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    if (!row) return null;
                    const rowKey =
                      row.kind === "entry" ? row.entry.path : `${row.kind}:${row.parentPath}`;
                    return (
                      <div
                        key={rowKey}
                        className="absolute left-0 top-0 w-full"
                        style={{ transform: `translateY(${virtualRow.start}px)` }}
                      >
                        <ProjectTreeVirtualRow
                          row={row}
                          canReveal={hostRunsOnThisMachine(props.rootContext)}
                          draft={tree.draft}
                          setDraft={tree.setDraft}
                          onSelectFile={(path) => void tree.handleSelectFile(path)}
                          {...(props.onPinFile ? { onPinFile: props.onPinFile } : {})}
                          onToggleDirectory={(path) => void tree.toggleDirectory(path)}
                          onEntryAction={(entry, action) =>
                            void tree.handleEntryAction(entry, action)
                          }
                          onMovePath={tree.handleMovePath}
                          onHandleRename={tree.handleRenameEntry}
                          onHandleCreate={tree.handleCreateEntry}
                          {...(props.compact ? { compact: true } : {})}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </ContextMenu>
  );
}

function flattenProjectTreeRows(input: {
  directoryEntries: Record<string, ProjectTreeEntry[]>;
  expandedPaths: Record<string, boolean>;
  loadingPaths: Record<string, boolean>;
  draft: TreeDraftState | null;
}): ProjectTreeRow[] {
  const rows: ProjectTreeRow[] = [];

  const visit = (parentPath: string, depth: number) => {
    const draft = input.draft;
    if (draft?.mode === "create" && draft.parentPath === parentPath) {
      rows.push({ kind: "draft", parentPath, draft, depth });
    }
    const entries = input.directoryEntries[parentPath] ?? [];
    if (input.loadingPaths[parentPath] && entries.length === 0) {
      rows.push({ kind: "loading", parentPath, depth });
      return;
    }
    for (const entry of entries) {
      rows.push({ kind: "entry", entry, depth });
      if (entry.type === "directory" && input.expandedPaths[entry.path]) {
        visit(entry.path, depth + 1);
      }
    }
  };

  visit("", 0);
  return rows;
}

function ProjectTreeVirtualRow(props: {
  row: ProjectTreeRow;
  canReveal: boolean;
  draft: TreeDraftState | null;
  setDraft: React.Dispatch<React.SetStateAction<TreeDraftState | null>>;
  onSelectFile: (path: string) => void;
  onPinFile?: (path: string) => void;
  onToggleDirectory: (path: string) => void;
  onEntryAction: (entry: ProjectTreeEntry, action: string) => void;
  onMovePath: (sourcePath: string, nextParentPath: string) => Promise<void>;
  onHandleRename: (path: string, nextName: string) => Promise<void>;
  onHandleCreate: (parentPath: string, type: "file" | "directory", value: string) => Promise<void>;
  compact?: boolean;
}) {
  const { row } = props;
  if (row.kind === "loading") {
    return (
      <div
        className="flex items-center gap-1.5 px-2 py-0.5 text-xs text-muted"
        style={{ paddingLeft: `${row.depth * 14 + 8}px` }}
      >
        <PixelLoader size="xs" />
        <Trans>Loading…</Trans>
      </div>
    );
  }
  if (row.kind === "draft") {
    return (
      <InlineDraftRow
        depth={row.depth}
        type={row.draft.type}
        value={row.draft.value}
        onChange={(value) => props.setDraft((state) => (state ? { ...state, value } : state))}
        onCancel={() => props.setDraft(null)}
        onCommit={(value) => {
          void props
            .onHandleCreate(row.parentPath, row.draft.type, value)
            .catch((error) => toast.danger(error instanceof Error ? error.message : String(error)));
        }}
      />
    );
  }
  return (
    <TreeEntryRow
      entry={row.entry}
      canReveal={props.canReveal}
      depth={row.depth}
      draft={props.draft}
      setDraft={props.setDraft}
      onSelectFile={props.onSelectFile}
      {...(props.onPinFile ? { onPinFile: props.onPinFile } : {})}
      onToggleDirectory={props.onToggleDirectory}
      onEntryAction={props.onEntryAction}
      onMovePath={props.onMovePath}
      onHandleRename={props.onHandleRename}
      onHandleCreate={props.onHandleCreate}
      {...(props.compact ? { compact: true } : {})}
      renderChildren={false}
    />
  );
}

function SearchResultRow(props: { entry: ProjectTreeEntry; onOpen: () => void }) {
  const { entry } = props;
  const isSelected = useIsTabActive(entry.path);
  const isOpenInTabRaw = useIsPathOpenInTab(entry.path);
  const isOpenInTab = !isSelected && isOpenInTabRaw;

  const lastSlash = entry.path.lastIndexOf("/");
  const dirPath = lastSlash >= 0 ? entry.path.slice(0, lastSlash) : "";

  return (
    <button
      data-selected={isSelected ? "true" : undefined}
      data-open={isOpenInTab ? "true" : undefined}
      className={`poracode-project-tree-search-row flex w-full items-center gap-1.5 rounded-3xl px-2 py-0.5 text-left text-sm text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground ${
        isSelected
          ? "bg-[var(--row-active)] text-foreground"
          : isOpenInTab
            ? "bg-[var(--row-hover)] text-foreground"
            : ""
      }`}
      onClick={props.onOpen}
      title={entry.path}
      type="button"
    >
      <img
        alt=""
        aria-hidden
        className="size-4 shrink-0"
        src={getEntryIconUrl(entry.name, entry.type === "directory")}
      />
      <span className="min-w-0 truncate">{entry.name}</span>
      {dirPath && (
        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-muted/70">
          {dirPath}
        </span>
      )}
    </button>
  );
}
