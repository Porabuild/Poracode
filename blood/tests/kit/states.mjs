// Real pointer and keyboard input. Geometry is read from the owner being
// exercised. Hover, press and Tab never come from forced preview props.
import { strict as assert } from "node:assert";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromeFinding, watchPress, provePress } from "./chrome-reference.mjs";
import { inspectMounts } from "./remount.mjs";
import { installGestureClock, captureRailHover, railTrigger } from "./rail-hints.mjs";
import { exerciseSplit } from "./split.mjs";
import { exerciseInputs } from "./inputs.mjs";
import { captureControls } from "../visual-controls.mjs";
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
import { assignOwners, ownersFor } from "./owners.mjs";
import registry from "./registry.json" with { type: "json" };

function controlDir(job, which, name) {
  return join(job.dir, "states", which, name.toLowerCase().replaceAll(" ", "-"));
}

async function targetsFor(job, which) {
  const labels = ownersFor(registry[job.scene][job.variant], job.surface);
  if (!labels.length) return [];
  const path = which === "ref" ? job.ref : job.after;
  const tree = JSON.parse(await readFile(path.replace(/\.png$/u, ".json"), "utf8"));
  const list = [];
  for (const [index, owner] of assignOwners(labels, tree, which).entries()) {
    const {
      name,
      label,
      control: { x, y, w, h },
    } = owner;
    const rect = [
      Math.floor(x * job.dpr),
      Math.floor(y * job.dpr),
      Math.ceil((x + w) * job.dpr) - Math.floor(x * job.dpr),
      Math.ceil((y + h) * job.dpr) - Math.floor(y * job.dpr),
    ];
    const dir = controlDir(job, which, name);
    await mkdir(dir, { recursive: true });
    const files = Object.fromEntries(names.map((k) => [k, join(dir, k + ".png")]));
    if (railTrigger(job, name)) files.hint = join(dir, "hint.png");
    const select = job.scene === "kit-inputs" && name === "Collapsed";
    const dismiss = job.scene === "kit-overlays";
    list.push({
      which,
      dir,
      files,
      name,
      label,
      index,
      dismiss,
      compact: job.surface === "mobile-pwa",
      variant: job.variant,
      surface: job.surface,
      theme: job.theme,
      x: x + w / 2,
      y: y + h / 2,
      rect,
      select,
    });
  }
  return list;
}

// Source diagnostics preserve the original failure. Missing feedback
// requires identical PNGs. The known mobile sheet hover also requires
// evidence of a genuinely disabled button and an ignored click. No
// source diagnostic can be used to pass the Blood client.
export async function referenceFinding(scene, row, failed) {
  if (row.which !== "ref" || !failed.length) return null;
  const has = (...expected) =>
    failed.length === expected.length && expected.every((name) => failed.includes(name));
  const identical = async (a, b) =>
    (await readFile(row.files[a])).equals(await readFile(row.files[b]));
  if (
    scene === "kit-buttons" &&
    row.variant === "composer" &&
    row.compact &&
    row.name === "Add attachment or capability" &&
    has("HOVER_LIVENESS") &&
    (await identical("rest", "hover"))
  ) {
    // The compact toolbar selector fixes the background over the
    // normal ghost hover. Verify that we actually reached that control.
    const hit = JSON.parse(await readFile(join(row.dir, "pointer-owner.json"), "utf8"));
    if (
      hit.trusted &&
      hit.hover &&
      hit.enabled &&
      hit.role === "button" &&
      Math.abs(hit.x - row.x) < 1 &&
      Math.abs(hit.y - row.y) < 1
    )
      return "compact-add-identical-hover";
  }
  if (
    scene === "kit-buttons" &&
    row.name === "Commit options" &&
    has("PRESS_DISTINCT_FROM_HOVER") &&
    (await identical("hover", "pressed"))
  )
    return "grouped-trigger-identical-press";
  if (scene === "kit-overlays" && row.compact) {
    if (
      row.variant === "main" &&
      row.name === "Close" &&
      has("HOVER_LIVENESS") &&
      (await identical("rest", "hover"))
    )
      return "compact-close-identical-hover";
    if (
      row.variant === "menu" &&
      row.sheetDisabled &&
      ["Alpha", "Beta", "Gamma"].includes(row.name) &&
      has("PRESS_DISTINCT_FROM_HOVER", "DISABLED_SILENCE") &&
      (await identical("hover", "pressed"))
    ) {
      const checks = JSON.parse(
        await readFile(join(row.dir, "states-summary.json"), "utf8"),
      ).checks;
      const diagnostic = checks.find((c) => c.check === "DISABLED_SILENCE");
      if (diagnostic.inside_px > 0 && diagnostic.outside_px === 0 && diagnostic.ring_px === 0)
        return "compact-disabled-sheet-hover";
    }
  }
  if (
    scene === "kit-chrome" &&
    row.variant === "indicators" &&
    ["context-normal", "context-unknown", "context-expanded"].includes(row.name) &&
    has("HOVER_LIVENESS", "PRESS_LIVENESS", "PRESS_DISTINCT_FROM_HOVER") &&
    (await identical("rest", "hover")) &&
    (await identical("hover", "pressed"))
  )
    return "indicator-identical-hover-and-press";
  if (scene === "kit-chrome") return chromeFinding(row, failed, identical);
  if (scene !== "kit-inputs") return null;
  if (
    row.name === "Enable alerts" &&
    has("PRESS_DISTINCT_FROM_HOVER") &&
    (await identical("hover", "pressed"))
  )
    return "switch-identical-press";
  if (row.name === "Collapsed" && has("HOVER_LIVENESS") && (await identical("rest", "hover")))
    return "select-identical-hover";
  if (
    ["Name", "Search repositories", "Description", "Include changes", "Collapsed"].includes(
      row.name,
    ) &&
    has("HOVER_LIVENESS", "PRESS_LIVENESS", "PRESS_DISTINCT_FROM_HOVER") &&
    (await identical("rest", "hover")) &&
    (await identical("hover", "pressed"))
  )
    return "form-identical-hover-and-press";
  return null;
}

async function evaluate(job, rows) {
  if (!rows.length) return [];
  const scores = [];
  for (const row of rows) {
    const base = await inspectStates(
      row.files,
      row.dir,
      job.dpr,
      row.rect,
      job.scene === "kit-inputs" ? 2 : 4,
    );
    // UPSTREAM(uidiff/inset-focus): evaluate checks the inner perimeter of controls expected to return to rest.
    const inset =
      job.scene === "kit-buttons"
        ? await inspectInsetFocus(row.files, row.dir, job.dpr, row.rect)
        : null;
    const status = Math.max(base.status, inset?.status ?? 0);
    const { summary } = base;
    const failed = summary.checks.filter((c) => c.status === "FAIL").map((c) => c.check);
    if (inset?.status) failed.push("INSET_MOUSE_FOCUS_RING_LEAK");
    const referenceIssue = await referenceFinding(job.scene, row, failed);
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

// An open dropdown, shadow or phone scrim covers the perimeter around
// the field. Keep the actual open capture and finish the pointer gesture
// by selecting an item before testing the closed field for a leaked ring.
async function menuOption(row) {
  const tree = JSON.parse(await readFile(join(row.dir, "open.json"), "utf8"));
  const matches = tree.filter(
    (c) => c.label === "Expanded" && (c.role === "option" || c.role === "button"),
  );
  assert.equal(matches.length, 1, "Select must expose exactly one Expanded option");
  const { x, y, w, h } = matches[0];
  return { x: x + w / 2, y: y + h / 2 };
}

async function verifySelection(row) {
  const tree = JSON.parse(await readFile(join(row.dir, "click-after.json"), "utf8"));
  const selected = tree.filter((c) => c.label === "Expanded" && c.role === "button");
  assert.equal(selected.length, 1, "The new selection must appear on the closed trigger");
  assert.ok(!tree.some((c) => c.label === "Collapsed"), "Select did not close");
  assert.equal(selected[0].x + selected[0].w / 2, row.x);
  assert.equal(selected[0].y + selected[0].h / 2, row.y);
}

// A successful overlay action removes the focused element. Capture that
// state and prove it closed, then open it again with the mouse. Measure
// click-after on the restored control so a leaked ring remains detectable.
async function reopenTarget(row) {
  const tree = JSON.parse(await readFile(join(row.dir, "dismissed.json"), "utf8"));
  assert.deepEqual(
    tree.map(({ role, label }) => [role, label]),
    [["button", "Reopen"]],
    row.name + " must close the overlay",
  );
  const [c] = tree;
  return { x: c.x + c.w / 2, y: c.y + c.h / 2 };
}

async function restoredTarget(row) {
  const tree = JSON.parse(await readFile(join(row.dir, "click-after.json"), "utf8"));
  const matches = tree.filter((c) => c.label === row.name);
  assert.equal(matches.length, 1, "Could not restore " + row.name);
  const [c] = matches;
  assert.equal(c.x + c.w / 2, row.x);
  assert.equal(c.y + c.h / 2, row.y);
  assert.equal(
    tree.some((item) => item.label === "Reopen"),
    false,
  );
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
    if (files.hint) gestures.hint = [move];
    files.rest = job.after;
    files["disabled-rest"] = rows[0].files["disabled-rest"];
    if (!index) batch.push({ ...job, disabled: true, after: files["disabled-rest"] });
    for (const [name, events] of Object.entries(gestures)) {
      const script = join(row.dir, name + ".script.json");
      await writeFile(script, JSON.stringify({ events }));
      const opening = row.select && name === "click-after";
      batch.push({
        ...job,
        // The native capture clock runs at 60 Hz. Five elapsed frames
        // sample hover before the timer, 24 sample the settled tooltip.
        frames: files.hint ? (name === "hint" ? 25 : 6) : 0,
        disabled: name === "disabled-hover",
        after: opening
          ? join(row.dir, "open.png")
          : row.dismiss && name === "click-after"
            ? join(row.dir, "dismissed.png")
            : files[name],
        script,
      });
    }
  }
  await native(batch, join(temp, "native-states"));
  for (const row of rows.filter((r) => r.select || r.dismiss)) {
    const option = row.dismiss ? await reopenTarget(row) : await menuOption(row);
    const script = join(row.dir, "select.script.json");
    await writeFile(
      script,
      JSON.stringify({
        events: [
          { t: 0, type: "move", x: row.x, y: row.y },
          { t: 0.02, type: "tap", x: row.x, y: row.y },
          { t: 0.05, type: "move", ...option },
          { t: 0.08, type: "tap", ...option },
          { t: 0.11, type: "move", x: 2, y: 2 },
        ],
      }),
    );
    await native(
      [{ ...job, after: row.files["click-after"], script }],
      join(temp, "native-selected"),
    );
    if (row.dismiss) await restoredTarget(row);
    else await verifySelection(row);
  }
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

// Mobile sheet rows have an unconditional CSS :hover wash in the renderer,
// even on a native disabled button. Record that fact separately from the
// visual diff. A click must leave the entire overlay and its controls intact.
async function recordSheetHover(page, row) {
  const button = page.getByRole("button", { name: row.name, exact: true });
  assert.equal(await button.count(), 1);
  const proof = await button.evaluate((el) => {
    const css = getComputedStyle(el);
    return {
      disabled: el.disabled,
      focusable: el.matches(":enabled"),
      hover: el.matches(":hover"),
      isSheet: el.matches(".m-sheet-action") && !!el.closest(".m-sheet-list"),
      color: css.backgroundColor,
      opacity: Number(css.opacity),
      label: el.textContent.trim(),
    };
  });
  assert.ok(proof.disabled && !proof.focusable && proof.hover && proof.isSheet);
  assert.notEqual(proof.color, "rgba(0, 0, 0, 0)");
  assert.equal(proof.opacity, 0.45);
  const clicked = join(row.dir, "disabled-click.png");
  await page.mouse.click(row.x, row.y);
  await paint(page, clicked);
  assert.ok(await button.isDisabled());
  assert.equal(await page.getByRole("button", { name: "Reopen" }).count(), 0);
  assert.ok((await readFile(clicked)).equals(await readFile(row.files["disabled-hover"])));
  await writeFile(join(row.dir, "sheet-hover.json"), JSON.stringify(proof, null, 2) + "\n");
  row.sheetDisabled = true;
}

export async function browserStates(page, host, job, source) {
  const rows = await targetsFor(job, source === "wasm" ? "blood" : "ref");
  if (!rows.length) return [];
  await page.mouse.move(2, 2);
  const remount = job.scene === "kit-chrome" && job.variant === "main";
  const rest = remount ? join(job.dir, "states", rows[0].which, "initial.png") : rows[0].files.rest;
  await paint(page, rest);
  if (remount) await captureControls(page, rest, source !== "wasm");
  for (const row of rows) {
    if (!remount) row.files.rest = rest;
    const listBox =
      job.scene === "kit-overlays" &&
      job.variant === "menu" &&
      job.surface !== "mobile-pwa" &&
      source !== "wasm";
    // The popover initially focuses the dialog. Tab enters the listbox,
    // where its roving tab stop moves between options with the arrow keys.
    // BottomSheet includes an accessible, visually hidden Close first.
    if (
      job.scene === "kit-overlays" &&
      job.variant === "menu" &&
      job.surface === "mobile-pwa" &&
      source !== "wasm" &&
      row.index === 0
    ) {
      await page.keyboard.press("Tab");
      const hiddenClose = await page.evaluate(() =>
        document.activeElement?.classList.contains("sr-only"),
      );
      assert.ok(hiddenClose, "Expected the original sheet's keyboard dismissal control");
    }
    await page.keyboard.press(listBox && row.index > 0 ? "ArrowDown" : "Tab");
    if (job.scene === "kit-chrome" && row.variant === "indicators") {
      // The reference Tooltip.Trigger is itself tabbable. Follow the actual
      // keyboard path into its native child and assert the owning rect.
      const owner = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          const bounds = el.getBoundingClientRect();
          const child =
            el.tagName !== "BUTTON" &&
            el.getAttribute("role") === "button" &&
            el.querySelector("button");
          return {
            wrapper: !!child && child.getAttribute("aria-label"),
            label: el.ariaLabel,
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
          };
        });
      const first = await owner();
      if (source !== "wasm" && first.wrapper) {
        assert.equal(first.wrapper, row.label);
        assert.ok(Math.abs(first.x - row.x) < 0.5 && Math.abs(first.y - row.y) < 0.5);
        await page.keyboard.press("Tab");
      }
      const active = await owner();
      assert.equal(active.label, row.label);
      assert.ok(
        Math.abs(active.x - row.x) < 0.5 && Math.abs(active.y - row.y) < 0.5,
        "Expected Tab to reach " + row.name + " rather than another instance",
      );
      await writeFile(join(row.dir, "focus-owner.json"), JSON.stringify({ first, active }) + "\n");
    }
    if (job.scene === "kit-chrome" && row.variant === "main") {
      // Sidebar tooltips have an extra stop on the wrapper of their
      // native button. Follow it only when the two rectangles coincide.
      const owner = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          const rect = el.getBoundingClientRect();
          const child =
            el.tagName !== "BUTTON" && el.role === "button" && el.querySelector("button");
          return {
            wrapper: Boolean(child),
            name: el.ariaLabel || el.title || el.textContent.trim(),
            role: el.role || el.tagName.toLowerCase(),
            x: rect.x + rect.width / 2,
            y: rect.y + rect.height / 2,
          };
        });
      const first = await owner();
      const position = (active) =>
        assert.ok(
          Math.abs(active.x - row.x) < 1 && Math.abs(active.y - row.y) < 1,
          source +
            " expected " +
            row.name +
            " at " +
            row.x +
            "," +
            row.y +
            " got " +
            JSON.stringify(active),
        );
      position(first);
      if (first.wrapper && source !== "wasm") await page.keyboard.press("Tab");
      const active = await owner();
      position(active);
      assert.equal(active.wrapper, false);
      assert.equal(active.role, row.name === "separator" ? "separator" : "button");
      await writeFile(join(row.dir, "focus-owner.json"), JSON.stringify({ first, active }) + "\n");
    }
    await paint(page, row.files.focus);
    if (job.scene === "kit-inputs" || job.scene === "kit-overlays") {
      const active = await page.evaluate(() => {
        const el = document.activeElement;
        return el.ariaLabel || el.textContent.trim();
      });
      assert.equal(active, row.label, source + " Tab owner at position " + (row.index + 1));
    }
  }
  // Chromium retains the text-compositing layer on a previously scaled
  // button. Start each independent mouse sequence with a fresh document.
  if (rows.some((row) => row.files.hint)) await installGestureClock(page);
  for (const row of rows) {
    await mount(page, host, job, source);
    if (remount) {
      await page.mouse.move(2, 2);
      await paint(page, row.files.rest);
      await captureControls(page, row.files.rest, source !== "wasm");
    }
    if (row.files.hint) {
      await captureRailHover(page, row);
    } else {
      await page.mouse.move(row.x, row.y);
      await paint(page, row.files.hover);
    }
    const prove =
      row.which === "ref" &&
      ((job.scene === "kit-chrome" && job.variant === "main") ||
        (job.scene === "kit-buttons" && job.variant === "composer"));
    if (prove) await watchPress(page);
    await page.mouse.down();
    if (prove) await provePress(page, row);
    await paint(page, row.files.pressed);
    await page.mouse.up();
    await page.mouse.move(2, 2);
    if (row.select) {
      const opened = join(row.dir, "open.png");
      await paint(page, opened);
      await captureControls(page, opened, source !== "wasm");
      const option = await menuOption(row);
      await page.mouse.click(option.x, option.y);
      await page.mouse.move(2, 2);
    }
    if (row.dismiss) {
      const closed = join(row.dir, "dismissed.png");
      await paint(page, closed);
      await captureControls(page, closed, source !== "wasm");
      const button = await reopenTarget(row);
      await page.mouse.click(button.x, button.y);
      await page.mouse.move(2, 2);
    }
    await paint(page, row.files["click-after"]);
    if (row.files.hint && row.which === "blood") {
      assert.equal(
        await page.locator('#surface > div[aria-hidden="true"]:not([id])').count(),
        0,
        "Tooltip backdrop outlived its trigger",
      );
    }
    if (row.dismiss) {
      await captureControls(page, row.files["click-after"], source !== "wasm");
      await restoredTarget(row);
    }
    if (row.select) {
      await captureControls(page, row.files["click-after"], source !== "wasm");
      await verifySelection(row);
    }
  }
  if (remount) await inspectMounts(job, rest, rows);
  if (job.scene === "kit-chrome" && job.variant === "main" && job.surface !== "mobile-pwa") {
    await mount(page, host, job, source);
    job.splitChecks ??= {};
    try {
      await exerciseSplit(page, source);
      job.splitChecks[source] = "PASS";
    } catch (error) {
      job.splitChecks[source] = "FAIL";
      console.error("Split checks", source, job.surface, job.theme, error.message);
    }
  }
  if (job.scene === "kit-inputs") {
    await mount(page, host, job, source);
    job.inputChecks ??= {};
    try {
      await exerciseInputs(page, source);
      job.inputChecks[source] = "PASS";
    } catch (error) {
      job.inputChecks[source] = "FAIL";
      console.error("Input checks", source, job.surface, job.theme, error.message);
    }
  }
  await mount(page, host, { ...job, disabled: true }, source);
  const disabled = rows[0].files["disabled-rest"];
  await paint(page, disabled);
  for (const row of rows) {
    row.files["disabled-rest"] = disabled;
    await page.mouse.move(row.x, row.y);
    await paint(page, row.files["disabled-hover"]);
    if (
      job.scene === "kit-overlays" &&
      row.variant === "menu" &&
      row.compact &&
      row.which === "ref"
    )
      await recordSheetHover(page, row);
  }
  return evaluate(job, rows);
}

export async function webStates(browser, host, job, source) {
  if (!ownersFor(registry[job.scene][job.variant], job.surface).length) return [];
  // A phone-width viewport can still have a mouse. The paired rest
  // screenshot uses touch capability; hover checks need a fine pointer.
  const page = await kitPage(browser, job, true, source);
  try {
    await mount(page, host, job, source);
    return await browserStates(page, host, job, source);
  } finally {
    await page.close();
  }
}
