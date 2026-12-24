import { describe, expect, it } from "vitest";
import {
  addCanvasMark,
  EMPTY_CANVAS_HISTORY,
  layoutCanvasText,
  redoCanvasMark,
  undoCanvasMark,
  type CanvasMark,
} from "./imageCanvasMarks";

const mark = (color: string): CanvasMark => ({
  kind: "pen",
  color,
  width: 4,
  points: [{ x: 0, y: 0 }],
});
/** Every character is 10px wide. */
const measure = (text: string) => text.length * 10;
const image = { width: 200, height: 100 };

describe("canvas history", () => {
  it("undoes and redoes marks in order", () => {
    const drawn = addCanvasMark(addCanvasMark(EMPTY_CANVAS_HISTORY, mark("a")), mark("b"));
    const undone = undoCanvasMark(drawn);
    expect(undone.marks).toEqual([mark("a")]);
    expect(redoCanvasMark(undone)).toEqual(drawn);
  });

  it("forgets undone marks once something new is drawn", () => {
    const undone = undoCanvasMark(addCanvasMark(EMPTY_CANVAS_HISTORY, mark("a")));
    const next = addCanvasMark(undone, mark("b"));
    expect(redoCanvasMark(next)).toBe(next);
  });

  it("leaves an empty history alone", () => {
    expect(undoCanvasMark(EMPTY_CANVAS_HISTORY)).toBe(EMPTY_CANVAS_HISTORY);
    expect(redoCanvasMark(EMPTY_CANVAS_HISTORY)).toBe(EMPTY_CANVAS_HISTORY);
  });
});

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
