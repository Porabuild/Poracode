import { strict as assert } from "node:assert";
import { test } from "node:test";
import { session } from "./settings-session.mjs";

const route = "/api/memory/catalog";
const reply = (page, action) =>
  page.waitForResponse(
    (r) => new URL(r.url()).pathname === route && r.request().postDataJSON().action === action,
  );

async function open(client, compact) {
  const { page, press, target } = client;
  if (compact) await press("More");
  await press("Settings");
  if (compact) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const ready = reply(page, "status");
  await press(compact ? "Memory Shared notes across providers" : "Memory");
  const response = await ready;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { action: "status" });
  assert.equal(await target("Dream now").count(), 0);
  assert.equal(await target("Sync now").count(), 0);
  // The catalog follows the settings and model rows. The compact screen
  // projects only visible controls, just like assistive focus navigation.
  const size = page.viewportSize();
  await page.mouse.move(size.width * 0.68, size.height * 0.72);
  await page.mouse.wheel(0, 2400);
  await target("Manage memories").waitFor();
  const items = reply(page, "list");
  await press("Manage memories");
  const list = await items;
  assert.equal(list.status(), 200);
  assert.deepEqual(list.request().postDataJSON(), { action: "list" });
  return (await list.json()).result;
}

for (const width of [1280, 390]) {
  const compact = width < 768;
  await test(
    "memory catalog at " +
      width +
      " saves and edits on the selected owner, survives re-pairing, and confirms deletion",
    async () => {
      await session(async (client) => {
        const { page, press, target, link, pair } = client;
        await page.setViewportSize({ width, height: 844 });
        await page.goto(link);
        const before = await open(client, compact);
        assert.deepEqual(before, []);
        const note = "Leave private drafts on this host.";
        const changed = "Leave private drafts on this host after reconnect.";
        const save = async (text, label) => {
          const input = target("Memory", "textbox");
          await input.fill(text);
          assert.equal(await input.inputValue(), text);
          assert.equal(await input.getAttribute("data-composer"), null);
          await page.waitForFunction(
            (targetLabel) =>
              [...document.querySelectorAll("button")].some(
                (b) => b.ariaLabel === targetLabel && !b.disabled,
              ),
            label,
          );
          const pending = reply(page, "save");
          const rows = reply(page, "list");
          if (label === "Add") {
            await input.press(compact ? "Control+Enter" : "Meta+Enter");
          } else {
            await press(label);
          }
          const response = await pending;
          assert.equal(response.status(), 200);
          const data = response.request().postDataJSON();
          assert.equal(data.entry.summary, text);
          assert.equal(data.entry.pinned, true);
          if (label === "Add")
            assert.deepEqual(data, {
              action: "save",
              entry: {
                scope: "global",
                category: "user",
                summary: text,
                body: text,
                polarity: "positive",
                pinned: true,
              },
            });
          const result = (await (await rows).json()).result;
          assert.equal(result.length, 1);
          assert.equal(result[0].summary, text);
          return result[0];
        };
        await press("Add a memory");
        await press("Pin to top", "switch");
        await page.getByRole("switch", { name: "Pin to top", checked: true }).waitFor();
        const created = await save(note, "Add");
        assert.ok(created.id);
        if (compact) await press("Memory actions");
        await press("Edit");
        const updated = await save(changed, "Save");
        assert.equal(updated.id, created.id);
        assert.equal(
          await page.evaluate(
            (text) => Object.values(localStorage).some((value) => value.includes(text)),
            changed,
          ),
          false,
        );
        await page.goto("about:blank");
        await page.goto(pair());
        const rows = await open(client, compact);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, created.id);
        assert.equal(rows[0].summary, changed);
        if (compact) await press("Memory actions");
        await press("Delete");
        await press("Cancel");
        if (compact && !(await target("Delete").count())) await press("Memory actions");
        await press("Delete");
        const deleted = reply(page, "delete");
        const final = reply(page, "list");
        await press("Delete");
        const confirmation = await deleted;
        assert.equal(confirmation.status(), 200);
        assert.equal(confirmation.request().postDataJSON().id, created.id);
        assert.deepEqual((await (await final).json()).result, []);
      });
    },
  );
}
