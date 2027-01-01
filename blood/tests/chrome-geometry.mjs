import assert from "node:assert/strict";
import sharp from "sharp";

// Measure visible ink in device pixels. Offscreen control trees do not
// include the OS buttons and cannot establish the position of live chrome.
export async function windowGeometry(file, bounds, theme, collapsed) {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const scale = info.width / bounds.Width;
  assert.equal(info.height, bounds.Height * scale);
  assert.ok([1, 2, 3].includes(scale));
  const rgb = (x, y) => {
    const i = 3 * (y * info.width + x);
    return [data[i], data[i + 1], data[i + 2]];
  };
  const lights = [[], [], []];
  for (let y = 2 * scale; y < 38 * scale; y++)
    for (let x = 3 * scale; x < 80 * scale; x++) {
      const [r, g, b] = rgb(x, y);
      if (r > 195 && g < 145 && b < 145) lights[0].push([x, y]);
      if (r > 195 && g >= 145 && g < 230 && b < 110) lights[1].push([x, y]);
      if (g > 140 && g - r > 55 && g - b > 40) lights[2].push([x, y]);
    }
  const rect = (points) => {
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    const x = Math.min(...xs),
      y = Math.min(...ys);
    return {
      x: x / scale,
      y: y / scale,
      w: (Math.max(...xs) + 1 - x) / scale,
      h: (Math.max(...ys) + 1 - y) / scale,
    };
  };
  const controls = lights.map((samples, i) => {
    // The amber rim also contains a few red pixels in light mode. Bound
    // each disc around its median column, away from the adjacent button.
    const xs = samples.map((p) => p[0]).sort((a, b) => a - b);
    const median = xs[Math.floor(xs.length / 2)];
    const points = samples.filter(([x]) => Math.abs(x - median) <= 9 * scale);
    assert.ok(
      points.length >= 40 * scale * scale,
      "Missing active " + ["red", "yellow", "green"][i] + " traffic light",
    );
    const c = rect(points);
    assert.ok(c.w >= 8 && c.w <= 16 && c.h >= 8 && c.h <= 16, "Ambiguous traffic light");
    return { ...c, role: "button", label: ["Close", "Minimize", "Zoom"][i] };
  });
  // The colored interior can stop a device pixel before the dark rim.
  // macOS draws circular controls of equal diameter, including that rim.
  const diameter = Math.max(...controls.flatMap((c) => [c.w, c.h]));
  for (const c of controls) {
    c.x -= (diameter - c.w) / 2;
    c.y -= (diameter - c.h) / 2;
    c.w = c.h = diameter;
  }
  const center = (c) => c.y + c.h / 2;
  const cy = controls.reduce((s, c) => s + center(c), 0) / 3;
  assert.ok(
    controls.every(
      (c, i) =>
        Math.abs(center(c) - cy) <= 1 && (!i || controls[i - 1].x + controls[i - 1].w < c.x),
    ),
  );
  const edge = controls[2].x + controls[2].w;
  const bright = theme === "light";
  const background = rgb(100 * scale, 3 * scale);
  assert.equal(background[1] > 125, bright, "Wrong window theme");
  const columns = [];
  for (let x = Math.round(edge * scale); x < 360 * scale; x++) {
    const column = [];
    for (let y = 4 * scale; y < 34 * scale; y++) {
      const pixel = rgb(x, y);
      const contrast = (pixel[1] - background[1]) * (bright ? -1 : 1);
      if (contrast > 55) column.push([x, y]);
    }
    if (column.length >= scale && column.length < 25 * scale) columns.push(column);
  }
  assert.ok(columns.length, "No visible content header beside traffic lights");
  const first = columns[0][0][0];
  const header = rect(columns.filter((group) => group[0][0] < first + 22 * scale).flat());
  assert.ok(header.h >= 6, "Unmeasurable header control");
  return {
    scale,
    controls: [
      ...controls,
      { ...header, role: "button", label: collapsed ? "Content header" : "Sidebar header" },
    ],
    edge,
    cy,
    gap: header.x - edge,
    offset: center(header) - cy,
    inkColumns: columns.length,
  };
}

export function chromeDelta(ref, after) {
  const dx = after.gap - ref.gap,
    dy = after.offset - ref.offset;
  return { dx, dy, status: Math.abs(dx) > 2 || Math.abs(dy) > 1 || after.gap <= 0 ? 2 : 0 };
}
