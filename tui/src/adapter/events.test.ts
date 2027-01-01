import { expect, test } from "bun:test";
import { EventStreamHub, openCodeEvent } from "./events";

test("events with no readers skip serialization", () => {
  const hub = new EventStreamHub();
  let serialized = false;
  hub.emit({
    ...openCodeEvent("server.connected", {}, {}),
    get id() {
      serialized = true;
      return "unused";
    },
  });
  expect(serialized).toBe(false);
});

test("a stalled subscriber disconnects independently and can resubscribe", async () => {
  const hub = new EventStreamHub();
  const slow = hub.subscribe().body!.getReader();
  const fast = hub.subscribe().body!.getReader();
  try {
    await slow.read();
    await fast.read();
    const event = { ...openCodeEvent("server.connected", {}, {}), id: "x".repeat(64 * 1024) };
    for (let i = 0; i < 80; i++) {
      hub.emit(event);
      expect((await fast.read()).done).toBe(false);
    }
    await expect(slow.read()).rejects.toThrow("backlog");
    const fresh = hub.subscribe().body!.getReader();
    expect(new TextDecoder().decode((await fresh.read()).value)).toContain("server.connected");
    await fresh.cancel();
  } finally {
    hub.dispose();
  }
});

test("a caught-up reader receives a single oversized event and continues normally", async () => {
  const hub = new EventStreamHub();
  const active = hub.subscribe().body!.getReader();
  const slow = hub.subscribe().body!.getReader();
  const sessionID = "ses_1";
  const text = "x".repeat(4 * 1024 * 1024);
  const event = openCodeEvent(
    "session.inbox.enqueued",
    {
      sessionID,
      inboxID: "item",
      item: { type: "user", payload: { text }, delivery: "queue" },
    },
    { location: { directory: "/test" }, durable: { aggregateID: sessionID, seq: 1, version: 1 } },
  );
  try {
    await active.read();
    const pending = active.read();
    hub.emit(event);
    expect((await pending).value?.byteLength).toBeGreaterThan(text.length);
    await expect(slow.read()).rejects.toThrow("backlog");
    hub.emit(openCodeEvent("server.connected", {}, {}));
    expect(new TextDecoder().decode((await active.read()).value)).toContain("server.connected");
  } finally {
    hub.dispose();
  }
});
