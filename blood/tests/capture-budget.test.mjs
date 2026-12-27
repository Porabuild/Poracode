import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exchangeBudget } from "./capture-budget.mjs";

await test("the 21st loopback exchange waits before minting the next link across capture jobs", async (t) => {
  const dir = await mkdtemp(join("tmp", "capture-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = 100;
  const delays = [];
  const pair = () =>
    exchangeBudget(
      dir,
      () => time,
      async (ms) => {
        delays.push(ms);
        time += ms;
      },
    );
  const first = pair();
  await first(() => {
    time += 110;
    return "grant-data";
  });
  for (let i = 1; i < 19; i++)
    await first(() => {
      time += 1000;
    });
  await assert.rejects(
    first(() => {
      throw Error("rejected");
    }),
    /rejected/u,
  );
  assert.deepEqual(delays, []);
  const path = join(dir, "visual-exchanges.json");
  const expected = [...Array.from({ length: 19 }, (_, i) => 210 + 1000 * i), 18210];
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
  const second = pair();
  await second(() => assert.equal(time, 300210));
  assert.deepEqual(delays, [282000]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [...expected.slice(1), 300210]);
  await second(() => assert.equal(time, 301210));
  time += 301000;
  await second(() => {});
  assert.deepEqual(delays, [282000, 1000]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [602210]);
});
