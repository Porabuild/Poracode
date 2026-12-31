import assert from "node:assert/strict";
import { test } from "node:test";
import { microphoneFailure } from "../packages/app_web/browser/microphone-permission.js";

for (const [name, value, expected] of [
  ["permission refusal", new DOMException("denied", "NotAllowedError"), "denied"],
  ["security refusal", new DOMException("blocked", "SecurityError"), "denied"],
  ["missing microphone", new DOMException("missing", "NotFoundError"), "missing"],
  ["legacy missing device", new DOMException("missing", "DevicesNotFoundError"), "missing"],
  ["capture failure", new Error("failed"), "failure"],
  ["untrusted error name", { name: "NotAllowedError" }, "failure"],
  ["untrusted token", "denied", "failure"],
  ["absent error", null, "failure"],
]) {
  await test("the browser distinguishes microphone " + name, () => {
    assert.equal(microphoneFailure(value), expected);
  });
}
