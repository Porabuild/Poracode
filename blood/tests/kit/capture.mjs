import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, _electron as electron } from "playwright";
import { isolated } from "../host.mjs";
import { encodeMetalCapture } from "../metal-capture.mjs";
import { captureControls } from "../visual-controls.mjs";
import { buildDir } from "./server.mjs";

export function urlFor(host, job, source) {
  const values = new URLSearchParams({
    scene: job.scene,
    variant: job.variant,
    theme: job.theme,
    source,
  });
  if (job.disabled) values.set("disabled", "1");
  return host + (source === "wasm" ? "/web/index.html?" : "/ref/index.html?") + values;
}

export async function native(jobs, dir) {
  if (!jobs.length) return;
  await mkdir(dir, { recursive: true });
  const plan = join(dir, "shots.json");
  const shots = jobs.map(
    ({ width, height, scene, variant, theme, disabled, after, script, frames }, i) => ({
      width,
      height,
      spec: { scene, variant, dark: theme === "dark", disabled: !!disabled },
      file: join(dir, "raw-" + i + ".png"),
      tree: after.replace(/\.png$/u, ".json"),
      script: script ?? "",
      frames: frames ?? 0,
    }),
  );
  await writeFile(plan, JSON.stringify(shots));
  await promisify(execFile)(join(buildDir, "native"), [], {
    cwd: dir,
    env: { ...isolated(dir), BLOOD_KIT_PLAN: plan },
    maxBuffer: 1024 * 1024,
  });
  for (const [index, shot] of shots.entries())
    await encodeMetalCapture(shot.file, jobs[index].after);
}

export async function windowFor(job, address, dir) {
  await mkdir(dir, { recursive: true });
  const instance = await electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: [
      "--user-data-dir=" + dir,
      "--disable-background-networking",
      "--force-color-profile=srgb",
      "--force-device-scale-factor=2",
      join(import.meta.dirname, "electron.cjs"),
    ],
    env: {
      ...isolated(dir),
      KIT_URL: address,
      KIT_WIDTH: String(job.width),
      KIT_HEIGHT: String(job.height),
    },
    timeout: 20000,
  });
  try {
    const page = await instance.firstWindow({ timeout: 15000 });
    // firstWindow resolves on creation, before BrowserWindow.loadURL has
    // finished. A second navigation there would abort the first request.
    await page.waitForURL(address, { waitUntil: "load" });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: job.width,
      height: job.height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    return { page, close: () => instance.close() };
  } catch (error) {
    await instance.close();
    throw error;
  }
}

// Render the React PWA in the same default Chromium regardless of the
// candidate backend. ANGLE flags change unrelated SVG pixels on hover.
export function browserArgs(backend) {
  const args = ["--force-color-profile=srgb"];
  if (backend === "webgpu") {
    args.push("--enable-gpu");
    if (process.platform === "darwin") args.push("--use-angle=metal");
  }
  return args;
}

export function browserFor(backend) {
  return chromium.launch({ args: browserArgs(backend) });
}

export async function kitPage(browser, job, finePointer = false, source = "wasm") {
  const page = await browser.newPage({
    viewport: { width: job.width, height: job.height },
    deviceScaleFactor: job.dpr,
    reducedMotion: "reduce",
    serviceWorkers: "block",
    hasTouch: !finePointer && job.surface === "mobile-pwa",
  });
  if (source === "wasm" && job.backend === "canvas")
    await page.addInitScript(() => Object.defineProperty(navigator, "gpu", { value: undefined }));
  return page;
}

export async function mount(page, host, job, source) {
  const errors = [];
  const onError = (error) => errors.push(String(error));
  const badResponse = (r) => {
    if (r.status() >= 400 && !r.url().endsWith("/favicon.ico"))
      errors.push(r.status() + " " + r.url());
  };
  page.on("pageerror", onError);
  page.on("response", badResponse);
  const url = urlFor(host, job, source);
  try {
    page.setDefaultTimeout(7500);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: job.theme });
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(
      (web) => (web ? window.kitFrame?.seq > 0 : window.kitReady),
      source === "wasm",
    );
    const dimensions = await page.evaluate(async () => {
      await document.fonts.ready;
      if (
        !document.fonts.check("12px Geist") ||
        !Array.from(document.fonts).some((f) => f.family === "Geist" && f.status === "loaded")
      )
        throw Error("Renderer font missing");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return [innerWidth, innerHeight, devicePixelRatio];
    });
    assert.deepEqual(dimensions, [job.width, job.height, job.dpr]);
    if (job.scene === "kit-overlays" && source !== "wasm") {
      // A pointer aimed at the final row while BottomSheet is sliding up
      // lands on a different row. Wait for the real entry to finish.
      if (job.variant === "menu" && job.surface === "mobile-pwa")
        await page.locator(".m-sheet-backdrop[data-entered]").waitFor({ state: "visible" });
      await page.evaluate(async () => {
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => Number.isFinite(a.effect?.getTiming().iterations))
            .map((a) => a.finished.catch(() => {})),
        );
        await new Promise(requestAnimationFrame);
      });
    }
    if (source === "wasm") {
      const gpu = await page.evaluate(() => !!document.getElementById("back").getContext("webgpu"));
      assert.equal(gpu, job.backend === "webgpu", "Unexpected Wasm backend");
    }
    if (job.scene === "kit-surfaces" && job.variant === "main") {
      const expected = {
        alert: ["Unable to connect"],
        status: ["Review required", "Changes saved", "Sync enabled"],
      };
      for (const [role, texts] of Object.entries(expected)) {
        const labels = await page.getByRole(role).allTextContents();
        assert.deepEqual(labels, texts, source + " " + role + " live regions");
      }
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    const feedback = await page
      .locator("#error")
      .textContent({ timeout: 300 })
      .catch(() => "");
    throw Error([url, ...errors, feedback, error.message].filter(Boolean).join(" / "), {
      cause: error,
    });
  } finally {
    page.off("pageerror", onError);
    page.off("response", badResponse);
  }
}

export async function screenshot(page, dest, ref) {
  await page.screenshot({
    path: dest,
    scale: "device",
    caret: "hide",
    animations: "disabled",
    omitBackground: true,
  });
  await captureControls(page, dest, ref);
  if (ref) {
    const swatches = await page.locator("[data-kit-swatch]").evaluateAll((elements) =>
      elements.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return { name: node.dataset.kitSwatch, x: x + width / 2, y: y + height / 2 };
      }),
    );
    if (swatches.length)
      await writeFile(join(dest, "..", "swatches.json"), JSON.stringify(swatches, null, 2));
  }
}
