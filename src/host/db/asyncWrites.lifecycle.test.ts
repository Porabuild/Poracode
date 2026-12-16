import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AsyncDatabaseWrites,
  startManagedDatabase,
  closeAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
  isAsyncDatabaseWritesReady,
} from "./asyncWrites";
import { RuntimeWriteQueue, type RuntimeWriteFlush } from "./runtimeWriteQueue";

interface FakeWriterRequest {
  readonly id: number;
  readonly op: string;
  readonly params: Record<string, unknown>;
}

const state = vi.hoisted(() => ({
  children: [] as Array<{
    requests: FakeWriterRequest[];
    respond: (id: number, result: unknown) => void;
    respondRaw: (line: string) => void;
    stdinWrite: ReturnType<
      typeof vi.fn<(chunk: string, callback?: (error?: Error) => void) => boolean>
    >;
    kill: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => boolean;
    isReady: () => boolean;
    stderr: { emit: (event: string, payload: unknown) => boolean };
  }>,
}));

vi.mock("./profileConnection", () => ({ bumpProfileDataGeneration: vi.fn<() => void>() }));
const resolverState = vi.hoisted(() => ({
  binary: "/fixture/poracode-hostdb-writer" as string | undefined,
}));
vi.mock("./rustWriter", () => ({
  tryResolveHostDbWriterBinary: () => resolverState.binary,
}));
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeChild extends EventEmitter {
    requests: FakeWriterRequest[] = [];
    ref = vi.fn<() => void>();
    unref = vi.fn<() => void>();
    kill = vi.fn<(signal?: string) => boolean>((_signal?: string) => {
      this.emit("exit", 0, null);
      return true;
    });
    stdinWrite = vi.fn<(chunk: string, callback?: (error?: Error) => void) => boolean>(
      (chunk, callback) => {
        const request = JSON.parse(chunk) as FakeWriterRequest;
        this.requests.push(request);
        callback?.();
        if (request.op === "ping") {
          queueMicrotask(() =>
            this.respond(
              request.id,
              { pong: true },
              request.params.activityVersion === 2
                ? { activity: { version: 2, evidence: [], projects: [], threads: [] } }
                : undefined,
            ),
          );
        } else if (request.op === "shutdown") {
          queueMicrotask(() => {
            this.respond(request.id, null);
            this.emit("exit", 0, null);
          });
        }
        return true;
      },
    );
    stdin = Object.assign(new EventEmitter(), {
      write: (chunk: string, callback?: (error?: Error) => void) =>
        this.stdinWrite(chunk, callback),
    });
    stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn<() => void>() });
    stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn<() => void>() });
    respond(id: number, result: unknown, extra?: Record<string, unknown>): void {
      this.stdout.emit("data", `${JSON.stringify({ id, ok: true, result, ...extra })}\n`);
    }
    respondRaw(line: string): void {
      this.stdout.emit("data", `${line}\n`);
    }
  }
  return {
    spawn: vi.fn<() => unknown>(() => {
      const child = new FakeChild();
      state.children.push(child as never);
      return child;
    }),
    spawnSync: vi.fn<() => unknown>(),
  };
});

async function createReadyWriter(): Promise<{
  writer: AsyncDatabaseWrites;
  child: (typeof state.children)[number];
}> {
  const writer = new AsyncDatabaseWrites("fixture.sqlite");
  const child = state.children.at(-1)!;
  await vi.waitFor(() => {
    if (!writer.isReady) throw new Error("writer not ready");
  });
  return { writer, child };
}

function startWrite(writer: AsyncDatabaseWrites, batch = false) {
  const syncWrite = vi.fn<RuntimeWriteFlush>();
  const queue = new RuntimeWriteQueue(syncWrite);
  queue.enqueue("t", [
    {
      type: "content.delta",
      threadId: "t",
      itemId: "i",
      stream: "assistant_text",
      delta: "ONCE",
    },
  ]);
  if (batch) {
    queue.enqueue("u", [
      {
        type: "content.delta",
        threadId: "u",
        itemId: "i",
        stream: "assistant_text",
        delta: "ONCE",
      },
    ]);
  }
  const flushing = queue.flushBudgetedAsync(
    { maxThreads: 4, maxBytes: 1024, maxMs: 2 },
    {
      writeAsync: (id, events) => writer.writeSingle(id, events),
      atomicBatchWriterAsync: (batches) => writer.writeBatches(batches),
    },
  );
  return { queue, syncWrite, flushing };
}

function writeRequestOf(child: (typeof state.children)[number]) {
  return child.requests.find((request) => request.op.startsWith("apply_"))!;
}

afterEach(() => {
  state.children.length = 0;
  vi.useRealTimers();
});

describe("async database write custody", () => {
  it.each([false, true])(
    "waits beyond four seconds for the actual commit receipt before closing (batch=%s)",
    async (batch) => {
      const { writer, child } = await createReadyWriter();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { queue, syncWrite, flushing } = startWrite(writer, batch);
      const settled = vi.fn<() => void>();
      const closing = writer.close();
      void closing.then(settled);
      await vi.advanceTimersByTimeAsync(4_100);
      expect(settled).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(queue.pendingEvents("t")).toBe(1);
      child.respond(writeRequestOf(child).id, { outcome: "committed" });
      await flushing;
      await closing;
      expect(queue.flushThreadThrough("t", Number.MAX_SAFE_INTEGER).kind).toBe("empty");
      expect(syncWrite).not.toHaveBeenCalled();
      expect(queue.hasPending()).toBe(false);
      expect(child.requests.map((sent) => sent.op)).toEqual([
        "ping",
        batch ? "apply_runtime_event_batches" : "apply_thread_runtime_events",
        "shutdown",
      ]);
    },
  );

  it.each(["error", "exit", "unexpected-response"])(
    "keeps unconfirmed writes reserved after writer %s and refuses close/replay",
    async (failure) => {
      const { writer, child } = await createReadyWriter();
      const { queue, syncWrite, flushing } = startWrite(writer);
      const settled = vi.fn<() => void>();
      void flushing.then(settled);
      // Let the queue post the write before failing the writer.
      await vi.waitFor(() => {
        if (!child.requests.some((request) => request.op.startsWith("apply_"))) {
          throw new Error("write not posted");
        }
      });
      if (failure === "error") child.emit("error", new Error("writer failure"));
      else if (failure === "exit") child.emit("exit", 1, null);
      else child.respond(writeRequestOf(child).id, { outcome: "bogus" });
      await expect(writer.close()).rejects.toThrow("write outcomes are unconfirmed");
      expect(() => writer.terminateSync()).toThrow("must join");
      expect(queue.hasAsyncWriteInFlight("t")).toBe(true);
      expect(queue.pendingEvents("t")).toBe(1);
      expect(queue.flushThreadThrough("t", Number.MAX_SAFE_INTEGER).kind).toBe("failed");
      expect(queue.flushBudgeted({ maxThreads: 4, maxBytes: 1024, maxMs: 2 }).flushedThreads).toBe(
        0,
      );
      expect(syncWrite).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
    },
  );

  it("retains the registered writer when synchronous release or close cannot join it", async () => {
    vi.resetModules();
    const writes = await import("./asyncWrites");
    writes.enableAsyncDatabaseWrites("fixture.sqlite");
    const child = state.children.at(-1)!;
    await vi.waitFor(() => {
      if (!writes.getAsyncDatabaseWrites()) throw new Error("writer not ready");
    });
    const writer = writes.getAsyncDatabaseWrites()!;
    void writer.writeSingle("t", [
      {
        type: "content.delta",
        threadId: "t",
        itemId: "i",
        stream: "assistant_text",
        delta: "ONCE",
      },
    ]);
    expect(() => writes.releaseAsyncDatabaseWritesSync()).toThrow("must join");
    expect(writes.getAsyncDatabaseWrites()).toBe(writer);
    child.emit("exit", 1, null);
    await expect(writes.closeAsyncDatabaseWrites()).rejects.toThrow(
      "write outcomes are unconfirmed",
    );
    expect(() => writes.releaseAsyncDatabaseWritesSync()).toThrow("must join");
    expect(() => writes.enableAsyncDatabaseWrites("successor.sqlite")).toThrow("must join");
  });

  it("logs once when the writer binary cannot be resolved", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    resolverState.binary = undefined;
    const writer = new AsyncDatabaseWrites("fixture.sqlite");
    expect(writer.isReady).toBe(false);
    expect(errorSpy.mock.calls.length).toBe(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("not found");
    errorSpy.mockRestore();
    resolverState.binary = "/fixture/poracode-hostdb-writer";
    await writer.close();
  });

  it("includes the writer stderr tail in the unconfirmed-outcomes error", async () => {
    const { writer, child } = await createReadyWriter();
    const { flushing } = startWrite(writer);
    await vi.waitFor(() => {
      if (!child.requests.some((request) => request.op.startsWith("apply_"))) {
        throw new Error("write not posted");
      }
    });
    child.stderr.emit("data", "writer exploded\n");
    child.emit("exit", 1, null);
    await expect(writer.close()).rejects.toThrow(/writer exploded/);
    void flushing.catch(() => {});
  });

  it("allows replay only when the stdin write failed before transferring write custody", async () => {
    const { writer, child } = await createReadyWriter();
    child.stdinWrite.mockImplementationOnce(() => {
      throw new Error("write failed");
    });
    const queue = new RuntimeWriteQueue(vi.fn<RuntimeWriteFlush>());
    queue.enqueue("t", [
      {
        type: "content.delta",
        threadId: "t",
        itemId: "i",
        stream: "assistant_text",
        delta: "ONCE",
      },
    ]);
    expect(
      (await queue.flushThreadThroughAsync("t", 1, (id, events) => writer.writeSingle(id, events)))
        .kind,
    ).toBe("failed");
    expect(queue.hasAsyncWriteInFlight("t")).toBe(false);
    expect(queue.flushThreadThrough("t", 1).kind).toBe("committed");
    await writer.close();
  });
});

it("keeps compression in the shutdown drain after the read snapshot is ready", async () => {
  await startManagedDatabase("fixture.sqlite", "/fixture/hostd", ["--managed-stdio-v2"]);
  const child = state.children.at(-1)!;
  const writer = getAsyncDatabaseWrites()!;
  const pinned = Promise.withResolvers<void>();
  const staging = writer.stageThreadTransfer("t", "items.json.gz", pinned.resolve);
  const id = child.requests.find((request) => request.op === "stage_thread_transfer")!.id;
  child.respondRaw(JSON.stringify({ id, snapshotReady: true }));
  await pinned.promise;
  const closing = closeAsyncDatabaseWrites();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.requests.some((request) => request.op === "shutdown")).toBe(false);
  } finally {
    child.respond(id, { itemCount: 1 });
    await closing;
  }
  await expect(staging).resolves.toEqual({ itemCount: 1 });
});

it("keeps a closing managed owner fenced until the last native receipt", async () => {
  await startManagedDatabase("fixture.sqlite", "/fixture/hostd", ["--managed-stdio-v2"]);
  const child = state.children.at(-1)!;
  const writer = getAsyncDatabaseWrites()!;
  const { flushing, syncWrite, queue } = startWrite(writer);
  const closing = closeAsyncDatabaseWrites();
  try {
    expect(() => getAsyncDatabaseWrites()).toThrow("Refusing to switch database writers");
    expect(child.requests.some((request) => request.op === "shutdown")).toBe(false);
  } finally {
    child.respond(writeRequestOf(child).id, { outcome: "committed" });
    await flushing;
    await closing;
  }
  expect(queue.pendingEvents("t")).toBe(0);
  expect(syncWrite).not.toHaveBeenCalled();
  expect(getAsyncDatabaseWrites()).toBeNull();
});

it("surfaces an unconfirmed drain without releasing the outstanding native batch", async () => {
  const { writer, child } = await createReadyWriter();
  const { flushing, syncWrite, queue } = startWrite(writer, true);
  const drain = writer.joinDrain(flushing);
  child.emit("exit", 1, null);
  await expect(drain).rejects.toThrow("write outcomes are unconfirmed");
  expect(queue.hasAsyncWriteInFlight("t")).toBe(true);
  expect(queue.hasAsyncWriteInFlight("u")).toBe(true);
  expect(syncWrite).not.toHaveBeenCalled();
  await expect(writer.close()).rejects.toThrow("write outcomes are unconfirmed");
});

it("refuses synchronous failover after a managed host dies", async () => {
  await startManagedDatabase("fixture.sqlite", "/fixture/hostd", ["--managed-stdio-v2"]);
  try {
    expect(isAsyncDatabaseWritesReady()).toBe(true);
    state.children.at(-1)!.emit("exit", 1, null);
    expect(() => getAsyncDatabaseWrites()).toThrow("Refusing to switch database writers");
    expect(() => isAsyncDatabaseWritesReady()).toThrow("Refusing to switch database writers");
  } finally {
    await closeAsyncDatabaseWrites();
  }
  expect(getAsyncDatabaseWrites()).toBeNull();
});
