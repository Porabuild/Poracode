import { useNativeShellListeners as createNativeShellListeners } from "@/host/nativeShellListeners.testFixtures";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { StreamableHttpMcpIngress } from "./StreamableHttpMcpIngress";
import { CrossHostThreadReadRelay } from "@/host/remote/server/crossHostThreadReadRelay";

const listenerScope = createNativeShellListeners();

let ingress: { dispose(): Promise<void> } | null = null;

function makeIngress(): StreamableHttpMcpIngress<{ ok: true }> {
  return new StreamableHttpMcpIngress<{ ok: true }>({
    listenerScope,
    // Match the computer-use consumer: loopback-only bind.
    bindHost: "127.0.0.1",
    serverInfo: { name: "test", version: "0.0.0" },
    instructions: "test",
    tools: [{ name: "noop", description: "noop", inputSchema: { type: "object" } }],
    isKnownToolName: (name) => name === "noop",
    buildContext: () => ({ ok: true }),
    dispatchTool: () => Promise.resolve({}),
    formatToolResult: () => ({ content: [{ type: "text", text: "ok" }] }),
  });
}

/**
 * `fetch` treats `Host` as a forbidden header and silently overrides it, so a
 * DNS-rebinding test needs a raw request that actually sends the forged host.
 */
function rawRequest(port: number, headers: Record<string, string>): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });
}

afterEach(async () => {
  await ingress?.dispose();
  ingress = null;
});

describe("StreamableHttpMcpIngress auth + host guards", () => {
  it.each([
    ["403", "The source host refused access to the thread."],
    ["404", "The referenced thread no longer exists on its host."],
    ["409", "The source host could not provide complete thread history."],
  ] as const)("reports a readable relayed %s refusal to the MCP caller", async (code, message) => {
    const relay = new CrossHostThreadReadRelay();
    const nonce = "f23073ab-110d-4745-a574-219634e1b080";
    relay.connect("operator", nonce, (frame) => {
      if (frame.type === "cross-host-read-request") {
        queueMicrotask(() =>
          relay.respond("operator", nonce, {
            type: "cross-host-read-result",
            requestId: frame.requestId,
            targetThreadId: frame.targetThreadId,
            reference: frame.reference,
            grantId: frame.grantId,
            outcome: { status: "error", code },
          }),
        );
      }
      return true;
    });
    const reference = relay.register("operator", {
      socketNonce: nonce,
      targetThreadId: "receiver",
      sourceHostId: "source-host",
      sourceThreadId: "source-thread",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
      responder: "relay",
      ttlMs: 60_000,
    })!;
    const server = new StreamableHttpMcpIngress({
      listenerScope,
      bindHost: "127.0.0.1",
      serverInfo: { name: "test", version: "0.0.0" },
      instructions: "test",
      tools: [{ name: "read_thread", description: "read", inputSchema: { type: "object" } }],
      isKnownToolName: (name) => name === "read_thread",
      buildContext: () => ({}),
      dispatchTool: () => relay.read("receiver", { version: 1, threadId: reference }),
      formatToolResult: () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    ingress = server;
    const info = await server.start();
    const response = await fetch(`${info.url}/mcp?thread=receiver`, {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_thread", arguments: {} },
      }),
    });
    expect((await response.json()).result).toEqual({
      isError: true,
      content: [{ type: "text", text: message }],
    });
  });

  it("filters disabled tools from discovery and calls", async () => {
    const server = makeIngress();
    ingress = server;
    const info = await server.start();
    const headers = {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
    };
    const list = await fetch(`${info.url}/mcp?thread=test&disable=noop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect((await list.json()).result.tools).toEqual([]);

    const call = await fetch(`${info.url}/mcp?thread=test&disable=noop`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "noop", arguments: {} },
      }),
    });
    expect((await call.json()).result).toMatchObject({ isError: true });
  });

  it("accepts a valid bearer token and rejects a wrong one", async () => {
    const server = makeIngress();
    ingress = server;
    const info = await server.start();

    const ok = await rawRequest(info.port, {
      Host: `127.0.0.1:${info.port}`,
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    });
    expect(ok.status).toBe(200);

    const wrong = await rawRequest(info.port, {
      Host: `127.0.0.1:${info.port}`,
      Authorization: "Bearer not-the-token",
      "Content-Type": "application/json",
    });
    expect(wrong.status).toBe(401);

    // A same-length but wrong token must also fail (constant-time compare path).
    const sameLength = "0".repeat(info.token.length);
    const wrongSameLength = await rawRequest(info.port, {
      Host: `127.0.0.1:${info.port}`,
      Authorization: `Bearer ${sameLength}`,
      "Content-Type": "application/json",
    });
    expect(wrongSameLength.status).toBe(401);
  });

  it("rejects a foreign DNS Host but allows loopback and IP-literal hosts", async () => {
    const server = makeIngress();
    ingress = server;
    const info = await server.start();

    const base = { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" };

    // DNS-rebinding: a real hostname is refused even with a valid token.
    const rebinding = await rawRequest(info.port, { ...base, Host: "evil.example.com" });
    expect(rebinding.status).toBe(403);

    // Loopback by name and by IP literal are accepted (WSL reaches the browser
    // ingress via the host-gateway IP literal, which must keep working).
    const loopbackName = await rawRequest(info.port, { ...base, Host: `localhost:${info.port}` });
    expect(loopbackName.status).toBe(200);

    const loopbackIp = await rawRequest(info.port, { ...base, Host: `127.0.0.1:${info.port}` });
    expect(loopbackIp.status).toBe(200);
  });

  it("resolves pooled identity from _meta on tools/call and enforces per-thread gates", async () => {
    const calls: string[] = [];
    const server = new StreamableHttpMcpIngress<{ threadId: string }>({
      listenerScope,
      bindHost: "127.0.0.1",
      serverId: "browser",
      resolvePooledIdentity: (meta, serverId) => {
        if (serverId !== "browser") return null;
        if (meta["ai.opencode/sessionID"] === "ses-allowed") {
          return { threadId: "thread-1", title: "First" };
        }
        if (meta["ai.opencode/sessionID"] === "ses-restricted") {
          return { threadId: "thread-2", disabledTools: ["noop"] };
        }
        return null;
      },
      serverInfo: { name: "test", version: "0.0.0" },
      instructions: "test",
      tools: [{ name: "noop", description: "noop", inputSchema: { type: "object" } }],
      isKnownToolName: (name) => name === "noop",
      buildContext: (identity) => (identity.threadId ? { threadId: identity.threadId } : null),
      dispatchTool: (_name, _args, ctx) => {
        calls.push(ctx.threadId);
        return Promise.resolve({ ok: true });
      },
      formatToolResult: () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    ingress = server;
    const info = await server.start();
    const headers = {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
    };

    const allowed = await fetch(`${info.url}/mcp?pooled=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "noop", arguments: {}, _meta: { "ai.opencode/sessionID": "ses-allowed" } },
      }),
    });
    expect((await allowed.json()).result.isError).toBeUndefined();
    expect(calls).toEqual(["thread-1"]);

    const denied = await fetch(`${info.url}/mcp?pooled=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "noop",
          arguments: {},
          _meta: { "ai.opencode/sessionID": "ses-restricted" },
        },
      }),
    });
    expect((await denied.json()).result).toMatchObject({ isError: true });

    const unresolved = await fetch(`${info.url}/mcp?pooled=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "noop", arguments: {}, _meta: { "ai.opencode/sessionID": "unknown" } },
      }),
    });
    expect((await unresolved.json()).result).toMatchObject({ isError: true });
    expect(calls).toEqual(["thread-1"]);
  });

  it("uses only the host-resolved proof for pooled calls", async () => {
    const observed: Array<string | undefined> = [];
    const server = new StreamableHttpMcpIngress<{ proof: string | undefined }>({
      listenerScope,
      bindHost: "127.0.0.1",
      serverId: "app-controls",
      resolvePooledIdentity: (meta) =>
        meta.session === "proved"
          ? { threadId: "thread", deviceProof: "host-proof" }
          : { threadId: "thread" },
      serverInfo: { name: "test", version: "0" },
      instructions: "test",
      tools: [{ name: "noop", description: "noop", inputSchema: { type: "object" } }],
      isKnownToolName: (name) => name === "noop",
      buildContext: (identity) => ({ proof: identity.deviceProof }),
      dispatchTool: async (_name, _args, ctx) => {
        observed.push(ctx.proof);
        return {};
      },
      formatToolResult: () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    ingress = server;
    const info = await server.start();
    for (const session of ["unproved", "proved"]) {
      const response = await fetch(`${info.url}/mcp?pooled=1&deviceProof=forged`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "noop", arguments: {}, _meta: { session, deviceProof: "forged" } },
        }),
      });
      expect((await response.json()).result.isError).toBeUndefined();
    }
    expect(observed).toEqual([undefined, "host-proof"]);
  });
});
