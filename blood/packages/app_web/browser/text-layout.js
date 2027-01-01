import { RUN, RUN_BANDED, RUN_CLIP_INDEX, STRIDE } from "./abi.js";
import { describeFont } from "./themes.js";

// Only isolated visual fixtures opt in before startup. Never expose the frame,
// its backing memory, semantic values or any mutating methods to the caller.
export function observeTextLayout() {
  let latest,
    latestSeq = 0;
  Object.defineProperty(window, "__bloodTextLayout", {
    value: () => (latest ? decode(latest) : []),
  });
  const onStart = ({ ui }) => {
    const step = ui.step;
    // Plane views borrow Wasm memory. Later host calls can grow it and detach
    // them before onFrame runs, so copy the run bytes while they are intact.
    ui.step = (...args) => {
      const frame = step.apply(ui, args);
      frame.layoutRunBytes = frame.runBytes?.slice();
      frame.layoutSeq = ++latestSeq;
      return frame;
    };
  };
  // The host can redraw re-entrantly before it reports a frame, so an older
  // frame may arrive after a newer one. Only the newest step is evidence.
  const onFrame = ({ runs, layoutRunBytes: runBytes, layoutSeq }) => {
    if (runBytes && layoutSeq === latestSeq) latest = { runs, runBytes };
  };
  return { onStart, onFrame };
}

// A run is painted only where its box, clip and viewport share some area.
function painted({ x, y, w, h, bounds }) {
  const clipped = bounds.some(Boolean);
  const [left, top, width, height] = clipped ? bounds : [0, 0, Infinity, Infinity];
  const right = Math.min(x + w, left + width, window.innerWidth ?? Infinity);
  const bottom = Math.min(y + h, top + height, window.innerHeight ?? Infinity);
  return right > Math.max(x, left, 0) && bottom > Math.max(y, top, 0);
}

function decode({ runs, runBytes }) {
  // ui.web already decoded read_surface_runs. Recover the line pitch from
  // Font.run_style, stepping over the same zero-size locale markers as readRuns.
  const bytes = new DataView(runBytes.buffer, runBytes.byteOffset, runBytes.byteLength);
  const flags = RUN_BANDED | RUN_CLIP_INDEX;
  const rows = [];
  let index = 0;
  for (let p = 0; p < bytes.byteLength; p += STRIDE.run) {
    if (!bytes.getUint16(p + RUN.sizeMilli, true)) continue;
    const run = runs[index++];
    const { x, y, w, h, text, size, face, letterSpacing } = run;
    if (!run.alpha || !text.trim() || !painted(run)) continue;
    const bits =
      (bytes.getUint8(p + RUN.align) & flags) === flags
        ? bytes.getUint32(p + RUN.clip + 4, true)
        : 0;
    const pitch = ((bits >>> 19) & 4095) / 16;
    const { style, weight, family, tabularNums } = describeFont(face, run);
    rows.push({
      text,
      x,
      y,
      w,
      h,
      fontFamily: family,
      fontStyle: style,
      fontWeight: weight,
      fontSize: size,
      lineHeight: pitch || null,
      letterSpacing,
      tabularNums,
    });
  }
  return rows;
}
