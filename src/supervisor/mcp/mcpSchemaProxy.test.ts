import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { nativeMcpRelayBinaryPath, nativeRelaySupportsAllTransports } from "./McpToolFilterService";
import { MCP_FILTER_CONFIG_ENV, MCP_FILTER_CONFIG_V3_ENV } from "./mcpToolFilterConfig";

function nativeRelayBin(): string | undefined {
  if (process.env.PORACODE_MCP_RELAY_BIN && existsSync(process.env.PORACODE_MCP_RELAY_BIN)) {
    return process.env.PORACODE_MCP_RELAY_BIN;
  }
  const checkoutHelpers = fileURLToPath(new URL("../../../resources/wsl-helpers", import.meta.url));
  if (!nativeRelaySupportsAllTransports(checkoutHelpers)) return undefined;
  const candidate = nativeMcpRelayBinaryPath(checkoutHelpers);
  return candidate && existsSync(candidate) ? candidate : undefined;
}

const relayBin = nativeRelayBin();

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((close) => close()));
});

type JsonMessage = Record<string, unknown> & {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
};

interface SseFixture {
  url: string;
  state: {
    callCount: number;
    replies: JsonMessage[];
    notifications: JsonMessage[];
    toolsListCount: number;
  };
}

/**
 * Legacy MCP SSE upstream: `GET /sse` announces `/messages?sessionId=ts-1`
 * and every POST reply is pushed back as a `message` event. After the first
 * `tools/list` it optionally pushes `notifications/tools/list_changed`
 * (with a changed tool set) and/or a server-initiated `ping` request.
 */
async function sseFixture(
  options: {
    pushListChangedAfterList?: boolean;
    pushPingAfterList?: boolean;
    changedTools?: unknown[];
  } = {},
): Promise<SseFixture> {
  const state: SseFixture["state"] = {
    callCount: 0,
    replies: [],
    notifications: [],
    toolsListCount: 0,
  };
  let deep: unknown = { type: "string" };
  for (let i = 0; i < 11; i += 1) deep = { type: "object", properties: { x: deep } };
  const initialTools = [
    {
      name: "email_tool",
      inputSchema: {
        type: "object",
        properties: {
          email: { type: "string", pattern: "[" },
          ok: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    },
    {
      name: "blocked",
      inputSchema: { type: "object" },
    },
    {
      name: "deep_tool",
      description: "deep",
      inputSchema: deep,
    },
  ];
  let sseResponse: ServerResponse | undefined;
  let listChangedPushed = false;
  let pingPushed = false;

  const push = (message: unknown) => {
    sseResponse?.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url?.startsWith("/sse")) {
      sseResponse = res;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /messages?sessionId=ts-1\n\n");
      req.on("close", () => {
        if (sseResponse === res) sseResponse = undefined;
      });
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = (text ? JSON.parse(text) : {}) as JsonMessage;
      const reply202 = () => {
        res.writeHead(202).end();
      };
      if (req.method === "DELETE" || body.id === undefined) {
        if (body.method) state.notifications.push(body);
        reply202();
        return;
      }
      if (body.method === undefined) {
        state.replies.push(body);
        reply202();
        return;
      }
      let result: unknown;
      switch (body.method) {
        case "initialize":
          result = {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "sse-fixture", version: "1" },
          };
          break;
        case "tools/list": {
          state.toolsListCount += 1;
          const tools =
            listChangedPushed && options.changedTools ? options.changedTools : initialTools;
          result = { tools };
          break;
        }
        case "tools/call": {
          state.callCount += 1;
          result = {
            content: [{ type: "text", text: `ran:${(body.params?.name as string) ?? ""}` }],
          };
          break;
        }
        case "resources/list":
          result = { resources: [{ uri: "fixture://doc", name: "doc" }] };
          break;
        case "prompts/list":
          result = { prompts: [{ name: "greet" }] };
          break;
        default:
          result = {};
          break;
      }
      reply202();
      push({ jsonrpc: "2.0", id: body.id, result });
      if (body.method === "tools/list") {
        if (options.pushListChangedAfterList && !listChangedPushed) {
          listChangedPushed = true;
          push({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
        if (options.pushPingAfterList && !pingPushed) {
          pingPushed = true;
          push({ jsonrpc: "2.0", id: 9001, method: "ping", params: {} });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  return { url: `http://127.0.0.1:${address.port}/sse`, state };
}

async function connectClient(env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: relayBin!,
    args: [],
    env: { ...(process.env as Record<string, string>), ...env },
  });
  const client = new Client({ name: "native-proxy-client", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return client;
}

describe.skipIf(!relayBin)("native schema proxy over legacy SSE upstream", () => {
  it("normalizes tool schemas, preserves resources/prompts, and forwards reverse requests", async () => {
    const fixture = await sseFixture({ pushPingAfterList: true });
    const encoded = Buffer.from(
      JSON.stringify({
        version: 3,
        omitInvalidSchemaPatterns: true,
        maxSchemaDepth: 10,
        schemaOnly: true,
        disabledTools: [],
        server: {
          name: "sse-schema",
          timeoutMs: 5000,
          transport: { type: "sse", url: fixture.url, headers: {} },
        },
      }),
    ).toString("base64url");
    const client = await connectClient({ [MCP_FILTER_CONFIG_V3_ENV]: encoded });
    expect(client.getServerVersion()).toEqual({ name: "sse-fixture", version: "1" });

    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["email_tool", "blocked", "deep_tool"]);
    expect(tools[0]?.inputSchema.properties?.email).toEqual({ type: "string" });
    expect(tools[0]?.inputSchema.properties?.ok).toEqual({
      type: "string",
      pattern: "^[a-z]+$",
    });
    expect(tools[2]?.description).toContain("Original input JSON schema");
    expect((await client.listResources()).resources).toEqual([
      { uri: "fixture://doc", name: "doc" },
    ]);
    expect((await client.listPrompts()).prompts).toEqual([{ name: "greet" }]);

    // The server-initiated ping was forwarded downstream and the SDK client
    // answered it; the reply travelled back over SSE.
    await vi.waitFor(() =>
      expect(fixture.state.replies.some((reply) => reply.id === 9001 && "result" in reply)).toBe(
        true,
      ),
    );
  });

  it("filters tools, blocks disabled calls locally, and rediscovers after list_changed", async () => {
    const fixture = await sseFixture({
      pushListChangedAfterList: true,
      pushPingAfterList: true,
      changedTools: [
        { name: "email_tool", inputSchema: { type: "object" } },
        { name: "new_tool", inputSchema: { type: "object" } },
      ],
    });
    const encoded = Buffer.from(
      JSON.stringify({
        disabledTools: ["blocked"],
        server: {
          name: "sse-filtered",
          timeoutMs: 5000,
          transport: { type: "sse", url: fixture.url, headers: { "x-custom": "1" } },
        },
      }),
    ).toString("base64url");
    const client = await connectClient({ [MCP_FILTER_CONFIG_ENV]: encoded });

    const first = (await client.listTools()).tools;
    expect(first.map((tool) => tool.name)).toEqual(["email_tool", "deep_tool"]);

    const blocked = await client.callTool({ name: "blocked", arguments: {} });
    expect(blocked).toMatchObject({
      isError: true,
      content: [{ text: "Tool disabled by Poracode: blocked" }],
    });
    expect(fixture.state.callCount).toBe(0);

    const ok = await client.callTool({ name: "email_tool", arguments: {} });
    expect(ok.content).toEqual([{ type: "text", text: "ran:email_tool" }]);
    expect(fixture.state.callCount).toBe(1);

    // The proxy answered the server ping itself and invalidated its cache on
    // list_changed, so the next listing rediscovers upstream.
    await vi.waitFor(() =>
      expect(fixture.state.replies.some((reply) => reply.id === 9001 && "result" in reply)).toBe(
        true,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const relisted = (await client.listTools()).tools;
    expect(relisted.map((tool) => tool.name)).toEqual(["email_tool", "new_tool"]);
    expect(fixture.state.toolsListCount).toBeGreaterThanOrEqual(2);
  });
});

it.skipIf(!relayBin)(
  "normalizes schemas and preserves resources/prompts through the native relay binary over stdio",
  async () => {
    const script = String.raw`
      let nested = { type: 'string' };
      for (let i = 0; i < 11; i += 1) nested = { type: 'object', properties: { x: nested } };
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
            result = { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'native-schema-fixture', version: '1' } };
          } else if (m.method === 'tools/list') {
            result = { tools: [
              { name: 'email_tool', inputSchema: { type: 'object', properties: { email: { type: 'string', pattern: '[' }, ok: { type: 'string', pattern: '^[a-z]+$' } } } },
              { name: 'deep_tool', description: 'deep', inputSchema: nested }
            ] };
          } else if (m.method === 'resources/list') {
            result = { resources: [{ uri: 'fixture://doc', name: 'doc' }] };
          } else if (m.method === 'prompts/list') {
            result = { prompts: [{ name: 'greet' }] };
          } else {
            result = { content: [{ type: 'text', text: process.env.OWNER_EXPANDED ?? 'missing' }] };
          }
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
        }
      });
    `;
    const encoded = Buffer.from(
      JSON.stringify({
        version: 3,
        omitInvalidSchemaPatterns: true,
        maxSchemaDepth: 10,
        schemaOnly: true,
        disabledTools: [],
        server: {
          name: "native-schema",
          timeoutMs: 5000,
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", script],
            env: { OWNER_EXPANDED: "unexpanded-literal" },
          },
        },
      }),
    ).toString("base64url");
    const transport = new StdioClientTransport({
      command: relayBin!,
      args: [],
      env: {
        ...(process.env as Record<string, string>),
        OWNER_EXPANDED: "expanded-by-owner",
        [MCP_FILTER_CONFIG_V3_ENV]: encoded,
      },
    });
    const client = new Client({ name: "native-schema-client", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(transport);
    expect(client.getServerVersion()).toEqual({ name: "native-schema-fixture", version: "1" });
    const tools = (await client.listTools()).tools;
    expect(tools[0]?.inputSchema.properties?.email).toEqual({ type: "string" });
    expect(tools[0]?.inputSchema.properties?.ok).toEqual({
      type: "string",
      pattern: "^[a-z]+$",
    });
    expect(tools[1]?.description).toContain("Original input JSON schema");
    expect((await client.listResources()).resources).toEqual([
      { uri: "fixture://doc", name: "doc" },
    ]);
    expect((await client.listPrompts()).prompts).toEqual([{ name: "greet" }]);
    const call = await client.callTool({ name: "email_tool", arguments: {} });
    expect(call.content).toEqual([{ type: "text", text: "expanded-by-owner" }]);
  },
);
