import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import type Database from "better-sqlite3";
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

it("reclaims pages during steady traffic and after a large backlog drains", () => {
  const spool = new RuntimeEventSpool();
  const db = (spool as unknown as { db: Database.Database }).db;
  const pages = () => db.pragma("page_count", { simple: true }) as number;
  try {
    expect(db.pragma("database_list")).toMatchObject([{ file: "" }]);
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(1);
    for (let i = 0; i < 3; i++) spool.append("t", delta("x".repeat(96_000)), 96_000);
    const initial = pages();
    for (let i = 0; i < 128; i++) {
      spool.shift();
      spool.append("t", delta("x".repeat(96_000)), 96_000);
    }
    expect(pages()).toBeLessThanOrEqual(initial + 3);
    spool.append("t", delta("x".repeat(2_000_000)), 2_000_000);
    const expanded = pages();
    while (spool.records > 0) spool.consume();
    expect(pages()).toBeLessThan(initial);
    expect(pages()).toBeLessThan(expanded / 10);
    expect(db.pragma("freelist_count", { simple: true })).toBe(0);
  } finally {
    spool.close();
  }
});

it("loads the supported native binding override when a spool is created", () => {
  const previous = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve("better-sqlite3/package.json"));
  // Ask the installed driver to select its own platform-specific prebuild.
  const driverRequire = createRequire(require.resolve("better-sqlite3"));
  const { getPrebuildPath } = driverRequire("./binding.js") as {
    getPrebuildPath(): string | null;
  };
  const debug = join(root, "build", "Debug", "better_sqlite3.node");
  const binding =
    getPrebuildPath() ??
    (existsSync(debug) ? debug : join(root, "build", "Release", "better_sqlite3.node"));
  try {
    process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = binding;
    const spool = new RuntimeEventSpool();
    spool.append("t", delta("binding"), 7);
    expect(spool.shift().event).toEqual(delta("binding"));
    spool.close();
  } finally {
    if (previous === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previous;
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
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
