import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { chromium } from "playwright";
import { standalone, repo } from "./host.mjs";

test("one live host converges native, desktop browser and compact Wasm projections", async () => {
  await standalone(async ({ env, dir, link, pair }) => {
    const native = join(dir, "Harbor");
    const web = join(dir, "Magnolia");
    for (const project of [native, web]) {
      execFileSync("git", ["init", "--quiet", project], { env, cwd: dir });
    }
    // A standalone lease must not fall through to an independent managed writer.
    const app = join(
      repo,
      "dist/desktop-blood",
      process.platform === "win32" ? "Poracode.exe" : "Poracode",
    );
    const attempt = spawnSync(app, ["--snap", join(dir, "refused.png")], {
      env,
      cwd: dir,
      timeout: 10000,
    });
    assert.equal(attempt.status, 1);
    assert.match(attempt.stderr.toString(), /in use/u);
    const browser = await chromium.launch();
    let probe, exit;
    try {
      const failures = [];
      const pages = [];
      for (const width of [1440, 390]) {
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
        });
        page.on("pageerror", (e) => failures.push(e.name));
        page.on("response", (response) => {
          if (response.status() >= 400)
            failures.push([new URL(response.url()).pathname, response.status()]);
        });
        await page.goto(width === 390 ? pair() : link);
        await page.getByRole("button", { name: "New thread", exact: true }).first().waitFor();
        pages.push(page);
      }
      const [desktop] = pages;
      await desktop.getByRole("button", { name: "Add Project", exact: true }).first().focus();
      await desktop.keyboard.press("Enter");
      await desktop.getByRole("textbox", { name: "Folder path on the server" }).fill(web);
      await desktop.getByRole("button", { name: "Add Project", exact: true }).last().focus();
      const executable = join(
        repo,
        "tmp/blood",
        process.platform === "win32" ? "live.exe" : "live",
      );
      probe = spawn(executable, [], { env, cwd: dir, timeout: 30000, killSignal: "SIGKILL" });
      exit = once(probe, "close");
      let out = "",
        error = "";
      probe.stdout.on("data", (chunk) => {
        out += chunk;
      });
      probe.stderr.on("data", (chunk) => {
        error += chunk;
      });
      probe.stdin.end(JSON.stringify({ link: pair(), native, web }));
      const first = await Promise.race([once(probe.stdout, "data"), exit]);
      assert.equal(first[0]?.toString().trim().split("\n")[0], "ready", error);
      const receipt = desktop.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/projects/command",
      );
      await desktop.keyboard.press("Enter");
      const reply = await receipt;
      assert.equal(reply.status(), 200);
      const result = await reply.json();
      assert.ok(result.projects.some((project) => project.name === "Magnolia"));
      const [status] = await exit;
      assert.equal(status, 0, error.slice(0, 200));
      assert.ok(out.includes("PASS live projection and authoritative recovery"));
      for (const page of pages) {
        for (const name of ["Harbor", "Magnolia"]) {
          await page.getByRole("button", { name, exact: true }).first().waitFor();
        }
      }
      assert.deepEqual(failures, []);
    } finally {
      if (probe && probe.exitCode === null && probe.signalCode === null) {
        probe.kill();
        await exit;
      }
      await browser.close();
    }
  });
});
