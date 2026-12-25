import { preloadable } from "@/renderer/utils/preloadable";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import { createDeferredPrewarmRunner } from "@/renderer/utils/deferredPrewarm";

export const DeferredFeedbackDialog = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/common/FeedbackDialog").then((module) => module.FeedbackDialog),
);

export const DeferredThreadForkDialog = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/thread/ThreadForkDialog").then((module) => module.ThreadForkDialog),
);

export const DeferredMoveThreadDialog = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/thread/MoveThreadDialog").then((module) => module.MoveThreadDialog),
);

export const DeferredDeviceWorkspace = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/devices/DeviceWorkspace").then((module) => module.DeviceWorkspace),
);

export const DeferredCommandPalette = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/commands/CommandPalette").then((module) => module.CommandPalette),
);

export const DeferredItemMarkdownInner = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/thread/ChatPane/parts/items/ItemMarkdownInner").then(
    (module) => module.default,
  ),
);

export const DeferredSettingsOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/SettingsOverlay/SettingsOverlay").then(
    (module) => module.SettingsOverlay,
  ),
);

export const DeferredProjectSettingsOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/ProjectSettingsOverlay/ProjectSettingsOverlay").then(
    (module) => module.ProjectSettingsOverlay,
  ),
);

export const DeferredCreateProjectModal = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/CreateProject/CreateProjectModal").then(
    (module) => module.CreateProjectModal,
  ),
);

export const DeferredCloneProjectModal = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/CreateProject/CloneProjectModal").then(
    (module) => module.CloneProjectModal,
  ),
);

export const DeferredAddRemoteFolderModal = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/CreateProject/AddRemoteFolderModal").then(
    (module) => module.AddRemoteFolderModal,
  ),
);

export const DeferredProjectAuxiliaryPanel = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/ProjectAuxiliaryPanel").then(
    (module) => module.ProjectAuxiliaryPanel,
  ),
);

export const DeferredMobileWorkspacePage = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/MobileWorkspacePage").then(
    (module) => module.MobileWorkspacePage,
  ),
);

export const DeferredDevTerminalPanel = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/RightPanel/parts/DevTerminalPanel/DevTerminalPanel").then(
    (module) => module.DevTerminalPanel,
  ),
);

export const DeferredBrowserHost = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/MainView/parts/RightPanel/parts/BrowserPanel/BrowserHost").then(
    (module) => module.BrowserHost,
  ),
);

export const DeferredLoginTerminalOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/LoginTerminalOverlay/LoginTerminalOverlay").then(
    (module) => module.LoginTerminalOverlay,
  ),
);

export const DeferredGlobalTerminalPanel = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/GlobalTerminalPanel/GlobalTerminalPanel").then(
    (module) => module.GlobalTerminalPanel,
  ),
);

export const DeferredFileEditorPanel = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/FileEditorOverlay/parts/FileEditorPanel").then(
    (module) => module.FileEditorPanel,
  ),
);

export const DeferredFileEditorOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/FileEditorOverlay/FileEditorOverlay").then(
    (module) => module.FileEditorOverlay,
  ),
);

export const DeferredGitReviewPanel = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/GitReviewOverlay/parts/GitReviewPanel").then(
    (module) => module.GitReviewPanel,
  ),
);

export const DeferredGitReviewOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/GitReviewOverlay/GitReviewOverlay").then(
    (module) => module.GitReviewOverlay,
  ),
);

export const DeferredPullRequestsOverlay = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/PullRequestsOverlay/PullRequestsOverlay").then(
    (module) => module.PullRequestsOverlay,
  ),
);

export const DeferredAutomationsView = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/AutomationsView/AutomationsView").then(
    (module) => module.AutomationsView,
  ),
);

export const DeferredGitHubActionsView = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/views/GitHubActionsView/GitHubActionsView").then(
    (module) => module.GitHubActionsView,
  ),
);

export const DeferredInlineDiffView = /* @__PURE__ */ preloadable(() =>
  import("@/renderer/components/thread/ChatPane/parts/items/InlineDiffView").then(
    (module) => module.InlineDiffView,
  ),
);

const desktopPrewarmTasks = () =>
  [
    // The first terminal open is visibly laggy: the surface pays xterm module
    // evaluation, terminal-font loading, WebGL context creation and shader
    // compilation while the panel animates in. Warm the rendering runtime with
    // a throwaway hidden surface first, then load both terminal-layout chunks,
    // so none of that work competes with the panel's first-open animation.
    () => {
      if (document.documentElement.dataset.windowKind === "quickComposer") {
        return Promise.resolve();
      }
      return import("@/renderer/components/terminal/terminalPrewarm").then((module) =>
        module.prewarmTerminalSurface(),
      );
    },
    DeferredDevTerminalPanel.preload,
    DeferredProjectAuxiliaryPanel.preload,
    DeferredCommandPalette.preload,
    DeferredItemMarkdownInner.preload,
    DeferredSettingsOverlay.preload,
    DeferredCreateProjectModal.preload,
    DeferredCloneProjectModal.preload,
    DeferredAddRemoteFolderModal.preload,
    DeferredProjectSettingsOverlay.preload,
    DeferredBrowserHost.preload,
    DeferredLoginTerminalOverlay.preload,
    DeferredFileEditorPanel.preload,
    DeferredFileEditorOverlay.preload,
    DeferredGitReviewPanel.preload,
    DeferredGitReviewOverlay.preload,
    DeferredPullRequestsOverlay.preload,
    DeferredAutomationsView.preload,
    DeferredGitHubActionsView.preload,
    DeferredInlineDiffView.preload,
  ] as const;

const compactPrewarmTasks = () =>
  [
    DeferredMobileWorkspacePage.preload,
    DeferredItemMarkdownInner.preload,
    DeferredSettingsOverlay.preload,
    DeferredProjectSettingsOverlay.preload,
    DeferredGitReviewPanel.preload,
    DeferredGitReviewOverlay.preload,
    DeferredPullRequestsOverlay.preload,
    DeferredGitHubActionsView.preload,
    DeferredInlineDiffView.preload,
  ] as const;

export type DeferredFeaturePrewarmTarget = "desktop" | "compact";

// Built on first use so the task lists, and the chunks they import, are only
// reachable from a build that can prewarm.
let prewarmRunners: Record<
  DeferredFeaturePrewarmTarget,
  ReturnType<typeof createDeferredPrewarmRunner>
> | null = null;

export function startDeferredFeaturePrewarm(
  target: DeferredFeaturePrewarmTarget = "desktop",
): () => void {
  // The extension's chat sidebar opens none of these surfaces. Returning
  // before the task lists lets its build drop their chunks entirely.
  if (import.meta.env.VITE_PORACODE_BUILD_TARGET === "extension") return () => {};
  prewarmRunners ??= {
    desktop: createDeferredPrewarmRunner(desktopPrewarmTasks()),
    compact: createDeferredPrewarmRunner(compactPrewarmTasks()),
  };
  // Browser chunks need a network/cache fetch; local packaged imports do not.
  return prewarmRunners[target]({ requiresOnline: isBrowserClientRuntime() });
}
