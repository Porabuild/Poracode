// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  makeTestDetails,
  makeTestPrData,
  makeTestScopedSource,
  renderInPrDetail,
} from "../../testing/prDetailTestScope";
import { PrMergeControls } from "./PrMergeControls";

/** The popover trigger wraps the button in a role=button element; press the inner one. */
function mergeButton(): HTMLElement {
  const button = screen
    .getAllByRole("button", { name: "Merge" })
    .find((element) => element.tagName === "BUTTON");
  if (!button) throw new Error("merge button not found");
  return button;
}

const blocked = makeTestPrData({ mergeStateStatus: "BLOCKED", mergeable: "MERGEABLE" });

describe("PrMergeControls", () => {
  beforeEach(() => {
    useSharedSettings.setState({ prMergeMethod: "squash" });
  });

  it("asks for confirmation before merging with the preferred method", async () => {
    const { scope } = renderInPrDetail(<PrMergeControls />);

    fireEvent.click(mergeButton());
    const items = await screen.findAllByRole("menuitem");
    expect(items[0]).toHaveTextContent("Squash and merge");
    fireEvent.click(items[0]!);
    expect(scope.actions.handleMergePr).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    expect(scope.actions.handleMergePr).toHaveBeenCalledWith("squash", false);
  });

  it("lists the preferred method first", async () => {
    useSharedSettings.setState({ prMergeMethod: "rebase" });
    renderInPrDetail(<PrMergeControls />);

    fireEvent.click(mergeButton());
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Rebase and merge",
      "Squash and merge",
      "Merge commit",
    ]);
  });

  it("cancelling the confirmation merges nothing", async () => {
    const { scope } = renderInPrDetail(<PrMergeControls />);

    fireEvent.click(mergeButton());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Squash and merge" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(scope.actions.handleMergePr).not.toHaveBeenCalled();
  });

  it("merges with the method picked from the menu", async () => {
    const { scope } = renderInPrDetail(<PrMergeControls />);

    fireEvent.click(mergeButton());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rebase and merge" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm merge" }));

    expect(scope.actions.handleMergePr).toHaveBeenCalledWith("rebase", false);
  });

  it("closes the method menu when the confirmation opens", async () => {
    renderInPrDetail(<PrMergeControls />);

    fireEvent.click(mergeButton());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rebase and merge" }));

    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("heading", { name: "Rebase and merge" })).toBeInTheDocument();
  });

  it("disables methods the host does not offer", async () => {
    const source = makeTestScopedSource({ mergeMethods: ["merge"] });
    renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      { details: makeTestDetails({ source }) },
    );

    fireEvent.click(mergeButton());
    expect(await screen.findByRole("menuitem", { name: "Squash and merge" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "Merge commit" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("opens the confirmation for a blocked merge the admin can bypass", async () => {
    renderInPrDetail(<PrMergeControls />, {}, { prData: blocked });

    expect(mergeButton()).not.toBeDisabled();
    fireEvent.click(mergeButton());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rebase and merge" }));

    const confirm = screen.getByRole("button", { name: "Confirm merge" });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("switch"));
    expect(confirm).not.toBeDisabled();
  });

  it("stays disabled for a blocked review the admin cannot bypass", () => {
    const source = makeTestScopedSource({ adminMerge: false });
    renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      { prData: blocked, details: makeTestDetails({ source }) },
    );

    expect(mergeButton()).toBeDisabled();
  });

  it("is disabled while the review is read-only", () => {
    renderInPrDetail(<PrMergeControls />, { readOnly: true });

    expect(mergeButton()).toBeDisabled();
  });

  it("promotes Add to merge queue when the repository enables merge queue", async () => {
    const source = makeTestScopedSource({ mergeQueue: true });
    const { scope } = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({ isMergeQueueEnabled: true }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true }),
      },
    );

    const enqueueTrigger = screen
      .getAllByRole("button", { name: "Add to merge queue" })
      .find((element) => element.tagName === "BUTTON")!;
    // Nothing to choose from, so the confirmation opens without a menu in between.
    fireEvent.click(enqueueTrigger);
    expect(await screen.findByRole("heading", { name: "Add to merge queue" })).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();

    const confirmButtons = screen.getAllByRole("button", { name: "Add to merge queue" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    expect(scope.actions.handleEnqueuePr).toHaveBeenCalledTimes(1);
    expect(scope.actions.handleMergePr).not.toHaveBeenCalled();
  });

  it("asks before enqueueing from the method menu, and names a method only to bypass the queue", async () => {
    const source = makeTestScopedSource({ mergeQueue: true });
    const { scope, unmount } = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({ isMergeQueueEnabled: false }),
        details: makeTestDetails({ source, isMergeQueueEnabled: false }),
      },
    );

    fireEvent.click(mergeButton());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to merge queue" }));
    expect(scope.actions.handleEnqueuePr).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Add to merge queue" }));
    expect(scope.actions.handleEnqueuePr).toHaveBeenCalledTimes(1);
    unmount();

    const bypassed = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({
          isMergeQueueEnabled: true,
          mergeStateStatus: "BLOCKED",
          mergeable: "MERGEABLE",
        }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true }),
      },
    );
    const trigger = screen
      .getAllByRole("button", { name: "Add to merge queue" })
      .find((element) => element.tagName === "BUTTON")!;
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Squash and merge" }));
    expect(bypassed.scope.actions.handleEnqueuePr).not.toHaveBeenCalled();
    expect(screen.getByRole("switch")).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    expect(bypassed.scope.actions.handleMergePr).toHaveBeenCalledWith("squash", true);
  });

  it("shows Remove from merge queue when queued and calls handleDequeuePr", () => {
    const source = makeTestScopedSource({ mergeQueue: true });
    const { scope } = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({
          isMergeQueueEnabled: true,
          isInMergeQueue: true,
          mergeQueue: { state: "QUEUED", position: 1 },
        }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true, isInMergeQueue: true }),
      },
    );

    const removeButton = screen.getByRole("button", { name: "Remove from merge queue" });
    fireEvent.click(removeButton);
    expect(scope.actions.handleDequeuePr).toHaveBeenCalledTimes(1);
  });

  it("disables enqueue on conflicts and dequeue while read-only", () => {
    const source = makeTestScopedSource({ mergeQueue: true });
    const { unmount } = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({
          isMergeQueueEnabled: true,
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true }),
      },
    );
    const trigger = screen
      .getAllByRole("button", { name: "Add to merge queue" })
      .find((element) => element.tagName === "BUTTON")!;
    expect(trigger).toBeDisabled();
    unmount();

    renderInPrDetail(
      <PrMergeControls />,
      { scoped: source, readOnly: true },
      {
        prData: makeTestPrData({ isMergeQueueEnabled: true, isInMergeQueue: true }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true, isInMergeQueue: true }),
      },
    );
    expect(screen.getByRole("button", { name: "Remove from merge queue" })).toBeDisabled();
  });

  it("keeps the merge menu openable for admin bypass when CHANGES_REQUESTED disables enqueue", async () => {
    const source = makeTestScopedSource({ mergeQueue: true, adminMerge: true });
    const { scope } = renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({
          isMergeQueueEnabled: true,
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
          reviewDecision: "CHANGES_REQUESTED",
        }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true }),
      },
    );

    const trigger = screen
      .getAllByRole("button", { name: "Add to merge queue" })
      .find((element) => element.tagName === "BUTTON")!;
    expect(trigger).not.toBeDisabled();
    fireEvent.click(trigger);

    expect(await screen.findByRole("menuitem", { name: "Add to merge queue" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Squash and merge" }));
    expect(screen.getByRole("switch")).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    expect(scope.actions.handleEnqueuePr).not.toHaveBeenCalled();
    expect(scope.actions.handleMergePr).toHaveBeenCalledWith("squash", true);
  });

  it("disables the confirm button when queueing is blocked", async () => {
    const source = makeTestScopedSource({ mergeQueue: true, adminMerge: true });
    renderInPrDetail(
      <PrMergeControls />,
      { scoped: source },
      {
        prData: makeTestPrData({
          isMergeQueueEnabled: true,
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
          reviewDecision: "CHANGES_REQUESTED",
        }),
        details: makeTestDetails({ source, isMergeQueueEnabled: true }),
      },
    );

    const trigger = screen
      .getAllByRole("button", { name: "Add to merge queue" })
      .find((element) => element.tagName === "BUTTON")!;
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Squash and merge" }));
    // Turning the bypass off falls back to the queue, which the review blocks.
    fireEvent.click(screen.getByRole("switch"));

    expect(screen.getByRole("button", { name: "Add to merge queue" })).toBeDisabled();
  });
});
