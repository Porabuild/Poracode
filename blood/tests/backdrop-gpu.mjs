// GPU qualification also exercises dialogs with no input underneath them.
// Sampling the composited pixels catches a linear-light wash mistakenly
// applied to an already composited browser plane.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import sharp from "sharp";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

async function press(page, name) {
  const button = page.getByRole("button", { name, exact: true, disabled: false }).first();
  await button.focus();
  await page.keyboard.press("Enter");
}

async function sample(page) {
  // Collect after the transition has actually stopped submitting GPU work.
  // An accessible role can be present at the very first fade-in frame.
  await page.evaluate(async () => {
    let count = window.paints,
      stable = 0;
    for (let frame = 0; frame < 120; frame++) {
      await new Promise(requestAnimationFrame);
      stable = window.paints === count ? stable + 1 : 0;
      count = window.paints;
      if (stable >= 6) return;
    }
    throw new Error("WebGPU animation did not settle");
  });
  const bytes = await page.screenshot({
    clip: { x: 12, y: 561, width: 502, height: 10 },
    scale: "css",
  });
  const data = await sharp(bytes).removeAlpha().raw().toBuffer();
  return [10, 260, 303, 488].map((x) => [...data.subarray(x * 3, x * 3 + 3)]);
}

function dimmed(before, after, opacity) {
  for (const [region, rgb] of before.entries()) {
    for (const [channel, c] of rgb.entries()) {
      assert.ok(
        Math.abs(Math.round(c * (1 - opacity)) - after[region][channel]) <= 1,
        JSON.stringify({ before, after, opacity, region, channel }),
      );
    }
  }
}

const args = ["--enable-gpu"];
if (process.platform === "darwin") args.push("--use-angle=metal");
for (const theme of ["light", "dark"]) {
  await test(
    "WebGPU preserves " + theme + " modal and drawer opacity over chrome and content",
    async () => {
      await standalone(async (host) => {
        const { repository, filename } = await makeRepository(host);
        const browser = await chromium.launch({ args });
        try {
          const page = await browser.newPage({
            viewport: { width: 1280, height: 800 },
            deviceScaleFactor: 2,
            reducedMotion: "reduce",
            serviceWorkers: "block",
          });
          page.setDefaultTimeout(7500);
          await page.addInitScript((themeMode) => {
            window.paints = 0;
            const submit = GPUQueue.prototype.submit;
            GPUQueue.prototype.submit = function (...commands) {
              window.paints++;
              return submit.apply(this, commands);
            };
            localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode }));
          }, theme);
          await page.goto(host.pair());
          await page.getByRole("button", { name: "Add Project", exact: true }).first().waitFor();
          assert.ok(
            await page.evaluate(() => !!document.getElementById("back").getContext("webgpu")),
          );
          const base = await sample(page);
          await press(page, "Add Project");
          await chooseFolder(page);
          const field = page.getByRole("textbox", { name: "Folder path on the server" });
          await field.waitFor();
          const modal = await sample(page);
          dimmed(base.slice(0, 2), modal.slice(0, 2), theme === "dark" ? 0.6 : 0.5);
          assert.ok(
            await page.evaluate(() => !!document.getElementById("overlay").getContext("webgpu")),
          );
          await field.fill(repository);
          await registerFolder(page, repository, () => press(page, "Add Project"));
          const draft = await sample(page);
          await press(page, "Review changes");
          await page.getByRole("button", { name: filename, exact: true }).first().waitFor();
          const drawer = await sample(page);
          dimmed([draft[0], draft[2], draft[3]], [drawer[0], drawer[2], drawer[3]], 0.5);
          await page.keyboard.press("Escape");
          await page
            .getByRole("button", { name: filename, exact: true })
            .first()
            .waitFor({ state: "detached" });
          assert.deepEqual(await sample(page), draft);
        } finally {
          await browser.close();
        }
      });
    },
  );
}
