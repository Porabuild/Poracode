import { ManagedListener, type ShellListenerControl } from "@/shared/host/remote/managedListener";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { decodeThreadIdentity, type McpThreadIdentity } from "@/shared/browserMcpThread";
import { readBoundedNodeRequestBody, writeJsonResponse } from "@/shared/http";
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

import type { PooledMcpIdentityResolver } from "@/shared/host/browser/types";
export type { PooledMcpIdentityResolver };

export interface StreamableHttpMcpIngressOptions<TContext> {
  /**
   * Network interface to bind. Defaults to `0.0.0.0` so WSL agents can reach the
   * host-side endpoint via the gateway IP. Consumers whose surface must never be
   * reachable off the host (e.g. computer-use input control) should pass
   * `"127.0.0.1"` to bind loopback only.
   */
  bindHost?: string;
  listenerScope: ShellListenerControl;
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
  onSessionReleased?(threadId: string): void;
  serverInfo: { name: string; version: string };
  tools: readonly StreamableHttpMcpToolSpec[];
}

const MAX_BODY = 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";

interface SessionGrant {
  identity: McpThreadIdentity;
  abort: AbortController;
  response: ServerResponse;
}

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
  private readonly listener: ManagedListener;
  private readonly connections: HttpServerConnections;
  private readonly work = new AsyncWorkTracker();
  private info: StreamableHttpMcpIngressInfo | null = null;
  private starting: Promise<StreamableHttpMcpIngressInfo> | undefined;
  private closing: Promise<void> | undefined;
  private stopping = false;
  private resolvePooledIdentity: PooledMcpIdentityResolver | undefined;
  private readonly publishedTools: readonly StreamableHttpMcpToolSpec[];
  private readonly grants = new Map<string, SessionGrant>();
  private permissions = new AbortController();
  private disabled = false;
  private disabledTools: readonly string[] = [];

  setToolRestrictions(disabled: boolean, tools: readonly string[]): void {
    const normalize = this.options.normalizeToolName ?? ((name: string) => name);
    const next = [...new Set(tools.map(normalize))];
    if ((!this.disabled && disabled) || next.some((tool) => !this.disabledTools.includes(tool))) {
      this.cancelRequests();
    }
    this.disabled = disabled;
    this.disabledTools = next;
  }

  cancelRequests(): void {
    this.permissions.abort();
    this.permissions = new AbortController();
  }

  constructor(private readonly options: StreamableHttpMcpIngressOptions<TContext>) {
    this.listener = new ManagedListener(options.listenerScope, { kind: "mcp" });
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

  private async listen(): Promise<StreamableHttpMcpIngressInfo> {
    const host = this.options.bindHost ?? "0.0.0.0";
    // Browser and app-controls support WSL gateway access. Both require
    // their per-launch bearer token even on loopback.
    const port = await this.listener.bind({
      server: this.server,
      stopping: this.stopping,
      tls: null,
      options: { host, port: 0, plaintextLanAcknowledged: host === "0.0.0.0" },
    });
    if (this.stopping) throw new Error("MCP ingress is shutting down.");
    this.info = { url: "http://127.0.0.1:" + port, token: this.listener.credential(), port };
    return this.info;
  }

  getInfo(): StreamableHttpMcpIngressInfo | null {
    return this.stopping ? null : this.info;
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    for (const [token, grant] of this.grants) {
      this.releaseGrant(token, grant);
      grant.response.destroy();
    }
    this.closing = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined);
      // Preserve prompt transport cancellation, but retain ownership of every
      // admitted tool continuation until it has actually settled.
      await Promise.all([this.listener.close(), this.connections.close(0)]);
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

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!req.url) {
        this.sendJson(res, 404, { error: "not found" });
        return;
      }
      // Bound the fields on the private control pipe independently of HTTP
      // payload limits. Never truncate a credential to a matching prefix.
      const header = (value: unknown, limit: number) =>
        typeof value === "string" && value.length <= limit ? value : "";
      const path = new URL(req.url, "http://x").pathname;
      const supportsGrants =
        this.options.serverId === "browser" || this.options.serverId === "chrome";
      const scope = req.headers["x-poracode-session-scope"];
      const authorization = req.headers.authorization;
      const bearer =
        typeof authorization === "string"
          ? /^Bearer ([0-9a-f]{64})$/.exec(authorization)?.[1]
          : undefined;
      const grant = supportsGrants && bearer ? this.grants.get(bearer) : undefined;
      const loopback =
        req.socket.remoteAddress === "127.0.0.1" ||
        req.socket.remoteAddress === "::1" ||
        req.socket.remoteAddress === "::ffff:127.0.0.1";
      const duplicateAuth =
        req.rawHeaders.filter(
          (name, index) => index % 2 === 0 && name.toLowerCase() === "authorization",
        ).length > 1;
      if (
        duplicateAuth ||
        (grant &&
          (!loopback || scope !== undefined || req.headers["x-poracode-token"] !== undefined)) ||
        (scope !== undefined &&
          (!supportsGrants ||
            !loopback ||
            scope !== "1" ||
            req.method !== "POST" ||
            path !== "/mcp"))
      ) {
        this.sendJson(res, 403, { error: "Invalid MCP session scope." });
        return;
      }
      const decision = await this.listener.admit<{
        status: number;
        error?: string;
        allow?: string;
        cors?: string;
      }>("mcp", {
        method: req.method,
        path: header(path, 16),
        host: header(req.headers.host, 256),
        origin: header(req.headers.origin, 512),
        authorization: grant ? `Bearer ${this.listener.credential()}` : header(authorization, 512),
        token: header(req.headers["x-poracode-token"], 128),
      });
      if (this.stopping || res.destroyed) return;
      if (decision.status === 204) {
        if (decision.cors) {
          res.setHeader("Access-Control-Allow-Origin", decision.cors);
          res.setHeader(
            "Access-Control-Allow-Headers",
            "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id",
          );
          res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
        }
        res.writeHead(204).end();
      } else if (decision.status === 405 && decision.allow === "POST") {
        res.writeHead(405, { Allow: "POST" }).end();
      } else if (decision.status === 200) {
        if (this.disabled) {
          this.sendJson(res, 403, { error: "MCP server disabled by Poracode." });
          return;
        }
        if (scope !== undefined) await this.registerGrant(req, res);
        else if (grant) {
          if (grant.abort.signal.aborted) {
            this.sendJson(res, 403, { error: "MCP session grant unavailable." });
            return;
          }
          const closeRequest = () => res.destroy();
          grant.abort.signal.addEventListener("abort", closeRequest, { once: true });
          try {
            await this.handleMcp(req, res, grant);
          } finally {
            grant.abort.signal.removeEventListener("abort", closeRequest);
          }
        } else await this.handleMcp(req, res);
      } else {
        this.sendJson(res, decision.status, { error: decision.error });
      }
    } catch (err) {
      this.sendJson(res, 500, { error: (err as Error).message ?? "internal" });
    }
  }

  private async registerGrant(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(await this.readBody(req));
    } catch {
      this.sendJson(res, 400, { error: "Invalid MCP session grant." });
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      this.sendJson(res, 400, { error: "Invalid MCP session grant." });
      return;
    }
    const { token, threadId, title, disabledTools } = value as Record<string, unknown>;
    if (
      typeof token !== "string" ||
      !/^[0-9a-f]{64}$/.test(token) ||
      token === this.listener.credential() ||
      typeof threadId !== "string" ||
      !threadId ||
      (title !== undefined && typeof title !== "string") ||
      !Array.isArray(disabledTools) ||
      !disabledTools.every((tool): tool is string => typeof tool === "string")
    ) {
      this.sendJson(res, 400, { error: "Invalid MCP session grant." });
      return;
    }
    if (
      this.stopping ||
      this.disabled ||
      res.destroyed ||
      this.grants.has(token) ||
      this.grants.size >= 1024
    ) {
      this.sendJson(res, 409, { error: "MCP session grant unavailable." });
      return;
    }
    const grant: SessionGrant = {
      identity: Object.freeze({
        threadId,
        ...(title !== undefined ? { title } : {}),
        disabledTools: Object.freeze([...disabledTools]),
      }),
      abort: new AbortController(),
      response: res,
    };
    this.grants.set(token, grant);
    res.once("close", () => this.releaseGrant(token, grant));
    res.writeHead(200, { "X-Poracode-Session-Grant": "1", "Cache-Control": "no-store" });
    res.flushHeaders();
  }

  private releaseGrant(token: string, grant: SessionGrant): void {
    if (this.grants.get(token) !== grant) return;
    this.grants.delete(token);
    grant.abort.abort();
    const threadId = grant.identity.threadId;
    if (!threadId) return;
    for (const other of this.grants.values()) {
      if (other.identity.threadId === threadId) return;
    }
    this.options.onSessionReleased?.(threadId);
  }

  private async handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    grant?: SessionGrant,
  ): Promise<void> {
    const identity = grant?.identity ?? decodeThreadIdentity(req.url);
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
    if (grant?.abort.signal.aborted) {
      this.sendJson(res, 403, { error: "MCP session grant unavailable." });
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
    const signal = AbortSignal.any([
      requestAbort.signal,
      this.permissions.signal,
      ...(grant ? [grant.abort.signal] : []),
    ]);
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
          if (signal.aborted) break;
          const reply = await this.handleSingle(message, identity, signal);
          if (reply) out.push(reply);
        }
        this.sendJson(res, 200, out);
        return;
      }
      const reply = await this.handleSingle(body, identity, signal);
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
    if (this.disabled) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "MCP server disabled by Poracode." },
      };
    }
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
        const disabled = new Set([
          ...(identity.disabledTools ?? []).map(normalize),
          ...this.disabledTools,
        ]);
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
        if (this.stopping || signal.aborted) throw new Error("MCP request cancelled.");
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
        const disabledTools = [...(effectiveIdentity.disabledTools ?? []), ...this.disabledTools];
        effectiveIdentity = { ...effectiveIdentity, disabledTools };
        if (disabledTools.some((disabled) => normalize(disabled) === name)) {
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
        if (this.stopping || signal.aborted) throw new Error("MCP request cancelled.");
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
