// Real pointer and keyboard input. Geometry is read from the owner being
// exercised. Hover, press and Tab never come from forced preview props.
import { strict as assert } from "node:assert";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { native, mount, kitPage } from "./capture.mjs";
import { inspectStates, inspectInsetFocus } from "../ui-diff.mjs";

const names = [
  "rest",
  "hover",
  "pressed",
  "focus",
  "click-after",
  "disabled-rest",
  "disabled-hover",
];
import registry from "./registry.json" with { type: "json" };

function controlDir(job, which, name) {
  return join(job.dir, "states", which, name.toLowerCase().replaceAll(" ", "-"));
}

async function targetsFor(job, which) {
  const labels = registry[job.scene][job.variant];
  if (!labels.length) return [];
  const path = which === "ref" ? job.ref : job.after;
  const tree = JSON.parse(await readFile(path.replace(/\.png$/u, ".json"), "utf8"));
  const list = [];
  for (const [index, name] of labels.entries()) {
    const matches = tree.filter((c) => c.label === name);
    assert.equal(matches.length, 1, which + " must have one " + name + " control");
    const { x, y, w, h } = matches[0];
    const rect = [
      Math.floor(x * job.dpr),
      Math.floor(y * job.dpr),
      Math.ceil((x + w) * job.dpr) - Math.floor(x * job.dpr),
      Math.ceil((y + h) * job.dpr) - Math.floor(y * job.dpr),
    ];
    const dir = controlDir(job, which, name);
    await mkdir(dir, { recursive: true });
    const files = Object.fromEntries(names.map((k) => [k, join(dir, k + ".png")]));
    list.push({ which, dir, files, name, index, x: x + w / 2, y: y + h / 2, rect });
  }
  return list;
}

async function evaluate(job, rows) {
  if (!rows.length) return [];
  const scores = [];
  for (const row of rows) {
    const base = await inspectStates(row.files, row.dir, job.dpr, row.rect);
    // UPSTREAM(uidiff/inset-focus): evaluate checks the inner perimeter of controls expected to return to rest.
    const inset =
      job.scene === "kit-buttons"
        ? await inspectInsetFocus(row.files, row.dir, job.dpr, row.rect)
        : null;
    const status = Math.max(base.status, inset?.status ?? 0);
    const { summary } = base;
    const failed = summary.checks.filter((c) => c.status === "FAIL").map((c) => c.check);
    if (inset?.status) failed.push("INSET_MOUSE_FOCUS_RING_LEAK");
    // Keep a failing original visible without requiring Blood to duplicate
    // an invisible press. This is diagnostic only and never exempts a
    // candidate or a reference geometry, color or focus failure.
    let referenceIssue = null;
    if (
      row.which === "ref" &&
      job.scene === "kit-buttons" &&
      row.name === "Commit options" &&
      failed.length === 1 &&
      failed[0] === "PRESS_DISTINCT_FROM_HOVER" &&
      (await readFile(row.files.hover)).equals(await readFile(row.files.pressed))
    ) {
      referenceIssue = "grouped-trigger-identical-press";
    }
    if (status !== 0)
      console.log(
        "State",
        row.which,
        job.surface,
        job.theme,
        job.backend,
        row.name,
        failed.join(" "),
        referenceIssue ?? "",
      );
    scores.push({
      source: row.which,
      label: row.name,
      passed: summary.passed,
      inset: inset?.summary.status ?? null,
      failed,
      status,
      referenceIssue,
    });
  }
  return scores;
}

export async function nativeStates(job, temp) {
  const rows = await targetsFor(job, "blood");
  if (!rows.length) return [];
  const batch = [];
  for (const row of rows) {
    const { x, y, index, files } = row;
    const move = { t: 0, type: "move", x, y };
    const gestures = {
      hover: [move],
      pressed: [move, { t: 0.02, type: "down", x, y }],
      focus: Array.from({ length: index + 1 }, () => ({ t: 0, type: "key", name: "Tab" })),
      "click-after": [move, { t: 0.02, type: "tap", x, y }, { t: 0.06, type: "move", x: 2, y: 2 }],
      "disabled-hover": [move],
    };
    files.rest = job.after;
    files["disabled-rest"] = rows[0].files["disabled-rest"];
    if (!index) batch.push({ ...job, disabled: true, after: files["disabled-rest"] });
    for (const [name, events] of Object.entries(gestures)) {
      const script = join(row.dir, name + ".script.json");
      await writeFile(script, JSON.stringify({ events }));
      batch.push({ ...job, disabled: name === "disabled-hover", after: files[name], script });
    }
  }
  await native(batch, join(temp, "native-states"));
  return evaluate(job, rows);
}

async function paint(page, path) {
  await page.evaluate(async () => {
    // Wait for layout and all finite CSS transition durations without
    // changing the control's interaction state or advancing mock time.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getTiming().iterations))
        .map((a) => a.finished.catch(() => {})),
    );
    // The Blood renderer animates via its own frame loop. A CSS animation
    // promise alone can still catch release half way through the fade.
    if (window.kitFrame) {
      let last = window.kitFrame.seq,
        stable = 0;
      for (let n = 0; n < 120; n++) {
        await new Promise(requestAnimationFrame);
        const current = window.kitFrame.seq;
        stable = current === last ? stable + 1 : 0;
        if (stable >= 3) return;
        last = current;
      }
      throw Error("Kit interaction did not settle");
    }
    await new Promise(requestAnimationFrame);
  });
  await page.screenshot({ path, scale: "device", caret: "hide", omitBackground: true });
}

export async function browserStates(page, host, job, source) {
  const rows = await targetsFor(job, source === "wasm" ? "blood" : "ref");
  if (!rows.length) return [];
  await page.mouse.move(2, 2);
  const rest = rows[0].files.rest;
  await paint(page, rest);
  for (const row of rows) {
    row.files.rest = rest;
    await page.keyboard.press("Tab");
    await paint(page, row.files.focus);
  }
  // Chromium retains the text-compositing layer on a previously scaled
  // button. Start each independent mouse sequence with a fresh document.
  for (const row of rows) {
    await mount(page, host, job, source);
    await page.mouse.move(row.x, row.y);
    await paint(page, row.files.hover);
    await page.mouse.down();
    await paint(page, row.files.pressed);
    await page.mouse.up();
    await page.mouse.move(2, 2);
    await paint(page, row.files["click-after"]);
  }
  await mount(page, host, { ...job, disabled: true }, source);
  const disabled = rows[0].files["disabled-rest"];
  await paint(page, disabled);
  for (const row of rows) {
    row.files["disabled-rest"] = disabled;
    await page.mouse.move(row.x, row.y);
    await paint(page, row.files["disabled-hover"]);
  }
  return evaluate(job, rows);
}

export async function webStates(browser, host, job) {
  if (!registry[job.scene][job.variant].length) return [];
  // A phone-width viewport can still have a mouse. The paired rest
  // screenshot uses touch capability; hover checks need a fine pointer.
  const page = await kitPage(browser, job, true);
  try {
    const rows = [];
    for (const source of ["react", "wasm"]) {
      await mount(page, host, job, source);
      rows.push(...(await browserStates(page, host, job, source)));
    }
    return rows;
  } finally {
    await page.close();
  }
}
