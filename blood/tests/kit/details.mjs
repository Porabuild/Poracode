// Expose the high-resolution details that become hard to see in a full
// 3-column review. Coordinates are CSS pixels. No resizing of live captures
// or comparison inputs, and no use of these sheets as protocol fixtures.
import { join } from "node:path";
import sharp from "sharp";

const pairs = ["reference.png", "before.png", "blood.png"];
export async function publishChromeSheets(job) {
  if (job.variant !== "main" || job.scene !== "kit-chrome") return [];
  const { dir, width, height, dpr, theme, backend, surface } = job;
  const phone = surface === "mobile-pwa";
  const desktop = surface === "electron";
  if ((phone && width !== 390) || (!phone && width !== 1280) || height < (phone ? 844 : 800))
    return [];
  const source = desktop ? "Electron" : phone ? "React PWA mobile" : "React PWA desktop";
  const name = desktop ? "Blood Desktop" : "Blood Wasm";
  const titles = [source, name + " before", name + " after"];
  const areas = phone
    ? [
        ["Header and rows", 0, 0, 390, 328, 1],
        ["Floating controls", 0, 670, 390, 174, 2],
      ]
    : [
        ["Sidebar", 0, 0, 398, 246, 2],
        ["Navigation", 0, 550, 398, 250, 2],
        ["Center", 398, 0, 402, 246, 2],
        ["Right panel", 800, 0, 480, 246, 2],
        ["Split", 800, 326, 480, 246, 2],
      ];
  const list = [];
  for (const [label, x, y, w, h, zoom] of areas) {
    const pw = w * dpr * zoom,
      ph = h * dpr * zoom;
    const contents = [];
    for (const [index, file] of pairs.entries()) {
      const left = index * (pw + 16);
      const detail = [label, theme, backend, dpr + "× capture", zoom > 1 ? zoom + "× zoom" : ""]
        .filter(Boolean)
        .join(" · ");
      const title = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
          pw +
          '" height="120"><g font-family="Helvetica, sans-serif"><text fill="#fff" x="30" y="52" font-weight="bold" font-size="32">' +
          titles[index] +
          '</text><text x="30" y="94" fill="#ddd" font-size="26">' +
          detail +
          "</text></g></svg>",
      );
      const crop = sharp(join(dir, file)).extract({
        left: x * dpr,
        top: y * dpr,
        width: w * dpr,
        height: h * dpr,
      });
      if (zoom > 1) crop.resize({ width: pw, kernel: "nearest" });
      contents.push(
        { input: title, left, top: 0 },
        { input: await crop.png().toBuffer(), left, top: 120 },
      );
    }
    const file = label.toLowerCase().replaceAll(" ", "-") + ".png";
    await sharp({
      create: { width: pw * 3 + 32, height: ph + 120, channels: 3, background: "#15151c" },
    })
      .composite(contents)
      .png()
      .toFile(join(dir, file));
    list.push({ file, label });
  }
  return list;
}
