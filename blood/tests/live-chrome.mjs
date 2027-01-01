import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { repo, isolated } from "./host.mjs";
import { windowGeometry, chromeDelta } from "./chrome-geometry.mjs";
import { contactSheet } from "./contact-sheet.mjs";
import { inspectPair, strictKitExit } from "./ui-diff.mjs";
import { managedExchangeBudget } from "./capture-budget.mjs";

const [manifest, probe] = process.argv.slice(2);
const session = JSON.parse(await readFile(manifest, "utf8"));
assert.equal(session.mode, "mock");
assert.equal(session.state, "ready");
assert.equal(session.root, dirname(manifest));
assert.equal(dirname(dirname(probe)), session.root);
const pair = managedExchangeBudget(session.root);
const work = dirname(probe);
const root = join(repo, "tmp/pr-shots/blood-live");
const windowInfo = (pid, action = "focus") =>
  JSON.parse(execFileSync(probe, [String(pid), action], { timeout: 5000 }));
const browser = await chromium.connectOverCDP("http://127.0.0.1:" + session.cdpPort);
const page = browser
  .contexts()
  .flatMap((c) => c.pages())
  .find((p) => p.url() === session.appUrl);

async function shot(pid, file, theme, collapsed) {
  const { id, bounds } = windowInfo(pid);
  assert.ok(Number.isSafeInteger(id) && id > 0);
  execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(id), file], { timeout: 10000 });
  const measured = await windowGeometry(file, bounds, theme, collapsed);
  await writeFile(file.replace(/\.png$/u, ".json"), JSON.stringify(measured.controls));
  return { ...measured, bounds, id };
}

async function capture(theme, child, collapsed, prior) {
  const bounds = windowInfo(child.pid).bounds;
  execFileSync(
    probe,
    [String(session.appPid), "resize", String(bounds.Width), String(bounds.Height)],
    { timeout: 5000 },
  );
  await delay(350);

  const state = collapsed ? "collapsed" : "expanded";
  const dir = join(root, theme, state);
  await mkdir(dir, { recursive: true });
  const files = ["electron", "desktop"].map((name) => join(dir, name + ".png"));
  const toggle = page
    .getByRole("button", { name: collapsed ? "Hide sidebar" : "Show sidebar", exact: true })
    .first();
  if (await toggle.isVisible()) await toggle.click({ timeout: 5000 });
  await page
    .getByRole("button", { name: collapsed ? "Show sidebar" : "Hide sidebar", exact: true })
    .first()
    .waitFor({ timeout: 5000 });
  if (!collapsed) {
    await page
      .getByText("Fork smoke source", { exact: true })
      .filter({ visible: true })
      .first()
      .click({ timeout: 5000 });

    await delay(950);
  }
  await delay(600);
  const ref = await shot(session.appPid, files[0], theme, collapsed);
  const after = await shot(child.pid, files[1], theme, collapsed);
  assert.equal(ref.scale, after.scale);
  if (prior)
    assert.notDeepEqual(
      after.controls.at(-1),
      { ...prior.controls.at(-1), label: "Content header" },
      "Blood sidebar did not collapse",
    );

  const delta = chromeDelta(ref, after);
  const results = [];
  for (const profile of ["strict", "render-tolerant", "strict-ui"]) {
    const result = await inspectPair(files, join(dir, profile), ref.scale, null, profile);
    assert.equal(result.summary.analysis.uidiff_version, "1.2.5");
    results.push(
      Math.max(
        result.missingStatus,
        result.colors.colorExit,
        profile === "strict-ui" ? strictKitExit(result.summary) : 0,
      ),
    );
  }
  const report = {
    theme,
    state,
    ref,
    after,
    delta,
    uidiff: results,
    status: Math.max(...results, delta.status),
  };
  await writeFile(join(dir, "chrome.json"), JSON.stringify(report, null, 2) + "\n");
  const line = (name, v) =>
    name +
    "   lights right " +
    v.edge +
    " px   ·   gap " +
    v.gap +
    " px   ·   vertical offset " +
    v.offset.toFixed(2) +
    " px";
  await contactSheet(
    join(root, theme + "-" + state + ".png"),
    [...files, join(dir, "strict-ui/boxes.png")],
    "macOS   ·   " + theme + "   ·   " + state,
    [],
    [
      line("Electron", ref),
      line("Blood", after),
      "Δx " +
        delta.dx.toFixed(2) +
        " px   ·   Δy " +
        delta.dy.toFixed(2) +
        " px   ·   alignment " +
        (delta.status ? "FAIL" : "PASS"),
    ],
    "Electron",
    ref.scale,
  );
  console.log(theme, state, JSON.stringify(delta), "uidiff", results);
  if (report.status) process.exitCode = 2;
  return after;
}

try {
  assert.ok(page);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(
      (t) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(t),
      theme,
    );
    await page.waitForFunction(
      (t) => document.documentElement.classList.contains("dark") === (t === "dark"),
      theme,
    );
    let prior;
    for (const collapsed of [false, true]) {
      const state = collapsed ? "collapsed" : "expanded";
      const home = join(work, theme + "-" + state);
      await mkdir(home);
      prior = await pair(async () => {
        const { endpoint, pairingUrl } = await page.evaluate(() =>
          window.poracode.getManagedLoopbackBootstrap(),
        );
        const url = new URL(pairingUrl);
        assert.ok(
          url.hostname === "127.0.0.1" &&
            url.origin === new URL(endpoint).origin &&
            new URLSearchParams(url.hash.slice(1)).has("token"),
        );
        // The test binary only dispatches the production remote shell with
        // this marker. Without --snap the shell uses a standard NSWindow.
        const child = spawn(
          join(repo, "tmp/blood/kit/deep"),
          ["--scene", "remote", "--theme", theme],
          {
            env: {
              ...isolated(home),
              VISUAL_CHROME: state,
              PORACODE_CAPTURE_SET: join(home, "unused"),
            },
            cwd: home,
            stdio: ["pipe", "ignore", "pipe"],
          },
        );
        const closed = once(child, "close");
        try {
          let ready = false;
          createInterface({ input: child.stderr }).on("line", (line) => {
            if (line.includes("visual-chrome-ready")) ready = true;
          });
          child.stdin.end(url.href);
          for (let i = 0; i < 100; i++) {
            if (ready || child.exitCode !== null) break;
            await delay(100);
          }
          assert.ok(ready, "Native window did not select the seeded thread");
          await delay(600);
          assert.equal(child.exitCode, null, "Paired Blood Desktop exited");
          return await capture(theme, child, collapsed, prior);
        } finally {
          if (child.exitCode === null) child.kill();
          const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
          try {
            await closed;
          } finally {
            clearTimeout(timer);
          }
        }
      });
    }
  }
} finally {
  await browser.close();
}
