import { RUN, RUN_BANDED, RUN_CLIP_INDEX, STRIDE } from "./abi.js";
import { resolveFont } from "./themes.js";

// Only isolated visual fixtures opt in before startup. Never expose the frame,
// its backing memory, semantic values or any mutating methods to the caller.
export function observeTextLayout() {
  let snapshot = [];
  Object.defineProperty(window, "__bloodTextLayout", {
    value: () => snapshot.map((run) => ({ ...run })),
  });
  const onStart = ({ ui }) => {
    const step = ui.step;
    // Plane views borrow Wasm memory. Later host calls can grow it and detach
    // them before onFrame runs, so copy the run bytes while they are intact.
    ui.step = (...args) => {
      const frame = step.apply(ui, args);
      frame.layoutRunBytes = frame.runBytes?.slice();
      return frame;
    };
  };
  const onFrame = ({ runs, layoutRunBytes: runBytes }) => {
    if (!runBytes) return;
    // ui.web already decoded read_surface_runs. Recover the line pitch from
    // Font.run_style, stepping over the same zero-size locale markers as readRuns.
    const bytes = new DataView(runBytes.buffer, runBytes.byteOffset, runBytes.byteLength);
    const next = [];
    let index = 0;
    for (let p = 0; p < bytes.byteLength; p += STRIDE.run) {
      if (!bytes.getUint16(p + RUN.sizeMilli, true)) continue;
      const run = runs[index++];
      const { x, y, w, h, text, size, face, bounds, letterSpacing, tabularDigits } = run;
      if (!run.alpha || !text.trim() || w <= 0 || h <= 0) continue;
      const [left, top, width, height] = bounds;
      if (
        bounds.some(Boolean) &&
        (width <= 0 ||
          height <= 0 ||
          x >= left + width ||
          y >= top + height ||
          x + w <= left ||
          y + h <= top)
      )
        continue;
      const flags = RUN_BANDED | RUN_CLIP_INDEX;
      const bits =
        (bytes.getUint8(p + RUN.align) & flags) === flags
          ? bytes.getUint32(p + RUN.clip + 4, true)
          : 0;
      const pitch = ((bits >>> 19) & 4095) / 16;
      const font = resolveFont(face, size, run);
      const [prefix, fontFamily] = font.split(size + "px ");
      next.push({
        text,
        x,
        y,
        w,
        h,
        fontFamily,
        fontStyle: prefix.startsWith("italic") ? "italic" : "normal",
        fontWeight: Number(prefix.trim().split(" ").at(-1)),
        fontSize: size,
        lineHeight: pitch || null,
        letterSpacing,
        tabularNums: tabularDigits || face === 6,
      });
    }
    snapshot = next;
  };
  return { onStart, onFrame };
}
