import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WslfsClient } from "./client";
import { WSLFS_PROTOCOL_VERSION } from "./protocol";

/**
 * Fake `wsl.exe` child: stdin/stdout are paired PassThroughs so tests can
 * drive the daemon side by hand. Lines written to stdin are inspectable
 * through `requests`; `respond` writes daemon-side stdout lines.
 */
function makeFakeChild() {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    exitCode: number | null;
    killed: boolean;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => {
      (child as { exitCode: number | null }).exitCode = 1;
      child.emit("exit", 1, null);
    });
    return true;
  };
  const requests: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim().length > 0) requests.push(line.trim());
    }
  });
  return {
    child,
    requests,
    respond(response: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(response)}\n`);
    },
  };
}

function makeClientHarness(options?: {
  arch?: "x64" | "arm64" | null;
  deployFails?: boolean;
  binaryMissing?: boolean;
}) {
  const fakes: ReturnType<typeof makeFakeChild>[] = [];
  const client = new WslfsClient({
    spawn: (opts) => {
      const fake = makeFakeChild();
      // The real spawnWslLineChild splits stdout into lines and invokes
      // opts.onLine; the fake must honor the same contract.
      let buffer = "";
      fake.child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.length > 0) opts.onLine(line);
          nl = buffer.indexOf("\n");
        }
      });
      fakes.push(fake);
      return fake.child;
    },
    deploy: async () =>
      options?.deployFails ? null : { home: "/home/u", linuxBaseDir: "/home/u/.poracode" },
    probeArch: async () => (options?.arch === undefined ? "x64" : options.arch),
    helpersDir: options?.binaryMissing
      ? "/nonexistent-helpers"
      : (process.env.PORACODE_TEST_HELPERS ?? "/nonexistent-helpers"),
    requestTimeoutMs: 250,
  });
  return { client, fakes };
}

// wslfsBinaryPath requires a real file when helpersDir is set; point the
// harness at a temp helper tree with a dummy binary.
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let helpersRoot: string;

beforeEach(() => {
  helpersRoot = join(
    tmpdir(),
    `wslfs-test-helpers-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  for (const arch of ["linux-x64", "linux-arm64"]) {
    mkdirSync(join(helpersRoot, "wslfs", arch), { recursive: true });
    writeFileSync(join(helpersRoot, "wslfs", arch, "poracode-wslfs"), "fake");
  }
  process.env.PORACODE_TEST_HELPERS = helpersRoot;
});

afterEach(() => {
  rmSync(helpersRoot, { recursive: true, force: true });
  delete process.env.PORACODE_TEST_HELPERS;
});

describe("WslfsClient", () => {
  it("lazily spawns one daemon per distro and correlates responses by id", async () => {
    const { client, fakes } = makeClientHarness();
    const first = client.request("Ubuntu", "home", {});
    expect(fakes).toHaveLength(0); // spawn is async through staging
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    await vi.waitFor(() => expect(fakes[0]!.requests.length).toBeGreaterThan(0));
    const request = JSON.parse(fakes[0]!.requests[0] ?? "{}") as {
      id: number;
      protocolVersion: number;
      kind: string;
    };
    expect(request.protocolVersion).toBe(WSLFS_PROTOCOL_VERSION);
    expect(request.kind).toBe("home");
    fakes[0]!.respond({ id: request.id, result: { home: "/home/u" } });
    const response = await first;
    expect(response?.result?.home).toBe("/home/u");

    // Second request reuses the same daemon — no new spawn.
    const second = client.request("Ubuntu", "home", {});
    await vi.waitFor(() => expect(fakes[0]!.requests.length).toBe(2));
    const req2 = JSON.parse(fakes[0]!.requests[1] ?? "{}") as { id: number };
    fakes[0]!.respond({ id: req2.id, result: { home: "/home/u" } });
    await second;
    expect(fakes).toHaveLength(1);
    client.dispose();
  });

  it("only accepts a receipt from the distro that received the request", async () => {
    const { client, fakes } = makeClientHarness();
    try {
      const first = client.request("Ubuntu", "home", {});
      await vi.waitFor(() => expect(fakes[0]?.requests.length).toBe(1));
      const second = client.request("Debian", "home", {});
      await vi.waitFor(() => expect(fakes[1]?.requests.length).toBe(1));
      const ubuntu = JSON.parse(fakes[0]!.requests[0]!);
      const debian = JSON.parse(fakes[1]!.requests[0]!);
      fakes[0]!.child.stdout.write("null\n");
      fakes[0]!.respond({ id: debian.id, result: { home: "wrong" } });
      fakes[0]!.respond({ id: ubuntu.id, result: { home: "/home/u" } });
      fakes[1]!.respond({ id: debian.id, result: { home: "/home/d" } });
      expect((await first)?.result?.home).toBe("/home/u");
      expect((await second)?.result?.home).toBe("/home/d");
    } finally {
      client.dispose();
    }
  });

  it("does not start a daemon after disposal during staging", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.request("Ubuntu", "home", {});
    client.dispose();
    await expect(pending).resolves.toBeUndefined();
    expect(fakes).toHaveLength(0);
  });
  it("returns undefined when staging fails before dispatch", async () => {
    const { client } = makeClientHarness({ deployFails: true });
    const response = await client.request("Ubuntu", "home", {});
    expect(response).toBeUndefined();
    client.dispose();
  });

  it("returns undefined when the architecture cannot be probed", async () => {
    const { client } = makeClientHarness({ arch: null });
    expect(await client.request("Ubuntu", "home", {})).toBeUndefined();
    client.dispose();
  });

  it("returns undefined when no binary is staged for the distro arch", async () => {
    const { client } = makeClientHarness({ binaryMissing: true });
    expect(await client.request("Ubuntu", "home", {})).toBeUndefined();
    client.dispose();
  });

  it("pins the distro unsupported on protocol mismatch", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.request("Ubuntu", "home", {});
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    await vi.waitFor(() => expect(fakes[0]!.requests.length).toBeGreaterThan(0));
    const request = JSON.parse(fakes[0]!.requests[0] ?? "{}") as { id: number };
    fakes[0]!.respond({ id: request.id, error: "bad version", code: "EPROTOCOL", status: 400 });
    const response = await pending;
    expect(response?.code).toBe("EPROTOCOL");
    expect(client.isSupported("Ubuntu")).toBe(false);
    client.dispose();
  });

  it("times out requests and kills the daemon", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.request("Ubuntu", "read", { path: "big.bin" });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    // Never respond — the 250ms harness timeout fires.
    const response = await pending;
    expect(response?.code).toBe("ETIMEOUT");
    await vi.waitFor(() => expect(fakes[0]!.child.killed).toBe(true));
    client.dispose();
  });

  it("fails pending requests when the daemon exits", async () => {
    const { client, fakes } = makeClientHarness();
    const pending = client.request("Ubuntu", "read", { path: "x" });
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.child.kill();
    const response = await pending;
    expect(response?.code).toBe("EDAEMON");
    client.dispose();
  });

  it("respawns lazily on the next request after daemon death", async () => {
    const { client, fakes } = makeClientHarness();
    const first = client.request("Ubuntu", "home", {});
    await vi.waitFor(() => expect(fakes).toHaveLength(1));
    fakes[0]!.child.kill();
    await first;
    const second = client.request("Ubuntu", "home", {});
    await vi.waitFor(() => expect(fakes).toHaveLength(2));
    await vi.waitFor(() => expect(fakes[1]!.requests.length).toBeGreaterThan(0));
    const req = JSON.parse(fakes[1]!.requests[0] ?? "{}") as { id: number };
    fakes[1]!.respond({ id: req.id, result: { home: "/home/u" } });
    expect((await second)?.result?.home).toBe("/home/u");
    client.dispose();
  });
});
