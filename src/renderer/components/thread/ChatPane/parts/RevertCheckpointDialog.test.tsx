import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileCheckpointTurn, ProjectRepositories } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  testStatus,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const list = vi.hoisted(() => vi.fn<() => Promise<ProjectRepositories>>());
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ listProjectRepositories: list, getGitStatus: async () => testStatus() }),
}));

import { useAppStore } from "@/renderer/state/appStore";
import { __resetProjectRepositoriesForTest } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { DEFAULT_CHECKPOINT_GUARD, RevertCheckpointDialog } from "./CheckpointRevertControls";
import { useRewindRepositories } from "./useRewindRepositories";

function Dialog(props: { worktreePath?: string; errorMessage?: string }) {
  const { worktreePath, ...dialogProps } = props;
  const rewind = useRewindRepositories({
    threadId: "t1",
    checkpointItemId: "c1",
    projectId: workspaceProject.id,
    worktreePath,
  });
  return (
    <RevertCheckpointDialog
      isOpen
      dontAskAgain={false}
      checkpointGuard={DEFAULT_CHECKPOINT_GUARD}
      canRestoreFiles
      repositories={rewind.restored}
      repositoriesLeftAsIs={rewind.leftAsIs}
      onDontAskAgainChange={() => undefined}
      onClose={() => undefined}
      onConfirm={() => undefined}
      {...dialogProps}
    />
  );
}

const turn = {
  baseCheckpointItemId: "c1",
  changedFiles: [
    { path: "src/a.ts", status: "M", repositoryId: "api" },
    { path: "src/b.ts", status: "M", repositoryId: "api" },
    { path: "src/a.ts", status: "M", repositoryId: "web-app" },
  ],
} as FileCheckpointTurn;

describe("rewind dialog", () => {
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
      runtimeItemIdsByThread: { t1: ["c1", "m1"] },
      fileCheckpointTurnsByThread: { t1: { m1: turn } },
    });
  });

  it("names the repositories whose files go back, and no others", async () => {
    render(<Dialog />);
    const items = await screen.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(["api2 files", "web-app1 file"]);
    expect(screen.queryByText(/Added later/)).not.toBeInTheDocument();
  });

  it("says which repositories were added later and stay as they are", async () => {
    list.mockResolvedValue(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app"),
        testRepository("docs"),
        testRepository("old", { hidden: true }),
      ]),
    );
    const saved = (repositoryIds: string[]) =>
      useAppStore.setState({
        fileCheckpointsByThread: { t1: { c1: { ...turn, checkpointItemId: "c1", repositoryIds } } },
      });
    saved(["api"]);
    const view = render(<Dialog />);
    expect(
      await screen.findByText("Added later and left as they are: web-app, docs"),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["api2 files"]);
    view.unmount();

    // Nothing goes back, and the dialog still says why.
    saved(["docs"]);
    render(<Dialog />);
    await screen.findByText("Added later and left as they are: api, web-app");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("stays as it was for one repository, in place and in a worktree", async () => {
    list.mockResolvedValue(testRepositories("single", [testRepository("")]));
    for (const place of [{}, { worktreePath: "/work/wt" }]) {
      const view = render(<Dialog {...place} />);
      await vi.waitFor(() => expect(list).toHaveBeenCalled());
      expect(screen.queryByRole("list")).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("shows the host's reason as it is", () => {
    render(<Dialog errorMessage="Nothing was restored. api: a merge is in progress." />);
    const dialog = within(screen.getByRole("alertdialog"));
    expect(
      dialog.getByText("Nothing was restored. api: a merge is in progress."),
    ).toBeInTheDocument();
  });
});
