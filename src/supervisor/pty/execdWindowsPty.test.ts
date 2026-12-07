import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { DEVICE_WORKSPACE_AGENT_KEY_ENV } from "@/shared/deviceWorkspaceAgentProof";
import {
  EXECD_HELPER_VERSION,
  EXECD_INPUT_MAX_BYTES,
  execdRequestSchema,
  type ExecdReply,
} from "@/shared/contracts/execd";
import { ExecdWindowsPty } from "./execdWindowsPty";
import { managedPtyCustody, type ManagedPtyCustody } from "./managedPty";
import { createSupervisorPtyFactory } from "./ptyFactory";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn<typeof spawn>(),
}));

// The fake is a separate Node process with the same private stdin/stdout framing.
// Its IPC channel is test-only and lets tests delay individual protocol events.
const fakeSource = String.raw`
const readline = require("node:readline");
const [serve, nonce, leaseId, controlEpoch] = process.argv.slice(2);
const identity = {v: 1, nonce, leaseId, controlEpoch, executionGeneration: 1, streamGeneration: 1};
const mode = JSON.parse(process.env.EXECD_FAKE_MODE);
let start;
let done = false;
const send = (frame, cb) => process.stdout.write(JSON.stringify({...identity, ...frame}) + "\n", cb);
const ready = () => send({type: "ready", executorVersion: "0.1.0", protocolVersion: 1,
  platform: "win32", arch: process.arch, pid: process.pid,
  bootId: "3b241101-e2bb-4255-8caf-4136c566a962", capabilities: ["windows-conpty-v1"]});
const started = () => send({type: "started", pid: process.pid + 1, creationTicks: "132741234567890123",
  cols: start.cols, rows: start.rows, outputByteCursor: 0});
const retire = (exit = true) => {
  if (done) return;
  done = true;
  send({type: "retired"}, exit ? () => process.exit(0) : undefined);
};
process.on("message", (msg) => {
  if (msg.op === "reply") send(msg.frame);
  if (msg.op === "raw") process.stdout.write(msg.value + "\n");
  if (msg.op === "started") started();
  if (msg.op === "retire") retire(msg.exit !== false);
  if (msg.op === "exit") process.exit(msg.code || 0);
  if (msg.op === "stderr") process.stderr.write(msg.value);
});
readline.createInterface({input: process.stdin}).on("line", (line) => {
  const frame = JSON.parse(line);
  if (process.send) process.send({frame});
  if (frame.type === "start") { start = frame; if (mode.autoStart) started(); }
  if (frame.type === "close" && mode.autoRetire) retire();
}).on("close", () => { if (mode.autoRetire) retire(); });
if (serve !== "--serve") process.exit(2);
if (mode.sendReady) ready();
`;

interface Fixture {
  pty: ExecdWindowsPty;
  child?: ChildProcess;
  frames: Array<Record<string, unknown>>;
  send(value: object): void;
}
const fixtures: Fixture[] = [];
let tempRoot = "";
let fakePath = "";
let realSpawn: typeof spawn;

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true });
  tempRoot = mkdtempSync(join(realpathSync.native("tmp"), "execd-test-"));
  fakePath = join(tempRoot, "fake-execd.cjs");
  writeFileSync(fakePath, fakeSource);
  realSpawn = (await vi.importActual<typeof import("node:child_process")>("node:child_process"))
    .spawn;
});
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    const closing = f.pty.close().catch(() => {});
    if (f.child && f.child.exitCode === null && f.child.signalCode === null) f.child.kill();
    await closing;
  }
  vi.resetAllMocks();
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function fixture({ autoStart = true, autoRetire = true, sendReady = true } = {}): Fixture {
  const frames: Array<Record<string, unknown>> = [];
  const result: Fixture = {
    pty: undefined as unknown as ExecdWindowsPty,
    frames,
    send(value) {
      if (!result.child?.connected) throw new Error("Fake executor is not connected.");
      result.child.send!(value);
    },
  };
  vi.mocked(spawn).mockImplementationOnce((path, args, options) => {
    expect(path).toBe(process.execPath);
    const spawnOptions = options as Parameters<typeof realSpawn>[2];
    const child = realSpawn(process.execPath, [fakePath, ...(args as string[])], {
      ...spawnOptions,
      env: {
        ...spawnOptions?.env,
        EXECD_FAKE_MODE: JSON.stringify({ autoStart, autoRetire, sendReady }),
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    result.child = child;
    child.on("message", (value: { frame?: Record<string, unknown> }) => {
      if (value.frame) frames.push(value.frame);
    });
    return child as ReturnType<typeof spawn>;
  });
  result.pty = new ExecdWindowsPty(
    "fixture.exe",
    ["arg"],
    {
      cols: 80,
      rows: 24,
      cwd: tempRoot,
      env: {
        SELECTED_PROVIDER_SECRET: "fixture-value",
        [DEVICE_WORKSPACE_AGENT_KEY_ENV]: "host-key",
        [DEVICE_WORKSPACE_AGENT_KEY_ENV.toLowerCase()]: "host-key-lowercase",
        [DEVICE_WORKSPACE_AGENT_KEY_ENV.replace("PORACODE", "Poracode")]: "host-key-mixed",
      },
      flowControlPause: "PAUSE_Ж",
      flowControlResume: "RESUME_Ж",
    },
    process.execPath,
  );
  fixtures.push(result);
  return result;
}

async function waitForFrame(f: Fixture, type: string, count = 1): Promise<void> {
  await vi.waitFor(() =>
    expect(f.frames.filter((frame) => frame.type === type)).toHaveLength(count),
  );
}

const realExecutorPath = process.env.PORACODE_EXECD_TEST_EXECUTABLE;
function requireRealExecutor(path: string | undefined): string {
  if (!path || !statSync(path, { throwIfNoEntry: false })?.isFile())
    throw new Error("PORACODE_EXECD_TEST_EXECUTABLE must name an existing executable file.");
  return path;
}

it.runIf(realExecutorPath !== undefined)(
  "runs a controlled Windows PTY through the real executor and ConPTY",
  async () => {
    const executable = resolvePath(requireRealExecutor(realExecutorPath));
    if (process.platform !== "win32")
      throw new Error("Real executor integration requires Windows.");
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    if (!systemRoot) throw new Error("Windows test paths are unavailable.");
    const command = join(systemRoot, "System32", "cmd.exe");
    const staged =
      basename(executable) === "execd-v1.exe" &&
      basename(dirname(executable)) === `win32-${process.arch}` &&
      basename(dirname(dirname(executable))) === "execd";
    const marker = "EXECD_REAL_CONPTY_MARKER";
    const frames: ExecdReply[] = [];
    const events: string[] = [];
    const wireErrors: string[] = [];
    const spawned: ChildProcessWithoutNullStreams[] = [];
    const outputStates: Array<{ confirmed: boolean; closed: boolean }> = [];
    let output = "";
    let wireBuffer = "";
    let closed = false;
    let executorClosed = false;
    let executorStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let retirementState:
      | { confirmed: boolean | undefined; closed: boolean; executorClosed: boolean }
      | undefined;
    let exitState:
      | { code: number; confirmed: boolean; closed: boolean; executorClosed: boolean }
      | undefined;
    let instance: ExecdWindowsPty | undefined;
    let custody: ManagedPtyCustody | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(
          new Error(
            `Real executor deadline exceeded after ${frames.map((f) => f.type).join(", ")}`,
          ),
        );
      }, 12_000);
    });

    vi.stubEnv("PORACODE_CONTROLLED_WINDOWS_EXECD", "1");
    vi.stubEnv("PORACODE_CONTROLLED_WINDOWS_EXECD_PATH", staged ? "" : executable);
    vi.mocked(spawn).mockImplementationOnce((path, args, options) => {
      const child = realSpawn(
        path,
        args as string[],
        options as Parameters<typeof realSpawn>[2],
      ) as ChildProcessWithoutNullStreams;
      spawned.push(child);
      child.stdout.on("data", (chunk: Buffer) => {
        wireBuffer += chunk.toString("utf8");
        let newline = wireBuffer.indexOf("\n");
        while (newline !== -1) {
          const line = wireBuffer.slice(0, newline);
          wireBuffer = wireBuffer.slice(newline + 1);
          try {
            const frame = JSON.parse(line) as ExecdReply;
            frames.push(frame);
            if (frame.type === "retired") {
              queueMicrotask(() => {
                retirementState = { confirmed: instance?.exitConfirmed, closed, executorClosed };
              });
            }
          } catch (error) {
            wireErrors.push(String(error));
          }
          newline = wireBuffer.indexOf("\n");
        }
      });
      child.once("close", (code, signal) => {
        executorClosed = true;
        executorStatus = { code, signal };
      });
      return child as ReturnType<typeof spawn>;
    });

    try {
      const admitted = createSupervisorPtyFactory(
        staged ? { resourcesDirectory: dirname(dirname(dirname(executable))) } : {},
      )(
        command,
        ["/d", "/q", "/c", `echo ${marker}&exit /b 23`],
        { cols: 80, rows: 24, cwd: tempRoot, env: { SystemRoot: systemRoot, ComSpec: command } },
        { kind: "windows", path: tempRoot },
        true,
      );
      custody = managedPtyCustody(admitted);
      expect(admitted).toBeInstanceOf(ExecdWindowsPty);
      if (!(admitted instanceof ExecdWindowsPty)) throw new Error("Factory did not select execd.");
      const pty = (instance = admitted);
      expect(custody).toBe(pty);
      pty.onData((data) => {
        events.push("data");
        output += data;
        outputStates.push({ confirmed: pty.exitConfirmed, closed });
      });
      pty.onExit(({ exitCode }) => {
        events.push("exit");
        exitState = { code: exitCode, confirmed: pty.exitConfirmed, closed, executorClosed };
      });
      void pty.closed.then(() => {
        closed = true;
        events.push("closed");
      });
      expect(pty.exitConfirmed).toBe(false);
      expect(closed).toBe(false);
      await Promise.race([pty.ready, deadline]);
      expect(pty.pid).toBeGreaterThan(0);
      await Promise.race([pty.closed, deadline]);

      expect(spawn).toHaveBeenCalledOnce();
      expect(vi.mocked(spawn).mock.calls[0]![0]).toBe(resolvePath(executable));
      expect(executorStatus).toEqual({ code: 0, signal: null });
      expect(retirementState).toEqual({ confirmed: false, closed: false, executorClosed: false });
      expect(exitState).toEqual({ code: 23, confirmed: true, closed: false, executorClosed: true });
      expect(pty.exitConfirmed).toBe(true);
      expect(events.slice(-2)).toEqual(["exit", "closed"]);
      expect(events.slice(0, -2).length).toBeGreaterThan(0);
      expect(events.slice(0, -2).every((event) => event === "data")).toBe(true);
      expect(outputStates.every((state) => !state.confirmed && !state.closed)).toBe(true);
      expect(output).toContain(marker);
      expect(frames.slice(0, 2).map((frame) => frame.type)).toEqual(["ready", "started"]);
      expect(frames.slice(-2).map((frame) => frame.type)).toEqual(["exited", "retired"]);
      const outputFrames = frames.slice(2, -2);
      expect(outputFrames.length).toBeGreaterThan(0);
      expect(outputFrames.every((frame) => frame.type === "output")).toBe(true);
      expect(
        Buffer.concat(
          outputFrames.flatMap((frame) =>
            frame.type === "output" ? [Buffer.from(frame.data, "base64")] : [],
          ),
        ).toString("utf8"),
      ).toBe(output);
      expect(wireErrors).toEqual([]);
      expect(wireBuffer).toBe("");
      await expect(pty.close()).resolves.toBeUndefined();
    } finally {
      clearTimeout(deadlineTimer!);
      await custody?.close().catch(() => {});
      for (const child of spawned) {
        if (executorClosed) continue;
        const stopped = new Promise<void>((resolveStopped) => {
          const timer = setTimeout(resolveStopped, 2_000);
          child.once("close", () => {
            clearTimeout(timer);
            resolveStopped();
          });
        });
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await stopped;
      }
      vi.unstubAllEnvs();
    }
  },
  20_000,
);

it("rejects invalid real executor paths instead of skipping the configured integration", () => {
  expect(requireRealExecutor(fakePath)).toBe(fakePath);
  for (const path of [undefined, "", tempRoot, join(tempRoot, "missing.exe")])
    expect(() => requireRealExecutor(path)).toThrow("must name an existing executable file");
});

const requestIdentity = {
  v: 1,
  nonce: "a".repeat(48),
  leaseId: "3b241101-e2bb-4255-8caf-4136c566a962",
  controlEpoch: "3b241101-e2bb-4255-8caf-4136c566a962",
  executionGeneration: 1,
  streamGeneration: 1,
};
const validStart = {
  ...requestIdentity,
  type: "start",
  command: "cmd.exe",
  args: ["", "/c"],
  cwd: "C:\\work",
  env: { VALID: "", "unicode-Ж": "value" },
  cols: 80,
  rows: 24,
};

it("accepts a Rust-compatible start request", () => {
  expect(execdRequestSchema.safeParse(validStart).success).toBe(true);
});

it.each([
  ["empty command", { command: "" }],
  ["NUL in command", { command: "cmd\0.exe" }],
  ["NUL in argument", { args: ["before\0after"] }],
  ["empty cwd", { cwd: "" }],
  ["NUL in cwd", { cwd: "C:\\work\0bad" }],
  ["empty environment key", { env: { "": "value" } }],
  ["equals in environment key", { env: { "BAD=KEY": "value" } }],
  ["NUL in environment key", { env: { "BAD\0KEY": "value" } }],
  ["NUL in environment value", { env: { VALID: "before\0after" } }],
])("rejects a start request with %s", (_label, changes) => {
  expect(execdRequestSchema.safeParse({ ...validStart, ...changes }).success).toBe(false);
});

it("enforces Rust's input byte limit and canonical base64 padding", () => {
  const request = { ...requestIdentity, type: "input", inputSeq: 1 };
  for (const size of [0, 1, 2, 65_535, 65_536]) {
    const data = Buffer.alloc(size).toString("base64");
    expect(execdRequestSchema.safeParse({ ...request, data }).success).toBe(true);
  }
  for (const size of [65_537, 65_538, 65_540]) {
    const data = Buffer.alloc(size).toString("base64");
    expect(execdRequestSchema.safeParse({ ...request, data }).success).toBe(false);
  }
  for (const data of ["AB==", "AAB=", "!"])
    expect(execdRequestSchema.safeParse({ ...request, data }).success).toBe(false);
});

it("rejects an invalid executor launch before spawning", () => {
  expect(
    () =>
      new ExecdWindowsPty(
        "cmd.exe",
        [],
        { cwd: tempRoot, env: { "BAD=KEY": "value" } },
        process.execPath,
      ),
  ).toThrow("Unsupported or oversized Windows executor PTY launch options");
  expect(spawn).not.toHaveBeenCalled();
});

it("reports a missing executor once without disclosing its path", async () => {
  vi.mocked(spawn).mockImplementationOnce(
    (path, args, options) =>
      realSpawn(path, args as string[], options as Parameters<typeof realSpawn>[2]) as ReturnType<
        typeof spawn
      >,
  );
  const pty = new ExecdWindowsPty(
    "cmd.exe",
    [],
    { cwd: tempRoot, env: {} },
    join(tempRoot, "private-missing-executor.exe"),
  );
  const output: string[] = [];
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  pty.onData((data) => {
    output.push(data);
    expect(() => pty.write("late")).toThrow("no input was accepted");
  });
  pty.onExit(onExit);
  await expect(pty.ready).rejects.toThrow("executor could not start");
  await pty.closed;
  expect(output).toEqual(["\r\n[poracode] Windows PTY executor could not start.\r\n"]);
  expect(pty.exitConfirmed).toBe(true);
  expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 });
});

it("does not fall back after an admitted executor fails to start", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  vi.stubEnv("PORACODE_CONTROLLED_WINDOWS_EXECD", "1");
  vi.stubEnv("PORACODE_CONTROLLED_WINDOWS_EXECD_PATH", process.execPath);
  vi.mocked(spawn).mockImplementationOnce(
    (_path, args, options) =>
      realSpawn(
        join(tempRoot, "missing-executor.exe"),
        args as string[],
        options as Parameters<typeof realSpawn>[2],
      ) as ReturnType<typeof spawn>,
  );
  try {
    const pty = createSupervisorPtyFactory()(
      "fixture.exe",
      [],
      { cols: 80, rows: 24, cwd: tempRoot, env: {} },
      { kind: "windows", path: tempRoot },
      true,
    );
    expect(pty).toBeInstanceOf(ExecdWindowsPty);
    const executor = pty as ExecdWindowsPty;
    await expect(executor.ready).rejects.toThrow("executor could not start");
    await executor.closed;
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.unstubAllEnvs();
  }
});

it("cancels synchronously before spawning and confirms the absence of a process", async () => {
  const f = fixture();
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onExit(onExit);
  await f.pty.close();
  await expect(f.pty.ready).rejects.toThrow("cancelled");
  expect(spawn).not.toHaveBeenCalled();
  expect(f.pty.exitConfirmed).toBe(true);
  expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: 0 });
});

it("reconciles post-start resize and flow control before replaying startup input", async () => {
  const f = fixture({ autoStart: false });
  f.pty.write("first");
  await waitForFrame(f, "start");
  const start = f.frames[0]!;
  expect(start).toMatchObject({
    command: "fixture.exe",
    args: ["arg"],
    cols: 80,
    rows: 24,
    env: { SELECTED_PROVIDER_SECRET: "fixture-value" },
  });
  expect(start.env).toEqual({ SELECTED_PROVIDER_SECRET: "fixture-value" });
  const spawnOptions = vi.mocked(spawn).mock.calls[0]![2] as { env: Record<string, string> };
  expect(spawnOptions.env).not.toHaveProperty("SELECTED_PROVIDER_SECRET");
  expect(spawnOptions.env).not.toHaveProperty(DEVICE_WORKSPACE_AGENT_KEY_ENV);
  expect((vi.mocked(spawn).mock.calls[0]![1] as string[])[0]).toBe("--serve");
  f.pty.resize(111, 33);
  f.pty.handleFlowControl = true;
  f.pty.write("PAUSE_Ж");
  f.pty.write(Buffer.from("PAUSE_Ж"));
  f.send({ op: "started" });
  await f.pty.ready;
  await waitForFrame(f, "input", 2);
  expect(f.frames.map((frame) => frame.type)).toEqual([
    "start",
    "resize",
    "pause",
    "input",
    "input",
  ]);
  expect(f.frames[1]).toMatchObject({ cols: 111, rows: 33 });
  expect(
    f.frames
      .slice(3)
      .map((frame) => [frame.inputSeq, Buffer.from(frame.data as string, "base64").toString()]),
  ).toEqual([
    [1, "first"],
    [2, "PAUSE_Ж"],
  ]);
  f.pty.write("RESUME_Ж");
  await waitForFrame(f, "resume");
  await f.pty.close();
});

it("accepts large input atomically, splits it, and refuses an oversized write without a prefix", async () => {
  const f = fixture();
  expect(() => f.pty.write(Buffer.alloc(EXECD_INPUT_MAX_BYTES + 1))).toThrow(
    "startup input queue is full",
  );
  const accepted = Buffer.alloc(100_000, 65);
  f.pty.write(accepted);
  await f.pty.ready;
  await waitForFrame(f, "input", 3);
  const input = f.frames.filter((frame) => frame.type === "input");
  const chunks = input.map((frame) => Buffer.from(frame.data as string, "base64"));
  expect(chunks.every((chunk) => chunk.length <= 64 * 1024)).toBe(true);
  expect(Buffer.concat(chunks)).toEqual(accepted);
  expect(input.map((frame) => frame.inputSeq)).toEqual([1, 2, 3]);
  await f.pty.close();
});

it("bounds the number of startup input chunks", async () => {
  const f = fixture();
  for (let index = 0; index < 4096; index++) f.pty.write("x");
  expect(() => f.pty.write("overflow")).toThrow("startup input queue is full");
  await f.pty.close();
  expect(spawn).not.toHaveBeenCalled();
});

it("does not confirm a start in flight until the executor retires and closes", async () => {
  const f = fixture({ autoStart: false, autoRetire: false });
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onExit(onExit);
  await waitForFrame(f, "start");
  const closing = f.pty.close();
  await expect(f.pty.ready).rejects.toThrow("cancelled");
  await waitForFrame(f, "close");
  f.send({ op: "retire", exit: false });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.pty.exitConfirmed).toBe(false);
  expect(onExit).not.toHaveBeenCalled();
  f.send({ op: "exit" });
  await closing;
  expect(f.pty.exitConfirmed).toBe(true);
});

it("decodes split UTF-8 output before exit and requires retirement plus process closure", async () => {
  const f = fixture({ autoRetire: false });
  const events: string[] = [];
  f.pty.onData((data) => events.push(data));
  f.pty.onExit(({ exitCode }) => events.push(`exit:${exitCode}`));
  await f.pty.ready;
  f.send({ op: "stderr", value: "private stderr" });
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
  await vi.waitFor(() =>
    expect(() => f.pty.resize(90, 30)).toThrow("Cannot resize a pty that has already exited"),
  );
  expect(() => f.pty.write("late")).toThrow("no input was accepted");
  expect(() => f.pty.pause()).toThrow("has exited");
  expect(() => f.pty.resume()).toThrow("has exited");
  expect(() => f.pty.clear()).toThrow("has exited");
  f.send({ op: "retire", exit: false });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.pty.exitConfirmed).toBe(false);
  expect(events).toEqual(["A", "€"]);
  f.send({ op: "exit" });
  await f.pty.closed;
  expect(f.pty.exitConfirmed).toBe(true);
  expect(events).toEqual(["A", "€", "exit:7"]);
});

it("sends close once and waits for retirement before publishing exit", async () => {
  const f = fixture({ autoRetire: false });
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onExit(onExit);
  await f.pty.ready;
  const first = f.pty.close();
  expect(f.pty.close()).toBe(first);
  await waitForFrame(f, "close");
  expect(f.pty.exitConfirmed).toBe(false);
  expect(onExit).not.toHaveBeenCalled();
  f.send({ op: "retire" });
  await first;
  expect(f.pty.exitConfirmed).toBe(true);
  expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: 0 });
});

it("allows a peer to confirm retirement after three and a half seconds", async () => {
  const f = fixture({ autoRetire: false });
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onExit(onExit);
  await f.pty.ready;
  const closing = f.pty.close();
  await waitForFrame(f, "close");
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  expect(f.child?.exitCode).toBeNull();
  expect(f.child?.signalCode).toBeNull();
  expect(f.pty.exitConfirmed).toBe(false);
  expect(onExit).not.toHaveBeenCalled();
  f.send({ op: "retire" });
  await expect(closing).resolves.toBeUndefined();
  expect(f.pty.exitConfirmed).toBe(true);
  expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: 0 });
}, 10_000);

it("waits six seconds after EOF before killing an unconfirmed executor", async () => {
  const f = fixture({ autoRetire: false });
  await f.pty.ready;
  const child = f.child!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const kill = vi.spyOn(child, "kill").mockImplementation(() => true);
  try {
    const closing = f.pty.close();
    vi.advanceTimersByTime(1_999);
    expect(child.stdin?.writableEnded).toBe(false);
    vi.advanceTimersByTime(1);
    expect(child.stdin?.writableEnded).toBe(true);
    vi.advanceTimersByTime(5_999);
    expect(kill).not.toHaveBeenCalled();
    expect(f.pty.exitConfirmed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    await expect(closing).rejects.toThrow("retirement remains unconfirmed");
    expect(f.pty.exitConfirmed).toBe(false);
  } finally {
    kill.mockRestore();
    vi.useRealTimers();
  }
  f.send({ op: "retire" });
  await f.pty.closed;
});

it("flushes an incomplete UTF-8 sequence before a cancellation exit", async () => {
  const f = fixture();
  const events: string[] = [];
  f.pty.onData((data) => events.push(data));
  f.pty.onExit(({ exitCode }) => events.push(`exit:${exitCode}`));
  await f.pty.ready;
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
  await f.pty.close();
  expect(events).toEqual(["A", "�", "exit:0"]);
});

it("fences input from a final decoder callback after natural exit", async () => {
  const f = fixture({ autoRetire: false });
  const errors: string[] = [];
  f.pty.onData(() => {
    try {
      f.pty.write("late");
    } catch (error) {
      errors.push((error as Error).message);
    }
  });
  await f.pty.ready;
  f.send({ op: "reply", frame: { type: "output", fromByte: 0, toByte: 1, data: "4g==" } });
  f.send({ op: "reply", frame: { type: "exited", exitCode: 0 } });
  await vi.waitFor(() => expect(errors).toEqual(["Terminal is closing; no input was accepted."]));
  f.send({ op: "retire" });
  await f.pty.closed;
  expect(f.frames.some((frame) => frame.type === "input")).toBe(false);
});

it("cancels before the handshake using process closure without claiming a start", async () => {
  const f = fixture({ sendReady: false, autoRetire: false });
  await vi.waitFor(() => expect(f.child?.pid).toBeTypeOf("number"));
  const closing = f.pty.close();
  await expect(f.pty.ready).rejects.toThrow("cancelled");
  expect(f.pty.exitConfirmed).toBe(false);
  f.send({ op: "exit" });
  await closing;
  expect(f.pty.exitConfirmed).toBe(true);
  expect(f.frames).toEqual([]);
});

it.each([
  ["malformed", { op: "raw", value: "{broken" }],
  [
    "version",
    {
      op: "reply",
      frame: {
        type: "started",
        v: 2,
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "nonce",
    {
      op: "reply",
      frame: {
        type: "started",
        nonce: "b".repeat(48),
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "generation",
    {
      op: "reply",
      frame: {
        type: "started",
        executionGeneration: 2,
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "stream generation",
    {
      op: "reply",
      frame: {
        type: "started",
        streamGeneration: 2,
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "lease",
    {
      op: "reply",
      frame: {
        type: "started",
        leaseId: "3b241101-e2bb-4255-8caf-4136c566a962",
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "epoch",
    {
      op: "reply",
      frame: {
        type: "started",
        controlEpoch: "3b241101-e2bb-4255-8caf-4136c566a962",
        pid: 3,
        creationTicks: "132741234567890123",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
  [
    "numeric creation time",
    {
      op: "reply",
      frame: {
        type: "started",
        pid: 3,
        creationTicks: 123,
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
    },
  ],
])("fails a %s frame without falsely confirming retirement", async (_name, message) => {
  const f = fixture({ autoStart: false, autoRetire: false });
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onExit(onExit);
  await waitForFrame(f, "start");
  f.send(message);
  await expect(f.pty.ready).rejects.toThrow("protocol");
  f.send({ op: "exit", code: 9 });
  await expect(f.pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(f.pty.exitConfirmed).toBe(false);
  expect(onExit).not.toHaveBeenCalled();
});

it.each([
  ["older helper version", { executorVersion: "0.0.9" }],
  ["newer helper version", { executorVersion: "0.1.1" }],
  ["future protocol", { protocolVersion: 2 }],
  ["missing capability", { capabilities: [] }],
  ["wrong architecture", { arch: process.arch === "x64" ? "arm64" : "x64" }],
])("fails the selected executor handshake for %s before starting", async (_name, changes) => {
  const f = fixture({ sendReady: false, autoRetire: false });
  await vi.waitFor(() => expect(f.child?.pid).toBeTypeOf("number"));
  f.send({
    op: "reply",
    frame: {
      type: "ready",
      executorVersion: EXECD_HELPER_VERSION,
      protocolVersion: 1,
      platform: "win32",
      arch: process.arch,
      pid: f.child!.pid,
      bootId: "3b241101-e2bb-4255-8caf-4136c566a962",
      capabilities: ["windows-conpty-v1"],
      ...changes,
    },
  });
  await expect(f.pty.ready).rejects.toThrow("Windows PTY executor");
  f.send({ op: "exit", code: 9 });
  await f.pty.close();
  expect(f.frames).toEqual([]);
  expect(f.pty.exitConfirmed).toBe(true);
});

it("rejects an oversized frame without confirming retirement", async () => {
  const f = fixture({ autoStart: false, autoRetire: false });
  await waitForFrame(f, "start");
  f.send({ op: "raw", value: "a".repeat(1024 * 1024) });
  await expect(f.pty.ready).rejects.toThrow("frame exceeds its limit");
  f.send({ op: "exit", code: 9 });
  await expect(f.pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(f.pty.exitConfirmed).toBe(false);
});

it("fails a discontinuous output cursor and a dead executor without false retirement", async () => {
  const f = fixture({ autoRetire: false });
  const output: string[] = [];
  f.pty.onData((data) => output.push(data));
  await f.pty.ready;
  f.send({ op: "reply", frame: { type: "output", fromByte: 1, toByte: 2, data: "QQ==" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  f.send({ op: "exit", code: 9 });
  await expect(f.pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(output).toEqual(["\r\n[poracode] Windows PTY executor output cursor differs.\r\n"]);
  expect(f.pty.exitConfirmed).toBe(false);
});

it("reports one sanitized executor failure while preserving input and exit fencing", async () => {
  const f = fixture({ autoRetire: false });
  const output: string[] = [];
  const onExit = vi.fn<(event: { exitCode: number; signal?: number }) => void>();
  f.pty.onData((data) => {
    output.push(data);
    expect(() => f.pty.write("late")).toThrow("no input was accepted");
  });
  f.pty.onExit(onExit);
  await f.pty.ready;
  f.send({
    op: "reply",
    frame: { type: "error", code: "launch", detail: "private executor detail\nsecret" },
  });
  f.send({
    op: "reply",
    frame: { type: "error", code: "control", detail: "another secret" },
  });
  await vi.waitFor(() => expect(output).toHaveLength(1));
  f.send({ op: "exit", code: 9 });
  await expect(f.pty.close()).rejects.toThrow("retirement remains unconfirmed");
  expect(output).toEqual(["\r\n[poracode] Windows PTY executor refused launch.\r\n"]);
  expect(f.pty.exitConfirmed).toBe(false);
  expect(onExit).not.toHaveBeenCalled();
  expect(f.frames.some((frame) => frame.type === "input")).toBe(false);
});

it("bounds the ready handshake at five seconds", async () => {
  const f = fixture({ sendReady: false });
  await expect(f.pty.ready).rejects.toThrow("ready handshake timed out");
  await f.pty.close();
  expect(f.pty.exitConfirmed).toBe(true);
}, 8_000);
