import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ProjectLocation, ProjectRepositories, Thread } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  testStatus,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const list = vi.hoisted(() => vi.fn<() => Promise<ProjectRepositories>>());
const showGitReviewPanel = vi.hoisted(() => vi.fn<() => void>());
vi.mock(import("@/renderer/bridge"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readBridge: () =>
      ({
        listProjectRepositories: list,
        getGitStatus: async (payload: { projectLocation: ProjectLocation }) => {
          const { projectLocation } = payload;
          const path = projectLocation.kind === "wsl" ? "" : projectLocation.path;
          return testStatus(
            path.endsWith("/api") ? ["a.ts"] : path.endsWith("/web-app") ? ["a.ts", "b.ts"] : [],
          );
        },
      }) as unknown as ReturnType<typeof actual.readBridge>,
  };
});
vi.mock(import("@/renderer/actions/panelActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  showGitReviewPanel,
}));

import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { ThreadChangesDock } from "./ThreadChangesDock";

beforeEach(() => {
  __resetProjectRepositoriesForTest();
  list
    .mockReset()
    .mockResolvedValue(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app"),
        testRepository("docs"),
      ]),
    );
  useAppStore.setState({
    projects: [workspaceProject],
    threads: [{ id: "t1", projectId: workspaceProject.id, title: "Thread" } as Thread],
  });
  useGitStore.setState({ statuses: {}, worktreeStatuses: {}, ghAvailable: {}, prData: {} });
});

it("lists changed repositories with their own totals and opens the one chosen", async () => {
  render(<ThreadChangesDock threadId="t1" />);
  const repositories = within(await screen.findByRole("list", { name: "Repositories" }));
  const web = await repositories.findByRole("button", { name: /^web-app/ });
  expect(web).toHaveTextContent("+2");
  expect(repositories.getByRole("button", { name: /^api/ })).toHaveTextContent("+1");
  expect(repositories.queryByRole("button", { name: /^docs/ })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^acme-workspace/ })).toHaveTextContent("+3");

  fireEvent.click(web);
  expect(useProjectRepositoriesStore.getState().filters[workspaceProject.id]).toBe("web-app");
  expect(showGitReviewPanel).toHaveBeenCalledWith(workspaceProject.id, undefined, "t1");
});
