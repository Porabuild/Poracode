import {
  loadPluginCoreSkillPhrase,
  uniqueCoreSkillForBuiltInMcp,
} from "@/shared/plugins/builtInCoreSkills";
import {
  PERFORM_EXTENDED_PAGE_ACTIONS_SUMMARY,
  performPageActions,
  readPerformSteps,
} from "../mcp/tools/perform";
import { dispatchPageTool, PAGE_TOOL_NAMES } from "../mcp/tools/page";
import { TOOLS } from "../mcp/tools/specs";
import { threadGroupColor } from "@/shared/browserMcpThread";
import type { CdpSession } from "../cdp/session";
import { captureScreenshotPng, evalJs, navigate, reload } from "../cdp/tools";
import { setCursorOverlayVisible, withCursorOverlayHidden } from "../cursorOverlay";

import type { McpContent, McpToolResult, ToolSpec } from "../mcp/tools/types";

import type {
  ChromeThreadGroupFields,
  ExternalChromeConnection,
  OpenTabOptions,
} from "./ExternalChromeConnection";

/**
 * Tools for driving the user's REAL Chrome via the
 * companion extension. It reuses the embedded browser's CDP tool library
 * (`../cdp/tools`) and DOM interaction primitives (`../pageDriver`) through the
 * shared {@link import("../cdp/session").CdpSession} seam — a thin
 * `executeJavaScript` adapter — so behaviour matches the embedded browser.
 */

export interface ChromeToolContext {
  signal?: AbortSignal;
  connection: ExternalChromeConnection | null;
  allowEval: boolean;
  allowDataAccess: boolean;
  disabledTools?: readonly string[];
  /** Calling thread + task title (from the MCP URL) — the workspace tab joins a
   *  per-thread tab group named after the task. */
  threadId?: string;
  threadTitle?: string;
  setSessionActive?: (active: boolean) => boolean;
  isSessionActive?: () => boolean;
  isAnySessionActive?: () => boolean;
}

const CHROME_CORE_SKILL = uniqueCoreSkillForBuiltInMcp("chrome");

export const CHROME_MCP_INSTRUCTIONS = [
  "Controls the USER'S OWN Chrome browser via the Poracode companion extension (real tabs, cookies, logins).",
  "In a browser-sidebar turn, acting on the page (attach or page tools) adopts and groups the user's tab; otherwise open uses a background workspace tab in the thread's group (newTab:true opens another).",
  `Call status first, ${loadPluginCoreSkillPhrase(CHROME_CORE_SKILL)}, call chrome.enable before actions, and call chrome.disable before pausing or finishing.`,
  `Prefer snapshot/find (@e refs) before click/fill/type. Use perform to batch actions or run extended page actions (${PERFORM_EXTENDED_PAGE_ACTIONS_SUMMARY}; observe:'none' skips snapshot).`,
  "Confirm destructive or account-affecting actions with the user first.",
].join(" ");

/** Adapt a CdpSession to the `pageDriver` executor seam (pure JS injection). */
function pageExecutor(cdp: CdpSession): { executeJavaScript: (code: string) => Promise<unknown> } {
  return { executeJavaScript: (code) => evalJs(cdp, code) };
}

/** Per-thread tab-group options for the extension's `openTab`, derived from the
 *  calling thread. Absent when no thread is on the URL (falls back to Poracode). */
function threadGroupOpts(ctx: ChromeToolContext): ChromeThreadGroupFields {
  if (!ctx.threadId) return {};
  return {
    groupKey: ctx.threadId,
    groupColor: threadGroupColor(ctx.threadId),
    ...(ctx.threadTitle ? { groupTitle: ctx.threadTitle } : {}),
  };
}

const KEY_DEFS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
};

export function normalizeChromeToolName(name: string): string {
  return name.replace(/^chrome_/, "");
}

function checkChromeRequest(ctx: ChromeToolContext): void {
  if (ctx.signal?.aborted) throw new Error("MCP request cancelled.");
}

function isAttachmentTracked(conn: ExternalChromeConnection): boolean {
  return typeof conn.isAttachedFor === "function" || typeof conn.isAttached === "function";
}

function hasThreadAttachment(conn: ExternalChromeConnection, groupOpts: OpenTabOptions): boolean {
  if (typeof conn.isAttachedFor === "function") {
    return conn.isAttachedFor(groupOpts.groupKey);
  }
  return typeof conn.isAttached === "function" ? conn.isAttached() : false;
}

function isBlockedPageTool(
  command: string,
  payload: Record<string, unknown>,
  ctx: ChromeToolContext,
): boolean {
  if (command === "cookies" || command === "storage") return !ctx.allowDataAccess;
  if (command === "eval" || command === "wait_for_js") return !ctx.allowEval;
  if (command === "wait")
    return typeof payload.js === "string" && payload.js.length > 0 && !ctx.allowEval;
  return false;
}

async function hideAttachedCursor(conn: ExternalChromeConnection): Promise<void> {
  if (typeof conn.status === "function") {
    const tabId = conn.status().attachedTabId;
    if (tabId == null) return;
    await setCursorOverlayVisible(conn.cdpSession(tabId), false);
    return;
  }
  if (typeof conn.isAttached === "function" && !conn.isAttached()) return;
  await setCursorOverlayVisible(conn.cdpSession(), false);
}

async function showAttachedCursor(
  conn: ExternalChromeConnection,
  ctx: ChromeToolContext,
  groupOpts: OpenTabOptions,
  explicitTabId?: number,
): Promise<void> {
  checkChromeRequest(ctx);
  if (!ctx.isSessionActive?.()) return;
  const targetTabId =
    explicitTabId ??
    (typeof conn.status === "function" ? (conn.status().attachedTabId ?? undefined) : undefined);
  if (targetTabId === undefined && typeof conn.status === "function") return;
  await setCursorOverlayVisible(conn.cdpSession(targetTabId, groupOpts), true);
}

/** Ensure a workspace tab is attached with thread group context and presence cursor. */
async function ensureAttachedWorkspace(
  conn: ExternalChromeConnection,
  ctx: ChromeToolContext,
  groupOpts: OpenTabOptions,
): Promise<number | undefined> {
  checkChromeRequest(ctx);
  if (typeof conn.ensureWorkspace !== "function") return undefined;
  const wasAttachedForThread = hasThreadAttachment(conn, groupOpts);
  if (!wasAttachedForThread) {
    await hideAttachedCursor(conn);
    checkChromeRequest(ctx);
  }
  const tabId = await conn.ensureWorkspace(groupOpts);
  checkChromeRequest(ctx);
  if (!wasAttachedForThread) {
    await showAttachedCursor(conn, ctx, groupOpts, tabId);
  }
  return tabId;
}

/** Resolve/attach the workspace when needed and return a CDP session for the thread. */
async function ensureSessionCdp(
  conn: ExternalChromeConnection,
  ctx: ChromeToolContext,
  groupOpts: OpenTabOptions,
): Promise<CdpSession> {
  checkChromeRequest(ctx);
  if (isAttachmentTracked(conn) && !hasThreadAttachment(conn, groupOpts)) {
    await ensureAttachedWorkspace(conn, ctx, groupOpts);
    checkChromeRequest(ctx);
  }
  return conn.cdpSession(undefined, groupOpts);
}

export async function dispatchChromeTool(
  name: string,
  payload: Record<string, unknown>,
  ctx: ChromeToolContext,
): Promise<unknown> {
  checkChromeRequest(ctx);
  name = normalizeChromeToolName(name);
  const conn = ctx.connection;

  if (name === "status") {
    if (!conn) {
      return {
        connected: false,
        hint: "The Poracode Chrome extension is not connected. Ask the user to install/enable it and reopen its sidebar. It connects automatically when Poracode is running.",
      };
    }
    return conn.status();
  }

  if (name === "disable") {
    const shouldDetach = ctx.setSessionActive?.(false) ?? true;
    const expectedTabId =
      typeof conn?.status === "function" ? (conn.status().attachedTabId ?? undefined) : undefined;
    if (shouldDetach && conn?.isAttached()) {
      await hideAttachedCursor(conn);
      checkChromeRequest(ctx);
      if (!ctx.isAnySessionActive?.()) {
        await conn.detach(expectedTabId);
      }
    }
    return { enabled: false };
  }

  if (!conn) {
    return {
      error:
        "The Poracode Chrome extension is not connected. Ask the user to install/enable it (it auto-connects), then retry chrome_status.",
    };
  }

  const command = name;
  const groupOpts = threadGroupOpts(ctx);
  if (command === "perform" || PAGE_TOOL_NAMES.has(command)) {
    const disabledTools = (ctx.disabledTools ?? []).map(normalizeChromeToolName);
    let cdp: CdpSession;
    if (command === "perform") {
      readPerformSteps(payload, disabledTools);
      const pinnedTabId = await ensureAttachedWorkspace(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      cdp = conn.cdpSession(pinnedTabId, groupOpts);
    } else {
      cdp = isBlockedPageTool(command, payload, ctx)
        ? conn.cdpSession(undefined, groupOpts)
        : await ensureSessionCdp(conn, ctx, groupOpts);
    }
    checkChromeRequest(ctx);
    const page = {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      cdp,
      webContents: pageExecutor(cdp),
      allowEval: ctx.allowEval,
      allowDataAccess: ctx.allowDataAccess,
      disabledTools,
      pressKey: (key: string, shift: boolean) => pressKey(cdp, key, shift),
    };
    return command === "perform"
      ? performPageActions(payload, page)
      : dispatchPageTool(command, payload, page);
  }
  switch (name) {
    case "enable": {
      const explicitTabId = typeof payload.tabId === "number" ? payload.tabId : undefined;
      if (explicitTabId !== undefined) {
        await hideAttachedCursor(conn);
        checkChromeRequest(ctx);
        await conn.attach(explicitTabId, groupOpts);
        checkChromeRequest(ctx);
      }
      ctx.setSessionActive?.(true);
      if (hasThreadAttachment(conn, groupOpts)) {
        await showAttachedCursor(conn, ctx, groupOpts, explicitTabId);
      }
      return { enabled: true, status: conn.status() };
    }
    case "list_tabs":
      return { tabs: await conn.listTabs() };
    case "open": {
      const url = typeof payload.url === "string" ? payload.url : undefined;
      const reuse = payload.newTab !== true;
      await hideAttachedCursor(conn);
      checkChromeRequest(ctx);
      const tab = await conn.openTab(url, { reuse, ...groupOpts });
      checkChromeRequest(ctx);
      await showAttachedCursor(conn, ctx, groupOpts, tab.tabId);
      return { opened: tab };
    }
    case "attach": {
      const tabId = typeof payload.tabId === "number" ? payload.tabId : undefined;
      await hideAttachedCursor(conn);
      checkChromeRequest(ctx);
      const tab = await conn.attach(tabId, groupOpts);
      checkChromeRequest(ctx);
      await showAttachedCursor(conn, ctx, groupOpts, tab.tabId);
      return { attached: tab };
    }
    case "navigate": {
      const url = String(payload.url ?? "");
      if (!url) throw new Error("url required");
      if (!isAttachmentTracked(conn)) {
        if (typeof conn.resolveSessionTab === "function") {
          await conn.resolveSessionTab(groupOpts);
          checkChromeRequest(ctx);
        }
        await showAttachedCursor(conn, ctx, groupOpts);
        checkChromeRequest(ctx);
        await navigate(conn.cdpSession(undefined, groupOpts), url);
        return { ok: true, url };
      }
      if (!hasThreadAttachment(conn, groupOpts)) {
        await hideAttachedCursor(conn);
        checkChromeRequest(ctx);
        if (typeof conn.resolveSessionTab === "function") {
          await conn.resolveSessionTab(groupOpts);
          checkChromeRequest(ctx);
        }
        if (!hasThreadAttachment(conn, groupOpts)) {
          const tab = await conn.openTab(url, { reuse: true, ...groupOpts });
          checkChromeRequest(ctx);
          await showAttachedCursor(conn, ctx, groupOpts, tab.tabId);
          return { ok: true, url };
        }
      }
      await showAttachedCursor(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      await navigate(conn.cdpSession(undefined, groupOpts), url);
      return { ok: true, url };
    }
    case "reload": {
      const cdp = await ensureSessionCdp(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      await reload(cdp);
      return { ok: true };
    }
    case "get_url": {
      const cdp = await ensureSessionCdp(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      return { url: await evalJs<string>(cdp, "location.href") };
    }
    case "get_title": {
      const cdp = await ensureSessionCdp(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      return { title: await evalJs<string>(cdp, "document.title") };
    }
    case "screenshot": {
      const activeCdp = await ensureSessionCdp(conn, ctx, groupOpts);
      checkChromeRequest(ctx);
      const fullPage = payload.fullPage === true;
      const buffer = await withCursorOverlayHidden(activeCdp, () => {
        checkChromeRequest(ctx);
        return captureScreenshotPng(activeCdp, {
          format: "jpeg",
          quality: 60,
          scale: 0.75,
          ...(fullPage ? { fullPage: true } : {}),
        });
      });
      return { __image: buffer.toString("base64"), mimeType: "image/jpeg" };
    }
    default:
      throw new Error(`unknown chrome tool: ${name}`);
  }
}

async function pressKey(cdp: CdpSession, key: string, shift = false): Promise<void> {
  key = key === "Esc" ? "Escape" : key === " " ? "Space" : key;
  const def = KEY_DEFS[key];
  if (def) {
    const codes = { windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
    await cdp.send("Input.dispatchKeyEvent", {
      type: def.text ? "keyDown" : "rawKeyDown",
      key: def.key,
      code: def.code,
      ...codes,
      modifiers: shift ? 8 : 0,
      ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      ...codes,
      modifiers: shift ? 8 : 0,
    });
    return;
  }
  if (key.length === 1) {
    await cdp.send("Input.insertText", { text: key });
    return;
  }
  throw new Error(`unsupported key: ${key}`);
}

export function formatChromeToolResult(raw: unknown): McpToolResult {
  if (raw && typeof raw === "object" && "__image" in raw) {
    const image = raw as { __image: string; mimeType?: string };
    const content: McpContent[] = [
      { type: "image", data: image.__image, mimeType: image.mimeType ?? "image/png" },
    ];
    return { content };
  }
  const isError = Boolean(
    raw !== null && typeof raw === "object" && "error" in raw && (raw as { error?: unknown }).error,
  );
  const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

const RAW_CHROME_TOOLS: ToolSpec[] = [
  {
    name: "status",
    description:
      "Report whether the companion Chrome extension is connected and which of the user's tabs is attached. Call this first.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "enable",
    description:
      "Begin a Chrome MCP session and mark agent presence active. Pass tabId to attach and group a specific tab now; otherwise a tab is adopted or opened on the first browser action.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Optional tab id to attach immediately" },
      },
    },
  },
  {
    name: "disable",
    description:
      "End the current Chrome MCP session, hide agent presence, and detach when no other session is active. Always call before pausing for user input or finishing.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_tabs",
    description: "List the tabs currently open in the user's real Chrome browser.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "open",
    description:
      "Open the BACKGROUND workspace in the 'Poracode' tab group (does not steal the user's foreground). Reuses your existing workspace tab by default (navigating it); tabs are never auto-closed. Pass newTab:true to open an additional tab instead.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to load in the workspace tab" },
        newTab: {
          type: "boolean",
          description: "Open a new tab instead of reusing the current workspace tab",
        },
      },
    },
  },
  {
    name: "attach",
    description:
      "Attach to an EXISTING tab and wrap it in the thread's tab group (shows Chrome's debugging banner). Pass a tabId from list_tabs or client context (omit for active tab).",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "number", description: "Chrome tab id from list_tabs" } },
    },
  },
  {
    name: "navigate",
    description: "Navigate the attached tab to a URL.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "reload",
    description: "Reload the attached tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_url",
    description: "Get the current URL of the attached tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_title",
    description: "Get the document title of the attached tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "screenshot",
    description:
      "Capture a JPEG screenshot of the attached tab (set fullPage for the whole document).",
    inputSchema: {
      type: "object",
      properties: { fullPage: { type: "boolean" } },
    },
  },
];

const READ_ONLY_CHROME_TOOL_NAMES = new Set([
  "status",
  "list_tabs",
  "get_url",
  "get_title",
  "screenshot",
]);
const SESSION_CHROME_TOOL_NAMES = new Set(["enable", "disable"]);
const CHROME_SESSION_TOOLS: ToolSpec[] = RAW_CHROME_TOOLS.map((tool) => ({
  ...tool,
  annotations: READ_ONLY_CHROME_TOOL_NAMES.has(tool.name)
    ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    : SESSION_CHROME_TOOL_NAMES.has(tool.name)
      ? { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      : {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
}));

export const CHROME_TOOLS: ToolSpec[] = [
  ...CHROME_SESSION_TOOLS,
  ...TOOLS.filter((tool) => tool.name === "perform" || PAGE_TOOL_NAMES.has(tool.name)).map(
    (tool) => {
      const properties = { ...(tool.inputSchema.properties as Record<string, unknown>) };
      delete properties.tabId;
      return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
    },
  ),
];

/**
 * Compact hot-path set advertised in Chrome `tools/list`. All remaining page
 * actions (`select`, `check`, `uncheck`, `hover`, `dblclick`, `focus`, `back`,
 * `forward`, `get`, `is`, `query`, `frames`, `cookies`, `storage`, `eval`) run
 * through `perform`.
 */
export const ADVERTISED_CHROME_TOOL_NAMES = new Set([
  "status",
  "enable",
  "disable",
  "list_tabs",
  "open",
  "attach",
  "navigate",
  "reload",
  "screenshot",
  "perform",
  "snapshot",
  "find",
  "click",
  "fill",
  "type",
  "press",
  "wait",
  "scroll",
]);

export const ADVERTISED_CHROME_TOOLS: ToolSpec[] = CHROME_TOOLS.filter((tool) =>
  ADVERTISED_CHROME_TOOL_NAMES.has(tool.name),
);
