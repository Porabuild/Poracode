import { Suspense, useState } from "react";
import { AlertDialog, Checkbox } from "@heroui/react";
import { Trans } from "@lingui/react/macro";
import { AgentDiscoveryOverlay } from "@/renderer/components/thread/AgentDiscoveryOverlay";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { buildWorktreeLocation } from "@/shared/worktree";
import {
  productSurfaceView,
  useProductViewTracking,
} from "@/renderer/analytics/useProductViewTracking";
import { OverlayShell } from "@/renderer/components/layout/OverlayShell";
import {
  DeferredAddRemoteFolderModal as PrewarmedAddRemoteFolderModal,
  DeferredBrowserHost as PrewarmedBrowserHost,
  DeferredCloneProjectModal as PrewarmedCloneProjectModal,
  DeferredCreateProjectModal as PrewarmedCreateProjectModal,
  DeferredFileEditorOverlay,
  DeferredGitReviewOverlay,
  DeferredGitHubActionsView,
  DeferredLoginTerminalOverlay as PrewarmedLoginTerminalOverlay,
  DeferredAutomationsView,
  DeferredPullRequestsOverlay,
  DeferredProjectSettingsOverlay,
  DeferredSettingsOverlay,
  DeferredThreadForkDialog,
  DeferredMoveThreadDialog,
} from "@/renderer/deferredFeatures";

import { useAppStore } from "@/renderer/state/appStore";
import { useThreadForkStore } from "@/renderer/state/threadForkStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { selectPullRequestsOverlayVisible, usePanelStore } from "@/renderer/state/panelStore";

import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import { linkedWorktreeThreadIds } from "@/renderer/actions/worktreeActions";
import { requestWorktreeGroupRemoval } from "@/renderer/actions/worktreeRemovalActions";

import { readBridge } from "@/renderer/bridge";
import { Button } from "@/renderer/components/common/Button";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import type { UsageLoginConfirmationAction } from "@/shared/contracts";
import { WelcomeOverlay } from "@/renderer/views/WelcomeOverlay";
import { WhatsNewOverlay } from "@/renderer/views/WhatsNewOverlay";
import { TelemetryConsentPrompt } from "@/renderer/components/privacy/TelemetryConsentPrompt";
import { useLoginTerminalStore } from "@/renderer/state/loginTerminalStore";
import { findExperimentByWorktree } from "@/renderer/state/experimentStore";
import { BrowserRemoteConnectionGate } from "./BrowserRemoteConnectionGate";
import { useCompactLayout } from "@/renderer/adaptiveLayout";

function useEverEnabled(active: boolean): boolean {
  const [enabled, setEnabled] = useState(active);
  // Latch: once enabled the prewarmed host stays mounted. Derived from
  // `active`, so adjust during render.
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (active) setEnabled(true);
  }
  return enabled;
}

export function AppOverlays() {
  const forkSourceThreadId = useThreadForkStore((state) => state.sourceThreadId);
  const forkThroughItemId = useThreadForkStore((state) => state.throughItemId);
  const transferSourceThreadId = useThreadTransferStore((state) => state.sourceThreadId);
  const compactLayout = useCompactLayout();
  const mobileUtilityPage = usePanelStore((s) => s.mobileUtilityPage);
  const projects = useAppStore((s) => s.projects);
  const settingsOpen = usePanelStore((s) => s.settingsOpen);
  const projectSettingsId = usePanelStore((s) => s.projectSettingsId);
  const projectSettingsSection = usePanelStore((s) => s.projectSettingsSection);
  const projectSettingsOverlayVisible =
    projectSettingsId !== null && !(compactLayout && mobileUtilityPage === "projectSettings");
  const gitOverlayOpen = usePanelStore((s) => s.gitOverlayOpen);
  const gitReviewContext = usePanelStore((s) => s.gitReviewContext);
  const gitReviewAsPanel = usePanelStore((s) => s.gitReviewAsPanel);
  const fileEditorOverlayMode = useFileEditorStore((s) => s.overlayMode);
  const fileEditorRootContext = useFileEditorStore((s) => s.rootContext);
  const setFileEditorOverlayMode = useFileEditorStore((s) => s.setOverlayMode);
  const gitReviewProject = gitReviewContext
    ? projects.find((p) => p.id === gitReviewContext.projectId)
    : undefined;
  // Experiment candidate worktrees are viewable, but their lifecycle (merge/
  // remove) is owned by the experiment crown flow — never the review surface.
  const gitReviewIsExperiment = Boolean(
    gitReviewContext &&
    findExperimentByWorktree(gitReviewContext.projectId, gitReviewContext.worktreePath),
  );
  const gitOverlayVisible = gitOverlayOpen && !!gitReviewContext && !!gitReviewProject;
  const pullRequestsVisible = usePanelStore(selectPullRequestsOverlayVisible);
  const automationsVisible = usePanelStore((s) => s.automationsOverlayOpen);
  const githubActionsContext = usePanelStore((s) => s.githubActionsContext);
  const githubActionsVisible =
    githubActionsContext !== null && !(compactLayout && mobileUtilityPage === "githubActions");
  const browserOverlayOpen = usePanelStore((s) => s.browserOverlayOpen);
  const browserOverlayMaximized = usePanelStore((s) => s.browserOverlayMaximized);
  const trackedOverlaySurface =
    fileEditorOverlayMode && fileEditorRootContext
      ? `editor_${fileEditorOverlayMode}`
      : pullRequestsVisible
        ? "pull_request_review"
        : automationsVisible
          ? "automations"
          : gitOverlayVisible
            ? "git_review"
            : browserOverlayOpen
              ? browserOverlayMaximized
                ? "browser_fullscreen"
                : "browser_drawer"
              : null;
  useProductViewTracking(
    productSurfaceView(trackedOverlaySurface ?? "inactive", "overlay"),
    "overlay",
    {
      active: trackedOverlaySurface !== null,
      finishWhenInactive: true,
    },
  );

  return (
    <>
      <WelcomeOverlay />
      <WhatsNewOverlay />
      <TelemetryConsentPrompt />
      <AgentDiscoveryOverlay />
      {forkSourceThreadId ? (
        <Suspense fallback={null}>
          <DeferredThreadForkDialog
            key={`${forkSourceThreadId}:${forkThroughItemId ?? "latest"}`}
            sourceThreadId={forkSourceThreadId}
            throughItemId={forkThroughItemId}
          />
        </Suspense>
      ) : null}
      {transferSourceThreadId ? (
        <Suspense fallback={null}>
          <DeferredMoveThreadDialog
            key={transferSourceThreadId}
            sourceThreadId={transferSourceThreadId}
          />
        </Suspense>
      ) : null}
      <OverlayShell
        open={settingsOpen}
        instantEnter
        onExited={() => usePanelStore.getState().closeSettings()}
      >
        <Suspense fallback={<OverlayLoader />}>
          <DeferredSettingsOverlay onClose={() => usePanelStore.getState().closeSettings()} />
        </Suspense>
      </OverlayShell>
      {/* No fade-in: the project settings view is lazily loaded and resolves its
          project as it mounts, so fading it in over the hidden base app just
          shows full-screen acrylic until the content lands. */}
      <OverlayShell
        open={projectSettingsOverlayVisible}
        instantEnter
        onExited={() => usePanelStore.getState().closeProjectSettings()}
      >
        {projectSettingsOverlayVisible && projectSettingsId && (
          <Suspense fallback={<OverlayLoader />}>
            <DeferredProjectSettingsOverlay
              key={`${projectSettingsId}:${projectSettingsSection ?? ""}`}
              projectId={projectSettingsId}
              initialSection={projectSettingsSection}
              onClose={() => usePanelStore.getState().closeProjectSettings()}
            />
          </Suspense>
        )}
      </OverlayShell>
      <OverlayShell
        open={gitOverlayVisible}
        instantEnter
        onExited={() => usePanelStore.getState().setGitOverlayOpen(false)}
      >
        {gitReviewContext && gitReviewProject && (
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center">
                <PixelLoader size="lg" />
              </div>
            }
          >
            <DeferredGitReviewOverlay
              key={`${gitReviewContext.projectId}:${gitReviewContext.worktreePath ?? ""}`}
              project={gitReviewProject}
              {...(gitReviewContext.originComposerId
                ? { threadId: gitReviewContext.originComposerId }
                : {})}
              {...(gitReviewContext.worktreePath
                ? {
                    locationOverride: buildWorktreeLocation(
                      gitReviewProject.location,
                      gitReviewContext.worktreePath,
                    ),
                    statusKey: gitReviewContext.worktreePath,
                    worktreePath: gitReviewContext.worktreePath,
                    worktreeBranch:
                      resolveWorktreeBranch(
                        gitReviewContext.projectId,
                        gitReviewContext.worktreePath,
                      ) ?? undefined,
                    ...(gitReviewIsExperiment
                      ? {}
                      : {
                          onMergeAndRemove: () => {
                            const allThreads = useAppStore.getState().threads;
                            const wtPath = gitReviewContext!.worktreePath;
                            usePanelStore.getState().setGitOverlayOpen(false);
                            usePanelStore.getState().setGitReviewContext(null);
                            if (wtPath) {
                              const siblingIds = linkedWorktreeThreadIds(
                                allThreads,
                                gitReviewProject.id,
                                wtPath,
                                [],
                                gitReviewProject.location.kind === "windows",
                              );
                              void requestWorktreeGroupRemoval(
                                gitReviewProject.id,
                                wtPath,
                                siblingIds,
                              );
                            }
                          },
                        }),
                  }
                : {})}
              onClose={() => {
                usePanelStore.getState().setGitOverlayOpen(false);
                if (!gitReviewAsPanel) usePanelStore.getState().setGitReviewContext(null);
              }}
            />
          </Suspense>
        )}
      </OverlayShell>
      <OverlayShell
        open={pullRequestsVisible}
        instantEnter
        onExited={() => usePanelStore.getState().closePullRequestsOverlay()}
      >
        {pullRequestsVisible && (
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center">
                <PixelLoader size="lg" />
              </div>
            }
          >
            <DeferredPullRequestsOverlay
              onClose={() => usePanelStore.getState().closePullRequestsOverlay()}
            />
          </Suspense>
        )}
      </OverlayShell>
      <OverlayShell
        open={automationsVisible}
        instantEnter
        onExited={() => usePanelStore.getState().closeAutomationsOverlay()}
      >
        {automationsVisible && (
          <BrowserRemoteConnectionGate
            onPair={() => {
              const panelStore = usePanelStore.getState();
              panelStore.closeAutomationsOverlay();
              panelStore.openSettingsSection("remoteServers");
            }}
          >
            <Suspense fallback={<OverlayLoader />}>
              <DeferredAutomationsView
                onClose={() => usePanelStore.getState().closeAutomationsOverlay()}
              />
            </Suspense>
          </BrowserRemoteConnectionGate>
        )}
      </OverlayShell>
      {/* No fade-in: this view builds its model and fetches workflows as it
          mounts, so fading it in over the hidden base app just shows
          full-screen acrylic until the content lands. */}
      <OverlayShell
        open={githubActionsVisible}
        instantEnter
        onExited={() => usePanelStore.getState().setGitHubActionsContext(null)}
      >
        {githubActionsContext && (
          <BrowserRemoteConnectionGate
            onPair={() => {
              const panelStore = usePanelStore.getState();
              panelStore.setGitHubActionsContext(null);
              panelStore.openSettingsSection("remoteServers");
            }}
          >
            <Suspense fallback={<OverlayLoader />}>
              <DeferredGitHubActionsView
                {...(githubActionsContext.projectId
                  ? { projectId: githubActionsContext.projectId }
                  : {})}
                {...(githubActionsContext.runId ? { runId: githubActionsContext.runId } : {})}
                onClose={() => usePanelStore.getState().setGitHubActionsContext(null)}
              />
            </Suspense>
          </BrowserRemoteConnectionGate>
        )}
      </OverlayShell>
      <OverlayShell
        open={fileEditorOverlayMode === "fullscreen"}
        instantEnter
        onExited={() => setFileEditorOverlayMode(null)}
      >
        {fileEditorRootContext ? (
          <Suspense>
            <DeferredFileEditorOverlay onClose={() => setFileEditorOverlayMode(null)} />
          </Suspense>
        ) : null}
      </OverlayShell>
      <DeferredBrowserHost />
      <UsageLoginConfirmationDialog />
      <DeferredLoginTerminalOverlay />
      <DeferredCreateProjectModal />
      <DeferredCloneProjectModal />
      <DeferredAddRemoteFolderModal />
    </>
  );
}

function OverlayLoader() {
  return (
    <div className="flex flex-1 items-center justify-center">
      <PixelLoader size="lg" />
    </div>
  );
}

function DeferredBrowserHost() {
  const browserPanelOpen = usePanelStore((s) => s.browserPanelOpen);
  const browserOverlayOpen = usePanelStore((s) => s.browserOverlayOpen);
  const extracted = useBrowserPanelStore((s) => s.extracted);
  const hasTabs = useBrowserPanelStore((s) => s.residentTabs.length > 0);
  const automationActive = useBrowserPanelStore((s) => s.automationActive);
  const enabled = useEverEnabled(
    !extracted && (browserPanelOpen || browserOverlayOpen || (hasTabs && automationActive)),
  );

  return enabled ? (
    <Suspense>
      <PrewarmedBrowserHost />
    </Suspense>
  ) : null;
}

function DeferredLoginTerminalOverlay() {
  const active = useLoginTerminalStore((state) => state.active !== null);
  const enabled = useEverEnabled(active);
  return enabled ? (
    <Suspense>
      <PrewarmedLoginTerminalOverlay />
    </Suspense>
  ) : null;
}

function DeferredCreateProjectModal() {
  const open = usePanelStore((state) => state.createProjectModalOpen);
  const enabled = useEverEnabled(open);
  return enabled ? (
    <Suspense>
      <PrewarmedCreateProjectModal />
    </Suspense>
  ) : null;
}

function DeferredCloneProjectModal() {
  const open = usePanelStore((state) => state.cloneProjectModalOpen);
  const enabled = useEverEnabled(open);
  return enabled ? (
    <Suspense>
      <PrewarmedCloneProjectModal />
    </Suspense>
  ) : null;
}

function DeferredAddRemoteFolderModal() {
  const open = usePanelStore((state) => state.remoteFolderPickerConnectionKey !== null);
  const enabled = useEverEnabled(open);
  return enabled ? (
    <Suspense>
      <PrewarmedAddRemoteFolderModal />
    </Suspense>
  ) : null;
}

function UsageLoginConfirmationDialog() {
  const request = useBrowserPanelStore((s) => s.usageLoginConfirmation);

  const [reloadRequest, setReloadRequest] = useState<string | null>(null);
  if (!request) return null;
  const activeRequest = request;
  const reload = !!request.allowBackgroundReload && request.requestId === reloadRequest;

  function respond(action: UsageLoginConfirmationAction) {
    const requestId = activeRequest.requestId;
    setReloadRequest(null);
    useBrowserPanelStore.getState().clearUsageLoginConfirmation(requestId);
    void readBridge()
      .resolveUsageLoginConfirmation({ requestId, action })
      .catch(() => {});
  }

  return (
    <AlertDialog.Backdrop isOpen onOpenChange={(open) => !open && respond("cancel")}>
      <AlertDialog.Container size="sm">
        <AlertDialog.Dialog className="sm:max-w-[420px] !p-4">
          <AlertDialog.Header className="gap-1">
            <AlertDialog.Heading>
              <Trans>Use detected session?</Trans>
            </AlertDialog.Heading>
            <p className="text-sm leading-5 text-muted">
              <Trans>Found a signed-in {activeRequest.providerLabel} session.</Trans>
            </p>
          </AlertDialog.Header>
          <AlertDialog.Body>
            <p className="text-sm leading-5 text-muted">
              <Trans>
                Use this account for usage tracking, or change users in the browser before
                continuing.
              </Trans>
            </p>
            {request.allowBackgroundReload ? (
              <Checkbox
                className="mt-3"
                isSelected={reload}
                onChange={(checked) => setReloadRequest(checked ? request.requestId : null)}
              >
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <Trans>
                    Reload the billing page in the background every 30 minutes for this session
                  </Trans>
                </Checkbox.Content>
              </Checkbox>
            ) : null}
          </AlertDialog.Body>
          <AlertDialog.Footer>
            <Button slot="close" variant="ghost" className="text-muted">
              <Trans>Cancel</Trans>
            </Button>
            <Button variant="tertiary" onPress={() => respond("change")}>
              <Trans>Change User</Trans>
            </Button>
            <Button variant="primary" onPress={() => respond(reload ? "use-and-reload" : "use")}>
              <Trans>Use Session</Trans>
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
}
