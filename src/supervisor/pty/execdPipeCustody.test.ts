import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processEnvRecord } from "../processEnv";
import {
  EXECD_PIPE_CUSTODY_CAPABILITY,
  clearExecdPipeCustody,
  execdAdvertisesPipeCustody,
  execdPipeCustodyInstalled,
  installExecdPipeCustody,
  spawnManagedPipeProcess,
  type ExecdPipeLaunchSpec,
  type ManagedPipeProcess,
} from "./execdPipeCustody";

const active: ManagedPipeProcess[] = [];

function pipeSpec(overrides: Partial<ExecdPipeLaunchSpec> = {}): ExecdPipeLaunchSpec {
  return {
    command: process.execPath,
    args: ["-e", "process.stdin.pipe(process.stdout)"],
    cwd: process.cwd(),
    env: processEnvRecord(),
    label: "managed-pipe-test",
    gracefulShutdownMs: 1_000,
    ...overrides,
  };
}

function launch(overrides: Partial<ExecdPipeLaunchSpec> = {}): ManagedPipeProcess {
  const managed = spawnManagedPipeProcess(pipeSpec(overrides));
  active.push(managed);
  return managed;
}

function capture(stream: Readable): { text: () => string } {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text += chunk;
  });
  return { text: () => text };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function fakeManagedPipeProcess(): ManagedPipeProcess {
  return {
    pid: 424_242,
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    stdout: Readable.from([]),
    stderr: Readable.from([]),
    exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
    kill: () => {},
    retire: () => Promise.resolve(),
  };
}

afterEach(async () => {
  clearExecdPipeCustody();
  const pending = active.splice(0);
  await Promise.allSettled(pending.map((managed) => managed.retire()));
});

describe("managed stdio pipes", () => {
  it("round-trips stdin to stdout and leaves stderr clean", async () => {
    const managed = launch({
      args: ["-e", 'process.stdin.on("data", (chunk) => process.stdout.write("echo:" + chunk));'],
    });
    expect(managed.pid).toBeGreaterThan(0);
    const stdout = capture(managed.stdout);
    const stderr = capture(managed.stderr);

    managed.stdin.write("ping\n");

    await expect.poll(() => stdout.text(), { timeout: 5_000 }).toContain("echo:ping");
    expect(stderr.text()).toBe("");
    await managed.retire();
    await managed.retire();
    expect(managed.stdin.writableEnded || managed.stdin.destroyed).toBe(true);
  });

  it("captures stderr independently of stdout", async () => {
    const managed = launch({
      args: [
        "-e",
        [
          'process.stdout.write("stdout-line\\n");',
          'process.stderr.write("stderr-line\\n");',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      ],
    });
    const stdout = capture(managed.stdout);
    const stderr = capture(managed.stderr);

    await expect.poll(() => stderr.text(), { timeout: 5_000 }).toContain("stderr-line");
    expect(stdout.text()).toContain("stdout-line");
  });

  it("kill() after the child exits never signals a recycled process group", async () => {
    const managed = launch({ args: ["-e", "process.exit(0)"] });
    await expect(managed.exitPromise).resolves.toEqual({ exitCode: 0, signal: null });

    const killSpy = vi.spyOn(process, "kill");
    try {
      managed.kill("SIGTERM");
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});

describe.skipIf(process.platform === "win32")("POSIX process-group custody", () => {
  it("retires gracefully when the child handles SIGTERM", async () => {
    const managed = launch({
      args: [
        "-e",
        [
          'process.on("SIGTERM", () => { process.stderr.write("graceful-exit\\n"); process.exit(0); });',
          'process.stdout.write("ready\\n");',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      ],
      gracefulShutdownMs: 5_000,
    });
    const stdout = capture(managed.stdout);
    const stderr = capture(managed.stderr);

    await expect.poll(() => stdout.text(), { timeout: 5_000 }).toContain("ready");
    await managed.retire();

    await expect(managed.exitPromise).resolves.toEqual({ exitCode: 0, signal: null });
    await expect.poll(() => stderr.text(), { timeout: 5_000 }).toContain("graceful-exit");
  });

  it("kills a grandchild in the owned group and escalates to SIGKILL", async () => {
    const grandchildScript = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
    const managed = launch({
      args: [
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          `const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });`,
          'process.stdout.write("grandchild=" + grandchild.pid + "\\n");',
          'process.on("SIGTERM", () => {});',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      ],
      gracefulShutdownMs: 150,
    });
    const stdout = capture(managed.stdout);

    await expect
      .poll(() => /grandchild=\d+/u.exec(stdout.text())?.[0] ?? "", { timeout: 5_000 })
      .not.toBe("");
    const match = /grandchild=(\d+)/u.exec(stdout.text());
    expect(match).not.toBeNull();
    const grandchildPid = Number(match![1]);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    await managed.retire();

    await expect(managed.exitPromise).resolves.toMatchObject({ signal: "SIGKILL" });
    await expect.poll(() => isProcessAlive(grandchildPid), { timeout: 5_000 }).toBe(false);
  });
});

describe("execd pipe-custody hook", () => {
  it("delegates only after the executor advertises pipe custody", async () => {
    expect(execdAdvertisesPipeCustody([EXECD_PIPE_CUSTODY_CAPABILITY])).toBe(true);
    expect(execdAdvertisesPipeCustody(["posix-pty-v1"])).toBe(false);

    const fake = fakeManagedPipeProcess();
    const adapter = { spawn: vi.fn<() => ManagedPipeProcess>(() => fake) };
    expect(installExecdPipeCustody(adapter, ["posix-pty-v1"])).toBe(false);
    expect(execdPipeCustodyInstalled()).toBe(false);

    const native = launch({ args: ["-e", "process.stdin.pipe(process.stdout)"] });
    const stdout = capture(native.stdout);
    native.stdin.write("native\n");
    await expect.poll(() => stdout.text(), { timeout: 5_000 }).toContain("native");
    expect(adapter.spawn).not.toHaveBeenCalled();
    await native.retire();

    expect(installExecdPipeCustody(adapter, [EXECD_PIPE_CUSTODY_CAPABILITY])).toBe(true);
    expect(execdPipeCustodyInstalled()).toBe(true);
    expect(spawnManagedPipeProcess(pipeSpec())).toBe(fake);
    expect(adapter.spawn).toHaveBeenCalledWith(pipeSpec());
  });
});
