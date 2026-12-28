import { strict as assert } from "node:assert";
import { test } from "node:test";
import { capture } from "./dictation-session.mjs";

// Exercise the selected host through the production request pump. Hold
// individual replies to verify ordering independently of network timing.
async function lease(exercise) {
  await capture({ transcriptionBackend: "hex" }, async (fixture) => {
    const { ctx, page, posts, speech } = fixture;
    const calls = [];
    const pauses = new Map();
    function pause(action) {
      const latch = Promise.withResolvers();
      pauses.set(action, latch);
      return latch.resolve;
    }
    function requested(action) {
      return page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          new URL(req.url()).pathname === "/api/git/call" &&
          req.postDataJSON().procedure === "hexVoice" &&
          req.postDataJSON().payload.action === action,
      );
    }
    await ctx.route("**/api/git/call", async (route) => {
      const { procedure, payload } = route.request().postDataJSON();
      if (procedure !== "hexVoice") return route.continue();
      calls.push(payload);
      const { action, id } = payload;
      if (pauses.has(action)) await pauses.get(action).promise;
      const result =
        action === "cancel"
          ? { kind: "cancelled" }
          : {
              kind: "job",
              job: {
                id,
                supportsWait: true,
                phase:
                  action === "wait" ? "done" : action === "finish" ? "transcribing" : "uploading",
                ...(action === "wait" ? { transcript: "Discard this" } : {}),
              },
            };
      await route.fulfill({ json: { result } });
    });
    try {
      await exercise({ ...fixture, requested, pause });
      assert.equal(calls[0].action, "begin");
      assert.equal(calls[0].model, "parakeet_v3");
      assert.equal(calls[0].language, "es");
      assert.match(calls[0].id, /^[0-9a-f-]{36}$/);
      assert.equal(new Set(calls.map((entry) => entry.id)).size, 1);
      const actions = calls.map((entry) => entry.action);
      assert.deepEqual(
        actions,
        actions.includes("wait")
          ? ["begin", "append", "finish", "wait", "cancel"]
          : ["begin", "cancel"],
      );
      assert.deepEqual(posts, []);
      assert.deepEqual(speech, Array(calls.length).fill("host"));
    } finally {
      for (const latch of pauses.values()) latch.resolve();
    }
  });
}

await test("a denied browser device releases exactly the prepared job without transcription", async () => {
  await lease(async ({ page, tap, button, requested }) => {
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      };
    });
    const cancel = requested("cancel");
    await tap("Start voice input");
    await cancel;
    await button("Dismiss").waitFor();
    assert.equal(await page.evaluate(() => window.openedTracks.length), 0);
  });
});

await test("leaving a listening conversation retires the device and its owner lease exactly once", async () => {
  await lease(async ({ page, tap, button, requested }) => {
    await tap("Start voice input");
    await button("Stop voice input").waitFor();
    const cancel = requested("cancel");
    await tap("Return to app");
    await cancel;
    await button("Workspace review").waitFor();
    assert.deepEqual(await page.evaluate(() => window.openedTracks.map((t) => t.readyState)), [
      "ended",
    ]);
    await tap("Workspace review");
    await button("Start voice input").waitFor();
  });
});

await test("capture setup failure stops the device before a slow host acknowledges cancellation", async () => {
  await lease(async ({ page, tap, button, requested, pause }) => {
    await page.evaluate(() => {
      AudioContext.prototype.createMediaStreamSource = () => {
        throw Error("Setup failed");
      };
    });
    const resume = pause("cancel");
    const cancel = requested("cancel");
    await tap("Start voice input");
    await cancel;
    assert.deepEqual(await page.evaluate(() => window.openedTracks.map((t) => t.readyState)), [
      "ended",
    ]);
    resume();
    await button("Dismiss").waitFor();
    await tap("Dismiss");
    await button("Start voice input").waitFor();
  });
});

await test("silence releases a preloaded lease without posting samples", async () => {
  await lease(async ({ page, tap, button, requested }) => {
    await page.evaluate(() => {
      const read = AudioBuffer.prototype.getChannelData;
      AudioBuffer.prototype.getChannelData = function (channel) {
        return read.call(this, channel).fill(0);
      };
    });
    await tap("Start voice input");
    await button("Stop voice input").waitFor();
    const cancel = requested("cancel");
    await tap("Stop voice input");
    await cancel;
    await button("Dismiss").waitFor();
    assert.equal(await page.evaluate(() => window.voicedSeconds), 0);
  });
});

for (const [label, control] of [
  ["cancel transcription", "Cancel transcription"],
  ["leave a waiting send", "Return to app"],
]) {
  await test("late text is discarded after " + label, async () => {
    await lease(async ({ page, tap, button, requested, pause }) => {
      const resume = pause("wait");
      await tap("Start voice input");
      await button("Stop voice input").waitFor();
      await page.waitForFunction(() => window.voicedSeconds >= 0.3);
      const wait = requested("wait");
      await tap("Send message");
      await wait;
      await button("Cancel transcription").waitFor();
      const cancel = requested("cancel");
      await tap(control);
      await cancel;
      const late = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/git/call" &&
          response.request().postDataJSON().payload?.action === "wait",
      );
      resume();
      await late;
      if (control === "Return to app") await tap("Workspace review");
      await button("Start voice input").waitFor();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assert.equal(await page.locator("#access textarea").first().inputValue(), "");
    });
  });
}
