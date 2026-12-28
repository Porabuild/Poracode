// ui.web v0.0.25 sends one retained run per wrapping box. Canvas fillText
// itself knows neither line breaks nor wrapping. Work inside the run's clip.
const segments = new Intl.Segmenter(undefined, { granularity: "word" });

const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// UPSTREAM(bloodheroui/paragraph-layout): paintLine and paintParagraph segment words and graphemes and elide overflow.
function paintLine(ink, value, x, y, width) {
  const advance = ink.measureText(value).width;
  if (advance <= width) {
    ink.fillText(value, x, y);
    return;
  }
  // The renderer shapes complete words. Preserve short labels when
  // kerning or a fallback face makes the final glyph slightly overhang.
  if (value.length < 64 && advance - width <= Math.min(width * 0.18, 7)) {
    ink.fillText(value, x, y, width);
    return;
  }
  // Truncate at a whole grapheme. Canvas' optional maxWidth compresses
  // glyphs horizontally and can render a long error as an unreadable mark.
  const text = clusters.segment(value);
  let lo = 0,
    hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = text.containing(mid - 1)?.index ?? 0;
    if (ink.measureText(value.slice(0, end) + "…").width <= width) lo = mid;
    else hi = mid - 1;
  }
  const end = lo ? text.containing(lo - 1).index : 0;
  ink.fillText(value.slice(0, end) + "…", x, y);
}

export function paintParagraph(ink, run, x, center, scale) {
  const { text, w, h, size } = run;
  // UPSTREAM(blood/web-tracking): measure, wrap and draw with the same signed CSS tracking inside paintRun's saved context.
  if (Number.isFinite(run.letterSpacing) && run.letterSpacing !== 0)
    ink.letterSpacing = run.letterSpacing + "px";
  const pitch = size * (16 / 13);
  const limit = Math.max(1, Math.floor((h + 0.001) / pitch));
  // HeroUI labels marked trimCap occupy one baseline even when their
  // hit region is tall. Other centered and RTL runs may use every line.
  if (limit === 1 || (!text.includes("\n") && (run.trimCap || ink.measureText(text).width <= w))) {
    paintLine(ink, text, x, center, w);
    return;
  }
  const lines = [];
  let line = "";
  for (const { segment } of segments.segment(text)) {
    if (
      lines.length < limit - 1 &&
      (segment === "\n" || (line && ink.measureText(line + segment).width > w))
    ) {
      lines.push(line.trimEnd());
      line = segment.trimStart();
    } else {
      line += segment;
    }
  }
  lines.push(line);
  const first = center - ((lines.length - 1) * pitch) / 2;
  for (const [index, value] of lines.entries()) {
    paintLine(ink, value, x, Math.round((first + index * pitch) * scale) / scale, w);
  }
}
