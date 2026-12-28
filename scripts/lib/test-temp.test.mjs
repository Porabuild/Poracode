import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withTestTemp } from "./test-temp.mjs";

function parentFolder(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), "test-temp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return join(root, "chosen");
}

await test("a Windows run gets a private folder that is deleted with its leftovers", async (t) => {
  const parent = parentFolder(t);
  const env = { PORACODE_TEST_TEMP_DIR: parent, Temp: "old", tmp: "old", KEEP: "1" };
  let used;
  const code = await withTestTemp(
    env,
    async (child) => {
      used = child.TEMP;
      assert.equal(child.TMP, used);
      assert.equal(dirname(used), parent);
      assert.equal(child.KEEP, "1");
      assert.equal("Temp" in child || "tmp" in child, false);
      fs.mkdirSync(join(used, "left"));
      fs.writeFileSync(join(used, "left", "state.sqlite"), "x");
      return 7;
    },
    { platform: "win32" },
  );
  assert.equal(code, 7);
  assert.equal(fs.existsSync(used), false);
  assert.deepEqual(fs.readdirSync(parent), []);
  assert.equal(env.Temp, "old");
});

await test("the folder is deleted when the run throws", async (t) => {
  const parent = parentFolder(t);
  const run = async () => {
    throw new Error("spawn failed");
  };
  await assert.rejects(
    withTestTemp({ PORACODE_TEST_TEMP_DIR: parent }, run, { platform: "win32" }),
    /spawn failed/u,
  );
  assert.deepEqual(fs.readdirSync(parent), []);
});

await test("other systems keep their own temporary folder", async (t) => {
  const parent = parentFolder(t);
  const env = { PORACODE_TEST_TEMP_DIR: parent };
  assert.equal(await withTestTemp(env, async (child) => child, { platform: "linux" }), env);
  assert.equal(fs.existsSync(parent), false);
});
