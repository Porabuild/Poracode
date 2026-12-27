import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { openWeb, waitForSurface } from "./web.mjs";
import { standalone } from "./host.mjs";

// Exercise the mic, resampling, Wasm, edits and send. Stub only the model
// inference and the final refusal, without downloading a speech model.
function speechWorker() {
  self.onmessage = ({ data }) => {
    if (data.type !== "transcribe") return;
    if (
      !(data.samples instanceof Float32Array) ||
      data.samples.length < 4000 ||
      !data.stream ||
      data.options.language !== "es" ||
      data.options.model !== "base" ||
      data.options.useWebGpu !== false
    )
      throw Error("unexpected samples");
    self.postMessage({ id: data.id, type: "partial", text: "not final" });
    setTimeout(
      () => self.postMessage({ id: data.id, type: "result", text: "  Final words  " }),
      95,
    );
  };
}

async function capture(settings, exercise) {
  await standalone(
    async ({ link }) => {
      const browser = await chromium.launch({
        args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
      });
      try {
        const ctx = await browser.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          deviceScaleFactor: 3,
          permissions: ["microphone"],
          serviceWorkers: "block",
        });
        const page = await ctx.newPage();
        const errors = [],
          posts = [],
          speech = [];
        page.setDefaultTimeout(7500);
        page.on("pageerror", (error) => errors.push(error.name));
        page.on("request", (r) => {
          const path = new URL(r.url()).pathname;
          if (path.endsWith("voice-worker.js")) speech.push("worker");
          if (r.method() === "POST" && path.endsWith("/send")) posts.push(r.postDataJSON());
          if (
            path === "/api/git/call" &&
            r.method() === "POST" &&
            r.postDataJSON().procedure === "hexVoice"
          )
            speech.push("host");
        });
        await ctx.route("**/voice-worker.js", (route) =>
          route.fulfill({
            contentType: "text/javascript",
            body: "(" + speechWorker.toString() + ")()",
          }),
        );
        await ctx.route("https://poracode.com/**", (route) => route.abort());
        await ctx.route("**/api/threads/*/send", (route) =>
          route.fulfill({ status: 409, json: { code: "thread-busy" } }),
        );
        await page.addInitScript(
          (audio) => {
            localStorage.setItem("poracode-shared-settings", JSON.stringify({ audio }));
            window.openedTracks = [];
            // Chromium's fake mic produces short pulses, with an arbitrary
            // initial silence. Observe actual voiced samples before sending.
            window.voicedSeconds = 0;
            const makeProcessor = AudioContext.prototype.createScriptProcessor;
            AudioContext.prototype.createScriptProcessor = function (...args) {
              const processor = makeProcessor.call(this, ...args);
              processor.addEventListener("audioprocess", ({ inputBuffer }) => {
                const channel = inputBuffer.getChannelData(0);
                const power = channel.reduce((sum, n) => sum + n * n, 0);
                if (Math.sqrt(power / channel.length) >= 0.01)
                  window.voicedSeconds += channel.length / inputBuffer.sampleRate;
              });
              return processor;
            };
            const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async (constraints) => {
              const stream = await original(constraints);
              window.openedTracks.push(...stream.getTracks());
              return stream;
            };
          },
          {
            transcriptionLanguage: "es",
            transcriptionModel: "base",
            useWebGpu: false,
            ...settings,
          },
        );
        const button = (name) => page.getByRole("button", { name, exact: true }).first();
        const tap = async (name) => {
          const b = button(name);
          await b.waitFor();
          const r = await b.boundingBox();
          assert.ok(r && r.width > 0 && r.height > 0);
          await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
        };
        await page.goto(link);
        await tap("Workspace review");
        await button("Copy code").waitFor();
        await exercise({ page, button, tap, posts, speech, ctx });
        assert.deepEqual(errors, []);
        assert.equal(
          await page.evaluate(() => window.openedTracks.every((t) => t.readyState === "ended")),
          true,
        );
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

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
    await button("Discard recording").waitFor();
    await button("Stop voice input").waitFor();
    await tap("Discard recording");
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
