import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseRelayReadyLine,
  relayServerArguments,
  resolveRelayLaunchPlan,
  spawnRustRelayServer,
} from "./rustRelayServer";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "poracode-relay-server-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** An executable POSIX shell stub standing in for the staged Rust binary. */
function stubBinary(script: string): string {
  const path = join(temporaryDirectory(), "poracode-relay-stub");
  writeFileSync(path, script, { mode: 0o755 });
  return path;
}

describe("relayServerArguments", () => {
  it("forwards the bind host, port, and configured forward base URL", () => {
    expect(
      relayServerArguments({
        host: "127.0.0.1",
        port: 38991,
        forwardBaseUrl: "https://forwards.example",
      }),
    ).toEqual([
      "--serve",
      "--host",
      "127.0.0.1",
      "--port",
      "38991",
      "--forward-base-url",
      "https://forwards.example",
    ]);
  });

  it("omits the forward base URL when none is configured", () => {
    expect(relayServerArguments({ host: "0.0.0.0", port: 38990 })).toEqual([
      "--serve",
      "--host",
      "0.0.0.0",
      "--port",
      "38990",
    ]);
  });
});

describe("parseRelayReadyLine", () => {
  const READY_LINE = JSON.stringify({
    event: "ready",
    address: "127.0.0.1",
    port: 38990,
    url: "http://127.0.0.1:38990",
  });

  it("parses the relay ready line with its bound address and URL", () => {
    expect(parseRelayReadyLine(READY_LINE)).toEqual({
      event: "ready",
      address: "127.0.0.1",
      port: 38990,
      url: "http://127.0.0.1:38990",
    });
  });

  it("rejects non-JSON lines and non-ready documents", () => {
    expect(parseRelayReadyLine("poracode-relay: starting")).toBeUndefined();
    expect(parseRelayReadyLine(JSON.stringify({ event: "hello" }))).toBeUndefined();
  });

  it("rejects ready lines with missing or out-of-range coordinates", () => {
    const withoutAddress = JSON.parse(READY_LINE) as Record<string, unknown>;
    delete withoutAddress.address;
    expect(parseRelayReadyLine(JSON.stringify(withoutAddress))).toBeUndefined();

    const withoutUrl = JSON.parse(READY_LINE) as Record<string, unknown>;
    delete withoutUrl.url;
    expect(parseRelayReadyLine(JSON.stringify(withoutUrl))).toBeUndefined();

    for (const port of [0, 70_000, 3.5]) {
      const invalidPort = JSON.parse(READY_LINE) as { port: number };
      invalidPort.port = port;
      expect(parseRelayReadyLine(JSON.stringify(invalidPort))).toBeUndefined();
    }
  });
});

describe("resolveRelayLaunchPlan", () => {
  it("falls back to the Node relay when no binary is staged", () => {
    expect(resolveRelayLaunchPlan({}, () => undefined)).toEqual({ kind: "node" });
  });

  it("uses the resolved Rust binary when one is staged", () => {
    expect(resolveRelayLaunchPlan({}, () => "/staged/poracode-relay")).toEqual({
      kind: "rust",
      binaryPath: "/staged/poracode-relay",
    });
  });

  it("forces the Node relay when PORACODE_RELAY_USE_NODE=1", () => {
    expect(
      resolveRelayLaunchPlan({ PORACODE_RELAY_USE_NODE: "1" }, () => "/staged/poracode-relay"),
    ).toEqual({ kind: "node" });
  });

  it("ignores other PORACODE_RELAY_USE_NODE values", () => {
    expect(
      resolveRelayLaunchPlan({ PORACODE_RELAY_USE_NODE: "0" }, () => "/staged/poracode-relay"),
    ).toEqual({ kind: "rust", binaryPath: "/staged/poracode-relay" });
  });
});

describe.skipIf(process.platform === "win32")("spawnRustRelayServer with a stub relay", () => {
  it(
    "forwards launch arguments, parses the ready line, and stops cleanly",
    { timeout: 15_000 },
    async () => {
      // The stub reports its argv in `url`, so the test proves the exact
      // arguments reached the child process. The trap is installed before the
      // ready line, making the later stop deterministic.
      const binary = stubBinary(
        [
          "#!/bin/sh",
          "trap 'exit 0' TERM INT",
          `printf '{"event":"ready","address":"127.0.0.1","port":38990,"url":"%s"}\\n' "$*"`,
          "while :; do sleep 0.05; done",
          "",
        ].join("\n"),
      );

      const relay = await spawnRustRelayServer({
        binaryPath: binary,
        host: "127.0.0.1",
        port: 38990,
        forwardBaseUrl: "https://forwards.example",
      });

      expect(relay.ready).toEqual({
        event: "ready",
        address: "127.0.0.1",
        port: 38990,
        url: "--serve --host 127.0.0.1 --port 38990 --forward-base-url https://forwards.example",
      });

      await expect(relay.stop()).resolves.toEqual({ code: 0, signal: null });
      expect(relay.exitCode).toBe(0);
    },
  );

  it("rejects an unexpected line printed before the ready line", { timeout: 15_000 }, async () => {
    const binary = stubBinary(
      ["#!/bin/sh", "echo starting", "while :; do sleep 0.05; done", ""].join("\n"),
    );

    await expect(
      spawnRustRelayServer({ binaryPath: binary, host: "127.0.0.1", port: 38990 }),
    ).rejects.toThrow(/printed an unexpected ready line: starting/);
  });

  it("rejects when the binary exits before its ready line", { timeout: 15_000 }, async () => {
    const binary = stubBinary(["#!/bin/sh", "exit 3", ""].join("\n"));

    await expect(
      spawnRustRelayServer({ binaryPath: binary, host: "127.0.0.1", port: 38990 }),
    ).rejects.toThrow(/poracode-relay (exited|closed stdout) before its ready line/);
  });
});
