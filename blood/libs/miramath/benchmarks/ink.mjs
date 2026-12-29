import assert from "node:assert/strict";
import { PNG } from "pngjs";

// Compare the four edges of the actual rasterized ink, relative to a
// common baseline. Rendering in small groups bounds the browser surface.
function box(image, x0, y0, width, height) {
  let left = width,
    right = -1,
    top = height,
    bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = image.data[((y + y0) * image.width + x + x0) * 4 + 3];
      if (alpha < 32) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  assert.ok(right >= left && bottom >= top, "empty raster");
  assert.ok(left > 0 && right < width - 1 && top > 0 && bottom < height - 1, "clipped raster");
  return [left, right, top, bottom];
}

async function renderGrid({ cases, size, pad, width, height }) {
  const fonts = [
    "Main",
    "Math",
    "AMS",
    "Caligraphic",
    "Main",
    "Main",
    "Fraktur",
    "SansSerif",
    "Typewriter",
    "Size1",
    "Size2",
    "Size3",
    "Size4",
    "Math",
    "Script",
    "Main",
  ];
  document.body.replaceChildren();
  for (const row of cases) {
    const node = document.createElement("section");
    node.style.width = width * 2 + "px";
    node.style.height = height + "px";
    const ref = document.createElement("div");
    ref.className = "source";
    ref.innerHTML = row.html;
    ref.style.left = pad + "px";
    ref.style.top = "0";
    node.append(ref);
    document.body.append(node);
  }
  await document.fonts.ready;
  for (const [i, row] of cases.entries()) {
    const node = document.body.children[i];
    const ref = node.firstElementChild;
    const strut = ref.querySelector(".katex-strut");
    const baseline =
      strut.getBoundingClientRect().bottom -
      ref.getBoundingClientRect().top +
      (parseFloat(getComputedStyle(strut).verticalAlign) || 0);
    ref.style.top = pad + size * row.ascent - baseline + "px";
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.style.left = width + "px";
    canvas.style.top = "0";
    node.append(canvas);
    const ctx = canvas.getContext("2d");
    ctx.translate(pad, pad);
    ctx.textBaseline = "alphabetic";
    for (const c of row.commands) {
      ctx.fillStyle = ctx.strokeStyle = c.color
        ? "#" + c.color.toString(16).padStart(8, "0")
        : "#000";
      if (c.kind === 1) {
        const italic = [1, 5, 13, 15].includes(c.face) ? "italic " : "";
        const bold = [4, 13, 15].includes(c.face) ? "bold " : "";
        ctx.font = italic + bold + c.em * size + "px KaTeX_" + fonts[c.face];
        ctx.fillText(String.fromCodePoint(c.code), c.x * size, c.y * size);
      } else if (c.kind === 2) {
        ctx.fillRect(c.x * size, c.y * size, c.w * size, c.h * size);
      } else {
        ctx.beginPath();
        ctx.lineWidth = c.em * size;
        ctx.moveTo(c.x * size, c.y * size);
        if (c.kind === 3) ctx.lineTo(c.w * size, c.h * size);
        else
          ctx.bezierCurveTo(c.u * size, c.v * size, c.s * size, c.t * size, c.w * size, c.h * size);
        ctx.stroke();
      }
    }
  }
}

export async function compareInk(page, refs, results) {
  const size = 40;
  const pad = 40;
  const width = Math.ceil(Math.max(...results.map((r) => r.width)) * size) + 2 * pad;
  const height = Math.ceil(Math.max(...results.map((r) => r.ascent + r.descent)) * size) + 2 * pad;
  const errors = [];
  await page.setViewportSize({ width: width * 2, height: height * 12 });
  await page.addStyleTag({
    content:
      "html,body{margin:0;padding:0;background:transparent}section{position:relative;overflow:hidden}" +
      ".source,canvas{position:absolute;white-space:nowrap}.katex{font-size:40px!important}",
  });
  for (let i = 0; i < results.length; i += 12) {
    const cases = results.slice(i, i + 12).map((r, j) => ({
      html: refs[i + j].html,
      commands: r.commands,
      ascent: r.ascent,
    }));
    await page.evaluate(renderGrid, { cases, size, pad, width, height });
    const image = PNG.sync.read(
      await page.screenshot({
        omitBackground: true,
        clip: { x: 0, y: 0, width: width * 2, height: cases.length * height },
      }),
    );
    for (let j = 0; j < cases.length; j++) {
      const ref = box(image, 0, j * height, width, height);
      const blood = box(image, width, j * height, width, height);
      const edge = Math.max(...ref.map((v, k) => Math.abs(v - blood[k]))) / size;
      errors.push({ edge, tex: refs[i + j].tex, display: refs[i + j].displayMode, ref, blood });
    }
  }
  errors.sort((a, b) => a.edge - b.edge);
  const median = errors[Math.floor(errors.length / 2)].edge;
  const p95 = errors[Math.floor(errors.length * 0.95)].edge;
  const max = errors.at(-1).edge;
  if (process.env.DETAIL) console.log(JSON.stringify({ ink: errors.slice(-20) }));
  console.log(JSON.stringify({ rasters: errors.length, median, p95, max }));
  assert.ok(median <= 0.025 && p95 <= 0.1 && max <= 0.35, "raster edges in em");
}
