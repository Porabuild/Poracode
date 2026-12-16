import { fork, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal.testFixtures";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { DEVICE_WORKSPACE_AGENT_KEY_ENV } from "@/shared/deviceWorkspaceAgentProof";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_INPUT_FRAME_BYTES,
  EXECD_INPUT_MAX_BYTES,
  EXECD_SERVICE_PROTOCOL_VERSION,
  EXECD_SERVICE_HELPER_VERSION,
  encodeExecdBinaryPtyOutputFrame,
  execdRequestSchema,
  type ExecdAuthority,
  type ExecdServiceReply,
  type ExecdServiceRequest,
} from "@/shared/contracts/execd";
import { EXECD_CONTROL_VERSION } from "@/shared/execdControl";
import { ExecdExecutorService, type ExecdServiceDirective } from "./execdExecutorService";
import { ExecdWindowsPty } from "./execdWindowsPty";
import { managedPtyCustody, type ControlledPtyExecution } from "./managedPty";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn<typeof spawn>(),
}));

// Test-only IPC controls a real named-pipe peer and delays individual frames.
const fakeSource = String.raw`
const readline = require("node:readline");
const fs = require("node:fs"), path = require("node:path");
const net = require("node:net"), crypto = require("node:crypto");
const [serve, stateDir] = process.argv.slice(2);
const mode = JSON.parse(process.env.EXECD_FAKE_MODE);
const store = "0c28fabb-582a-47cb-b440-2a7b27c5ac2e";
const bootId = "3b241101-e2bb-4255-8caf-4136c566a962";
const capabilities = ["windows-conpty-v2","executor-inventory-v2","epoch-barrier-v1","named-job-custody-v1",
  "named-pipe-custody-v1","mutual-hmac-v1","lease-renewal-v1","execution-readoption-v1","stream-writeback-v1"];
let highest = mode.highest || 0, owner = mode.owner || null, witness = mode.witness || 0;
let offered, active, last, items=[], provision, root, instance, socket, server, incarnation=0;
const executions=new Map();
const base = () => ({v:${EXECD_SERVICE_PROTOCOL_VERSION},rootId:root});
const boot = () => ({pid:process.pid,creationTicks:"132741234567890001",bootId,
  highestAcceptedEpoch:highest,highestAdmittedOperationSeq:witness,capabilities:mode.capabilities || capabilities});
const send = (value, done) => socket?.write(JSON.stringify({...base(),...value}) + "\n", done);
const bootstrap = (value, done) => process.stdout.write(JSON.stringify({...base(),...value}) + "\n", done);
const ready = () => bootstrap({type:"service-ready",executorVersion:mode.version || "${EXECD_SERVICE_HELPER_VERSION}",protocolVersion:${EXECD_SERVICE_PROTOCOL_VERSION},
  platform:"win32",arch:process.arch,executorInstanceId:instance,executorStoreId:store,...boot(),
  ...(mode.foreignReady ? {rootId:crypto.randomUUID()} : {})});
const identity = (f) => ({operationId:f.operationId,operationSeq:f.operationSeq,
  executionGenerationId:f.executionGenerationId,leaseId:f.leaseId,streamGenerationId:f.streamGenerationId});
const started = () => send({...identity(last),type:"started",pid:process.pid+1,
  creationTicks:"132741234567890123",cols:last.cols,rows:last.rows,outputByteCursor:0});
const retired = (execution = last) => send({...identity(execution),type:"retired"});
process.on("message", (msg) => {
  if (msg.op === "ready") ready();
  if (msg.op === "reply") {
    const execution=executions.get(msg.frame.executionGenerationId) || last;
    send({...identity(execution),...msg.frame});
  }
  if (msg.op === "raw") (socket || process.stdout).write(msg.value + "\n");
  if (msg.op === "started") started();
  if (msg.op === "retire") retired();
  if (msg.op === "binary") socket.write(Buffer.from(msg.bytes, "base64"));
  if (msg.op === "orphan-output") {
    executions.get(msg.executionGenerationId).retained=Buffer.from(msg.data,"utf8");
    if (process.send) process.send({orphanStored:true});
  }
  if (msg.op === "exit") process.exit(msg.code || 0);
});
function connection(client) {
  client.on("close", () => {
    if (socket!==client) return;
    active=null;
    for (const row of items) if (row.state==="running") { row.state="orphaned"; row.remainingLeaseMs=30000; }
  });
  const challenge=JSON.stringify({type:"server-challenge",executorInstanceId:instance,executorStoreId:store,
    executorVersion:mode.version || "${EXECD_SERVICE_HELPER_VERSION}",pipeEndpoint:provision.pipeEndpoint,protocolVersion:${EXECD_SERVICE_PROTOCOL_VERSION},
    serverNonce:crypto.randomBytes(24).toString("hex"),...boot()});
  client.write(challenge+"\n");
  let authenticated=false;
  readline.createInterface({input:client}).on("line", (line) => {
    const f=JSON.parse(line);
    if (!authenticated) {
      const transcript=Buffer.concat(["execd-v3",challenge,provision.pipeEndpoint,root,String(f.rootEpoch),
        f.authorityInstanceId,String(f.incarnation),f.clientNonce].flatMap(x=>[Buffer.from(x),Buffer.from([0])]));
      const key=Buffer.from(provision.controlKey,"hex");
      const proof=crypto.createHmac("sha256",key).update(transcript).digest("hex");
      if (f.type!=="connect" || f.protocolVersion!==${EXECD_SERVICE_PROTOCOL_VERSION} || !/^[0-9a-f]{48}$/.test(f.clientNonce) ||
        f.clientProof!==proof || f.rootId!==root || f.executorInstanceId!==instance ||
        f.rootEpoch<highest || (f.rootEpoch===highest && owner && f.authorityInstanceId!==owner) || f.incarnation<=incarnation) {
        client.end(JSON.stringify({type:"connect-reject",reason:"authentication",detail:"Connection rejected"})+"\n"); return;
      }
      if (socket && socket!==client && !socket.destroyed) {
        for (const row of items) if (row.state==="running") { row.state="orphaned"; row.remainingLeaseMs=30000; }
        socket.destroy();
      }
      socket=client;
      authenticated=true; offered=f; active=null; incarnation=f.incarnation;
      socket.write(JSON.stringify({type:"connect-accept",serverProof:mode.badProof ? "0".repeat(64) : crypto.createHmac("sha256",key).update(transcript).update(Buffer.from([1])).digest("hex")})+"\n");
      return send({type:"barrier",rootEpoch:f.rootEpoch,authorityInstanceId:f.authorityInstanceId,
        executorStoreId:store,highestAcceptedEpoch:highest,highestAdmittedOperationSeq:witness,items});
    }
    if (socket!==client) return;
    if (process.send) process.send({frame:f});
    if (f.type === "open") {
    if (!offered || f.rootEpoch !== offered.rootEpoch || f.authorityInstanceId !== offered.authorityInstanceId)
      return process.exit(2);
    highest=f.rootEpoch; owner=f.authorityInstanceId; incarnation=offered.incarnation; active=f;
    return send({type:"opened",rootEpoch:highest,authorityInstanceId:owner});
  }
  if (f.type === "inventory") return send({type:"inventory",rootEpoch:f.rootEpoch,
    authorityInstanceId:f.authorityInstanceId,executorStoreId:store,highestAcceptedEpoch:highest,
    highestAdmittedOperationSeq:witness,items});
  if (f.type === "start") {
    if (!active || f.operationSeq <= witness) return process.exit(3);
    last=f; executions.set(f.executionGenerationId, f);
    if (mode.noAdmission) {
      witness=f.operationSeq;
      items.push({operationId:f.operationId,operationSeq:f.operationSeq,executionGenerationId:f.executionGenerationId,
        leaseId:f.leaseId,scopeKey:f.scopeKey,state:"not-admitted",pid:null,creationTicks:null,
        jobName:"Local\\poracode-execd-"+root+"-"+f.executionGenerationId,remainingLeaseMs:null,
        exitCode:null,finalFromByte:null,finalToByte:null,proof:null});
      if (!mode.holdNoAdmission) send({...identity(f),type:"error",code:"launch",detail:"terminal launch not admitted"});
      return;
    }
    witness=f.operationSeq;
    items.push({operationId:f.operationId,operationSeq:f.operationSeq,executionGenerationId:f.executionGenerationId,
      leaseId:f.leaseId,scopeKey:f.scopeKey,state:"running",pid:process.pid+1,
      creationTicks:"132741234567890123",jobName:"Local\\poracode-execd-"+root+"-"+f.executionGenerationId,
      remainingLeaseMs:null,exitCode:null,finalFromByte:null,finalToByte:null,proof:null});
    if (mode.autoStart) started();
  }
  if (f.type === "renew") {
    const execution=executions.get(f.executionGenerationId);
    if (execution && execution.leaseId===f.leaseId && execution.streamGenerationId===f.streamGenerationId)
      return send({...identity(f),type:"renewed",remainingLeaseMs:30000});
    return;
  }
  if (f.type === "input") {
    const execution=executions.get(f.executionGenerationId);
    if (execution && execution.leaseId===f.leaseId && execution.streamGenerationId===f.streamGenerationId &&
      f.inputSeq>(execution.highestInputSeq || 0))
      execution.highestInputSeq=f.inputSeq;
    return;
  }
  if (f.type === "readopt") {
    const row=items.find(item=>item.executionGenerationId===f.executionGenerationId);
    if (!active || !row || row.state!=="orphaned" || row.leaseId!==f.leaseId ||
      row.pid!==f.pid || row.creationTicks!==f.creationTicks || f.incarnation!==incarnation ||
      f.executorInstanceId!==instance || f.executorStoreId!==store || f.rootId!==root ||
      f.rootEpoch!==active.rootEpoch || f.authorityInstanceId!==active.authorityInstanceId ||
      f.operationSeq<=witness) return;
    if (mode.rejectReadopt) return send({...identity(f),type:"error",code:"control",detail:"request rejected"});
    const execution=executions.get(f.executionGenerationId);
    row.leaseId=f.newLeaseId; row.state="running"; row.remainingLeaseMs=null; witness=f.operationSeq;
    execution.leaseId=f.newLeaseId;
    const retained=execution.retained || Buffer.alloc(0);
    const highWater=f.committedHighWaterByte || 0;
    const preserved=highWater>=0 && f.preservedStreamGenerationId===execution.streamGenerationId;
    const chosenGeneration=preserved ? f.preservedStreamGenerationId : f.streamGenerationId;
    execution.streamGenerationId=chosenGeneration;
    const replayFrom=Math.min(Math.max(highWater,0),retained.length);
    send({...identity(f),leaseId:f.newLeaseId,streamGenerationId:chosenGeneration,type:"readopted",
      retainedFromByte:0,retainedToByte:retained.length,disconnectByte:0,replayFromByte:replayFrom,
      continuity:preserved?"preserved":"replaced",highestInputSeq:execution.highestInputSeq || 0,
      cols:execution.cols,rows:execution.rows});
    for (let offset=replayFrom; offset<retained.length; offset+=48*1024) {
      const end=Math.min(offset+48*1024,retained.length);
      send({...identity(execution),streamGenerationId:chosenGeneration,type:"output",fromByte:offset,toByte:end,
        data:retained.subarray(offset,end).toString("base64")});
    }
    return;
  }
  if (f.type === "close" && mode.autoRetire) {
    const row=items.find(item=>item.executionGenerationId===f.executionGenerationId);
    if (row) row.state="retiring";
    retired(f);
  }
  if (f.type === "shutdown") {
    if (mode.shutdownWithoutAck) return process.exit(0);
    send({type:"shutdown-complete"}, () => {
      if (!mode.shutdownWait) process.exit(mode.shutdownCode || 0);
    });
  }
  });
}
if (serve !== "--serve" || !stateDir) process.exit(4);
readline.createInterface({input:process.stdin}).once("line", (line) => {
provision=JSON.parse(line); root=provision.rootId; instance=provision.executorInstanceId;
const storeMode=provision.storeMode;
if (provision.protocolVersion!==${EXECD_SERVICE_PROTOCOL_VERSION} || !["create","open"].includes(storeMode) ||
  provision.pipeEndpoint!=="\\\\.\\pipe\\poracode-execd-"+root+"-"+instance) process.exit(4);
const storePath = path.join(stateDir,"custody.sqlite3");
if (storeMode === "create") { fs.mkdirSync(stateDir,{recursive:true}); fs.writeFileSync(storePath,"fake-store",{flag:"wx"}); }
else if (!fs.existsSync(storePath) || fs.readFileSync(storePath,"utf8") !== "fake-store") process.exit(5);
if (mode.sendBusy) {
  if (mode.removeStoreOnBusy) fs.unlinkSync(storePath);
  bootstrap({type:"error",code:"control",detail:"executor store busy",
    ...(mode.foreignBusy ? {rootId:crypto.randomUUID()} : {})}, () => {
    if (mode.busyTail) process.stdout.write("invalid\n", () => process.exit(1));
    else process.exit(1);
  });
} else if (mode.unavailable) {
  bootstrap({type:"error",code:"control",detail:"executor store unavailable"}, () => process.exit(1));
} else {
  server=net.createServer(connection);
  server.listen(provision.pipeEndpoint, () => { if (mode.sendReady) ready(); if (process.send) process.send({initialized:true}); });
}
});
`;

let tempRoot = "";
let fakePath = "";
let crashFixture = "";
let realSpawn: typeof spawn;
const children: ChildProcessWithoutNullStreams[] = [];
const crashedExecutors = new Map<number, string>();
let fixtureNumber = 0;

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true });
  tempRoot = mkdtempSync(join(realpathSync.native("tmp"), "execd-service-test-"));
  fakePath = join(tempRoot, "fake-execd.cjs");
  writeFileSync(fakePath, fakeSource);
  realSpawn = (await vi.importActual<typeof import("node:child_process")>("node:child_process"))
    .spawn;
  if (realExecutor) {
    crashFixture = join(tempRoot, "supervisor-crash-fixture.mjs");
    const resolveWorkspace = createRequire(resolve("package.json"));
    await build({
      entryPoints: [resolve("src/supervisor/pty/execdWindowsPty.crashFixture.ts")],
      outfile: crashFixture,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      alias: { "@": resolve("src") },
      plugins: [
        {
          name: "bundle-workspace-usage",
          setup(builder) {
            builder.onResolve({ filter: /^@poracode\/agents-usage(\/.*)?$/ }, (args) => ({
              path: resolveWorkspace.resolve(args.path),
            }));
          },
        },
      ],
    });
  }
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    child.kill();
    await closed;
  }
  for (const [pid, creationTicks] of crashedExecutors)
    await terminateFixtureExecutor(pid, creationTicks);
  crashedExecutors.clear();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

interface Mode {
  autoStart?: boolean;
  autoRetire?: boolean;
  sendReady?: boolean;
  version?: string;
  highest?: number;
  owner?: string;
  witness?: number;
  shutdownWithoutAck?: boolean;
  shutdownWait?: boolean;
  shutdownCode?: number;
  capabilities?: string[];
  foreignReady?: boolean;
  busyAttempts?: number;
  busyTail?: boolean;
  foreignBusy?: boolean;
  unavailable?: boolean;
  removeStoreOnBusy?: boolean;
  noAdmission?: boolean;
  holdNoAdmission?: boolean;
  badProof?: boolean;
  rejectReadopt?: boolean;
}
class FixtureExecutorService extends ExecdExecutorService {
  private readonly instanceId = randomUUID();
  private readonly key = randomBytes(32).toString("hex");
  override prepare(selected: ExecdAuthority, storeMode: "create" | "open") {
    return super.prepare(selected, storeMode, {
      provisioning: {
        rootId: selected.rootId,
        executorInstanceId: this.instanceId,
        pipeEndpoint: `\\\\.\\pipe\\poracode-execd-${selected.rootId}-${this.instanceId}`,
        controlKey: this.key,
        protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
        storeMode,
      },
      incarnation: 1,
      reconnect: false,
    });
  }
}
function serviceFixture(
  mode: Mode = {},
  directory = join(tempRoot, `store-${++fixtureNumber}`),
  onLost?: () => void,
) {
  const frames: Array<Record<string, unknown>> = [];
  let child: ChildProcessWithoutNullStreams | undefined;
  let attempts = 0;
  if (mode.highest && !existsSync(join(directory, "custody.sqlite3"))) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "custody.sqlite3"), "fake-store");
  }
  vi.stubEnv("PORACODE_EXECD_STATE_DIR", directory);
  vi.mocked(spawn).mockImplementation((path, args, options) => {
    expect(path).toBe(process.execPath);
    const spawnOptions = options as Parameters<typeof realSpawn>[2];
    child = realSpawn(process.execPath, [fakePath, ...(args as string[])], {
      ...spawnOptions,
      env: {
        ...spawnOptions?.env,
        EXECD_FAKE_MODE: JSON.stringify({
          autoStart: true,
          autoRetire: true,
          sendReady: true,
          ...mode,
          sendBusy: ++attempts <= (mode.busyAttempts ?? 0),
        }),
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    child.on("message", (value: { frame?: Record<string, unknown> }) => {
      if (value.frame) frames.push(value.frame);
    });
    return child as ReturnType<typeof spawn>;
  });
  const service = new FixtureExecutorService(() => process.execPath, onLost);
  return {
    service,
    frames,
    directory,
    get child() {
      if (!child) throw new Error("Service child unavailable");
      return child;
    },
    get control() {
      return (service as unknown as { socket: import("node:net").Socket }).socket;
    },
    send(value: object) {
      if (!child?.connected) throw new Error("Service test peer disconnected");
      child.send!(value);
    },
  };
}
function identity(seq = 1): ControlledPtyExecution {
  const operationId = randomUUID();
  return {
    operationId,
    executionGenerationId: operationId,
    operationSeq: seq,
    leaseId: randomUUID(),
    scopeKey: `thread-${seq}`,
  };
}
const authority = (): ExecdAuthority => ({
  rootId: randomUUID(),
  rootEpoch: 1,
  authorityInstanceId: randomUUID(),
});
async function opened(mode: Mode = {}, selected = authority()) {
  const f = serviceFixture(mode);
  const ready = await f.service.prepare(selected, mode.highest ? "open" : "create");
  if (!ready) throw new Error("Service unavailable");
  const barrier = await f.service.offer(selected);
  await f.service.open(selected);
  return { ...f, ready, barrier, authority: selected };
}
function launch(f: Awaited<ReturnType<typeof opened>>, seq = 1): ExecdWindowsPty {
  return f.service.openPty(
    "fixture.exe",
    ["arg"],
    {
      cols: 80,
      rows: 24,
      cwd: tempRoot,
      env: {
        SELECTED_PROVIDER_SECRET: "fixture-value",
        [DEVICE_WORKSPACE_AGENT_KEY_ENV]: "secret",
      },
      flowControlPause: "PAUSE_Ж",
      flowControlResume: "RESUME_Ж",
    },
    identity(seq),
  );
}
async function waitForFrame(
  f: { frames: Array<Record<string, unknown>> },
  type: string,
  count = 1,
) {
  await vi.waitFor(() =>
    expect(f.frames.filter((frame) => frame.type === type)).toHaveLength(count),
  );
}

it("authenticates one service, then multiplexes independent executions and shuts down", async () => {
  const f = await opened();
  expect(f.ready.executorVersion).toBe(EXECD_SERVICE_HELPER_VERSION);
  expect(f.barrier.highestAdmittedOperationSeq).toBe(0);
  expect((await f.service.inventory(f.authority)).highestAcceptedEpoch).toBe(f.authority.rootEpoch);
  const first = launch(f, 1),
    second = launch(f, 2);
  const firstOutput: string[] = [],
    secondOutput: string[] = [];
  first.onData((data) => firstOutput.push(data));
  second.onData((data) => secondOutput.push(data));
  await Promise.all([first.ready, second.ready]);
  await waitForFrame(f, "start", 2);
  const start = f.frames.filter((frame) => frame.type === "start")[0]!;
  f.send({
    op: "reply",
    frame: {
      type: "output",
      operationId: start.operationId,
      operationSeq: start.operationSeq,
      executionGenerationId: start.executionGenerationId,
      leaseId: start.leaseId,
      fromByte: 0,
      toByte: 1,
      data: "QQ==",
    },
  });
  await vi.waitFor(() => expect(firstOutput).toEqual(["A"]));
  expect(secondOutput).toEqual([]);
  expect(spawn).toHaveBeenCalledOnce();
  expect(managedPtyCustody(first)).toBe(first);
  expect(first.executorAdmission.evidence()).toMatchObject({
    pid: f.child.pid! + 1,
    creationTicks: "132741234567890123",
  });
  await first.close();
  await second.close();
  await f.service.shutdown();
});

it("rejects an incorrect server proof before opening authority", async () => {
  const f = serviceFixture({ badProof: true });
  const selected = authority();
  await f.service.prepare(selected, "create");
  await expect(f.service.offer(selected)).rejects.toThrow("authentication failed");
  expect(f.frames).toEqual([]);
});

it("notifies the supervisor once when an open control pipe disconnects", async () => {
  const onLost = vi.fn<() => void>();
  const f = serviceFixture({}, undefined, onLost);
  const selected = authority();
  await f.service.prepare(selected, "create");
  await f.service.offer(selected);
  await f.service.open(selected);
  f.control.destroy();
  await vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce());
});

it("rejects a reused incarnation without fencing the active connection", async () => {
  const f = await opened();
  const pty = launch(f);
  await pty.ready;
  const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
  const stale = new ExecdExecutorService(() => process.execPath);
  await stale.prepare(f.authority, "open", {
    ...directive,
    reconnect: true,
    provisioning: { ...directive.provisioning, storeMode: "open" },
    expected: {
      executorStoreId: f.ready.executorStoreId,
      pid: f.ready.pid,
      creationTicks: f.ready.creationTicks,
      bootId: f.ready.bootId,
    },
  });
  await expect(stale.offer(f.authority)).rejects.toThrow(
    "Executor service protocol or identity differs",
  );
  pty.write("still active");
  await waitForFrame(f, "input");
  await pty.close();
  await f.service.shutdown();
});

it("rejects a reconnect whose process creation evidence changed", async () => {
  const f = await opened();
  const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
  const next = new ExecdExecutorService(() => process.execPath);
  await expect(
    next.prepare(f.authority, "open", {
      ...directive,
      incarnation: 2,
      reconnect: true,
      provisioning: { ...directive.provisioning, storeMode: "open" },
      expected: {
        executorStoreId: f.ready.executorStoreId,
        pid: f.ready.pid,
        creationTicks: "1",
        bootId: f.ready.bootId,
      },
    }),
  ).rejects.toThrow("reconnection failed");
  await f.service.shutdown();
});

it("rejects a reconnect with the wrong control key without replacing the active client", async () => {
  const f = await opened();
  const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
  const next = new ExecdExecutorService(() => process.execPath);
  await next.prepare(f.authority, "open", {
    ...directive,
    incarnation: 2,
    reconnect: true,
    provisioning: { ...directive.provisioning, storeMode: "open", controlKey: "0".repeat(64) },
    expected: {
      executorStoreId: f.ready.executorStoreId,
      pid: f.ready.pid,
      creationTicks: f.ready.creationTicks,
      bootId: f.ready.bootId,
    },
  });
  await expect(next.offer(f.authority)).rejects.toThrow(
    "Executor service protocol or identity differs",
  );
  await f.service.shutdown();
});

it("fences an incarnation as soon as its connection is authenticated", async () => {
  const f = await opened();
  const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
  const reconnect = {
    ...directive,
    incarnation: 2,
    reconnect: true,
    provisioning: { ...directive.provisioning, storeMode: "open" as const },
    expected: {
      executorStoreId: f.ready.executorStoreId,
      pid: f.ready.pid,
      creationTicks: f.ready.creationTicks,
      bootId: f.ready.bootId,
    },
  };
  const first = new ExecdExecutorService(() => process.execPath);
  await first.prepare(f.authority, "open", reconnect);
  await first.offer(f.authority);
  const duplicate = new ExecdExecutorService(() => process.execPath);
  await duplicate.prepare(f.authority, "open", reconnect);
  await expect(duplicate.offer(f.authority)).rejects.toThrow(
    "Executor service protocol or identity differs",
  );
  await expect(first.open(f.authority)).resolves.toMatchObject({ type: "opened" });
  await first.shutdown();
});

it("renews each live execution with its current lease and stream", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await opened();
  const pty = launch(f);
  await pty.ready;
  await waitForFrame(f, "start");
  const start = f.frames.find((frame) => frame.type === "start")!;
  vi.advanceTimersByTime(5_000);
  await waitForFrame(f, "renew");
  expect(f.frames.find((frame) => frame.type === "renew")).toMatchObject({
    executionGenerationId: start.executionGenerationId,
    leaseId: start.leaseId,
    streamGenerationId: start.streamGenerationId,
  });
  vi.useRealTimers();
  await pty.close();
  await f.service.shutdown();
});

it.each(["legacy", "binary"] as const)(
  "reconnects an orphan with a new incarnation and lease and continues input sequences (%s)",
  async (framing) => {
    const f = await opened();
    const original = launch(f);
    await original.ready;
    original.write("before disconnect");
    await waitForFrame(f, "input");
    const oldStart = f.frames.find((frame) => frame.type === "start")!;
    const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
    const closed = once(f.control, "close");
    f.control.destroy();
    await closed;
    const stored = new Promise<void>((finish) => {
      f.child.on("message", (value: { orphanStored?: boolean }) => {
        if (value.orphanStored) finish();
      });
    });
    const retainedData = framing === "legacy" ? "x".repeat(4 * 1024 * 1024) : "recovered";
    f.send({
      op: "orphan-output",
      executionGenerationId: oldStart.executionGenerationId,
      data: framing === "legacy" ? retainedData : "",
    });
    await stored;
    const next = new ExecdExecutorService(() => process.execPath);
    const reconnect = {
      ...directive,
      incarnation: directive.incarnation + 1,
      reconnect: true,
      expected: {
        executorStoreId: f.ready.executorStoreId,
        pid: f.ready.pid,
        creationTicks: f.ready.creationTicks,
        bootId: f.ready.bootId,
      },
    };
    await next.prepare(f.authority, "open", {
      ...reconnect,
      provisioning: { ...reconnect.provisioning, storeMode: "open" },
    });
    const barrier = await next.offer(f.authority);
    const row = barrier.items.find(
      (item) => item.executionGenerationId === oldStart.executionGenerationId,
    )!;
    expect(row).toMatchObject({ state: "orphaned", remainingLeaseMs: 30000 });
    await next.open(f.authority);
    const request: Extract<ExecdServiceRequest, { type: "readopt" }> = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      type: "readopt",
      ...f.authority,
      executorInstanceId: f.ready.executorInstanceId,
      executorStoreId: f.ready.executorStoreId,
      operationId: randomUUID(),
      operationSeq: 2,
      executionGenerationId: row.executionGenerationId,
      leaseId: row.leaseId,
      newLeaseId: randomUUID(),
      streamGenerationId: randomUUID(),
      committedHighWaterByte: 0,
      preservedStreamGenerationId:
        framing === "binary" ? String(oldStart.streamGenerationId) : randomUUID(),
      pid: row.pid!,
      creationTicks: row.creationTicks!,
      incarnation: reconnect.incarnation,
    };
    const result = await next.readopt(request);
    expect(result.continuity).toBe(framing === "binary" ? "preserved" : "replaced");
    if (framing === "binary") {
      const bytes = encodeExecdBinaryPtyOutputFrame(
        row.executionGenerationId,
        0,
        retainedData.length,
        Buffer.from(retainedData),
      );
      f.send({ op: "binary", bytes: bytes.toString("base64") });
    }
    expect(result).toMatchObject({ leaseId: request.newLeaseId, highestInputSeq: 1 });
    type ReplayBuffer = { bytes: number; frames: unknown[] };
    const pending = (next as unknown as { pendingAdoptions: Map<string, ReplayBuffer> })
      .pendingAdoptions;
    await vi.waitFor(
      () => {
        const adoption = pending.get(row.executionGenerationId);
        expect(adoption?.bytes).toBeGreaterThan(framing === "legacy" ? 5 * 1024 * 1024 : 0);
        expect(adoption?.frames.at(-1)).toMatchObject({
          ...(framing === "legacy" ? { type: "output" } : { kind: "pty-output" }),
          toByte: Buffer.byteLength(retainedData),
        });
      },
      { timeout: 5_000 },
    );
    const recovered = next.adoption(row.executionGenerationId);
    const pty = next.attachPty(
      "fixture.exe",
      { cwd: tempRoot, env: {} },
      recovered.execution,
      result,
      row.pid!,
      row.creationTicks!,
    );
    const replay: string[] = [];
    pty.onData((data) => replay.push(data));
    next.releaseAdoption(row.executionGenerationId);
    expect(replay.join("")).toBe(retainedData);
    pty.write("after disconnect");
    await waitForFrame(f, "input", 2);
    expect(f.frames.filter((frame) => frame.type === "input").at(-1)).toMatchObject({
      inputSeq: 2,
      leaseId: request.newLeaseId,
      streamGenerationId: result.streamGenerationId,
    });
    await pty.close();
    await next.shutdown();
  },
);

it("keeps other executions live when a re-adoption is rejected", async () => {
  const f = await opened({ rejectReadopt: true });
  const original = launch(f);
  await original.ready;
  const directive = (f.service as unknown as { directive: ExecdServiceDirective }).directive;
  const closed = once(f.control, "close");
  f.control.destroy();
  await closed;
  const next = new ExecdExecutorService(() => process.execPath);
  await next.prepare(f.authority, "open", {
    ...directive,
    incarnation: 2,
    reconnect: true,
    provisioning: { ...directive.provisioning, storeMode: "open" },
    expected: {
      executorStoreId: f.ready.executorStoreId,
      pid: f.ready.pid,
      creationTicks: f.ready.creationTicks,
      bootId: f.ready.bootId,
    },
  });
  const barrier = await next.offer(f.authority);
  const orphan = barrier.items[0]!;
  await next.open(f.authority);
  const unrelated = next.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity(2));
  await unrelated.ready;
  await expect(
    next.readopt({
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      type: "readopt",
      ...f.authority,
      executorInstanceId: f.ready.executorInstanceId,
      executorStoreId: f.ready.executorStoreId,
      operationId: randomUUID(),
      operationSeq: 3,
      executionGenerationId: orphan.executionGenerationId,
      leaseId: orphan.leaseId,
      newLeaseId: randomUUID(),
      streamGenerationId: randomUUID(),
      committedHighWaterByte: 0,
      preservedStreamGenerationId: randomUUID(),
      pid: orphan.pid!,
      creationTicks: orphan.creationTicks!,
      incarnation: 2,
    }),
  ).rejects.toThrow("Executor re-adoption was rejected.");
  expect((next as unknown as { failure?: Error }).failure).toBeUndefined();
  unrelated.write("still live");
  await waitForFrame(f, "input");
  await unrelated.close();
  await next.shutdown();
});

it("accepts the same epoch with the same authority and refuses a different authority", async () => {
  const chosen = authority();
  const same = await opened(
    { highest: chosen.rootEpoch, owner: chosen.authorityInstanceId },
    chosen,
  );
  expect(same.barrier.highestAcceptedEpoch).toBe(chosen.rootEpoch);
  await same.service.shutdown();
  const other = serviceFixture({ highest: chosen.rootEpoch, owner: randomUUID() });
  await other.service.prepare(chosen, "open");
  await expect(other.service.offer(chosen)).rejects.toThrow(/Executor service/u);
});

it("refuses helper 0.1.0 at ready before any execution effect", async () => {
  const f = serviceFixture({ version: "0.1.0" });
  await expect(f.service.prepare(authority(), "create")).rejects.toThrow(/protocol|identity/u);
  expect(f.frames).toEqual([]);
});

it.each([
  [
    "extra",
    [
      "windows-conpty-v2",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "named-job-custody-v1",
      "extra",
    ],
  ],
  [
    "reordered",
    ["executor-inventory-v2", "windows-conpty-v2", "epoch-barrier-v1", "named-job-custody-v1"],
  ],
  [
    "duplicate",
    [
      "windows-conpty-v2",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "named-job-custody-v1",
      "windows-conpty-v2",
    ],
  ],
])("rejects %s ready capabilities without retrying", async (_label, capabilities) => {
  const f = serviceFixture({ capabilities });
  const selected = authority();
  await expect(f.service.prepare(selected, "create")).rejects.toThrow(/protocol|identity/u);
  await expect(f.service.prepare(selected, "create")).rejects.toThrow(/protocol|identity/u);
  expect(spawn).toHaveBeenCalledOnce();
  expect(f.frames).toEqual([]);
});

it("admits the v4 ready capabilities", async () => {
  const f = await opened({
    capabilities: [
      "windows-conpty-v2",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "named-job-custody-v1",
      "named-pipe-custody-v1",
      "mutual-hmac-v1",
      "lease-renewal-v1",
      "execution-readoption-v1",
      "stream-writeback-v1",
    ],
  });
  expect(f.ready.capabilities).toHaveLength(9);
  await f.service.shutdown();
});

it("allows ready after the former five-second deadline", async () => {
  vi.useFakeTimers();
  const f = serviceFixture({ sendReady: false });
  const selected = authority();
  const pending = f.service.prepare(selected, "create");
  const initialized = new Promise<void>((finish) => {
    f.child.on("message", (value: { initialized?: boolean }) => {
      if (value.initialized) finish();
    });
  });
  await initialized;
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.advanceTimersByTimeAsync(7_500);
  expect(settled).toBe(false);
  f.send({ op: "ready" });
  await expect(pending).resolves.toMatchObject({ type: "service-ready" });
  vi.useRealTimers();
  await f.service.offer(selected);
  await f.service.shutdown();
});

it("does not offer an authority before the ready handshake", async () => {
  const f = serviceFixture({ sendReady: false });
  const selected = authority();
  const pending = f.service.prepare(selected, "create");
  const initialized = new Promise<void>((finish) => {
    f.child.on("message", (value: { initialized?: boolean }) => {
      if (value.initialized) finish();
    });
  });
  await expect(f.service.offer(selected)).rejects.toThrow("unavailable");
  expect(f.frames).toEqual([]);
  await initialized;
  f.send({ op: "ready" });
  await pending;
  await f.service.offer(selected);
  await f.service.shutdown();
});

it("fails a silent startup at the bounded ready deadline without retrying", async () => {
  vi.useFakeTimers();
  const f = serviceFixture({ sendReady: false });
  const selected = authority();
  const pending = f.service.prepare(selected, "create");
  const result = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toEqual(
    expect.objectContaining({ message: "Executor service ready timed out." }),
  );
  expect(spawn).toHaveBeenCalledOnce();
  expect(f.frames).toEqual([]);
  vi.useRealTimers();
});

it("retries a confirmed busy open once with a fresh child", async () => {
  const f = serviceFixture({ busyAttempts: 1 });
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
  const selected = authority();
  const ready = await f.service.prepare(selected, "open");
  expect(ready?.type).toBe("service-ready");
  expect(spawn).toHaveBeenCalledTimes(2);
  const calls = vi.mocked(spawn).mock.calls;
  expect(calls.map((call) => call[1])).toEqual([
    ["--serve", f.directory],
    ["--serve", f.directory],
  ]);
  expect(f.frames).toEqual([]);
  await f.service.offer(selected);
  await f.service.open(selected);
  await f.service.shutdown();
});

it("fails closed after the bounded busy retry", async () => {
  const f = serviceFixture({ busyAttempts: 2 });
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
  const selected = authority();
  await expect(f.service.prepare(selected, "open")).rejects.toThrow("store remained busy");
  await expect(f.service.prepare(selected, "open")).rejects.toThrow("store remained busy");
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(f.frames).toEqual([]);
  expect(() =>
    f.service.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity()),
  ).toThrow("authority");
});

it("does not recreate a witnessed store removed during a busy attempt", async () => {
  const f = serviceFixture({ busyAttempts: 1, removeStoreOnBusy: true });
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
  await expect(f.service.prepare(authority(), "open")).rejects.toThrow("store is missing");
  expect(spawn).toHaveBeenCalledOnce();
  expect(existsSync(join(f.directory, "custody.sqlite3"))).toBe(false);
});

it("does not retry a busy response while creating a store", async () => {
  const f = serviceFixture({ busyAttempts: 1 });
  await expect(f.service.prepare(authority(), "create")).rejects.toThrow("store remained busy");
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not retry a busy response followed by invalid protocol", async () => {
  const f = serviceFixture({ busyAttempts: 1, busyTail: true });
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
  await expect(f.service.prepare(authority(), "open")).rejects.toThrow(/protocol|identity/u);
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not retry a foreign service identity", async () => {
  const f = serviceFixture({ foreignReady: true });
  await expect(f.service.prepare(authority(), "create")).rejects.toThrow(/protocol|identity/u);
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not retry a foreign busy identity or an unclassified store error", async () => {
  for (const mode of [{ busyAttempts: 1, foreignBusy: true }, { unavailable: true }]) {
    const f = serviceFixture(mode);
    mkdirSync(f.directory, { recursive: true });
    writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
    await expect(f.service.prepare(authority(), "open")).rejects.toThrow(/protocol|identity/u);
  }
  expect(spawn).toHaveBeenCalledTimes(2);
});

it.each(["ready", "offer", "admission"])(
  "does not restart after a protocol failure following %s",
  async (stage) => {
    const f = serviceFixture();
    const selected = authority();
    await f.service.prepare(selected, "create");
    if (stage !== "ready") await f.service.offer(selected);
    let pty: ExecdWindowsPty | undefined;
    if (stage === "admission") {
      await f.service.open(selected);
      pty = f.service.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity());
      await pty.ready;
    }
    f.send({ op: "raw", value: "invalid" });
    await vi.waitFor(() =>
      expect((f.service as unknown as { failure?: Error }).failure).toBeDefined(),
    );
    await expect(f.service.offer(selected)).rejects.toThrow("unavailable");
    const retirement = pty
      ? await pty.close().then(
          () => "retired",
          () => "unconfirmed",
        )
      : "not-admitted";
    expect(retirement).toBe(stage === "admission" ? "unconfirmed" : "not-admitted");
    expect(pty?.exitConfirmed ?? false).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
  },
);

it("reopens a store after the first service dies before its ready reply", async () => {
  const selected = authority(),
    first = serviceFixture({ sendReady: false });
  const pending = first.service.prepare(selected, "create");
  await vi.waitFor(() => expect(existsSync(join(first.directory, "custody.sqlite3"))).toBe(true));
  first.send({ op: "exit", code: 9 });
  await expect(pending).rejects.toThrow(/Executor service/u);
  const retry = serviceFixture({}, first.directory);
  await retry.service.prepare(selected, "create");
  expect(vi.mocked(spawn).mock.calls.at(-1)![1]).toEqual(["--serve", first.directory]);
  await retry.service.offer(selected);
  await retry.service.open(selected);
  await retry.service.shutdown();
});

it("refuses a missing witnessed store without spawning or creating a replacement", () => {
  const f = serviceFixture();
  expect(() => f.service.prepare(authority(), "open")).toThrow(
    "Witnessed executor store is missing",
  );
  expect(spawn).not.toHaveBeenCalled();
  expect(existsSync(join(f.directory, "custody.sqlite3"))).toBe(false);
  expect(existsSync(f.directory)).toBe(false);
});

it("accepts a shutdown acknowledgement at the offered barrier", async () => {
  const f = serviceFixture();
  const selected = authority();
  await f.service.prepare(selected, "create");
  await f.service.offer(selected);
  await expect(f.service.shutdown()).resolves.toBeUndefined();
});

it("refuses shutdown when no authority was offered", async () => {
  const f = serviceFixture();
  await f.service.prepare(authority(), "create");
  await expect(f.service.shutdown()).rejects.toThrow("shutdown was not confirmed");
});

it.each([
  ["a nonzero exit", { shutdownCode: 9 }],
  ["an exit without an acknowledgement", { shutdownWithoutAck: true }],
])("refuses shutdown after %s", async (_label, mode) => {
  const f = await opened(mode);
  await expect(f.service.shutdown()).rejects.toThrow(
    /without confirmed retirement|shutdown was not confirmed/u,
  );
});

it("refuses shutdown when the exit status is missing after acknowledgement", async () => {
  const f = await opened({ shutdownWait: true });
  const stopping = f.service.shutdown();
  await vi.waitFor(() =>
    expect((f.service as unknown as { shutdownAcknowledged: boolean }).shutdownAcknowledged).toBe(
      true,
    ),
  );
  f.child.emit("close", null, null);
  await expect(stopping).rejects.toThrow("shutdown was not confirmed");
});

it("never overwrites an existing corrupt store when create was requested", async () => {
  const directory = join(tempRoot, `corrupt-${++fixtureNumber}`);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "custody.sqlite3");
  writeFileSync(path, "corrupt-store");
  const f = serviceFixture({}, directory);
  await expect(f.service.prepare(authority(), "create")).rejects.toThrow(/Executor service/u);
  expect(vi.mocked(spawn).mock.calls.at(-1)![1]).toEqual(["--serve", directory]);
  expect(readFileSync(path, "utf8")).toBe("corrupt-store");
});

it("requires an open authority and cancels same-turn admission without a start", async () => {
  const f = serviceFixture();
  expect(() =>
    f.service.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity()),
  ).toThrow("authority");
  const selected = authority();
  await f.service.prepare(selected, "create");
  await f.service.offer(selected);
  expect(() =>
    f.service.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity()),
  ).toThrow("authority");
  await f.service.open(selected);
  const pty = f.service.openPty("fixture.exe", [], { cwd: tempRoot, env: {} }, identity());
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
  await pty.close();
  await expect(pty.ready).rejects.toThrow("cancelled");
  expect(pty.exitConfirmed).toBe(true);
  expect(pty.executorAdmission.retirementOutcome()).toBe("not-attempted");
  expect(f.frames.some((frame) => frame.type === "start")).toBe(false);
  await f.service.shutdown();
});

it("reconciles resize and flow control before queued input, without leaking the host key", async () => {
  const f = await opened({ autoStart: false });
  const pty = launch(f);
  pty.write("first");
  await waitForFrame(f, "start");
  const start = f.frames.find((frame) => frame.type === "start")!;
  expect(start.env).toEqual({ SELECTED_PROVIDER_SECRET: "fixture-value" });
  const spawnOptions = vi.mocked(spawn).mock.calls[0]![2] as { env: Record<string, string> };
  expect(spawnOptions.env).not.toHaveProperty("SELECTED_PROVIDER_SECRET");
  const key = (f.service as unknown as { directive: ExecdServiceDirective }).directive.provisioning
    .controlKey;
  expect(JSON.stringify(vi.mocked(spawn).mock.calls[0]![1])).not.toContain(key);
  expect(JSON.stringify(spawnOptions.env)).not.toContain(key);
  pty.resize(111, 33);
  pty.handleFlowControl = true;
  pty.write("PAUSE_Ж");
  pty.write(Buffer.from("PAUSE_Ж"));
  f.send({ op: "started" });
  await pty.ready;
  await waitForFrame(f, "input", 2);
  expect(
    f.frames
      .filter((frame) => ["start", "resize", "pause", "input"].includes(frame.type as string))
      .map((frame) => frame.type),
  ).toEqual(["start", "resize", "pause", "input", "input"]);
  expect(f.frames.filter((frame) => frame.type === "input").map((frame) => frame.inputSeq)).toEqual(
    [1, 2],
  );
  pty.write("RESUME_Ж");
  await waitForFrame(f, "resume");
  await pty.close();
  await f.service.shutdown();
});

it("bounds input atomically and splits accepted data into sequenced frames", async () => {
  const f = await opened();
  const pty = launch(f);
  expect(() => pty.write(Buffer.alloc(EXECD_INPUT_MAX_BYTES + 1))).toThrow(
    "startup input queue is full",
  );
  const input = Buffer.alloc(100_000, 65);
  pty.write(input);
  await pty.ready;
  await waitForFrame(f, "input", 3);
  const frames = f.frames.filter((frame) => frame.type === "input");
  expect(frames.map((frame) => frame.inputSeq)).toEqual([1, 2, 3]);
  expect(Buffer.concat(frames.map((frame) => Buffer.from(frame.data as string, "base64")))).toEqual(
    input,
  );
  await pty.close();
  await f.service.shutdown();
});

it("bounds the number of input chunks while startup is pending", async () => {
  const f = await opened({ autoStart: false });
  const pty = launch(f);
  for (let index = 0; index < 4096; index++) pty.write("x");
  expect(() => pty.write("overflow")).toThrow("startup input queue is full");
  await waitForFrame(f, "start");
  await pty.close();
  expect(pty.exitConfirmed).toBe(true);
  await f.service.shutdown();
});

it("defers shared pipe saturation in order and lets unrelated executions continue", async () => {
  const f = await opened();
  const terminals = Array.from({ length: 18 }, (_, index) => launch(f, index + 1));
  await Promise.all(terminals.map((terminal) => terminal.ready));
  await waitForFrame(f, "start", 18);

  const write = f.control.write.bind(f.control);
  const held: Array<() => void> = [];
  let hold = true;
  vi.spyOn(f.control, "write").mockImplementation(((
    data: string,
    callback: (error?: Error | null) => void,
  ) =>
    write(data, (error) => {
      if (hold) held.push(() => callback(error));
      else callback(error);
    })) as typeof f.control.write);

  const input = Buffer.alloc(EXECD_INPUT_FRAME_BYTES, 65);
  for (const terminal of terminals.slice(0, 17)) terminal.write(input);
  terminals[0]!.write("next");
  terminals[17]!.write("unrelated");
  const serviceState = f.service as unknown as {
    controlBytes: number;
    controlWaiters: Set<unknown>;
  };
  expect(serviceState.controlBytes).toBeLessThanOrEqual(EXECD_FRAME_MAX_BYTES);
  expect(serviceState.controlWaiters.size).toBeGreaterThan(0);
  expect(() => terminals[16]!.write(Buffer.alloc(EXECD_INPUT_MAX_BYTES))).toThrow("queue is full");
  const pressureClose = terminals[15]!.close();
  expect(terminals[15]!.exitConfirmed).toBe(false);

  const deferredFirst = launch(f, 19);
  const deferredSecond = launch(f, 20);
  const cancelled = launch(f, 21);
  await Promise.resolve();
  await cancelled.close();
  expect(cancelled.executorAdmission.retirementOutcome()).toBe("not-attempted");
  const inventory = f.service.inventory(f.authority);
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  expect(f.frames.filter((frame) => frame.type === "start")).toHaveLength(18);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.advanceTimersByTime(8_000);
  expect(terminals[15]!.exitConfirmed).toBe(false);
  vi.useRealTimers();
  held.shift()!();
  hold = false;
  for (const release of held.splice(0)) release();
  await Promise.all([deferredFirst.ready, deferredSecond.ready, inventory, pressureClose]);
  expect(terminals[15]!.executorAdmission.retirementOutcome()).toBe("retired");
  await waitForFrame(f, "input", 18);
  expect(f.frames.some((frame) => frame.type === "input" && frame.operationSeq === 16)).toBe(false);
  const starts = f.frames.filter((frame) => frame.type === "start");
  expect(starts.map((frame) => frame.operationSeq)).toEqual(
    Array.from({ length: 20 }, (_, index) => index + 1),
  );
  const firstInputs = f.frames.filter(
    (frame) => frame.type === "input" && frame.operationSeq === 1,
  );
  expect(firstInputs.map((frame) => frame.inputSeq)).toEqual([1, 2]);
  expect(
    Buffer.concat(firstInputs.map((frame) => Buffer.from(frame.data as string, "base64"))),
  ).toEqual(Buffer.concat([input, Buffer.from("next")]));
  const unrelated = f.frames.find((frame) => frame.type === "input" && frame.operationSeq === 18);
  expect(unrelated?.inputSeq).toBe(1);
  expect(Buffer.from(unrelated!.data as string, "base64").toString()).toBe("unrelated");
  await Promise.all(
    [...terminals, deferredFirst, deferredSecond].map((terminal) => terminal.close()),
  );
  await f.service.shutdown();
});

it.each(["close", "input failure"])(
  "bounds %s while an earlier execution write callback is stalled",
  async (trigger) => {
    const f = await opened();
    const pty = launch(f);
    await pty.ready;
    await vi.waitFor(() =>
      expect((pty as unknown as { controlInFlight: boolean }).controlInFlight).toBe(false),
    );

    const write = f.control.write.bind(f.control);
    let release: (() => void) | undefined;
    vi.spyOn(f.control, "write").mockImplementation(((
      data: string,
      callback: (error?: Error | null) => void,
    ) => {
      const frame = JSON.parse(data) as { type: string };
      return write(data, (error) => {
        if (frame.type === "pause") release = () => callback(error);
        else callback(error);
      });
    }) as typeof f.control.write);
    pty.pause();
    await vi.waitFor(() => expect(release).toBeDefined());

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    if (trigger === "input failure") {
      (pty as unknown as { inputSeq: number }).inputSeq = Number.MAX_SAFE_INTEGER - 1;
      pty.write("cannot be sequenced");
    }
    const closing = pty.close();
    let settled = false;
    void closing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    vi.advanceTimersByTime(7_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.frames.some((frame) => frame.type === "close")).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(closing).rejects.toThrow("retirement remains unconfirmed");
    expect(pty.exitConfirmed).toBe(false);
    expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();

    vi.useRealTimers();
    release!();
    await pty.closed;
    expect(pty.executorAdmission.retirementOutcome()).toBe("retired");
    await f.service.shutdown();
  },
);

it.each(["inventory", "shutdown"])(
  "bounds a queued %s request while an earlier shared control is blocked",
  async (action) => {
    const f = await opened();
    f.service.waitForControl(() => false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending =
      action === "inventory" ? f.service.inventory(f.authority) : f.service.shutdown();
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    vi.advanceTimersByTime(9_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.frames.some((frame) => frame.type === action)).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(pending).rejects.toThrow("Executor service request timed out.");
    expect((f.service as unknown as { controlWaiters: Set<unknown> }).controlWaiters.size).toBe(0);
    vi.useRealTimers();
  },
);

it("closes only the execution that exceeds its control capacity and retains retirement proof", async () => {
  const f = await opened();
  const first = launch(f, 1);
  const second = launch(f, 2);
  const output: string[] = [];
  const exits: number[] = [];
  first.onData((data) => output.push(data));
  first.onExit(({ exitCode }) => exits.push(exitCode));
  await Promise.all([first.ready, second.ready]);

  const write = f.control.write.bind(f.control);
  let release: (() => void) | undefined;
  vi.spyOn(f.control, "write").mockImplementation(((
    data: string,
    callback: (error?: Error | null) => void,
  ) => {
    const frame = JSON.parse(data) as { type: string; operationSeq: number };
    return write(data, (error) => {
      if (frame.type === "pause" && frame.operationSeq === 1) release = () => callback(error);
      else callback(error);
    });
  }) as typeof f.control.write);

  first.pause();
  for (let index = 0; index < 256; index++) first.resize(80 + (index % 2), 24);
  expect(output).toEqual(["\r\n[poracode] Windows PTY executor control queue is full.\r\n"]);
  expect(first.exitConfirmed).toBe(false);
  expect(first.executorAdmission.retirementOutcome()).toBeUndefined();
  second.write("still running");
  await waitForFrame(f, "input");
  const inputFrame = f.frames.find((frame) => frame.type === "input")!;
  expect(inputFrame.operationSeq).toBe(2);
  expect(Buffer.from(inputFrame.data as string, "base64").toString()).toBe("still running");
  expect(f.frames.some((frame) => frame.type === "close" && frame.operationSeq === 1)).toBe(false);
  await vi.waitFor(() => expect(release).toBeDefined());
  release!();
  await first.closed;
  expect(first.executorAdmission.retirementOutcome()).toBe("retired");
  expect(exits).toEqual([1]);
  await second.close();
  await f.service.shutdown();
});

it("closes only the execution whose input sequence is exhausted", async () => {
  const f = await opened();
  const first = launch(f, 1);
  const second = launch(f, 2);
  const output: string[] = [];
  first.onData((data) => output.push(data));
  await Promise.all([first.ready, second.ready]);
  (first as unknown as { inputSeq: number }).inputSeq = Number.MAX_SAFE_INTEGER - 1;
  first.write("cannot be sequenced");
  second.write("unaffected");
  await first.closed;
  await waitForFrame(f, "input");
  expect(output).toEqual(["\r\n[poracode] Windows PTY input sequence is exhausted.\r\n"]);
  expect(first.executorAdmission.retirementOutcome()).toBe("retired");
  expect(f.frames.find((frame) => frame.type === "input")?.operationSeq).toBe(2);
  await second.close();
  await f.service.shutdown();
});

it.each(["protocol", "transport"])(
  "fails all executions on an execution-level %s error",
  async (code) => {
    const f = await opened({ autoRetire: false });
    const first = launch(f, 1);
    const second = launch(f, 2);
    await Promise.all([first.ready, second.ready]);
    f.send({ op: "reply", frame: { type: "error", code, detail: "failure" } });
    await expect(first.close()).rejects.toThrow("retirement remains unconfirmed");
    await expect(second.close()).rejects.toThrow("retirement remains unconfirmed");
    expect(first.exitConfirmed).toBe(false);
    expect(second.exitConfirmed).toBe(false);
  },
);

it("does not confirm a cancelled start until the executor retires it", async () => {
  const f = await opened({ autoStart: false, autoRetire: false });
  const pty = launch(f);
  await waitForFrame(f, "start");
  const closing = pty.close();
  await expect(pty.ready).rejects.toThrow("cancelled");
  await waitForFrame(f, "close");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
  f.send({ op: "retire" });
  await closing;
  expect(pty.exitConfirmed).toBe(true);
  expect(pty.executorAdmission.retirementOutcome()).toBe("retired");
  await f.service.shutdown();
});

it("waits for retirement after exit and decodes split UTF-8", async () => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f),
    events: string[] = [];
  pty.onData((data) => events.push(data));
  pty.onExit(({ exitCode }) => events.push(`exit:${exitCode}`));
  await pty.ready;
  f.send({
    op: "reply",
    frame: {
      type: "output",
      fromByte: 0,
      toByte: 2,
      data: Buffer.from([0x41, 0xe2]).toString("base64"),
    },
  });
  f.send({
    op: "reply",
    frame: {
      type: "output",
      fromByte: 2,
      toByte: 4,
      data: Buffer.from([0x82, 0xac]).toString("base64"),
    },
  });
  f.send({ op: "reply", frame: { type: "exited", exitCode: 7 } });
  await vi.waitFor(() => expect(events.join("")).toBe("A€"));
  expect(pty.exitConfirmed).toBe(false);
  expect(() => pty.write("late")).toThrow("no input was accepted");
  f.send({ op: "retire" });
  await pty.closed;
  expect(pty.exitConfirmed).toBe(true);
  expect(events).toEqual(["A", "€", "exit:7"]);
  await f.service.shutdown();
});

it("does not infer retirement from executor death or a timeout", async () => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f);
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  pty.onExit(onExit);
  await pty.ready;
  const closing = pty.close();
  await waitForFrame(f, "close");
  f.send({ op: "exit", code: 9 });
  await expect(closing).rejects.toThrow("retirement remains unconfirmed");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
  expect(onExit).not.toHaveBeenCalled();
});

it("accepts a later retirement proof after a sanitized execution error", async () => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f),
    output: string[] = [];
  pty.onData((data) => output.push(data));
  await pty.ready;
  f.send({ op: "reply", frame: { type: "error", code: "launch", detail: "private detail" } });
  await vi.waitFor(() =>
    expect(output).toEqual(["\r\n[poracode] Windows PTY executor refused launch.\r\n"]),
  );
  const closing = pty.close();
  expect(pty.exitConfirmed).toBe(false);
  f.send({ op: "retire" });
  await expect(closing).resolves.toBeUndefined();
  expect(pty.exitConfirmed).toBe(true);
  await f.service.shutdown();
});

it("reports exact pre-start no-admission with durable inventory coverage", async () => {
  const f = await opened({ noAdmission: true });
  const pty = launch(f);
  await expect(pty.ready).rejects.toThrow("executor refused launch");
  await pty.closed;
  await expect(pty.close()).resolves.toBeUndefined();
  expect(pty.executorAdmission.retirementOutcome()).toBe("not-admitted");
  const inventory = await f.service.inventory(f.authority);
  expect(inventory.highestAdmittedOperationSeq).toBe(1);
  expect(inventory.items[0]?.state).toBe("not-admitted");
  await f.service.shutdown();
});

it("accepts exact no-admission after cancellation has already sent close", async () => {
  const f = await opened({ noAdmission: true, holdNoAdmission: true, autoRetire: false });
  const pty = launch(f);
  await waitForFrame(f, "start");
  const closing = pty.close();
  await waitForFrame(f, "close");
  f.send({
    op: "reply",
    frame: { type: "error", code: "launch", detail: "terminal launch not admitted" },
  });
  await expect(closing).resolves.toBeUndefined();
  expect(pty.executorAdmission.retirementOutcome()).toBe("not-admitted");
  expect((await f.service.inventory(f.authority)).highestAdmittedOperationSeq).toBe(1);
  await f.service.shutdown();
});

it("does not infer no-admission from a generic pre-start launch failure", async () => {
  const f = await opened({ autoStart: false, autoRetire: false });
  const pty = launch(f);
  await waitForFrame(f, "start");
  f.send({
    op: "reply",
    frame: { type: "error", code: "launch", detail: "terminal launch failed" },
  });
  await expect(pty.ready).rejects.toThrow("executor refused launch");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
  f.send({ op: "retire" });
  await pty.closed;
  expect(pty.executorAdmission.retirementOutcome()).toBe("retired");
  await f.service.shutdown();
});

it("discards no-admission evidence for a foreign lease", async () => {
  const f = await opened({ autoStart: false, autoRetire: false });
  const pty = launch(f);
  await waitForFrame(f, "start");
  f.send({
    op: "reply",
    frame: {
      type: "error",
      code: "launch",
      detail: "terminal launch not admitted",
      leaseId: randomUUID(),
    },
  });
  f.send({
    op: "reply",
    frame: { type: "error", code: "launch", detail: "terminal launch not admitted" },
  });
  await expect(pty.ready).rejects.toThrow("executor refused launch");
  expect(pty.executorAdmission.retirementOutcome()).toBe("not-admitted");
  await f.service.shutdown();
});

it("rejects no-admission evidence after the execution started", async () => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f);
  await pty.ready;
  f.send({
    op: "reply",
    frame: { type: "error", code: "launch", detail: "terminal launch not admitted" },
  });
  await vi.waitFor(() =>
    expect((f.service as unknown as { failure?: Error }).failure).toBeDefined(),
  );
  await expect(pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
});

it("flushes incomplete UTF-8 before publishing a confirmed cancellation", async () => {
  const f = await opened();
  const pty = launch(f),
    events: string[] = [];
  pty.onData((data) => events.push(data));
  pty.onExit(({ exitCode }) => events.push(`exit:${exitCode}`));
  await pty.ready;
  f.send({
    op: "reply",
    frame: {
      type: "output",
      fromByte: 0,
      toByte: 2,
      data: Buffer.from([0x41, 0xe2]).toString("base64"),
    },
  });
  await vi.waitFor(() => expect(events).toEqual(["A"]));
  await pty.close();
  expect(events).toEqual(["A", "�", "exit:0"]);
  await f.service.shutdown();
});

it("keeps other executions running after an unconfirmed retirement timeout", async () => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f, 1);
  const other = launch(f, 2);
  await Promise.all([pty.ready, other.ready]);
  await waitForFrame(f, "start", 2);
  const first = f.frames.find((frame) => frame.type === "start" && frame.operationSeq === 1)!;
  await vi.waitFor(() =>
    expect((pty as unknown as { controlInFlight: boolean }).controlInFlight).toBe(false),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = pty.close();
  vi.advanceTimersByTime(8_000);
  await expect(closing).rejects.toThrow("retirement remains unconfirmed");
  expect(pty.exitConfirmed).toBe(false);
  vi.useRealTimers();
  other.write("unaffected");
  await waitForFrame(f, "input");
  expect(f.frames.find((frame) => frame.type === "input")?.operationSeq).toBe(2);
  f.send({
    op: "reply",
    frame: {
      type: "retired",
      operationId: first.operationId,
      operationSeq: first.operationSeq,
      executionGenerationId: first.executionGenerationId,
      leaseId: first.leaseId,
    },
  });
  await pty.closed;
  expect(pty.executorAdmission.retirementOutcome()).toBe("retired");
  const otherClose = other.close();
  await waitForFrame(f, "close", 2);
  f.send({ op: "retire" });
  await otherClose;
  await f.service.shutdown();
});

it.each([
  [
    "foreign nonce",
    { type: "output", serviceNonce: "f".repeat(48), fromByte: 0, toByte: 1, data: "QQ==" },
  ],
  ["discontinuous output", { type: "output", fromByte: 1, toByte: 2, data: "QQ==" }],
])("fails %s without claiming retirement", async (_label, frame) => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f);
  await pty.ready;
  f.send({ op: "reply", frame });
  await expect(pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
});

it.each([
  [
    "foreign lease",
    {
      type: "output",
      leaseId: "3b241101-e2bb-4255-8caf-4136c566a962",
      fromByte: 0,
      toByte: 1,
      data: "QQ==",
    },
  ],
  ["foreign retirement", { type: "retired", leaseId: "3b241101-e2bb-4255-8caf-4136c566a962" }],
])("discards %s without accepting stale evidence", async (_label, frame) => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f);
  await pty.ready;
  f.send({ op: "reply", frame });
  const closing = pty.close();
  await waitForFrame(f, "close");
  f.send({ op: "retire" });
  await closing;
  expect(pty.executorAdmission.retirementOutcome()).toBe("retired");
  await f.service.shutdown();
});

it("rejects malformed or oversized service frames before admitting an execution", async () => {
  const f = serviceFixture({ sendReady: false });
  const pending = f.service.prepare(authority(), "create");
  f.send({ op: "raw", value: "a".repeat(1024 * 1024) });
  await expect(pending).rejects.toThrow(/frame exceeds/u);
  expect(f.frames).toEqual([]);
});

it("keeps the v1 request contract closed", () => {
  const old = {
    v: 1,
    nonce: "a".repeat(48),
    leaseId: randomUUID(),
    controlEpoch: randomUUID(),
    executionGeneration: 1,
    streamGeneration: 1,
    type: "start",
    command: "cmd.exe",
    args: ["", "/c"],
    cwd: "C:\\work",
    env: { VALID: "" },
    cols: 80,
    rows: 24,
  };
  expect(execdRequestSchema.safeParse(old).success).toBe(true);
  expect(execdRequestSchema.safeParse({ ...old, v: 2 }).success).toBe(false);
  for (const changes of [
    { command: "" },
    { args: ["a\0b"] },
    { cwd: "" },
    { env: { "BAD=KEY": "x" } },
  ])
    expect(execdRequestSchema.safeParse({ ...old, ...changes }).success).toBe(false);
});

const realExecutor = process.env.PORACODE_EXECD_TEST_EXECUTABLE;
it.runIf(realExecutor !== undefined)(
  "retries real Windows store contention after the first child exits",
  async () => {
    if (!realExecutor || !statSync(realExecutor, { throwIfNoEntry: false })?.isFile())
      throw new Error("A real executor executable is required.");
    if (process.platform !== "win32")
      throw new Error("Real executor integration requires Windows.");
    vi.stubEnv("PORACODE_EXECD_STATE_DIR", join(tempRoot, "real-busy-store"));
    const peers: ChildProcessWithoutNullStreams[] = [];
    const owner = new FixtureExecutorService(() => resolve(realExecutor));
    let retireOwner: Promise<void> | undefined;
    vi.mocked(spawn).mockImplementation((path, args, options) => {
      if (peers.length === 2) retireOwner = owner.shutdown();
      const child = realSpawn(
        path,
        args as string[],
        options as Parameters<typeof realSpawn>[2],
      ) as ChildProcessWithoutNullStreams;
      peers.push(child);
      children.push(child);
      return child as ReturnType<typeof spawn>;
    });
    const selected = authority();
    await owner.prepare(selected, "create");
    await owner.offer(selected);
    await owner.open(selected);

    const successor = new FixtureExecutorService(() => resolve(realExecutor));
    await successor.prepare(selected, "open");
    if (!retireOwner) throw new Error("The owner was not retired on retry.");
    await retireOwner;
    expect(peers).toHaveLength(3);
    expect(peers[1]!.exitCode).toBe(1);
    const calls = vi.mocked(spawn).mock.calls;
    expect(calls[1]![1]).toEqual(calls[2]![1]);
    await successor.offer(selected);
    await successor.shutdown();
  },
  30_000,
);

it.runIf(realExecutor !== undefined)(
  "runs a real Windows executor and retires its ConPTY",
  async () => {
    if (!realExecutor || !statSync(realExecutor, { throwIfNoEntry: false })?.isFile())
      throw new Error("A real executor executable is required.");
    if (process.platform !== "win32")
      throw new Error("Real executor integration requires Windows.");
    vi.stubEnv("PORACODE_EXECD_STATE_DIR", join(tempRoot, "real-store"));
    vi.mocked(spawn).mockImplementation((path, args, options) => {
      const child = realSpawn(
        path,
        args as string[],
        options as Parameters<typeof realSpawn>[2],
      ) as ChildProcessWithoutNullStreams;
      children.push(child);
      return child as ReturnType<typeof spawn>;
    });
    const service = new FixtureExecutorService(() => resolve(realExecutor));
    const selected = authority();
    await service.prepare(selected, "create");
    await service.offer(selected);
    await service.open(selected);
    const root = process.env.SystemRoot!;
    const pty = service.openPty(
      join(root, "System32", "cmd.exe"),
      ["/d", "/c", "echo EXECD_REAL_MARKER"],
      { cwd: tempRoot, env: { SystemRoot: root }, cols: 80, rows: 24 },
      identity(),
    );
    let output = "";
    pty.onData((part) => {
      output += part;
    });
    await pty.ready;
    await pty.closed;
    expect(output).toContain("EXECD_REAL_MARKER");
    expect(pty.exitConfirmed).toBe(true);
    await service.shutdown();
  },
  20_000,
);

type RealReady = Extract<ExecdServiceReply, { type: "service-ready" }>;
type RealBarrier = Extract<ExecdServiceReply, { type: "barrier" }>;
type PreparedRealExecutor = RealReady & { controllerIncarnation: number };

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      // Signal zero only queries the process; never terminate a recovered PID.
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (Date.now() > deadline) throw new Error(`Executor ${pid} did not exit`);
    await delay(50);
  }
}

async function terminateFixtureExecutor(pid: number, creationTicks: string): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[1-9][0-9]{0,19}$/u.test(creationTicks))
    throw new Error("Invalid fixture executor identity");
  const command = `
    $ErrorActionPreference = 'Stop'
    try { $target = [System.Diagnostics.Process]::GetProcessById(${pid}) }
    catch [System.ArgumentException] { exit 0 }
    try {
      if ($target.HasExited) { exit 0 }
      $handle = $target.SafeHandle
      if ($target.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ne '${creationTicks}') { exit 2 }
      $target.Kill()
      if (-not $target.WaitForExit(30000)) { exit 3 }
    } catch [System.InvalidOperationException] { exit 0 }
  `;
  const child = realSpawn(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64"),
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const [code] = (await once(child, "exit")) as [number | null];
  if (code !== 0) throw new Error(`Fixture executor cleanup failed for ${pid}`);
  await waitForProcessExit(pid);
}

function realSupervisor(directory: string) {
  if (!realExecutor || !statSync(realExecutor, { throwIfNoEntry: false })?.isFile())
    throw new Error("A real executor executable is required.");
  if (process.platform !== "win32") throw new Error("Real executor integration requires Windows.");
  const child = fork(crashFixture, [directory, join(directory, "launches")], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      PORACODE_DATA_DIR: join(directory, "supervisor-profile"),
      PORACODE_EXECD_STATE_DIR: join(directory, "executor"),
      PORACODE_EXECD_BIN: resolve(realExecutor),
      PORACODE_DISABLE_USAGE_COLLECTION: "1",
      PORACODE_TELEMETRY_ENABLED: "0",
      DO_NOT_TRACK: "1",
    },
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  children.push(child);
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (part: Buffer) => {
    stderr += part.toString();
  });
  let counter = 0;
  function request<T>(action: string, payload?: unknown): Promise<T> {
    const id = String(++counter);
    return new Promise((resolveRequest, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
      };
      const onExit = () => {
        cleanup();
        reject(new Error(`Supervisor exited during ${action}: ${stderr}`));
      };
      const onMessage = (reply: { id?: string; value?: T; error?: string }) => {
        if (reply.id !== id) return;
        cleanup();
        if (reply.error) reject(new Error(reply.error));
        else resolveRequest(reply.value as T);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Supervisor timed out during ${action}: ${stderr}`));
      }, 30_000);
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.send({ id, action, payload }, (error) => {
        if (error) {
          cleanup();
          reject(error);
        }
      });
    });
  }
  return { child, request };
}

function realJournal(path: string): ExecutionCustodyJournal {
  if (nativeBindingEnv) vi.stubEnv("PORACODE_BETTER_SQLITE3_NATIVE_BINDING", nativeBindingEnv);
  return ExecutionCustodyJournal.open({
    path,
    ownerGeneration: randomUUID(),
    writerGeneration: randomUUID(),
  });
}

function journalAuthority(journal: ExecutionCustodyJournal): ExecdAuthority {
  const { rootId, rootEpoch, authorityInstanceId } = journal.authority;
  return { rootId, rootEpoch, authorityInstanceId };
}

async function prepareRealExecutor(
  supervisor: ReturnType<typeof realSupervisor>,
  journal: ExecutionCustodyJournal,
): Promise<PreparedRealExecutor> {
  const selectedAuthority = journalAuthority(journal);
  let previous = await journal.getRecoveryExecutorBinding();
  if (previous?.pid) {
    try {
      process.kill(previous.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") previous = undefined;
      else throw error;
    }
  }
  const executorInstanceId = previous?.executorInstanceId ?? randomUUID();
  const pipeEndpoint =
    previous?.pipeEndpoint ??
    `\\\\.\\pipe\\poracode-execd-${selectedAuthority.rootId}-${executorInstanceId}`;
  const controlKey = previous?.controlKey ?? randomBytes(32).toString("hex");
  journal.recordExecutorBinding({ executorInstanceId, pipeEndpoint, controlKey });
  const controllerIncarnation = journal.mintControllerIncarnation(executorInstanceId);
  const storeMode = journal.getExecutorWitness() ? "open" : "create";
  const response = await supervisor.request<{ ready: RealReady }>("authority", {
    version: EXECD_CONTROL_VERSION,
    action: "prepare",
    authority: selectedAuthority,
    provisioning: {
      rootId: selectedAuthority.rootId,
      executorInstanceId,
      pipeEndpoint,
      controlKey,
      protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
      storeMode,
    },
    incarnation: controllerIncarnation,
    reconnect: previous !== undefined,
    ...(previous?.executorStoreId && previous.pid && previous.bootId && previous.creationTicks
      ? {
          expected: {
            executorStoreId: previous.executorStoreId,
            pid: previous.pid,
            bootId: previous.bootId,
            creationTicks: previous.creationTicks,
          },
        }
      : {}),
  });
  const ready = response.ready;
  crashedExecutors.set(ready.pid, ready.creationTicks);
  if (ready.highestAcceptedEpoch >= journal.authority.rootEpoch)
    journal.reserveEpochAbove(ready.highestAcceptedEpoch);
  return { ...ready, controllerIncarnation };
}

async function reconcileRealExecutor(
  supervisor: ReturnType<typeof realSupervisor>,
  journal: ExecutionCustodyJournal,
  ready: PreparedRealExecutor,
) {
  const selected = journalAuthority(journal);
  const { barrier } = await supervisor.request<{ barrier: RealBarrier }>("authority", {
    version: EXECD_CONTROL_VERSION,
    action: "offer",
    authority: selected,
  });
  expect(barrier.executorStoreId).toBe(ready.executorStoreId);
  journal.recordExecutorInstance(ready);
  const outcome = journal.reconcileInventory({
    ...selected,
    executorInstanceId: ready.executorInstanceId,
    executorStoreId: barrier.executorStoreId,
    highestAcceptedEpoch: barrier.highestAcceptedEpoch,
    highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
    items: barrier.items,
  });
  await supervisor.request("authority", {
    version: EXECD_CONTROL_VERSION,
    action: "open",
    authority: selected,
  });
  journal.confirmExecutorEpochOpened({
    ...selected,
    executorInstanceId: ready.executorInstanceId,
    controllerIncarnation: ready.controllerIncarnation,
  });
  return { barrier, outcome };
}

const realLaunch = (directory: string) => ({
  threadId: "strict-r3-thread",
  projectLocation: { kind: "windows" as const, path: directory },
  agentKind: "strict-r3-fixture",
  config: { model: "fixture" },
  prompt: "",
  initialSize: { cols: 80, rows: 24 },
  presentationMode: "terminal" as const,
});

async function launchRealTerminal(
  supervisor: ReturnType<typeof realSupervisor>,
  journal: ExecutionCustodyJournal,
  ready: RealReady,
  directory: string,
) {
  const operationId = randomUUID();
  const launchRequest = realLaunch(directory);
  const previousLaunches = launchCount(directory);
  const heartbeat = join(directory, "heartbeat");
  const previousHeartbeat = existsSync(heartbeat) ? readFileSync(heartbeat, "utf8").length : 0;
  const prepared = journal.prepareControlledLaunch({ operationId, launch: launchRequest });
  await supervisor.request("reserve", {
    version: 1,
    action: "prepare",
    operationId,
    threadId: launchRequest.threadId,
  });
  const dispatched = journal.markLaunchDispatching(operationId, ready.executorInstanceId);
  const result = await supervisor.request<{
    state: string;
    executorEvidence: { pid: number; creationTicks: string; jobName: string };
  }>("start", {
    version: 2,
    action: "start",
    operationId,
    launch: launchRequest,
    executionIdentity: {
      operationSeq: dispatched.operation.operationSeq,
      executionGenerationId: operationId,
      leaseId: prepared.claim.leaseId,
      scopeKey: launchRequest.threadId,
    },
  });
  expect(result.state).toBe("started");
  journal.recordExecutionIdentity({
    operationId,
    executorInstanceId: ready.executorInstanceId,
    leaseId: prepared.claim.leaseId!,
    ...result.executorEvidence,
  });
  journal.acknowledgeLaunch(operationId);
  journal.completeLaunch(operationId);
  await vi.waitFor(
    () => {
      expect(launchCount(directory)).toBe(previousLaunches + 1);
      expect(readFileSync(heartbeat, "utf8").length).toBeGreaterThan(previousHeartbeat + 1);
    },
    { timeout: 20_000 },
  );
  expect(supervisor.child.exitCode).toBeNull();
  return operationId;
}

async function killRealSupervisor(
  supervisor: ReturnType<typeof realSupervisor>,
  ready: RealReady,
  killExecutor: boolean,
) {
  const killed = killExecutor ? await supervisor.request("kill-executor") : { killed: true };
  expect(killed).toEqual({ killed: true });
  await stopRealSupervisor(supervisor);
  if (!killExecutor) {
    process.kill(ready.pid, 0);
    return;
  }
  await waitForProcessExit(ready.pid);
  crashedExecutors.delete(ready.pid);
}

async function stopRealSupervisor(supervisor: ReturnType<typeof realSupervisor>) {
  const exit = once(supervisor.child, "exit");
  expect(supervisor.child.kill("SIGKILL")).toBe(true);
  await exit;
}

async function shutdownRealExecutor(
  supervisor: ReturnType<typeof realSupervisor>,
  ready: RealReady,
) {
  await expect(supervisor.request("shutdown-executor")).resolves.toEqual({ shutdown: true });
  await waitForProcessExit(ready.pid);
  crashedExecutors.delete(ready.pid);
}

function launchCount(directory: string): number {
  const marker = join(directory, "launches");
  return existsSync(marker) ? readFileSync(marker, "utf8").split("launch\n").length - 1 : 0;
}

it.runIf(realExecutor !== undefined)(
  "reconciles a real Windows supervisor killed with a live controlled terminal before replacement",
  async () => {
    const directory = mkdtempSync(join(tempRoot, "supervisor-crash-"));
    const path = join(directory, "host.sqlite");
    let journal = realJournal(path);
    try {
      const original = realSupervisor(directory);
      const first = await prepareRealExecutor(original, journal);
      await reconcileRealExecutor(original, journal, first);
      const operationId = await launchRealTerminal(original, journal, first, directory);
      await killRealSupervisor(original, first, false);
      journal.close();
      journal = realJournal(path);
      expect(journal.isScopeBlocked(realLaunch(directory).threadId)).toBe(true);
      expect(() =>
        journal.prepareControlledLaunch({
          operationId: randomUUID(),
          launch: realLaunch(directory),
        }),
      ).toThrow(/claimed/u);

      const successor = realSupervisor(directory);
      const next = await prepareRealExecutor(successor, journal);
      expect(next).toMatchObject({
        executorInstanceId: first.executorInstanceId,
        executorStoreId: first.executorStoreId,
        pid: first.pid,
        creationTicks: first.creationTicks,
        controllerIncarnation: first.controllerIncarnation + 1,
      });
      const { barrier, outcome } = await reconcileRealExecutor(successor, journal, next);
      const item = barrier.items.find((entry) => entry.operationId === operationId);
      expect(item).toMatchObject({ state: "orphaned", proof: null });
      if (
        !item ||
        item.state !== "orphaned" ||
        !item.remainingLeaseMs ||
        item.pid === null ||
        item.creationTicks === null ||
        item.jobName === null
      )
        throw new Error("Recoverable orphan evidence is missing");
      expect(outcome.unresolved).toEqual([operationId]);
      const claim = journal.getClaim(operationId);
      expect(claim).toMatchObject({
        state: "reconciling",
        leaseId: item.leaseId,
        pid: item.pid,
        creationTicks: item.creationTicks,
        jobName: item.jobName,
      });
      expect(journal.isScopeRecoveryBlocked(item.scopeKey)).toBe(true);
      if (!claim) throw new Error("Recovered claim is missing");
      const adoptionId = randomUUID();
      const newLeaseId = randomUUID();
      const streamGenerationId = randomUUID();
      const details = {
        executorInstanceId: next.executorInstanceId,
        executorStoreId: next.executorStoreId,
        pid: item.pid,
        creationTicks: item.creationTicks,
        incarnation: next.controllerIncarnation,
        newLeaseId,
        streamGenerationId,
        committedHighWaterByte: 0,
        preservedStreamGenerationId: randomUUID(),
      };
      journal.prepareReAdoption({
        operationId: adoptionId,
        executionGenerationId: item.executionGenerationId,
        scopeKey: item.scopeKey,
        launchDigest: claim.launchDigest,
        executorInstanceId: next.executorInstanceId,
        executorStoreId: next.executorStoreId,
        leaseId: newLeaseId,
        controllerIncarnation: next.controllerIncarnation,
        request: details,
      });
      const dispatched = journal.markReAdoptionDispatching(adoptionId);
      const operationSeq = dispatched.operation.operationSeq;
      if (operationSeq === null) throw new Error("Re-adoption sequence is missing");
      const selected = journalAuthority(journal);
      const { readopted } = await successor.request<{
        readopted: Extract<ExecdServiceReply, { type: "readopted" }>;
      }>("authority", {
        version: EXECD_CONTROL_VERSION,
        action: "readopt",
        request: {
          v: EXECD_SERVICE_PROTOCOL_VERSION,
          ...selected,
          ...details,
          type: "readopt",
          operationId: adoptionId,
          operationSeq,
          executionGenerationId: item.executionGenerationId,
          leaseId: item.leaseId,
        },
      });
      expect(readopted).toMatchObject({
        type: "readopted",
        operationId: adoptionId,
        operationSeq,
        executionGenerationId: item.executionGenerationId,
        leaseId: newLeaseId,
        streamGenerationId,
      });
      expect(journal.getClaim(operationId)).toMatchObject({
        state: "reconciling",
        leaseId: item.leaseId,
      });
      journal.completeReAdoption(adoptionId, {
        ...selected,
        executorInstanceId: next.executorInstanceId,
        executorStoreId: next.executorStoreId,
        executionGenerationId: item.executionGenerationId,
        operationSeq,
        leaseId: newLeaseId,
        controllerIncarnation: next.controllerIncarnation,
        pid: item.pid,
        creationTicks: item.creationTicks,
        jobName: item.jobName,
        executorConfirmed: true,
        wasOrphaned: true,
        leaseUnexpiredAtCommit: true,
      });
      const launchRequest = realLaunch(directory);
      await expect(
        successor.request("authority", {
          version: EXECD_CONTROL_VERSION,
          action: "attach",
          executionGenerationId: item.executionGenerationId,
          session: {
            threadId: launchRequest.threadId,
            agentKind: launchRequest.agentKind,
            projectLocation: launchRequest.projectLocation,
            config: launchRequest.config,
            status: "working",
            attention: "working",
            canResumeWithConfig: false,
            scrollback: "",
            outputLength: 0,
          },
        }),
      ).resolves.toMatchObject({ version: EXECD_CONTROL_VERSION, attached: true });
      expect(journal.getClaim(operationId)).toMatchObject({
        state: "running",
        leaseId: newLeaseId,
      });
      expect(journal.isScopeRecoveryBlocked(item.scopeKey)).toBe(false);
      const snapshot = await successor.request("snapshot", item.scopeKey);
      expect(snapshot).toMatchObject({
        generation: streamGenerationId,
        processState: "running",
        // The renderer displays the localized reconnect warning at this boundary.
        generationBoundaries: [{ fromCursor: 0, generation: streamGenerationId }],
      });
      const heartbeat = join(directory, "heartbeat");
      const previousHeartbeat = statSync(heartbeat).size;
      await vi.waitFor(() => expect(statSync(heartbeat).size).toBeGreaterThan(previousHeartbeat));
      expect(() =>
        journal.prepareControlledLaunch({ operationId: randomUUID(), launch: launchRequest }),
      ).toThrow(/claimed/u);
      expect(launchCount(directory)).toBe(1);
    } finally {
      journal.close();
    }
  },
  120_000,
);

it.runIf(realExecutor !== undefined)(
  "keeps a real Windows terminal unresolved after both supervisor and executor are killed",
  async () => {
    const directory = mkdtempSync(join(tempRoot, "both-crash-"));
    const path = join(directory, "host.sqlite");
    let journal = realJournal(path);
    const foreign = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    children.push(foreign);
    await once(foreign, "spawn");
    try {
      const original = realSupervisor(directory);
      const first = await prepareRealExecutor(original, journal);
      await reconcileRealExecutor(original, journal, first);
      const operationId = await launchRealTerminal(original, journal, first, directory);
      await killRealSupervisor(original, first, true);
      journal.close();
      journal = realJournal(path);
      expect(journal.isScopeBlocked(realLaunch(directory).threadId)).toBe(true);
      const successor = realSupervisor(directory);
      const next = await prepareRealExecutor(successor, journal);
      const { barrier, outcome } = await reconcileRealExecutor(successor, journal, next);
      expect(barrier.items).toMatchObject([{ operationId, state: "unresolved", proof: null }]);
      expect(outcome.unresolved).toEqual([operationId]);
      expect(journal.getClaim(operationId)?.state).toBe("reconciling");
      expect(
        journal.prepareControlledLaunch({ operationId, launch: realLaunch(directory) }).canDispatch,
      ).toBe(false);
      expect(() =>
        journal.prepareControlledLaunch({
          operationId: randomUUID(),
          launch: realLaunch(directory),
        }),
      ).toThrow(/claimed/u);
      expect(launchCount(directory)).toBe(1);
      expect(foreign.exitCode).toBeNull();
      expect(foreign.signalCode).toBeNull();
    } finally {
      journal.close();
    }
  },
  120_000,
);

it.runIf(realExecutor !== undefined)(
  "quarantines real Windows executor evidence after independent host database rollback",
  async () => {
    const directory = mkdtempSync(join(tempRoot, "host-rollback-"));
    const path = join(directory, "host.sqlite");
    const backup = join(directory, "host-backup.sqlite");
    let journal = realJournal(path);
    journal.close();
    copyFileSync(path, backup);
    journal = realJournal(path);
    try {
      const original = realSupervisor(directory);
      const first = await prepareRealExecutor(original, journal);
      await reconcileRealExecutor(original, journal, first);
      const operationId = await launchRealTerminal(original, journal, first, directory);
      await killRealSupervisor(original, first, true);
      journal.close();
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
      copyFileSync(backup, path);
      journal = realJournal(path);
      const successor = realSupervisor(directory);
      const next = await prepareRealExecutor(successor, journal);
      expect(next.highestAcceptedEpoch).toBe(2);
      expect(journal.authority.rootEpoch).toBe(3);
      const { barrier, outcome } = await reconcileRealExecutor(successor, journal, next);
      expect(barrier.items).toMatchObject([{ operationId, state: "unresolved", proof: null }]);
      expect(outcome.unclaimed).toEqual([operationId]);
      expect(journal.getClaim(operationId)).toBeUndefined();
      expect(journal.isScopeBlocked(realLaunch(directory).threadId)).toBe(true);
      expect(() =>
        journal.prepareControlledLaunch({
          operationId: randomUUID(),
          launch: realLaunch(directory),
        }),
      ).toThrow(/quarantined/u);
      expect(launchCount(directory)).toBe(1);
    } finally {
      journal.close();
    }
  },
  120_000,
);

it.runIf(realExecutor !== undefined)(
  "rejects a real Windows executor high-water rollback before opening admission",
  async () => {
    const directory = mkdtempSync(join(tempRoot, "executor-rollback-"));
    const path = join(directory, "host.sqlite");
    const store = join(directory, "executor", "custody.sqlite3");
    const backup = join(directory, "executor-backup.sqlite");
    let journal = realJournal(path);
    try {
      const firstSupervisor = realSupervisor(directory);
      const first = await prepareRealExecutor(firstSupervisor, journal);
      await reconcileRealExecutor(firstSupervisor, journal, first);
      await shutdownRealExecutor(firstSupervisor, first);
      await stopRealSupervisor(firstSupervisor);
      copyFileSync(store, backup);
      journal.close();
      journal = realJournal(path);
      const secondSupervisor = realSupervisor(directory);
      const second = await prepareRealExecutor(secondSupervisor, journal);
      await reconcileRealExecutor(secondSupervisor, journal, second);
      expect(journal.authority.rootEpoch).toBeGreaterThan(first.highestAcceptedEpoch + 1);
      await shutdownRealExecutor(secondSupervisor, second);
      await stopRealSupervisor(secondSupervisor);
      journal.close();
      copyFileSync(backup, store);
      journal = realJournal(path);
      const successor = realSupervisor(directory);
      const rolledBack = await prepareRealExecutor(successor, journal);
      expect(rolledBack.executorStoreId).toBe(first.executorStoreId);
      expect(rolledBack.highestAcceptedEpoch).toBe(first.highestAcceptedEpoch + 1);
      await successor.request("authority", {
        version: EXECD_CONTROL_VERSION,
        action: "offer",
        authority: journalAuthority(journal),
      });
      expect(() => journal.recordExecutorInstance(rolledBack)).toThrow(/high-water rolled back/u);
      expect(journal.isGloballyBlocked()).toBe(true);
      expect(() =>
        journal.prepareControlledLaunch({
          operationId: randomUUID(),
          launch: realLaunch(directory),
        }),
      ).toThrow(/quarantined/u);
      expect(launchCount(directory)).toBe(0);
    } finally {
      journal.close();
    }
  },
  120_000,
);
