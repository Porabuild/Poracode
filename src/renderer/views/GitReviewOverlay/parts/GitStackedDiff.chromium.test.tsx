import { useCallback, useRef, useState } from "react";
import { DiffFile, highlighter } from "@git-diff-view/react";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { GitFileChange, Project } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import {
  gitReviewColumnClass,
  gitReviewSidebarListScrollClass,
} from "@/renderer/components/layout/sidebarChrome";
import { GitReviewPadXProvider } from "./GitReviewSidebar/gitReviewPadXContext";
import { GitTouchProvider, type GitTouchActions } from "./GitReviewSidebar/gitTouchContext";
import { FileGroup } from "./GitReviewSidebar/parts/FileGroup";
import { clearDiffBundleCache } from "./GitStackedDiff";

const diffMocks = vi.hoisted(() => ({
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
}));

vi.mock("@/renderer/bridge", () => ({
  isWindows: () => false,
  isRemoteSession: () => false,
  readBridge: () => ({
    platform: "darwin",
    gitStage: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    gitUnstage: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    gitStageAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    gitUnstageAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    gitRevert: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    gitRevertAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  }),
}));

vi.mock("./diffBuildClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./diffBuildClient")>();
  return {
    ...actual,
    buildInWorker: async (
      items: Parameters<typeof actual.buildInWorker>[0],
      theme: "light" | "dark" = "dark",
    ) =>
      items.map((item) => {
        const data = {
          newFile: {
            fileName: item.newName,
            fileLang: item.fileLang,
            content: item.newContent ?? null,
          },
          hunks: [item.diff],
        };
        if (!item.diff.trim()) return { key: item.key, data, bundle: null };
        const instance = DiffFile.createInstance({
          oldFile: {
            fileName: item.oldName,
            fileLang: item.fileLang,
            content: item.oldContent ?? null,
          },
          ...data,
        });
        instance.initTheme(theme);
        instance.initRaw();
        instance.initSyntax({ registerHighlighter: highlighter });
        instance.buildUnifiedDiffLines();
        const bundle = instance._getFullBundle();
        instance.clear();
        return { key: item.key, data, bundle };
      }),
  };
});

vi.mock("./gitDiffLoader", () => ({
  loadGitDiffForDisplay: diffMocks.loadGitDiffForDisplay,
}));

const project: Project = {
  id: "project-1",
  name: "Poracode",
  createdAt: "2026-01-01T00:00:00.000Z",
  location: { kind: "posix", path: "/repo" },
};

const sampleFiles: GitFileChange[] = [
  {
    path: "src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.test.tsx",
    status: "M",
    staged: false,
    insertions: 110,
    deletions: 2,
  },
  {
    path: "src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.tsx",
    status: "M",
    staged: false,
    insertions: 2,
    deletions: 27,
  },
  {
    path: "src/supervisor/github.ts",
    status: "M",
    staged: false,
    insertions: 68,
    deletions: 5,
  },
];

function makeDiffPayload(oldLine: string, newLine: string, extraContextLines = 0) {
  const contextLines = Array.from(
    { length: extraContextLines },
    (_, index) => `export const contextLine${index + 1} = ${index + 1};`,
  );
  const diffContext = contextLines.map((line) => ` ${line}`);
  return {
    result: {
      diff: [
        "diff --git a/src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.tsx b/src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.tsx",
        "--- a/src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.tsx",
        "+++ b/src/renderer/views/MainView/parts/Sidebar/parts/GitBadge.tsx",
        `@@ -1,${2 + extraContextLines} +1,${2 + extraContextLines} @@`,
        `-${oldLine}`,
        `+${newLine}`,
        " export const keep = true;",
        ...diffContext,
        "",
      ].join("\n"),
    },
    oldContent: [oldLine, "export const keep = true;", ...contextLines].join("\n") + "\n",
    newContent: [newLine, "export const keep = true;", ...contextLines].join("\n") + "\n",
  };
}

type DiffPayload = ReturnType<typeof makeDiffPayload>;

type RectSnapshot = {
  top: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

function snapRect(element: Element | null): RectSnapshot {
  if (!element) throw new Error("Expected element to measure");
  const rect = element.getBoundingClientRect();
  return {
    top: rect.top,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
}

function captureHeaderMetrics(header: HTMLElement, basenameText: string) {
  const basename = within(header).getByText(basenameText);
  const pathRoot = basename.parentElement?.parentElement ?? null;
  return {
    header: snapRect(header),
    icon: snapRect(header.querySelector("img")),
    basename: snapRect(basename),
    pathRoot: snapRect(pathRoot),
    statsSlot: snapRect(header.lastElementChild),
  };
}

function expectSameMetrics(
  actual: ReturnType<typeof captureHeaderMetrics>,
  expected: ReturnType<typeof captureHeaderMetrics>,
  label: string,
) {
  for (const key of ["header", "icon", "basename", "pathRoot", "statsSlot"] as const) {
    expect(actual[key].top, `${label} ${key}.top`).toBe(expected[key].top);
    expect(actual[key].left, `${label} ${key}.left`).toBe(expected[key].left);
    expect(actual[key].right, `${label} ${key}.right`).toBe(expected[key].right);
    expect(actual[key].width, `${label} ${key}.width`).toBe(expected[key].width);
    expect(actual[key].height, `${label} ${key}.height`).toBe(expected[key].height);
  }
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForTwoFrames(): Promise<void> {
  await nextAnimationFrame();
  await nextAnimationFrame();
}

function PanelHarness(props: {
  files: GitFileChange[];
  staged?: boolean;
  touch?: boolean;
  theme?: "light" | "dark";
}) {
  const theme = props.theme ?? "dark";
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const [scrollContentElement, setScrollContentElement] = useState<HTMLDivElement | null>(null);
  const setScrollContent = useCallback((element: HTMLDivElement | null) => {
    scrollContentRef.current = element;
    setScrollContentElement(element);
  }, []);
  const { setScrollContainer, scrollEl, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });

  const touchActions: GitTouchActions = {
    openFileMenu: () => undefined,
    openGroupMenu: () => undefined,
  };

  const content = (
    <GitReviewPadXProvider rowPadX="px-2" sectionPadX="px-2">
      <div
        className="poracode-git-review-panel flex flex-col"
        style={{ width: 360, height: 320 }}
        data-theme={theme}
      >
        <div className={gitReviewColumnClass("panel")}>
          <div
            ref={setScrollContainer}
            className={gitReviewSidebarListScrollClass()}
            style={scrollFadeStyle}
          >
            <div ref={setScrollContent} className="relative min-h-full space-y-2">
              <FileGroup
                title="Changes"
                count={props.files.length}
                staged={props.staged ?? false}
                files={props.files}
                project={project}
                selectedFile={null}
                onSelectFile={() => undefined}
                onRefresh={() => undefined}
                storeKey={project.id}
                isWorktree={false}
                worktreePath={undefined}
                worktreeBranch={undefined}
                mode="panel"
                diffTheme={theme}
                wrapLines={false}
                scrollElement={scrollEl}
                scrollContentElement={scrollContentElement}
              />
            </div>
          </div>
        </div>
      </div>
    </GitReviewPadXProvider>
  );

  return props.touch ? (
    <GitTouchProvider value={touchActions}>{content}</GitTouchProvider>
  ) : (
    content
  );
}

describe("GitStackedDiff layout and loading steadiness", () => {
  const previousTheme = document.documentElement.getAttribute("data-theme");
  const hadDark = document.documentElement.classList.contains("dark");
  const hadLight = document.documentElement.classList.contains("light");

  beforeEach(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.classList.remove("light");
    document.documentElement.classList.add("dark");
    clearDiffBundleCache();
    diffMocks.loadGitDiffForDisplay.mockReset();
  });

  afterEach(() => {
    cleanup();
    clearDiffBundleCache();
    document.documentElement.classList.toggle("dark", hadDark);
    document.documentElement.classList.toggle("light", hadLight);
    if (previousTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", previousTheme);
  });

  it.each([
    { label: "desktop", touch: false, collapsedHeight: 26 },
    { label: "touch / compact PWA", touch: true, collapsedHeight: 46 },
  ])(
    "keeps $label row header and child rects at 0px delta across fast open, loaded diff, and close",
    async ({ label, touch, collapsedHeight }) => {
      const pendingDiff = Promise.withResolvers<DiffPayload>();
      diffMocks.loadGitDiffForDisplay.mockReturnValueOnce(pendingDiff.promise);

      render(<PanelHarness files={sampleFiles} touch={touch} />);

      const targetHeader = await waitFor(
        () => screen.getByText("GitBadge.tsx").closest('[role="button"]') as HTMLElement,
      );
      const nextHeader = screen.getByText("github.ts").closest('[role="button"]') as HTMLElement;
      await document.fonts.ready;
      await nextAnimationFrame();
      await waitFor(() => expect(targetHeader.getBoundingClientRect().height).toBeGreaterThan(0));

      const rowSlot = targetHeader.closest("[data-index]") as HTMLElement | null;
      expect(rowSlot).not.toBeNull();
      expect(rowSlot!.getBoundingClientRect().height).toBe(collapsedHeight);

      const cardFrame = targetHeader.parentElement!;
      expect(cardFrame.getBoundingClientRect().height).toBe(collapsedHeight);

      expect(targetHeader.querySelector("svg")).toBeNull();
      expect(targetHeader.getAttribute("aria-expanded")).toBe("false");
      fireEvent.pointerMove(targetHeader);
      expect(within(targetHeader).queryByTitle("Open in editor") !== null).toBe(!touch);

      const beforeMetrics = captureHeaderMetrics(targetHeader, "GitBadge.tsx");
      const beforeNextTop = nextHeader.getBoundingClientRect().top;

      // 1. Expand while diff load is pending (<150ms): 0px header/rowSlot shift and no spinner.
      fireEvent.click(targetHeader);
      expect(screen.queryByRole("img", { name: "Loading" })).toBeNull();
      expect(rowSlot!.getBoundingClientRect().height).toBe(collapsedHeight);
      expectSameMetrics(
        captureHeaderMetrics(targetHeader, "GitBadge.tsx"),
        beforeMetrics,
        `pending ${label} open`,
      );
      expect(nextHeader.getBoundingClientRect().top).toBe(beforeNextTop);
      expect(getComputedStyle(cardFrame).borderTopWidth).toBe("1px");
      expect(getComputedStyle(cardFrame).borderRadius).toBe("8px");

      expect(targetHeader.getAttribute("aria-expanded")).toBe("true");

      // 2. Resolve diff: diff renders below while header stays locked at 0px delta.
      pendingDiff.resolve(makeDiffPayload("const beforeValue = 1;", "const afterValue = 2;"));
      await waitFor(() => {
        expect(cardFrame.querySelector(".diff-view-wrapper")).not.toBeNull();
        expect(cardFrame.textContent).toContain("afterValue");
        expect(nextHeader.getBoundingClientRect().top).toBeGreaterThan(beforeNextTop);
      });

      expectSameMetrics(
        captureHeaderMetrics(targetHeader, "GitBadge.tsx"),
        beforeMetrics,
        `loaded ${label} open`,
      );
      expect(within(targetHeader).queryByTitle("Open in editor") !== null).toBe(!touch);

      // 3. Collapse: header stays at 0px delta and sibling row returns cleanly.
      fireEvent.click(targetHeader);
      await waitFor(() => {
        expect(cardFrame.querySelector(".diff-view-wrapper")).toBeNull();
        expect(nextHeader.getBoundingClientRect().top).toBe(beforeNextTop);
      });

      expect(rowSlot!.getBoundingClientRect().height).toBe(collapsedHeight);
      expectSameMetrics(
        captureHeaderMetrics(targetHeader, "GitBadge.tsx"),
        beforeMetrics,
        `collapsed ${label} close`,
      );
    },
  );

  it("keeps sticky header opaque and bounded in light mode while scrolling a tall diff", async () => {
    document.documentElement.setAttribute("data-theme", "light");
    document.documentElement.classList.remove("dark");
    document.documentElement.classList.add("light");

    diffMocks.loadGitDiffForDisplay.mockResolvedValueOnce(
      makeDiffPayload("const beforeLight = 1;", "const afterLight = 2;", 26),
    );

    const { container } = render(<PanelHarness files={sampleFiles} theme="light" />);
    const scrollContainer = container.querySelector(".overflow-y-auto") as HTMLElement;
    const targetHeader = await waitFor(
      () => screen.getByText("GitBadge.tsx").closest('[role="button"]') as HTMLElement,
    );
    await document.fonts.ready;
    await nextAnimationFrame();

    fireEvent.click(targetHeader);
    const cardFrame = targetHeader.parentElement!;
    await waitFor(() => expect(cardFrame.querySelector(".diff-view-wrapper")).not.toBeNull());
    await waitFor(() =>
      expect(scrollContainer.scrollHeight).toBeGreaterThan(scrollContainer.clientHeight + 120),
    );

    const cardBg = getComputedStyle(cardFrame).backgroundColor;
    const headerBg = getComputedStyle(targetHeader).backgroundColor;
    expect(headerBg).toBe(cardBg);
    expect(headerBg).not.toBe("rgba(0, 0, 0, 0)");

    // Scroll into the middle of the expanded card and verify sticky pinning stays bounded by cardFrame.
    scrollContainer.scrollTop = 120;
    scrollContainer.dispatchEvent(new Event("scroll"));
    await nextAnimationFrame();

    const scrollTopEdge = scrollContainer.getBoundingClientRect().top;
    const headerRect = targetHeader.getBoundingClientRect();
    const cardRect = cardFrame.getBoundingClientRect();
    expect(Math.abs(headerRect.top - scrollTopEdge)).toBeLessThanOrEqual(1);
    expect(headerRect.bottom).toBeLessThanOrEqual(cardRect.bottom);
  });

  it("keeps sibling rows steady without collapsing when clicking 'Show diff' or 'Retry'", async () => {
    const largeFiles: GitFileChange[] = [
      {
        path: "src/huge.ts",
        status: "M",
        staged: false,
        insertions: 6000,
        deletions: 0,
      },
      {
        path: "src/failing.ts",
        status: "M",
        staged: false,
        insertions: 4,
        deletions: 1,
      },
      {
        path: "src/trailing.ts",
        status: "M",
        staged: false,
        insertions: 2,
        deletions: 0,
      },
    ];

    const pendingLarge = Promise.withResolvers<DiffPayload>();
    const pendingRetry = Promise.withResolvers<DiffPayload>();
    diffMocks.loadGitDiffForDisplay
      .mockReturnValueOnce(pendingLarge.promise)
      .mockRejectedValueOnce(new Error("transient read error"))
      .mockReturnValueOnce(pendingRetry.promise);

    render(<PanelHarness files={largeFiles} />);

    const hugeHeader = await waitFor(
      () => screen.getByText("huge.ts").closest('[role="button"]') as HTMLElement,
    );
    const failingHeader = screen.getByText("failing.ts").closest('[role="button"]') as HTMLElement;
    const trailingHeader = screen
      .getByText("trailing.ts")
      .closest('[role="button"]') as HTMLElement;
    const hugeSlot = hugeHeader.closest("[data-index]") as HTMLElement;
    const failingSlot = failingHeader.closest("[data-index]") as HTMLElement;
    await document.fonts.ready;
    await nextAnimationFrame();
    await waitFor(() => expect(trailingHeader.getBoundingClientRect().top).toBeGreaterThan(0));
    const collapsedTrailingTop = trailingHeader.getBoundingClientRect().top;

    // 1. Expand >5,000-line file, then click "Show diff": card must not snap shut to 26px while pending.
    fireEvent.click(hugeHeader);
    const showDiffBtn = await screen.findByRole("button", { name: "Show diff" });
    await waitFor(() => {
      const delta = hugeSlot.getBoundingClientRect().height - 26;
      expect(delta).toBeGreaterThan(0);
      expect(
        Math.abs(trailingHeader.getBoundingClientRect().top - (collapsedTrailingTop + delta)),
      ).toBeLessThanOrEqual(1);
    });
    const hugeBannerHeight = hugeHeader.parentElement!.getBoundingClientRect().height;
    const hugeBannerTrailingTop = trailingHeader.getBoundingClientRect().top;

    fireEvent.click(showDiffBtn);
    await waitForTwoFrames();
    expect(hugeHeader.parentElement!.getBoundingClientRect().height).toBe(hugeBannerHeight);
    expect(trailingHeader.getBoundingClientRect().top).toBe(hugeBannerTrailingTop);

    pendingLarge.resolve(makeDiffPayload("const oldHuge = 1;", "const newHuge = 2;"));
    await waitFor(() => expect(hugeHeader.parentElement!.textContent).toContain("newHuge"));
    fireEvent.click(hugeHeader);
    await waitFor(() => {
      expect(hugeHeader.parentElement!.querySelector(".diff-view-wrapper")).toBeNull();
      expect(trailingHeader.getBoundingClientRect().top).toBe(collapsedTrailingTop);
    });

    // 2. Expand failing file, then click "Retry": card keeps its banner height while pending.
    fireEvent.click(failingHeader);
    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    await waitFor(() => {
      const delta = failingSlot.getBoundingClientRect().height - 26;
      expect(delta).toBeGreaterThan(0);
      expect(
        Math.abs(trailingHeader.getBoundingClientRect().top - (collapsedTrailingTop + delta)),
      ).toBeLessThanOrEqual(1);
    });
    const retryBannerHeight = failingHeader.parentElement!.getBoundingClientRect().height;
    const retryBannerTrailingTop = trailingHeader.getBoundingClientRect().top;

    fireEvent.click(retryBtn);
    await waitForTwoFrames();
    expect(failingHeader.parentElement!.getBoundingClientRect().height).toBe(retryBannerHeight);
    expect(trailingHeader.getBoundingClientRect().top).toBe(retryBannerTrailingTop);

    pendingRetry.resolve(makeDiffPayload("const oldFail = 1;", "const newFail = 2;"));
    await waitFor(() => expect(failingHeader.parentElement!.textContent).toContain("newFail"));
  });

  it.each([
    { staged: true, titles: ["Unstage all"] },
    { staged: false, titles: ["Stage all", "Revert all"] },
  ])("lets the pointer reach $titles over the hidden line counts", async ({ staged, titles }) => {
    const { userEvent } = (await import("vitest/browser")) as unknown as {
      userEvent: {
        hover: (element: Element) => Promise<void>;
        unhover: (element: Element) => Promise<void>;
      };
    };
    render(
      <PanelHarness files={sampleFiles.map((file) => ({ ...file, staged }))} staged={staged} />,
    );
    const header = screen.getByText("Changes");
    await userEvent.unhover(header);
    const actions = screen.getByTitle(titles[0]!).parentElement!;
    const counts = actions.previousElementSibling!;
    await waitFor(() => expect(getComputedStyle(counts).opacity).toBe("1"));
    expect(getComputedStyle(actions).opacity).toBe("0");

    await userEvent.hover(header);
    await waitFor(() => expect(getComputedStyle(actions).opacity).toBe("1"));
    expect(getComputedStyle(counts).opacity).toBe("0");
    for (const title of titles) {
      const { left, top, width, height } = screen.getByTitle(title).getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      expect(hit?.closest("button")?.title).toBe(title);
    }
  });
});
