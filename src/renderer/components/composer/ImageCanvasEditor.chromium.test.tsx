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
    { width: 620, rows: 1 },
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
    const stage = canvas.closest(".poracode-image-canvas__stage")!.getBoundingClientRect();
    expect(stage.bottom).toBeLessThanOrEqual(tools!.top);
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
    // Above the lightbox, and Tab stays inside it.
    const { left, top } = popover.getBoundingClientRect();
    expect(popover.contains(document.elementFromPoint(left + 20, top + 20))).toBe(true);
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
