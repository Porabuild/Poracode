import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";
import { capture } from "./dictation-session.mjs";

await test("one tap sends only finalized dictation and preserves the transcript after refusal", async () => {
  await capture({}, async ({ page, button, tap, posts, speech }) => {
    assert.equal(await page.getByRole("button", { name: "Start voice input" }).count(), 1);
    assert.deepEqual(speech, []);
    await tap("Start voice input");
    await button("Stop voice input").waitFor();
    assert.equal(await button("Send message").isEnabled(), true);
    await page.waitForFunction(
      () => window.openedTracks.length === 1 && window.openedTracks[0].readyState === "live",
    );
    await page.waitForFunction(() => window.voicedSeconds >= 0.3);
    const response = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/send"));
    await tap("Send message");
    assert.equal((await response).status(), 409);
    await button("Start voice input").waitFor();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].prompt, "Final words");
    assert.deepEqual(speech, ["worker"]);
    const field = page.locator("#access textarea").first();
    await field.waitFor();
    assert.equal(await field.inputValue(), "Final words");
  });
});

await test("discard stops the stream without posting and a disabled recording button stays absent across layouts", async () => {
  await capture({}, async ({ page, button, tap, posts }) => {
    await tap("Start voice input");
    const discard = button("Discard recording");
    await discard.waitFor();
    const first = await discard.boundingBox();
    assert.ok(first);
    await button("Stop voice input").waitFor();
    // A real tap can span two frames. The entry animation must not carry
    // the hit target out from underneath the user's original touch.
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const current = await discard.boundingBox();
    assert.ok(current && Math.abs(first.x - current.x) < 1 && Math.abs(first.y - current.y) < 8);
    await page.touchscreen.tap(first.x + first.width / 2, first.y + first.height / 2);
    await button("Start voice input").waitFor();
    await page.waitForFunction(() => window.openedTracks[0]?.readyState === "ended");
    assert.equal(posts.length, 0);
  });
  await capture({ showVoiceInputButton: false }, async ({ page, button, speech }) => {
    assert.equal(await button("Start voice input").count(), 0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await button("Send message").waitFor();
    assert.equal(await button("Start voice input").count(), 0);
    assert.deepEqual(speech, []);
  });
});

await test("explicit host transcription starts one selected-host job and uses its wait action, never a browser speech worker", async () => {
  await capture(
    { transcriptionBackend: "hex", hexModel: "parakeet_v3" },
    async ({ ctx, button, tap, page, posts, speech }) => {
      const calls = [];
      const cleanup = Promise.withResolvers();
      await ctx.route("**/api/git/call", async (route) => {
        const { procedure, payload } = route.request().postDataJSON();
        if (procedure !== "hexVoice") return route.continue();
        calls.push(payload);
        const { action, id } = payload;
        const done = action === "wait";
        const result =
          action === "cancel"
            ? { kind: "cancelled" }
            : {
                kind: "job",
                job: {
                  id,
                  supportsWait: true,
                  phase: done ? "done" : action === "finish" ? "transcribing" : "uploading",
                  ...(done ? { transcript: "Remote words" } : {}),
                },
              };
        await route.fulfill({ json: { result } });
        if (action === "cancel") cleanup.resolve();
      });
      await tap("Start voice input");
      await button("Stop voice input").waitFor();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].model, "parakeet_v3");
      assert.equal(calls[0].language, "es");
      await page.waitForFunction(() => window.voicedSeconds >= 0.3);
      const request = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/send"));
      await tap("Send message");
      assert.equal((await request).status(), 409);
      await cleanup.promise;
      assert.deepEqual(
        calls.map((c) => c.action),
        ["begin", "append", "finish", "wait", "cancel"],
      );
      assert.equal(new Set(calls.map((c) => c.id)).size, 1);
      assert.equal(calls[1].offset, 0);
      const wav = Buffer.from(calls[1].audioBase64, "base64");
      assert.equal(wav.toString("ascii", 0, 4), "RIFF");
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.equal(wav.readUInt32LE(40), wav.length - 44);
      assert.deepEqual(speech, Array(5).fill("host"));
      assert.equal(posts.length, 1);
      assert.equal(posts[0].prompt, "Remote words");
    },
  );
});

await test("a host refusal never falls back to another engine or opens the microphone", async () => {
  await capture(
    { transcriptionBackend: "hex" },
    async ({ ctx, tap, button, page, posts, speech }) => {
      await ctx.route("**/api/git/call", async (route) => {
        const { procedure, payload } = route.request().postDataJSON();
        if (procedure !== "hexVoice") return route.continue();
        return route.fulfill({
          json: {
            result:
              payload.action === "cancel"
                ? { kind: "cancelled" }
                : { kind: "error", code: "unsupported" },
          },
        });
      });
      await tap("Start voice input");
      await button("Dismiss").waitFor();
      assert.ok(speech.length >= 1 && speech.every((e) => e === "host"));
      assert.equal(posts.length, 0);
      assert.equal(await page.evaluate(() => window.openedTracks.length), 0);
    },
  );
});

await test("packaged speech engine loads lazily and fails offline without sending audio or credentials", async () => {
  await openWeb(
    async (browser, endpoint) => {
      const context = await browser.newContext({ serviceWorkers: "block" });
      const page = await context.newPage();
      const external = [];
      context.on("request", (r) => {
        const url = new URL(r.url());
        if (url.protocol === "https:" && url.hostname !== "poracode.com") {
          const headers = r.headers();
          external.push([
            r.method(),
            r.postDataBuffer() === null,
            !headers.authorization && !headers.cookie,
            url.hostname,
          ]);
        }
      });
      await context.route(/^https:/u, (route) => route.abort("internetdisconnected"));
      await page.goto(endpoint);
      await waitForSurface(page);
      assert.deepEqual(external, []);
      const result = await page.evaluate(async () => {
        const file = new URL(
          "./voice-worker.js",
          document.querySelector('script[src$="app.js"]').src,
        );
        const worker = new Worker(file, { type: "module" });
        try {
          return await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error("model failure not surfaced")), 7000);
            worker.onmessage = ({ data }) => {
              if (data.id !== 42) return;
              clearTimeout(timeout);
              resolve([data.id, data.type]);
            };
            worker.onerror = (event) => reject(Error(event.message));
            worker.postMessage({
              id: 42,
              type: "transcribe",
              stream: true,
              samples: new Float32Array(5000),
              options: { language: "en", model: "tiny", useWebGpu: false },
            });
          });
        } finally {
          worker.terminate();
        }
      });
      assert.deepEqual(result, [42, "error"]);
      assert.ok(external.length > 0);
      for (const entry of external) assert.deepEqual(entry, ["GET", true, true, "huggingface.co"]);
      await context.close();
    },
    {
      args: [
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
        "--no-proxy-server",
      ],
    },
  );
});

await test("assistive focus on the compact textbox expands its editable draft and transfers keyboard focus", async () => {
  await capture({}, async ({ page, button, tap }) => {
    const field = page.locator("#access textarea[data-collapsed]");
    await field.waitFor();
    assert.equal(await field.getAttribute("aria-label"), "Send a message...");
    await field.focus();
    await button("Collapse composer").waitFor();
    const expanded = page.locator("#access textarea:not([data-collapsed])");
    await expanded.waitFor();
    await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
    await page.keyboard.insertText("Draft kept");
    assert.equal(await expanded.inputValue(), "Draft kept");
    await tap("Collapse composer");
    await field.waitFor();
    assert.equal(await field.inputValue(), "Draft kept");
    assert.ok(await button("Send message").isEnabled());
  });
});

await test("site permission and absent devices have distinct recovery without touching capture or posting", async () => {
  await capture({}, async ({ page, button, tap, posts, speech }) => {
    for (const [name, detail] of [
      ["SecurityError", "Allow microphone access in your browser's site settings, then try again."],
      ["NotFoundError", "No microphone found."],
    ]) {
      await page.evaluate((errorName) => {
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException("Unavailable", errorName);
        };
      }, name);
      await tap("Start voice input");
      await button("Dismiss").waitFor();
      assert.equal(await button("Open Settings").count(), 0);
      assert.equal(await page.getByRole("alert").textContent(), detail);
      await tap("Dismiss");
      await button("Start voice input").waitFor();
    }
    assert.equal(await page.evaluate(() => window.openedTracks.length), 0);
    assert.deepEqual(posts, []);
    assert.deepEqual(speech, []);
  });
});

await test("the focused desktop draft toggles recording with its platform shortcut and commits once", async () => {
  await capture({}, async ({ page, button, posts, speech }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const mod = await page.evaluate(() =>
      ["macos", "ios"].includes(document.documentElement.dataset.mobilePlatform)
        ? "Meta"
        : "Control",
    );
    const keyboard = () => page.keyboard.press(mod + "+Shift+d");
    const field = page.locator("#access textarea").first();
    await field.waitFor();
    await button("Start voice input").waitFor();
    await keyboard();
    assert.equal(await page.evaluate(() => window.openedTracks.length), 0);
    await field.focus();
    await page.keyboard.insertText("Keep this");
    await keyboard();
    await button("Stop voice input").waitFor();
    await page.waitForFunction(() => window.voicedSeconds >= 0.3);
    await keyboard();
    await button("Start voice input").waitFor();
    assert.equal(await field.inputValue(), "Keep this Final words");
    assert.deepEqual(posts, []);
    assert.deepEqual(speech, ["worker"]);
    assert.equal(await page.evaluate(() => window.openedTracks.length), 1);
  });
});
