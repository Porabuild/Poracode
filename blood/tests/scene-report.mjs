import { readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { compareGeometry } from "./control-geometry.mjs";
import { describeTypographyFinding, inspectTypography } from "./control-typography.mjs";
import { contactSheet } from "./contact-sheet.mjs";
import { compareFill } from "./state-fill.mjs";
import { sceneBudget } from "./visual-budget.mjs";

const root = fileURLToPath(new URL("../../tmp/pr-shots/blood/", import.meta.url));
// These DOM-only hints supplement the portable accessibility tree.
export async function captureLayout(page) {
  return page.evaluate(() => {
    const rail = document.querySelector("aside.poracode-sidebar-aside");
    const rect = rail?.checkVisibility() ? rail.getBoundingClientRect() : null;
    const outlines = [...document.querySelectorAll("button.button--outline")].map((el) => {
      const { x, y, width: w, height: h } = el.getBoundingClientRect();
      return { x, y, w, h };
    });
    return { edge: rect?.left === 0 && rect.right > 0 ? rect.right : null, outlines };
  });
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
      if (data.readUIntBE(offset, 3) !== data.readUIntBE(offset - 3, 3)) votes++;
    }
    if (votes < 24) continue;
    const edge = x / dpr;
    for (const c of tree) {
      if (c.x + c.w <= edge) c.container = { x: 0, y: 0, w: edge, h: info.height / dpr };
    }
    return edge;
  }
}

export function sceneOptions(
  scene,
  theme,
  { width, height },
  surface = "electron-native",
  referenceLabel = "Electron",
) {
  return {
    budgetKey: [scene, theme, width + "x" + height, surface].join("/"),
    referenceLabel,
    updateBudget: process.env.PORACODE_UPDATE_VISUAL_BUDGET === "1",
  };
}

const describeControlColor = (f) =>
  `${f.kind} ${JSON.stringify(f.name)} Blood=${f.after_hex} vs reference=${f.ref_hex} OKLab ΔE ${f.oklab_de.toFixed(2)}`;

export async function sceneReport(files, dir, dpr, summary, status, options = {}) {
  const {
    budgetKey: key,
    colors,
    requireTypography = false,
    referenceLabel,
    updateBudget = false,
    hints,
    hover,
    extraRefControls = [],
  } = options;
  const [trees, typography, { width, height }] = await Promise.all([
    Promise.all(
      files.map(async (file) =>
        JSON.parse(await readFile(file.replace(/\.png$/u, ".json"), "utf8")),
      ),
    ),
    inspectTypography(files, !!(key || requireTypography)),
    sharp(files[1]).metadata(),
  ]);
  for (const action of extraRefControls)
    if (!trees[0].some((c) => c.role === action.role && c.label === action.label))
      trees[0].push(action);
  for (const c of trees[0]) {
    if (
      c.role === "button" &&
      hints?.outlines?.some((box) =>
        ["x", "y", "w", "h"].every((k) => Math.abs(box[k] - c[k]) < 0.5),
      )
    )
      c.variant = "outline";
  }
  // An inert sidebar can still have DOM bounds behind a modal. Only
  // attribute controls to the rail when both trees expose it.
  if (trees.every((tree) => tree.some((c) => c.label === "Hide sidebar"))) {
    const edges = await Promise.all(trees.map((tree, i) => sidebarBounds(files[i], tree, dpr)));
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
  }
  const geometry = compareGeometry(...trees, { width: width / dpr, height: height / dpr });
  const controlColors = colors.tokens.control_findings;
  const result = {
    geometry,
    typography,
    controlColors,
    status: Math.max(
      status,
      geometry.status,
      typography?.status ?? 0,
      controlColors.length ? 2 : 0,
    ),
  };
  // The sheet shows the first finding of each kind; the log carries all.
  const callouts = new Map();
  for (const [findings, describe] of [
    [typography?.findings ?? [], describeTypographyFinding],
    [controlColors, describeControlColor],
  ])
    for (const f of findings) {
      const line = describe(f);
      console.log(key ?? dir, line);
      if (!callouts.has(f.kind)) callouts.set(f.kind, line);
    }
  const notes = [];
  if (hover) {
    if (hover.targets.every(Boolean)) {
      const fill = await compareFill(files, hover.targets, dpr);
      result.fill = fill;
      if (fill.status && fill.reason) notes.push(fill.reason);
      else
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
  if (key) {
    notes.unshift(
      `Foreground IoU ${summary.fg_iou.toFixed(4)}   ·   ${geometry.missing} missing   ·   ${geometry.extra} extra   ·   ${geometry.ambiguous} ambiguous   ·   ${geometry.clipped} clipped   ·   max drift ${geometry.maxDrift.toFixed(1)} px`,
    );
    const metrics = {
      min_iou: summary.fg_iou,
      max_typography_findings: typography.findings.length,
      max_control_border_drifts: colors.counts.CONTROL_BORDER_DRIFT,
      max_control_bg_drifts: colors.counts.CONTROL_BG_DRIFT,
      max_control_fg_drifts: colors.counts.CONTROL_FG_DRIFT,
      max_missing_controls: geometry.missing,
      max_geometry_drift_px: geometry.maxDrift,
      max_clipped_controls: geometry.clipped,
      max_hover_oklab_de: result.fill?.oklab_de ?? 0,
    };
    result.budget = await sceneBudget(key, metrics, {
      clean: result.status === 0,
      update: updateBudget && (!hover || Number.isFinite(result.fill?.oklab_de)),
    });
    if (result.budget.failures.length) result.status = 2;
    const sheet = join(root, "sheets", key.replaceAll("/", "-") + ".png");
    if (result.status)
      await contactSheet(
        sheet,
        [...files, join(dir, "strict-ui/boxes.png")],
        key,
        geometry.findings,
        [...notes, ...result.budget.failures],
        referenceLabel,
        0,
        [...callouts.values()],
      );
    else await rm(sheet, { force: true });
    console.log("Visual", key, notes.join(" "), result.budget.failures.join(", "));
  }
  await writeFile(join(dir, "geometry.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}
