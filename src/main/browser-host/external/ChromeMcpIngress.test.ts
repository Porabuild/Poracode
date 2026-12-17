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
});
