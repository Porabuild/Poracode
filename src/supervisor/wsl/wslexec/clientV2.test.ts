import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WslexecV2Client } from "./clientV2";
import {
  WSLEXEC_PROTOCOL_VERSION_V2,
  type WslexecExecutionEvent,
  type WslexecSpawnFields,
} from "./protocol";

/**
 * Fake `wsl.exe` launcher: stdin/stdout are paired PassThroughs so tests drive
 * the daemon side by hand. Each launcher is independent, which is exactly the
 * property the reconnect tests need: killing one proves the client spawns a
 * fresh launcher and re-attaches through it.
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
    hello(executorInstanceId: string) {
      stdout.write(
        `${JSON.stringify({
          helper: "poracode-wslexec",
          helperVersion: "2.0.0",
          protocolVersion: WSLEXEC_PROTOCOL_VERSION_V2,
          platform: "linux",
          arch: "x64",
          executorInstanceId,
        })}\n`,
      );
    },
    helloV1() {
      stdout.write(
        `${JSON.stringify({
          helper: "poracode-wslexec",
          helperVersion: "1.0.0",
          protocolVersion: 1,
          platform: "linux",
          arch: "x64",
        })}\n`,
      );
    },
    respond(response: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(response)}\n`);
    },
    event(event: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(event)}\n`);
    },
    die() {
      (child as { exitCode: number | null }).exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
    },
  };
}

interface ParsedRequest {
  id: number;
  request: Record<string, unknown> & { op?: string };
}

let helpersRoot: string;

beforeEach(() => {
  helpersRoot = join(
    tmpdir(),
    `wslexec-v2-test-helpers-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  for (const arch of ["linux-x64", "linux-arm64"]) {
    mkdirSync(join(helpersRoot, "wslexec", arch), { recursive: true });
    writeFileSync(join(helpersRoot, "wslexec", arch, "poracode-wslexec"), "fake");
  }
});

afterEach(() => {
  rmSync(helpersRoot, { recursive: true, force: true });
});

function makeV2Harness(options?: {
  reconnectDelaysMs?: readonly number[];
  failSpawnsAfter?: number;
}) {
  const fakes: ReturnType<typeof makeFakeChild>[] = [];
  const client = new WslexecV2Client({
    spawn: (opts) => {
      if (options?.failSpawnsAfter !== undefined && fakes.length >= options.failSpawnsAfter)
        throw new Error("launcher spawn refused");
      const fake = makeFakeChild();
      let buffer = "";
      fake.child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length > 0) opts.onLine(line);
          newline = buffer.indexOf("\n");
        }
      });
      fakes.push(fake);
      return fake.child;
    },
    deploy: async () => ({
      home: "/home/u",
      linuxBaseDir: "/home/u/.poracode",
    }),
    probeArch: async () => "x64",
    helpersDir: helpersRoot,
    requestTimeoutMs: 500,
    helloTimeoutMs: 250,
    reconnectDelaysMs: options?.reconnectDelaysMs ?? [1, 1, 2],
    renewIntervalMs: 25,
    epochSeed: () => 40,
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

function parsed(fake: ReturnType<typeof makeFakeChild>): ParsedRequest[] {
  return fake.requests.map((line) => JSON.parse(line) as ParsedRequest);
}

async function waitForRequest(
  fake: ReturnType<typeof makeFakeChild>,
  op: string,
): Promise<ParsedRequest> {
  await vi.waitFor(() => expect(parsed(fake).some((entry) => entry.request.op === op)).toBe(true));
  return parsed(fake).find((entry) => entry.request.op === op)!;
}

/** Answer the adoption final-record probe for a live execution. */
async function declineFinalRecord(fake: ReturnType<typeof makeFakeChild>): Promise<void> {
  const probe = await waitForRequest(fake, "collect-final");
  fake.respond({
    id: probe.id,
    ok: false,
    error: { code: "EINVAL", detail: "no collectable final record" },
  });
}

function inventoryItem(overrides: Record<string, unknown> = {}) {
  return {
    executionId: "exec-1",
    state: "running",
    pid: 11,
    streamGenerationId: "gen-1",
    retainedFrom: 0,
    retainedTo: 12,
    ...overrides,
  };
}

/** Drive one attached launcher through hello → attach → spawn. */
async function startExecution(
  client: WslexecV2Client,
  fakes: ReturnType<typeof makeFakeChild>[],
  options: {
    instance?: string;
    generation?: string | undefined;
    inventory?: Record<string, unknown>[];
    highWater?: number;
  } = {},
) {
  const events: WslexecExecutionEvent[] = [];
  const instance = options.instance ?? "instance-a";
  const inventory = options.inventory ?? [];
  const pending = client.spawnExecution(
    "Ubuntu",
    spawnFields({ executionId: "exec-1" }),
    (event) => events.push(event),
    { readoptHighWater: () => options.highWater ?? 5 },
  );
  await vi.waitFor(() => expect(fakes).toHaveLength(1));
  const first = fakes[0]!;
  first.hello(instance);
  const attach = await waitForRequest(first, "attach");
  first.respond({
    id: attach.id,
    ok: true,
    result: { executorInstanceId: instance, inventory },
  });
  const spawn = await waitForRequest(first, "spawn");
  first.respond({
    id: spawn.id,
    ok: true,
    result: {
      executionId: "exec-1",
      pid: 11,
      ...(options.generation === undefined ? {} : { streamGenerationId: options.generation }),
    },
  });
  const response = await pending;
  expect(response.ok).toBe(true);
  return { events, response };
}

describe("WslexecV2Client", () => {
  it("attaches with an epoch above its seed and a random incarnation", async () => {
    const { client, fakes } = makeV2Harness();
    await startExecution(client, fakes, { generation: "gen-1" });
    const attach = parsed(fakes[0]!).find((entry) => entry.request.op === "attach");
    expect(attach?.request).toMatchObject({
      op: "attach",
      protocolVersion: 2,
      epoch: 41,
    });
    expect(typeof attach?.request.incarnation).toBe("string");
    expect(client.attachState("Ubuntu")).toMatchObject({
      epoch: 41,
      executorInstanceId: "instance-a",
      attached: true,
    });
    await client.dispose();
  });

  it("survives launcher death, re-attaches with a higher epoch, and re-adopts at the high-water", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
      highWater: 5,
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("hello").toString("base64"),
      from: 0,
      to: 5,
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "output")).toBe(true));
    // The host has durably committed through byte 4; re-adoption uses that
    // ledger high-water rather than the received cursor.
    expect(client.acknowledgeOutput("exec-1", 4)).toBe(true);
    const firstEpoch = client.attachState("Ubuntu").epoch;
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    expect((attach.request.epoch as number) > firstEpoch).toBe(true);
    expect(attach.request.epoch).toBe(firstEpoch + 1);
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [inventoryItem()],
      },
    });
    const readopt = await waitForRequest(fakes[1]!, "readopt");
    expect(readopt.request).toMatchObject({
      op: "readopt",
      executionId: "exec-1",
      highWater: 4,
      streamGenerationId: "gen-1",
    });
    fakes[1]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from(" world").toString("base64"),
      from: 5,
      to: 11,
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "output" && event.from === 5)).toBe(true),
    );
    expect(events.filter((event) => event.type === "daemon-lost")).toHaveLength(0);
    expect(client.activeExecutions).toEqual(["exec-1"]);
    expect(client.attachState("Ubuntu").attached).toBe(true);
    await client.dispose();
  });

  it("retries an attach above a stale daemon fence", async () => {
    const { client, fakes } = makeV2Harness();
    const pending = client.spawnExecution(
      "Ubuntu",
      spawnFields({ executionId: "exec-1" }),
      () => {},
    );
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const first = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: first.id,
      ok: false,
      error: { code: "EFENCED", detail: "stale attachment" },
    });
    await vi.waitFor(() => {
      const attaches = parsed(fakes[0]!).filter((entry) => entry.request.op === "attach");
      expect(attaches.length).toBeGreaterThan(1);
    });
    const attaches = parsed(fakes[0]!).filter((entry) => entry.request.op === "attach");
    expect(attaches[1]!.request.epoch as number).toBeGreaterThan(
      (attaches[0]!.request.epoch as number) + 2 ** 31,
    );
    fakes[0]!.respond({
      id: attaches[1]!.id,
      ok: true,
      result: { executorInstanceId: "instance-a", inventory: [] },
    });
    const spawn = await waitForRequest(fakes[0]!, "spawn");
    fakes[0]!.respond({
      id: spawn.id,
      ok: true,
      result: { executionId: "exec-1", pid: 11 },
    });
    expect((await pending).ok).toBe(true);
    await client.dispose();
  });

  it("declares total loss when a reconnect greets with a different executor instance id", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
    });
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-b");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: { executorInstanceId: "instance-b", inventory: [] },
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "daemon-lost")).toBe(true));
    const lost = events.find((event) => event.type === "daemon-lost");
    expect(lost?.type === "daemon-lost" ? lost.error.message : "").toMatch(/daemon was replaced/u);
    expect(parsed(fakes[1]!).some((entry) => entry.request.op === "readopt")).toBe(false);
    expect(client.activeExecutions).toEqual([]);

    // The fresh daemon is attached and usable for future work.
    const next = client.spawnExecution("Ubuntu", spawnFields({ executionId: "exec-2" }), () => {});
    const spawn = await waitForRequest(fakes[1]!, "spawn");
    fakes[1]!.respond({
      id: spawn.id,
      ok: true,
      result: { executionId: "exec-2", pid: 12, streamGenerationId: "gen-2" },
    });
    expect((await next).ok).toBe(true);
    expect(client.attachState("Ubuntu").executorInstanceId).toBe("instance-b");
    await client.dispose();
  });

  it("adopts the daemon generation when the re-adoption verdict is replaced", async () => {
    const { client, fakes } = makeV2Harness();
    // No spawn-time generation: the client falls back to the execution id and
    // the daemon's readopt verdict is authoritative.
    const { events } = await startExecution(client, fakes, { highWater: 3 });
    expect(client.streamIdentity("exec-1")?.streamGenerationId).toBe("exec-1");
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [inventoryItem({ streamGenerationId: "gen-real" })],
      },
    });
    const readopt = await waitForRequest(fakes[1]!, "readopt");
    expect(readopt.request).toMatchObject({
      streamGenerationId: "exec-1",
      highWater: 3,
    });
    fakes[1]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "replaced",
        streamGenerationId: "gen-real",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await vi.waitFor(() =>
      expect(client.streamIdentity("exec-1")?.streamGenerationId).toBe("gen-real"),
    );
    expect(events.find((event) => event.type === "stream-replaced")).toMatchObject({
      type: "stream-replaced",
      streamGenerationId: "gen-real",
      retainedFrom: 0,
      retainedTo: 12,
    });
    await client.dispose();
  });

  it("accepts a replacement replay past the old cursor without declaring a continuity loss", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-old",
      highWater: 4,
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("abcd").toString("base64"),
      from: 0,
      to: 4,
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "output")).toBe(true));

    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            streamGenerationId: "gen-new",
            retainedFrom: 20,
            retainedTo: 26,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[1]!, "readopt");
    expect(readopt.request).toMatchObject({
      executionId: "exec-1",
      highWater: 4,
      streamGenerationId: "gen-old",
    });

    // Response and replay arrive back-to-back: the replacement must be adopted
    // (and the pty reset) before the replay frames route.
    fakes[1]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "replaced",
        streamGenerationId: "gen-new",
        retainedFrom: 20,
        retainedTo: 26,
      },
    });
    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("replay").toString("base64"),
      from: 20,
      to: 26,
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "output" && event.from === 20)).toBe(true),
    );

    const replacedIndex = events.findIndex((event) => event.type === "stream-replaced");
    const replayIndex = events.findIndex((event) => event.type === "output" && event.from === 20);
    expect(replacedIndex).toBeGreaterThanOrEqual(0);
    expect(replacedIndex).toBeLessThan(replayIndex);
    expect(events[replacedIndex]).toMatchObject({
      type: "stream-replaced",
      streamGenerationId: "gen-new",
      retainedFrom: 20,
      retainedTo: 26,
    });
    expect(events.filter((event) => event.type === "daemon-lost")).toHaveLength(0);
    expect(client.streamIdentity("exec-1")?.streamGenerationId).toBe("gen-new");
    expect(client.activeExecutions).toEqual(["exec-1"]);
    await client.dispose();
  });

  it("never acknowledges pre-replacement positions against the replacement generation", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-old",
      highWater: 4,
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("abcd").toString("base64"),
      from: 0,
      to: 4,
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "output")).toBe(true));
    expect(client.acknowledgeOutput("exec-1", 4)).toBe(true);
    await waitForRequest(fakes[0]!, "output-ack");

    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            streamGenerationId: "gen-new",
            retainedFrom: 20,
            retainedTo: 26,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[1]!, "readopt");
    fakes[1]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "replaced",
        streamGenerationId: "gen-new",
        retainedFrom: 20,
        retainedTo: 26,
      },
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "stream-replaced")).toBe(true),
    );

    // Nothing of the replacement generation has arrived yet. The old durable
    // position and an acknowledgement beyond the new origin must both stay off
    // the wire: the daemon trusts either to release retained output.
    expect(client.acknowledgeOutput("exec-1", 4)).toBe(true);
    expect(client.acknowledgeOutput("exec-1", 24)).toBe(true);
    expect(parsed(fakes[1]!).filter((entry) => entry.request.op === "output-ack")).toHaveLength(0);

    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("replay").toString("base64"),
      from: 20,
      to: 26,
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "output" && event.from === 20)).toBe(true),
    );
    expect(client.acknowledgeOutput("exec-1", 24)).toBe(true);
    const ack = await waitForRequest(fakes[1]!, "output-ack");
    expect(ack.request).toEqual({
      op: "output-ack",
      executionId: "exec-1",
      highWater: 24,
    });
    await client.dispose();
  });

  it("clamps an output acknowledgement to the positions actually received", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("12345678").toString("base64"),
      from: 0,
      to: 8,
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "output")).toBe(true));

    expect(client.acknowledgeOutput("exec-1", 64)).toBe(true);
    const ack = await waitForRequest(fakes[0]!, "output-ack");
    expect(ack.request).toEqual({
      op: "output-ack",
      executionId: "exec-1",
      highWater: 8,
    });

    // An acknowledgement that does not advance the durable floor is dropped.
    expect(client.acknowledgeOutput("exec-1", 8)).toBe(true);
    expect(parsed(fakes[0]!).filter((entry) => entry.request.op === "output-ack")).toHaveLength(1);
    await client.dispose();
  });

  it("adopts a surviving execution and buffers replay until the recovered pty is attached", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    expect(readopt.request).toMatchObject({
      executionId: "exec-1",
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from(" world").toString("base64"),
      from: 5,
      to: 11,
    });
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await declineFinalRecord(fakes[0]!);
    const result = await adopting;
    expect(result.ok).toBe(true);
    const released: WslexecExecutionEvent[] = [];
    expect(client.releaseAdoptedExecution("exec-1", (event) => released.push(event))).toBe(true);
    expect(released).toContainEqual(expect.objectContaining({ type: "output", from: 5, to: 11 }));
    expect(client.streamIdentity("exec-1")).toMatchObject({
      streamGenerationId: "gen-1",
      rootId: "instance-a",
    });
    expect(client.activeExecutions).toEqual(["exec-1"]);
    await client.dispose();
  });

  it("forces replacement when the ledger row is missing and orders it before the replay", async () => {
    const { client, fakes } = makeV2Harness();
    const missingGeneration = randomUUID();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 0,
      streamGenerationId: missingGeneration,
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-real",
            retainedFrom: 4,
            retainedTo: 10,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    expect(readopt.request).toMatchObject({
      highWater: 0,
      streamGenerationId: missingGeneration,
    });
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "replaced",
        streamGenerationId: "gen-real",
        retainedFrom: 4,
        retainedTo: 10,
      },
    });
    await declineFinalRecord(fakes[0]!);
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("tail").toString("base64"),
      from: 4,
      to: 8,
    });
    const result = await adopting;
    expect(result.ok).toBe(true);
    const released: WslexecExecutionEvent[] = [];
    expect(client.releaseAdoptedExecution("exec-1", (event) => released.push(event))).toBe(true);
    expect(released[0]).toMatchObject({
      type: "stream-replaced",
      streamGenerationId: "gen-real",
    });
    expect(released[1]).toMatchObject({ type: "output", from: 4 });
    expect(client.streamIdentity("exec-1")?.streamGenerationId).toBe("gen-real");
    await client.dispose();
  });

  it("releases a fully durable final range with the durable high-water", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 12,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await declineFinalRecord(fakes[0]!);
    expect((await adopting).ok).toBe(true);
    const ackPromise = client.acknowledgeFinalRange("Ubuntu", "exec-1", 12);
    const ack = await waitForRequest(fakes[0]!, "output-ack");
    expect(ack.request).toMatchObject({ executionId: "exec-1", highWater: 12 });
    fakes[0]!.respond({ id: ack.id, ok: true });
    expect(await ackPromise).toMatchObject({ ok: true });
    await client.dispose();
  });

  it("refuses to adopt an execution the daemon inventory does not contain", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 0,
      streamGenerationId: randomUUID(),
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: { executorInstanceId: "instance-a", inventory: [] },
    });
    const result = await adopting;
    expect(result).toMatchObject({
      ok: false,
      response: { error: { code: "ENOEXECUTION" } },
    });
    expect(client.activeExecutions).toEqual([]);
    await client.dispose();
  });

  it("seeds the adoption durable floor so only new bytes can be acknowledged", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await declineFinalRecord(fakes[0]!);
    expect((await adopting).ok).toBe(true);
    // Nothing at or below the ledger floor can be a new acknowledgement.
    expect(client.acknowledgeOutput("exec-1", 5)).toBe(true);
    expect(client.acknowledgeOutput("exec-1", 8)).toBe(true);
    expect(parsed(fakes[0]!).filter((entry) => entry.request.op === "output-ack")).toHaveLength(0);
    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from(" world").toString("base64"),
      from: 5,
      to: 11,
    });
    await vi.waitFor(() => {
      client.acknowledgeOutput("exec-1", 8);
      expect(parsed(fakes[0]!).some((entry) => entry.request.op === "output-ack")).toBe(true);
    });
    expect(client.releaseAdoptedExecution("exec-1", () => {})).toBe(true);
    expect(client.acknowledgeOutput("exec-1", 11)).toBe(true);
    await client.dispose();
  });

  it("collects a final record when the readopt proves the execution retired", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    // The execution exited and retired after the inventory snapshot; the
    // daemon serves the readopt from its final record and emits the terminal
    // events before the collect-final ack.
    fakes[0]!.event({ event: "exited", executionId: "exec-1", exitCode: 0 });
    fakes[0]!.event({ event: "retired", executionId: "exec-1" });
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    const probe = await waitForRequest(fakes[0]!, "collect-final");
    fakes[0]!.respond({ id: probe.id, ok: true });
    const result = await adopting;
    expect(result).toMatchObject({
      ok: true,
      adoption: { final: { retired: true, exitCode: 0 } },
    });
    expect(client.activeExecutions).toEqual(["exec-1"]);
    await client.dispose();
  });

  it("does not reconcile an adoption in flight as a stale entry", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    // A launcher reconciliation samples the same inventory while the adoption
    // owns the id. It must skip the half-built entry, not readopt it again or
    // report it as foreign.
    const internals = client as unknown as {
      stateFor(distro: string): unknown;
      states: Map<string, { session: unknown }>;
      reconcileInventory(state: unknown, session: unknown, inventory: unknown[]): Promise<void>;
    };
    const state = internals.stateFor("Ubuntu");
    await internals.reconcileInventory(state, internals.states.get("Ubuntu")!.session, [
      inventoryItem({
        pid: 11,
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      }),
    ]);
    expect(parsed(fakes[0]!).filter((entry) => entry.request.op === "readopt")).toHaveLength(1);
    expect(parsed(fakes[0]!).filter((entry) => entry.request.op === "collect-final")).toHaveLength(
      0,
    );
    fakes[0]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await declineFinalRecord(fakes[0]!);
    expect(await adopting).toMatchObject({ ok: true });
    expect(client.activeExecutions).toEqual(["exec-1"]);
    await client.dispose();
  });

  it("releases the client-side hold when an adoption fails", async () => {
    const { client, fakes } = makeV2Harness();
    const adopting = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            pid: 11,
            streamGenerationId: "gen-1",
            retainedFrom: 0,
            retainedTo: 12,
          }),
        ],
      },
    });
    const readopt = await waitForRequest(fakes[0]!, "readopt");
    fakes[0]!.respond({
      id: readopt.id,
      ok: false,
      error: { code: "EDAEMON", detail: "launcher lost during adoption" },
    });
    expect(await adopting).toMatchObject({ ok: false });
    expect(client.activeExecutions).toEqual([]);
    // A retry must be able to own the id: the failed adoption left no
    // reservation or half-initialized live entry behind.
    const retry = client.adoptExecution("Ubuntu", "exec-1", {
      highWater: 5,
      streamGenerationId: "gen-1",
    });
    await vi.waitFor(() =>
      expect(parsed(fakes[0]!).filter((entry) => entry.request.op === "readopt")).toHaveLength(2),
    );
    const retryReadopt = parsed(fakes[0]!).filter((entry) => entry.request.op === "readopt")[1]!;
    fakes[0]!.respond({
      id: retryReadopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    await declineFinalRecord(fakes[0]!);
    expect(await retry).toMatchObject({ ok: true });
    expect(client.activeExecutions).toEqual(["exec-1"]);
    await client.dispose();
  });

  it("reports an execution missing from the inventory as lost, not as continuity", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
    });
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: { executorInstanceId: "instance-a", inventory: [] },
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "daemon-lost")).toBe(true));
    const lost = events.find((event) => event.type === "daemon-lost");
    expect(lost?.type === "daemon-lost" ? lost.error.message : "").toMatch(
      /absent from the daemon inventory/u,
    );
    expect(client.activeExecutions).toEqual([]);
    await client.dispose();
  });

  it("delivers an inventory-recorded exit only after the replay tail", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
      highWater: 5,
    });
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [inventoryItem({ state: "retiring", exitCode: 7 })],
      },
    });
    const readopt = await waitForRequest(fakes[1]!, "readopt");
    fakes[1]!.respond({
      id: readopt.id,
      ok: true,
      result: {
        verdict: "preserved",
        streamGenerationId: "gen-1",
        retainedFrom: 0,
        retainedTo: 12,
      },
    });
    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("abc").toString("base64"),
      from: 5,
      to: 8,
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "output" && event.to === 8)).toBe(true),
    );
    expect(events.some((event) => event.type === "exited")).toBe(false);
    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("defg").toString("base64"),
      from: 8,
      to: 12,
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "exited" && event.exitCode === 7)).toBe(true),
    );
    const exitIndex = events.findIndex((event) => event.type === "exited");
    const lastOutputIndex = events.findLastIndex((event) => event.type === "output");
    expect(exitIndex).toBeGreaterThan(lastOutputIndex);
    fakes[1]!.event({ event: "retired", executionId: "exec-1" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "retired")).toBe(true));
    await client.dispose();
  });

  it("collects the retained final range of an execution that retired while disconnected", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
      highWater: 5,
    });
    fakes[0]!.die();
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    fakes[1]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            state: "retired",
            retired: true,
            exitCode: 4,
            retainedFrom: 0,
            retainedTo: 9,
          }),
        ],
      },
    });
    const collect = await waitForRequest(fakes[1]!, "collect-final");
    expect(collect.request).toEqual({
      op: "collect-final",
      executionId: "exec-1",
    });
    // The daemon emits the replay tail and terminal events before the ack.
    fakes[1]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("tail").toString("base64"),
      from: 5,
      to: 9,
    });
    fakes[1]!.event({ event: "exited", executionId: "exec-1", exitCode: 4 });
    fakes[1]!.event({ event: "retired", executionId: "exec-1" });
    fakes[1]!.respond({ id: collect.id, ok: true });
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === "exited" && event.exitCode === 4)).toBe(true);
      expect(events.some((event) => event.type === "retired")).toBe(true);
    });
    expect(client.activeExecutions).toEqual([]);
    await client.dispose();
  });

  it("surfaces EFENCED writes and reconnects with a higher epoch", async () => {
    const { client, fakes } = makeV2Harness();
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
    });
    expect(client.input("Ubuntu", "exec-1", Buffer.from("x"))).toBe(true);
    const input = await waitForRequest(fakes[0]!, "input");
    fakes[0]!.respond({
      id: input.id,
      ok: false,
      error: { code: "EFENCED", detail: "stale connection" },
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "fenced")).toBe(true));
    const fenced = events.find((event) => event.type === "fenced");
    expect(fenced?.type === "fenced" ? fenced.detail : "").toBe("stale connection");
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    fakes[1]!.hello("instance-a");
    const attach = await waitForRequest(fakes[1]!, "attach");
    expect(attach.request.epoch as number).toBeGreaterThan(41);
    await client.dispose();
  });

  it("declares total loss after the reconnect budget is exhausted", async () => {
    const { client, fakes } = makeV2Harness({
      reconnectDelaysMs: [1, 1],
      failSpawnsAfter: 1,
    });
    const { events } = await startExecution(client, fakes, {
      generation: "gen-1",
    });
    fakes[0]!.die();
    await vi.waitFor(
      () => expect(events.some((event) => event.type === "daemon-lost")).toBe(true),
      { timeout: 2_000 },
    );
    const lost = events.find((event) => event.type === "daemon-lost");
    expect(lost?.type === "daemon-lost" ? lost.error.message : "").toMatch(/reconnection failed/u);
    expect(client.activeExecutions).toEqual([]);
    await client.dispose();
  });

  it("forwards durable output acknowledgements and drives collect-final", async () => {
    const { client, fakes } = makeV2Harness();
    const collected: WslexecExecutionEvent[] = [];
    const received: WslexecExecutionEvent[] = [];
    const pending = client.spawnExecution(
      "Ubuntu",
      spawnFields({ executionId: "exec-1" }),
      (event) => received.push(event),
      { readoptHighWater: () => 0 },
    );
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.hello("instance-a");
    const attach = await waitForRequest(fakes[0]!, "attach");
    fakes[0]!.respond({
      id: attach.id,
      ok: true,
      result: {
        executorInstanceId: "instance-a",
        inventory: [
          inventoryItem({
            executionId: "exec-2",
            state: "exited",
            streamGenerationId: "gen-2",
            exitCode: 3,
            retired: true,
          }),
        ],
      },
    });
    const spawn = await waitForRequest(fakes[0]!, "spawn");
    fakes[0]!.respond({
      id: spawn.id,
      ok: true,
      result: { executionId: "exec-1", pid: 11, streamGenerationId: "gen-1" },
    });
    await pending;

    fakes[0]!.event({
      event: "output",
      executionId: "exec-1",
      dataBase64: Buffer.from("012345678").toString("base64"),
      from: 0,
      to: 9,
    });
    await vi.waitFor(() => expect(received.some((event) => event.type === "output")).toBe(true));
    expect(client.acknowledgeOutput("exec-1", 9)).toBe(true);
    const ack = await waitForRequest(fakes[0]!, "output-ack");
    expect(ack.request).toEqual({
      op: "output-ack",
      executionId: "exec-1",
      highWater: 9,
    });

    expect(client.collectFinal("exec-2", (event) => collected.push(event))).toBe(true);
    const collect = await waitForRequest(fakes[0]!, "collect-final");
    expect(collect.request).toEqual({
      op: "collect-final",
      executionId: "exec-2",
    });
    fakes[0]!.respond({ id: collect.id, ok: true });
    fakes[0]!.event({
      event: "output",
      executionId: "exec-2",
      dataBase64: Buffer.from("tail").toString("base64"),
      from: 128,
      to: 132,
    });
    fakes[0]!.event({ event: "exited", executionId: "exec-2", exitCode: 3 });
    fakes[0]!.event({ event: "retired", executionId: "exec-2" });
    await vi.waitFor(() => expect(collected).toHaveLength(3));
    expect(collected[0]).toMatchObject({ type: "output", from: 128, to: 132 });
    expect(collected[1]).toEqual({ type: "exited", exitCode: 3 });
    expect(collected[2]).toEqual({ type: "retired" });
    await client.dispose();
  });

  it("refuses a v1 daemon instead of mating across protocol versions", async () => {
    const { client, fakes } = makeV2Harness();
    const pending = client.spawnExecution("Ubuntu", spawnFields(), () => {});
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.helloV1();
    const response = await pending;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("EPROTOCOL");
    expect(client.isSupported("Ubuntu")).toBe(false);
    expect(client.isAvailable("Ubuntu")).toBe(false);
    await client.dispose();
  });
});
