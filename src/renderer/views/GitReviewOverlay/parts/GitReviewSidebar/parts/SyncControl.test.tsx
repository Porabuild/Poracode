import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { SyncControl, type SyncControlProps } from "./SyncControl";

function setup(overrides: Partial<SyncControlProps> = {}) {
  const props = {
    hasRemote: true,
    hasTracking: true,
    ahead: 0,
    behind: 0,
    isSyncing: false,
    isPullingFromSource: false,
    actionPhase: null,
    showPhase: true,
    isBusy: false,
    handleSyncAction: vi.fn<SyncControlProps["handleSyncAction"]>(async () => undefined),
    handlePullFromSource: vi.fn<() => Promise<void>>(async () => undefined),
    ...overrides,
  };
  renderWithI18n(<SyncControl {...props} />);
  return props;
}

describe("SyncControl", () => {
  it("shows the synced state and still syncs on press", () => {
    const props = setup();
    const button = screen.getByRole("button", { name: "Sync" });
    expect(button).toHaveTextContent("Synced");
    fireEvent.click(button);
    expect(props.handleSyncAction).toHaveBeenCalledExactlyOnceWith("sync");
    expect(screen.queryByRole("button", { name: "More sync options" })).not.toBeInTheDocument();
  });

  it("pushes local commits", () => {
    const props = setup({ ahead: 2 });
    const button = screen.getByRole("button", { name: "Push (2)" });
    expect(button).toHaveTextContent("↑2");
    fireEvent.click(button);
    expect(props.handleSyncAction).toHaveBeenCalledExactlyOnceWith("push");
  });

  it("offers pull variants when the remote is ahead", async () => {
    const props = setup({ behind: 3, pullSource: { branch: "main", ahead: 4 } });
    fireEvent.click(screen.getByRole("button", { name: "More sync options" }));
    expect(await screen.findByRole("menuitem", { name: "Pull from main (4)" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Pull Rebase (3)" }));
    expect(props.handleSyncAction).toHaveBeenCalledWith("pullRebase");
  });

  it("names the repository on the button and in its menu", async () => {
    setup({
      repositoryName: "api",
      ahead: 1,
      behind: 3,
      pullSource: { branch: "main", ahead: 4 },
    });
    expect(screen.getByRole("button", { name: "Sync ↓3 ↑1 · api" })).toHaveTextContent(
      "↓3 ↑1· api",
    );
    fireEvent.click(screen.getByRole("button", { name: "More sync options" }));
    await screen.findByRole("menu");
    for (const item of screen.getAllByRole("menuitem")) expect(item).toHaveTextContent(/ · api$/);
  });

  it("names the step in flight", () => {
    setup({ isSyncing: true, actionPhase: "pulling" });
    expect(screen.getByRole("status")).toHaveTextContent("Pulling…");
  });

  it("leaves the announcement to the footer when that names the step", () => {
    setup({ ahead: 1, isSyncing: true, actionPhase: "pushing", showPhase: false });
    expect(screen.queryByText("Pushing…")).not.toBeInTheDocument();
    expect(screen.getByText("↑1")).toBeInTheDocument();
  });

  it("pulls from the source branch when there is no remote to sync with", () => {
    const props = setup({ hasRemote: false, pullSource: { branch: "main", ahead: 4 } });
    fireEvent.click(screen.getByRole("button", { name: "Pull from main (4)" }));
    expect(props.handlePullFromSource).toHaveBeenCalledOnce();
    expect(props.handleSyncAction).not.toHaveBeenCalled();
  });
});
