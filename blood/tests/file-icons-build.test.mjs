import { strict as assert } from "node:assert";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";

await test("desktop and installable Web ship identical file icon packs with the upstream notice", async () => {
  const desktop = new URL("../../dist/desktop-blood/", import.meta.url);
  const web = new URL("../../dist/web-blood/", import.meta.url);
  const [key] = await readdir(new URL("assets/", web));
  const bundle = new URL("assets/" + key + "/", web);
  const pack = await readFile(new URL("file-marks.pack", bundle));
  assert.ok(pack.byteLength > 0 && pack.byteLength <= 8388608);
  assert.deepEqual(pack, await readFile(new URL("file-marks.pack", desktop)));
  const notice = await readFile(
    new URL("../../node_modules/material-icon-theme/LICENSE", import.meta.url),
  );
  for (const base of [desktop, bundle]) {
    assert.deepEqual(await readFile(new URL("MATERIAL-ICON-THEME-LICENSE.txt", base)), notice);
  }
  const sw = await readFile(new URL("service-worker.js", web), "utf8");
  assert.ok(sw.includes("./assets/" + key + "/file-marks.pack"));
  assert.ok(sw.includes("./assets/" + key + "/MATERIAL-ICON-THEME-LICENSE.txt"));
});

await test("the versioned Web icon atlas is local, independent of host URLs, and available offline", async () => {
  await openWeb(async (browser, endpoint) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
    });
    try {
      const page = await context.newPage();
      const hits = [];
      page.on("request", (req) => {
        if (req.url().endsWith("/file-marks.pack")) hits.push(req.url());
      });
      await page.goto(endpoint);
      await waitForSurface(page);
      const url = await page.evaluate(async () => {
        const base = document.querySelector('script[type="module"]').src;
        const pack = new URL("./file-marks.pack", base);
        await navigator.serviceWorker.ready;
        if (!(await caches.match(pack.href))) throw Error("Missing file icon precache");
        return pack.href;
      });
      assert.deepEqual(hits, [url]);
      assert.ok(url.startsWith(endpoint + "assets/"));
      await context.setOffline(true);
      await page.reload();
      await waitForSurface(page);
      assert.equal(hits.at(-1), url);
    } finally {
      await context.close();
    }
  });
});

// Resolve the same local build metadata as fileIcons.test.ts. All file
// types use one pack in this client, relative to the installed script.
await test("local, relative and hosted icon URLs keep their build prefix", async () => {
  const { build } = await import("esbuild");
  const { fileURLToPath } = await import("node:url");
  const reference = fileURLToPath(
    new URL("../../src/renderer/components/common/fileIcons.ts", import.meta.url),
  );
  const app = new URL("../../dist/web-blood/", import.meta.url);
  const index = await readFile(new URL("index.html", app), "utf8");
  const [hash] = await readdir(new URL("assets/", app));
  const samples = [
    ["component.tsx", false, "react_ts"],
    ["unknown.bad-extension", false, "file"],
    ["src", true, "folder-src"],
    ["unknown-folder", true, "folder"],
  ];
  await openWeb(async (browser, endpoint) => {
    for (const [base, marker, prefix] of [
      ["./", true, "/"],
      ["./", false, "./"],
      ["/hosted/", true, "/hosted/"],
    ]) {
      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        const probe = await build({
          entryPoints: [reference],
          bundle: true,
          format: "esm",
          platform: "browser",
          write: false,
          define: { "import.meta.env.BASE_URL": JSON.stringify(base) },
        });
        const page = await context.newPage();
        const mounted = new URL(prefix, endpoint);
        const html = marker
          ? index.replace("<head>", '<head><meta name="poracode-build-asset-base" content="/" />')
          : index;
        const packs = [];
        await page.route(endpoint + "**", async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === mounted.pathname) {
            await route.fulfill({ contentType: "text/html", body: html });
            return;
          }
          if (url.pathname.endsWith("/resolver.js")) {
            await route.fulfill({
              contentType: "text/javascript",
              body: probe.outputFiles[0].text,
            });
            return;
          }
          if (url.pathname.endsWith("/file-marks.pack")) packs.push(url.href);
          if (!url.pathname.startsWith(mounted.pathname)) return route.abort();
          const local = new URL(url.pathname.slice(mounted.pathname.length), endpoint);
          const response = await route.fetch({ url: local.href });
          await route.fulfill({ response });
        });
        await page.goto(mounted.href);
        await waitForSurface(page);
        assert.deepEqual(packs, [new URL("assets/" + hash + "/file-marks.pack", mounted).href]);
        const values = await page.evaluate(async (rows) => {
          const icons = await import(new URL("./resolver.js", location.href).href);
          return rows.map(([name, folder]) => icons.getEntryIconUrl(name, folder));
        }, samples);
        assert.deepEqual(
          values,
          samples.map(([, , id]) => prefix + "assets/material-icons/" + id + ".svg"),
        );
      } finally {
        await context.close();
      }
    }
  });
});
