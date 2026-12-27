import { strict as assert } from "node:assert";
import { openWeb, waitForSurface } from "./web.mjs";
// Explicit device qualification. The functional suite also exercises
// the offline Canvas path on machines where a GPU is unavailable.
const browserArgs = ["--enable-gpu"];
if (process.platform === "darwin") browserArgs.push("--use-angle=metal");
await openWeb(
  async (browser, endpoint) => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    const warnings = [];
    page.on("console", (m) => {
      if (["warning", "error"].includes(m.type())) warnings.push(m.text().slice(0, 245));
    });
    await page.addInitScript(() => {
      if (!globalThis.GPUQueue) return;
      const raw = GPUQueue.prototype.copyExternalImageToTexture;
      const draw = GPUQueue.prototype.submit;
      window.observed = { atlas: 0, passes: 0 };
      GPUQueue.prototype.copyExternalImageToTexture = function (...args) {
        if (args[1]?.texture?.label === "BloodHeroUI system text") window.observed.atlas++;
        return raw.apply(this, args);
      };
      GPUQueue.prototype.submit = function (...args) {
        window.observed.passes++;
        return draw.apply(this, args);
      };
    });
    await page.goto(endpoint);
    await waitForSurface(page);
    const metrics = () =>
      page.evaluate(() => ({
        gpu: !!navigator.gpu,
        backend: !!document.querySelector("#back").getContext("webgpu"),
        counts: window.observed || {},
        feedback: document.querySelector("#error").textContent,
      }));
    const first = await metrics();
    assert.ok(
      first.backend && first.counts.atlas && first.counts.passes,
      JSON.stringify({ first, warnings }),
    );
    assert.equal(first.feedback, "");
    const input = page.getByRole("textbox");
    await input.fill("typed");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Other ways to connect" }).waitFor();
    const last = await metrics();
    console.log(JSON.stringify({ initial: first, resized: last, warnings }));
    assert.deepEqual(warnings, []);
    assert.ok(
      last.counts.atlas > first.counts.atlas &&
        last.counts.passes > first.counts.passes &&
        last.backend,
    );
    assert.equal(last.feedback, "");
    await page.close();
  },
  { args: browserArgs },
);
