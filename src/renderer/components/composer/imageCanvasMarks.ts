/** Annotations drawn over an image. Every coordinate and size is in image pixels. */
export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export type CanvasTool = "pen" | "arrow" | "rectangle" | "text";

export type CanvasMark =
  | {
      readonly kind: "pen";
      readonly color: string;
      readonly width: number;
      readonly points: readonly CanvasPoint[];
    }
  | {
      readonly kind: "arrow" | "rectangle";
      readonly color: string;
      readonly width: number;
      readonly from: CanvasPoint;
      readonly to: CanvasPoint;
    }
  | {
      readonly kind: "text";
      readonly color: string;
      readonly size: number;
      readonly at: CanvasPoint;
      readonly text: string;
    };

export interface CanvasHistory {
  readonly marks: readonly CanvasMark[];
  readonly undone: readonly CanvasMark[];
}

export const EMPTY_CANVAS_HISTORY: CanvasHistory = { marks: [], undone: [] };

export function addCanvasMark(history: CanvasHistory, mark: CanvasMark): CanvasHistory {
  return { marks: [...history.marks, mark], undone: [] };
}

export function undoCanvasMark(history: CanvasHistory): CanvasHistory {
  const last = history.marks.at(-1);
  return last ? { marks: history.marks.slice(0, -1), undone: [...history.undone, last] } : history;
}

export function redoCanvasMark(history: CanvasHistory): CanvasHistory {
  const next = history.undone.at(-1);
  return next ? { marks: [...history.marks, next], undone: history.undone.slice(0, -1) } : history;
}

export const CANVAS_TEXT_LINE_HEIGHT = 1.25;
export const CANVAS_TEXT_WEIGHT = 600;
/** Text placed near the right edge moves left until this many ems fit beside it. */
const MIN_TEXT_WIDTH_EM = 6;

export function canvasTextFont(size: number): string {
  return `${CANVAS_TEXT_WEIGHT} ${size}px ${getComputedStyle(document.body).fontFamily || "sans-serif"}`;
}

interface CanvasTextLayout extends CanvasPoint {
  /** Room from `x` to the image's right edge; lines wrap here. */
  readonly width: number;
  readonly lines: readonly string[];
}

function wrapLine(line: string, width: number, measure: (text: string) => number): string[] {
  const wrapped: string[] = [];
  let current = "";
  for (const token of line.split(/(\s+)/)) {
    if (measure(current + token) <= width) {
      current += token;
      continue;
    }
    // Spaces hang past the edge, as they do in the text field.
    if (/^\s*$/.test(token)) {
      current += token;
      continue;
    }
    if (current.trim() !== "") {
      wrapped.push(current);
      current = "";
    }
    for (const character of token) {
      if (current !== "" && measure(current + character) > width) {
        wrapped.push(current);
        current = "";
      }
      current += character;
    }
  }
  wrapped.push(current);
  return wrapped;
}

/**
 * Wraps text at the image's edge and moves its block back inside the image.
 * The text field being typed in and the drawn mark share this, so committing
 * text does not move it.
 */
export function layoutCanvasText(
  text: string,
  at: CanvasPoint,
  size: number,
  image: { readonly width: number; readonly height: number },
  measure: (text: string) => number,
): CanvasTextLayout {
  const minWidth = Math.min(image.width, size * MIN_TEXT_WIDTH_EM);
  const x = Math.max(0, Math.min(at.x, image.width - minWidth));
  const width = image.width - x;
  const lines = text.split("\n").flatMap((line) => wrapLine(line, width, measure));
  const height = lines.length * size * CANVAS_TEXT_LINE_HEIGHT;
  return { x, y: Math.max(0, Math.min(at.y, image.height - height)), width, lines };
}

function tracePen(ctx: CanvasRenderingContext2D, points: readonly CanvasPoint[]): void {
  const first = points[0];
  if (!first) return;
  ctx.moveTo(first.x, first.y);
  // A tap is one point: a zero-length line paints a dot with round caps.
  if (points.length === 1) ctx.lineTo(first.x, first.y);
  let previous = first;
  // By index: this runs on every pointer move, so it does not copy the stroke.
  for (let index = 1; index < points.length; index++) {
    const point = points[index]!;
    ctx.quadraticCurveTo(
      previous.x,
      previous.y,
      (previous.x + point.x) / 2,
      (previous.y + point.y) / 2,
    );
    previous = point;
  }
  ctx.lineTo(previous.x, previous.y);
}

function traceArrow(
  ctx: CanvasRenderingContext2D,
  from: CanvasPoint,
  to: CanvasPoint,
  width: number,
): void {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = Math.min(width * 4.5, Math.hypot(to.x - from.x, to.y - from.y));
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  for (const side of [-1, 1]) {
    const barb = angle + (side * Math.PI) / 6;
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - head * Math.cos(barb), to.y - head * Math.sin(barb));
  }
}

function drawCanvasMark(ctx: CanvasRenderingContext2D, mark: CanvasMark): void {
  if (mark.kind === "text") {
    ctx.font = canvasTextFont(mark.size);
    ctx.fillStyle = mark.color;
    ctx.textBaseline = "alphabetic";
    const layout = layoutCanvasText(
      mark.text,
      mark.at,
      mark.size,
      ctx.canvas,
      (text) => ctx.measureText(text).width,
    );
    // Center the font box in each line, as CSS line-height does.
    const metrics = ctx.measureText("x");
    const lineHeight = mark.size * CANVAS_TEXT_LINE_HEIGHT;
    const baseline =
      (lineHeight + metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2;
    for (const [index, line] of layout.lines.entries()) {
      ctx.fillText(line, layout.x, layout.y + baseline + index * lineHeight);
    }
    return;
  }
  ctx.strokeStyle = mark.color;
  ctx.lineWidth = mark.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (mark.kind === "pen") tracePen(ctx, mark.points);
  else if (mark.kind === "arrow") traceArrow(ctx, mark.from, mark.to, mark.width);
  else {
    ctx.rect(mark.from.x, mark.from.y, mark.to.x - mark.from.x, mark.to.y - mark.from.y);
  }
  ctx.stroke();
}

/** Paints the image and its marks over the whole of `canvas`, which has the image's size. */
export function paintCanvas(
  canvas: HTMLCanvasElement,
  image: HTMLCanvasElement,
  marks: readonly CanvasMark[],
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0);
  for (const mark of marks) drawCanvasMark(ctx, mark);
}

/**
 * Shows only `stroke`, the one being drawn, or nothing. `canvas` lies over the
 * painted picture at screen size, so a pointer move never repaints the picture.
 */
export function paintLiveStroke(
  canvas: HTMLCanvasElement,
  imageWidth: number,
  stroke: CanvasMark | null,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!stroke) return;
  const scale = canvas.width / imageWidth;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawCanvasMark(ctx, stroke);
}
