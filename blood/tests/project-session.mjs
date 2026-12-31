import { strict as assert } from "node:assert";
import { basename } from "node:path";

// A successful registration opens the selected draft automatically. Listen
// before the gesture and verify the host and the Git reader agree on its path.
export async function registerFolder(page, path, submit, { clean = false } = {}) {
  const [registered, snapshot] = await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/projects/command",
    ),
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/git/call" &&
        response.request().postDataJSON().procedure === "gitProjectSnapshot",
    ),
    submit(),
  ]);
  assert.equal(registered.status(), 200);
  assert.deepEqual(registered.request().postDataJSON(), { kind: "add-existing", path });
  const result = await registered.json();
  assert.equal(result.created, true);
  assert.equal(result.project.name, basename(path));
  assert.equal(result.project.location.path, path);
  assert.ok(result.projects.some((item) => item.id === result.project.id));
  assert.equal(snapshot.status(), 200);
  assert.deepEqual(
    snapshot.request().postDataJSON().payload.projectLocation,
    result.project.location,
  );
  await page
    .getByRole("textbox", { name: "Folder path on the server" })
    .waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Select branch", exact: true }).first().waitFor();
  const review = page.getByRole("button", { name: "Review changes", exact: true });
  if (clean) {
    const { status } = (await snapshot.json()).result;
    assert.equal(status.isRepo, true);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
    assert.equal(await review.count(), 0);
  } else await review.first().waitFor();
}

export async function projectContext(page) {
  const trigger = page.getByRole("button", { name: "Switch project", exact: true });
  await trigger.focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("button", { name: "Project Settings", exact: true }).waitFor();
  await page.getByRole("button", { name: "Open terminal", exact: true }).waitFor();
}

export async function chooseFolder(page, gesture = "keyboard") {
  const role = page.viewportSize().width < 768 ? "button" : "menuitem";
  const option = page.getByRole(role, {
    name: role === "button" ? "Add folder" : /^Add folder .+/u,
    exact: true,
    disabled: false,
  });
  await option.waitFor();
  if (role === "menuitem") assert.equal(await page.getByRole("menu").count(), 1);
  if (gesture === "keyboard") {
    await option.focus();
    await page.keyboard.press("Enter");
    return;
  }
  const box = await option.boundingBox();
  assert.ok(
    box &&
      box.width > 0 &&
      box.height > 0 &&
      box.x >= 0 &&
      box.y >= 0 &&
      box.x + box.width <= page.viewportSize().width + 0.01 &&
      box.y + box.height <= page.viewportSize().height + 0.01,
  );
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  if (gesture === "touch") await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}
