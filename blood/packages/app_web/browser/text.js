// ui.web v0.0.23 sends one retained run per wrapping box. Canvas fillText
// itself knows neither line breaks nor wrapping. Work inside the run's clip.
const segments = new Intl.Segmenter(undefined, { granularity: "word" });

export function paintParagraph(ink, run, x, center, scale) {
  const { text, w, h, size } = run;
  const pitch = size * (16 / 13);
  const limit = Math.max(1, Math.floor((h + 0.001) / pitch));
  if (limit === 1 || (!text.includes("\n") && ink.measureText(text).width <= w)) {
    ink.fillText(text, x, center, w);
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
    ink.fillText(value, x, Math.round((first + index * pitch) * scale) / scale, w);
  }
}
