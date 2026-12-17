import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/renderer/adaptiveLayout", () => ({
  isCompactLayoutViewport: () => true,
}));

import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  openFilesPanel,
  openGitReview,
  showGitReviewPage,
  showSubAgentPanel,
} from "./panelActions";

describe("compact panel actions", () => {
  beforeEach(() => {
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Poracode",
          path: "/repo",
          location: { kind: "posix", path: "/repo" },
        } as never,
      ],
    });
    usePanelStore.setState({
      gitReviewContext: null,
      gitReviewAsPanel: false,
      gitOverlayOpen: false,
      filesPanelContext: null,
      subAgentPanelContext: null,
      subAgentHistoryStack: [],
      subAgentPanelOpen: false,
      rightPanelTab: "files",
      mobileUtilityPage: null,
    });
  });

  it("opens a Git badge target on the dedicated Git and Files page", () => {
    openGitReview("project-1", "/repo/.poracode/worktrees/mobile", "thread-1");

    expect(usePanelStore.getState()).toMatchObject({
      gitReviewContext: {
        projectId: "project-1",
        worktreePath: "/repo/.poracode/worktrees/mobile",
        originComposerId: "thread-1",
      },
      gitReviewAsPanel: true,
      gitOverlayOpen: false,
      rightPanelTab: "git",
      mobileUtilityPage: "workspace",
    });
  });

  it("routes showGitReviewPage and openFilesPanel to the compact workspace page", () => {
    showGitReviewPage("project-1", "/repo/.poracode/worktrees/mobile");
    expect(usePanelStore.getState()).toMatchObject({
      gitReviewAsPanel: true,
      gitOverlayOpen: false,
      rightPanelTab: "git",
      mobileUtilityPage: "workspace",
    });

    openFilesPanel("project-1", "/repo/.poracode/worktrees/mobile");
    expect(usePanelStore.getState()).toMatchObject({
      filesPanelContext: {
        projectId: "project-1",
        worktreePath: "/repo/.poracode/worktrees/mobile",
      },
      rightPanelTab: "files",
      mobileUtilityPage: "workspace",
    });
  });

  it("pushes nested compact subagents onto subAgentHistoryStack instead of dropping parent", () => {
    showSubAgentPanel("thread-1", "agent-1");
    showSubAgentPanel("thread-1", "agent-2");

    expect(usePanelStore.getState()).toMatchObject({
      mobileUtilityPage: "subagent",
      subAgentPanelContext: { threadId: "thread-1", parentItemId: "agent-2" },
      subAgentHistoryStack: [{ threadId: "thread-1", parentItemId: "agent-1" }],
    });
  });
});
