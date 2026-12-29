import assert from "node:assert/strict";
import test from "node:test";

import { speechSetup } from "../packages/app_web/browser/speech-setup.js";

const DOCS_URL = "https://github.com/anomalyco/hex#readme";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function installWindow(t, openImpl) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: { open: openImpl }, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
}

await test("idle frames do no work", (t) => {
  let opened = 0;
  let generated = 0;
  installWindow(t, () => {
    opened += 1;
  });
  const port = {
    speechSetupPending: () => 0,
    speechSetupExternalUrl: () => assert.fail("no url expected"),
    speechSetupJobId: () => assert.fail("no id expected"),
  };
  const bridge = speechSetup(port, () => {
    generated += 1;
    return "11111111-1111-4111-8111-111111111111";
  });
  bridge.frame();
  assert.equal(opened, 0);
  assert.equal(generated, 0);
});

await test("opens only the Hex docs URL and supplies random v4 job ids", (t) => {
  const opened = [];
  const supplied = [];
  installWindow(t, (url, target, features) => {
    opened.push({ url, target, features });
  });
  let flags = 3;
  let url = DOCS_URL;
  const port = {
    speechSetupPending: () => flags,
    speechSetupExternalUrl() {
      flags &= ~1;
      return url;
    },
    speechSetupJobId(id) {
      flags &= ~2;
      supplied.push(id);
      return true;
    },
  };
  const bridge = speechSetup(port);
  bridge.frame();
  assert.deepEqual(opened, [{ url: DOCS_URL, target: "_blank", features: "noopener,noreferrer" }]);
  assert.equal(supplied.length, 1);
  assert.match(supplied[0], UUID_V4);

  // Refuses spoofed URLs and non-v4 ids, and stops after close.
  url = "https://evil.example/hex";
  flags = 3;
  const guarded = speechSetup(port, () => "not-a-uuid");
  guarded.frame();
  assert.equal(opened.length, 1);
  assert.equal(supplied.length, 1);

  guarded.close();
  url = DOCS_URL;
  flags = 1;
  guarded.frame();
  assert.equal(opened.length, 1);
});
