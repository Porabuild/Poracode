import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useEffect, useRef, useState, type RefObject } from "react";
import { DiffFile, DiffView } from "@git-diff-view/react";
import { Trans } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import {
  buildInWorker,
  diffFileFromBundle,
  extractDiffNames,
  getLang,
  useDiffTheme,
} from "../../diffBuildClient";
import { DiffAnnotationView } from "../../DiffAnnotationView";
import { FirstDiffHunk, firstDiffHunk } from "./FirstDiffHunk";

export function SingleFileDiff(props: {
  project: Project;
  filePath: string;
  staged: boolean;
  diffMode: number;
  refreshKey: number;
  containerRef: RefObject<HTMLDivElement | null>;
  annotationTarget?: {
    projectId: string;
    /** The file as the project's threads address it. */
    filePath: string;
    worktreePath: string | undefined;
  };
}) {
  const { project, filePath, staged, diffMode, refreshKey, containerRef, annotationTarget } = props;
  const theme = useDiffTheme();
  const [diffFile, setDiffFile] = useState<DiffFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<string | null>(null);
  // Every input that restarts the load, folded into one key so the effect
  // consumes the trigger-only values (project id, refresh key) instead of
  // listing them as extra dependencies.
  const requestKey = `${project.id}\0${JSON.stringify(project.location)}\0${filePath}\0${staged ? "1" : "0"}\0${refreshKey}`;
  const activeRequestKeyRef = useRef(requestKey);
  // Reset the view for the new request during render rather than
  // synchronously on effect entry, so switching files never paints the old
  // diff before clearing.
  const [prevRequestKey, setPrevRequestKey] = useState(requestKey);
  if (prevRequestKey !== requestKey) {
    setPrevRequestKey(requestKey);
    setLoading(true);
    setDiffFile(null);
    setPreview(null);
  }

  useEffect(() => {
    activeRequestKeyRef.current = requestKey;
    let cancelled = false;
    const capturedKey = requestKey;

    async function load() {
      try {
        const result = await readBridge().getGitDiff({
          projectLocation: project.location,
          filePath,
          staged,
        });
        if (cancelled || activeRequestKeyRef.current !== capturedKey) return;
        setPreview(firstDiffHunk(result.diff));
        const { oldName, newName } = extractDiffNames(result.diff);
        const results = await buildInWorker([
          {
            key: `single:${filePath}`,
            diff: result.diff,
            oldName,
            newName,
            fileLang: getLang(newName || filePath),
          },
        ]);
        if (cancelled || activeRequestKeyRef.current !== capturedKey) return;
        const r = results[0];
        if (r?.bundle) setDiffFile(diffFileFromBundle(r.data, r.bundle));
      } catch {
        /* empty */
      }
      if (!cancelled && activeRequestKeyRef.current === capturedKey) setLoading(false);
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [filePath, project.location, requestKey, staged]);

  return (
    <div
      ref={containerRef}
      className="absolute inset-0 z-10 overflow-y-auto bg-[var(--content-background)] px-4"
    >
      {loading && (
        <div aria-busy="true">
          {preview ? <FirstDiffHunk text={preview} /> : null}
          <div className="flex items-center justify-center py-8 text-sm text-muted">
            <Trans>Loading diff...</Trans>
          </div>
        </div>
      )}
      {!loading && !diffFile && (
        <div className="flex items-center justify-center py-8 text-sm text-muted">
          <Trans>No changes to display</Trans>
        </div>
      )}
      {diffFile && (
        <div className="space-y-4">
          <ContentSurface>
            {annotationTarget ? (
              <DiffAnnotationView
                diffFile={diffFile}
                filePath={annotationTarget.filePath}
                projectId={annotationTarget.projectId}
                staged={staged}
                worktreePath={annotationTarget.worktreePath}
                diffViewMode={diffMode}
                diffViewTheme={theme}
                diffViewFontSize={12}
                diffViewHighlight={true}
                diffViewWrap={false}
              />
            ) : (
              <DiffView
                diffFile={diffFile}
                diffViewMode={diffMode}
                diffViewTheme={theme}
                diffViewFontSize={12}
                diffViewHighlight={true}
                diffViewWrap={false}
              />
            )}
          </ContentSurface>
        </div>
      )}
    </div>
  );
}
