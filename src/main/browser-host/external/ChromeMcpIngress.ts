import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type { AgentVisionService } from "@/main/hostServices/AgentVisionService";
import { captureScreenshotPng } from "../cdp/tools";
import {
  StreamableHttpMcpIngress,
  type PooledMcpIdentityResolver,
  type StreamableHttpMcpIngressInfo,
} from "@/main/hostServices/StreamableHttpMcpIngress";
import type { ShellListenerControl } from "@/shared/host/remote/managedListener";
import {
  ADVERTISED_CHROME_TOOLS,
  CHROME_MCP_INSTRUCTIONS,
  CHROME_TOOLS,
  dispatchChromeTool,
  normalizeChromeToolName,
  formatChromeToolResult,
  type ChromeToolContext,
} from "./chromeTools";
import type { ExternalChromeConnection } from "./ExternalChromeConnection";

export type ChromeMcpIngressInfo = StreamableHttpMcpIngressInfo;

/**
 * Streamable-HTTP MCP endpoint for controlling the user's external Chrome.
 * The protocol, authentication, request bounds, and Host validation live in
 * the shared ingress; this wrapper owns only Chrome-specific context and tools.
 */
export class ChromeMcpIngress {
  private vision: AgentVisionService | undefined;
  private allowEval = false;
  private allowDataAccess = false;
  private readonly activeSessions = new Set<string>();
  private getConnection: (() => ExternalChromeConnection | null) | null = null;
  private closing: Promise<void> | undefined;
  private readonly ingress: StreamableHttpMcpIngress<ChromeToolContext>;
  constructor(listenerScope: ShellListenerControl) {
    this.ingress = new StreamableHttpMcpIngress<ChromeToolContext>({
      listenerScope,
      // Chrome MCP is intentionally unavailable to WSL agents, so exposing this
      // control surface beyond loopback is unnecessary.
      bindHost: "127.0.0.1",
      serverId: "chrome",
      serverInfo: { name: "chrome", version: "1.0.0" },
      instructions: CHROME_MCP_INSTRUCTIONS,
      tools: ADVERTISED_CHROME_TOOLS,
      normalizeToolName: normalizeChromeToolName,
      isKnownToolName: (name) => CHROME_TOOLS.some((tool) => tool.name === name),
      buildContext: (identity, signal) => this.buildContext(identity, signal),
      onSessionReleased: (threadId) => {
        this.activeSessions.delete(threadId);
      },
      dispatchTool: (name, args, ctx) => this.dispatchWithVision(name, args, ctx),
      formatToolResult: (_name, result) => formatChromeToolResult(result),
    });
  }

  setConnectionAccessor(getter: () => ExternalChromeConnection | null): void {
    this.getConnection = getter;
  }

  setAgentVision(vision: AgentVisionService): void {
    this.vision = vision;
  }

  setResolvePooledIdentity(resolver: PooledMcpIdentityResolver | undefined): void {
    this.ingress.setResolvePooledIdentity(resolver);
  }

  private async dispatchWithVision(
    name: string,
    args: Record<string, unknown>,
    ctx: ChromeToolContext,
  ): Promise<unknown> {
    if (!this.vision || !ctx.threadId || ["api", "status", "list_tabs"].includes(name))
      return dispatchChromeTool(name, args, ctx);
    if (name === "disable") {
      this.vision?.stop(ctx.threadId);
      return dispatchChromeTool(name, args, ctx);
    }
    const originalTarget = ctx.connection?.status();
    const connection = ctx.connection;
    const isConnectionForThread = (): boolean =>
      typeof connection?.isAttachedFor !== "function" || connection.isAttachedFor(ctx.threadId);
    const isSwitchingTab =
      name === "open" || name === "attach" || (name === "enable" && typeof args.tabId === "number");
    const initialTarget =
      !isSwitchingTab && originalTarget?.attachedTabId != null && isConnectionForThread()
        ? originalTarget
        : undefined;
    let tabId = initialTarget?.attachedTabId ?? null;
    // The agent's own screenshot hides the cursor for a moment. Keep the last
    // frame through it rather than showing one without the cursor.
    let cursorHidden = name === "screenshot";
    const capture = async () => {
      if (
        cursorHidden ||
        ctx.signal?.aborted ||
        !connection ||
        tabId == null ||
        !isConnectionForThread() ||
        connection.status().attachedTabId !== tabId
      ) {
        return null;
      }
      const bytes = await captureScreenshotPng(connection.cdpSession(tabId), {
        format: "jpeg",
        quality: 60,
      });
      if (ctx.signal?.aborted) return null;
      return { image: `data:image/jpeg;base64,${bytes.toString("base64")}` };
    };
    const activity = this.vision.begin(ctx.threadId, "chrome", name, {
      ...(!isSwitchingTab
        ? {
            capture,
            ...(initialTarget?.attachedUrl ? { target: initialTarget.attachedUrl } : {}),
          }
        : {}),
    });
    try {
      const result = await dispatchChromeTool(name, args, ctx);
      cursorHidden = false;
      const returned =
        result && typeof result === "object"
          ? (result as {
              opened?: { tabId: number; url: string };
              attached?: { tabId: number; url: string };
              status?: { attachedTabId?: number | null; attachedUrl?: string };
              url?: string;
            })
          : undefined;
      const returnedTab = returned?.opened ?? returned?.attached;
      const currentTarget =
        (isSwitchingTab || tabId == null) && returnedTab == null && isConnectionForThread()
          ? (connection?.status() ?? returned?.status)
          : undefined;
      tabId = returnedTab?.tabId ?? currentTarget?.attachedTabId ?? tabId;
      const target =
        returnedTab?.url ??
        returned?.url ??
        currentTarget?.attachedUrl ??
        initialTarget?.attachedUrl;
      activity?.finish({
        failed: Boolean(result && typeof result === "object" && "error" in result),
        ...(target ? { target } : {}),
        capture,
      });
      return result;
    } catch (error) {
      cursorHidden = false;
      activity?.finish({ failed: true });
      throw error;
    }
  }

  setToolRestrictions(disabled: boolean, tools: readonly string[]): void {
    this.ingress.setToolRestrictions(disabled, tools);
  }

  setAllowEval(allow: boolean): void {
    if (this.allowEval && !allow) this.ingress.cancelRequests();
    this.allowEval = allow;
  }

  setAllowDataAccess(allow: boolean): void {
    if (this.allowDataAccess && !allow) this.ingress.cancelRequests();
    this.allowDataAccess = allow;
  }

  start(): Promise<ChromeMcpIngressInfo> {
    return this.ingress.start();
  }

  getInfo(): ChromeMcpIngressInfo | null {
    return this.ingress.getInfo();
  }

  dispose(): Promise<void> {
    this.closing ??= this.ingress.dispose().then(() => {
      // An admitted enable/disable may update presence after awaiting Chrome.
      // Clear only after every such continuation has finished.
      this.activeSessions.clear();
    });
    return this.closing;
  }

  private buildContext(identity: McpThreadIdentity, signal: AbortSignal): ChromeToolContext {
    const sessionId = identity.threadId ?? "unscoped";
    return {
      signal,
      connection: this.getConnection?.() ?? null,
      disabledTools: (identity.disabledTools ?? []).map(normalizeChromeToolName),
      allowEval: this.allowEval,
      allowDataAccess: this.allowDataAccess,
      setSessionActive: (active) => {
        if (signal.aborted) return false;
        if (active) this.activeSessions.add(sessionId);
        else this.activeSessions.delete(sessionId);
        return this.activeSessions.size === 0;
      },
      isSessionActive: () => this.activeSessions.has(sessionId),
      isAnySessionActive: () => this.activeSessions.size > 0,
      ...(identity.threadId ? { threadId: identity.threadId } : {}),
      ...(identity.title ? { threadTitle: identity.title } : {}),
    };
  }
}
