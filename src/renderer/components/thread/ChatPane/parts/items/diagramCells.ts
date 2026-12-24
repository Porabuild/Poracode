/**
 * Terminal-style cell layout for box-drawing diagrams in chat code fences.
 *
 * Icons, arrows, emoji and CJK are usually missing from the monospace font, so
 * the browser draws them from fallback fonts whose advances do not match the
 * character grid and every border after them drifts. Diagrams are authored
 * against terminal cells, so those glyphs are pinned to one or two cells.
 */

/** Pins one glyph to a cell; sizes come from `styles.css`. */
const CELL_CLASS = "lc-diagram-cell";

export interface DiagramGlyph {
  text: string;
  cells: 1 | 2;
}
export type DiagramRun = string | DiagramGlyph;

/** Larger bodies keep natural advances rather than growing the DOM. */
const MAX_DIAGRAM_CHARS = 20_000;
/** The top edge of a box. Divider comments and file trees have none. */
const BOX_TOP = /[┌┏╔╭][^\n]*[┐┓╗╮]/;
// Printable Latin, box drawing and block elements come from the monospace font.
const SPECIAL = /[^\t\n\r\u0020-\u024f\u2500-\u259f]/;
// Pinning letters one by one would break shaping, joining and bidi order.
const ORDINARY_TEXT = /^[\p{L}\p{M}\p{N}\p{P}\p{Cf}]+$/u;
const ZERO_WIDTH = /^[\p{M}\p{Cf}]+$/u;
const TEXT_STYLE = /\ufe0e/;
const WIDE =
  /\p{Emoji_Presentation}|\ufe0f|[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;

// Glyphs that color emoji fonts draw. Older symbols (✔ ▶ ⚠ ↔) stay text unless
// they carry the emoji variation selector.
const COLOR_EMOJI = /\p{Emoji_Presentation}|\ufe0f|[\u{1f000}-\u{1faff}]/u;

interface Segment {
  text: string;
  cells: 0 | 1 | 2;
  pinned: boolean;
}

let segmenter: Intl.Segmenter | undefined;

export function isBoxDiagram(text: string): boolean {
  return text.length <= MAX_DIAGRAM_CHARS && BOX_TOP.test(text);
}

/** Color emoji are drawn larger than text, so they also get the icon size. */
export function diagramCellClass({ text, cells }: DiagramGlyph): string {
  const wide = cells === 2 ? ` ${CELL_CLASS}-wide` : "";
  const icon = COLOR_EMOJI.test(text) && !TEXT_STYLE.test(text) ? ` ${CELL_CLASS}-icon` : "";
  return `${CELL_CLASS}${wide}${icon}`;
}

function measure(text: string): Segment {
  if (!SPECIAL.test(text)) return { text, cells: 1, pinned: false };
  if (WIDE.test(text) && !TEXT_STYLE.test(text)) return { text, cells: 2, pinned: true };
  if (ZERO_WIDTH.test(text)) return { text, cells: 0, pinned: false };
  return { text, cells: 1, pinned: !ORDINARY_TEXT.test(text) };
}

function segmentText(text: string): Segment[] {
  if (!SPECIAL.test(text)) return Array.from(text, measure);
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), ({ segment }) => measure(segment));
}

/** Split diagram text into plain runs and glyphs that need a fixed cell. */
export function splitDiagramRuns(text: string): DiagramRun[] {
  if (!SPECIAL.test(text)) return [text];
  const runs: DiagramRun[] = [];
  let plain = "";
  for (const segment of segmentText(text)) {
    if (!segment.pinned || segment.cells === 0) {
      plain += segment.text;
      continue;
    }
    if (plain) runs.push(plain);
    plain = "";
    runs.push({ text: segment.text, cells: segment.cells });
  }
  if (plain) runs.push(plain);
  return runs;
}

const CONNECTS_DOWN = /[│┃║┌┐├┤┬┼┏┓┣┫┳╋╔╗╠╣╦╬╭╮]/;
const CONNECTS_UP = /[│┃║└┘├┤┴┼┗┛┣┫┻╋╚╝╠╣╩╬╰╯]/;
/** A miscounted icon is off by a cell or two; more is likely intentional. */
const MAX_BORDER_DRIFT = 2;

interface BorderPosition {
  column: number;
  index: number;
  /** Whether a pinned glyph sits between the previous border and this one. */
  afterGlyph: boolean;
}

function findBorders(line: string, pattern: RegExp): BorderPosition[] {
  const borders: BorderPosition[] = [];
  let column = 0;
  let index = 0;
  let afterGlyph = false;
  for (const segment of segmentText(line)) {
    if (pattern.test(segment.text)) {
      borders.push({ column, index, afterGlyph });
      afterGlyph = false;
    }
    afterGlyph ||= segment.pinned;
    column += segment.cells;
    index += segment.text.length;
  }
  return borders;
}

/** Resize the widest gap in `content`; null when no gap can absorb it. */
function resizeWidestGap(content: string, delta: number): string | null {
  let start = 0;
  let length = 0;
  for (const match of content.matchAll(/ +/g)) {
    if (match[0].length > length) {
      start = match.index;
      length = match[0].length;
    }
  }
  if (length === 0 || length + delta < 1) return null;
  return content.slice(0, start) + " ".repeat(length + delta) + content.slice(start + length);
}

function alignRow(line: string, expected: number[]): string {
  // A tab's width depends on its position, so its row cannot be measured.
  if (!SPECIAL.test(line) || line.includes("\t")) return line;
  const borders = findBorders(line, CONNECTS_UP);
  if (borders.length !== expected.length || borders[0]?.column !== expected[0]) return line;
  let result = "";
  let copied = 0;
  let shift = 0;
  for (let i = 1; i < borders.length; i += 1) {
    const border = borders[i]!;
    const delta = expected[i]! - (border.column + shift);
    if (delta === 0) continue;
    if (Math.abs(delta) > MAX_BORDER_DRIFT || !border.afterGlyph) return line;
    const start = borders[i - 1]!.index + 1;
    const resized = resizeWidestGap(line.slice(start, border.index), delta);
    if (resized === null) return line;
    result += line.slice(copied, start) + resized;
    copied = border.index;
    shift += delta;
  }
  return result + line.slice(copied);
}

/**
 * Agents often miscount icon widths, leaving a row's border a cell or two away
 * from the border above it. Absorb that in the row's widest gap. Rows without
 * such glyphs, or whose borders do not match the row above, stay as written.
 * Display only: the Copy button keeps the source text.
 */
export function alignDiagramBorders(text: string): string {
  let expected: number[] = [];
  return text
    .split("\n")
    .map((line) => {
      const aligned = expected.length > 1 ? alignRow(line, expected) : line;
      const next = findBorders(aligned, CONNECTS_DOWN).map((border) => border.column);
      // A row that stays slightly off must not pull the rows below it along.
      const drifted =
        next.length === expected.length &&
        next.every((column, i) => Math.abs(column - expected[i]!) <= MAX_BORDER_DRIFT);
      if (!drifted) expected = next;
      return aligned;
    })
    .join("\n");
}
