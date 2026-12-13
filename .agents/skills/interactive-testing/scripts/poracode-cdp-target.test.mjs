import assert from "node:assert/strict";
import { test } from "node:test";
import { isCdpWindowReady, resolveAllowWithoutDevBridge } from "./poracode-cdp-target.mjs";

const RENDERED_STATE = Object.freeze({
  windowKind: "main",
  readyState: "complete",
  rootChildren: 1,
  bodyTextLength: 42,
  devBridge: false,
  viteError: null,
  crashScreen: false,
});

void test("development renderers still require the DEV bridge", () => {
  assert.equal(resolveAllowWithoutDevBridge(undefined, "development"), false);
  assert.equal(resolveAllowWithoutDevBridge(undefined, ""), false);
  assert.equal(isCdpWindowReady(RENDERED_STATE, "main"), false);
});

void test("production renderers accept a rendered app root without the DEV bridge", () => {
  assert.equal(resolveAllowWithoutDevBridge(undefined, "prod"), true);
  assert.equal(isCdpWindowReady(RENDERED_STATE, "main", { allowWithoutDevBridge: true }), true);
  assert.equal(
    isCdpWindowReady({ ...RENDERED_STATE, crashScreen: true }, "main", {
      allowWithoutDevBridge: true,
    }),
    false,
  );
  assert.equal(
    isCdpWindowReady({ ...RENDERED_STATE, rootChildren: 0 }, "main", {
      allowWithoutDevBridge: true,
    }),
    false,
  );
});

void test("the explicit option overrides the environment", () => {
  assert.equal(resolveAllowWithoutDevBridge(true, "development"), true);
  assert.equal(resolveAllowWithoutDevBridge(false, undefined), false);
  assert.equal(isCdpWindowReady({ ...RENDERED_STATE, devBridge: true }, "main"), true);
});
