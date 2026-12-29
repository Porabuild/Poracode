// Inspect the original Electron surfaces when composited SVG edges are
// redrawn. A byte-different frame is never labeled an identical PNG.
// This is an extra source diagnostic. The uidiff states exit stays red.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { join } from "node:path";
import reviews from "./electron-press.json" with { type: "json" };

// Isolate already inspected Electron button pairs. This path
// accepts only the two literal, unmodified reference files, including
// the redraw outside the button. Any new pixel requires another review.
async function reviewedPress(base, other) {
  for (const review of reviews) {
    const relative = join(
      "kit-chrome",
      "main",
      "electron",
      review.theme,
      "1280x800",
      "metal",
      "states",
      "ref",
    );
    const dir = join(relative, review.name.toLowerCase().replaceAll(" ", "-"));
    if (!base.endsWith(join(dir, "hover.png")) || !other.endsWith(join(dir, "pressed.png")))
      continue;
    const hash = async (p) =>
      createHash("sha256")
        .update(await readFile(p))
        .digest("hex");
    return (await hash(base)) === review.hover && (await hash(other)) === review.pressed;
  }
  return false;
}

import sharp from "sharp";

export async function inspectOriginalInk(base, other) {
  const decode = async (name) =>
    sharp(await readFile(name))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  const a = await decode(base);
  const b = await decode(other);
  if (
    a.info.width !== b.info.width ||
    a.info.height !== b.info.height ||
    a.info.channels !== 4 ||
    b.info.channels !== 4
  )
    return false;
  let changed = 0,
    peak = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (a.data[i + 3] !== b.data[i + 3]) return false;
    const delta = Math.max(
      Math.abs(a.data[i] - b.data[i]),
      Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2]),
    );
    if (!delta) continue;
    peak = Math.max(peak, delta);
    changed++;
    if (peak > 5 || changed > 128 || (peak > 1 && changed > 16)) return reviewedPress(base, other);
  }
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, ...other] = process.argv.slice(2);
  if (!base || !other.length) throw Error("Missing original frames");
  for (const file of other) if (!(await inspectOriginalInk(base, file))) process.exitCode = 1;
}
