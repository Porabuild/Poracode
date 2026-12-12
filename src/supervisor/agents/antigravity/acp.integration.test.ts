import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInstanceConfig, ProjectLocation } from "@/shared/contracts";
import {
  ANTIGRAVITY_ACP_SESSION_BEHAVIOR,
  applyAntigravityAcpStatus,
  createAntigravityAcpRuntime,
} from "./acp";
import { ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND } from "./acpGoals";
import { defaultAntigravityCapabilities } from "./detection";

const FIXTURE = fileURLToPath(new URL("../acp/fixtures/fake-acp-agent.mjs", import.meta.url));
const roots: string[] = [];

function projectLocation(): ProjectLocation {
  return process.platform === "win32"
    ? { kind: "windows", path: process.cwd() }
    : { kind: "posix", path: process.cwd() };
}

function acpInstance(env: Record<string, string> = {}): AgentInstanceConfig {
  return {
    id: "antigravity-acp",
    driver: "acp-generic",
    displayName: "Google Antigravity",
    version: "1.0.0",
    config: {
      binary: process.execPath,
      args: [FIXTURE],
      env,
      cwd: "project",
      authMode: "none",
    },
  };
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function listener() {
  return {
    onClose: vi.fn<() => void>(),
    onError: vi.fn<(message: string) => void>(),
    onUpdate: vi.fn<(update: unknown) => void>(),
    onRuntimeEvent: vi.fn<(event: unknown) => void>(),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Antigravity official ACP runtime", () => {
  it.concurrent("preserves ACP 1.4 base models and native reasoning efforts", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-4-argon,gemini-3.8-flash",
        FAKE_REASONING_EFFORT: "1",
        FAKE_EFFORTS: "low,medium,high",
      }),
    )!;

    const status = await adapter.detectInstall?.({
      envKind: process.platform === "win32" ? "windows" : "posix",
    });

    expect(status?.capabilities).toMatchObject({
      models: [{ id: "gemini-4-argon" }, { id: "gemini-3.8-flash" }],
      efforts: ["low", "medium", "high"],
      defaultEffort: "low",
      modelEfforts: {
        "gemini-4-argon": ["low", "medium", "high"],
        "gemini-3.8-flash": ["low", "medium", "high"],
      },
      modelDefaultEfforts: {
        "gemini-4-argon": "low",
        "gemini-3.8-flash": "low",
      },
    });
  }, 100_000);

  it.concurrent("keeps collapsing legacy ACP model-per-effort catalogs", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-3.7-flash-high,gemini-3.7-flash-low",
      }),
    )!;
    const status = await adapter.detectInstall?.({
      envKind: process.platform === "win32" ? "windows" : "posix",
    });

    expect(status?.capabilities).toMatchObject({
      models: [{ id: "gemini-3.7-flash" }],
      modelEfforts: { "gemini-3.7-flash": ["Low", "High"] },
      defaultEffort: "Low",
    });
  }, 100_000);

  it.concurrent("probes server-owned modes/models/resume and appends synthetic Bypass Permissions when missing", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-pro,gemini-flash",
        FAKE_SESSION_RESUME_CAPABILITY: "1",
      }),
    )!;

    const status = await adapter.detectInstall?.({
      envKind: process.platform === "win32" ? "windows" : "posix",
    });
    const gui = status?.capabilities;

    expect(status).toMatchObject({
      installed: true,
      version: "1.0.0",
    });
    expect(gui?.models.map((model) => model.id)).toEqual(["gemini-pro", "gemini-flash"]);
    expect(gui?.modes).toEqual(["agent"]);
    expect(gui?.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "never", label: "Bypass Permissions" },
    ]);
    expect(gui?.supportsResume).toBe(true);

    const merged = applyAntigravityAcpStatus(
      {
        kind: "antigravity",
        label: "Antigravity",
        installed: true,
        authState: "authenticated",
        capabilities: defaultAntigravityCapabilities,
      },
      status!,
    );
    expect(merged.capabilities.presentationCapabilities?.gui).toMatchObject({
      defaultApprovalPolicy: "never",
      bypassPermissions: { approvalPolicy: "never" },
      threadTitleCommands: [ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND],
    });
  }, 70_000);

  it.concurrent("creates, resumes, cancels, and cleans up Chat through the shared ACP session", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-acp-session-"));
    try {
      const resumeMarker = join(root, "resume.txt");
      const promptMarker = join(root, "prompt.txt");
      const cancelMarker = join(root, "cancel.txt");
      const adapter = createAntigravityAcpRuntime(
        acpInstance({
          FAKE_SESSION_RESUME_CAPABILITY: "1",
          FAKE_SESSION_OPEN_MARKER: resumeMarker,
          FAKE_HANG_PROMPT: "1",
          FAKE_PROMPT_MARKER: promptMarker,
          FAKE_CANCEL_MARKER: cancelMarker,
        }),
      )!;
      const sessionRef = {
        providerSessionId: "existing-antigravity-session",
        discoveredAt: new Date().toISOString(),
      };
      const session = await adapter.createStructuredSession?.({
        threadId: "antigravity-thread",
        projectLocation: projectLocation(),
        config: { model: "gemini-pro" },
        sessionRef,
        presentationMode: "gui",
        baseSpawnEnv: { FAKE_BASE_ENV: "preserved" },
      });
      expect(session).toBeDefined();
      expect((session as unknown as { behavior: unknown }).behavior).toEqual({
        ...ANTIGRAVITY_ACP_SESSION_BEHAVIOR,
        // The built-in `agy acp` server reports real context-window occupancy
        // in its prompt usage (live-verified on agy 1.5.18), so the runtime
        // overrides the base constant's `promptUsageReportsContext` to true.
        promptUsageReportsContext: true,
      });
      session!.setListener(listener());

      try {
        await session!.activate?.();
        await expect(session!.openThread?.({ model: "gemini-pro" }, sessionRef)).resolves.toBe(
          sessionRef.providerSessionId,
        );
        expect(await readFile(resumeMarker, "utf8")).toBe("session/resume");

        const turn = session!.startTurn?.("hello", { model: "gemini-pro" });
        await waitForFile(promptMarker);
        await session!.interruptTurn?.();
        await turn;
        expect(await readFile(cancelMarker, "utf8")).toBe("fake-session-1");
      } finally {
        await session!.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("goes idle at the background-wait stderr signal while the prompt stays held", async () => {
    // agy_acp_server keeps session/prompt unresolved while background tasks
    // run (STATE_WAITING_FOR_TASKS); the fixture reproduces the captured wire:
    // background command + reply + stderr diagnostic, then a late terminal
    // tool_call_update and end_turn.
    const adapter = createAntigravityAcpRuntime(acpInstance({ FAKE_BACKGROUND_HOLD_MS: "1500" }))!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-bg-hold",
      projectLocation: projectLocation(),
      config: { model: "gemini-pro" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      await session!.openThread?.({ model: "gemini-pro" });
      const turn = session!.startTurn?.("run the server in the background", {
        model: "gemini-pro",
      });

      // The thread must go idle on the stderr signal, well before the held
      // prompt resolves — and the turn must complete exactly once.
      await vi.waitFor(
        () => {
          expect(sessionListener.onUpdate).toHaveBeenCalledWith({
            status: "idle",
            attention: "none",
          });
        },
        { timeout: 5_000 },
      );
      const completedTurns = () =>
        sessionListener.onRuntimeEvent.mock.calls
          .map(([event]) => event as { type?: string })
          .filter((event) => event.type === "turn.completed");
      expect(completedTurns()).toHaveLength(1);

      await turn;
      expect(completedTurns()).toHaveLength(1);
      // The background command row received its late terminal update.
      expect(sessionListener.onRuntimeEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "item.completed",
          payload: expect.objectContaining({ status: "success" }),
        }),
      );
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("goes idle from the parent transcript when the server publishes no turn signal", async () => {
    // agy_acp_server 1.4.1+ logs STATE_WAITING_FOR_TASKS at debug level, so at
    // default verbosity the stderr signal never arrives (verified on 1.5.2).
    // The fixture reproduces that wire; the waiting state is on disk instead.
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-acp-hold-"));
    roots.push(root);
    // The bridge resolves ~/.gemini/antigravity-acp/brain from the home dir.
    const homeKeys = process.platform === "win32" ? ["USERPROFILE"] : ["HOME"];
    const previousHome = homeKeys.map((key) => [key, process.env[key]] as const);
    for (const key of homeKeys) process.env[key] = root;
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_BACKGROUND_HOLD_MS: "12000",
        FAKE_BACKGROUND_HOLD_NO_SIGNAL: "1",
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-bg-hold-transcript",
      projectLocation: projectLocation(),
      config: { model: "gemini-pro" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);
    try {
      await session!.activate?.();
      await session!.openThread?.({ model: "gemini-pro" });
      session!
        .startTurn?.("run the server in the background", {
          model: "gemini-pro",
        })
        .catch(() => undefined);
      // The recorded 1.5.2 waiting shape for the fixture's session id.
      const transcript = join(
        root,
        ".gemini",
        "antigravity-acp",
        "brain",
        "fake-session-1",
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
      await mkdir(dirname(transcript), { recursive: true });
      await writeFile(
        transcript,
        [
          {
            step_index: 0,
            type: "USER_INPUT",
            status: "DONE",
            content: "run the server in the background",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: "node server.js" } }],
          },
          {
            step_index: 2,
            type: "RUN_COMMAND",
            status: "RUNNING",
            content: "started",
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Started the task in the background.",
          },
        ]
          .map((step) => `${JSON.stringify(step)}\n`)
          .join(""),
      );
      // Held by the transcript detector (~2.5 s), long before the 12 s prompt resolves.
      await vi.waitFor(
        () => {
          expect(sessionListener.onUpdate).toHaveBeenCalledWith({
            status: "idle",
            attention: "none",
          });
        },
        { timeout: 8_000 },
      );
      const completedTurns = () =>
        sessionListener.onRuntimeEvent.mock.calls
          .map(([event]) => event as { type?: string })
          .filter((event) => event.type === "turn.completed");
      expect(completedTurns()).toHaveLength(1);
    } finally {
      await session!.dispose();
      for (const [key, value] of previousHome) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 30_000);

  it("captures Antigravity diagnostics without flooding the parent console", async () => {
    const stderrMarker = "ANTIGRAVITY_CUMULATIVE_STREAM";
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const adapter = createAntigravityAcpRuntime(acpInstance({ FAKE_STDERR_TEXT: stderrMarker }))!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-stderr",
      projectLocation: projectLocation(),
      config: { model: "gemini-pro" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();

    try {
      await vi.waitFor(() =>
        expect((session as unknown as { stderrChunks: string[] }).stderrChunks.join("")).toContain(
          stderrMarker,
        ),
      );
      expect(consoleLog).not.toHaveBeenCalledWith(
        "[acp stderr]",
        expect.stringContaining(stderrMarker),
      );
    } finally {
      await session!.dispose();
      consoleLog.mockRestore();
    }
  });

  it("reports UsageUpdate and prompt usage as context occupancy and records per-call spend", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-4-hydrogen",
        FAKE_PROMPT_USAGE_UPDATES: JSON.stringify([
          { used: 195_000, size: 1_000_000 },
          { used: 210_000, size: 1_000_000 },
        ]),
        FAKE_PROMPT_RESPONSE_USAGES: JSON.stringify([
          {
            inputTokens: 891_788,
            outputTokens: 21_813,
            thoughtTokens: 8_704,
            cachedReadTokens: 2_016_794,
            cachedWriteTokens: 0,
            totalTokens: 2_930_395,
          },
          {
            inputTokens: 12_000,
            outputTokens: 500,
            thoughtTokens: 100,
            cachedReadTokens: 197_500,
            cachedWriteTokens: 0,
            totalTokens: 210_000,
          },
        ]),
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-usage",
      projectLocation: projectLocation(),
      config: { model: "gemini-4-hydrogen" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      await session!.openThread?.({ model: "gemini-4-hydrogen" });
      await session!.startTurn?.("first turn with many tool calls", {
        model: "gemini-4-hydrogen",
      });
      await session!.startTurn?.("short follow-up turn", {
        model: "gemini-4-hydrogen",
      });

      const events = sessionListener.onRuntimeEvent.mock.calls.map(
        ([event]) => event as { type?: string; usage?: Record<string, unknown> },
      );
      const contextEvents = events.filter((event) => event.type === "context.updated");
      expect(contextEvents.map((event) => event.usage)).toEqual([
        // The usage_update notification is pure occupancy against the 1 MiB window.
        { usedTokens: 195_000, maxTokens: 1_000_000 },
        // `promptUsageReportsContext` is true for the built-in server: the
        // prompt response usage is real context occupancy too, so it lands as
        // a second context event per turn carrying the token breakdown (the
        // response itself reports no window size). Zero cache-write rows are
        // dropped from the breakdown.
        {
          usedTokens: 2_930_395,
          breakdown: [
            { id: "input", label: "Input", tokens: 891_788 },
            { id: "output", label: "Output", tokens: 21_813 },
            { id: "reasoning", label: "Reasoning", tokens: 8_704 },
            { id: "cache-read", label: "Cache read", tokens: 2_016_794 },
          ],
        },
        { usedTokens: 210_000, maxTokens: 1_000_000 },
        {
          usedTokens: 210_000,
          breakdown: [
            { id: "input", label: "Input", tokens: 12_000 },
            { id: "output", label: "Output", tokens: 500 },
            { id: "reasoning", label: "Reasoning", tokens: 100 },
            { id: "cache-read", label: "Cache read", tokens: 197_500 },
          ],
        },
      ]);

      const spentEvents = events.filter((event) => event.type === "usage.spent");
      expect(
        spentEvents.map((event) => ({
          counterKind: event.usage?.counterKind,
          counter: event.usage?.counter,
          tokens: event.usage?.tokens,
        })),
      ).toEqual([
        {
          counterKind: "per-call",
          counter: 2_930_395,
          tokens: {
            input: 891_788,
            output: 21_813,
            cacheRead: 2_016_794,
            cacheWrite: 0,
          },
        },
        {
          counterKind: "per-call",
          counter: 210_000,
          tokens: {
            input: 12_000,
            output: 500,
            cacheRead: 197_500,
            cacheWrite: 0,
          },
        },
      ]);
      expect(new Set(spentEvents.map((event) => event.usage?.sampleId)).size).toBe(2);
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("preserves synthetic never bypass across config updates, auto-approves permissions, maps update_steps, and completes /goal turns", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-acp-e2e-"));
    roots.push(root);
    const promptMarker = join(root, "prompt.txt");
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-pro",
        FAKE_HANG_PROMPT: "1",
        FAKE_PROMPT_MARKER: promptMarker,
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-e2e-caps",
      projectLocation: projectLocation(),
      config: { model: "gemini-pro", approvalPolicy: "never" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      const sessionId = await session!.openThread?.({
        model: "gemini-pro",
        approvalPolicy: "never",
      });
      expect(sessionId).toBe("fake-session-1");

      const internal = session as unknown as {
        currentConfig: { approvalPolicy?: string };
        handleSessionUpdate: (notification: unknown) => void;
        handlePermissionRequest: (request: unknown) => Promise<unknown>;
      };
      expect(internal.currentConfig.approvalPolicy).toBe("never");

      // Server echoes native "default" in config_option_update alongside Antigravity's native modes:
      // synthetic "never" must survive without demoting the thread config.
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [
                { value: "default", name: "Default" },
                { value: "accept-edits", name: "Accept edits" },
                { value: "auto", name: "Auto" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        },
      });
      expect(internal.currentConfig.approvalPolicy).toBe("never");

      // Permission prompt arrives while synthetic "never" is active -> auto-approved without needs_approval.
      const decision = await internal.handlePermissionRequest({
        sessionId: "fake-session-1",
        toolCall: {
          toolCallId: "perm-cmd-1",
          title: "Run echo ok",
          kind: "execute",
          status: "pending",
        },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      expect(decision).toMatchObject({
        outcome: { outcome: "selected", optionId: "allow_once" },
      });

      const turn = session!.startTurn?.("/goal Ship ACP fixes", {
        model: "gemini-pro",
        approvalPolicy: "never",
      });
      await waitForFile(promptMarker);

      // Simulate agy acp two-frame update_steps followed by assistant completion carrying <!-- GOAL_COMPLETE -->.
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "plan-1",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: {},
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "plan-1",
          status: "completed",
          rawInput: {
            steps: [{ title: "Verify wire pipeline", status: "done" }],
          },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All set! <!-- GOAL_COMPLETE -->" },
        },
      });
      await session!.interruptTurn?.();
      await turn;

      const events = sessionListener.onRuntimeEvent.mock.calls.map(
        ([event]) => event as Record<string, unknown>,
      );
      expect(
        events.some(
          (event) => event.type === "session.attention" && event["attention"] === "needs_approval",
        ),
      ).toBe(false);
      expect(
        events.some((event) => event.type === "item.started" && event["itemType"] === "tool_call"),
      ).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "item.started",
          itemType: "plan",
          payload: {
            steps: [{ step: "Verify wire pipeline", status: "completed" }],
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "item.updated",
          payload: expect.objectContaining({
            action: "updated",
            objective: "Ship ACP fixes",
            status: "complete",
          }),
        }),
      );
      const deltas = events
        .filter((event) => event.type === "content.delta")
        .map((event) => event["delta"])
        .join("");
      expect(deltas).toBe("All set! ");
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("keeps agent mode and Bypass Permissions intact across Orchestrator exit_plan_mode and enter_plan_mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-acp-phase-"));
    roots.push(root);
    const promptMarker = join(root, "prompt.txt");
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-pro-orchestrator-neon",
        FAKE_HANG_PROMPT: "1",
        FAKE_PROMPT_MARKER: promptMarker,
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-orchestrator-phase",
      projectLocation: projectLocation(),
      config: {
        model: "gemini-pro-orchestrator-neon",
        mode: "agent",
        approvalPolicy: "never",
      },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      const sessionId = await session!.openThread?.({
        model: "gemini-pro-orchestrator-neon",
        mode: "agent",
        approvalPolicy: "never",
      });
      expect(sessionId).toBe("fake-session-1");

      const internal = session as unknown as {
        currentConfig: { mode?: string; approvalPolicy?: string };
        handleSessionUpdate: (notification: unknown) => void;
        handlePermissionRequest: (request: unknown) => Promise<unknown>;
      };

      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [
                { value: "default", name: "Default" },
                { value: "accept-edits", name: "Accept edits" },
                { value: "auto", name: "Auto" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        },
      });
      expect(internal.currentConfig).toMatchObject({
        mode: "agent",
        approvalPolicy: "never",
      });

      const turn = session!.startTurn?.("Implement change", {
        model: "gemini-pro-orchestrator-neon",
        mode: "agent",
        approvalPolicy: "never",
      });
      await waitForFile(promptMarker);

      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "phase-exit-1",
          name: "exit_plan_mode",
          title: "Run exit_plan_mode",
          kind: "other",
          status: "in_progress",
          rawInput: { plan: "# Plan\n1. Implement\n2. Verify" },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "phase-exit-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Plan mode is off." } }],
        },
      });

      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "phase-enter-1",
          name: "enter_plan_mode",
          title: "Run enter_plan_mode",
          kind: "other",
          status: "in_progress",
          rawInput: { reason: "Plan review due" },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "phase-enter-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Plan mode is on." } }],
        },
      });

      expect(internal.currentConfig).toMatchObject({
        mode: "agent",
        approvalPolicy: "never",
      });
      for (const [update] of sessionListener.onUpdate.mock.calls) {
        const config = (update as { config?: { mode?: string } }).config;
        expect(config?.mode).not.toBe("plan");
      }

      const decision = await internal.handlePermissionRequest({
        sessionId: "fake-session-1",
        toolCall: {
          toolCallId: "perm-git-diff",
          title: "git diff",
          kind: "execute",
          status: "pending",
        },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      expect(decision).toMatchObject({
        outcome: { outcome: "selected", optionId: "allow_once" },
      });

      await session!.interruptTurn?.();
      await turn;

      const events = sessionListener.onRuntimeEvent.mock.calls.map(
        ([event]) => event as Record<string, unknown>,
      );
      const startedToolCalls = events.filter(
        (event) => event.type === "item.started" && event.itemType === "tool_call",
      );
      expect(startedToolCalls).toContainEqual(
        expect.objectContaining({
          type: "item.started",
          itemType: "tool_call",
          payload: expect.objectContaining({
            name: "plan_handoff",
            title: "Plan handoff",
            args: { plan: "# Plan\n1. Implement\n2. Verify" },
          }),
        }),
      );
      expect(startedToolCalls).toContainEqual(
        expect.objectContaining({
          type: "item.started",
          itemType: "tool_call",
          payload: expect.objectContaining({
            name: "plan_review",
            title: "Plan review",
            args: { reason: "Plan review due" },
          }),
        }),
      );
      for (const event of startedToolCalls) {
        const name = (event.payload as { name?: string } | undefined)?.name;
        expect(["exit_plan_mode", "ExitPlanMode", "enter_plan_mode"]).not.toContain(name);
      }
      expect(
        events.some(
          (event) =>
            event.type === "request.opened" ||
            (event.type === "session.attention" && event["attention"] === "needs_approval"),
        ),
      ).toBe(false);
    } finally {
      await session!.dispose();
    }
  }, 30_000);
});
