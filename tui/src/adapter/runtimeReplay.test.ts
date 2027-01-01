import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@/shared/contracts/runtimeEvent";
import { createRuntimeReplay } from "./runtimeReplay";

test("latest reads own replay only for their own thread and a reset retires outstanding reads", async () => {
  const translated: string[] = [];
  const replay = createRuntimeReplay((id, event) => {
    translated.push(id + ":" + event.type);
    return [];
  });
  const begin = () =>
    replay.begin(
      "a",
      () => {},
      () => {
        throw new Error("unexpected resync");
      },
    );
  const first = begin();
  replay.receive("a", { type: "turn.started", threadId: "a", turnId: "turn" });
  replay.receive("b", { type: "turn.started", threadId: "b", turnId: "other" });
  const replacement = begin();
  first.finish();
  expect(first.current()).toBe(false);
  expect(replacement.current()).toBe(true);
  expect(translated).toEqual(["b:turn.started"]);
  replacement.finish();
  replay.reset("a");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(translated).toEqual(["b:turn.started"]);
});

test("overflow requests authoritative resync instead of applying partial replay", () => {
  let resyncs = 0;
  const replay = createRuntimeReplay(() => {
    throw new Error("partial replay");
  });
  const read = replay.begin(
    "a",
    () => {},
    () => {
      resyncs++;
    },
  );
  for (let i = 0; i < 4097; i++)
    replay.receive("a", {
      type: "content.delta",
      threadId: "a",
      itemId: "r",
      stream: "reasoning_text",
      delta: "a",
    });
  read.finish();
  expect(resyncs).toBe(1);
  expect(read.current()).toBe(false);
});

for (const active of [false, true])
  test(`replay prunes persisted ${active ? "live" : "settled"} turn events but keeps the next arrivals`, async () => {
    const translated: RuntimeEvent[] = [];
    const replay = createRuntimeReplay((_id, event) => {
      translated.push(event);
      return [];
    });
    const read = replay.begin(
      "a",
      () => {},
      () => {
        throw new Error("unexpected resync");
      },
    );
    const send = (event: RuntimeEvent) => replay.receive("a", event);
    const complete = {
      type: "turn.completed",
      threadId: "a",
      turnId: "t1",
      state: "completed",
    } as const;
    const delta = {
      type: "content.delta",
      threadId: "a",
      itemId: "a2",
      stream: "assistant_text",
      delta: "two",
    } as const;
    const next = { type: "turn.started", threadId: "a", turnId: "t2" } as const;
    const fresh = {
      type: "item.started",
      threadId: "a",
      itemType: "assistant_message",
      itemId: "new",
    } as const;
    if (active) {
      send(complete);
      send(next);
    }
    send({ type: "item.started", threadId: "a", itemType: "assistant_message", itemId: "a2" });
    send(delta);
    if (!active) {
      send({ type: "item.completed", threadId: "a", itemId: "a2" });
      send(complete);
      send(next);
      send(fresh);
    } else send({ ...delta, delta: "!" });
    const settled = read.align(
      [
        {
          id: "a2",
          type: "assistant_message",
          state: active ? "started" : "completed",
          streams: { assistant_text: "two" },
        },
      ],
      active,
    );
    read.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toEqual(active ? undefined : complete);
    expect(translated).toEqual(active ? [{ ...delta, delta: "!" }] : [next, fresh]);
  });
