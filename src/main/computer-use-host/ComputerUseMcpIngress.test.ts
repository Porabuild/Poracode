import { useNativeShellListeners as createNativeShellListeners } from "@/shared/host/nativeShellListeners.testFixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerUseMcpIngress, type ComputerUseMcpIngressOptions } from "./ComputerUseMcpIngress";
import { AgentVisionService } from "@/main/hostServices/AgentVisionService";
import { StreamableHttpMcpIngress } from "@/main/hostServices/StreamableHttpMcpIngress";
import type {
  ComputerUseDriver,
  ComputerUseInteractiveResult,
} from "@/shared/host/computer-use/mcp/types";

const listenerScope = createNativeShellListeners();

let ingress: ComputerUseMcpIngress | null = null;

function createDriver(overrides: Partial<ComputerUseDriver> = {}): ComputerUseDriver {
  return {
    activateWindow: vi.fn<ComputerUseDriver["activateWindow"]>(),
    click: vi.fn<ComputerUseDriver["click"]>(),
    describeStatus: vi.fn<ComputerUseDriver["describeStatus"]>().mockResolvedValue({
      backend: "helper",
      helper: null,
      capabilities: {
        backgroundPointer: true,
        backgroundKeyboard: true,
        backgroundChords: false,
        accessibilityTree: true,
        elementActions: true,
        occludedCapture: true,
        foregroundInput: true,
        launchApp: true,
        stableWindowIds: false,
      },
      permissions: { accessibility: "not_required", screenRecording: "not_required" },
      notes: [],
    }),
    dispose: vi.fn<ComputerUseDriver["dispose"]>(),
    close: vi.fn<ComputerUseDriver["close"]>().mockResolvedValue(),
    drag: vi.fn<ComputerUseDriver["drag"]>(),
    findElements: vi.fn<ComputerUseDriver["findElements"]>(),
    getWindow: vi.fn<ComputerUseDriver["getWindow"]>(),
    getWindowState: vi.fn<ComputerUseDriver["getWindowState"]>(),
    launchApp: vi.fn<ComputerUseDriver["launchApp"]>(),
    listApps: vi.fn<ComputerUseDriver["listApps"]>(),
    listWindows: vi.fn<ComputerUseDriver["listWindows"]>().mockResolvedValue([]),
    invokeElement: vi.fn<ComputerUseDriver["invokeElement"]>(),
    pressKey: vi.fn<ComputerUseDriver["pressKey"]>(),
    scroll: vi.fn<ComputerUseDriver["scroll"]>(),
    setElementValue: vi.fn<ComputerUseDriver["setElementValue"]>(),
    typeText: vi.fn<ComputerUseDriver["typeText"]>(),
    ...overrides,
  };
}

function callTool(
  info: { url: string; token: string },
  name: string,
  args: Record<string, unknown>,
  threadId = "thread-1",
): Promise<Response> {
  return fetch(`${info.url}/mcp?thread=${encodeURIComponent(threadId)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
}

async function readToolJson(response: Response): Promise<unknown> {
  const body = (await response.json()) as {
    result: { content: { type: string; text?: string }[] };
  };
  const text = body.result.content.find((part) => part.type === "text")?.text ?? "";
  return JSON.parse(text);
}

/**
 * A refused tool comes back as an `isError` result carrying a plain message, so
 * it cannot go through {@link readToolJson}.
 */
async function readToolError(response: Response): Promise<string> {
  const body = (await response.json()) as {
    result: { content: { type: string; text?: string }[]; isError?: boolean };
  };
  expect(body.result.isError).toBe(true);
  return body.result.content.find((part) => part.type === "text")?.text ?? "";
}

afterEach(async () => {
  await ingress?.dispose();
  ingress = null;
});

describe("ComputerUseMcpIngress", () => {
  it("previews only the observed window and stops capturing when the user exits", async () => {
    const vision = new AgentVisionService();
    const window = { app: "test.app", id: 7, title: "Test window" };
    const state = {
      window,
      mode: "passive" as const,
      accessibility: null,
      screenshots: [{ id: "shot", zIndex: 0, mimeType: "image/jpeg", data: "aGVsbG8=" }],
    };
    const observationGate = Promise.withResolvers<typeof state>();
    const driver = createDriver({
      getWindowState: vi
        .fn<ComputerUseDriver["getWindowState"]>()
        .mockReturnValueOnce(observationGate.promise)
        .mockResolvedValue(state),
    });
    ingress = new ComputerUseMcpIngress({ listenerScope, driver, vision, observationSettleMs: 0 });
    const info = await ingress.start();
    const observing = callTool(info, "get_window_state", { window });
    await vi.waitFor(() => expect(driver.getWindowState).toHaveBeenCalledOnce());
    expect(await vision.read("thread-1")).toMatchObject({
      status: "running",
      image: "data:image/jpeg;base64,aGVsbG8=",
    });
    observationGate.resolve(state);
    expect((await observing).status).toBe(200);
    expect(await vision.read("thread-1", false)).toMatchObject({
      source: "computer",
      target: "Test window",
    });
    expect(driver.getWindowState).toHaveBeenCalledTimes(2);
    expect(await vision.read("thread-1")).toMatchObject({
      image: "data:image/jpeg;base64,aGVsbG8=",
    });
    expect(driver.getWindowState).toHaveBeenLastCalledWith(
      expect.objectContaining({ window, include_text: false, max_dimension: 960 }),
    );
    ingress.interruptActiveActions(["thread-1"]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
    await vision.read("thread-1");
    clock.mockRestore();
    expect(driver.getWindowState).toHaveBeenCalledTimes(2);
  });
  it("prewarms the native driver after the MCP ingress starts", async () => {
    const driver = createDriver();
    ingress = new ComputerUseMcpIngress({ listenerScope, driver, observationSettleMs: 0 });

    await ingress.start();

    await vi.waitFor(() => expect(driver.describeStatus).toHaveBeenCalledOnce());
  });

  it("advertises computer_use instructions and tools on initialize", async () => {
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver: createDriver(),
      observationSettleMs: 0,
    });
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
        serverInfo: { name: string; version: string };
        instructions: string;
      };
    };

    expect(body.result.serverInfo.name).toBe("computer_use");
    expect(body.result.serverInfo.version).toBe("0.2.0");
    expect(body.result.instructions).toContain("call api only when");
    expect(body.result.instructions).toContain("load the computer-use skill by name");
    expect(body.result.instructions).toContain("use poracode_read");
    expect(body.result.instructions).toContain("check desktop access with list_windows");
    expect(body.result.instructions).toContain("computer_use.enable");
    expect(body.result.instructions).toContain("computer_use.disable");
    expect(body.result.instructions).toContain('mode:"background" by default');
    expect(body.result.instructions).toContain("Use perform for a short deterministic sequence");
    expect(body.result.instructions).toContain("delivery or refused");

    const listResponse = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const listBody = (await listResponse.json()) as { result: { tools: Array<{ name: string }> } };
    expect(Buffer.byteLength(JSON.stringify(listBody.result.tools), "utf8")).toBeLessThan(13_500);
  });

  it("requires bearer auth before listing tools", async () => {
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver: createDriver(),
      observationSettleMs: 0,
    });
    const info = await ingress.start();

    const unauthorized = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthorized.status).toBe(401);

    const authorized = await fetch(`${info.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const body = (await authorized.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((tool) => tool.name)).toContain("get_window_state");
  });

  it("emits thread activity only while an interactive tool is running", async () => {
    let resolveClick: ((result: ComputerUseInteractiveResult) => void) | undefined;
    const clickResult = new Promise<ComputerUseInteractiveResult>((resolve) => {
      resolveClick = resolve;
    });
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        click: vi.fn<ComputerUseDriver["click"]>(() => clickResult),
      }),
      onActivity,
    });
    const info = await ingress.start();

    const response = callTool(info, "click", {
      window: { app: "calc", id: 1 },
      x: 10,
      y: 20,
    });
    await vi.waitFor(() => {
      expect(onActivity).toHaveBeenCalledWith({
        kind: "action",
        threadId: "thread-1",
        toolName: "click",
        delivery: "background",
        active: true,
      });
    });
    expect(onActivity).toHaveBeenCalledTimes(1);

    resolveClick?.({
      ok: true,
      mode: "interactive",
      window: {
        app: "calc",
        id: 1,
        x: 2100,
        y: 100,
        width: 800,
        height: 600,
      },
      delivery: { delivered: "background", route: "message", verified: "unverified" },
    });
    expect((await response).status).toBe(200);
    expect(onActivity.mock.calls.map(([event]) => event.active)).toEqual([true, false]);
    expect(onActivity).toHaveBeenLastCalledWith({
      kind: "action",
      threadId: "thread-1",
      toolName: "click",
      delivery: "background",
      target: "calc",
      targetBounds: { x: 2100, y: 100, width: 800, height: 600 },
      active: false,
    });
  });

  it("holds takeover activity between explicit enable and disable calls", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver(),
      onActivity,
    });
    const info = await ingress.start();

    expect((await callTool(info, "enable", {})).status).toBe(200);
    expect((await callTool(info, "disable", {})).status).toBe(200);
    expect(onActivity.mock.calls.map(([event]) => event)).toEqual([
      { kind: "session", threadId: "thread-1", active: true },
      { kind: "session", threadId: "thread-1", active: false },
    ]);
  });

  it("enables computer use without claiming to keep the display awake", async () => {
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver: createDriver(),
      observationSettleMs: 0,
    });
    const info = await ingress.start();

    expect(await readToolJson(await callTool(info, "enable", {}))).toEqual({ enabled: true });
  });

  it("does not attach a badge target to a refused background action", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        click: vi.fn<ComputerUseDriver["click"]>().mockResolvedValue({
          ok: false,
          mode: "interactive",
          refused: {
            code: "background_unavailable",
            reason: "not safe",
            hint: "use an element action",
          },
        }),
      }),
      onActivity,
    });
    const info = await ingress.start();

    expect(
      (await callTool(info, "click", { window: { app: "calc", id: 1 }, x: 10, y: 20 })).status,
    ).toBe(200);
    expect(
      onActivity.mock.calls.map(([event]) => event).filter((event) => event.kind === "action"),
    ).toEqual([
      {
        kind: "action",
        threadId: "thread-1",
        toolName: "click",
        delivery: "background",
        active: true,
      },
      {
        kind: "action",
        threadId: "thread-1",
        toolName: "click",
        delivery: "background",
        active: false,
      },
    ]);
  });

  it("attaches one badge target after a delivered batch", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockResolvedValue({
          ok: true,
          mode: "interactive",
          delivery: { delivered: "background", route: "message", verified: "unverified" },
        }),
      }),
      onActivity,
    });
    const info = await ingress.start();

    expect(
      (
        await callTool(info, "perform", {
          window: { app: "calc", id: 1 },
          steps: [{ action: "press_key", key: "Escape" }],
        })
      ).status,
    ).toBe(200);
    expect(onActivity).toHaveBeenLastCalledWith({
      kind: "action",
      threadId: "thread-1",
      toolName: "perform",
      delivery: "background",
      target: "calc",
      active: false,
    });
  });

  it("ends the activity window before an observation capture, not after it", async () => {
    let releaseObservation: (() => void) | undefined;
    const observationStarted = new Promise<void>((resolve) => {
      releaseObservation = resolve;
    });
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    let activeAtObservation: boolean[] = [];
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockResolvedValue({
          ok: true,
          mode: "interactive",
          window: { app: "calc", id: 1 },
          delivery: { delivered: "foreground", route: "input", verified: "unverified" },
        }),
        getWindowState: vi
          .fn<ComputerUseDriver["getWindowState"]>()
          .mockImplementation(async () => {
            // Snapshot what the overlay has been told by the time the capture runs:
            // a foreground press_key suppresses Escape for the whole activity
            // window, so the window must already be closed here.
            activeAtObservation = onActivity.mock.calls.map(([event]) => event.active);
            await observationStarted;
            return {
              accessibility: null,
              mode: "passive",
              screenshots: [],
              window: { app: "calc", id: 1 },
            };
          }),
      }),
      onActivity,
    });
    const info = await ingress.start();

    const response = callTool(info, "press_key", {
      window: { app: "calc", id: 1 },
      key: "Escape",
      mode: "foreground",
      observe: "text",
    });
    releaseObservation?.();
    expect((await response).status).toBe(200);

    expect(activeAtObservation).toEqual([true, false]);
  });

  it("reports an unexpected foreground escalation in a batch before observing", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    let deliveriesAtObservation: Array<string | null> = [];
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockResolvedValue({
          ok: true,
          mode: "interactive",
          window: { app: "calc", id: 1 },
          delivery: { delivered: "foreground", route: "input", verified: "unverified" },
        }),
        getWindowState: vi
          .fn<ComputerUseDriver["getWindowState"]>()
          .mockImplementation(async () => {
            deliveriesAtObservation = onActivity.mock.calls.map(([event]) =>
              event.kind === "action" ? event.delivery : null,
            );
            return {
              accessibility: null,
              mode: "passive",
              screenshots: [],
              window: { app: "calc", id: 1 },
            };
          }),
      }),
      onActivity,
    });
    const info = await ingress.start();

    expect(
      (
        await callTool(info, "perform", {
          window: { app: "calc", id: 1 },
          steps: [{ action: "press_key", key: "Enter" }],
          observe: "text",
        })
      ).status,
    ).toBe(200);

    // The takeover border must already be raised when the capture starts.
    expect(deliveriesAtObservation).toContain("foreground");
  });

  it("does not emit takeover activity for passive tools", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver(),
      onActivity,
    });
    const info = await ingress.start();

    expect((await callTool(info, "list_windows", {})).status).toBe(200);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("cancels active driver actions on emergency exit", () => {
    const driver = createDriver();
    ingress = new ComputerUseMcpIngress({ listenerScope, driver, observationSettleMs: 0 });

    ingress.interruptActiveActions();

    expect(driver.dispose).toHaveBeenCalledOnce();
  });

  it("returns a cancelled tool result and keeps the MCP session usable after exit", async () => {
    const pending = Promise.withResolvers<ComputerUseInteractiveResult>();
    const driver = createDriver({
      click: vi.fn<ComputerUseDriver["click"]>().mockReturnValueOnce(pending.promise),
      dispose: vi.fn<ComputerUseDriver["dispose"]>(() => {
        pending.reject(new Error("Computer-use action was interrupted."));
      }),
    });
    ingress = new ComputerUseMcpIngress({ listenerScope, driver, observationSettleMs: 0 });
    const info = await ingress.start();
    const response = callTool(info, "click", {
      window: { app: "calc", id: 1 },
      x: 10,
      y: 20,
      mode: "foreground",
    });
    await vi.waitFor(() => expect(driver.click).toHaveBeenCalledOnce());

    ingress.interruptActiveActions(["thread-1"]);

    const cancelled = await response;
    expect(cancelled.status).toBe(200);
    expect(await readToolError(cancelled)).toBe("Computer-use action was interrupted.");
    expect(driver.dispose).toHaveBeenCalledOnce();
    expect(await readToolJson(await callTool(info, "disable", {}))).toEqual({ enabled: false });
    expect(await readToolJson(await callTool(info, "enable", {}))).toEqual({ enabled: true });
  });

  it.each(["background", "foreground"])(
    "does not revive activity for an exited thread's refused %s call",
    async (mode) => {
      const driver = createDriver();
      const vision = new AgentVisionService();
      const begin = vi.spyOn(vision, "begin");
      const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
      ingress = new ComputerUseMcpIngress({
        listenerScope,
        driver,
        vision,
        onActivity,
        observationSettleMs: 0,
      });
      const info = await ingress.start();
      ingress.interruptActiveActions(["thread-1"]);

      const response = await callTool(info, "click", {
        window: { app: "calc", id: 1 },
        x: 10,
        y: 20,
        mode,
      });

      expect(await readToolError(response)).toContain("Computer use was ended by the user");
      expect(driver.click).not.toHaveBeenCalled();
      expect(onActivity).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
    },
  );

  // The pre-observation settle sleeps *after* the input lands, so an exit
  // (Escape or the badge's exit button) lands inside it. The capture must
  // stand down: issuing it would lazily respawn the helper the exit just
  // killed and read the screen the user took back.
  it("stands down a pending observation when the user exits mid-settle", async () => {
    let resolveAction: ((result: ComputerUseInteractiveResult) => void) | undefined;
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    const driver = createDriver({
      pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockImplementation(
        () =>
          new Promise<ComputerUseInteractiveResult>((resolve) => {
            resolveAction = resolve;
          }),
      ),
      getWindowState: vi.fn<ComputerUseDriver["getWindowState"]>(),
    });
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver,
      observationSettleMs: 250,
      onActivity,
    });
    const info = await ingress.start();

    const response = callTool(info, "press_key", {
      window: { app: "calc", id: 1 },
      key: "a",
      observe: "text",
    });
    await vi.waitFor(() => expect(driver.pressKey).toHaveBeenCalledOnce());
    resolveAction?.({
      ok: true,
      mode: "interactive",
      window: { app: "calc", id: 1 },
      delivery: { delivered: "background", route: "input", verified: "unverified" },
    });
    // The activity window closes (active:false) exactly when the input has
    // landed and only the settle remains; one more macrotask lets the dispatch
    // register the settle timer, so the exit below lands inside it.
    await vi.waitFor(() =>
      expect(onActivity).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "press_key", active: false }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    ingress.interruptActiveActions(["thread-1"]);

    expect((await response).status).toBe(200);
    expect(driver.getWindowState).not.toHaveBeenCalled();
    expect(driver.dispose).toHaveBeenCalledOnce();
  });

  // A call that starts *after* the exit captures the current generation, so the
  // generation check alone cannot see the exit; the per-thread mark does. The
  // exit revokes the desktop, so the input must not land either — driving on
  // would respawn the helper the exit just killed. Re-enabling the thread (the
  // enable tool) is what restores it.
  it("refuses an exited thread's desktop tools until the thread re-enables", async () => {
    const driver = createDriver({
      pressKey: vi.fn<ComputerUseDriver["pressKey"]>().mockResolvedValue({
        ok: true,
        mode: "interactive",
        window: { app: "calc", id: 1 },
        delivery: { delivered: "background", route: "input", verified: "unverified" },
      }),
      getWindowState: vi.fn<ComputerUseDriver["getWindowState"]>().mockResolvedValue({
        accessibility: null,
        mode: "passive",
        screenshots: [],
        window: { app: "calc", id: 1 },
      }),
    });
    ingress = new ComputerUseMcpIngress({ listenerScope, driver, observationSettleMs: 0 });
    const info = await ingress.start();

    ingress.interruptActiveActions(["thread-1"]);
    const refused = await callTool(info, "press_key", {
      window: { app: "calc", id: 1 },
      key: "a",
      observe: "text",
    });
    expect(refused.status).toBe(200);
    expect(await readToolError(refused)).toContain("Computer use was ended by the user");
    // The input itself stood down, not just its observation.
    expect(driver.pressKey).not.toHaveBeenCalled();
    expect(driver.getWindowState).not.toHaveBeenCalled();

    // `get_window_state` is readOnlyHint, so it raises no badge and no overlay —
    // a post-exit capture would read the screen back with nothing on screen to
    // say so.
    const refusedRead = await callTool(info, "get_window_state", {
      window: { app: "calc", id: 1 },
    });
    expect(await readToolError(refusedRead)).toContain("Computer use was ended by the user");
    expect(driver.getWindowState).not.toHaveBeenCalled();

    expect((await callTool(info, "enable", {})).status).toBe(200);

    const response = await callTool(info, "press_key", {
      window: { app: "calc", id: 1 },
      key: "b",
      observe: "text",
    });
    expect(response.status).toBe(200);
    expect(driver.pressKey).toHaveBeenCalledOnce();
    expect(driver.getWindowState).toHaveBeenCalledOnce();
  });

  it("normalizes interactive tool aliases in activity events", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver(),
      onActivity,
    });
    const info = await ingress.start();

    expect(
      (await callTool(info, "key", { window: { app: "calc", id: 1 }, key: "Escape" })).status,
    ).toBe(200);
    expect(
      onActivity.mock.calls.map(([event]) => (event.kind === "action" ? event.toolName : null)),
    ).toEqual(["press_key", "press_key"]);
  });

  it("treats a default launch_app as a background badge and an explicit one as takeover", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    const launchApp = vi.fn<ComputerUseDriver["launchApp"]>().mockResolvedValue({
      ok: true,
      delivery: { delivered: "background", route: "launch", verified: "confirmed" },
    });
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({ launchApp }),
      onActivity,
    });
    const info = await ingress.start();

    expect((await callTool(info, "launch_app", { app: "Calculator" })).status).toBe(200);
    expect(launchApp).toHaveBeenCalledWith({ app: "Calculator", mode: "background" });
    expect(onActivity.mock.calls.map(([event]) => event)).toEqual([
      {
        kind: "action",
        threadId: "thread-1",
        toolName: "launch_app",
        delivery: "background",
        active: true,
      },
      {
        kind: "action",
        threadId: "thread-1",
        toolName: "launch_app",
        delivery: "background",
        target: "Calculator",
        active: false,
      },
    ]);

    onActivity.mockClear();
    launchApp.mockResolvedValue({
      ok: true,
      delivery: { delivered: "foreground", route: "launch", verified: "confirmed" },
    });
    expect(
      (await callTool(info, "launch_app", { app: "Calculator", mode: "foreground" })).status,
    ).toBe(200);
    expect(launchApp).toHaveBeenLastCalledWith({ app: "Calculator", mode: "foreground" });
    expect(
      onActivity.mock.calls.map(([event]) => (event.kind === "action" ? event.delivery : null)),
    ).toEqual(["foreground", "foreground"]);
  });

  it("reports a launch that unexpectedly escalated to the foreground", async () => {
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        launchApp: vi.fn<ComputerUseDriver["launchApp"]>().mockResolvedValue({
          ok: true,
          delivery: { delivered: "foreground", route: "launch", verified: "confirmed" },
        }),
      }),
      onActivity,
    });
    const info = await ingress.start();

    expect((await callTool(info, "launch_app", { app: "Calculator" })).status).toBe(200);
    expect(
      onActivity.mock.calls.map(([event]) => (event.kind === "action" ? event.delivery : null)),
    ).toEqual(["background", "foreground", "foreground", "background"]);
  });

  it("marks explicitly requested foreground input while the action is running", async () => {
    let resolveClick: ((result: ComputerUseInteractiveResult) => void) | undefined;
    const clickResult = new Promise<ComputerUseInteractiveResult>((resolve) => {
      resolveClick = resolve;
    });
    const onActivity = vi.fn<NonNullable<ComputerUseMcpIngressOptions["onActivity"]>>();
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      observationSettleMs: 0,
      driver: createDriver({
        click: vi.fn<ComputerUseDriver["click"]>(() => clickResult),
      }),
      onActivity,
    });
    const info = await ingress.start();

    const response = callTool(info, "click", {
      window: { app: "editor", id: -1, source: "atspi" },
      mode: "foreground",
      x: 10,
      y: 20,
    });
    await vi.waitFor(() => {
      expect(onActivity).toHaveBeenCalledWith({
        kind: "action",
        threadId: "thread-1",
        toolName: "click",
        delivery: "foreground",
        active: true,
      });
    });
    expect(onActivity).toHaveBeenCalledTimes(1);

    resolveClick?.({
      ok: true,
      mode: "interactive",
      delivery: {
        delivered: "foreground",
        route: "input",
        verified: "unverified",
      },
    });
    expect((await response).status).toBe(200);
    expect(
      onActivity.mock.calls.map(([event]) =>
        event.kind === "action" ? [event.delivery, event.active] : null,
      ),
    ).toEqual([
      ["foreground", true],
      ["foreground", false],
    ]);
  });
});

it("joins a pending prewarm before permanent native ingress disposal completes", async () => {
  const status = await createDriver().describeStatus();
  const held = Promise.withResolvers<typeof status>();
  const driver = createDriver({ describeStatus: () => held.promise });
  ingress = new ComputerUseMcpIngress({ listenerScope, driver });
  await ingress.start();
  let joined = false;
  const closing = Promise.resolve(ingress.dispose()).then(() => {
    joined = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(joined).toBe(false);
    expect(driver.close).toHaveBeenCalledOnce();
    held.resolve(status);
    await closing;
    expect(driver.dispose).not.toHaveBeenCalled();
  } finally {
    held.resolve(status);
    await closing;
  }
});

it("refuses prewarm after stop even when its listener-ready promise already resolved", async () => {
  const listening = vi
    .spyOn(StreamableHttpMcpIngress.prototype, "start")
    .mockResolvedValue({ url: "http://127.0.0.1:1", token: "synthetic", port: 1 });
  const driver = createDriver();
  ingress = new ComputerUseMcpIngress({ listenerScope, driver });
  try {
    const starting = ingress.start().catch((error: unknown) => error);
    await ingress.dispose();
    expect(await starting).toBeInstanceOf(Error);
    expect(driver.describeStatus).not.toHaveBeenCalled();
  } finally {
    listening.mockRestore();
  }
});

it("initiates native cancellation before awaiting an admitted tool that needs it", async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Awaited<ReturnType<ComputerUseDriver["listWindows"]>>>();
  let nativeSettled = false;
  const close = vi.fn<ComputerUseDriver["close"]>(async () => {
    held.resolve([]);
  });
  const driver = createDriver({
    close,
    listWindows: async () => {
      entered.resolve();
      const result = await held.promise;
      nativeSettled = true;
      return result;
    },
  });
  ingress = new ComputerUseMcpIngress({ listenerScope, driver, observationSettleMs: 0 });
  const info = await ingress.start();
  const request = callTool(info, "list_windows", {}).catch(() => undefined);
  let closing: Promise<void> | undefined;
  try {
    await entered.promise;
    closing = ingress.dispose();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    await closing;
    expect(nativeSettled).toBe(true);
  } finally {
    held.resolve([]);
    await Promise.allSettled([request, closing]);
  }
});

describe("ComputerUseMcpIngress locked use", () => {
  function lockedDriver(
    begin: Awaited<ReturnType<NonNullable<ComputerUseDriver["lockedUseBegin"]>>>,
  ) {
    let active = false;
    return createDriver({
      lockedUseStatus: vi.fn<NonNullable<ComputerUseDriver["lockedUseStatus"]>>(async () => ({
        supported: true,
        signed: true,
        paused: false,
        active,
        screenLocked: !active,
      })),
      lockedUseBegin: vi.fn<NonNullable<ComputerUseDriver["lockedUseBegin"]>>(async () => {
        if (begin.outcome === "unlocked") active = true;
        return begin;
      }),
      lockedUseEnd: vi.fn<NonNullable<ComputerUseDriver["lockedUseEnd"]>>(async () => {
        const wasActive = active;
        active = false;
        return { outcome: wasActive ? "relocked" : "inactive" };
      }),
    });
  }

  function lockedOptions(
    audit: unknown[] = [],
  ): NonNullable<ComputerUseMcpIngressOptions["lockedUse"]> {
    return {
      platform: "darwin",
      isSettingEnabled: () => true,
      isInstalled: async () => true,
      audit: (entry) => audit.push(entry),
    };
  }

  it("unlocks before the tool for a running, enabled thread and relocks on disable", async () => {
    const driver = lockedDriver({ outcome: "unlocked" });
    const audit: unknown[] = [];
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver,
      observationSettleMs: 0,
      lockedUse: lockedOptions(audit),
    });
    const info = await ingress.start();
    ingress.setThreadTurnActive("thread-1", true);
    // Before enable: Computer Use is not enabled for the thread.
    await callTool(info, "list_windows", {});
    expect(driver.lockedUseBegin).not.toHaveBeenCalled();
    await callTool(info, "enable", {});
    await callTool(info, "list_windows", {});
    expect(driver.lockedUseBegin).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thread-1" }),
    );
    const order = [
      (driver.lockedUseBegin as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
      (driver.listWindows as ReturnType<typeof vi.fn>).mock.invocationCallOrder.at(-1),
    ];
    expect(order[0]).toBeLessThan(order[1] ?? 0);
    await callTool(info, "disable", {});
    expect(driver.lockedUseEnd).toHaveBeenCalledWith({ reason: "disabled" });
    expect(audit).toHaveLength(2);
  });

  it("relocks when the thread's turn ends", async () => {
    const driver = lockedDriver({ outcome: "unlocked" });
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver,
      observationSettleMs: 0,
      lockedUse: lockedOptions(),
    });
    const info = await ingress.start();
    ingress.setThreadTurnActive("thread-1", true);
    await callTool(info, "enable", {});
    await callTool(info, "list_windows", {});
    ingress.setThreadTurnActive("thread-1", false);
    await vi.waitFor(() =>
      expect(driver.lockedUseEnd).toHaveBeenCalledWith({ reason: "turn_end" }),
    );
  });

  it("adds a locked_use note to a refused result when the Mac stays locked", async () => {
    const driver = lockedDriver({ outcome: "failed", stage: "no_password_field" });
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver,
      observationSettleMs: 0,
      lockedUse: lockedOptions(),
    });
    const info = await ingress.start();
    ingress.setThreadTurnActive("thread-1", true);
    await callTool(info, "enable", {});
    const response = await callTool(info, "list_windows", {});
    const body = (await response.json()) as { result: { content: { text?: string }[] } };
    expect(body.result.content[0]?.text).toContain("locked_use_failed:no_password_field");
    expect(driver.listWindows).toHaveBeenCalled();
  });

  it("does not unlock for a thread whose turn is not running", async () => {
    const driver = lockedDriver({ outcome: "unlocked" });
    ingress = new ComputerUseMcpIngress({
      listenerScope,
      driver,
      observationSettleMs: 0,
      lockedUse: lockedOptions(),
    });
    const info = await ingress.start();
    await callTool(info, "enable", {});
    await callTool(info, "list_windows", {});
    expect(driver.lockedUseBegin).not.toHaveBeenCalled();
  });
});
