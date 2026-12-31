import { strict as assert } from "node:assert";
import { readFile } from "node:fs";
import { createServer } from "node:http";
import { extname } from "node:path";
import { chromium } from "playwright";

const types = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

export async function openWeb(fn, browserOptions = {}) {
  const root = new URL("../../dist/web-blood/", import.meta.url);
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    if (
      !/^(?:(?:assets\/[a-f0-9]+(?:\/locales)?|icons)\/)?[\w.-]+$/u.test(name) ||
      name.startsWith(".")
    )
      return res.writeHead(404).end();
    readFile(new URL(name, root), (error, file) => {
      if (error) res.writeHead(404).end();
      else res.writeHead(200, { "content-type": types[extname(name)] ?? "text/plain" }).end(file);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser = await chromium.launch(browserOptions);
    const errors = [];
    browser.on("context", (context) => {
      context.on("weberror", (error) => errors.push(error.error().message));
    });
    await fn(browser, endpoint);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function waitForSurface(page) {
  await page.waitForSelector("#access button, #error:not([hidden])", {
    state: "attached",
    timeout: 10000,
  });
  assert.equal(await page.locator("#error").textContent(), "");
}
