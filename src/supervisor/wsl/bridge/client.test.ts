import { describe, expect, it, vi } from "vitest";
import {
  WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES,
  WSL_PROCESS_EXEC_MAX_INPUT_BYTES,
  WslBridgeClient,
  bridgeRequestTimeoutMs,
  type WslLocation,
} from "./client";
import type { WslCommandClient } from "../wslexec/commandClient";
import type { WslWatchClient, WslWatchEvent } from "../wslexec/watchClient";
import type { WslfsClient } from "../wslfs";

describe("bridgeRequestTimeoutMs", () => {
  it("uses the default for bodies without a timeout", () => {
    expect(bridgeRequestTimeoutMs({})).toBe(30_000);
    expect(bridgeRequestTimeoutMs(undefined)).toBe(30_000);
  });

  it("keeps the default floor when the requested timeout is small", () => {
    expect(bridgeRequestTimeoutMs({ timeoutMs: 10_000 })).toBe(30_000);
  });

  it("outlasts long commands so the native execution timeout wins", () => {
    expect(bridgeRequestTimeoutMs({ timeoutMs: 600_000 })).toBe(615_000);
  });

  it("ignores invalid timeout values", () => {
    expect(bridgeRequestTimeoutMs({ timeoutMs: -5 })).toBe(30_000);
    expect(bridgeRequestTimeoutMs({ timeoutMs: Number.NaN })).toBe(30_000);
    expect(bridgeRequestTimeoutMs({ timeoutMs: "600000" })).toBe(30_000);
  });
});

function makeLocation(distro = "Ubuntu"): WslLocation {
  return {
    kind: "wsl",
    distro,
    linuxPath: "/home/user/proj",
    uncPath: `\\\\wsl.localhost\\${distro}\\home\\user\\proj`,
  };
}

describe("WslBridgeClient", () => {
  const fs = {
    request: async () => {
      throw new Error("Unexpected filesystem request.");
    },
  } satisfies Pick<WslfsClient, "request">;

  it("dispatches all command routes through native wslexec with matching payloads and timeouts", async () => {
    const commandCalls: [string, string, unknown, number][] = [];
    const commands: Pick<WslCommandClient, "request"> = {
      async request<T>(distro: string, op: string, body: unknown, timeoutMs: number): Promise<T> {
        commandCalls.push([distro, op, body, timeoutMs]);
        return {} as T;
      },
    };
    const watches: Pick<WslWatchClient, "subscribe" | "unsubscribe"> = {
      async subscribe() {},
      async unsubscribe() {},
    };
    const client = new WslBridgeClient(watches, fs, commands);
    const git = { cwd: "/repo", args: ["status"], timeoutMs: 60_000 };
    const gitBatch = { commands: [git], timeoutMs: 10_000 };
    const gh = { cwd: "/repo", loginEnv: true, timeoutMs: 10_000 };
    const process = { command: "gh", cwd: "/repo", args: ["--version"] };
    const largeOutputProcess = {
      command: "/home/user/.poracode/forge-http/poracode-forge-http",
      cwd: "/repo",
      args: ["--forge-http-stdio"],
      maxInputBytes: WSL_PROCESS_EXEC_MAX_INPUT_BYTES,
      maxOutputBytes: WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES,
    };
    const processBatch = { commands: [process], timeoutMs: 30_000 };

    await client.createGitCheckpointSnapshot(makeLocation(), { ref: "refs/a", metadata: { a: 1 } });
    await client.gitExec(makeLocation(), git);
    await client.gitBatch(makeLocation(), gitBatch);
    await client.ghVersion(makeLocation(), gh);
    await client.processExec(makeLocation(), process);
    await client.processExec(makeLocation(), largeOutputProcess);
    await client.processBatch(makeLocation(), processBatch);

    expect(commandCalls).toEqual([
      [
        "Ubuntu",
        "/v1/git/checkpoint-snapshot",
        { projectRoot: "/home/user/proj", ref: "refs/a", metadata: { a: 1 } },
        30_000,
      ],
      ["Ubuntu", "/v1/git/exec", git, 75_000],
      ["Ubuntu", "/v1/git/batch", gitBatch, 30_000],
      ["Ubuntu", "/v1/gh/version", gh, 30_000],
      ["Ubuntu", "/v1/process/exec", process, 30_000],
      ["Ubuntu", "/v1/process/exec", largeOutputProcess, 30_000],
      ["Ubuntu", "/v1/process/batch", processBatch, 45_000],
    ]);
  });

  it("forwards watch registration and makes unsubscribe idempotent", async () => {
    const calls: unknown[][] = [];
    const watches: Pick<WslWatchClient, "subscribe" | "unsubscribe"> = {
      async subscribe(...args) {
        calls.push(["subscribe", ...args]);
      },
      async unsubscribe(...args) {
        calls.push(["unsubscribe", ...args]);
      },
    };
    const commands: Pick<WslCommandClient, "request"> = {
      async request<T>(): Promise<T> {
        return {} as T;
      },
    };
    const client = new WslBridgeClient(watches, fs, commands);
    const listener = vi.fn<(event: WslWatchEvent) => void>();
    const watch = await client.watch(
      makeLocation("Debian"),
      { paths: [{ path: "/home/user/proj", scope: "git" }], ignore: ["node_modules"] },
      listener,
    );

    expect(watch.subscriptionId).toEqual(expect.any(String));
    expect(calls).toEqual([
      [
        "subscribe",
        "Debian",
        watch.subscriptionId,
        {
          projectRoot: "/home/user/proj",
          paths: [{ path: "/home/user/proj", scope: "git" }],
          ignore: ["node_modules"],
        },
        listener,
      ],
    ]);
    await watch.unsubscribe();
    await watch.unsubscribe();
    expect(calls.at(-1)).toEqual(["unsubscribe", "Debian", watch.subscriptionId]);
    expect(calls.filter(([operation]) => operation === "unsubscribe")).toHaveLength(1);
  });

  it("propagates native watch startup failure", async () => {
    const startupError = Object.assign(new Error("watch helper unavailable"), { code: "EUNAVAIL" });
    const watches: Pick<WslWatchClient, "subscribe" | "unsubscribe"> = {
      async subscribe() {
        throw startupError;
      },
      async unsubscribe() {},
    };
    const commands: Pick<WslCommandClient, "request"> = {
      async request<T>(): Promise<T> {
        return {} as T;
      },
    };
    const client = new WslBridgeClient(watches, fs, commands);

    await expect(client.watch(makeLocation(), { paths: [] }, vi.fn())).rejects.toBe(startupError);
  });
});
