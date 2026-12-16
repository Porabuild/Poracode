import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@/shared/contracts";
import { readMcpAppReference } from "@/shared/contracts/mcpApps";
import { resolveWslHelpersDir } from "../wsl/wslDeploy";
import { McpAppsService } from "./McpAppsService";
import { nativeMcpRelayBinaryPath, nativeRelaySupportsAllTransports } from "./McpToolFilterService";
import {
  MCP_HTTP_RELAY_CONFIG_ENV,
  encodeMcpHttpRelayConfig,
  type McpHttpRelayConfig,
} from "./mcpToolFilterConfig";

type Message = Record<string, unknown> & { id?: unknown; method?: string };

interface NativeRelay {
  closed: Promise<void>;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function nativeRelayBin(): string | undefined {
  const candidates = [process.env.PORACODE_MCP_RELAY_BIN];
  const helpersDir = resolveWslHelpersDir();
  if (helpersDir && nativeRelaySupportsAllTransports(helpersDir)) {
    candidates.push(nativeMcpRelayBinaryPath(helpersDir));
  }
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

const relayBin = nativeRelayBin();

function spawnNativeRelay(
  config: Omit<McpHttpRelayConfig, "version">,
  extraEnv: Record<string, string> = {},
): {
  input: NodeJS.WritableStream;
  output: NodeJS.ReadableStream;
  relay: NativeRelay;
} {
  if (!relayBin) throw new Error("native relay binary unavailable");
  const proc = spawn(relayBin, [], {
    env: {
      ...process.env,
      [MCP_HTTP_RELAY_CONFIG_ENV]: encodeMcpHttpRelayConfig(config),
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (!proc.stdin || !proc.stdout) throw new Error("native relay stdio unavailable");
  let exited = false;
  proc.once("exit", () => {
    exited = true;
  });
  const closed = new Promise<void>((resolve) => {
    proc.once("close", () => resolve());
    proc.once("error", () => resolve());
  });
  const relay: NativeRelay = {
    closed,
    async close() {
      if (exited) return;
      proc.stdin?.end();
      const killer = setTimeout(() => proc.kill("SIGKILL"), 3000);
      try {
        await closed;
      } finally {
        clearTimeout(killer);
      }
    },
  };
  return { input: proc.stdin, output: proc.stdout, relay };
}

function relayTo(
  config: Omit<McpHttpRelayConfig, "version">,
  extraEnv: Record<string, string> = {},
) {
  const { input, output, relay } = spawnNativeRelay(config, extraEnv);
  cleanups.push(() => relay.close());
  const received: Message[] = [];
  const waiters: Array<() => void> = [];
  let buffered = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffered += chunk;
    let index = buffered.indexOf("\n");
    while (index !== -1) {
      received.push(JSON.parse(buffered.slice(0, index)) as Message);
      buffered = buffered.slice(index + 1);
      index = buffered.indexOf("\n");
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const send = (message: Message) => input.write(`${JSON.stringify(message)}\n`);
  const reply = async (id: unknown): Promise<Message> => {
    for (;;) {
      const found = received.find((message) => message.id === id && message.method === undefined);
      if (found) return found;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const request = (id: number, method: string, params: Record<string, unknown> = {}) => {
    send({ jsonrpc: "2.0", id, method, params });
    return reply(id);
  };
  const initialize = () =>
    request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "agent", version: "1" },
    });
  return { input, relay, received, send, request, initialize };
}

describe.skipIf(!relayBin)("MCP HTTP relay to a supervisor-owned route", () => {
  const fixture: McpServer = {
    id: "fixture",
    name: "fixture",
    enabled: true,
    description: "",
    timeoutMs: 5000,
    disabledTools: ["disabled"],
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [join(process.cwd(), "tests/fixtures/mcp-apps/server.mjs")],
      env: {},
    },
  };

  it("passes the provider session through unchanged and ends it on disconnect", async () => {
    const service = new McpAppsService();
    cleanups.push(() => service.dispose());
    const [route] = await service.prepare("thread-one", [fixture], {
      kind: "posix",
      path: process.cwd(),
    });
    const endpoint = route!.directTransport!;
    const agent = relayTo({
      url: endpoint.url,
      headers: endpoint.headers,
      timeoutMs: 5000,
      disabledTools: ["disabled"],
    });

    expect((await agent.initialize()).result).toMatchObject({
      serverInfo: { name: "fixture" },
      capabilities: { tools: {} },
    });
    agent.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const tools = await agent.request(2, "tools/list");
    expect((tools.result as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual([
      "show_deployment",
      "deploy",
    ]);
    const call = await agent.request(3, "tools/call", { name: "show_deployment", arguments: {} });
    expect(call.result).toMatchObject({
      structuredContent: { status: "BUILDING" },
      _meta: { fixture: "preserved" },
    });
    // Inline MCP App custody survives the relay: the host still resolves it.
    expect(readMcpAppReference(call.result as never)).toMatchObject({
      toolName: "show_deployment",
    });
    expect(await agent.request(4, "tools/call", { name: "disabled" })).toMatchObject({
      result: { isError: true, content: [{ text: "Tool disabled by Poracode: disabled" }] },
    });

    agent.input.end();
    await agent.relay.closed;
    // The DELETE retired the provider's connection, so its app session is gone.
    const app = readMcpAppReference(call.result as never)!;
    await expect(
      service.control({
        threadId: "thread-one",
        requestId: randomUUID(),
        app,
        action: { type: "listTools" },
      }),
    ).rejects.toThrow("session is unavailable");
  });
});

describe.skipIf(!relayBin)("MCP HTTP relay transport edges", () => {
  interface Seen {
    method: string;
    headers: IncomingMessage["headers"];
    body: Message | undefined;
  }

  async function endpoint(
    handle: (seen: Seen, res: import("node:http").ServerResponse) => void | Promise<void>,
  ): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = [];
    const server: Server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const entry = {
          method: req.method ?? "",
          headers: req.headers,
          body: text ? (JSON.parse(text) as Message) : undefined,
        };
        seen.push(entry);
        void handle(entry, res);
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
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen };
  }

  function json(
    res: import("node:http").ServerResponse,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    res.writeHead(200, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  function standard({ body, method }: Seen, res: import("node:http").ServerResponse): boolean {
    if (method === "DELETE" || body?.id === undefined) {
      res.writeHead(method === "DELETE" ? 200 : 202).end();
      return true;
    }
    if (body.method === "initialize") {
      json(
        res,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", capabilities: {} },
        },
        { "mcp-session-id": "session-7" },
      );
      return true;
    }
    return false;
  }

  it("carries the session and negotiated protocol, and parses keepalive-padded JSON", async () => {
    const { url, seen } = await endpoint((entry, res) => {
      if (standard(entry, res)) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.write("\n\n");
      setTimeout(() => {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: entry.body!.id,
            result: {
              tools: [
                { name: "visible", inputSchema: { type: "object" } },
                { name: "blocked", inputSchema: { type: "object" } },
                {
                  name: "app_only",
                  inputSchema: { type: "object" },
                  _meta: { ui: { visibility: ["app"] } },
                },
              ],
            },
          }),
        );
      }, 20);
    });
    const agent = relayTo({
      url,
      headers: { Authorization: "Bearer t" },
      timeoutMs: 5000,
      disabledTools: ["blocked"],
    });

    await agent.initialize();
    const tools = await agent.request(2, "tools/list");

    expect((tools.result as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual([
      "visible",
    ]);
    const list = seen.find((entry) => entry.body?.method === "tools/list")!;
    expect(list.headers).toMatchObject({
      authorization: "Bearer t",
      "mcp-session-id": "session-7",
      "mcp-protocol-version": "2025-06-18",
    });
    expect(seen[0]!.headers["mcp-session-id"]).toBeUndefined();
  });

  it("forwards client notifications only after initialize completes", async () => {
    const arrived = Promise.withResolvers<void>();
    let answerInitialize!: () => void;
    const initializeAnswered = new Promise<void>((resolve) => {
      answerInitialize = resolve;
    });
    const { url, seen } = await endpoint(async (entry, res) => {
      if (entry.body?.method === "initialize") {
        arrived.resolve();
        await initializeAnswered;
      }
      standard(entry, res);
    });
    const agent = relayTo({ url, headers: {}, timeoutMs: 5000, disabledTools: [] });

    const initialized = agent.initialize();
    agent.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // Observe the blocked request for the full interval even on a cold relay start.
    await arrived.promise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen.map((entry) => entry.body?.method)).toEqual(["initialize"]);
    answerInitialize();
    await initialized;
    await expect
      .poll(() => seen.map((entry) => entry.body?.method))
      .toEqual(["initialize", "notifications/initialized"]);
    expect(seen[1]!.headers["mcp-session-id"]).toBe("session-7");
  });

  it("times out a request, cancels it upstream, and drops the late reply", async () => {
    const { url, seen } = await endpoint((entry, res) => {
      if (standard(entry, res)) return;
      setTimeout(() => json(res, { jsonrpc: "2.0", id: entry.body!.id, result: {} }), 200);
    });
    const agent = relayTo({ url, headers: {}, timeoutMs: 50, disabledTools: [] });
    await agent.initialize();

    expect(await agent.request(2, "tools/call", { name: "slow" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32001, message: "Request timed out" },
    });
    await expect
      .poll(() => seen.find((entry) => entry.body?.method === "notifications/cancelled")?.body)
      .toMatchObject({ params: { requestId: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(agent.received.filter((message) => message.id === 2)).toHaveLength(1);
  });

  it("releases a stalled initialize so later traffic still reaches the endpoint", async () => {
    const { url, seen } = await endpoint((entry, res) => {
      if (entry.body?.method === "initialize") return; // never answers
      if (standard(entry, res)) return;
      json(res, { jsonrpc: "2.0", id: entry.body!.id, result: { tools: [] } });
    });
    const agent = relayTo({ url, headers: {}, timeoutMs: 50, disabledTools: [] });

    expect(await agent.initialize()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32001, message: "Request timed out" },
    });
    // Nothing may stay queued behind the abandoned initialize.
    expect((await agent.request(2, "tools/list")).result).toEqual({ tools: [] });
    // MCP never cancels initialize; the stalled request is simply released.
    expect(seen.some((entry) => entry.body?.method === "notifications/cancelled")).toBe(false);
  });

  it("forwards client cancellation and never answers the cancelled request", async () => {
    const { url, seen } = await endpoint((entry, res) => {
      if (standard(entry, res)) return;
      setTimeout(() => json(res, { jsonrpc: "2.0", id: entry.body!.id, result: {} }), 100);
    });
    const agent = relayTo({ url, headers: {}, timeoutMs: 5000, disabledTools: [] });
    await agent.initialize();

    agent.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow" } });
    await expect.poll(() => seen.some((entry) => entry.body?.id === 2)).toBe(true);
    agent.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });

    await expect
      .poll(() => seen.find((entry) => entry.body?.method === "notifications/cancelled")?.body)
      .toMatchObject({ params: { requestId: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(agent.received.some((message) => message.id === 2)).toBe(false);
  });

  it("answers requests with JSON-RPC errors when the endpoint fails", async () => {
    const { url } = await endpoint((entry, res) => {
      if (standard(entry, res)) return;
      res.writeHead(500).end("boom");
    });
    const agent = relayTo({ url, headers: {}, timeoutMs: 5000, disabledTools: [] });
    await agent.initialize();

    expect(await agent.request(2, "tools/list")).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32603, message: "MCP server responded with HTTP 500" },
    });
  });

  it("ends the endpoint session when the client disconnects", async () => {
    const { url, seen } = await endpoint((entry, res) => {
      standard(entry, res);
    });
    const agent = relayTo({
      url,
      headers: { Authorization: "Bearer t" },
      timeoutMs: 5000,
      disabledTools: [],
    });
    await agent.initialize();

    agent.input.end();
    await agent.relay.closed;

    expect(seen.at(-1)).toMatchObject({
      method: "DELETE",
      headers: { authorization: "Bearer t", "mcp-session-id": "session-7" },
    });
  });
});

// Test CA + leaf certificate (SAN IP 127.0.0.1 / DNS localhost), generated
// for this suite; the CA cert is handed to the relay through
// SSL_CERT_FILE / NODE_EXTRA_CA_CERTS.
const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDBjCCAe6gAwIBAgIUW6288tzjxCjiUyYTyzOe4b1Ld1IwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQUG9yYWNvZGUgVGVzdCBDQTAeFw0yNjEyMDkxOTM1NTha
Fw0zNjEyMDYxOTM1NThaMBsxGTAXBgNVBAMMEFBvcmFjb2RlIFRlc3QgQ0EwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDcgeOcSiALq8f+NgQd8kUywQdR
AROSCCXb8cBz5TNO6Ct+/gtVNEYSZ7qtnoWSGnyANyTZHiyyPAdjAReUN14bFNMD
l+lLsGQ31IaBzH1MhVQqRIofS0Nnj8kMWUHjKsXj5jHJq0zbdefUovOUPD5/34iW
0UxLucT1IFCPJmGm5z+dPHhfwOgt9EMjYAu3RoKih03RX0h926tYHEzXPVDob+wH
eTVDL1EqNkf+qfk2jkxTb0nTGXJdGBn/vzch1x3SzCcCPgsvXs1h/L7nqzQciBQC
o4YdJtv00x9EM77DAm12Kck3swRiQN9z8/S5TI+XyKZYF0bMI6DKA3qmKTeZAgMB
AAGjQjBAMB0GA1UdDgQWBBRAbbalSmD/heW/tdZeb49stzwdXjAPBgNVHRMBAf8E
BTADAQH/MA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAQEALyMJfzlj
Ten7GGd5OgKZvRt/JbBNBkwuDPfx4KMDgNhnBy+ghELIy5jP1rV377WmEe31eeYY
kUh/yrbib7ZBXjjQYForPiWhs1ktGEb4Fsng/MzHLW03WOkzw0eZlSUx8XqlqAZa
o3paLqhMM7tcOaQdzzacrNmdfofQmOEZ94mwllbGCh2jwoGOTE55ZCX9sbeYMJGv
i6UvIVxyBQsCnMTfMlCX+0Uy4do1smAR91WSnJGz/XwCaj2VHagHwiagADufRwIE
zzeej8ZctNqN+t/Rc8tARifwoD/z7kW50A1kp1yQA3OkHaK72X0jRKMRpQ+herXJ
lwRIcqUNt53UCg==
-----END CERTIFICATE-----
`;
const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDCDCCAfCgAwIBAgIUYlNOUqCQ2KR6utOBzBODHHj/yQ4wDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQUG9yYWNvZGUgVGVzdCBDQTAeFw0yNjEyMDkxOTM1NTha
Fw0zNjEyMDYxOTM1NThaMBQxEjAQBgNVBAMMCTEyNy4wLjAuMTCCASIwDQYJKoZI
hvcNAQEBBQADggEPADCCAQoCggEBALEUfJqNMgcpz8sp/YFXdC396aX0zJy57Hk/
mOUDjf2fVUdn54eya+4yDRYhfUK5gmzOv8afMn3wt68fgEOHg+OL8bL9YgBeL9ZL
H24LUqYs4FIdOfafY9aJq/ZZihqKfJbcLMV6GXshwY7HEwTGrscodQoiaqF08jmf
9yd44XB81IgWynuuWbtioVNryTk6BroaMmvljIv0J5Y2pONxUA9p1AIlXeYD8Mfd
Nh3W7U6qOzDddrPS652JJuLat/NpC7ufRRZbtl7PBdD1Uo7w3mOqYcOSY9HBp+zK
2xp/6BDM556R0zg6zPrs6/2PBR+4T1kGv1+pJcyHWljYn6sRFaECAwEAAaNLMEkw
GgYDVR0RBBMwEYcEfwAAAYIJbG9jYWxob3N0MAkGA1UdEwQCMAAwEwYDVR0lBAww
CgYIKwYBBQUHAwEwCwYDVR0PBAQDAgWgMA0GCSqGSIb3DQEBCwUAA4IBAQCfgpVn
dVIIIJ9gjxI4sY0ZJE9IfxC5xHTBWPQWqI49TDJPJDZ+d2PsxUV1WzpQYdR6vd7z
lqBglptBYh5KAdZMwo+IbvasM5L+RQNLVwsEa2PMz16ar0CK1Y3d8uPgSWl7V7SX
5aliifeRQ65uOZHcmDidHZpbJz2SB0iuN1pubP1a8oaz9Vb3aaMJyKQSUpnkNSYP
OFUuSicoHt5tGmjlTLfrcU+JBolgLquHl1mQa6pXo6Befr8OrTEtd7AFLfDogOUL
6CJY8/o7CLlIRLbbDzZqsTMhTeWptf8Jas0v9TsloNm1W2navlR/9gStqRdfMHOh
pPjzIH64IHlEF42q
-----END CERTIFICATE-----
`;
const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCxFHyajTIHKc/L
Kf2BV3Qt/eml9Mycuex5P5jlA439n1VHZ+eHsmvuMg0WIX1CuYJszr/GnzJ98Lev
H4BDh4Pji/Gy/WIAXi/WSx9uC1KmLOBSHTn2n2PWiav2WYoainyW3CzFehl7IcGO
xxMExq7HKHUKImqhdPI5n/cneOFwfNSIFsp7rlm7YqFTa8k5Oga6GjJr5YyL9CeW
NqTjcVAPadQCJV3mA/DH3TYd1u1Oqjsw3Xaz0uudiSbi2rfzaQu7n0UWW7ZezwXQ
9VKO8N5jqmHDkmPRwafsytsaf+gQzOeekdM4Osz67Ov9jwUfuE9ZBr9fqSXMh1pY
2J+rERWhAgMBAAECggEAGWJA7FyyH7HALjTiOJDDQDaGMDpzvEGwor7ZmXaVe5ZE
ALzlxR9v9lCpbJM3ZAG4rwVCG2RFtiT0B8ABwGxkHRG5/3jv+/KEc/kH09v+qICF
VXAIF5DInH/WrTUvpVdVvcBpEJPMpEh1+RQTZ1tdwYHMqTu+wk9Dy7vhD4D1/AxD
0L3os4UVC/c8vsLZSQNG3M4ZG1hHAGCwwG0RgsOpAbPrY2IvVoOYHqyTtJHB5LRQ
G6k33Ttp0cG4wLAWDj6OuXWyRClRPeZtLTPduy5kYd4Xgl9KbKfQxApDESoTitHw
oFpP43I01pFbYHT8/eH6QwpRdOeGOhlAKJpszGuO6wKBgQDarhLku4trpgmCGFOj
vzs1JVI5uq0Z6ejYGO/8rr9nrMl6DALgaIiaGJLLfJ0pUKy1OtJFmfTr3J8abiN/
eolBsWqsAE1/cOIslBf61/WAtPkYh+9kXkc6KQf8LzMyr+HbtM/eGeilsYMYl0Aq
GoSQzwRbxngTAZxV0traJjeTnwKBgQDPTPMV9Su63aC3MMAZtVSeYE/3BJhRQtrQ
zQ4kbfFIqccxnA7Sw3mouiT6c4PKi/wAnS+tyOLjlgkIGS/45w5xKd9CLRtTDx/t
NV6lR9NqbaXDPumDQr+sUis8PR0jVcl529yg76qV5o8JgnKDeDmj1WhpwDbVTLlV
fLJfnzDOvwKBgFHyb5QVj76MXv3Iffdb3yUgUjrd8KZIWIA6gBxRo9qHDo1U2PMd
WStd0Ay/KunjmITlgQyiD/0fFORDp7vKwIrEoHPKPUBnneoUqRPQP+i2aK4/qn8T
MV/jJmHjki0Jafr6O/dAAEWvSrA5ZcshWtIlMb3uluqQbPRgarDbJ3KDAoGAYShz
lgr+n+pX9QQIRQRT0JbbY67npM5suAgjZLeSqrfIAFxgJjAvyQDVa/zP/BJ33eHO
AulwTbJ4MS986G+CuU8isGVrtRYVpJuq7FQppmwVkNjfoQGbzCwGz4jlKzZ943tE
gLlTfkY9K/vTqAKlIUBYW5gXGwmGo6Z6A48c1QkCgYBlGNB5qDd8DPTHvB6Rddwz
lk+GHXZwdTH6WvhisaCItYcsKfrl4FHW+3jwllc3uPXhjlWiVbuknLqkUOyqrY53
wiupcxNwq92dsY47zxuarakfxSRVTRYQYDBNh+sY/URKDPy7e1q/BuxkQpBECZJL
ahfrLWlZKl0hoPLM49cOcw==
-----END PRIVATE KEY-----
`;

describe.skipIf(!relayBin)("MCP HTTP relay over HTTPS", () => {
  async function httpsEndpoint(): Promise<{ url: string; seenMethods: string[] }> {
    const seenMethods: string[] = [];
    const server = createHttpsServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? (JSON.parse(text) as Message) : undefined;
        if (body?.method) seenMethods.push(body.method);
        if (req.method === "DELETE" || body?.id === undefined) {
          res.writeHead(req.method === "DELETE" ? 200 : 202).end();
          return;
        }
        const result =
          body.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {} }
            : { tools: [{ name: "visible", inputSchema: { type: "object" } }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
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
    return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seenMethods };
  }

  it.each(["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"] as const)(
    "relays to a self-signed https endpoint trusting %s",
    async (envKey) => {
      const { url, seenMethods } = await httpsEndpoint();
      const dir = mkdtempSync(join(tmpdir(), "poracode-mcp-tls-"));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      const certPath = join(dir, "ca.pem");
      writeFileSync(certPath, TEST_CA_PEM);
      const agent = relayTo(
        { url, headers: {}, timeoutMs: 5000, disabledTools: [] },
        { [envKey]: certPath },
      );
      expect((await agent.initialize()).result).toMatchObject({ protocolVersion: "2025-06-18" });
      agent.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const tools = await agent.request(2, "tools/list");
      expect(
        (tools.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
      ).toEqual(["visible"]);
      // The notification and the tools/list POST race on separate relay
      // pools after the initialize gate opens; wait for the forward to land.
      await expect.poll(() => seenMethods).toContain("notifications/initialized");
      expect(seenMethods[0]).toBe("initialize");
      expect([...seenMethods].sort()).toEqual(
        ["initialize", "notifications/initialized", "tools/list"].sort(),
      );
    },
  );

  it("fails closed with a JSON-RPC error when the https CA is not trusted", async () => {
    const { url } = await httpsEndpoint();
    const agent = relayTo({ url, headers: {}, timeoutMs: 3000, disabledTools: [] });
    const reply = await agent.initialize();
    expect(reply.error).toMatchObject({ code: -32603 });
  });
});
