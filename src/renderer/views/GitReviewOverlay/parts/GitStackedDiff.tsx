import { useEffect, useState } from "react";
import { highlighter, setEnableFastDiffTemplate } from "@git-diff-view/react";
import "@git-diff-view/react/styles/diff-view.css";
import { Button, toast } from "@heroui/react";

setEnableFastDiffTemplate(true);

import { PathDisplay, PixelLoader } from "@/renderer/components/common";
import { CircleMinus, CirclePlus, FileEdit, Lock, Minus, Plus, Undo2 } from "lucide-react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { GitFileChange, Project } from "@/shared/contracts";
import { isLockFile } from "@/shared/gitUtils";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { getFileIconUrl } from "@/renderer/components/common/fileIcons";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  buildInWorker,
  diffFileFromBundle,
  extractDiffNames,
  getLang,
  type DiffBuildResult,
} from "./diffBuildClient";
import { loadGitDiffForDisplay } from "./gitDiffLoader";
import { useExpandableDiffLoad } from "./useExpandableDiffLoad";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { openFileInEditor } from "@/renderer/utils/gitHelpers";
import {
  owningProject,
  owningProjectPath,
  owningWorktreePath,
} from "@/renderer/state/projectRepositories/repositoryScope";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { useGitTouch } from "./GitReviewSidebar/gitTouchContext";
import { reconcileStagingStatus } from "./GitReviewSidebar/parts/reconcileStagingStatus";
import { revertChanges } from "./GitReviewSidebar/parts/revertChanges";
import { DiffAnnotationView } from "./DiffAnnotationView";
import { VirtualizedUnifiedDiff } from "./VirtualizedUnifiedDiff";
import { friendlyError } from "@/shared/messages";

// ── Helpers ──────────────────────────────────────────────────

/**
 * Automatic inline diff threshold. Virtualized unified rendering keeps diffs
 * up to 5,000 changed lines smooth; larger diffs stay opt-in behind a button.
 */
const LARGE_DIFF_THRESHOLD = 5000;
/**
 * Switch from full-DOM DiffAnnotationView to the windowed virtualized renderer
 * above this many unified lines so expanding medium/large files never stalls.
 */
const VIRTUALIZE_DIFF_LINE_THRESHOLD = 120;
const COMPOSER_FILE_DRAG_TYPE = "application/poracode-composer-file";

const MAX_DIFF_CACHE_ENTRIES = 32;
/** Bound on retained UTF-16 text so 32 huge files cannot pin hundreds of MiB. */
const MAX_DIFF_CACHE_BYTES = 16 * 1024 * 1024;
type DiffBundleCacheEntry = {
  data: DiffBuildResult["data"];
  bundle: NonNullable<DiffBuildResult["bundle"]>;
  /** Inputs the bundle was built from; a hit is valid only while they are unchanged. */
  rawDiff: string;
  oldContent: string | undefined;
  newContent: string | undefined;
};
const diffBundleCache = new Map<string, DiffBundleCacheEntry>();
let diffBundleCacheBytes = 0;
let mountedStackedFileCards = 0;

/** Two-byte UTF-16 estimate of every string the entry retains. */
function diffBundleCacheEntryBytes(entry: DiffBundleCacheEntry): number {
  const dataChars =
    (entry.data.newFile.content?.length ?? 0) +
    entry.data.hunks.reduce((total, hunk) => total + hunk.length, 0);
  return (
    2 *
    (entry.rawDiff.length +
      (entry.oldContent?.length ?? 0) +
      (entry.newContent?.length ?? 0) +
      dataChars)
  );
}

function deleteCachedDiffBundle(cacheKey: string): void {
  const entry = diffBundleCache.get(cacheKey);
  if (!entry) return;
  diffBundleCache.delete(cacheKey);
  diffBundleCacheBytes = Math.max(0, diffBundleCacheBytes - diffBundleCacheEntryBytes(entry));
}

function getCachedDiffBundle(cacheKey: string) {
  const entry = diffBundleCache.get(cacheKey);
  if (!entry) return null;
  // Refresh LRU recency.
  diffBundleCache.delete(cacheKey);
  diffBundleCache.set(cacheKey, entry);
  return entry;
}

function setCachedDiffBundle(cacheKey: string, entry: DiffBundleCacheEntry) {
  deleteCachedDiffBundle(cacheKey);
  const bytes = diffBundleCacheEntryBytes(entry);
  // A single oversized bundle must not evict the useful working set. It still
  // renders; only cache reuse is declined.
  if (bytes > MAX_DIFF_CACHE_BYTES) return;
  diffBundleCache.set(cacheKey, entry);
  diffBundleCacheBytes += bytes;
  while (
    diffBundleCache.size > MAX_DIFF_CACHE_ENTRIES ||
    diffBundleCacheBytes > MAX_DIFF_CACHE_BYTES
  ) {
    const oldestKey = diffBundleCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCachedDiffBundle(oldestKey);
  }
}

/** Drop every built bundle; the review overlay calls this when it closes. */
export function clearDiffBundleCache(): void {
  diffBundleCache.clear();
  diffBundleCacheBytes = 0;
}

/**
 * The cache stays warm across file-card remounts inside one review, then is
 * released when the last card unmounts (the overlay closed or switched scope).
 */
function useDiffBundleCacheLifetime(): void {
  useEffect(() => {
    mountedStackedFileCards += 1;
    return () => {
      mountedStackedFileCards -= 1;
      if (mountedStackedFileCards === 0) clearDiffBundleCache();
    };
  }, []);
}

function FileIcon(props: { path: string }) {
  const name = props.path.split(/[\\/]/).pop() ?? props.path;
  return <img src={getFileIconUrl(name)} alt="" className="size-4 shrink-0" />;
}

function FileStatusBadge(props: { status: string }) {
  const cls = "ml-1 inline-block size-3 align-[-0.15em]";
  switch (props.status) {
    case "A":
    case "?":
      return <CirclePlus className={`${cls} text-success`} />;
    case "D":
      return <CircleMinus className={`${cls} text-danger`} />;
    default:
      return null;
  }
}

// ── Single file card ─────────────────────────────────────────

export function StackedFileCard(props: {
  file: GitFileChange;
  project: Project;
  theme: "light" | "dark";
  wrapLines: boolean;
  onRefresh: () => void;
  storeKey?: string;
  isWorktree?: boolean;
  worktreePath?: string | undefined;
  worktreeBranch?: string | undefined;
  isExpanded: boolean;
  onExpandedChange: (isExpanded: boolean) => void;
}) {
  const {
    file,
    project,
    theme,
    wrapLines,
    onRefresh,
    storeKey,
    isWorktree,
    worktreePath,
    worktreeBranch,
    isExpanded,
    onExpandedChange,
  } = props;
  const { t } = useLingui();
  useDiffBundleCacheLifetime();
  const touch = useGitTouch();
  const [actionsVisible, setActionsVisible] = useState(false);
  const [revertOpen, setRevertOpen] = useState(false);
  const [forceLoadLarge, setForceLoadLarge] = useState(false);
  const exceedsAutoThreshold = file.insertions + file.deletions > LARGE_DIFF_THRESHOLD;
  const longPressHandlers = useLongPress(
    touch
      ? () =>
          touch.openFileMenu({
            path: file.path,
            staged: file.staged,
            status: file.status,
            insertions: file.insertions,
            deletions: file.deletions,
          })
      : null,
  );

  // Theme is intentionally excluded from the fetch key — DiffView re-styles without re-fetching.
  const fetchKey = `${project.id}|${file.path}|${file.staged ? "s" : "u"}|${file.status}|${file.insertions}|${file.deletions}`;

  const { body, retry } = useExpandableDiffLoad({
    isExpanded,
    exceedsAutoThreshold,
    forceLoadLarge,
    fetchKey,
    load: async (isCancelled) => {
      const { result, oldContent, newContent } = await loadGitDiffForDisplay({
        projectLocation: project.location,
        filePath: file.path,
        staged: file.staged,
      });
      if (isCancelled()) return null;

      const rawDiff = result.diff;
      if (!rawDiff.trim()) return null;

      const cacheKey = `${projectIdentityKey(project)}|${fetchKey}|${theme}`;
      const cached = getCachedDiffBundle(cacheKey);
      if (
        cached &&
        cached.rawDiff === rawDiff &&
        cached.oldContent === oldContent &&
        cached.newContent === newContent
      ) {
        return diffFileFromBundle(cached.data, cached.bundle);
      }

      const { oldName, newName } = extractDiffNames(rawDiff);
      const fileLang = getLang(newName || file.path);

      const results = await buildInWorker(
        [
          {
            key: `stacked:${file.staged ? "s" : "u"}:${file.path}`,
            diff: rawDiff,
            oldName,
            newName,
            fileLang,
            oldContent,
            newContent,
            unifiedOnly: true,
          },
        ],
        theme,
      );
      if (isCancelled()) return null;

      const r = results[0];
      if (!r?.bundle) return null;

      setCachedDiffBundle(cacheKey, {
        data: r.data,
        bundle: r.bundle,
        rawDiff,
        oldContent,
        newContent,
      });
      return diffFileFromBundle(r.data, r.bundle);
    },
  });

  async function handleStageToggle(e: React.MouseEvent) {
    e.stopPropagation();
    if (storeKey) {
      const store = useGitStore.getState();
      if (file.staged) {
        store.optimisticUnstageFile(storeKey, file.path, isWorktree ?? false);
      } else {
        store.optimisticStageFile(storeKey, file.path, isWorktree ?? false);
      }
    }
    if (file.staged) {
      await readBridge()
        .gitUnstage({ projectLocation: project.location, filePath: file.path })
        .then(
          () =>
            storeKey
              ? reconcileStagingStatus({
                  projectLocation: project.location,
                  storeKey,
                  isWorktree: isWorktree ?? false,
                })
              : undefined,
          (error: unknown) => {
            toast.danger(friendlyError(error));
            onRefresh();
          },
        );
    } else {
      await readBridge()
        .gitStage({ projectLocation: project.location, filePath: file.path })
        .then(
          () =>
            storeKey
              ? reconcileStagingStatus({
                  projectLocation: project.location,
                  storeKey,
                  isWorktree: isWorktree ?? false,
                })
              : undefined,
          (error: unknown) => {
            toast.danger(friendlyError(error));
            onRefresh();
          },
        );
    }
  }

  function handleRevertClick(e: React.MouseEvent) {
    e.stopPropagation();
    setRevertOpen(true);
  }

  function handleRevert() {
    setRevertOpen(false);
    void revertChanges({
      projectLocation: project.location,
      storeKey,
      isWorktree: isWorktree ?? false,
      filePath: file.path,
      onRefresh,
    });
  }

  function handleOpenInEditor() {
    void openFileInEditor(project, worktreePath, worktreeBranch, file.path, {
      gitDiff: { staged: file.staged, status: file.status },
    });
  }

  const isNewFile = file.deletions === 0 && file.status !== "M" && file.status !== "D";
  const useVirtualizedDiff =
    body?.kind === "diff" && body.diffFile.unifiedLineLength > VIRTUALIZE_DIFF_LINE_THRESHOLD;
  const hasExpandedBody = body !== null;

  return (
    <>
      {/* Collapsed and expanded share the same horizontal inset, 1px border box,
          and header padding so opening a card never shifts its header text,
          icon, or actions. Bottom breathing room (`pb-1`) wraps outside the
          card only once a body is visible so the sticky header stays bounded.
          Expanded, the header and diff share one content surface (diff colors:
          `.poracode-stacked-diff-card` in styles.css). Its fill is opaque, so
          the sticky header (bg-inherit) hides the lines scrolling beneath it;
          the header hover is layered as a background image for the same
          reason. The card clips rather than hides overflow: `overflow: hidden`
          would make it the header's sticky scroll container. */}
      <div className={`min-w-0 ${hasExpandedBody ? "pb-1" : ""}`}>
        <div
          className={`min-w-0 mx-1.5 ${
            isExpanded
              ? "content-surface poracode-stacked-diff-card overflow-clip"
              : touch
                ? "rounded-[var(--content-surface-radius)] border border-transparent bg-[var(--m-list-row-surface)]"
                : "border border-transparent"
          }`}
        >
          {/* File header */}
          <div
            role="button"
            tabIndex={0}
            aria-expanded={isExpanded}
            draggable={!touch}
            className={`group flex cursor-pointer select-none items-center gap-1.5 ${
              touch ? "min-h-[2.75rem] px-2.5 py-2 text-sm" : "px-2 py-1 text-xs"
            } ${
              isExpanded
                ? `sticky top-0 z-10 bg-inherit ${
                    !hasExpandedBody ? "rounded-[calc(var(--content-surface-radius)-1px)] " : ""
                  }${
                    touch
                      ? "active:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
                      : "hover:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
                  }`
                : touch
                  ? "rounded-[var(--content-surface-radius)] bg-transparent active:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
                  : "rounded-3xl bg-transparent hover:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
            }`}
            onClick={() => onExpandedChange(!isExpanded)}
            {...longPressHandlers}
            onPointerMove={(event) => {
              longPressHandlers.onPointerMove?.(event);
              if (!touch) setActionsVisible(true);
            }}
            onPointerLeave={(event) => {
              if (!touch && !event.currentTarget.contains(document.activeElement)) {
                setActionsVisible(false);
              }
            }}
            onFocus={() => setActionsVisible(true)}
            onBlur={(event) => {
              const nextTarget = event.relatedTarget;
              if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                setActionsVisible(false);
              }
            }}
            onDragStart={(event) => {
              event.dataTransfer.setData(
                COMPOSER_FILE_DRAG_TYPE,
                JSON.stringify({ path: owningProjectPath(project, file.path), type: "file" }),
              );
              event.dataTransfer.effectAllowed = "copy";
            }}
            onKeyDown={(e) => handleKeyActivate(e, () => onExpandedChange(!isExpanded))}
          >
            <FileIcon path={file.path} />
            <PathDisplay
              path={file.path}
              measureOverflow={false}
              className="flex-1"
              basenameClassName="font-medium text-foreground"
              trailing={
                <>
                  {isLockFile(file.path) && (
                    <Lock className="ml-1 inline-block size-2 shrink-0 text-muted/40" />
                  )}
                  <FileStatusBadge status={file.status} />
                </>
              }
            />
            <span className="relative w-16 shrink-0">
              {/* Stats — visible when not hovering */}
              <span
                className={`flex items-center justify-end gap-0.5 leading-4 font-medium tabular-nums transition-opacity ${touch ? "text-[11px]" : "text-[10px]"} ${actionsVisible && !touch ? "opacity-0" : ""}`}
              >
                {file.insertions > 0 && <span className="text-success">+{file.insertions}</span>}
                {file.deletions > 0 && <span className="text-danger">-{file.deletions}</span>}
              </span>
              {/* Action buttons — mounted lazily on hover/focus */}
              {actionsVisible && !touch && (
                <span className="absolute inset-0 flex items-center justify-end gap-0.5">
                  <div
                    role="button"
                    tabIndex={0}
                    className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                    title={t`Open in editor`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenInEditor();
                    }}
                    onKeyDown={(e) =>
                      handleKeyActivate(e, handleOpenInEditor, { stopPropagation: true })
                    }
                  >
                    <FileEdit className="size-3" />
                  </div>
                  <div
                    role="button"
                    tabIndex={0}
                    className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
                    title={file.staged ? t`Unstage` : t`Stage`}
                    onClick={(event) => void handleStageToggle(event)}
                    onKeyDown={(e) =>
                      handleKeyActivate(
                        e,
                        () => void handleStageToggle(e as unknown as React.MouseEvent),
                        { stopPropagation: true },
                      )
                    }
                  >
                    {file.staged ? <Minus className="size-3" /> : <Plus className="size-3" />}
                  </div>
                  {!file.staged && (
                    <div
                      role="button"
                      tabIndex={0}
                      className="rounded-3xl p-0.5 text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                      title={t`Revert changes`}
                      onClick={handleRevertClick}
                      onKeyDown={(e) =>
                        handleKeyActivate(e, () => setRevertOpen(true), { stopPropagation: true })
                      }
                    >
                      <Undo2 className="size-3" />
                    </div>
                  )}
                </span>
              )}
            </span>
          </div>

          {/* Diff content */}
          {body !== null && (
            <div>
              {body.kind === "loading" && (
                <div className="flex items-center justify-center py-6">
                  <PixelLoader size="md" />
                </div>
              )}
              {body.kind === "too-large" && (
                <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-muted">
                  <span>
                    <Trans>
                      File too large to display (
                      <Plural
                        value={file.insertions + file.deletions}
                        one="# line changed"
                        other="# lines changed"
                      />
                      )
                    </Trans>
                  </span>
                  <Button
                    size="sm"
                    variant="tertiary"
                    isDisabled={body.pending}
                    isPending={body.pending}
                    onPress={() => setForceLoadLarge(true)}
                  >
                    {({ isPending }) => (
                      <>
                        {isPending && <PixelLoader size="xs" />}
                        <Trans>Show diff</Trans>
                      </>
                    )}
                  </Button>
                </div>
              )}
              {body.kind === "failed" && (
                <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-muted">
                  <Trans>Unable to load diff.</Trans>
                  <Button
                    size="sm"
                    variant="tertiary"
                    isDisabled={body.pending}
                    isPending={body.pending}
                    onPress={retry}
                  >
                    {({ isPending }) => (
                      <>
                        {isPending && <PixelLoader size="xs" />}
                        <Trans>Retry</Trans>
                      </>
                    )}
                  </Button>
                </div>
              )}
              {body.kind === "empty" && (
                <div className="px-3 py-2.5 text-xs text-muted">
                  <Trans>No changes to display</Trans>
                </div>
              )}
              {body.kind === "diff" &&
                (useVirtualizedDiff ? (
                  <VirtualizedUnifiedDiff
                    diffFile={body.diffFile}
                    theme={theme}
                    wrapLines={wrapLines}
                    isNewFile={isNewFile}
                    filePath={owningProjectPath(project, file.path)}
                    projectId={owningProject(project).id}
                    staged={file.staged}
                    worktreePath={owningWorktreePath(project, worktreePath)}
                  />
                ) : (
                  <div className={isNewFile ? "diff-new-file" : undefined}>
                    <DiffAnnotationView
                      diffFile={body.diffFile}
                      filePath={owningProjectPath(project, file.path)}
                      projectId={owningProject(project).id}
                      staged={file.staged}
                      worktreePath={owningWorktreePath(project, worktreePath)}
                      diffViewMode={4}
                      diffViewTheme={theme}
                      diffViewFontSize={12}
                      registerHighlighter={highlighter}
                      diffViewHighlight={true}
                      diffViewWrap={wrapLines}
                    />
                  </div>
                ))}
            </div>
          )}
        </div>
      </div>

      {revertOpen && (
        <ConfirmDialog
          isOpen
          title={t`Revert changes`}
          body={
            <Trans>
              Are you sure you want to revert <strong>{file.path}</strong>? This cannot be undone.
            </Trans>
          }
          confirmLabel={t`Revert`}
          onConfirm={handleRevert}
          onClose={() => setRevertOpen(false)}
        />
      )}
    </>
  );
}
