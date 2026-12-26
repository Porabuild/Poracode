import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useComposerImageTarget } from "./composerImageTargets";
import { ImageLightboxView } from "./ImageLightbox";

async function setViewport(width: number, height: number) {
  const { page } = (await import("vitest/browser")) as unknown as {
    page: { viewport: (width: number, height: number) => Promise<void> };
  };
  await page.viewport(width, height);
}

const image = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="560"><rect width="900" height="560" fill="white"/></svg>',
)}`;

const tallImage = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="900"><rect width="400" height="900" fill="white"/></svg>',
)}`;

function Composer() {
  useComposerImageTarget("thread", true, () => undefined);
  return null;
}

async function openCanvas(src = image): Promise<HTMLCanvasElement> {
  render(
    <>
      <Composer />
      <ImageLightboxView
        images={[{ src, alt: "Mockup" }]}
        initialIndex={0}
        onClose={() => undefined}
      />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Switch to canvas mode" }));
  return waitFor(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas) throw new Error("The canvas has not loaded");
    return canvas;
  });
}

const bars = () => [...document.querySelectorAll<HTMLElement>(".poracode-image-lightbox__bar")];

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-compact-layout");
});

describe("image canvas layout", () => {
  it.each([1280, 620, 360])(
    "holds the gallery image and thumbnails in place at %i px",
    async (width) => {
      if (width === 360) document.documentElement.setAttribute("data-compact-layout", "");
      await setViewport(width, 800);
      render(
        <>
          <Composer />
          <ImageLightboxView
            images={[
              { src: tallImage, alt: "Tall" },
              { src: image, alt: "Wide" },
            ]}
            initialIndex={0}
            onClose={() => undefined}
          />
        </>,
      );
      const preview = screen.getByRole("img", { name: "Tall" }) as HTMLImageElement;
      await preview.decode();
      const bounds = preview.getBoundingClientRect();
      const thumb = screen.getByRole("button", { name: "Open image 1 of 2" });
      const stripTop = thumb.getBoundingClientRect().top;
      const toolbarBottom = bars().at(-1)!.getBoundingClientRect().bottom;
      fireEvent.click(screen.getByRole("button", { name: "Switch to canvas mode" }));
      await waitFor(() => {
        const canvas = document.querySelector("canvas")!.getBoundingClientRect();
        expect(canvas.top).toBeCloseTo(bounds.top, 1);
        expect(canvas.left).toBeCloseTo(bounds.left, 1);
        expect(canvas.height).toBeCloseTo(bounds.height, 1);
        expect(canvas.bottom).toBeLessThanOrEqual(bars()[0]!.getBoundingClientRect().top);
      });
      expect(screen.getByRole("button", { name: "Open image 1 of 2" })).toBe(thumb);
      expect(thumb.getBoundingClientRect().top).toBe(stripTop);
      expect(bars().at(-1)!.getBoundingClientRect().bottom).toBe(toolbarBottom);
    },
  );

  it("lays the tools and actions out as two 36px bars in one row", async () => {
    await setViewport(1280, 800);
    await openCanvas();
    const [tools, actions] = bars().map((bar) => bar.getBoundingClientRect());
    expect(tools!.height).toBe(36);
    expect(actions!.height).toBe(36);
    expect(actions!.top).toBe(tools!.top);
    expect(actions!.left).toBeGreaterThan(tools!.right);
    expect(screen.getByRole("button", { name: "Pen" }).getBoundingClientRect().width).toBe(28);
  });

  it.each([
    { width: 900, rows: 1 },
    { width: 620, rows: 2 },
    { width: 420, rows: 2 },
  ])("keeps the bars off a tall image in a $width px window", async ({ width, rows }) => {
    await setViewport(width, 640);
    const canvas = await openCanvas(tallImage);
    const [tools, actions] = bars().map((bar) => bar.getBoundingClientRect());
    expect(new Set([tools!.top, actions!.top]).size).toBe(rows);
    expect(canvas.getBoundingClientRect().bottom).toBeLessThanOrEqual(tools!.top);
    expect(tools!.left).toBeGreaterThanOrEqual(0);
  });

  it("stacks the bars on a phone without covering the image or leaving the screen", async () => {
    document.documentElement.setAttribute("data-compact-layout", "");
    await setViewport(360, 740);
    const canvas = await openCanvas();
    const [tools, actions] = bars().map((bar) => bar.getBoundingClientRect());
    expect(actions!.top).toBeGreaterThanOrEqual(tools!.bottom);
    for (const bar of [tools!, actions!]) {
      expect(bar.left).toBeGreaterThanOrEqual(8);
      expect(bar.right).toBeLessThanOrEqual(352);
      expect(bar.bottom).toBeLessThanOrEqual(740);
    }
    // Every tool and color is inside its bar, not only the bar on screen.
    for (const control of bars()[0]!.querySelectorAll("button")) {
      const { left, right } = control.getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(tools!.left);
      expect(right).toBeLessThanOrEqual(tools!.right);
    }
    expect(screen.getByRole("button", { name: "Pen" }).getBoundingClientRect().height).toBe(44);
    const stage = canvas.closest(".poracode-image-canvas__stage")!.getBoundingClientRect();
    expect(stage.bottom).toBeLessThanOrEqual(tools!.top);
  });

  it.each([
    { width: 1280, height: 800, compact: false },
    { width: 420, height: 640, compact: false },
    { width: 360, height: 740, compact: true },
  ])(
    "keeps a long prompt on screen for boxes at every edge at $width px",
    async ({ width, height, compact }) => {
      if (compact) document.documentElement.setAttribute("data-compact-layout", "");
      await setViewport(width, height);
      const canvas = await openCanvas(tallImage);
      fireEvent.click(screen.getByRole("button", { name: "Prompt" }));
      const box = canvas.getBoundingClientRect();
      const footer = document.querySelector(".poracode-image-lightbox__footer")!;
      const at = (x: number, y: number) => ({
        clientX: box.left + box.width * x,
        clientY: box.top + box.height * y,
        button: 0,
        pointerId: 1,
        isPrimary: true,
      });
      // Synthetic pointers cannot be captured.
      canvas.setPointerCapture = () => undefined;
      for (const [from, to] of [
        [at(0, 0), at(0.2, 0.1)],
        [at(0.8, 0.9), at(1, 1)],
        [at(0, 0), at(1, 1)],
      ] as const) {
        act(() => {
          canvas.dispatchEvent(new PointerEvent("pointerdown", { ...from, bubbles: true }));
          canvas.dispatchEvent(new PointerEvent("pointermove", { ...to, bubbles: true }));
        });
        // The box follows the drag before anything renders.
        const live = document.querySelector<HTMLElement>(
          ".poracode-image-canvas__area[aria-hidden]",
        )!;
        expect(live.getBoundingClientRect().width).toBeGreaterThan(5);
        act(() => {
          canvas.dispatchEvent(new PointerEvent("pointerup", { ...to, bubbles: true }));
        });
        const field = screen.getByRole("textbox");
        expect(field).toHaveFocus();
        const oneLine = field.getBoundingClientRect().height;
        fireEvent.change(field, { target: { value: "Make this bigger and bolder. ".repeat(20) } });
        expect(field.getBoundingClientRect().height).toBeGreaterThan(oneLine);
        const prompt = field.parentElement!.getBoundingClientRect();
        expect(prompt.left).toBeGreaterThanOrEqual(0);
        expect(prompt.right).toBeLessThanOrEqual(width);
        expect(prompt.top).toBeGreaterThanOrEqual(0);
        expect(prompt.bottom).toBeLessThanOrEqual(footer.getBoundingClientRect().top);
        fireEvent.keyDown(field, { key: "Escape" });
      }
    },
  );

  it("shows each comment on its box, inside the stage, without blocking the pen", async () => {
    await setViewport(1280, 800);
    const canvas = await openCanvas();
    canvas.setPointerCapture = () => undefined;
    const box = canvas.getBoundingClientRect();
    const at = (x: number, y: number) => ({
      clientX: box.left + box.width * x,
      clientY: box.top + box.height * y,
      button: 0,
      pointerId: 1,
      isPrimary: true,
      bubbles: true,
    });
    const long = "Make this bigger and bolder. ".repeat(20);
    fireEvent.click(screen.getByRole("button", { name: "Prompt" }));
    for (const [from, to, prompt] of [
      [at(0.1, 0.2), at(0.6, 0.4), "Widen this button"],
      [at(0.1, 0.6), at(0.14, 0.7), "Add a price"],
      [at(0.7, 0.6), at(0.99, 0.8), long],
    ] as const) {
      act(() => {
        canvas.dispatchEvent(new PointerEvent("pointerdown", from));
        canvas.dispatchEvent(new PointerEvent("pointermove", to));
        canvas.dispatchEvent(new PointerEvent("pointerup", to));
      });
      const field = screen.getByRole("textbox");
      fireEvent.change(field, { target: { value: prompt } });
      fireEvent.keyDown(field, { key: "Enter" });
    }
    const comments = [
      ...document.querySelectorAll<HTMLElement>(".poracode-image-canvas__area-text"),
    ];
    expect(comments.map((comment) => comment.scrollWidth > comment.clientWidth)).toEqual([
      false,
      false,
      true,
    ]);
    const stage = canvas.closest(".poracode-image-canvas__stage")!.getBoundingClientRect();
    expect(comments[2]!.getBoundingClientRect().right).toBeLessThanOrEqual(stage.right);

    const text = comments[0]!.getBoundingClientRect();
    const hit = () => document.elementFromPoint(text.left + 10, text.top + 10);
    const label = screen.getByRole("button", { name: "Edit prompt 1" });
    expect(label.contains(hit())).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Pen" }));
    expect(hit()).toBe(canvas);
  });

  it("recolors open text from the custom color picker and keeps it open", async () => {
    await setViewport(1280, 800);
    const canvas = await openCanvas();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const box = canvas.getBoundingClientRect();
    fireEvent.click(canvas, { clientX: box.left + 100, clientY: box.top + 100 });
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "Note" } });

    const { userEvent } = (await import("vitest/browser")) as unknown as {
      userEvent: {
        click: (element: Element) => Promise<void>;
        fill: (element: Element, text: string) => Promise<void>;
        keyboard: (keys: string) => Promise<void>;
      };
    };
    await userEvent.click(screen.getByRole("button", { name: "Custom color" }));
    const popover = await waitFor(() => {
      const element = document.querySelector('[data-slot="color-picker-popover"]');
      if (!element) throw new Error("The picker has not opened");
      return element;
    });
    // Above the lightbox, and Tab stays inside it. The picker is clipped to nothing for a moment
    // after it mounts, while its position is measured.
    await waitFor(() => {
      const { left, top } = popover.getBoundingClientRect();
      expect(popover.contains(document.elementFromPoint(left + 20, top + 20))).toBe(true);
    });
    await userEvent.keyboard("{Tab}");
    expect(popover.contains(document.activeElement)).toBe(true);

    await userEvent.fill(popover.querySelector('input[type="text"]')!, "#a855f7");
    await userEvent.keyboard("{Enter}");
    const text = document.querySelector<HTMLTextAreaElement>(".poracode-image-canvas__text")!;
    await waitFor(() => expect(getComputedStyle(text).color).toBe("rgb(168, 85, 247)"));
    expect(text.value).toBe("Note");

    // Escape closes the picker alone. Leaving the trigger then finishes the text.
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(document.querySelector('[data-slot="color-picker-popover"]')).toBeNull(),
    );
    const trigger = screen.getByRole("button", { name: "Custom color" });
    expect(trigger).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".poracode-image-canvas__text")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Undo" }).parentElement!);
    act(() => trigger.blur());
    await waitFor(() => expect(document.querySelector(".poracode-image-canvas__text")).toBeNull());
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();

    // A preset, then the custom color again.
    fireEvent.click(screen.getByRole("button", { name: "Blue" }));
    expect(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-pressed", "true");
  });

  it("draws finished text on the lines it was typed on", async () => {
    await setViewport(1280, 800);
    const canvas = await openCanvas();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const box = canvas.getBoundingClientRect();
    const at = { clientX: box.left + 600, clientY: box.top + 200, button: 0 };
    act(() => {
      canvas.dispatchEvent(new PointerEvent("pointerdown", { ...at, isPrimary: true }));
    });
    fireEvent.click(canvas, at);
    const field = screen.getByRole("textbox", { name: "Text" });
    fireEvent.change(field, { target: { value: "This total should match the orders page" } });
    const typed = field.getBoundingClientRect();
    // The field is exactly as tall as the wrapped lines the canvas will draw.
    expect(field.scrollHeight).toBeLessThanOrEqual(Math.ceil(typed.height) + 1);
    fireEvent.keyDown(field, { key: "Enter" });

    const { data, width } = canvas
      .getContext("2d")!
      .getImageData(0, 0, canvas.width, canvas.height);
    let top = Infinity;
    let bottom = 0;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index + 1]! > 200) continue;
      const y = Math.floor(index / 4 / width);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    expect(top).toBeGreaterThanOrEqual(typed.top - box.top);
    expect(bottom).toBeLessThanOrEqual(typed.bottom - box.top);
    expect(bottom - top).toBeGreaterThan(typed.height / 2);
  });
});
