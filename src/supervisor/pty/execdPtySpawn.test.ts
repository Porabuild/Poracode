import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { ExecdBridgePty } from "./execdPtySpawn";
import { managedPtyCustody } from "./managedPty";

const spawn = vi.hoisted(() => vi.fn<() => EventEmitter>());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
}));

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  spawn.mockReturnValueOnce(child);
  const sent: unknown[] = [];
  child.stdin.on("data", (line: Buffer) => sent.push(JSON.parse(line.toString())));
  const pty = new ExecdBridgePty("test-shell", [], "test-helper", { env: {} });
  const owner = managedPtyCustody(pty)!;
  return { child, owner, pty, sent };
}

describe("native terminal bridge custody", () => {
  it("retires once before PID discovery and joins the bridge exit receipt", async () => {
    const { child, owner, pty, sent } = fixture();
    expect(pty.pid).toBe(0);
    const closed = owner.close();
    pty.kill();
    expect(sent.slice(1)).toEqual([{ type: "kill" }]);
    expect(owner.exitConfirmed).toBe(false);
    child.stdout.write(JSON.stringify({ type: "exit", exitCode: 129, signal: 1 }) + "\n");
    child.emit("close", 0);
    await closed;
    expect(owner.exitConfirmed).toBe(true);
  });
  it("keeps explicit interrupts separate and never confirms a lost bridge", async () => {
    const { child, owner, pty, sent } = fixture();
    pty.kill("SIGINT");
    const closed = owner.close();
    expect(sent.slice(1)).toEqual([{ type: "kill", signal: "SIGINT" }, { type: "kill" }]);
    child.emit("close", 1);
    await closed;
    expect(owner.exitConfirmed).toBe(false);
  });
});
