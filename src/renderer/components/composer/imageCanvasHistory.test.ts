import { describe, expect, it } from "vitest";
import {
  addCanvasMark,
  canvasAreaAt,
  canvasAreaBounds,
  EMPTY_CANVAS_HISTORY,
  redoCanvasChange,
  removeCanvasArea,
  saveCanvasArea,
  undoCanvasChange,
  type CanvasArea,
} from "./imageCanvasHistory";
import type { CanvasMark } from "./imageCanvasMarks";

const mark = (color: string): CanvasMark => ({
  kind: "pen",
  color,
  width: 4,
  points: [{ x: 0, y: 0 }],
});
const area = (id: string, prompt = id, size = 10): CanvasArea => ({
  id,
  prompt,
  x: 0,
  y: 0,
  width: size,
  height: size,
});

describe("canvas history", () => {
  it("undoes and redoes marks in order", () => {
    const drawn = addCanvasMark(addCanvasMark(EMPTY_CANVAS_HISTORY, mark("a")), mark("b"));
    const undone = undoCanvasChange(drawn);
    expect(undone.marks).toEqual([mark("a")]);
    expect(redoCanvasChange(undone)).toEqual(drawn);
  });

  it("forgets undone changes once something new is drawn", () => {
    const undone = undoCanvasChange(addCanvasMark(EMPTY_CANVAS_HISTORY, mark("a")));
    const next = addCanvasMark(undone, mark("b"));
    expect(redoCanvasChange(next)).toBe(next);
  });

  it("leaves an empty history alone", () => {
    expect(undoCanvasChange(EMPTY_CANVAS_HISTORY)).toBe(EMPTY_CANVAS_HISTORY);
    expect(redoCanvasChange(EMPTY_CANVAS_HISTORY)).toBe(EMPTY_CANVAS_HISTORY);
  });

  it("undoes adding, editing and deleting a prompt without touching the marks", () => {
    const drawn = addCanvasMark(EMPTY_CANVAS_HISTORY, mark("a"));
    const added = saveCanvasArea(drawn, area("one"));
    const edited = saveCanvasArea(added, area("one", "changed"));
    const deleted = removeCanvasArea(edited, "one");
    expect(deleted.areas).toEqual([]);
    // The same array: the picture repaints only when this changes.
    expect(deleted.marks).toBe(drawn.marks);
    expect(undoCanvasChange(deleted).areas).toEqual([area("one", "changed")]);
    expect(undoCanvasChange(undoCanvasChange(deleted)).areas).toEqual([area("one")]);
    expect(redoCanvasChange(undoCanvasChange(deleted)).areas).toEqual([]);
  });

  it("records nothing for an unchanged prompt or an unknown area", () => {
    const history = saveCanvasArea(EMPTY_CANVAS_HISTORY, area("one"));
    expect(saveCanvasArea(history, area("one"))).toBe(history);
    expect(removeCanvasArea(history, "two")).toBe(history);
  });
});

describe("canvas areas", () => {
  it("covers whole pixels, in any drag direction, inside the image", () => {
    const image = { width: 100, height: 80 };
    expect(canvasAreaBounds({ x: 60.2, y: 40.7 }, { x: 20.9, y: 10.1 }, image)).toEqual({
      x: 20,
      y: 10,
      width: 41,
      height: 31,
    });
    expect(canvasAreaBounds({ x: 90, y: 70 }, { x: 150, y: 150 }, image)).toEqual({
      x: 90,
      y: 70,
      width: 10,
      height: 10,
    });
    expect(canvasAreaBounds({ x: 120, y: 10 }, { x: 150, y: 20 }, image)).toBeNull();
  });

  it("finds the smallest area under a point", () => {
    const areas = [area("small", "s", 10), area("large", "l", 50)];
    expect(canvasAreaAt(areas, { x: 5, y: 5 })?.id).toBe("small");
    expect(canvasAreaAt(areas, { x: 30, y: 30 })?.id).toBe("large");
    expect(canvasAreaAt(areas, { x: 60, y: 60 })).toBeUndefined();
  });
});
