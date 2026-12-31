import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright";
import { chooseFolder, registerFolder } from "./project-session.mjs";
import { standalone } from "./host.mjs";
import { makeRepository } from "./git-fixture.mjs";

const button = (page, name) =>
  page.getByRole("button", { name, exact: true, disabled: false }).first();
const field = (page, name) => page.getByRole("textbox", { name, exact: true });
async function hit(page, control, touch = false) {
  await control.waitFor();
  const box = await control.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0);
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

for (const width of [1440, 390])
  await test(
    "paired review at " +
      width +
      " keeps comment chips local through cancel and sends both structured sides exactly once",
    async () => {
      await standalone(
        async (host) => {
          const { repository, filename, git } = await makeRepository(host);
          const browser = await chromium.launch();
          try {
            const phone = width < 768;
            const page = await browser.newPage({
              viewport: { width: 1440, height: 900 },
              hasTouch: phone,
              deviceScaleFactor: phone ? 3 : 2,
              reducedMotion: "reduce",
            });
            page.setDefaultTimeout(7500);
            const failures = [],
              commands = [];
            page.on("pageerror", (error) => failures.push(error.name));
            page.on("request", (r) => {
              if (/^\/api\/threads\/[^/]+\/(?:command|send)$/u.test(new URL(r.url()).pathname))
                commands.push(r.postDataJSON());
            });
            const press = (name) => hit(page, button(page, name), phone);
            const ready = page.waitForResponse(
              (r) => new URL(r.url()).pathname === "/api/settings",
            );
            await page.goto(host.pair());
            assert.equal((await ready).status(), 200);
            await press("Add Project");
            await chooseFolder(page, phone ? "touch" : "mouse");
            await field(page, "Folder path on the server").fill(repository);
            await registerFolder(page, repository, () =>
              hit(
                page,
                page
                  .getByRole("button", { name: "Add Project", exact: true, disabled: false })
                  .last(),
                phone,
              ),
            );
            const text = "Please revise this patch";
            await field(page, "Send a message...").fill(text);
            if (phone) await page.setViewportSize({ width, height: 844 });
            const draft = field(page, phone ? "Plan, ask, build…" : "Send a message...");
            await draft.waitFor();
            await press("Review changes");
            await press(filename);
            const controls = page.getByRole("button", { name: "Leave a comment", exact: true });
            await controls.last().waitFor();
            assert.equal(await controls.count(), 3);
            const editor = field(page, "Review comment");
            const comment = page.getByRole("button", { name: "Comment", exact: true });
            await hit(page, controls.last(), phone);
            await editor.waitFor();
            assert.equal(await editor.getAttribute("placeholder"), "Leave a comment");
            assert.equal(await editor.inputValue(), "");
            // CDP subtracts rounded float32 vertices at fractional line
            // origins. Assert both the actual layout and its physical pixels.
            for (const [control, expected] of [
              [editor, 80],
              // React DiffAnnotationView uses the small button (md:h-8).
              [comment, phone ? 44 : 32],
            ]) {
              const { height, layout, scale } = await control.evaluate((node) => ({
                height: node.getBoundingClientRect().height,
                layout: getComputedStyle(node).height,
                scale: window.devicePixelRatio,
              }));
              assert.equal(layout, expected + "px");
              assert.equal(Math.round(height * scale), expected * scale);
            }
            assert.ok(await comment.isDisabled());
            await editor.fill("  ");
            assert.ok(await comment.isDisabled());
            await editor.fill("Cancel this draft");
            await controls.first().waitFor({ state: "detached" });
            await press("Cancel");
            await editor.waitFor({ state: "detached" });
            assert.deepEqual(commands, []);
            assert.equal(await controls.count(), 3);
            await hit(page, controls.nth(1), phone);
            await editor.fill("  Keep the original  ");
            await press("Comment");
            await editor.waitFor({ state: "detached" });
            // The compact stacked diff is unified-only. Exercise the
            // split control on the same live review across the breakpoint.
            if (phone) {
              assert.equal(await button(page, "Split view").count(), 0);
              await page.setViewportSize({ width: 1440, height: 900 });
            }
            await press("Split view");
            if (phone) {
              await page.setViewportSize({ width, height: 844 });
              await button(page, "Return to app").waitFor();
              assert.equal(await button(page, "Split view").count(), 0);
            }
            await hit(page, controls.last(), phone);
            await editor.fill("Check the accent 🌱");
            await editor.dispatchEvent("keydown", {
              key: "Enter",
              ctrlKey: true,
              isComposing: true,
              bubbles: true,
              cancelable: true,
            });
            assert.equal(await editor.inputValue(), "Check the accent 🌱");
            assert.deepEqual(commands, []);
            await editor.press(phone ? "Control+Enter" : "Meta+Enter");
            await editor.waitFor({ state: "detached" });
            assert.deepEqual(commands, []);
            if (phone) await press("Return to app");
            const remove = page.getByRole("button", { name: "Remove comment", exact: true });
            await remove.last().waitFor();
            assert.equal(await remove.count(), 2);
            assert.equal(await draft.inputValue(), text);
            const response = page.waitForResponse((r) =>
              /^\/api\/threads\/[^/]+\/command$/u.test(new URL(r.url()).pathname),
            );
            await press("Launch thread");
            const declined = await response;
            assert.equal(declined.ok(), false);
            assert.match(await declined.text(), /mock QA session|Agent launch refused/iu);
            assert.equal(commands.length, 1);
            const message = commands[0];
            assert.deepEqual(message.segments, [
              { kind: "text", content: text + "\n\n" },
              {
                kind: "diff_comment",
                path: filename,
                lineNumber: 2,
                side: "old",
                staged: false,
                body: "Keep the original",
              },
              { kind: "text", content: "\n\n" },
              {
                kind: "diff_comment",
                path: filename,
                lineNumber: 2,
                side: "new",
                staged: false,
                body: "Check the accent 🌱",
              },
            ]);
            assert.equal(
              message.prompt,
              text +
                "\n\nReview comment on " +
                filename +
                ":-2 (unstaged):\nKeep the original\n\nReview comment on " +
                filename +
                ":+2 (unstaged):\nCheck the accent 🌱",
            );
            await remove.last().waitFor();
            assert.equal(await remove.count(), 2);
            await hit(page, remove.first(), phone);
            await remove.nth(1).waitFor({ state: "detached" });
            assert.equal(await remove.count(), 1);
            assert.equal(await draft.inputValue(), text);
            assert.equal(git("diff", "--name-only"), filename);
            assert.equal(git("diff", "--cached", "--name-only"), "");
            assert.deepEqual(failures, []);
          } finally {
            await browser.close();
          }
        },
        { seedAgent: true },
      );
    },
  );
