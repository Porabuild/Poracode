// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElectronHostBridge } from "@/shared/clientRuntime";
import type {
  Project,
  PullRequestSummary,
  ScheduledTask,
  ScheduledTaskRun,
} from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSidebarOverlayStore } from "@/renderer/state/sidebarOverlayStore";
import {
  gitReviewSidebarListScrollClass,
  sidebarBodyScrollClass,
  sidebarControlStackClass,
  sidebarIconRailClass,
  sidebarIconRailFooterClass,
} from "./sidebarChrome";
import { PrListPanel } from "@/renderer/views/PullRequestsOverlay/list/PrListPanel";
import { DEFAULT_PR_LIST_FILTERS } from "@/renderer/views/PullRequestsOverlay/list/prListModel";
import type { PrListController } from "@/renderer/views/PullRequestsOverlay/list/usePrListController";
import { GitHubActionsSidebar } from "@/renderer/views/GitHubActionsView/GitHubActionsSidebar";
import { AutomationList } from "@/renderer/views/AutomationsView/list/AutomationList";
import { ResultsList } from "@/renderer/views/AutomationsView/results/ResultsList";

const platform = vi.hoisted(() => ({ mac: false, windows: false }));
const compact = vi.hoisted(() => ({ value: false }));

vi.mock("@/renderer/bridge", () => ({
  isMac: () => platform.mac,
  isWindows: () => platform.windows,
  isRemoteSession: () => false,
  readBridge: () => ({}),
}));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => compact.value,
}));

const project: Project = {
  id: "project-1",
  name: "Poracode",
  location: { kind: "windows", path: "E:\\work\\poracode" },
  createdAt: "2026-07-13T10:00:00.000Z",
};

const prSummary: PullRequestSummary = {
  pr: {
    number: 42,
    state: "open",
    title: "Align sidebar layout across overlays",
    url: "https://github.com/example/poracode/pull/42",
    baseBranch: "master",
    isDraft: false,
    viewerDidAuthor: true,
    updatedAt: "2026-07-13T11:00:00.000Z",
  },
  headBranch: "fix/sidebar",
  author: { login: "octocat" },
  additions: 10,
  deletions: 2,
  repository: "example/poracode",
  reviewRequested: false,
};

function makePrController(): PrListController {
  return {
    state: "open",
    setState: () => {},
    sort: "updated",
    setSort: () => {},
    filters: DEFAULT_PR_LIST_FILTERS,
    setFilters: () => {},
    data: {
      entries: [{ project, summary: prSummary }],
      projects: [project],
      hasProjects: true,
      failures: [],
      loading: false,
      loadingRows: false,
      refresh: () => {},
      accountKey: () => undefined,
    },
    filterControls: {
      state: "open",
      setState: () => {},
      filters: DEFAULT_PR_LIST_FILTERS,
      setFilters: () => {},
      repositories: ["example/poracode"],
      authors: ["octocat"],
      labels: [],
    },
    filterCount: 0,
    clearFilters: () => {},
  } as unknown as PrListController;
}

describe("sidebarChrome layout consistency", () => {
  beforeEach(() => {
    platform.mac = false;
    platform.windows = false;
    compact.value = false;
    delete window.poracodeHost;
    useSidebarOverlayStore.setState({ isCollapsed: false, isNarrow: false });
  });

  afterEach(() => {
    delete window.poracodeHost;
  });

  it("computes scroll classes cleanly across Windows, non-Windows, overflowX, and panel/overlay modes", () => {
    expect(sidebarBodyScrollClass()).toContain("pr-2");
    expect(sidebarBodyScrollClass()).toContain("overflow-x-hidden");
    expect(sidebarBodyScrollClass({ overflowX: "auto" })).toContain("overflow-x-auto");
    expect(sidebarBodyScrollClass({ overflowX: "auto" })).not.toContain("overflow-x-hidden");

    platform.windows = true;
    expect(sidebarBodyScrollClass()).not.toContain("pr-2");
    expect(sidebarBodyScrollClass()).toContain("-mr-2");

    expect(gitReviewSidebarListScrollClass("overlay")).toContain("-mr-2");
    expect(gitReviewSidebarListScrollClass("overlay")).toContain("[scrollbar-gutter:stable]");
    expect(gitReviewSidebarListScrollClass("panel")).not.toContain("-mr-2");
    expect(gitReviewSidebarListScrollClass("panel")).toContain("[scrollbar-gutter:stable]");
    expect(gitReviewSidebarListScrollClass("panel")).not.toContain("  ");
  });

  it("matches main collapsed icon rail top inset on macOS Electron vs web and Windows/Linux", () => {
    expect(sidebarIconRailClass()).toContain("pt-2");
    expect(sidebarIconRailFooterClass).toContain("pb-2");

    // macOS desktop web client (no native traffic lights) keeps pt-2.
    platform.mac = true;
    expect(sidebarIconRailClass()).toContain("pt-2");
    expect(sidebarIconRailClass()).not.toContain("pt-0");

    // macOS Electron window reserves hiddenInset traffic lights above, so rail starts at pt-0.
    window.poracodeHost = {} as ElectronHostBridge;
    expect(sidebarIconRailClass()).toContain("pt-0");
    expect(sidebarIconRailClass()).not.toContain("pt-2");
  });

  it("omits duplicate horizontal padding in PrListPanel when inSidebar and keeps px-2 when standalone", () => {
    const { rerender } = render(
      <PrListPanel
        controller={makePrController()}
        hideTitle
        inSidebar
        selectedKey={null}
        onOpen={() => {}}
      />,
    );

    const search = screen.getByRole("textbox", { name: "Search or paste a pull request link" });
    const controlsStack = search.closest(".space-y-1");
    expect(controlsStack).not.toBeNull();
    for (const token of sidebarControlStackClass.split(" ")) {
      expect(controlsStack).toHaveClass(token);
    }
    expect(controlsStack).not.toHaveClass("px-2");

    const row = screen.getByRole("button", { name: /Align sidebar layout across overlays/ });
    const scrollContainer = row.closest(".overflow-y-auto");
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer).not.toHaveClass("px-2");
    for (const token of sidebarBodyScrollClass().split(" ")) {
      expect(scrollContainer).toHaveClass(token);
    }

    // Standalone desktop PullRequestsView omits inSidebar and retains its own px-2 inset.
    rerender(
      <PrListPanel
        controller={makePrController()}
        hideTitle
        selectedKey={null}
        onOpen={() => {}}
      />,
    );
    const standaloneSearch = screen.getByRole("textbox", {
      name: "Search or paste a pull request link",
    });
    expect(standaloneSearch.closest(".space-y-1")).toHaveClass("px-2");
    expect(
      screen
        .getByRole("button", { name: /Align sidebar layout across overlays/ })
        .closest(".overflow-y-auto"),
    ).toHaveClass("px-2");
  });

  it("pins the project picker above the scroll container and reveals workflow actions only on hover or keyboard focus-visible", () => {
    render(
      <GitHubActionsSidebar
        projects={[project]}
        selectedProjectId={project.id}
        accounts={[{ host: "github.com", login: "octocat", active: true }]}
        workflows={[
          { id: 1, name: "CI Matrix", path: ".github/workflows/ci.yml", state: "active" },
          { id: 2, name: "Release", path: ".github/workflows/release.yml", state: "active" },
        ]}
        selectedWorkflowId={1}
        pinnedWorkflowIds={[2]}
        loading={false}
        onClose={() => {}}
        onSelectProject={() => {}}
        onSelect={() => {}}
        onRun={() => {}}
        onTogglePin={() => {}}
      />,
    );

    const projectTrigger = screen.getByRole("button", { name: "Project" });
    const workflowNav = screen.getByRole("navigation", { name: "Workflows" });
    const scrollContainer = workflowNav.closest(".overflow-y-auto");
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer!.contains(projectTrigger)).toBe(false);

    const runButtons = screen.getAllByRole("button", { name: "Run workflow" });
    expect(runButtons[0]).toHaveClass("w-0", "group-has-[:focus-visible]:w-6");
    expect(runButtons[0]).not.toHaveClass("group-focus-within:w-6");
    expect(screen.getByRole("button", { name: "Pin workflow" })).toHaveClass(
      "w-0",
      "group-has-[:focus-visible]:w-6",
    );
    expect(screen.getByRole("button", { name: "Unpin workflow" })).toHaveClass("w-6");
  });

  it("uses main-sidebar px-2 horizontal alignment and compact desktop row density in AutomationList and ResultsList", () => {
    const task: ScheduledTask = {
      id: "auto-1",
      name: "Daily PR digest",
      prompt: "Summarize PRs",
      agentKind: "claude",
      config: { model: "claude-fable-5" },
      recurrence: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
      enabled: true,
      nextRunAt: "2026-07-14T09:00:00.000Z",
      lastRunAt: null,
      lastCompletedAt: null,
      lastStatus: "never",
      lastResult: null,
      lastError: null,
      createdAt: "2026-07-13T10:00:00.000Z",
      updatedAt: "2026-07-13T10:00:00.000Z",
    };

    const run: ScheduledTaskRun = {
      id: "run-1",
      scheduleId: task.id,
      threadId: "thread-1",
      startedAt: "2026-07-13T09:00:00.000Z",
      completedAt: "2026-07-13T09:01:00.000Z",
      status: "succeeded",
      summary: "All PRs summarized.",
      error: null,
    };

    render(
      <>
        <AutomationList
          groups={[{ id: "active", tasks: [task] }]}
          selectedId={task.id}
          hiddenByWorkspaceCount={0}
          projectName={() => "Poracode"}
          onSelect={() => {}}
        />
        <ResultsList
          runs={[run]}
          filter="all"
          hasQuery={false}
          selectedId={null}
          automationName={() => task.name}
          hasMore={false}
          loadingMore={false}
          onLoadMore={() => {}}
          onOpen={() => {}}
        />
      </>,
    );

    const heading = screen.getByRole("heading", { name: /Active/ });
    expect(heading).toHaveClass("px-2");
    expect(heading).not.toHaveClass("px-2.5");

    const automationRow = within(heading.closest("section")!).getByRole("button");
    expect(automationRow).toHaveClass("px-2", "py-1", "gap-2");
    expect(automationRow).not.toHaveClass("px-2.5");

    const resultRow = screen.getByRole("button", { name: /View result for Daily PR digest/ });
    expect(resultRow).toHaveClass("px-2", "py-1.5", "gap-2");
    expect(resultRow).not.toHaveClass("px-2.5");
  });
});
