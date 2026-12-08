import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { decodeThreadIdentity, type McpThreadIdentity } from "@/shared/browserMcpThread";
import { isLocalhostOrigin, readBoundedNodeRequestBody, writeJsonResponse } from "@/shared/http";
import { AsyncWorkTracker } from "@/shared/asyncWorkTracker";
import { HttpServerConnections } from "@/shared/httpServerConnections";
import type { McpToolAnnotations } from "@/shared/contracts/mcpServer";
import { publishToolInputSchema } from "./publishToolInputSchema";

export interface StreamableHttpMcpIngressInfo {
  url: string;
  token: string;
  port: number;
}

export interface StreamableHttpMcpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface StreamableHttpMcpContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface StreamableHttpMcpToolResult {
  content: StreamableHttpMcpContent[];
  isError?: boolean;
}

export type PooledMcpIdentityResolver = (
  metadata: Readonly<Record<string, unknown>>,
  serverId: string,
) => Promise<McpThreadIdentity | null> | McpThreadIdentity | null;

export interface StreamableHttpMcpIngressOptions<TContext> {
  /**
   * Network interface to bind. Defaults to `0.0.0.0` so WSL agents can reach the
   * host-side endpoint via the gateway IP. Consumers whose surface must never be
   * reachable off the host (e.g. computer-use input control) should pass
   * `"127.0.0.1"` to bind loopback only.
   */
  bindHost?: string;
  serverId?: string;
  resolvePooledIdentity?: PooledMcpIdentityResolver;
  contextUnavailableMessage?: string;
  dispatchTool(name: string, args: Record<string, unknown>, ctx: TContext): Promise<unknown>;
  formatToolResult(name: string, result: unknown): StreamableHttpMcpToolResult;
  /**
   * Build the per-request tool context. Receives the thread identity decoded
   * from the endpoint URL query (`?thread=&title=`) so each thread can be
   * scoped/named; consumers that don't need it may ignore the argument.
   */
  buildContext(identity: McpThreadIdentity, signal: AbortSignal): TContext | null;
  instructions: string;
  isKnownToolName(name: string): boolean;
  /** Canonicalize aliases when applying per-tool restrictions and dispatching. */
  normalizeToolName?(name: string): string;
  onBeforeToolCall?(name: string, ctx: TContext): void;
  serverInfo: { name: string; version: string };
  tools: readonly StreamableHttpMcpToolSpec[];
}

const MAX_BODY = 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: unknown;
}

interface JsonRpcResponseOk {
  jsonrpc: "2.0";
  id: number | string | null;
  result: unknown;
}

interface JsonRpcResponseErr {
  jsonrpc: "2.0";
  id: number | string | null;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse = JsonRpcResponseOk | JsonRpcResponseErr;

export class StreamableHttpMcpIngress<TContext> {
  private readonly server: Server;
  private readonly connections: HttpServerConnections;
  private readonly work = new AsyncWorkTracker();
  private token = randomBytes(32).toString("hex");
  private info: StreamableHttpMcpIngressInfo | null = null;
  private starting: Promise<StreamableHttpMcpIngressInfo> | undefined;
  private closing: Promise<void> | undefined;
  private stopping = false;
  private resolvePooledIdentity: PooledMcpIdentityResolver | undefined;
  private readonly publishedTools: readonly StreamableHttpMcpToolSpec[];

  constructor(private readonly options: StreamableHttpMcpIngressOptions<TContext>) {
    this.resolvePooledIdentity = options.resolvePooledIdentity;
    this.publishedTools = options.tools.map((tool) => ({
      ...tool,
      inputSchema: publishToolInputSchema(tool.inputSchema),
    }));
    this.server = createServer((req, res) => {
      if (this.stopping) {
        this.sendJson(res, 503, { error: "MCP ingress is shutting down." });
        return;
      }
      void this.work.run(() => this.handle(req, res)).catch(() => res.destroy());
    });
    this.connections = new HttpServerConnections(this.server);
  }

  setResolvePooledIdentity(resolver: PooledMcpIdentityResolver | undefined): void {
    this.resolvePooledIdentity = resolver;
  }

  start(): Promise<StreamableHttpMcpIngressInfo> {
    if (this.stopping) return Promise.reject(new Error("MCP ingress is shutting down."));
    if (this.starting) return this.starting;
    const starting = this.listen();
    this.starting = starting;
    void starting.catch(() => {
      if (!this.stopping && this.starting === starting) this.starting = undefined;
    });
    return starting;
  }

  private listen(): Promise<StreamableHttpMcpIngressInfo> {
    const bindHost = this.options.bindHost ?? "0.0.0.0";
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.server.off("error", onError);
        this.server.off("listening", onListening);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onListening = () => {
        cleanup();
        if (this.stopping) {
          reject(new Error("MCP ingress is shutting down."));
          return;
        }
        const addr = this.server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        this.info = { url: `http://127.0.0.1:${port}`, token: this.token, port };
        resolve(this.info);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      // Access is guarded by a 256-bit bearer token regenerated per app launch;
      // the URL is only ever passed to immediate child processes via env vars.
      try {
        this.server.listen(0, bindHost);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  getInfo(): StreamableHttpMcpIngressInfo | null {
    return this.stopping ? null : this.info;
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.closing = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined);
      // Preserve prompt transport cancellation, but retain ownership of every
      // admitted tool continuation until it has actually settled.
      await this.connections.close(0);
      await this.work.drain();
      this.info = null;
    });
    return this.closing;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const body = await readBoundedNodeRequestBody(req, MAX_BODY, () => new Error("body too large"));
    return body.toString("utf8");
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.destroyed || res.writableEnded) return;
    writeJsonResponse(res, status, body, { cacheControl: "no-store" });
  }

  private checkAuth(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith("Bearer ") && this.tokenMatches(auth.slice(7).trim())) {
      return true;
    }
    const xToken = req.headers["x-poracode-token"];
    return typeof xToken === "string" && this.tokenMatches(xToken);
  }

  /**
   * Constant-time bearer-token comparison. A plain `===` short-circuits on the
   * first mismatching byte, leaking token bytes through response timing; compare
   * over the full length instead. `timingSafeEqual` throws on length mismatch,
   * so gate on length first (the length itself is not secret — the token is a
   * fixed 64-hex-char string).
   */
  private tokenMatches(candidate: string): boolean {
    const expected = Buffer.from(this.token);
    const actual = Buffer.from(candidate);
    if (actual.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(actual, expected);
  }

  /**
   * DNS-rebinding defense-in-depth: reject requests whose `Host` header is a
   * real DNS name rather than a loopback name or a raw IP literal. A rebinding
   * attack points an attacker-controlled hostname at the loopback address, so
   * the forged request carries that hostname in `Host`. Loopback (`localhost`)
   * and IP literals are safe: the browser ingress binds `0.0.0.0` and WSL
   * agents reach it via the host-gateway IP (an IP literal), so this stays
   * compatible with every legitimate caller. The port, when present, must match
   * the bound port.
   */
  private isAllowedHost(req: IncomingMessage): boolean {
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string" || hostHeader.length === 0) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(`http://${hostHeader}`);
    } catch {
      return false;
    }
    const boundPort = this.info?.port;
    if (boundPort !== undefined && parsed.port !== "" && Number(parsed.port) !== boundPort) {
      return false;
    }
    let hostname = parsed.hostname;
    if (hostname.startsWith("[") && hostname.endsWith("]")) {
      hostname = hostname.slice(1, -1);
    }
    if (hostname === "localhost") {
      return true;
    }
    return isIP(hostname) !== 0;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!req.url) {
        this.sendJson(res, 404, { error: "not found" });
        return;
      }
      if (!this.isAllowedHost(req)) {
        this.sendJson(res, 403, { error: "forbidden host" });
        return;
      }
      const path = new URL(req.url, "http://x").pathname;

      // CORS preflight — restrict to localhost origins so remote web pages
      // cannot issue cross-origin requests to the MCP ingress.
      if (req.method === "OPTIONS") {
        const origin = req.headers.origin;
        if (typeof origin === "string" && isLocalhostOrigin(origin)) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader(
            "Access-Control-Allow-Headers",
            "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id",
          );
          res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
        }
        res.statusCode = 204;
        res.end();
        return;
      }

      if (!this.checkAuth(req)) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (path === "/mcp" || path === "/mcp/") {
        if (req.method === "GET") {
          // MCP Streamable HTTP allows GET to open an SSE stream. We don't
          // push server-initiated events; return 405 with Allow header.
          res.statusCode = 405;
          res.setHeader("Allow", "POST");
          res.end();
          return;
        }
        if (req.method !== "POST") {
          this.sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        await this.handleMcp(req, res);
        return;
      }

      this.sendJson(res, 404, { error: "not found" });
    } catch (err) {
      this.sendJson(res, 500, { error: (err as Error).message ?? "internal" });
    }
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const identity = decodeThreadIdentity(req.url);
    const raw = await this.readBody(req);
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    // Mcp-Session-Id: stateless server, but echo a session id so clients
    // that key off of it have one.
    let sessionId = req.headers["mcp-session-id"];
    if (Array.isArray(sessionId)) sessionId = sessionId[0];
    if (typeof sessionId !== "string" || !sessionId) {
      sessionId = randomUUID();
    }
    res.setHeader("Mcp-Session-Id", sessionId);

    const requestAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) requestAbort.abort();
    };
    res.once("close", onClose);
    if (res.destroyed) requestAbort.abort();
    try {
      // Streamable HTTP allows a single response or a batch. Match the input.
      if (Array.isArray(body)) {
        const out: JsonRpcResponse[] = [];
        for (const message of body) {
          const reply = await this.handleSingle(message, identity, requestAbort.signal);
          if (reply) out.push(reply);
        }
        this.sendJson(res, 200, out);
        return;
      }
      const reply = await this.handleSingle(body, identity, requestAbort.signal);
      if (!reply) {
        // notification — no response
        res.statusCode = 202;
        res.end();
        return;
      }
      this.sendJson(res, 200, reply);
    } finally {
      res.off("close", onClose);
    }
  }

  private async handleSingle(
    message: unknown,
    identity: McpThreadIdentity,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse | null> {
    if (!isJsonRpcRequest(message)) return null;
    const { id = null, method, params } = message;
    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: this.options.serverInfo,
            instructions: this.options.instructions,
          },
        };
      }
      if (method === "notifications/initialized" || method === "initialized") {
        return null;
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        const normalize = this.options.normalizeToolName ?? ((name: string) => name);
        const disabled = new Set((identity.disabledTools ?? []).map(normalize));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: this.publishedTools.filter((tool) => !disabled.has(normalize(tool.name))),
          },
        };
      }
      if (method === "tools/call") {
        // A partially read body or later batch entry has not admitted a tool
        // yet. Shutdown must not let it start another operation.
        if (this.stopping) throw new Error("MCP ingress is shutting down.");
        const p = (params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        const normalize = this.options.normalizeToolName ?? ((name: string) => name);
        const name = normalize(String(p.name ?? ""));
        const args = (p.arguments ?? {}) as Record<string, unknown>;
        let effectiveIdentity = identity;
        if (identity.pooled) {
          const rawMeta = (p as { _meta?: unknown })._meta;
          const metadata =
            rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
              ? (rawMeta as Readonly<Record<string, unknown>>)
              : {};
          const serverId = this.options.serverId ?? this.options.serverInfo.name;
          const resolved = await this.resolvePooledIdentity?.(metadata, serverId);
          if (!resolved?.threadId) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "Pooled MCP session could not be resolved." }],
              },
            };
          }
          // Pooled identity comes from the live provider session, never from
          // a proof supplied on the request URL. This protects the host's
          // confused-deputy boundary; it is not same-user process isolation.
          const pooledIdentity = { ...identity };
          delete pooledIdentity.deviceProof;
          effectiveIdentity = {
            ...pooledIdentity,
            ...resolved,
            disabledTools: resolved.disabledTools ?? identity.disabledTools,
          };
        }
        if (effectiveIdentity.disabledTools?.some((disabled) => normalize(disabled) === name)) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Tool disabled by Poracode: ${name}` }],
            },
          };
        }
        if (!this.options.isKnownToolName(name)) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Unknown tool: ${name}` }],
            },
          };
        }
        const ctx = this.options.buildContext(effectiveIdentity, signal);
        if (!ctx) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                { type: "text", text: this.options.contextUnavailableMessage ?? "not ready" },
              ],
            },
          };
        }
        this.options.onBeforeToolCall?.(name, ctx);
        if (this.stopping) throw new Error("MCP ingress is shutting down.");
        let raw: unknown;
        try {
          raw = await this.options.dispatchTool(name, args, ctx);
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: (err as Error).message ?? String(err) }],
            },
          };
        }
        const result = this.options.formatToolResult(name, raw);
        return { jsonrpc: "2.0", id, result };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: (err as Error).message ?? "internal" },
      };
    }
  }
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}
