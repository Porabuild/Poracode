// Compare the real Select trigger at the responsive type breakpoint
// and on both sides of the phone shell transition.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { buildDir, serve } from "./server.mjs";
import { browserFor, kitPage, mount, windowFor, urlFor } from "./capture.mjs";

await test("native Select sizes follow the renderer independently of compact web", async (t) => {
  await mkdir(buildDir, { recursive: true });
  const dir = await mkdtemp(join(buildDir, "narrow-form-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const http = await serve();
  t.after(() => http.close());
  for (const source of ["electron", "react"]) {
    const native = source === "electron";
    const base = {
      scene: "kit-inputs",
      variant: "main",
      width: 1280,
      height: 844,
      dpr: 2,
      theme: "light",
      backend: "canvas",
    };
    const controller = native
      ? await windowFor(base, urlFor(http.url, base, source), join(dir, "electron"))
      : await browserFor("canvas");
    try {
      const page = native ? controller.page : await kitPage(controller, base);
      const cdp = await page.context().newCDPSession(page);
      for (const width of [390, 639, 640, 767, 768, 1280]) {
        const phone = !native && width < 768;
        const job = {
          ...base,
          width,
          surface: native ? "electron" : phone ? "mobile-pwa" : "desktop-pwa",
        };
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: job.height,
          deviceScaleFactor: job.dpr,
          mobile: false,
        });
        await mount(page, http.url, job, source);
        const metrics = await page.evaluate(() => {
          const trigger = document.querySelector('[data-slot="select-trigger"]');
          const input = document.querySelector('input[aria-label="Name"]');
          const button = document.querySelector(".form-field");
          const root = trigger.parentElement;
          const selectors = [180, 200].map((size) => {
            root.classList.remove("w-[180px]", "w-[200px]");
            root.classList.add("w-[" + size + "px]", "shrink-0");
            const { width: w, height: h } = trigger.getBoundingClientRect();
            return [
              w,
              h,
              getComputedStyle(trigger.querySelector('[data-slot="select-value"]')).fontSize,
            ];
          });
          return {
            compact: document.documentElement.hasAttribute("data-compact-layout"),
            sheet: !!trigger.closest(".m-field-picker"),
            selectors,
            input: [input.getBoundingClientRect().height, getComputedStyle(input).fontSize],
            button: button.getBoundingClientRect().height,
          };
        });
        const height = phone ? 44 : width < 640 ? 40 : 36;
        const field = phone ? 44 : width < 768 ? 40 : 36;
        const font = width < 640 ? "16px" : "14px";
        assert.deepEqual(
          metrics,
          {
            compact: phone,
            sheet: phone,
            selectors: [
              [180, height, font],
              [200, height, font],
            ],
            input: [field, phone ? "16px" : font],
            button: field,
          },
          source + " at " + width + "px",
        );
      }
    } finally {
      await controller.close();
    }
  }
});
