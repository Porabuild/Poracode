import { spawnSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawnSync: vi.fn<typeof actual.spawnSync>() };
});
vi.mock("./hostdBinary", () => ({ tryResolveHostdBinary: () => "/hostd" }));

import { runNativeCommandSync } from "./runNativeCommandSync";

function frame(value: unknown): Buffer<ArrayBuffer> {
  const payload = Buffer.from(JSON.stringify(value));
  const result = Buffer.alloc(5 + payload.length);
  result.writeUInt32BE(payload.length, 0);
  result[4] = 1;
  payload.copy(result, 5);
  return result;
}

describe("runNativeCommandSync", () => {
  const spawnSyncMock = vi.mocked(spawnSync);

  beforeEach(() => {
    spawnSyncMock.mockReset();
  });

  it("uses native one-shot framing, preserves command output, and requests graceful EOF", () => {
    spawnSyncMock.mockImplementation((_command, _args, options) => {
      const input = options?.input as Buffer;
      const frames: Record<string, unknown>[] = [];
      for (let offset = 0; offset < input.length;) {
        const size = input.readUInt32BE(offset);
        frames.push(
          JSON.parse(input.toString("utf8", offset + 5, offset + 5 + size)) as Record<
            string,
            unknown
          >,
        );
        offset += 5 + size;
      }
      expect(frames.map(({ kind }) => kind)).toEqual(["hello", "start", "stdinEnd"]);
      expect(frames[1]).toMatchObject({
        provider: "one-shot",
        gracefulStdinEof: true,
        timeoutMs: 5000,
      });
      const stdout = Buffer.concat([
        frame({ kind: "hello", protocolVersion: 1, role: "supervisor" }),
        frame({ kind: "ready", pid: 99 }),
        frame({
          kind: "terminalOutput",
          stream: "stdout",
          data: Buffer.from("/bin/tool\n").toString("base64"),
        }),
        frame({ kind: "exit", code: 0, signal: null }),
      ]);
      return { status: 0, stdout, stderr: Buffer.alloc(0), pid: 1, output: [], signal: null };
    });

    expect(runNativeCommandSync("/bin/sh", ["-lc", "command -v tool"], { timeout: 5000 })).toEqual({
      status: 0,
      stdout: "/bin/tool\n",
      stderr: "",
    });
    expect(spawnSyncMock).toHaveBeenCalledWith(
      "/hostd",
      ["--one-shot-transport"],
      expect.objectContaining({ timeout: 9000, shell: false, windowsHide: true }),
    );
  });

  it("returns launch and timeout errors without inventing command output", () => {
    spawnSyncMock.mockReturnValue({
      status: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      pid: 1,
      output: [],
      signal: "SIGTERM",
    });
    const result = runNativeCommandSync("/bin/sh", ["-lc", "sleep 30"]);
    expect(result.status).toBeNull();
    expect(result.stdout).toBe("");
    expect(result.error?.message).toBe("timed out");
  });

  it("does not report success when hostd closes without an exit frame", () => {
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: frame({ kind: "ready", pid: 99 }),
      stderr: Buffer.alloc(0),
      pid: 1,
      output: [],
      signal: null,
    });
    const result = runNativeCommandSync("/bin/tool", []);
    expect(result.status).toBeNull();
    expect(result.error).toMatchObject({ code: "EIO" });
  });

  it("preserves native executable errors", () => {
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: frame({ kind: "error", code: "ENOENT", message: "missing executable" }),
      stderr: Buffer.alloc(0),
      pid: 1,
      output: [],
      signal: null,
    });
    const result = runNativeCommandSync("/missing", []);
    expect(result.status).toBeNull();
    expect(result.error).toMatchObject({ code: "ENOENT" });
    expect(result.stderr).toContain("missing executable");
  });
});
