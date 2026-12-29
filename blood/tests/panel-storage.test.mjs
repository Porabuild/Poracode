import { test } from "node:test";
import { strict as assert } from "node:assert";
import { panelStorage, splitKey } from "../packages/app_web/browser/panel-storage.js";

const legacy = "poracode-right-panel-split-percent";
await test("the split adapter restores the renderer value once and isolates new device commits", () => {
  const values = new Map([[legacy, "65.125"]]);
  let pending = 0;
  let writes = 0;
  const hydrated = [];
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      writes++;
      values.set(key, value);
    },
  };
  const port = {
    restoreSplit: (n) => hydrated.push(n),
    splitChange: () => {
      const value = pending;
      pending = 0;
      return value;
    },
  };
  const flush = panelStorage(port, () => storage);
  assert.deepEqual(hydrated, [65.125]);
  flush();
  assert.equal(writes, 0);
  pending = 28.75;
  flush();
  flush();
  assert.equal(writes, 1);
  assert.equal(values.get(legacy), "65.125");
  assert.equal(values.get(splitKey), "28.75");
  panelStorage(port, () => storage);
  assert.deepEqual(hydrated, [65.125, 28.75]);
});
await test("bad numbers, a blocked store and quota errors never block the next gesture", () => {
  const results = [];
  let pending = Infinity;
  let writes = 0;
  const port = { restoreSplit: (n) => results.push(n), splitChange: () => pending };
  panelStorage(port, () => {
    throw Error("blocked");
  })();
  const flush = panelStorage(port, () => ({
    getItem: () => "NaN",
    setItem: () => {
      writes++;
      throw Error("quota");
    },
  }));
  for (const n of [undefined, 0, -1, Infinity, NaN, 1234]) {
    pending = n;
    flush();
  }
  assert.deepEqual(results, []);
  assert.equal(writes, 0);
  pending = 55;
  flush();
  assert.equal(writes, 1);
});
