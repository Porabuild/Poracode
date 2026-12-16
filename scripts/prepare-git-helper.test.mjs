import assert from "node:assert/strict";
import { it } from "node:test";
import { spec } from "./prepare-git-helper.mjs";

void it("rejects the previous deployed v5 helper before staging the v6 tree client", () => {
  const previous = {
    helper: "poracode-git-helper",
    helperVersion: "0.7.0",
    protocolVersion: 5,
    platform: "win32",
    arch: "x64",
  };
  const expected = spec.expectedVersion();
  assert.equal(expected, 6);
  assert.throws(() => spec.validateHello(previous, "old-helper.exe", expected), /incompatible/u);
  assert.doesNotThrow(() =>
    spec.validateHello(
      { ...previous, helperVersion: "0.8.0", protocolVersion: 6 },
      "current-helper.exe",
      expected,
    ),
  );
});
