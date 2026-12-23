/**
 * The real Claude session behind the real sidecar loop, with only the SDK query
 * replaced: what it maps must reach the host unchanged.
 */
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent } from "@/shared/contracts";
// The driver imports the session lazily; load it here so no test waits on that.
import "@/supervisor/agents/claude/sdkSession";
import { createProductionSidecarDriver } from "./productionDriver";
import { runSidecarLoop, SIDECAR_PROTOCOL_VERSION, type SidecarEvent } from "./sidecarEntry";

const mockSdk = vi.hoisted(() => ({ query: vi.fn<(input: unknown) => Query>() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockSdk.query }));
vi.mock("../agents/binaryResolver", () => ({ resolveAgentBinaryPath: () => "/fixture/claude" }));
// A real probe would start the user's login shell.
vi.mock("../agents/base/processRuntime", async () => ({
  ...(await vi.importActual<typeof import("../agents/base/processRuntime")>(
    "../agents/base/processRuntime",
  )),
  primeProjectShellEnv: async () => undefined,
}));
vi.mock("../agents/base", async () => ({
  ...(await vi.importActual<typeof import("../agents/base")>("../agents/base")),
  getProjectShellEnv: () => ({}),
}));

function fakeQuery() {
  const queued: SDKMessage[] = [];
  let resolveNext: ((result: IteratorResult<SDKMessage>) => void) | undefined;
  const done = async (): Promise<IteratorResult<SDKMessage>> => ({ done: true, value: undefined });
  const resolved = async () => undefined;
  const runtime = {
    next(): Promise<IteratorResult<SDKMessage>> {
      const value = queued.shift();
      if (value) return Promise.resolve({ done: false, value });
      return new Promise((resolve) => {
        resolveNext = resolve;
      });
    },
    return: done,
    [Symbol.asyncIterator]() {
      return this;
    },
    interrupt: vi.fn<() => Promise<void>>(resolved),
    close: () => resolveNext?.({ done: true, value: undefined }),
    setPermissionMode: async (mode: string) => ({ mode }),
    setModel: resolved,
    setMaxThinkingTokens: resolved,
    applyFlagSettings: resolved,
    initializationResult: async () => ({ commands: [] }),
    supportedCommands: async () => [],
    supportedModels: async () => [],
    getContextUsage: async () => ({ categories: [], totalTokens: 0, maxTokens: 200_000 }),
    backgroundTasks: async () => true,
  };
  return {
    runtime: runtime as unknown as Query,
    interrupt: runtime.interrupt,
    emit(message: Record<string, unknown>) {
      const value = { session_id: "claude-session", ...message } as unknown as SDKMessage;
      const resolve = resolveNext;
      resolveNext = undefined;
      if (resolve) resolve({ done: false, value });
      else queued.push(value);
    },
  };
}

function assistant(uuid: string, content: unknown[], parent: string | null = null) {
  return {
    type: "assistant",
    uuid,
    parent_tool_use_id: parent,
    message: { id: uuid, role: "assistant", content },
  };
}

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: "tool_use",
  id,
  name,
  input,
});

function toolResult(id: string, parent: string | null = null) {
  return {
    type: "user",
    uuid: `result-${id}`,
    parent_tool_use_id: parent,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
  };
}

const success = { type: "result", subtype: "success" };

async function startClaude() {
  const query = fakeQuery();
  mockSdk.query.mockReturnValue(query.runtime);
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: SidecarEvent[] = [];
  let pending = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) frames.push(JSON.parse(line) as SidecarEvent);
  });
  const loop = runSidecarLoop(input, output, createProductionSidecarDriver());
  const send = (frame: unknown) => input.write(`${JSON.stringify(frame)}\n`);
  send({ type: "hello", protocolVersion: SIDECAR_PROTOCOL_VERSION, clientVersion: "test" });
  send({
    type: "start_session",
    sessionId: "s",
    threadId: "thread",
    providerId: "claude",
    cwd: "/work",
  });
  const events = () =>
    frames.flatMap((frame) => (frame.type === "runtime_event" ? [frame.event] : []));
  await vi.waitFor(() =>
    expect(frames).toContainEqual({ type: "session_started", sessionId: "s" }),
  );
  return {
    query,
    frames,
    events,
    send,
    async close() {
      send({ type: "shutdown" });
      await loop;
    },
  };
}

type Claude = Awaited<ReturnType<typeof startClaude>>;

async function prompt(claude: Claude, text: string) {
  claude.send({ type: "send_prompt", sessionId: "s", turnId: "host-turn", prompt: text });
  await vi.waitFor(() =>
    expect(claude.frames).toContainEqual(
      expect.objectContaining({ type: "session_status", status: "working" }),
    ),
  );
}

async function turnEnd(claude: Claude) {
  await vi.waitFor(() =>
    expect(claude.frames).toContainEqual(expect.objectContaining({ type: "turn_completed" })),
  );
}

function started(events: RuntimeEvent[]) {
  return events.filter(
    (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
      event.type === "item.started",
  );
}

describe("Claude events through the sidecar", () => {
  it("keeps sub-agents, plan, tool types and compaction of a host turn", async () => {
    const claude = await startClaude();
    await prompt(claude, "/compact");
    claude.query.emit({
      type: "system",
      subtype: "compact_boundary",
      uuid: "compacted",
      compact_metadata: { trigger: "manual", pre_tokens: 1000 },
    });
    claude.query.emit(
      assistant("parent", [
        toolUse("agent", "Agent", { description: "explore", subagent_type: "general-purpose" }),
      ]),
    );
    claude.query.emit({
      type: "system",
      subtype: "task_started",
      uuid: "task",
      task_id: "task-1",
      tool_use_id: "agent",
      subagent_type: "general-purpose",
    });
    claude.query.emit(assistant("child", [{ type: "text", text: "child prose" }], "agent"));
    claude.query.emit(
      assistant("child-tool", [toolUse("child-read", "Read", { file_path: "a.ts" })], "agent"),
    );
    claude.query.emit(toolResult("child-read", "agent"));
    claude.query.emit(toolResult("agent"));
    claude.query.emit(
      assistant("tools", [
        toolUse("bash", "Bash", { command: "ls" }),
        toolUse("edit", "Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }),
        toolUse("search", "WebSearch", { query: "rust" }),
        toolUse("mcp", "mcp__docs__lookup", { q: "x" }),
        toolUse("todo", "TodoWrite", {
          todos: [{ content: "step one", status: "pending", activeForm: "doing" }],
        }),
      ]),
    );
    for (const id of ["bash", "edit", "search", "mcp", "todo"]) claude.query.emit(toolResult(id));
    claude.query.emit(assistant("answer", [{ type: "text", text: "parent answer" }]));
    claude.query.emit(success);
    await turnEnd(claude);

    const events = claude.events();
    const items = started(events);
    expect(items.map((item) => item.itemType)).toEqual(
      expect.arrayContaining(["command_execution", "file_change", "web_search", "mcp_tool_call"]),
    );
    expect(items.map((item) => item.itemType)).toContain("plan");
    expect(items.map((item) => item.itemType)).not.toContain("user_message");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        payload: expect.objectContaining({ name: "ContextCompaction" }),
      }),
    );

    // Sub-agent prose stays under its parent tool and out of the answer.
    const parentOf = new Map(items.map((item) => [item.itemId, item.parentItemId]));
    const textOf = (parent: string | undefined) =>
      events
        .flatMap((event) =>
          event.type === "content.delta" &&
          event.stream === "assistant_text" &&
          parentOf.get(event.itemId) === parent
            ? [event.delta]
            : [],
        )
        .join("");
    expect(textOf("agent")).toBe("child prose");
    expect(textOf(undefined)).toBe("parent answer");
    expect(items.filter((item) => item.parentItemId === "agent").length).toBeGreaterThan(1);

    // The host announced the turn, so only its completion comes back, once.
    expect(events.filter((event) => event.type === "turn.started")).toEqual([]);
    expect(events.filter((event) => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ turnId: "host-turn", state: "completed" }),
    ]);
    expect(claude.frames.filter((frame) => frame.type === "turn_completed")).toHaveLength(1);
    await claude.close();
  });

  it("reports the turn Claude starts by itself after a background task", async () => {
    const claude = await startClaude();
    await prompt(claude, "run it in the background");
    claude.query.emit(assistant("first", [{ type: "text", text: "started" }]));
    claude.query.emit(success);
    await turnEnd(claude);
    const before = claude.events().length;

    claude.query.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: "tasks",
      tasks: [{ task_id: "bg", task_type: "local_bash", description: "build" }],
    });
    claude.query.emit(assistant("wake", [{ type: "text", text: "the build finished" }]));
    claude.query.emit(assistant("wake-tool", [toolUse("cat", "Bash", { command: "cat log" })]));
    claude.query.emit(toolResult("cat"));
    claude.query.emit(success);
    await vi.waitFor(() =>
      expect(
        claude
          .events()
          .slice(before)
          .filter((event) => event.type === "turn.completed"),
      ).toHaveLength(1),
    );

    const own = claude.events().slice(before);
    const opened = own.find((event) => event.type === "turn.started");
    expect(opened).toMatchObject({ type: "turn.started" });
    const turnId = (opened as { turnId: string }).turnId;
    expect(turnId).not.toBe("host-turn");
    expect(own).toContainEqual(expect.objectContaining({ type: "background_tasks.changed" }));
    expect(own).toContainEqual(
      expect.objectContaining({ type: "content.delta", delta: "the build finished" }),
    );
    expect(started(own).map((item) => item.itemType)).toContain("command_execution");
    expect(own).toContainEqual(expect.objectContaining({ type: "turn.completed", turnId }));
    // No host request is waiting on it.
    expect(claude.frames.filter((frame) => frame.type === "turn_completed")).toHaveLength(1);
    await claude.close();
  });

  it("interrupts a turn Claude started by itself", async () => {
    const claude = await startClaude();
    await prompt(claude, "wake me");
    claude.query.emit(success);
    await turnEnd(claude);
    claude.query.emit(assistant("wake", [{ type: "text", text: "waking" }]));
    await vi.waitFor(() =>
      expect(claude.events().some((event) => event.type === "turn.started")).toBe(true),
    );
    const opened = claude.events().find((event) => event.type === "turn.started");

    claude.send({ type: "cancel", sessionId: "s", turnId: "host-turn" });
    claude.send({
      type: "cancel",
      sessionId: "s",
      turnId: (opened as { turnId: string }).turnId,
    });
    await vi.waitFor(() => expect(claude.query.interrupt).toHaveBeenCalledTimes(1));
    claude.query.emit({ type: "result", subtype: "error_during_execution", errors: [] });
    await claude.close();
    // The stale id of the finished host turn interrupts nothing.
    expect(claude.query.interrupt).toHaveBeenCalledTimes(1);
  });
});
