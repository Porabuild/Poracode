import { useEffect, useRef, useState } from "react";
import { DiffFile, highlighter, setEnableFastDiffTemplate } from "@git-diff-view/react";
import "@git-diff-view/react/styles/diff-view.css";
import { Button } from "@heroui/react";

setEnableFastDiffTemplate(true);

import { PathDisplay, PixelLoader } from "@/renderer/components/common";
import {
  ChevronDown,
  ChevronRight,
  CircleMinus,
  CirclePlus,
  FileEdit,
  Lock,
  Minus,
  Plus,
  Undo2,
} from "lucide-react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { GitFileChange, Project } from "@/shared/contracts";
import { isLockFile } from "@/shared/gitUtils";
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
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { openFileInEditor } from "@/renderer/utils/gitHelpers";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { useGitReviewRowPadX } from "./GitReviewSidebar/gitReviewPadXContext";
import { useGitTouch } from "./GitReviewSidebar/gitTouchContext";
import { reconcileStagingStatus } from "./GitReviewSidebar/parts/reconcileStagingStatus";
import { revertChanges } from "./GitReviewSidebar/parts/revertChanges";
import { DiffAnnotationView } from "./DiffAnnotationView";
import { VirtualizedUnifiedDiff } from "./VirtualizedUnifiedDiff";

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
  const rowPadX = useGitReviewRowPadX();
  const touch = useGitTouch();
  const [actionsVisible, setActionsVisible] = useState(false);
  const [revertOpen, setRevertOpen] = useState(false);
  const [diffFile, setDiffFile] = useState<DiffFile | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [forceLoadLarge, setForceLoadLarge] = useState(false);
  const loadedKeyRef = useRef<string | null>(null);
  // Mirror of loadedKeyRef for rendering: the "no changes" row shows once a
  // load has settled. Refs can't be read during render, so this state is set
  // alongside the terminal loading updates in the async callbacks below.
  const [hasAttemptedLoad, setHasAttemptedLoad] = useState(false);
  const tooLarge = !forceLoadLarge && file.insertions + file.deletions > LARGE_DIFF_THRESHOLD;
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
  const fetchKey = `${project.id}|${file.path}|${file.staged ? "s" : "u"}|${file.status}|${file.insertions}|${file.deletions}|${retryKey}`;

  useEffect(() => {
    if (!isExpanded || tooLarge) return;
    if (loadedKeyRef.current === fetchKey) return;

    const cacheKey = `${project.location}|${fetchKey}|${theme}`;
    loadedKeyRef.current = fetchKey;
    let cancelled = false;

    async function load() {
      setLoading(true);
      setLoadFailed(false);

      try {
        const { result, oldContent, newContent } = await loadGitDiffForDisplay({
          projectLocation: project.location,
          filePath: file.path,
          staged: file.staged,
        });
        if (cancelled) return;

        const rawDiff = result.diff;
        if (!rawDiff.trim()) {
          setLoading(false);
          setHasAttemptedLoad(true);
          return;
        }

        const cached = getCachedDiffBundle(cacheKey);
        if (
          cached &&
          cached.rawDiff === rawDiff &&
          cached.oldContent === oldContent &&
          cached.newContent === newContent
        ) {
          setDiffFile(diffFileFromBundle(cached.data, cached.bundle));
          setLoading(false);
          setHasAttemptedLoad(true);
          return;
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
        if (cancelled) return;

        const r = results[0];
        if (r?.bundle) {
          setCachedDiffBundle(cacheKey, {
            data: r.data,
            bundle: r.bundle,
            rawDiff,
            oldContent,
            newContent,
          });
          setDiffFile(diffFileFromBundle(r.data, r.bundle));
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
      if (!cancelled) {
        setLoading(false);
        setHasAttemptedLoad(true);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [isExpanded, tooLarge, fetchKey, file.path, file.staged, project.location, theme]);

  function retryLoad() {
    loadedKeyRef.current = null;
    setRetryKey((key) => key + 1);
  }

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
          () => onRefresh(),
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
          () => onRefresh(),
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
    diffFile !== null && diffFile.unifiedLineLength > VIRTUALIZE_DIFF_LINE_THRESHOLD;

  return (
    <>
      {/* Expanded, the header and diff share one content surface (diff colors:
          `.poracode-stacked-diff-card` in styles.css). Its fill is opaque, so
          the sticky header (bg-inherit) hides the lines scrolling beneath it;
          the header hover is layered as a background image for the same
          reason. The card clips rather than hides overflow: `overflow: hidden`
          would make it the header's sticky scroll container. */}
      <div
        className={`min-w-0 ${
          isExpanded ? "content-surface poracode-stacked-diff-card mx-1.5 my-1 overflow-clip" : ""
        }`}
      >
        {/* File header */}
        <div
          role="button"
          tabIndex={0}
          draggable={!touch}
          className={`group flex cursor-pointer select-none items-center gap-1.5 transition-colors ${
            isExpanded
              ? `sticky top-0 z-10 bg-inherit ${
                  touch
                    ? "min-h-[2.75rem] px-2.5 py-2 text-sm"
                    : "px-2 py-1.5 text-xs hover:bg-[linear-gradient(var(--row-hover),var(--row-hover))]"
                }`
              : touch
                ? `min-h-[2.75rem] py-2 text-sm active:bg-content2 ${rowPadX}`
                : `mx-1.5 rounded-3xl px-2 py-1 text-xs hover:bg-[var(--row-hover)]`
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
              JSON.stringify({ path: file.path, type: "file" }),
            );
            event.dataTransfer.effectAllowed = "copy";
          }}
          onKeyDown={(e) => handleKeyActivate(e, () => onExpandedChange(!isExpanded))}
        >
          {isExpanded ? (
            <ChevronDown className="size-3 shrink-0 text-muted/70" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted/70" />
          )}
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
        {isExpanded && (
          <div>
            {loading && (
              <div className="flex items-center justify-center py-6">
                <PixelLoader size="md" />
              </div>
            )}
            {!loading && tooLarge && (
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
                <Button size="sm" variant="tertiary" onPress={() => setForceLoadLarge(true)}>
                  <Trans>Show diff</Trans>
                </Button>
              </div>
            )}
            {!loading && loadFailed && (
              <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-muted">
                <Trans>Unable to load diff.</Trans>
                <Button size="sm" variant="tertiary" onPress={retryLoad}>
                  <Trans>Retry</Trans>
                </Button>
              </div>
            )}
            {!loading && !loadFailed && !tooLarge && !diffFile && hasAttemptedLoad && (
              <div className="px-3 py-2.5 text-xs text-muted">
                <Trans>No changes to display</Trans>
              </div>
            )}
            {diffFile &&
              (useVirtualizedDiff ? (
                <VirtualizedUnifiedDiff
                  diffFile={diffFile}
                  theme={theme}
                  wrapLines={wrapLines}
                  isNewFile={isNewFile}
                  filePath={file.path}
                  projectId={project.id}
                  staged={file.staged}
                  worktreePath={worktreePath}
                />
              ) : (
                <div className={isNewFile ? "diff-new-file" : undefined}>
                  <DiffAnnotationView
                    diffFile={diffFile}
                    filePath={file.path}
                    projectId={project.id}
                    staged={file.staged}
                    worktreePath={worktreePath}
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
