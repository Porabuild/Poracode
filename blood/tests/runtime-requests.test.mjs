import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { standalone } from "./host.mjs";
import { requestStream, requestEvent, resolveEvent } from "./request-capture.mjs";

// The grant, HTTP contract, owner inventory, subscriptions and runtime
// transport are real. Only synthetic requests are answered by this fixture.
async function withConversation(width, run) {
  await standalone(
    async ({ link }) => {
      const browser = await chromium.launch();
      try {
        const touch = width < 768;
        const page = await browser.newPage({
          viewport: { width, height: touch ? 844 : 800 },
          deviceScaleFactor: touch ? 3 : 2,
          hasTouch: touch,
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        page.setDefaultTimeout(7500);
        const failures = [],
          resolutions = [],
          prompts = [];
        const responses = [];
        page.on("pageerror", (error) => failures.push(error.name));
        const deliver = await requestStream(page);
        await page.route(/^https:/u, (route) => route.abort());
        await page.route("**/api/threads/*/requests/resolve", async (route) => {
          const request = route.request();
          assert.equal(
            new URL(request.url()).pathname,
            "/api/threads/smoke-fork-source/requests/resolve",
          );
          assert.equal(request.method(), "POST");
          assert.ok(request.headers().authorization?.startsWith("Bearer "));
          assert.equal(request.headers()["x-command-id"], undefined);
          resolutions.push(request.postDataJSON());
          const status = responses.shift() ?? 200;
          await route.fulfill({
            status,
            json: status === 200 ? { ok: true } : { code: "permission_denied" },
          });
        });
        await page.route("**/api/threads/*/send", async (route) => {
          prompts.push(route.request().postDataJSON());
          await route.fulfill({ status: 403, json: { code: "permission_denied" } });
        });
        const named = (name, role = "button") =>
          page.getByRole(role, { name, exact: true }).filter({ visible: true }).first();
        const tap = async (name, role) => {
          const item = named(name, role);
          await item.waitFor();
          const rect = await item.boundingBox();
          assert.ok(rect && rect.width > 0 && rect.height > 0, name);
          const point = [rect.x + rect.width / 2, rect.y + rect.height / 2];
          if (touch) await page.touchscreen.tap(...point);
          else await page.mouse.click(...point);
        };
        const loaded = page.waitForResponse(
          (r) => r.url().includes("/api/threads/smoke-fork-source/history") && r.ok(),
        );
        await page.goto(link);
        await tap("Fork smoke source");
        await loaded;
        const resolve = async (act) => {
          const reply = page.waitForResponse((r) => r.url().endsWith("/requests/resolve"));
          await act();
          await reply;
          return resolutions.at(-1);
        };
        await run({ page, named, tap, deliver, resolve, responses, resolutions, prompts });
        assert.deepEqual(failures, []);
      } finally {
        await browser.close();
      }
    },
    { seedAgent: true, seedTools: true },
  );
}

for (const width of [390, 1280]) {
  await test(
    "runtime approval controls roll back an explicit refusal, scope retries by id and honor peer decisions at " +
      width,
    async () => {
      await withConversation(
        width,
        async ({ named, tap, deliver, resolve, responses, resolutions, page }) => {
          const event = requestEvent("request-approval");
          deliver(event);
          await named("Allow once").waitFor();
          const row = named("Allow for session");
          if (width >= 768) {
            await row.focus();
            await page.waitForFunction(() =>
              document
                .querySelector(".semantic-text")
                ?.textContent?.includes("Remember until the end of this session"),
            );
          }
          responses.push(403);
          const first = await resolve(() => tap("Allow for session"));
          assert.deepEqual(first, {
            requestId: event.requestId,
            method: "requestPermission",
            response: { optionId: "allow-session" },
          });
          await named("Allow once").waitFor();
          const second = await resolve(() => tap("Deny"));
          assert.deepEqual(second, {
            requestId: event.requestId,
            method: "requestPermission",
            response: { optionId: "deny" },
          });
          await named("Deny").waitFor({ state: "hidden" });
          deliver({ ...event, requestId: "answered-on-other-device" });
          await named("Allow once").waitFor();
          deliver(resolveEvent({ ...event, requestId: "answered-on-other-device" }));
          await named("Allow once").waitFor({ state: "hidden" });
          assert.equal(resolutions.length, 2);
        },
      );
    },
  );
  await test(
    "step form and structured fields return exact ordered answers and stay separate from the composer at " +
      width,
    async () => {
      await withConversation(width, async ({ page, named, tap, deliver, resolve, resolutions }) => {
        const first = requestEvent("request-questions");
        deliver(first);
        await named("My team Limit access to the project members.", "option").waitFor();
        assert.equal(await named("Continue").isDisabled(), true);
        await tap("My team Limit access to the project members.", "option");
        const input = page.locator("textarea[data-request]");
        await input.waitFor();
        await input.focus();
        await page.keyboard.insertText("Staging");
        await named("Submit").waitFor();
        const sent = await resolve(() => page.keyboard.press("Enter"));
        assert.deepEqual(sent, {
          requestId: first.requestId,
          method: "requestPermission",
          response: { answers: { target: "team", name: "Staging" } },
        });
        await input.waitFor({ state: "hidden" });
        const second = requestEvent("request-form");
        deliver(second);
        await named("Type checking", "option").waitFor();
        await tap("Unit tests", "option");
        await tap("Type checking", "option");
        const result = await resolve(() => tap("Submit"));
        assert.equal(result.method, "requestPermission");
        assert.equal(result.requestId, second.requestId);
        assert.deepEqual(result.response, {
          action: "accept",
          content: { checks: ["tests", "types"] },
        });
        assert.equal(resolutions.length, 2);
      });
    },
  );
}

await test("private answers use masked grapheme positions, never the clipboard, semantic text or saved preference state", async () => {
  await withConversation(1280, async ({ page, deliver, resolve }) => {
    const event = requestEvent("request-questions");
    event.payload.details.userInputForm.questions = [
      { id: "access", question: "Short code", isSecret: true },
    ];
    deliver(event);
    const input = page.locator('input[data-request][type="password"]');
    await input.waitFor();
    await input.focus();
    await page.keyboard.insertText("rose🌸");
    await page.waitForFunction(
      () => document.querySelector("input[data-request]")?.value === "•••••",
    );
    assert.equal(
      await page.evaluate(() =>
        [
          document.body.textContent,
          JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),
        ].some((x) => x.includes("rose🌸")),
      ),
      false,
    );
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await page.waitForFunction(
      () => document.querySelector("input[data-request]")?.value === "••••",
    );
    const result = await resolve(() => page.keyboard.press("Enter"));
    assert.deepEqual(result.response, { answers: { access: "ros🌸" } });
    await input.waitFor({ state: "detached" });
  });
});

await test("private answers keep pending ArrowLeft caret across an unchanged Blood frame tick", async () => {
  await withConversation(1280, async ({ page, deliver, resolve }) => {
    const event = requestEvent("request-questions");
    event.payload.details.userInputForm.questions = [
      { id: "access", question: "Short code", isSecret: true },
    ];
    deliver(event);
    const input = page.locator('input[data-request][type="password"]');
    await input.waitFor();
    await input.focus();
    await page.keyboard.insertText("rose🌸");
    await page.waitForFunction(
      () => document.querySelector("input[data-request]")?.value === "•••••",
    );
    // Simulate a frame redraw (e.g. pointer move / transport tick) firing after
    // ArrowLeft moves the DOM caret but before selectionchange commits to Blood.
    await page.evaluate(() => {
      const el = document.querySelector("input[data-request]");
      el.setSelectionRange(4, 4);
      document
        .querySelector("#surface")
        .dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 20 }),
        );
    });
    await page.keyboard.press("Backspace");
    await page.waitForFunction(
      () => document.querySelector("input[data-request]")?.value === "••••",
    );
    const result = await resolve(() => page.keyboard.press("Enter"));
    assert.deepEqual(result.response, { answers: { access: "ros🌸" } });
    await input.waitFor({ state: "detached" });
  });
});

await test("plan feedback resolves before sending and appends exactly one failed reply to the existing draft", async () => {
  await withConversation(1280, async ({ page, named, tap, deliver, prompts, resolutions }) => {
    const composer = page.locator("textarea[data-composer]").first();
    await composer.focus();
    await page.keyboard.insertText("My original draft");
    deliver(requestEvent("request-plan"));
    await tap("Review plan");
    await named("Request revision").waitFor();
    assert.equal(await named("Request revision").isDisabled(), true);
    await tap("Plan line 3");
    const field = page.getByRole("textbox", { name: "Comment on the selected lines", exact: true });
    await field.focus();
    await page.keyboard.insertText("Keep the selected branch too.");
    const receipt = page.waitForResponse((r) => r.url().endsWith("/send"));
    await tap("Request revision");
    await receipt;
    assert.equal(resolutions.length, 1);
    assert.deepEqual(resolutions[0].response, { optionId: "revise" });
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].prompt.includes("Keep the selected branch too."));
    await page.waitForFunction(() =>
      document
        .querySelector("textarea[data-composer]")
        ?.value.includes("Keep the selected branch too."),
    );
    assert.equal(await composer.inputValue(), "My original draft\n\n" + prompts[0].prompt);
  });
});

await test("typing an alternative waits for the denial receipt and keeps the editor on a refusal", async () => {
  await withConversation(
    1280,
    async ({ page, named, deliver, resolve, responses, resolutions, prompts }) => {
      const event = requestEvent("request-approval");
      deliver(event);
      await named("Allow once").waitFor();
      const composer = page.locator("textarea[data-composer]").first();
      await composer.focus();
      await page.keyboard.insertText("Try read-only mode");
      responses.push(403);
      const rejected = await resolve(() => page.keyboard.press("Enter"));
      assert.deepEqual(rejected.response, { optionId: "deny" });
      await named("Allow once").waitFor();
      assert.equal(prompts.length, 0);
      assert.equal(await composer.inputValue(), "Try read-only mode");
      const delivery = page.waitForResponse((r) => r.url().endsWith("/send"));
      await composer.focus();
      await page.keyboard.press("Enter");
      await delivery;
      assert.equal(resolutions.length, 2);
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0].prompt, "Try read-only mode");
    },
  );
});

await test("approval shortcuts use the declared order, ignore repeats and never redirect composer typing", async () => {
  await withConversation(1280, async ({ page, named, deliver, resolve, resolutions }) => {
    const event = requestEvent("request-approval");
    deliver(event);
    const first = named("Allow once");
    await first.waitFor();
    const composer = page.locator("textarea[data-composer]").first();
    await composer.focus();
    await page.keyboard.type("12");
    assert.equal(await composer.inputValue(), "12");
    for (const [index, name] of ["Allow once", "Allow for session", "Deny"].entries()) {
      assert.equal(await named(name).getAttribute("aria-keyshortcuts"), String(index + 1));
    }
    await first.focus();
    for (const props of [
      { key: "1", repeat: true },
      { key: "1", ctrlKey: true },
      { key: "2", isComposing: true },
      { key: "4" },
    ]) {
      await first.dispatchEvent("keydown", { ...props, bubbles: true, cancelable: true });
    }
    assert.equal(resolutions.length, 0);
    const reply = await resolve(() => page.keyboard.press("3"));
    assert.deepEqual(reply.response, { optionId: "deny" });
    await first.waitFor({ state: "detached" });
    assert.equal(resolutions.length, 1);
    assert.equal(await composer.inputValue(), "12");
  });
});

await test("question rows keep a single Tab stop and accept keyboard choices from the footer in insertion order", async () => {
  await withConversation(1280, async ({ page, named, deliver, resolve, resolutions }) => {
    const event = requestEvent("request-questions");
    event.payload = {
      summary: "Choose one or more",
      options: [
        { optionId: "first", label: "First" },
        { optionId: "second", label: "Second" },
      ],
      multiSelect: true,
    };
    deliver(event);
    const one = named("First", "option"),
      two = named("Second", "option");
    await one.waitFor();
    assert.equal(await one.getAttribute("tabindex"), "0");
    assert.equal(await two.getAttribute("tabindex"), "-1");
    await one.focus();
    const focused = (name) =>
      page.waitForFunction((value) => document.activeElement?.ariaLabel === value, name);
    await page.keyboard.press("ArrowUp");
    await focused("Second");
    await page.keyboard.press("ArrowDown");
    await focused("First");
    await page.keyboard.press("End");
    await focused("Second");
    await page.keyboard.press("Home");
    await focused("First");
    await page.keyboard.press("2");
    await focused("Second");
    assert.equal(await two.getAttribute("aria-selected"), "true");
    const submit = named("Submit");
    await submit.focus();
    await page.keyboard.press("ArrowUp");
    await focused("Second");
    await submit.focus();
    await page.keyboard.press("1");
    await focused("First");
    assert.equal(await one.getAttribute("aria-selected"), "true");
    assert.equal(resolutions.length, 0);
    const reply = await resolve(async () => {
      await submit.focus();
      await page.keyboard.press("Enter");
    });
    assert.deepEqual(reply.response, { optionId: "second", optionIds: ["second", "first"] });
    assert.equal(resolutions.length, 1);
  });
});

await test("the scanner for form fields keeps URL-mode actions separate from accepting and rejecting responses", async () => {
  await withConversation(1280, async ({ page, named, tap, deliver, resolve, resolutions }) => {
    await page.evaluate(() => {
      window.testLinks = [];
      window.open = (url, where, features) => {
        window.testLinks.push([url, where, features]);
        return null;
      };
    });
    const event = requestEvent("request-form");
    event.payload.details = {
      acpElicitation: {
        mode: "url",
        message: "Complete setup",
        agentName: "Documentation",
        url: "https://docs.example.test/continue",
        elicitationId: "challenge",
      },
    };
    deliver(event);
    await tap("Open required URL");
    await page.waitForFunction(() => window.testLinks.length === 1);
    assert.deepEqual(await page.evaluate(() => window.testLinks), [
      ["https://docs.example.test/continue", "_blank", "noopener,noreferrer"],
    ]);
    assert.equal(resolutions.length, 0);
    await named("Continue").waitFor();
    const result = await resolve(() => tap("Decline"));
    assert.deepEqual(result.response, { action: "decline" });
  });
});
