import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@/shared/contracts";
import { probeMcpServer } from "./probeMcpServer";

const environment = { runtime: "host", projectScoped: false } as const;
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function stdioServer(script: string, args: string[] = [], timeoutMs = 2_000): McpServer {
  return {
    id: "stdio-test",
    name: "stdio-test",
    description: "",
    enabled: true,
    timeoutMs,
    transport: {
      type: "stdio",
      command: process.execPath,
      args: ["-e", script, ...args],
      env: {},
    },
  };
}

const STDIO_FIXTURE = String.raw`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture\u0000 server", version: "1.2.3" }
        }
      }) + "\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            { name: "one", description: "", inputSchema: { type: "object" } },
            { name: "two", description: "", inputSchema: { type: "object" } }
          ]
        }
      }) + "\n");
    }
  }
});
`;

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test server address");
  return `http://127.0.0.1:${address.port}`;
}

async function jsonBody(request: import("node:http").IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response: ServerResponse, status: number, body?: unknown): void {
  response.statusCode = status;
  if (body !== undefined) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
    return;
  }
  response.end();
}

function createAsyncServer(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
): Server {
  return createServer((request, response) => {
    void handler(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

describe("probeMcpServer", () => {
  it("initializes a stdio server, lists its tools, and sanitizes server metadata", async () => {
    const result = await probeMcpServer(stdioServer(STDIO_FIXTURE), environment);

    expect(result).toMatchObject({
      status: "available",
      toolCount: 2,
      tools: ["one", "two"],
      environment,
      serverInfo: { name: "fixture  server", version: "1.2.3" },
    });
  });

  it("initializes Streamable HTTP and follows tools/list pagination", async () => {
    const requests: string[] = [];
    let terminated = false;
    const baseUrl = await listen(
      createAsyncServer(async (request, response) => {
        if (request.method === "GET") {
          response.statusCode = 405;
          response.end();
          return;
        }
        if (request.method === "DELETE") {
          terminated = true;
          response.end();
          return;
        }
        const message = (await jsonBody(request)) as {
          id?: number;
          method: string;
          params?: { cursor?: string };
        };
        requests.push(message.method);
        if (message.method === "initialize") {
          response.setHeader("mcp-session-id", "probe-session");
          sendJson(response, 200, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-fixture", version: "1" },
            },
          });
          return;
        }
        if (message.method === "notifications/initialized") {
          sendJson(response, 202);
          return;
        }
        const secondPage = message.params?.cursor === "next";
        sendJson(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [
              {
                name: secondPage ? "second" : "first",
                description: "",
                inputSchema: { type: "object" },
              },
            ],
            ...(secondPage ? {} : { nextCursor: "next" }),
          },
        });
      }),
    );
    const server: McpServer = {
      id: "http-test",
      name: "http-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "http", url: `${baseUrl}/mcp`, headers: { "x-test": "ok" } },
    };

    const result = await probeMcpServer(server, environment);

    expect(result).toMatchObject({ status: "available", toolCount: 2, tools: ["first", "second"] });
    expect(requests).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
    ]);
    expect(terminated).toBe(true);
  });

  it("supports the legacy SSE transport", async () => {
    let stream: ServerResponse | undefined;
    const baseUrl = await listen(
      createAsyncServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/sse") {
          stream = response;
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          response.write("event: endpoint\ndata: /messages\n\n");
          return;
        }
        if (request.method !== "POST" || request.url !== "/messages") {
          response.statusCode = 404;
          response.end();
          return;
        }
        const message = (await jsonBody(request)) as { id?: number; method: string };
        response.statusCode = 202;
        response.end();
        if (message.id === undefined || !stream) return;
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "sse-fixture", version: "1" },
              }
            : {
                tools: [{ name: "legacy", description: "", inputSchema: { type: "object" } }],
              };
        stream.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
      }),
    );
    const server: McpServer = {
      id: "sse-test",
      name: "sse-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "sse", url: `${baseUrl}/sse`, headers: {} },
    };

    await expect(probeMcpServer(server, environment)).resolves.toMatchObject({
      status: "available",
      toolCount: 1,
      tools: ["legacy"],
    });
    stream?.end();
  });

  it("distinguishes OAuth challenges without returning configured secrets", async () => {
    const secret = "secret-header-value";
    const baseUrl = await listen(
      createServer((_request, response) => {
        response.statusCode = 401;
        response.setHeader(
          "www-authenticate",
          'Bearer resource_metadata="https://login.example.test/.well-known/oauth-protected-resource"',
        );
        response.end();
      }),
    );
    const server: McpServer = {
      id: "auth-test",
      name: "auth-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: {
        type: "http",
        url: `${baseUrl}/mcp`,
        headers: { authorization: `Bearer ${secret}` },
      },
    };

    const result = await probeMcpServer(server, environment);

    expect(result).toMatchObject({
      status: "auth-required",
      toolCount: 0,
      error: { code: "auth-required", authScheme: "oauth" },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("does not mislabel an unchallenged 403 as authentication-required", async () => {
    const baseUrl = await listen(
      createServer((_request, response) => {
        response.statusCode = 403;
        response.end("origin forbidden");
      }),
    );
    const server: McpServer = {
      id: "forbidden-test",
      name: "forbidden-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "http", url: `${baseUrl}/mcp`, headers: {} },
    };

    await expect(probeMcpServer(server, environment)).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "connection-failed" },
    });
  });

  it("reports an oversized stdio response without waiting for the probe timeout", async () => {
    const script = String.raw`
      process.stdin.resume();
      process.stdout.write("x".repeat(11 * 1024 * 1024));
    `;
    const result = await probeMcpServer(stdioServer(script, [], 5_000), environment);
    expect(result).toMatchObject({ status: "unavailable", error: { code: "protocol-error" } });
  });

  it("reports an unsupported protocol version as a protocol error", async () => {
    const script = STDIO_FIXTURE.replace("2025-06-18", "1999-01-01");
    const result = await probeMcpServer(stdioServer(script), environment);
    expect(result).toMatchObject({ status: "unavailable", error: { code: "protocol-error" } });
  });

  it("reports a missing server command without waiting for the probe timeout", async () => {
    const server: McpServer = {
      id: "missing-command-test",
      name: "missing-command-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: {
        type: "stdio",
        command: "poracode-definitely-missing-command",
        args: [],
        env: {},
      },
    };
    const result = await probeMcpServer(server, environment);
    expect(result).toMatchObject({
      status: "unavailable",
      error: { code: "command-not-found" },
    });
  });

  it("treats a challenged SSE 401 as authentication-required", async () => {
    const baseUrl = await listen(
      createServer((request, response) => {
        if (request.method === "GET" && request.url === "/sse") {
          response.statusCode = 401;
          response.setHeader("www-authenticate", 'Bearer realm="probe"');
          response.end();
          return;
        }
        response.statusCode = 404;
        response.end();
      }),
    );
    const server: McpServer = {
      id: "sse-auth-test",
      name: "sse-auth-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "sse", url: `${baseUrl}/sse`, headers: {} },
    };

    const result = await probeMcpServer(server, environment);

    expect(result).toMatchObject({
      status: "auth-required",
      toolCount: 0,
      error: { code: "auth-required", authScheme: "bearer" },
    });
  });

  it("treats a challenged 403 as authentication-required", async () => {
    const baseUrl = await listen(
      createServer((_request, response) => {
        response.statusCode = 403;
        response.setHeader("www-authenticate", 'Bearer realm="probe"');
        response.end();
      }),
    );
    const server: McpServer = {
      id: "challenged-forbidden-test",
      name: "challenged-forbidden-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "http", url: `${baseUrl}/mcp`, headers: {} },
    };

    const result = await probeMcpServer(server, environment);

    expect(result).toMatchObject({
      status: "auth-required",
      toolCount: 0,
      error: { code: "auth-required", authScheme: "bearer" },
    });
  });

  it("classifies an unchallenged 401 as auth-required with an unknown scheme", async () => {
    const baseUrl = await listen(
      createServer((_request, response) => {
        response.statusCode = 401;
        response.end();
      }),
    );
    const server: McpServer = {
      id: "unchallenged-auth-test",
      name: "unchallenged-auth-test",
      description: "",
      enabled: true,
      timeoutMs: 2_000,
      transport: { type: "http", url: `${baseUrl}/mcp`, headers: {} },
    };

    const result = await probeMcpServer(server, environment);

    expect(result).toMatchObject({
      status: "auth-required",
      toolCount: 0,
      error: { code: "auth-required", authScheme: "unknown" },
    });
  });

  it("times out and terminates an unresponsive stdio server", async () => {
    const start = vi.spyOn(StdioClientTransport.prototype, "start");
    try {
      const pending = probeMcpServer(stdioServer("process.stdin.resume()", [], 100), environment);
      const transport = start.mock.contexts[0] as StdioClientTransport | undefined;
      const pid = transport?.pid;
      const result = await pending;
      expect(result).toMatchObject({ status: "unavailable", error: { code: "timeout" } });
      expect(pid).toEqual(expect.any(Number));
      // Termination is signalled, not awaited: under load the OS can take a
      // moment to reap the server after the probe has already resolved.
      await vi.waitFor(
        () => {
          let alive = true;
          try {
            process.kill(pid!, 0);
          } catch {
            alive = false;
          }
          expect(alive).toBe(false);
        },
        { timeout: 5_000, interval: 25 },
      );
    } finally {
      start.mockRestore();
    }
  });

  // The finally-block reap verifies the child's command line with POSIX `ps`;
  // without it a regression could leak the fixture on Windows.
  it.skipIf(process.platform === "win32")(
    "terminates a stdio server that keeps running after stdin ends",
    async () => {
      const start = vi.spyOn(StdioClientTransport.prototype, "start");
      // Unique marker embedded in the child's `node -e` command line so the
      // finally-block reap can confirm the pid still belongs to this fixture
      // before signalling it (a dead child's pid may already be reused).
      const marker = `probe-cleanup-${process.pid}-${Date.now().toString(36)}`;
      let childPid: number | undefined;
      try {
        // The interval keeps the child's event loop alive after stdin EOF, so
        // only the probe's own process-tree kill can reap it.
        const script = `// ${marker}\n${STDIO_FIXTURE}\nsetInterval(() => {}, 60_000);`;
        const pending = probeMcpServer(stdioServer(script), environment);
        const transport = start.mock.contexts[0] as StdioClientTransport | undefined;
        childPid = transport?.pid ?? undefined;
        const result = await pending;
        expect(result).toMatchObject({ status: "available", toolCount: 2 });
        expect(childPid).toEqual(expect.any(Number));
        let alive = true;
        try {
          process.kill(childPid!, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      } finally {
        start.mockRestore();
        if (childPid !== undefined) {
          let ours = false;
          try {
            ours = execFileSync("ps", ["-p", String(childPid), "-o", "command="], {
              encoding: "utf8",
            }).includes(marker);
          } catch {
            ours = false;
          }
          if (ours) {
            try {
              process.kill(childPid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
      }
    },
  );
});
