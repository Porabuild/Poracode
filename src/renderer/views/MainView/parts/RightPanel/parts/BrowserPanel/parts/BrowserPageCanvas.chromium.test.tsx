import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useComposerImageTarget } from "@/renderer/components/composer/composerImageTargets";
import { useBrowserCanvasStore } from "@/renderer/state/browserCanvasStore";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { BrowserPageCanvas } from "./BrowserPageCanvas";

const PIXEL_RATIO = 2;

function picture(width: number, height: number): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/></svg>`,
  )}`;
}

function Panel(props: { width: number; height: number }) {
  const canvas = useBrowserCanvasStore((state) => state.canvases["tab"]);
  useComposerImageTarget("thread", true, () => undefined);
  return (
    <div
      data-testid="panel"
      className="relative overflow-hidden"
      style={{ width: props.width, height: props.height, margin: "40px 0 0 24px" }}
    >
      {canvas ? <BrowserPageCanvas tabId="tab" canvas={canvas} /> : null}
    </div>
  );
}

/** Opens a still of a page that filled the panel, as the desktop app captures it. */
async function drawOn(panel: { width: number; height: number }, fitted?: [number, number]) {
  const [width, height] = fitted ?? [panel.width * PIXEL_RATIO, panel.height * PIXEL_RATIO];
  useBrowserCanvasStore.getState().open("tab", {
    image: { src: picture(width, height), alt: "Page" },
    ...(fitted ? {} : { displayScale: 1 / PIXEL_RATIO }),
  });
  const view = render(<Panel {...panel} />);
  const canvas = await waitFor(() => {
    const element = document.querySelector("canvas");
    if (!element) throw new Error("The canvas has not loaded");
    return element;
  });
  // Synthetic pointers cannot be captured.
  canvas.setPointerCapture = () => undefined;
  return { canvas, ...view };
}

const rect = (element: Element) => element.getBoundingClientRect();
const panelRect = () => rect(screen.getByTestId("panel"));
const bars = () => [...document.querySelectorAll<HTMLElement>(".poracode-image-lightbox__bar")];

function dragBox(canvas: HTMLElement, from: [number, number], to: [number, number]) {
  const at = ([x, y]: [number, number]) => ({
    clientX: x,
    clientY: y,
    button: 0,
    pointerId: 1,
    isPrimary: true,
    bubbles: true,
  });
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", at(from)));
    canvas.dispatchEvent(new PointerEvent("pointermove", at(to)));
    canvas.dispatchEvent(new PointerEvent("pointerup", at(to)));
  });
}

beforeEach(async () => {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(1280, 800);
  useBrowserPanelStore.setState({ initialized: false });
});

afterEach(() => {
  cleanup();
  useBrowserCanvasStore.setState({ canvases: {} });
  document.documentElement.removeAttribute("data-compact-layout");
});

describe("drawing on a page in the browser panel", () => {
  it("puts the still exactly over the page and scrolls the part under the bars", async () => {
    const { canvas } = await drawOn({ width: 420, height: 600 });
    const { left, top, width, height } = panelRect();
    expect(rect(canvas)).toMatchObject({ left, top, width, height });
    const stage = canvas.closest<HTMLElement>(".poracode-image-canvas__stage")!;
    expect(stage.clientWidth).toBe(420);
    stage.scrollTop = stage.scrollHeight;
    expect(rect(canvas).bottom).toBeLessThanOrEqual(rect(bars()[0]!).top);
  });

  it.each([
    { width: 302, compact: false },
    { width: 358, compact: false },
    { width: 360, compact: true },
    { width: 900, compact: false },
  ])("keeps every tool inside a $width px panel", async ({ width, compact }) => {
    if (compact) document.documentElement.setAttribute("data-compact-layout", "");
    const { canvas } = await drawOn(
      { width, height: 600 },
      ...(compact ? [[1280, 800] as [number, number]] : []),
    );
    const panel = panelRect();
    for (const control of document.querySelectorAll(".poracode-image-lightbox__bar button")) {
      const box = rect(control);
      const bar = rect(control.closest(".poracode-image-lightbox__bar")!);
      expect(box.left).toBeGreaterThanOrEqual(Math.max(bar.left, panel.left + 8));
      expect(box.right).toBeLessThanOrEqual(Math.min(bar.right, panel.right - 8));
      expect(box.width).toBeGreaterThanOrEqual(20);
      expect(box.bottom).toBeLessThanOrEqual(panel.bottom);
    }
    expect(new Set(bars().map((bar) => rect(bar).top)).size).toBe(width === 900 ? 1 : 2);
    // A fitted still cannot be scrolled by touch, so it stays clear of the bars.
    const lowest = compact ? rect(bars()[0]!).top : panel.bottom;
    expect(rect(canvas).bottom).toBeLessThanOrEqual(lowest);
  });

  it("keeps the numbers and a long prompt in sight at every edge of the page", async () => {
    const { canvas } = await drawOn({ width: 302, height: 560 });
    fireEvent.click(screen.getByRole("button", { name: "Prompt" }));
    const panel = panelRect();
    const { left, top, right, bottom } = panel;
    for (const [from, to] of [
      [
        [left, top],
        [left + 60, top + 40],
      ],
      [
        [right - 60, bottom - 130],
        [right, bottom - 90],
      ],
      [
        [left, top],
        [right, bottom],
      ],
    ] as [[number, number], [number, number]][]) {
      canvas.closest(".poracode-image-canvas__stage")!.scrollTop = 0;
      dragBox(canvas, from, to);
      const field = screen.getByRole("textbox");
      fireEvent.change(field, { target: { value: "Make this bigger and bolder. ".repeat(20) } });
      const prompt = rect(field.parentElement!);
      expect(prompt.left).toBeGreaterThanOrEqual(left);
      expect(prompt.right).toBeLessThanOrEqual(right);
      expect(prompt.top).toBeGreaterThanOrEqual(top);
      expect(prompt.bottom).toBeLessThanOrEqual(rect(bars()[0]!).top);
      fireEvent.keyDown(field, { key: "Enter" });
    }
    canvas.closest(".poracode-image-canvas__stage")!.scrollTop = 0;
    const first = rect(screen.getByRole("button", { name: "Edit prompt 1" }));
    expect(first.left).toBeGreaterThanOrEqual(left);
    expect(first.top).toBeGreaterThanOrEqual(top);
  });

  it("puts a comment beside its box, inside the panel, and over other boxes", async () => {
    const { canvas } = await drawOn({ width: 400, height: 560 });
    fireEvent.click(screen.getByRole("button", { name: "Prompt" }));
    const { left, top, right } = panelRect();
    for (const [from, to] of [
      [
        [left + 20, top + 200],
        [left + 100, top + 240],
      ],
      [
        [right - 60, top + 2],
        [right - 2, top + 40],
      ],
      [
        [left + 10, top + 150],
        [left + 300, top + 198],
      ],
    ] as [[number, number], [number, number]][]) {
      dragBox(canvas, from, to);
      const field = screen.getByRole("textbox");
      fireEvent.change(field, { target: { value: "Show the time in hours" } });
      fireEvent.keyDown(field, { key: "Enter" });
    }
    const boxes = [
      ...document.querySelectorAll(".poracode-image-canvas__area:not([aria-hidden])"),
    ].map(rect);
    const labels = [1, 2, 3].map((number) =>
      rect(screen.getByRole("button", { name: `Edit prompt ${number}` })),
    );
    for (const [index, label] of labels.entries()) {
      const box = boxes[index]!;
      expect(label.bottom <= box.top || label.top >= box.bottom).toBe(true);
      expect(label.left).toBeGreaterThanOrEqual(left);
      expect(label.right).toBeLessThanOrEqual(right);
    }
    for (const text of document.querySelectorAll(".poracode-image-canvas__area-text"))
      expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
    // The third box lies over the first one's comment.
    const first = labels[0]!;
    const hit = document.elementFromPoint(first.left + 40, first.top + 12);
    expect(screen.getByRole("button", { name: "Edit prompt 1" }).contains(hit)).toBe(true);
  });

  it("grows with the panel and keeps the boxes on what they mark", async () => {
    const { canvas, rerender } = await drawOn({ width: 400, height: 500 });
    fireEvent.click(screen.getByRole("button", { name: "Prompt" }));
    const { left, top } = panelRect();
    dragBox(canvas, [left + 100, top + 100], [left + 200, top + 200]);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    rerender(<Panel width={1000} height={700} />);
    await waitFor(() => expect(rect(canvas).height).toBeCloseTo(700, 0));
    const box = rect(document.querySelector(".poracode-image-canvas__area:not([aria-hidden])")!);
    expect((box.left - rect(canvas).left) / rect(canvas).width).toBeCloseTo(0.25, 2);
    expect(rect(canvas).left + rect(canvas).right).toBeCloseTo(2 * left + 1000, 0);
  });
});
