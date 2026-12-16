import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { RuntimeEventBuffer, type RuntimeEventBufferOverflow } from "./runtimeEventBuffer";
import { RuntimeEventSpool, type RuntimeEventSpoolRequestInterceptor } from "./runtimeEventSpool";

const OP_EVENT_GET = 6;
const OP_EVENT_DELETE = 7;
const OP_EVENT_PUT_BATCH = 8;

function errorReply(frame: Buffer, message: string, maxResponseBytes: number): Buffer {
  const messageBytes = Buffer.from(message, "utf8").subarray(0, Math.max(0, maxResponseBytes - 5));
  const response = Buffer.alloc(5 + messageBytes.length);
  response[0] = 1;
  response.writeUInt32BE(frame.readUInt32BE(1), 1);
  messageBytes.copy(response, 5);
  return response;
}

function failSpillOperation(
  op: number,
  occurrence = 1,
  message = "fixture spill failure",
): RuntimeEventSpoolRequestInterceptor {
  let seen = 0;
  return (frame, maxResponseBytes, send) =>
    frame[0] === op && ++seen === occurrence
      ? errorReply(frame, message, maxResponseBytes)
      : send();
}
function createSpool(interceptRequest: RuntimeEventSpoolRequestInterceptor) {
  return () => new RuntimeEventSpool({ interceptRequest });
}

type SpoolPort = Pick<
  RuntimeEventSpool,
  | "records"
  | "bytes"
  | "append"
  | "appendBatch"
  | "nextBytes"
  | "peek"
  | "consume"
  | "shift"
  | "close"
>;

function createInMemorySpool(): RuntimeEventSpool {
  const queue: Array<{ event: RuntimeEvent; bytes: number }> = [];
  let head = 0;
  let totalBytes = 0;
  const spool: SpoolPort = {
    get records() {
      return queue.length - head;
    },
    get bytes() {
      return totalBytes;
    },
    append(_threadId, event, bytes) {
      queue.push({ event, bytes });
      totalBytes += bytes;
    },
    appendBatch(records) {
      for (const record of records) {
        queue.push({ event: record.event, bytes: record.bytes });
        totalBytes += record.bytes;
      }
    },
    nextBytes() {
      const next = queue[head];
      if (!next) throw new Error("Runtime event spool is empty");
      return next.bytes;
    },
    peek() {
      const next = queue[head];
      if (!next) throw new Error("Runtime event spool is empty");
      return next;
    },
    consume() {
      const next = queue[head];
      if (!next) throw new Error("Runtime event spool is empty");
      head++;
      totalBytes -= next.bytes;
      return undefined;
    },
    shift() {
      const next = queue[head];
      if (!next) throw new Error("Runtime event spool is empty");
      head++;
      totalBytes -= next.bytes;
      return next;
    },
    close() {
      head = queue.length;
      totalBytes = 0;
    },
  };
  return spool as unknown as RuntimeEventSpool;
}

it("retains a default-limit burst while canonical credit is exhausted", () => {
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const sent: SupervisorEvent[] = [];
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (event) => {
      sent.push(event);
    },
    {
      canonicalCapacity: () => credit,
      onOverflow: overflow,
    },
  );
  const events: RuntimeEvent[] = Array.from({ length: 9 }, (_, i) => ({
    type: "content.delta",
    threadId: "t1",
    itemId: `item-${i}`,
    stream: "command_output",
    delta: "x".repeat(249_000),
  }));
  for (const event of events) buffer.append("t1", event);
  expect(overflow).not.toHaveBeenCalled();
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  const actual = sent.flatMap((envelope) =>
    envelope.type === "thread-runtime-event"
      ? [envelope.event]
      : envelope.type === "thread-runtime-events"
        ? envelope.events
        : [],
  );
  expect(actual).toEqual(events);
  expect(buffer.hasPending()).toBe(false);
});

it("drains a long spool one credit at a time, retaining exact UTF-16 and stop order", () => {
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const sent: SupervisorEvent[] = [];
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (event, meta) => {
      sent.push(event);
      if (event.type !== "thread-runtime-event" || event.event.type !== "error")
        credit -= meta!.estimatedBytes!;
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 3,
      maxEnvelopeBytesPerThread: 200_000,
      onOverflow: overflow,
    },
  );
  const texts = Array.from(
    { length: 60 },
    (_, i) => `${i}:\ud800\udc00\ud800\udc00\udfff\\\n${"x".repeat(60_000)}`,
  );
  for (const [i, text] of texts.entries())
    buffer.append("t", {
      type: "content.delta",
      threadId: "t",
      itemId: `i${i}`,
      stream: "command_output",
      delta: text,
    });
  const marker: SupervisorEvent = {
    type: "thread-runtime-event",
    threadId: "t",
    event: { type: "error", threadId: "t", message: "stop" },
  };
  buffer.queueStopMarker("t", marker);
  for (let i = 0; i < texts.length; i++) {
    credit = 100_000;
    buffer.setCanonicalCapacity(credit);
    expect(sent.length).toBe(i + 1 + (i === texts.length - 1 ? 1 : 0));
  }
  expect(sent.at(-1)).toEqual(marker);
  const deltas = sent.slice(0, -1).map((envelope) => {
    if (envelope.type !== "thread-runtime-event" || envelope.event.type !== "content.delta")
      throw new Error("expected delta");
    return envelope.event.delta;
  });
  expect(deltas).toEqual(texts);
  expect(overflow).not.toHaveBeenCalled();
  expect(buffer.hasPending()).toBe(false);
  credit = Infinity;
  buffer.append("t", {
    type: "content.delta",
    threadId: "t",
    itemId: "after",
    stream: "assistant_text",
    delta: "after",
  });
  buffer.flush();
  expect(sent.at(-1)).toMatchObject({ event: { delta: "after" } });
});

it("preserves trusted producer origins through the spool", async () => {
  const { captureRuntimePayloadOrigin, serializeRuntimePayloadOrigins } =
    await import("@/shared/runtimePayloadOriginProtocol");
  const sent: SupervisorEvent[] = [];
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (event) => {
      sent.push(event);
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0 },
  );
  const event = captureRuntimePayloadOrigin(
    {
      type: "item.updated",
      threadId: "t",
      itemId: "i",
      payload: { text: "\ud800" },
    } as RuntimeEvent,
    "fixture.test/v1",
  );
  buffer.append("t", event);
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(serializeRuntimePayloadOrigins(sent[0]!, "test")).toMatchObject({
    runtimePayloadOrigins: { entries: [[0, 0, "fixture.test/v1"]] },
  });
  expect(sent[0]).toMatchObject({ event: { payload: { text: "\ud800" } } });
});

it("gives another thread a turn while a long spool consumes credit", () => {
  let credit = 0;
  const sent: SupervisorEvent[] = [];
  const buffer = new RuntimeEventBuffer(
    (event, meta) => {
      sent.push(event);
      credit -= meta!.estimatedBytes!;
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 1,
      maxEnvelopeBytesPerThread: 500,
      maxEnvelopeBytesTotal: 500,
    },
  );
  for (let i = 0; i < 10; i++)
    buffer.append("a", {
      type: "content.delta",
      threadId: "a",
      itemId: `i${i}`,
      stream: "assistant_text",
      delta: "a",
    });
  buffer.append("b", {
    type: "content.delta",
    threadId: "b",
    itemId: "b",
    stream: "assistant_text",
    delta: "b",
  });
  for (let i = 0; i < 3; i++) {
    credit = 600;
    buffer.setCanonicalCapacity(credit);
  }
  expect(
    sent.flatMap((e) =>
      e.type === "thread-runtime-event"
        ? [e.threadId]
        : e.type === "thread-runtime-events"
          ? [e.threadId]
          : e.type === "thread-runtime-events-multi"
            ? e.batches.map((b) => b.threadId)
            : [],
    ),
  ).toContain("b");
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(buffer.hasPending()).toBe(false);
});

it.each(["clear", "thread"])("removes spool resources on %s", async (action) => {
  const { RuntimeEventSpool: Spool } = await import("./runtimeEventSpool");
  const close = vi.spyOn(Spool.prototype, "close");
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => 0,
    maxPendingEventsPerThread: 0,
  });
  buffer.append("t", {
    type: "content.delta",
    threadId: "t",
    itemId: "i",
    stream: "assistant_text",
    delta: "held",
  });
  expect(close).not.toHaveBeenCalled();
  if (action === "clear") buffer.clear();
  else buffer.clearAllForThread("t");
  expect(close).toHaveBeenCalledOnce();
  close.mockRestore();
  expect(buffer.hasPending()).toBe(false);
});

it("reports a spool write failure explicitly and keeps previously accepted events ordered", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const sent: SupervisorEvent[] = [];
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(e);
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 1,
      onOverflow: overflow,
      createSpool: createSpool(failSpillOperation(OP_EVENT_PUT_BATCH, 2, "disk full")),
    },
  );
  for (const i of [1, 2, 3])
    buffer.append("t", {
      type: "content.delta",
      threadId: "t",
      itemId: `i${i}`,
      stream: "assistant_text",
      delta: `${i}`,
    });
  expect(overflow).toHaveBeenCalledWith(expect.objectContaining({ reason: "disk" }));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  const events = sent.flatMap((e) =>
    e.type === "thread-runtime-event"
      ? [e.event]
      : e.type === "thread-runtime-events"
        ? e.events
        : [],
  );
  expect(events.map((e) => (e as { itemId: string }).itemId)).toEqual(["i1", "i2", "i3"]);
  log.mockRestore();
});

it("splits a greater-than-8 MiB unicode replacement before the hard limit", () => {
  const sent: SupervisorEvent[] = [];
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (event) => {
      sent.push(event);
    },
    { canonicalCapacity: () => credit, onOverflow: overflow },
  );
  const text = "λ😀\ud800\\\n".repeat(1_200_000);
  const original: RuntimeEvent = {
    type: "content.delta",
    threadId: "t",
    itemId: "large",
    stream: "assistant_text",
    delta: text,
    replace: true,
  };
  expect(Buffer.byteLength(JSON.stringify(original))).toBeGreaterThan(8 * 1024 * 1024);
  buffer.append("t", original);
  expect(overflow).not.toHaveBeenCalled();
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  const events = sent.flatMap((e) =>
    e.type === "thread-runtime-event"
      ? [e.event]
      : e.type === "thread-runtime-events"
        ? e.events
        : [],
  );
  const fragments = events.map((e) => {
    if (e.type !== "content.delta") throw new Error("expected delta");
    return e;
  });
  expect(fragments.length).toBeGreaterThan(8);
  expect(fragments.map((e) => e.delta).join("")).toBe(text);
  expect(fragments[0]!.replace).toBe(true);
  expect(fragments.slice(1).every((e) => e.replace === undefined)).toBe(true);
  expect(buffer.hasPending()).toBe(false);
});

it("spools beyond the default event-count limit without stopping", () => {
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  let credit = 0;
  let received = 0;
  const buffer = new RuntimeEventBuffer(
    (e) => {
      if (e.type === "thread-runtime-event") received++;
      else if (e.type === "thread-runtime-events") received += e.events.length;
    },
    { canonicalCapacity: () => credit, onOverflow: overflow },
  );
  for (let i = 0; i < 2_101; i++)
    buffer.append("t", {
      type: "content.delta",
      threadId: "t",
      itemId: `${i}`,
      stream: "assistant_text",
      delta: "x",
    });
  expect(overflow).not.toHaveBeenCalled();
  expect(buffer.pendingStats().events).toBe(2_101);
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(received).toBe(2_101);
  expect(buffer.hasPending()).toBe(false);
});

it("stops a thread when its separate spill quota is exhausted and bounds the tail", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => 0,
    maxPendingEventsPerThread: 1,
    maxSpilledEventsPerThread: 2,
    onOverflow: overflow,
  });
  try {
    for (let i = 0; i < 100; i++) buffer.append("a", item("a", String(i)));
    expect(overflow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "disk" }));
    // Two events occupy the spill quota; the existing bounded post-stop tail
    // can retain at most two more events.
    expect(buffer.pendingStats().events).toBeLessThanOrEqual(4);
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("enforces spill byte quotas and the global spill quota", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const sameEvent = item("a", "same");
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => 0,
    maxPendingEventsPerThread: 0,
    maxSpilledBytesPerThread: estimateRuntimeEventBytes(sameEvent),
    maxSpilledEventsGlobal: 1,
    onOverflow: overflow,
  });
  try {
    buffer.append("a", sameEvent);
    buffer.append("a", sameEvent);
    expect(overflow).toHaveBeenCalledOnce();
    expect(buffer.pendingStats().events).toBe(2);
    // The first thread consumes the global event quota, so a second thread
    // cannot create another scratch worker or bypass the global ceiling.
    buffer.append("b", item("b", "other"));
    expect(overflow).toHaveBeenCalledTimes(2);
    expect(buffer.pendingStats().events).toBeLessThanOrEqual(3);
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("caps active spill workers and releases a slot when a thread is cleared", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => 0,
    maxPendingEventsPerThread: 0,
    maxActiveSpills: 1,
    onOverflow: overflow,
  });
  try {
    buffer.append("a", item("a", "first"));
    buffer.append("b", item("b", "blocked"));
    expect(overflow).toHaveBeenCalledOnce();
    expect(buffer.pendingStats().events).toBe(2);
    buffer.clearAllForThread("a");
    buffer.append("c", item("c", "released"));
    expect((buffer as unknown as { activeSpills: number }).activeSpills).toBe(1);
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("bounds simultaneous spool reads across threads", () => {
  let credit = 0;
  const resident: number[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    () => {
      resident.push((buffer as unknown as { totalBytes: number }).totalBytes);
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0, maxPendingBytesGlobal: 2_000 },
  );
  for (let i = 0; i < 12; i++)
    buffer.append(`t${i}`, {
      type: "content.delta",
      threadId: `t${i}`,
      itemId: "i",
      stream: "assistant_text",
      delta: "x".repeat(1_000),
    });
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(Math.max(...resident)).toBeLessThanOrEqual(2_000);
  expect(buffer.hasPending()).toBe(false);
});

function item(threadId: string, itemId: string, size = 1): RuntimeEvent {
  return {
    type: "content.delta",
    threadId,
    itemId,
    stream: "command_output",
    delta: "x".repeat(size),
  };
}

function names(event: SupervisorEvent): string[] {
  const events =
    event.type === "thread-runtime-event"
      ? [event.event]
      : event.type === "thread-runtime-events"
        ? event.events
        : event.type === "thread-runtime-events-multi"
          ? event.batches.flatMap((b) => b.events)
          : [];
  return events.map((e) => ("itemId" in e ? e.itemId : e.type === "error" ? e.message : e.type));
}

function stop(threadId: string, message = "STOP"): SupervisorEvent {
  return { type: "thread-runtime-event", threadId, event: { type: "error", threadId, message } };
}

it("retains spool heads on insufficient credit and drains other threads without reordering", () => {
  let credit = 0;
  const sent: string[] = [];
  const buffer = new RuntimeEventBuffer(
    (e, meta) => {
      sent.push(...names(e));
      credit -= meta!.estimatedBytes!;
    },
    { canonicalCapacity: () => credit, maxPendingEventsGlobal: 1, maxPendingEventsPerThread: 1 },
  );
  for (const id of ["a1", "a2", "a3"]) buffer.append("a", item("a", id, 1000));
  credit = 1;
  buffer.setCanonicalCapacity(credit);
  buffer.append("b", item("b", "b1"));
  buffer.append("c", item("c", "c1"));
  credit = 550;
  buffer.setCanonicalCapacity(credit);
  credit = 550;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["b1", "c1"]);
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["b1", "c1", "a1", "a2", "a3"]);
  expect(buffer.hasPending()).toBe(false);
});

it("delivers a credit-fitting prefix without waiting for the rest of the batch", () => {
  let credit = 0;
  const sent: string[] = [];
  const buffer = new RuntimeEventBuffer(
    (e, meta) => {
      sent.push(...names(e));
      credit -= meta!.estimatedBytes!;
    },
    { canonicalCapacity: () => credit },
  );
  buffer.append("a", item("a", "a1"));
  buffer.append("a", item("a", "a2"));
  credit = 550;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["a1"]);
  credit = 550;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["a1", "a2"]);
});

it("continues independent spool queues after a sender rejects one head", () => {
  let credit = 0;
  let reject = true;
  const sent: string[] = [];
  const buffer = new RuntimeEventBuffer(
    (e) => {
      if (reject && names(e).includes("a1")) return false;
      sent.push(...names(e));
      return true;
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0 },
  );
  buffer.append("a", item("a", "a1"));
  buffer.append("b", item("b", "b1"));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["b1"]);
  reject = false;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["b1", "a1"]);
  expect(buffer.hasPending()).toBe(false);
});

it("does not redeliver an in-flight head when the sender synchronously signals capacity", () => {
  let credit = 0;
  const sent: string[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(...names(e));
      buffer.setCanonicalCapacity(Infinity);
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0 },
  );
  buffer.append("a", item("a", "a1"));
  buffer.append("a", item("a", "a2"));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["a1", "a2"]);
  expect(buffer.hasPending()).toBe(false);
});

it("queues a failed write before invoking a reentrant overflow stop", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let credit = 0;
  const sent: string[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(...names(e));
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 1,
      createSpool: createSpool(failSpillOperation(OP_EVENT_PUT_BATCH, 2, "disk full")),
      onOverflow: () => {
        buffer.releaseThread("a");
        buffer.queueStopMarker("a", stop("a"));
      },
    },
  );
  buffer.append("a", item("a", "a1"));
  buffer.append("a", item("a", "a2"));
  credit = Infinity;
  buffer.append("a", item("a", "a3"));
  buffer.flush();
  expect(sent).toEqual(["a1", "a2", "a3", "STOP"]);
  expect(buffer.pendingStats()).toEqual({ events: 0, bytes: 0, threads: 0 });
  log.mockRestore();
});

it("reports unreadable scratch and releases its marker without blocking other sessions", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  let credit = 0;
  const sent: string[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(...names(e));
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 0,
      createSpool: createSpool(failSpillOperation(OP_EVENT_GET, 1, "unreadable")),
      onOverflow: (info) => {
        overflow(info);
        buffer.releaseThread("a");
        buffer.queueStopMarker("a", stop("a"));
      },
    },
  );
  buffer.append("a", item("a", "a1"));
  buffer.append("b", item("b", "b1"));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(overflow).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", reason: "disk" }));
  expect(sent).toContain("b1");
  expect(sent).toContain("STOP");
  expect(buffer.pendingStats().threads).toBe(0);
  expect(buffer.hasPending()).toBe(false);
  log.mockRestore();
});

it("retains refused markers and preserves successive marker boundaries", () => {
  let credit = 0;
  let reject = true;
  const sent: string[] = [];
  const buffer = new RuntimeEventBuffer(
    (e) => {
      if (reject && names(e).includes("STOP-1")) return false;
      sent.push(...names(e));
      return true;
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0 },
  );
  buffer.append("a", item("a", "a1"));
  buffer.queueStopMarker("a", stop("a", "STOP-1"));
  buffer.append("a", item("a", "a2"));
  buffer.queueStopMarker("a", stop("a", "STOP-2"));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["a1"]);
  reject = false;
  buffer.setCanonicalCapacity(credit);
  expect(sent).toEqual(["a1", "STOP-1", "a2", "STOP-2"]);
  expect(buffer.hasPending()).toBe(false);
});

it("visits spool heads linearly across independent threads", async () => {
  const { RuntimeEventSpool: Spool } = await import("./runtimeEventSpool");
  const reads = vi.spyOn(Spool.prototype, "nextBytes");
  let credit = 0;
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => credit,
    maxPendingEventsPerThread: 0,
    maxPendingEventsGlobal: 1,
  });
  for (let i = 0; i < 40; i++) buffer.append(`t${i}`, item(`t${i}`, `i${i}`));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(80);
  expect(buffer.hasPending()).toBe(false);
  reads.mockRestore();
});

it("retains a marker queued from inside the sender behind the accepted prefix", () => {
  const sent: string[] = [];
  let buffer!: RuntimeEventBuffer;
  let queued = false;
  buffer = new RuntimeEventBuffer((event) => {
    sent.push(...names(event));
    if (!queued) {
      queued = true;
      buffer.append("a", item("a", "a2"));
      buffer.queueStopMarker("a", stop("a"));
    }
  });
  buffer.append("a", item("a", "a1"));
  buffer.flush();
  expect(sent).toEqual(["a1", "a2", "STOP"]);
  expect(buffer.hasPending()).toBe(false);
});

it("limits synchronous spool draining and schedules the remaining work", () => {
  vi.useFakeTimers();
  let credit = 0;
  let received = 0;
  const buffer = new RuntimeEventBuffer(
    () => {
      received++;
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 0,
      createSpool: createInMemorySpool,
    },
  );
  for (let i = 0; i < 4_100; i++) buffer.append("a", item("a", String(i)));
  credit = Infinity;
  buffer.setCanonicalCapacity(credit);
  expect(received).toBe(4_096);
  expect(buffer.hasPending()).toBe(true);
  vi.advanceTimersByTime(16);
  expect(received).toBe(4_100);
  expect(buffer.hasPending()).toBe(false);
  vi.useRealTimers();
});

it("bounds the tail of a producer that keeps writing after a disk failure", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => 0,
    maxPendingEventsPerThread: 1,
    maxPendingEventsGlobal: 1,
    onOverflow: overflow,
    createSpool: createSpool(failSpillOperation(OP_EVENT_PUT_BATCH, 1, "disk full")),
  });
  for (let i = 0; i < 100; i++) buffer.append("a", item("a", String(i)));
  expect(overflow).toHaveBeenCalledOnce();
  expect(buffer.pendingStats().events).toBeLessThanOrEqual(2);
  buffer.clear();
  log.mockRestore();
});

it("finishes an entire split event before a failed native spill stops the thread", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let credit = 0;
  const sent: SupervisorEvent[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(e);
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 1,
      createSpool: createSpool(
        failSpillOperation(OP_EVENT_PUT_BATCH, 2, "native spill unavailable"),
      ),
      onOverflow: () => {
        buffer.releaseThread("a");
        buffer.queueStopMarker("a", stop("a"));
      },
    },
  );
  try {
    buffer.append("a", item("a", "a1"));
    buffer.append("a", item("a", "a2"));
    credit = Infinity;
    buffer.append("a", item("a", "split", 3 * 1024 * 1024));
    buffer.flush();
    const events = sent.flatMap((e) =>
      e.type === "thread-runtime-event"
        ? [e.event]
        : e.type === "thread-runtime-events"
          ? e.events
          : e.type === "thread-runtime-events-multi"
            ? e.batches.flatMap((b) => b.events)
            : [],
    );
    const fragments = events.filter((e) => e.type === "content.delta" && e.itemId === "split");
    expect(fragments.length).toBeGreaterThan(1);
    expect(fragments.map((e) => (e.type === "content.delta" ? e.delta : "")).join("")).toBe(
      "x".repeat(3 * 1024 * 1024),
    );
    expect(events.at(-1)).toEqual(
      (stop("a") as Extract<SupervisorEvent, { type: "thread-runtime-event" }>).event,
    );
    expect(buffer.hasPending()).toBe(false);
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("continues a readable spool suffix after deletion reports an error", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let credit = 0;
  const sent: string[] = [];
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e) => {
      sent.push(...names(e));
    },
    {
      canonicalCapacity: () => credit,
      maxPendingEventsPerThread: 0,
      createSpool: createSpool(failSpillOperation(OP_EVENT_DELETE, 1, "delete reply failed")),
      onOverflow: (info) => {
        overflow(info);
        buffer.queueStopMarker("a", stop("a"));
      },
    },
  );
  try {
    buffer.append("a", item("a", "a1"));
    buffer.append("a", item("a", "a2"));
    buffer.append("a", item("a", "a3"));
    credit = Infinity;
    buffer.setCanonicalCapacity(credit);
    expect(sent).toEqual(["a1", "a2", "a3", "STOP"]);
    expect(overflow).toHaveBeenCalledOnce();
    expect(buffer.pendingStats()).toEqual({ events: 0, bytes: 0, threads: 0 });
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("removes an unreadable spool and releases its active slot", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let credit = 0;
  const overflow = vi.fn<(info: RuntimeEventBufferOverflow) => void>();
  const buffer = new RuntimeEventBuffer(() => {}, {
    canonicalCapacity: () => credit,
    maxPendingEventsPerThread: 0,
    maxActiveSpills: 1,
    onOverflow: overflow,
    createSpool: createSpool(failSpillOperation(OP_EVENT_GET, 1, "unreadable")),
  });
  try {
    buffer.append("a", item("a", "a1"));
    credit = Infinity;
    buffer.setCanonicalCapacity(credit);
    expect(overflow).toHaveBeenCalledOnce();
    expect(buffer.pendingStats()).toEqual({ events: 0, bytes: 0, threads: 0 });
    credit = 0;
    buffer.append("b", item("b", "fresh"));
    expect((buffer as unknown as { activeSpills: number }).activeSpills).toBe(1);
  } finally {
    buffer.clear();
    log.mockRestore();
  }
});

it("honors a reentrant capacity wake for another thread during release", () => {
  let credit = 0;
  const sent: string[] = [];
  let buffer!: RuntimeEventBuffer;
  buffer = new RuntimeEventBuffer(
    (e, meta) => {
      sent.push(...names(e));
      credit -= meta!.estimatedBytes!;
      if (names(e).includes("a1")) {
        credit = 1000;
        buffer.setCanonicalCapacity(credit);
      }
    },
    { canonicalCapacity: () => credit, maxPendingEventsPerThread: 0 },
  );
  buffer.append("b", item("b", "b1"));
  buffer.append("a", item("a", "a1"));
  credit = 1000;
  buffer.releaseThread("a");
  expect(sent).toEqual(["a1", "b1"]);
  expect(buffer.hasPending()).toBe(false);
});

it("does not re-estimate the resident suffix after each partial delivery", () => {
  let credit = 0;
  const buffer = new RuntimeEventBuffer(
    (_e, meta) => {
      credit -= meta!.estimatedBytes!;
    },
    { canonicalCapacity: () => credit },
  );
  for (let i = 0; i < 1000; i++) buffer.append("a", item("a", String(i)));
  const batch = (
    buffer as unknown as { pending: Map<string, { events: RuntimeEvent[] }> }
  ).pending.get("a")!;
  const reduce = vi.spyOn(batch.events, "reduce");
  for (let i = 0; i < 1000; i++) {
    credit = 550;
    buffer.setCanonicalCapacity(credit);
  }
  expect(reduce).not.toHaveBeenCalled();
  expect(buffer.pendingStats()).toEqual({ events: 0, bytes: 0, threads: 0 });
});
