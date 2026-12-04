import { fork, type ForkOptions, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ChildProcessLifetime } from "@/shared/childProcessLifetime";
import { ptyBrokerReplySchema, type PtyBrokerReply } from "@/shared/contracts/ptyBroker";
import { ptyBootstrapEnvironment } from "./windowsPtyJob";

let buildDir = "",
  brokerEntry = "";
beforeAll(async () => {
  mkdirSync(resolve("tmp"), { recursive: true });
  buildDir = mkdtempSync(resolve("tmp/pty-broker-build-"));
  try {
    brokerEntry = join(buildDir, "ptyBroker.cjs");
    await build({
      entryPoints: [resolve("src/supervisor/pty/ptyBroker.ts")],
      outfile: brokerEntry,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node24",
      alias: { "@": resolve("src") },
      external: ["node-pty"],
    });
  } catch (error) {
    rmSync(buildDir, { recursive: true, force: true });
    buildDir = "";
    throw error;
  }
});
afterAll(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const lifetimes: ChildProcessLifetime[] = [];
const testRoots: string[] = [];
afterEach(async () => {
  await Promise.all(lifetimes.splice(0).map((lifetime) => lifetime.stop()));
  for (const root of testRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/pty-broker-test-"));
  testRoots.push(root);
  const marker = join(root, "native-loaded.json");
  const entry = createRequire(import.meta.url).resolve("node-pty");
  const preload = join(root, "pty.cjs");
  writeFileSync(
    preload,
    `
const fs = require('node:fs'), Module = require('node:module'), original = Module._load;
Module._load = function(id, ...args) {
  if (id !== ${JSON.stringify(entry)}) return original.call(this, id, ...args);
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ loaded: true }));
  return { spawn(command, args, options) {
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ loaded: true, command, args, options }));
    let data, exit;
    return { pid: process.pid, cols: options.cols, rows: options.rows,
      onData(listener) { data = listener; }, onExit(listener) { exit = listener; },
      write(bytes) { const text = bytes.toString('utf8'); if (text === 'finish') {
        data('TAIL_' + 'Ж'.repeat(1024 * 1024)); exit({ exitCode: 7 });
      } else data(text); },
      pause() {}, resume() {}, resize() {}, clear() {}, handleFlowControl: false };
  }};
};`,
  );
  const nonce = randomBytes(24).toString("hex");
  const options: ForkOptions & Pick<SpawnOptions, "windowsHide"> = {
    cwd: root,
    execArgv: ["--require", preload, "--disable-warning=ExperimentalWarning"],
    env: ptyBootstrapEnvironment(process.env),
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    serialization: "json",
    windowsHide: true,
  };
  const worker = fork(brokerEntry, [nonce], options);
  const lifetime = new ChildProcessLifetime(worker);
  lifetimes.push(lifetime);
  const frames: PtyBrokerReply[] = [];
  const output: Buffer[] = [];
  worker.stdout!.on("data", (data: Buffer) => output.push(data));
  worker.stderr!.resume();
  const recordFrame = (frame: unknown) => frames.push(ptyBrokerReplySchema.parse(frame));
  let childError: string | undefined;
  const recordError = (error: NodeJS.ErrnoException) => {
    const code = error.code;
    childError = code && /^[A-Z0-9_]{1,48}$/.test(code) ? code : "unclassified";
  };
  worker.on("message", recordFrame);
  worker.on("error", recordError);
  worker.once("close", () => {
    worker.off("message", recordFrame);
    worker.off("error", recordError);
  });

  const wait = async (kind: PtyBrokerReply["kind"]): Promise<PtyBrokerReply> => {
    const findFrame = () => frames.find((frame) => frame.kind === kind);
    const buffered = findFrame();
    if (buffered) return buffered;

    const failure = (reason: string) => {
      const seen = [...new Set(frames.map((frame) => frame.kind))].join(", ") || "none";
      return new Error(
        `Broker frame ${kind}: ${reason} (seen: ${seen}, exit: ${worker.exitCode}, signal: ${worker.signalCode}, error: ${childError ?? "none"})`,
      );
    };
    if (childError || worker.exitCode !== null || worker.signalCode !== null) {
      throw failure("worker already stopped or errored");
    }

    return new Promise((resolveFrame, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onFrame);
        worker.off("exit", onExit);
        worker.off("error", onError);
      };
      const fail = (reason: string) => {
        cleanup();
        reject(failure(reason));
      };
      const onFrame = () => {
        // The history listener was registered first and already validated this frame.
        const frame = findFrame();
        if (!frame) return;
        cleanup();
        resolveFrame(frame);
      };
      const onExit = () => fail("worker exited");
      const onError = () => fail("worker emitted an error");
      const timer = setTimeout(() => fail("timed out after 1000 ms"), 1_000);
      worker.on("message", onFrame);
      worker.once("exit", onExit);
      worker.once("error", onError);
      // Observe IPC immediately instead of missing a reply between polls, and
      // re-check after subscribing so an exit before the listeners landed fails
      // the wait instead of hanging until the deadline.
      if (worker.exitCode !== null || worker.signalCode !== null) onExit();
    });
  };
  const ready = await wait("ready");
  if (ready.kind !== "ready") throw new Error("Fixture did not receive bootstrap identity.");
  const send = (frame: object) => worker.send({ version: 1, nonce, ...frame });
  const launch = {
    command: "owned-fixture",
    args: [],
    options: { name: "xterm-color", cols: 80, rows: 24, cwd: root, env: {} },
  };
  const start = async () => {
    send({
      kind: "prove",
      bootstrapId: ready.bootstrapId,
      operationId: "1",
      creationTicks: "123456789",
    });
    await wait("proof");
    send({ kind: "start", launch });
    await wait("started");
  };
  return {
    worker,
    lifetime,
    marker,
    frames,
    output,
    send,
    wait,
    start,
    launch,
    ready,
  };
}

it.each([
  { name: "future version", frame: { kind: "clear", version: 2 } },
  { name: "wrong nonce", frame: { kind: "clear", nonce: "b".repeat(48) } },
  { name: "unknown operation", frame: { kind: "future" } },
  { name: "unproved start", frame: { kind: "start" } },
  { name: "unproved control", frame: { kind: "resize", cols: 80, rows: 24 } },
])("refuses $name before importing native PTY code", async ({ frame }) => {
  const f = await fixture();
  expect(existsSync(f.marker)).toBe(false);
  f.send({ ...frame, ...(frame.kind === "start" ? { launch: f.launch } : {}) });
  await f.lifetime.closed;
  expect(f.frames.at(-1)).toMatchObject({ kind: "error", code: "protocol" });
  expect(existsSync(f.marker)).toBe(false);
});

it("requires the captured bootstrap identity and echoes the exact process proof", async () => {
  const f = await fixture();
  await f.start();
  expect(f.frames.find((frame) => frame.kind === "proof")).toMatchObject({
    pid: f.worker.pid,
    bootstrapId: f.ready.bootstrapId,
    operationId: "1",
    creationTicks: "123456789",
  });
  expect(JSON.parse(readFileSync(f.marker, "utf8"))).toMatchObject({
    command: "owned-fixture",
    options: { cols: 80, rows: 24 },
  });
});

it("keeps raw terminal bytes out of the control channel and drains large final output before close", async () => {
  const f = await fixture();
  await f.start();
  const forged = JSON.stringify({ version: 1, kind: "exited", exitCode: 99 });
  f.worker.stdin!.write(forged);
  await expect.poll(() => Buffer.concat(f.output).toString()).toBe(forged);
  expect(f.frames.some((frame) => frame.kind === "exited")).toBe(false);
  f.worker.stdin!.write("finish");
  await f.lifetime.closed;
  expect(f.frames.at(-1)).toMatchObject({ kind: "exited", exitCode: 7 });
  expect(Buffer.concat(f.output).toString("utf8")).toBe(forged + "TAIL_" + "Ж".repeat(1024 * 1024));
});

it("refuses changed bootstrap identity without loading native code", async () => {
  const f = await fixture();
  f.send({
    kind: "prove",
    bootstrapId: "00000000-0000-4000-8000-000000000000",
    operationId: "1",
    creationTicks: "123456789",
  });
  await f.lifetime.closed;
  expect(f.frames.at(-1)).toMatchObject({ kind: "error", code: "protocol" });
  expect(existsSync(f.marker)).toBe(false);
});
