// An unpaired browser must not start a desktop owner or need a credential.
// Serve the two packaged clients at the same isolated loopback origin.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { openWeb, waitForSurface } from "./web.mjs";
import { captureControls, settleReference } from "./visual-controls.mjs";
import { sheet, webScale } from "./compare.mjs";

const [dimensions, themeList, requests] = process.argv.slice(2);
const referenceRoot = resolve("tmp/blood/pwa");
const output = resolve("tmp/pr-shots/blood");
const scan = "Scan the desktop pairing code with the camera";
const manual = "Other ways to connect";
const button = (page, name) =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();

async function capture(browser, endpoint, reference, viewport, theme, scene, directory) {
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: webScale(viewport.width),
    colorScheme: theme,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const errors = [];
  page.setDefaultTimeout(7500);
  page.on("pageerror", (error) => errors.push(error.name));
  await page.addInitScript(
    ({ mode, blood }) => {
      if (blood) window.__captureBloodLayout = true;
      localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode: mode }));
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          async getUserMedia() {
            throw new DOMException("", "NotAllowedError");
          },
        },
      });
    },
    { mode: theme, blood: !reference },
  );
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(endpoint).origin) return route.abort();
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/oauth/"))
      return route.abort();
    if (!reference) return route.continue();
    const local = resolve(
      referenceRoot,
      url.pathname === "/" ? "index.html" : url.pathname.slice(1),
    );
    if (!local.startsWith(referenceRoot + "/")) return route.abort();
    return route.fulfill({ path: local });
  });
  async function activate(name) {
    const target = button(page, name);
    if (reference) return target.click();
    const box = await target.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
  try {
    await page.goto(endpoint, { waitUntil: "domcontentloaded" });
    if (!reference) await waitForSurface(page);
    if (viewport.width < 768) await button(page, manual).waitFor();
    else await button(page, "Connect").waitFor();
    if (scene === "pair-manual") {
      await activate(manual);
      await button(page, "Connect").waitFor();
    } else if (scene === "pair-camera-blocked") {
      await activate(scan);
      await button(page, "Paste pairing link").waitFor();
      await button(page, "Choose a photo").waitFor();
    }
    await page.mouse.move(viewport.width - 2, 2);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    if (reference) await settleReference(page);
    await page.waitForTimeout(360);
    assert.deepEqual(errors, []);
    const file = join(directory, reference ? "react.png" : "wasm.png");
    await page.screenshot({ path: file });
    await captureControls(page, file, reference);
    return { file, scene, theme, label: reference ? "React PWA" : "Blood Wasm" };
  } finally {
    await page.close();
  }
}
await openWeb(async (browser, endpoint) => {
  for (const size of dimensions.split(",")) {
    const [width, height] = size.split("x").map(Number);
    const viewport = { width, height };
    for (const theme of themeList.split(",")) {
      for (const scene of requests.split(",")) {
        if (width >= 768 && scene !== "pair-browser") continue;
        const path = join(output, scene, theme, size);
        await mkdir(path, { recursive: true });
        const shots = [];
        for (const ref of [true, false])
          shots.push(await capture(browser, endpoint, ref, viewport, theme, scene, path));
        const title = [scene, theme, size].join(" · ");
        // The live camera overlay is black in either theme.
        const tone = scene === "pair-camera-blocked" ? "dark" : theme;
        console.log(
          title,
          JSON.stringify(
            await sheet(path, title, shots, tone, {
              ...viewport,
              bottomSheet: scene === "pair-manual",
            }),
          ),
        );
      }
    }
  }
});
