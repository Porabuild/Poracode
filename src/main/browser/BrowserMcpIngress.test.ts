import { request } from "node:http";
import { StreamableHttpMcpIngress } from "@/main/hostServices/StreamableHttpMcpIngress";
import { useNativeShellListeners as createNativeShellListeners } from "@/shared/host/nativeShellListeners.testFixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserMcpIngress } from "./BrowserMcpIngress";
import { AgentVisionService } from "@/main/hostServices/AgentVisionService";
import type { BrowserPanelManager } from "./BrowserPanelManager";

const listenerScope = createNativeShellListeners();

let ingress: BrowserMcpIngress | null = null;

afterEach(async () => {
  await ingress?.dispose();
  ingress = null;
});

describe("BrowserMcpIngress", () => {
  it("advertises browser instructions and API discovery on initialize", async () => {
    ingress = new BrowserMcpIngress(listenerScope);
    const info = await ingress.start();

    const response = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    const body = (await response.json()) as {
      result: {
        serverInfo: { name: string };
        instructions: string;
      };
    };

    expect(body.result.serverInfo.name).toBe("browser");
    expect(body.result.instructions).toContain("Use the browser MCP server");
    expect(body.result.instructions).toContain("load the browser-control skill by name");
    expect(body.result.instructions).toContain("browser.enable");
    expect(body.result.instructions).toContain("browser.disable");
    expect(body.result.instructions).toContain("browser.api");
    expect(body.result.instructions).toContain("@e refs");

    const listResponse = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const listBody = (await listResponse.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.length).toBeLessThanOrEqual(25);
    expect(Buffer.byteLength(JSON.stringify(listBody.result.tools), "utf8")).toBeLessThan(13_000);
    expect(listBody.result.tools.some((t) => t.name === "inspect")).toBe(false);
    expect(listBody.result.tools.some((t) => t.name === "perform")).toBe(true);
  });

  it("routes MCP reload, get_url, and fill through the browser panel tab", async () => {
    ingress = new BrowserMcpIngress(listenerScope);
    const vision = new AgentVisionService();
    ingress.setAgentVision(vision);
    const send = vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(
      async (method) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "boolean", value: true } };
        }
        return {};
      },
    );
    const revealPanel = vi.fn<() => void>();
    const reloadGate = Promise.withResolvers<void>();
    const tab = {
      tabId: "tab-1",
      isDestroyed: () => false,
      isAttached: () => true,
      snapshot: () => ({ url: "https://example.test/page", title: "Example Page" }),
      webContents: {
        capturePage: vi.fn<() => Promise<unknown>>().mockResolvedValue({
          getSize: () => ({ width: 600, height: 400 }),
          toJPEG: () => Buffer.from("painted browser frame"),
        }),
        focus: vi.fn<() => void>(),
        executeJavaScript: vi
          .fn<(script: string, userGesture?: boolean) => Promise<unknown>>()
          .mockResolvedValue(true),
      },
      cdp: {
        attach: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        isAttached: () => true,
        on: () => () => {},
        send,
      },
    };
    ingress.setManagerAccessor(
      () =>
        ({
          revealPanel,
          snapshot: () => ({
            tabs: [
              {
                tabId: "tab-1",
                url: "https://example.test/page",
                title: "Example Page",
                loading: false,
                canGoBack: false,
                canGoForward: false,
                devToolsOpen: false,
              },
            ],
            activeTabId: "tab-1",
          }),
          getActiveTab: () => tab,
          getTab: () => tab,
          ensureTabReady: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          createTab: vi.fn<() => Promise<unknown>>().mockResolvedValue({ tabId: "tab-1" }),
          setAutomationSession: vi.fn<() => boolean>().mockReturnValue(true),
          reload: vi.fn<() => Promise<void>>(() => reloadGate.promise),
        }) as unknown as BrowserPanelManager,
    );
    const info = await ingress.start();

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const response = await fetch(`${info.url}/mcp?thread=vision-thread`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${info.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: name,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (await response.json()) as {
        result: { content: Array<{ type: "text"; text: string }>; isError?: boolean };
      };
    };

    const api = await callTool("api", {});
    expect(api.result.isError).toBeUndefined();

    const reloading = callTool("reload", {});
    await vi.waitFor(async () => {
      expect(await vision.read("vision-thread", false)).toMatchObject({ status: "running" });
    });
    expect(await vision.read("vision-thread")).toMatchObject({
      status: "running",
      image: `data:image/jpeg;base64,${Buffer.from("painted browser frame").toString("base64")}`,
    });
    // The live preview shows the agent cursor; hiding it per frame made it blink.
    expect(
      send.mock.calls.some(([, params]) =>
        String(params?.expression).includes("__poracode_screenshot_overlay_hide__"),
      ),
    ).toBe(false);
    reloadGate.resolve();
    const reload = await reloading;
    expect(reload.result.isError).toBeUndefined();
    await expect(callTool("get_url", {})).resolves.toMatchObject({
      result: { content: [{ type: "text", text: '{\n  "url": "https://example.test/page"\n}' }] },
    });
    const fill = await callTool("fill", { selector: "input", text: "hello", submit: true });
    expect(fill.result.isError).toBeUndefined();
    const click = await callTool("click", { selector: "button" });
    expect(click.result.isError).toBeUndefined();
    const type = await callTool("type", { selector: "input", text: "hello" });
    expect(type.result.isError).toBeUndefined();
    const press = await callTool("press", { selector: "input", key: "Enter" });
    expect(press.result.isError).toBeUndefined();

    // Agent tool calls run headless: they must NOT force the browser panel
    // open (the tab's <webview> stays alive off-screen instead).
    expect(revealPanel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith("Input.insertText", { text: "hello" });
    expect(send.mock.calls.some(([method]) => String(method).startsWith("Input."))).toBe(false);
    expect(tab.webContents.executeJavaScript).toHaveBeenCalled();
    expect(
      tab.webContents.executeJavaScript.mock.calls.some(([script]) =>
        String(script).includes('press("Enter", "input", false)'),
      ),
    ).toBe(true);
    expect(tab.webContents.focus).not.toHaveBeenCalled();
    expect((await callTool("screenshot", { format: "jpeg" })).result.isError).toBeUndefined();
    expect(
      send.mock.calls.some(([, params]) =>
        String(params?.expression).includes("__poracode_screenshot_overlay_hide__"),
      ),
    ).toBe(true);
    expect(await vision.read("vision-thread", false)).toMatchObject({ status: "idle" });
    expect(await vision.read("vision-thread")).toMatchObject({
      image: `data:image/jpeg;base64,${Buffer.from("painted browser frame").toString("base64")}`,
    });
    // The preview keeps its last frame instead of one without the cursor.
    expect(tab.webContents.capturePage).toHaveBeenCalledTimes(2);
  });

  it("blocks disabled extended page actions inside perform batches", async () => {
    ingress = new BrowserMcpIngress(listenerScope);
    const executeJavaScript = vi.fn<() => Promise<unknown>>();
    const tab = {
      tabId: "tab-1",
      isDestroyed: () => false,
      isAttached: () => true,
      snapshot: () => ({ url: "https://example.test", title: "Example" }),
      webContents: { executeJavaScript, focus: vi.fn<() => void>() },
      cdp: {
        attach: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        send: vi.fn<() => Promise<unknown>>(),
      },
    };
    ingress.setManagerAccessor(
      () =>
        ({
          snapshot: () => ({ tabs: [{ tabId: "tab-1" }], activeTabId: "tab-1" }),
          getActiveTab: () => tab,
          getTab: () => tab,
          ensureTabReady: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        }) as unknown as BrowserPanelManager,
    );
    const info = await ingress.start();

    const response = await fetch(`${info.url}/mcp?thread=t-1&disable=select`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "perform",
          arguments: { steps: [{ action: "select", selector: "#country", value: "US" }] },
        },
      }),
    });
    const body = (await response.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain("Tool disabled by Poracode: select");
    expect(executeJavaScript).not.toHaveBeenCalled();
  });
  it("uses the registered scope for tool identity and revokes it when the grant closes", async () => {
    ingress = new BrowserMcpIngress(listenerScope);
    const setAutomationSession = vi.fn<() => boolean>().mockReturnValue(true);
    ingress.setManagerAccessor(
      () => ({ getActiveTab: () => null, setAutomationSession }) as unknown as BrowserPanelManager,
    );
    const info = await ingress.start();
    const token = "a".repeat(64);
    const grant = new AbortController();
    const post = (body: unknown, headers: Record<string, string>, signal?: AbortSignal) =>
      fetch(`${info.url}/mcp?thread=spoof&title=Spoof&disable=enable&pooled=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    const registration = await post(
      { token, threadId: "real-thread", title: "Real title", disabledTools: ["click"] },
      { Authorization: `Bearer ${info.token}`, "X-Poracode-Session-Scope": "1" },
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
        params: { name, arguments: {} },
      });
      const enabled = await post(call("enable"), auth);
      expect(
        ((await enabled.json()) as { result: { isError?: boolean } }).result.isError,
      ).toBeUndefined();
      expect(setAutomationSession).toHaveBeenCalledWith("real-thread", true);
      const disabled = await post(call("click"), auth);
      expect(
        ((await disabled.json()) as { result: { isError?: boolean; content: { text: string }[] } })
          .result,
      ).toMatchObject({ isError: true, content: [{ text: "Tool disabled by Poracode: click" }] });
      ingress.setToolRestrictions(false, ["enable"]);
      const restricted = await post(call("enable"), auth);
      expect(((await restricted.json()) as { result: { isError?: boolean } }).result.isError).toBe(
        true,
      );
      ingress.setToolRestrictions(true, []);
      expect((await post(call("enable"), auth)).status).toBe(403);
      ingress.setToolRestrictions(false, []);
      const stillDisabled = await post(call("click"), auth);
      expect(
        ((await stillDisabled.json()) as { result: { isError?: boolean } }).result.isError,
      ).toBe(true);
      const mixed = await post(call("enable"), { ...auth, "X-Poracode-Token": info.token });
      expect(mixed.status).toBeGreaterThanOrEqual(400);
      const regrant = await post(
        { token: "b".repeat(64), threadId: "other", disabledTools: [] },
        { ...auth, "X-Poracode-Session-Scope": "1" },
      );
      expect(regrant.status).toBeGreaterThanOrEqual(400);
      const batch = await post([call("click"), { jsonrpc: "2.0", id: 2, method: "ping" }], auth);
      expect(await batch.json()).toMatchObject([
        {
          id: 1,
          result: { isError: true, content: [{ text: "Tool disabled by Poracode: click" }] },
        },
        { id: 2, result: {} },
      ]);
      expect(setAutomationSession).toHaveBeenCalledTimes(1);
      await registration.body?.cancel();
      grant.abort();
      await vi.waitFor(async () => {
        const late = await post({ jsonrpc: "2.0", id: 2, method: "ping" }, auth);
        expect(late.status).toBeGreaterThanOrEqual(400);
      });
      expect(setAutomationSession).toHaveBeenLastCalledWith("real-thread", false);
      expect(setAutomationSession).toHaveBeenCalledTimes(2);
    } finally {
      grant.abort();
    }
  });

  it("cancels admitted work and rejects partial requests when a grant closes or the ingress stops", async () => {
    for (const stop of ["close", "dispose"] as const) {
      const started = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      const dispatch = vi.fn<
        (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<null>
      >(async (_name, _args, signal) => {
        started.resolve();
        if (!signal.aborted) {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        cancelled.resolve();
        return null;
      });
      const shared = new StreamableHttpMcpIngress<AbortSignal>({
        listenerScope,
        serverId: "browser",
        bindHost: "127.0.0.1",
        serverInfo: { name: "test", version: "1" },
        instructions: "",
        tools: [{ name: "work", description: "", inputSchema: { type: "object" } }],
        isKnownToolName: (name) => name === "work",
        buildContext: (_identity, signal) => signal,
        dispatchTool: dispatch,
        formatToolResult: () => ({ content: [] }),
      });
      let held: ReturnType<typeof request> | undefined;
      let partial: ReturnType<typeof request> | undefined;
      try {
        const info = await shared.start();
        const token = "c".repeat(64);
        const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
        const registration = JSON.stringify({ token, threadId: "test-thread", disabledTools: [] });
        await new Promise<void>((resolve, reject) => {
          held = request(
            `${info.url}/mcp`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${info.token}`,
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(registration),
                "X-Poracode-Session-Scope": "1",
              },
            },
            (response) => {
              if (
                response.statusCode !== 200 ||
                response.headers["x-poracode-session-grant"] !== "1"
              ) {
                reject(new Error("Grant registration failed."));
                return;
              }
              resolve();
            },
          );
          held.on("error", reject);
          held.end(registration);
        });
        const call = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "work", arguments: {} },
        });
        const active = fetch(`${info.url}/mcp`, {
          method: "POST",
          headers,
          body: `[${call},${call}]`,
        }).catch(() => undefined);
        await started.promise;
        const partialError = Promise.withResolvers<void>();
        partial = request(
          `${info.url}/mcp`,
          {
            method: "POST",
            headers: { ...headers, "Content-Length": Buffer.byteLength(call) },
          },
          (response) => {
            response.resume();
            partialError.resolve();
          },
        );
        partial.on("error", () => partialError.resolve());
        partial.write(call.slice(0, -1));
        await new Promise<void>((resolve) =>
          partial!.once("socket", (socket) => {
            if (socket.connecting) socket.once("connect", resolve);
            else resolve();
          }),
        );
        const closing = stop === "dispose" ? shared.dispose() : undefined;
        if (stop === "close") held!.destroy();
        await cancelled.promise;
        partial.end(call.slice(-1));
        await partialError.promise;
        await active;
        await closing;
        expect(dispatch).toHaveBeenCalledTimes(1);
        const late = await fetch(`${info.url}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        }).then(
          (response) => response.status,
          () => "disconnected",
        );
        expect(late).toBe(stop === "close" ? 401 : "disconnected");
      } finally {
        held?.destroy();
        partial?.destroy();
        await shared.dispose();
      }
    }
  });

  it.each(["revoke", "restrict"] as const)(
    "does not navigate after %s while a tab is becoming ready",
    async (mode) => {
      const ready = Promise.withResolvers<void>();
      const ensureTabReady = vi.fn<() => Promise<void>>(() => ready.promise);
      const navigate = vi.fn<BrowserPanelManager["navigate"]>();
      ingress = new BrowserMcpIngress(listenerScope);
      ingress.setManagerAccessor(
        () =>
          ({
            setAutomationSession: vi.fn<BrowserPanelManager["setAutomationSession"]>(),
            ensureTabReady,
            navigate,
          }) as unknown as BrowserPanelManager,
      );
      const info = await ingress.start();
      const token = "e".repeat(64);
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
          name: "navigate",
          arguments: { tabId: "tab-1", url: "https://example.test" },
        },
      }).catch(() => undefined);
      const waitForRevocation = () =>
        vi.waitFor(async () => {
          expect(
            (await post({ jsonrpc: "2.0", id: 2, method: "ping" })).status,
          ).toBeGreaterThanOrEqual(400);
        });
      try {
        await vi.waitFor(() => expect(ensureTabReady).toHaveBeenCalledOnce());
        if (mode === "revoke") {
          await registration.body?.cancel();
          await waitForRevocation();
        } else {
          ingress.setToolRestrictions(false, ["navigate"]);
        }
        ready.resolve();
        await action;
        await ingress.dispose();
        expect(navigate).not.toHaveBeenCalled();
      } finally {
        ready.resolve();
        await registration.body?.cancel().catch(() => undefined);
      }
    },
  );
});
