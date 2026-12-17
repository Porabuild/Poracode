import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useLingui } from "@lingui/react/macro";
import { Folder, GitBranch } from "lucide-react";
import { LightballTabs, type LightballTab } from "@/renderer/components/common";
import { MobilePageBottomBar } from "@/renderer/components/layout/MobilePageBottomActions";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import {
  lockComposeScroll,
  unlockComposeScroll,
} from "@/renderer/components/mobileComposer/composeScrollLock";
import {
  KEYBOARD_OPEN_THRESHOLD_PX,
  recallKeyboardHeight,
  rememberKeyboardHeight,
} from "@/renderer/components/mobileComposer/keyboardFocusShared";
import { isAndroidRuntime } from "@/renderer/components/mobileComposer/mobilePlatform";
import { useKeyboardOffset } from "@/renderer/components/mobileComposer/useKeyboardOffset";
import { showFilesPanel, showGitReviewPanel } from "@/renderer/actions/panelActions";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { buildFileEditorContext, resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import { ProjectFilesPanel } from "@/renderer/views/FileEditorOverlay/parts/ProjectFilesPanel";
import { navigateBackMobilePage } from "./mobilePageHistory";
import { GitReviewPanelContent } from "./RightPanel/parts/GitReviewPanelContent";

type MobileWorkspaceTab = "changes" | "files";

/** Dedicated compact PWA page for the project Git status and file tree. */
export function MobileWorkspacePage() {
  const { t } = useLingui();
  const workspaceRef = useRef<HTMLElement | null>(null);
  const keyboardOffset = useKeyboardOffset();
  const [inputFocused, setInputFocused] = useState(false);
  const [viewportSpanOffset, setViewportSpanOffset] = useState(0);
  const gitReviewContext = usePanelStore((state) => state.gitReviewContext);
  const filesPanelContext = usePanelStore((state) => state.filesPanelContext);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || isAndroidRuntime()) return;
    const syncSpan = () => {
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      const span = Math.max(0, Math.round(layoutHeight - viewport.height));
      setViewportSpanOffset(span > KEYBOARD_OPEN_THRESHOLD_PX ? span : 0);
    };
    syncSpan();
    viewport.addEventListener("resize", syncSpan);
    return () => viewport.removeEventListener("resize", syncSpan);
  }, []);

  const measuredLift = Math.max(keyboardOffset, viewportSpanOffset);
  const effectiveLift =
    measuredLift > KEYBOARD_OPEN_THRESHOLD_PX
      ? measuredLift
      : inputFocused && !isAndroidRuntime()
        ? recallKeyboardHeight()
        : 0;

  const previousMeasuredLiftRef = useRef(0);
  useEffect(() => {
    if (measuredLift > KEYBOARD_OPEN_THRESHOLD_PX) {
      rememberKeyboardHeight(measuredLift);
    } else if (previousMeasuredLiftRef.current > KEYBOARD_OPEN_THRESHOLD_PX) {
      // iOS "Done" can dismiss the keyboard without blurring the field. Drop
      // the lifted padding and the scroll lock so the page does not keep a
      // keyboard-sized blank band while nothing is focused for input.
      setInputFocused(false);
      unlockComposeScroll();
    }
    previousMeasuredLiftRef.current = measuredLift;
  }, [measuredLift]);

  useEffect(() => () => unlockComposeScroll(), []);
  const rightPanelTab = usePanelStore((state) => state.rightPanelTab);
  const activeTab: MobileWorkspaceTab = rightPanelTab === "files" ? "files" : "changes";
  const activeContext =
    activeTab === "files"
      ? (filesPanelContext ?? gitReviewContext)
      : (gitReviewContext ?? filesPanelContext);
  const project = useAppStore((state) =>
    activeContext
      ? state.projects.find((candidate) => candidate.id === activeContext.projectId)
      : undefined,
  );
  const worktreePath = activeContext?.worktreePath;
  const resolvedWorktreeBranch =
    project && worktreePath ? resolveWorktreeBranch(project.id, worktreePath) : undefined;
  const filesRootContext = project
    ? buildFileEditorContext(project, worktreePath, resolvedWorktreeBranch)
    : null;
  const effectiveGitContext = activeContext
    ? {
        projectId: activeContext.projectId,
        ...(activeContext.worktreePath ? { worktreePath: activeContext.worktreePath } : {}),
      }
    : null;
  const tabs: ReadonlyArray<LightballTab<MobileWorkspaceTab>> = [
    {
      id: "files",
      icon: <Folder className="size-4" aria-hidden />,
      label: <span className="sr-only">{t`Files`}</span>,
    },
    {
      id: "changes",
      icon: <GitBranch className="size-4" aria-hidden />,
      label: <span className="sr-only">{t`Git`}</span>,
    },
  ];
  const pageTitle = activeTab === "files" ? t`Files` : t`Git`;
  const workspaceSubtitle = [project?.name, resolvedWorktreeBranch].filter(Boolean).join(" · ");

  function closePage() {
    if (navigateBackMobilePage()) return;
    const panelStore = usePanelStore.getState();
    panelStore.setGitOverlayOpen(false);
    panelStore.setGitReviewContext(null);
    panelStore.setFilesPanelContext(null);
    panelStore.closeMobileUtilityPage();
  }

  function selectTab(tab: MobileWorkspaceTab) {
    if (tab === "changes") {
      if (project) {
        showGitReviewPanel(project.id, worktreePath);
      } else {
        usePanelStore.getState().setRightPanelTab("git");
      }
      return;
    }
    if (project) {
      showFilesPanel(project.id, worktreePath);
    } else {
      usePanelStore.getState().setRightPanelTab("files");
    }
  }

  return (
    <PageLayout
      title={t`Git`}
      compactTitle={pageTitle}
      compactHeaderChildren={
        <div className="pointer-events-none absolute left-1/2 flex min-w-0 max-w-[60%] -translate-x-1/2 flex-col items-center leading-tight">
          <span className="w-full truncate text-center text-sm font-semibold">{pageTitle}</span>
          {workspaceSubtitle ? (
            <span className="w-full truncate text-center text-[11px] font-normal text-muted">
              {workspaceSubtitle}
            </span>
          ) : null}
        </div>
      }
      onCompactBack={closePage}
      sidebar={<></>}
      mobileNavigation
      content={
        <section
          ref={workspaceRef}
          className="m-mobile-workspace relative flex h-full min-h-0 flex-col bg-[var(--background)]"
          style={
            effectiveLift > 0
              ? ({
                  paddingBottom: `${effectiveLift}px`,
                  "--m-workspace-lift": `${effectiveLift}px`,
                } as CSSProperties)
              : undefined
          }
          onFocusCapture={(event) => {
            if (event.target instanceof HTMLElement && event.target.closest("textarea, input")) {
              setInputFocused(true);
              lockComposeScroll(workspaceRef.current);
            }
          }}
          onBlurCapture={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && workspaceRef.current?.contains(next)) return;
            setInputFocused(false);
            unlockComposeScroll();
          }}
        >
          <div className="m-mobile-workspace__panels relative flex min-h-0 flex-1 overflow-hidden">
            <div
              id="mobile-workspace-changes-panel"
              role="tabpanel"
              aria-label={t`Changes`}
              hidden={activeTab !== "changes"}
              className="h-full min-h-0 flex-1 overflow-hidden"
            >
              <GitReviewPanelContent
                gitPanelContext={effectiveGitContext}
                onClose={closePage}
                onExpandToOverlay={() => undefined}
                hideToolbar
                touchMode
                compactHeaderActions={activeTab === "changes"}
              />
            </div>
            <div
              id="mobile-workspace-files-panel"
              role="tabpanel"
              aria-label={t`Files`}
              hidden={activeTab !== "files"}
              className="h-full min-h-0 flex-1 overflow-hidden"
            >
              {filesRootContext ? (
                <ProjectFilesPanel
                  rootContext={filesRootContext}
                  compact
                  compactActionsVisible={activeTab === "files"}
                />
              ) : null}
            </div>
          </div>

          <MobilePageBottomBar className="m-mobile-workspace__tabbar">
            <LightballTabs
              tabs={tabs}
              active={activeTab}
              onChange={selectTab}
              ariaLabel={t`Workspace view`}
              className="m-floating-selector m-mobile-workspace__tabs mx-auto w-auto"
              hideDividers
              delayActiveText
              shape="pill"
            />
          </MobilePageBottomBar>
        </section>
      }
    />
  );
}
