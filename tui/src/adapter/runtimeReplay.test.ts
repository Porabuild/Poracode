import { expect, test } from "bun:test";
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
