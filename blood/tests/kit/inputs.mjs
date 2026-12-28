// Real browser edits and pointer gestures. The form's appearance alone
// cannot prove that a mounted editor has an accepting document route.
import { strict as assert } from "node:assert";

async function settle(page) {
  await page.evaluate(async () => {
    await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
  });
}

export async function exerciseInputs(page, source) {
  const toggle = page.getByRole("switch", { name: "Enable alerts" });
  const checked = () =>
    toggle.evaluate((el) =>
      el instanceof HTMLInputElement ? el.checked : el.ariaChecked === "true",
    );
  assert.equal(await checked(), false);
  const track = await toggle.evaluate((el) => {
    const node = el.closest(".switch")?.querySelector(".switch__control") ?? el;
    const r = node.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  });
  assert.equal(track.w, 40);
  assert.equal(track.h, 20);
  await page.mouse.move(track.x, track.y);
  await settle(page);
  assert.equal(
    await page.evaluate(
      ({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)).cursor,
      track,
    ),
    "default",
  );
  await page.mouse.click(track.x, track.y);
  await settle(page);
  assert.equal(await checked(), true, "pointer activation of the visible track");
  await page.mouse.move(2, 2);
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  const search = page.locator('input[aria-label="Search repositories"]');
  const area = page.getByRole("textbox", { name: "Description", exact: true });
  assert.equal(await search.getAttribute("placeholder"), "Search repositories…");
  await name.click();
  await page.keyboard.insertText("Ébauche");
  await search.click();
  await page.keyboard.insertText("repo 👩‍💻");
  await settle(page);
  assert.equal(await search.inputValue(), "repo 👩‍💻");
  const clear = page.getByRole("button", { name: "Clear search", exact: true });
  const button = await clear.boundingBox();
  assert.ok(button && button.width > 0 && button.height > 0);
  await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
  await settle(page);
  assert.equal(await search.inputValue(), "");
  assert.ok(
    await search.evaluate((el) => el === document.activeElement),
    source + " must return focus after clearing search",
  );
  if (source === "wasm") {
    assert.equal(await clear.count(), 0);
  } else {
    // SearchField keeps a 20px placeholder for the clearing action.
    // The empty state removes its ink and pointer and keyboard targets.
    assert.deepEqual(
      await clear.evaluate((el) => {
        const css = getComputedStyle(el);
        return [
          css.opacity,
          css.pointerEvents,
          el.tabIndex,
          el.closest(".search-field").dataset.empty,
        ];
      }),
      ["0", "none", -1, "true"],
    );
  }
  await page.keyboard.insertText("new query");
  await area.click();
  const content = "Привіт 👏\nline 2";
  await page.keyboard.insertText(content);
  await settle(page);
  assert.equal(await area.inputValue(), content, source + " rejected a live textarea edit");
  const before = await area.boundingBox();
  assert.ok(before);
  const x = before.x + before.width - 4,
    y = before.y + before.height - 4;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 30, { steps: 4 });
  await page.mouse.up();
  await settle(page);
  const after = await area.boundingBox();
  assert.equal(after?.height, before.height + 30, "vertical resize");
  assert.equal(after?.width, before.width, "resize width");
  assert.equal(await area.inputValue(), content, source + " lost the document during resize");
  assert.equal(await search.inputValue(), "new query");
  assert.equal(await name.inputValue(), "Ébauche");
  await area.focus();
  await area.evaluate((el) =>
    el.setSelectionRange(el.value.indexOf("👏"), el.value.indexOf("👏") + 2),
  );
  await settle(page);
  await page.keyboard.insertText("青");
  await settle(page);
  assert.equal(
    await area.inputValue(),
    "Привіт 青\nline 2",
    source + " UTF-16 selection replacement",
  );
}
