import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type { AgentVisionTarget } from "@/shared/host/browser/types";
import { runScreenshotTool } from "./mcp/tools/screenshot";
import { isCursorOverlayHidden } from "@/main/browser-host/cursorOverlay";
import { AGENT_VISION_MAX_SIZE, readAgentVisionFeed } from "./agentVisionFeed";
import type { BrowserPanelManager } from "./BrowserPanelManager";
import {
  StreamableHttpMcpIngress,
  type PooledMcpIdentityResolver,
  type StreamableHttpMcpIngressInfo,
} from "@/main/hostServices/StreamableHttpMcpIngress";
import {
  ADVERTISED_TOOLS,
  BROWSER_MCP_INSTRUCTIONS,
  dispatchTool,
  formatToolResult,
  isKnownToolName,
  normalizeToolName,
  type ToolContext,
} from "./mcp/toolRegistry";

export type BrowserMcpIngressInfo = StreamableHttpMcpIngressInfo;

/**
 * Single in-process MCP server. Speaks Streamable-HTTP MCP at `POST /mcp`
 * (JSON-RPC body, single JSON response). All five agent providers connect
 * here by URL — no per-thread Node child process. The transport is shared
 * with the computer-use ingress via {@link StreamableHttpMcpIngress}.
 */
export class BrowserMcpIngress {
  private vision: AgentVisionTarget | undefined;
  private allowEval = false;
  private allowDataAccess = false;
  private getManager: (() => BrowserPanelManager | null) | null = null;
  private readonly ingress: StreamableHttpMcpIngress<ToolContext>;
  constructor(listenerScope: import("@/shared/host/remote/managedListener").ShellListenerControl) {
    this.ingress = new StreamableHttpMcpIngress<ToolContext>({
      listenerScope,
      serverId: "browser",
      serverInfo: { name: "browser", version: "2.0.0" },
      instructions: BROWSER_MCP_INSTRUCTIONS,
      tools: ADVERTISED_TOOLS,
      isKnownToolName,
      normalizeToolName,
      // Agent tool calls no longer force the browser panel open — the tab's
      // <webview> stays alive off-screen (see BrowserHost "background" mode),
      // so the agent works headless without stealing the user's UI. Hence no
      // onBeforeToolCall reveal hook.
      buildContext: (identity, signal) => this.buildContext(identity, signal),
      onSessionReleased: (threadId) => {
        this.getManager?.()?.setAutomationSession(threadId, false);
      },
      contextUnavailableMessage: "browser panel not ready",
      dispatchTool: (name, args, ctx) => this.dispatchWithVision(name, args, ctx),
      formatToolResult,
    });
  }

  setManagerAccessor(getter: () => BrowserPanelManager | null): void {
    this.getManager = getter;
  }

  setAgentVision(vision: AgentVisionTarget): void {
    this.vision = vision;
  }

  setResolvePooledIdentity(resolver: PooledMcpIdentityResolver | undefined): void {
    this.ingress.setResolvePooledIdentity(resolver);
  }

  private async dispatchWithVision(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<unknown> {
    if (!this.vision || !ctx.threadId || ["api", "status", "list_tabs"].includes(name))
      return dispatchTool(name, args, ctx);
    if (name === "disable") {
      this.vision?.stop(ctx.threadId);
      return dispatchTool(name, args, ctx);
    }
    let tabId = typeof args.tabId === "string" ? args.tabId : ctx.manager.getActiveTab()?.tabId;
    const capture = async () => {
      if (ctx.signal?.aborted) return null;
      const tab = tabId ? ctx.manager.getTab(tabId) : null;
      if (!tab || tab.isDestroyed() || !tab.isAttached()) return null;
      const cdp = tab.cdp;
      const image = await readAgentVisionFeed(cdp, {
        // The agent's own screenshot hides the cursor for a moment. Keep the
        // last frame through it rather than showing one without the cursor.
        cursorHidden: () => isCursorOverlayHidden(cdp),
        capture: async (viewportOnly) => {
          const shot = (await runScreenshotTool(
            ctx,
            {
              tabId,
              format: "jpeg",
              quality: 60,
              maxDimension: AGENT_VISION_MAX_SIZE,
              maxBytes: 2 * 1024 * 1024,
            },
            { keepCursor: true, viewportOnly },
          )) as { mimeType?: string; base64?: string } | null;
          return shot?.base64 && shot.mimeType
            ? `data:${shot.mimeType};base64,${shot.base64}`
            : null;
        },
      });
      return !ctx.signal?.aborted && image ? { image } : null;
    };
    const initialTarget = ctx.manager.snapshot().tabs.find((tab) => tab.tabId === tabId)?.url;
    const activity = this.vision.begin(ctx.threadId, "browser", name, {
      ...(name !== "new_tab"
        ? { capture, ...(initialTarget ? { target: initialTarget } : {}) }
        : {}),
    });
    try {
      const result = await dispatchTool(name, args, ctx);
      const returnedTab =
        result && typeof result === "object" ? (result as { tabId?: string }).tabId : undefined;
      tabId = returnedTab ?? tabId;
      const target = ctx.manager.snapshot().tabs.find((tab) => tab.tabId === tabId)?.url;
      activity?.finish({
        failed: Boolean(
          result &&
          typeof result === "object" &&
          ("error" in result || ("timedOut" in result && result.timedOut === true)),
        ),
        ...(target ? { target } : {}),
        capture,
      });
      return result;
    } catch (error) {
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

  start(): Promise<BrowserMcpIngressInfo> {
    return this.ingress.start();
  }

  getInfo(): BrowserMcpIngressInfo | null {
    return this.ingress.getInfo();
  }

  dispose(): Promise<void> {
    return this.ingress.dispose();
  }

  private buildContext(identity: McpThreadIdentity, signal: AbortSignal): ToolContext | null {
    const manager = this.getManager?.();
    if (!manager) return null;
    return {
      manager,
      signal,
      disabledTools: (identity.disabledTools ?? []).map(normalizeToolName),
      allowEval: this.allowEval,
      allowDataAccess: this.allowDataAccess,
      ...(identity.threadId ? { threadId: identity.threadId } : {}),
      ...(identity.title ? { threadTitle: identity.title } : {}),
    };
  }
}
