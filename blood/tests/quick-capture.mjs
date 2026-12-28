// The native-only overlay owns its own window, at the same fixed size in
// every parent layout. Reuse an existing hidden overlay between captures.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { repo, isolated } from "./host.mjs";
import { managedExchangeBudget } from "./capture-budget.mjs";
import { encodeMetalCapture } from "./metal-capture.mjs";
import { captureControls } from "./visual-controls.mjs";
import { inspectCapture } from "./ui-diff.mjs";

const [manifest, themes] = process.argv.slice(2);
const session = JSON.parse(await readFile(manifest, "utf8"));
assert.equal(session.mode, "mock");
assert.equal(session.state, "ready");
assert.equal(await realpath(session.repoRoot), await realpath(repo));
assert.equal(await realpath(session.root), await realpath(dirname(manifest)));
const work = await mkdtemp(join(repo, "tmp/blood/quick-"));
const browser = await chromium.connectOverCDP("http://127.0.0.1:" + session.cdpPort);
const context = browser.contexts()[0];
const main = context.pages().find((p) => p.url() === session.appUrl);
const width = 560,
  height = 470;
let panel, cdp;
try {
  assert.ok(main);
  assert.equal(await main.evaluate(() => window.__poracodeSmokeNative?.version), 2);
  const plans = [];
  const root = resolve(repo, "tmp/pr-shots/blood/quick-composer");
  for (const theme of themes.split(",")) {
    assert.ok(["dark", "light"].includes(theme));
    const folder = join(root, theme, "560x470");
    await mkdir(folder, { recursive: true });
    const file = join(folder, process.platform === "darwin" ? "desktop.metal.png" : "desktop.png");
    plans.push({
      scene: "quick-composer",
      width,
      height,
      theme,
      file,
      tree: join(folder, "desktop.json"),
    });
  }
  const env = isolated(work);
  env.PORACODE_CAPTURE_SET = join(work, "plans.json");
  await writeFile(env.PORACODE_CAPTURE_SET, JSON.stringify(plans));
  await managedExchangeBudget(session.root)(async () => {
    const address = await main.evaluate(() => window.poracode.getManagedLoopbackBootstrap());
    const url = new URL(address.pairingUrl);
    assert.ok(url.hostname === "127.0.0.1" && url.origin === new URL(address.endpoint).origin);
    assert.ok(new URLSearchParams(url.hash.slice(1)).has("token"));
    const executable = join(
      repo,
      "dist/desktop-blood",
      process.platform === "win32" ? "Poracode.exe" : "Poracode",
    );
    const result = spawnSync(executable, ["--scene", "remote", "--snap", plans[0].file], {
      cwd: work,
      env,
      input: url.href,
      timeout: 34000,
    });
    assert.equal(result.status, 0, result.stderr?.toString().slice(0, 320));
    assert.ok(result.stdout.toString().includes("Managed session connected."));
  });
  for (const candidate of context.pages()) {
    if (candidate !== main && (await candidate.locator(".quick-composer-root").count())) {
      panel = candidate;
      await panel.evaluate(() => window.poracode.dismissQuickComposer());
      break;
    }
  }
  const ready = panel ? Promise.resolve(panel) : context.waitForEvent("page", { timeout: 7500 });
  await main.evaluate(() => window.__poracodeSmokeNative.toggleQuickComposer());
  panel = await ready;
  panel.setDefaultTimeout(7500);
  cdp = await context.newCDPSession(panel);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const stable = panel.locator(".quick-composer-root--idle .quick-composer-frame");
  await stable.waitFor();
  for (const plan of plans) {
    await panel.evaluate(
      (mode) => window.__poracodeDev.stores.sharedSettings.getState().setThemeMode(mode),
      plan.theme,
    );
    await panel.waitForFunction(
      (mode) => document.documentElement.classList.contains("dark") === (mode === "dark"),
      plan.theme,
    );
    await panel.evaluate(() => document.fonts.ready.then(() => true));
    await stable.getByRole("textbox").first().waitFor();
    await panel.getByRole("button", { name: "Launch thread", exact: true }).waitFor();
    await panel.mouse.move(8, 8);
    await panel.waitForTimeout(330);
    await stable.waitFor();
    const box = await stable.boundingBox();
    assert.ok(
      box &&
        Math.abs(box.x - 32) < 0.1 &&
        Math.abs(box.width - 496) < 0.1 &&
        Math.abs(box.y + box.height - 438) < 0.1,
    );
    const dir = dirname(plan.file),
      ref = join(dir, "electron.png"),
      after = join(dir, "desktop.png");
    await panel.screenshot({ path: ref, omitBackground: true });
    await captureControls(panel, ref, true);
    // UPSTREAM(bloodheroui/metal-png): Quick Composer normalizes a translucent capture before inspecting it.
    if (process.platform === "darwin") await encodeMetalCapture(plan.file, after);
    const result = await inspectCapture([ref, after], join(dir, "electron-native"), 2);
    console.log(
      "Quick Composer",
      plan.theme,
      "exit=" + result.status,
      result.review.report.split("\n").slice(0, 2).join(" "),
      "strict",
      result.strict.missingStatus,
      "strict-ui",
      result.perceptualExit,
      result.colors.report,
      ...result.colors.map,
      "pixels",
      result.strict.summary.active_diff_px,
    );
    if (result.auditStatus) process.exitCode = 2;
  }
} finally {
  if (cdp) {
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await cdp.detach().catch(() => {});
  }
  if (panel) await panel.evaluate(() => window.poracode.dismissQuickComposer()).catch(() => {});
  await browser.close();
  await rm(work, { recursive: true, force: true });
}
