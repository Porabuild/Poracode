import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMcpServer } from "@/shared/contracts";
import type { CreateStructuredSessionInput } from "../base";

const mocks = vi.hoisted(() => ({
  startProviderTransport: vi.fn<(...args: unknown[]) => unknown>(),
  agentsConfigSupported: true,
}));

vi.mock("@/shared/native/providerTransportClient", () => ({
  startProviderTransport: mocks.startProviderTransport,
}));
vi.mock("./argv", () => ({
  buildCodexAppServerCommand: () => ({
    command: process.execPath,
    args: [],
  }),
}));
vi.mock("./agentsConfigSupport", () => ({
  isCodexAgentsConfigSupported: () => mocks.agentsConfigSupported,
}));
vi.mock("./mcpSkillConflicts", () => ({
  buildCodexMcpSkillConflictArgs: () => [],
}));

import {
  acquireCodexAppServer,
  codexAppServerPoolKey,
  shutdownSpawnedCodexAppServers,
} from "./serverPool";

function fakeChildProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    requestMessages: new PassThrough({ objectMode: true }),
    stdout: new PassThrough(),
    messages: new PassThrough({ objectMode: true }),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    killed: false,
    pid: 123,
    kill: vi.fn<() => boolean>(() => {
      child.killed = true;
      return true;
    }),
    ref() {
      return child;
    },
    unref() {
      return child;
    },
  });
  fakeProcesses.push(child);
  return child;
}
const fakeProcesses: Array<{ kill: () => boolean }> = [];

function browserServer(threadId: string, baseUrl = "http://127.0.0.1:9000"): ResolvedMcpServer {
  return {
    id: "browser",
    name: "browser",
    timeoutMs: 30_000,
    transport: {
      type: "http",
      url: `${baseUrl}/mcp?thread=${threadId}&title=task`,
      headers: { Authorization: "Bearer shared-token" },
    },
  };
}

function httpServer(id: string, url: string, token = "shared-token"): ResolvedMcpServer {
  return {
    id,
    name: id,
    timeoutMs: 30_000,
    transport: {
      type: "http",
      url,
      headers: { Authorization: `Bearer ${token}` },
    },
  };
}

function input(threadId: string, server: ResolvedMcpServer): CreateStructuredSessionInput {
  return {
    threadId,
    projectLocation: { kind: "windows", path: "C:\\repo" },
    config: { model: "gpt-5.6" },
    mcpServers: [server],
    presentationMode: "gui",
  };
}

describe("Codex app-server pool", () => {
  beforeEach(() => {
    fakeProcesses.length = 0;
    mocks.startProviderTransport.mockReset();
    mocks.startProviderTransport.mockImplementation(() => {
      const child = fakeChildProcess();
      return Promise.resolve({ child, ready: Promise.resolve() });
    });
  });

  afterEach(() => {
    shutdownSpawnedCodexAppServers();
  });

  it("isolates native collisions while retaining sharing for unrelated native servers", async () => {
    const location = { kind: "posix" as const, path: "/repo" };
    const servers = [httpServer("custom-admin", "https://admin.test/mcp")];
    const original = await codexAppServerPoolKey(location, servers);
    const unrelated = await codexAppServerPoolKey(
      location,
      servers,
      undefined,
      undefined,
      undefined,
      undefined,
      ["unrelated"],
    );
    const colliding = await codexAppServerPoolKey(
      location,
      servers,
      undefined,
      undefined,
      undefined,
      undefined,
      ["custom-admin"],
    );
    expect(unrelated).toBe(original);
    expect(colliding).not.toBe(original);
  });

  it("reuses one process when only thread-scoped MCP query values differ", async () => {
    const first = await acquireCodexAppServer(input("local-a", browserServer("local-a")));
    const secondInput = {
      ...input("local-b", browserServer("local-b")),
      projectLocation: { kind: "windows" as const, path: "D:\\other-repo" },
    };
    const second = await acquireCodexAppServer(secondInput);

    expect(mocks.startProviderTransport).toHaveBeenCalledOnce();
    expect(second.connection).toBe(first.connection);

    first.dispose();
    expect(fakeProcesses[0]?.kill).not.toHaveBeenCalled();
    second.dispose();
    expect(fakeProcesses[0]?.kill).toHaveBeenCalledOnce();
  });

  it("reuses one process when thread context windows differ", async () => {
    const first = await acquireCodexAppServer({
      ...input("local-a", browserServer("local-a")),
      config: { model: "gpt-5.6-sol", contextSize: "400k" },
    });
    const second = await acquireCodexAppServer({
      ...input("local-b", browserServer("local-b")),
      config: { model: "gpt-5.6-sol", contextSize: "272k" },
    });

    expect(mocks.startProviderTransport).toHaveBeenCalledOnce();
    expect(second.connection).toBe(first.connection);

    first.dispose();
    second.dispose();
  });

  it("keeps the shared process alive while two of three thread leases remain", async () => {
    const first = await acquireCodexAppServer(input("local-a", browserServer("local-a")));
    const second = await acquireCodexAppServer(input("local-b", browserServer("local-b")));
    const third = await acquireCodexAppServer(input("local-c", browserServer("local-c")));

    expect(mocks.startProviderTransport).toHaveBeenCalledOnce();
    expect(second.connection).toBe(first.connection);
    expect(third.connection).toBe(first.connection);

    first.dispose();
    expect(fakeProcesses[0]?.kill).not.toHaveBeenCalled();
    second.dispose();
    expect(fakeProcesses[0]?.kill).not.toHaveBeenCalled();
    third.dispose();
    expect(fakeProcesses[0]?.kill).toHaveBeenCalledOnce();
  });

  it("keeps the shared process alive when its final established lease overlaps an acquisition", async () => {
    const launch = input("local-a", browserServer("local-a"));
    const established = await acquireCodexAppServer(launch);
    const acquiring = acquireCodexAppServer(input("local-b", browserServer("local-b")));

    established.dispose();
    const replacement = await acquiring;

    expect(mocks.startProviderTransport).toHaveBeenCalledOnce();
    expect(fakeProcesses[0]?.kill).not.toHaveBeenCalled();

    replacement.dispose();
    expect(fakeProcesses[0]?.kill).toHaveBeenCalledOnce();
  });

  it("survives repeated waves of concurrent thread acquisition and removal", async () => {
    let established = await acquireCodexAppServer(input("seed", browserServer("seed")));

    for (let wave = 0; wave < 100; wave += 1) {
      const acquiring = Array.from({ length: 10 }, (_, index) => {
        const threadId = `wave-${wave}-thread-${index}`;
        return acquireCodexAppServer(input(threadId, browserServer(threadId)));
      });

      established.dispose();
      const acquired = await Promise.all(acquiring);
      for (const lease of acquired.slice(0, -1)) lease.dispose();
      established = acquired.at(-1)!;

      expect(mocks.startProviderTransport).toHaveBeenCalledOnce();
      expect(fakeProcesses[0]?.kill).not.toHaveBeenCalled();
    }

    established.dispose();
    expect(fakeProcesses[0]?.kill).toHaveBeenCalledOnce();
  });

  it("starts a fresh process after the final lease is released", async () => {
    const launch = input("local-a", browserServer("local-a"));
    const first = await acquireCodexAppServer(launch);

    first.dispose();
    await acquireCodexAppServer(launch);

    expect(mocks.startProviderTransport).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a process across different MCP endpoints", async () => {
    await acquireCodexAppServer(input("local-a", browserServer("local-a")));
    await acquireCodexAppServer(
      input("local-b", browserServer("local-b", "http://127.0.0.1:9100")),
    );

    expect(mocks.startProviderTransport).toHaveBeenCalledTimes(2);
  });

  it("keeps incompatible execution runtimes in separate pools", async () => {
    const server = browserServer("local-a");
    const windows = await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [server]);
    const posix = await codexAppServerPoolKey({ kind: "posix", path: "/repo" }, [server]);
    const ubuntu = await codexAppServerPoolKey(
      { kind: "wsl", distro: "Ubuntu", linuxPath: "/repo", uncPath: "\\\\wsl$\\Ubuntu\\repo" },
      [server],
    );
    const debian = await codexAppServerPoolKey(
      { kind: "wsl", distro: "Debian", linuxPath: "/repo", uncPath: "\\\\wsl$\\Debian\\repo" },
      [server],
    );

    expect(new Set([windows, posix, ubuntu, debian])).toHaveLength(4);
  });

  it("reuses a pool across project roots within the same execution runtime", async () => {
    expect(
      await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo-a" }, [
        browserServer("local-a"),
      ]),
    ).toBe(
      await codexAppServerPoolKey({ kind: "windows", path: "D:\\repo-b" }, [
        browserServer("local-b"),
      ]),
    );
    expect(
      await codexAppServerPoolKey({ kind: "posix", path: "/repo-a" }, [browserServer("local-a")]),
    ).toBe(
      await codexAppServerPoolKey({ kind: "posix", path: "/repo-b" }, [browserServer("local-b")]),
    );
    expect(
      await codexAppServerPoolKey(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/repo-a",
          uncPath: "\\\\wsl$\\Ubuntu\\repo-a",
        },
        [browserServer("local-a")],
        "C:\\Windows\\System32\\wsl.exe",
        "/usr/bin/node",
      ),
    ).toBe(
      await codexAppServerPoolKey(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/repo-b",
          uncPath: "\\\\wsl$\\Ubuntu\\repo-b",
        },
        [browserServer("local-b")],
        "C:\\Windows\\System32\\wsl.exe",
        "/usr/bin/node",
      ),
    );
  });

  it("keeps different WSL launch runtimes in separate pools", async () => {
    const location = {
      kind: "wsl" as const,
      distro: "Ubuntu",
      linuxPath: "/repo",
      uncPath: "\\\\wsl$\\Ubuntu\\repo",
    };
    const server = browserServer("local-a");
    const baseline = await codexAppServerPoolKey(location, [server], "wsl.exe", "/usr/bin/node");

    expect(
      await codexAppServerPoolKey(location, [server], "other-wsl.exe", "/usr/bin/node"),
    ).not.toBe(baseline);
    expect(
      await codexAppServerPoolKey(location, [server], "wsl.exe", "/opt/node/bin/node"),
    ).not.toBe(baseline);
  });

  it("keeps one app-server when the CLI cannot take the sub-agent defaults", async () => {
    mocks.agentsConfigSupported = false;
    try {
      const location = { kind: "windows" as const, path: "C:\\repo" };
      const baseline = await codexAppServerPoolKey(location, []);

      expect(
        await codexAppServerPoolKey(location, [], undefined, undefined, undefined, {
          subagentModel: "gpt-6-luna",
        }),
      ).toBe(baseline);
    } finally {
      mocks.agentsConfigSupported = true;
    }
  });

  it("starts a separate app-server when the sub-agent defaults change", async () => {
    const location = { kind: "windows" as const, path: "C:\\repo" };
    const baseline = await codexAppServerPoolKey(location, []);

    expect(
      await codexAppServerPoolKey(location, [], undefined, undefined, undefined, {
        subagentModel: "",
      }),
    ).toBe(baseline);
    expect(
      await codexAppServerPoolKey(location, [], undefined, undefined, undefined, {
        subagentModel: "gpt-6-luna",
      }),
    ).not.toBe(baseline);
  });

  it.each(["app-controls", "browser", "chrome", "computer-use"])(
    "normalizes thread-scoped query values for %s",
    async (id) => {
      const first = httpServer(
        id,
        `http://127.0.0.1:9000/mcp?thread=local-a&title=first&disable=one&stable=yes`,
      );
      const second = httpServer(
        id,
        `http://127.0.0.1:9000/mcp?thread=local-b&title=second&disable=two&stable=yes`,
      );

      expect(await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [first])).toBe(
        await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [second]),
      );
    },
  );

  it("does not normalize custom MCP query values", async () => {
    const first = httpServer("custom", "http://127.0.0.1:9000/mcp?thread=local-a");
    const second = httpServer("custom", "http://127.0.0.1:9000/mcp?thread=local-b");

    expect(await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [first])).not.toBe(
      await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [second]),
    );
  });

  it("does not reuse a pool when MCP credentials differ", async () => {
    const first = httpServer("browser", "http://127.0.0.1:9000/mcp?thread=local-a", "token-a");
    const second = httpServer("browser", "http://127.0.0.1:9000/mcp?thread=local-b", "token-b");

    expect(await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [first])).not.toBe(
      await codexAppServerPoolKey({ kind: "windows", path: "C:\\repo" }, [second]),
    );
  });

  it("evicts an exited process before the next acquisition", async () => {
    const firstChild = fakeChildProcess();
    mocks.startProviderTransport.mockImplementationOnce(() =>
      Promise.resolve({ child: firstChild, ready: Promise.resolve() }),
    );
    const launch = input("local-a", browserServer("local-a"));

    await acquireCodexAppServer(launch);
    firstChild.emit("exit", 1);
    await acquireCodexAppServer(launch);

    expect(mocks.startProviderTransport).toHaveBeenCalledTimes(2);
  });

  it("evicts a failed spawn so the next acquisition can retry", async () => {
    mocks.startProviderTransport.mockImplementationOnce(() => {
      const child = fakeChildProcess();
      return Promise.resolve({
        child,
        ready: Promise.reject(new Error("spawn failed")),
      });
    });

    const launch = input("local-a", browserServer("local-a"));
    await expect(acquireCodexAppServer(launch)).rejects.toThrow(
      "Codex app-server failed to spawn: spawn failed",
    );
    await acquireCodexAppServer(launch);

    expect(mocks.startProviderTransport).toHaveBeenCalledTimes(2);
  });
});
