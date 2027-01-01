// uidiff invocation and failure evidence shared by the live checkers.
import { spawnSync } from "node:child_process";
import sharp from "sharp";

export function uidiffVersion() {
  const result = spawnSync("uidiff", ["--version"], { encoding: "utf8" });
  if (result.error) throw Error("uidiff is required: npm install -g @porabuild/uidiff");
  return (result.stdout + result.stderr).trim().split("\n")[0];
}

// uidiff exits 0 on a pass and 2 on findings. Anything else is a tool failure.
export function uidiffJson(args) {
  const result = spawnSync("uidiff", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error || (result.status !== 0 && result.status !== 2))
    throw Error(
      "uidiff " +
        args[0] +
        " failed: " +
        (result.error?.message ?? result.stderr.trim().slice(0, 300)),
    );
  return { ...JSON.parse(result.stdout), exit: result.status };
}

const escape = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// A thumbnail per failing capture with its first findings.
export async function contactGrid(file, cards, { limit = 24, columns = 4 } = {}) {
  const width = 420;
  const imageHeight = 320;
  const caption = 110;
  const shown = cards.slice(0, limit);
  const layers = [];
  for (const [i, card] of shown.entries()) {
    const left = (i % columns) * width;
    const top = Math.floor(i / columns) * (imageHeight + caption);
    const image = await sharp(card.file)
      .resize(width - 8, imageHeight, { fit: "contain", background: "#30303a" })
      .png()
      .toBuffer();
    layers.push({ input: image, left: left + 4, top: top + caption });
    const rows = [card.title, ...card.lines.slice(0, 4)].map(
      (line, row) =>
        '<text x="6" y="' +
        (18 + row * 21) +
        '" font-size="' +
        (row ? 12 : 15) +
        '" fill="' +
        (row ? "#ffd291" : "#a4ccff") +
        '">' +
        escape(line.slice(0, row ? 66 : 52)) +
        "</text>",
    );
    layers.push({
      input: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
          width +
          '" height="' +
          caption +
          '"><g font-family="Helvetica, sans-serif">' +
          rows.join("") +
          "</g></svg>",
      ),
      left,
      top,
    });
  }
  await sharp({
    create: {
      width: columns * width,
      height: Math.ceil(shown.length / columns) * (imageHeight + caption),
      channels: 3,
      background: "#141620",
    },
  })
    .composite(layers)
    .png()
    .toFile(file);
  return file;
}
