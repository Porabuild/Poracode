// FontFaceSet names are CSS strings already escaped by the portable catalog.
// Load both variants independently so a missing family never blocks fallback.
export async function loadTerminalFaces(fonts, quoted, size) {
  if (typeof fonts?.load !== "function") return;
  const families = quoted ? [quoted, '"Geist Mono"'] : ['"Geist Mono"'];
  await Promise.allSettled(
    families.flatMap((name) =>
      ["", "700 "].map((weight) =>
        Promise.resolve().then(() => fonts.load(weight + size + "px " + name)),
      ),
    ),
  );
}

// Keep leading whitespace out of the font setter, including on strict
// OffscreenCanvas implementations. Leave browser prototypes alone.
export function setCanvasFont(ink, value) {
  ink.font = value.trimStart();
}

function advance(ink, stack, size) {
  const prior = ink.font;
  try {
    setCanvasFont(ink, size + "px monospace");
    setCanvasFont(ink, size + "px " + stack);
    const value = ink.measureText("MMMMMMMMMM").width / 10;
    return Number.isFinite(value) && value > 0 ? value : size * 0.6;
  } finally {
    ink.font = prior;
  }
}

// A completion can only change the surface for which it was requested.
// There is no shell input, host request or storage in this path.
export function terminalMetrics(ink, fonts, deliver) {
  let serial = 0,
    pending,
    last,
    closed = false;
  async function measure(spec) {
    const turn = ++serial;
    const {
      terminal: stack,
      terminalFamily,
      terminalAgentSize: agent,
      terminalPanelSize: panel,
    } = spec;
    await Promise.all(
      [...new Set([agent, panel])].map((size) => loadTerminalFaces(fonts, terminalFamily, size)),
    );
    if (closed || turn !== serial) return;
    const agentWidth = advance(ink, stack, agent);
    const panelWidth = agent === panel ? agentWidth : advance(ink, stack, panel);
    deliver(agent, panel, agentWidth, panelWidth);
  }
  return {
    select(spec, force = false) {
      if (closed || !ink || !spec?.terminal) return;
      if (
        !force &&
        last?.terminal === spec.terminal &&
        last.terminalAgentSize === spec.terminalAgentSize &&
        last.terminalPanelSize === spec.terminalPanelSize
      )
        return pending;
      last = spec;
      pending = measure(spec);
      return pending;
    },
    close() {
      closed = true;
      serial++;
      last = undefined;
    },
  };
}
