import { fork, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { ExecutionCustodyJournal } from "@/backend/executionCustody/ExecutionCustodyJournal";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { DEVICE_WORKSPACE_AGENT_KEY_ENV } from "@/shared/deviceWorkspaceAgentProof";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_INPUT_FRAME_BYTES,
  EXECD_INPUT_MAX_BYTES,
  execdRequestSchema,
  type ExecdAuthority,
  type ExecdServiceReply,
} from "@/shared/contracts/execd";
import { ExecdExecutorService } from "./execdExecutorService";
import { ExecdWindowsPty } from "./execdWindowsPty";
import { managedPtyCustody, type ControlledPtyExecution } from "./managedPty";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn<typeof spawn>(),
}));

// Test-only IPC controls the real anonymous-pipe peer and delays individual frames.
const fakeSource = String.raw`
const readline = require("node:readline");
const fs = require("node:fs"), path = require("node:path");
const [serve, nonce, root, storeMode, stateDir] = process.argv.slice(2);
const mode = JSON.parse(process.env.EXECD_FAKE_MODE);
const base = {v:2,serviceNonce:nonce,rootId:root};
const instance = "aa460c18-fd08-4a93-8a4c-a92087b169db";
const store = "0c28fabb-582a-47cb-b440-2a7b27c5ac2e";
let highest = mode.highest || 0, owner = mode.owner || null, witness = mode.witness || 0;
let offered, active, last, items=[];
const send = (value, done) => process.stdout.write(JSON.stringify({...base,...value}) + "\n", done);
const ready = () => send({type:"service-ready",executorVersion:mode.version || "0.2.0",protocolVersion:2,
  platform:"win32",arch:process.arch,pid:process.pid,bootId:"3b241101-e2bb-4255-8caf-4136c566a962",
  executorInstanceId:instance,executorStoreId:store,highestAcceptedEpoch:highest,
  highestAdmittedOperationSeq:witness,capabilities:mode.capabilities || ["windows-conpty-v2","executor-inventory-v2",
  "epoch-barrier-v1","named-job-custody-v1"],...(mode.foreignReady ? {serviceNonce:"f".repeat(48)} : {})});
const identity = (f) => ({operationId:f.operationId,operationSeq:f.operationSeq,
  executionGenerationId:f.executionGenerationId,leaseId:f.leaseId,streamGenerationId:1});
const started = () => send({...identity(last),type:"started",pid:process.pid+1,
  creationTicks:"132741234567890123",cols:last.cols,rows:last.rows,outputByteCursor:0});
const retired = (execution = last) => send({...identity(execution),type:"retired"});
process.on("message", (msg) => {
  if (msg.op === "ready") ready();
  if (msg.op === "reply") send({...identity(last),...msg.frame});
  if (msg.op === "raw") process.stdout.write(msg.value + "\n");
  if (msg.op === "started") started();
  if (msg.op === "retire") retired();
  if (msg.op === "exit") process.exit(msg.code || 0);
});
readline.createInterface({input:process.stdin}).on("line", (line) => {
  const f = JSON.parse(line); if (process.send) process.send({frame:f});
  if (f.type === "epoch-offer") {
    if (f.rootEpoch < highest || (f.rootEpoch === highest && f.authorityInstanceId !== owner))
      return send({type:"error",code:"protocol",detail:"stale"}, () => process.exit(1));
    offered = f; active = null;
    return send({type:"epoch-barrier",rootEpoch:f.rootEpoch,authorityInstanceId:f.authorityInstanceId,
      executorStoreId:store,highestAcceptedEpoch:highest,highestAdmittedOperationSeq:witness,items});
  }
  if (f.type === "epoch-open") {
    if (!offered || f.rootEpoch !== offered.rootEpoch || f.authorityInstanceId !== offered.authorityInstanceId)
      return process.exit(2);
    highest=f.rootEpoch; owner=f.authorityInstanceId; active=f;
    return send({type:"epoch-opened",rootEpoch:highest,authorityInstanceId:owner});
  }
  if (f.type === "inventory") return send({type:"inventory",rootEpoch:f.rootEpoch,
    authorityInstanceId:f.authorityInstanceId,executorStoreId:store,highestAcceptedEpoch:highest,
    highestAdmittedOperationSeq:witness,items});
  if (f.type === "start") {
    if (!active || f.operationSeq <= witness) return process.exit(3);
    last=f;
    if (mode.noAdmission) {
      witness=f.operationSeq;
      items.push({operationId:f.operationId,operationSeq:f.operationSeq,executionGenerationId:f.executionGenerationId,
        leaseId:f.leaseId,scopeKey:f.scopeKey,state:"not-admitted",pid:null,creationTicks:null,
        jobName:"Local\\poracode-execd-"+root+"-"+f.executionGenerationId,proof:null});
      if (!mode.holdNoAdmission) send({...identity(f),type:"error",code:"launch",detail:"terminal launch not admitted"});
      return;
    }
    witness=f.operationSeq;
    if (mode.autoStart) started();
  }
  if (f.type === "close" && mode.autoRetire) retired(f);
  if (f.type === "shutdown") {
    if (mode.shutdownWithoutAck) return process.exit(0);
    send({type:"shutdown-complete"}, () => {
      if (!mode.shutdownWait) process.exit(mode.shutdownCode || 0);
    });
  }
});
if (serve !== "--serve" || !stateDir || !["create","open"].includes(storeMode)) process.exit(4);
const storePath = path.join(stateDir,"custody.sqlite3");
if (storeMode === "create") { fs.mkdirSync(stateDir,{recursive:true}); fs.writeFileSync(storePath,"fake-store",{flag:"wx"}); }
else if (!fs.existsSync(storePath) || fs.readFileSync(storePath,"utf8") !== "fake-store") process.exit(5);
if (mode.sendBusy) {
  if (mode.removeStoreOnBusy) fs.unlinkSync(storePath);
  send({type:"error",code:"control",detail:"executor store busy",
    ...(mode.foreignBusy ? {serviceNonce:"f".repeat(48)} : {})}, () => {
    if (mode.busyTail) process.stdout.write("invalid\n", () => process.exit(1));
    else process.exit(1);
  });
} else if (mode.unavailable) {
  send({type:"error",code:"control",detail:"executor store unavailable"}, () => process.exit(1));
} else if (mode.sendReady) ready();
if (process.send) process.send({initialized:true});
`;

let tempRoot = "";
let fakePath = "";
let crashFixture = "";
let realSpawn: typeof spawn;
const children: ChildProcessWithoutNullStreams[] = [];
const crashedExecutors = new Set<number>();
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
  for (const pid of crashedExecutors) await waitForProcessExit(pid);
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
}
function serviceFixture(mode: Mode = {}, directory = join(tempRoot, `store-${++fixtureNumber}`)) {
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
  return {
    service: new ExecdExecutorService(() => process.execPath),
    frames,
    directory,
    get child() {
      if (!child) throw new Error("Service child unavailable");
      return child;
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
  expect(f.ready.executorVersion).toBe("0.2.0");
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

it("admits the exact ordered ready capabilities", async () => {
  const f = await opened({
    capabilities: [
      "windows-conpty-v2",
      "executor-inventory-v2",
      "epoch-barrier-v1",
      "named-job-custody-v1",
    ],
  });
  expect(f.ready.capabilities).toHaveLength(4);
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
  await expect(f.service.offer(selected)).rejects.toThrow("unavailable");
  expect(f.frames).toEqual([]);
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

it("retries a confirmed busy open once with a fresh child and nonce", async () => {
  const f = serviceFixture({ busyAttempts: 1 });
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, "custody.sqlite3"), "fake-store");
  const selected = authority();
  const ready = await f.service.prepare(selected, "open");
  expect(ready?.type).toBe("service-ready");
  expect(spawn).toHaveBeenCalledTimes(2);
  const calls = vi.mocked(spawn).mock.calls;
  expect((calls[0]![1] as string[])[1]).not.toBe((calls[1]![1] as string[])[1]);
  expect(calls.map((call) => (call[1] as string[])[3])).toEqual(["open", "open"]);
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
  expect((vi.mocked(spawn).mock.calls.at(-1)![1] as string[])[3]).toBe("open");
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
  expect((vi.mocked(spawn).mock.calls.at(-1)![1] as string[])[3]).toBe("open");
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

  const write = f.child.stdin.write.bind(f.child.stdin);
  const held: Array<() => void> = [];
  let hold = true;
  vi.spyOn(f.child.stdin, "write").mockImplementation(((
    data: string,
    callback: (error?: Error | null) => void,
  ) =>
    write(data, (error) => {
      if (hold) held.push(() => callback(error));
      else callback(error);
    })) as typeof f.child.stdin.write);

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

    const write = f.child.stdin.write.bind(f.child.stdin);
    let release: (() => void) | undefined;
    vi.spyOn(f.child.stdin, "write").mockImplementation(((
      data: string,
      callback: (error?: Error | null) => void,
    ) => {
      const frame = JSON.parse(data) as { type: string };
      return write(data, (error) => {
        if (frame.type === "pause") release = () => callback(error);
        else callback(error);
      });
    }) as typeof f.child.stdin.write);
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

  const write = f.child.stdin.write.bind(f.child.stdin);
  let release: (() => void) | undefined;
  vi.spyOn(f.child.stdin, "write").mockImplementation(((
    data: string,
    callback: (error?: Error | null) => void,
  ) => {
    const frame = JSON.parse(data) as { type: string; operationSeq: number };
    return write(data, (error) => {
      if (frame.type === "pause" && frame.operationSeq === 1) release = () => callback(error);
      else callback(error);
    });
  }) as typeof f.child.stdin.write);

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

it.each(["foreign lease", "after started"])(
  "rejects no-admission evidence with %s",
  async (scenario) => {
    const f = await opened({ autoStart: scenario === "after started", autoRetire: false });
    const pty = launch(f);
    if (scenario === "after started") await pty.ready;
    else await waitForFrame(f, "start");
    f.send({
      op: "reply",
      frame: {
        type: "error",
        code: "launch",
        detail: "terminal launch not admitted",
        ...(scenario === "foreign lease" ? { leaseId: randomUUID() } : {}),
      },
    });
    await vi.waitFor(() =>
      expect((f.service as unknown as { failure?: Error }).failure).toBeDefined(),
    );
    await expect(pty.close()).rejects.toThrow("retirement remains unconfirmed");
    expect(pty.exitConfirmed).toBe(false);
    expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
  },
);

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
  ["discontinuous output", { type: "output", fromByte: 1, toByte: 2, data: "QQ==" }],
  ["foreign retirement", { type: "retired", leaseId: "3b241101-e2bb-4255-8caf-4136c566a962" }],
])("fails %s without claiming retirement", async (_label, frame) => {
  const f = await opened({ autoRetire: false });
  const pty = launch(f);
  await pty.ready;
  f.send({ op: "reply", frame });
  await expect(pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(pty.exitConfirmed).toBe(false);
  expect(pty.executorAdmission.retirementOutcome()).toBeUndefined();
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
    const owner = new ExecdExecutorService(() => resolve(realExecutor));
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

    const successor = new ExecdExecutorService(() => resolve(realExecutor));
    await successor.prepare(selected, "open");
    if (!retireOwner) throw new Error("The owner was not retired on retry.");
    await retireOwner;
    expect(peers).toHaveLength(3);
    expect(peers[1]!.exitCode).toBe(1);
    const calls = vi.mocked(spawn).mock.calls;
    expect((calls[1]![1] as string[])[1]).not.toBe((calls[2]![1] as string[])[1]);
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
    const service = new ExecdExecutorService(() => resolve(realExecutor));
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
type RealBarrier = Extract<ExecdServiceReply, { type: "epoch-barrier" }>;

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
      PORACODE_CONTROLLED_WINDOWS_EXECD: "1",
      PORACODE_CONTROLLED_WINDOWS_EXECD_PATH: resolve(realExecutor),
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
) {
  const response = await supervisor.request<{ ready: RealReady }>("authority", {
    version: 1,
    action: "prepare",
    authority: journalAuthority(journal),
    storeMode: journal.getExecutorWitness() ? "open" : "create",
  });
  const ready = response.ready;
  crashedExecutors.add(ready.pid);
  if (ready.highestAcceptedEpoch >= journal.authority.rootEpoch)
    journal.reserveEpochAbove(ready.highestAcceptedEpoch);
  return ready;
}

async function reconcileRealExecutor(
  supervisor: ReturnType<typeof realSupervisor>,
  journal: ExecutionCustodyJournal,
  ready: RealReady,
) {
  journal.recordExecutorInstance(ready);
  const selected = journalAuthority(journal);
  const { barrier } = await supervisor.request<{ barrier: RealBarrier }>("authority", {
    version: 1,
    action: "offer",
    authority: selected,
  });
  expect(barrier.serviceNonce).toBe(ready.serviceNonce);
  expect(barrier.executorStoreId).toBe(ready.executorStoreId);
  const outcome = journal.reconcileInventory({
    ...selected,
    executorInstanceId: ready.executorInstanceId,
    executorStoreId: barrier.executorStoreId,
    highestAcceptedEpoch: barrier.highestAcceptedEpoch,
    highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
    items: barrier.items,
  });
  await supervisor.request("authority", { version: 1, action: "open", authority: selected });
  journal.confirmExecutorEpochOpened({ ...selected, executorInstanceId: ready.executorInstanceId });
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
  const exit = once(supervisor.child, "exit");
  expect(supervisor.child.kill("SIGKILL")).toBe(true);
  await exit;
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
      const { barrier, outcome } = await reconcileRealExecutor(successor, journal, next);
      const item = barrier.items.find((entry) => entry.operationId === operationId);
      const retired = item?.state === "retired";
      expect(["retired", "unresolved"]).toContain(item?.state);
      expect(item?.proof).toEqual(
        retired
          ? {
              executorConfirmed: true,
              kernelEmpty: true,
              resourcesJoined: true,
              launchEffectsFenced: true,
            }
          : null,
      );
      expect(outcome.retired).toEqual(retired ? [operationId] : []);
      expect(outcome.unresolved).toEqual(retired ? [] : [operationId]);
      expect(journal.isScopeBlocked(realLaunch(directory).threadId)).toBe(!retired);
      let blocked: unknown;
      if (retired) await launchRealTerminal(successor, journal, next, directory);
      else {
        try {
          journal.prepareControlledLaunch({
            operationId: randomUUID(),
            launch: realLaunch(directory),
          });
        } catch (error) {
          blocked = error;
        }
      }
      expect(retired || (blocked instanceof Error && /claimed/u.test(blocked.message))).toBe(true);
      expect(launchCount(directory)).toBe(retired ? 2 : 1);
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
      await killRealSupervisor(firstSupervisor, first, false);
      copyFileSync(store, backup);
      journal.close();
      journal = realJournal(path);
      const secondSupervisor = realSupervisor(directory);
      const second = await prepareRealExecutor(secondSupervisor, journal);
      await reconcileRealExecutor(secondSupervisor, journal, second);
      expect(journal.authority.rootEpoch).toBeGreaterThan(first.highestAcceptedEpoch + 1);
      await killRealSupervisor(secondSupervisor, second, false);
      journal.close();
      copyFileSync(backup, store);
      journal = realJournal(path);
      const successor = realSupervisor(directory);
      const rolledBack = await prepareRealExecutor(successor, journal);
      expect(rolledBack.executorStoreId).toBe(first.executorStoreId);
      expect(rolledBack.highestAcceptedEpoch).toBe(first.highestAcceptedEpoch + 1);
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
