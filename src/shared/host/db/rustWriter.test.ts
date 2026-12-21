import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { RustHostDbWriterClient } from "./rustWriter";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<() => EventEmitter>(),
  terminate: vi.fn<() => void>(),
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("@/shared/awaitProcessTermination", () => ({ awaitProcessTermination: mocks.terminate }));

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
  });
  mocks.spawn.mockReturnValue(child);
  return { child, writer: new RustHostDbWriterClient("db", undefined, { binaryPath: "writer" }) };
}

afterEach(() => {
  vi.useRealTimers();
});

it("sends EOF without waiting for a reply and joins concurrent shutdowns", async () => {
  const { child, writer } = fixture();
  const done = writer.shutdown();
  expect(writer.shutdown()).toBe(done);
  expect(child.stdin.writableEnded).toBe(true);
  expect(JSON.parse(child.stdin.read().toString())).toMatchObject({ op: "shutdown" });
  child.emit("exit", 0, null);
  await done;
  expect(mocks.terminate).not.toHaveBeenCalled();
});

it("reaps a writer that ignores shutdown and EOF", async () => {
  vi.useFakeTimers();
  const { child, writer } = fixture();
  mocks.terminate.mockImplementationOnce(() => child.emit("exit", null, "SIGKILL"));
  const shutdown = writer.shutdown();
  vi.advanceTimersByTime(15_000);
  await expect(shutdown).rejects.toThrow("did not exit");
  expect(mocks.terminate).toHaveBeenCalledWith(child);
});
