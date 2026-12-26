import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppView, Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { openGitReviewForWorktree } from "@/renderer/actions/gitActions";
import { dockPanelTab, openGitReview } from "@/renderer/actions/panelActions";
import { openWorktreeTerminal, toggleGlobalTerminal } from "@/renderer/actions/terminalActions";
import { useIsWorktreeFilesPanelActive } from "@/renderer/hooks/uiSelectors";
import { usePanelVisibility } from "@/renderer/views/MainView/parts/AppShell/parts/usePanelVisibility";
import { useAppStore } from "./appStore";
import { useDevTerminalStore } from "./devTerminalStore";
import { useFileEditorStore } from "./fileEditorStore";
import {
  isPanelTabForeign,
  isRightPanelHiddenForFocus,
  revealRightPanelTab,
  useResetPanelRevealOnFocusChange,
} from "./panelFocusScope";
import { usePanelStore } from "./panelStore";
import { useSharedSettings } from "./sharedSettingsStore";

const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-12-24T00:00:00.000Z",
};
const worktreePath = "/repo-worktree";

function makeThread(id: string, projectId: string, worktree?: string): Thread {
  return {
    id,
    projectId,
    ...(worktree ? { worktreePath: worktree } : {}),
    title: id,
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: project.createdAt,
    updatedAt: project.createdAt,
  };
}

const threadView = (id: string): AppView => ({ kind: "thread", panes: [id] });
const draftView: AppView = { kind: "draft", projectId: project.id };

function focus(view: AppView) {
  useAppStore.setState({ view, focusedPaneId: null });
}

describe("panelFocusScope", () => {
  beforeEach(() => {
    useAppStore.setState({
      projects: [project],
      threads: [
        makeThread("thread-1", project.id, worktreePath),
        makeThread("thread-2", project.id),
        makeThread("home-thread", HOME_PROJECT_ID),
      ],
    });
    focus(threadView("thread-1"));
    useSharedSettings.setState({ terminalPosition: "right", gitReviewMode: "panel" });
    useFileEditorStore.setState({ buffers: {}, overlayMode: null });
    usePanelStore.setState({
      rightPanelFollowsThread: true,
      rightPanelRevealed: null,
      rightPanelTab: "files",
      rightPanelSplit: null,
      bottomPanelDocks: { left: null, right: null },
      filesPanelContext: {
        projectId: project.id,
        projectName: project.name,
        worktreePath,
        rootLabel: "feature",
      },
      gitReviewContext: { projectId: project.id, worktreePath },
      gitReviewAsPanel: true,
      threadDocksPanelOpen: false,
      subAgentPanelContext: null,
      subAgentPanelOpen: false,
    });
    useDevTerminalStore.setState({
      isOpen: true,
      source: "project",
      activeProjectId: project.id,
      activeWorktreePath: worktreePath,
      tabs: [],
    });
  });

  it.each<[string, AppView, boolean]>([
    ["another thread", threadView("thread-2"), false],
    ["a Home thread", threadView("home-thread"), true],
    ["a draft", draftView, true],
    ["a draft pane", threadView(`draft:${project.id}#1`), true],
    ["Home", { kind: "home" }, true],
    ["Pull requests", { kind: "pullRequests" }, true],
  ])("on %s hides another checkout's tabs: %s", (_name, view, hidden) => {
    focus(view);
    for (const tab of ["files", "git", "terminal"] as const) {
      usePanelStore.setState({ rightPanelTab: tab });
      expect(isRightPanelHiddenForFocus()).toBe(hidden);
    }
  });

  it.each([draftView, threadView(`draft:${project.id}#1`)])(
    "hides the same project's Git review when entering a draft in the $kind view",
    (view) => {
      focus(threadView("thread-2"));
      openGitReview(project.id);
      const { result } = renderHook(() => {
        useResetPanelRevealOnFocusChange();
        return usePanelVisibility();
      });
      expect(result.current.sidePanelOpen).toBe(true);
      act(() => focus(view));
      expect(result.current.sidePanelOpen).toBe(false);
      act(() => focus(threadView("thread-2")));
      expect(result.current.sidePanelOpen).toBe(true);
      act(() => focus(view));
      act(() => openGitReview(project.id));
      expect(result.current.sidePanelOpen).toBe(true);
    },
  );

  it("limits an explicit Git open to the current draft visit", () => {
    useAppStore.getState().openDraft(project.id);
    openGitReview(project.id);
    expect(isRightPanelHiddenForFocus()).toBe(false);
    useAppStore.getState().openDraft(project.id);
    expect(isRightPanelHiddenForFocus()).toBe(true);
  });

  it("does not show an empty Git tab on a draft when a background tab is open", () => {
    useSharedSettings.setState({ terminalPosition: "bottom" });
    usePanelStore.setState({ rightPanelTab: "git", usagePanelOpen: true, gitReviewContext: null });
    focus(draftView);
    const { result } = renderHook(() => usePanelVisibility());
    expect(result.current.sidePanelOpen).toBe(false);
    act(() => usePanelStore.setState({ rightPanelFollowsThread: false }));
    expect(result.current.sidePanelOpen).toBe(false);
    act(() => usePanelStore.getState().openUsagePanel());
    expect(result.current.sidePanelOpen).toBe(true);
  });

  it("hides a foreign subagent on another thread unless Thread info is open", () => {
    usePanelStore.setState({
      rightPanelTab: "subagent",
      subAgentPanelOpen: true,
      subAgentPanelContext: { threadId: "thread-1", parentItemId: "agent" },
    });
    expect(isRightPanelHiddenForFocus()).toBe(false);
    focus(threadView("thread-2"));
    expect(isRightPanelHiddenForFocus()).toBe(true);
    usePanelStore.setState({ threadDocksPanelOpen: true });
    expect(isRightPanelHiddenForFocus()).toBe(false);
  });

  it("does not hide the side panel for a tab docked at the bottom", () => {
    useSharedSettings.setState({ terminalPosition: "bottom" });
    focus(draftView);
    expect(isRightPanelHiddenForFocus()).toBe(true);
    usePanelStore.setState({ bottomPanelDocks: { left: "files", right: null } });
    expect(isRightPanelHiddenForFocus()).toBe(false);
  });

  it("reveals only the opened tab, for one visit", () => {
    renderHook(() => useResetPanelRevealOnFocusChange());
    act(() => focus(draftView));
    revealRightPanelTab("terminal");
    expect(usePanelStore.getState().rightPanelTab).toBe("terminal");
    expect(isRightPanelHiddenForFocus()).toBe(false);
    expect(isPanelTabForeign("files")).toBe(true);
    expect(isPanelTabForeign("git")).toBe(true);

    act(() => focus(threadView("thread-1")));
    act(() => focus(draftView));
    expect(isRightPanelHiddenForFocus()).toBe(true);
  });

  it("does not bring the side panel back for a bottom terminal", () => {
    useSharedSettings.setState({ terminalPosition: "bottom" });
    focus(draftView);
    revealRightPanelTab("terminal");
    expect(isRightPanelHiddenForFocus()).toBe(true);
  });

  it.each([
    ["git", () => openGitReview(project.id, worktreePath)],
    ["git", () => openGitReviewForWorktree(project.id, worktreePath)],
    ["terminal", () => openWorktreeTerminal(project.id, worktreePath)],
  ] as const)("opening hidden %s shows it instead of closing it", (tab, open) => {
    usePanelStore.setState({ rightPanelTab: tab });
    focus(draftView);
    expect(isRightPanelHiddenForFocus()).toBe(true);
    open();
    expect(isRightPanelHiddenForFocus()).toBe(false);
    expect(usePanelStore.getState().gitReviewContext).not.toBeNull();
    expect(useDevTerminalStore.getState().isOpen).toBe(true);
  });

  it("shows a global terminal that was split behind a hidden tab", () => {
    useDevTerminalStore.setState({ source: "global" });
    usePanelStore.setState({ rightPanelSplit: { tab: "terminal", placement: "bottom" } });
    focus(draftView);
    toggleGlobalTerminal();
    expect(useDevTerminalStore.getState().isOpen).toBe(true);
    expect(usePanelStore.getState().rightPanelTab).toBe("terminal");
  });

  it("splits the draft's own files when a foreign tab is dragged", () => {
    focus(draftView);
    usePanelStore.setState({ usagePanelOpen: true, rightPanelTab: "usage" });
    dockPanelTab("files", { zone: "right-panel", placement: "bottom" });
    expect(usePanelStore.getState()).toMatchObject({
      rightPanelTab: "usage",
      rightPanelSplit: { tab: "files" },
    });
    expect(usePanelStore.getState().filesPanelContext?.worktreePath).toBeUndefined();
    expect(isPanelTabForeign("files")).toBe(false);
  });

  it("clears a row's highlight while hidden without re-rendering unrelated rows", () => {
    const active = renderHook(() => useIsWorktreeFilesPanelActive(worktreePath));
    expect(active.result.current).toBe(true);
    const rendered = vi.fn<() => void>();
    renderHook(() => {
      rendered();
      return useIsWorktreeFilesPanelActive("/other");
    });
    act(() => focus(threadView("thread-2")));
    expect(rendered).toHaveBeenCalledTimes(1);
    act(() => focus(draftView));
    expect(active.result.current).toBe(false);
  });
});
