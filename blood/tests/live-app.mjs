// A disposable Rust host serving the built Blood Web client (or the React PWA
// reference) to fresh Chromium contexts. Everything runs with mock agents.
import { strict as assert } from "node:assert";
import { access } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { chromium } from "playwright";
import { DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY } from "../packages/app_web/browser/font-access.js";
import { exchangeBudget } from "./capture-budget.mjs";
import { repo, standalone } from "./host.mjs";
import { isCompact } from "./live-rules.mjs";
import { settleReference } from "./visual-controls.mjs";

const REFERENCE_ROOT = join(repo, "tmp/blood/pwa");
const RESET_PATH = "/__parity_reset";

export async function requireBuilds({ reference = false } = {}) {
  const needed = [
    ["dist/web-blood/index.html", "python3 blood/scripts/build.py web"],
    [
      "dist/desktop-blood/libexec/poracode-hostd" + (process.platform === "win32" ? ".exe" : ""),
      "python3 blood/scripts/build.py desktop",
    ],
    ...(reference ? [["tmp/blood/pwa/index.html", "visual_parity.py --compare-reference"]] : []),
  ];
  for (const [file, command] of needed)
    await access(join(repo, file)).catch(() => {
      throw Error("Missing " + file + ". Build it first: " + command);
    });
}

// `run` receives `open(options)`, which returns a paired, settled client.
export async function liveApp(run) {
  await standalone(
    async (host) => {
      const browser = await chromium.launch();
      const clients = new Set();
      try {
        // All loopback clients share the host's pairing quota.
        const budget = exchangeBudget(host.dir);
        const open = async (options) => {
          const client = await openClient(browser, host, budget, options);
          clients.add(client);
          const { close } = client;
          client.close = () => {
            clients.delete(client);
            return close();
          };
          return client;
        };
        await run({ open });
      } finally {
        // Teardown must not skip the browser or replace the run's own error.
        try {
          for (const client of clients) await client.close().catch(() => {});
        } finally {
          await browser.close().catch(() => {});
        }
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

async function serveReference(context, origin) {
  await context.grantPermissions(["local-network-access"], { origin });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (/^\/(?:api|\.well-known|oauth)\//u.test(path) || path === "/ws") return route.continue();
    const local = resolve(REFERENCE_ROOT, path === "/" ? "index.html" : path.slice(1));
    if (!local.startsWith(REFERENCE_ROOT + sep)) return route.abort();
    return route.fulfill({ path: local });
  });
}

async function openClient(browser, host, budget, options) {
  const {
    width,
    height,
    dpr = 1,
    theme = "dark",
    reducedMotion = "no-preference",
    reference = false,
    clock = false,
    init,
    // Blood copies its painted text runs on every frame when asked.
    captureLayout = false,
    // A checker that reports the breakpoint itself passes false.
    strictBreakpoint = true,
  } = options;
  const origin = new URL(host.url).origin;
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: dpr,
    colorScheme: theme,
    reducedMotion,
    serviceWorkers: "block",
  });
  try {
    if (reference) await serveReference(context, origin);
    // Registered last so it wins over the reference catch-all. It gives a
    // same-origin document without app code, where storage can be rewritten.
    await context.route(origin + RESET_PATH, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const failures = [];
    page.on("pageerror", (error) => failures.push(error.message.slice(0, 200)));
    await page.addInitScript(
      ({ key, mode, layout }) => {
        localStorage.setItem(key, "dismissed");
        localStorage.setItem("poracode-shared-settings", JSON.stringify({ themeMode: mode }));
        if (layout) window.__captureBloodLayout = true;
      },
      {
        key: DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY,
        mode: theme,
        layout: captureLayout && !reference,
      },
    );
    if (init) await page.addInitScript(init);
    if (clock) await page.clock.install();
    const client = { page, reference, dpr, failures, strictBreakpoint };
    const ready = () =>
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agent-statuses", {
        timeout: 20000,
      });
    await budget(async () => {
      await Promise.all([ready(), page.goto(host.pair(), { waitUntil: "domcontentloaded" })]);
    });
    await settle(client);
    const snapshot = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    // Reload into the state right after pairing. The session itself lives in
    // IndexedDB and survives.
    client.reset = async () => {
      await page.goto(origin + RESET_PATH);
      await page.evaluate((entries) => {
        localStorage.clear();
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
      }, snapshot);
      await Promise.all([ready(), page.goto(origin + "/", { waitUntil: "domcontentloaded" })]);
      await settle(client);
    };
    client.close = () => context.close();
    return client;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

// Wait until two consecutive frames match, so captures do not race loading.
export async function stableFrame(page, { interval = 150, attempts = 40 } = {}) {
  let previous = await page.screenshot();
  for (let i = 0; i < attempts; i++) {
    await page.waitForTimeout(interval);
    const next = await page.screenshot();
    if (next.equals(previous)) return true;
    previous = next;
  }
  return false;
}

export async function settle(client) {
  const { page, strictBreakpoint } = client;
  const { width } = page.viewportSize();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page
    .waitForFunction(
      (compact) => document.documentElement.hasAttribute("data-compact-layout") === compact,
      isCompact(width),
    )
    .catch((error) => {
      // A stuck breakpoint is then a finding for the caller, with a screenshot.
      if (strictBreakpoint || error.name !== "TimeoutError") throw error;
    });
  if (client.reference) await settleReference(page);
  await stableFrame(page);
  assert.equal(new URL(page.url()).hash, "", "The pairing token must be consumed");
}

export function locate(page, role, name) {
  return page
    .getByRole(role, { name, exact: typeof name === "string" })
    .filter({ visible: true })
    .first();
}

// `settled` says the screen already holds still, so the wait can be skipped.
export async function centerOf(page, role, name, { settled = false } = {}) {
  const target = locate(page, role, name);
  await target.waitFor();
  // A menu or sheet can still be sliding in; its painted rows are what take the
  // click, so read the position only once the screen holds still.
  if (!settled) await stableFrame(page);
  const rect = await target.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0, "No box for " + role + " " + name);
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

// Blood's DOM controls are transparent to pointers, so hit the painted rectangle.
export async function press(page, name, role = "button") {
  const { x, y } = await centerOf(page, role, name);
  await page.mouse.click(x, y);
}
