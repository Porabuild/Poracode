import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { readEnvironmentStdin, readMcpDefinitionInput } from "./cliAdminInput";

describe("bounded MCP definition input", () => {
  it("decodes split UTF-8 and applies canonical defaults", async () => {
    const raw = {
      id: "exact-id",
      name: "fixture",
      description: "synthetic-🔑",
      transport: { type: "stdio", command: "fixture" },
    };
    const bytes = Buffer.from(JSON.stringify(raw));
    const split = bytes.indexOf(Buffer.from("🔑")) + 1;
    await expect(
      readMcpDefinitionInput(
        Readable.from([bytes.subarray(0, split), bytes.subarray(split)]),
        raw.id,
      ),
    ).resolves.toEqual({
      id: "exact-id",
      name: "fixture",
      description: "synthetic-🔑",
      enabled: true,
      timeoutMs: 30_000,
      transport: { type: "stdio", command: "fixture", args: [], env: {} },
    });
  });

  it.each([
    [
      "synthetic-private-invalid-json",
      "MCP definition input must contain one valid UTF-8 JSON object; nothing was saved.",
    ],
    [
      "[]",
      "MCP definition must be one complete supported server object with an id matching the command. Check mcp add --help; nothing was saved.",
    ],
    [
      '{"id":"other-id"}',
      "MCP definition must be one complete supported server object with an id matching the command. Check mcp add --help; nothing was saved.",
    ],
    [
      '{"id":"exact-id","name":"fixture","transport":{"type":"http","url":"https://fixture.test","headers":{"Authorization":"«redacted»"}}}',
      "Full MCP definitions require explicit values, not redaction markers. No stored credentials were copied.",
    ],
  ])(
    "rejects unsupported/masked input without returning private values (%s)",
    async (input, message) => {
      const failure = await readMcpDefinitionInput(
        Readable.from([Buffer.from(input)]),
        "exact-id",
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(message);
      expect(String(failure)).not.toContain("synthetic-private");
    },
  );

  it("retires an oversized iterator at the request byte limit", async () => {
    let retired = false;
    const oversized = (async function* () {
      try {
        yield Buffer.alloc(65_537, 32);
      } finally {
        retired = true;
      }
    })();
    await expect(readMcpDefinitionInput(oversized, "exact-id", "file")).rejects.toThrow(
      new Error(
        "Could not read MCP definition JSON from file. Keep input within 65536 bytes and close the file; nothing was saved.",
      ),
    );
    expect(retired).toBe(true);
  });

  it("preserves the stream failure cause without exposing it", async () => {
    const cause = new Error("synthetic-private-file-detail");
    const broken = (async function* () {
      yield Buffer.from('{"id":');
      throw cause;
    })();
    const failure = await readMcpDefinitionInput(broken, "exact-id").catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Could not read MCP definition JSON from stdin. Keep input within 65536 bytes and close the pipe; nothing was saved.",
    );
    expect(failure).toMatchObject({ cause });
    expect(String(failure)).not.toContain("synthetic-private");
  });

  it("rejects invalid UTF-8 definition bytes", async () => {
    await expect(
      readMcpDefinitionInput(Readable.from([Buffer.from([255])]), "exact-id"),
    ).rejects.toThrow(
      new Error(
        "MCP definition input must contain one valid UTF-8 JSON object; nothing was saved.",
      ),
    );
  });
});

describe("bounded environment JSON input", () => {
  it("reads split Unicode JSON without changing values", async () => {
    const bytes = Buffer.from('{"FIXTURE_KEY":"synthetic-🔑"}');
    const split = bytes.length - 3;
    await expect(
      readEnvironmentStdin(Readable.from([bytes.subarray(0, split), bytes.subarray(split)])),
    ).resolves.toEqual({ FIXTURE_KEY: "synthetic-🔑" });
  });

  it.each([
    [
      "",
      "Stdin must contain one JSON object of environment names to string values; nothing was saved.",
    ],
    [
      "[]",
      "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
    ],
    [
      '{"KEY":42}',
      "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
    ],
    [
      '{"BAD-NAME":"value"}',
      "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
    ],
    [
      '{"__proto__":"value"}',
      "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
    ],
    [
      "null",
      "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
    ],
  ])(
    "refuses malformed/unsupported environment input without echoing its values (%s)",
    async (input, message) => {
      const failure = await readEnvironmentStdin(Readable.from([Buffer.from(input)])).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(message);
    },
  );

  it("rejects environment bytes over the request limit", async () => {
    await expect(readEnvironmentStdin(Readable.from([Buffer.alloc(65_537, 32)]))).rejects.toThrow(
      new Error(
        "Could not read environment JSON from stdin. Keep input within 65536 bytes and close the pipe; nothing was saved.",
      ),
    );
  });

  it("rejects an environment value over the character limit", async () => {
    await expect(
      readEnvironmentStdin(
        Readable.from([Buffer.from(JSON.stringify({ KEY: "x".repeat(16_385) }))]),
      ),
    ).rejects.toThrow(
      new Error(
        "Invalid environment JSON on stdin. Use supported environment names and string values up to 16384 characters; nothing was saved.",
      ),
    );
  });

  it("rejects invalid UTF-8 environment bytes", async () => {
    await expect(
      readEnvironmentStdin(
        Readable.from([
          Buffer.concat([Buffer.from('{"KEY":"'), Buffer.from([255]), Buffer.from('"}')]),
        ]),
      ),
    ).rejects.toThrow(
      new Error(
        "Stdin must contain one JSON object of environment names to string values; nothing was saved.",
      ),
    );
  });

  it("retains a stream failure as the cause without printing it as an input value", async () => {
    const failure = new Error("synthetic-sensitive-stream-detail");
    const input = (async function* () {
      yield Buffer.from('{"KEY":');
      throw failure;
    })();
    const error = await readEnvironmentStdin(input).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Could not read environment JSON from stdin. Keep input within 65536 bytes and close the pipe; nothing was saved.",
    );
    expect(error).toMatchObject({ cause: failure });
    expect(String(error)).not.toContain("synthetic-sensitive");
  });
});
