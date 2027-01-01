// Deterministic 62.5 Hz frame sequences of one UI transition. Blood paints from
// timers and animation frames, which Playwright's fake clock steps exactly. The
// React reference animates in CSS, so its animations are seeked to the same time.
import { strict as assert } from "node:assert";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { centerOf, locate, press, settle, stableFrame } from "./live-app.mjs";
import { WHATS_NEW, openDialog, openGit, openSettings, openThread } from "./live-scenes.mjs";
import { uidiffJson } from "./live-report.mjs";
import { restoreAfter } from "./live-rules.mjs";
import { LIMITS, changedShare, transitionDiff } from "./motion-check.mjs";

// Playwright's fake animation frames fire on multiples of 16 ms.
const FRAME_MS = 16;
const MIN_STEPS = 30;
const MAX_STEPS = 72;
const STILL_STEPS = 12;

const click = (name, role = "button") => ({ name, role });
const visible = (page, role, name) => locate(page, role, name).isVisible();
const shown = (role, name) => (page) => visible(page, role, name);
const gone = (role, name) => async (page) => !(await visible(page, role, name));

async function openModelPicker(page) {
  await openThread(page);
  await press(page, "Select model");
  await locate(page, "combobox", "Search models...").waitFor();
}

// `expected` records how the React PWA presents the change at 1280x800.
export const TRANSITIONS = [
  {
    id: "sidebar-collapse",
    group: "sidebar",
    expected: "animated",
    trigger: click("Hide sidebar"),
    end: shown("button", "Show sidebar"),
  },
  {
    id: "sidebar-expand",
    group: "sidebar",
    expected: "animated",
    prepare: async (page) => {
      await press(page, "Hide sidebar");
      await locate(page, "button", "Show sidebar").waitFor();
    },
    trigger: click("Show sidebar"),
    end: shown("button", "Hide sidebar"),
  },
  {
    id: "settings-open",
    group: "settings",
    expected: "instant",
    trigger: click("Settings"),
    end: shown("button", "Return to app"),
  },
  {
    id: "settings-close",
    group: "settings",
    expected: "animated",
    prepare: openSettings,
    trigger: click("Return to app"),
    end: gone("button", "Return to app"),
  },
  {
    id: "dialog-open",
    group: "dialog",
    expected: "animated",
    trigger: click(WHATS_NEW),
    end: shown("button", "Got it"),
  },
  {
    id: "dialog-close",
    group: "dialog",
    expected: "animated",
    prepare: openDialog,
    trigger: click("Got it"),
    end: gone("button", "Got it"),
  },
  {
    id: "palette-open",
    group: "dialog",
    expected: "animated",
    trigger: click("Search"),
    end: shown("button", "Close search"),
  },
  {
    id: "popover-open",
    group: "popover",
    expected: "animated",
    prepare: openThread,
    trigger: click("Select model"),
    end: shown("combobox", "Search models..."),
  },
  {
    id: "popover-close",
    group: "popover",
    expected: "instant",
    prepare: openModelPicker,
    trigger: { key: "Escape" },
    end: gone("combobox", "Search models..."),
  },
  {
    id: "tab-git",
    group: "tabs",
    expected: "animated",
    prepare: openGit,
    trigger: click("Files"),
    end: shown("button", "hello.txt"),
  },
  {
    id: "tab-settings",
    group: "tabs",
    expected: "instant",
    prepare: openSettings,
    trigger: click("Appearance"),
    end: shown("button", "Poracode Legacy"),
  },
];
export const GROUPS = [...new Set(TRANSITIONS.map((t) => t.group))];

// Advances CSS animations and view transitions by the same virtual time as the
// clock. Animations that ran before the trigger keep their own timeline.
function seek(page, elapsed) {
  return page.evaluate((now) => {
    for (const animation of document.getAnimations()) {
      if (window.__ambient.has(animation)) continue;
      if (!window.__started.has(animation)) window.__started.set(animation, now);
      const time = now - window.__started.get(animation);
      const end = animation.effect?.getComputedTiming().endTime;
      if (Number.isFinite(end) && time >= end) animation.finish();
      else {
        animation.pause();
        animation.currentTime = time;
      }
    }
  }, elapsed);
}

// The screen must already be settled. `reference` also drives its CSS animations.
async function record(page, trigger, reference) {
  const point = trigger.key
    ? null
    : await centerOf(page, trigger.role, trigger.name, { settled: true });
  if (point) {
    // Finish hover styling before the baseline frame.
    await page.mouse.move(point.x, point.y);
    await stableFrame(page);
  }
  let recorded = false;
  try {
    // Far enough ahead that a loaded machine cannot pass it first.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
    await page.clock.runFor(100);
    // Starting on a frame boundary puts exactly one animation frame in each step.
    const now = await page.evaluate(() => performance.now());
    await page.clock.runFor((FRAME_MS - (now % FRAME_MS)) % FRAME_MS);
    if (reference)
      await page.evaluate(() => {
        window.__ambient = new Set(document.getAnimations());
        window.__started = new Map();
      });
    const frames = [await page.screenshot()];
    await page.clock.runFor(FRAME_MS);
    frames.push(await page.screenshot());
    if (point) {
      await page.mouse.down();
      await page.mouse.up();
    } else await page.keyboard.press(trigger.key);
    if (reference) await seek(page, 0);
    let still = 0;
    for (let step = 1; step <= MAX_STEPS; step++) {
      await page.clock.runFor(FRAME_MS);
      if (reference) await seek(page, step * FRAME_MS);
      const frame = await page.screenshot();
      still = frame.equals(frames.at(-1)) ? still + 1 : 0;
      frames.push(frame);
      if (step > MIN_STEPS && still >= STILL_STEPS - 1) break;
    }
    recorded = true;
    return frames;
  } finally {
    await restoreAfter(recorded, () => page.clock.resume());
  }
}

// Returns the uidiff summary plus what the checker needs to judge it. Only the
// keyframe sheet stays on disk unless `keep` is set.
export async function capture(client, transition, dir, { keep = false, beforeTrigger } = {}) {
  const { page, reference } = client;
  await client.reset();
  if (transition.prepare) {
    await transition.prepare(page);
    await settle(client);
  }
  await beforeTrigger?.(page);
  const frames = await record(page, transition.trigger, reference);
  const endState = await transition.end(page);
  const framesDir = join(dir, "frames");
  const discard = async () => {
    if (!keep) await rm(framesDir, { recursive: true, force: true });
  };
  await rm(dir, { recursive: true, force: true });
  await mkdir(framesDir, { recursive: true });
  let summary;
  try {
    await Promise.all(
      frames.map((frame, i) =>
        writeFile(join(framesDir, "frame_" + String(i).padStart(4, "0") + ".png"), frame),
      ),
    );
    summary = uidiffJson([
      "motion",
      framesDir,
      "--fps",
      String(LIMITS.fps),
      "--max-jump",
      String(LIMITS.maxJump),
      "--out",
      dir,
      "--json",
      "--fail-on",
      "any",
    ]);
  } catch (error) {
    await discard();
    throw error;
  }
  return {
    summary,
    endState,
    changed: !frames[0].equals(frames.at(-1)),
    first: frames[0],
    final: frames.at(-1),
    framesDir,
    keyframes: join(dir, "keyframes.png"),
    discard,
  };
}

const rgb = (png) => sharp(png).removeAlpha().raw().toBuffer();

// Share of pixels that differ between two screenshots of the same size.
export async function differingShare(a, b) {
  if (a.equals(b)) return 0;
  return changedShare(...(await Promise.all([a, b].map(rgb))));
}

// `transitionDiff` of two captures of one transition.
export async function captureDiff(full, shot) {
  const [a, b, c, d] = await Promise.all([full.first, shot.first, full.final, shot.final].map(rgb));
  return transitionDiff([a, b], [c, d]);
}

// Counts frame requests and draw submissions. Must run before app code and on a
// page without the fake clock.
export function idleProbe() {
  window.__paint = { animationFrames: 0, draws: 0 };
  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => {
    window.__paint.animationFrames++;
    return request(callback);
  };
  const count = (type, names) => {
    for (const name of names) {
      const original = type?.prototype?.[name];
      if (!original) continue;
      type.prototype[name] = function (...args) {
        window.__paint.draws++;
        return original.apply(this, args);
      };
    }
  };
  for (const type of [window.CanvasRenderingContext2D, window.OffscreenCanvasRenderingContext2D])
    count(type, [
      "drawImage",
      "fill",
      "fillRect",
      "fillText",
      "stroke",
      "clearRect",
      "putImageData",
    ]);
  count(window.WebGLRenderingContext, ["drawArrays", "drawElements"]);
  count(window.WebGL2RenderingContext, ["drawArrays", "drawElements", "drawArraysInstanced"]);
  count(window.GPUQueue, ["submit"]);
}

export const IDLE_STATES = [
  { id: "workspace", group: "sidebar", reach: async () => {} },
  { id: "thread", group: "popover", reach: openThread },
  { id: "settings", group: "settings", reach: openSettings },
  { id: "dialog", group: "dialog", reach: openDialog },
];

// Observes about 1.2 s without input, after blurring whatever holds a caret.
export async function observeIdle({ page }) {
  // The page painted while it got here, so silence now would mean a broken probe.
  const drawsBefore = await page.evaluate(() => window.__paint.draws);
  assert.ok(drawsBefore > 0, "The idle probe counted no draw call while the page loaded");
  await page.evaluate(() => document.activeElement?.blur());
  await page.mouse.move(1, 1);
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    window.__paint.animationFrames = 0;
    window.__paint.draws = 0;
  });
  let previous = await page.screenshot();
  let changedFrames = 0;
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(300);
    const next = await page.screenshot();
    if (!next.equals(previous)) changedFrames++;
    previous = next;
  }
  return { drawsBefore, ...(await page.evaluate(() => window.__paint)), changedFrames };
}
