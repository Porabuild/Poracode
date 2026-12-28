import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { chromium } from "playwright";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";

async function activate(page, label) {
  const button = page.getByRole("button", { name: label, exact: true }).first();
  await button.focus();
  await page.keyboard.press("Enter");
}

await test("Wasm opens a real shell, accepts focused keys and returns an ACK before resize and close", async () => {
  await standalone(async ({ env, dir, link }) => {
    const browser = await chromium.launch();
    try {
      const project = join(dir, "Harbor");
      execFileSync("git", ["init", "--quiet", project], { cwd: dir, env });
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        locale: "en-US",
      });
      const received = Promise.withResolvers();
      const names = [];
      const failures = [];
      let output = "";
      page.on("pageerror", (e) => failures.push(e.name));
      page.on("websocket", (ws) => {
        ws.on("framesent", ({ payload }) => {
          names.push(JSON.parse(payload).type);
        });
        ws.on("framereceived", ({ payload }) => {
          const value = JSON.parse(payload);
          if (value.type !== "terminal-output") return;
          output = (output + value.data).slice(-4096);
          if (output.includes("WASM-OK")) received.resolve();
        });
      });
      await page.goto(link);
      await activate(page, "Add Project");
      await chooseFolder(page);
      await page.getByRole("textbox", { name: "Folder path on the server" }).fill(project);
      await registerFolder(page, project, () => activate(page, "Add Project"));
      const resize = page.waitForResponse((r) => r.url().endsWith("/terminal/resize"));
      await activate(page, "Open terminal");
      assert.equal((await resize).status(), 200);
      assert.ok(names.includes("terminal-watch"));
      assert.ok(names.includes("terminal-watch-baseline-ack"));
      await page.mouse.click(645, 225);
      const command =
        process.platform === "win32" ? "Write-Output ('WASM-'+'OK')" : "printf 'WASM-%s\\n' OK";
      await page.keyboard.type(command);
      await page.keyboard.press("Enter");
      let timeout;
      try {
        await Promise.race([
          received.promise,
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(Error("No server echo for typed command")), 10000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      assert.ok(names.includes("terminal-input"));
      const closed = page.waitForResponse((r) => r.url().endsWith("/terminal/close"));
      await activate(page, "Close terminal");
      assert.equal((await closed).status(), 200);
      await page.getByRole("button", { name: "Close terminal" }).waitFor({ state: "detached" });
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
});
