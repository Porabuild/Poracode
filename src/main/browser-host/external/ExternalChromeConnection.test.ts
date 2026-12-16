import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { ExternalChromeConnection } from "./ExternalChromeConnection";
import { dispatchChromeTool } from "./chromeTools";

/** Minimal stand-in for a `ws` socket that records outbound frames and lets the
 *  test emit inbound ones. */
class FakeWs {
  readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];

  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }
  off(): this {
    return this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.emit("close");
  }
  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  inbound(msg: unknown): void {
    this.emit("message", JSON.stringify(msg));
  }
  last(): Record<string, unknown> {
    return this.sent[this.sent.length - 1]!;
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeConn(): { conn: ExternalChromeConnection; ws: FakeWs; onClosed: () => void } {
  const ws = new FakeWs();
  const onClosed = vi.fn<() => void>();
  const conn = new ExternalChromeConnection(
    ws as unknown as WebSocket,
    { extensionVersion: "9.9.9" },
    onClosed,
  );
  return { conn, ws, onClosed };
}

describe("ExternalChromeConnection", () => {
  it.each([
    ["switch", "click"],
    ["switch", "press"],
    ["detach", "click"],
    ["detach", "press"],
  ])("stops batch %s before %s and observation can reach another tab", async (change, action) => {
    const { conn, ws } = makeConn();
    const attach = conn.attach(42);
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 42, url: "https://a" },
    });
    await attach;
    const batch = dispatchChromeTool(
      "perform",
      {
        steps: [
          { action: "wait", ms: 30 },
          action === "press" ? { action, key: "Enter" } : { action, selector: "#submit" },
        ],
      },
      { connection: conn, allowEval: false, allowDataAccess: false },
    );
    await flush();
    if (change === "switch") {
      const next = conn.attach(43);
      ws.inbound({
        id: ws.last().id,
        type: "result",
        ok: true,
        tab: { tabId: 43, url: "https://b" },
      });
      await next;
    } else {
      ws.inbound({ type: "detached", tabId: 42, reason: "canceled_by_user" });
    }
    const sentBeforeContinuation = ws.sent.length;
    await expect(batch).resolves.toMatchObject({
      ok: false,
      failedIndex: 1,
      error: expect.stringContaining("attachment changed"),
      observationError: expect.stringContaining("attachment changed"),
      steps: [{ index: 0 }],
    });
    expect(ws.sent).toHaveLength(sentBeforeContinuation);
    conn.dispose();
  });

  it("sends pinned commands only to the selected tab without reopening a workspace", async () => {
    const { conn, ws } = makeConn();
    const attach = conn.attach(42);
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 42, url: "https://a" },
    });
    await attach;
    const request = conn.cdpSession(42).send("Runtime.evaluate", { expression: "1" });
    expect(ws.last()).toMatchObject({ type: "cdp", tabId: 42, method: "Runtime.evaluate" });
    ws.inbound({ id: ws.last().id, type: "result", ok: true, result: 1 });
    await expect(request).resolves.toBe(1);
    conn.dispose();
  });
  it("correlates a request with its result by id", async () => {
    const { conn, ws } = makeConn();
    const promise = conn.listTabs();
    const req = ws.last();
    expect(req.type).toBe("listTabs");
    expect(typeof req.id).toBe("number");

    ws.inbound({ id: req.id, type: "result", ok: true, tabs: [{ tabId: 7, url: "https://x" }] });
    await expect(promise).resolves.toEqual([{ tabId: 7, url: "https://x" }]);
  });

  it("opens a background workspace tab before the first CDP command when no session tab applies", async () => {
    const { conn, ws } = makeConn();
    const promise = conn.sendCdp("Runtime.evaluate", { expression: "1" });

    // First frame checks whether a sidebar or thread-group tab can be adopted.
    const resolveReq = ws.last();
    expect(resolveReq.type).toBe("resolveSessionTab");
    ws.inbound({ id: resolveReq.id, type: "result", ok: true, tab: null });
    await flush();

    // Falls back to opening a background Poracode-group tab (no focus steal).
    const openReq = ws.last();
    expect(openReq.type).toBe("openTab");
    ws.inbound({
      id: openReq.id,
      type: "result",
      ok: true,
      tab: { tabId: 42, url: "https://a" },
    });
    await flush();

    // Now the CDP command goes out targeted at the attached tab.
    const cdpReq = ws.last();
    expect(cdpReq).toMatchObject({ type: "cdp", tabId: 42, method: "Runtime.evaluate" });
    ws.inbound({ id: cdpReq.id, type: "result", ok: true, result: { value: 1 } });

    await expect(promise).resolves.toEqual({ value: 1 });
    expect(conn.isAttached()).toBe(true);
  });

  it("adopts an existing session tab before falling back to openTab", async () => {
    const { conn, ws } = makeConn();
    const promise = conn.ensureWorkspace({
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "blue",
    });

    const resolveReq = ws.last();
    expect(resolveReq).toMatchObject({
      type: "resolveSessionTab",
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "blue",
    });
    ws.inbound({
      id: resolveReq.id,
      type: "result",
      ok: true,
      tab: { tabId: 55, url: "https://olimpusmusic.com/", title: "Olimpus", active: true },
    });

    await expect(promise).resolves.toBe(55);
    expect(ws.sent).toHaveLength(1);
    expect(conn.status()).toMatchObject({
      attachedTabId: 55,
      attachedUrl: "https://olimpusmusic.com/",
      attachedTitle: "Olimpus",
    });
    conn.dispose();
  });

  it("falls back cleanly when an older extension rejects resolveSessionTab", async () => {
    const { conn, ws } = makeConn();
    const promise = conn.ensureWorkspace({
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "blue",
    });

    const resolveReq = ws.last();
    expect(resolveReq.type).toBe("resolveSessionTab");
    ws.inbound({
      id: resolveReq.id,
      type: "result",
      ok: false,
      error: "unknown request: resolveSessionTab",
    });
    await flush();

    const openReq = ws.last();
    expect(openReq).toMatchObject({
      type: "openTab",
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "blue",
    });
    ws.inbound({
      id: openReq.id,
      type: "result",
      ok: true,
      tab: { tabId: 77, url: "about:blank", title: "", active: false },
    });

    await expect(promise).resolves.toBe(77);
    conn.dispose();
  });

  it("passes thread group options on attach and lazy CDP workspace creation", async () => {
    const { conn, ws } = makeConn();
    const attachPromise = conn.attach(55, {
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "green",
    });
    expect(ws.last()).toMatchObject({
      type: "attach",
      tabId: 55,
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "green",
    });
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 55, url: "https://a.test" },
    });
    await attachPromise;

    ws.inbound({ type: "detached", tabId: 55, reason: "canceled_by_user" });
    const cdpPromise = conn
      .cdpSession(undefined, { groupKey: "t1", groupTitle: "Task", groupColor: "green" })
      .send("Page.reload");
    expect(ws.last()).toMatchObject({
      type: "resolveSessionTab",
      groupKey: "t1",
      groupTitle: "Task",
      groupColor: "green",
    });
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 55, url: "https://a.test" },
    });
    await flush();
    expect(ws.last()).toMatchObject({ type: "cdp", tabId: 55, method: "Page.reload" });
    ws.inbound({ id: ws.last().id, type: "result", ok: true, result: {} });
    await expect(cdpPromise).resolves.toEqual({});
    conn.dispose();
  });

  it("does not let another thread's attachment satisfy a different groupKey in ensureWorkspace", async () => {
    const { conn, ws } = makeConn();
    const attachA = conn.attach(12, {
      groupKey: "thread-a",
      groupTitle: "Task A",
      groupColor: "purple",
    });
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 12, url: "https://a.test" },
    });
    await attachA;

    expect(conn.isAttachedFor("thread-a")).toBe(true);
    expect(conn.isAttachedFor("thread-b")).toBe(false);

    const workspaceB = conn.ensureWorkspace({
      groupKey: "thread-b",
      groupTitle: "Task B",
      groupColor: "blue",
    });
    const resolveReq = ws.last();
    expect(resolveReq).toMatchObject({
      type: "resolveSessionTab",
      groupKey: "thread-b",
      groupTitle: "Task B",
      groupColor: "blue",
    });
    ws.inbound({
      id: resolveReq.id,
      type: "result",
      ok: true,
      tab: { tabId: 55, url: "https://b.test", title: "Tab B", active: true },
    });
    await expect(workspaceB).resolves.toBe(55);
    expect(conn.isAttachedFor("thread-b")).toBe(true);
    expect(conn.isAttachedFor("thread-a")).toBe(false);
    conn.dispose();
  });

  it("enforces exact scope matching on isAttachedFor across unscoped and scoped callers", async () => {
    const { conn, ws } = makeConn();
    const unscopedAttach = conn.attach(12);
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 12, url: "https://unscoped.test" },
    });
    await unscopedAttach;

    expect(conn.isAttachedFor(undefined)).toBe(true);
    expect(conn.isAttachedFor("thread-b")).toBe(false);

    const workspaceB = conn.ensureWorkspace({
      groupKey: "thread-b",
      groupTitle: "Task B",
      groupColor: "blue",
    });
    expect(ws.last()).toMatchObject({ type: "resolveSessionTab", groupKey: "thread-b" });
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 55, url: "https://scoped.test" },
    });
    await expect(workspaceB).resolves.toBe(55);

    expect(conn.isAttachedFor("thread-b")).toBe(true);
    expect(conn.isAttachedFor(undefined)).toBe(false);

    const workspaceUnscoped = conn.ensureWorkspace();
    expect(ws.last()).toMatchObject({ type: "resolveSessionTab" });
    expect(ws.last()).not.toHaveProperty("groupKey");
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 77, url: "https://global.test" },
    });
    await expect(workspaceUnscoped).resolves.toBe(77);
    conn.dispose();
  });

  it("coalesces concurrent ensureWorkspace calls for the same thread group", async () => {
    const { conn, ws } = makeConn();
    const opts = { groupKey: "thread-c", groupTitle: "Parallel", groupColor: "cyan" };
    const first = conn.ensureWorkspace(opts);
    const second = conn.ensureWorkspace(opts);

    expect(ws.sent).toHaveLength(1);
    expect(ws.last()).toMatchObject({ type: "resolveSessionTab", groupKey: "thread-c" });

    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 88, url: "https://parallel.test" },
    });
    await expect(Promise.all([first, second])).resolves.toEqual([88, 88]);
    conn.dispose();
  });

  it("ignores detach(expectedTabId) when attachment already switched to a newer tab", async () => {
    const { conn, ws } = makeConn();
    const attach = conn.attach(10, { groupKey: "t1" });
    ws.inbound({
      id: ws.last().id,
      type: "result",
      ok: true,
      tab: { tabId: 10, url: "https://a" },
    });
    await attach;

    const sentBefore = ws.sent.length;
    await conn.detach(5);
    expect(ws.sent).toHaveLength(sentBefore);
    expect(conn.status().attachedTabId).toBe(10);
    conn.dispose();
  });

  it("rejects when the extension returns ok:false", async () => {
    const { conn, ws } = makeConn();
    const promise = conn.attach(3);
    const req = ws.last();
    ws.inbound({ id: req.id, type: "result", ok: false, error: "tab 3 not found" });
    await expect(promise).rejects.toThrow("tab 3 not found");
  });

  it("fans CDP events out to method subscribers", () => {
    const { conn, ws } = makeConn();
    const seen: unknown[] = [];
    conn.onCdpEvent("Page.frameNavigated", (params) => seen.push(params));
    ws.inbound({ type: "cdpEvent", method: "Page.frameNavigated", params: { frameId: "f1" } });
    ws.inbound({ type: "cdpEvent", method: "Network.responseReceived", params: {} });
    expect(seen).toEqual([{ frameId: "f1" }]);
  });

  it("drops the attachment when the tab detaches (banner dismissed)", async () => {
    const { conn, ws } = makeConn();
    const p = conn.attach(5);
    ws.inbound({ id: ws.last().id, type: "result", ok: true, tab: { tabId: 5, url: "https://b" } });
    await p;
    expect(conn.isAttached()).toBe(true);

    ws.inbound({ type: "detached", tabId: 5, reason: "canceled_by_user" });
    expect(conn.isAttached()).toBe(false);
  });

  it("detaches the current tab when an MCP session ends", async () => {
    const { conn, ws } = makeConn();
    const attach = conn.attach(5);
    ws.inbound({ id: ws.last().id, type: "result", ok: true, tab: { tabId: 5, url: "https://b" } });
    await attach;

    const detach = conn.detach();
    const req = ws.last();
    expect(req).toMatchObject({ type: "detach", tabId: 5 });
    ws.inbound({ id: req.id, type: "result", ok: true });
    await detach;

    expect(conn.isAttached()).toBe(false);
  });

  it("ignores events from a stale attached tab", async () => {
    const { conn, ws } = makeConn();
    const seen: unknown[] = [];
    conn.onCdpEvent("Page.frameNavigated", (params) => seen.push(params));

    const first = conn.attach(5);
    ws.inbound({ id: ws.last().id, type: "result", ok: true, tab: { tabId: 5, url: "https://a" } });
    await first;

    const second = conn.attach(6);
    ws.inbound({ id: ws.last().id, type: "result", ok: true, tab: { tabId: 6, url: "https://b" } });
    await second;

    ws.inbound({
      type: "cdpEvent",
      tabId: 5,
      method: "Page.frameNavigated",
      params: { old: true },
    });
    ws.inbound({ type: "detached", tabId: 5, reason: "target_closed" });
    expect(conn.isAttached()).toBe(true);

    ws.inbound({
      type: "cdpEvent",
      tabId: 6,
      method: "Page.frameNavigated",
      params: { current: true },
    });
    expect(seen).toEqual([{ current: true }]);
  });

  it("rejects in-flight requests and notifies on dispose", async () => {
    const { conn, ws, onClosed } = makeConn();
    const pending = conn.listTabs();
    conn.dispose();
    await expect(pending).rejects.toThrow(/closed/i);
    expect(onClosed).toHaveBeenCalledOnce();
    expect(ws.closeCalls).toEqual([{}]);
  });

  it("rejects in-flight and later requests when the socket closes", async () => {
    const { conn, ws, onClosed } = makeConn();
    const pending = conn.listTabs();

    ws.emit("close");

    await expect(pending).rejects.toThrow(/closed/i);
    expect(onClosed).toHaveBeenCalledOnce();
    await expect(conn.listTabs()).rejects.toThrow(/closed/i);
  });

  it("closes the socket with the given code and reason on dispose", () => {
    const { conn, ws, onClosed } = makeConn();

    conn.dispose({ code: 4001, reason: "Replaced by a newer extension connection." });

    expect(ws.closeCalls).toEqual([
      { code: 4001, reason: "Replaced by a newer extension connection." },
    ]);
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it("exposes a CdpSession that routes send() through the connection", async () => {
    const { conn, ws } = makeConn();
    const cdp = conn.cdpSession();
    const promise = cdp.send("Page.reload");
    const attachReq = ws.last();
    ws.inbound({ id: attachReq.id, type: "result", ok: true, tab: { tabId: 1, url: "x" } });
    await flush();
    const cdpReq = ws.last();
    expect(cdpReq).toMatchObject({ type: "cdp", method: "Page.reload", tabId: 1 });
    ws.inbound({ id: cdpReq.id, type: "result", ok: true, result: { ok: true } });
    await expect(promise).resolves.toEqual({ ok: true });
  });
});

describe("unhandled message hook", () => {
  it("parses each frame once and forwards only frames the CDP relay does not consume", async () => {
    const ws = new FakeWs();
    const onUnhandledMessage = vi.fn<(message: Record<string, unknown>) => void>();
    const conn = new ExternalChromeConnection(
      ws as unknown as WebSocket,
      { extensionVersion: "0.2.0" },
      () => {},
      { onUnhandledMessage },
    );
    const tabs = conn.listTabs();
    const id = ws.last().id as number;
    const parse = vi.spyOn(JSON, "parse");
    ws.inbound({ type: "result", id, ok: true, tabs: [] });
    ws.inbound({ type: "cdpEvent", method: "Page.loadEventFired", params: {} });
    ws.inbound({ type: "sidebarBootstrap", version: 1, requestId: "r" });
    ws.emit("message", "null");
    await expect(tabs).resolves.toEqual([]);
    // Four inbound frames, four parses: no second listener re-decodes them.
    expect(parse).toHaveBeenCalledTimes(4);
    parse.mockRestore();
    expect(onUnhandledMessage).toHaveBeenCalledTimes(1);
    expect(onUnhandledMessage).toHaveBeenCalledWith({
      type: "sidebarBootstrap",
      version: 1,
      requestId: "r",
    });
  });
});
