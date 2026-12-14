import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/native/hostdBinary", () => ({
  tryResolveHostdBinary: () => "/test/poracode-hostd",
}));

import { DevicePreviewUpstream } from "./devicePreviewUpstream";

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill(): boolean;
};

function makeChild(): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill(this: FakeChild) {
      this.killed = true;
      this.emit("close", null, "SIGTERM");
      return true;
    },
  }) as FakeChild;
  return child;
}

function frame(kind: number, payload = Buffer.alloc(0)): Buffer {
  const value = Buffer.alloc(payload.length + 5);
  value.writeUInt32BE(payload.length + 1);
  value[4] = kind;
  payload.copy(value, 5);
  return value;
}

describe("DevicePreviewUpstream", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses fixed helper args and preserves binary and text messages", async () => {
    const child = makeChild();
    let requestText = "";
    child.stdin.once("data", (chunk: Buffer) => {
      const size = chunk.readUInt32BE(0);
      requestText = chunk.subarray(4, size + 4).toString("utf8");
    });
    const upstream = new DevicePreviewUpstream(
      "ws://127.0.0.1:9500/vendor/serve-emu/ws?device=sim-1&frame-meta=1",
      "secret-token",
      (binary, args) => {
        expect(binary).toBe("/test/poracode-hostd");
        expect(args).toEqual(["--device-preview-stdio"]);
        return child as never;
      },
    );
    const messages: Array<[Buffer, boolean]> = [];
    upstream.on("error", () => undefined);
    upstream.on("message", (data: Buffer, binary: boolean) => messages.push([data, binary]));
    const opened = vi.fn<() => void>();
    upstream.on("open", opened);

    child.stdout.write(frame(2));
    child.stdout.write(
      Buffer.concat([frame(1, Buffer.from([0, 255])), frame(0, Buffer.from("ok"))]),
    );

    expect(opened).toHaveBeenCalledOnce();
    expect(JSON.parse(requestText)).toEqual({
      url: "ws://127.0.0.1:9500/vendor/serve-emu/ws?device=sim-1&frame-meta=1",
      token: "secret-token",
      timeoutMs: 30_000,
    });
    expect(JSON.parse(requestText)).toEqual({
      url: "ws://127.0.0.1:9500/vendor/serve-emu/ws?device=sim-1&frame-meta=1",
      token: "secret-token",
      timeoutMs: 30_000,
    });
    expect(messages).toEqual([
      [Buffer.from([0, 255]), true],
      [Buffer.from("ok"), false],
    ]);
    expect(upstream.readyState).toBe(1);
    upstream.terminate();
    expect(child.killed).toBe(false);
    child.stdout.write(frame(3));
    child.emit("close", 0, null);
  });

  it("honors pause within a single stdout chunk and resumes buffered frames", () => {
    const child = makeChild();
    const upstream = new DevicePreviewUpstream(
      "ws://127.0.0.1/device",
      "token",
      () => child as never,
    );
    const messages: string[] = [];
    upstream.on("error", () => undefined);
    upstream.on("open", () => undefined);
    upstream.on("message", (data: Buffer) => {
      messages.push(data.toString("utf8"));
      if (messages.length === 1) upstream.pause();
    });
    child.stdout.write(
      Buffer.concat([frame(2), frame(0, Buffer.from("one")), frame(0, Buffer.from("two"))]),
    );
    expect(messages).toEqual(["one"]);
    upstream.resume();
    expect(messages).toEqual(["one", "two"]);
    upstream.terminate();
    child.emit("close", 0, null);
  });

  it("fails closed on malformed frames without exposing transport details", () => {
    const child = makeChild();
    const upstream = new DevicePreviewUpstream(
      "ws://127.0.0.1/device",
      "token",
      () => child as never,
    );
    const errors: string[] = [];
    upstream.on("error", (error: Error) => errors.push(error.message));
    child.stdout.write(frame(99));
    expect(errors).toEqual(["Device preview upstream invalid-frame."]);
    expect(child.killed).toBe(true);
  });
});
