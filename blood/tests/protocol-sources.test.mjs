// Compare the runtime Blood binding to the same sources each app consumes.
// Run in the full repository. Only the emitted binding ships to clients.
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = new URL("../../", import.meta.url);
const read = (name) => readFileSync(new URL(name, root), "utf8");
const doc = (name) => JSON.parse(read("protocol/remote/v3/" + name + ".json"));
const blood = read("blood/packages/protocol/remote.blood");
const inventory = doc("generated/inventory");
const manifest = doc("generated/manifest");
const ir = doc("generated/ir");
await import("../../scripts/remote-v3-ts-register.mjs");
const registry = await import("../../src/shared/remote/contract/registry.ts");
const { REMOTE_PROCEDURE_SPECS: specs } = await import("../../src/shared/remote/procedures.ts");
const { REMOTE_HTTP_ROUTES: routes } =
  await import("../../src/shared/remote/contract/routes/index.ts");
const { ipcProcedureMap } = await import("../../src/shared/ipc/procedureMap.ts");
const wire = await import("../../src/shared/remote/protocol.ts");
const { checkRemoteV3Generated } =
  await import("../../src/shared/remote/contract/writeGenerated.ts");
const { REMOTE_BINDING_FORMAT_VERSION, REMOTE_GENERATOR_VERSION } =
  await import("../../src/shared/remote/contract/versions.ts");

function constant(key) {
  const match = blood.match(new RegExp("^pub const " + key + ": (?:u64|str) = (.+)$", "mu"));
  assert.ok(match, key);
  return JSON.parse(match[1]);
}
function unique(values) {
  assert.equal(new Set(values).size, values.length);
  return values;
}
function tags(name) {
  const part = blood.split("pub fn " + name + "(")[1].split("\n}")[0];
  return unique([...part.matchAll(/^\s*"([^"]+)" => true$/gmu)].map((m) => m[1]));
}
const ordered = (values) => [...values].sort();
const version = wire.PORACODE_REMOTE_PROTOCOL_VERSION;

await test("client binding, checked schema and inventory are current with the service registry", () => {
  assert.equal(REMOTE_BINDING_FORMAT_VERSION, 2);
  assert.equal(REMOTE_GENERATOR_VERSION, 9);
  assert.deepEqual(checkRemoteV3Generated(fileURLToPath(root)), []);
  assert.deepEqual(inventory.inventory, registry.REMOTE_CONTRACT_INVENTORY);
  for (const artifact of [inventory, ir]) {
    assert.equal(artifact.protocolVersion, version);
    assert.equal(artifact.bindingFormatVersion, REMOTE_BINDING_FORMAT_VERSION);
    assert.equal(artifact.generatorVersion, REMOTE_GENERATOR_VERSION);
    for (const [field, key] of [
      ["sourceHash", "SOURCE_HASH"],
      ["manifestHash", "MANIFEST_HASH"],
    ]) {
      assert.match(artifact[field], /^sha256:[a-f0-9]{64}$/u);
      assert.equal(artifact[field], constant(key));
    }
  }
  assert.equal(constant("VERSION"), version);
  assert.equal(constant("BINDING_FORMAT"), 2);
  for (const entry of registry.REMOTE_CONTRACT_REGISTRY.procedures) {
    assert.ok(Object.hasOwn(specs, entry.name), entry.name);
    assert.ok(Object.hasOwn(ipcProcedureMap, entry.name), entry.name);
  }
});

await test("all clients reject old environments before usage reads and pin the same version across build guards", () => {
  const sample = doc("fixtures/environment");
  assert.ok(wire.remoteEnvironmentDescriptorSchema.safeParse(sample).success);
  assert.equal(
    wire.remoteEnvironmentDescriptorSchema.safeParse({ ...sample, protocolVersion: 10 }).success,
    false,
  );
  const gradle = read("android/app/build.gradle.kts");
  assert.equal(gradle.match(/version\("protocolVersion",\s*(\d+)\)/u)?.[1], String(version));
  const find = (path, name) =>
    read(path).match(new RegExp("\\b" + name + "\\s*=\\s*([\\w.]+)", "u"))?.[1];
  for (const [dir, ext, key, binding] of [
    ["ios/App/App/Protocol/", "swift", "remoteProtocolVersion", "expectedProtocolVersion"],
    [
      "android/app/src/main/kotlin/com/poracode/app/protocol/",
      "kt",
      "REMOTE_PROTOCOL_VERSION",
      "PROTOCOL_VERSION",
    ],
  ]) {
    assert.equal(find(dir + "ProtocolConstants." + ext, key), String(version));
    const generated = find(dir + "GeneratedRemoteV3Contract." + ext, binding);
    assert.ok(generated === String(version) || generated === "ProtocolConstants." + key);
  }
  assert.equal(constant("VERSION"), version);
});

await test("architecture and mobile release documentation match every transport count and the live version", () => {
  const {
    routes: http,
    procedures,
    webSocketClientMessages: c2s,
    webSocketServerMessages: s2c,
  } = inventory.inventory;
  assert.equal(http, ir.routes.length);
  assert.equal(procedures, ir.procedures.length);
  assert.equal(c2s, tags("client_message").length);
  assert.equal(s2c, tags("server_message").length);
  const overview = read("docs/REMOTE_ARCHITECTURE.md");
  for (const fragment of [
    "- " + http + " HTTP routes;",
    "- " + procedures + " supervisor procedures;",
    "- " + c2s + " client-to-server WebSocket messages;",
    "- " + s2c + " server-to-client WebSocket messages",
    "\x60protocolVersion\x60 (currently " + version + ")",
    "binding format currently " + inventory.bindingFormatVersion,
  ]) {
    assert.ok(overview.includes(fragment), fragment);
  }
  const release = read("docs/RELEASE_MOBILE.md");
  assert.ok(
    release.includes(
      http +
        " HTTP routes, " +
        procedures +
        " supervisor procedures, " +
        c2s +
        " client WebSocket messages, " +
        s2c,
    ),
  );
  assert.ok(
    release.includes(
      "all " + http + " routes, " + procedures + " procedures, and " + (c2s + s2c) + " WebSocket",
    ),
  );
});

await test("both message directions, runtime events and replay discriminators match the controller and Rust scoping table", () => {
  assert.equal(manifest.protocolVersion, version);
  assert.equal(manifest.compatibility.minimumAcceptedProtocolVersion, version);
  assert.equal(manifest.compatibility.maximumAcceptedProtocolVersion, version);
  assert.equal(manifest.wireFormat.commandIdHeader, wire.REMOTE_COMMAND_ID_HEADER);
  assert.deepEqual(ordered(manifest.scopes), ordered(wire.REMOTE_STANDARD_SCOPES));
  const runtime = read("src/shared/contracts/runtimeEvent.ts")
    .split("export const runtimeEventSchema")[1]
    .split("]);")[0];
  const rust = read("native/hostd/src/ws_scoping.rs");
  const ids = rust.match(/pub const REMOTELY_CONSUMED_EVENT_TYPES:[^=]*=\s*&?\[([\s\S]*?)\];/u);
  assert.ok(ids);
  const options = (schema) => schema.options.map((entry) => entry.shape.type.value);
  for (const [field, fn, expected] of [
    ["clientMessages", "client_message", options(wire.remoteWebSocketClientMessageSchema)],
    ["serverMessages", "server_message", options(wire.remoteWebSocketServerMessageSchema)],
    [
      "runtimeEventTypes",
      "runtime_event",
      [...runtime.matchAll(/type:\s*z\.literal\("([^"]+)"\)/gu)].map((m) => m[1]),
    ],
    [
      "replayableEventTypes",
      "replayable_event",
      [...ids[1].matchAll(/^\s*"([^"]+)",?$/gmu)].map((m) => m[1]),
    ],
    ["outOfBandMessages", "out_of_band", manifest.webSocket.outOfBandMessages],
  ]) {
    assert.deepEqual(ordered(manifest.webSocket[field]), ordered(expected));
    assert.deepEqual(ordered(tags(fn)), ordered(expected));
  }
  for (const name of manifest.webSocket.outOfBandMessages)
    assert.ok(manifest.webSocket.serverMessages.includes(name));
});

await test("procedure ordering, scope, IPC membership, owner and timeout match all pinned declarations", () => {
  const names = read("protocol/remote/v3/conformance.test.ts")
    .split("const EXPECTED_PROCEDURE_NAMES = [")[1]
    .split("] as const;")[0];
  const expected = unique([...names.matchAll(/^\s*"([^"]+)",?$/gmu)].map((m) => m[1]));
  assert.equal(expected.length, 212);
  assert.deepEqual(Object.keys(specs), expected);
  assert.deepEqual(unique(manifest.procedures.map((item) => item.name)), expected);
  const rows = Object.entries(specs).map(([name, spec]) => ({
    name,
    scope: spec.scope,
    owner: spec.owner,
    ...("timeout" in spec ? { timeout: spec.timeout } : {}),
  }));
  assert.deepEqual(manifest.procedures, rows);
  for (const item of rows) assert.ok(manifest.scopes.includes(item.scope));
  assert.equal(
    manifest.httpRoutes.find((row) => row.id === "procedure-call")?.scopeResolution,
    "procedure-defined",
  );
  assert.deepEqual(ordered(ir.procedures.map((row) => row.name)), ordered(expected));
  for (const [name, scope, retry] of [
    ["getProviderUsage", "session:read", true],
    ["refreshProviderUsage", "session:operate", false],
  ]) {
    const info = { scope, owner: "desktop" };
    assert.deepEqual(
      manifest.procedures.find((item) => item.name === name),
      { name, ...info },
    );
    assert.deepEqual(specs[name], { ...info, ...(retry ? { retryableRead: true } : {}) });
    const binding = ir.procedures.find((item) => item.name === name);
    assert.equal(binding.scope, scope);
    assert.equal(binding.owner, info.owner);
    assert.equal(Boolean(binding.retryableRead), retry);
  }
});

await test("every HTTP route has a unique key and preserves query, authorization and idempotency metadata", () => {
  unique(manifest.httpRoutes.map((item) => item.id));
  unique(manifest.httpRoutes.map((item) => item.method + " " + item.path));
  for (const route of manifest.httpRoutes) {
    assert.ok(route.scopes.every((scope) => manifest.scopes.includes(scope)));
    const bearer = route.auth === "bearer" || route.auth === "bearer-or-query";
    assert.ok(bearer || route.scopes.length === 0);
    assert.ok(!bearer || route.scopeResolution === "procedure-defined" || route.scopes.length > 0);
  }
  const keys = [
    "id",
    "method",
    "path",
    "auth",
    "scopes",
    "scopeResolution",
    "queryParameters",
    "legacy",
    "idempotency",
  ];
  const projection = routes.map((row) =>
    Object.fromEntries(
      keys.filter((k) => row[k] !== undefined && row[k] !== false).map((k) => [k, row[k]]),
    ),
  );
  assert.deepEqual(manifest.httpRoutes, projection);
  assert.deepEqual(
    ordered(ir.routes.map((item) => item.id)),
    ordered(projection.map((item) => item.id)),
  );
});

const sample = (name) => doc("fixtures/" + name);
const receive = (name) => wire.remoteWebSocketServerMessageSchema.parse(sample(name));
const client = (value) => wire.remoteWebSocketClientMessageSchema.parse(value);
await test("core goldens still pass the source parsers with complete runtime coverage", async () => {
  const { runtimeEventSchema } = await import("../../src/shared/contracts/runtimeEvent.ts");
  for (const [fixture, schema] of [
    ["environment", wire.remoteEnvironmentDescriptorSchema],
    ["pairing-token-request", wire.remoteTokenExchangePayloadSchema],
    ["pairing-token-response", wire.remoteAccessTokenResultSchema],
    ["shell-snapshot", wire.remoteShellSnapshotSchema],
    ["thread-history", wire.remoteThreadSnapshotSchema],
  ])
    schema.parse(sample(fixture));
  const events = sample("runtime-events").map((row) => runtimeEventSchema.parse(row));
  const expected = new Set(manifest.webSocket.runtimeEventTypes);
  assert.deepEqual(new Set(events.map((row) => row.type)), expected);
  for (const kind of expected) assert.ok(events.some((row) => row.type === kind));
  assert.deepEqual(
    events.filter((row) => row.type === "turn.completed").map((row) => row.state),
    ["completed", "failed"],
  );
  for (const name of ["ws-ready", "ws-pong", "ws-resync-required", "ws-event"]) receive(name);
  runtimeEventSchema.parse(sample("ws-event").event.event);
});

await test("cursor opt-in retains the legacy wire shape and accounts in UTF-16 units", () => {
  const id = "terminal-fixture-001";
  const cap = manifest.compatibility.terminalOutput.cursorSync;
  assert.equal(cap.capability, "terminalCursorSync");
  assert.equal(cap.optIn, true);
  assert.deepEqual(cap.versions, [
    wire.TERMINAL_CURSOR_SYNC_VERSION,
    wire.TERMINAL_CURSOR_SYNC_V2_VERSION,
  ]);
  assert.deepEqual(client(sample("ws-client-terminal-watch-legacy")), {
    type: "terminal-watch",
    id,
  });
  const watch = client(sample("ws-client-terminal-watch-cursor-sync-v1"));
  assert.equal(watch.type, "terminal-watch");
  assert.equal(watch.cursorSync.version, 1);
  assert.equal(watch.cursorSync.watchId, "watch-fixture-001");
  const request = (requested) => ({
    type: "terminal-watch",
    id,
    cursorSync: { version: requested, watchId: "watch-future" },
  });
  assert.deepEqual(client(request(99)), request(99));
  for (const invalid of [0, -1]) assert.throws(() => client(request(invalid)));
  for (const name of ["live", "persisted"]) {
    const result = receive("ws-server-terminal-watch-result-" + name).cursorSync.result;
    assert.ok(result.fromCursor >= 0 && result.toCursor >= result.fromCursor);
    assert.equal(result.toCursor - result.fromCursor, result.data.length);
  }
  receive("ws-server-terminal-watch-result-error");
  assert.deepEqual(receive("ws-server-terminal-output-legacy"), {
    type: "terminal-output",
    id,
    data: "legacy frame",
  });
  const data = "a😀e\u0301";
  assert.equal(data.length, 5);
  const next = wire.remoteWebSocketServerMessageSchema.parse({
    type: "terminal-output",
    id,
    data,
    cursorSync: {
      version: 1,
      watchId: "w",
      generation: "g",
      fromCursor: 10,
      toCursor: 10 + data.length,
    },
  });
  assert.equal(next.cursorSync.toCursor - next.cursorSync.fromCursor, next.data.length);
  const live = receive("ws-server-terminal-output-cursor-sync-v1");
  assert.equal(live.cursorSync.version, 1);
  assert.equal(live.cursorSync.toCursor - live.cursorSync.fromCursor, live.data.length);
});

await test("cursor v2 keeps resume offsets and baseline acknowledgements in the correct direction", () => {
  const file = sample("ws-terminal-cursor-sync-v2");
  const a = client(file.watchV2),
    b = client(file.watchV2Resume);
  assert.equal(a.cursorSync.version, 2);
  assert.equal(a.cursorSync.maxChunkBytes, 4096);
  assert.deepEqual(b.cursorSync.resume, { generation: "instance-fixture-aaa", cursor: 108 });
  const ack = client(file.ack);
  assert.equal(ack.type, "terminal-watch-baseline-ack");
  assert.equal(ack.cursorSync.version, 2);
  assert.equal(ack.cursorSync.throughCursor, 106);
  assert.throws(() => client({ ...ack, cursorSync: { ...ack.cursorSync, version: 1 } }));
  const chunks = file.chunks.map((value) => wire.remoteWebSocketServerMessageSchema.parse(value));
  assert.equal(chunks.length, 3);
  let through = 100;
  for (const [index, entry] of chunks.entries()) {
    assert.equal(entry.type, "terminal-watch-baseline-chunk");
    const part = entry.cursorSync;
    assert.equal(part.chunkIndex, index);
    assert.equal(part.chunkCount, chunks.length);
    assert.equal(part.toCursor - part.fromCursor, part.data.length);
    assert.equal(part.fromCursor, through);
    through = part.toCursor;
  }
  assert.equal(through, 108);
  const current = wire.remoteWebSocketServerMessageSchema.parse(
    file.resumeUpToDateChunk,
  ).cursorSync;
  assert.equal(current.chunkCount, 1);
  assert.equal(current.fromCursor, current.toCursor);
  assert.equal(current.data, "");
  assert.equal(current.resumeServed, true);
});

await test("Rust, TypeScript and Blood agree on persisted baselines and positive future cursor requests", async () => {
  const sync = await import("../../src/shared/remote/terminalCursorSync.ts");
  const [first, second] = manifest.compatibility.terminalOutput.cursorSync.versions;
  assert.equal(wire.TERMINAL_CURSOR_SYNC_VERSION, 1);
  assert.equal(manifest.formatVersion, 1);
  assert.deepEqual([first, second], [1, 2]);
  assert.deepEqual(
    wire.remoteEnvironmentDescriptorSchema.parse(sample("environment-terminal-cursor-sync"))
      .capabilities.terminalCursorSync.versions,
    [first],
  );
  const helper = read("src/shared/remote/terminalCursorSync.ts");
  assert.match(
    helper,
    /export const TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS = \[\s*TERMINAL_CURSOR_SYNC_VERSION,\s*TERMINAL_CURSOR_SYNC_V2_VERSION,?\s*\]/u,
  );
  assert.ok(helper.includes("isSupportedTerminalCursorSyncVersion"));
  const rust = read("native/hostd/src/ws_scoping.rs");
  const dir = "src/shared/remote/protocol";
  const schemas = [
    read(dir + ".ts"),
    ...readdirSync(new URL(dir, root))
      .filter((file) => file.endsWith(".ts"))
      .sort()
      .map((file) => read(dir + "/" + file)),
  ].join("\n");
  for (const [name, n] of [
    ["TERMINAL_CURSOR_SYNC_VERSION", first],
    ["TERMINAL_CURSOR_SYNC_V2_VERSION", second],
  ]) {
    assert.ok(rust.includes("pub const " + name + ": u32 = " + n + ";"));
    assert.ok(schemas.includes("export const " + name + " = " + n + " as const"));
  }
  assert.ok(rust.includes("pub fn is_supported_terminal_cursor_sync_version"));
  assert.match(
    schemas,
    /remoteTerminalCursorSyncRequestSchema = z\.object\(\{[\s\S]*?version:\s*z\.number\(\)\.int\(\)\.positive\(\)/u,
  );
  assert.match(
    read("native/hostd/src/http_v3/session.rs"),
    /"terminalCursorSync"[\s\S]*?"versions":\s*\[\s*1,\s*2\s*\]/u,
  );
  const data = "🌐";
  const baseline = sync.decodeTerminalBaseline("terminal", {
    threadId: "terminal",
    fromCursor: 10,
    toCursor: 12,
    utf16le: Buffer.from(data, "utf16le").toString("base64"),
  });
  assert.ok(baseline);
  const ready = sync.readyResultFromSnapshot(baseline);
  const envelope = wire.remoteWebSocketServerMessageSchema.parse(
    sync.buildTerminalWatchResultMessage("terminal", "watch", ready),
  );
  assert.equal(envelope.cursorSync.version, first);
  const result = envelope.cursorSync.result;
  for (const [key, value] of Object.entries({
    data,
    generation: null,
    fromCursor: 10,
    toCursor: 12,
    processState: "exited",
  })) {
    assert.equal(result[key], value);
  }
  for (const [base, next] of [
    [ready, { generation: "live", fromCursor: 12 }],
    [{ generation: "live", toCursor: 10 }, ready],
    [ready, { generation: null, fromCursor: 12 }],
  ]) {
    assert.equal(sync.canAppendTerminalCursorRange(base, next), false);
  }
});

await test("future fields, path prefixes, image references and omissions retain their wire meaning", async () => {
  const remote = wire.remoteEnvironmentDescriptorSchema.parse(
    sample("environment-forward-compatible"),
  );
  assert.deepEqual(remote.auth.scopes, ["session:read", "future:observe"]);
  assert.deepEqual(wire.filterKnownRemoteAccessScopes(remote.auth.scopes), ["session:read"]);
  assert.ok(!Object.hasOwn(remote, "futureCapability"));
  assert.ok(!Object.hasOwn(remote.auth, "futureAuthMetadata"));
  const path = sample("prefixed-endpoint");
  assert.ok(path.ticket && Number.isInteger(path.lastSeenSeq) && path.lastSeenSeq >= 0);
  assert.ok(path.httpPath.startsWith("/") && path.webSocketPath.startsWith("/"));
  const base = new URL(path.endpoint);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const resolve = (part) => new URL(part.replace(/^\/+/u, ""), base);
  assert.equal(resolve(path.httpPath).href, path.expectedHttpUrl);
  const socket = resolve(path.webSocketPath);
  socket.protocol = "wss:";
  socket.searchParams.set("ticket", path.ticket);
  socket.searchParams.set("lastSeenSeq", String(path.lastSeenSeq));
  assert.equal(socket.href, path.expectedWebSocketUrl);
  const parent = "src/shared/remote/";
  const clientSource = readdirSync(new URL(parent, root))
    .filter(
      (name) => name.startsWith("client") && name.endsWith(".ts") && name !== "client.test.ts",
    )
    .sort()
    .map((file) => read(parent + file))
    .join("\n");
  assert.ok(clientSource.includes('if (!base.pathname.endsWith("/"))'));
  assert.ok(clientSource.includes('path.replace(/^\\/+/, "")'));
  const { readRemoteImageRef, remoteImageRefPath } =
    await import("../../src/shared/remote/imageRef.ts");
  const { isRemoteOmittedField } = await import("../../src/shared/remote/omittedPayload.ts");
  const ref = readRemoteImageRef(sample("image-ref"));
  assert.ok(ref);
  assert.ok(
    remoteImageRefPath(ref).includes(
      "/api/threads/thread-fixture-001/items/item-fixture-image/image?",
    ),
  );
  assert.equal(isRemoteOmittedField(sample("omitted-field")), true);
});
