import assert from "node:assert/strict";
import test from "node:test";

import { feedbackBridge } from "../packages/app_web/browser/feedback.js";

const FEEDBACK_URL = "https://poracode.com/api/feedback";
const ISSUES_URL = "https://github.com/Porabuild/Poracode/issues";

function installGlobals(t, { fetchImpl, openImpl }) {
  const appended = [];
  const createdInputs = [];
  const surface = {
    append(node) {
      appended.push(node);
    },
  };
  const doc = {
    body: surface,
    getElementById: (id) => (id === "surface" ? surface : null),
    createElement(tag) {
      assert.equal(tag, "input");
      const node = {
        tag,
        type: "",
        multiple: false,
        hidden: false,
        accept: "",
        files: [],
        onchange: null,
        oncancel: null,
        clicked: 0,
        removed: 0,
        click() {
          node.clicked += 1;
        },
        remove() {
          node.removed += 1;
        },
      };
      createdInputs.push(node);
      return node;
    },
  };
  const win = { open: openImpl };
  for (const [name, value] of [
    ["fetch", fetchImpl],
    ["window", win],
    ["document", doc],
  ]) {
    const orig = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (orig) Object.defineProperty(globalThis, name, orig);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return { appended, createdInputs };
}

async function readBody(res, limit) {
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > limit) throw new Error("oversized");
  return buf;
}

await test("idle feedback frame performs no network, DOM or window work", (t) => {
  let fetched = 0;
  let opened = 0;
  const { createdInputs } = installGlobals(t, {
    fetchImpl: () => {
      fetched += 1;
      throw new Error("unexpected fetch");
    },
    openImpl: () => {
      opened += 1;
    },
  });
  const port = {
    feedbackPending: () => 0,
    feedbackEffects: () => assert.fail("no effects expected"),
    feedbackFilePick: () => assert.fail("no pick expected"),
    feedbackExternalUrl: () => assert.fail("no url expected"),
    feedbackActiveHandles: () => assert.fail("no handle prune expected"),
  };
  const fb = feedbackBridge(port, () => assert.fail("no redraw expected"), readBody);
  fb.frame();
  assert.equal(fetched, 0);
  assert.equal(opened, 0);
  assert.equal(createdInputs.length, 0);
});

await test("config and create requests enforce origin, omit credentials, refuse redirects and bound responses", async (t) => {
  const requests = [];
  const replies = [];
  const configReplies = [];
  let redraws = 0;
  installGlobals(t, {
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (init.method === "GET") {
        return new Response('{"enabled":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (requests.length === 2) {
        return new Response('{"receipt":"550e8400-e29b-41d4-a716-446655440000","grants":[]}', {
          status: 200,
        });
      }
      return new Response("", { status: 302, headers: { location: "https://evil.example/" } });
    },
    openImpl: () => {},
  });

  let pendingFlags = 1;
  let queued = [
    {
      kind: "fetch_config",
      request_id: 1,
      url: FEEDBACK_URL,
      method: "GET",
      credentials: "omit",
      timeout_ms: 10000,
    },
    {
      kind: "fetch_config",
      request_id: 2,
      url: "https://evil.example/api/feedback",
      method: "GET",
      credentials: "omit",
      timeout_ms: 10000,
    },
    {
      kind: "request",
      request_id: 3,
      url: FEEDBACK_URL,
      method: "POST",
      credentials: "omit",
      content_type: "application/json",
      body: '{"version":1}',
      timeout_ms: 150000,
    },
    {
      kind: "request",
      request_id: 4,
      url: FEEDBACK_URL,
      method: "POST",
      credentials: "omit",
      content_type: "application/json",
      body: '{"action":"complete"}',
      timeout_ms: 150000,
    },
  ];
  const port = {
    feedbackPending: () => pendingFlags,
    feedbackEffects() {
      pendingFlags = 0;
      const out = queued;
      queued = [];
      return out;
    },
    feedbackConfigReply(id, status, bytes) {
      configReplies.push({ id, status, text: new TextDecoder().decode(bytes) });
      return true;
    },
    feedbackReply(id, status, bytes) {
      replies.push({ id, status, text: new TextDecoder().decode(bytes) });
      return true;
    },
  };
  const fb = feedbackBridge(
    port,
    () => {
      redraws += 1;
    },
    readBody,
  );
  fb.frame();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(requests.length, 3);
  for (const r of requests) {
    assert.equal(r.url, FEEDBACK_URL);
    assert.equal(r.init.credentials, "omit");
    assert.equal(r.init.referrerPolicy, "no-referrer");
    assert.equal(r.init.redirect, "error");
    assert.equal(r.init.cache, "no-store");
    assert.ok(!r.init.headers?.Authorization);
  }
  assert.deepEqual(
    [...configReplies].sort((a, b) => a.id - b.id),
    [
      { id: 1, status: 200, text: '{"enabled":true}' },
      { id: 2, status: 0, text: "" },
    ],
  );
  assert.deepEqual(
    [...replies].sort((a, b) => a.id - b.id),
    [
      {
        id: 3,
        status: 200,
        text: '{"receipt":"550e8400-e29b-41d4-a716-446655440000","grants":[]}',
      },
      { id: 4, status: 0, text: "" },
    ],
  );
  assert.equal(redraws, 4);
});

await test("file picker, upload bytes from picked files only, handle pruning, external URLs and close abort", async (t) => {
  const uploads = [];
  const opened = [];
  const uploadDone = [];
  const addedBatches = [];
  let pendingFetchSignal;
  const { createdInputs } = installGlobals(t, {
    fetchImpl: (url, init) => {
      if (init.method === "PUT") {
        uploads.push({ url, init });
        return Promise.resolve(new Response('{"url":"https://blob.example/x"}', { status: 200 }));
      }
      pendingFetchSignal = init.signal;
      return new Promise(() => {});
    },
    openImpl: (url, target, features) => {
      opened.push({ url, target, features });
    },
  });

  let flags = 2;
  let activeHandles = [];
  let externalUrl = "";
  let effects = [];
  let acceptBatch = true;
  const grants = new Map();
  const port = {
    feedbackPending: () => flags | (activeHandles.length << 8),
    feedbackFilePick() {
      flags &= ~2;
      return true;
    },
    feedbackAddFiles(batch) {
      addedBatches.push(batch);
      if (acceptBatch) activeHandles = batch.map((f) => f.handle);
      return acceptBatch;
    },
    feedbackActiveHandles: () => activeHandles,
    feedbackEffects() {
      flags &= ~1;
      const out = effects;
      effects = [];
      return out;
    },
    feedbackUploadGrant: (id) => grants.get(id) ?? null,
    feedbackUploadDone(id, ok, msg) {
      uploadDone.push({ id, ok, msg });
      return true;
    },
    feedbackExternalUrl() {
      flags &= ~4;
      const next = externalUrl;
      externalUrl = "";
      return next;
    },
    feedbackConfigReply: () => assert.fail("closed client must not deliver replies"),
  };

  let redraws = 0;
  const fb = feedbackBridge(
    port,
    () => {
      redraws += 1;
    },
    readBody,
  );

  // Trigger file picker and select one PNG file.
  fb.frame();
  assert.equal(createdInputs.length, 1);
  assert.equal(createdInputs[0].accept, ".png,.jpg,.jpeg,.webp,.gif,.mp4,.webm");
  assert.equal(createdInputs[0].clicked, 1);
  const pickedFile = new File(["PNGDATA!"], "screen.png", { type: "image/png" });
  createdInputs[0].files = [pickedFile];
  createdInputs[0].onchange();
  assert.equal(addedBatches.length, 1);
  const handle = addedBatches[0][0].handle;
  assert.equal(addedBatches[0][0].name, "screen.png");
  assert.equal(addedBatches[0][0].size, 8);

  // Upload using picked handle succeeds; unknown handle fails without touching fetch.
  grants.set(10, {
    path: "feedback:v1:550e8400-e29b-41d4-a716-446655440000/0",
    type: "image/png",
    token: "vercel_blob_client_store77_secretpayload",
  });
  grants.set(11, {
    path: "feedback:v1:550e8400-e29b-41d4-a716-446655440000/1",
    type: "image/png",
    token: "vercel_blob_client_store77_secretpayload",
  });
  effects = [
    { kind: "upload", request_id: 10, attachment_index: 0, attachment_handle: handle },
    { kind: "upload", request_id: 11, attachment_index: 1, attachment_handle: 999 },
  ];
  flags = 1;
  fb.frame();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(uploads.length, 1);
  assert.equal(
    uploads[0].url,
    "https://vercel.com/api/blob/?pathname=feedback%3Av1%3A550e8400-e29b-41d4-a716-446655440000%2F0",
  );
  assert.equal(uploads[0].init.credentials, "omit");
  assert.equal(uploads[0].init.redirect, "error");
  assert.equal(uploads[0].init.headers["x-vercel-blob-access"], "private");
  assert.equal(uploads[0].init.headers["x-content-type"], "image/png");
  assert.equal(uploads[0].init.headers["x-vercel-blob-store-id"], "store77");
  assert.equal(uploads[0].init.body, pickedFile);
  assert.deepEqual(uploadDone, [
    { id: 11, ok: false, msg: "" },
    { id: 10, ok: true, msg: "" },
  ]);

  // Removing the file from active handles prunes it so subsequent uploads fail closed.
  activeHandles = [];
  fb.frame();
  effects = [{ kind: "upload", request_id: 12, attachment_index: 0, attachment_handle: handle }];
  grants.set(12, grants.get(10));
  flags = 1;
  fb.frame();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploadDone.at(-1), { id: 12, ok: false, msg: "" });

  // External URLs open only GitHub issues links.
  externalUrl = ISSUES_URL;
  flags = 4;
  fb.frame();
  externalUrl = "https://github.com/Porabuild/Poracode/issues/99";
  flags = 4;
  fb.frame();
  externalUrl = "https://evil.example/phish";
  flags = 4;
  fb.frame();
  assert.deepEqual(opened, [
    { url: ISSUES_URL, target: "_blank", features: "noopener,noreferrer" },
    {
      url: "https://github.com/Porabuild/Poracode/issues/99",
      target: "_blank",
      features: "noopener,noreferrer",
    },
  ]);

  // Closing aborts in-flight requests.
  effects = [
    {
      kind: "fetch_config",
      request_id: 20,
      url: FEEDBACK_URL,
      method: "GET",
      credentials: "omit",
      timeout_ms: 10000,
    },
  ];
  flags = 1;
  fb.frame();
  assert.equal(pendingFetchSignal.aborted, false);
  fb.close();
  assert.equal(pendingFetchSignal.aborted, true);
  assert.ok(redraws > 0);
});
