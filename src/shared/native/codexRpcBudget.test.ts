import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { writeCodexRpcCall, type ProviderTransportProcess } from "./providerTransportClient";
import { CodexRpcQueueBudget } from "./codexRpcBudget";

describe("Codex RPC prepared-frame queue budget", () => {
  it("reserves aggregate queue bytes and releases them on acknowledgement", () => {
    const budget = new CodexRpcQueueBudget(12);
    expect(budget.reserve("a", 7)).toBeUndefined();
    expect(budget.bytes).toBe(7);
    expect(budget.reserve("b", 6)?.message).toContain("byte limit");
    expect(budget.reserve("a", 1)?.message).toContain("pending request limit");

    budget.release("a");
    expect(budget.bytes).toBe(0);
    expect(budget.reserve("b", 12)).toBeUndefined();
    budget.clear();
    expect(budget.bytes).toBe(0);
  });

  it("reserves the provider queue until native acceptance, then releases the bytes", async () => {
    const child = Object.assign(new EventEmitter(), {
      requestMessages: new PassThrough({ objectMode: true }),
    }) as unknown as ProviderTransportProcess;
    const request = { id: "poracode-0", method: "thread/read", params: {} };

    await writeCodexRpcCall(child, "thread-a", request, 1_000);
    await expect(writeCodexRpcCall(child, "thread-b", request, 1_000)).rejects.toThrow(
      "pending request limit",
    );

    child.emit("rpcAccepted", request.id);
    await expect(writeCodexRpcCall(child, "thread-b", request, 1_000)).resolves.toBeUndefined();
    child.requestMessages.destroy();
  });
});
