import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WslexecClient } from "./client";
import {
  WSLEXEC_PROTOCOL_VERSION,
  type WslexecExecutionEvent,
  type WslexecSpawnFields,
} from "./protocol";

/**
 * Fake `wsl.exe` child: stdin/stdout are paired PassThroughs so tests can
 * drive the daemon side by hand. Lines written to stdin are inspectable
 * through `requests`; `respond`/`event` write daemon-side stdout lines.
 */
function makeFakeChild() {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    exitCode: number | null;
    killed: boolean;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => {
      (child as { exitCode: number | null }).exitCode = 1;
      child.emit("exit", 1, null);
      // Node emits `close` after both stdio streams drained.
      child.emit("close", 1, null);
    });
    return true;
  };
  const requests: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim().length > 0) requests.push(line.trim());
    }
  });
  return {
    child,
    requests,
    respond(response: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(response)}\n`);
    },
    event(event: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(event)}\n`);
    },
    die() {
      (child as { exitCode: number | null }).exitCode = 1;
      child.emit("exit", 1, null);
      // Node emits `close` after both stdio streams drained.
      child.emit("close", 1, null);
    },
  };
}

let helpersRoot: string;

beforeEach(() => {
  helpersRoot = join(
    tmpdir(),
    `wslexec-test-helpers-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  for (const arch of ["linux-x64", "linux-arm64"]) {
    mkdirSync(join(helpersRoot, "wslexec", arch), { recursive: true });
    writeFileSync(join(helpersRoot, "wslexec", arch, "poracode-wslexec"), "fake");
  }
});

afterEach(() => {
  rmSync(helpersRoot, { recursive: true, force: true });
});

function makeClientHarness(options?: {
  arch?: "x64" | "arm64" | null;
  deployFails?: boolean;
  binaryMissing?: boolean;
  disposeExitTimeoutMs?: number;
}) {
  const fakes: ReturnType<typeof makeFakeChild>[] = [];
  const client = new WslexecClient({
    spawn: (opts) => {
      const fake = makeFakeChild();
      // The real spawnWslLineChild splits stdout into lines and invokes
      // opts.onLine; the fake must honor the same contract.
      let buffer = "";
      fake.child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.length > 0) opts.onLine(line);
          nl = buffer.indexOf("\n");
        }
      });
      fakes.push(fake);
      return fake.child;
    },
    deploy: async () =>
      options?.deployFails ? null : { home: "/home/u", linuxBaseDir: "/home/u/.poracode" },
    probeArch: async () => (options?.arch === undefined ? "x64" : options.arch),
    helpersDir: options?.binaryMissing ? "/nonexistent-helpers" : helpersRoot,
    requestTimeoutMs: 1_000,
    // Keep the dispose grace window short; fakes only close when a test says.
    disposeExitTimeoutMs: options?.disposeExitTimeoutMs ?? 50,
  });
  return { client, fakes };
}

function spawnFields(
  overrides: Partial<Omit<WslexecSpawnFields, "op">> = {},
): Omit<WslexecSpawnFields, "op"> {
  return {
    command: "/bin/bash",
    argv: ["-l", "-i", "-c", "echo hi"],
    cwd: "/home/u/proj",
    env: {},
    cols: 100,
    rows: 30,
    ...overrides,
  };
}

function requestAt(fake: ReturnType<typeof makeFakeChild>, index: number) {
  return JSON.parse(fake.requests[index] ?? "{}") as {
    id: number;
    request: Record<string, unknown>;
  };
}

describe("WslexecClient", () => {
  it("lazily spawns one daemon per distro and correlates spawn responses by id", async () => {
    const { client, fakes } = makeClientHarness();
    const events: WslexecExecutionEvent[] = [];
    const first = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-1" }), (e) =>
      events.push(e),
    );
    expect(fakes).toHaveLength(0); // spawn is async through staging
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    await vi.waitFor(() => expect(fakes[0]!.requests.length).toBeGreaterThan(0));
    const request = requestAt(fakes[0]!, 0);
    expect(request.request).toMatchObject({
      op: "spawn",
      executionId: "exec-1",
      command: "/bin/bash",
      argv: ["-l", "-i", "-c", "echo hi"],
      cwd: "/home/u/proj",
      env: {},
      cols: 100,
      rows: 30,
    });
    fakes[0]!.respond({
      id: request.id,
      ok: true,
      result: { executionId: "exec-1", pid: 4242 },
    });
    const response = await first;
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({ executionId: "exec-1", pid: 4242 });
    expect(client.activeExecutions).toEqual(["exec-1"]);
    expect(events).toHaveLength(0);

    // A second execution reuses the same daemon and gets a fresh request id.
    const second = client.spawnExecution(
      "Ubuntu",
      spawnFields({ executionId: "exec-2" }),
      () => {},
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(2));
    const next = requestAt(fakes[0]!, 1);
    expect(next.id).not.toBe(request.id);
    expect(next.request.op).toBe("spawn");
    fakes[0]!.respond({
      id: next.id,
      ok: true,
      result: { executionId: "exec-2", pid: 4243 },
    });
    await second;
    expect(fakes).toHaveLength(1);
    await client.dispose();
  });

  it("routes unsolicited events per execution and decodes base64 output", async () => {
    const { client, fakes } = makeClientHarness();
    const first: WslexecExecutionEvent[] = [];
    const second: WslexecExecutionEvent[] = [];
    const a = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-a" }), (e) =>
      first.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-a", pid: 10 },
    });
    await a;
    const b = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-b" }), (e) =>
      second.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(2));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 1).id,
      ok: true,
      result: { executionId: "exec-b", pid: 11 },
    });
    await b;

    fakes[0]!.event({
      event: "output",
      executionId: "exec-a",
      dataBase64: Buffer.from("hello-a").toString("base64"),
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-b",
      dataBase64: Buffer.from("hello-b").toString("base64"),
    });
    fakes[0]!.event({ event: "exited", executionId: "exec-a", exitCode: 7 });
    fakes[0]!.event({ event: "retired", executionId: "exec-a", proof: { pids: [] } });

    await vi.waitFor(() => expect(first).toHaveLength(3));
    expect(first[0]).toMatchObject({ type: "output" });
    const output = first[0]!.type === "output" ? first[0]!.data : undefined;
    expect(output?.toString("utf8")).toBe("hello-a");
    expect(first[1]).toEqual({ type: "exited", exitCode: 7 });
    expect(first[2]).toEqual({ type: "retired" });
    expect(second).toHaveLength(1);
    const secondOutput = second[0]!.type === "output" ? second[0]!.data : undefined;
    expect(secondOutput?.toString("utf8")).toBe("hello-b");
    expect(client.activeExecutions).toEqual(["exec-b"]);
    await client.dispose();
  });

  it("reports daemon death honestly to every live execution and respawns only for future spawns", async () => {
    const { client, fakes } = makeClientHarness();
    const lost: WslexecExecutionEvent[][] = [[], []];
    const one = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-1" }), (e) =>
      lost[0]!.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-1", pid: 1 },
    });
    await one;
    const two = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-2" }), (e) =>
      lost[1]!.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(2));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 1).id,
      ok: true,
      result: { executionId: "exec-2", pid: 2 },
    });
    await two;

    fakes[0]!.die();
    expect(lost[0]![0]).toMatchObject({ type: "daemon-lost" });
    expect(lost[1]![0]).toMatchObject({ type: "daemon-lost" });
    expect(client.activeExecutions).toEqual([]);

    // A future spawn starts a fresh daemon; the dead one is never reused.
    const third = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-3" }), () => {});
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    await vi.waitFor(() => expect(fakes[1]!.requests).toHaveLength(1));
    fakes[1]!.respond({
      id: requestAt(fakes[1]!, 0).id,
      ok: true,
      result: { executionId: "exec-3", pid: 3 },
    });
    expect((await third).ok).toBe(true);
    await client.dispose();
  });

  it("fails a spawn that was in flight when the daemon died", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.spawnExecution(
      "Ubuntu",
      spawnFields({ executionId: "exec-pending" }),
      () => {},
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.die();
    const response = await pending;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("EDAEMON");
    expect(client.activeExecutions).toEqual([]);
    await client.dispose();
  });

  it("sends input, resize, and forced close with the documented request shapes", async () => {
    const { client, fakes } = makeClientHarness();
    const admitted = client.spawnExecution(
      "Ubuntu",
      spawnFields({ executionId: "exec-1" }),
      () => {},
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-1", pid: 99 },
    });
    await admitted;

    expect(client.input("Ubuntu", "exec-1", Buffer.from("hi"))).toBe(true);
    expect(client.resize("Ubuntu", "exec-1", 111, 33)).toBe(true);
    expect(client.close("Ubuntu", "exec-1", "force")).toBe(true);
    expect(client.input("Ubuntu", "missing", Buffer.from("x"))).toBe(false);

    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(4));
    expect(requestAt(fakes[0]!, 1).request).toEqual({
      op: "input",
      executionId: "exec-1",
      dataBase64: Buffer.from("hi").toString("base64"),
    });
    expect(requestAt(fakes[0]!, 2).request).toEqual({
      op: "resize",
      executionId: "exec-1",
      cols: 111,
      rows: 33,
    });
    expect(requestAt(fakes[0]!, 3).request).toEqual({
      op: "close",
      executionId: "exec-1",
      mode: "force",
    });
    await client.dispose();
  });

  it("pins the distro unsupported on a protocol-mismatch hello", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.spawnExecution("Ubuntu", spawnFields(), () => {});
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.event({
      helper: "poracode-wslexec",
      helperVersion: "0.1.0",
      protocolVersion: WSLEXEC_PROTOCOL_VERSION + 1,
      platform: "linux",
      arch: "x86_64",
    });
    const response = await pending;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("EPROTOCOL");
    expect(client.isSupported("Ubuntu")).toBe(false);
    expect(client.isAvailable("Ubuntu")).toBe(false);
    const later = await client.spawnExecution("Ubuntu", spawnFields(), () => {});
    expect(later.error?.code).toBe("EPROTOCOL");
    expect(fakes).toHaveLength(1);
    await client.dispose();
  });

  it("accepts a compatible hello without disturbing request routing", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.spawnExecution("Ubuntu", spawnFields(), () => {});
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.event({
      helper: "poracode-wslexec",
      helperVersion: "1.0.0",
      protocolVersion: WSLEXEC_PROTOCOL_VERSION,
      platform: "linux",
      arch: "x86_64",
    });
    fakes[0]!.respond({ id: requestAt(fakes[0]!, 0).id, ok: true, result: { pid: 5 } });
    const response = await pending;
    expect(response.ok).toBe(true);
    expect(client.isSupported("Ubuntu")).toBe(true);
    await client.dispose();
  });

  it("surfaces retirement-unresolved with the daemon's detail", async () => {
    const { client, fakes } = makeClientHarness();
    const events: WslexecExecutionEvent[] = [];
    const pending = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-1" }), (e) =>
      events.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-1", pid: 8 },
    });
    await pending;
    fakes[0]!.event({
      event: "retirement-unresolved",
      executionId: "exec-1",
      detail: "pid 77 survived SIGKILL",
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({
      type: "retirement-unresolved",
      detail: "pid 77 survived SIGKILL",
    });
    // The daemon may still report the eventual exit; the client keeps routing.
    fakes[0]!.event({ event: "exited", executionId: "exec-1", signal: "SIGKILL" });
    fakes[0]!.event({ event: "retired", executionId: "exec-1" });
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[1]).toEqual({ type: "exited", signal: "SIGKILL" });
    expect(events[2]).toEqual({ type: "retired" });
    await client.dispose();
  });

  it("returns unavailable when staging fails, arch cannot be probed, or no binary is staged", async () => {
    const deployFails = makeClientHarness({ deployFails: true });
    expect((await deployFails.client.spawnExecution("Ubuntu", spawnFields(), () => {})).ok).toBe(
      false,
    );
    await deployFails.client.dispose();

    const noArch = makeClientHarness({ arch: null });
    expect((await noArch.client.spawnExecution("Ubuntu", spawnFields(), () => {})).ok).toBe(false);
    await noArch.client.dispose();

    const noBinary = makeClientHarness({ binaryMissing: true });
    expect(noBinary.client.isAvailable("Ubuntu")).toBe(false);
    expect((await noBinary.client.spawnExecution("Ubuntu", spawnFields(), () => {})).ok).toBe(
      false,
    );
    await noBinary.client.dispose();
  });

  it("shuts down cleanly with a shutdown request and stdin EOF", async () => {
    const { client, fakes } = makeClientHarness();
    const events: WslexecExecutionEvent[] = [];
    const pending = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-1" }), (e) =>
      events.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-1", pid: 12 },
    });
    await pending;
    const disposing = client.dispose();
    // The shutdown request and EOF are attempted before loss is declared.
    expect(fakes[0]!.child.stdin.writableEnded).toBe(true);
    expect(requestAt(fakes[0]!, 1).request).toEqual({ op: "shutdown" });
    expect(events).toEqual([]);
    // Nothing proves retirement here, so loss is the last resort after the
    // bounded window, not the first act.
    await disposing;
    expect(events[0]).toMatchObject({ type: "daemon-lost" });
    expect(client.activeDistros).toEqual([]);
  });

  it("reports retirement proved during dispose instead of daemon-lost", async () => {
    const { client, fakes } = makeClientHarness();
    const events: WslexecExecutionEvent[] = [];
    const admitted = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-1" }), (e) =>
      events.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-1", pid: 12 },
    });
    await admitted;

    const disposing = client.dispose();
    expect(requestAt(fakes[0]!, 1).request).toEqual({ op: "shutdown" });
    expect(events).toEqual([]);
    fakes[0]!.event({ event: "retired", executionId: "exec-1", proof: { pids: [] } });
    fakes[0]!.die();
    await disposing;
    expect(events).toEqual([{ type: "retired" }]);
    expect(client.activeExecutions).toEqual([]);
  });

  it("keeps retiring other daemons when one control write fails", async () => {
    const { client, fakes } = makeClientHarness();
    const lost: WslexecExecutionEvent[][] = [[], []];
    const first = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-a" }), (e) =>
      lost[0]!.push(e),
    );
    await vi.waitFor(() => expect(fakes[0]!.requests).toHaveLength(1));
    fakes[0]!.respond({
      id: requestAt(fakes[0]!, 0).id,
      ok: true,
      result: { executionId: "exec-a", pid: 1 },
    });
    await first;
    const second = client.spawnExecution("Debian", spawnFields({ executionId: "exec-b" }), (e) =>
      lost[1]!.push(e),
    );
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    await vi.waitFor(() => expect(fakes[1]!.requests).toHaveLength(1));
    fakes[1]!.respond({
      id: requestAt(fakes[1]!, 0).id,
      ok: true,
      result: { executionId: "exec-b", pid: 2 },
    });
    await second;

    // Ubuntu's control channel is gone, but Debian must still be retired.
    const brokenStdin = fakes[0]!.child.stdin as unknown as { write: () => void };
    brokenStdin.write = () => {
      throw new Error("stdin is gone");
    };
    await client.dispose();
    expect(fakes[1]!.child.stdin.writableEnded).toBe(true);
    expect(requestAt(fakes[1]!, 1).request).toEqual({ op: "shutdown" });
    expect(lost[0]![0]).toMatchObject({ type: "daemon-lost" });
    expect(lost[1]![0]).toMatchObject({ type: "daemon-lost" });
  });
});
