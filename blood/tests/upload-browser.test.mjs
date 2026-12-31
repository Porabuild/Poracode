import { strict as assert } from "node:assert";
import { readFile, realpath } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import sharp from "sharp";
import { standalone } from "./host.mjs";

sharp.concurrency(1);
const add = "Add attachment or capability";
const imageName = "café & #1.png";

async function withUploads(exercise, width = 390) {
  await standalone(
    async ({ link, dir }) => {
      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({
          hasTouch: width < 768,
          deviceScaleFactor: width < 768 ? 3 : 2,
          viewport: { width, height: 844 },
          serviceWorkers: "block",
        });
        const page = await ctx.newPage();
        const upload = [],
          errors = [],
          posts = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        page.on("request", (r) => {
          const url = new URL(r.url());
          if (url.pathname.startsWith("/api/files/attachment"))
            upload.push({
              path: url.pathname,
              query: url.searchParams,
              kind: r.headers()["content-type"],
            });
        });
        await ctx.route(/^https:/u, (r) => r.abort());
        await ctx.route("**/api/threads/*/send", (route) => {
          posts.push(route.request().postDataJSON());
          return route.fulfill({ status: 409, json: { code: "thread-busy" } });
        });
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const tap = async (name) => {
          const target = button(name);
          await target.waitFor();
          const rect = await target.boundingBox();
          assert.ok(rect && rect.width > 0 && rect.height > 0);
          const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
          if (width < 768) await page.touchscreen.tap(...point);
          else await page.mouse.click(...point);
        };
        const stored = async (location) => {
          const actual = await realpath(location);
          const path = relative(await realpath(dir), actual);
          assert.ok(!isAbsolute(path) && !path.startsWith(".."));
          return readFile(actual);
        };
        const choose = async (files) => {
          await tap(add);
          const [picker] = await Promise.all([
            page.waitForEvent("filechooser"),
            tap("File Attach"),
          ]);
          assert.equal(picker.isMultiple(), true);
          await picker.setFiles(files);
          await button("Remove").waitFor();
        };
        const submit = async () => {
          const [res] = await Promise.all([
            page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/send")),
            tap("Send message"),
          ]);
          assert.equal(res.status(), 409);
          await button("Remove").waitFor();
        };
        await page.goto(link);
        await tap("Workspace review");
        await button("Copy code").waitFor();
        await exercise({ page, ctx, tap, button, choose, stored, submit, upload, posts });
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

await test("picker previews an image before upload and submits bytes and ordered prompt segments only on Send", async () => {
  const data = await sharp({
    create: { width: 64, height: 41, channels: 3, background: "#f33114" },
  })
    .png()
    .toBuffer();
  await withUploads(async ({ page, tap, button, choose, stored, submit, upload, posts }) => {
    await choose([{ name: imageName, mimeType: "image/png", buffer: data }]);
    assert.equal(upload.length, 0);
    const preview = page.locator("img.draft-image");
    await preview.waitFor();
    await page.waitForFunction(
      () => document.querySelector("img.draft-image")?.naturalWidth === 64,
    );
    const box = await preview.boundingBox();
    assert.ok(box.width >= 32 && box.height >= 32 && box.y < 795);
    assert.ok(await button("Send message").isEnabled());
    await tap("Send a message...");
    const field = page.locator("textarea:not([data-collapsed])").first();
    await field.fill("Explain this image 🪴");
    assert.equal(upload.length, 0);
    await submit();
    assert.equal(upload.length, 1);
    assert.equal(upload[0].query.get("name"), imageName);
    assert.ok(upload[0].query.get("threadId"));
    assert.equal(upload[0].kind, "application/octet-stream");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].prompt, "Explain this image 🪴");
    const { segments } = posts[0];
    assert.equal(segments.length, 2);
    assert.equal(segments[0].kind, "attachment");
    assert.equal(segments[0].mimeType, "image/png");
    assert.ok((await stored(segments[0].path)).equals(data));
    assert.deepEqual(segments[1], { kind: "text", content: posts[0].prompt });
    assert.equal(await field.inputValue(), posts[0].prompt);
    assert.equal(await preview.count(), 1);
    await tap("Remove");
    await preview.waitFor({ state: "detached" });
    assert.equal(await button("Remove").count(), 0);
  });
});

await test("a large dropped file uses the host's advertised chunks and preserves all binary bytes on an attachment-only send", async () => {
  await withUploads(async ({ page, stored, button, submit, upload, posts }) => {
    const size = 20 * 1024 * 1024 + 57;
    await page.evaluate((n) => {
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 13 + 1) % 251;
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([bytes], "binary.dat", { type: "application/octet-stream" }));
      document
        .getElementById("surface")
        .dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
    }, size);
    await button("Remove").waitFor();
    assert.equal(upload.length, 0);
    await submit();
    assert.equal(upload[0].path, "/api/files/attachment-uploads");
    const parts = upload.filter((r) => r.path.endsWith("/chunk"));
    assert.equal(parts.length, 6);
    assert.deepEqual(
      parts.map((r) => Number(r.query.get("offset"))).sort((a, b) => a - b),
      Array.from({ length: 6 }, (_, i) => i * 4194304),
    );
    assert.ok(parts.every((r) => r.kind === "application/octet-stream"));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].prompt, "");
    assert.equal(posts[0].segments.length, 1);
    const bytes = await stored(posts[0].segments[0].path);
    assert.equal(bytes.length, size);
    let firstDifference = -1;
    for (let i = 0; i < size; i++)
      if (bytes[i] !== (i * 13 + 1) % 251) {
        firstDifference = i;
        break;
      }
    assert.equal(firstDifference, -1);
  }, 1280);
});

await test("an image paste remains on the device when removed, and picking in a stale thread cannot add to a new one", async () => {
  await withUploads(async ({ page, tap, button, upload, posts }) => {
    await page.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File([new Uint8Array([1, 2, 3])], "sample.png", { type: "image/png" }),
      );
      const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
      document.getElementById("surface").dispatchEvent(event);
      if (!event.defaultPrevented) throw Error("Paste was not captured");
    });
    await button("Remove").waitFor();
    await tap("Remove");
    await button("Remove").waitFor({ state: "detached" });
    await tap(add);
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), tap("File Attach")]);
    await tap("Return to app");
    await tap("Fork smoke source");
    await button(add).waitFor();
    await picker.setFiles([
      { name: "private.txt", mimeType: "text/plain", buffer: Buffer.from("do not send") },
    ]);
    assert.equal(await button("Remove").count(), 0);
    assert.deepEqual(upload, []);
    assert.deepEqual(posts, []);
  });
});

await test("a typed 429 retries only the refused range, then sends one copy of the complete file", async () => {
  await withUploads(async ({ page, button, submit, stored, upload, posts }) => {
    const size = 20 * 1024 * 1024 + 57;
    const offsets = [];
    let refused = false;
    await page.route("**/api/files/attachment-uploads/*/chunk?*", async (route) => {
      const part = new URL(route.request().url());
      const offset = Number(part.searchParams.get("offset"));
      offsets.push(offset);
      if (refused || offset !== 0) return route.continue();
      refused = true;
      return route.fulfill({
        status: 429,
        json: { error: { code: "attachment_upload_busy", message: "Busy" } },
      });
    });
    await page.evaluate((n) => {
      const dataTransfer = new DataTransfer();
      const bytes = new Uint8Array(n);
      bytes.fill(183, 0, 4194304);
      bytes[n - 1] = 91;
      dataTransfer.items.add(new File([bytes], "retry.dat", { type: "application/octet-stream" }));
      document
        .getElementById("surface")
        .dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
    }, size);
    await button("Remove").waitFor();
    assert.equal(upload.length, 0);
    await submit();
    assert.equal(refused, true);
    assert.deepEqual(
      offsets.sort((a, b) => a - b),
      [0, 0, 4194304, 8388608, 12582912, 16777216, 20971520],
    );
    assert.equal(posts.length, 1);
    assert.equal(posts[0].segments.length, 1);
    const actual = await stored(posts[0].segments[0].path);
    assert.equal(actual.length, size);
    assert.ok(actual.subarray(0, 4194304).every((n) => n === 183));
    assert.ok(actual.subarray(4194304, size - 1).every((n) => n === 0));
    assert.equal(actual[size - 1], 91);
  }, 1280);
});
