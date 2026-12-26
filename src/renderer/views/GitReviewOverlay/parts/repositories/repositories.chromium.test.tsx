import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { workspaceProject } from "@/renderer/testUtils/repositories";

const { LONG_NAME, git } = vi.hoisted(() => ({
  /** Nothing is changed any more, and one commit waits for its push. */
  git: { isCommitted: false },
  LONG_NAME: "a-repository-with-a-name-that-is-much-longer-than-a-phone-is-wide",
}));

vi.mock("@/renderer/bridge", async () => {
  const { testRepositories, testRepository, testStatus } =
    await import("@/renderer/testUtils/repositories");
  const repositories = testRepositories("folder", [
    testRepository("api", { description: "HTTP service", baseBranch: "develop" }),
    testRepository("web-app", { state: "not_downloaded", submodule: true }),
    testRepository(LONG_NAME, { currentBranch: `feature/${LONG_NAME}` }),
  ]);
  const status = (payload: { projectLocation: ProjectLocation }): GitStatusResult => {
    const { projectLocation } = payload;
    const path = projectLocation.kind === "wsl" ? "" : projectLocation.path;
    return testStatus(git.isCommitted ? [] : ["src/index.ts", "src/routes/a.ts"], {
      ahead: git.isCommitted ? 1 : 0,
      branch: path.endsWith("/api") ? "main" : `feature/${LONG_NAME}`,
    });
  };
  const bridge = {
    platform: "darwin",
    listProjectRepositories: async () => repositories,
    getGitStatus: async (payload: { projectLocation: ProjectLocation }) => status(payload),
    gitListBranches: async () => ({ current: "main", branches: [] }),
    gitProjectSnapshot: async (payload: { projectLocation: ProjectLocation }) => ({
      status: status(payload),
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: false,
    }),
    gitGetWorktreeSourceBranch: async () => ({
      sourceBranch: null,
      commitsAhead: 0,
      sourceAhead: 0,
    }),
    onSupervisorEvent: () => () => undefined,
  };
  return {
    readBridge: () => bridge,
    isRemoteSession: () => false,
    isMac: () => true,
    isWindows: () => false,
  };
});

import { showGitReviewPanel } from "@/renderer/actions/panelActions";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { repositoryStatusKey } from "@/renderer/state/projectRepositories/repositoryScope";
import { RepositoriesSection } from "@/renderer/views/ProjectSettingsOverlay/parts/RepositoriesSection";
import { GitReviewPanel } from "../GitReviewPanel";

/** Elements that reach past the right edge of the frame without being clipped. */
function overflowing(frame: HTMLElement): string[] {
  const right = frame.getBoundingClientRect().right + 0.5;
  return [...frame.querySelectorAll<HTMLElement>("button, input, textarea, p")]
    .filter((element) => element.getBoundingClientRect().right > right)
    .map((element) => element.textContent ?? "");
}

/** Columns of an element, 1 px apart, where something else would take the click. */
function coveredColumns(element: HTMLElement): number[] {
  const { left, right, top, height } = element.getBoundingClientRect();
  const covered = [];
  for (let x = left + 1; x < right - 1; x += 1) {
    if (!element.contains(document.elementFromPoint(x, top + height / 2))) covered.push(x - left);
  }
  return covered;
}

describe.each([
  ["desktop dock", 340, false],
  ["phone", 390, true],
])("repositories on %s", (_name, width, touchMode) => {
  beforeEach(async () => {
    git.isCommitted = false;
    __resetProjectRepositoriesForTest();
    const { page } = (await import("vitest/browser")) as unknown as {
      page: { viewport: (width: number, height: number) => Promise<void> };
    };
    await page.viewport(touchMode ? width : 1000, 760);
    useAppStore.setState({
      projects: [workspaceProject],
      threads: [],
      view: { kind: "draft", projectId: workspaceProject.id },
    });
    useGitStore.setState({ statuses: {}, ghAvailable: {}, prData: {} });
    usePanelStore.setState({ rightPanelSplit: null, mobileUtilityPage: "workspace" });
  });
  afterEach(cleanup);

  function renderPanel() {
    showGitReviewPanel(workspaceProject.id);
    render(
      <div data-testid="frame" className="bg-background" style={{ width, height: 700 }}>
        <GitReviewPanel
          project={workspaceProject}
          onClose={() => undefined}
          onExpandToOverlay={() => undefined}
          {...(touchMode ? { touchMode: true } : {})}
        />
      </div>,
    );
  }

  it("fits the grouped Git panel", async () => {
    renderPanel();
    const api = await screen.findByRole("button", { name: /^api/ });
    await screen.findByRole("region", { name: LONG_NAME });
    const frame = screen.getByTestId("frame");
    expect(overflowing(frame)).toEqual([]);
    const filter = screen.getByText("All repos");
    expect(filter.scrollWidth).toBeLessThanOrEqual(filter.clientWidth);
    expect(api.getBoundingClientRect().height).toBeGreaterThanOrEqual(touchMode ? 44 : 28);
  });

  it("fits the panel of one chosen repository", async () => {
    useProjectRepositoriesStore.getState().setFilter(workspaceProject.id, LONG_NAME);
    renderPanel();
    await screen.findByRole("button", { name: new RegExp(`^Commit.* · ${LONG_NAME}$`) });
    expect(overflowing(screen.getByTestId("frame"))).toEqual([]);
    const branch = screen.getByRole("button", { name: "Switch branch" });
    const sync = screen.getByRole("button", { name: `Sync · ${LONG_NAME}` });
    expect(branch.getBoundingClientRect().right).toBeLessThanOrEqual(
      sync.getBoundingClientRect().left,
    );
    expect(branch.getBoundingClientRect().width).toBeGreaterThan(40);
  });

  it("fits the named push of the repository that was just committed", async () => {
    git.isCommitted = true;
    useProjectRepositoriesStore
      .getState()
      .finishCommit(
        workspaceProject.id,
        LONG_NAME,
        repositoryStatusKey(workspaceProject.id, LONG_NAME),
      );
    renderPanel();
    const footer = `Push (1) · ${LONG_NAME}`;
    const [push] = await screen.findAllByRole("button", { name: footer });
    await document.fonts.ready;
    expect(overflowing(screen.getByTestId("frame"))).toEqual([]);
    expect(push).toBeVisible();
    const branch = screen.getByRole("button", { name: "Switch branch" });
    expect(branch.getBoundingClientRect().width).toBeGreaterThan(40);
    expect(screen.getByText("↑1").getBoundingClientRect().width).toBeGreaterThan(8);
    expect(screen.getByText(`· ${LONG_NAME}`).getBoundingClientRect().width).toBeGreaterThan(55);
  });

  it("lets every part of Revert all be clicked", async () => {
    const { userEvent } = (await import("vitest/browser")) as unknown as {
      userEvent: { hover: (element: Element) => Promise<void> };
    };
    renderPanel();
    const api = await screen.findByRole("region", { name: "api" });
    // On a phone a long press opens these actions instead.
    const revert = within(api).queryByTitle("Revert all");
    expect(revert === null).toBe(touchMode);
    await userEvent.hover(within(api).getByRole("button", { name: /^api/ }));
    const covered = revert ? coveredColumns(revert) : [];
    expect(covered).toEqual([]);
  });

  it("fits repository settings, as separate rows", async () => {
    render(
      <div data-testid="frame" className="flex bg-background" style={{ width, height: 700 }}>
        <RepositoriesSection projectId={workspaceProject.id} />
      </div>,
    );
    const api = await screen.findByRole("button", { name: /^api/ });
    const next = screen.getByRole("button", { name: /^web-app/ });
    expect(next.getBoundingClientRect().top - api.getBoundingClientRect().bottom).toBeGreaterThan(
      4,
    );
    fireEvent.click(api);
    await screen.findByRole("textbox", { name: "Description" });
    expect(overflowing(screen.getByTestId("frame"))).toEqual([]);
  });
});
