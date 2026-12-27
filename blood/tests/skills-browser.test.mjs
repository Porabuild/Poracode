import { strict as assert } from "node:assert";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { session } from "./settings-session.mjs";

const call = (page, name) =>
  page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/git/call" &&
      r.request().postDataJSON().procedure === name,
  );

async function settings({ page, press, target }, compact) {
  if (compact) await press("More");
  await press("Settings");
  if (compact) await press("Desktop Settings Agents, skills, MCP, plugins, usage, and more");
  const ready = call(page, "scanSkills");
  await press(compact ? "Skills Shared skills across agents" : "Skills");
  const res = await ready;
  assert.equal(res.status(), 200);
  assert.equal(res.request().postDataJSON().payload.projectLocation, undefined);
  await target("Skills location").waitFor();
  const scan = (await res.json()).result;
  return scan.skills.find((skill) => skill.name === "review-notes");
}

async function setup(client, width) {
  const { dir, page, link } = client;
  const path = join(dir, ".agents", "skills", "review-notes");
  const file = join(path, "SKILL.md");
  const original =
    "---\nname: review-notes\ndescription: Check the release notes.\n---\n\nPreserve the changelog.";
  await mkdir(path, { recursive: true });
  await writeFile(file, original);
  await page.setViewportSize({ width, height: 844 });
  await page.goto(link);
  const skill = await settings(client, width < 768);
  assert.ok(
    skill?.mutable && skill.enabled && skill.valid,
    "expected writable skill inside the disposable home",
  );
  assert.equal(skill.scope, "global");
  return { file, original };
}

for (const width of [1280, 390]) {
  await test(
    "Skills at " +
      width +
      " use the paired file and Enter preserves multiline drafts through host confirmation",
    async () => {
      await session(async (client) => {
        const { page, press, target, pair } = client;
        const { file, original } = await setup(client, width);
        const read = call(page, "readExternalFile");
        await press("View review-notes");
        const loaded = await read;
        assert.equal(loaded.status(), 200);
        const result = (await loaded.json()).result;
        assert.equal(result.content, original);
        await press("View raw");
        await target("View rendered").waitFor();
        await press("Edit");
        const editor = page.locator("#surface textarea").filter({ visible: true }).last();
        await editor.waitFor();
        assert.equal(await editor.inputValue(), original);
        assert.equal(await editor.getAttribute("data-composer"), null);
        await editor.focus();
        await editor.evaluate((e) => e.setSelectionRange(e.value.length, e.value.length));
        await editor.press("Enter");
        await editor.pressSequentially("Keep examples.");
        const changed = original + "\nKeep examples.";
        assert.equal(await editor.inputValue(), changed);
        assert.equal(await readFile(file, "utf8"), original);
        const saving = call(page, "writeExternalFile");
        await press("Save");
        const response = await saving;
        assert.equal(response.status(), 200);
        const request = response.request().postDataJSON().payload;
        assert.equal(request.content, changed);
        assert.equal(request.baseModifiedAtMs, result.modifiedAtMs);
        assert.equal(request.absolutePath, loaded.request().postDataJSON().payload.absolutePath);
        assert.equal(await readFile(file, "utf8"), changed);
        assert.equal(
          await page.evaluate(
            (text) => Object.values(localStorage).some((value) => value.includes(text)),
            changed,
          ),
          false,
        );
        await target("Edit").waitFor();
        await press("Close");
        // A new pairing changes only the URL fragment. Navigate away
        // first so this is a fresh Wasm model and connection.
        await page.goto("about:blank");
        await page.goto(pair());
        const again = await settings(client, width < 768);
        assert.equal(again.name, "review-notes");
        const fresh = call(page, "readExternalFile");
        await press("View review-notes");
        assert.equal((await (await fresh).json()).result.content, changed);
        await press("Edit");
        const other = "A newer host revision.";
        await editor.fill("Unsaved work");
        await writeFile(file, other);
        const conflict = call(page, "writeExternalFile");
        await press("Save");
        assert.ok(!(await conflict).ok());
        await target("Cancel").waitFor();
        assert.equal(await editor.inputValue(), "Unsaved work");
        assert.equal(await readFile(file, "utf8"), other);
      });
    },
  );
}

await test("paired skill toggles follow the owner's moved folder and a cancelled delete cannot remove the folder", async () => {
  await session(async (client) => {
    const { page, press, target } = client;
    const { file, original } = await setup(client, 1280);
    const hold = Promise.withResolvers();
    const started = page.waitForRequest(
      (r) =>
        new URL(r.url()).pathname === "/api/git/call" &&
        r.postDataJSON().procedure === "setSkillEnabled",
    );
    const commands = [];
    const replies = [];
    const observed = [];
    await page.route("**/api/git/call", async (route) => {
      const req = route.request().postDataJSON();
      if (["setSkillEnabled", "scanSkills", "deleteSkill"].includes(req.procedure))
        commands.push(req);
      if (req.procedure === "setSkillEnabled" && commands.length === 1) {
        await hold.promise;
      }
      await route.continue();
    });
    page.on("response", (response) => {
      if (new URL(response.url()).pathname !== "/api/git/call") return;
      const name = response.request().postDataJSON().procedure;
      if (name === "setSkillEnabled") replies.push(response.status());
      if (name === "scanSkills") observed.push(response.status());
    });
    const first = target("Disable review-notes", "switch");
    const relocated = call(page, "scanSkills");
    const latest = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/git/call" &&
        r.request().postDataJSON().procedure === "scanSkills" &&
        replies.length === 2,
    );
    await first.waitFor();
    assert.equal(await first.isChecked(), true);
    try {
      await press("Disable review-notes", "switch");
      await started;
      const second = target("Enable review-notes", "switch");
      await second.waitFor();
      assert.equal(await second.isEnabled(), true);
      assert.equal(await second.isChecked(), false);
      await press("Enable review-notes", "switch");
      assert.equal(await first.isChecked(), true);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].payload.enabled, false);
    } finally {
      hold.resolve();
    }
    const refreshed = await latest;
    const moved = (await (await relocated).json()).result.skills.find(
      (row) => row.name === "review-notes",
    );
    assert.ok(moved && !moved.enabled);
    assert.notEqual(moved.absolutePath, commands[0].payload.absolutePath);
    assert.deepEqual(replies, [200, 200]);
    assert.deepEqual(observed, [200, 200]);
    assert.deepEqual(
      commands.map(({ procedure }) => procedure),
      ["setSkillEnabled", "scanSkills", "setSkillEnabled", "scanSkills"],
    );
    assert.equal(commands[2].payload.absolutePath, moved.absolutePath);
    assert.equal(commands[2].payload.enabled, true);
    const available = (await refreshed.json()).result.skills;
    const restored = available.find((skill) => skill.name === "review-notes");
    assert.ok(restored?.enabled);
    assert.equal(restored.absolutePath, commands[0].payload.absolutePath);
    await press("Delete review-notes");
    await press("Cancel");
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(commands.length, 4);
    await press("Delete review-notes");
    const deletion = call(page, "deleteSkill");
    const after = call(page, "scanSkills");
    await press("Delete");
    assert.equal((await deletion).status(), 200);
    assert.ok(
      !(await (await after).json()).result.skills.some((skill) => skill.name === "review-notes"),
    );
    await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
  });
});
