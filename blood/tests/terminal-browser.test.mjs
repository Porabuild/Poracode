import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { chromium } from "playwright";
import { chooseFolder, projectContext, registerFolder } from "./project-session.mjs";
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
      const acknowledged = Promise.withResolvers();
      const starts = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/api/terminal/start") starts.push(req.postDataJSON());
      });
      const failures = [];
      let output = "";
      page.on("pageerror", (e) => failures.push(e.name));
      page.on("websocket", (ws) => {
        ws.on("framesent", ({ payload }) => {
          const message = JSON.parse(payload);
          names.push(message.type);
          if (message.type === "terminal-watch-baseline-ack") acknowledged.resolve(message.id);
        });
        ws.on("framereceived", ({ payload }) => {
          const value = JSON.parse(payload);
          if (value.type !== "terminal-output") return;
          output = (output + value.data).slice(-4096);
          if (output.includes("WASM-OK")) received.resolve();
        });
      });
      const described = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/host/describe",
      );
      await page.goto(link);
      const host = await described;
      assert.equal(host.status(), 200);
      assert.equal((await host.json()).capabilities.browserPanel, false);
      await activate(page, "Add Project");
      await chooseFolder(page);
      await page.getByRole("textbox", { name: "Folder path on the server" }).fill(project);
      await registerFolder(page, project, () => activate(page, "Add Project"), { clean: true });
      assert.equal(
        await page.getByRole("button", { name: "Open browser", exact: true }).count(),
        0,
      );
      assert.ok(!names.includes("browser-watch"));
      await projectContext(page);
      await activate(page, "Open terminal");
      const tab = page.getByRole("button", { name: "Close tab", exact: true });
      await tab.waitFor();
      let ackDeadline;
      try {
        const owner = await Promise.race([
          acknowledged.promise,
          new Promise((_, reject) => {
            ackDeadline = setTimeout(
              () => reject(Error("The host did not receive a terminal baseline ACK")),
              10000,
            );
          }),
        ]);
        assert.equal(starts.length, 1);
        assert.equal(owner, starts[0].shellId);
      } finally {
        clearTimeout(ackDeadline);
      }
      assert.ok(names.includes("terminal-watch"));
      assert.ok(names.indexOf("terminal-watch-baseline-ack") > names.indexOf("terminal-watch"));
      assert.ok(starts[0].initialSize.cols > 20 && starts[0].initialSize.rows > 5);
      // The panel starts at its measured size. Change both axes so the
      // host must process a real resize after the initial snapshot.
      const resize = page.waitForResponse((r) => r.url().endsWith("/terminal/resize"));
      const viewport = { width: 1120, height: 704 };
      await page.setViewportSize(viewport);
      const resized = await resize;
      assert.equal(resized.status(), 200);
      const size = resized.request().postDataJSON();
      assert.equal(
        new URL(resized.url()).pathname,
        "/api/threads/" + encodeURIComponent(starts[0].shellId) + "/terminal/resize",
      );
      assert.ok(size.cols < starts[0].initialSize.cols && size.rows < starts[0].initialSize.rows);
      const position = await tab.boundingBox();
      assert.ok(position && position.y > viewport.height / 2);
      await page.mouse.click(
        Math.floor(viewport.width * 0.7),
        Math.floor(position.y + position.height / 2),
      );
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
      await activate(page, "Close tab");
      const end = await closed;
      assert.equal(end.status(), 200);
      assert.equal(
        new URL(end.url()).pathname,
        "/api/threads/" + encodeURIComponent(starts[0].shellId) + "/terminal/close",
      );
      await tab.waitFor({ state: "detached" });
      assert.equal(starts.length, 1);
      assert.deepEqual(failures, []);
    } finally {
      await browser.close();
    }
  });
});
