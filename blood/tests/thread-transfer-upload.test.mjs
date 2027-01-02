import assert from "node:assert/strict";
import test from "node:test";
import { installBrowserEnv, makePort, target, transport } from "./browser-transport-fixture.mjs";
import { selectedFiles } from "../packages/app_web/browser/files.js";

const TRANSFER_ID = "transfer-01";
const SHA256 = "a".repeat(64);
const CHUNK_LIMIT = 4194304;

function transferPath(offset, total, id = TRANSFER_ID, sha = SHA256) {
  return `/api/thread-transfers/${id}/package?offset=${offset}&total=${total}&sha256=${sha}`;
}

function makeTransferReq(overrides = {}) {
  const offset = overrides.upload?.offset ?? 0;
  const total = overrides.upload?.total ?? 6;
  return {
    epoch: 1,
    serial: 1,
    operation: "thread-transfer-upload",
    endpoint: "http://127.0.0.1:49152",
    path: transferPath(offset, total),
    method: "POST",
    bearer: "opaque-token",
    body: "",
    pin: "",
    command: "",
    ...overrides,
    upload: {
      handle: 1,
      transfer: true,
      offset,
      count: total - offset,
      total,
      ...(overrides.upload ?? {}),
    },
  };
}

await test("selectedFiles isolates transfer leases from attachment handles and enforces bounds", (t) => {
  installBrowserEnv(t);
  const staged = [];
  const local = selectedFiles(
    makePort({
      stageFile(grant, meta) {
        staged.push([grant, meta]);
        return true;
      },
    }),
    () => {},
  );

  const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
  assert.equal(local.registerTransfer(0, payload), false);
  assert.equal(local.registerTransfer(-1, payload), false);
  assert.equal(local.registerTransfer(1, new Uint8Array()), false);
  assert.equal(local.registerTransfer(1, "not-bytes"), false);
  assert.equal(local.registerTransfer(1, payload), true);
  assert.equal(local.registerTransfer(1, payload), false);
  assert.equal(staged.length, 0);

  // Attachment read rejects transfer-flagged requests even when handle id collides.
  assert.throws(
    () => local.read(makeTransferReq(), new AbortController()),
    /Unexpected attachment/,
  );
  // Transfer reader rejects attachment requests.
  assert.throws(
    () =>
      local.readTransfer(
        {
          operation: "attachment-upload",
          method: "POST",
          bearer: "opaque",
          body: "",
          path: "/api/files/attachment?threadId=t1&name=a.txt",
          upload: { handle: 1, transfer: false, offset: 0, count: 6, total: 6 },
        },
        new AbortController(),
      ),
    /Unexpected transfer/,
  );

  // Valid slice read and release accounting.
  const c1 = new AbortController();
  const req = makeTransferReq({
    upload: { handle: 1, transfer: true, offset: 2, count: 3, total: 6 },
  });
  const chunk = local.readTransfer(req, c1);
  assert.deepEqual([...chunk], [30, 40, 50]);
  local.finishTransfer(req, c1);
  assert.equal(c1.signal.aborted, false);

  // Reject mismatched offset/total, oversized count, invalid path, unknown handle, and non-empty body.
  assert.throws(
    () =>
      local.readTransfer(
        makeTransferReq({
          path: transferPath(0, 7),
          upload: { handle: 1, transfer: true, offset: 0, count: 6, total: 6 },
        }),
        new AbortController(),
      ),
    /Invalid transfer/,
  );
  assert.throws(
    () =>
      local.readTransfer(
        makeTransferReq({
          path: transferPath(0, CHUNK_LIMIT + 1),
          upload: {
            handle: 1,
            transfer: true,
            offset: 0,
            count: CHUNK_LIMIT + 1,
            total: CHUNK_LIMIT + 1,
          },
        }),
        new AbortController(),
      ),
    /Invalid transfer/,
  );
  assert.throws(
    () =>
      local.readTransfer(
        makeTransferReq({
          path: transferPath(0, 6, "bad", SHA256),
          upload: { handle: 1, transfer: true, offset: 0, count: 6, total: 6 },
        }),
        new AbortController(),
      ),
    /Invalid transfer/,
  );
  assert.throws(
    () =>
      local.readTransfer(
        makeTransferReq({
          upload: { handle: 99, transfer: true, offset: 0, count: 6, total: 6 },
        }),
        new AbortController(),
      ),
    /Stale transfer/,
  );
  assert.throws(
    () => local.readTransfer(makeTransferReq({ body: "{}" }), new AbortController()),
    /Unexpected transfer/,
  );

  // Releasing aborts in-flight readers and rejects subsequent reads.
  const inflight = new AbortController();
  const activeChunk = local.readTransfer(
    makeTransferReq({ upload: { handle: 1, transfer: true, offset: 0, count: 2, total: 6 } }),
    inflight,
  );
  assert.deepEqual([...activeChunk], [10, 20]);
  local.releaseTransfer(1);
  assert.equal(inflight.signal.aborted, true);
  assert.throws(
    () => local.readTransfer(makeTransferReq(), new AbortController()),
    /Stale transfer/,
  );
  local.close();
});

await test("transport streams canonical transfer chunks, rejects invalid leases, and emits bounded project-command header", async (t) => {
  const fetchCalls = [];
  installBrowserEnv(t, {
    dataset: { mobilePlatform: "macos" },
    async fetchImpl(url, init = {}) {
      const text = String(url);
      if (text.startsWith("https://poracode.com/")) {
        return new Response("", { status: 404 });
      }
      if (
        text.endsWith("/locales/en.json") ||
        text.endsWith("/changelog.json") ||
        text.endsWith("/contract.json") ||
        text.endsWith("/artwork.json") ||
        text.endsWith("/provider-commands.json") ||
        text.endsWith("/file-marks.pack")
      ) {
        return new Response("{}", { status: 200 });
      }
      const bodyBytes =
        init.body instanceof Uint8Array
          ? init.body.slice()
          : init.body instanceof Blob
            ? new Uint8Array(await init.body.arrayBuffer())
            : init.body
              ? new TextEncoder().encode(String(init.body))
              : new Uint8Array();
      fetchCalls.push({ url: text, method: init.method, headers: { ...init.headers }, bodyBytes });
      return new Response('{"ok":true}', { status: 200 });
    },
  });

  const total = CHUNK_LIMIT + 5;
  const full = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) full[i] = (i * 7 + 3) & 0xff;

  const queue = [];
  const received = [];
  const port = makePort({
    next: () => queue.shift() ?? null,
    receive(req, code, bytes) {
      received.push({ serial: req.serial, code, text: new TextDecoder().decode(bytes) });
      return true;
    },
  });
  const handle = await transport(port, () => {}, {
    version: 17,
    dark: false,
    appearance: () => ({ dark: false, wrap: false, fontSize: 13 }),
    system: target(),
  });

  assert.equal(handle.registerTransfer(7, full), true);
  queue.push(
    makeTransferReq({
      serial: 1,
      path: transferPath(0, total),
      upload: { handle: 7, transfer: true, offset: 0, count: CHUNK_LIMIT, total },
    }),
    makeTransferReq({
      serial: 2,
      path: transferPath(CHUNK_LIMIT, total),
      upload: { handle: 7, transfer: true, offset: CHUNK_LIMIT, count: 5, total },
    }),
    // Mismatched total in query rejected before fetch with 400.
    makeTransferReq({
      serial: 3,
      path: transferPath(0, total + 1),
      upload: { handle: 7, transfer: true, offset: 0, count: CHUNK_LIMIT, total },
    }),
    // Oversized chunk rejected before fetch with 400.
    makeTransferReq({
      serial: 4,
      path: transferPath(0, total),
      upload: { handle: 7, transfer: true, offset: 0, count: CHUNK_LIMIT + 1, total },
    }),
    // Unknown transfer handle rejected before fetch with status 0.
    makeTransferReq({
      serial: 5,
      path: transferPath(0, total),
      upload: { handle: 999, transfer: true, offset: 0, count: 4, total },
    }),
    // Non-transfer upload for thread-transfer-upload rejected before fetch with 400.
    makeTransferReq({
      serial: 6,
      path: transferPath(0, total),
      upload: { handle: 7, transfer: false, offset: 0, count: 4, total },
    }),
    // Valid bounded project-command header emitted.
    {
      epoch: 1,
      serial: 7,
      operation: "project-command",
      endpoint: "http://127.0.0.1:49152",
      path: "/api/projects/command",
      method: "POST",
      bearer: "opaque-token",
      body: '{"kind":"add-existing","path":"/repo"}',
      pin: "",
      command: "session-import-project:1:1",
      project_command_result: "bounded-v1",
      upload: null,
    },
    // Invalid bounded project-command header rejected before fetch with 400.
    {
      epoch: 1,
      serial: 8,
      operation: "project-command",
      endpoint: "http://127.0.0.1:49152",
      path: "/api/projects/command",
      method: "POST",
      bearer: "opaque-token",
      body: '{"kind":"add-existing","path":"/repo"}',
      pin: "",
      command: "session-import-project:1:2",
      project_command_result: "bounded-v1\r\nevil: 1",
      upload: null,
    },
  );
  handle.frame(null);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(fetchCalls.length, 3);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:49152" + transferPath(0, total));
  assert.equal(fetchCalls[0].headers["content-type"], "application/octet-stream");
  assert.equal(fetchCalls[0].headers.Authorization, "Bearer opaque-token");
  assert.equal(fetchCalls[0].headers["x-poracode-protocol-version"], "17");
  assert.equal(fetchCalls[1].url, "http://127.0.0.1:49152" + transferPath(CHUNK_LIMIT, total));
  const reassembled = new Uint8Array(total);
  reassembled.set(fetchCalls[0].bodyBytes, 0);
  reassembled.set(fetchCalls[1].bodyBytes, CHUNK_LIMIT);
  assert.deepEqual(reassembled, full);

  assert.equal(fetchCalls[2].url, "http://127.0.0.1:49152/api/projects/command");
  assert.equal(fetchCalls[2].headers["x-poracode-command-id"], "session-import-project:1:1");
  assert.equal(fetchCalls[2].headers["x-poracode-project-command-result"], "bounded-v1");

  const bySerial = new Map(received.map((r) => [r.serial, r.code]));
  assert.equal(bySerial.get(1), 200);
  assert.equal(bySerial.get(2), 200);
  assert.equal(bySerial.get(3), 400);
  assert.equal(bySerial.get(4), 400);
  assert.equal(bySerial.get(5), 0);
  assert.equal(bySerial.get(6), 400);
  assert.equal(bySerial.get(7), 200);
  assert.equal(bySerial.get(8), 400);

  // Released lease is rejected on subsequent upload without issuing fetch.
  handle.releaseTransfer(7);
  queue.push(
    makeTransferReq({
      serial: 9,
      path: transferPath(0, total),
      upload: { handle: 7, transfer: true, offset: 0, count: 4, total },
    }),
  );
  handle.frame(null);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fetchCalls.length, 3);
  assert.equal(received.find((r) => r.serial === 9)?.code, 0);
  handle.close();
});
