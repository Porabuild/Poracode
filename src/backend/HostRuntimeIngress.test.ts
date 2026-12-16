import { expect, it, vi } from "vitest";
import { NativeRuntimeEpoch } from "@/host/db/nativeRuntimeEpoch";
import type { SupervisorEvent } from "@/shared/ipc";
import { HostRuntimeIngress } from "./HostRuntimeIngress";

it("rejects an older host without retrying and preserves unrelated storage failures", async () => {
  const incompatible = Object.assign(new Error("unknown op"), { code: "unknown-op" });
  const unavailable = Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
  const executeOp = vi
    .fn<(op: string, params: Record<string, unknown>) => Promise<never>>()
    .mockRejectedValueOnce(incompatible)
    .mockRejectedValueOnce(unavailable);
  const writer = { isReady: true, required: true, executeOp };
  await expect(NativeRuntimeEpoch.arm(writer)).rejects.toMatchObject({
    message: expect.stringContaining("Rebuild the native host or reinstall Poracode"),
    cause: incompatible,
  });
  expect(executeOp).toHaveBeenCalledExactlyOnceWith("prepare_runtime_epoch", {});
  await expect(NativeRuntimeEpoch.arm(writer)).rejects.toBe(unavailable);
});

async function fixture() {
  const touch = Promise.withResolvers<string[]>();
  const recorded = Promise.withResolvers<number>();
  const calls: Array<[string, Record<string, unknown>]> = [];
  const epoch = await NativeRuntimeEpoch.arm({
    isReady: true,
    required: true,
    async executeOp<T>(op: string, params: Record<string, unknown>): Promise<T> {
      calls.push([op, params]);
      if (op === "prepare_runtime_epoch") return 1 as T;
      if (op === "touch_runtime_threads") return (await touch.promise) as T;
      if (op === "record_runtime_gap") return (await recorded.promise) as T;
      throw new Error("unexpected op");
    },
  });
  return { epoch, ingress: new HostRuntimeIngress(epoch), touch, recorded, calls };
}

function event(threadId: string): SupervisorEvent {
  return {
    type: "thread-runtime-event",
    threadId,
    event: { type: "item.started", threadId, itemId: "a", itemType: "assistant_message" },
  };
}

it("shares one cold commit across launches and deliveries, without reordering envelopes", async () => {
  const { epoch, ingress, touch, calls } = await fixture();
  const apply = vi.fn<(value: SupervisorEvent) => void>();
  const send = ingress.events(apply);
  const launches = Promise.all(
    ["a", "b", "missing"].map((id) => Promise.resolve(epoch.prepare([id]))),
  );
  send(event("a"));
  send(event("c"));
  send(event("b"));
  await Promise.resolve();
  expect(calls.slice(1)).toEqual([
    ["touch_runtime_threads", { currentEpoch: 1, threadIds: ["a", "b", "missing", "c"] }],
  ]);
  expect(apply).not.toHaveBeenCalled();
  touch.resolve(["missing"]);
  await launches;
  await ingress.drain();
  expect(epoch.hasTouch("missing")).toBe(false);
  expect(epoch.prepare(["a", "b", "c"])).toBeUndefined();
  expect(apply.mock.calls.map(([e]) => e)).toEqual([event("a"), event("c"), event("b")]);
  send(event("a"));
  expect(apply).toHaveBeenCalledTimes(4);
  expect(ingress.pending).toBeUndefined();
});

it("a deleted thread cannot inherit a late successful touch", async () => {
  const { epoch, touch } = await fixture();
  const ready = epoch.prepare(["gone", "live"]);
  await Promise.resolve();
  epoch.forget("gone");
  touch.resolve([]);
  await ready;
  expect(epoch.hasTouch("gone")).toBe(false);
  expect(epoch.hasTouch("live")).toBe(true);
});

it("keeps refusal credit and the next delivery behind the native receipt", async () => {
  const { epoch, ingress, touch, recorded } = await fixture();
  touch.resolve([]);
  await epoch.prepare(["a", "b"]);
  const order: string[] = [];
  const send = ingress.events((e) => {
    if (e.type !== "thread-runtime-event") return;
    order.push(e.threadId);
    if (e.threadId === "a")
      epoch.record({ threadId: "a", reason: "age", refusedEvents: 1, refusedBytes: 1 }, () =>
        order.push("stored"),
      );
    ingress.acknowledge(e, () => order.push("credit"));
  });
  send(event("a"));
  send(event("b"));
  expect(order).toEqual(["a"]);
  recorded.resolve(1);
  await ingress.drain();
  expect(order).toEqual(["a", "stored", "credit", "b", "credit"]);
});

it("discards a deleted generation's late refusal failure", async () => {
  const { epoch, recorded } = await fixture();
  const retired = vi.fn<(error?: unknown) => void>();
  const current = vi.fn<(error?: unknown) => void>();
  const refusal = { threadId: "reuse", reason: "age", refusedEvents: 1, refusedBytes: 1 } as const;
  epoch.record(refusal, retired);
  const done = epoch.pending("reuse");
  epoch.forget("reuse");
  epoch.record(refusal, current);
  const failure = new Error("storage refused");
  recorded.reject(failure);
  await Promise.all([done, epoch.drain()]);
  expect(retired).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledWith(failure);
});

it("joins accepted deliveries and ignores late events after retirement", async () => {
  const { ingress, touch, calls } = await fixture();
  const accept = vi.fn<(event: SupervisorEvent) => void>();
  const send = ingress.events(accept);
  send(event("accepted"));
  const retiring = ingress.retire();
  send(event("late"));
  touch.resolve([]);
  await retiring;
  send({ type: "thread-reset", threadId: "late" });
  expect(accept).toHaveBeenCalledExactlyOnceWith(event("accepted"), undefined);
  expect(calls.filter(([op]) => op === "touch_runtime_threads")).toEqual([
    ["touch_runtime_threads", expect.objectContaining({ threadIds: ["accepted"] })],
  ]);
});
