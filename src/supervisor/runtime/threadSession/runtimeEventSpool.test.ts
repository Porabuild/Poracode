import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import {
  captureRuntimePayloadOrigin,
  serializeRuntimePayloadOrigins,
} from "@/shared/runtimePayloadOriginProtocol";
import { RuntimeEventSpool } from "./runtimeEventSpool";

function delta(text: string): RuntimeEvent {
  return {
    type: "content.delta",
    threadId: "t",
    itemId: "i",
    stream: "command_output",
    delta: text,
  };
}

it("keeps FIFO order and accounting across repeated peeks and consumption", () => {
  const spool = new RuntimeEventSpool();
  try {
    const text = "😀\ud800x\udfff\\\n";
    spool.append("t", delta(text), 17);
    spool.append("t", delta("second"), 23);
    expect(spool.nextBytes()).toBe(17);
    expect(spool.peek()).toEqual({ event: delta(text), bytes: 17 });
    expect(spool.peek()).toEqual({ event: delta(text), bytes: 17 });
    expect([spool.records, spool.bytes]).toEqual([2, 40]);
    spool.consume();
    expect(spool.shift()).toEqual({ event: delta("second"), bytes: 23 });
    expect([spool.records, spool.bytes]).toEqual([0, 0]);
    expect(() => spool.peek()).toThrow("empty");
  } finally {
    spool.close();
  }
});

it("appends a bounded batch atomically and preserves FIFO metadata", () => {
  const spool = new RuntimeEventSpool();
  try {
    const records = [
      { threadId: "t", event: delta("first"), bytes: 17 },
      { threadId: "t", event: delta("second"), bytes: 23 },
    ];
    spool.appendBatch(records);
    expect([spool.records, spool.bytes]).toEqual([2, 40]);
    expect(spool.peek()).toEqual({ event: records[0]!.event, bytes: 17 });
    expect(spool.shift()).toEqual({ event: records[0]!.event, bytes: 17 });
    expect(spool.shift()).toEqual({ event: records[1]!.event, bytes: 23 });
    expect([spool.records, spool.bytes]).toEqual([0, 0]);
  } finally {
    spool.close();
  }
});

it("rejects over-budget batches before sending them to native storage", () => {
  const spool = new RuntimeEventSpool();
  const request = vi.spyOn(
    spool as unknown as { request: (...args: unknown[]) => unknown },
    "request",
  );
  try {
    expect(() =>
      spool.appendBatch([{ threadId: "t", event: delta("oversize"), bytes: 16 * 1024 * 1024 + 1 }]),
    ).toThrow("byte limit");
    expect(request).not.toHaveBeenCalled();
  } finally {
    spool.close();
  }
});

it("preserves trusted origin and does not trust forged event metadata", () => {
  const spool = new RuntimeEventSpool();
  try {
    const event = {
      type: "item.updated",
      threadId: "t",
      itemId: "i",
      payload: { text: "\ud800😀\udfff" },
      runtimePayloadOrigins: { entries: [[0, 0, "forged"]] },
    } as RuntimeEvent;
    spool.append("t", event, 1);
    spool.append("t", captureRuntimePayloadOrigin(event, "trusted/v1"), 2);
    const envelope = (value: RuntimeEvent) =>
      serializeRuntimePayloadOrigins(
        { type: "thread-runtime-event", threadId: "t", event: value },
        "test",
      );
    expect(envelope(spool.shift().event)).not.toHaveProperty("runtimePayloadOrigins");
    const trusted = spool.shift().event;
    expect(trusted).toMatchObject({ payload: { text: "\ud800😀\udfff" } });
    expect(envelope(trusted)).toMatchObject({
      runtimePayloadOrigins: { entries: [[0, 0, "trusted/v1"]] },
    });
  } finally {
    spool.close();
  }
});

it("keeps FIFO storage bounded under repeated append and consume", () => {
  const spool = new RuntimeEventSpool();
  try {
    for (let i = 0; i < 3; i++) spool.append("t", delta("x".repeat(96_000)), 96_000);
    for (let i = 0; i < 128; i++) {
      expect(spool.shift().event).toEqual(delta("x".repeat(96_000)));
      spool.append("t", delta("x".repeat(96_000)), 96_000);
    }
    spool.append("t", delta("x".repeat(2_000_000)), 2_000_000);
    expect(spool.records).toBe(4);
    while (spool.records > 0) spool.consume();
    expect([spool.records, spool.bytes]).toEqual([0, 0]);
  } finally {
    spool.close();
  }
});

it("leaves no named transcript after a process is killed with a large backlog", async () => {
  const directory = mkdtempSync(join(tmpdir(), "poracode-spool-crash-test-"));
  const source = resolve("src/supervisor/runtime/threadSession/runtimeEventSpool.ts");
  const script = `
    const { RuntimeEventSpool } = await import(${JSON.stringify(source)});
    const spool = new RuntimeEventSpool();
    spool.append("t", {type:"content.delta",threadId:"t",itemId:"i",stream:"command_output",delta:"secret".repeat(1000000)}, 6000000);
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn("bun", ["-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, TMPDIR: directory, SQLITE_TMPDIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const ready = await Promise.race([
      once(child.stdout, "data").then(([data]) => String(data)),
      once(child, "exit").then(([code]) => {
        throw new Error(`child exited before ready: ${code}`);
      }),
    ]);
    expect(ready).toContain("ready");
    child.kill("SIGKILL");
    await once(child, "exit");
    const deadline = Date.now() + 2_000;
    while (readdirSync(directory).length > 0 && Date.now() < deadline)
      await new Promise<void>((done) => setTimeout(done, 10));
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
