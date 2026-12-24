import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { AttachmentBar } from "./AttachmentBar";

afterEach(cleanup);

/** A picture that is red at its left edge and white everywhere else. */
function pictureUrl(width: number, height: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "red";
  context.fillRect(0, 0, width / 10, height);
  return canvas.toDataURL("image/png");
}

async function renderThumb(size: [number, number], prompt?: string) {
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
          ...(prompt ? { prompt } : {}),
        },
      ]}
    />,
  );
  const image = container.querySelector<HTMLImageElement>(".poracode-attachment-chip__thumb")!;
  // The full picture is swapped for a small copy once it has loaded.
  await waitFor(() => expect(image.src).toMatch(/^blob:/));
  await waitFor(() => expect(image.naturalWidth).toBeGreaterThan(0));
  const chip = container.querySelector<HTMLElement>(".poracode-attachment-chip")!;
  return { image, box: image.getBoundingClientRect(), chipHeight: chip.offsetHeight };
}

it("shows a wide canvas area from its left edge, in a wider thumb", async () => {
  const { image, box, chipHeight } = await renderThumb([1760, 400], "Make the price bigger");
  expect(box.width).toBeGreaterThan(box.height * 2);
  expect(getComputedStyle(image).objectPosition).toBe("0% 50%");
  // The small copy still holds the whole area, at least as sharp as the thumb.
  expect(image.naturalWidth / image.naturalHeight).toBeCloseTo(4.4, 0);
  expect(image.naturalHeight).toBeGreaterThanOrEqual(Math.floor(box.height));

  cleanup();
  const plain = await renderThumb([1760, 400]);
  expect(chipHeight).toBe(plain.chipHeight);
  expect(plain.box.width).toBeCloseTo(plain.box.height, 0);
});

it("keeps the square thumb for a tall canvas area", async () => {
  const { box } = await renderThumb([400, 1760], "Shorten this column");
  expect(box.width).toBeCloseTo(box.height, 0);
});
