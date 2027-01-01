// Deterministic 60 Hz frame sequences of one UI transition. Blood paints from
// timers and animation frames, which Playwright's fake clock steps exactly. The
// React reference animates in CSS, so its animations are seeked to the same time.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { centerOf, locate, press, settle, stableFrame } from "./live-app.mjs";
import { WHATS_NEW, openDialog, openGit, openSettings, openThread } from "./live-scenes.mjs";
import { uidiffJson } from "./live-report.mjs";
import { LIMITS } from "./motion-check.mjs";

const STEPS_MS = [17, 17, 16];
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

async function record(page, trigger) {
  const point = trigger.key ? null : await centerOf(page, trigger.role, trigger.name);
  // Finish hover styling before the baseline frame.
  if (point) await page.mouse.move(point.x, point.y);
  await stableFrame(page);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 50);
  try {
    await page.clock.runFor(100);
    await page.evaluate(() => {
      window.__ambient = new Set(document.getAnimations());
      window.__started = new Map();
    });
    const frames = [await page.screenshot()];
    await page.clock.runFor(16);
    frames.push(await page.screenshot());
    if (point) {
      await page.mouse.down();
      await page.mouse.up();
    } else await page.keyboard.press(trigger.key);
    await seek(page, 0);
    let elapsed = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      const ms = STEPS_MS[step % STEPS_MS.length];
      elapsed += ms;
      await page.clock.runFor(ms);
      await seek(page, elapsed);
      frames.push(await page.screenshot());
      const tail = frames.slice(-STILL_STEPS);
      if (step >= MIN_STEPS && tail.every((frame) => frame.equals(tail[0]))) break;
    }
    return frames;
  } finally {
    await page.clock.resume();
  }
}

// Returns the uidiff summary plus what the checker needs to judge it. Only the
// keyframe sheet stays on disk unless `keep` is set.
export async function capture(client, transition, dir, { keep = false, beforeTrigger } = {}) {
  const { page } = client;
  await client.reset();
  await transition.prepare?.(page);
  await settle(client);
  await beforeTrigger?.(page);
  const frames = await record(page, transition.trigger);
  const endState = await transition.end(page);
  const framesDir = join(dir, "frames");
  await rm(dir, { recursive: true, force: true });
  await mkdir(framesDir, { recursive: true });
  for (const [i, frame] of frames.entries())
    await writeFile(join(framesDir, "frame_" + String(i).padStart(4, "0") + ".png"), frame);
  const summary = uidiffJson([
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
  return {
    summary,
    endState,
    changed: !frames[0].equals(frames.at(-1)),
    final: frames.at(-1),
    framesDir,
    keyframes: join(dir, "keyframes.png"),
    discard: async () => {
      if (!keep) await rm(framesDir, { recursive: true, force: true });
    },
  };
}

// Share of pixels that differ between two screenshots of the same size.
export async function differingShare(a, b) {
  const [first, second] = await Promise.all(
    [a, b].map((png) => sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })),
  );
  if (first.data.length !== second.data.length) return 1;
  let changed = 0;
  for (let i = 0; i < first.data.length; i += 3)
    if (
      Math.abs(first.data[i] - second.data[i]) > 8 ||
      Math.abs(first.data[i + 1] - second.data[i + 1]) > 8 ||
      Math.abs(first.data[i + 2] - second.data[i + 2]) > 8
    )
      changed++;
  return changed / (first.info.width * first.info.height);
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
  count(window.CanvasRenderingContext2D, ["drawImage", "fill", "fillRect", "fillText", "stroke"]);
  count(window.OffscreenCanvasRenderingContext2D, ["drawImage", "fill", "fillRect", "fillText"]);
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
export async function observeIdle(client, state) {
  const { page } = client;
  await client.reset();
  await state.reach(page);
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
  return { ...(await page.evaluate(() => window.__paint)), changedFrames };
}
