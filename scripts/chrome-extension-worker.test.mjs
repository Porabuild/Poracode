import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const workerSource = await readFile(
  new URL("../chrome-extension/background.js", import.meta.url),
  "utf8",
);
const protocolSource = await readFile(
  new URL("../src/shared/chromeSidebarProtocol.ts", import.meta.url),
  "utf8",
);
// The fake bridge signs with the shared host constants, so a drifted worker
// mirror fails every proven-path test, not only the literal check below.
const sharedConstant = (name) =>
  new RegExp(`export const ${name} = "([^"]+)"`, "u").exec(protocolSource)?.[1];
const SIDEBAR = Number(
  /export const CHROME_SIDEBAR_PROTOCOL_VERSION = (\d+)/u.exec(protocolSource)?.[1],
);
const REPLACED_CLOSE_CODE = Number(
  /export const CHROME_BRIDGE_REPLACED_CLOSE_CODE = (\d+)/u.exec(protocolSource)?.[1],
);
assert.ok(SIDEBAR > 1, "protocol 1 was the installed 0.2.0 raw-token hello");
const CLIENT_DOMAIN = sharedConstant("CHROME_BRIDGE_CLIENT_PROOF_DOMAIN");
const SERVER_DOMAIN = sharedConstant("CHROME_BRIDGE_SERVER_PROOF_DOMAIN");
assert.ok(CLIENT_DOMAIN && SERVER_DOMAIN && CLIENT_DOMAIN !== SERVER_DOMAIN);
const PORT = 47820;
const TOKEN = "native-bridge-token";
const hmac = (secret, fields) =>
  createHmac("sha256", Buffer.from(secret, "utf8")).update(fields.join("\n")).digest("hex");
const clientProof = (nonce, { secret = TOKEN, port = PORT } = {}) =>
  hmac(secret, [CLIENT_DOMAIN, port, nonce]);
const serverProof = (nonce, { secret = TOKEN, port = PORT, version = SIDEBAR } = {}) =>
  hmac(secret, [SERVER_DOMAIN, port, nonce, version ?? "null", true]);
const bridges = { type: "bridges", version: 1, bridges: [{ port: PORT, token: TOKEN }] };
const bootstrap = { endpoint: "http://127.0.0.1:9000", pairingUrl: "http://127.0.0.1:9000/#t" };

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent = [];
  listeners = new Map();
  constructor(url) {
    this.url = url;
    FakeSocket.created.push(this);
  }
  addEventListener(type, listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code) {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    queueMicrotask(() => this.emit("close", code === undefined ? {} : { code }));
  }
  accept() {
    this.readyState = FakeSocket.OPEN;
    this.emit("open");
  }
  receive(message) {
    this.emit("message", { data: JSON.stringify(message) });
  }
}

const pendingCrypto = new Set();
const settle = async () => {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((r) => setImmediate(r));
    // WebCrypto runs off-thread; scheduler turns cannot establish completion.
    await Promise.allSettled([...pendingCrypto]);
  }
};

function workerCrypto(cryptoReady = Promise.resolve()) {
  const trackCrypto =
    (operation) =>
    (...args) => {
      const task = cryptoReady.then(() => operation(...args));
      pendingCrypto.add(task);
      void task.then(
        () => pendingCrypto.delete(task),
        () => pendingCrypto.delete(task),
      );
      return task;
    };
  return {
    randomUUID: () => globalThis.crypto.randomUUID(),
    getRandomValues: (value) => globalThis.crypto.getRandomValues(value),
    subtle: {
      importKey: trackCrypto(globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle)),
      sign: trackCrypto(globalThis.crypto.subtle.sign.bind(globalThis.crypto.subtle)),
      verify: trackCrypto(globalThis.crypto.subtle.verify.bind(globalThis.crypto.subtle)),
    },
  };
}

function createStorageApi(initialStorage = {}, initialSession = {}) {
  const storage = { ...initialStorage };
  const session = { ...initialSession };
  return {
    storage,
    session,
    storageApi: {
      local: {
        get: async (key) => ({ [key]: storage[key] }),
        set: async (values) => Object.assign(storage, values),
        remove: async (key) => delete storage[key],
      },
      session: {
        get: async (key) => ({ [key]: session[key] }),
        set: async (values) => Object.assign(session, values),
      },
    },
  };
}

function bootWorkerVm(chrome, cryptoReady = Promise.resolve()) {
  vm.runInNewContext(workerSource, {
    chrome,
    WebSocket: FakeSocket,
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
    Date: { now: () => Date.now() },
    crypto: workerCrypto(cryptoReady),
    TextEncoder,
    URL,
  });
}

/** Loads the service worker against a fake Chrome whose native host answers with `native()`. */
function loadWorker(
  t,
  native,
  initialStorage = {},
  cryptoReady = Promise.resolve(),
  initialSession = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  FakeSocket.created = [];
  const { storage, session, storageApi } = createStorageApi(initialStorage, initialSession);
  const browserCalls = [];
  let onMessage;
  const nativeCalls = [];
  const listener = { addListener() {} };
  const chrome = {
    storage: storageApi,
    tabs: {
      query: async () => {
        browserCalls.push("tabs.query");
        return [{ id: 7, url: "https://example.test/", title: "Example", active: true }];
      },
      get: async (tabId) => ({ id: tabId, url: "", title: "", active: true }),
    },
    runtime: {
      getManifest: () => ({ version: "0.2.2" }),
      sendNativeMessage: async (name, message) => {
        nativeCalls.push({ name, message });
        return native(nativeCalls.length);
      },
      onMessage: { addListener: (fn) => (onMessage = fn) },
      onStartup: listener,
    },
    alarms: { create() {}, onAlarm: listener },
    debugger: {
      onEvent: listener,
      onDetach: listener,
      attach: (_target, _version, done) => {
        browserCalls.push("debugger.attach");
        done();
      },
      sendCommand: (_target, method, _params, done) => {
        browserCalls.push(`cdp:${method}`);
        done({});
      },
      detach: (_target, done) => done(),
    },
    sidePanel: { setPanelBehavior: async () => {} },
  };
  bootWorkerVm(chrome, cryptoReady);
  // Runtime messages are serialized, as Chrome does across contexts.
  const ask = (cmd = "getChatBootstrap", extra = {}) =>
    new Promise((resolve) => {
      const respond = (value) => resolve(value === undefined ? value : structuredClone(value));
      if (onMessage({ cmd, ...extra }, {}, respond) !== true) resolve(undefined);
    });
  return { storage, session, nativeCalls, browserCalls, ask, sockets: FakeSocket.created };
}

/** Opens the latest socket and returns the hello the worker sent on it. */
async function open(sockets, port = PORT) {
  await settle();
  const socket = sockets.at(-1);
  assert.match(socket.url, new RegExp(`:${port}/`));
  socket.accept();
  await settle();
  assert.equal(socket.sent[0]?.type, "hello");
  return { socket, hello: socket.sent[0] };
}

const ack = (sidebarBootstrapVersion, authenticated, proof) => ({
  type: "helloAck",
  sidebarBootstrapVersion,
  authenticated,
  ...(proof ? { serverProof: proof } : {}),
});

/** The genuine bridge's ack: it verifies the client proof and proves itself back. */
function provenAck(hello, options = {}) {
  assert.match(hello.nonce, /^[0-9a-f]{64}$/u);
  assert.equal(hello.clientProof, clientProof(hello.nonce, options));
  return ack(SIDEBAR, true, serverProof(hello.nonce, options));
}

/** Host → worker relay request; resolves with the worker's result frame. */
async function relay(socket, request) {
  const id = Math.floor(Math.random() * 1e9);
  socket.receive({ id, ...request });
  await settle();
  return socket.sent.find((frame) => frame.type === "result" && frame.id === id);
}

/** Nothing the worker sent or dialed may contain the raw secret. */
function assertSecretNeverSent(worker) {
  for (const socket of worker.sockets) {
    assert.ok(!socket.url.includes("token"), `no secret query in ${socket.url}`);
    assert.ok(!JSON.stringify(socket.sent).includes(TOKEN), "the secret never crosses the socket");
    assert.ok(socket.sent.every((frame) => frame.bridgeToken === undefined));
  }
  assert.ok(!JSON.stringify(worker.storage).includes(TOKEN), "the secret is never persisted");
}

void test("awaits cryptographic completion before inspecting the hello", async (t) => {
  const ready = Promise.withResolvers();
  const worker = loadWorker(t, () => bridges, {}, ready.promise);
  let completed = false;
  const opening = open(worker.sockets).finally(() => {
    completed = true;
  });
  // Observe a regression's early rejection until we can assert the outcome.
  void opening.catch(() => undefined);
  try {
    // Exhaust both old 20-turn settling phases while crypto remains blocked.
    for (let index = 0; index < 100; index += 1) await new Promise((r) => setImmediate(r));
    assert.equal(completed, false, "opening waits for cryptographic completion");
    assert.deepEqual(worker.sockets.at(-1).sent, []);
  } finally {
    ready.resolve();
  }
  const { hello } = await opening;
  assert.equal(hello.clientProof, clientProof(hello.nonce));
});

void test("reopens the same port authenticated once the native host answers, then pairs", async (t) => {
  const worker = loadWorker(t, (call) =>
    call === 1 ? Promise.reject(new Error("absent")) : bridges,
  );
  const first = await open(worker.sockets);
  assert.equal(first.hello.bridgeToken, undefined);
  first.socket.receive(ack(SIDEBAR, false));

  // Within the retry interval the native host is not respawned.
  assert.equal(await worker.ask(), null);
  assert.equal(worker.nativeCalls.length, 1);
  assert.equal(first.socket.readyState, FakeSocket.OPEN);

  t.mock.timers.tick(10_000);
  assert.equal(await worker.ask(), null);
  assert.equal(worker.nativeCalls.length, 2);
  await settle();
  assert.equal(first.socket.readyState, FakeSocket.CLOSED);
  t.mock.timers.tick(250);

  const second = await open(worker.sockets);
  assert.equal(worker.sockets.length, 2, "reconnects without scanning other ports");
  assert.equal(worker.nativeCalls.length, 2, "the reopened hello reuses the fetched token");
  second.socket.receive(provenAck(second.hello));

  const reply = worker.ask();
  await settle();
  const request = second.socket.sent.at(-1);
  assert.deepEqual(
    { type: request.type, version: request.version },
    { type: "sidebarBootstrap", version: SIDEBAR },
  );
  second.socket.receive({
    type: "sidebarBootstrapResult",
    version: SIDEBAR,
    requestId: request.requestId,
    bootstrap,
  });
  assert.deepEqual(await reply, bootstrap);
  assertSecretNeverSent(worker);
});

void test("an app without a hello ack predates the sidebar and needs an update", async (t) => {
  const worker = loadWorker(t, () => null);
  const { socket } = await open(worker.sockets);
  const reply = worker.ask();
  await settle();
  t.mock.timers.tick(5000);
  assert.deepEqual(await reply, { issue: "upgradeRequired" });
  // Ignored late frames and repeated asks keep the answer; the native host is
  // asked again at most every 10 s, in case another app's bridge appears.
  socket.receive(ack(SIDEBAR, true));
  assert.deepEqual(await worker.ask(), { issue: "upgradeRequired" });
  assert.equal(worker.nativeCalls.length, 1);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await worker.ask(), { issue: "upgradeRequired" });
  assert.deepEqual(await worker.ask(), { issue: "upgradeRequired" });
  assert.equal(worker.nativeCalls.length, 2);
  assert.ok(socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));
});

void test("an ack for another sidebar protocol needs an update immediately", async (t) => {
  const worker = loadWorker(t, () => bridges);
  const { socket, hello } = await open(worker.sockets);
  socket.receive(ack(null, true, serverProof(hello.nonce, { version: null })));
  assert.deepEqual(await worker.ask(), { issue: "upgradeRequired" });
  assert.ok(socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));
});

void test("a current app whose native host stays unavailable retries quietly and boundedly", async (t) => {
  const worker = loadWorker(t, () => null);
  const { socket } = await open(worker.sockets);
  socket.receive(ack(SIDEBAR, false));
  for (let index = 0; index < 8; index += 1) {
    assert.equal(await worker.ask(), null);
    t.mock.timers.tick(4000);
  }
  // 32 s of 4 s sidebar polling: the open attempt plus retries at 12 s and 24 s.
  assert.equal(worker.nativeCalls.length, 3);
  assert.equal(socket.readyState, FakeSocket.OPEN);
  assert.ok(socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));
});

for (const [name, forge] of [
  ["a bare authenticated claim", () => undefined],
  [
    "a tampered proof",
    (hello) => serverProof(hello.nonce).replace(/^./u, (c) => (c === "0" ? "1" : "0")),
  ],
  [
    "a proof for another port (relayed from the real bridge)",
    (hello) => serverProof(hello.nonce, { port: PORT + 1 }),
  ],
  ["a reflected client proof", (hello) => hello.clientProof],
  ["a proof for another nonce", () => serverProof("ab".repeat(32))],
  ["a proof under another secret", (hello) => serverProof(hello.nonce, { secret: "stale-token" })],
]) {
  void test(`an impostor bridge with ${name} gets no credential and no browser control`, async (t) => {
    const worker = loadWorker(t, () => bridges);
    const { socket, hello } = await open(worker.sockets);
    socket.receive(ack(SIDEBAR, true, forge(hello)));
    const reply = worker.ask();
    await settle();
    assert.ok(socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));
    t.mock.timers.tick(5000);
    assert.equal(await reply, null);
    for (const request of [
      { type: "listTabs" },
      { type: "attach", tabId: 7 },
      { type: "openTab", url: "https://example.test/" },
      { type: "cdp", tabId: 7, method: "Runtime.evaluate", params: { expression: "1" } },
    ]) {
      const result = await relay(socket, request);
      assert.equal(result?.ok, false, `${request.type} is refused`);
    }
    assert.deepEqual(worker.browserCalls, []);
    assert.ok(socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));
    // Retrying the same secret cannot help: the worker never reopens for it.
    t.mock.timers.tick(10_000);
    assert.equal(await worker.ask(), null);
    await settle();
    assert.equal(socket.readyState, FakeSocket.OPEN);
    assertSecretNeverSent(worker);
  });
}

void test("an impostor that never got a client proof cannot claim authentication", async (t) => {
  // No native entry at all: the hello carries no proof.
  const worker = loadWorker(t, () => ({ ...bridges, bridges: [] }));
  const { socket, hello } = await open(worker.sockets);
  assert.equal(hello.nonce, undefined);
  assert.equal(hello.clientProof, undefined);
  socket.receive(ack(SIDEBAR, true, serverProof("00".repeat(32))));
  assert.equal((await relay(socket, { type: "listTabs" }))?.ok, false);
  assert.equal(await worker.ask(), null);
  assert.deepEqual(worker.browserCalls, []);
});

/** Fails every dial until the worker dials `port` again; returns that socket and the dial count. */
async function scanTo(t, worker, port) {
  const before = worker.sockets.length;
  for (let step = 0; step < 60; step += 1) {
    t.mock.timers.tick(4000);
    await settle();
    const socket = worker.sockets.at(-1);
    if (socket.readyState !== FakeSocket.CONNECTING) continue;
    if (socket.url.includes(`:${port}/`)) return { socket, dials: worker.sockets.length - before };
    socket.close();
  }
  assert.fail(`never dialed ${port} again`);
}

void test("an older app on the first port is left for the bridge the native host knows, which is proven", async (t) => {
  const other = PORT + 1;
  const worker = loadWorker(t, () => ({
    ...bridges,
    // Newest first; the older entry is not chosen.
    bridges: [
      { port: other, token: TOKEN },
      { port: PORT + 5, token: "older-launch-token" },
    ],
  }));
  // An installed older app answers the first scanned port.
  await settle();
  const old = worker.sockets.at(-1);
  assert.match(old.url, new RegExp(`:${PORT}/`));
  old.accept();
  await settle();
  assert.deepEqual(old.sent, [], "nothing, not even a hello, goes to the unknown port");
  assert.equal(old.readyState, FakeSocket.CLOSED);
  // Whatever it says cannot steer the worker: only the native host picks ports.
  old.receive(ack(SIDEBAR, true, serverProof("00".repeat(32))));

  t.mock.timers.tick(250);
  const proven = await open(worker.sockets, other);
  assert.equal(worker.nativeCalls.length, 1, "the redial reuses the fetched entry");
  proven.socket.receive(provenAck(proven.hello, { port: other }));

  const reply = worker.ask();
  await settle();
  const request = proven.socket.sent.at(-1);
  assert.equal(request.type, "sidebarBootstrap");
  proven.socket.receive({
    type: "sidebarBootstrapResult",
    version: SIDEBAR,
    requestId: request.requestId,
    bootstrap,
  });
  assert.deepEqual(await reply, bootstrap);
  assert.equal((await relay(proven.socket, { type: "listTabs" }))?.ok, true);
  assert.deepEqual(worker.browserCalls, ["tabs.query"]);
  assert.equal(worker.storage.port, other, "the proven port is preferred next time");
  assert.equal(worker.sockets.length, 2);
  assertSecretNeverSent(worker);
});

void test("a redialed entry whose bridge cannot prove itself gets nothing and is not redialed", async (t) => {
  const other = 47999;
  const worker = loadWorker(t, () => ({ ...bridges, bridges: [{ port: other, token: TOKEN }] }));
  await settle();
  const old = worker.sockets.at(-1);
  old.accept();
  await settle();
  assert.deepEqual(old.sent, []);
  t.mock.timers.tick(250);
  // An impostor squats the entry's port and relays the real bridge's proof.
  const squatter = await open(worker.sockets, other);
  squatter.socket.receive(ack(SIDEBAR, true, serverProof(squatter.hello.nonce, { port: PORT })));
  assert.equal((await relay(squatter.socket, { type: "listTabs" }))?.ok, false);
  assert.equal(await worker.ask(), null);
  t.mock.timers.tick(10_000);
  assert.equal(await worker.ask(), null);
  assert.equal(squatter.socket.readyState, FakeSocket.OPEN, "the failed secret is not retried");
  assert.deepEqual(worker.browserCalls, []);
  assert.ok(squatter.socket.sent.every((frame) => frame.type !== "sidebarBootstrap"));

  // When it goes away the scan reaches the older app again, which keeps the port.
  squatter.socket.close();
  const { socket: again } = await scanTo(t, worker, PORT);
  again.accept();
  await settle();
  assert.equal(again.sent[0]?.type, "hello");
  assert.equal(again.sent[0].clientProof, undefined, "a dialed secret is not offered again");
  t.mock.timers.tick(10_000);
  assert.deepEqual(await worker.ask(), { issue: "upgradeRequired" });
  assert.equal(again.readyState, FakeSocket.OPEN);
  const otherDials = worker.sockets.filter((socket) => socket.url.includes(`:${other}/`));
  assert.equal(otherDials.length, 1, "bounded: one redial per secret");
  assertSecretNeverSent(worker);
});

void test("a proven bridge gets browser control", async (t) => {
  const worker = loadWorker(t, () => bridges, { token: "manually-pasted-0.1-token" });
  const proven = await open(worker.sockets);
  assert.equal(worker.storage.token, undefined, "the 0.1 pasted token is dropped");
  assert.ok(!proven.socket.url.includes("manually-pasted"));
  proven.socket.receive(provenAck(proven.hello));
  const listed = await relay(proven.socket, { type: "listTabs" });
  assert.equal(listed?.ok, true);
  assert.equal(listed.tabs[0].tabId, 7);
  assert.equal((await relay(proven.socket, { type: "attach", tabId: 7 }))?.ok, true);
  assert.deepEqual(worker.browserCalls, ["tabs.query", "debugger.attach"]);
  assertSecretNeverSent(worker);
});

void test("an app without a hello ack gets no browser control", async (t) => {
  const legacy = loadWorker(t, () => bridges);
  const { socket } = await open(legacy.sockets);
  const pending = relay(socket, { type: "listTabs" });
  t.mock.timers.tick(5000);
  assert.equal((await pending)?.ok, false);
  assert.deepEqual(legacy.browserCalls, []);
});

void test("a host request on an advisory ack retries the late native helper boundedly, then serves", async (t) => {
  const worker = loadWorker(t, (call) => (call === 1 ? null : bridges));
  const first = await open(worker.sockets);
  first.socket.receive(ack(SIDEBAR, false));
  assert.equal((await relay(first.socket, { type: "listTabs" }))?.ok, false);
  assert.equal(worker.nativeCalls.length, 1, "no respawn inside the retry interval");
  t.mock.timers.tick(10_000);
  assert.equal((await relay(first.socket, { type: "listTabs" }))?.ok, false);
  await settle();
  assert.equal(worker.nativeCalls.length, 2);
  assert.equal(first.socket.readyState, FakeSocket.CLOSED);
  t.mock.timers.tick(250);
  const second = await open(worker.sockets);
  second.socket.receive(provenAck(second.hello));
  assert.equal((await relay(second.socket, { type: "listTabs" }))?.ok, true);
  assert.deepEqual(worker.browserCalls, ["tabs.query"]);
  assertSecretNeverSent(worker);
});

void test("the worker exposes no popup status surface", async (t) => {
  const worker = loadWorker(t, () => bridges);
  assert.equal(await worker.ask("getStatus"), undefined);
});

void test("the worker mirrors the shared hello ack and runtime issue literals", async () => {
  const protocol = await readFile(
    new URL("../src/shared/chromeSidebarProtocol.ts", import.meta.url),
    "utf8",
  );
  const issues = /CHROME_SIDEBAR_RUNTIME_ISSUES = \[([^\]]*)\]/u.exec(protocol)?.[1];
  for (const name of ["UPGRADE_REQUIRED_ISSUE", "IN_USE_ELSEWHERE_ISSUE"]) {
    const workerIssue = new RegExp(`const ${name} = "([^"]+)"`, "u").exec(workerSource)?.[1];
    assert.ok(workerIssue && issues?.includes(`"${workerIssue}"`), name);
  }
  assert.ok(REPLACED_CLOSE_CODE >= 4000, "an application close code");
  assert.equal(
    Number(/const REPLACED_CLOSE_CODE = (\d+)/u.exec(workerSource)?.[1]),
    REPLACED_CLOSE_CODE,
  );
  assert.match(protocol, /type: z\.literal\("helloAck"\)/u);
  assert.match(workerSource, /type === "helloAck"/u);
  const workerConstant = (name) =>
    new RegExp(`const ${name} = "([^"]+)"`, "u").exec(workerSource)?.[1];
  assert.equal(workerConstant("CLIENT_PROOF_DOMAIN"), CLIENT_DOMAIN);
  assert.equal(workerConstant("SERVER_PROOF_DOMAIN"), SERVER_DOMAIN);
  // Field order: domain, port, nonce[, sidebar version, authenticated].
  assert.match(protocol, /\[CHROME_BRIDGE_CLIENT_PROOF_DOMAIN, port, nonce\]\.join\("\\n"\)/u);
  assert.match(workerSource, /\[CLIENT_PROOF_DOMAIN, port, nonce\]/u);
});

void test("connection descriptor is read-only, bootstrap-bound and dies with its proven socket", async (t) => {
  const worker = loadWorker(t, () => bridges);
  assert.equal(await worker.ask("getChatConnection"), null);
  const first = await open(worker.sockets);
  first.socket.receive(provenAck(first.hello));
  await settle();
  assert.equal(await worker.ask("getChatConnection"), null, "hello alone cannot authorize HTTP");
  const response = worker.ask();
  await settle();
  const request = first.socket.sent.at(-1);
  first.socket.receive({
    type: "sidebarBootstrapResult",
    version: SIDEBAR,
    requestId: request.requestId,
    bootstrap,
  });
  assert.deepEqual(await response, bootstrap);
  const frameCount = first.socket.sent.length;
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(await worker.ask("getChatConnection"), {
      version: 1,
      session: first.hello.nonce,
      endpoint: bootstrap.endpoint,
    });
  }
  assert.equal(
    first.socket.sent.length,
    frameCount,
    "checks never issue credentials or bridge requests",
  );
  first.socket.close();
  assert.equal(
    await worker.ask("getChatConnection"),
    null,
    "closed readyState denies before close callback",
  );
  await settle();
  t.mock.timers.tick(250);
  await settle();
  worker.sockets.at(-1).accept();
  await settle();
  t.mock.timers.tick(250);
  const second = await open(worker.sockets);
  assert.equal(await worker.ask("getChatConnection"), null, "old endpoint never survives redial");
  assert.notEqual(second.hello.nonce, first.hello.nonce);
  assertSecretNeverSent(worker);
});

void test("an unproven socket cannot expose a connection descriptor", async (t) => {
  const worker = loadWorker(t, () => bridges);
  const first = await open(worker.sockets);
  first.socket.receive(ack(SIDEBAR, true));
  await settle();
  assert.equal(await worker.ask("getChatConnection"), null);
});

for (const invalid of [
  { endpoint: "http://evil.test", pairingUrl: "http://evil.test/#token=x" },
  { endpoint: "http://127.0.0.1:9000", pairingUrl: "http://127.0.0.1:9001/#token=x" },
]) {
  void test(`descriptor rejects malformed bootstrap ${invalid.endpoint} ${invalid.pairingUrl}`, async (t) => {
    const worker = loadWorker(t, () => bridges);
    const first = await open(worker.sockets);
    first.socket.receive(provenAck(first.hello));
    const response = worker.ask();
    await settle();
    const request = first.socket.sent.at(-1);
    first.socket.receive({
      type: "sidebarBootstrapResult",
      version: SIDEBAR,
      requestId: request.requestId,
      bootstrap: invalid,
    });
    assert.equal(await response, null);
    assert.equal(await worker.ask("getChatConnection"), null);
  });
}

/** Fails every dial until `appBackAt` ms after the drop; returns ms from then until `port` is dialed. */
async function reconnectDelay(t, worker, appBackAt, port = PORT) {
  let now = 0;
  for (let step = 0; step < 2000; step += 1) {
    t.mock.timers.tick(250);
    now += 250;
    await settle();
    const socket = worker.sockets.at(-1);
    if (socket.readyState !== FakeSocket.CONNECTING) continue;
    if (now >= appBackAt && socket.url.includes(`:${port}/`)) return now - appBackAt;
    socket.close();
  }
  assert.fail(`never dialed ${port} again`);
}

for (const appBackAt of [0, 10_000, 30_000, 120_000]) {
  void test(`finds an app restarted on its port within one idle retry (back after ${appBackAt / 1000}s)`, async (t) => {
    // The native host lists nothing, so only the port scan can find the app.
    const worker = loadWorker(t, () => bridges);
    const first = await open(worker.sockets);
    first.socket.receive(provenAck(first.hello));
    await settle();
    // Before: anywhere from 6.5 s to 97 s, as the idle scan rotated through 26 ports.
    first.socket.close();
    await settle();
    const delay = await reconnectDelay(t, worker, appBackAt);
    assert.ok(delay <= 4000, `reconnected ${delay} ms after the app was back`);
  });
}

void test("dials the port the native host reports when the app restarts elsewhere", async (t) => {
  const moved = PORT + 3;
  const relaunched = { port: moved, token: "relaunched-token" };
  let current = bridges;
  const worker = loadWorker(t, () => current);
  const first = await open(worker.sockets);
  first.socket.receive(provenAck(first.hello));
  await settle();
  current = { ...bridges, bridges: [relaunched] };
  first.socket.close();
  await settle();
  t.mock.timers.tick(10_000);
  await settle();
  // The old port no longer answers.
  worker.sockets.at(-1).close();
  await settle();
  // The sidebar asks while the app is unreachable: the worker asks the native host.
  assert.equal(await worker.ask(), null);
  const second = await open(worker.sockets, moved);
  assert.equal(
    second.hello.clientProof,
    clientProof(second.hello.nonce, { secret: relaunched.token, port: moved }),
  );
});

void test("stands by after another browser replaces its connection until the user takes it back", async (t) => {
  const worker = loadWorker(t, () => bridges);
  const first = await open(worker.sockets);
  first.socket.receive(provenAck(first.hello));
  await settle();
  first.socket.close(REPLACED_CLOSE_CODE);
  await settle();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(worker.sockets.length, 1, "a replaced worker does not dial back");
  assert.deepEqual(await worker.ask(), { issue: "inUseElsewhere" });
  assert.equal(worker.session.standby, true);

  assert.equal(await worker.ask("getChatBootstrap", { takeOver: true }), null);
  const second = await open(worker.sockets);
  second.socket.receive(provenAck(second.hello));
  assert.equal(worker.session.standby, false);
});

void test("an evicted worker that was replaced stays on standby when it restarts", async (t) => {
  const worker = loadWorker(t, () => bridges, {}, Promise.resolve(), { standby: true });
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(worker.sockets.length, 0);
  assert.deepEqual(await worker.ask(), { issue: "inUseElsewhere" });
});

void test("an ordinary drop reconnects at once", async (t) => {
  const worker = loadWorker(t, () => bridges);
  const first = await open(worker.sockets);
  first.socket.receive(provenAck(first.hello));
  await settle();
  first.socket.close(1006);
  await settle();
  t.mock.timers.tick(250);
  const second = await open(worker.sockets);
  assert.equal(second.hello.type, "hello");
});

/**
 * Loads the service worker against an in-memory multi-window Chrome tabs/tabGroups
 * model so sidebar focus adoption, grouping, and workspace protection can be
 * exercised end to end.
 */
function loadBrowserWorker(t, initialTabs, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  FakeSocket.created = [];
  const { storage, session, storageApi } = createStorageApi(
    options.initialStorage,
    options.initialSession,
  );
  const tabs = initialTabs.map((tab) => ({ groupId: -1, title: "", ...tab }));
  const groups = (options.initialGroups ?? []).map((group) => ({ ...group }));
  const createdTabs = [];
  const attachAttempts = [];
  const detachListeners = [];
  let nextTabId = 100;
  let nextGroupId = 10;
  let onMessage;
  const listener = { addListener() {} };
  const matchesGroupQuery = (group, query = {}) =>
    (query.title === undefined || group.title === query.title) &&
    (query.windowId === undefined || group.windowId === query.windowId);
  const matchesTabQuery = (tab, query = {}) =>
    (query.active === undefined || tab.active === query.active) &&
    (query.windowId === undefined || tab.windowId === query.windowId) &&
    (query.lastFocusedWindow !== true || tab.windowId === (options.lastFocusedWindowId ?? 1)) &&
    (query.groupId === undefined || tab.groupId === query.groupId);
  const chrome = {
    storage: storageApi,
    tabs: {
      query: async (query) =>
        tabs.filter((tab) => matchesTabQuery(tab, query)).map((tab) => ({ ...tab })),
      get: async (tabId) => {
        const found = tabs.find((tab) => tab.id === tabId);
        if (!found) throw new Error(`tab ${tabId} not found`);
        return { ...found };
      },
      create: async (createProps) => {
        const created = {
          id: nextTabId++,
          windowId: createProps.windowId ?? options.lastFocusedWindowId ?? 1,
          active: createProps.active !== false,
          url: createProps.url || "about:blank",
          title: "",
          groupId: -1,
        };
        tabs.push(created);
        createdTabs.push({ ...created });
        return { ...created };
      },
      update: async (tabId, updateProps) => {
        const target = tabs.find((tab) => tab.id === tabId);
        if (!target) throw new Error(`tab ${tabId} not found`);
        Object.assign(target, updateProps);
        return { ...target };
      },
      group: async ({ tabIds, groupId }) => {
        if (options.onTabsGroup) await options.onTabsGroup(tabIds, groupId);
        let resolvedGroupId = groupId;
        if (resolvedGroupId === undefined) {
          const firstTab = tabs.find((tab) => tab.id === tabIds[0]);
          resolvedGroupId = nextGroupId++;
          groups.push({
            id: resolvedGroupId,
            windowId: firstTab?.windowId ?? 1,
            title: "",
            color: "grey",
          });
        }
        for (const tabId of tabIds) {
          const tab = tabs.find((row) => row.id === tabId);
          if (tab) tab.groupId = resolvedGroupId;
        }
        return resolvedGroupId;
      },
    },
    tabGroups: {
      get: async (groupId) => {
        if (options.onTabGroupsGet) await options.onTabGroupsGet(groupId);
        const found = groups.find((group) => group.id === groupId);
        if (!found) throw new Error(`group ${groupId} not found`);
        return { ...found };
      },
      query: async (query) =>
        groups.filter((group) => matchesGroupQuery(group, query)).map((g) => ({ ...g })),
      update: async (groupId, updateProps) => {
        const target = groups.find((group) => group.id === groupId);
        if (!target) throw new Error(`group ${groupId} not found`);
        Object.assign(target, updateProps);
        return { ...target };
      },
    },
    runtime: {
      id: "poracode-ext-id",
      getManifest: () => ({ version: "0.2.4" }),
      sendNativeMessage: async () => bridges,
      onMessage: { addListener: (fn) => (onMessage = fn) },
      onStartup: listener,
      lastError: undefined,
    },
    alarms: { create() {}, onAlarm: listener },
    debugger: {
      onEvent: listener,
      onDetach: { addListener: (fn) => detachListeners.push(fn) },
      attach: ({ tabId }, _version, done) => {
        attachAttempts.push(tabId);
        const target = tabs.find((tab) => tab.id === tabId);
        const blocked = options.isNonDebuggable?.(target, attachAttempts.length);
        chrome.runtime.lastError = blocked
          ? { message: `Cannot access contents of url "${target?.url || ""}"` }
          : undefined;
        done();
        chrome.runtime.lastError = undefined;
      },
      sendCommand: (_target, _method, _params, done) => done({}),
      detach: (_target, done) => done(),
    },
    sidePanel: { setPanelBehavior: async () => {} },
  };
  bootWorkerVm(chrome);
  const sendRuntimeMessage = (message, sender = { id: chrome.runtime.id }) =>
    new Promise((resolve) => {
      const respond = (value) => resolve(value === undefined ? value : structuredClone(value));
      if (onMessage(message, sender, respond) !== true) {
        resolve(false);
      }
    });
  const ask = (cmd, extra = {}, sender = { id: chrome.runtime.id }) =>
    sendRuntimeMessage({ cmd, ...extra }, sender);
  return {
    tabs,
    groups,
    storage,
    session,
    createdTabs,
    attachAttempts,
    detachListeners,
    ask,
    sendRuntimeMessage,
    sockets: FakeSocket.created,
  };
}

void test("sidebar existing thread adopts and wraps active tab without creating about:blank", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 10, windowId: 1, active: true, url: "https://other.test/" },
    {
      id: 55,
      windowId: 2,
      active: true,
      url: "https://olimpusmusic.com/headphones",
      title: "Olimpus Music",
    },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", {
    threadId: "t1",
    title: "Gaming and Apple Music recommendations",
    tabId: 55,
    windowId: 2,
  });
  const res = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t1",
    groupColor: "blue",
  });

  assert.equal(res?.ok, true);
  assert.equal(res.tab?.tabId, 55);
  assert.equal(worker.createdTabs.length, 0);
  assert.deepEqual(worker.attachAttempts, [55]);
  const tab55 = worker.tabs.find((tab) => tab.id === 55);
  assert.equal(worker.groups.length, 1);
  assert.equal(tab55.groupId, worker.groups[0].id);
  assert.deepEqual(worker.groups[0], {
    id: tab55.groupId,
    windowId: 2,
    title: "Gaming and Apple Music recommendations",
    color: "blue",
  });
});

void test("sidebar new-chat draft claims pending focus when the thread is created", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 55, windowId: 2, active: true, url: "https://olimpusmusic.com/", title: "Olimpus" },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", { tabId: 55, windowId: 2 });
  await worker.ask("setSidebarOpenThread", {
    threadId: "t-new",
    title: "Headphone advice",
    windowId: 2,
  });
  const res = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-new",
    groupColor: "green",
  });

  assert.equal(res?.ok, true);
  assert.equal(res.tab?.tabId, 55);
  assert.equal(worker.createdTabs.length, 0);
  assert.equal(worker.groups[0]?.title, "Headphone advice");
  assert.equal(worker.groups[0]?.color, "green");
});

void test("live thread title updates rename the existing Chrome tab group", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 55, windowId: 2, active: true, url: "https://olimpusmusic.com/", title: "Olimpus" },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", {
    threadId: "t1",
    title: "Initial title",
    tabId: 55,
    windowId: 2,
  });
  await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t1",
    groupTitle: "Initial title",
    groupColor: "cyan",
  });
  assert.equal(worker.groups[0]?.title, "Initial title");

  await worker.ask("setSidebarOpenThread", {
    threadId: "t1",
    title: "Gaming and Apple Music recommendations",
    windowId: 2,
  });
  assert.equal(worker.groups[0]?.title, "Gaming and Apple Music recommendations");
});

void test("attach wraps target tab in thread group and respects window boundaries", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 55, windowId: 2, active: true, url: "https://a.test/" },
    { id: 88, windowId: 3, active: true, url: "https://b.test/" },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  const first = await relay(proven.socket, {
    type: "attach",
    tabId: 55,
    groupKey: "t1",
    groupTitle: "Task",
    groupColor: "green",
  });
  assert.equal(first?.ok, true);
  const groupInWin2 = worker.tabs.find((tab) => tab.id === 55).groupId;
  assert.equal(worker.groups.find((g) => g.id === groupInWin2)?.windowId, 2);
  assert.equal(worker.groups.find((g) => g.id === groupInWin2)?.title, "Task");

  const second = await relay(proven.socket, {
    type: "attach",
    tabId: 88,
    groupKey: "t1",
    groupTitle: "Task",
    groupColor: "green",
  });
  assert.equal(second?.ok, true);
  const tab88 = worker.tabs.find((tab) => tab.id === 88);
  assert.equal(tab88.windowId, 3);
  assert.notEqual(tab88.groupId, groupInWin2);
  assert.equal(worker.groups.find((g) => g.id === tab88.groupId)?.windowId, 3);
});

void test("openTab protects an adopted user tab while reusing background workspace tabs", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [{ id: 55, windowId: 2, active: true, url: "https://olimpusmusic.com/" }],
    { lastFocusedWindowId: 2 },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", { threadId: "t1", tabId: 55, windowId: 2 });
  await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t1",
    groupTitle: "Headphones",
    groupColor: "blue",
  });

  const opened = await relay(proven.socket, {
    type: "openTab",
    url: "https://rtings.com/",
    reuse: true,
    groupKey: "t1",
    groupTitle: "Headphones",
    groupColor: "blue",
  });
  assert.equal(opened?.ok, true);
  assert.equal(opened.tab?.reused, false);
  assert.notEqual(opened.tab?.tabId, 55);
  assert.equal(worker.tabs.find((tab) => tab.id === 55).url, "https://olimpusmusic.com/");
  assert.equal(
    worker.tabs.find((tab) => tab.id === opened.tab.tabId).groupId,
    worker.tabs.find((tab) => tab.id === 55).groupId,
  );

  const reused = await relay(proven.socket, {
    type: "openTab",
    url: "https://crinacle.com/",
    reuse: true,
    groupKey: "t1",
    groupTitle: "Headphones",
    groupColor: "blue",
  });
  assert.equal(reused?.ok, true);
  assert.equal(reused.tab?.reused, true);
  assert.equal(reused.tab?.tabId, opened.tab.tabId);
  assert.equal(worker.tabs.find((tab) => tab.id === 55).url, "https://olimpusmusic.com/");
});

void test("resolveSessionTab wraps a non-debuggable New Tab and openTab navigates it in place", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [{ id: 56, windowId: 2, active: true, url: "edge://newtab/" }],
    {
      isNonDebuggable: (tab) => tab?.url?.startsWith("edge://"),
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", { threadId: "t-nt", tabId: 56, windowId: 2 });
  const resolved = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-nt",
    groupTitle: "New search",
    groupColor: "purple",
  });
  assert.equal(resolved?.ok, true);
  assert.equal(resolved.tab, null);
  assert.equal(resolved.groupedTabId, 56);
  assert.equal(worker.groups[0]?.title, "New search");
  assert.equal(worker.tabs.find((tab) => tab.id === 56).groupId, worker.groups[0].id);

  const navigated = await relay(proven.socket, {
    type: "openTab",
    url: "https://olimpusmusic.com/",
    reuse: true,
    groupKey: "t-nt",
    groupTitle: "New search",
    groupColor: "purple",
  });
  assert.equal(navigated?.ok, true);
  assert.equal(navigated.tab?.reused, true);
  assert.equal(navigated.tab?.tabId, 56);
  assert.equal(worker.createdTabs.length, 0);
  assert.equal(worker.tabs.find((tab) => tab.id === 56).url, "https://olimpusmusic.com/");
});

void test("resolveSessionTab returns null without creating a tab when no sidebar focus or group exists", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 10, windowId: 1, active: true, url: "https://example.test/" },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  const res = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "desktop-thread",
    groupTitle: "Desktop task",
    groupColor: "red",
  });
  assert.equal(res?.ok, true);
  assert.equal(res.tab, null);
  assert.equal(worker.createdTabs.length, 0);
  assert.equal(worker.groups.length, 0);
  assert.equal(worker.attachAttempts.length, 0);
});

void test("opening the sidebar alone does not wrap or adopt a tab until a turn is submitted on it", async (t) => {
  const worker = loadBrowserWorker(t, [
    { id: 55, windowId: 2, active: true, url: "https://olimpusmusic.com/", title: "Olimpus" },
  ]);
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarOpenThread", {
    threadId: "t-open",
    title: "Shopping task",
    windowId: 2,
  });
  const beforeSend = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-open",
    groupTitle: "Shopping task",
    groupColor: "blue",
  });
  assert.equal(beforeSend?.ok, true);
  assert.equal(beforeSend.tab, null);
  assert.equal(worker.groups.length, 0);
  assert.equal(worker.attachAttempts.length, 0);

  await worker.ask("setSidebarThreadFocus", {
    threadId: "t-open",
    title: "Shopping task",
    tabId: 55,
    windowId: 2,
  });
  const afterSend = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-open",
    groupTitle: "Shopping task",
    groupColor: "blue",
  });
  assert.equal(afterSend?.ok, true);
  assert.equal(afterSend.tab?.tabId, 55);
  assert.equal(worker.groups.length, 1);
  assert.equal(worker.tabs.find((tab) => tab.id === 55).groupId, worker.groups[0].id);
  assert.deepEqual(worker.attachAttempts, [55]);
});

void test("openTab creates workspace in thread's window even when another window has focus", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [
      { id: 10, windowId: 1, active: true, url: "https://other-window.test/" },
      { id: 55, windowId: 2, active: true, url: "https://olimpusmusic.com/" },
    ],
    { lastFocusedWindowId: 1 },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  await worker.ask("setSidebarThreadFocus", { threadId: "t-win", tabId: 55, windowId: 2 });
  await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-win",
    groupTitle: "Window 2 task",
    groupColor: "blue",
  });

  const opened = await relay(proven.socket, {
    type: "openTab",
    url: "https://rtings.com/",
    reuse: true,
    groupKey: "t-win",
    groupTitle: "Window 2 task",
    groupColor: "blue",
  });
  assert.equal(opened?.ok, true);
  const created = worker.tabs.find((tab) => tab.id === opened.tab.tabId);
  assert.equal(created.windowId, 2);
  assert.equal(created.groupId, worker.tabs.find((tab) => tab.id === 55).groupId);
  assert.equal(worker.groups.length, 1);
});

void test("preserves legacy 0.2.4 threadGroups shape without workspaceTabId", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [
      { id: 30, windowId: 2, active: false, groupId: 77, url: "https://legacy-user.test/" },
      { id: 31, windowId: 2, active: false, groupId: 77, url: "about:blank" },
    ],
    {
      lastFocusedWindowId: 2,
      initialGroups: [{ id: 77, windowId: 2, title: "Old task", color: "purple" }],
      initialStorage: {
        threadGroups: { "t-old": { groupId: 77, title: "Old task" } },
      },
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  const opened = await relay(proven.socket, {
    type: "openTab",
    url: "https://next.test/",
    reuse: true,
    groupKey: "t-old",
    groupTitle: "Old task",
    groupColor: "purple",
  });
  assert.equal(opened?.ok, true);
  assert.equal(opened.tab?.tabId, 31);
  assert.equal(worker.tabs.find((tab) => tab.id === 30).url, "https://legacy-user.test/");
  assert.equal(worker.storage.threadGroups["t-old"].workspaceTabId, 31);
});

void test("non-debuggable New Tab recovers on openTab(undefined), while chrome://settings is not wrapped and emits replaced detach", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [
      { id: 10, windowId: 1, active: true, url: "https://old.test/" },
      { id: 56, windowId: 2, active: true, url: "edge://newtab/" },
      { id: 57, windowId: 2, active: false, url: "chrome://settings/" },
    ],
    {
      lastFocusedWindowId: 2,
      isNonDebuggable: (tab) =>
        tab?.url?.startsWith("edge://") || tab?.url?.startsWith("chrome://"),
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  // Attach tab 10 first, then attempt resolveSessionTab on non-debuggable chrome://settings/.
  await relay(proven.socket, { type: "attach", tabId: 10 });
  await worker.ask("setSidebarThreadFocus", { threadId: "t-settings", tabId: 57, windowId: 2 });
  const settingsRes = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-settings",
    groupTitle: "Settings",
    groupColor: "red",
  });
  assert.equal(settingsRes?.ok, true);
  assert.equal(settingsRes.tab, null);
  assert.equal(worker.tabs.find((tab) => tab.id === 57).groupId, -1);
  assert.ok(
    proven.socket.sent.some(
      (msg) => msg.type === "detached" && msg.tabId === 10 && msg.reason === "replaced",
    ),
  );

  // Now submit on edge://newtab/, wrap it, and open a blank workspace without URL: falls back to about:blank.
  await worker.ask("setSidebarThreadFocus", { threadId: "t-nt", tabId: 56, windowId: 2 });
  const resolved = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-nt",
    groupTitle: "New tab task",
    groupColor: "purple",
  });
  assert.equal(resolved.tab, null);
  const fallbackBlank = await relay(proven.socket, {
    type: "openTab",
    reuse: true,
    groupKey: "t-nt",
    groupTitle: "New tab task",
    groupColor: "purple",
  });
  assert.equal(fallbackBlank?.ok, true);
  assert.notEqual(fallbackBlank.tab?.tabId, 56);
  assert.equal(fallbackBlank.tab?.url, "about:blank");
});

void test("rejects untrusted senders, prototype-pollution keys, and malformed restored session state", async (t) => {
  const worker = loadBrowserWorker(
    t,
    [{ id: 55, windowId: 2, active: true, url: "https://safe.test/" }],
    {
      initialSession: {
        sidebarState: JSON.parse(
          JSON.stringify({
            focusByThread: { bad: "not-an-object", ["__proto__"]: { tabId: 55, at: Date.now() } },
            pendingFocus: [],
          }),
        ),
      },
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  assert.equal(
    await worker.sendRuntimeMessage(
      { cmd: "setSidebarThreadFocus", threadId: "t1", tabId: 55 },
      {},
    ),
    false,
  );
  assert.equal(
    await worker.sendRuntimeMessage(
      { cmd: "setSidebarThreadFocus", threadId: "t1", tabId: 55 },
      { id: "other-extension" },
    ),
    false,
  );
  assert.equal(
    await worker.sendRuntimeMessage(
      { cmd: "setSidebarThreadFocus", threadId: "t1", tabId: 55 },
      { id: "poracode-ext-id", tab: { id: 55 } },
    ),
    false,
  );

  await worker.ask("setSidebarThreadFocus", { threadId: "toString", tabId: 55, windowId: 2 });
  await relay(proven.socket, { type: "resolveSessionTab", groupKey: "__proto__" });
  assert.equal({}.consumed, undefined);
  assert.equal(Object.prototype.toString.consumed, undefined);
  assert.equal(worker.groups.length, 0);
});

void test("handles open/clear races, per-window pendingFocus, title clearing, and stale or closed focus", async (t) => {
  let releaseGet;
  const gate = new Promise((resolve) => {
    releaseGet = resolve;
  });
  const worker = loadBrowserWorker(
    t,
    [
      { id: 11, windowId: 1, active: true, url: "https://win1.test/" },
      { id: 55, windowId: 2, active: true, url: "https://win2-tab1.test/" },
      { id: 56, windowId: 2, active: false, url: "https://win2-other.test/" },
    ],
    {
      onTabGroupsGet: (groupId) => (groupId === 999 ? gate : undefined),
      initialGroups: [{ id: 999, windowId: 2, title: "Old", color: "blue" }],
      initialStorage: {
        threadGroups: { "t-race": { groupId: 999, title: "Old" } },
      },
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  // Race: open with group sync pending while immediate clearSidebarOpenThread runs.
  const openPromise = worker.ask("setSidebarOpenThread", {
    threadId: "t-race",
    title: "Updated",
    windowId: 2,
  });
  await worker.ask("clearSidebarOpenThread", { threadId: "t-race", windowId: 2 });
  releaseGet?.();
  await openPromise;
  assert.equal(worker.session.sidebarState.openByThread["t-race"], undefined);

  // Per-window pendingFocus + already-focused thread does not consume pending draft.
  await worker.ask("setSidebarThreadFocus", { tabId: 11, windowId: 1 });
  await worker.ask("setSidebarThreadFocus", { tabId: 55, windowId: 2 });
  await worker.ask("setSidebarThreadFocus", { threadId: "t-existing", tabId: 56, windowId: 2 });
  await worker.ask("setSidebarOpenThread", {
    threadId: "t-existing",
    title: "Existing",
    windowId: 2,
  });
  await worker.ask("setSidebarOpenThread", { threadId: "t-new-1", title: "Win 1", windowId: 1 });
  await worker.ask("setSidebarOpenThread", { threadId: "t-new-2", title: "Win 2", windowId: 2 });

  const r1 = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-new-1",
    groupColor: "blue",
  });
  const r2 = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-new-2",
    groupColor: "green",
  });
  assert.equal(r1.tab?.tabId, 11);
  assert.equal(r2.tab?.tabId, 55);

  // Clearing a title removes stale titlesByThread cache.
  await worker.ask("setSidebarOpenThread", { threadId: "t-new-2", title: "", windowId: 2 });
  assert.equal(worker.session.sidebarState.titlesByThread["t-new-2"], undefined);

  // Closed focus tab does not hijack another active tab in the same window.
  await worker.ask("setSidebarThreadFocus", { threadId: "t-closed", tabId: 55, windowId: 2 });
  worker.tabs.splice(
    worker.tabs.findIndex((tab) => tab.id === 55),
    1,
  );
  worker.tabs.find((tab) => tab.id === 56).active = true;
  const closedRes = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-closed",
    groupColor: "cyan",
  });
  assert.equal(closedRes.tab, null);

  // Expired focus returns null without grouping.
  await worker.ask("setSidebarThreadFocus", { threadId: "t-expired", tabId: 56, windowId: 2 });
  t.mock.timers.tick(10 * 60 * 1000 + 1);
  const expiredRes = await relay(proven.socket, {
    type: "resolveSessionTab",
    groupKey: "t-expired",
    groupColor: "yellow",
  });
  assert.equal(expiredRes.tab, null);
});

void test("serializes tab lifecycle requests and rejects attach if detached while grouping", async (t) => {
  let groupGate;
  let fireGroupHook = false;
  const worker = loadBrowserWorker(
    t,
    [
      { id: 55, windowId: 2, active: true, url: "https://a.test/" },
      { id: 56, windowId: 2, active: false, url: "https://b.test/" },
    ],
    {
      onTabsGroup: () => {
        if (fireGroupHook && groupGate) return groupGate;
        return undefined;
      },
    },
  );
  const proven = await open(worker.sockets);
  proven.socket.receive(provenAck(proven.hello));
  await settle();

  // Case 1: Concurrent attach(55) + detach(55) serializes via withTabLifecycleLock.
  const sentOrder = [];
  let releaseGate;
  groupGate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  fireGroupHook = true;
  const idAttach = 90001;
  const idDetach = 90002;
  proven.socket.receive({
    id: idAttach,
    type: "attach",
    tabId: 55,
    groupKey: "t-lock",
    groupTitle: "Lock test",
    groupColor: "blue",
  });
  proven.socket.receive({ id: idDetach, type: "detach", tabId: 55 });
  await settle();
  // Detach must wait until attach finishes addToGroup, so neither frame has replied yet.
  assert.equal(
    proven.socket.sent.some((f) => f.id === idAttach || f.id === idDetach),
    false,
  );
  releaseGate();
  await settle();
  for (const frame of proven.socket.sent) {
    if (frame.id === idAttach || frame.id === idDetach) sentOrder.push(frame.id);
  }
  assert.deepEqual(sentOrder, [idAttach, idDetach]);
  assert.equal(proven.socket.sent.find((f) => f.id === idAttach)?.ok, true);
  assert.equal(proven.socket.sent.find((f) => f.id === idDetach)?.ok, true);

  // Case 2: Banner dismissed mid-grouping causes attach to reject instead of returning a detached tab.
  let releaseGate2;
  groupGate = new Promise((resolve) => {
    releaseGate2 = resolve;
  });
  const idMidDetach = 90003;
  proven.socket.receive({
    id: idMidDetach,
    type: "attach",
    tabId: 56,
    groupKey: "t-mid-detach",
    groupTitle: "Mid detach",
    groupColor: "red",
  });
  await settle();
  for (const fn of worker.detachListeners) fn({ tabId: 56 }, "canceled_by_user");
  releaseGate2();
  await settle();
  const failedRes = proven.socket.sent.find((f) => f.type === "result" && f.id === idMidDetach);
  assert.equal(failedRes?.ok, false);
  assert.match(failedRes?.error ?? "", /detached during grouping/);
});
