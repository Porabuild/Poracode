import { DiffFile } from "@git-diff-view/react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitFileChange, Project } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const mocks = vi.hoisted(() => ({
  loadGitDiffForDisplay: vi.fn<
    (input: {
      projectLocation: Project["location"];
      filePath: string;
      staged: boolean;
    }) => Promise<{
      result: { diff: string };
      oldContent: string;
      newContent: string;
    }>
  >(),
  getGitDiff: vi.fn<() => Promise<{ diff: string }>>(),
}));

vi.mock("@/renderer/bridge", () => ({
  isWindows: () => false,
  isRemoteSession: () => false,
  readBridge: () => ({
    getGitDiff: mocks.getGitDiff,
  }),
}));

vi.mock("./gitDiffLoader", () => ({
  loadGitDiffForDisplay: mocks.loadGitDiffForDisplay,
}));

vi.mock("./diffBuildClient", () => ({
  extractDiffNames: () => ({ oldName: "src/app.ts", newName: "src/app.ts" }),
  getLang: () => "typescript",
  buildInWorker: async (items: Array<{ key: string; diff: string }>) =>
    items.map((item) => {
      const data = {
        newFile: { fileName: "src/app.ts", fileLang: "typescript", content: null },
        hunks: [item.diff],
      };
      if (!item.diff.trim()) return { key: item.key, data, bundle: null };
      const instance = DiffFile.createInstance({
        oldFile: { fileName: "src/app.ts", fileLang: "typescript", content: null },
        ...data,
      });
      instance.initTheme("dark");
      instance.initRaw();
      instance.buildUnifiedDiffLines();
      const bundle = instance._getFullBundle();
      instance.clear();
      return { key: item.key, data, bundle };
    }),
  diffFileFromBundle: (
    data: {
      newFile: { fileName: string; fileLang: string; content: string | null };
      hunks: string[];
    },
    bundle: ReturnType<DiffFile["_getFullBundle"]>,
  ) => DiffFile.createInstance(data, bundle),
}));

vi.mock("./DiffAnnotationView", () => ({
  DiffAnnotationView: (props: { diffFile: DiffFile }) => {
    const text = Array.from(
      { length: props.diffFile.unifiedLineLength },
      (_, index) => props.diffFile.getUnifiedLine(index)?.value ?? "",
    ).join("");
    return <div data-testid="mock-diff">{text}</div>;
  },
}));

vi.mock("./VirtualizedUnifiedDiff", () => ({
  VirtualizedUnifiedDiff: (props: { diffFile: DiffFile }) => {
    const text = Array.from(
      { length: props.diffFile.unifiedLineLength },
      (_, index) => props.diffFile.getUnifiedLine(index)?.value ?? "",
    ).join("");
    return <div data-testid="mock-virtualized-diff">{text}</div>;
  },
}));

import { clearDiffBundleCache, StackedFileCard } from "./GitStackedDiff";
import { ConflictFileCard } from "./GitReviewSidebar/parts/ConflictFileCard";
import { LOADING_INDICATOR_DELAY_MS } from "./useExpandableDiffLoad";

const project: Project = {
  id: "project-1",
  name: "Poracode",
  createdAt: "2026-01-01T00:00:00.000Z",
  location: { kind: "posix", path: "/repo" },
};

const baseFile: GitFileChange = {
  path: "src/app.ts",
  status: "M",
  staged: false,
  insertions: 2,
  deletions: 1,
};

function makePayload(marker: string) {
  return {
    result: {
      diff: [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1 +1 @@",
        `-const oldVal = "${marker}";`,
        `+const newVal = "${marker}";`,
        "",
      ].join("\n"),
    },
    oldContent: "",
    newContent: "",
  };
}

type DiffPayload = ReturnType<typeof makePayload>;

async function flushPromises() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("useExpandableDiffLoad via StackedFileCard and ConflictFileCard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearDiffBundleCache();
    mocks.loadGitDiffForDisplay.mockReset();
    mocks.getGitDiff.mockReset();
  });

  afterEach(() => {
    cleanup();
    clearDiffBundleCache();
    vi.useRealTimers();
  });

  it("suppresses spinner before 150ms, reveals it at 150ms, and resets cleanly across mid-load collapse", async () => {
    const first = Promise.withResolvers<DiffPayload>();
    const second = Promise.withResolvers<DiffPayload>();
    mocks.loadGitDiffForDisplay
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const view = render(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );

    // Expand: no loader at 0ms or 149ms, appears right at 150ms.
    view.rerender(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(mocks.loadGitDiffForDisplay).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS - 1);
    });
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();

    // Collapse mid-load after >150ms, settle stale request, then re-expand.
    view.rerender(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );
    first.resolve(makePayload("stale"));
    await flushPromises();

    // Re-expand gets a fresh load and a fresh 150ms delay (not instant spinner).
    view.rerender(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(mocks.loadGitDiffForDisplay).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS - 1);
    });
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();

    second.resolve(makePayload("fresh"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("fresh");
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();
  });

  it("keeps existing diff steady without spinner on live refresh, clears stale diff on empty, and clears cleanly when edited while collapsed", async () => {
    const initial = Promise.withResolvers<DiffPayload>();
    const refresh = Promise.withResolvers<DiffPayload>();
    const emptyRefresh = Promise.withResolvers<DiffPayload>();
    const reopen = Promise.withResolvers<DiffPayload>();
    mocks.loadGitDiffForDisplay
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(emptyRefresh.promise)
      .mockReturnValueOnce(reopen.promise);

    const view = render(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    initial.resolve(makePayload("v1"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("v1");

    // Live refresh while open: existing diff stays visible past 150ms with no spinner or 150ms timer.
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const v2File = { ...baseFile, insertions: 3 };
    view.rerender(
      <StackedFileCard
        file={v2File}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(
      setTimeoutSpy.mock.calls.filter(([, delay]) => delay === LOADING_INDICATOR_DELAY_MS),
    ).toHaveLength(0);
    setTimeoutSpy.mockRestore();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS + 50);
    });
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("v1");

    refresh.resolve(makePayload("v2"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("v2");

    // Empty refresh clears the stale diff to "No changes to display".
    const v3File = { ...baseFile, insertions: 4 };
    view.rerender(
      <StackedFileCard
        file={v3File}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    emptyRefresh.resolve({ result: { diff: "   " }, oldContent: "", newContent: "" });
    await flushPromises();
    expect(screen.queryByTestId("mock-diff")).toBeNull();
    expect(screen.getByText("No changes to display")).toBeInTheDocument();

    // Collapse empty card, edit file, reopen: zero stale "No changes to display" flash.
    view.rerender(
      <StackedFileCard
        file={v3File}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );
    const v4File = { ...baseFile, insertions: 5 };
    view.rerender(
      <StackedFileCard
        file={v4File}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(screen.queryByText("No changes to display")).toBeNull();
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();

    reopen.resolve(makePayload("v4"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("v4");
  });

  it("keeps 'Show diff' and 'Retry' banners mounted while pending, avoids stale error flash on reopen, and drops stale diff past threshold", async () => {
    const failedLoad = Promise.withResolvers<DiffPayload>();
    const retryLoad = Promise.withResolvers<DiffPayload>();
    const afterEditLoad = Promise.withResolvers<DiffPayload>();
    const largeLoad = Promise.withResolvers<DiffPayload>();

    mocks.loadGitDiffForDisplay
      .mockReturnValueOnce(failedLoad.promise)
      .mockReturnValueOnce(retryLoad.promise)
      .mockReturnValueOnce(afterEditLoad.promise)
      .mockReturnValueOnce(largeLoad.promise);

    const view = render(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );

    failedLoad.reject(new Error("boom"));
    await flushPromises();
    expect(screen.getByText("Unable to load diff.")).toBeInTheDocument();

    // Clicking Retry keeps the failed banner mounted in pending state instead of collapsing to 26px.
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS + 50);
    });
    expect(screen.getByText("Unable to load diff.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/ })).toBeDisabled();
    expect(document.querySelector(".poracode-pixel-loader.size-6")).toBeNull();

    // If retry fails again, collapse -> edit -> reopen must not flash stale error.
    retryLoad.reject(new Error("still broken"));
    await flushPromises();
    expect(screen.getByRole("button", { name: "Retry" })).not.toBeDisabled();

    view.rerender(
      <StackedFileCard
        file={baseFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );
    const editedFile = { ...baseFile, insertions: 8 };
    view.rerender(
      <StackedFileCard
        file={editedFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(screen.queryByText("Unable to load diff.")).toBeNull();

    afterEditLoad.resolve(makePayload("recovered"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("recovered");

    // Growing past LARGE_DIFF_THRESHOLD drops the stale diff cleanly and keeps "Show diff" steady on press.
    const hugeFile = { ...editedFile, insertions: 6000 };
    view.rerender(
      <StackedFileCard
        file={hugeFile}
        project={project}
        theme="dark"
        wrapLines={false}
        onRefresh={() => undefined}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(screen.queryByTestId("mock-diff")).toBeNull();
    expect(screen.getByRole("button", { name: "Show diff" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS + 50);
    });
    expect(screen.getByRole("button", { name: /Show diff/ })).toBeDisabled();
    expect(document.querySelector(".poracode-pixel-loader.size-6")).toBeNull();

    largeLoad.resolve(makePayload("forced-large"));
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("forced-large");
  });

  it("handles delayed spinner, cancel recovery, live refresh, and error retry in ConflictFileCard", async () => {
    const first = Promise.withResolvers<{ diff: string }>();
    const second = Promise.withResolvers<{ diff: string }>();
    const third = Promise.withResolvers<{ diff: string }>();
    const fourth = Promise.withResolvers<{ diff: string }>();

    mocks.getGitDiff
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockReturnValueOnce(fourth.promise);

    const view = render(
      <ConflictFileCard
        file={baseFile}
        project={project}
        worktreePath={undefined}
        worktreeBranch={undefined}
        onRefresh={() => undefined}
        storeKey={project.id}
        isWorktree={false}
        theme="dark"
        wrapLines={false}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );

    // Expand -> <150ms hides border & spinner -> >=150ms shows spinner -> collapse mid-load -> reopen recovers.
    const { container } = view;
    const header = container.querySelector('[role="button"]');
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header?.querySelector(".lucide-chevron-right")).toBeNull();
    view.rerender(
      <ConflictFileCard
        file={baseFile}
        project={project}
        worktreePath={undefined}
        worktreeBranch={undefined}
        onRefresh={() => undefined}
        storeKey={project.id}
        isWorktree={false}
        theme="dark"
        wrapLines={false}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".border-t")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS);
    });
    expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();

    view.rerender(
      <ConflictFileCard
        file={baseFile}
        project={project}
        worktreePath={undefined}
        worktreeBranch={undefined}
        onRefresh={() => undefined}
        storeKey={project.id}
        isWorktree={false}
        theme="dark"
        wrapLines={false}
        isExpanded={false}
        onExpandedChange={() => undefined}
      />,
    );
    first.resolve({ diff: makePayload("stale-conflict").result.diff });
    await flushPromises();

    // Reopen -> transient failure -> offers Retry (does not lock on "No changes to display").
    view.rerender(
      <ConflictFileCard
        file={baseFile}
        project={project}
        worktreePath={undefined}
        worktreeBranch={undefined}
        onRefresh={() => undefined}
        storeKey={project.id}
        isWorktree={false}
        theme="dark"
        wrapLines={false}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    second.reject(new Error("git index locked"));
    await flushPromises();
    expect(screen.queryByText("No changes to display")).toBeNull();
    expect(screen.getByText("Unable to load diff.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("button", { name: /Retry/ })).toBeDisabled();
    third.resolve({ diff: makePayload("conflict-ok").result.diff });
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("conflict-ok");

    // Live refresh while conflict card is open retains diff without spinner.
    view.rerender(
      <ConflictFileCard
        file={{ ...baseFile, insertions: 9 }}
        project={project}
        worktreePath={undefined}
        worktreeBranch={undefined}
        onRefresh={() => undefined}
        storeKey={project.id}
        isWorktree={false}
        theme="dark"
        wrapLines={false}
        isExpanded
        onExpandedChange={() => undefined}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOADING_INDICATOR_DELAY_MS + 50);
    });
    expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("conflict-ok");

    fourth.resolve({ diff: makePayload("conflict-v2").result.diff });
    await flushPromises();
    expect(screen.getByTestId("mock-diff")).toHaveTextContent("conflict-v2");
  });
});
