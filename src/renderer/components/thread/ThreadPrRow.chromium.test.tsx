import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { measureInlineBaseline } from "@/renderer/testUtils/inlineLayout";
import { ThreadPrListPopover } from "@/renderer/views/MainView/parts/Sidebar/parts/ThreadPrListPopover";
import { ThreadPrRow, type ThreadPrRowItem } from "./ThreadPrRow";

let measureCtx: CanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D {
  if (!measureCtx) {
    measureCtx = document.createElement("canvas").getContext("2d");
  }
  if (!measureCtx) throw new Error("Canvas 2D context unavailable");
  return measureCtx;
}

async function waitForFontsAndLayout(): Promise<void> {
  await Promise.all([
    document.fonts.load('400 11px "Geist"'),
    document.fonts.load('500 11px "Geist"'),
    document.fonts.ready,
  ]);
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

function measureTextMetrics(element: HTMLElement): {
  centerY: number;
  baseline: number;
  capTop: number;
} {
  const style = getComputedStyle(element);
  const baseline = measureInlineBaseline(element);
  const ctx = getMeasureContext();
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const metrics = ctx.measureText(element.textContent ?? "");
  const rect = element.getBoundingClientRect();

  return {
    centerY: rect.top + rect.height / 2,
    baseline,
    capTop: baseline - metrics.actualBoundingBoxAscent,
  };
}

function measureAlignmentDelta(
  numberText: string,
  statusText: string,
): { baseline: number; capTop: number; centerY: number } {
  const numberMetrics = measureTextMetrics(screen.getByText(numberText));
  const statusMetrics = measureTextMetrics(screen.getByText(statusText));

  return {
    baseline: Math.abs(numberMetrics.baseline - statusMetrics.baseline),
    capTop: Math.abs(numberMetrics.capTop - statusMetrics.capTop),
    centerY: Math.abs(numberMetrics.centerY - statusMetrics.centerY),
  };
}

function makeItem(overrides: Partial<ThreadPrRowItem> = {}): ThreadPrRowItem {
  return {
    projectId: "p1",
    repository: "owner/repo",
    number: 1854,
    url: "https://github.com/owner/repo/pull/1854",
    title: "fix(smoke): include remote v3 IR in isolated runtime snapshot",
    state: "merged",
    isDraft: false,
    isInMergeQueue: false,
    ...overrides,
  };
}

describe("PR number and status text alignment", () => {
  afterEach(() => {
    cleanup();
  });

  it("aligns the PR number with adjacent status text in ThreadPrRow", async () => {
    render(
      <div className="flex w-[340px] flex-col gap-2 p-2">
        <ThreadPrRow
          item={makeItem()}
          currentProjectId="p1"
          showStatusWhenNoDiff
          showChecksRatio
          onOpen={vi.fn<() => void>()}
        />
        <ThreadPrRow
          item={makeItem({
            number: 1856,
            state: "open",
            checksStatus: "FAILURE",
          })}
          currentProjectId="p1"
          showStatusWhenNoDiff
          showChecksRatio
          onOpen={vi.fn<() => void>()}
        />
        <ThreadPrRow
          item={makeItem({
            number: 1857,
            state: "open",
            checksStatus: "PENDING",
          })}
          currentProjectId="p1"
          showStatusWhenNoDiff
          showChecksRatio
          onOpen={vi.fn<() => void>()}
        />
      </div>,
    );
    await waitForFontsAndLayout();

    for (const [numberText, statusText] of [
      ["#1854", "Merged"],
      ["#1856", "Checks failed"],
      ["#1857", "Checks pending"],
    ] as const) {
      const delta = measureAlignmentDelta(numberText, statusText);
      expect(delta.baseline).toBeLessThanOrEqual(0.5);
      expect(delta.capTop).toBeLessThanOrEqual(0.5);
      expect(delta.centerY).toBeLessThanOrEqual(0.5);
    }
  });

  it("aligns the PR number with adjacent status text in ThreadPrListPopover", async () => {
    render(
      <ThreadPrListPopover
        projectId="p1"
        pullRequests={[
          {
            projectId: "p1",
            repository: "owner/repo",
            number: 1854,
            url: "https://github.com/owner/repo/pull/1854",
            source: "manual",
            title: "fix(smoke): include remote v3 IR in isolated runtime snapshot",
            state: "merged",
            isDraft: false,
            linkedAt: "2026-10-19",
            updatedAt: "2026-10-19",
          },
        ]}
      />,
    );
    await waitForFontsAndLayout();

    const delta = measureAlignmentDelta("#1854", "Merged");
    expect(delta.baseline).toBeLessThanOrEqual(0.5);
    expect(delta.capTop).toBeLessThanOrEqual(0.5);
    expect(delta.centerY).toBeLessThanOrEqual(0.5);
  });
});
