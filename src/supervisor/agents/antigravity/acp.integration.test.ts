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

  it.concurrent("probes server-owned modes/models/resume and appends synthetic Trusted when missing", async () => {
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
      { id: "never", label: "Trusted" },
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
      expect((session as unknown as { behavior: unknown }).behavior).toEqual(
        ANTIGRAVITY_ACP_SESSION_BEHAVIOR,
      );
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

  it("keeps UsageUpdate as context occupancy and records PromptResponse.usage as per-call spend", async () => {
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
        // Only usage_update reports true context occupancy against the 1 MiB window.
        // result.usage sums tokens across every step in the turn and must never
        // overwrite the thread's Context window gauge.
        { usedTokens: 195_000, maxTokens: 1_000_000 },
        { usedTokens: 210_000, maxTokens: 1_000_000 },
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

  it("preserves never bypass on native Turbo across config updates, maps update_steps, and completes /goal turns", async () => {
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

      // Bypass runs on `agy acp --dangerously-skip-permissions` (Antigravity's
      // Turbo): the server approves tools itself, so leaving Bypass needs a
      // relaunch while staying on it does not.
      expect(
        session!.requiresRestartForConfig?.(
          { model: "gemini-pro", approvalPolicy: "never" },
          undefined,
        ),
      ).toBe(false);
      expect(
        session!.requiresRestartForConfig?.(
          { model: "gemini-pro", approvalPolicy: "default" },
          undefined,
        ),
      ).toBe(true);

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

  it("tracks daemon, schedule, and overflow WaitMsBeforeAsync background tasks and drains on completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-bg-tasks-"));
    roots.push(root);
    const promptMarker = join(root, "prompt.txt");
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-4-neon",
        FAKE_HANG_PROMPT: "1",
        FAKE_PROMPT_MARKER: promptMarker,
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-bg-tasks",
      projectLocation: projectLocation(),
      config: { model: "gemini-4-neon" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      await session!.openThread?.({ model: "gemini-4-neon" });

      const internal = session as unknown as {
        handleSessionUpdate(n: unknown): void;
      };

      const startTurn = session!.startTurn?.(
        "launch daemon, schedule timer, and overflow async command",
        {
          model: "gemini-4-neon",
        },
      );
      await waitForFile(promptMarker);

      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "daemon-1",
          name: "run_command",
          kind: "execute",
          status: "in_progress",
          rawInput: {
            CommandLine: "bun run dev:server",
            IsDaemon: true,
            WaitMsBeforeAsync: 500,
            toolSummary: "Start dev server daemon",
          },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "schedule-1",
          name: "schedule",
          title: "Run schedule",
          kind: "other",
          status: "in_progress",
          rawInput: {
            DurationSeconds: 120,
            Prompt: "Check CI status",
          },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "async-1",
          name: "run_command",
          kind: "execute",
          status: "in_progress",
          rawInput: {
            CommandLine: "bun run verify",
            WaitMsBeforeAsync: 5000,
            toolSummary: "Run verification suite",
          },
        },
      });

      expect(session!.getBackgroundTasks?.()).toEqual([
        expect.objectContaining({
          taskId: "daemon-1",
          kind: "command",
          category: "command",
          description: "Start dev server daemon",
          command: "bun run dev:server",
        }),
        expect.objectContaining({
          taskId: "schedule-1",
          kind: "other",
          category: "monitor",
          description: "Timer (2m): Check CI status",
        }),
      ]);

      // Model resumes while async-1 is still in_progress -> overflows to dock.
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Waiting on background verification." },
        },
      });

      expect(session!.getBackgroundTasks?.()).toEqual([
        expect.objectContaining({ taskId: "daemon-1", category: "command" }),
        expect.objectContaining({ taskId: "schedule-1", category: "monitor" }),
        expect.objectContaining({
          taskId: "async-1",
          kind: "command",
          category: "command",
          description: "Run verification suite",
          command: "bun run verify",
        }),
      ]);

      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "schedule-1",
          status: "completed",
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "async-1",
          status: "failed",
          rawOutput: { output: "failed", exit_code: 1 },
        },
      });
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-1",
          status: "completed",
          rawOutput: { output: "stopped", exit_code: 0 },
        },
      });

      expect(session!.getBackgroundTasks?.()).toEqual([]);

      await session!.interruptTurn?.();
      await startTurn;

      const bgEvents = sessionListener.onRuntimeEvent.mock.calls
        .map(([event]) => event as { type?: string; tasks?: unknown[] })
        .filter((event) => event.type === "background_tasks.changed");
      expect(bgEvents.at(-1)?.tasks).toEqual([]);
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("emits zero context.updated events while recording usage.spent when usage_update is omitted", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_MODELS: "gemini-4-hydrogen",
        FAKE_PROMPT_RESPONSE_USAGES: JSON.stringify([
          {
            inputTokens: 1_200,
            outputTokens: 300,
            thoughtTokens: 50,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            totalTokens: 1_500,
          },
        ]),
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-usage-no-update",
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
      await session!.startTurn?.("short turn without usage_update", {
        model: "gemini-4-hydrogen",
      });

      const events = sessionListener.onRuntimeEvent.mock.calls.map(
        ([event]) => event as { type?: string; usage?: Record<string, unknown> },
      );
      expect(events.filter((event) => event.type === "context.updated")).toEqual([]);
      expect(
        events
          .filter((event) => event.type === "usage.spent")
          .map((event) => ({
            counterKind: event.usage?.counterKind,
            counter: event.usage?.counter,
            tokens: event.usage?.tokens,
          })),
      ).toEqual([
        {
          counterKind: "per-call",
          counter: 1_500,
          tokens: {
            input: 1_200,
            output: 300,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
      ]);
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("keeps one live plan with in_progress steps across background-wait hold, orphan idle, and two-frame update_steps completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "poracode-antigravity-plan-hold-"));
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
      threadId: "antigravity-plan-hold",
      projectLocation: projectLocation(),
      config: { model: "gemini-pro-orchestrator-neon", approvalPolicy: "never" },
      presentationMode: "gui",
    });
    expect(session).toBeDefined();
    const sessionListener = listener();
    session!.setListener(sessionListener);

    try {
      await session!.activate?.();
      await session!.openThread?.({
        model: "gemini-pro-orchestrator-neon",
        approvalPolicy: "never",
      });

      const internal = session as unknown as {
        handleSessionUpdate(notification: unknown): void;
        holdTurnForBackgroundWork(): void;
      };

      const turn = session!.startTurn?.("run background smoke check with plan", {
        model: "gemini-pro-orchestrator-neon",
        approvalPolicy: "never",
      });
      await waitForFile(promptMarker);

      vi.useFakeTimers();
      try {
        // Initial two-frame update_steps: Step 1 in_progress, Step 2 pending.
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps-1",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "completed",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "in_progress" },
                { title: "Run verification", status: "pending" },
              ],
            },
          },
        });
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-1",
            name: "update_steps",
            title: "Run update_steps",
            status: "completed",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "in_progress" },
                { title: "Run verification", status: "pending" },
              ],
            },
          },
        });

        // Background daemon + schedule trigger turn hold.
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "daemon-plan-1",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            rawInput: {
              CommandLine: "node scripts/smoke.mjs",
              IsDaemon: true,
              toolSummary: "Launch smoke daemon",
            },
          },
        });
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "sched-plan-1",
            name: "schedule",
            title: "Run schedule",
            kind: "other",
            status: "in_progress",
            rawInput: { DurationSeconds: 60, Prompt: "Check smoke daemon" },
          },
        });
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Started daemon and scheduled check." },
          },
        });

        internal.holdTurnForBackgroundWork();

        const planEvents = () =>
          sessionListener.onRuntimeEvent.mock.calls
            .map(
              ([event]) =>
                event as {
                  type?: string;
                  itemType?: string;
                  itemId?: string;
                  payload?: { steps?: Array<{ step: string; status: string }> };
                },
            )
            .filter(
              (event) =>
                event.itemType === "plan" ||
                (event.itemId !== undefined && event.itemId.startsWith("plan-")),
            );

        expect(planEvents().filter((event) => event.type === "item.started")).toHaveLength(1);
        const planItemId = planEvents()[0]!.itemId!;
        expect(planEvents().some((event) => event.type === "item.completed")).toBe(false);

        // Wake up after timer during held prompt: two-frame update_steps advances Step 1 -> done, Step 2 -> in_progress.
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps-2",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "done" },
                { title: "Run verification", status: "in_progress" },
              ],
            },
          },
        });
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-2",
            status: "completed",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "done" },
                { title: "Run verification", status: "in_progress" },
              ],
            },
          },
        });

        expect(planEvents().filter((event) => event.type === "item.started")).toHaveLength(1);
        expect(planEvents().at(-1)).toMatchObject({
          type: "item.updated",
          itemId: planItemId,
          payload: {
            steps: [
              { step: "Capture before screenshot", status: "completed" },
              { step: "Run verification", status: "in_progress" },
            ],
          },
        });

        // Orphan turn idles for >20s while prompt is still held -> plan must NOT complete or drop in_progress.
        vi.advanceTimersByTime(20_001);
        expect(planEvents().some((event) => event.type === "item.completed")).toBe(false);

        // Final two-frame all-done update_steps emits exactly ONE item.completed and no duplicate plan item.
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps-3",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "completed",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "done" },
                { title: "Run verification", status: "done" },
              ],
            },
          },
        });
        internal.handleSessionUpdate({
          sessionId: "fake-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "steps-3",
            name: "update_steps",
            title: "Run update_steps",
            status: "completed",
            rawInput: {
              steps: [
                { title: "Capture before screenshot", status: "done" },
                { title: "Run verification", status: "done" },
              ],
            },
          },
        });

        expect(planEvents().filter((event) => event.type === "item.started")).toHaveLength(1);
        expect(planEvents().filter((event) => event.type === "item.completed")).toEqual([
          expect.objectContaining({
            type: "item.completed",
            itemId: planItemId,
            payload: {
              steps: [
                { step: "Capture before screenshot", status: "completed" },
                { step: "Run verification", status: "completed" },
              ],
            },
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }

      await session!.interruptTurn?.();
      await turn;
    } finally {
      await session!.dispose();
    }
  }, 30_000);

  it("delivers steerTurn immediately during an orphan wakeup over a held background prompt", async () => {
    const adapter = createAntigravityAcpRuntime(
      acpInstance({
        FAKE_AGENT_NAME: "Antigravity ACP Server",
        FAKE_BACKGROUND_HOLD_MS: "12000",
        FAKE_HOLD_STEER_SUPERSEDES: "1",
        FAKE_HOLD_STEER_REPLY: "STEER_DURING_HOLD_OK",
      }),
    )!;
    const session = await adapter.createStructuredSession?.({
      threadId: "antigravity-hold-steer",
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
      expect(session!.steerTurn).toBeTypeOf("function");

      const turn1 = session!.startTurn?.("launch background command", { model: "gemini-pro" });
      await vi.waitFor(
        () => {
          expect(sessionListener.onUpdate).toHaveBeenCalledWith({
            status: "idle",
            attention: "none",
          });
        },
        { timeout: 5_000 },
      );

      // Simulate an autonomous wakeup (orphan turn) while the held prompt is still open.
      const internal = session as unknown as {
        handleSessionUpdate(notification: unknown): void;
      };
      internal.handleSessionUpdate({
        sessionId: "fake-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking background status..." },
        },
      });
      expect(sessionListener.onUpdate.mock.calls.at(-1)).toEqual([
        { status: "working", attention: "working" },
      ]);

      // Steer must deliver and settle well before the 12s FAKE_BACKGROUND_HOLD_MS expires.
      const steerStart = Date.now();
      await session!.steerTurn?.("steer now", { model: "gemini-pro" });
      await turn1;
      expect(Date.now() - steerStart).toBeLessThan(5_000);

      const deltas = sessionListener.onRuntimeEvent.mock.calls
        .map(([event]) => event as { type?: string; delta?: unknown })
        .filter((event) => event.type === "content.delta")
        .map((event) => String(event.delta ?? ""))
        .join("");
      expect(deltas).toContain("STEER_DURING_HOLD_OK");
      expect(sessionListener.onUpdate.mock.calls.at(-1)).toEqual([
        { status: "idle", attention: "none" },
      ]);
    } finally {
      await session!.dispose();
    }
  }, 30_000);
});
