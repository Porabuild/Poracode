import type { CanvasMark, CanvasPoint } from "./imageCanvasMarks";

/**
 * A numbered box with the prompt written for it. It is not part of the picture:
 * attaching sends the pixels inside it together with the prompt. In image pixels.
 */
export interface CanvasArea extends CanvasPoint {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly prompt: string;
}

interface CanvasSnapshot {
  readonly marks: readonly CanvasMark[];
  readonly areas: readonly CanvasArea[];
}

export interface CanvasHistory extends CanvasSnapshot {
  readonly past: readonly CanvasSnapshot[];
  readonly future: readonly CanvasSnapshot[];
}

export const EMPTY_CANVAS_HISTORY: CanvasHistory = { marks: [], areas: [], past: [], future: [] };

function snapshot({ marks, areas }: CanvasSnapshot): CanvasSnapshot {
  return { marks, areas };
}

/** `marks` keeps its identity when only areas change, so the picture is not repainted. */
function change(history: CanvasHistory, next: Partial<CanvasSnapshot>): CanvasHistory {
  return {
    ...snapshot(history),
    ...next,
    past: [...history.past, snapshot(history)],
    future: [],
  };
}

export function addCanvasMark(history: CanvasHistory, mark: CanvasMark): CanvasHistory {
  return change(history, { marks: [...history.marks, mark] });
}

/** Adds the area, or replaces the one with the same id. */
export function saveCanvasArea(history: CanvasHistory, area: CanvasArea): CanvasHistory {
  const saved = history.areas.find((candidate) => candidate.id === area.id);
  if (!saved) return change(history, { areas: [...history.areas, area] });
  if (saved.prompt === area.prompt) return history;
  return change(history, {
    areas: history.areas.map((candidate) => (candidate === saved ? area : candidate)),
  });
}

export function removeCanvasArea(history: CanvasHistory, id: string): CanvasHistory {
  const areas = history.areas.filter((area) => area.id !== id);
  return areas.length === history.areas.length ? history : change(history, { areas });
}

export function undoCanvasChange(history: CanvasHistory): CanvasHistory {
  const previous = history.past.at(-1);
  if (!previous) return history;
  return {
    ...previous,
    past: history.past.slice(0, -1),
    future: [...history.future, snapshot(history)],
  };
}

export function redoCanvasChange(history: CanvasHistory): CanvasHistory {
  const next = history.future.at(-1);
  if (!next) return history;
  return {
    ...next,
    past: [...history.past, snapshot(history)],
    future: history.future.slice(0, -1),
  };
}

/** The whole image pixels between two corners, or null when they lie outside the image. */
export function canvasAreaBounds(
  from: CanvasPoint,
  to: CanvasPoint,
  image: { readonly width: number; readonly height: number },
): Omit<CanvasArea, "id" | "prompt"> | null {
  const x = Math.max(0, Math.floor(Math.min(from.x, to.x)));
  const y = Math.max(0, Math.floor(Math.min(from.y, to.y)));
  const width = Math.min(image.width, Math.ceil(Math.max(from.x, to.x))) - x;
  const height = Math.min(image.height, Math.ceil(Math.max(from.y, to.y))) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** The area under a point; the smallest one when areas overlap. */
export function canvasAreaAt(
  areas: readonly CanvasArea[],
  point: CanvasPoint,
): CanvasArea | undefined {
  return areas
    .filter(
      (area) =>
        point.x >= area.x &&
        point.y >= area.y &&
        point.x <= area.x + area.width &&
        point.y <= area.y + area.height,
    )
    .toSorted((a, b) => a.width * a.height - b.width * b.height)[0];
}
