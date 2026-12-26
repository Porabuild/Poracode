import { toast } from "@heroui/react";
import { useState } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useComposerImageTarget, type ComposerImage } from "./composerImageTargets";
import { editedImageFileName, ImageCanvasEditor } from "./ImageCanvasEditor";
import { EMPTY_CANVAS_HISTORY, type CanvasHistory } from "./imageCanvasHistory";
import { ImageLightboxView } from "./ImageLightbox";

const PNG = [0x89, 0x50, 0x4e, 0x47];
const JPEG = [0xff, 0xd8, 0xff];

const bridge = vi.hoisted(() => ({
  copyImageToClipboard: vi.fn<(payload: { data: Uint8Array }) => Promise<boolean>>(),
  saveImageFile:
    vi.fn<(payload: { data: Uint8Array; suggestedName: string }) => Promise<string | null>>(),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));
vi.mock("../thread/useThreadGalleryImages", () => ({
  useThreadGalleryImages: vi.fn<() => void>(),
}));

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
    this.isPrimary = init.isPrimary ?? true;
  }
}

/** Drawing calls on the picture and on every canvas but the live layer. */
const ctx = {
  clearRect: vi.fn<() => void>(),
  setTransform: vi.fn<() => void>(),
  drawImage: vi.fn<(...args: unknown[]) => void>(),
  beginPath: vi.fn<() => void>(),
  moveTo: vi.fn<(x: number, y: number) => void>(),
  lineTo: vi.fn<(x: number, y: number) => void>(),
  quadraticCurveTo: vi.fn<() => void>(),
  rect: vi.fn<(x: number, y: number, width: number, height: number) => void>(),
  stroke: vi.fn<() => void>(),
  fillText: vi.fn<(text: string, x: number, y: number) => void>(),
  measureText: (text: string) => ({
    width: text.length * 10,
    fontBoundingBoxAscent: 16,
    fontBoundingBoxDescent: 4,
  }),
  canvas: { width: 800, height: 600 },
};

/** The layer that shows only the stroke being drawn. */
const liveCtx = {
  ...ctx,
  clearRect: vi.fn<() => void>(),
  quadraticCurveTo: vi.fn<() => void>(),
};

let encodedMime: string | undefined;

beforeEach(() => {
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      naturalWidth = 800;
      naturalHeight = 600;
      decode = async () => {};
    },
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  // The stage is half the image's size, so one screen pixel is two image pixels.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return (this.classList.contains("poracode-image-canvas__live") ? liveCtx : ctx) as never;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback, mime) => {
    encodedMime = mime;
    const bytes = mime === "image/jpeg" ? JPEG : PNG;
    callback({ arrayBuffer: async () => new Uint8Array(bytes).buffer } as Blob);
  });
  HTMLElement.prototype.setPointerCapture = vi.fn<(pointerId: number) => void>();
  bridge.copyImageToClipboard.mockResolvedValue(true);
  bridge.saveImageFile.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  encodedMime = undefined;
});

function ComposerStub(props: { id: string; onAttach: (images: readonly ComposerImage[]) => void }) {
  useComposerImageTarget(props.id, true, props.onAttach);
  return null;
}

async function openCanvas(
  options: { bytes?: number[]; composers?: React.ReactNode; previewSrc?: string } = {},
) {
  const onClose = vi.fn<() => void>();
  const readBytes = async () => new Uint8Array(options.bytes ?? PNG);
  render(
    <>
      {options.composers}
      <ImageLightboxView
        images={[
          {
            src: "blob:one",
            alt: "Mockup",
            fileName: "mockup.webp",
            readBytes,
            ...(options.previewSrc ? { previewSrc: options.previewSrc } : {}),
          },
          { src: "blob:two", alt: "Other", readBytes },
        ]}
        initialIndex={0}
        composerId="thread-a"
        onClose={onClose}
      />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Switch to canvas mode" }));
  const canvas = await waitFor(() => {
    const element = document.querySelector("canvas");
    if (!element) throw new Error("The canvas has not loaded");
    return element;
  });
  return { canvas, onClose };
}

function drag(canvas: HTMLElement, from: [number, number], to: [number, number]) {
  fireEvent.pointerDown(canvas, { clientX: from[0], clientY: from[1], button: 0 });
  fireEvent.pointerMove(canvas, { clientX: to[0], clientY: to[1] });
  fireEvent.pointerUp(canvas, { clientX: to[0], clientY: to[1] });
}

const button = (name: string) => screen.getByRole("button", { name });

function writePrompt(canvas: HTMLElement, from: [number, number], to: [number, number]) {
  drag(canvas, from, to);
  return (value: string) => {
    const prompt = screen.getByRole("textbox");
    fireEvent.change(prompt, { target: { value } });
    fireEvent.keyDown(prompt, { key: "Enter" });
  };
}

describe("image canvas mode", () => {
  it("zooms to native size, maps marks to image pixels and keeps zoom on exit", async () => {
    const { canvas } = await openCanvas();
    expect(screen.getByText("50%")).toBeInTheDocument();
    fireEvent.click(button("Zoom in"));
    expect(screen.getByText("75%")).toBeInTheDocument();
    fireEvent.click(button("Zoom in"));
    expect(screen.getByText("100%")).toBeInTheDocument();
    fireEvent.click(button("Rectangle"));
    drag(canvas, [10, 20], [60, 50]);
    expect(ctx.rect).toHaveBeenLastCalledWith(10, 20, 50, 30);
    fireEvent.click(button("Zoom out"));
    expect(screen.getByText("75%")).toBeInTheDocument();
    fireEvent.click(button("Back to preview"));
    expect(screen.getByText("75%")).toBeInTheDocument();
  });

  it("zooms with the wheel and pinches without leaving a mark or paging", async () => {
    const { canvas } = await openCanvas();
    fireEvent.wheel(canvas, { deltaY: -200 });
    expect(screen.getByText("75%")).toBeInTheDocument();
    fireEvent.wheel(canvas, { deltaY: 200 });
    expect(screen.getByText("50%")).toBeInTheDocument();
    canvas.hasPointerCapture = () => false;
    const first = { pointerType: "touch", pointerId: 1, clientX: 100, clientY: 100 };
    const second = { ...first, isPrimary: false, pointerId: 2, clientX: 200 };
    fireEvent.pointerDown(canvas, first);
    fireEvent.pointerDown(canvas, second);
    fireEvent.pointerMove(canvas, { ...second, clientX: 300 });
    fireEvent.pointerUp(canvas, second);
    fireEvent.pointerUp(canvas, first);
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(button("Undo")).toBeDisabled();
    expect(screen.getByRole("dialog", { name: "Mockup" })).toBeInTheDocument();
  });

  it("draws in image pixels and copies the drawing", async () => {
    const { canvas } = await openCanvas();
    fireEvent.click(button("Rectangle"));
    drag(canvas, [10, 20], [60, 50]);
    expect(ctx.rect).toHaveBeenLastCalledWith(20, 40, 100, 60);

    fireEvent.click(button("Copy image"));
    await waitFor(() => expect(bridge.copyImageToClipboard).toHaveBeenCalledOnce());
    expect(bridge.copyImageToClipboard.mock.calls[0]![0].data).toEqual(new Uint8Array(PNG));
    // The picture with the mark is what was encoded.
    expect(vi.mocked(canvas.toBlob).mock.contexts).toEqual([canvas]);
  });

  it("does not repaint the picture while a stroke is being drawn", async () => {
    const { canvas } = await openCanvas();
    ctx.drawImage.mockClear();
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, button: 0 });
    for (let x = 11; x < 20; x++) fireEvent.pointerMove(canvas, { clientX: x, clientY: 10 });
    expect(liveCtx.quadraticCurveTo).toHaveBeenCalled();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(ctx.quadraticCurveTo).not.toHaveBeenCalled();

    liveCtx.quadraticCurveTo.mockClear();
    fireEvent.pointerUp(canvas, { clientX: 20, clientY: 10 });
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.quadraticCurveTo).toHaveBeenCalled();
    // The finished stroke leaves the live layer.
    expect(liveCtx.clearRect).toHaveBeenCalled();
    expect(liveCtx.quadraticCurveTo).not.toHaveBeenCalled();
  });

  it("confirms a copy", async () => {
    await openCanvas();
    fireEvent.click(button("Copy image"));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("copies a photo as PNG straight from the canvas", async () => {
    await openCanvas({ bytes: JPEG });
    fireEvent.click(button("Copy image"));
    await waitFor(() => expect(bridge.copyImageToClipboard).toHaveBeenCalledOnce());
    expect(encodedMime).toBe("image/png");
    expect(HTMLCanvasElement.prototype.toBlob).toHaveBeenCalledOnce();
  });

  it("returns to the preview when the image cannot be read", async () => {
    const danger = vi.spyOn(toast, "danger").mockReturnValue("toast");
    render(
      <ImageLightboxView
        images={[{ src: "blob:one", readBytes: () => Promise.reject(new Error("gone")) }]}
        initialIndex={0}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(button("Switch to canvas mode"));
    expect(await screen.findByRole("button", { name: "Switch to canvas mode" })).toBeVisible();
    expect(danger).toHaveBeenCalledWith("Unable to open this image in canvas mode.");
  });

  it("shows the actions disabled while the image loads", async () => {
    let load!: (bytes: Uint8Array<ArrayBuffer>) => void;
    const readBytes = () =>
      new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
        load = resolve;
      });
    render(
      <ImageLightboxView
        images={[{ src: "blob:one", alt: "Mockup", readBytes }]}
        initialIndex={0}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(button("Switch to canvas mode"));
    expect(button("Save image")).toBeDisabled();
    await act(async () => load(new Uint8Array(PNG)));
    await waitFor(() => expect(button("Save image")).toBeEnabled());
  });

  it("moves focus into the tools and back to the dialog", async () => {
    await openCanvas();
    // The click has no pointer events, so React Aria treats it as a screen reader's and
    // moves focus a frame later.
    await waitFor(() => expect(button("Pen")).toHaveFocus());
    fireEvent.click(button("Back to preview"));
    expect(button("Close preview")).toHaveFocus();
  });

  it("keeps the strip mounted and remembers each drawing without asking to switch", async () => {
    const { canvas, onClose } = await openCanvas({ previewSrc: "blob:two" });
    const first = button("Open image 1 of 2");
    const second = button("Open image 2 of 2");
    drag(canvas, [10, 10], [50, 50]);
    fireEvent.click(second);
    await waitFor(() =>
      expect(document.querySelector("canvas")).toHaveAttribute("aria-label", "Other"),
    );
    expect(button("Undo")).toBeDisabled();
    fireEvent.click(first);
    await waitFor(() =>
      expect(document.querySelector("canvas")).toHaveAttribute("aria-label", "Mockup"),
    );
    expect(button("Undo")).toBeEnabled();
    fireEvent.click(button("Back to preview"));
    expect(button("Open image 1 of 2")).toBe(first);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(button("Close preview"));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button("Switch to canvas mode"));
    await waitFor(() => expect(button("Undo")).toBeEnabled());
    fireEvent.click(button("Undo"));
    fireEvent.click(button("Back to preview"));
    fireEvent.click(button("Close preview"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the first image's edits when attaching the second", async () => {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    const { canvas, onClose } = await openCanvas({
      composers: <ComposerStub id="thread-a" onAttach={attached} />,
    });
    drag(canvas, [10, 10], [55, 55]);
    fireEvent.click(button("Open image 2 of 2"));
    await waitFor(() =>
      expect(document.querySelector("canvas")).toHaveAttribute("aria-label", "Other"),
    );
    drag(document.querySelector("canvas")!, [20, 20], [60, 60]);
    fireEvent.click(button("Attach to composer"));
    await waitFor(() => expect(attached).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button("Open image 1 of 2"));
    fireEvent.click(button("Switch to canvas mode"));
    await waitFor(() => expect(button("Undo")).toBeEnabled());
  });

  it("keeps unsaved changes when the save dialog is canceled", async () => {
    const { canvas, onClose } = await openCanvas();
    drag(canvas, [10, 10], [30, 30]);
    fireEvent.click(button("Save image"));
    await waitFor(() => expect(bridge.saveImageFile).toHaveBeenCalledOnce());
    fireEvent.click(button("Back to preview"));
    fireEvent.click(button("Close preview"));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes without confirmation after saving the current drawing", async () => {
    const { canvas, onClose } = await openCanvas();
    drag(canvas, [10, 10], [50, 50]);
    bridge.saveImageFile.mockResolvedValueOnce("saved.png");
    fireEvent.click(button("Save image"));
    await waitFor(() => expect(bridge.saveImageFile).toHaveBeenCalledOnce());
    fireEvent.click(button("Back to preview"));
    fireEvent.click(button("Close preview"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("asks before discarding a prompt from a different image on backdrop click", async () => {
    const { canvas, onClose } = await openCanvas({
      composers: <ComposerStub id="thread-a" onAttach={() => {}} />,
    });
    fireEvent.click(button("Prompt"));
    writePrompt(canvas, [10, 10], [50, 50])("Keep this");
    fireEvent.click(button("Open image 2 of 2"));
    fireEvent.click(button("Back to preview"));
    fireEvent.click(screen.getByRole("dialog"));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("undoes and redoes with the keyboard", async () => {
    const { canvas } = await openCanvas();
    expect(button("Undo")).toBeDisabled();
    drag(canvas, [10, 10], [40, 40]);
    expect(button("Undo")).toBeEnabled();
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(button("Undo")).toBeDisabled();
    fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
    expect(button("Undo")).toBeEnabled();
  });

  it("ignores a click with the arrow tool", async () => {
    const { canvas } = await openCanvas();
    fireEvent.click(button("Arrow"));
    drag(canvas, [10, 10], [11, 11]);
    expect(button("Undo")).toBeDisabled();
  });

  it("includes text that is still being typed when saving", async () => {
    const { canvas } = await openCanvas();
    fireEvent.click(button("Text"));
    fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50, button: 0 });
    fireEvent.click(canvas, { clientX: 50, clientY: 50 });
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), {
      target: { value: "Fix this" },
    });
    fireEvent.click(button("Save image"));
    await waitFor(() => expect(bridge.saveImageFile).toHaveBeenCalledOnce());
    expect(bridge.saveImageFile.mock.calls[0]![0].suggestedName).toBe("mockup-edited.png");
    expect(ctx.fillText).toHaveBeenCalledWith("Fix this", 100, expect.any(Number));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("finishes text on a press outside it without opening another field", async () => {
    const { canvas } = await openCanvas();
    fireEvent.click(button("Text"));
    fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50, button: 0 });
    fireEvent.click(canvas, { clientX: 50, clientY: 50 });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Note" } });
    fireEvent.pointerDown(canvas, { clientX: 150, clientY: 150, button: 0 });
    fireEvent.click(canvas, { clientX: 150, clientY: 150 });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(button("Undo")).toBeEnabled();
  });

  it("Escape drops the text, then leaves canvas mode, then closes, keeping the marks", async () => {
    const { canvas, onClose } = await openCanvas();
    drag(canvas, [10, 10], [40, 40]);
    fireEvent.click(button("Text"));
    fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50, button: 0 });
    fireEvent.click(canvas, { clientX: 50, clientY: 50 });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.querySelector("canvas")).not.toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("canvas")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(button("Switch to canvas mode"));
    await waitFor(() => expect(document.querySelector("canvas")).not.toBeNull());
    expect(button("Undo")).toBeEnabled();

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves input method keys to the input method", async () => {
    const { canvas } = await openCanvas();
    fireEvent.click(button("Text"));
    fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50, button: 0 });
    fireEvent.click(canvas, { clientX: 50, clientY: 50 });
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "にほん" } });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("textbox")).toHaveValue("にほん");
  });

  it("returns to the preview when the browser is out of canvas memory", async () => {
    const danger = vi.spyOn(toast, "danger").mockReturnValue("toast");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return (this.isConnected ? null : ctx) as never;
    });
    render(
      <ImageLightboxView
        images={[{ src: "blob:one", readBytes: async () => new Uint8Array(PNG) }]}
        initialIndex={0}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(button("Switch to canvas mode"));
    expect(await screen.findByRole("button", { name: "Switch to canvas mode" })).toBeVisible();
    expect(danger).toHaveBeenCalledOnce();
  });

  it("holds the drawing steady during attachment and unlocks after an encoding failure", async () => {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    const { canvas, onClose } = await openCanvas({
      composers: <ComposerStub id="thread-a" onAttach={attached} />,
    });
    drag(canvas, [10, 10], [40, 40]);
    let finish!: BlobCallback;
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      finish = callback;
    });
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    fireEvent.click(button("Attach to composer"));
    await waitFor(() => expect(finish).toBeDefined());
    expect(canvas.closest(".poracode-image-canvas__stage")).toHaveAttribute("inert");
    expect(button("Undo")).toBeDisabled();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await act(async () => finish(null));
    expect(danger).toHaveBeenCalledOnce();
    expect(canvas.closest(".poracode-image-canvas__stage")).not.toHaveAttribute("inert");
    expect(button("Undo")).toBeEnabled();
    expect(attached).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drops an attach when canvas mode is left before the picture is encoded", async () => {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    const { onClose } = await openCanvas({
      composers: <ComposerStub id="thread-a" onAttach={attached} />,
    });
    let encoded!: () => void;
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      encoded = () => callback({ arrayBuffer: async () => new Uint8Array(PNG).buffer } as Blob);
    });
    fireEvent.click(button("Attach to composer"));
    await waitFor(() => expect(encoded).toBeDefined());
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => encoded());
    expect(attached).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open on a backdrop click and does not page with the arrow keys", async () => {
    const { onClose } = await openCanvas();
    fireEvent.click(screen.getByRole("dialog"));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Mockup");
  });

  it("attaches the edited copy to the opener's composer and closes", async () => {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    const other = vi.fn<(images: readonly ComposerImage[]) => void>();
    const { canvas, onClose } = await openCanvas({
      bytes: JPEG,
      composers: (
        <>
          <ComposerStub id="thread-b" onAttach={other} />
          <ComposerStub id="thread-a" onAttach={attached} />
        </>
      ),
    });
    drag(canvas, [10, 10], [40, 40]);
    await act(async () => fireEvent.click(button("Attach to composer")));
    await waitFor(() => expect(attached).toHaveBeenCalledOnce());
    const [{ file, prompt }] = attached.mock.calls[0]![0] as [ComposerImage];
    expect(prompt).toBeUndefined();
    // A photo stays a JPEG.
    expect(encodedMime).toBe("image/jpeg");
    expect(file).toMatchObject({ name: "mockup-edited.jpg", type: "image/jpeg" });
    expect(other).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers no attach action when no composer is open", async () => {
    await openCanvas();
    expect(screen.queryByRole("button", { name: "Attach to composer" })).toBeNull();
  });
});

describe("canvas prompts", () => {
  async function openWithComposer() {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    const opened = await openCanvas({
      composers: <ComposerStub id="thread-a" onAttach={attached} />,
    });
    fireEvent.click(button("Prompt"));
    return { ...opened, attached };
  }
  const field = () => screen.getByRole("textbox");

  it("attaches each area as its own crop with its prompt", async () => {
    const { canvas, attached, onClose } = await openWithComposer();
    writePrompt(canvas, [10, 20], [60, 50])("Make this bigger");
    // The second prompt is still being typed when it is attached.
    drag(canvas, [100, 100], [150, 120]);
    fireEvent.change(field(), { target: { value: "Remove this" } });
    ctx.drawImage.mockClear();
    await act(async () => fireEvent.click(button("Attach 2 prompts to composer")));
    await waitFor(() => expect(attached).toHaveBeenCalledOnce());
    const images = attached.mock.calls[0]![0];
    expect(images.map((image) => image.prompt)).toEqual(["Make this bigger", "Remove this"]);
    expect(images[0]!.file).toMatchObject({ name: "mockup-edited.png", type: "image/png" });
    // Crops come from the painted picture, in image pixels.
    expect(ctx.drawImage.mock.calls).toEqual([
      [canvas, -20, -40],
      [canvas, -200, -200],
    ]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not repaint the picture for a prompt", async () => {
    const { canvas } = await openWithComposer();
    ctx.drawImage.mockClear();
    writePrompt(canvas, [10, 20], [60, 50])("Fix");
    expect(button("Edit prompt 1")).toBeInTheDocument();
    expect(ctx.drawImage).not.toHaveBeenCalled();
  });

  it("drops a box without a prompt and ignores a click", async () => {
    const { canvas } = await openWithComposer();
    writePrompt(canvas, [10, 20], [60, 50])("  ");
    drag(canvas, [10, 10], [11, 11]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit prompt 1" })).toBeNull();
    expect(button("Undo")).toBeDisabled();
  });

  it("edits, deletes and undoes prompts, and renumbers the rest", async () => {
    const { canvas } = await openWithComposer();
    writePrompt(canvas, [10, 20], [60, 50])("First");
    writePrompt(canvas, [100, 100], [150, 150])("Second");

    // A press inside a box opens its prompt.
    drag(canvas, [110, 110], [110, 110]);
    expect(field()).toHaveValue("Second");
    fireEvent.change(field(), { target: { value: "Changed" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(button("Edit prompt 2")).toHaveAttribute("title", "Second");

    fireEvent.click(button("Edit prompt 1"));
    fireEvent.click(button("Delete prompt"));
    expect(screen.queryByRole("button", { name: "Edit prompt 2" })).toBeNull();
    expect(button("Edit prompt 1")).toHaveAttribute("title", "Second");
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(button("Edit prompt 1")).toHaveAttribute("title", "First");
    expect(button("Edit prompt 2")).toHaveAttribute("title", "Second");
  });

  it("keeps the prompt being typed when the surface goes away or the window loses focus", async () => {
    const onHistoryChange = vi.fn<(history: CanvasHistory) => void>();
    const { unmount } = render(
      <>
        <ComposerStub id="thread-a" onAttach={() => undefined} />
        <ImageCanvasEditor
          image={{ src: "blob:one", readBytes: async () => new Uint8Array(PNG) }}
          composerId="thread-a"
          history={EMPTY_CANVAS_HISTORY}
          onHistoryChange={onHistoryChange}
          onExit={() => undefined}
          onAttached={() => undefined}
        />
      </>,
    );
    const canvas = await waitFor(() => {
      const element = document.querySelector("canvas");
      if (!element) throw new Error("The canvas has not loaded");
      return element;
    });
    fireEvent.click(button("Prompt"));
    drag(canvas, [10, 20], [60, 50]);
    fireEvent.change(field(), { target: { value: "Make this bigger" } });
    // Another window took the focus: the field is still this document's active element.
    expect(field()).toHaveFocus();
    fireEvent.blur(field());
    expect(field()).toHaveValue("Make this bigger");
    expect(onHistoryChange).not.toHaveBeenCalled();
    unmount();
    expect(onHistoryChange).toHaveBeenCalledOnce();
    expect(onHistoryChange.mock.calls[0]![0].areas).toMatchObject([{ prompt: "Make this bigger" }]);
  });

  it("keeps Escape, undo and input method keys in the field", async () => {
    const { canvas } = await openWithComposer();
    writePrompt(canvas, [10, 20], [60, 50])("First");
    drag(canvas, [100, 100], [150, 150]);
    fireEvent.change(field(), { target: { value: "にほん" } });
    fireEvent.keyDown(field(), { key: "Escape", isComposing: true });
    fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(field(), { key: "z", metaKey: true });
    expect(field()).toHaveValue("にほん");
    expect(button("Edit prompt 1")).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    // Only the prompt closed: the canvas is still open.
    expect(document.querySelector("canvas")).not.toBeNull();
  });

  it("offers no prompts when no composer can take them", async () => {
    await openCanvas();
    expect(button("Prompt")).toBeDisabled();
  });
});

describe("drawing on a page", () => {
  function PageCanvas() {
    const [history, setHistory] = useState<CanvasHistory>(EMPTY_CANVAS_HISTORY);
    return (
      <div role="group" tabIndex={-1}>
        <ImageCanvasEditor
          image={{
            src: "blob:page",
            sourceUrl: "https://shop.test/cart",
            readBytes: async () => new Uint8Array(PNG),
          }}
          page={{ scale: 0.5, onClose: () => undefined }}
          history={history}
          onHistoryChange={setHistory}
          onExit={() => undefined}
          onAttached={() => undefined}
        />
      </div>
    );
  }

  it("sends the page's address along with each prompt", async () => {
    const attached = vi.fn<(images: readonly ComposerImage[]) => void>();
    render(
      <>
        <ComposerStub id="thread-a" onAttach={attached} />
        <PageCanvas />
      </>,
    );
    await waitFor(() => expect(document.querySelector("canvas")).not.toBeNull());
    fireEvent.click(button("Prompt"));
    writePrompt(document.querySelector("canvas")!, [10, 20], [60, 50])("Fix");
    await act(async () => fireEvent.click(button("Attach 1 prompt to composer")));
    await waitFor(() => expect(attached).toHaveBeenCalledOnce());
    expect(attached.mock.calls[0]![0]).toMatchObject([
      { prompt: "Fix", sourceUrl: "https://shop.test/cart" },
    ]);
  });

  it("shares the keyboard with the composer beside it", async () => {
    render(
      <>
        <div contentEditable role="textbox" tabIndex={0} aria-label="Composer" />
        <PageCanvas />
      </>,
    );
    await waitFor(() => expect(document.querySelector("canvas")).not.toBeNull());
    const composer = screen.getByRole("textbox", { name: "Composer" });
    act(() => composer.focus());
    drag(document.querySelector("canvas")!, [10, 10], [50, 50]);
    // Drawing takes the keyboard over, and the composer can take it back.
    expect(screen.getByRole("group")).toHaveFocus();
    expect(fireEvent.keyDown(composer, { key: "z", metaKey: true })).toBe(true);
    expect(button("Undo")).toBeEnabled();
    expect(fireEvent.keyDown(document.activeElement!, { key: "z", metaKey: true })).toBe(false);
    expect(button("Undo")).toBeDisabled();
  });
});

describe("editedImageFileName", () => {
  it("falls back to the image's source and label", () => {
    expect(editedImageFileName({ src: "poracode-local:///a/shot.v2.png" }, "image/png")).toBe(
      "shot.v2-edited.png",
    );
    expect(editedImageFileName({ src: "blob:x", alt: "Login page" }, "image/png")).toBe(
      "login-page-edited.png",
    );
  });
});
