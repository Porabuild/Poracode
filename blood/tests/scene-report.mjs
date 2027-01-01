import { readFile, writeFile, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { compareGeometry } from "./control-geometry.mjs";
import { contactSheet } from "./contact-sheet.mjs";
import { compareFill } from "./state-fill.mjs";
import { sceneBudget } from "./visual-budget.mjs";

const root = fileURLToPath(new URL("../../tmp/pr-shots/blood/", import.meta.url));
// These DOM-only hints supplement the portable accessibility tree.
export async function captureLayout(page, file) {
  const hints = await page.evaluate(() => {
    const rail = document.querySelector("aside.poracode-sidebar-aside");
    const rect = rail?.checkVisibility() ? rail.getBoundingClientRect() : null;
    const outlines = [...document.querySelectorAll("button.button--outline")].map((el) => {
      const { x, y, width: w, height: h } = el.getBoundingClientRect();
      return { x, y, w, h };
    });
    return { edge: rect?.left === 0 && rect.right > 0 ? rect.right : null, outlines };
  });
  await writeFile(file.replace(/\.png$/u, ".bounds.json"), JSON.stringify(hints));
}

// A fixed sidebar has no accessible split handle. Locate its painted
// boundary independently on each frame using persistent vertical edges.
// Sample 32 scan lines so controls and text cannot define a pane boundary.
export async function sidebarBounds(file, tree, dpr) {
  const hide = tree.find((c) => c.label === "Hide sidebar");
  if (!hide) return;
  const { data, info } = await sharp(file)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const start = Math.ceil((hide.x + hide.w) * dpr);
  for (let x = Math.max(1, start); x < info.width / 2; x++) {
    let votes = 0;
    for (let i = 0; i < 32; i++) {
      const offset = 3 * (Math.floor(((i + 0.5) * info.height) / 32) * info.width + x);
      if (Math.max(...[0, 1, 2].map((c) => Math.abs(data[offset + c] - data[offset + c - 3]))) >= 1)
        votes++;
    }
    if (votes < 24) continue;
    const edge = x / dpr;
    for (const c of tree) {
      if (c.x + c.w <= edge) c.container = { x: 0, y: 0, w: edge, h: info.height / dpr };
    }
    return edge;
  }
}

export async function sceneReport(files, dir, dpr, summary, status) {
  const trees = await Promise.all(
    files.map(async (file) => JSON.parse(await readFile(file.replace(/\.png$/u, ".json"), "utf8"))),
  );
  const { width, height } = await sharp(files[1]).metadata();
  const key = relative(root, dir).split(sep).join("/");
  if (/^mcp-editor-(narrow|scope)\//u.test(key)) {
    const footer = JSON.parse(await readFile(join(dir, "../footer.json"), "utf8"));
    for (const action of footer)
      if (!trees[0].some((c) => c.role === action.role && c.label === action.label))
        trees[0].push(action);
  }
  const hints = JSON.parse(
    await readFile(files[0].replace(/\.png$/u, ".bounds.json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "null";
      throw error;
    }),
  );
  for (const c of trees[0]) {
    if (
      c.role === "button" &&
      hints?.outlines.some((box) =>
        ["x", "y", "w", "h"].every((k) => Math.abs(box[k] - c[k]) < 0.5),
      )
    )
      c.variant = "outline";
  }
  const edges = [];
  for (const [i, tree] of trees.entries()) edges.push(await sidebarBounds(files[i], tree, dpr));
  if (!edges.every(Boolean)) {
    // When material and content are identical, measure offsets from the
    // reference DOM boundary instead of guessing a pane width from padding.
    for (const [i, tree] of trees.entries())
      for (const c of tree) {
        if (!hints?.edge) delete c.container;
        else if (c.x + c.w <= hints.edge && !edges[i])
          c.container = { x: 0, y: 0, w: hints.edge, h: height / dpr };
      }
  }
  const geometry = compareGeometry(...trees, { width: width / dpr, height: height / dpr });
  const result = { geometry, status: Math.max(status, geometry.status) };
  if (!key.startsWith("../")) {
    const notes = [
      "Foreground IoU " +
        summary.fg_iou.toFixed(4) +
        "   ·   " +
        geometry.missing +
        " missing   ·   " +
        geometry.extra +
        " extra   ·   " +
        geometry.clipped +
        " clipped   ·   max drift " +
        geometry.maxDrift.toFixed(1) +
        " px",
    ];
    if (key.split("/")[0].endsWith("-hover")) {
      const hover = JSON.parse(await readFile(join(dir, "../hover.json"), "utf8"));
      if (hover.targets.every(Boolean)) {
        const fill = await compareFill(files, hover.targets, dpr);
        result.fill = fill;
        notes.push(
          hover.label +
            " hover   " +
            fill.ref +
            " → " +
            fill.after +
            "   OKLab ΔE " +
            fill.oklab_de.toFixed(3),
        );
        result.status = Math.max(result.status, fill.status);
      } else {
        result.status = 2;
        notes.push("Missing hover target " + hover.label);
      }
    }
    const metrics = {
      min_iou: summary.fg_iou,
      max_missing_controls: geometry.missing,
      max_geometry_drift_px: geometry.maxDrift,
      max_clipped_controls: geometry.clipped,
      max_hover_oklab_de: result.fill?.oklab_de ?? 0,
    };
    result.budget = await sceneBudget(
      key,
      metrics,
      process.env.PORACODE_UPDATE_VISUAL_BUDGET === "1" &&
        (!key.includes("-hover/") || Boolean(result.fill)),
    );
    if (result.budget.failures.length) result.status = 2;
    const sheet = join(root, "sheets", key.replaceAll("/", "-") + ".png");
    if (result.status)
      await contactSheet(
        sheet,
        [...files, join(dir, "strict-ui/boxes.png")],
        key,
        geometry.findings,
        [...notes, ...result.budget.failures],
        key.includes("pwa") ? "React PWA" : "Electron",
      );
    else await rm(sheet, { force: true });
    console.log("Visual", key, notes.join(" "), result.budget.failures.join(", "));
  }
  await writeFile(join(dir, "geometry.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}
