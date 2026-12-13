import type { ISearchOptions } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import {
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  type TerminalGenerationBoundary,
  type TerminalSize,
} from "@/shared/contracts";
import type { RemoteTerminalWatchResultReady } from "@/shared/remote/protocol";
import { segmentTerminalTranscript } from "@/shared/terminalTranscriptSegments";
import { resolveTerminalColor } from "./terminalColors";

/** Decoration colors for in-terminal find matches (kept in sync with the CSS
 * highlight colors used elsewhere: amber for matches, orange for the active). */
export const TERMINAL_FIND_DECORATIONS = {
  matchBackground: "#facc1566",
  matchBorder: "#facc15",
  matchOverviewRuler: "#facc15",
  activeMatchBackground: "#f97316",
  activeMatchBorder: "#f97316",
  activeMatchColorOverviewRuler: "#f97316",
} as const;

/** Search options shared by the imperative find handle and the find bar. */
export function terminalFindOptions(caseSensitive: boolean, incremental = false): ISearchOptions {
  return incremental
    ? { caseSensitive, incremental: true, decorations: TERMINAL_FIND_DECORATIONS }
    : { caseSensitive, decorations: TERMINAL_FIND_DECORATIONS };
}

export const TERMINAL_SCROLLBAR_WIDTH = 9;
export const TERMINAL_INTERNAL_SCROLLBAR_WIDTH = 0.01;
export const TERMINAL_SCROLL_THRESHOLD = 15;

export interface TerminalScrollbarState {
  isVisible: boolean;
  thumbTopPercent: number;
  thumbHeightPercent: number;
}

export const INITIAL_TERMINAL_SCROLLBAR: TerminalScrollbarState = {
  isVisible: false,
  thumbTopPercent: 0,
  thumbHeightPercent: 100,
};

/** Whether the viewport has deliberately scrolled away from the bottom. */
export function isTerminalScrolledUp(baseY: number, viewportY: number): boolean {
  return baseY - viewportY > TERMINAL_SCROLL_THRESHOLD;
}

/** Thumb geometry for the custom scrollbar track; null when there is no history. */
export function terminalScrollbarGeometry(
  baseY: number,
  viewportY: number,
  rows: number,
): { thumbTopPercent: number; thumbHeightPercent: number } | null {
  if (baseY <= 0) return null;
  const totalRows = baseY + rows;
  const thumbHeightPercent = Math.max(8, Math.min(100, (rows / totalRows) * 100));
  const thumbTopPercent = Math.min(
    100 - thumbHeightPercent,
    (viewportY / baseY) * (100 - thumbHeightPercent),
  );
  return { thumbTopPercent, thumbHeightPercent };
}

/** Map a pointer position on the scrollbar track to a terminal scroll line. */
export function terminalLineFromScrollbarPointer(args: {
  clientY: number;
  trackTop: number;
  trackHeight: number;
  thumbHeightPercent: number;
  maxScroll: number;
}): number | null {
  const { clientY, trackTop, trackHeight, thumbHeightPercent, maxScroll } = args;
  if (maxScroll <= 0) return null;
  const thumbHeight = (thumbHeightPercent / 100) * trackHeight;
  const travel = trackHeight - thumbHeight;
  if (travel <= 0) return null;
  const top = Math.max(0, Math.min(travel, clientY - trackTop - thumbHeight / 2));
  return Math.round((top / travel) * maxScroll);
}

/** Shrink the font in narrow/short panes so more columns fit before hard wrapping. */
export function desiredTerminalFontSize(width: number, height: number, base: number): number {
  return width < 360 || height < 240 ? base - 2 : width < 540 || height < 360 ? base - 1 : base;
}

/** Keep the PTY size inside the shared terminal size contract. */
export function clampBackingTerminalSize(cols: number, rows: number): TerminalSize {
  return {
    cols: Math.min(cols, MAX_TERMINAL_COLS),
    rows: Math.min(rows, MAX_TERMINAL_ROWS),
  };
}

export function terminalRowHeight(rows: number, clientHeight: number): number {
  return rows > 0 ? clientHeight / rows : 0;
}

// Fit the canvas every frame for live visual feedback, but DEBOUNCE the PTY
// resize RPC, mirroring VS Code's TerminalResizeDebouncer. A full-height
// repaint-in-place TUI (Claude no-flicker, codex) re-emits its whole frame
// on every SIGWINCH, and a continuous drag firing ~40 resizes/sec piled
// those repaints up as duplicate frames in scrollback ("artifacts on top" +
// a growing scrollbar). While the normal buffer is still small there is
// nothing to orphan, so resize immediately (snappy, and cheap for alt-screen
// apps whose normal buffer stays small); past the threshold, debounce so a
// drag coalesces to one resize/repaint. Constants from microsoft/vscode
// terminalResizeDebouncer.ts (DebounceResizeXDelay, StartDebouncingThreshold).
export const PTY_RESIZE_DEBOUNCE_MS = 100;
export const RESIZE_DEBOUNCE_BUFFER_THRESHOLD = 200;

// Terminal colors track the active theme by reading the same CSS custom
// properties the rest of the app uses, so presets (Dracula, Nord, ...) apply to
// the terminal too. The raw custom-property values use modern color syntax
// (`oklch(...)`, `color-mix(...)`) that xterm's renderer cannot parse, so each is
// normalized to an xterm-safe `#hex`/`rgba()` string; we fall back to fixed
// light/dark values when a property is unset or unparseable.
export function getTerminalTheme(
  appearance: "light" | "dark",
  backgroundVar = "--content-background",
  element?: Element | null,
) {
  const rootStyles =
    typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
  const source = element?.isConnected ? window.getComputedStyle(element) : rootStyles;
  const readVar = (name: string) =>
    resolveTerminalColor(
      source?.getPropertyValue(name).trim() || rootStyles?.getPropertyValue(name).trim() || "",
    );

  const fallback =
    appearance === "dark"
      ? { background: "#2b2a2f", foreground: "#e7edf6", cursor: "#94bfff" }
      : { background: "#f1f1ef", foreground: "#132034", cursor: "#1d4c89" };

  return {
    background: readVar(backgroundVar) || fallback.background,
    foreground: readVar("--foreground") || fallback.foreground,
    cursor: readVar("--accent") || fallback.cursor,
    selectionBackground:
      appearance === "dark" ? "rgba(148, 191, 255, 0.24)" : "rgba(29, 76, 137, 0.16)",
  };
}

/** Keep parser-side live output bounded while a large historical replay drains. */
export const MAX_HYDRATION_BUFFER_CHARS = 1_000_000;
/** Avoid an unbounded resnapshot loop when output permanently outruns parsing. */
export const MAX_HYDRATION_OVERFLOW_RESYNCS = 3;

/**
 * Append live output that arrived during a replay. Returns null when the
 * pending suffix crosses the cap: the whole suffix must be discarded, since a
 * partial stream would create a cursor gap and render a plausible-looking but
 * incorrect terminal.
 */
export function appendHydrationOutput(buffered: string, data: string): string | null {
  if (buffered.length + data.length > MAX_HYDRATION_BUFFER_CHARS) return null;
  return buffered + data;
}

export interface PendingTerminalGeneration {
  fromCursor: number;
  generation: string;
  previousCursor: number | null;
}

export interface TerminalReplaySegment {
  data: string;
  columns?: number;
}

export interface TerminalSnapshotReplayPlan {
  replayData: string;
  replayFrom: number;
  segments: TerminalReplaySegment[];
  boundaries: TerminalGenerationBoundary[];
}

/**
 * Plan the replay for a remote cursor-sync snapshot: clamp the replay start to
 * the retained generation, merge generation boundaries (including one carried
 * across a pending generation change), and split the transcript at recorded
 * widths and re-adoption boundaries.
 */
export function planTerminalSnapshotReplay(
  snapshot: RemoteTerminalWatchResultReady,
  pending: PendingTerminalGeneration | null,
  terminalRows: number,
  reconnectBanner: string,
): TerminalSnapshotReplayPlan {
  const replayFrom = pending
    ? Math.max(
        snapshot.fromCursor,
        Math.min(pending.previousCursor ?? pending.fromCursor, pending.fromCursor),
      )
    : snapshot.fromCursor;
  const replayData = snapshot.data.slice(replayFrom - snapshot.fromCursor);
  const boundaries = (snapshot.generationBoundaries ?? [])
    .filter(
      (boundary) => boundary.fromCursor >= replayFrom && boundary.fromCursor <= snapshot.toCursor,
    )
    .map((boundary) =>
      pending && boundary.generation === pending.generation ? { ...boundary, count: 1 } : boundary,
    );
  if (pending && !boundaries.some((boundary) => boundary.generation === pending.generation)) {
    boundaries.push({
      fromCursor: Math.max(replayFrom, pending.fromCursor),
      generation: pending.generation,
    });
    boundaries.sort((a, b) => a.fromCursor - b.fromCursor);
  }
  const resetSequence = () =>
    `\x1b[?1049l\x1b[!p\x1b[${terminalRows};1H${"\r\n".repeat(terminalRows)}\x1b[H${reconnectBanner}${"\r\n".repeat(terminalRows)}\x1b[H`;
  const segments: TerminalReplaySegment[] = segmentTerminalTranscript(
    replayData,
    replayFrom,
    snapshot.columnChanges,
  ).flatMap((segment) => {
    const end = segment.fromCursor + segment.data.length;
    const matching = boundaries.filter(
      (boundary) => boundary.fromCursor >= segment.fromCursor && boundary.fromCursor < end,
    );
    const parts: TerminalReplaySegment[] = [];
    let cursor = segment.fromCursor;
    for (const boundary of matching) {
      if (boundary.fromCursor > cursor)
        parts.push({
          data: segment.data.slice(
            cursor - segment.fromCursor,
            boundary.fromCursor - segment.fromCursor,
          ),
          ...(segment.columns === null ? {} : { columns: segment.columns }),
        });
      parts.push({ data: resetSequence().repeat(boundary.count ?? 1) });
      cursor = boundary.fromCursor;
    }
    if (cursor < end)
      parts.push({
        data: segment.data.slice(cursor - segment.fromCursor),
        ...(segment.columns === null ? {} : { columns: segment.columns }),
      });
    return parts;
  });
  for (const boundary of boundaries.filter((item) => item.fromCursor === snapshot.toCursor)) {
    segments.push({ data: resetSequence().repeat(boundary.count ?? 1) });
  }
  return { replayData, replayFrom, segments, boundaries };
}

/**
 * A hidden keep-alive surface queues its stream instead of parsing it. Retain
 * only the newest tail: when it becomes visible again the recent screen is
 * what matters, and a stale prefix is far cheaper than a hot hidden parser.
 */
export const MAX_HIDDEN_OUTPUT_UNITS = 256 * 1024;

interface HiddenOutputBuffer {
  /** The xterm instance the bytes belong to; guards against id reuse. */
  terminal: Terminal;
  chunks: string[];
  units: number;
}

/**
 * Keyed by terminal id so output buffered by a hidden keep-alive surface
 * survives the hidden-host → visible-pane remount handoff.
 */
const hiddenOutputBuffers = new Map<string, HiddenOutputBuffer>();

export function bufferHiddenOutput(terminalId: string, terminal: Terminal, data: string): void {
  if (data.length === 0) return;
  if (data.length >= MAX_HIDDEN_OUTPUT_UNITS) {
    hiddenOutputBuffers.set(terminalId, {
      terminal,
      chunks: [data.slice(data.length - MAX_HIDDEN_OUTPUT_UNITS)],
      units: MAX_HIDDEN_OUTPUT_UNITS,
    });
    return;
  }
  const existing = hiddenOutputBuffers.get(terminalId);
  const buffer = existing?.terminal === terminal ? existing : { terminal, chunks: [], units: 0 };
  buffer.chunks.push(data);
  buffer.units += data.length;
  let dropped = 0;
  // Evict whole older chunks so the retained tail stays bounded.
  while (buffer.units > MAX_HIDDEN_OUTPUT_UNITS && dropped < buffer.chunks.length - 1) {
    buffer.units -= buffer.chunks[dropped]!.length;
    dropped += 1;
  }
  if (dropped > 0) buffer.chunks.splice(0, dropped);
  hiddenOutputBuffers.set(terminalId, buffer);
}

/** Drop buffered hidden output for a terminal (reset, snapshot, or dispose). */
export function clearHiddenOutputBuffer(terminalId: string): void {
  hiddenOutputBuffers.delete(terminalId);
}

/**
 * Take the buffered hidden output for a terminal. Always clears the entry;
 * returns null when nothing belongs to the given xterm instance.
 */
export function takeHiddenOutputBuffer(terminalId: string, terminal: Terminal): string | null {
  const buffer = hiddenOutputBuffers.get(terminalId);
  if (!buffer) return null;
  hiddenOutputBuffers.delete(terminalId);
  if (buffer.terminal !== terminal || buffer.chunks.length === 0) return null;
  return buffer.chunks.join("");
}
