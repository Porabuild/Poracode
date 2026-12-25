import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { AttachmentBar } from "./AttachmentBar";

afterEach(cleanup);

/** A picture with a red top left corner on white, as most of a page area is blank. */
function pictureUrl(width: number, height: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  const corner = Math.min(width, height) / 2;
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "red";
  context.fillRect(0, 0, corner, corner);
  return canvas.toDataURL("image/png");
}

/** Whether the picture's top left corner is still the red one. */
function startsRed(image: HTMLImageElement): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const [red = 0, green = 255] = context.getImageData(3, 3, 1, 1).data;
  return red > 200 && green < 60;
}

type Kind = { prompt?: string; selector?: string };

async function renderThumb(size: readonly [number, number], kind: Kind) {
  const { container } = renderWithI18n(
    <AttachmentBar
      attachments={[
        {
          id: "a",
          path: "/tmp/a.png",
          name: "a.png",
          mimeType: "image/png",
          isImage: true,
          previewUrl: pictureUrl(...size),
          ...kind,
        },
      ]}
    />,
  );
  const image = container.querySelector<HTMLImageElement>(".poracode-attachment-chip__thumb")!;
  // The full picture is swapped for a small copy made in idle time. Without any, on a
  // busy machine, our queue starts after 0.5 s and Chromium's encoder after another 1 s.
  await waitFor(() => expect(image.src).toMatch(/^blob:/), { timeout: 5000 });
  await waitFor(() => expect(image.complete && image.naturalWidth > 0).toBe(true));
  return { image, box: image.getBoundingClientRect() };
}

it.each([
  { shape: "toolbar", size: [2400, 200], ratio: 2.25 },
  { shape: "card", size: [1760, 400], ratio: 2.25 },
  { shape: "screenshot", size: [1920, 1080], ratio: 16 / 9 },
  { shape: "square", size: [400, 400], ratio: 1 },
  { shape: "column", size: [400, 1760], ratio: 1 },
  { shape: "sidebar", size: [200, 2400], ratio: 1 },
] as const)("shows an image from its top left: $shape", async ({ size, ratio }) => {
  const { image, box } = await renderThumb(size, {});
  expect(startsRed(image)).toBe(true);
  expect(getComputedStyle(image).objectPosition).toBe("0% 0%");
  // One picture pixel per device pixel: neither blurred nor rescaled again.
  expect(Math.abs(image.naturalWidth - box.width * devicePixelRatio)).toBeLessThanOrEqual(1);
  expect(Math.abs(image.naturalHeight - box.height * devicePixelRatio)).toBeLessThanOrEqual(1);
  expect(box.width / box.height).toBeCloseTo(ratio, 1);
});

it.each<[string, Kind]>([
  ["plain image", {}],
  ["canvas area", { prompt: "Make the price bigger" }],
  ["picked element", { selector: "main > .cart" }],
])("gives a %s the same thumb without a taller chip than other images", async (_, kind) => {
  const wide = await renderThumb([1760, 400], kind);
  expect(wide.box.width).toBeGreaterThan(wide.box.height * 2);
  expect(startsRed(wide.image)).toBe(true);
  const height = wide.image.closest<HTMLElement>(".poracode-attachment-chip")!.offsetHeight;
  cleanup();
  const square = await renderThumb([400, 400], {});
  expect(square.image.closest<HTMLElement>(".poracode-attachment-chip")!.offsetHeight).toBe(height);
});
