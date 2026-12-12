import assert from "node:assert/strict";
import { it } from "node:test";
import { spec } from "./prepare-git-helper.mjs";

void it("rejects the previous deployed v4 helper before staging the v5 tree client", () => {
  const previous = {
    helper: "poracode-git-helper",
    helperVersion: "0.6.0",
    protocolVersion: 4,
    platform: "win32",
    arch: "x64",
  };
  const expected = spec.expectedVersion();
  assert.equal(expected, 5);
  assert.throws(() => spec.validateHello(previous, "old-helper.exe", expected), /incompatible/u);
  assert.doesNotThrow(() =>
    spec.validateHello(
      { ...previous, helperVersion: "0.7.0", protocolVersion: 5 },
      "current-helper.exe",
      expected,
    ),
  );
});
