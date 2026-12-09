import { describe, expect, it, vi } from "vitest";
import {
  createAdoptedWslexecPty,
  createWslexecPty,
  type WslExecOpenRequest,
  type WslexecPtyClient,
} from "./pty";
import type { WslexecExecutionContinuity } from "./clientV2";
import type { WslexecExecutionEvent, WslexecResponse } from "./protocol";

function makeContinuityClient(options: { generation?: string; rootId?: string } = {}) {
  type EventListener = (event: WslexecExecutionEvent) => void;
  const admission = Promise.withResolvers<WslexecResponse>();
  let listener: EventListener | undefined;
  let continuity: WslexecExecutionContinuity | undefined;
  let generation = options.generation ?? "gen-1";
  const client = {
    spawnExecution: vi.fn<
      (
        distro: string,
        fields: Record<string, unknown>,
        onEvent: EventListener,
        adopted?: WslexecExecutionContinuity,
      ) => Promise<WslexecResponse>
    >((_distro, _fields, onEvent, adopted) => {
      listener = onEvent;
      continuity = adopted;
      return admission.promise;
    }),
    input: vi.fn<(distro: string, executionId: string, data: Buffer) => boolean>(() => true),
    resize: vi.fn<(distro: string, executionId: string, cols: number, rows: number) => boolean>(
      () => true,
    ),
    close: vi.fn<(distro: string, executionId: string, mode: "polite" | "force") => boolean>(
      () => true,
    ),
    forgetExecution: vi.fn<(executionId: string) => void>(),
    streamIdentity: vi.fn<
      (executionId: string) => { streamGenerationId: string; rootId: string } | undefined
    >(() => ({
      streamGenerationId: generation,
      rootId: options.rootId ?? "instance-a",
    })),
  };
  return {
    client: client as unknown as WslexecPtyClient,
    raw: client,
    admit(result: Record<string, unknown> = { executionId: "generation-1", pid: 77 }) {
      admission.resolve({ id: 1, ok: true, result });
    },
    emit(event: WslexecExecutionEvent) {
      listener?.(event);
    },
    setGeneration(next: string) {
      generation = next;
    },
    continuity() {
      return continuity;
    },
  };
}

function openRequest(overrides: Partial<WslExecOpenRequest> = {}): WslExecOpenRequest {
  return {
    distro: "Ubuntu",
    command: "wsl.exe",
    args: ["-d", "Ubuntu", "--cd", "/home/u/proj", "--exec", "/bin/bash", "-l", "-i"],
    options: { name: "xterm-color", cols: 100, rows: 30, cwd: "C:\\repo", env: {} },
    execution: {
      operationId: "operation-1",
      operationSeq: 1,
      executionGenerationId: "generation-1",
      leaseId: "lease-1",
      scopeKey: "thread-1",
    },
    linuxPath: "/home/u/proj",
    ...overrides,
  };
}

function output(data: string | Buffer, from: number): WslexecExecutionEvent {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return { type: "output", data: bytes, from, to: from + bytes.length };
}

describe("WslexecPty v2 continuity", () => {
  it("decodes absolute output and exposes a UTF-8-safe stream commit", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    fake.emit(output("hello", 0));
    expect(data.join("")).toBe("hello");
    expect(pty.streamCommit()).toEqual({
      executionGenerationId: "generation-1",
      streamGenerationId: "gen-1",
      scopeKey: "thread-1",
      rootId: "instance-a",
      highWaterByte: 5,
    });

    // A split multibyte sequence holds the commit at the last clean boundary
    // until the decoder resolves it.
    fake.emit(output(Buffer.from([0xc3]), 5));
    expect(pty.streamCommit()?.highWaterByte).toBe(5);
    fake.emit(output(Buffer.from([0xa9]), 6));
    expect(data.join("")).toBe("helloé");
    expect(pty.streamCommit()?.highWaterByte).toBe(7);

    fake.emit({ type: "retired" });
    await pty.closed;
  });

  it("drops replay overlap by absolute position", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    fake.emit(output("abc", 0));
    fake.emit(output("abc", 0));
    expect(data.join("")).toBe("abc");
    fake.emit(output("d", 3));
    expect(data.join("")).toBe("abcd");
    expect(pty.streamCommit()?.highWaterByte).toBe(4);
    fake.emit({ type: "exited", exitCode: 0 });
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("accepts the replacement replay at its own origin and survives", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));

    fake.emit(output("old", 0));
    // A partial code point from the replaced generation must never flush into
    // the replacement stream.
    fake.emit(output(Buffer.from([0xc3]), 3));
    fake.setGeneration("gen-2");
    fake.emit({
      type: "stream-replaced",
      streamGenerationId: "gen-2",
      retainedFrom: 20,
      retainedTo: 26,
    });
    fake.emit(output("replay", 20));

    expect(data.join("")).toBe("oldreplay");
    expect(exits).toHaveLength(0);
    expect(pty.exitConfirmed).toBe(false);
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-2",
      highWaterByte: 26,
    });

    fake.emit({ type: "exited", exitCode: 0 });
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("keeps replacement-generation accounting at its own origin", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));

    fake.emit(output("abc", 0));
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-1",
      highWaterByte: 3,
    });
    fake.setGeneration("gen-2");
    fake.emit({
      type: "stream-replaced",
      streamGenerationId: "gen-2",
      retainedFrom: 9,
      retainedTo: 14,
    });
    // The new generation's commit floor is its own origin: the old generation's
    // position is never paired with the replacement identity.
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-2",
      highWaterByte: 9,
    });
    // A pre-replacement frame can no longer feed the replacement stream.
    fake.emit(output("abc", 0));
    expect(data.join("")).toBe("abc");
    fake.emit(output("hello", 9));
    expect(data.join("")).toBe("abchello");
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-2",
      highWaterByte: 14,
    });
    // Gap refusal is still armed after the replacement reset.
    fake.emit(output("gap!", 15));
    await pty.closed;
    expect(data.join("")).toContain("continuity gap");
    expect(exits).toEqual([{ exitCode: 1 }]);
    expect(pty.exitConfirmed).toBe(false);
  });

  it("slices an overlapping replacement replay without re-emitting bytes", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    fake.emit(output("abcdef", 0));
    fake.setGeneration("gen-2");
    fake.emit({
      type: "stream-replaced",
      streamGenerationId: "gen-2",
      retainedFrom: 0,
      retainedTo: 8,
    });
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-2",
      highWaterByte: 6,
    });
    fake.emit(output("cdef", 2));
    expect(data.join("")).toBe("abcdef");
    fake.emit(output("gh", 6));
    expect(data.join("")).toBe("abcdefgh");
    expect(pty.streamCommit()?.highWaterByte).toBe(8);
    fake.emit({ type: "exited", exitCode: 0 });
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("refuses a gap instead of fabricating continuity", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));

    fake.emit(output("abc", 0));
    fake.emit(output("def", 4));
    await pty.closed;
    expect(data.join("")).toContain("continuity gap");
    expect(exits).toEqual([{ exitCode: 1 }]);
    expect(pty.exitConfirmed).toBe(false);
  });

  it("advances the commit through the held tail when the execution exits", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    fake.emit(output("ok", 0));
    fake.emit(output(Buffer.from([0xe2, 0x82]), 2));
    expect(pty.streamCommit()?.highWaterByte).toBe(2);
    fake.emit({ type: "exited", exitCode: 0 });
    // The held lead+continuation flush as one replacement character; the whole
    // stream is now durably decodable.
    expect(pty.streamCommit()?.highWaterByte).toBe(4);
    expect(data.join("")).toContain("\ufffd");
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("passes the commit position as the readopt high-water provider", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    fake.emit(output("hello", 0));
    expect(fake.continuity()?.readoptHighWater()).toBe(5);
    expect(fake.raw.spawnExecution).toHaveBeenCalledOnce();
    fake.emit({ type: "retired" });
    await pty.closed;
  });

  it("adoption seeds the durable high-water and emits only the replay tail", async () => {
    const fake = makeContinuityClient();
    const pty = createAdoptedWslexecPty(
      fake.client,
      {
        distro: "Ubuntu",
        executionId: "generation-1",
        scopeKey: "thread-1",
        cols: 100,
        rows: 30,
      },
      { pid: 4242, highWater: 5, streamGenerationId: "gen-1" },
    );
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    expect(fake.raw.spawnExecution).not.toHaveBeenCalled();
    expect(pty.pid).toBe(4242);
    // Overlap at or below the ledger high-water is never re-emitted.
    pty.dispatch(output("hello", 0));
    expect(data).toEqual([]);
    pty.dispatch(output(" world", 5));
    expect(data.join("")).toBe(" world");
    expect(pty.streamCommit()).toMatchObject({
      executionGenerationId: "generation-1",
      streamGenerationId: "gen-1",
      highWaterByte: 11,
    });
    pty.dispatch({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("adoption accepts a replacement generation at its own origin", async () => {
    const fake = makeContinuityClient();
    const pty = createAdoptedWslexecPty(
      fake.client,
      { distro: "Ubuntu", executionId: "generation-1", scopeKey: "thread-1", cols: 80, rows: 24 },
      { pid: 7, highWater: 5, streamGenerationId: "gen-1" },
    );
    await pty.ready;
    const data: string[] = [];
    pty.onData((chunk) => data.push(chunk));

    fake.setGeneration("gen-2");
    pty.dispatch({
      type: "stream-replaced",
      streamGenerationId: "gen-2",
      retainedFrom: 9,
      retainedTo: 13,
    });
    pty.dispatch(output("repl", 9));
    expect(data.join("")).toBe("repl");
    expect(pty.streamCommit()).toMatchObject({
      streamGenerationId: "gen-2",
      highWaterByte: 13,
    });
    pty.dispatch({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });

  it("surfaces fencing without claiming execution loss", async () => {
    const fake = makeContinuityClient();
    const pty = createWslexecPty(fake.client, openRequest());
    fake.admit();
    await pty.ready;
    const data: string[] = [];
    const exits: { exitCode: number }[] = [];
    pty.onData((chunk) => data.push(chunk));
    pty.onExit((event) => exits.push(event));

    fake.emit({ type: "fenced", detail: "stale connection" });
    expect(data.join("")).toContain("fencing");
    expect(data.join("")).toContain("stale connection");
    expect(exits).toHaveLength(0);
    fake.emit({ type: "retired" });
    await pty.closed;
    expect(pty.exitConfirmed).toBe(true);
  });
});
