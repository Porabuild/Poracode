import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
// UPSTREAM(uidiff/circular-rim): Inspect each axis of a round button independently of its exterior shadow.
export async function inspectRims(folder, key, dpr) {
  const tree = JSON.parse(await readFile(join(folder, key + ".json"), "utf8"));
  const image = await sharp(join(folder, key + ".png"))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const sample = (x, y) => {
    const at = (Math.floor(y * dpr) * image.info.width + Math.floor(x * dpr)) * image.info.channels;
    return Array.from(image.data.subarray(at, at + 3));
  };
  return ["Filter threads", "Search", "More"].map((name) => {
    const button = tree.find((c) => c.role === "button" && c.label === name);
    if (!button || button.w !== button.h || button.w < 24) throw Error("No circle for " + name);
    const x = button.x + button.w / 2,
      y = button.y + button.h / 2;
    const ring = (inset) =>
      [
        [0, -1],
        [1, 0],
        [0, 1],
        [-1, 0],
      ].map(([u, v]) => {
        const radius = button.w / 2 - inset;
        const area = [-1, 0, 1].map((offset) =>
          sample(x + u * radius + (offset * v) / dpr, y + v * radius + (offset * u) / dpr),
        );
        return area[0].map(
          (_, channel) => area.map((rgb) => rgb[channel]).sort((a, b) => a - b)[1],
        );
      });
    return { name, rim: ring(0.5), surface: ring(3) };
  });
}

// The normal full-frame color gate remains mandatory even if all axis
// samples agree. Keep the samples to locate a genuinely missing rim.
export async function inspectMobileChrome(job) {
  const reference = await inspectRims(job.dir, "reference", job.dpr);
  const candidate = await inspectRims(job.dir, "blood", job.dpr);
  let largest = 0;
  for (const [index, control] of reference.entries()) {
    if (candidate[index].name !== control.name) throw Error("Different circle owners");
    for (const key of ["rim", "surface"]) {
      for (const [side, rgb] of control[key].entries()) {
        for (const [channel, value] of rgb.entries()) {
          largest = Math.max(largest, Math.abs(value - candidate[index][key][side][channel]));
        }
      }
    }
  }
  return { reference, candidate, largest };
}
