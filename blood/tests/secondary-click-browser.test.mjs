import assert from "node:assert/strict";
import test from "node:test";
import { session } from "./settings-session.mjs";

await test("Chromium routes secondary surface presses to Wasm and preserves DOM editing", async () => {
  await session(async ({ page, link, target }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { value: "MacIntel" });
      window.addEventListener("contextmenu", (event) => {
        window.contextSuppressed = event.defaultPrevented;
      });
    });
    await page.goto(link);
    const thread = target("Fork smoke source");
    await thread.waitFor();
    const box = await thread.boundingBox();
    assert.ok(box && box.x < 350, "use the sidebar row, not the overview");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.click(x, y, { button: "right" });
    await target("Rename").waitFor();
    assert.equal(await page.evaluate(() => window.contextSuppressed), true);
    await page.keyboard.press("Escape");
    await target("Rename").waitFor({ state: "hidden" });

    await page.keyboard.down("Control");
    await page.mouse.click(x, y);
    await page.keyboard.up("Control");
    await target("Rename").waitFor();
    await page.keyboard.press("Escape");
    await target("Rename").waitFor({ state: "hidden" });

    // Put DOM editors over the same coordinates. A leaked secondary down
    // would be prevented by the host and would reopen the row's menu.
    const preserved = await page.evaluate(
      (point) => {
        const surface = document.querySelector("#surface");
        return ["input", "textarea", "div"].map((tag) => {
          const editor = document.createElement(tag);
          if (tag === "div") editor.contentEditable = "true";
          surface.append(editor);
          try {
            return editor.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                cancelable: true,
                isPrimary: true,
                pointerType: "mouse",
                pointerId: 23,
                button: 2,
                clientX: point.x,
                clientY: point.y,
              }),
            );
          } finally {
            editor.remove();
          }
        });
      },
      { x, y },
    );
    assert.deepEqual(preserved, [true, true, true]);
    assert.equal(await target("Rename").count(), 0);
  });
});
