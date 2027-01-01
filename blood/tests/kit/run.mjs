// Called by visual_parity.py under the shared browser/build gate.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shots, buildDir, serve } from "./server.mjs";
import { browserFor, kitPage, mount, native, screenshot, urlFor, windowFor } from "./capture.mjs";
import { pairedStates } from "../kit-paired.mjs";
import { compare } from "./compare.mjs";
import { publishIndex } from "./gallery.mjs";
import { browserStates, nativeStates, webStates } from "./states.mjs";

const requested = JSON.parse(process.argv[2]);
import registry from "./registry.json" with { type: "json" };

function scenarios() {
  const casesToRun = [];
  for (const scene of requested.scenes) {
    assert.ok(Object.hasOwn(registry, scene), "No kit scenario " + scene);
    const variants = requested.variants ?? Object.keys(registry[scene]);
    assert.ok(
      variants.every((variant) => Object.hasOwn(registry[scene], variant)),
      "Unregistered variant",
    );
    for (const variant of variants)
      for (const theme of requested.themes)
        for (const surface of requested.surfaces) {
          const desktop = surface === "electron";
          const small = surface === "mobile-pwa";
          const sizes = requested.sizes ?? [small ? "390x844" : "1280x800"];
          for (const size of sizes) {
            const [width, height] = size.split("x").map(Number);
            if (!desktop && width < 768 !== small) continue;
            for (const backend of desktop ? ["metal"] : requested.backends) {
              const dpr = small ? 3 : 2;
              const dir = join(shots, scene, variant, surface, theme, size, backend);
              casesToRun.push({
                scene,
                variant,
                theme,
                width,
                height,
                dpr,
                dir,
                surface,
                backend,
                ref: join(dir, "reference.png"),
                after: join(dir, "blood.png"),
              });
            }
          }
        }
  }
  assert.ok(casesToRun.length > 0, "No matching fixture surfaces");
  return casesToRun;
}

async function live(jobs, temp) {
  const http = await serve();
  try {
    for (const job of jobs) await mkdir(job.dir, { recursive: true });
    const mac = jobs.filter((j) => j.surface === "electron");
    if (mac.length) {
      await native(mac, join(temp, "native"));
      // Isolate reference state across scene and theme changes. Keep every
      // remount and interaction in that scenario on the same renderer so
      // a changing reference frame still fails its own stability check.
      for (const [index, job] of mac.entries()) {
        const electron = await windowFor(
          job,
          urlFor(http.url, job, "electron"),
          join(temp, "electron-" + index),
        );
        try {
          await mount(electron.page, http.url, job, "electron");
          await screenshot(electron.page, job.ref, true);
          job.states = [
            ...(await browserStates(electron.page, http.url, job, "electron")),
            ...(await nativeStates(job, temp)),
          ];
        } finally {
          await electron.close();
        }
      }
    }
    const web = jobs.filter((j) => j.surface !== "electron");
    const backends = new Set(web.map((j) => j.backend));
    // A separate reference browser also keeps the Wasm page independent
    // of the pointer, focus and time used by the React state checks.
    for (const backend of web.length ? ["react", ...backends] : []) {
      const ref = backend === "react";
      const source = ref ? "react" : "wasm";
      const browser = await browserFor(backend);
      try {
        for (const job of web.filter((j) => ref || j.backend === backend)) {
          const page = await kitPage(browser, job, false, source);
          try {
            await mount(page, http.url, job, source);
            await screenshot(page, ref ? job.ref : job.after, ref);
          } finally {
            await page.close();
          }
          job.states ??= [];
          job.states.push(...(await webStates(browser, http.url, job, source)));
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await http.close();
  }
}

const jobs = scenarios();
const temp = await mkdtemp(join(buildDir, "run-"));
try {
  await live(jobs, temp);
  const results = [];
  for (const job of jobs) {
    const row = await compare(job);
    row.pairedStates = await pairedStates(job, registry[job.scene][job.variant]);
    if (row.pairedStates.some((s) => s.status !== 0)) {
      row.stateExit = 2;
      console.log(
        "Paired state failures",
        job.scene,
        job.variant,
        job.surface,
        job.theme,
        row.pairedStates
          .filter((s) => s.status !== 0)
          .map(({ name, state, fill }) => ({ name, state, fill })),
      );
    }
    await writeFile(join(job.dir, "gate.json"), JSON.stringify(row, null, 2) + "\n");
    results.push(row);
  }
  await writeFile(join(buildDir, "latest.json"), JSON.stringify(results, null, 2) + "\n");
  await publishIndex();
  if (
    results.some(
      (row) =>
        (row.visualExit !== 0 && !row.reviewedEdge && !row.reviewedRank) ||
        row.stateExit !== 0 ||
        row.unknownReferenceFailure,
    )
  )
    process.exitCode = 2;
} finally {
  await rm(temp, { recursive: true, force: true });
}
