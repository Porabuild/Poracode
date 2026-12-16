import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../state/appStore";
import { defaultHandoffPrompt } from "@/shared/providerHandoffLaunch";
import { isAutomaticUserMessage } from "@/shared/runtimeItemVisibility";
import { resolveHandoffPrompt, switchThreadProviderInPlace } from "./providerSwitchActions";

function itemTypes(threadId: string): string[] {
  const state = useAppStore.getState();
  return (state.runtimeItemIdsByThread[threadId] ?? []).map(
    (itemId) => state.runtimeItemsByIdByThread[threadId]?.[itemId]?.type ?? "?",
  );
}

describe("switchThreadProviderInPlace", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      pendingThreadLaunches: {},
      pendingLaunchSegments: {},
      pendingLaunchUserMessageItemIds: {},
      pendingLaunchProviderSwitches: {},
      pendingLaunchAutomaticPrompts: {},
      chatScrollToPromptRequests: {},
      chatPromptAnchorIds: {},
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      view: { kind: "home" },
    }));
  });

  function chatThread() {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    return useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "claude-opus-5" },
      prompt: "start the task",
      presentationMode: "gui",
    });
  }

  async function switchToCodex(threadId: string) {
    const thread = useAppStore.getState().threads.find((row) => row.id === threadId)!;
    await switchThreadProviderInPlace({
      thread,
      targetAgentKind: "codex",
      targetConfig: { model: "gpt-5.4" },
      prompt: "keep going",
      segments: undefined,
      handoffContext: { strategy: "thread-transcript" },
      targetLabel: "Codex",
    });
  }

  it("paints the handoff divider and the user's message before the launch is queued", async () => {
    const thread = chatThread();

    await switchToCodex(thread.id);

    // The launch only reaches the supervisor later; without these rows the pane
    // would show a working indicator with nothing above it.
    expect(itemTypes(thread.id)).toEqual(["provider_handoff", "user_message"]);
  });

  it("queues the launch with the ids it painted, so the supervisor's own rows dedupe", async () => {
    const thread = chatThread();

    await switchToCodex(thread.id);

    const state = useAppStore.getState();
    const [handoffItemId, userMessageItemId] = state.runtimeItemIdsByThread[thread.id] ?? [];
    expect(state.pendingLaunchProviderSwitches[thread.id]).toEqual({
      fromAgentKind: "claude",
      handoffItemId,
      contextStrategy: "thread-transcript",
    });
    expect(state.pendingLaunchUserMessageItemIds[thread.id]).toBe(userMessageItemId);
    expect(state.pendingThreadLaunches[thread.id]).toBe("keep going");
  });

  it("records a context-file switch as such, so the supervisor adds no transcript instruction", async () => {
    const thread = chatThread();
    const row = useAppStore.getState().threads.find((candidate) => candidate.id === thread.id)!;

    await switchThreadProviderInPlace({
      thread: row,
      targetAgentKind: "codex",
      targetConfig: { model: "gpt-5.4" },
      prompt: "keep going",
      segments: undefined,
      handoffContext: { strategy: "context-file", extracted: null },
      targetLabel: "Codex",
    });

    expect(useAppStore.getState().pendingLaunchProviderSwitches[thread.id]).toMatchObject({
      contextStrategy: "context-file",
    });
  });
});

describe("switchThreadProviderInPlace without a note", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      pendingThreadLaunches: {},
      pendingLaunchSegments: {},
      pendingLaunchUserMessageItemIds: {},
      pendingLaunchProviderSwitches: {},
      pendingLaunchAutomaticPrompts: {},
      chatScrollToPromptRequests: {},
      chatPromptAnchorIds: {},
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      view: { kind: "home" },
    }));
  });

  function chatThread() {
    const project = useAppStore.getState().addProject({ kind: "windows", path: "C:\\repo" });
    return useAppStore.getState().createThread({
      projectId: project.id,
      agentKind: "claude",
      config: { model: "claude-opus-5" },
      prompt: "start the task",
      presentationMode: "gui",
    });
  }

  function paintedPrompt(threadId: string) {
    const state = useAppStore.getState();
    const itemId = state.pendingLaunchUserMessageItemIds[threadId]!;
    return state.runtimeItemsByIdByThread[threadId]![itemId]!;
  }

  async function switchWith(
    threadId: string,
    prompt: string,
    strategy: "thread-transcript" | "context-file",
  ) {
    const thread = useAppStore.getState().threads.find((row) => row.id === threadId)!;
    await switchThreadProviderInPlace({
      thread,
      targetAgentKind: "codex",
      targetConfig: { model: "gpt-5.4" },
      prompt,
      segments: undefined,
      handoffContext:
        strategy === "thread-transcript"
          ? { strategy }
          : { strategy: "context-file", extracted: null },
      targetLabel: "Codex",
    });
  }

  it.each(["thread-transcript", "context-file"] as const)(
    "sends the %s default on the user's behalf and paints it as automatic",
    async (strategy) => {
      const thread = chatThread();

      await switchWith(thread.id, "   ", strategy);

      const state = useAppStore.getState();
      // The agent still receives the default text.
      expect(state.pendingThreadLaunches[thread.id]).toBe(defaultHandoffPrompt(strategy));
      // The painted row the launch is queued with carries the mark the launch
      // forwards as `automaticPrompt`, and no client shows it as a bubble.
      const painted = paintedPrompt(thread.id);
      expect(painted.payload).toMatchObject({ automatic: true });
      expect(isAutomaticUserMessage(painted)).toBe(true);
      // The mark also travels explicitly, so a launch that paints no row sends it.
      expect(state.pendingLaunchAutomaticPrompts[thread.id]).toBe(true);
      expect(state.chatScrollToPromptRequests[thread.id]).toBeUndefined();
    },
  );

  it("sends an attachment given without a note as the user's own, not automatic", async () => {
    const thread = chatThread();
    const row = useAppStore.getState().threads.find((candidate) => candidate.id === thread.id)!;
    const attachment = { kind: "attachment" as const, path: "/tmp/spec.pdf" };

    await switchThreadProviderInPlace({
      thread: row,
      targetAgentKind: "codex",
      targetConfig: { model: "gpt-5.4" },
      prompt: "",
      segments: [attachment],
      handoffContext: { strategy: "thread-transcript" },
      targetLabel: "Codex",
    });

    const state = useAppStore.getState();
    // The attachment travels with the launch instead of being dropped.
    expect(state.pendingLaunchSegments[thread.id]).toEqual([attachment]);
    expect(isAutomaticUserMessage(paintedPrompt(thread.id))).toBe(false);
    expect(state.pendingLaunchAutomaticPrompts).not.toHaveProperty(thread.id);
  });

  it("leaves a typed note unchanged and visible", async () => {
    const thread = chatThread();

    await switchWith(thread.id, "keep going", "thread-transcript");

    expect(useAppStore.getState().pendingThreadLaunches[thread.id]).toBe("keep going");
    const painted = paintedPrompt(thread.id);
    expect(painted.payload).not.toHaveProperty("automatic");
    expect(isAutomaticUserMessage(painted)).toBe(false);
    expect(useAppStore.getState().pendingLaunchAutomaticPrompts).not.toHaveProperty(thread.id);
    expect(useAppStore.getState().chatScrollToPromptRequests[thread.id]).toBeDefined();
  });
});

describe("resolveHandoffPrompt", () => {
  it("defaults only when the user gave neither a note nor an attachment", () => {
    const strategy = "thread-transcript" as const;
    expect(resolveHandoffPrompt({ prompt: "", segments: undefined, strategy })).toEqual({
      prompt: defaultHandoffPrompt(strategy),
      automatic: true,
    });
    expect(
      resolveHandoffPrompt({
        prompt: " ",
        segments: [{ kind: "text", content: "  " }],
        strategy: "context-file",
      }),
    ).toEqual({ prompt: defaultHandoffPrompt("context-file"), automatic: true });
    expect(resolveHandoffPrompt({ prompt: "go", segments: undefined, strategy })).toEqual({
      prompt: "go",
      automatic: false,
    });
    expect(
      resolveHandoffPrompt({
        prompt: "",
        segments: [{ kind: "attachment", path: "/tmp/a.png" }],
        strategy,
      }),
    ).toEqual({ prompt: "", automatic: false });
  });
});
