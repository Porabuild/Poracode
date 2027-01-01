// File bytes stay on this device. The owner never learns picker paths or
// draft contents, and generation checks remain in the shared Blood model.
export function jsonFiles(port, redraw, filename) {
  let chooser,
    closed = false;
  const limit = port.limit();
  const finish = (id, status, bytes = new Uint8Array()) => {
    if (!closed && port.receive(id, status, bytes)) redraw();
  };
  function dismiss() {
    if (!chooser) return;
    chooser.onchange = null;
    chooser.oncancel = null;
    chooser.remove();
    chooser = null;
  }
  function choose(id) {
    dismiss();
    const input = document.createElement("input");
    chooser = input;
    input.type = "file";
    input.accept = ".json,application/json";
    input.hidden = true;
    input.oncancel = () => {
      dismiss();
      finish(id, 0);
    };
    input.onchange = async () => {
      const file = input.files?.[0];
      dismiss();
      if (!file) {
        finish(id, 0);
        return;
      }
      if (!file.size || file.size > limit) {
        finish(id, 2);
        return;
      }
      let bytes;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.length !== file.size) {
          finish(id, 2);
          return;
        }
      } catch {
        finish(id, 2);
        return;
      }
      try {
        finish(id, 1, bytes);
      } finally {
        bytes.fill(0);
      }
    };
    document.body.append(input);
    try {
      input.click();
    } catch {
      dismiss();
      finish(id, 2);
    }
  }
  function save() {
    const doc = port.exportFile(limit);
    if (!doc) return;
    const blob = new Blob([doc], { type: "application/json" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = filename;
    try {
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }
  return {
    frame() {
      if (closed) return;
      const job = port.job();
      if (job === 1n) save();
      else if (job > 1n) choose(job / 2n);
    },
    close() {
      closed = true;
      dismiss();
    },
  };
}

const boot = "poracode.web-blood.boot.v1";
let tty = "GeistMono,ui-monospace,monospace",
  ui = "Geist,system-ui,sans-serif",
  mono = "GeistMono,ui-monospace,SFMono-Regular,Menlo,monospace",
  generation = 0;
const weights = { 0: "400", 1: "500", 2: "600", 3: "700", 4: "400", 5: "300", 6: "400" };
// FACE_USER + 14 and + 15 mirror editor_input.blood. Use the local
// Monaco default for the editor only, leaving other code blocks alone.
const editorFamily = /Mac|iPhone|iPad/u.test(globalThis.navigator?.platform ?? "")
  ? 'Menlo, Monaco, "Courier New", monospace'
  : /Win/u.test(globalThis.navigator?.platform ?? "")
    ? 'Consolas, "Courier New", monospace'
    : '"Droid Sans Mono", "monospace", monospace';
// Blood reserves FACE_USER + 7 (23) for terminal runs.
export function faceStack(code, face = 0, tabular = false) {
  if (face === 23) return tty;
  if (face === 31) return editorFamily;
  return code ? mono : tabular ? tabularStack(ui) : ui;
}

// What a Blood face slot paints with. The canvas formats it and visual
// captures report it, so both read one table.
export function describeFont(face, run) {
  const tabular = !!run?.tabularDigits;
  if (face === 30) return { style: "italic", weight: 500, family: ui, tabularNums: tabular };
  return {
    style: "normal",
    weight: Number(weights[face] ?? "400"),
    family: faceStack(face === 4 || face === 6, face, tabular),
    // The tabular mono slot has tabular figures without the feature bit.
    tabularNums: tabular || face === 6,
  };
}

export function resolveFont(face, size, run) {
  const { style, weight, family } = describeFont(face, run);
  return (style === "italic" ? "italic " : "") + weight + " " + size + "px " + family;
}

export function fontGeneration() {
  return generation;
}

// UPSTREAM(blood/web-tracking): tabularStack uses the same feature for browser measurements, atlas and Canvas.
// A custom face keeps its own metrics and must never fall back to Geist.
function tabularStack(stack) {
  return stack.replace(/^\s*["']?Geist["']?(?=\s*(?:,|$))/u, "GeistTabular");
}

function background(value) {
  document.documentElement.style.setProperty("--blood-window", value);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", value);
}

export function paintBoot(dark) {
  try {
    const color = JSON.parse(localStorage.getItem(boot));
    // A cached desktop tint must never flash across the OLED layout.
    if (
      color?.dark === dark &&
      color.compact === matchMedia("(width < 768px)").matches &&
      /^#[a-f0-9]{6}$/u.test(color.bg)
    )
      background(color.bg);
  } catch {
    /* malformed or unavailable cache, wait for the real theme */
  }
}

const measured = new WeakMap();

export function applyTheme(port, ink, measures) {
  const resolved = port.theme();
  if (!resolved) return;
  const bg = "#" + (resolved.background >>> 8).toString(16).padStart(6, "0");
  const fg = "#" + (resolved.foreground >>> 8).toString(16).padStart(6, "0");
  background(bg);
  try {
    localStorage.setItem(
      boot,
      JSON.stringify({ dark: resolved.dark, compact: resolved.compact, bg }),
    );
  } catch {
    /* optional cold launch cache */
  }
  const next = resolved.ui || "Geist,system-ui,sans-serif";
  const code = resolved.mono || "GeistMono,ui-monospace,SFMono-Regular,Menlo,monospace";
  const root = document.documentElement;
  // Keep the surrounding DOM (IME, editor fields, toolbar overlays and
  // portal content) on the same tokens as the shared canvas.
  const optional = (name, value) => {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  };
  // Only the generated color structure crosses the bridge. No authored
  // style text or token names are taken from the host or a stored document.
  for (const [name, packed] of Object.entries(resolved.paint)) {
    const key = "--" + name.replaceAll("_", "-");
    if (key === "--foreground" || key.startsWith("--hairline")) continue;
    root.style.setProperty(key, "#" + (packed >>> 0).toString(16).padStart(8, "0"));
  }
  root.style.setProperty("--right-panel-sheet-bg", "var(--right-panel)");
  root.style.setProperty("--backdrop", "var(--backdrop-scrim)");
  const full = resolved.width === "full",
    wide = resolved.width === "wide";
  optional("--poracode-chat-max-width", full ? "100%" : wide ? "1160px" : "");
  optional("--poracode-chat-shell-max-width", full ? "100%" : wide ? "1280px" : "");
  if (resolved.density === "comfortable") delete root.dataset.uiDensity;
  else root.dataset.uiDensity = resolved.density;
  if (resolved.wrap) root.dataset.codeWordWrap = "on";
  else delete root.dataset.codeWordWrap;
  for (const [index, name] of ["--hairline-soft", "--hairline", "--hairline-strong"].entries())
    optional(
      name,
      resolved.contrast === 100
        ? ""
        : "color-mix(in oklab, var(--foreground) " + resolved.lines[index] + "%, transparent)",
    );
  for (const name of ["--poracode-font-sans", "--font-sans"]) optional(name, resolved.ui);
  for (const name of ["--poracode-font-mono", "--font-mono"]) optional(name, resolved.mono);
  root.style.setProperty("--foreground", fg);
  root.style.setProperty("--blood-ink", fg);
  root.style.setProperty("--blood-ui", next);
  root.style.setProperty("--blood-mono", code);
  root.style.setProperty("--blood-editor-font", resolved.mono || editorFamily);
  const nextTty = resolved.terminal || "GeistMono,ui-monospace,monospace";
  if (next !== ui || code !== mono || nextTty !== tty) generation += 1;
  ui = next;
  mono = code;
  tty = nextTty;
  root.style.setProperty("--blood-terminal", tty);
  if (!ink) return false;
  void measures?.select(resolved);
  return measureFaces(port, ink, next, code);
}

// Canvas shapes adjacent letters as a pair. Glyph advances alone are wider
// than the DOM for common labels, enough to move a whole toolbar at 3x.
// Install each face once, outside the retained layout and drawing loops.
export function pairAdjustments(context, family, widths) {
  const block = 95 * 95;
  const values = new Float32Array(5 * block);
  const chars = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32));
  for (const [slot, weight] of [400, 500, 600, 700, 300].entries()) {
    context.font = weight + " 100px " + family;
    const glyphs = (slot === 4 ? 5 : slot) * 95;
    for (let first = 0; first < 95; first++) {
      const row = slot * block + first * 95;
      const prefix = chars[first];
      for (let second = 0; second < 95; second++) {
        const pair = context.measureText(prefix + chars[second]).width / 100;
        const delta = pair - widths[glyphs + first] - widths[glyphs + second];
        values[row + second] = Math.abs(delta) < 0.00001 ? 0 : delta;
      }
    }
  }
  return values;
}

export function measureFaces(port, ink, next, code) {
  const prior = measured.get(port);
  if (prior?.ui === next && prior.mono === code) return false;
  const widths = [];
  // ui.FACE_REGULAR through ui.FACE_LIGHT, with the tabular mono
  // slot sharing the resolved code family. Refresh on font changes.
  for (const [face, weight] of [400, 500, 600, 700, 400, 300].entries()) {
    ink.font = weight + " 100px " + (face === 4 ? code : next);
    for (let codePoint = 32; codePoint <= 126; codePoint++)
      widths.push(ink.measureText(String.fromCharCode(codePoint)).width / 100);
  }
  if (!port.advances(new Float32Array(widths))) return false;
  if (port.pairs && !port.pairs(pairAdjustments(ink, next, widths))) return false;
  if (port.tabular) {
    const table = [];
    for (const weight of [400, 500, 600, 700, 300]) {
      ink.font = weight + " 100px " + tabularStack(next);
      for (let n = 0; n < 10; n++) table.push(ink.measureText(String(n)).width / 100);
    }
    if (!port.tabular(new Float32Array(table))) return false;
  }
  measured.set(port, { ui: next, mono: code });
  return true;
}
