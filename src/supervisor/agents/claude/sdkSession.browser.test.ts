import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  McpSetServersResult,
  SDKMessage,
  SDKUserMessage,
  query,
  resolveSettings,
} from "@anthropic-ai/claude-agent-sdk";
import type { ResolvedMcpServer, RuntimeEvent, SessionRef, ThreadConfig } from "@/shared/contracts";
import type { CreateStructuredSessionInput } from "../base";
import { ClaudeSdkSession } from "./sdkSession";
import {
  assistantMessage,
  createClaudeTestQuery,
  flushSdkMessages,
  resultMessage,
} from "./sdkSessionTestHarness";

const sdk = vi.hoisted(() => ({
  query: vi.fn<typeof query>(),
  resolveSettings: vi
    .fn<typeof resolveSettings>()
    .mockResolvedValue({ effective: {}, provenance: {}, sources: [] }),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => sdk);
vi.mock("../binaryResolver", () => ({ resolveAgentBinaryPath: () => "/mock/claude" }));

const mcpFiles = vi.hoisted(() => ({
  /** The `dispose` spy of every config file written, in order. */
  disposals: [] as Mock<() => Promise<boolean>>[],
}));
vi.mock("./sdkMcpConfigFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sdkMcpConfigFile")>();
  return {
    ...actual,
    // Wraps the real file so a test can script `dispose` results; the default removes it.
    writeClaudeMcpConfigFile: async (
      ...args: Parameters<typeof actual.writeClaudeMcpConfigFile>
    ) => {
      const file = await actual.writeClaudeMcpConfigFile(...args);
      const dispose = vi.fn<() => Promise<boolean>>(() => file.dispose());
      mcpFiles.disposals.push(dispose);
      return { path: file.path, dispose };
    },
  };
});

const config: ThreadConfig = { model: "sonnet" };
const chrome: ResolvedMcpServer = {
  id: "chrome",
  name: "chrome",
  transport: {
    type: "http",
    url: "http://127.0.0.1:12345/mcp?threadId=browser-test",
    headers: { Authorization: "Bearer fixture" },
  },
  timeoutMs: 30_000,
};
const sessions: ClaudeSdkSession[] = [];

const toggles: { mock: { calls: readonly unknown[] } }[] = [];

function attachMcpControls(runtime: object) {
  const setMcpServers = vi.fn<ReturnType<typeof query>["setMcpServers"]>().mockResolvedValue({
    added: [],
    removed: [],
    errors: {},
  });
  const reconnectMcpServer = vi
    .fn<ReturnType<typeof query>["reconnectMcpServer"]>()
    .mockResolvedValue(undefined);
  // The CLI persists a toggle into `disabledMcpServers` in the user's
  // ~/.claude.json project entry, so no session path may reach it.
  const toggleMcpServer = vi
    .fn<ReturnType<typeof query>["toggleMcpServer"]>()
    .mockImplementation(() => {
      throw new Error("toggleMcpServer must never be called");
    });
  const mcpServerStatus = vi
    .fn<ReturnType<typeof query>["mcpServerStatus"]>()
    .mockResolvedValue([]);
  Object.assign(runtime, { setMcpServers, reconnectMcpServer, toggleMcpServer, mcpServerStatus });
  toggles.push(toggleMcpServer);
  return { setMcpServers, reconnectMcpServer, toggleMcpServer, mcpServerStatus };
}

async function createSession(
  input: Partial<CreateStructuredSessionInput> = {},
  initialization?: Promise<unknown>,
) {
  const fake = createClaudeTestQuery();
  if (initialization) {
    Object.assign(fake.runtime, { initializationResult: () => initialization });
  }
  const { setMcpServers, reconnectMcpServer, toggleMcpServer } = attachMcpControls(fake.runtime);
  sdk.query.mockReturnValue(fake.runtime);
  const session = await ClaudeSdkSession.create({
    threadId: "browser-test",
    projectLocation: { kind: "posix", path: "/fixture" },
    config,
    presentationMode: "gui",
    ...input,
  });
  sessions.push(session);
  const sessionId = await session.openThread(input.config ?? config, input.sessionRef);
  const queryInput = sdk.query.mock.calls.at(-1)![0];
  return {
    session,
    sessionId,
    fake,
    setMcpServers,
    reconnectMcpServer,
    toggleMcpServer,
    queryInput,
  };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  mcpFiles.disposals.length = 0;
  for (const toggle of toggles.splice(0)) {
    if (toggle.mock.calls.length > 0) throw new Error("toggleMcpServer was called");
  }
  vi.clearAllMocks();
  sdk.resolveSettings.mockReset().mockResolvedValue({ effective: {}, provenance: {}, sources: [] });
});

const chromeConfig = {
  chrome: {
    type: "http",
    url: chrome.transport.type === "http" ? chrome.transport.url : "",
    headers: { Authorization: "Bearer fixture" },
    timeout: 30_000,
  },
};

function mcpConfigPath(h: { queryInput: { options?: { extraArgs?: Record<string, unknown> } } }) {
  return h.queryInput.options?.extraArgs?.["mcp-config"] as string | undefined;
}

describe("Claude SDK browser access", () => {
  it("hands MCP servers to the CLI at spawn through a private file, not argv", async () => {
    const h = await createSession({ mcpServers: [chrome] }, new Promise<never>(() => {}));
    const path = mcpConfigPath(h)!;
    expect(path).toEqual(expect.stringContaining("mcp.json"));
    expect(h.queryInput.options).not.toHaveProperty("mcpServers");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: chromeConfig });
    expect(JSON.stringify(h.queryInput.options?.extraArgs)).not.toContain("fixture");
  });

  it.skipIf(process.platform === "win32")("keeps the MCP file to its owner", async () => {
    const h = await createSession({ mcpServers: [chrome] }, new Promise<never>(() => {}));
    expect(statSync(mcpConfigPath(h)!).mode & 0o777).toBe(0o600);
  });

  it("does not register unchanged spawn-time servers at initialization or on later turns", async () => {
    const h = await createSession(
      { mcpServers: [chrome], resolveMcpServersForTurn: async () => [chrome] },
      new Promise<never>(() => {}),
    );
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    await h.session.startTurn("Reply without tools", config);
    await inputs.next();
    h.fake.output.write({
      type: "system",
      subtype: "init",
      session_id: h.sessionId,
    } as unknown as SDKMessage);
    await flushSdkMessages();
    expect(h.setMcpServers).not.toHaveBeenCalled();
    expect(h.toggleMcpServer).not.toHaveBeenCalled();
    await h.session.startTurn("Another reply", config);
    expect((await inputs.next()).value.message.content).toBe("Another reply");
    expect(h.setMcpServers).not.toHaveBeenCalled();
  });

  it("spawns a resumed session with its servers and sends none before the first prompt", async () => {
    const sessionRef: SessionRef = {
      providerSessionId: "33333333-3333-4333-8333-333333333333",
      discoveredAt: "2026-05-14T00:00:00.000Z",
    };
    const h = await createSession(
      { mcpServers: [chrome], resolveMcpServersForTurn: async () => [chrome], sessionRef },
      new Promise<never>(() => {}),
    );
    expect(h.sessionId).toBe(sessionRef.providerSessionId);
    expect(h.queryInput.options).toMatchObject({
      resume: sessionRef.providerSessionId,
      env: { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0" },
    });
    expect(h.queryInput.options).not.toHaveProperty("mcpServers");
    expect(JSON.parse(readFileSync(mcpConfigPath(h)!, "utf8"))).toEqual({
      mcpServers: chromeConfig,
    });
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const delivered = vi.fn<(result: IteratorResult<SDKUserMessage>) => void>();
    const next = inputs.next().then(delivered);
    await h.session.startTurn("Continue the conversation", config);
    await next;
    expect(delivered.mock.calls[0]![0].value.message.content).toBe("Continue the conversation");
    expect(h.setMcpServers).not.toHaveBeenCalled();
    expect(h.toggleMcpServer).not.toHaveBeenCalled();
  });

  it("streams a reply while the spawned servers are still connecting", async () => {
    const h = await createSession({
      mcpServers: [chrome],
      resolveMcpServersForTurn: async () => [chrome],
    });
    const onRuntimeEvent = vi.fn<(event: RuntimeEvent) => void>();
    h.session.setListener({
      onUpdate: vi.fn<() => void>(),
      onRuntimeEvent,
      onClose: vi.fn<() => void>(),
      onError: vi.fn<() => void>(),
    });
    await h.session.startTurn("Reply without tools", config);
    h.fake.output.write(assistantMessage(h.sessionId, "fast-reply"));
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();
    expect(onRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "content.delta", delta: "fast-reply" }),
    );
    expect(onRuntimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn.completed" }),
    );
    expect(h.setMcpServers).not.toHaveBeenCalled();
  });

  it("starts without waiting for MCP when ToolSearch can find the tools", async () => {
    const h = await createSession({ mcpServers: [chrome] });
    expect(h.queryInput.options?.env).toMatchObject({ CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0" });
  });

  it("keeps an explicit startup wait instead of overriding it", async () => {
    const h = await createSession({
      mcpServers: [chrome],
      env: { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "5000" },
    });
    expect(h.queryInput.options?.env).toMatchObject({ CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "5000" });
  });

  it("sets no startup wait for a thread without MCP servers", async () => {
    const h = await createSession();
    expect(h.queryInput.options?.env).not.toHaveProperty("CLAUDE_CODE_MCP_STARTUP_WAIT_MS");
    expect(mcpConfigPath(h)).toBeUndefined();
    expect(h.queryInput.options).not.toHaveProperty("mcpServers");
  });

  it.each([
    ["environment", { env: { ENABLE_TOOL_SEARCH: "false" } }, false],
    ["native settings", {}, true],
  ])(
    "still delivers MCP at spawn but waits for it at startup with %s",
    async (_source, input, viaSettings) => {
      if (viaSettings) {
        sdk.resolveSettings.mockResolvedValueOnce({
          effective: { env: { ENABLE_TOOL_SEARCH: "false" } },
          provenance: {},
          sources: [],
        });
      }
      const h = await createSession(
        { mcpServers: [chrome], ...input },
        new Promise<never>(() => {}),
      );
      expect(existsSync(mcpConfigPath(h)!)).toBe(true);
      expect(h.queryInput.options?.env).not.toHaveProperty("CLAUDE_CODE_MCP_STARTUP_WAIT_MS");
    },
  );

  it("delivers MCP through the private file for a Windows launch too", async () => {
    const h = await createSession({
      projectLocation: { kind: "windows", path: "C:\\repo" },
      mcpServers: [chrome],
    });
    const path = mcpConfigPath(h)!;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: chromeConfig });
    expect(h.queryInput.options).not.toHaveProperty("mcpServers");
  });

  it("passes WSL servers inline because the file's host path would not resolve there", async () => {
    const h = await createSession({
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/fixture",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\fixture",
      },
      mcpServers: [chrome],
    });
    expect(mcpConfigPath(h)).toBeUndefined();
    expect(h.queryInput.options?.mcpServers).toEqual(chromeConfig);
  });

  it("deletes the file once the CLI has initialized, and again at most once on dispose", async () => {
    const initialized = Promise.withResolvers<{ commands: never[] }>();
    const h = await createSession({ mcpServers: [chrome] }, initialized.promise);
    const path = mcpConfigPath(h)!;
    expect(existsSync(path)).toBe(true);
    initialized.resolve({ commands: [] });
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
    await h.session.dispose();
    expect(existsSync(path)).toBe(false);
  });

  it("deletes the file when initialization fails", async () => {
    const initialized = Promise.withResolvers<never>();
    const h = await createSession({ mcpServers: [chrome] }, initialized.promise);
    const path = mcpConfigPath(h)!;
    initialized.reject(new Error("CLI exited"));
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
  });

  it("deletes the file on dispose before the CLI initializes", async () => {
    const h = await createSession({ mcpServers: [chrome] }, new Promise<never>(() => {}));
    const path = mcpConfigPath(h)!;
    expect(existsSync(path)).toBe(true);
    await h.session.dispose();
    expect(existsSync(path)).toBe(false);
  });

  it("gives a restarted query its own file and deletes only the retired query's", async () => {
    const sized: ThreadConfig = { model: "sonnet", contextSize: "1m" };
    const h = await createSession(
      { mcpServers: [chrome], config: sized },
      new Promise<never>(() => {}),
    );
    const first = mcpConfigPath(h)!;
    const second = createClaudeTestQuery();
    Object.assign(second.runtime, { initializationResult: () => new Promise<never>(() => {}) });
    sdk.query.mockReturnValue(second.runtime);
    await h.session.startTurn("Resize", { ...sized, contextSize: "400k" });
    expect(sdk.query).toHaveBeenCalledTimes(2);
    const next = mcpConfigPath({ queryInput: sdk.query.mock.calls.at(-1)![0] })!;
    expect(next).not.toBe(first);
    expect(JSON.parse(readFileSync(next, "utf8"))).toEqual({ mcpServers: chromeConfig });
    expect(existsSync(first)).toBe(false);
    await h.session.dispose();
    expect(existsSync(next)).toBe(false);
  });

  it("keeps a file whose removal failed at retirement and removes it again on dispose", async () => {
    const sized: ThreadConfig = { model: "sonnet", contextSize: "1m" };
    const initialized = Promise.withResolvers<{ commands: never[] }>();
    const h = await createSession({ mcpServers: [chrome], config: sized }, initialized.promise);
    const path = mcpConfigPath(h)!;
    const [firstDispose] = mcpFiles.disposals;
    expect(firstDispose).toBeDefined();
    // Both the init-time removal and the retirement-time removal fail.
    firstDispose!.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    initialized.resolve({ commands: [] });
    await vi.waitFor(() => expect(firstDispose).toHaveBeenCalledTimes(1));
    expect(existsSync(path)).toBe(true);

    const second = createClaudeTestQuery();
    Object.assign(second.runtime, { initializationResult: () => new Promise<never>(() => {}) });
    sdk.query.mockReturnValue(second.runtime);
    await h.session.startTurn("Resize", { ...sized, contextSize: "400k" });
    expect(sdk.query).toHaveBeenCalledTimes(2);
    expect(firstDispose).toHaveBeenCalledTimes(2);
    expect(existsSync(path)).toBe(true);

    await h.session.dispose();
    expect(firstDispose).toHaveBeenCalledTimes(3);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(mcpConfigPath({ queryInput: sdk.query.mock.calls.at(-1)![0] })!)).toBe(false);
  });

  it("restarts a query with the servers the last turn resolved, not the launch snapshot", async () => {
    const docs: ResolvedMcpServer = { ...chrome, id: "docs", name: "docs" };
    const sized: ThreadConfig = { model: "sonnet", contextSize: "1m" };
    const h = await createSession(
      {
        mcpServers: [chrome],
        resolveMcpServersForTurn: async () => [chrome, docs],
        config: sized,
      },
      new Promise<never>(() => {}),
    );
    expect(JSON.parse(readFileSync(mcpConfigPath(h)!, "utf8"))).toEqual({
      mcpServers: chromeConfig,
    });
    await h.session.startTurn("Add the docs server", sized);
    // The first change takes the spawned server over alongside the new one.
    expect(h.setMcpServers).toHaveBeenCalledExactlyOnceWith({
      ...chromeConfig,
      docs: chromeConfig.chrome,
    });
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();

    const second = createClaudeTestQuery();
    Object.assign(second.runtime, { initializationResult: () => new Promise<never>(() => {}) });
    const secondMcp = attachMcpControls(second.runtime);
    sdk.query.mockReturnValue(second.runtime);
    await h.session.startTurn("Resize", { ...sized, contextSize: "400k" });
    expect(sdk.query).toHaveBeenCalledTimes(2);
    const restarted = { queryInput: sdk.query.mock.calls.at(-1)![0] };
    expect(JSON.parse(readFileSync(mcpConfigPath(restarted)!, "utf8"))).toEqual({
      mcpServers: { ...chromeConfig, docs: chromeConfig.chrome },
    });
    expect(restarted.queryInput.options).not.toHaveProperty("mcpServers");
    expect(secondMcp.setMcpServers).not.toHaveBeenCalled();
    expect(secondMcp.toggleMcpServer).not.toHaveBeenCalled();
    expect(h.toggleMcpServer).not.toHaveBeenCalled();
  });

  it("does not apply MCP or sandbox controls after Stop during server resolution", async () => {
    const resolved = Promise.withResolvers<readonly ResolvedMcpServer[]>();
    const resolve = vi
      .fn<NonNullable<CreateStructuredSessionInput["resolveMcpServersForTurn"]>>()
      .mockReturnValue(resolved.promise);
    const h = await createSession({ resolveMcpServersForTurn: resolve });
    const start = h.session.startTurn("Cancelled launch", {
      ...config,
      approvalPolicy: "bypassPermissions",
    });
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    await h.session.interruptTurn();
    resolved.resolve([chrome]);
    await start;
    expect(h.setMcpServers).not.toHaveBeenCalled();
    expect(h.fake.setPermissionMode).not.toHaveBeenCalled();
    expect(h.fake.applyFlagSettings).not.toHaveBeenCalled();
  });

  it("waits for Chrome connection before admitting a native steer", async () => {
    const connected = Promise.withResolvers<McpSetServersResult>();
    const resolve = vi
      .fn<NonNullable<CreateStructuredSessionInput["resolveMcpServersForTurn"]>>()
      .mockResolvedValue([]);
    const h = await createSession({ resolveMcpServersForTurn: resolve });
    h.fake.output.write({
      type: "system",
      subtype: "init",
      session_id: h.sessionId,
      capabilities: ["interrupt_cancel_queued_v1"],
    } as unknown as SDKMessage);
    await flushSdkMessages();
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    await h.session.startTurn("First turn", config);
    await inputs.next();
    resolve.mockResolvedValue([chrome]);
    h.setMcpServers.mockReturnValueOnce(connected.promise);
    const delivered = vi.fn<(result: IteratorResult<SDKUserMessage>) => void>();
    const next = inputs.next().then(delivered);
    const steer = h.session.steerTurn("Use Chrome during this turn", config);
    await vi.waitFor(() => expect(h.setMcpServers).toHaveBeenCalledOnce());
    expect(delivered).not.toHaveBeenCalled();
    connected.resolve({ added: ["chrome"], removed: [], errors: {} });
    await steer;
    await next;
    expect(delivered.mock.calls[0]![0].value.message.content).toBe("Use Chrome during this turn");
  });

  it("cancels a native steer while its MCP resolution is pending", async () => {
    const resolved = Promise.withResolvers<readonly ResolvedMcpServer[]>();
    const resolve = vi
      .fn<NonNullable<CreateStructuredSessionInput["resolveMcpServersForTurn"]>>()
      .mockResolvedValue([]);
    const h = await createSession({ resolveMcpServersForTurn: resolve });
    h.fake.output.write({
      type: "system",
      subtype: "init",
      session_id: h.sessionId,
      capabilities: ["interrupt_cancel_queued_v1"],
    } as unknown as SDKMessage);
    await flushSdkMessages();
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    await h.session.startTurn("First turn", config);
    await inputs.next();
    resolve.mockReturnValueOnce(resolved.promise);
    const steer = h.session.steerTurn("Cancelled browser steer", config);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    await h.session.interruptTurn();
    resolved.resolve([chrome]);
    await steer;
    expect(h.setMcpServers).not.toHaveBeenCalled();
    await h.session.startTurn("After Stop", config);
    expect((await inputs.next()).value.message.content).toBe("After Stop");
  });

  it("keeps a retry out of the prompt stream until the failed server reconnects", async () => {
    const h = await createSession({ resolveMcpServersForTurn: async () => [chrome] });
    h.setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { chrome: "connection refused" },
    });
    await expect(h.session.startTurn("First failure", config)).rejects.toThrow(
      "Could not connect MCP servers: chrome",
    );
    h.reconnectMcpServer.mockRejectedValueOnce(new Error("still disconnected"));
    await expect(h.session.startTurn("Failed reconnect", config)).rejects.toThrow(
      "Could not connect MCP servers: chrome",
    );
    await h.session.startTurn("Connected retry", config);
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await inputs.next()).value.message.content).toBe("Connected retry");
    expect(h.reconnectMcpServer).toHaveBeenCalledTimes(2);
  });

  it("connects newly enabled Chrome before delivering input to an existing session", async () => {
    const connected = Promise.withResolvers<McpSetServersResult>();
    const resolveMcpServersForTurn = vi
      .fn<NonNullable<CreateStructuredSessionInput["resolveMcpServersForTurn"]>>()
      .mockResolvedValue([chrome]);
    // A saved thread from before Chrome was enabled has no chromeMcp flag or server.
    const h = await createSession({ resolveMcpServersForTurn });
    h.setMcpServers.mockReturnValueOnce(connected.promise);
    const prompt = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const delivered = vi.fn<(result: IteratorResult<SDKUserMessage>) => void>();
    const next = prompt.next().then(delivered);
    const start = h.session.startTurn("Use Chrome", config);
    await flushSdkMessages();
    expect(h.setMcpServers).toHaveBeenCalledExactlyOnceWith({
      chrome: { ...chrome.transport, timeout: chrome.timeoutMs },
    });
    expect(delivered).not.toHaveBeenCalled();
    connected.resolve({ added: ["chrome"], removed: [], errors: {} });
    await start;
    await next;
    expect(delivered.mock.calls[0]![0].value.message.content).toBe("Use Chrome");

    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();
    await h.session.startTurn("Use Chrome again", config);
    expect(h.setMcpServers).toHaveBeenCalledTimes(1);
    expect(sdk.query).toHaveBeenCalledOnce();

    resolveMcpServersForTurn.mockResolvedValue([]);
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();
    await h.session.startTurn("Chrome is disabled", config);
    expect(h.setMcpServers).toHaveBeenLastCalledWith({});
  });

  it("does not deliver a browser prompt after a failed connection and retries on the next turn", async () => {
    const h = await createSession({ resolveMcpServersForTurn: async () => [chrome] });
    h.setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { chrome: "connection refused" },
    });
    await expect(h.session.startTurn("Failed browser prompt", config)).rejects.toThrow(
      "Could not connect MCP servers: chrome",
    );
    await h.session.startTurn("Retry browser prompt", config);
    // The set was already sent; the retry redials the failed server instead of resending it.
    expect(h.setMcpServers).toHaveBeenCalledOnce();
    expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("chrome");
    const prompt = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await prompt.next()).value.message.content).toBe("Retry browser prompt");
  });

  it("switches an initially ordinary session to Bypass and back without replacing the query", async () => {
    const ordinary: ThreadConfig = { ...config, approvalPolicy: "default" };
    const bypass: ThreadConfig = { ...config, approvalPolicy: "bypassPermissions" };
    const h = await createSession({ config: ordinary });
    expect(h.queryInput.options).toMatchObject({
      permissionMode: "default",
      allowDangerouslySkipPermissions: true,
    });
    expect(h.queryInput.options).not.toHaveProperty("sandbox");
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();

    await h.session.startTurn("Use ordinary permissions", ordinary);
    expect((await inputs.next()).value.message.content).toBe("Use ordinary permissions");
    expect(h.fake.setPermissionMode).not.toHaveBeenCalled();
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();

    await h.session.startTurn("Launch Chromium in Bypass", bypass);
    expect(h.fake.setPermissionMode).toHaveBeenNthCalledWith(1, "bypassPermissions");
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: { enabled: false } });
    expect((await inputs.next()).value.message.content).toBe("Launch Chromium in Bypass");
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();

    await h.session.startTurn("Restore ordinary permissions", ordinary);
    expect(h.fake.setPermissionMode).toHaveBeenNthCalledWith(2, "default");
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: null });
    expect((await inputs.next()).value.message.content).toBe("Restore ordinary permissions");
    expect(sdk.query).toHaveBeenCalledOnce();
  });

  it("overrides an inherited sandbox only in Bypass and restores it when leaving Bypass", async () => {
    const bypass: ThreadConfig = { ...config, approvalPolicy: "bypassPermissions" };
    const h = await createSession({ config: bypass });
    expect(h.queryInput.options).toMatchObject({
      settingSources: ["user", "project", "local"],
    });
    expect(h.queryInput.options).not.toHaveProperty("sandbox");
    await h.session.startTurn("Launch Chromium", bypass);
    expect(h.fake.setPermissionMode).toHaveBeenCalledExactlyOnceWith("bypassPermissions");
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: { enabled: false } });
    expect(h.fake.setPermissionMode.mock.invocationCallOrder[0]).toBeLessThan(
      h.fake.applyFlagSettings.mock.invocationCallOrder[0]!,
    );
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();
    await h.session.startTurn("Use ordinary permissions", config);
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: null });
    h.fake.output.write(resultMessage(h.sessionId));
    await flushSdkMessages();
    await h.session.startTurn("Use Bypass again", bypass);
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: { enabled: false } });
  });

  it("confirms an initial Bypass choice before overriding the sandbox or admitting input", async () => {
    const bypass: ThreadConfig = { ...config, approvalPolicy: "bypassPermissions" };
    const h = await createSession({ config: bypass });
    expect(h.queryInput.options).not.toHaveProperty("sandbox");
    h.fake.setPermissionMode.mockRejectedValueOnce(new Error("Bypass disabled by settings"));
    await expect(h.session.startTurn("Refused Bypass launch", bypass)).rejects.toThrow(
      "Bypass disabled by settings",
    );
    expect(h.fake.applyFlagSettings).not.toHaveBeenCalledWith(
      expect.objectContaining({ sandbox: expect.anything() }),
    );

    await h.session.startTurn("Retry after permission confirmation", bypass);
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await inputs.next()).value.message.content).toBe("Retry after permission confirmation");
    expect(h.fake.setPermissionMode).toHaveBeenCalledTimes(2);
    expect(sdk.query).toHaveBeenCalledOnce();
  });

  it.each([
    ["default", "bypassPermissions"],
    ["bypassPermissions", "default"],
  ])("does not change the sandbox or deliver input when %s → %s is refused", async (from, to) => {
    const selected: ThreadConfig = { ...config, approvalPolicy: to };
    const h = await createSession({ config: { ...config, approvalPolicy: from } });
    const inputs = (h.queryInput.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const delivered = vi.fn<(result: IteratorResult<SDKUserMessage>) => void>();
    const next = inputs.next().then(delivered);
    h.fake.setPermissionMode.mockRejectedValueOnce(new Error("Permission mode unavailable"));

    await expect(h.session.startTurn("Refused change", selected)).rejects.toThrow(
      "Permission mode unavailable",
    );
    expect(delivered).not.toHaveBeenCalled();
    expect(h.fake.applyFlagSettings).not.toHaveBeenCalledWith(
      expect.objectContaining({ sandbox: expect.anything() }),
    );

    await h.session.startTurn("Retry after refusal", selected);
    await next;
    expect(delivered.mock.calls[0]![0].value.message.content).toBe("Retry after refusal");
    expect(h.fake.setPermissionMode).toHaveBeenCalledTimes(2);
    expect(sdk.query).toHaveBeenCalledOnce();
  });

  it.each(["default", "auto", "acceptEdits", "dontAsk"])(
    "preserves saved sandbox settings in %s mode",
    async (approvalPolicy) => {
      const h = await createSession({ config: { ...config, approvalPolicy } });
      expect(h.queryInput.options).not.toHaveProperty("sandbox");
    },
  );

  it("disables the saved sandbox in Plan + Bypass and restores it in Plan + Auto", async () => {
    const plan = { ...config, mode: "plan" as const, approvalPolicy: "bypassPermissions" };
    const h = await createSession({ config: plan });
    expect(h.queryInput.options).not.toHaveProperty("sandbox");
    await h.session.startTurn("Plan a browser task", plan);
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: { enabled: false } });
    expect(h.fake.setPermissionMode.mock.invocationCallOrder[0]).toBeLessThan(
      h.fake.applyFlagSettings.mock.invocationCallOrder[0]!,
    );
    await h.session.startTurn("Plan with native checks", { ...plan, approvalPolicy: "auto" });
    expect(h.fake.applyFlagSettings).toHaveBeenCalledWith({ sandbox: null });
  });
});
