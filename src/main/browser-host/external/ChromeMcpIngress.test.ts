import { useNativeShellListeners as createNativeShellListeners } from "@/shared/host/nativeShellListeners.testFixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromeMcpIngress } from "./ChromeMcpIngress";
import { AgentVisionService } from "@/main/hostServices/AgentVisionService";
import type { ExternalChromeConnection } from "./ExternalChromeConnection";

const listenerScope = createNativeShellListeners();

let ingress: ChromeMcpIngress | null = null;

async function postMcp(
  info: { url: string; token: string },
  body: Record<string, unknown>,
  query = "",
): Promise<Response> {
  return await fetch(`${info.url}/mcp${query}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  await ingress?.dispose();
  ingress = null;
});

describe("ChromeMcpIngress", () => {
  it("does not observe another thread's tab when an action overlaps an attachment switch", async () => {
    const vision = new AgentVisionService();
    const title = Promise.withResolvers<unknown>();
    let attachedTabId = 1;
    const captured: number[] = [];
    const send = vi.fn<(method: string) => Promise<unknown>>(async (method) => {
      if (method === "Runtime.evaluate") return title.promise;
      if (method === "Page.captureScreenshot") {
        captured.push(attachedTabId);
        return { data: "aGVsbG8=" };
      }
      return {};
    });
    const connection = {
      status: () => ({
        connected: true,
        attachedTabId,
        attachedUrl: `https://tab${attachedTabId}.test`,
      }),
      cdpSession: () => ({ send }),
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setAgentVision(vision);
    ingress.setConnectionAccessor(() => connection);
    const info = await ingress.start();
    const call = postMcp(
      info,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_title", arguments: {} } },
      "?thread=thread-a",
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(await vision.read("thread-a")).toMatchObject({
      status: "running",
      image: "data:image/jpeg;base64,aGVsbG8=",
    });
    attachedTabId = 2;
    title.resolve({ result: { value: "Tab one" } });
    expect((await call).status).toBe(200);
    expect(await vision.read("thread-a")).toMatchObject({ target: "https://tab1.test" });
    expect(captured).toEqual([1]);
  });
  it.each(["chrome_click", "click"])(
    "enforces disabled %s across aliases and batches",
    async (disabled) => {
      const send = vi.fn<(method: string) => Promise<unknown>>();
      ingress = new ChromeMcpIngress(listenerScope);
      ingress.setConnectionAccessor(
        () => ({ cdpSession: () => ({ send }) }) as unknown as ExternalChromeConnection,
      );
      const info = await ingress.start();
      const query = `?thread=fixture&disable=${disabled}`;
      const list = await postMcp(info, { jsonrpc: "2.0", id: 1, method: "tools/list" }, query);
      const catalog = (await list.json()) as { result: { tools: Array<{ name: string }> } };
      expect(catalog.result.tools.some((tool) => tool.name === "click")).toBe(false);
      for (const name of [
        "click",
        "chrome_click",
        "perform",
        "chrome_perform",
        "chrome_chrome_click",
      ]) {
        const response = await postMcp(
          info,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name,
              arguments: {
                selector: "#submit",
                steps: [
                  { action: "fill", selector: "#name", text: "Ada" },
                  { action: "click", selector: "#submit" },
                ],
              },
            },
          },
          query,
        );
        const body = (await response.json()) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(body.result.isError).toBe(true);
        expect(body.result.content[0]?.text).toMatch(
          /Tool disabled by Poracode: click|Unknown tool: chrome_click/,
        );
      }
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("advertises Chrome instructions and tools through the shared transport", async () => {
    ingress = new ChromeMcpIngress(listenerScope);
    const info = await ingress.start();

    const initialize = await postMcp(info, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    const initializeBody = (await initialize.json()) as {
      result: { serverInfo: { name: string }; instructions: string };
    };
    expect(initializeBody.result.serverInfo.name).toBe("chrome");
    expect(initializeBody.result.instructions).toContain("USER'S OWN Chrome");
    expect(initializeBody.result.instructions).toContain("load the chrome-control skill by name");
    expect(initializeBody.result.instructions).toContain("chrome.enable");
    expect(initializeBody.result.instructions).toContain("chrome.disable");

    const list = await postMcp(info, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listBody = (await list.json()) as {
      result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> };
    };
    expect(listBody.result.tools.map((tool) => tool.name)).toContain("status");
    expect(listBody.result.tools.map((tool) => tool.name)).toContain("enable");
    expect(listBody.result.tools.map((tool) => tool.name)).toContain("disable");
    expect(
      listBody.result.tools.find((tool) => tool.name === "snapshot")?.annotations,
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(listBody.result.tools.find((tool) => tool.name === "click")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(listBody.result.tools.length).toBeLessThanOrEqual(18);
    expect(Buffer.byteLength(JSON.stringify(listBody.result.tools), "utf8")).toBeLessThan(9_500);
    expect(listBody.result.tools.some((tool) => tool.name === "select")).toBe(false);
    expect(listBody.result.tools.some((tool) => tool.name === "perform")).toBe(true);
  });

  it("routes Chrome tool calls and formats their result", async () => {
    ingress = new ChromeMcpIngress(listenerScope);
    const info = await ingress.start();

    const response = await postMcp(info, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "chrome_status", arguments: {} },
    });
    const body = (await response.json()) as {
      result: { content: Array<{ type: string; text?: string }>; isError?: boolean };
    };

    expect(body.result.isError).toBeUndefined();
    expect(body.result.content[0]?.text).toContain('"connected": false');
  });

  it("passes the connection, permission flags, and thread identity to Chrome tools", async () => {
    const send = vi.fn<(method: string) => Promise<unknown>>(async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { type: "number", value: 2 } };
      }
      if (method === "Network.getCookies") {
        return { cookies: [] };
      }
      return {};
    });
    const openTab = vi
      .fn<(url?: string, options?: Record<string, unknown>) => Promise<unknown>>()
      .mockResolvedValue({ id: 7, url: "https://example.test" });
    const connection = {
      cdpSession: () => ({ send }),
      openTab,
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setConnectionAccessor(() => connection);
    ingress.setAllowEval(true);
    ingress.setAllowDataAccess(true);
    const info = await ingress.start();
    const query = "?thread=thread-1&title=Review%20PR";

    await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "chrome_open",
          arguments: { url: "https://example.test" },
        },
      },
      query,
    );
    expect(openTab).toHaveBeenCalledWith(
      "https://example.test",
      expect.objectContaining({
        reuse: true,
        groupKey: "thread-1",
        groupTitle: "Review PR",
        groupColor: expect.any(String),
      }),
    );

    const evaluate = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "chrome_eval", arguments: { js: "1 + 1" } },
      },
      query,
    );
    const evaluateBody = (await evaluate.json()) as {
      result: { content: Array<{ text?: string }> };
    };
    expect(evaluateBody.result.content[0]?.text).toContain('"result": 2');

    const cookies = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "chrome_cookies", arguments: {} },
      },
      query,
    );
    expect(cookies.status).toBe(200);
    expect(send).toHaveBeenCalledWith("Network.getCookies", {});
  });

  it("defers tab wrapping past chrome_enable, forwards thread identity on action, and captures lazy adoption", async () => {
    const vision = new AgentVisionService();
    let attachedTabId: number | null = null;
    let attachedUrl: string | undefined;
    const ensureWorkspace = vi
      .fn<ExternalChromeConnection["ensureWorkspace"]>()
      .mockImplementation(async () => {
        attachedTabId = 9;
        attachedUrl = "https://shop.test";
        return 9;
      });
    const openTab = vi.fn<ExternalChromeConnection["openTab"]>();
    const send = vi.fn<(method: string) => Promise<unknown>>(async (method) => {
      if (method === "Runtime.evaluate") return { result: { type: "string", value: attachedUrl } };
      if (method === "Page.captureScreenshot") return { data: "aGVsbG8=" };
      return {};
    });
    const connection = {
      cdpSession: () => ({ send }),
      ensureWorkspace,
      openTab,
      isAttached: () => attachedTabId !== null,
      status: () => ({
        connected: true,
        extensionVersion: "0.2.4",
        attachedTabId,
        ...(attachedUrl ? { attachedUrl } : {}),
      }),
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setAgentVision(vision);
    ingress.setConnectionAccessor(() => connection);
    const info = await ingress.start();

    const enableResponse = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "chrome_enable", arguments: {} },
      },
      "?thread=thread-9&title=Shopping%20tab",
    );
    expect(enableResponse.status).toBe(200);
    expect(ensureWorkspace).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();

    const getUrlResponse = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "chrome_get_url", arguments: {} },
      },
      "?thread=thread-9&title=Shopping%20tab",
    );
    expect(getUrlResponse.status).toBe(200);
    expect(ensureWorkspace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupKey: "thread-9",
        groupTitle: "Shopping tab",
        groupColor: expect.any(String),
      }),
    );
    expect(await vision.read("thread-9")).toMatchObject({ target: "https://shop.test" });
  });

  it("does not leak another thread's attached tab into AgentVisionService on non-attaching calls", async () => {
    const vision = new AgentVisionService();
    let attachedTabId = 10;
    let attachedGroupKey = "thread-a";
    let attachedUrl = "https://secret.test";
    const send = vi.fn<(method: string) => Promise<unknown>>(async (method) => {
      if (method === "Runtime.evaluate") return { result: { type: "string", value: attachedUrl } };
      if (method === "Page.captureScreenshot") return { data: "aGVsbG8=" };
      return {};
    });
    const ensureWorkspace = vi
      .fn<ExternalChromeConnection["ensureWorkspace"]>()
      .mockImplementation(async (opts) => {
        attachedTabId = 20;
        attachedGroupKey = opts?.groupKey ?? "thread-b";
        attachedUrl = "https://public.test";
        return 20;
      });
    const connection = {
      cdpSession: () => ({ send }),
      ensureWorkspace,
      isAttached: () => true,
      isAttachedFor: (groupKey?: string) => (groupKey || null) === attachedGroupKey,
      status: () => ({
        connected: true,
        extensionVersion: "0.2.4",
        attachedTabId,
        attachedUrl,
      }),
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setAgentVision(vision);
    ingress.setConnectionAccessor(() => connection);
    const info = await ingress.start();

    const enableResponse = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "chrome_enable", arguments: {} },
      },
      "?thread=thread-b&title=Public%20tab",
    );
    expect(enableResponse.status).toBe(200);
    expect(await vision.read("thread-b")).toMatchObject({ status: "idle" });
    expect((await vision.read("thread-b"))?.target).toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    const getUrlResponse = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "chrome_get_url", arguments: {} },
      },
      "?thread=thread-b&title=Public%20tab",
    );
    expect(getUrlResponse.status).toBe(200);
    expect(await vision.read("thread-b")).toMatchObject({
      target: "https://public.test",
      image: "data:image/jpeg;base64,aGVsbG8=",
    });
  });

  it("updates AgentVisionService when chrome_enable({ tabId }) switches a thread's attached tab", async () => {
    const vision = new AgentVisionService();
    let attachedTabId = 10;
    let attachedUrl = "https://old.test";
    const send = vi.fn<(method: string) => Promise<unknown>>(async (method) => {
      if (method === "Page.captureScreenshot") return { data: "bmV3" };
      return { result: { type: "boolean", value: true } };
    });
    const connection = {
      cdpSession: () => ({ send }),
      attach: vi.fn<ExternalChromeConnection["attach"]>(async (tabId?: number) => {
        attachedTabId = tabId ?? 25;
        attachedUrl = "https://switched.test";
        return { tabId: attachedTabId, url: attachedUrl, title: "Switched", active: true };
      }),
      isAttached: () => true,
      isAttachedFor: (groupKey?: string) => groupKey === "thread-switch",
      status: () => ({
        connected: true,
        extensionVersion: "0.2.4",
        attachedTabId,
        attachedUrl,
      }),
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setAgentVision(vision);
    ingress.setConnectionAccessor(() => connection);
    const info = await ingress.start();

    const response = await postMcp(
      info,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "chrome_enable", arguments: { tabId: 25 } },
      },
      "?thread=thread-switch&title=Switch",
    );
    expect(response.status).toBe(200);
    expect(await vision.read("thread-switch")).toMatchObject({
      target: "https://switched.test",
      image: "data:image/jpeg;base64,bmV3",
    });
  });
  it("binds Chrome calls to the granted identity and revokes the token on close", async () => {
    const openTab = vi
      .fn<(url?: string, options?: Record<string, unknown>) => Promise<unknown>>()
      .mockResolvedValue({ tabId: 7, url: "https://example.test" });
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setConnectionAccessor(
      () =>
        ({
          openTab,
          status: () => ({ attachedTabId: null }),
        }) as unknown as ExternalChromeConnection,
    );
    const info = await ingress.start();
    const token = "c".repeat(64);
    const grant = new AbortController();
    const post = (body: unknown, headers: Record<string, string>, signal?: AbortSignal) =>
      fetch(`${info.url}/mcp?thread=spoof&title=Spoof&disable=open&pooled=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    const registration = await post(
      { token, threadId: "real-thread", title: "Real title", disabledTools: ["click"] },
      { "X-Poracode-Token": info.token, "X-Poracode-Session-Scope": "1" },
      grant.signal,
    );
    try {
      expect(registration.status).toBe(200);
      expect(registration.headers.get("X-Poracode-Session-Grant")).toBe("1");
      const auth = { Authorization: `Bearer ${token}` };
      const call = (name: string) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { url: "https://example.test" } },
      });
      const opened = await post(call("chrome_open"), auth);
      expect(
        ((await opened.json()) as { result: { isError?: boolean } }).result.isError,
      ).toBeUndefined();
      expect(openTab).toHaveBeenCalledWith(
        "https://example.test",
        expect.objectContaining({ groupKey: "real-thread", groupTitle: "Real title" }),
      );
      const disabled = await post(call("chrome_click"), auth);
      expect(
        ((await disabled.json()) as { result: { isError?: boolean; content: { text: string }[] } })
          .result,
      ).toMatchObject({ isError: true, content: [{ text: "Tool disabled by Poracode: click" }] });
      ingress.setToolRestrictions(false, ["chrome_open"]);
      const restricted = await post(call("chrome_open"), auth);
      expect(((await restricted.json()) as { result: { isError?: boolean } }).result.isError).toBe(
        true,
      );
      ingress.setToolRestrictions(true, []);
      expect((await post(call("chrome_open"), auth)).status).toBe(403);
      ingress.setToolRestrictions(false, []);
      const stillDisabled = await post(call("chrome_click"), auth);
      expect(
        ((await stillDisabled.json()) as { result: { isError?: boolean } }).result.isError,
      ).toBe(true);
      const mixed = await post(call("chrome_open"), { ...auth, "X-Poracode-Token": info.token });
      expect(mixed.status).toBeGreaterThanOrEqual(400);
      const regrant = await post(
        { token: "d".repeat(64), threadId: "other", disabledTools: [] },
        { ...auth, "X-Poracode-Session-Scope": "1" },
      );
      expect(regrant.status).toBeGreaterThanOrEqual(400);
      const batch = await post(
        [call("chrome_click"), { jsonrpc: "2.0", id: 2, method: "ping" }],
        auth,
      );
      expect(await batch.json()).toMatchObject([
        {
          id: 1,
          result: { isError: true, content: [{ text: "Tool disabled by Poracode: click" }] },
        },
        { id: 2, result: {} },
      ]);
      expect(openTab).toHaveBeenCalledTimes(1);
      await registration.body?.cancel();
      grant.abort();
      await vi.waitFor(async () => {
        const late = await post({ jsonrpc: "2.0", id: 2, method: "ping" }, auth);
        expect(late.status).toBeGreaterThanOrEqual(400);
      });
      expect(openTab).toHaveBeenCalledTimes(1);
    } finally {
      grant.abort();
    }
  });

  it("does not activate or show a tab after the grant closes during attachment", async () => {
    const attached = Promise.withResolvers<unknown>();
    const attach = vi.fn<() => Promise<unknown>>(() => attached.promise);
    const cdpSession = vi.fn<ExternalChromeConnection["cdpSession"]>();
    const connection = {
      status: () => ({ attachedTabId: null }),
      isAttachedFor: () => true,
      attach,
      cdpSession,
    } as unknown as ExternalChromeConnection;
    ingress = new ChromeMcpIngress(listenerScope);
    ingress.setConnectionAccessor(() => connection);
    const info = await ingress.start();
    const token = "f".repeat(64);
    const registration = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
        "X-Poracode-Session-Scope": "1",
      },
      body: JSON.stringify({ token, threadId: "thread", disabledTools: [] }),
    });
    const post = (body: unknown) =>
      fetch(`${info.url}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const action = post({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "chrome_enable",
        arguments: { tabId: 7 },
      },
    }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
      await registration.body?.cancel();
      await vi.waitFor(async () => {
        expect(
          (await post({ jsonrpc: "2.0", id: 2, method: "ping" })).status,
        ).toBeGreaterThanOrEqual(400);
      });
      attached.resolve({ tabId: 7 });
      await action;
      await ingress.dispose();
      expect(cdpSession).not.toHaveBeenCalled();
    } finally {
      attached.resolve({ tabId: 7 });
      await registration.body?.cancel().catch(() => undefined);
    }
  });
});
