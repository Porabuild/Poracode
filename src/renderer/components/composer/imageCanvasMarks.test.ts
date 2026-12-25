import { describe, expect, it } from "vitest";
import { layoutCanvasText } from "./imageCanvasMarks";

/** Every character is 10px wide. */
const measure = (text: string) => text.length * 10;
const image = { width: 200, height: 100 };

describe("layoutCanvasText", () => {
  it("wraps at the image's right edge", () => {
    const layout = layoutCanvasText("hello brave world", { x: 80, y: 0 }, 10, image, measure);
    expect(layout).toMatchObject({ x: 80, y: 0, width: 120 });
    expect(layout.lines).toEqual(["hello brave ", "world"]);
  });

  it("breaks a word that is wider than the image and keeps typed line breaks", () => {
    const layout = layoutCanvasText(`${"a".repeat(25)}\n\nb`, { x: 0, y: 0 }, 10, image, measure);
    expect(layout.lines).toEqual(["a".repeat(20), "a".repeat(5), "", "b"]);
  });

  it("moves text placed in the bottom right corner back inside the image", () => {
    const layout = layoutCanvasText("one\ntwo", { x: 199, y: 99 }, 10, image, measure);
    expect(layout).toMatchObject({ x: 140, y: 75, width: 60 });
  });
});
