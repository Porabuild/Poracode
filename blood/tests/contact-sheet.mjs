import sharp from "sharp";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { describeFinding } from "./control-geometry.mjs";

import { describeTypographyFinding } from "./control-typography.mjs";

export function describeControlColor(f) {
  return `${f.kind} ${JSON.stringify(f.name)} Blood=${f.after_hex} vs reference=${f.ref_hex} OKLab ΔE ${f.oklab_de.toFixed(2)}`;
}

const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export async function contactSheet(
  file,
  images,
  title,
  findings,
  notes = [],
  reference = "Electron",
  chromeScale = 0,
  diagnostics = [],
) {
  const width = 660;
  const { width: w, height: h } = await sharp(images[0]).metadata();
  const height = Math.round((width * h) / w);
  const top = [];
  for (const kind of ["clipped", "missing", "extra", "ambiguous", "box", "gap", "inset"]) {
    const group = findings.filter((f) => f.kind === kind);
    if (!group.length) continue;
    if (kind === "clipped") top.push(...group.slice(0, 2).map(describeFinding));
    else if (kind === "missing" || kind === "extra") {
      const names = group.map((f) => f.control).filter((name) => !name.endsWith('""'));
      top.push(kind + " " + (names.length ? names.slice(0, 5).join(", ") : group[0].control));
    } else top.push(describeFinding(group[0]));
  }
  // Reserve one line per new channel even when geometry exhausts the sheet.
  const callouts = new Map();
  for (const f of diagnostics) {
    if (!callouts.has(f.kind))
      callouts.set(
        f.kind,
        f.kind.startsWith("CONTROL_") ? describeControlColor(f) : describeTypographyFinding(f),
      );
  }
  const rows = [...notes, ...top].slice(0, 10).concat([...callouts.values()]);
  const labels = [reference, "Blood", "uidiff · strict-ui"];
  const text = (x, y, s, color = "#f7f7ff", size = 21) =>
    '<text x="' +
    x +
    '" y="' +
    y +
    '" font-size="' +
    size +
    '" fill="' +
    color +
    '">' +
    escape(s.slice(0, 146)) +
    "</text>";
  const zoom = chromeScale ? 100 : 0;
  const total = height + zoom + 120 + rows.length * 30;
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="2020" height="' +
      total +
      '"><rect width="100%" height="100%" fill="#141620"/><g font-family="Helvetica, sans-serif">' +
      text(14, 32, title, "#a4ccff", 25) +
      labels.map((s, i) => text(14 + i * 670, 69, s)).join("") +
      rows
        .map((s, i) =>
          text(14, height + zoom + 116 + i * 30, s, i < notes.length ? "#ffd291" : "#f5f6ff"),
        )
        .join("") +
      "</g></svg>",
  );
  await mkdir(dirname(file), { recursive: true });
  const layer = async (image, i, detail = false) => {
    const source = sharp(image);
    if (detail)
      source.extract({ left: 0, top: 0, width: 380 * chromeScale, height: 52 * chromeScale });
    const { data, info } = await source
      .resize(width, detail ? null : height, { fit: "contain" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      input: data,
      raw: { width: info.width, height: info.height, channels: info.channels },
      top: detail ? 82 : 82 + zoom,
      left: 10 + i * 670,
    };
  };
  const layers = await Promise.all([
    ...images.map((image, i) => layer(image, i)),
    ...(chromeScale ? images.slice(0, 2).map((image, i) => layer(image, i, true)) : []),
  ]);
  await sharp(svg).composite(layers).png().toFile(file);
}
