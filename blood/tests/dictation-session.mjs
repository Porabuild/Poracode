import { strict as assert } from "node:assert";
import { chromium } from "playwright";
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

export async function capture(settings, exercise) {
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
