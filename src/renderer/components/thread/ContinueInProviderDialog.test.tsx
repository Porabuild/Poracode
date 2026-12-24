import { extractContextPayloadSchema } from "@/shared/contracts/git";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useCurrentComposerImageTarget } from "../composer/composerImageTargets";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/components/providers/bootstrap";
import type { AgentStatus, Thread } from "@/shared/contracts";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ContinueInProviderDialog } from "./ContinueInProviderDialog";

type DialogProps = Parameters<typeof ContinueInProviderDialog>[0];

const layout = vi.hoisted(() => ({ compact: false }));

const { bridge } = vi.hoisted(() => ({
  bridge: {
    platform: "win32" as const,
    extractContext: vi.fn<(input: unknown) => Promise<unknown>>(),
    cancelExtractContext: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    searchProjectFiles: vi
      .fn<() => Promise<{ entries: unknown[]; totalIndexed: number }>>()
      .mockResolvedValue({ entries: [], totalIndexed: 0 }),
  },
}));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("../../bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isDevApp: () => false,
  isCompactClientSurface: () => false,
}));

const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  agentKind: "claude",
  config: { model: "claude-opus-5" },
  title: "Incident triage",
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  presentationMode: "gui",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

function agent(
  kind: string,
  label: string,
  mode: "gui" | "terminal",
  capabilityOverrides?: Record<string, unknown>,
): AgentStatus {
  return {
    kind,
    label,
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: [{ id: `${kind}-model`, label: `${kind} model` }],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: mode === "gui" ? "server" : "terminal",
      presentationMode: mode,
      presentationModes: [mode],
      ...capabilityOverrides,
    },
  } as unknown as AgentStatus;
}

function renderDialog(overrides: {
  thread?: Partial<Thread>;
  installedAgents?: AgentStatus[];
  lastDraftConfig?: DialogProps["lastDraftConfig"];
  pickFiles?: DialogProps["pickFiles"];
}) {
  const onContinue = vi.fn<DialogProps["onContinue"]>();
  render(
    <AppProvider>
      <ContinueInProviderDialog
        isOpen
        thread={{ ...thread, ...overrides.thread }}
        projectLocation={{ kind: "windows", path: "C:\\repo" }}
        installedAgents={
          overrides.installedAgents ?? [
            agent("claude", "Claude", "gui"),
            agent("codex", "Codex", "terminal"),
          ]
        }
        {...(overrides.lastDraftConfig ? { lastDraftConfig: overrides.lastDraftConfig } : {})}
        {...(overrides.pickFiles ? { pickFiles: overrides.pickFiles } : {})}
        onClose={() => {}}
        onContinue={onContinue}
      />
    </AppProvider>,
  );
  return onContinue;
}

function seedRuntimeItems(items: readonly RuntimeChatItem[]) {
  useAppStore.setState({
    runtimeItemIdsByThread: { [thread.id]: items.map((item) => item.id) },
    runtimeItemsByIdByThread: {
      [thread.id]: Object.fromEntries(items.map((item) => [item.id, item])),
    },
  } as never);
}

async function pressSwitch() {
  fireEvent.click(await screen.findByRole("button", { name: "Switch" }));
}

/** The app-wide usage entry that makes `popular-model` the most-used codex selection. */
function popularModelUsage(count: number) {
  return {
    agentKind: "codex",
    modelId: "popular-model",
    effort: "high",
    fast: false,
    count,
    lastUsedAt: 10,
  };
}

describe("ContinueInProviderDialog handoff flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    layout.compact = false;
    bridge.extractContext.mockResolvedValue({
      summary: "extracted",
      sourceProvider: "claude",
      sourceSessionId: "session-1",
      extractedAt: "2026-09-01T00:00:00.000Z",
    });
    useSharedSettings.setState({
      hiddenModels: {},
      providerConfigs: {},
      providerModelPreferences: {},
      disabledBuiltInMcpServers: {},
      disabledBuiltInMcpTools: {},
    } as never);
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      threadMentionToolsAvailableByThreadId: {},
    } as never);
    useRemoteServersStore.setState({ servers: [], runtime: {} });
  });

  it.each(["gui", "terminal"] as const)(
    "loads the selected remote target's commands in the %s handoff composer",
    async (mode) => {
      const remoteThread = { ...thread, agentKind: "codex", remoteServerId: "handoff-host" };
      const statuses = [agent("codex", "Codex", "gui"), agent("claude", "Claude", mode)];
      const commands = [{ id: "goal", label: "goal", description: "Set a goal" }];
      let resolveCatalog!: (value: { kind: string; commands: typeof commands }) => void;
      const agentSlashCommands = vi.fn<RemoteDesktopClient["agentSlashCommands"]>(
        () => new Promise((resolve) => (resolveCatalog = resolve)),
      );
      const previousFactory = useRemoteServersStore.getState().clientFactory;
      useRemoteServersStore.setState({
        clientFactory: () =>
          ({ setTokenLifecycle: () => {}, agentSlashCommands }) as unknown as RemoteDesktopClient,
        servers: [
          {
            desktopId: "handoff-host",
            label: "Remote",
            endpoint: `http://handoff-catalog-${mode}.test/`,
            accessToken: "token",
            scopes: [],
          },
        ],
        runtime: {
          "handoff-host": {
            status: "online",
            projects: [],
            threads: [],
            agentStatuses: { windows: statuses, wsl: [], updatedAt: "now" },
          },
        },
      });
      function RemoteHandoff() {
        const installedAgents = useRemoteServersStore(
          (state) => state.runtime["handoff-host"]!.agentStatuses!.windows,
        );
        return (
          <AppProvider>
            <ContinueInProviderDialog
              isOpen
              thread={remoteThread}
              projectLocation={{ kind: "posix", path: "/repo", remoteServerId: "handoff-host" }}
              installedAgents={installedAgents}
              onClose={() => {}}
              onContinue={() => {}}
            />
          </AppProvider>
        );
      }
      const view = render(<RemoteHandoff />);
      try {
        await waitFor(() => expect(agentSlashCommands).toHaveBeenCalledWith("claude"));
        const editor = screen.getByRole("textbox");
        editor.textContent = "/g";
        const range = document.createRange();
        range.setStart(editor.firstChild!, 2);
        range.collapse(true);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        fireEvent.input(editor);
        expect(screen.queryByRole("option", { name: /goal/ })).not.toBeInTheDocument();
        await act(async () => resolveCatalog({ kind: "claude", commands }));
        expect(await screen.findByRole("option", { name: /goal/ })).toBeInTheDocument();
        expect(agentSlashCommands).toHaveBeenCalledOnce();
      } finally {
        view.unmount();
        useRemoteServersStore.setState({ clientFactory: previousFactory });
      }
    },
  );

  it("can add, remove, and re-add Plan for the target provider", () => {
    renderDialog({
      installedAgents: [
        agent("claude", "Claude", "gui"),
        agent("codex", "Codex", "gui", { modes: ["agent", "plan"] }),
      ],
    });
    expect(screen.queryByRole("button", { name: "Work" })).not.toBeInTheDocument();
    for (let index = 0; index < 2; index++) {
      fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Plan" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Plan" }));
      expect(screen.queryByRole("button", { name: "Remove Plan" })).not.toBeInTheDocument();
    }
  });

  it("hands the stored chat history over without costing an extraction run", async () => {
    seedRuntimeItems([
      {
        id: "u1",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "Fix the flaky test" }] },
        streams: {},
      },
    ]);
    const onContinue = renderDialog({
      thread: {
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
    });

    await pressSwitch();

    // A stored history exists, so extraction must not run even though the
    // thread has a session to extract from.
    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "codex-model" }),
      "terminal",
      expect.anything(),
      undefined, // empty composer: no segments
      "switch",
      {
        strategy: "context-file",
        extracted: expect.objectContaining({
          contentKind: "transcript",
          summary: expect.stringContaining("Fix the flaky test"),
        }),
      },
    );
  });

  it.each([
    ["32k", 44_800],
    ["200k", 280_000],
    ["1m", 1_400_000],
  ])("sizes stored history for the destination's %s window", async (contextSize, budget) => {
    seedRuntimeItems([
      {
        id: "u1",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "Original ask" }] },
        streams: {},
      },
      ...Array.from({ length: 100 }, (_, index): RuntimeChatItem => ({
        id: `a${index}`,
        type: "assistant_message",
        state: "completed",
        payload: {},
        streams: { assistant_text: `Turn ${index}: ${"x".repeat(5_900)}` },
      })),
    ]);
    const onContinue = renderDialog({
      thread: { config: { model: "source-model", contextSize: "1k" } },
      installedAgents: [
        agent("claude", "Claude", "gui"),
        agent("codex", "Codex", "terminal", {
          contextSizes: [{ id: contextSize, label: contextSize }],
          defaultContextSize: contextSize,
        }),
      ],
    });

    await pressSwitch();

    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue.mock.calls[0]?.[1].contextSize).toBe(contextSize);
    const context = onContinue.mock.calls[0]?.[6];
    expect(context?.strategy).toBe("context-file");
    if (context?.strategy !== "context-file") throw new Error("Expected transferred context");
    const summary = context.extracted?.summary ?? "";
    expect(summary).toContain("Original ask");
    expect(summary).toContain("Turn 99:");
    expect(summary.length).toBeLessThanOrEqual(budget);
    expect(summary.length).toBeGreaterThan(Math.min(budget, 590_000) - 7_000);
    expect(summary.includes("Turn 0:")).toBe(contextSize === "1m");
  });

  it("hands the thread itself over when the target can read it", async () => {
    useAppStore.setState({
      threadMentionToolsAvailableByThreadId: { [thread.id]: true },
    } as never);
    const onContinue = renderDialog({
      thread: {
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
      installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
    });

    await pressSwitch();

    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "gui",
      expect.anything(),
      undefined, // empty composer: no segments
      "switch",
      { strategy: "thread-transcript" },
    );
  });

  it("hands the thread itself over to a target that owns its MCP config at provider level", async () => {
    // Such a provider declares a composer MCP scope of "none" because the
    // composer has nothing to toggle, yet the supervisor still resolves the
    // built-in `read_thread` server for it. It must not be sent a context file.
    useAppStore.setState({
      threadMentionToolsAvailableByThreadId: { [thread.id]: true },
    } as never);
    const providerOwnedMcpTarget = agent("codex", "Codex", "gui");
    Object.assign(providerOwnedMcpTarget.capabilities, {
      mcpScope: { terminal: "none", gui: "none" },
      mcpConfigSource: "agentSettings",
    });
    const onContinue = renderDialog({
      thread: {
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
      installedAgents: [agent("claude", "Claude", "gui"), providerOwnedMcpTarget],
    });

    await pressSwitch();

    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      { strategy: "thread-transcript" },
    );
  });

  it("explicitly hands off an inactive pre-session GUI thread using its stored history", async () => {
    seedRuntimeItems([
      {
        id: "original-prompt",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "Original startup task" }] },
        streams: {},
      },
    ]);
    const originalHistory = useAppStore.getState().runtimeItemIdsByThread[thread.id];
    const onContinue = renderDialog({
      thread: { status: "inactive", canResumeWithConfig: false },
      installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
    });
    expect(onContinue).not.toHaveBeenCalled();
    await pressSwitch();
    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(
      "codex",
      expect.anything(),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      {
        strategy: "context-file",
        extracted: expect.objectContaining({
          contentKind: "transcript",
          summary: expect.stringContaining("Original startup task"),
        }),
      },
    );
    expect(useAppStore.getState().runtimeItemIdsByThread[thread.id]).toBe(originalHistory);
  });

  it("hands off an empty composer as an empty prompt with no segments", async () => {
    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
    });

    await pressSwitch();

    // The action layer sends the default prompt marked automatic, so the
    // dialog must not substitute one that would show up as a chat message.
    expect(onContinue).toHaveBeenCalledOnce();
    expect(onContinue.mock.calls[0]?.[3]).toBe("");
    expect(onContinue.mock.calls[0]?.[4]).toBeUndefined();
  });

  it("hands off an attachment with no typed text as its segments", async () => {
    const pickFiles = vi.fn<() => Promise<string[] | null>>().mockResolvedValue(["/tmp/spec.pdf"]);
    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
      pickFiles,
    });

    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /File/ }));
    await waitFor(() => expect(pickFiles).toHaveBeenCalledOnce());
    await screen.findByText("spec.pdf");
    await pressSwitch();

    // The text is empty, but the attachment must still reach the action layer,
    // which then treats the handoff as the user's own rather than automatic.
    expect(onContinue).toHaveBeenCalledOnce();
    expect(onContinue.mock.calls[0]?.[3]).toBe("");
    expect(onContinue.mock.calls[0]?.[4]).toEqual([
      { kind: "attachment", path: "/tmp/spec.pdf", mimeType: "application/pdf" },
    ]);
  });

  it("takes an image edited in the lightbox instead of the thread behind it", async () => {
    renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
    });
    const target = renderHook(() => useCurrentComposerImageTarget(`continue:${thread.id}`)).result;
    const file = new File([new Uint8Array([1])], "mockup-edited.png", { type: "image/png" });
    act(() => target.current?.([{ file }]));
    expect(await screen.findByRole("button", { name: "Remove Image 1.png" })).toBeInTheDocument();
  });

  it("puts the Chat | CLI toggle in a right-aligned row above the composer", async () => {
    renderDialog({});

    const tabs = await screen.findByRole("tablist", { name: "Thread mode" });
    const row = tabs.closest(".justify-end");
    expect(row).toHaveClass("flex", "items-center", "justify-end");
    const editor = screen.getByRole("textbox");
    expect(tabs.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the new-thread caption left-aligned below the composer", async () => {
    // A chat source continuing in a terminal target cannot switch in place.
    renderDialog({});

    const caption = await screen.findByText(/Switching starts a new thread with the same title/);
    expect(caption).toHaveClass("text-xs", "text-muted");
    expect(caption).not.toHaveClass("text-center");
    const editor = screen.getByRole("textbox");
    expect(editor.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("uses natural scrollable composer sizing, hides single-mode toggle, and highlights Switch on compact", async () => {
    layout.compact = true;
    renderDialog({});

    const editor = await screen.findByRole("textbox");
    const composer = document.querySelector("[data-poracode-composer]");
    expect(composer?.hasAttribute("data-fill-height")).toBe(false);
    expect(composer?.parentElement).toHaveClass("m-continue-provider-composer");
    expect(document.querySelector(".modal__body")).toHaveClass("flex-1");
    expect(document.activeElement).not.toBe(editor);
    for (const name of ["Cancel", "Fork", "Switch"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("flex-1");
    }
    expect(screen.getByRole("button", { name: "Switch" })).toHaveClass(
      "m-continue-provider-switch",
      "button--primary",
    );
    // Single-mode target providers omit the dead solo [Chat]/[CLI] chip on mobile.
    expect(document.querySelector(".poracode-presentation-toggle")).toBeNull();
    const caption = screen.getByText(/Switching starts a new thread with the same title/);
    expect(editor.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the compact presentation toggle when the target provider supports both Chat and CLI", async () => {
    layout.compact = true;
    renderDialog({
      installedAgents: [
        agent("claude", "Claude", "gui"),
        agent("codex", "Codex", "gui", { presentationModes: ["gui", "terminal"] }),
      ],
    });

    await screen.findByRole("textbox");
    expect(document.querySelector(".poracode-presentation-toggle")).not.toBeNull();
  });

  it("keeps the desktop dialog at its natural height with content-sized footer buttons", async () => {
    renderDialog({});

    await screen.findByRole("textbox");
    const composer = document.querySelector("[data-poracode-composer]");
    expect(composer).not.toBeNull();
    expect(composer?.hasAttribute("data-fill-height")).toBe(false);
    expect(composer?.hasAttribute("class")).toBe(false);
    expect(document.querySelector(".modal__body")).not.toHaveClass("flex-1");
    for (const name of ["Cancel", "Fork", "Switch"]) {
      expect(screen.getByRole("button", { name })).not.toHaveClass("flex-1");
    }
  });

  it("starts without context when nothing is stored and no session exists", async () => {
    const onContinue = renderDialog({});

    await pressSwitch();

    expect(bridge.extractContext).not.toHaveBeenCalled();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "terminal",
      expect.anything(),
      undefined, // empty composer: no segments
      "switch",
      { strategy: "context-file", extracted: null },
    );
  });

  it.each(["", "high"])(
    "sends the extraction model and selected effort %j without thread intent",
    async (effort) => {
      renderDialog({
        thread: {
          agentKind: "fixture-source",
          presentationMode: "terminal",
          config: {
            model: "exact-source",
            effort,
            fast: true,
            thinking: true,
            contextSize: "large",
            selectionBinding: {
              version: 1,
              kind: "family-member",
              owner: { agentKind: "fixture-source", presentationMode: "terminal" },
              model: "exact-source",
              inertValues: { fast: true },
            },
          },
          sessionRef: { providerSessionId: "session-1", discoveredAt: "2026-09-01T00:00:00.000Z" },
        },
        installedAgents: [
          agent("fixture-source", "Source", "terminal", {
            models: [{ id: "exact-source", label: "Exact" }],
            efforts: ["", "high"],
          }),
          agent("fixture-target", "Target", "terminal"),
        ],
      });
      await pressSwitch();
      const input = extractContextPayloadSchema.parse(bridge.extractContext.mock.calls[0]?.[0]);
      expect(input.selection).toStrictEqual({ model: "exact-source", effort });
      expect(bridge.extractContext.mock.calls[0]?.[0]).not.toHaveProperty("model");
    },
  );

  it("shows the error phase and continues without context when extraction fails", async () => {
    bridge.extractContext.mockRejectedValue(new Error("provider quota exhausted"));
    const onContinue = renderDialog({
      thread: {
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
    });

    await pressSwitch();
    expect(await screen.findByText("Could not extract context.")).toBeTruthy();
    expect(screen.getByText("provider quota exhausted")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start Without Context" }));

    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "terminal",
      expect.anything(),
      undefined, // empty composer: no segments
      "switch",
      { strategy: "context-file", extracted: null },
    );
  });
  it("extracts a paired host's thread through the same routed procedure as a local one", async () => {
    const onContinue = renderDialog({
      thread: {
        remoteServerId: "handoff-host",
        remoteId: "host-thread",
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
    });

    await pressSwitch();

    // The bridge routes the thread-owned procedure to the owning host.
    expect(bridge.extractContext).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: thread.id, agentKind: "claude" }),
    );
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "terminal",
      expect.anything(),
      undefined, // empty composer: no segments
      "switch",
      { strategy: "context-file", extracted: expect.objectContaining({ summary: "extracted" }) },
    );
  });

  it.each([
    ["switch", false],
    ["fork", false],
    ["switch", true],
    ["fork", true],
  ] as const)(
    "uses a paired host's readable history on %s with local read_thread disabled=%s",
    async (intent, locallyDisabled) => {
      useSharedSettings.setState({
        disabledBuiltInMcpServers: locallyDisabled ? { "app-controls": true } : {},
        disabledBuiltInMcpTools: locallyDisabled ? { "app-controls": ["read_thread"] } : {},
      });
      useAppStore.setState({
        threadMentionToolsAvailableByThreadId: { [thread.id]: true },
      } as never);
      const onContinue = renderDialog({
        thread: {
          remoteServerId: "handoff-host",
          remoteId: "host-thread",
          sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
        },
        installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
      });

      fireEvent.click(
        await screen.findByRole("button", { name: intent === "switch" ? "Switch" : "Fork" }),
      );

      expect(bridge.extractContext).not.toHaveBeenCalled();
      expect(onContinue).toHaveBeenCalledExactlyOnceWith(
        "codex",
        expect.anything(),
        "gui",
        "",
        undefined,
        intent,
        { strategy: "thread-transcript" },
      );
    },
  );

  it.each(["server", "tool"] as const)(
    "keeps the context fallback when the local host disables the read_thread %s",
    async (disabled) => {
      useSharedSettings.setState({
        disabledBuiltInMcpServers: disabled === "server" ? { "app-controls": true } : {},
        disabledBuiltInMcpTools: disabled === "tool" ? { "app-controls": ["read_thread"] } : {},
      });
      useAppStore.setState({
        threadMentionToolsAvailableByThreadId: { [thread.id]: true },
      } as never);
      const onContinue = renderDialog({
        thread: {
          sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
        },
        installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
      });

      await pressSwitch();

      expect(onContinue.mock.calls[0]?.[6].strategy).toBe("context-file");
      expect(bridge.extractContext).toHaveBeenCalledOnce();
    },
  );

  it.each([false, undefined])(
    "keeps the context fallback when a paired host reports read_thread availability as %s",
    async (available) => {
      // Older hosts omit this optional field; they retain the existing fallback.
      useAppStore.setState({
        threadMentionToolsAvailableByThreadId:
          available === undefined ? {} : { [thread.id]: available },
      } as never);
      const onContinue = renderDialog({
        thread: {
          remoteServerId: "handoff-host",
          remoteId: "host-thread",
          sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
        },
        installedAgents: [agent("claude", "Claude", "gui"), agent("codex", "Codex", "gui")],
      });

      await pressSwitch();

      expect(onContinue.mock.calls[0]?.[6].strategy).toBe("context-file");
      expect(bridge.extractContext).toHaveBeenCalledOnce();
    },
  );

  it("keeps the context fallback when the paired host's target has no MCP support", async () => {
    useAppStore.setState({
      threadMentionToolsAvailableByThreadId: { [thread.id]: true },
    } as never);
    const onContinue = renderDialog({
      thread: {
        remoteServerId: "handoff-host",
        remoteId: "host-thread",
        sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-09-01T00:00:00.000Z" },
      },
      installedAgents: [
        agent("claude", "Claude", "gui"),
        agent("codex", "Codex", "gui", { mcpScope: { gui: "none" } }),
      ],
    });

    await pressSwitch();

    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.anything(),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      { strategy: "context-file", extracted: expect.anything() },
    );
    expect(bridge.extractContext).toHaveBeenCalledOnce();
  });
});

describe("ContinueInProviderDialog target config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSharedSettings.setState({
      hiddenModels: {},
      providerConfigs: {},
      providerModelPreferences: {},
      agentSelectionUsage: [],
      crossagentSelectionUsage: [],
      favoriteModels: [],
      crews: [],
    } as never);
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      threadMentionToolsAvailableByThreadId: {},
    } as never);
  });

  it("falls back to a visible, labeled model when the saved model is hidden", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "codex-hidden", label: "Codex Hidden" },
        { id: "codex-visible", label: "Codex Visible" },
      ],
    });
    useSharedSettings.setState({ hiddenModels: { codex: ["codex-hidden"] } } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
      lastDraftConfig: { agentKind: "codex", model: "codex-hidden" } as never,
    });

    // The picker trigger can only label models it displays, so a hidden model
    // would render as its bare id.
    expect((await screen.findAllByText("Codex Visible")).length).toBeGreaterThan(0);
    expect(screen.queryByText("codex-hidden")).toBeNull();

    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "codex-visible" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("applies the saved per-provider permission level for a target the project did not last use", async () => {
    const target = agent("codex", "Codex", "gui", {
      approvalPolicies: [
        { id: "always", label: "Bypass Approvals" },
        { id: "never", label: "Ask" },
      ],
      bypassPermissions: { approvalPolicy: "always" },
    });
    useSharedSettings.setState({
      providerConfigs: { codex: { model: "codex-model", approvalPolicy: "never" } },
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
      // The project's last draft is a different provider, so the saved config
      // has to come from the app-wide per-provider settings.
      lastDraftConfig: { agentKind: "claude", model: "claude-model" } as never,
    });

    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ approvalPolicy: "never" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("opens on the target provider's last-selected model, not the first catalog entry", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "first-model", label: "First" },
        { id: "last-model", label: "Last Selected" },
      ],
    });
    useSharedSettings.setState({
      providerConfigs: { codex: { model: "last-model" } },
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    expect((await screen.findAllByText("Last Selected")).length).toBeGreaterThan(0);
    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "last-model" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("opens on the last-selected model when the catalog head is hidden", async () => {
    // Regression: the unfiltered ranking defaulted to the hidden head model,
    // which the visible surface then collapsed to its first visible entry —
    // so the dialog always opened on that entry (e.g. Cursor's Grok 4.7
    // behind a hidden Auto) instead of the saved model.
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "auto-model", label: "Auto" },
        { id: "first-visible", label: "First Visible" },
        { id: "last-model", label: "Last Selected" },
      ],
    });
    useSharedSettings.setState({
      hiddenModels: { codex: ["auto-model"] },
      providerConfigs: { codex: { model: "last-model" } },
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "last-model" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("opens on the target provider's most-used model when nothing is saved", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "first-model", label: "First" },
        { id: "popular-model", label: "Popular" },
      ],
      efforts: ["low", "high"],
    });
    useSharedSettings.setState({
      agentSelectionUsage: [popularModelUsage(7)],
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "popular-model", effort: "high" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("keeps the last-selected tuple when usage favors another model", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "popular-model", label: "Popular" },
        { id: "last-model", label: "Last Selected" },
      ],
      efforts: ["low", "high"],
    });
    useSharedSettings.setState({
      providerConfigs: { codex: { model: "last-model", effort: "low" } },
      agentSelectionUsage: [popularModelUsage(9)],
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    // The ranked tuple must not stomp the saved model or leak its effort.
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "last-model", effort: "low" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("falls back to the most-used model when the saved model was hidden", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "first-visible", label: "First Visible" },
        { id: "popular-model", label: "Popular" },
        { id: "last-model", label: "Last Selected" },
      ],
      efforts: ["low", "high"],
    });
    useSharedSettings.setState({
      hiddenModels: { codex: ["last-model"] },
      providerConfigs: { codex: { model: "last-model", effort: "low" } },
      agentSelectionUsage: [popularModelUsage(9)],
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    // An unusable saved tuple must not collapse to the first visible model
    // or leak its effort onto the ranked one.
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "popular-model", effort: "high" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("opens on a model learned from crossagent usage when nothing is saved", async () => {
    const target = agent("codex", "Codex", "gui", {
      models: [
        { id: "first-model", label: "First" },
        { id: "learned-model", label: "Learned" },
      ],
      efforts: ["low", "high"],
      fastModels: ["learned-model"],
    });
    useSharedSettings.setState({
      crossagentSelectionUsage: [
        {
          agentKind: "codex",
          modelId: "learned-model",
          effort: "high",
          fast: true,
          count: 3,
          lastUsedAt: 10,
          explicitFields: { provider: false, model: true, effort: true, fast: true },
        },
      ],
    } as never);

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    // The ranking's provider bucket stays "built-in" for model-explicit
    // entries, but its preferred selection is still the learned tuple.
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ model: "learned-model", effort: "high", fast: true }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });

  it("falls back to the provider's declared default permission level when nothing is saved", async () => {
    const target = agent("codex", "Codex", "gui", {
      approvalPolicies: [
        { id: "always", label: "Bypass Approvals" },
        { id: "never", label: "Ask" },
      ],
      defaultApprovalPolicy: "never",
    });

    const onContinue = renderDialog({
      installedAgents: [agent("claude", "Claude", "gui"), target],
    });

    await pressSwitch();
    expect(onContinue).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ approvalPolicy: "never" }),
      "gui",
      expect.anything(),
      undefined,
      "switch",
      expect.anything(),
    );
  });
});
