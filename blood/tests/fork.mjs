import { strict as assert } from "node:assert";

const button = (page, name) => page.getByRole("button", { name, exact: true }).first();

// The test owner and seeded source are disposable. Wait for the actual host
// snapshot and check the new conversation has opened without a runtime start.
export async function verifyFork(page, press) {
  const title = "Independent review";
  const history = (r) => new URL(r.url()).pathname.match(/^\/api\/threads\/([^/]+)\/history$/u);
  const post = (r) => new URL(r.url()).pathname.match(/^\/api\/threads\/([^/]+)\/command$/u);
  const copied = (await page.evaluate(() => window.capturedCopies)).length;
  await press(page, button(page, "Copy message"));
  await page.waitForFunction((n) => window.capturedCopies.length > n, copied, { timeout: 3500 });
  assert.equal(
    await page.evaluate(() => window.capturedCopies.at(-1)),
    "The **draft** stays with its worktree.\n\n- Preserve the selection\n- Keep the message\n\n\x60\x60\x60ts\nconst draft = drafts.get(threadId)\n\x60\x60\x60",
  );
  await press(page, button(page, "Fork from here"));
  const field = page.getByRole("textbox", { name: "Thread name" });
  await field.waitFor({ timeout: 3000 });
  assert.equal(await field.inputValue(), "Workspace review (fork)");
  await field.fill("🥝 temporary");
  assert.equal(await field.inputValue(), "🥝 temporary");
  await field.evaluate((el) => el.setSelectionRange(0, 2, "backward"));
  await page.keyboard.insertText("New");
  assert.equal(await field.inputValue(), "New temporary");
  await field.fill(title);
  assert.equal(await field.inputValue(), title);
  const [result, read] = await Promise.all([
    page.waitForResponse((r) => post(r) && r.request().method() === "POST", { timeout: 5500 }),
    page.waitForResponse(
      (r) => history(r) && new URL(r.url()).searchParams.has("completedTurnsLimit"),
      { timeout: 8000 },
    ),
    press(page, button(page, "Create fork")),
  ]);
  assert.equal(result.status(), 200);
  assert.ok(result.request().headers()["x-poracode-command-id"]);
  const target = post(result)[1];
  assert.notEqual(target, "sample-tools");
  assert.deepEqual(result.request().postDataJSON(), {
    kind: "fork",
    sourceThreadId: "sample-tools",
    throughItemId: "reply",
    title,
  });
  assert.equal(read.status(), 200);
  assert.equal(history(read)[1], target);
  const snapshot = await read.json();
  assert.equal(snapshot.thread.id, target);
  assert.equal(snapshot.thread.title, title);
  assert.equal(snapshot.thread.forkedFrom.threadId, "sample-tools");
  assert.equal(snapshot.runtimeItems.at(-1).id, "reply");
  await field.waitFor({ state: "hidden", timeout: 3500 });
  await page.waitForFunction(
    (t) => document.querySelector(".semantic-text")?.textContent?.includes(t),
    title,
    { timeout: 5000 },
  );
  console.log("complete answer copied and persisted fork confirmed by bounded host history");
}
