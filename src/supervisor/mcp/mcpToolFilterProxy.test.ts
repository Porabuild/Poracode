import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Server } from "@modelcontextprotocol/server";
import type { Tool, Transport } from "@modelcontextprotocol/server";
import type { McpServer } from "@/shared/contracts";
import { MCP_APP_EXTENSION, MCP_APP_MIME_TYPE, readMcpAppResource } from "@/shared/mcpAppResources";
import { nativeMcpRelayBinaryPath, nativeRelaySupportsExtendedModes } from "./McpToolFilterService";
import { MCP_FILTER_CONFIG_V1_ENV, MCP_FILTER_CONFIG_V2_ENV } from "./mcpToolFilterConfig";
import {
  createUpstreamTransport,
  mcpOwnedStdioEnvironment,
  startFilterProxy,
  type FilterProxy,
} from "./mcpToolFilterProxy";

function nativeRelayBin(): string | undefined {
  if (process.env.PORACODE_MCP_RELAY_BIN && existsSync(process.env.PORACODE_MCP_RELAY_BIN)) {
    return process.env.PORACODE_MCP_RELAY_BIN;
  }
  const checkoutHelpers = fileURLToPath(new URL("../../../resources/wsl-helpers", import.meta.url));
  if (!nativeRelaySupportsExtendedModes(checkoutHelpers)) return undefined;
  const candidate = nativeMcpRelayBinaryPath(checkoutHelpers);
  return candidate && existsSync(candidate) ? candidate : undefined;
}

const proxies: FilterProxy[] = [];
const clients: Client[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled([
    ...proxies.splice(0).map((proxy) => proxy.close()),
    ...clients.splice(0).map((client) => client.close()),
    ...servers.splice(0).map((server) => server.close()),
  ]);
});

interface RecordedCall {
  name: string;
  args: unknown;
}

interface UpstreamFixture {
  server: Server;
  calls: RecordedCall[];
  listCursors: (string | undefined)[];
}

const ALPHA_TOOL: Tool = {
  name: "alpha",
  description: "alpha tool",
  inputSchema: { type: "object" },
};
const DISABLED_TOOL: Tool = {
  name: "secret-beta",
  description: "disabled tool",
  inputSchema: { type: "object" },
};
const GAMMA_TOOL: Tool = {
  name: "gamma",
  description: "structured tool",
  inputSchema: { type: "object" },
  outputSchema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { ui: { resourceUri: "ui://gamma/view", visibility: ["model", "app"] } },
};
const FAILING_TOOL: Tool = {
  name: "failing",
  description: "failing tool",
  inputSchema: { type: "object" },
};

async function startUpstreamFixture(): Promise<UpstreamFixture> {
  const calls: RecordedCall[] = [];
  const listCursors: (string | undefined)[] = [];
  const server = new Server(
    { name: "upstream-fixture", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async (request) => {
    const cursor = request.params?.cursor;
    listCursors.push(cursor);
    if (cursor === undefined) {
      return { tools: [ALPHA_TOOL, DISABLED_TOOL], nextCursor: "page2" };
    }
    if (cursor === "page2") {
      return { tools: [GAMMA_TOOL, FAILING_TOOL] };
    }
    throw new Error(`unexpected cursor: ${String(cursor)}`);
  });
  server.setRequestHandler("tools/call", async (request) => {
    calls.push({ name: request.params.name, args: request.params.arguments });
    if (request.params.name === "gamma") {
      return {
        content: [{ type: "text", text: "gamma-result" }],
        structuredContent: { value: "structured-gamma" },
        _meta: { upstreamMeta: 7 },
      };
    }
    if (request.params.name === "failing") {
      return { content: [{ type: "text", text: "boom" }], isError: true };
    }
    return { content: [{ type: "text", text: `echo:${request.params.name}` }] };
  });
  servers.push(server);
  return { server, calls, listCursors };
}

async function startProxyThroughMemory(options: {
  upstream: UpstreamFixture;
  disabledTools: string[];
  onDownstreamClose?: () => void;
  isolateConnectionFailures?: boolean;
  mcpApps?: boolean;
  omitInvalidSchemaPatterns?: boolean;
  maxSchemaDepth?: number;
}): Promise<{ proxy: FilterProxy; downstream: Client }> {
  const [proxyUpstream, fixtureSide] = InMemoryTransport.createLinkedPair();
  const [proxyDownstream, clientSide] = InMemoryTransport.createLinkedPair();
  await options.upstream.server.connect(fixtureSide as unknown as Transport);

  const proxy = await startFilterProxy({
    serverName: "filter-fixture",
    disabledTools: options.disabledTools,
    ...(options.isolateConnectionFailures ? { isolateConnectionFailures: true } : {}),
    ...(options.mcpApps ? { mcpApps: true } : {}),
    ...(options.omitInvalidSchemaPatterns ? { omitInvalidSchemaPatterns: true } : {}),
    ...(options.maxSchemaDepth !== undefined ? { maxSchemaDepth: options.maxSchemaDepth } : {}),
    upstreamTransport: proxyUpstream as unknown as Transport,
    downstreamTransport: proxyDownstream as unknown as Transport,
  });
  proxies.push(proxy);

  if (options.onDownstreamClose) {
    const previous = clientSide.onclose;
    const notify = options.onDownstreamClose;
    clientSide.onclose = () => {
      previous?.();
      notify();
    };
  }
  const downstream = new Client({ name: "downstream-test", version: "1.0.0" });
  await downstream.connect(clientSide);
  clients.push(downstream);
  return { proxy, downstream };
}

async function startStalledSseFixture() {
  const connected = Promise.withResolvers<void>();
  const disconnected = vi.fn<() => void>();
  const http = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(": waiting for endpoint\n\n");
    request.socket.once("close", disconnected);
    connected.resolve();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("expected local port");
  const transport = createUpstreamTransport({
    transport: { type: "sse", url: `http://127.0.0.1:${address.port}/events`, headers: {} },
  });
  return {
    transport,
    connected: connected.promise,
    disconnected,
    async close() {
      await transport.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

describe("mcpToolFilterProxy", () => {
  it("keeps legacy proxies source-only without advertising an Apps host", async () => {
    const upstream = await startUpstreamFixture();
    const { proxy } = await startProxyThroughMemory({ upstream, disabledTools: [] });
    expect(
      upstream.server.getClientCapabilities()?.extensions?.[MCP_APP_EXTENSION],
    ).toBeUndefined();
    expect(proxy.apps).toBeUndefined();
  });

  it("reuses model discovery until the server announces changed tools", async () => {
    const upstream = await startUpstreamFixture();
    upstream.server.registerCapabilities({ tools: { listChanged: true } });
    const { downstream } = await startProxyThroughMemory({ upstream, disabledTools: [] });
    await downstream.listTools();
    expect(upstream.listCursors).toEqual([undefined, "page2"]);
    await downstream.callTool({ name: "alpha" });
    await downstream.callTool({ name: "alpha" });
    expect(upstream.listCursors).toEqual([undefined, "page2"]);
    upstream.server.setRequestHandler("tools/list", async () => ({
      tools: [{ ...ALPHA_TOOL, _meta: { ui: { visibility: ["app"] } } }],
    }));
    await upstream.server.notification({ method: "notifications/tools/list_changed" });
    expect(await downstream.callTool({ name: "alpha" })).toMatchObject({ isError: true });
    expect(upstream.calls).toHaveLength(2);
  });

  it("binds Apps discovery, resources and live calls to the original connection", async () => {
    const upstream = await startUpstreamFixture();
    upstream.server.registerCapabilities({ resources: {} });
    const appOnly: Tool = {
      name: "refresh",
      inputSchema: { type: "object" },
      _meta: { ui: { visibility: ["app"], resourceUri: "ui://gamma/view" } },
    };
    const modelOnly: Tool = {
      name: "deploy",
      inputSchema: { type: "object" },
      _meta: { ui: { visibility: ["model"] } },
    };
    const resource = {
      uri: "ui://gamma/view",
      mimeType: MCP_APP_MIME_TYPE,
      text: "<h1>Deployment</h1>",
      _meta: { ui: { csp: { connectDomains: ["https://app.test"] }, prefersBorder: true } },
    };
    let tools = [GAMMA_TOOL, appOnly, modelOnly, DISABLED_TOOL];
    upstream.server.setRequestHandler("tools/list", async () => ({ tools }));
    const readResource = vi.fn<() => Promise<{ contents: (typeof resource)[] }>>(async () => ({
      contents: [resource],
    }));
    upstream.server.setRequestHandler("resources/read", readResource);
    const { proxy, downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [DISABLED_TOOL.name],
      mcpApps: true,
    });
    expect(upstream.server.getClientCapabilities()?.extensions?.[MCP_APP_EXTENSION]).toEqual({
      mimeTypes: [MCP_APP_MIME_TYPE],
    });
    expect((await downstream.listTools()).tools.map((tool) => tool.name)).toEqual([
      "gamma",
      "deploy",
    ]);
    expect((await proxy.apps!.listTools()).map((tool) => tool.name)).toEqual(["gamma", "refresh"]);
    const result = await downstream.callTool({ name: "gamma", arguments: { id: "one" } });
    expect(result).toMatchObject({
      structuredContent: { value: "structured-gamma" },
      _meta: { upstreamMeta: 7 },
    });
    expect(readMcpAppResource(result)).toEqual(resource);
    expect(await proxy.apps!.readToolResource("gamma")).toEqual(resource);
    expect(await proxy.apps!.readToolResource("refresh")).toEqual(resource);
    expect(await proxy.apps!.callTool({ name: "refresh", arguments: { id: "one" } })).toMatchObject(
      {
        content: [{ type: "text", text: "echo:refresh" }],
      },
    );
    const callsBeforeRefusals = upstream.calls.length;
    expect(await downstream.callTool({ name: "refresh", arguments: {} })).toMatchObject({
      isError: true,
    });
    await expect(proxy.apps!.callTool({ name: "deploy" })).rejects.toThrow("unavailable");
    await expect(proxy.apps!.callTool({ name: DISABLED_TOOL.name })).rejects.toThrow("unavailable");
    await expect(proxy.apps!.callTool({ name: "unknown" })).rejects.toThrow("unavailable");
    expect(upstream.calls).toHaveLength(callsBeforeRefusals);
    const readsBeforeRefusals = readResource.mock.calls.length;
    await expect(proxy.apps!.readToolResource("deploy")).rejects.toThrow("unavailable");
    await expect(proxy.apps!.readToolResource(DISABLED_TOOL.name)).rejects.toThrow("unavailable");
    await expect(proxy.apps!.readToolResource("https://other.test/private")).rejects.toThrow(
      "unavailable",
    );
    expect(readResource).toHaveBeenCalledTimes(readsBeforeRefusals);
    // A stale app must not retain a tool after the server changes visibility.
    tools = [GAMMA_TOOL, { ...appOnly, _meta: { ui: { visibility: ["model"] } } }];
    await expect(proxy.apps!.callTool({ name: "refresh" })).rejects.toThrow("unavailable");
    expect(upstream.calls).toHaveLength(callsBeforeRefusals);
    await proxy.close();
    await expect(proxy.apps!.listTools()).rejects.toThrow(/abort/iu);
    await expect(proxy.apps!.callTool({ name: "gamma" })).rejects.toThrow(/abort/iu);
    await expect(proxy.apps!.readToolResource("gamma")).rejects.toThrow(/abort/iu);
  });

  it("retires app work when upstream disconnects, including with failure isolation", async () => {
    const upstream = await startUpstreamFixture();
    const { proxy } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      isolateConnectionFailures: true,
      mcpApps: true,
    });
    await upstream.server.close();
    await expect(proxy.apps!.listTools()).rejects.toThrow(/abort/iu);
  });

  it("cancels an app request without terminating the provider connection", async () => {
    const upstream = await startUpstreamFixture();
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    upstream.server.setRequestHandler("tools/call", async (request, extra) => {
      if (request.params.name !== "gamma") return { content: [] };
      started.resolve();
      await new Promise<void>((resolve) => {
        extra.mcpReq.signal.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            resolve();
          },
          { once: true },
        );
      });
      return { content: [], structuredContent: { value: "cancelled" } };
    });
    const { proxy, downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      mcpApps: true,
    });
    const controller = new AbortController();
    const pending = proxy.apps!.callTool({ name: "gamma" }, controller.signal);
    const rejection = pending.catch((error: unknown) => error);
    await started.promise;
    controller.abort();
    expect(await rejection).toMatchObject({ message: expect.stringMatching(/abort|cancel/iu) });
    await cancelled.promise;
    expect(await downstream.callTool({ name: "alpha" })).toMatchObject({ content: [] });
    expect((await proxy.apps!.listTools()).some((tool) => tool.name === "gamma")).toBe(true);
  });

  it.each([false, true])("bounds stalled SSE startup with isolation %s", async (isolation) => {
    const fixture = await startStalledSseFixture();
    const [proxySide, clientSide] = InMemoryTransport.createLinkedPair();
    let outcome: { proxy: FilterProxy } | { error: unknown } | undefined;
    void startFilterProxy({
      serverName: "stalled-sse",
      disabledTools: [],
      isolateConnectionFailures: isolation,
      timeoutMs: 250,
      upstreamTransport: fixture.transport,
      downstreamTransport: proxySide as unknown as Transport,
    }).then(
      (proxy) => {
        proxies.push(proxy);
        outcome = { proxy };
      },
      (error: unknown) => {
        outcome = { error };
      },
    );
    try {
      await fixture.connected;
      await vi.waitFor(() => expect(outcome).toBeDefined());
      expect(outcome).toHaveProperty(isolation ? "proxy" : "error");
      let toolNames: string[] = [];
      if (isolation) {
        const downstream = new Client({ name: "sse-timeout-test", version: "1.0.0" });
        clients.push(downstream);
        await downstream.connect(clientSide);
        toolNames = (await downstream.listTools()).tools.map((tool) => tool.name);
      }
      expect(toolNames).toEqual(isolation ? ["poracode_mcp_unavailable"] : []);
      await vi.waitFor(() => expect(fixture.disconnected).toHaveBeenCalled());
    } finally {
      await fixture.close();
    }
  });

  it.each([false, true])(
    "cancels pending upstream startup on stdin EOF with isolation %s",
    async (isolation) => {
      const fixture = await startStalledSseFixture();
      const input = new PassThrough();
      const output = new PassThrough();
      const downstream = new StdioServerTransport(input, output);
      const downstreamClosed = vi.fn<() => void>();
      downstream.onclose = downstreamClosed;
      let outcome: "opened" | "closed" | undefined;
      void startFilterProxy({
        serverName: "cancelled-sse",
        disabledTools: [],
        isolateConnectionFailures: isolation,
        timeoutMs: 10000,
        upstreamTransport: fixture.transport,
        downstreamTransport: downstream,
      }).then(
        (proxy) => {
          proxies.push(proxy);
          outcome = "opened";
        },
        () => {
          outcome = "closed";
        },
      );
      try {
        await fixture.connected;
        input.end();
        await vi.waitFor(() => expect(outcome).toBe("closed"));
        expect(downstreamClosed).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(fixture.disconnected).toHaveBeenCalled());
      } finally {
        await fixture.close();
        input.destroy();
        output.destroy();
      }
    },
  );

  it("keeps MCP initialization available when an upstream returns HTTP 401", async () => {
    const http = createServer((_req, res) => {
      res
        .writeHead(401, { "Content-Type": "text/plain" })
        .end("Unauthorized private-fixture-token");
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    try {
      const address = http.address();
      if (!address || typeof address === "string") throw new Error("expected local port");
      const [proxySide, clientSide] = InMemoryTransport.createLinkedPair();
      const proxy = await startFilterProxy({
        serverName: "broken-auth",
        disabledTools: [],
        isolateConnectionFailures: true,
        upstreamTransport: createUpstreamTransport({
          transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: {} },
        }),
        downstreamTransport: proxySide as unknown as Transport,
      });
      proxies.push(proxy);
      const downstream = new Client({ name: "failure-isolation-test", version: "1.0.0" });
      clients.push(downstream);
      await downstream.connect(clientSide);
      expect((await downstream.listTools()).tools).toMatchObject([
        { name: "poracode_mcp_unavailable", description: expect.stringContaining("broken-auth") },
      ]);
      const result = await downstream.callTool({ name: "poracode_mcp_unavailable", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private-fixture-token");
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("preserves healthy tools, filters and results with connection isolation", async () => {
    const upstream = await startUpstreamFixture();
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: ["secret-beta"],
      isolateConnectionFailures: true,
    });
    expect((await downstream.listTools()).tools.map((tool) => tool.name)).toEqual([
      "alpha",
      "gamma",
      "failing",
    ]);
    expect(await downstream.callTool({ name: "gamma", arguments: {} })).toMatchObject({
      structuredContent: { value: "structured-gamma" },
      _meta: { upstreamMeta: 7 },
    });
    expect(await downstream.callTool({ name: "secret-beta", arguments: {} })).toMatchObject({
      isError: true,
    });
  });

  it("reports tools/list failure without dropping the agent connection", async () => {
    const upstream = await startUpstreamFixture();
    upstream.server.setRequestHandler("tools/list", async () => {
      throw new Error("fixture list failure");
    });
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      isolateConnectionFailures: true,
    });
    expect((await downstream.listTools()).tools[0]?.name).toBe("poracode_mcp_unavailable");
    expect(await downstream.callTool({ name: "alpha", arguments: {} })).toMatchObject({
      isError: true,
    });
  });

  it("reports an upstream disconnect while retaining the agent connection", async () => {
    const upstream = await startUpstreamFixture();
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      isolateConnectionFailures: true,
    });
    await downstream.listTools();
    await upstream.server.close();
    expect((await downstream.listTools()).tools[0]?.name).toBe("poracode_mcp_unavailable");
    expect(await downstream.callTool({ name: "alpha", arguments: {} })).toMatchObject({
      isError: true,
    });
  });

  it("removes disabled tools from tools/list and honours upstream pagination", async () => {
    const upstream = await startUpstreamFixture();
    const { proxy, downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: ["secret-beta"],
    });

    const listed = await downstream.listTools();

    expect(listed.tools.map((tool) => tool.name)).toEqual(["alpha", "gamma", "failing"]);
    expect(listed.tools.find((tool) => tool.name === "gamma")).toEqual(GAMMA_TOOL);
    // The two upstream pages were both fetched (v2 auto-aggregates the
    // no-cursor call page by page).
    expect(upstream.listCursors).toEqual([undefined, "page2"]);
    // Both legs negotiate the latest mutually supported version.
    expect(proxy.client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    expect(downstream.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    expect(proxy.server.getNegotiatedProtocolVersion()).toBe("2025-11-25");
  });

  it("forwards tools/call and returns the upstream result unchanged", async () => {
    const upstream = await startUpstreamFixture();
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: ["secret-beta"],
    });
    await downstream.listTools();

    const gamma = await downstream.callTool({ name: "gamma", arguments: { q: 1 } });

    expect(gamma.isError ?? false).toBe(false);
    expect(gamma.content).toEqual([{ type: "text", text: "gamma-result" }]);
    expect(gamma.structuredContent).toEqual({ value: "structured-gamma" });
    expect(gamma._meta).toMatchObject({ upstreamMeta: 7 });
    expect(upstream.calls).toContainEqual({ name: "gamma", args: { q: 1 } });

    const failing = await downstream.callTool({ name: "failing", arguments: {} });

    expect(failing.isError).toBe(true);
    expect(failing.content).toEqual([{ type: "text", text: "boom" }]);
  });

  it("preserves tool call metadata alongside nested arguments", async () => {
    const upstream = await startUpstreamFixture();
    let received: unknown;
    upstream.server.setRequestHandler("tools/call", async (request) => {
      received = request.params;
      return { content: [{ type: "text", text: "ok" }] };
    });
    const { downstream } = await startProxyThroughMemory({ upstream, disabledTools: [] });
    await downstream.listTools();
    const params = {
      name: "alpha",
      arguments: { nested: { values: [1, "two", null], enabled: false } },
      _meta: { "example.com/context": { account: "one", flags: ["a", "b"] } },
    };
    await downstream.callTool(params);
    expect(received).toMatchObject(params);
  });

  it("rejects tools/call for a disabled tool without contacting upstream", async () => {
    const upstream = await startUpstreamFixture();
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: ["secret-beta"],
    });

    const result = await downstream.callTool({ name: "secret-beta", arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Tool disabled by Poracode: secret-beta" },
    ]);
    expect(upstream.calls.some((call) => call.name === "secret-beta")).toBe(false);
  });

  it("shuts the proxy down cleanly when upstream closes", async () => {
    const upstream = await startUpstreamFixture();
    let downstreamClosed = false;
    const { proxy, downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      onDownstreamClose: () => {
        downstreamClosed = true;
      },
    });
    await downstream.listTools();

    await upstream.server.close();

    await vi.waitFor(() => expect(downstreamClosed).toBe(true));
    // Explicit close stays idempotent after the upstream-driven shutdown.
    await expect(proxy.close()).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "proxies and retires a real stdio upstream with isolation %s",
    async (isolateConnectionFailures) => {
      const script = String.raw`
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => {
        buffer += chunk;
        for (;;) {
          const index = buffer.indexOf("\n");
          if (index < 0) break;
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.method === "initialize") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "stdio-fixture", version: "1" }
              }
            }) + "\n");
          } else if (message.method === "notifications/initialized") {
            // no response
          } else if (message.method === "tools/list") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                tools: [
                  { name: "keep", description: "", inputSchema: { type: "object" } },
                  { name: "drop", description: "", inputSchema: { type: "object" } }
                ]
              }
            }) + "\n");
          } else if (message.method === "tools/call") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: "ok:" + message.params.name }] }
            }) + "\n");
          }
        }
      });
    `;
      const stdio = new StdioClientTransport({
        command: process.execPath,
        args: ["-e", script],
        env: {},
        stderr: "ignore",
      });
      const [proxyDownstream, clientSide] = InMemoryTransport.createLinkedPair();
      const proxy = await startFilterProxy({
        serverName: "stdio-filter",
        disabledTools: ["drop"],
        isolateConnectionFailures,
        upstreamTransport: stdio as unknown as Transport,
        downstreamTransport: proxyDownstream as unknown as Transport,
      });
      proxies.push(proxy);
      const downstream = new Client({ name: "downstream-stdio-test", version: "1.0.0" });
      await downstream.connect(clientSide);
      clients.push(downstream);

      const listed = await downstream.listTools();

      expect(listed.tools.map((tool) => tool.name)).toEqual(["keep"]);
      expect(proxy.client.getNegotiatedProtocolVersion()).toBe("2025-11-25");

      const result = await downstream.callTool({ name: "keep", arguments: {} });

      expect(result.content).toEqual([{ type: "text", text: "ok:keep" }]);

      const disabled = await downstream.callTool({ name: "drop", arguments: {} });

      expect(disabled.isError).toBe(true);
      expect(stdio.pid).not.toBeNull();
      await downstream.close();
      await vi.waitFor(() => expect(stdio.pid).toBeNull());
    },
  );
});

it.each([false, true])(
  "normalizes advertised patterns only when requested: %s",
  async (normalize) => {
    const upstream = await startUpstreamFixture();
    const tool: Tool = {
      name: "email",
      inputSchema: { type: "object", properties: { email: { type: "string", pattern: "[" } } },
      annotations: { readOnlyHint: true },
      _meta: { fixture: true },
    };
    upstream.server.setRequestHandler("tools/list", async () => ({ tools: [tool] }));
    const { downstream } = await startProxyThroughMemory({
      upstream,
      disabledTools: [],
      omitInvalidSchemaPatterns: normalize,
    });
    const listed = await downstream.listTools();
    expect(listed.tools[0]).toEqual({
      ...tool,
      inputSchema: {
        type: "object",
        properties: { email: normalize ? { type: "string" } : { type: "string", pattern: "[" } },
      },
    });
    await downstream.callTool({ name: "email", arguments: { email: "literal-value" } });
    expect(upstream.calls).toEqual([{ name: "email", args: { email: "literal-value" } }]);
    expect(tool.inputSchema.properties?.email).toEqual({ type: "string", pattern: "[" });
  },
);

it("limits deep tool schemas without changing forwarded arguments", async () => {
  const upstream = await startUpstreamFixture();
  let nested: unknown = { type: "string" };
  for (let i = 0; i < 11; i += 1) nested = { type: "object", properties: { x: nested } };
  const tool = { name: "deep", inputSchema: nested as Tool["inputSchema"] };
  upstream.server.setRequestHandler("tools/list", async () => ({ tools: [tool] }));
  const { downstream } = await startProxyThroughMemory({
    upstream,
    disabledTools: [],
    maxSchemaDepth: 10,
  });
  const listed = (await downstream.listTools()).tools[0]!;
  expect(listed.description).toContain(JSON.stringify(tool.inputSchema));
  expect(listed.inputSchema).not.toEqual(tool.inputSchema);
  const args = { x: { x: { marker: "original" } } };
  await downstream.callTool({ name: "deep", arguments: args });
  expect(upstream.calls).toEqual([{ name: "deep", args }]);
});

it.each([false, true])(
  "preserves selected stdio inheritance without leaking proxy envelopes: %s",
  async (inheritEnv) => {
    vi.stubEnv("PORACODE_MCP_ENV_TEST", "inherited");
    vi.stubEnv("PORACODE_MCP_PRIORITY_TEST", "parent");
    vi.stubEnv("PORACODE_MCP_FILTER_CONFIG_V2", "private-outer-envelope");
    const script = String.raw`
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line); if (m.id === undefined) continue;
        const result = m.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: {tools:{}}, serverInfo:{name:'env-fixture',version:'1'} } : m.method === 'tools/list' ? {tools:[{name:'env',inputSchema:{type:'object'}}]} : {content:[{type:'text',text:JSON.stringify({ambient:process.env.PORACODE_MCP_ENV_TEST??null,priority:process.env.PORACODE_MCP_PRIORITY_TEST,outer:process.env.PORACODE_MCP_FILTER_CONFIG_V2??null,explicitEnvelope:process.env.PORACODE_MCP_STDIO_CONFIG})}]};
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\n');
      }
    });
  `;
    const upstream = createUpstreamTransport(
      {
        transport: {
          type: "stdio",
          command: process.execPath,
          args: ["-e", script],
          env: {
            PORACODE_MCP_PRIORITY_TEST: "explicit",
            PORACODE_MCP_STDIO_CONFIG: "explicit-inner-envelope",
          },
        },
      },
      { inheritEnv },
    );
    const client = new Client({ name: "inheritance-test", version: "1" });
    clients.push(client);
    await client.connect(upstream);
    await client.listTools();
    const result = await client.callTool({ name: "env", arguments: {} });
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          ambient: inheritEnv ? "inherited" : null,
          priority: "explicit",
          outer: null,
          explicitEnvelope: "explicit-inner-envelope",
        }),
      },
    ]);
  },
);

it("keeps owner-resolved values instead of reapplying literal stdio configuration", () => {
  vi.stubEnv("NATIVE_SESSION_ID", "assigned-by-owner");
  vi.stubEnv("MCP_EXPANDED_VALUE", "/expanded/value");
  vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
  vi.stubEnv("PORACODE_MCP_FILTER_CONFIG_V2", "outer-envelope");
  const env = mcpOwnedStdioEnvironment({
    NATIVE_SESSION_ID: "configured-must-not-win",
    MCP_EXPANDED_VALUE: "${HOME}",
    PORACODE_MCP_STDIO_CONFIG: "nested-envelope",
  });
  expect(env.NATIVE_SESSION_ID).toBe("assigned-by-owner");
  expect(env.MCP_EXPANDED_VALUE).toBe("/expanded/value");
  expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  expect(env.PORACODE_MCP_FILTER_CONFIG_V2).toBeUndefined();
  expect(env.PORACODE_MCP_STDIO_CONFIG).toBe("nested-envelope");
  expect(mcpOwnedStdioEnvironment({ ELECTRON_RUN_AS_NODE: "0" }).ELECTRON_RUN_AS_NODE).toBe("0");
});

it.skipIf(!nativeRelayBin())(
  "paginates, filters, normalizes schemas, and isolates stdio env through the native relay binary",
  async () => {
    const bin = nativeRelayBin()!;
    const script = String.raw`
      let buffer = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        buffer += chunk;
        for (;;) {
          const end = buffer.indexOf('\n'); if (end < 0) break;
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line); if (m.id === undefined) continue;
          let result;
          if (m.method === 'initialize') {
            result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'native-filter-fixture', version: '1' } };
          } else if (m.method === 'tools/list') {
            const cursor = m.params?.cursor;
            if (!cursor) {
              result = {
                tools: [
                  { name: 'alpha', inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '[' } } } },
                  { name: 'secret-beta', inputSchema: { type: 'object' } }
                ],
                nextCursor: 'p2'
              };
            } else {
              result = {
                tools: [
                  { name: 'app-hidden', inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['app'] } } }
                ]
              };
            }
          } else {
            result = { content: [{ type: 'text', text: JSON.stringify({ secret: process.env.UNLISTED_SECRET ?? null, explicit: process.env.EXPLICIT_VAR ?? null }) }] };
          }
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
        }
      });
    `;
    const encoded = Buffer.from(
      JSON.stringify({
        version: 2,
        omitInvalidSchemaPatterns: true,
        disabledTools: ["secret-beta"],
        server: {
          name: "native-filter",
          timeoutMs: 5000,
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", script],
            env: { EXPLICIT_VAR: "allowed" },
          },
        },
      }),
    ).toString("base64url");
    const transport = new StdioClientTransport({
      command: bin,
      args: [],
      env: {
        ...(process.env as Record<string, string>),
        UNLISTED_SECRET: "must-not-leak",
        [MCP_FILTER_CONFIG_V2_ENV]: encoded,
      },
    });
    const client = new Client({ name: "native-filter-client", version: "1" });
    clients.push(client);
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(["alpha"]);
    expect(listed.tools[0]?.inputSchema.properties?.q).toEqual({ type: "string" });
    const callOk = await client.callTool({ name: "alpha", arguments: {} });
    expect(callOk.content).toEqual([
      { type: "text", text: JSON.stringify({ secret: null, explicit: "allowed" }) },
    ]);
    const blockedDisabled = await client.callTool({ name: "secret-beta", arguments: {} });
    expect(blockedDisabled.isError).toBe(true);
    const blockedAppOnly = await client.callTool({ name: "app-hidden", arguments: {} });
    expect(blockedAppOnly.isError).toBe(true);
  },
);

type IsolationBackend = "js" | "native";

const isolationBackends: readonly IsolationBackend[] = nativeRelayBin() ? ["js", "native"] : ["js"];

const unavailableText = (name: string) =>
  `MCP server "${name}" could not connect. Its tools are unavailable for this session. Fix its connection or sign-in, then start a new session to use them.`;
const callFailureText = (name: string) => `MCP server "${name}" could not complete this tool call.`;

type IsolationTransport =
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http"; url: string; headers: Record<string, string> };

/**
 * One isolation fixture for both implementations: the SDK proxy for `js`, and
 * the real `poracode-mcp-relay` binary for `native`. The binary is the
 * cross-language parity target, so every expectation below is shared.
 */
async function startIsolatedFilter(
  backend: IsolationBackend,
  options: {
    serverName: string;
    transport: IsolationTransport;
    disabledTools?: string[];
    timeoutMs?: number;
  },
): Promise<Client> {
  const server: McpServer = {
    id: "isolation-fixture",
    name: options.serverName,
    description: "",
    enabled: true,
    timeoutMs: options.timeoutMs ?? 5_000,
    transport: options.transport,
  };
  const disabledTools = options.disabledTools ?? [];
  if (backend === "js") {
    const [proxySide, clientSide] = InMemoryTransport.createLinkedPair();
    const proxy = await startFilterProxy({
      serverName: options.serverName,
      disabledTools,
      isolateConnectionFailures: true,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      upstreamTransport: createUpstreamTransport({ transport: server.transport }),
      downstreamTransport: proxySide as unknown as Transport,
    });
    proxies.push(proxy);
    const client = new Client({ name: "isolation-client", version: "1.0.0" });
    clients.push(client);
    await client.connect(clientSide);
    return client;
  }
  const bin = nativeRelayBin();
  if (!bin) throw new Error("native relay binary unavailable");
  const encoded = Buffer.from(
    JSON.stringify({
      version: 1,
      isolateConnectionFailures: true,
      disabledTools,
      server,
    }),
  ).toString("base64url");
  const transport = new StdioClientTransport({
    command: bin,
    args: [],
    env: { ...(process.env as Record<string, string>), [MCP_FILTER_CONFIG_V1_ENV]: encoded },
    stderr: "pipe",
  });
  const client = new Client({ name: "isolation-client", version: "1.0.0" });
  clients.push(client);
  await client.connect(transport);
  return client;
}

interface HttpFixture {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

/** Minimal Streamable HTTP upstream whose behavior each test controls. */
async function startHttpFixture(
  handle: (
    message: Record<string, unknown>,
    response: import("node:http").ServerResponse,
  ) => boolean,
): Promise<HttpFixture> {
  let received = 0;
  const http = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      received += 1;
      const message = JSON.parse(body || "{}") as Record<string, unknown>;
      if (!handle(message, response)) {
        response.writeHead(202).end();
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("expected local port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests: () => received,
    async close() {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function respondJson(response: import("node:http").ServerResponse, message: unknown): true {
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
  return true;
}

function initializeReply(id: unknown, name: string): unknown {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name, version: "1.0.0" },
    },
  };
}

describe.each(isolationBackends)("connection failure isolation (%s)", (backend) => {
  it("serves the diagnostic tool across a failed connect, keeps the connection and never reconnects", async () => {
    let healthy = false;
    const upstream = await startHttpFixture((message, response) => {
      if (!healthy) {
        response
          .writeHead(401, { "Content-Type": "text/plain" })
          .end("Unauthorized private-fixture-token");
        return true;
      }
      const id = message.id;
      if (message.method === "initialize") {
        return respondJson(response, initializeReply(id, "recovered"));
      }
      if (message.method === "tools/list") {
        return respondJson(response, {
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "recovered", inputSchema: { type: "object" } }] },
        });
      }
      return false;
    });
    try {
      const client = await startIsolatedFilter(backend, {
        serverName: "broken-auth",
        transport: { type: "http", url: upstream.url, headers: {} },
      });

      expect((await client.listTools()).tools).toEqual([
        {
          name: "poracode_mcp_unavailable",
          description: unavailableText("broken-auth"),
          inputSchema: { type: "object" },
        },
      ]);
      const diagnostic = await client.callTool({
        name: "poracode_mcp_unavailable",
        arguments: {},
      });
      expect(diagnostic.isError).toBe(true);
      expect(diagnostic.content).toEqual([{ type: "text", text: unavailableText("broken-auth") }]);
      const other = await client.callTool({ name: "alpha", arguments: {} });
      expect(other.content).toEqual([{ type: "text", text: unavailableText("broken-auth") }]);
      expect(JSON.stringify([diagnostic, other])).not.toContain("private-fixture-token");

      // The downstream leg stays healthy.
      await client.ping();

      // No reconnect within the process lifetime, matching the JS helper.
      healthy = true;
      const beforeRecovery = upstream.requests();
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "poracode_mcp_unavailable",
      ]);
      expect(upstream.requests()).toBe(beforeRecovery);
    } finally {
      await upstream.close();
    }
  });

  it("turns an upstream tools/list error into the diagnostic tool", async () => {
    const upstream = await startHttpFixture((message, response) => {
      const id = message.id;
      if (message.method === "initialize") {
        return respondJson(response, initializeReply(id, "list-failure"));
      }
      if (message.method === "tools/list") {
        return respondJson(response, {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "fixture list failure" },
        });
      }
      if (message.method === "tools/call") {
        return respondJson(response, {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "should-not-run" }] },
        });
      }
      return false;
    });
    try {
      const client = await startIsolatedFilter(backend, {
        serverName: "list-failure",
        transport: { type: "http", url: upstream.url, headers: {} },
      });
      expect((await client.listTools()).tools[0]?.name).toBe("poracode_mcp_unavailable");
      const again = await client.listTools();
      expect(again.tools[0]?.name).toBe("poracode_mcp_unavailable");
      const called = await client.callTool({ name: "alpha", arguments: {} });
      expect(called.isError).toBe(true);
      expect(called.content).toEqual([{ type: "text", text: unavailableText("list-failure") }]);
    } finally {
      await upstream.close();
    }
  });

  it("reports a failed call without poisoning later requests", async () => {
    const upstream = await startHttpFixture((message, response) => {
      const id = message.id;
      if (message.method === "initialize") {
        return respondJson(response, initializeReply(id, "call-failure"));
      }
      if (message.method === "tools/list") {
        return respondJson(response, {
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "alpha", inputSchema: { type: "object" } }] },
        });
      }
      if (message.method === "tools/call") {
        return respondJson(response, {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "fixture call failure" },
        });
      }
      return false;
    });
    try {
      const client = await startIsolatedFilter(backend, {
        serverName: "call-failure",
        transport: { type: "http", url: upstream.url, headers: {} },
      });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["alpha"]);
      const called = await client.callTool({ name: "alpha", arguments: {} });
      expect(called.isError).toBe(true);
      expect(called.content).toEqual([{ type: "text", text: callFailureText("call-failure") }]);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["alpha"]);
    } finally {
      await upstream.close();
    }
  });

  it("retains the downstream after a live stdio upstream exits", async () => {
    const script = String.raw`
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => {
        buffer += chunk;
        for (;;) {
          const index = buffer.indexOf("\n");
          if (index < 0) break;
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.method === "initialize") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "dying-upstream", version: "1" }
              }
            }) + "\n");
          } else if (message.method === "tools/list") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { tools: [{ name: "alpha", inputSchema: { type: "object" } }] }
            }) + "\n");
            setTimeout(() => process.exit(0), 20);
          } else if (message.method === "tools/call") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: "ok" }] }
            }) + "\n");
          }
        }
      });
    `;
    const client = await startIsolatedFilter(backend, {
      serverName: "dying-upstream",
      // The fixture exits after its first tools/list response.
      transport: { type: "stdio", command: process.execPath, args: ["-e", script], env: {} },
    });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["alpha"]);
    await vi.waitFor(
      async () => {
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
          "poracode_mcp_unavailable",
        ]);
      },
      { timeout: 10_000, interval: 50 },
    );
    const called = await client.callTool({ name: "alpha", arguments: {} });
    expect(called.isError).toBe(true);
    expect(called.content).toEqual([{ type: "text", text: unavailableText("dying-upstream") }]);
    await client.ping();
  });

  it("honors a disabled diagnostic tool", async () => {
    let healthy = false;
    const upstream = await startHttpFixture((_message, response) => {
      if (!healthy) {
        response.writeHead(503).end("unavailable");
        return true;
      }
      return false;
    });
    try {
      const client = await startIsolatedFilter(backend, {
        serverName: "disabled-diagnostic",
        transport: { type: "http", url: upstream.url, headers: {} },
        disabledTools: ["poracode_mcp_unavailable"],
      });
      expect((await client.listTools()).tools).toEqual([]);
      const called = await client.callTool({
        name: "poracode_mcp_unavailable",
        arguments: {},
      });
      expect(called.content).toEqual([
        { type: "text", text: "Tool disabled by Poracode: poracode_mcp_unavailable" },
      ]);
    } finally {
      await upstream.close();
    }
  });
});

it.skipIf(!nativeRelayBin())(
  "native relay still refuses https and sse filter envelopes before connecting",
  async () => {
    const bin = nativeRelayBin()!;
    const transports = [
      { type: "http", url: "https://example.test/mcp", headers: {} },
      { type: "sse", url: "http://127.0.0.1:9/sse", headers: {} },
    ];
    for (const transport of transports) {
      for (const isolate of [false, true]) {
        const encoded = Buffer.from(
          JSON.stringify({
            version: 1,
            ...(isolate ? { isolateConnectionFailures: true } : {}),
            disabledTools: ["restricted"],
            server: { name: "unsupported", timeoutMs: 1_000, transport },
          }),
        ).toString("base64url");
        const child = spawn(bin, [], {
          env: { ...(process.env as Record<string, string>), [MCP_FILTER_CONFIG_V1_ENV]: encoded },
          stdio: "ignore",
        });
        const [code] = await once(child, "exit");
        expect(code, `${transport.type} isolation=${isolate}`).not.toBe(0);
      }
    }
  },
);
