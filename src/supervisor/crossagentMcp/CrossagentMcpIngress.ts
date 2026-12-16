import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { NativeHttpListener } from "@/supervisor/native/nativeHttpListener";
import pluginManifest from "../../../resources/plugins/subagent-delegation/plugin.json";
import type { CrossagentMcpHttpConfig } from "@/supervisor/agents/crossagentMcp";
import type { CrossagentRoutingOverride } from "@/shared/settings";
import type { ThreadCrewBinding } from "@/shared/crew";
import type { SubagentRunManager } from "./SubagentRunManager";
import { crewMcpBriefText, crewToolDescriptionNote } from "./crewBrief";
import { buildSubagentInstructions, dispatchTool, isKnownToolName, TOOLS } from "./toolRegistry";
import { errorResult, waitTimeoutDescription, workflowTimeoutDescription } from "./toolResult";
import { keepJsonResponseAlive } from "./jsonResponseKeepalive";
import { MAX_WAIT_TIMEOUT_MS } from "./waitTiming";
import type { ExplicitSpawnAgentSelection, SpawnableAgent, ToolSpec } from "./types";
import type { WorkflowDagValidationStage } from "./SubagentWorkflowManager";

export interface RegisterCrossagentThreadOptions {
  readonly maxWaitTimeoutMs?: number | undefined;
}

export interface CrossagentMcpIngressInfo {
  url: string;
  port: number;
}

export interface CrossagentMcpIngressDeps {
  runManager: SubagentRunManager;
  /** Catalog of installed + authenticated agents the caller may spawn. */
  getSpawnableAgents: (tags?: readonly string[]) => Promise<SpawnableAgent[]>;
  getThreadCrew?: (threadId: string) => ThreadCrewBinding | undefined;
  /** Resolve a trusted provider-native session id to its live Poracode parent. */
  resolveProviderSessionThreadId?: (sessionId: string) => string | undefined;
  /** Parse provider-owned MCP metadata and verify its live session owner. */
  resolveProviderMcpThreadId?: (metadata: Readonly<Record<string, unknown>>) => string | undefined;
  /** Optional user-provided routing guide appended to the MCP instructions (phase 3). */
  getRoutingGuide?: () => string | undefined;
  /** Report only caller-explicit selections; auto-ranked choices must not reinforce themselves. */
  recordExplicitSelections?: (selections: readonly ExplicitSpawnAgentSelection[]) => void;
  /** Read and mutate only user-explicit persistent task routing preferences. */
  listRoutingOverrides?: () => readonly CrossagentRoutingOverride[];
  setRoutingOverride?: (override: CrossagentRoutingOverride) => void | Promise<void>;
  removeRoutingOverride?: (tags: readonly string[]) => void | Promise<void>;
  validateWorkflowDag?: (stages: WorkflowDagValidationStage[]) => Promise<void>;
}

const MAX_BODY = 1024 * 1024;
// Conservative ceiling for the assembled MCP initialize instructions.
const MCP_INSTRUCTIONS_MAX_LENGTH = 4096;
// Metadata normalization is additive; instruction text keeps the same initialize shape.
const MCP_PROTOCOL_VERSION = "2025-03-26";
export const CROSSAGENT_PROVIDER_SESSION_ID_ARG = "__poracode_provider_session_id";
const TOOL_PERMISSION_ALIASES = new Map([
  ["run_workflow", "spawn_agent"],
  ["spawn_agents", "spawn_agent"],
  ["wait_for_agents", "wait_for_agent"],
  ["run_agent", "spawn_agent"],
]);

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

type CrossagentAuthContext = { mode: "thread"; threadId: string } | { mode: "provider-session" };

/**
 * Single in-process MCP server hosted in the supervisor. Speaks Streamable-HTTP
 * MCP at `POST /mcp` (JSON-RPC body, single JSON response). Unlike the browser
 * ingress, direct provider processes use a per-thread 256-bit bearer token, so
 * `tools/call` can resolve the caller's parent from the credential alone.
 * Pooled provider runtimes instead share one in-memory credential and attach a
 * trusted provider session id to each call. The ingress resolves that id back
 * to a registered live thread at call time, so concurrent sessions never rely
 * on shared mutable "active thread" state.
 *
 * Bind address: `127.0.0.1` everywhere except Windows, where we bind `0.0.0.0`
 * so an agent launched inside a WSL distro can reach this host ingress over the
 * WSL2 NAT gateway IP (a distro's loopback can't hit the host's `127.0.0.1`).
 * This mirrors `BrowserMcpIngress`'s posture. Tradeoff: on Windows the port is
 * reachable from any interface, so the 256-bit bearer credential is the
 * security boundary. Provider-session calls additionally require a trusted
 * session id that resolves to a registered live thread. We keep the tighter
 * loopback bind on macOS/Linux since WSL only exists on Windows.
 */
export class CrossagentMcpIngress {
  private listener: NativeHttpListener | null = null;
  private startPromise: Promise<CrossagentMcpIngressInfo> | null = null;
  private disposePromise: Promise<void> | null = null;
  private info: CrossagentMcpIngressInfo | null = null;
  private readonly tokenToThread = new Map<string, string>();
  private readonly threadToToken = new Map<string, string>();
  private readonly providerSessionToken = randomBytes(32).toString("hex");
  private readonly providerSessionThreads = new Set<string>();
  private readonly disabledToolsByThread = new Map<string, Set<string>>();
  private readonly maxWaitTimeoutMsByThread = new Map<string, number>();

  constructor(private readonly deps: CrossagentMcpIngressDeps) {}

  start(): Promise<CrossagentMcpIngressInfo> {
    if (this.info) return Promise.resolve(this.info);
    if (this.startPromise) return this.startPromise;
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    const listener = new NativeHttpListener(server);
    this.listener = listener;
    // See the class doc comment: 0.0.0.0 on Windows for WSL reach-through,
    // loopback elsewhere. Bearer-token auth is the security boundary.
    const bindHost = process.platform === "win32" ? "0.0.0.0" : "127.0.0.1";
    const starting = listener
      .listen(0, bindHost)
      .then((port) => {
        if (this.listener !== listener) throw new Error("Crossagents ingress is shutting down.");
        const info = { url: `http://127.0.0.1:${port}`, port };
        this.info = info;
        return info;
      })
      .catch(async (error: unknown) => {
        if (this.listener === listener) this.listener = null;
        await listener.close().catch(() => undefined);
        throw error;
      })
      .finally(() => {
        this.startPromise = null;
      });
    this.startPromise = starting;
    return starting;
  }

  getInfo(): CrossagentMcpIngressInfo | null {
    return this.info;
  }

  private setThreadMaxWaitTimeoutMs(threadId: string, maxWaitTimeoutMs: number | undefined): void {
    if (
      maxWaitTimeoutMs !== undefined &&
      Number.isFinite(maxWaitTimeoutMs) &&
      maxWaitTimeoutMs >= 0
    ) {
      this.maxWaitTimeoutMsByThread.set(threadId, Math.min(maxWaitTimeoutMs, MAX_WAIT_TIMEOUT_MS));
    } else {
      this.maxWaitTimeoutMsByThread.delete(threadId);
    }
  }

  /**
   * Register (or re-register) a parent thread. Mints a token on first call and
   * reuses it thereafter. Returns the ready-to-use MCP http config; returns
   * `undefined` before the server has bound a port.
   */
  registerThread(
    threadId: string,
    disabledTools: readonly string[] = [],
    options?: RegisterCrossagentThreadOptions,
  ): CrossagentMcpHttpConfig | undefined {
    if (!this.info) return undefined;
    let token = this.threadToToken.get(threadId);
    if (!token) {
      token = randomBytes(32).toString("hex");
      this.threadToToken.set(threadId, token);
      this.tokenToThread.set(token, threadId);
    }
    this.disabledToolsByThread.set(threadId, new Set(disabledTools));
    this.setThreadMaxWaitTimeoutMs(threadId, options?.maxWaitTimeoutMs);
    return {
      url: `${this.info.url.replace(/\/$/, "")}/mcp`,
      token,
      headers: { Authorization: `Bearer ${token}` },
      disabledTools: [...disabledTools],
    };
  }

  /**
   * Register a thread whose provider runtime shares one MCP connection.
   * Authentication proves the caller is the Poracode-launched provider
   * process; the trusted provider session id on each tools/call selects the
   * parent thread. The token is memory-only and shared by every such thread.
   */
  registerProviderSessionThread(
    threadId: string,
    disabledTools: readonly string[] = [],
    options?: RegisterCrossagentThreadOptions,
  ): CrossagentMcpHttpConfig | undefined {
    if (!this.info) return undefined;
    this.providerSessionThreads.add(threadId);
    this.disabledToolsByThread.set(threadId, new Set(disabledTools));
    this.setThreadMaxWaitTimeoutMs(threadId, options?.maxWaitTimeoutMs);
    return {
      url: `${this.info.url.replace(/\/$/, "")}/mcp`,
      token: this.providerSessionToken,
      headers: { Authorization: `Bearer ${this.providerSessionToken}` },
      disabledTools: [...disabledTools],
    };
  }

  unregisterThread(threadId: string): void {
    const token = this.threadToToken.get(threadId);
    if (token) this.tokenToThread.delete(token);
    this.threadToToken.delete(threadId);
    this.providerSessionThreads.delete(threadId);
    this.disabledToolsByThread.delete(threadId);
    this.maxWaitTimeoutMsByThread.delete(threadId);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.tokenToThread.clear();
    this.threadToToken.clear();
    this.providerSessionThreads.clear();
    this.disabledToolsByThread.clear();
    this.maxWaitTimeoutMsByThread.clear();
    const listener = this.listener;
    const starting = this.startPromise;
    this.listener = null;
    this.info = null;
    this.disposePromise = (async () => {
      await starting?.catch(() => undefined);
      await listener?.close();
    })();
    return this.disposePromise;
  }

  private resolveAuth(req: IncomingMessage): CrossagentAuthContext | null {
    const auth = req.headers.authorization;
    let token: string | undefined;
    if (auth && auth.startsWith("Bearer ")) {
      token = auth.slice(7).trim();
    } else {
      const xToken = req.headers["x-poracode-token"];
      if (typeof xToken === "string") token = xToken;
    }
    if (!token) return null;
    const threadId = this.tokenToThread.get(token);
    if (threadId) return { mode: "thread", threadId };
    if (token === this.providerSessionToken) return { mode: "provider-session" };
    return null;
  }

  private resolveProviderSessionThreadId(
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): string | undefined {
    const metadata = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : undefined;
    const sessionId = args[CROSSAGENT_PROVIDER_SESSION_ID_ARG] ?? metadata?.threadId;
    delete args[CROSSAGENT_PROVIDER_SESSION_ID_ARG];
    if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length === 0)) {
      return undefined;
    }
    const threadId =
      sessionId !== undefined
        ? this.deps.resolveProviderSessionThreadId?.(sessionId)
        : metadata && this.deps.resolveProviderMcpThreadId?.(metadata);
    if (!threadId || !this.providerSessionThreads.has(threadId)) return undefined;
    return threadId;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      let total = 0;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY) {
          req.destroy();
          reject(new Error("body too large"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
    }
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!req.url) {
        this.sendJson(res, 404, { error: "not found" });
        return;
      }
      const path = new URL(req.url, "http://x").pathname;

      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }

      const auth = this.resolveAuth(req);
      if (!auth) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (path === "/mcp" || path === "/mcp/") {
        if (req.method === "DELETE") {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("Allow", "POST, DELETE");
          res.end();
          return;
        }
        await this.handleMcp(req, res, auth);
        return;
      }

      this.sendJson(res, 404, { error: "not found" });
    } catch (err) {
      this.sendJson(res, 500, { error: (err as Error).message ?? "internal" });
    }
  }

  private async handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    auth: CrossagentAuthContext,
  ): Promise<void> {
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

    let sessionId = req.headers["mcp-session-id"];
    if (Array.isArray(sessionId)) sessionId = sessionId[0];
    if (typeof sessionId !== "string" || !sessionId) sessionId = randomUUID();
    res.setHeader("Mcp-Session-Id", sessionId);

    const messages = Array.isArray(body) ? body : [body];
    const stopKeepalive = messages.some(
      (message) =>
        isJsonRpcRequest(message) && message.method === "tools/call" && message.id !== undefined,
    )
      ? keepJsonResponseAlive(res)
      : undefined;
    try {
      if (Array.isArray(body)) {
        const replies = await Promise.all(body.map((message) => this.handleSingle(message, auth)));
        const out = replies.filter((reply): reply is JsonRpcResponse => reply !== null);
        this.sendJson(res, 200, out);
        return;
      }
      const reply = await this.handleSingle(body, auth);
      if (!reply) {
        res.statusCode = 202;
        res.end();
        return;
      }
      this.sendJson(res, 200, reply);
    } finally {
      stopKeepalive?.();
    }
  }

  private async handleSingle(
    message: unknown,
    auth: CrossagentAuthContext,
  ): Promise<JsonRpcResponse | null> {
    if (!isJsonRpcRequest(message)) return null;
    const { id = null, method, params } = message;
    try {
      if (method === "initialize") {
        const crew = auth.mode === "thread" ? this.deps.getThreadCrew?.(auth.threadId) : undefined;
        // Provider-session connections are shared, so their disabled set is not
        // applied in discovery; this matches tools/list below.
        const disabled =
          auth.mode === "thread" ? this.disabledToolsByThread.get(auth.threadId) : undefined;
        const crewInstructionsEnabled = !disabled?.has("crew_instructions");
        const base = buildSubagentInstructions(undefined, {
          crew: crew !== undefined,
          crewInstructions: crewInstructionsEnabled,
        });
        let crewInstructions = crew
          ? crewMcpBriefText(
              crew,
              MCP_INSTRUCTIONS_MAX_LENGTH - base.length - 2,
              crewInstructionsEnabled,
            )
          : "";
        let instructions = crewInstructions ? `${base}\n\n${crewInstructions}` : base;
        const guide = this.deps.getRoutingGuide?.()?.trim();
        if (guide) {
          const marker = "[Routing guide truncated.]";
          let available = MCP_INSTRUCTIONS_MAX_LENGTH - instructions.length - 2;
          if (guide.length <= available) {
            instructions += `\n\n${guide}`;
          } else {
            if (available < marker.length && crew) {
              // Reserve only the notice when the crew already fills the budget.
              crewInstructions = crewMcpBriefText(
                crew,
                MCP_INSTRUCTIONS_MAX_LENGTH - base.length - marker.length - 4,
                crewInstructionsEnabled,
              );
              instructions = crewInstructions ? `${base}\n\n${crewInstructions}` : base;
              available = MCP_INSTRUCTIONS_MAX_LENGTH - instructions.length - 2;
            }
            const prefixBudget = Math.max(0, available - marker.length - 1);
            let boundary =
              prefixBudget > 0
                ? Math.max(
                    guide.lastIndexOf("\n", prefixBudget - 1) + 1,
                    guide.lastIndexOf("\r", prefixBudget - 1) + 1,
                  )
                : 0;
            if (boundary === 0 && prefixBudget > 0) {
              // No line boundary: cut at the last space or tab so words, URLs
              // and abbreviations are never split mid-token.
              boundary = Math.max(
                0,
                guide.lastIndexOf(" ", prefixBudget - 1),
                guide.lastIndexOf("\t", prefixBudget - 1),
              );
            }
            const prefix = guide.slice(0, boundary).trimEnd();
            instructions += `\n\n${prefix ? `${prefix}\n` : ""}${marker}`;
          }
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "crossagents", version: pluginManifest.version },
            instructions,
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
        // A provider-session connection is shared by concurrent sessions, so
        // discovery cannot safely apply one thread's filter. OpenCode applies
        // per-session deny rules; tools/call below still enforces the resolved
        // thread's policy authoritatively.
        const disabled =
          auth.mode === "thread"
            ? (this.disabledToolsByThread.get(auth.threadId) ?? new Set<string>())
            : new Set<string>();
        const crew = auth.mode === "thread" ? this.deps.getThreadCrew?.(auth.threadId) : undefined;
        const crewNote = crew ? crewToolDescriptionNote(crew) : undefined;
        const maxWaitTimeoutMs =
          auth.mode === "thread" ? this.maxWaitTimeoutMsByThread.get(auth.threadId) : undefined;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.filter(
              (tool) =>
                !disabled.has(tool.name) &&
                !disabled.has(TOOL_PERMISSION_ALIASES.get(tool.name) ?? ""),
            ).map((tool) => {
              let next =
                crewNote && (tool.name === "spawn_agent" || tool.name === "run_workflow")
                  ? { ...tool, description: `${tool.description} ${crewNote}` }
                  : tool;
              if (maxWaitTimeoutMs !== undefined && maxWaitTimeoutMs < MAX_WAIT_TIMEOUT_MS) {
                next = withToolTimeoutCap(next, maxWaitTimeoutMs);
              }
              return next;
            }),
          },
        };
      }
      if (method === "tools/call") {
        const p = (params ?? {}) as {
          name?: string;
          arguments?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
        };
        const name = String(p.name ?? "");
        const rawArgs = p.arguments;
        const args =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
        const threadId =
          auth.mode === "thread"
            ? auth.threadId
            : this.resolveProviderSessionThreadId(args, p._meta);
        if (!threadId) {
          return {
            jsonrpc: "2.0",
            id,
            result: errorResult("Unable to route Crossagents call to a live parent thread."),
          };
        }
        const disabled = this.disabledToolsByThread.get(threadId);
        const permissionAlias = TOOL_PERMISSION_ALIASES.get(name);
        if (disabled?.has(name) || (permissionAlias && disabled?.has(permissionAlias))) {
          return { jsonrpc: "2.0", id, result: errorResult(`Tool disabled by Poracode: ${name}`) };
        }
        if (!isKnownToolName(name)) {
          return { jsonrpc: "2.0", id, result: errorResult(`Unknown tool: ${name}`) };
        }
        const maxWaitTimeoutMs = this.maxWaitTimeoutMsByThread.get(threadId);
        const result = await dispatchTool(name, args, {
          parentThreadId: threadId,
          runManager: this.deps.runManager,
          listSpawnableAgents: this.deps.getSpawnableAgents,
          ...(this.deps.getThreadCrew
            ? { getCrew: () => this.deps.getThreadCrew?.(threadId) }
            : {}),
          ...(maxWaitTimeoutMs !== undefined ? { maxWaitTimeoutMs } : {}),
          ...(this.deps.recordExplicitSelections
            ? { recordExplicitSelections: this.deps.recordExplicitSelections }
            : {}),
          ...(this.deps.listRoutingOverrides
            ? { listRoutingOverrides: this.deps.listRoutingOverrides }
            : {}),
          ...(this.deps.setRoutingOverride
            ? { setRoutingOverride: this.deps.setRoutingOverride }
            : {}),
          ...(this.deps.removeRoutingOverride
            ? { removeRoutingOverride: this.deps.removeRoutingOverride }
            : {}),
          ...(this.deps.validateWorkflowDag
            ? { validateWorkflowDag: this.deps.validateWorkflowDag }
            : {}),
        });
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

function withToolTimeoutCap(tool: ToolSpec, maxWaitTimeoutMs: number): ToolSpec {
  const properties = tool.inputSchema.properties as Record<string, unknown> | undefined;
  if (!properties || !("timeout_s" in properties)) return tool;
  const timeoutProp = properties.timeout_s;
  if (!timeoutProp || typeof timeoutProp !== "object" || Array.isArray(timeoutProp)) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...properties,
        timeout_s: {
          ...timeoutProp,
          description:
            tool.name === "run_workflow"
              ? workflowTimeoutDescription(maxWaitTimeoutMs)
              : waitTimeoutDescription(maxWaitTimeoutMs),
        },
      },
    },
  };
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}
