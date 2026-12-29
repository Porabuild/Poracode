import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseSync } from "oxc-parser";
import { testDeclarations } from "../scripts/test-declarations.mjs";

function declarations(source) {
  const result = parseSync("example.test.ts", source);
  assert.deepEqual(result.errors, []);
  return testDeclarations(result.program, source);
}

await test("lifecycle and cookie fixtures named test never add fake declarations", () => {
  assert.deepEqual(
    declarations(
      'import { it } from "vitest"; it("watch",()=>{const test=fixture(); test.window.emit("online");test.document.emit("pageshow");test.emit(cookie("token"));test.stop();});it("remove",()=>{});',
    ),
    ["watch", "remove"],
  );
});
await test("a parameterized declaration owns all rows and preserves modifier chains", () => {
  assert.deepEqual(
    declarations(
      'it.each([1,2])("case %s",fn);test.runIf(env).concurrent("online",fn);specify.skipIf(!active)("optional",fn);test.only.each([true])("enabled",fn);it.skip("pending",fn);it.todo("later");',
    ),
    ["case %s", "online", "optional", "enabled", "pending", "later"],
  );
  assert.deepEqual(
    declarations("it.each\x60name | value\x60('one',run); it.for(cases)(title,run);"),
    ["one", "title"],
  );
});
await test("fixture aliases, namespace imports and extended tests are still inventoried", () => {
  const source =
    'import {test as check,it as example} from "vitest";import * as runner from "vitest";const custom=check.extend({}); check("alias", run); example("example", run);custom("fixture",run);runner.it.each(samples)("many",run);runner.expect(result).toBe(true);';
  assert.deepEqual(declarations(source), ["alias", "example", "fixture", "many"]);
  assert.deepEqual(declarations('import trial from "node:test"; trial("node", fn);'), ["node"]);
});
