// Exercise pointer capture, directional keys and live range projection on the
// actual split control. The original host persists only release or key changes.
import { splitKey } from "../../packages/app_web/browser/panel-storage.js";
import { strict as assert } from "node:assert";

const key = "poracode-right-panel-split-percent";
export async function exerciseSplit(page, source) {
  const grip = page.getByRole("separator", { name: "Resize split", exact: true });
  await grip.waitFor();
  const attr = (name) => grip.getAttribute("aria-" + name);
  assert.equal(await attr("orientation"), "horizontal");
  assert.equal(await attr("valuemin"), "20");
  assert.equal(await attr("valuemax"), "80");
  assert.equal(await attr("valuenow"), "50");
  assert.equal(await grip.getAttribute("data-dragging"), null);
  const rect = await grip.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height === 10);
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  const original = source !== "wasm";
  const deviceKey = original ? key : splitKey;
  const stored = () => page.evaluate((k) => localStorage.getItem(k), deviceKey);
  const unchanged = () => page.evaluate((k) => localStorage.getItem(k), original ? splitKey : key);
  const before = await stored();
  const other = await unchanged();
  const expectSaved = async (value) => {
    await page.waitForFunction(
      ([k, n]) => Math.round(Number(localStorage.getItem(k))) === n,
      [deviceKey, value],
    );
    assert.equal(Math.round(Number(await stored())), value);
    assert.equal(await unchanged(), other);
  };
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x - rect.width / 2 - 12, y + 54, { steps: 2 });
    await page.waitForFunction((top) => {
      const node = document.querySelector("[role=separator][aria-valuenow]");
      return node && node.getBoundingClientRect().y > top + 50;
    }, rect.y);
    const during = await grip.boundingBox();
    assert.ok(Math.abs(during.y - rect.y - 54) <= 1, source + " drag drift");
    assert.equal(await stored(), before);
    assert.equal(await grip.getAttribute("data-dragging"), "true");
  } finally {
    await page.mouse.up();
  }
  const read = async (n) => {
    await page.waitForFunction(
      (want) =>
        document.querySelector("[role=separator][aria-valuenow]")?.getAttribute("aria-valuenow") ===
        String(want),
      n,
    );
    assert.equal(await attr("valuenow"), String(n));
  };
  await read(57);
  await expectSaved(57);
  assert.equal(await grip.getAttribute("data-dragging"), null);
  const committed = await stored();
  await page.reload({ waitUntil: "load" });
  await read(57);
  assert.equal(await stored(), committed);
  const again = await grip.boundingBox();
  assert.ok(again && Math.abs(again.y - rect.y - 54) <= 1, source + " lost its split after reload");
  await grip.focus();
  for (const [button, percentage] of [
    ["ArrowRight", 57],
    ["ArrowDown", 59],
    ["ArrowUp", 57],
    ["End", 80],
    ["Home", 20],
  ]) {
    await page.keyboard.press(button);
    await read(percentage);
    await expectSaved(percentage);
  }
  for (let n = 22; n <= 50; n += 2) await page.keyboard.press("ArrowDown");
  await read(50);
  const restored = await grip.boundingBox();
  assert.equal(restored.y, rect.y);
  await expectSaved(50);
  assert.equal(Number(await stored()), 50);
  await page.evaluate(
    ([k, prior]) => {
      if (prior === null) localStorage.removeItem(k);
      else localStorage.setItem(k, prior);
    },
    [deviceKey, before],
  );
}
